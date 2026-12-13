/*
 * The coordinator's Project inventory table (migration 0059). Devices listed their Projects there
 * for the automatic Project moves of the 0.50.0 beta. Nothing writes or reads it anymore. The
 * table stays so the schema matches migrated coordinators.
 */
export const PROJECT_INVENTORY_MIGRATION = "0059_add_project_inventory.sql";
export const PROJECT_INVENTORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS coordinator_project_inventory (
  group_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  enrollment_created_at TEXT NOT NULL,
  public_key TEXT NOT NULL,
  projects_json TEXT NOT NULL,
  PRIMARY KEY (group_id, device_id)
);`;
export const PROJECT_INVENTORY_PRESENT = `SELECT EXISTS (SELECT 1 FROM sqlite_master
	WHERE type = 'table' AND name = 'coordinator_project_inventory') AS present`;
