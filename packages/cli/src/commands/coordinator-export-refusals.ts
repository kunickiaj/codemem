import { writeFileSync } from "node:fs";
import * as p from "@clack/prompts";
import {
	buildBaseUrl,
	type CoordinatorScope,
	connectReadOnly,
	coordinatorListScopesAction,
	countSharingRecords,
	expandUserPath,
	isRequestLimit,
	type RefusalExport,
	RemoteCoordinatorRequestError,
	readCodememConfigFile,
	readCodememConfigFileAtPath,
	readCoordinatorSyncConfig,
	readRefusalExport,
	resolveDbPath,
	type SharingRecordCounts,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addConfigOption,
	addDbOption,
	addJsonOption,
	type DbOpts,
	emitJsonError,
	resolveDbOpt,
} from "../shared-options.js";
import { REQUEST_LIMIT } from "./waiting-work.js";

export interface Options extends DbOpts {
	config?: string;
	json?: boolean;
}

/** An error whose message the admin can act on. */
export class ExportError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly exitCode = 1,
	) {
		super(message);
	}
}

export function coordinatorTarget(options: Options) {
	const config = readCoordinatorSyncConfig(
		options.config ? readCodememConfigFileAtPath(options.config) : readCodememConfigFile(),
	);
	const remoteUrl = config.syncCoordinatorUrl ? buildBaseUrl(config.syncCoordinatorUrl) : "";
	if (!remoteUrl)
		throw new ExportError("coordinator_not_configured", "This device has no coordinator.");
	if (!config.syncCoordinatorAdminSecret)
		throw new ExportError(
			"admin_secret_missing",
			"This device has no coordinator admin secret. Run this on an admin device.",
		);
	return { remoteUrl, adminSecret: config.syncCoordinatorAdminSecret };
}

interface DeviceRecords {
	/** The group's active Spaces on the coordinator. */
	readonly spaces: readonly CoordinatorScope[];
	readonly exported: RefusalExport;
	readonly records: SharingRecordCounts;
}

export async function readRecords(groupId: string, options: Options): Promise<DeviceRecords> {
	const target = coordinatorTarget(options);
	const spaces = await coordinatorListScopesAction({ groupId, ...target });
	const db = connectReadOnly(resolveDbPath(resolveDbOpt(options)));
	try {
		const exported = readRefusalExport(db, {
			coordinatorId: target.remoteUrl,
			groupId,
			scopeIds: spaces.map((space) => space.scope_id),
			now: new Date().toISOString(),
		});
		return { exported, spaces, records: countSharingRecords(db) };
	} finally {
		db.close();
	}
}

/** Creates the file for this user only. It never replaces a file, whose mode would stay as it was. */
function writePrivateFile(path: string, text: string): void {
	try {
		writeFileSync(path, text, { flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST")
			throw new ExportError("file_exists", `${path} already exists. Choose another file.`, 2);
		throw new ExportError("file_not_written", `Could not write ${path}.`);
	}
}

export const LIMITED = `${REQUEST_LIMIT} Wait about a minute, then run the command again.`;

/** What to do when a step of the command failed, as the end of its message. */
export const runAgain = (error: unknown) => (isRequestLimit(error) ? LIMITED : "Run it again.");

export function asExportError(error: unknown): ExportError {
	if (error instanceof ExportError) return error;
	if (isRequestLimit(error)) return new ExportError("rate_limited", LIMITED);
	if (error instanceof RemoteCoordinatorRequestError) {
		if (error.status === 401 || error.status === 403)
			return new ExportError("unauthorized", "The coordinator refused the admin secret.");
		if (error.status === 404)
			return new ExportError("group_not_found", "The coordinator doesn't have this group.");
		return new ExportError("coordinator_unavailable", "The coordinator could not list the Spaces.");
	}
	if (error instanceof Error && error.message === "refusal_export_no_device")
		return new ExportError(
			"device_not_set_up",
			"This database belongs to no sync device. Check the database path.",
		);
	return new ExportError(
		"refusal_export_failed",
		"Could not read the Spaces or this device's sharing records. Check the coordinator connection and the database path.",
	);
}

const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? "" : "s"}`;

function summary(exported: RefusalExport) {
	const refused = exported.spaces.map((space) => new Set(space.refusals.map((r) => r.deviceId)));
	return {
		spaces: exported.spaces.length,
		spacesWithRefusals: refused.filter((devices) => devices.size > 0).length,
		devices: new Set(refused.flatMap((devices) => [...devices])).size,
		teams: exported.teams.length,
	};
}

/** Answers whether a preview needs this device's file. */
function recordsLine({ exported, records }: DeviceRecords): string {
	const { teams, projectShares, unfinishedEndings } = records;
	const inFile = exported.teams.length + summary(exported).devices;
	if (teams + projectShares + unfinishedEndings + inFile === 0)
		return "This device has no sharing records, so a preview doesn't need its file.";
	return `This device's sharing records: ${count(teams, "Team")}, ${count(projectShares, "Project share")}, ${count(unfinishedEndings, "unfinished ending")}.`;
}

async function exportRefusals(group: string, file: string, options: Options): Promise<void> {
	try {
		const groupId = group.trim();
		if (!groupId) throw new ExportError("usage_error", "Enter a group ID.", 2);
		const path = expandUserPath(file);
		const read = await readRecords(groupId, options);
		const { exported, records } = read;
		writePrivateFile(path, `${JSON.stringify(exported, null, 2)}\n`);
		const totals = summary(exported);
		if (options.json) {
			console.log(
				JSON.stringify({
					file: path,
					spaces: totals.spaces,
					spaces_with_refusals: totals.spacesWithRefusals,
					refused_devices: totals.devices,
					teams: totals.teams,
					sharing_records: {
						teams: records.teams,
						project_shares: records.projectShares,
						unfinished_endings: records.unfinishedEndings,
					},
				}),
			);
			return;
		}
		p.log.success(
			`Checked ${count(totals.spaces, "Space")} and ${count(totals.teams, "Team")}. This device refuses ${count(totals.devices, "device")} in ${count(totals.spacesWithRefusals, "Space")}.\n${recordsLine(read)}\nSaved to ${path}. Only your user can read it.`,
			{ output: process.stderr },
		);
	} catch (error) {
		const failure = asExportError(error);
		if (options.json) return emitJsonError(failure.code, failure.message, failure.exitCode);
		p.log.error(failure.message, { output: process.stderr });
		process.exitCode = failure.exitCode;
	}
}

export function buildCoordinatorExportRefusalsCommand(): Command {
	const command = new Command("export-refusals")
		.configureHelp(helpStyle)
		.description("Save which devices this admin device keeps out of a group's Spaces")
		.argument("<group>", "group ID")
		.argument("<file>", "new file to write");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action(exportRefusals);
}
