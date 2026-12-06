import {
	closeSync,
	constants,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	openSync,
	rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { unassignedProjectIdentity } from "./coordinator-project-moves.js";
import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import { type Database, tableExists } from "./db.js";
import { verifiedLocalKeyId } from "./device-retirement.js";
import {
	legacySourceTransportScopes,
	readCommittedAttachmentKeys,
	readCommittedLegacyAssignment,
} from "./legacy-source-history-store.js";
import {
	canClaimLocalOrigin,
	claimLocalOrigin,
	hasUnattributedOrigin,
} from "./local-origin-claim.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { copyScopeKey, duplicatedCopyKeys } from "./memory-copy-lookups.js";
import { getVerifiedMemorySource, memorySourceNamespace } from "./memory-source-identity.js";
import {
	readCommittedSpaceAttachments,
	readPrivateProjectAssignment,
} from "./opaque-project-assignment.js";
import {
	listProjectBoundaryMigrationRecords,
	recordProjectBoundaryMigration,
} from "./project-boundary-migration-records.js";
import { reconcilePreviouslyPulledProjectMove } from "./project-move-arrival.js";
import {
	canonicalRepositoryProjectIdentity,
	readRepositoryIdentitySnapshot,
	repositoryIdentitiesByWorkspace,
	repositoryIdentityForWorkspace,
	withRepositoryMappingAliasesFromIdentities,
} from "./repository-mapping-aliases.js";
import {
	getEffectiveCachedScopeAuthorization,
	pinnedKeyBinding,
} from "./scope-membership-cache-read.js";
import { resolveProjectScope } from "./scope-resolution.js";
import type { MemoryStore } from "./store.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import type { RecordScopeReassignmentInput } from "./sync-replication.js";
import { TransferPausedError } from "./transitioned-transfer-window.js";
import { canonicalWorkspaceIdentity } from "./workspace-identity.js";

type Move = { source_scope_id: string; boundary_scope_id: string };
type Authority = { groupId: string; coordinatorId: string };
type ProjectMapping = {
	id: number;
	workspace_identity: string | null;
	project_pattern: string;
	scope_id: string;
	source: string;
	priority: number;
	updated_at: string;
};
type MemoryEvidence = {
	id: number;
	cwd: string | null;
	project: string | null;
	git_remote: string | null;
	metadata_json: string | null;
	workspace_id: string | null;
	origin_device_id: string | null;
};
const MOVE_MAPPING = "project_boundary_migration";
const BATCH_SIZE = 200;

export function parseProjectMoves(body: unknown, groupId: string): Move[] {
	const moves = (body as { moves?: unknown } | null)?.moves;
	if (!Array.isArray(moves)) throw new Error("Coordinator Project moves response invalid.");
	return moves.flatMap((move) => {
		if (move?.version !== 1 || move.group_id !== groupId) return [];
		const { source_scope_id, boundary_scope_id } = move;
		if (
			typeof source_scope_id !== "string" ||
			!source_scope_id ||
			source_scope_id.trim() !== source_scope_id ||
			typeof boundary_scope_id !== "string" ||
			!/^managed-project:[a-f0-9]{64}$/u.test(boundary_scope_id)
		)
			return [];
		return [{ source_scope_id, boundary_scope_id }];
	});
}

export function recordedRepositories(db: Database) {
	return repositoryIdentitiesByWorkspace(db, {
		repositoryIdentitySnapshot: { ...readRepositoryIdentitySnapshot(db), workspaces: [] },
	});
}

const MEMORY_EVIDENCE = `SELECT m.id, s.cwd, COALESCE(m.project, s.project) AS project, s.git_remote,
 s.metadata_json, m.workspace_id, m.origin_device_id
 FROM memory_items m LEFT JOIN sessions s ON m.session_id = s.id
 WHERE m.scope_id = ? AND m.active = 1 AND m.deleted_at IS NULL`;

function localProject(row: MemoryEvidence, repos: ReadonlyMap<string, string>, source: string) {
	const cwd = row.cwd?.startsWith(SYNC_BOOTSTRAP_CWD_PREFIX) ? null : row.cwd;
	const identity = canonicalWorkspaceIdentity({
		cwd,
		project: row.project,
		gitRemote: row.git_remote,
		repositoryIdentity: repositoryIdentityForWorkspace(repos, {
			cwd,
			gitRemote: row.git_remote,
			metadataJson: row.metadata_json,
		}),
		workspaceId: row.workspace_id === "shared:default" ? null : row.workspace_id,
	});
	if (identity.source !== "unmapped")
		return canonicalRepositoryProjectIdentity(repos, identity.value);
	return row.project?.trim() ? null : unassignedProjectIdentity(source);
}

function authorizedBoundary(db: Database, scopeId: string, authority?: Authority) {
	const self = db.prepare("SELECT device_id, public_key FROM sync_device").get() as
		| { device_id: string; public_key: string }
		| undefined;
	if (!self) return null;
	const proof = getEffectiveCachedScopeAuthorization(db, {
		scopeId,
		deviceId: self.device_id,
		expectedPublicKey: self.public_key,
		authority,
	});
	if (
		!proof.authorized ||
		proof.scope?.kind !== "managed_project" ||
		proof.scope.authority_type !== "coordinator"
	)
		return null;
	if (
		authority &&
		(proof.scope.group_id !== authority.groupId ||
			proof.scope.coordinator_id !== authority.coordinatorId)
	)
		return null;
	return self.device_id;
}

function isOlderScope(db: Database, source: string, authority: Authority) {
	return (
		db
			.prepare(`SELECT 1 FROM replication_scopes WHERE scope_id = ? AND coordinator_id = ?
	 AND group_id = ? AND authority_type = 'coordinator' AND status = 'active'
		 AND kind NOT IN ('managed_project', 'personal')
		 AND scope_id NOT IN ('local-default', 'legacy-shared-review')
	 AND scope_id NOT LIKE 'personal:%' AND scope_id NOT LIKE 'managed-project:%'`)
			.get(source, authority.coordinatorId, authority.groupId) !== undefined
	);
}

function matchingProject(
	db: Database,
	move: Move,
	groupId: string,
	mappings: ProjectMapping[],
	repos: ReadonlyMap<string, string>,
) {
	const source = move.source_scope_id;
	const matches = (project: string) =>
		managedProjectScopeId(groupId, project) === move.boundary_scope_id;
	const projects = new Set(
		mappings.flatMap(({ workspace_identity }) =>
			workspace_identity ? canonicalRepositoryProjectIdentity(repos, workspace_identity) : [],
		),
	);
	const project = [...projects].find(matches);
	if (project) return project;
	for (const row of db.prepare(MEMORY_EVIDENCE).iterate(source) as Iterable<MemoryEvidence>) {
		const identity = localProject(row, repos, source);
		if (identity && matches(identity)) return identity;
	}
	// An empty older scope can have an Unassigned boundary, but has no local history to move.
	return null;
}

/** Called in the cache write transaction before peers can use a newly issued boundary proof. */
export function adoptProjectMoves(
	db: Database,
	authority: Authority,
	moves: readonly Move[],
	{ remapProjects }: { remapProjects: boolean },
) {
	if (!moves.length) return;
	const previous = new Map(
		listProjectBoundaryMigrationRecords(db).map((row) => [row.boundaryScopeId, row]),
	);
	const eligible = moves.filter(({ boundary_scope_id: id }) =>
		authorizedBoundary(db, id, authority),
	);
	if (!eligible.length) return;
	const repos = remapProjects ? recordedRepositories(db) : null;
	for (const move of eligible) {
		const { source_scope_id: source, boundary_scope_id: boundary } = move;
		const existing = previous.get(boundary);
		if (existing && (existing.state !== "committed" || existing.sourceScopeId !== source))
			throw new Error("Local Project move conflicts with an existing record.");
		// Record receive-only moves too. The cache transaction also publishes the
		// proof, so a peer cannot pull a new boundary before this record is visible.
		if (!existing) {
			previous.set(boundary, recordLocalMove(db, source, boundary));
			reconcilePreviouslyPulledProjectMove(db, source, boundary);
		}
		if (!repos || !isOlderScope(db, source, authority)) continue;
		planProjectRemap(db, move, authority.groupId, repos)?.();
	}
}

/** Prepares the mapping write without changing the store. Apply it in the same transaction. */
export function planProjectRemap(
	db: Database,
	move: Move,
	groupId: string,
	repos: ReadonlyMap<string, string>,
	knownProject?: string,
) {
	const { source_scope_id: source, boundary_scope_id: boundary } = move;
	const mappings = db
		.prepare(`SELECT id, workspace_identity, project_pattern, scope_id, source,
		priority, updated_at FROM project_scope_mappings ORDER BY id`)
		.all() as ProjectMapping[];
	const project = knownProject ?? matchingProject(db, move, groupId, mappings, repos);
	if (!project) return;
	const aliases = mappings.filter(
		(row) =>
			row.workspace_identity &&
			canonicalRepositoryProjectIdentity(repos, row.workspace_identity) === project,
	);
	if (
		aliases.some(
			(row) => row.scope_id !== source && (knownProject === undefined || row.scope_id !== boundary),
		)
	)
		return;
	const current = resolveProjectScope({
		repositoryIdentity: project,
		mappings: withRepositoryMappingAliasesFromIdentities(mappings, repos),
	});
	const recoveringMapping =
		knownProject !== undefined &&
		(current.reason === "local_default" || current.scopeId === boundary);
	if (
		project !== unassignedProjectIdentity(source) &&
		current.scopeId !== source &&
		!recoveringMapping &&
		(current.mapping || !hasSourcePatternMatch(db, source, project, mappings, repos))
	)
		return;
	return () => replaceProjectMapping(db, boundary, project, aliases);
}

function hasSourcePatternMatch(
	db: Database,
	source: string,
	project: string,
	mappings: ProjectMapping[],
	repos: ReadonlyMap<string, string>,
) {
	const own = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	for (const row of db.prepare(MEMORY_EVIDENCE).iterate(source) as Iterable<MemoryEvidence>) {
		if (row.origin_device_id !== own || localProject(row, repos, source) !== project) continue;
		const resolved = resolveProjectScope({
			repositoryIdentity: project,
			cwd: row.cwd,
			project: row.project,
			workspaceId: row.workspace_id,
			mappings,
		});
		if (resolved.scopeId === source) return true;
	}
	return false;
}

function recordLocalMove(db: Database, source: string, boundary: string) {
	// This committed local record is also the recipient reconciler hold until
	// the admin's recipient transaction clears it.
	const record = {
		sourceScopeId: source,
		boundaryScopeId: boundary,
		state: "committed" as const,
		generation: 1,
		additionalSourceScopeIds: [],
	};
	if (!recordProjectBoundaryMigration(db, record))
		throw new Error("Local Project move conflicts with an existing record.");
	return record;
}

function replaceProjectMapping(
	db: Database,
	boundary: string,
	project: string,
	replaced: ProjectMapping[],
) {
	const remove = db.prepare("DELETE FROM project_scope_mappings WHERE id = ?");
	for (const row of replaced) remove.run(row.id);
	const now = new Date().toISOString();
	db.prepare(`INSERT INTO project_scope_mappings
	 (workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at)
	 VALUES (?, ?, ?, 0, ?, ?, ?)`).run(project, project, boundary, MOVE_MAPPING, now, now);
}

export function projectMoveSourceCounts(db: Database) {
	const sources = new Set(
		listProjectBoundaryMigrationRecords(db)
			.filter((move) => move.state === "committed")
			.map((move) => move.sourceScopeId),
	);
	if (!sources.size) return [];
	const count = db.prepare("SELECT count(*) FROM memory_items WHERE scope_id = ?").pluck();
	return [...sources].sort().map((source_scope_id) => ({
		source_scope_id,
		remaining_rows: Number(count.get(source_scope_id)),
	}));
}

export function projectMoveBackupInfo(db: Database) {
	if (db.memory || !db.name) return null;
	const path = `${db.name}.before-project-moves.sqlite`;
	const info = lstatSync(path, { throwIfNoEntry: false });
	return info?.isFile() ? { path, size_bytes: info.size } : null;
}

function safeExistingBackup(path: string): boolean {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return false;
	if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.size === 0)
		throw new Error("Project move backup is not a private, regular file.");
	return true;
}

async function ensureBackup(db: Database) {
	if (db.memory || !db.name) throw new Error("Project moves require a file-backed database.");
	const backup = `${db.name}.before-project-moves.sqlite`;
	if (safeExistingBackup(backup)) {
		syncBackupPath(dirname(backup));
		return;
	}
	const directory = mkdtempSync(join(dirname(db.name), ".project-move-backup-"));
	const temporary = join(directory, "store.sqlite");
	try {
		closeSync(openSync(temporary, "wx", 0o600));
		await db.backup(temporary);
		syncBackupPath(temporary);
		try {
			linkSync(temporary, backup);
		} catch (error) {
			if (
				!(
					error instanceof Error &&
					"code" in error &&
					error.code === "EEXIST" &&
					safeExistingBackup(backup)
				)
			)
				throw error;
		}
		syncBackupPath(dirname(backup));
	} finally {
		rmSync(directory, { recursive: true });
	}
}

function syncBackupPath(path: string): void {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function pendingMoves(db: Database) {
	const pinned = legacySourceTransportScopes(db);
	return listProjectBoundaryMigrationRecords(db).flatMap((move) => {
		if (move.state !== "committed" || pinned?.has(move.sourceScopeId)) return [];
		const project = db
			.prepare(`SELECT workspace_identity FROM project_scope_mappings
		 WHERE scope_id = ? AND source = ? LIMIT 1`)
			.pluck()
			.get(move.boundaryScopeId, MOVE_MAPPING);
		return typeof project === "string" ? [{ ...move, project }] : [];
	});
}

export type OutgoingProjectMoveCheck = (sourceScopeId: string, memoryId: number) => boolean;

/** Share repository evidence within one window. Most windows never need it. */
export function createOutgoingProjectMoveCheck(db: Database): OutgoingProjectMoveCheck {
	let repositories: ReadonlyMap<string, string> | undefined;
	return (sourceScopeId, memoryId) =>
		isOutgoingProjectMovePending(db, sourceScopeId, memoryId, () => {
			repositories ??= recordedRepositories(db);
			return repositories;
		});
}

/** A mapped local copy still needs restamping before it can leave this device. */
function isOutgoingProjectMovePending(
	db: Database,
	sourceScopeId: string,
	memoryId: number,
	readRepositories: () => ReadonlyMap<string, string>,
): boolean {
	if (
		sourceScopeId === "local-default" ||
		sourceScopeId.startsWith("personal:") ||
		sourceScopeId.startsWith("managed-project:") ||
		!tableExists(db, "project_boundary_migrations")
	)
		return false;
	const projects = db
		.prepare(
			`SELECT mapping.workspace_identity
		 FROM project_boundary_migrations AS move
		 JOIN project_scope_mappings AS mapping ON mapping.scope_id = move.boundary_scope_id
		 WHERE move.source_scope_id = ? AND move.state = 'committed' AND mapping.source = ?`,
		)
		.pluck()
		.all(sourceScopeId, MOVE_MAPPING) as string[];
	if (!projects.length) return false;
	const row = db.prepare(`${MEMORY_EVIDENCE} AND m.id = ?`).get(sourceScopeId, memoryId) as
		| MemoryEvidence
		| undefined;
	if (!row) return false;
	const self = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	if (typeof self !== "string" || !restampOriginMatches(db, row, self, canClaimLocalOrigin))
		return false;
	const project = localProject(row, readRepositories(), sourceScopeId);
	return project !== null && projects.includes(project);
}

export function hasLocalProjectMoves(db: Database): boolean {
	return mayHaveLocalMoveRows(db, pendingMoves(db));
}

type PendingMove = ReturnType<typeof pendingMoves>[number];

function mayHaveLocalMoveRows(db: Database, moves: PendingMove[]): boolean {
	if (moves.length === 0) return false;
	const hasRows = db.prepare(`SELECT 1 FROM memory_items WHERE scope_id = ? AND active = 1
		AND deleted_at IS NULL AND (origin_device_id = (SELECT device_id FROM sync_device LIMIT 1)
		OR COALESCE(TRIM(origin_device_id), '') IN ('', 'local')) LIMIT 1`);
	return moves.some(({ sourceScopeId }) => hasRows.get(sourceScopeId) !== undefined);
}

function needsAttention(db: Database): boolean {
	return (
		db.prepare("SELECT phase FROM sync_daemon_state WHERE id = 1").pluck().get() ===
		"needs_attention"
	);
}

function restampOriginMatches(
	db: Database,
	row: MemoryEvidence,
	deviceId: string,
	claim: (db: Database, memoryId: number, deviceId: string) => boolean,
): boolean {
	return (
		row.origin_device_id === deviceId ||
		(hasUnattributedOrigin(row.origin_device_id) && claim(db, row.id, deviceId))
	);
}

function canContinue(store: MemoryStore, move: PendingMove) {
	const { db } = store;
	if (legacySourceTransportScopes(db)?.has(move.sourceScopeId)) return false;
	if (needsAttention(db) || authorizedBoundary(db, move.boundaryScopeId) !== store.deviceId)
		return false;
	return (
		db
			.prepare(`SELECT 1 FROM project_scope_mappings
	 WHERE workspace_identity = ? AND scope_id = ? AND source = ?`)
			.get(move.project, move.boundaryScopeId, MOVE_MAPPING) !== undefined
	);
}

function moveBatch(
	store: MemoryStore,
	move: PendingMove,
	repos: ReadonlyMap<string, string>,
	after: number,
) {
	const { db } = store;
	return db
		.transaction(() => {
			if (!canContinue(store, move)) return null;
			const rows = db
				.prepare(`${MEMORY_EVIDENCE}
		 AND m.id > ? AND (m.origin_device_id = ? OR COALESCE(TRIM(m.origin_device_id), '') IN ('', 'local'))
		 ORDER BY m.id LIMIT ?`)
				.all(move.sourceScopeId, after, store.deviceId, BATCH_SIZE) as MemoryEvidence[];
			for (const row of rows) {
				if (localProject(row, repos, move.sourceScopeId) !== move.project) continue;
				if (!restampOriginMatches(db, row, store.deviceId, claimLocalOrigin)) continue;
				store.reassignMemoryScope(row.id, move.boundaryScopeId);
			}
			return rows.length === BATCH_SIZE ? (rows.at(-1)?.id ?? null) : null;
		})
		.immediate();
}

/** Restarting scans what still carries the source; a completed row needs no progress cursor. */
export async function restampLocalProjectMoves(
	store: MemoryStore,
	yieldBatch: () => Promise<void> = setImmediate,
) {
	const { db } = store;
	const moves = pendingMoves(db);
	if (!mayHaveLocalMoveRows(db, moves) || needsAttention(db)) return;
	await ensureBackup(db);
	const repos = recordedRepositories(db);
	for (const move of moves) {
		let after = moveBatch(store, move, repos, 0);
		while (after !== null) {
			await yieldBatch();
			after = moveBatch(store, move, repos, after);
		}
	}
}

type NamedAttachmentStore = Pick<MemoryStore, "db" | "deviceId">;
type NamedReassignmentWriter = (db: Database, options: RecordScopeReassignmentInput) => unknown;
type NamedMoveCounts = {
	/** Rows this device wrote, moved with an op so older peers learn the new Project. */
	moved: number;
	/** Rows from other devices, filed under the Project here without a new op. */
	relabeled: number;
	/** Otherwise eligible rows with a same-key sibling in the source scope. */
	duplicateCopy: number;
	conflictingName: number;
};
type NamedSourceRow = {
	id: number;
	import_key: string;
	origin_device_id: string | null;
	project: string | null;
	session_project: string | null;
	session_user: string | null;
	session_tool_version: string | null;
	session_cwd: string | null;
};

function canWriteNamedAttachment(
	{ db, deviceId }: NamedAttachmentStore,
	key: AttachmentKey,
): boolean {
	if (needsAttention(db) || !verifiedLocalKeyId(db, deviceId)) return false;
	const coordinatorId = db
		.prepare<[string], string | null>(
			"SELECT coordinator_id FROM replication_scopes WHERE scope_id = ?",
		)
		.pluck()
		.get(key.sourceScopeId);
	if (!coordinatorId) return false;
	const authority = { groupId: key.groupId, coordinatorId };
	const publicKey = db
		.prepare<[string], string>("SELECT public_key FROM sync_device WHERE device_id = ?")
		.pluck()
		.get(deviceId);
	return (
		!!publicKey &&
		isOlderScope(db, key.sourceScopeId, authority) &&
		getEffectiveCachedScopeAuthorization(db, {
			scopeId: key.sourceScopeId,
			deviceId,
			expectedPublicKey: publicKey,
			authority,
		}).authorized &&
		authorizedBoundary(db, key.destinationScopeId, authority) === deviceId
	);
}

function readyNamedAssignment(store: NamedAttachmentStore, key: AttachmentKey) {
	const ready = readReadyNamedAssignment(store, key);
	if (!ready) throw new Error("named_attachment_unavailable");
	return ready;
}

/**
 * Where an arrival under an older Space belongs once its named Project has committed on
 * this device. Old clients keep sending under the Space after the move, to the same
 * people, so filing the arrival here needs no other check.
 */
export function namedArrivalScope(
	store: NamedAttachmentStore,
	sourceScopeId: string | null,
	projectName: unknown,
): string | null {
	if (typeof projectName !== "string" || !projectName.trim()) return null;
	const key = committedNamedKey(store.db, sourceScopeId, projectName);
	if (!key || !readReadyNamedAssignment(store, key)) return null;
	return key.destinationScopeId;
}

/**
 * The committed Project in which this device already filed a copy of the memory, under this Space.
 * This covers the Unassigned Project, whose copies have no name to resolve.
 */
export function filedArrivalScope(
	store: NamedAttachmentStore,
	sourceScopeId: string | null,
	entityId: string,
): string | null {
	const destinations = readCommittedSpaceAttachments(store.db, sourceScopeId)
		.filter((attachment) => attachment.named && readReadyNamedAssignment(store, attachment.key))
		.map((attachment) => attachment.key.destinationScopeId);
	if (!destinations.length) return null;
	const stored = store.db
		.prepare<[string], string | null>(
			"SELECT DISTINCT scope_id FROM memory_items WHERE import_key = ?",
		)
		.pluck()
		.all(entityId);
	return destinations.find((scopeId) => stored.includes(scopeId)) ?? null;
}

/** Where a memory sent under an older Space belongs on this device, or null to keep the Space. */
export function arrivalDestination(
	store: NamedAttachmentStore,
	sourceScopeId: string | null,
	entityId: string,
	projectName: unknown,
): string | null {
	return (
		namedArrivalScope(store, sourceScopeId, projectName) ??
		filedArrivalScope(store, sourceScopeId, entityId)
	);
}

/** Resolve a committed move from the name this device holds, as initiator or participant. */
function committedNamedKey(db: Database, sourceScopeId: string | null, projectName: unknown) {
	if (projectName !== null && typeof projectName !== "string") return null;
	const name = typeof projectName === "string" ? normalizedName(projectName) : null;
	const match = readCommittedSpaceAttachments(db, sourceScopeId).find(
		(attachment) => attachment.named && attachment.projectName === name,
	);
	return match?.key ?? null;
}

/**
 * The committed Project for a stored name in an older Space, whether or not this device is in it.
 * Null when the Space has no committed move for that name. Null names the Unassigned Project.
 */
export function committedNamedDestination(
	db: Database,
	sourceScopeId: string | null,
	projectName: unknown,
): string | null {
	return committedNamedKey(db, sourceScopeId, projectName)?.destinationScopeId ?? null;
}

function readReadyNamedAssignment(store: NamedAttachmentStore, key: AttachmentKey) {
	const privateAssignment = readPrivateProjectAssignment(store.db, key);
	const committed = readCommittedLegacyAssignment(store.db, key);
	if (
		!privateAssignment ||
		!committed?.participantDeviceIds.includes(store.deviceId) ||
		!canWriteNamedAttachment(store, key)
	)
		return null;
	return {
		...privateAssignment,
		proof: {
			attempt_id: key.attemptId,
			assignment_id: key.assignmentId,
			source_generation: committed.sourceGeneration,
		},
	};
}

function namedSourceRows({ db }: NamedAttachmentStore, source: string, after: number) {
	return db
		.prepare<[string, number, number], NamedSourceRow>(
			`SELECT m.id, m.import_key, m.origin_device_id, m.project,
			s.project AS session_project, s.user AS session_user,
			s.tool_version AS session_tool_version, s.cwd AS session_cwd
		FROM memory_items m JOIN sessions s ON s.id = m.session_id
		WHERE m.scope_id = ? AND m.id > ? AND m.active = 1 AND m.deleted_at IS NULL
			AND m.visibility = 'shared' AND m.import_key IS NOT NULL
		ORDER BY m.id LIMIT ?`,
		)
		.all(source, after, BATCH_SIZE);
}

function normalizedName(value: string | null): string | null {
	return value?.trim().normalize("NFC") || null;
}

function isSyntheticSession(row: NamedSourceRow): boolean {
	return (
		row.session_user === "sync" ||
		row.session_tool_version === "sync_replication" ||
		Boolean(row.session_cwd?.startsWith(SYNC_BOOTSTRAP_CWD_PREFIX))
	);
}

/** Written on this device and provably so: only these rows get an author op. */
function isVerifiedLocalAuthor({ db, deviceId }: NamedAttachmentStore, row: NamedSourceRow) {
	return (
		!isSyntheticSession(row) &&
		tableExists(db, "memory_source_bindings") &&
		memorySourceNamespace(row.import_key) === deviceId &&
		getVerifiedMemorySource(db, row.import_key)?.sourceDeviceId === deviceId
	);
}

/** Stamped as written here, but without the proof an author op needs. */
function isUnprovenLocalRow({ deviceId }: NamedAttachmentStore, row: NamedSourceRow) {
	const origin = row.origin_device_id?.trim();
	return !isSyntheticSession(row) && (!origin || origin === "local" || origin === deviceId);
}

function boundBeforeAssignment(db: Database, importKey: string, binding: number | null): boolean {
	if (binding === null) return false;
	return Boolean(
		db
			.prepare("SELECT 1 FROM memory_source_bindings WHERE entity_id = ? AND rowid <= ?")
			.get(importKey, binding),
	);
}

/**
 * The source and destination have the same audience, so every matching copy moves.
 * Rows written here move with an author op. Other copies are filed in place, and each
 * device holding a copy does the same. A new unnamed capture made here after the
 * assignment stays where it is.
 */
function namedRowDecision(
	store: NamedAttachmentStore,
	row: NamedSourceRow,
	{ projectName, unnamedBeforeBinding }: ReturnType<typeof readyNamedAssignment>,
	{ duplicateCopy, sameAudience }: { duplicateCopy: boolean; sameAudience: boolean },
): keyof NamedMoveCounts | null {
	const storedName = normalizedName(row.project ?? row.session_project);
	// An older replicated session can lack a name. Only two different names conflict.
	const wireName = normalizedName(row.session_project) ?? storedName;
	if (wireName !== projectName && storedName !== projectName) return null;
	if (wireName !== storedName) return "conflictingName";
	if (duplicateCopy) return "duplicateCopy";
	if (isVerifiedLocalAuthor(store, row)) {
		if (projectName !== null) return "moved";
		return boundBeforeAssignment(store.db, row.import_key, unnamedBeforeBinding) ? "moved" : null;
	}
	if (projectName === null && isUnprovenLocalRow(store, row)) return null;
	if (!sameAudience) return null;
	return "relabeled";
}

const AUDIENCE_MISMATCH = "named_attachment_audience_mismatch";

/**
 * Whether everyone in the Space can also write the moved Project. Only then are other devices'
 * copies filed in the Project. A copy doesn't record who delivered it, and a member the Project
 * leaves out could claim another author. When the Project left someone out, those copies stay in
 * the Space, where only the Project's members receive them, and each author moves its own.
 *
 * Everyone the move listed as a Space member counts, and so does anyone in the Space now. Once
 * any of them is outside the Project, the move records it and stays that way, because a member
 * who later leaves could already have delivered a copy.
 */
function spaceAudienceMatchesProject(store: NamedAttachmentStore, key: AttachmentKey): boolean {
	const { db } = store;
	db.exec(`CREATE TABLE IF NOT EXISTS ${AUDIENCE_MISMATCH} (attempt_id TEXT PRIMARY KEY NOT NULL)`);
	const recorded = db
		.prepare(`SELECT 1 FROM ${AUDIENCE_MISMATCH} WHERE attempt_id = ?`)
		.get(key.attemptId);
	if (recorded) return false;
	if (audienceInProject(store, key)) return true;
	db.prepare(`INSERT OR IGNORE INTO ${AUDIENCE_MISMATCH}(attempt_id) VALUES (?)`).run(
		key.attemptId,
	);
	return false;
}

function audienceInProject({ db, deviceId }: NamedAttachmentStore, key: AttachmentKey): boolean {
	const current = db
		.prepare<[string], string>(
			"SELECT DISTINCT device_id FROM scope_memberships WHERE scope_id = ? AND status = 'active'",
		)
		.pluck()
		.all(key.sourceScopeId);
	const listed = readCommittedLegacyAssignment(db, key)?.participantDeviceIds ?? [];
	const peerKey = db.prepare<
		[string],
		{ pinned_fingerprint: string | null; public_key: string | null }
	>("SELECT pinned_fingerprint, public_key FROM sync_peers WHERE peer_device_id = ?");
	return [...new Set([...listed, ...current])].every((member) => {
		if (member === deviceId) return true;
		const pin = peerKey.get(member);
		const binding = pin && pinnedKeyBinding(pin);
		if (!binding) return false;
		return getEffectiveCachedScopeAuthorization(db, {
			deviceId: member,
			scopeId: key.destinationScopeId,
			...binding,
		}).authorized;
	});
}

function relabelNamedRow(db: Database, key: AttachmentKey, row: NamedSourceRow) {
	const changed = db
		.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ? AND scope_id = ?")
		.run(key.destinationScopeId, row.id, key.sourceScopeId).changes;
	if (changed !== 1) throw new Error("named_attachment_relabel_incomplete");
}

function moveNamedRow(
	{ db, deviceId }: NamedAttachmentStore,
	key: AttachmentKey,
	row: NamedSourceRow,
	proof: ReturnType<typeof readyNamedAssignment>["proof"],
	write: NamedReassignmentWriter,
) {
	write(db, {
		memoryId: row.id,
		deviceId,
		operationId: key.attemptId,
		projectFromSession: true,
		legacySourceReceipt: proof,
		oldScopeId: key.sourceScopeId,
		newScopeId: key.destinationScopeId,
	});
	if (
		db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(row.id) !==
		key.destinationScopeId
	)
		throw new Error("named_attachment_reassignment_incomplete");
}

/** Explicit device-only move. A restart scans the rows still holding the source scope. */
export async function restampCommittedNamedAttachment(
	store: NamedAttachmentStore,
	key: AttachmentKey,
	write: NamedReassignmentWriter,
): Promise<NamedMoveCounts> {
	return (await sweepCommittedNamedAttachment(store, key, write, 0)).counts;
}

async function sweepCommittedNamedAttachment(
	store: NamedAttachmentStore,
	key: AttachmentKey,
	write: NamedReassignmentWriter,
	startAfter: number,
): Promise<{ counts: NamedMoveCounts; lastId: number }> {
	const { db } = store;
	db.transaction(() => readyNamedAssignment(store, key))();
	await ensureBackup(db);
	const counts: NamedMoveCounts = {
		moved: 0,
		relabeled: 0,
		duplicateCopy: 0,
		conflictingName: 0,
	};
	let after = startAfter;
	for (;;) {
		const batch = db
			.transaction(() => namedMoveBatch(store, key, write, { after, counts }))
			.immediate();
		after = batch.lastId;
		if (!batch.more) return { counts, lastId: after };
		await setImmediate();
	}
}

/**
 * Rows a sweep already passed stay where it left them, and new rows get higher IDs. After one
 * full sweep, a running process only rechecks rows added since. A restart sweeps everything again.
 */
interface SweepCursor {
	lastId: number;
	/** The table's highest row when the sweep ran, which every later row ID must exceed. */
	top: string | null;
}

const sweptThrough = new Map<string | Database, Map<string, SweepCursor>>();

/** The daemon opens a new handle each tick, so a file keeps its cursors by path. */
function sweepCursors(db: Database): Map<string, SweepCursor> {
	const id = db.memory || !db.name ? db : db.name;
	const cursors = sweptThrough.get(id) ?? new Map<string, SweepCursor>();
	sweptThrough.set(id, cursors);
	return cursors;
}

/**
 * The highest memory row and what it holds. Row IDs aren't AUTOINCREMENT, so SQLite reuses an
 * ID only after the highest rows are deleted. While this row stays, every new row sorts after it.
 */
function topMemoryRow(db: Database): string | null {
	const row = db
		.prepare<[], { id: number; created_at: string; import_key: string | null }>(
			"SELECT id, created_at, import_key FROM memory_items ORDER BY id DESC LIMIT 1",
		)
		.get();
	return row ? JSON.stringify([row.id, row.created_at, row.import_key]) : null;
}

/** Where the next sweep starts. A deleted or replaced top row means an ID may be reused. */
function sweepStart(db: Database, cursor: SweepCursor | undefined): number {
	if (!cursor || cursor.top === null) return 0;
	return sameTopRow(db, cursor.top) ? cursor.lastId : 0;
}

function sameTopRow(db: Database, top: string): boolean {
	const [id, createdAt, importKey] = JSON.parse(top) as [number, string, string | null];
	const row = db
		.prepare<[number], { created_at: string; import_key: string | null }>(
			"SELECT created_at, import_key FROM memory_items WHERE id = ?",
		)
		.get(id);
	return row?.created_at === createdAt && row.import_key === importKey;
}

/**
 * Keep every committed named Project current on this device. Rows that an older client
 * later files under the Space move on the next pass. A paused source or an assignment
 * this device cannot write yet waits for a later pass.
 */
export async function restampAllCommittedNamedAttachments(
	store: NamedAttachmentStore,
	write: NamedReassignmentWriter,
): Promise<NamedMoveCounts> {
	const total: NamedMoveCounts = { moved: 0, relabeled: 0, duplicateCopy: 0, conflictingName: 0 };
	const cursors = sweepCursors(store.db);
	for (const key of readCommittedAttachmentKeys(store.db)) {
		if (!store.db.transaction(() => readReadyNamedAssignment(store, key))()) continue;
		const swept = await sweepCommittedNamedAttachment(
			store,
			key,
			write,
			sweepStart(store.db, cursors.get(key.attemptId)),
		).catch((error: unknown) => {
			if (error instanceof TransferPausedError) return null;
			if (error instanceof Error && error.message === "named_attachment_unavailable") return null;
			throw error;
		});
		if (!swept) continue;
		cursors.set(key.attemptId, { lastId: swept.lastId, top: topMemoryRow(store.db) });
		for (const name of Object.keys(total) as (keyof NamedMoveCounts)[])
			total[name] += swept.counts[name];
	}
	return total;
}

function namedMoveBatch(
	store: NamedAttachmentStore,
	key: AttachmentKey,
	write: NamedReassignmentWriter,
	{ after, counts }: { after: number; counts: NamedMoveCounts },
): { lastId: number; more: boolean } {
	const { db } = store;
	const assignment = readyNamedAssignment(store, key);
	const rows = namedSourceRows(store, key.sourceScopeId, after);
	const duplicated = duplicatedCopyKeys(db, rows);
	const destinationCopy = db.prepare<[string, string]>(
		"SELECT 1 FROM memory_items WHERE import_key = ? AND scope_id = ? LIMIT 1",
	);
	const sameAudience = spaceAudienceMatchesProject(store, key);
	for (const row of rows) {
		const decision = namedRowDecision(store, row, assignment, {
			sameAudience,
			duplicateCopy:
				duplicated.has(copyScopeKey(row.import_key, key.sourceScopeId)) ||
				Boolean(destinationCopy.get(row.import_key, key.destinationScopeId)),
		});
		if (!decision) continue;
		if (decision === "moved") moveNamedRow(store, key, row, assignment.proof, write);
		if (decision === "relabeled") relabelNamedRow(db, key, row);
		counts[decision]++;
	}
	return { lastId: rows.at(-1)?.id ?? after, more: rows.length === BATCH_SIZE };
}
