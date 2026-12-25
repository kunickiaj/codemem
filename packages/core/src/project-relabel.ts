import { coordinatorConfigured } from "./coordinator-free-attestation.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { readCommittedSpaceAttachments } from "./opaque-project-assignment.js";
import { projectNameFromRemote, repositoryIdentitySql } from "./project.js";
import { ProjectChangeUnavailableError } from "./project-change-unavailable.js";
import { normalizeProjectLabel } from "./project-label.js";
import { columnExists, tableExists } from "./schema-lookups.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import type { MemoryStore } from "./store.js";

/**
 * Older memories carry a folder, worktree, or branch name as their Project even when the
 * session recorded its Git remote. Capture now names Projects after the remote. This finds the
 * stored history that would get another name the same way.
 *
 * It lists only sessions whose memories all stay on this device. Sync sends a memory's
 * session name, and a device that received a memory keeps its own session for it, so a renamed
 * shared memory could reach a third device under its old name. Shared memories wait for sync
 * to carry the memory's own name.
 *
 * Nothing here renames them (ADR 0011). A new name can file a session's later captures into a
 * Space, and would erase the evidence of names that already disagree.
 */

export type RelabelSkipReason = "named_on_purpose" | "space_move";

export interface ProjectRelabelChange {
	from: string | null;
	to: string;
	memoryCount: number;
}

export interface ProjectRelabelSkip {
	from: string | null;
	to: string;
	memoryCount: number;
	reason: RelabelSkipReason;
}

export interface ProjectRelabelPlan {
	changes: ProjectRelabelChange[];
	skipped: ProjectRelabelSkip[];
	sessionIds: number[];
}

/** A read-only connection is enough. A MemoryStore writes when it opens. */
type RelabelSource = Pick<MemoryStore, "db" | "deviceId">;

type CandidateRow = {
	id: number;
	session_id: number;
	memory_project: string | null;
	session_project: string | null;
	cwd: string | null;
	repository_identity: string;
};

type Session = {
	id: number;
	repository: string;
	from: string | null;
	to: string;
	memories: CandidateRow[];
	skip: RelabelSkipReason | null;
};

function remoteProjectName(identity: string): string | null {
	// A local path is a repository without a remote, or a remote on disk. Neither names a Project.
	if (identity.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(identity)) return null;
	if (/^file:/iu.test(identity)) return null;
	try {
		return projectNameFromRemote(identity);
	} catch {
		return null;
	}
}

/**
 * The checkout folder a session ran in. Capture named Projects after the checkout root, so a
 * parent or child folder's name was chosen by someone and is kept. A session started below the
 * root keeps its name too, which renames less but never overwrites a chosen name.
 */
function checkoutFolder(cwd: string | null): string[] {
	const name = cwd?.replaceAll("\\", "/").split("/").filter(Boolean).at(-1);
	return name ? [name] : [];
}

/**
 * Folder names of every checkout that recorded each repository. Worktrees of one repository
 * sometimes stored a sibling worktree's name, which is still a folder name nobody chose.
 */
function repositoryFolders(db: Database): Map<string, Set<string>> {
	const rows = db
		.prepare(
			`SELECT cwd, ${repositoryIdentitySql("metadata_json")} AS identity FROM sessions
			WHERE instr(metadata_json, 'codemem_repository_identity') > 0`,
		)
		.all() as Array<{ cwd: string | null; identity: string | null }>;
	const byRepository = new Map<string, Set<string>>();
	for (const row of rows) {
		if (!row.identity) continue;
		const names = byRepository.get(row.identity) ?? new Set<string>();
		for (const name of checkoutFolder(row.cwd)) names.add(name);
		byRepository.set(row.identity, names);
	}
	return byRepository;
}

/** A read-only open can't add a column that an older store lacks, so read it as empty instead. */
function memoryColumn(
	db: Database,
	table: string,
	name: "project" | "scope_id" | "deleted_at",
): string {
	return columnExists(db, "memory_items", name) ? `${table}.${name}` : "NULL";
}

/**
 * Memories this device wrote, in sessions whose every memory stays on this device. Another
 * device's copy changes only when the device that wrote it sends the new name. Without a
 * coordinator, shared memories in the device-local Space can still go to explicitly paired
 * devices, so those sessions stay as they are too.
 */
function readCandidates(store: RelabelSource): CandidateRow[] {
	const pairedWithoutCoordinator = !coordinatorConfigured(readCoordinatorSyncConfig());
	const project = memoryColumn(store.db, "m", "project");
	const deletedAt = memoryColumn(store.db, "m", "deleted_at");
	const otherScopeId = memoryColumn(store.db, "other", "scope_id");
	const rows = store.db
		.prepare(
			`SELECT m.id, m.session_id, ${project} AS memory_project, s.project AS session_project,
				s.cwd AS cwd, ${repositoryIdentitySql("s.metadata_json")} AS repository_identity
			FROM memory_items m
			JOIN sessions s ON s.id = m.session_id
			WHERE m.active = 1 AND ${deletedAt} IS NULL
				AND (COALESCE(TRIM(m.origin_device_id), '') IN ('', 'local') OR m.origin_device_id = ?)
				AND instr(s.metadata_json, 'codemem_repository_identity') > 0
				AND NOT EXISTS (
					SELECT 1 FROM memory_items other
					WHERE other.session_id = m.session_id
						AND (COALESCE(${otherScopeId}, '') <> ? OR (? = 1 AND other.visibility = 'shared'))
				)`,
		)
		.all(
			store.deviceId,
			LOCAL_DEFAULT_SCOPE_ID,
			pairedWithoutCoordinator ? 1 : 0,
		) as CandidateRow[];
	return rows.filter((row) => row.repository_identity);
}

/**
 * Names that committed Space moves depend on. Moves are recorded under the Space they left, and
 * finished moves leave no memories there, so every Space this device knows is checked. A move
 * of the Unassigned Project depends on memories having no name, recorded here as null.
 */
function committedSpaceMoveNames(db: Database): Set<string | null> {
	const knownScopes = tableExists(db, "replication_scopes")
		? "SELECT scope_id FROM replication_scopes UNION "
		: "";
	const scopeIds = db
		.prepare(
			`${knownScopes}SELECT DISTINCT ${memoryColumn(db, "memory_items", "scope_id")} FROM memory_items`,
		)
		.pluck()
		.all() as Array<string | null>;
	const names = new Set<string | null>();
	for (const scopeId of scopeIds) {
		for (const attachment of readCommittedSpaceAttachments(db, scopeId)) {
			if (!attachment.named) continue;
			names.add(normalizeProjectLabel(attachment.projectName));
		}
	}
	return names;
}

function memoryLabel(row: CandidateRow, session: Pick<Session, "from">): string | null {
	return normalizeProjectLabel(row.memory_project) ?? session.from;
}

function collectSessions(rows: CandidateRow[]): Session[] {
	const sessions = new Map<number, Session>();
	for (const row of rows) {
		const to = remoteProjectName(row.repository_identity);
		if (!to) continue;
		const session = sessions.get(row.session_id) ?? {
			id: row.session_id,
			repository: row.repository_identity,
			from: normalizeProjectLabel(row.session_project),
			to,
			memories: [],
			skip: null,
		};
		sessions.set(row.session_id, session);
		session.memories.push(row);
	}
	return [...sessions.values()];
}

/**
 * An empty name, a checkout's folder name, or a worktree-style `<remote name>-<suffix>` name came
 * from where the session ran. Any other name someone chose, such as a note filed under another
 * repository.
 */
function chosenName(label: string | null, to: string, checkoutFolders: Set<string>): boolean {
	if (label === null || label === to) return false;
	return !checkoutFolders.has(label) && !label.startsWith(`${to}-`);
}

/** Why a session keeps its names, or null when its remote gives it another. */
function skipReason(
	session: Session,
	movedNames: Set<string | null>,
	checkoutFolders: Set<string>,
): RelabelSkipReason | null {
	const labels = new Set(session.memories.map((row) => memoryLabel(row, session)));
	labels.add(session.from);
	if ([...labels].some((label) => chosenName(label, session.to, checkoutFolders))) {
		return "named_on_purpose";
	}
	labels.add(session.to);
	if ([...labels].some((label) => movedNames.has(label))) return "space_move";
	return null;
}

/** Peers receive the session's name, so every memory changes when the session's name does. */
function changedMemories(session: Session): CandidateRow[] {
	if (session.from !== session.to) return session.memories;
	return session.memories.filter((row) => memoryLabel(row, session) !== session.to);
}

function groupSessions(store: RelabelSource): Session[] {
	const movedNames = committedSpaceMoveNames(store.db);
	const checkoutFolders = repositoryFolders(store.db);
	return collectSessions(readCandidates(store))
		.filter((session) => changedMemories(session).length > 0)
		.map((session) => ({
			...session,
			skip: skipReason(session, movedNames, checkoutFolders.get(session.repository) ?? new Set()),
		}));
}

function summarize(sessions: Session[]): ProjectRelabelPlan {
	const changes = new Map<string, ProjectRelabelChange>();
	const skipped = new Map<string, ProjectRelabelSkip>();
	for (const session of sessions) {
		const key = `${session.from ?? ""}\u0000${session.to}\u0000${session.skip ?? ""}`;
		const memoryCount = changedMemories(session).length;
		if (session.skip) {
			const skip = skipped.get(key);
			if (skip) skip.memoryCount += memoryCount;
			else
				skipped.set(key, { from: session.from, to: session.to, memoryCount, reason: session.skip });
			continue;
		}
		const change = changes.get(key);
		if (change) change.memoryCount += memoryCount;
		else changes.set(key, { from: session.from, to: session.to, memoryCount });
	}
	const byCount = (a: { memoryCount: number }, b: { memoryCount: number }) =>
		b.memoryCount - a.memoryCount;
	return {
		changes: [...changes.values()].sort(byCount),
		skipped: [...skipped.values()].sort(byCount),
		sessionIds: sessions.filter((session) => !session.skip).map((session) => session.id),
	};
}

/** What naming Projects after their remotes would change. Reads only. */
export function planProjectRelabel(store: RelabelSource): ProjectRelabelPlan {
	return summarize(groupSessions(store));
}

/**
 * Kept for clients that already call it. Returns a plan that changes no name, such as one where
 * every session keeps its own, and refuses any other. Never writes.
 */
export function applyProjectRelabel(store: MemoryStore): ProjectRelabelPlan {
	const plan = planProjectRelabel(store);
	if (plan.changes.length > 0) throw new ProjectChangeUnavailableError();
	return plan;
}
