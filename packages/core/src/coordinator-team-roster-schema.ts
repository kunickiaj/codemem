export const TEAM_ROSTER_MIGRATION_NAME = "0061_add_team_rosters.sql";

// Definitions as SQLite stores them, without IF NOT EXISTS or a trailing semicolon.
const TABLES = {
	coordinator_teams: `CREATE TABLE coordinator_teams (
 team_id TEXT PRIMARY KEY NOT NULL REFERENCES coordinator_team_group_bindings(team_id),
 revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
 device_mode TEXT NOT NULL CHECK (device_mode IN ('person_all_devices', 'reviewed_allowlist')),
 adopted_by_device_id TEXT NOT NULL,
 adopted_at TEXT NOT NULL
) STRICT`,
	coordinator_team_members: `CREATE TABLE coordinator_team_members (
 team_id TEXT NOT NULL REFERENCES coordinator_teams(team_id),
 identity_id TEXT NOT NULL CHECK (length(trim(identity_id)) > 0 AND instr(identity_id, char(0)) = 0),
 PRIMARY KEY (team_id, identity_id)
) STRICT`,
	coordinator_team_device_choices: `CREATE TABLE coordinator_team_device_choices (
 team_id TEXT NOT NULL REFERENCES coordinator_teams(team_id),
 device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0 AND instr(device_id, char(0)) = 0),
 ownership_binding_id TEXT NOT NULL CHECK (length(trim(ownership_binding_id)) > 0 AND instr(ownership_binding_id, char(0)) = 0),
 key_fingerprint TEXT NOT NULL CHECK (length(key_fingerprint) = 64
  AND key_fingerprint NOT GLOB '*[^a-f0-9]*' AND instr(key_fingerprint, char(0)) = 0),
 decision TEXT NOT NULL CHECK (decision IN ('included', 'excluded')),
 PRIMARY KEY (team_id, device_id)
) STRICT`,
} as const;

export const TEAM_ROSTER_SCHEMA_SQL = `${Object.values(TABLES)
	.map((sql) => `${sql.replace(/^CREATE TABLE /u, "CREATE TABLE IF NOT EXISTS ")};`)
	.join("\n\n")}\n`;

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * All three definitions must match before roster operations or D1 ledger baselining.
 * A later migration that alters a roster table must update the expected definition.
 */
export const TEAM_ROSTER_STORAGE_PRESENT_SQL = `SELECT (COUNT(*) = ${Object.keys(TABLES).length}) AS present
 FROM sqlite_schema WHERE type = 'table' AND (name, sql) IN (VALUES ${Object.entries(TABLES)
		.map(([name, sql]) => `(${quote(name)}, ${quote(sql)})`)
		.join(",\n")})`;
