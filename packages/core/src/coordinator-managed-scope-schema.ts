export const MANAGED_SCOPE_MIGRATION_NAME = "0062_add_managed_scope_storage.sql";

const revision = "BETWEEN 1 AND 9007199254740991";
const digest = (column: string) =>
	`length(${column}) = 64 AND ${column} NOT GLOB '*[^a-f0-9]*' AND instr(${column}, char(0)) = 0`;

// A future authority operation must verify the pinned coordinator and group against the
// existing scope and Team bindings. Their current schemas have only single-column keys.
// A mismatch must make authority unavailable, even when a marker exists for the scope ID.
const TABLES = {
	coordinator_managed_scopes: `CREATE TABLE coordinator_managed_scopes (
 scope_id TEXT PRIMARY KEY NOT NULL REFERENCES coordinator_scopes(scope_id),
 coordinator_id TEXT NOT NULL CHECK (length(trim(coordinator_id)) > 0 AND instr(coordinator_id, char(0)) = 0),
 group_id TEXT NOT NULL REFERENCES groups(group_id),
 revision INTEGER NOT NULL CHECK (revision ${revision}),
 UNIQUE (scope_id, coordinator_id, group_id)
) STRICT`,
	coordinator_team_recovery_denials: `CREATE TABLE coordinator_team_recovery_denials (
 coordinator_id TEXT NOT NULL CHECK (length(trim(coordinator_id)) > 0 AND instr(coordinator_id, char(0)) = 0),
 group_id TEXT NOT NULL REFERENCES groups(group_id),
 team_id TEXT NOT NULL REFERENCES coordinator_team_group_bindings(team_id),
 device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0 AND instr(device_id, char(0)) = 0),
 evidence_digest TEXT NOT NULL CHECK (${digest("evidence_digest")}),
 original_key_fingerprint TEXT NOT NULL CHECK (${digest("original_key_fingerprint")}),
 PRIMARY KEY (coordinator_id, group_id, team_id, device_id, evidence_digest)
) STRICT`,
	coordinator_preserved_scope_vetoes: `CREATE TABLE coordinator_preserved_scope_vetoes (
 scope_id TEXT NOT NULL,
 coordinator_id TEXT NOT NULL,
 group_id TEXT NOT NULL,
 device_id TEXT NOT NULL,
 team_id TEXT NOT NULL,
 evidence_digest TEXT NOT NULL,
 preserved_at_revision INTEGER NOT NULL CHECK (preserved_at_revision ${revision}),
 PRIMARY KEY (scope_id, device_id, team_id, evidence_digest),
 FOREIGN KEY (scope_id, coordinator_id, group_id)
  REFERENCES coordinator_managed_scopes(scope_id, coordinator_id, group_id),
 FOREIGN KEY (coordinator_id, group_id, team_id, device_id, evidence_digest)
  REFERENCES coordinator_team_recovery_denials(coordinator_id, group_id, team_id, device_id, evidence_digest)
) STRICT`,
} as const;

// The preserved revision and original key are provenance, not current authorization pins.
// A veto matches by scope and device across revisions and rebindings. Multiple source
// denials can support one veto. A reviewed lift can change the projection independently
// of its historical denials.
export const MANAGED_SCOPE_SCHEMA_SQL = `${Object.values(TABLES)
	.map((sql) => `${sql.replace(/^CREATE TABLE /u, "CREATE TABLE IF NOT EXISTS ")};`)
	.join("\n\n")}\n`;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const managedTableNames = Object.keys(TABLES).map(quote).join(", ");

/** A trigger on these tables can change the meaning of a committed revision or veto. */
export const MANAGED_SCOPE_STORAGE_PRESENT_SQL = `SELECT (COUNT(*) = ${Object.keys(TABLES).length}
 AND NOT EXISTS (SELECT 1 FROM main.sqlite_schema WHERE type = 'trigger'
 AND lower(tbl_name) IN (${managedTableNames}))) AS present
 FROM main.sqlite_schema WHERE type = 'table' AND (name, sql) IN (VALUES ${Object.entries(TABLES)
		.map(([name, sql]) => `(${quote(name)}, ${quote(sql)})`)
		.join(",\n")})`;

/** SQLite connections can also install a temporary trigger on a main-schema table. */
export const SQLITE_MANAGED_SCOPE_STORAGE_PRESENT_SQL = `SELECT present AND NOT EXISTS (
 SELECT 1 FROM temp.sqlite_schema WHERE type = 'trigger' AND lower(tbl_name) IN (${managedTableNames})
 ) AS present FROM (${MANAGED_SCOPE_STORAGE_PRESENT_SQL})`;
