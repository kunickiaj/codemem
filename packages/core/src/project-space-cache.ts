/**
 * This device's copy of the coordinator's Project-to-Space records (ADR 0009) for the Spaces it
 * belongs to, and the notices that a Project left one of those Spaces. Capture files by these
 * records, and sync sends only where they put a Project, so a failed refresh is recorded and never
 * leaves older records looking current.
 */
import { randomBytes } from "node:crypto";
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { forgetExchangePositions, spaceStream } from "./exchange-positions.js";
import { RETURNED_PROJECTS_SQL } from "./project-space-returns.js";
import { authorityId, signedCoordinatorGet } from "./scope-membership-cache.js";
import { buildBaseUrl } from "./sync-http-client.js";

export const PROJECT_SPACES_PATH = "/v1/project-spaces";
const MAX_PAGES = 100;
const TOO_MANY_PAGES = "project_space_changes_too_many_pages";

export interface CachedProjectSpace {
	projectName: string;
	scopeId: string;
	approvedRemotes: string[];
	revision: number;
}

export interface ProjectSpaceRemoval {
	revision: number;
	projectName: string;
	scopeId: string;
}

export interface ProjectSpaceAuthority {
	coordinatorId: string;
	groupId: string;
}

/** Reads one page of `GET /v1/project-spaces`, signed with this nonce. */
export type ProjectSpacePageFetcher = (input: {
	groupId: string;
	afterRevision: number;
	nonce: string;
}) => Promise<unknown>;

export type ProjectSpaceRefreshResult =
	/** `readAt` is the time these records were stored as confirmed at. */
	| { status: "refreshed"; records: number; removals: number; readAt: string }
	| { status: "stale"; error: string };

interface ParsedPage {
	scopeIds: string[];
	records: CachedProjectSpace[];
	changes: Array<{
		revision: number;
		projectName: string;
		leftScopeId: string | null;
		enteredScopeId: string | null;
	}>;
	complete: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.trim() !== "" ? value : null;
}

function revision(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function strings(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return null;
	return value as string[];
}

function parseRecord(value: unknown, member: ReadonlySet<string>): CachedProjectSpace {
	if (!isRecord(value)) throw new Error("invalid_project_space_record");
	const projectName = text(value.project_name);
	const scopeId = text(value.scope_id);
	const approvedRemotes = strings(value.approved_remotes);
	const at = revision(value.revision);
	if (!projectName || !scopeId || !approvedRemotes || at === null || !member.has(scopeId))
		throw new Error("invalid_project_space_record");
	return { projectName, scopeId, approvedRemotes, revision: at };
}

/** A Space a change names, which must be one of this device's. Null or absent names none. */
function changeScope(value: unknown, member: ReadonlySet<string>): string | null {
	if (value === null || value === undefined) return null;
	const scopeId = text(value);
	if (!scopeId || !member.has(scopeId)) throw new Error("invalid_project_space_change");
	return scopeId;
}

function parseChange(value: unknown, member: ReadonlySet<string>): ParsedPage["changes"][number] {
	if (!isRecord(value)) throw new Error("invalid_project_space_change");
	const projectName = text(value.project_name);
	const at = revision(value.revision);
	if (!projectName || at === null || value.left_scope_id === undefined)
		throw new Error("invalid_project_space_change");
	return {
		revision: at,
		projectName,
		leftScopeId: changeScope(value.left_scope_id, member),
		enteredScopeId: changeScope(value.entered_scope_id, member),
	};
}

/**
 * Changes come in revision order. One change repeats its revision once for each of this device's
 * Spaces the Project left, such as every Space a first record's memories already sat in.
 */
function outOfOrder(
	previous: ParsedPage["changes"][number] | undefined,
	change: ParsedPage["changes"][number],
): boolean {
	if (!previous) return false;
	if (change.revision !== previous.revision) return change.revision < previous.revision;
	return change.projectName !== previous.projectName;
}

/** Checks a page against the request it answers and the Spaces it says this device is in. */
export function parseProjectSpacePage(value: unknown, nonce: string): ParsedPage {
	if (!isRecord(value) || value.version !== 1) throw new Error("invalid_project_space_page");
	if (value.request_nonce !== nonce) throw new Error("project_space_page_answers_another_request");
	const scopeIds = strings(value.scope_ids);
	if (!scopeIds || !Array.isArray(value.records) || !Array.isArray(value.changes))
		throw new Error("invalid_project_space_page");
	const member = new Set(scopeIds);
	const changes = value.changes.map((change) => parseChange(change, member));
	if (changes.some((change, index) => outOfOrder(changes[index - 1], change)))
		throw new Error("invalid_project_space_page");
	return {
		scopeIds,
		records: value.records.map((record) => parseRecord(record, member)),
		changes,
		complete: value.complete === true,
	};
}

function readCursor(db: Database, authority: ProjectSpaceAuthority): number {
	const row = db
		.prepare(
			"SELECT change_cursor FROM project_space_cache_state WHERE coordinator_id = ? AND group_id = ?",
		)
		.get(authority.coordinatorId, authority.groupId) as { change_cursor: number } | undefined;
	return row?.change_cursor ?? 0;
}

function recordAttempt(
	db: Database,
	authority: ProjectSpaceAuthority,
	at: string,
	outcome: { error: string } | { cursor: number; scopeIds: string[] },
): void {
	const success = "cursor" in outcome;
	db.prepare(
		`INSERT INTO project_space_cache_state (coordinator_id, group_id, change_cursor,
			member_scope_ids_json, last_attempt_at, last_success_at, last_error)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT (coordinator_id, group_id) DO UPDATE SET
			change_cursor = CASE WHEN excluded.last_success_at IS NULL THEN change_cursor
				ELSE excluded.change_cursor END,
			member_scope_ids_json = CASE WHEN excluded.last_success_at IS NULL THEN member_scope_ids_json
				ELSE excluded.member_scope_ids_json END,
			last_attempt_at = excluded.last_attempt_at,
			last_success_at = COALESCE(excluded.last_success_at, last_success_at),
			last_error = excluded.last_error`,
	).run(
		authority.coordinatorId,
		authority.groupId,
		success ? outcome.cursor : 0,
		success ? JSON.stringify(outcome.scopeIds) : "[]",
		at,
		success ? at : null,
		success ? null : outcome.error,
	);
}

/** Each Project that came back to a Space, with that Space. */
const returnedProjects = (db: Database): Map<string, string> =>
	new Map(
		db
			.prepare<[], { scope_id: string }>(RETURNED_PROJECTS_SQL)
			.all()
			.map((row) => [JSON.stringify(row), row.scope_id]),
	);

/**
 * Replaces the group's records. The exchange starts over in each Space that a Project came back to
 * by this. That is stored with the records, so neither a restart nor a start that has to wait loses
 * it, and the next refresh doesn't ask for it again.
 */
function persistPages(
	db: Database,
	authority: ProjectSpaceAuthority,
	pages: readonly ParsedPage[],
	at: string,
): { records: number; removals: number } {
	const before = returnedProjects(db);
	const counts = replaceRecords(db, authority, pages, at);
	const back = [...returnedProjects(db)].filter(([project]) => !before.has(project));
	for (const scopeId of new Set(back.map(([, scopeId]) => scopeId)))
		forgetExchangePositions(db, { stream: spaceStream(scopeId) });
	return counts;
}

/** Replaces the group's records with the last page's and keeps every removal notice. */
function replaceRecords(
	db: Database,
	authority: ProjectSpaceAuthority,
	pages: readonly ParsedPage[],
	at: string,
): { records: number; removals: number } {
	const last = pages.at(-1);
	if (!last) throw new Error("invalid_project_space_page");
	const key = [authority.coordinatorId, authority.groupId] as const;
	const insertRecord = db.prepare(
		`INSERT INTO project_space_records (coordinator_id, group_id, project_name, scope_id,
			approved_remotes_json, revision) VALUES (?, ?, ?, ?, ?, ?)`,
	);
	db.prepare("DELETE FROM project_space_records WHERE coordinator_id = ? AND group_id = ?").run(
		...key,
	);
	for (const record of last.records) {
		insertRecord.run(
			...key,
			record.projectName,
			record.scopeId,
			JSON.stringify(record.approvedRemotes),
			record.revision,
		);
	}
	const { cursor, removals } = persistChanges(db, authority, pages);
	recordAttempt(db, authority, at, { cursor, scopeIds: last.scopeIds });
	return { records: last.records.length, removals };
}

/**
 * Keeps the pages' removal notices and returns the change cursor they reach. Every change also
 * becomes a refile notice: the memories this device wrote for that Project follow its record.
 */
function persistChanges(
	db: Database,
	authority: ProjectSpaceAuthority,
	pages: readonly ParsedPage[],
): { cursor: number; removals: number } {
	const insertRemoval = db.prepare(
		`INSERT OR IGNORE INTO project_space_removals (coordinator_id, group_id, revision,
			project_name, scope_id) VALUES (?, ?, ?, ?, ?)`,
	);
	const insertRefile = db.prepare(
		`INSERT OR IGNORE INTO project_space_refiles (coordinator_id, group_id, revision,
			project_name) VALUES (?, ?, ?, ?)`,
	);
	let removals = 0;
	let cursor = readCursor(db, authority);
	for (const change of pages.flatMap((page) => page.changes)) {
		cursor = Math.max(cursor, change.revision);
		insertRefile.run(
			authority.coordinatorId,
			authority.groupId,
			change.revision,
			change.projectName,
		);
		// A change of only the approved remotes leaves and enters the same Space.
		if (!change.leftScopeId || change.leftScopeId === change.enteredScopeId) continue;
		removals += insertRemoval.run(
			authority.coordinatorId,
			authority.groupId,
			change.revision,
			change.projectName,
			change.leftScopeId,
		).changes;
	}
	return { cursor, removals };
}

/**
 * Keeps the changes read so far when a refresh stops at the page limit, so the next refresh starts
 * after them instead of reading the same pages again. The records stay as they were and the group
 * is not current until a refresh reaches the last page.
 */
function persistProgress(
	db: Database,
	authority: ProjectSpaceAuthority,
	pages: readonly ParsedPage[],
	at: string,
): void {
	const { cursor } = persistChanges(db, authority, pages);
	recordAttempt(db, authority, at, { error: TOO_MANY_PAGES });
	db.prepare(
		`UPDATE project_space_cache_state SET change_cursor = ?
		 WHERE coordinator_id = ? AND group_id = ?`,
	).run(cursor, authority.coordinatorId, authority.groupId);
}

async function fetchPages(
	fetchPage: ProjectSpacePageFetcher,
	groupId: string,
	startAfter: number,
): Promise<{ pages: ParsedPage[]; complete: boolean }> {
	const pages: ParsedPage[] = [];
	let afterRevision = startAfter;
	for (let index = 0; index < MAX_PAGES; index += 1) {
		const nonce = randomBytes(16).toString("hex");
		const page = parseProjectSpacePage(await fetchPage({ groupId, afterRevision, nonce }), nonce);
		pages.push(page);
		if (page.complete) return { pages, complete: true };
		const lastChange = page.changes.at(-1);
		if (!lastChange) throw new Error("invalid_project_space_page");
		afterRevision = lastChange.revision;
	}
	return { pages, complete: false };
}

/**
 * Refreshes one group's records. Every page must answer its own request. A failure keeps the old
 * rows but records the error, so a reader that asks for a current refresh does not get one.
 */
export async function refreshProjectSpaceCache(
	db: Database,
	authority: ProjectSpaceAuthority,
	fetchPage: ProjectSpacePageFetcher,
	// The clock `confirmedRecently` reads, so a confirmation's age is measured on one clock.
	now: () => string = () => new Date(Date.now()).toISOString(),
	// A read that was stopped stores nothing.
	signal?: AbortSignal,
): Promise<ProjectSpaceRefreshResult> {
	// Stamped when the read starts: the records are current as of then, not as of the reply.
	const at = now();
	try {
		const { pages, complete } = await fetchPages(
			fetchPage,
			authority.groupId,
			readCursor(db, authority),
		);
		signal?.throwIfAborted();
		if (!complete) {
			db.transaction(() => persistProgress(db, authority, pages, at)).immediate();
			return { status: "stale", error: TOO_MANY_PAGES };
		}
		const counts = db.transaction(() => persistPages(db, authority, pages, at)).immediate();
		return { status: "refreshed", ...counts, readAt: at };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// Nor does it count as a failed read, after which the last records would no longer count.
		if (!signal?.aborted) recordAttempt(db, authority, now(), { error: message });
		return { status: "stale", error: message };
	}
}

/** The group's cached records by Project name. */
export function readCachedProjectSpaces(
	db: Database,
	authority: ProjectSpaceAuthority,
): Map<string, CachedProjectSpace> {
	const rows = db
		.prepare(
			`SELECT project_name, scope_id, approved_remotes_json, revision FROM project_space_records
			 WHERE coordinator_id = ? AND group_id = ?`,
		)
		.all(authority.coordinatorId, authority.groupId) as Array<{
		project_name: string;
		scope_id: string;
		approved_remotes_json: string;
		revision: number;
	}>;
	return new Map(
		rows.map((row) => [
			row.project_name,
			{
				projectName: row.project_name,
				scopeId: row.scope_id,
				approvedRemotes: JSON.parse(row.approved_remotes_json) as string[],
				revision: row.revision,
			},
		]),
	);
}

/**
 * The Projects this group ever recorded, as far as this device read: those with a record now, and
 * those a change named, which stay here after their record is removed.
 */
export function readEverRecordedProjects(
	db: Database,
	{ coordinatorId, groupId }: ProjectSpaceAuthority,
): string[] {
	const tables = ["project_space_records", "project_space_refiles", "project_space_removals"];
	const named = tables.map(
		(table) => `SELECT project_name FROM ${table} WHERE coordinator_id = ? AND group_id = ?`,
	);
	return db
		.prepare(named.join(" UNION "))
		.pluck()
		.all(...tables.flatMap(() => [coordinatorId, groupId])) as string[];
}

/** Removal notices this device has not applied yet, oldest first. */
export function readPendingProjectSpaceRemovals(
	db: Database,
	authority: ProjectSpaceAuthority,
): ProjectSpaceRemoval[] {
	return (
		db
			.prepare(
				`SELECT revision, project_name, scope_id FROM project_space_removals
				 WHERE coordinator_id = ? AND group_id = ? AND applied_at IS NULL
				 ORDER BY revision, scope_id`,
			)
			.all(authority.coordinatorId, authority.groupId) as Array<{
			revision: number;
			project_name: string;
			scope_id: string;
		}>
	).map((row) => ({
		revision: row.revision,
		projectName: row.project_name,
		scopeId: row.scope_id,
	}));
}

/** When the group's records last refreshed successfully, or null if never or not since a failure. */
export function projectSpaceCacheConfirmedAt(
	db: Database,
	authority: ProjectSpaceAuthority,
): string | null {
	const row = db
		.prepare(
			`SELECT last_success_at, last_attempt_at, last_error FROM project_space_cache_state
			 WHERE coordinator_id = ? AND group_id = ?`,
		)
		.get(authority.coordinatorId, authority.groupId) as
		| { last_success_at: string | null; last_attempt_at: string; last_error: string | null }
		| undefined;
	// A failure records its error, which also covers a failure stamped with the success's time.
	if (!row?.last_success_at || row.last_error !== null) return null;
	if (row.last_success_at !== row.last_attempt_at) return null;
	return row.last_success_at;
}

/** When the group's records were last read, also without success, or null if they never were. */
export function projectSpaceCacheAttemptedAt(
	db: Database,
	{ coordinatorId, groupId }: ProjectSpaceAuthority,
): string | null {
	const attemptedAt = db
		.prepare(
			`SELECT last_attempt_at FROM project_space_cache_state
			 WHERE coordinator_id = ? AND group_id = ?`,
		)
		.pluck()
		.get(coordinatorId, groupId) as string | undefined;
	return attemptedAt ?? null;
}

/**
 * Refreshes every configured group from the coordinator. Without a coordinator URL there is
 * nothing to read, and each group records why, so nothing treats its records as current.
 */
export async function refreshConfiguredProjectSpaceCache(
	db: Database,
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
	options: { keysDir?: string | null; dbPath?: string; signal?: AbortSignal } = {},
): Promise<Map<string, ProjectSpaceRefreshResult>> {
	const results = new Map<string, ProjectSpaceRefreshResult>();
	if (!coordinatorEnabled(config)) return results;
	const remote = config.syncCoordinatorUrl.trim();
	const coordinatorId = authorityId(remote);
	for (const groupId of new Set(config.syncCoordinatorGroups.map((group) => group.trim()))) {
		if (!groupId) continue;
		const fetchPage: ProjectSpacePageFetcher = async (page) => {
			if (!remote) throw new Error("coordinator_url_required");
			const url = new URL(`${buildBaseUrl(remote).replace(/\/$/u, "")}${PROJECT_SPACES_PATH}`);
			url.searchParams.set("group_id", page.groupId);
			url.searchParams.set("after_revision", String(page.afterRevision));
			return signedCoordinatorGet(
				db,
				url.toString(),
				{ nonce: page.nonce },
				options.keysDir,
				options.dbPath,
				{
					signal: options.signal,
				},
			);
		};
		const authority = { coordinatorId, groupId };
		const result = await refreshProjectSpaceCache(
			db,
			authority,
			fetchPage,
			undefined,
			options.signal,
		);
		results.set(groupId, result);
	}
	return results;
}
