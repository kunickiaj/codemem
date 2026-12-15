export const MANAGED_TRANSFER_WINDOW_MIGRATION = "0063_add_managed_transfer_windows.sql";

const TABLE_SQL = `CREATE TABLE coordinator_managed_transfer_windows (
 scope_id TEXT NOT NULL,
 coordinator_id TEXT NOT NULL,
 group_id TEXT NOT NULL,
 context_digest TEXT NOT NULL CHECK (length(context_digest) = 64 AND context_digest NOT GLOB '*[^a-f0-9]*' AND instr(context_digest, char(0)) = 0),
 context_json TEXT NOT NULL CHECK (length(CAST(context_json AS BLOB)) BETWEEN 1 AND 16384 AND json_valid(context_json)),
 decision TEXT NOT NULL CHECK (decision IN ('allow', 'deny')),
 PRIMARY KEY (scope_id, context_digest),
 FOREIGN KEY (scope_id, coordinator_id, group_id)
  REFERENCES coordinator_managed_scopes(scope_id, coordinator_id, group_id)
) STRICT`;

export const MANAGED_TRANSFER_WINDOW_SCHEMA_SQL = `${TABLE_SQL.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")};\n`;

export const MANAGED_TRANSFER_WINDOW_PRESENT_SQL = `SELECT EXISTS (
 SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'coordinator_managed_transfer_windows'
 AND sql = '${TABLE_SQL.replaceAll("'", "''")}'
) AND NOT EXISTS (
 SELECT 1 FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = 'coordinator_managed_transfer_windows'
) AS present`;
