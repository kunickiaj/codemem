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

/** The admin request that moves one Project. */
export const PROJECT_MOVE_COMMIT_PATH = "/v1/admin/groups/:group_id/project-moves";
/** The device-signed read of every move in the caller's group. */
export const PROJECT_MOVES_PATH = "/v1/project-moves";

/**
 * The sync feature a device lists in presence once it runs the code that moves
 * its own memories. A Project moves only when every authorized member of its
 * older scope lists it.
 */
export const PROJECT_MOVE_SYNC_FEATURE = "project_boundary_migration_v1";

/** 0.50.0 upgrades devices and recovers logged moves. It does not initiate new moves. */
export const PROJECT_MOVE_REQUESTS_RELEASED = false;

/** The most device IDs one move request can exclude. */
export const MAX_PROJECT_MOVE_EXCLUSIONS = 1000;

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

export interface CommitProjectMoveInput {
	groupId: string;
	sourceScopeId: string;
	/** A `managed-project:` scope ID: the Project's, or the scope's Unassigned boundary. */
	boundaryScopeId: string;
	/** The admin device that asks. It must be enrolled and enabled in the group. */
	deviceId: string;
	/**
	 * Authorized members of the older scope that must not be copied, such as
	 * devices of people removed from the Team or deactivated. The admin device
	 * computes them from the roster it enforces. An ID that is not a member is
	 * ignored. At most MAX_PROJECT_MOVE_EXCLUSIONS.
	 */
	excludedDeviceIds: readonly string[];
	/**
	 * The group's highest Team removal sequence (`removal_seq`) the admin device
	 * had applied when it built `excludedDeviceIds`, 0 for none. A move whose
	 * group has recorded a removal since is refused with `team_removals_changed`.
	 */
	teamRemovalSeq: number;
}

/**
 * Why a move wrote nothing. Every condition is checked again inside the write
 * transaction. `changed_during_commit` means something it read changed before
 * the write, and the caller may ask again.
 */
export type ProjectMoveRefusal =
	| "boundary_scope_invalid"
	| "device_not_enrolled"
	| "source_scope_invalid"
	| "source_has_no_members"
	| "boundary_exists"
	| "team_removals_changed"
	| "device_keys_missing"
	| "devices_not_updated"
	| "changed_during_commit";

export type CommitProjectMoveResult =
	/** `repeated` is true when the log already held this move. Nothing was written. */
	| { kind: "moved"; move: ProjectMove; repeated: boolean }
	/** `deviceIds` names the source members a key or version refusal is about. */
	| { kind: "refused"; reason: ProjectMoveRefusal; deviceIds: string[] }
	/** The coordinator's database has no move storage yet. */
	| { kind: "unavailable" };

export interface CoordinatorProjectMoveStore {
	commitProjectMove(input: CommitProjectMoveInput): Promise<CommitProjectMoveResult>;
	/** Every move of the group, oldest first. Null when the storage is not installed. */
	listProjectMoves(groupId: string): Promise<ProjectMove[] | null>;
}
