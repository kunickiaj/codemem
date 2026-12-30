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
import { repositoryIdentityFromMetadata } from "./project.js";
import {
	approvedRemoteForm,
	decideProjectFiling,
	type ProjectHold,
	type ProjectNameSource,
	type SessionProjectEvidence,
} from "./project-space-filing.js";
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
	/** The remotes the record approves now. Empty without a record. */
	approved_remotes: string[];
	/** The command an admin runs so that new memories file again, or null when none would. */
	command: string | null;
}

/** `set` replaces the record's remote list, so it names each approved remote and the new one. */
function setCommand(item: Omit<ProjectKeptLocal, "command">): string | null {
	const fixable = item.reason === "no_record" || item.reason === "remote_not_approved";
	if (!fixable || !item.space_id) return null;
	const remotes = [...item.approved_remotes, ...(item.remote ? [item.remote] : [])];
	return [
		"codemem coordinator project set",
		shellWord(item.project_name),
		shellWord(item.space_id),
		...remotes.flatMap((remote) => ["--remote", shellWord(remote)]),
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
	approvedRemotes: string[];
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

/** The sessions whose next memory would still stay here, by the check capture applies. */
function heldSessions(
	store: Store,
	rows: HeldSessionRow[],
	config: CoordinatorSyncConfig,
): HeldSession[] {
	const access = store.spaceAccess();
	const writable = new Map<string, boolean>();
	const canWrite = (scopeId: string) => {
		const known = writable.get(scopeId) ?? access.canWrite(scopeId);
		writable.set(scopeId, known);
		return known;
	};
	return rows.flatMap((row) => {
		const decision = decideProjectFiling(store.db, { ...access, canWrite, session: row, config });
		const project = row.project?.trim();
		const reason = decision?.hold;
		if (!project || !decision?.nameSource) return [];
		if (!reason || reason === "no_project" || reason === "refused") return [];
		return {
			row,
			project,
			reason,
			nameSource: decision.nameSource,
			recordScopeId: decision.record?.scopeId ?? null,
			approvedRemotes: decision.record?.approvedRemotes ?? [],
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

/**
 * One of this device's memories of the Project that is in a Space. `CROSS JOIN` keeps SQLite on the
 * Project's sessions, so it doesn't walk every memory in the store to find one.
 */
export const EARLIER_SPACE_SQL = `
	SELECT m.scope_id FROM sessions s CROSS JOIN memory_items m ON m.session_id = s.id
	WHERE s.project = ? AND m.active = 1
		AND m.scope_id NOT IN ('${LOCAL_DEFAULT_SCOPE_ID}', '${LEGACY_SHARED_REVIEW_SCOPE_ID}')
		AND COALESCE(+m.origin_device_id, '') IN ('', 'local', ?)
	LIMIT 1`;

function earlierSpace(store: Store, project: string): string | null {
	const scopeId = store.db.prepare(EARLIER_SPACE_SQL).pluck().get(project, store.deviceId) as
		| string
		| undefined;
	return scopeId?.trim() || null;
}

function sessionRemote(row: HeldSessionRow): string | null {
	return (
		approvedRemoteForm(row.gitRemote) ??
		approvedRemoteForm(repositoryIdentityFromMetadata(row.metadataJson))
	);
}

function spaceLabel(db: Database, scopeId: string | null): string | null {
	if (!scopeId) return null;
	const label = db
		.prepare("SELECT label FROM replication_scopes WHERE scope_id = ?")
		.pluck()
		.get(scopeId) as string | undefined;
	return label?.trim() || null;
}

function projectReport(
	store: Store,
	held: HeldSession[],
	resolve: ReturnType<typeof createReviewScopeResolver>,
): ProjectKeptLocal | null {
	const mapped = mappedSessions(held, resolve);
	const [newest] = mapped.sessions;
	if (!newest) return null;
	const shared = mapped.spaceId ?? earlierSpace(store, newest.project);
	if (!shared) return null;
	// Groups that disagree name no single Space.
	const spaceId = newest.reason === "groups_disagree" ? null : (newest.recordScopeId ?? shared);
	const item = {
		project_name: newest.project,
		memories: mapped.sessions.reduce((total, { row }) => total + row.memories, 0),
		newest_at: newest.row.newestAt,
		reason: newest.reason,
		name_source: newest.nameSource,
		space_id: spaceId,
		space_label: spaceLabel(store.db, spaceId),
		// A new record must approve the remote too, or a name from it would still stay here.
		remote: newest.nameSource === "remote" ? sessionRemote(newest.row) : null,
		approved_remotes: newest.approvedRemotes,
	};
	return { ...item, command: setCommand(item) };
}

function readProjectsKeptLocal(
	store: Store,
	config: CoordinatorSyncConfig,
	since: string,
): ProjectKeptLocal[] {
	const byProject = new Map<string, HeldSession[]>();
	// Newest first, so each Project's first session is its newest.
	for (const session of heldSessions(store, recentLocalSessions(store, since), config))
		byProject.set(session.project, [...(byProject.get(session.project) ?? []), session]);
	if (byProject.size === 0) return [];
	const resolve = createReviewScopeResolver(store.db);
	return [...byProject.values()].flatMap((held) => projectReport(store, held, resolve) ?? []);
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
