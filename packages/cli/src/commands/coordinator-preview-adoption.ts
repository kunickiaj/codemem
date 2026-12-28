import { readFileSync } from "node:fs";
import * as p from "@clack/prompts";
import {
	type AdoptionPreviewAnswer,
	CoordinatorAccessEditError,
	type CoordinatorScope,
	connectReadOnly,
	coordinatorListDevicesAction,
	coordinatorPreviewGroupAdoptionAction,
	expandUserPath,
	isRefusalExport,
	type RefusalExport,
	resolveDbPath,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addConfigOption,
	addDbOption,
	addJsonOption,
	emitJsonError,
	resolveDbOpt,
} from "../shared-options.js";
import { type AdoptionNames, adoptionPreviewText } from "./adoption-preview-text.js";
import {
	asExportError,
	coordinatorTarget,
	ExportError,
	type Options as ExportOptions,
	readRecords,
} from "./coordinator-export-refusals.js";

interface Options extends ExportOptions {
	export?: string[];
	keysDir?: string;
}

const MESSAGES: Record<string, string> = {
	group_already_adopted: "The coordinator already manages this group's Spaces.",
	group_partly_managed:
		"The coordinator already manages one of the group's Spaces or Teams, although the group isn't adopted.",
	adoption_too_large: "The group has too many memberships or devices to preview.",
	body_too_large: "The admin devices' files are too large to send together.",
	adoption_unavailable: "The coordinator can't read the group. Check its migrations.",
	adoption_invalid: "The coordinator doesn't accept one of the files. Export it again.",
	unknown_device: "This device isn't enrolled in the group, so it can't sign the request.",
	invalid_admin_secret: "The coordinator refused the admin secret.",
	coordinator_response_invalid:
		"The coordinator's answer can't be read. Update codemem on this device.",
};

function previewError(error: unknown): ExportError {
	if (!(error instanceof CoordinatorAccessEditError)) return asExportError(error);
	const { code, status, scopeId } = error;
	if (code === "space_unusable")
		return new ExportError(
			code,
			`The coordinator can't use the record of the Space ${scopeId ?? ""}. Check or archive the Space.`,
		);
	if (status === 404 && code === "coordinator_unavailable")
		return new ExportError(
			"coordinator_outdated",
			"This coordinator can't preview an adoption yet. Update it.",
		);
	return new ExportError(
		code,
		MESSAGES[code] ?? "The coordinator couldn't be reached, or it couldn't answer.",
	);
}

function readExportFile(file: string): RefusalExport {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(expandUserPath(file), "utf8"));
	} catch {
		throw new ExportError("file_not_read", `Could not read ${file} as JSON.`, 2);
	}
	if (!isRefusalExport(value))
		throw new ExportError(
			"file_invalid",
			`${file} isn't a file that this version of export-refusals writes. Export it again.`,
			2,
		);
	return value;
}

/** This device's records and the files of the others, with one export for each device. */
function allExports(own: RefusalExport, files: readonly string[]): RefusalExport[] {
	const exports = [own];
	for (const file of files) {
		const exported = readExportFile(file);
		if (exported.groupId !== own.groupId)
			throw new ExportError("file_of_other_group", `${file} is from another group.`, 2);
		if (exported.deviceId === own.deviceId)
			throw new ExportError(
				"file_of_this_device",
				`${file} is from this device, whose records are read directly. Leave the file out.`,
				2,
			);
		if (exports.some(({ deviceId }) => deviceId === exported.deviceId))
			throw new ExportError(
				"file_repeated",
				`${file} is the second file from the same device. Use the newer one.`,
				2,
			);
		exports.push(exported);
	}
	return exports;
}

/** Names this device knows. Those on the coordinator come first. */
function localNames(options: Options) {
	const db = connectReadOnly(resolveDbPath(resolveDbOpt(options)));
	const read = (sql: string) => new Map(db.prepare(sql).raw().all() as [string, string][]);
	try {
		return {
			teams: read("SELECT team_id, display_name FROM policy_teams"),
			people: read("SELECT actor_id, display_name FROM actors"),
			devices: read("SELECT peer_device_id, name FROM sync_peers WHERE name IS NOT NULL"),
		};
	} finally {
		db.close();
	}
}

async function readNames(
	groupId: string,
	spaces: readonly CoordinatorScope[],
	options: Options,
): Promise<AdoptionNames> {
	// The preview has already succeeded, so it is shown with IDs when the names can't be read.
	const enrolled = await coordinatorListDevicesAction({
		groupId,
		includeDisabled: true,
		...coordinatorTarget(options),
	}).catch(() => []);
	const { teams, people, devices } = localNames(options);
	for (const { device_id, display_name } of enrolled)
		if (display_name) devices.set(device_id, display_name);
	return {
		teams,
		people,
		devices,
		spaces: new Map(spaces.map(({ scope_id, label }) => [scope_id, label])),
		spaceCoordinators: new Map(
			spaces.map(({ scope_id, coordinator_id }) => [scope_id, coordinator_id]),
		),
	};
}

function sourceLines(exports: readonly RefusalExport[], { devices }: AdoptionNames): string {
	const [, ...files] = exports;
	const others = files.map(
		({ deviceId, exportedAt }) =>
			`${devices.get(deviceId) ?? deviceId} (${new Date(exportedAt).toLocaleString()})`,
	);
	return [
		`Checked the records of this device${others.length > 0 ? ` and the files of ${others.join(", ")}` : ""}.`,
		"If another device has the coordinator's admin secret, run export-refusals there and add its file with --export.",
	].join("\n");
}

function printPreview(
	preview: AdoptionPreviewAnswer,
	exports: readonly RefusalExport[],
	names: AdoptionNames,
): void {
	p.log.info(sourceLines(exports, names), { output: process.stderr });
	console.log(adoptionPreviewText(preview, names));
	p.log.success("This was a preview. Nothing was changed.", { output: process.stderr });
}

async function previewAdoption(group: string, options: Options): Promise<void> {
	try {
		const groupId = group.trim();
		if (!groupId) throw new ExportError("usage_error", "Enter a group ID.", 2);
		const { exported, spaces } = await readRecords(groupId, options);
		const exports = allExports(exported, options.export ?? []);
		const keysDir = options.keysDir ?? (process.env.CODEMEM_KEYS_DIR?.trim() || undefined);
		const device = {
			deviceId: exported.deviceId,
			dbPath: resolveDbPath(resolveDbOpt(options)),
			...(keysDir ? { keysDir: expandUserPath(keysDir) } : {}),
		};
		const target = { ...coordinatorTarget(options), device };
		const preview = await coordinatorPreviewGroupAdoptionAction(target, { groupId, exports });
		if (options.json) console.log(JSON.stringify(preview.answer, null, 2));
		else printPreview(preview, exports, await readNames(groupId, spaces, options));
	} catch (error) {
		const { code, message, exitCode } = previewError(error);
		if (options.json) return emitJsonError(code, message, exitCode);
		p.log.error(message, { output: process.stderr });
		process.exitCode = exitCode;
	}
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function buildCoordinatorPreviewAdoptionCommand(): Command {
	const command = new Command("preview-adoption")
		.configureHelp(helpStyle)
		.description("Show what changes if the coordinator manages who is in a group's Spaces")
		.argument("<group>", "group ID")
		.option("-e, --export <file>", "file from export-refusals on another device", collect)
		.option("--keys-dir <path>", "signing-key directory");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action(previewAdoption);
}
