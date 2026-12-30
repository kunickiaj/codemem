/**
 * The Projects whose new memories stay on this device although they look shared: a mapping on this
 * device names a Space for them, or earlier memories of theirs from this device are in one. With a
 * coordinator only its Project record files a memory (ADR 0009), so nothing else tells the owner
 * that other devices stopped receiving them. This only reads; it never changes where a memory goes.
 */
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { readableMemorySql, readContextOf } from "./local-read-context.js";
import { inOneSnapshot } from "./memory-reads.js";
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
import { createReviewScopeResolver } from "./scope-stamping.js";
import { shownSessionSql } from "./session-reads.js";
import { shellWord } from "./shell-word.js";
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
	/** The Space the record, a mapping or earlier memories name, or null when several do. */
	space_id: string | null;
	space_label: string | null;
	/** The repository remote a name was derived from, which the record must approve. */
	remote: string | null;
	/** The command that gives a Project its first record, or null when none is safe to paste. */
	command: string | null;
}

/** A value that reads back unchanged from POSIX and fish quotes, and isn't read as an option. */
const pastes = (value: string) => !/^-|[\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);

/**
 * Only for a Project without a record. `set` replaces a record's remote list, and this device's
 * copy of an existing one may be old. With several groups the report can't tell which to name.
 */
function setCommand(
	item: Omit<ProjectKeptLocal, "command">,
	groupIds: readonly string[],
): string | null {
	const [groupId, ...others] = groupIds;
	if (item.reason !== "no_record" || !item.space_id || !groupId || others.length > 0) return null;
	const remote = item.remote ? [item.remote] : [];
	if (![item.project_name, item.space_id, groupId, ...remote].every(pastes)) return null;
	return [
		"codemem coordinator project set",
		shellWord(item.project_name),
		shellWord(item.space_id),
		...remote.flatMap((value) => ["--remote", shellWord(value)]),
		"--group",
		shellWord(groupId),
	].join(" ");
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
	recordScopeId: string | null;
}

type Store = Pick<MemoryStore, "db" | "localReader" | "deviceId" | "spaceAccess">;

/**
 * This device's recent shared memories in Local only, counted by session. The `+` keeps SQLite on
 * the (scope_id, visibility, created_at) index, so it reads the window and not the whole store.
 */
export const RECENT_LOCAL_SESSIONS_SQL = (readable: string, shown: string) => `
	SELECT s.id AS sessionId, s.project AS project, s.git_remote AS gitRemote,
		s.metadata_json AS metadataJson, COUNT(*) AS memories, MAX(m.created_at) AS newestAt
	FROM memory_items m JOIN sessions s ON s.id = +m.session_id AND ${shown}
	WHERE m.scope_id = '${LOCAL_DEFAULT_SCOPE_ID}' AND m.visibility = 'shared' AND m.created_at >= ?
		AND m.active = 1 AND COALESCE(+m.origin_device_id, '') IN ('', 'local', ?)
		AND ${readable}
	GROUP BY +m.session_id
	ORDER BY newestAt DESC, sessionId DESC`;

function recentLocalSessions(store: Store, since: string): HeldSessionRow[] {
	const context = readContextOf(store.db, store.localReader());
	const shown = shownSessionSql(context);
	const readable = readableMemorySql(context, "m");
	return store.db
		.prepare(RECENT_LOCAL_SESSIONS_SQL(readable.sql, shown.sql))
		.all(...shown.params, since, store.deviceId, ...readable.params) as HeldSessionRow[];
}

/** The check capture applies, run once for each Project, name source and remote. */
function filingDecisions(store: Store, config: CoordinatorSyncConfig) {
	const access = store.spaceAccess();
	const known = new Map<string, ProjectFilingDecision | null>();
	return (session: HeldSessionRow) => {
		const key = JSON.stringify([
			session.project,
			sessionProjectNameSource(session),
			sessionRemote(session),
		]);
		if (!known.has(key))
			known.set(key, decideProjectFiling(store.db, { ...access, session, config }));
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
			recordScopeId: decision.record?.scopeId ?? null,
		};
	});
}

/**
 * Splits a Project's held sessions by this device's mappings. A session mapped to Local only is
 * kept here on purpose, so it is left out. `spaceId` is the Space a mapping names, newest first.
 */
function mappedSessions(
	sessions: HeldSession[],
	resolve: ReturnType<typeof createReviewScopeResolver>,
): { sessions: HeldSession[]; spaceId: string | null } {
	let spaceId: string | null = null;
	const kept = sessions.filter((session) => {
		const { mapping, scopeId } = resolve(session.row.sessionId);
		if (!mapping) return true;
		if (scopeId === LOCAL_DEFAULT_SCOPE_ID) return false;
		if (scopeId !== LEGACY_SHARED_REVIEW_SCOPE_ID) spaceId ??= scopeId;
		return true;
	});
	return { sessions: kept, spaceId };
}

export const PROJECT_SESSIONS_SQL =
	"SELECT id, project FROM sessions WHERE project IN (SELECT value FROM json_each(?))";

/**
 * One of this device's memories in a session that is in a Space and that it may still read. `+`
 * keeps SQLite on the session's index.
 */
export const SESSION_SPACE_SQL = (readable: string, shown: string) => `
	SELECT m.scope_id FROM memory_items m JOIN sessions s ON s.id = m.session_id AND ${shown}
	WHERE m.session_id = ? AND +m.active = 1
		AND +m.scope_id NOT IN ('${LOCAL_DEFAULT_SCOPE_ID}', '${LEGACY_SHARED_REVIEW_SCOPE_ID}')
		AND COALESCE(+m.origin_device_id, '') IN ('', 'local', ?)
		AND ${readable}
	LIMIT 1`;

/** A Space holding an earlier memory of each Project, read in one pass over their sessions. */
function earlierSpaces(store: Store, projects: string[]): Map<string, string> {
	const found = new Map<string, string>();
	if (projects.length === 0) return found;
	const context = readContextOf(store.db, store.localReader());
	const shown = shownSessionSql(context);
	const readable = readableMemorySql(context, "m");
	const lookup = store.db.prepare(SESSION_SPACE_SQL(readable.sql, shown.sql)).pluck();
	const sessions = store.db.prepare(PROJECT_SESSIONS_SQL).all(JSON.stringify(projects)) as Array<{
		id: number;
		project: string;
	}>;
	for (const { id, project } of sessions) {
		if (found.has(project)) continue;
		const scopeId = lookup.get(...shown.params, id, store.deviceId, ...readable.params);
		if (typeof scopeId === "string" && scopeId.trim()) found.set(project, scopeId.trim());
	}
	return found;
}

function spaceLabel(db: Database, scopeId: string | null): string | null {
	if (!scopeId) return null;
	const label = db
		.prepare("SELECT label FROM replication_scopes WHERE scope_id = ?")
		.pluck()
		.get(scopeId) as string | undefined;
	return label?.trim() || null;
}

interface HeldProject {
	/** The held sessions that no mapping keeps here on purpose, newest first. */
	sessions: HeldSession[];
	newest: HeldSession;
	/** The Space a mapping names, or null without one. */
	spaceId: string | null;
}

function heldProject(
	held: HeldSession[],
	resolve: ReturnType<typeof createReviewScopeResolver>,
): HeldProject | null {
	const mapped = mappedSessions(held, resolve);
	const [newest] = mapped.sessions;
	return newest ? { ...mapped, newest } : null;
}

function projectReport(
	store: Store,
	{ sessions, newest }: HeldProject,
	shared: string,
	groupIds: readonly string[],
): ProjectKeptLocal {
	// Groups that disagree name no single Space.
	const spaceId = newest.reason === "groups_disagree" ? null : (newest.recordScopeId ?? shared);
	const item = {
		project_name: newest.project,
		memories: sessions.reduce((total, { row }) => total + row.memories, 0),
		newest_at: newest.row.newestAt,
		reason: newest.reason,
		name_source: newest.nameSource,
		space_id: spaceId,
		space_label: spaceLabel(store.db, spaceId),
		// A new record must approve the remote too, or a name from it would still stay here.
		remote: newest.nameSource === "remote" ? sessionRemote(newest.row) : null,
	};
	return { ...item, command: setCommand(item, groupIds) };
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
	const resolve = createReviewScopeResolver(store.db);
	const projects = [...byProject.values()].flatMap((held) => heldProject(held, resolve) ?? []);
	const earlier = earlierSpaces(
		store,
		projects.filter(({ spaceId }) => !spaceId).map(({ newest }) => newest.project),
	);
	const groupIds = configuredAuthorities(config).map(({ groupId }) => groupId);
	return projects.flatMap((project) => {
		const shared = project.spaceId ?? earlier.get(project.newest.project);
		return shared ? [projectReport(store, project, shared, groupIds)] : [];
	});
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
