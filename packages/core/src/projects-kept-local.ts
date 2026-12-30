/**
 * The Projects whose new memories stay on this device although they look shared: a mapping on this
 * device names a Space for them, or earlier shared memories of theirs from this device are in one. With a
 * coordinator only its Project record files a memory (ADR 0009), so nothing else tells the owner
 * that other devices stopped receiving them. This only reads; it never changes where a memory goes.
 */
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import { MADE_HERE_WITHOUT_ORIGIN_SQL } from "./local-origin-claim.js";
import { readableMemorySql, readContextOf } from "./local-read-context.js";
import { inOneSnapshot } from "./memory-reads.js";
import { readCachedProjectSpaces } from "./project-space-cache.js";
import {
	decideProjectFiling,
	type ProjectFilingDecision,
	type ProjectHold,
	type ProjectNameSource,
	type SessionProjectEvidence,
	sessionProjectNameSource,
	sessionRemote,
} from "./project-space-filing.js";
import { configuredAuthorities, readProjectSpaceRules } from "./project-space-send.js";
import { LEGACY_SHARED_REVIEW_SCOPE_ID, LOCAL_DEFAULT_SCOPE_ID } from "./reserved-space-ids.js";
import { createOwnEvidenceScopeResolver } from "./scope-stamping.js";
import { shownSessionSql } from "./session-reads.js";
import type { MemoryStore } from "./store.js";

/** How far back a memory still counts as new. It bounds what the report reads on a large store. */
export const KEPT_LOCAL_WINDOW_DAYS = 30;

/** Why the newest of a Project's held memories stays. A refused Space is reported elsewhere. */
export type KeptLocalReason = Exclude<ProjectHold, "no_project" | "refused">;

export interface ProjectKeptLocal {
	project_name: string;
	/** Shared memories of the last `KEPT_LOCAL_WINDOW_DAYS` days that stayed on this device. */
	memories: number;
	newest_at: string;
	reason: KeptLocalReason;
	name_source: ProjectNameSource;
	/** The repository remote the name was derived from, which the record must approve. */
	remote: string | null;
}

interface HeldSessionRow extends SessionProjectEvidence {
	sessionId: number;
	memories: number;
	newestAt: string;
}

interface HeldSession {
	row: HeldSessionRow;
	project: string;
	reason: KeptLocalReason;
	nameSource: ProjectNameSource;
}

type Store = Pick<MemoryStore, "db" | "localReader" | "deviceId" | "spaceAccess">;

/**
 * A memory this device wrote: it names this device, or names none and is neither a received copy
 * nor an import. Takes the device's ID; without one, only the second test can pass.
 */
const WRITTEN_HERE_SQL = `(TRIM(memory_items.origin_device_id) = NULLIF(?, 'local')
	OR (${MADE_HERE_WITHOUT_ORIGIN_SQL}))`;

/**
 * This device's recent shared memories in Local only, counted by session. The `+` keeps SQLite on
 * the (scope_id, visibility, created_at) index, so it reads the window and not the whole store.
 */
export const RECENT_LOCAL_SESSIONS_SQL = (readable: string, shown: string) => `
	SELECT s.id AS sessionId, s.project AS project, s.git_remote AS gitRemote,
		s.metadata_json AS metadataJson, COUNT(*) AS memories,
		MAX(memory_items.created_at) AS newestAt
	FROM memory_items JOIN sessions s ON s.id = +memory_items.session_id AND ${shown}
	WHERE memory_items.scope_id = '${LOCAL_DEFAULT_SCOPE_ID}'
		AND memory_items.visibility = 'shared' AND memory_items.created_at >= ?
		AND memory_items.active = 1 AND ${WRITTEN_HERE_SQL}
		AND ${readable}
	GROUP BY +memory_items.session_id
	ORDER BY newestAt DESC, sessionId DESC`;

function recentLocalSessions(store: Store, since: string): HeldSessionRow[] {
	const context = readContextOf(store.db, store.localReader());
	const shown = shownSessionSql(context);
	const readable = readableMemorySql(context);
	return store.db
		.prepare(RECENT_LOCAL_SESSIONS_SQL(readable.sql, shown.sql))
		.all(...shown.params, since, store.deviceId, ...readable.params) as HeldSessionRow[];
}

/** The check capture applies, run once for each Project, name source and remote. */
function filingDecisions(store: Store, config: CoordinatorSyncConfig) {
	const access = store.spaceAccess();
	const groups = new Map<string, ReturnType<typeof readCachedProjectSpaces>>();
	const readRecords: typeof readCachedProjectSpaces = (db, authority) => {
		const records = groups.get(authority.groupId) ?? readCachedProjectSpaces(db, authority);
		groups.set(authority.groupId, records);
		return records;
	};
	const known = new Map<string, ProjectFilingDecision | null>();
	return (session: HeldSessionRow) => {
		const key = JSON.stringify([
			session.project,
			sessionProjectNameSource(session),
			sessionRemote(session),
		]);
		if (!known.has(key))
			known.set(key, decideProjectFiling(store.db, { ...access, session, config, readRecords }));
		return known.get(key) ?? null;
	};
}

/**
 * The sessions whose next memory would still stay here. A Project whose record was removed is left
 * out: an admin took it out of sharing, or moved it to a Space this device isn't in.
 */
function heldSessions(
	store: Store,
	rows: HeldSessionRow[],
	config: CoordinatorSyncConfig,
): HeldSession[] {
	const decide = filingDecisions(store, config);
	const rules = readProjectSpaceRules(store.db, configuredAuthorities(config), config);
	return rows.flatMap((row) => {
		const decision = decide(row);
		const project = row.project?.trim();
		const reason = decision?.hold;
		if (!project || !decision?.nameSource) return [];
		if (!reason || reason === "no_project" || reason === "refused") return [];
		if (reason === "no_record" && rules.everRecorded(project)) return [];
		return {
			row,
			project,
			reason,
			nameSource: decision.nameSource,
		};
	});
}

/**
 * Splits a Project's held sessions by this device's mappings. A session mapped to Local only is
 * kept here on purpose, so it is left out. `mapped` says whether a mapping names a Space.
 */
function mappedSessions(
	sessions: HeldSession[],
	resolve: ReturnType<typeof createOwnEvidenceScopeResolver>,
): { sessions: HeldSession[]; mapped: boolean } {
	let mapped = false;
	const kept = sessions.filter((session) => {
		const { mapping, scopeId } = resolve(session.row.sessionId);
		if (!mapping) return true;
		if (scopeId === LOCAL_DEFAULT_SCOPE_ID) return false;
		mapped ||= scopeId !== LEGACY_SHARED_REVIEW_SCOPE_ID;
		return true;
	});
	return { sessions: kept, mapped };
}

/**
 * The Projects with an earlier shared memory of this device's in a Space that it may still read.
 * One statement, so the withheld sessions are worked out once. `CROSS JOIN` keeps SQLite on each
 * Project's sessions instead of every memory in the store.
 */
export const EARLIER_SHARED_SQL = (readable: string, shown: string) => `
	SELECT DISTINCT s.project
	FROM sessions s CROSS JOIN memory_items ON memory_items.session_id = s.id
	WHERE s.project IN (SELECT value FROM json_each(?)) AND ${shown}
		AND +memory_items.active = 1 AND +memory_items.visibility = 'shared'
		AND +memory_items.scope_id NOT IN
			('${LOCAL_DEFAULT_SCOPE_ID}', '${LEGACY_SHARED_REVIEW_SCOPE_ID}')
		AND ${WRITTEN_HERE_SQL}
		AND ${readable}`;

function earlierShared(store: Store, projects: string[]): Set<string> {
	if (projects.length === 0) return new Set();
	const context = readContextOf(store.db, store.localReader());
	const shown = shownSessionSql(context);
	const readable = readableMemorySql(context);
	const found = store.db
		.prepare(EARLIER_SHARED_SQL(readable.sql, shown.sql))
		.pluck()
		.all(JSON.stringify(projects), ...shown.params, store.deviceId, ...readable.params);
	return new Set(found as string[]);
}

interface HeldProject {
	/** The held sessions that no mapping keeps here on purpose, newest first. */
	sessions: HeldSession[];
	newest: HeldSession;
	mapped: boolean;
}

function heldProject(
	held: HeldSession[],
	resolve: ReturnType<typeof createOwnEvidenceScopeResolver>,
): HeldProject | null {
	const kept = mappedSessions(held, resolve);
	const [newest] = kept.sessions;
	return newest ? { ...kept, newest } : null;
}

function projectReport({ sessions, newest }: HeldProject): ProjectKeptLocal {
	return {
		project_name: newest.project,
		memories: sessions.reduce((total, { row }) => total + row.memories, 0),
		newest_at: newest.row.newestAt,
		reason: newest.reason,
		name_source: newest.nameSource,
		// A record must approve the remote too, or a name from it would still stay here.
		remote: newest.nameSource === "remote" ? sessionRemote(newest.row) : null,
	};
}

function readProjectsKeptLocal(
	store: Store,
	config: CoordinatorSyncConfig,
	since: string,
): ProjectKeptLocal[] {
	const byProject = new Map<string, HeldSession[]>();
	// Newest first, so each Project's first session is its newest.
	for (const session of heldSessions(store, recentLocalSessions(store, since), config)) {
		const sessions = byProject.get(session.project);
		if (sessions) sessions.push(session);
		else byProject.set(session.project, [session]);
	}
	if (byProject.size === 0) return [];
	const resolve = createOwnEvidenceScopeResolver(store.db);
	const projects = [...byProject.values()].flatMap((held) => heldProject(held, resolve) ?? []);
	const unmapped = projects.filter(({ mapped }) => !mapped).map(({ newest }) => newest.project);
	const earlier = earlierShared(store, unmapped);
	return projects
		.filter(({ mapped, newest }) => mapped || earlier.has(newest.project))
		.map(projectReport);
}

/**
 * What a report depends on besides the memories: the groups, what this device may read now and the
 * records it caches. A cached report is only as current as this.
 */
export function keptLocalBasis(store: Store, config: CoordinatorSyncConfig): string {
	const readable = readableMemorySql(readContextOf(store.db, store.localReader()), "m");
	const records = configuredAuthorities(config).map((authority) => [
		...readCachedProjectSpaces(store.db, authority),
	]);
	return JSON.stringify([config.syncCoordinatorUrl, readable, records]);
}

/** Lists the Projects, newest first. Without a coordinator there are none. Reads only. */
export function listProjectsKeptLocal(
	store: Store,
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
	{ now = new Date() }: { now?: Date } = {},
): ProjectKeptLocal[] {
	if (!coordinatorEnabled(config)) return [];
	const since = new Date(now.getTime() - KEPT_LOCAL_WINDOW_DAYS * 86_400_000).toISOString();
	return inOneSnapshot(store.db, () => readProjectsKeptLocal(store, config, since));
}
