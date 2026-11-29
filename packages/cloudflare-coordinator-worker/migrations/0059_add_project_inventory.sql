CREATE TABLE IF NOT EXISTS coordinator_project_inventory (
  group_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  enrollment_created_at TEXT NOT NULL,
  public_key TEXT NOT NULL,
  projects_json TEXT NOT NULL,
  PRIMARY KEY (group_id, device_id)
);
