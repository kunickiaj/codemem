import { readFileSync } from "node:fs";
import * as p from "@clack/prompts";
import {
	CoordinatorAccessEditError,
	connectReadOnly,
	coordinatorHasTeamInvitationsAction,
	coordinatorListDevicesAction,
	coordinatorPreviewGroupAdoptionAction,
	coordinatorReadTeamGroupBindingsAction,
	expandUserPath,
	isRefusalExport,
	isRequestLimit,
	OLD_ADMIN_DEVICE_NOTICE,
	type RefusalExport,
	readCoordinatorRefusesJobEndings,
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
import {
	type AdoptionNames,
	adoptionPreviewText,
	type ConnectRefusal,
	plain,
} from "./adoption-preview-text.js";
import {
	type RemovedPersonsAccess,
	removedPeoplesAccess,
	removedPeoplesAccessText,
} from "./coordinator-adopt-removed-people.js";
import {
	asExportError,
	coordinatorTarget,
	ExportError,
	type Options as ExportOptions,
	LIMITED,
	readRecords,
} from "./coordinator-export-refusals.js";

export interface AdoptionOptions extends ExportOptions {
	export?: string[];
	keysDir?: string;
}

const MESSAGES: Record<string, string> = {
	group_already_adopted: "The coordinator already manages access.",
	group_partly_managed:
		"The coordinator already manages one of the group's Spaces or Teams, although the group isn't adopted.",
	adoption_too_large: "The group has too many memberships or devices to preview.",
	body_too_large: "The admin devices' files are too large to send together.",
	adoption_unavailable: "The coordinator can't read the group. Check its migrations.",
	adoption_invalid: "The coordinator doesn't accept one of the files. Export it again.",
	group_archived: "The group is archived.",
	group_frozen_for_other_coordinator:
		"An older version froze this group for another coordinator ID. Cancel that freeze first.",
	adoption_plan_changed:
		"Something changed since the preview. The group isn't adopted. Run it again.",
	adoption_stopped: "Settle what stops the adoption first. The group isn't adopted.",
	signer_not_current:
		"This device is turned off, blocked or enrolled with another key, so it can't adopt the group.",
	device_disabled: "This device is turned off in the group, so it can't sign the request.",
	unknown_device: "This device isn't enrolled in the group, so it can't sign the request.",
	invalid_admin_secret: "The coordinator refused the admin secret.",
	coordinator_response_invalid:
		"The coordinator's answer can't be read. Update codemem on this device.",
};

export function adoptionError(error: unknown): ExportError {
	if (isRequestLimit(error) || !(error instanceof CoordinatorAccessEditError))
		return asExportError(error);
	const { code, status, scopeId } = error;
	if (code === "space_unusable")
		return new ExportError(
			code,
			`The coordinator can't use the record of the Space ${scopeId ?? ""}. Check or archive the Space.`,
		);
	if (status === 404 && code === "coordinator_unavailable")
		return new ExportError(
			"coordinator_outdated",
			"This coordinator can't adopt a group yet. Update it.",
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
function localNames(options: AdoptionOptions) {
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
	{ groupId, spaces, target }: Awaited<ReturnType<typeof adoptionRequest>>,
	options: AdoptionOptions,
): Promise<AdoptionNames> {
	const { remoteUrl, adminSecret } = target;
	// The preview has already succeeded, so it is shown with IDs when the names can't be read.
	const enrolled = await coordinatorListDevicesAction({
		groupId,
		includeDisabled: true,
		remoteUrl,
		adminSecret,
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
			`${plain(devices.get(deviceId) ?? deviceId)} (${new Date(exportedAt).toLocaleString()})`,
	);
	return [
		`Checked the records of this device${others.length > 0 ? ` and the files of ${others.join(", ")}` : ""}.`,
		"If another device has the coordinator's admin secret, run export-refusals there and add its file with --export.",
	].join("\n");
}

/** The request of a preview and of an adoption, with this device's records as they are now. */
export async function adoptionRequest(group: string, options: AdoptionOptions) {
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
	return { groupId, target, spaces, exports };
}

/**
 * Whether an admin device that isn't updated can't end access in an adopted group. Ask again right
 * before a write, because the coordinator can have been rolled back.
 */
export function oldAdminDevicesAreRefused({
	groupId,
	target: { remoteUrl, adminSecret },
}: Awaited<ReturnType<typeof adoptionRequest>>): Promise<boolean> {
	return readCoordinatorRefusesJobEndings({ coordinatorUrl: remoteUrl, adminSecret, groupId });
}

export async function requestPreview(group: string, options: AdoptionOptions) {
	const request = await adoptionRequest(group, options);
	const { groupId, exports, target } = request;
	const preview = await coordinatorPreviewGroupAdoptionAction(target, { groupId, exports });
	return { ...request, preview };
}

/** The same reads that `team connect` refuses on. */
async function connectRefusal(
	teamId: string,
	{ groupId, target }: Awaited<ReturnType<typeof requestPreview>>,
): Promise<ConnectRefusal | null> {
	const { remoteUrl, adminSecret } = target;
	const coordinator = { remoteUrl, adminSecret };
	const [binding] = await coordinatorReadTeamGroupBindingsAction({
		...coordinator,
		teamIds: [teamId],
	});
	if (binding?.state === "conflict") return "several_groups";
	if (binding?.state === "bound")
		return binding.group_id === groupId ? null : { otherGroupId: binding.group_id };
	if (binding?.state !== "unbound") return null;
	const invited = await coordinatorHasTeamInvitationsAction({ ...coordinator, teamId, groupId });
	return invited ? "this_group" : null;
}

/** For each unconnected Team in the preview. One whose read fails gets the connect command. */
async function connectRefusals(answered: Awaited<ReturnType<typeof requestPreview>>) {
	const { stops, teams } = answered.preview;
	const unconnected = new Set([
		...stops.flatMap(({ kind, teamId }) => (kind === "team_not_bound" && teamId ? [teamId] : [])),
		...teams.flatMap((team) => (team.withoutRoster === "not_bound" ? [team.teamId] : [])),
	]);
	const refusals = new Map<string, ConnectRefusal>();
	for (const teamId of unconnected) {
		const refusal = await connectRefusal(teamId, answered).catch(() => null);
		if (refusal) refusals.set(teamId, refusal);
	}
	return refusals;
}

/** The coordinator didn't say which devices belong to removed people. */
export class NotChecked {
	constructor(readonly error: unknown) {}

	get text(): string {
		const failed = "Couldn't check whether devices of removed people would have access.";
		return isRequestLimit(this.error) ? `${failed} ${LIMITED}` : failed;
	}
}

export async function printPreview(
	answered: Awaited<ReturnType<typeof requestPreview>>,
	options: AdoptionOptions,
): Promise<{ names: AdoptionNames; ofRemovedPeople: RemovedPersonsAccess[] | NotChecked }> {
	const names = await readNames(answered, options);
	const ofRemovedPeople = await removedPeoplesAccess(answered, options).catch(
		(error: unknown) => new NotChecked(error),
	);
	p.log.info(sourceLines(answered.exports, names), { output: process.stderr });
	const refusals = await connectRefusals(answered);
	const text = [adoptionPreviewText(answered.preview, names, refusals)];
	if (ofRemovedPeople instanceof NotChecked) text.push(ofRemovedPeople.text);
	else if (ofRemovedPeople.length > 0) text.push(removedPeoplesAccessText(ofRemovedPeople, names));
	console.log(text.join("\n\n"));
	return { names, ofRemovedPeople };
}

export function reportAdoptionError(error: unknown, options: AdoptionOptions): void {
	const { code, message, exitCode } = adoptionError(error);
	if (options.json) {
		emitJsonError(code, message, exitCode);
		return;
	}
	p.log.error(message, { output: process.stderr });
	process.exitCode = exitCode;
}

async function previewAdoption(group: string, options: AdoptionOptions): Promise<void> {
	try {
		const answered = await requestPreview(group, options);
		if (options.json) return console.log(JSON.stringify(answered.preview.answer, null, 2));
		await printPreview(answered, options);
		const adminDevices = (await oldAdminDevicesAreRefused(answered))
			? OLD_ADMIN_DEVICE_NOTICE
			: "Before you adopt the group, update every device with the coordinator's admin secret to 0.55 or newer.";
		p.log.info(adminDevices, { output: process.stderr });
		p.log.success("This was a preview. Nothing was changed.", { output: process.stderr });
	} catch (error) {
		reportAdoptionError(error, options);
	}
}

/** The argument and options that a preview and an adoption share. */
export function addAdoptionOptions(command: Command): Command {
	command
		.configureHelp(helpStyle)
		.argument("<group>", "group ID")
		.option("-e, --export <file>", "file from export-refusals on another device", collect)
		.option("--keys-dir <path>", "signing-key directory");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function buildCoordinatorPreviewAdoptionCommand(): Command {
	const command = new Command("preview-adoption").description(
		"Show what changes if the coordinator manages access",
	);
	return addAdoptionOptions(command).action(previewAdoption);
}
