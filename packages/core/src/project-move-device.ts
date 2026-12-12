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
import { unassignedProjectIdentity } from "./coordinator-project-moves.js";
import type { Database } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { listProjectBoundaryMigrationRecords } from "./project-boundary-migration-records.js";
import {
	canonicalRepositoryProjectIdentity,
	readRepositoryIdentitySnapshot,
	repositoryIdentitiesByWorkspace,
	repositoryIdentityForWorkspace,
	withRepositoryMappingAliasesFromIdentities,
} from "./repository-mapping-aliases.js";
import { getEffectiveCachedScopeAuthorization } from "./scope-membership-cache-read.js";
import { resolveProjectScope } from "./scope-resolution.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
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
export const BATCH_SIZE = 200;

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

export function authorizedBoundary(db: Database, scopeId: string, authority?: Authority) {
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

export function isOlderScope(db: Database, source: string, authority: Authority) {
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

export async function ensureBackup(db: Database) {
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

export function needsAttention(db: Database): boolean {
	return (
		db.prepare("SELECT phase FROM sync_daemon_state WHERE id = 1").pluck().get() ===
		"needs_attention"
	);
}
