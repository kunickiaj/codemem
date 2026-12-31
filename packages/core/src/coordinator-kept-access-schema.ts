/**
 * Storage for an admin's answer that a removed person's device keeps its own entry in a Space.
 * Migration 0071 and SQLite startup install it.
 *
 * A row only takes the entry off the list of access that was left. Nothing that gives, checks or
 * ends access may read it. `coordinator-kept-access.ts` says when a row still counts.
 */
export const KEPT_ACCESS_MIGRATION = "0071_add_kept_access.sql";

export const KEPT_ACCESS = "coordinator_kept_access";

const id = (column: string) =>
	`length(trim(${column})) > 0 AND length(${column}) <= 256 AND instr(${column}, char(0)) = 0`;
const whole = (column: string, least: number) =>
	`${column} BETWEEN ${least} AND ${Number.MAX_SAFE_INTEGER}`;

// No foreign key and no trigger, so that this table can never stop a write to another one.
const TABLE_SQL = `CREATE TABLE ${KEPT_ACCESS} (
 scope_id TEXT NOT NULL CHECK (${id("scope_id")}),
 device_id TEXT NOT NULL CHECK (${id("device_id")}),
 group_id TEXT NOT NULL CHECK (${id("group_id")}),
 identity_id TEXT NOT NULL CHECK (${id("identity_id")}),
 removal_number INTEGER NOT NULL CHECK (${whole("removal_number", 1)}),
 key_fingerprint TEXT NOT NULL CHECK (${id("key_fingerprint")}),
 ownership_binding_id TEXT CHECK (${id("ownership_binding_id")}),
 membership_epoch INTEGER NOT NULL CHECK (${whole("membership_epoch", 0)}),
 audience_revision INTEGER NOT NULL CHECK (${whole("audience_revision", 0)}),
 kept_by_device_id TEXT NOT NULL CHECK (${id("kept_by_device_id")}),
 kept_at TEXT NOT NULL,
 PRIMARY KEY (scope_id, device_id)
) STRICT`;

export const KEPT_ACCESS_SCHEMA_SQL = `${TABLE_SQL.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS")};\n`;

/** 1 only when the table is as defined, and has no index or trigger of its own. */
export const KEPT_ACCESS_PRESENT_SQL = `SELECT (count(*) = 1 AND 1 = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) = '${KEPT_ACCESS}' AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE type = 'table' AND name = '${KEPT_ACCESS}'
 AND sql = '${TABLE_SQL.replaceAll("'", "''")}'`;

/** IF NOT EXISTS skips a taken name. The check then fails the migration, and none of it stays. */
export const KEPT_ACCESS_MIGRATION_SQL = `${KEPT_ACCESS_SCHEMA_SQL}
SELECT CASE WHEN (${KEPT_ACCESS_PRESENT_SQL}) THEN 1
 ELSE json('kept_access_schema_conflict') END AS installed;
`;
