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
