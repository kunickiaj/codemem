/*
 * Moving each shared Project from an older scope to its own boundary
 * (docs/contracts/coordinator-project-moves.md). The admin device asks the
 * coordinator to move one Project. In one transaction the coordinator creates
 * the Project's `managed_project` boundary, gives it the older scope's
 * authorized members with their roles, and logs the move. A move is one-way and
 * the log never changes. Devices read the log to learn which of their Projects
 * moved, then move their own memories.
 */

export const PROJECT_MOVES_MIGRATION_NAME = "0058_add_project_moves.sql";

/**
 * One row per boundary, written once by the move and never updated or deleted.
 * `granted_devices_json` is what the move copied: `[{ device_id, role }]`,
 * sorted by device ID. `excluded_devices_json` lists the older scope's
 * authorized members that the request excluded, sorted.
 */
export const PROJECT_MOVES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS coordinator_project_moves (
  boundary_scope_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  source_scope_id TEXT NOT NULL,
  committed_by_device_id TEXT NOT NULL,
  granted_devices_json TEXT NOT NULL,
  excluded_devices_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_coordinator_project_moves_group
  ON coordinator_project_moves(group_id, created_at, boundary_scope_id);

CREATE TRIGGER IF NOT EXISTS coordinator_project_move_no_update
BEFORE UPDATE ON coordinator_project_moves
BEGIN
 SELECT RAISE(ABORT, 'project_move_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_project_move_no_delete
BEFORE DELETE ON coordinator_project_moves
BEGIN
 SELECT RAISE(ABORT, 'project_move_immutable');
END;
`;

/** `present` is 1 when migration 0058, or SQLite initialization, has installed the storage. */
export const PROJECT_MOVES_STORAGE_PRESENT_SQL = `SELECT (
	EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'coordinator_project_moves')
	AND EXISTS (SELECT 1 FROM sqlite_master
		WHERE type = 'trigger' AND name = 'coordinator_project_move_no_update')
	AND EXISTS (SELECT 1 FROM sqlite_master
		WHERE type = 'trigger' AND name = 'coordinator_project_move_no_delete')) AS present`;

/** The device-signed read of every move in the caller's group. */
export const PROJECT_MOVES_PATH = "/v1/project-moves";

/**
 * The sync feature of a device that runs the code that moves its own memories. Peers still
 * exchange it. Coordinator presence leaves it out: the coordinator read it only to gate a
 * requested move, and it no longer takes move requests.
 */
export const PROJECT_MOVE_SYNC_FEATURE = "project_boundary_migration_v1";

/**
 * Memories with no Project in an older scope move as one more Project of that
 * scope, shown as "Unassigned". A device derives its boundary ID like any
 * Project's, with `managedProjectScopeId(groupId, unassignedProjectIdentity(...))`.
 * No repository identity has this form.
 */
export function unassignedProjectIdentity(sourceScopeId: string): string {
	return `codemem:unassigned:${sourceScopeId}`;
}

/** A device the move made an active member of the boundary, with the role it held in the source. */
export interface ProjectMoveGrantedDevice {
	device_id: string;
	role: string;
}

/** A logged move, as the store returns it and as the routes send it. */
export interface ProjectMove {
	version: 1;
	group_id: string;
	boundary_scope_id: string;
	source_scope_id: string;
	committed_by_device_id: string;
	granted_devices: ProjectMoveGrantedDevice[];
	/** The older scope's authorized members that the request excluded, sorted. */
	excluded_devices: string[];
	created_at: string;
}

export interface CoordinatorProjectMoveStore {
	/** Every move of the group, oldest first. Null when the storage is not installed. */
	listProjectMoves(groupId: string): Promise<ProjectMove[] | null>;
}
