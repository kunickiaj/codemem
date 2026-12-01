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
import { readPrivateProjectAssignment } from "./opaque-project-assignment.js";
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
import { getEffectiveCachedScopeAuthorization } from "./scope-membership-cache-read.js";
import { resolveProjectScope } from "./scope-resolution.js";
import type { MemoryStore } from "./store.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import type { RecordScopeReassignmentInput } from "./sync-replication.js";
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
	moved: number;
	/** Otherwise eligible rows with a same-key sibling in the source scope. */
	duplicateCopy: number;
	conflictingName: number;
	unverifiedAuthor: number;
	syntheticSession: number;
};
type NamedSourceRow = {
	id: number;
	import_key: string;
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
	const privateAssignment = readPrivateProjectAssignment(store.db, key);
	const committed = readCommittedLegacyAssignment(store.db, key);
	if (
		!privateAssignment ||
		!committed?.participantDeviceIds.includes(store.deviceId) ||
		!canWriteNamedAttachment(store, key)
	)
		throw new Error("named_attachment_unavailable");
	return {
		...privateAssignment,
		proof: {
			attempt_id: key.attemptId,
			assignment_id: key.assignmentId,
			source_generation: committed.sourceGeneration,
		},
	};
}

function namedSourceRows({ db, deviceId }: NamedAttachmentStore, source: string, after: number) {
	return db
		.prepare<[string, number, string, number], NamedSourceRow>(
			`SELECT m.id, m.import_key, m.project,
			s.project AS session_project, s.user AS session_user,
			s.tool_version AS session_tool_version, s.cwd AS session_cwd
		FROM memory_items m JOIN sessions s ON s.id = m.session_id
		WHERE m.scope_id = ? AND m.id > ? AND m.active = 1 AND m.deleted_at IS NULL
			AND m.visibility = 'shared' AND m.origin_device_id = ? AND m.import_key IS NOT NULL
		ORDER BY m.id LIMIT ?`,
		)
		.all(source, after, deviceId, BATCH_SIZE);
}

function normalizedName(value: string | null): string | null {
	return value?.trim().normalize("NFC") || null;
}

function namedRowDecision(
	{ db, deviceId }: NamedAttachmentStore,
	row: NamedSourceRow,
	{ projectName, unnamedBeforeBinding }: ReturnType<typeof readyNamedAssignment>,
	{ duplicateCopy }: { duplicateCopy: boolean },
): keyof NamedMoveCounts | null {
	const wireName = normalizedName(row.session_project);
	const storedName = normalizedName(row.project ?? row.session_project);
	if (wireName !== projectName && storedName !== projectName) return null;
	if (
		row.session_user === "sync" ||
		row.session_tool_version === "sync_replication" ||
		row.session_cwd?.startsWith(SYNC_BOOTSTRAP_CWD_PREFIX)
	)
		return "syntheticSession";
	if (
		!tableExists(db, "memory_source_bindings") ||
		memorySourceNamespace(row.import_key) !== deviceId ||
		getVerifiedMemorySource(db, row.import_key)?.sourceDeviceId !== deviceId
	)
		return "unverifiedAuthor";
	if (wireName !== storedName) return "conflictingName";
	if (
		projectName === null &&
		(unnamedBeforeBinding === null ||
			!db
				.prepare("SELECT 1 FROM memory_source_bindings WHERE entity_id = ? AND rowid <= ?")
				.get(row.import_key, unnamedBeforeBinding))
	)
		return null;
	return duplicateCopy ? "duplicateCopy" : "moved";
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
	const { db } = store;
	db.transaction(() => readyNamedAssignment(store, key))();
	await ensureBackup(db);
	const destinationCopy = db.prepare<[string, string]>(
		"SELECT 1 FROM memory_items WHERE import_key = ? AND scope_id = ? LIMIT 1",
	);
	const counts: NamedMoveCounts = {
		moved: 0,
		duplicateCopy: 0,
		conflictingName: 0,
		unverifiedAuthor: 0,
		syntheticSession: 0,
	};
	let after = 0;
	for (;;) {
		const next = db
			.transaction(() => {
				const assignment = readyNamedAssignment(store, key);
				const rows = namedSourceRows(store, key.sourceScopeId, after);
				const duplicated = duplicatedCopyKeys(db, rows);
				for (const row of rows) {
					const decision = namedRowDecision(store, row, assignment, {
						duplicateCopy:
							duplicated.has(copyScopeKey(row.import_key, key.sourceScopeId)) ||
							Boolean(destinationCopy.get(row.import_key, key.destinationScopeId)),
					});
					if (!decision) continue;
					if (decision === "moved") moveNamedRow(store, key, row, assignment.proof, write);
					counts[decision]++;
				}
				return rows.length === BATCH_SIZE ? rows.at(-1)?.id : undefined;
			})
			.immediate();
		if (next === undefined) return counts;
		after = next;
		await setImmediate();
	}
}
