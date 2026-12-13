/*
 * What remains of the automatic Project moves of the 0.50.0 beta: the move log table that
 * migration 0058 installed, which nothing writes or reads anymore, the path the Space migration's
 * routes live under, and the sync feature name peers still exchange.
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

/** The Space migration's coordinator routes live under this path. */
export const PROJECT_MOVES_PATH = "/v1/project-moves";

/**
 * The sync feature of a device that ran the code that moved its own memories. Devices still
 * advertise it to peers, which 0.50.4 to 0.50.7 exchange, and coordinator presence leaves it out.
 */
export const PROJECT_MOVE_SYNC_FEATURE = "project_boundary_migration_v1";
