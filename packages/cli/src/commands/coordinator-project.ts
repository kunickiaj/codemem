/**
 * `codemem coordinator project`: list, set and delete the coordinator records that file each
 * Project into a Space (ADR 0009). Set and delete show the access preview, ask for confirmation,
 * then write for the revision and recipients the preview showed. Review lists the Projects whose
 * memories are split across Spaces (Decision 8); set resolves each one.
 */
import * as p from "@clack/prompts";
import {
	applyConfirmedProjectRecord,
	coordinatorListProjectSpacesAction,
	deleteConfirmedProjectRecord,
	listProjectSplitReview,
	MemoryStore,
	normalizeCoordinatorAccountLinkOrigin,
	type ProjectRecordAdminTarget,
	type ProjectRecordPreview,
	type ProjectRecordProposal,
	type ProjectRecordWriteResult,
	type ProjectSplitReview,
	type ProjectSplitReviewItem,
	previewProjectRecord,
	projectRecordRemoteForm,
	RemoteCoordinatorRequestError,
	readCodememConfigFile,
	readCodememConfigFileAtPath,
	readCoordinatorSyncConfig,
	resolveDbPath,
	StoreNeedsNewerCodememError,
	StoreUpgradeBlockedError,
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
import { projectRecordPreviewLines } from "./coordinator-project-preview.js";

interface Options {
	config?: string;
	db?: string;
	dbPath?: string;
	json?: boolean;
	group?: string;
	remote?: string[];
	sourceSpace?: string[];
	yes?: boolean;
}

type ChangeResult = ProjectRecordWriteResult | "not_confirmed" | "needs_review";

class UsageError extends Error {}

/** The local database couldn't be opened. The coordinator has nothing to do with it. */
class DatabaseUnavailableError extends Error {}

const OPEN_FAILED =
	"codemem couldn't open its database, so nothing was changed. Check the database path and its permissions, then try again.";

function adminTarget(options: Options): ProjectRecordAdminTarget {
	const config = options.config
		? readCodememConfigFileAtPath(options.config)
		: readCodememConfigFile();
	const remoteUrl = normalizeCoordinatorAccountLinkOrigin(config.sync_coordinator_url);
	const adminSecret = String(config.sync_coordinator_admin_secret ?? "").trim();
	const groupId = (options.group ?? String(config.sync_coordinator_group ?? "")).trim();
	if (!remoteUrl || !adminSecret)
		throw new UsageError("Select a coordinator config with a URL and an admin secret.");
	if (!groupId) throw new UsageError("Pass --group or set sync_coordinator_group in the config.");
	return { remoteUrl, adminSecret, groupId };
}

function failure(options: Options, code: string, message: string, exitCode = 1): void {
	if (options.json) {
		emitJsonError(code, message, exitCode);
		return;
	}
	p.log.error(message);
	process.exitCode = exitCode;
}

function errorDetail(error: unknown): string {
	if (error instanceof RemoteCoordinatorRequestError) return error.code;
	return error instanceof Error ? error.message : String(error);
}

function errorFailure(options: Options, error: unknown, scopeId?: string | null): void {
	if (error instanceof UsageError) {
		failure(options, "usage_error", error.message, 2);
	} else if (error instanceof DatabaseUnavailableError) {
		failure(options, "database_unavailable", error.message);
	} else if (error instanceof Error && error.message === "project_space_scope_not_found") {
		// A named source Space that doesn't exist names itself; otherwise it's the target Space.
		const missing = "scopeId" in error ? String(error.scopeId) : scopeId;
		failure(options, "space_not_found", `The coordinator has no Space ${missing}.`);
	} else {
		const detail = errorDetail(error);
		failure(options, "coordinator_unavailable", `Could not reach the coordinator: ${detail}`);
	}
}

function openStore(options: Options): MemoryStore {
	try {
		return new MemoryStore(resolveDbPath(resolveDbOpt(options)));
	} catch (error) {
		// These already say what the person has to do.
		const explained =
			error instanceof StoreUpgradeBlockedError || error instanceof StoreNeedsNewerCodememError;
		const message = explained ? error.message : OPEN_FAILED;
		throw new DatabaseUnavailableError(message, { cause: error });
	}
}

async function withStore<T>(
	options: Options,
	read: (store: MemoryStore) => Promise<T>,
): Promise<T> {
	const store = openStore(options);
	try {
		return await read(store);
	} finally {
		store.close();
	}
}

function canPrompt(options: Options): boolean {
	return !options.json && Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);
}

/**
 * Incomplete evidence waits for review: --yes does not apply it, only a confirmed prompt does.
 * Nothing applies a change whose recipients the evidence doesn't settle.
 */
async function confirmChange(
	options: Options,
	preview: ProjectRecordPreview,
): Promise<ChangeResult | null> {
	if (!preview.recipients_verified) return "recipients_unverified";
	if (preview.needs_review && !canPrompt(options)) return "needs_review";
	if (options.yes && !preview.needs_review) return null;
	if (!canPrompt(options)) return "not_confirmed";
	const approved = await p.confirm({
		message: `Change the record for ${preview.project_name}?`,
		initialValue: false,
	});
	return p.isCancel(approved) || approved !== true ? "not_confirmed" : null;
}

const ACCESS_UNCHECKED =
	"This coordinator is older. It checks which devices have access when it writes the record, but not other access changes to these Spaces. Upgrade the coordinator to add that check.";

const RESULT_TEXT: Record<ChangeResult, string> = {
	recorded: "Recorded. Each device refiles its memories of this Project on its next sync.",
	unchanged: "The record already says this. Nothing changed.",
	conflict:
		"The record changed after this preview. Nothing was written. Run the command again to see the new preview.",
	older_clients:
		"The coordinator is holding this change until the older devices update or leave the Space. Nothing was written.",
	recipients_changed:
		"The record, or the devices or people who receive this Project, changed after this preview. Nothing was written. Run the command again to see the new preview.",
	recipients_unverified:
		"Can't confirm which devices would receive this Project. Nothing was written. Fix the evidence listed in the preview, then run the command again.",
	coordinator_outdated:
		"This coordinator can't check the reviewed devices when it writes the record. Nothing was written. Upgrade the coordinator, then run the command again.",
	update_required:
		"This group's coordinator manages access, and this version of codemem can't file a Project there. Nothing was written. Update codemem, then run the command again.",
	not_confirmed: "Nothing changed. Rerun with --yes to apply this preview.",
	needs_review:
		"The evidence is incomplete. Review it and confirm in a terminal; --yes does not apply it. Nothing changed.",
};

const FAILED: ReadonlySet<ChangeResult> = new Set([
	"conflict",
	"older_clients",
	"needs_review",
	"recipients_changed",
	"recipients_unverified",
	"coordinator_outdated",
	"update_required",
]);

function report(options: Options, preview: ProjectRecordPreview, result: ChangeResult): void {
	if (FAILED.has(result)) process.exitCode = 1;
	if (options.json) {
		console.log(JSON.stringify({ preview, result }, null, 2));
		return;
	}
	if (result === "recorded") p.log.success(RESULT_TEXT[result]);
	else if (FAILED.has(result)) p.log.warn(RESULT_TEXT[result]);
	else p.log.info(RESULT_TEXT[result]);
}

async function changeRecord(proposal: ProjectRecordProposal, options: Options): Promise<void> {
	try {
		const target = adminTarget(options);
		const preview = await withStore(options, (store) =>
			previewProjectRecord(store.db, target, proposal, () => store.ownershipFilterContext()),
		);
		if (!options.json) console.log(projectRecordPreviewLines(preview).join("\n"));
		if (!options.json && preview.access_unchecked) p.log.warn(ACCESS_UNCHECKED);
		if (preview.unchanged) return report(options, preview, "unchanged");
		const held = await confirmChange(options, preview);
		if (held) return report(options, preview, held);
		const confirmed = {
			proposal,
			expectedRevision: preview.current?.revision ?? null,
			sourceScopeIds: preview.source_scope_ids,
			reviewDigest: preview.review_digest,
		};
		// A deletion reads nothing here, so losing the database at the prompt can't stop it.
		const result =
			proposal.scopeId === null
				? await deleteConfirmedProjectRecord(target, confirmed)
				: await withStore(options, ({ db }) => applyConfirmedProjectRecord(db, target, confirmed));
		report(options, preview, result);
	} catch (error) {
		errorFailure(options, error, proposal.scopeId);
	}
}

function approvedRemotes(values: readonly string[]): string[] {
	return values.map((value) => {
		const form = projectRecordRemoteForm(value);
		if (!form) throw new UsageError(`${value} is not a repository remote.`);
		return form;
	});
}

function projectName(value: string): string {
	const name = value.trim();
	if (!name) throw new UsageError("Enter a Project name.");
	return name;
}

async function setRecord(project: string, space: string, options: Options): Promise<void> {
	let proposal: ProjectRecordProposal;
	try {
		const scopeId = space.trim();
		if (!scopeId) throw new UsageError("Enter a Space ID.");
		proposal = {
			projectName: projectName(project),
			scopeId,
			approvedRemotes: approvedRemotes(options.remote ?? []),
			extraSourceScopeIds: [
				...new Set((options.sourceSpace ?? []).map((value) => value.trim()).filter(Boolean)),
			],
		};
	} catch (error) {
		return errorFailure(options, error);
	}
	await changeRecord(proposal, options);
}

async function deleteRecord(project: string, options: Options): Promise<void> {
	let name: string;
	try {
		name = projectName(project);
	} catch (error) {
		return errorFailure(options, error);
	}
	await changeRecord({ projectName: name, scopeId: null, approvedRemotes: [] }, options);
}

async function listRecords(options: Options): Promise<void> {
	try {
		const records = await coordinatorListProjectSpacesAction(adminTarget(options));
		if (options.json) {
			console.log(JSON.stringify(records, null, 2));
			return;
		}
		if (records.length === 0) return p.log.info("No Project records in this group.");
		for (const record of records) {
			const remotes = record.approved_remotes.length
				? ` (approved remotes: ${record.approved_remotes.join(", ")})`
				: "";
			console.log(
				`${record.project_name}: ${record.scope_id}${remotes}, revision ${record.revision}`,
			);
		}
	} catch (error) {
		errorFailure(options, error);
	}
}

/** What the review prints to resolve an item, or why nothing needs to be set. */
function resolveLine(item: ProjectSplitReviewItem, options: Options): string {
	if (item.record_matches)
		return "  Resolve: nothing to set. Sync files the memories that pass the record's check.";
	// This device's database and config paths mean nothing on the admin device, so they're left out.
	if (!item.can_write_records)
		return `  Resolve: on a device with the coordinator admin secret: ${resolveCommand(item, {})}`;
	return `  Resolve: ${resolveCommand(item, options)}`;
}

function reviewLines(item: ProjectSplitReviewItem, options: Options): string[] {
	const spaces = item.spaces.map((space) => `${space.label ?? space.scope_id} ${space.memories}`);
	const remotes = item.remotes.map((entry) => `${entry.remote ?? "unknown"} ${entry.memories}`);
	const lines = [`${item.project_name}: ${spaces.join(", ")}`, `  Remotes: ${remotes.join(", ")}`];
	if (item.suggested_scope_id)
		lines.push(`  Suggested Space: ${item.suggested_scope_id} (${item.suggestion_source})`);
	lines.push(resolveLine(item, options));
	return lines;
}

/** Quotes a word for a POSIX or fish shell when it holds anything beyond plain path characters. */
const shellWord = (value: string) =>
	/^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

/**
 * The `set` command that files the item's Project with every remote it can approve, against the
 * same database and config `review` read.
 */
function resolveCommand(item: ProjectSplitReviewItem, options: Options): string {
	const space = item.suggested_scope_id ? shellWord(item.suggested_scope_id) : "<space>";
	const words = [
		...item.resolve_remotes.flatMap((remote) => ["--remote", shellWord(remote)]),
		...item.resolve_source_spaces.flatMap((scopeId) => ["--source-space", shellWord(scopeId)]),
		...explicitOption("--db-path", resolveDbOpt(options)),
		...explicitOption("--config", options.config),
	];
	return ["codemem coordinator project set", shellWord(item.project_name), space, ...words].join(
		" ",
	);
}

const explicitOption = (flag: string, value: string | undefined) =>
	value ? [flag, shellWord(value)] : [];

/** Lists this device's split Projects. Reads only; `set` resolves each one. */
function reviewSplits(options: Options): void {
	try {
		const file = options.config
			? readCodememConfigFileAtPath(options.config)
			: readCodememConfigFile();
		const store = openStore(options);
		let review: ProjectSplitReview;
		try {
			review = listProjectSplitReview(store, readCoordinatorSyncConfig(file));
		} finally {
			store.close();
		}
		const { items, unreadable } = review;
		if (options.json) {
			console.log(JSON.stringify(items, null, 2));
			return;
		}
		if (unreadable > 0)
			console.log(`Memories that this device can't read, not counted here: ${unreadable}.`);
		if (items.length === 0) p.log.info("No Projects to review.");
		for (const item of items) console.log(reviewLines(item, options).join("\n"));
	} catch (error) {
		errorFailure(options, error);
	}
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

function withCommonOptions(command: Command): Command {
	command.option("--group <id>", "coordinator group (defaults to sync_coordinator_group)");
	addConfigOption(command);
	addJsonOption(command);
	return command;
}

function withChangeOptions(command: Command): Command {
	withCommonOptions(command);
	addDbOption(command);
	command.option("-y, --yes", "apply without asking when the evidence is complete");
	return command;
}

export function buildCoordinatorProjectCommand(): Command {
	const list = withCommonOptions(
		new Command("list").configureHelp(helpStyle).description("List Project records"),
	).action((options: Options) => listRecords(options));
	const set = withChangeOptions(
		new Command("set")
			.configureHelp(helpStyle)
			.description("Preview and file a Project into a Space")
			.argument("<project>", "Project name")
			.argument("<space>", "Space ID")
			.option("--remote <remote>", "approve a repository remote (repeatable)", collect)
			.option(
				"--source-space <space>",
				"Also notify this Space that the Project left it. Repeatable.",
				collect,
			),
	).action(setRecord);
	const remove = withChangeOptions(
		new Command("delete")
			.configureHelp(helpStyle)
			.description("Preview and delete a Project record")
			.argument("<project>", "Project name"),
	).action(deleteRecord);
	const review = new Command("review")
		.configureHelp(helpStyle)
		.description("List Projects whose memories are split across Spaces");
	addConfigOption(review);
	addJsonOption(review);
	addDbOption(review);
	review.action((options: Options) => reviewSplits(options));
	return new Command("project")
		.configureHelp(helpStyle)
		.description("Choose which Space each Project files into")
		.addCommand(list)
		.addCommand(review)
		.addCommand(set)
		.addCommand(remove);
}
