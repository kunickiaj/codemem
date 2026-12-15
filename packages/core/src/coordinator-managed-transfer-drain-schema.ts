export const MANAGED_TRANSFER_DRAIN_MIGRATION = "0065_add_managed_transfer_drain.sql";

const revision = "BETWEEN 1 AND 9007199254740991";
const hex = (column: string, length: number) =>
	`length(${column}) = ${length} AND ${column} NOT GLOB '*[^a-f0-9]*' AND instr(${column}, char(0)) = 0`;

const drains = "coordinator_managed_transfer_drains";
const permits = "coordinator_managed_transfer_permits";
const index = "coordinator_managed_transfer_active_permits";
const definitions = [
	[
		"table",
		drains,
		`CREATE TABLE ${drains} (
 scope_id TEXT NOT NULL REFERENCES coordinator_managed_scopes(scope_id),
 revision INTEGER NOT NULL CHECK (revision ${revision}),
 PRIMARY KEY (scope_id, revision)
) STRICT`,
	],
	[
		"table",
		permits,
		`CREATE TABLE ${permits} (
 permit_id TEXT PRIMARY KEY NOT NULL CHECK (${hex("permit_id", 32)}),
 scope_id TEXT NOT NULL REFERENCES coordinator_managed_scopes(scope_id),
 revision INTEGER NOT NULL CHECK (revision ${revision}),
 context_digest TEXT NOT NULL CHECK (${hex("context_digest", 64)}),
 requester TEXT NOT NULL CHECK (requester IN ('sender', 'receiver')),
 completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
) STRICT`,
	],
	[
		"index",
		index,
		`CREATE INDEX ${index}
 ON ${permits} (scope_id, revision) WHERE completed = 0`,
	],
] as const;

export const MANAGED_TRANSFER_DRAIN_SCHEMA_SQL = `${definitions
	.map(([, , sql]) => `${sql.replace(/^CREATE (TABLE|INDEX) /u, "CREATE $1 IF NOT EXISTS ")};`)
	.join("\n")}\n`;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
export const MANAGED_TRANSFER_DRAIN_PRESENT_SQL = `SELECT
 (count(*)=${definitions.length} AND NOT EXISTS (
  SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name IN ('${drains}', '${permits}')
 )) AS present
 FROM main.sqlite_schema WHERE (type,name,sql) IN (VALUES ${definitions
		.map((entry) => `(${entry.map(quote).join(",")})`)
		.join(",\n")})`;
