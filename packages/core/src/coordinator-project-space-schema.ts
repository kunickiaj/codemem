/**
 * Storage for ADR 0009: one record per Project name that says which Space it is in, and the
 * ordered changes that let a device that was offline learn a Project left its Space. A change
 * also names the other Spaces the Project's memories sat in when the admin wrote it.
 */
export const PROJECT_SPACE_MIGRATION = "0066_add_project_space_records.sql";

const revision = "BETWEEN 1 AND 9007199254740991";
const text = (column: string, max: number) =>
	`length(${column}) BETWEEN 1 AND ${max} AND instr(${column}, char(0)) = 0`;
const remotes = (column: string) => `json_valid(${column}) AND json_type(${column}) = 'array'`;

const records = "coordinator_project_spaces";
const changes = "coordinator_project_space_changes";
const definitions = [
	[
		"table",
		records,
		`CREATE TABLE ${records} (
 group_id TEXT NOT NULL CHECK (${text("group_id", 256)}),
 project_name TEXT NOT NULL CHECK (${text("project_name", 256)}),
 scope_id TEXT NOT NULL REFERENCES coordinator_scopes(scope_id),
 approved_remotes_json TEXT NOT NULL CHECK (${remotes("approved_remotes_json")}),
 revision INTEGER NOT NULL CHECK (revision ${revision}),
 updated_at TEXT NOT NULL,
 PRIMARY KEY (group_id, project_name)
) STRICT`,
	],
	[
		"index",
		"coordinator_project_spaces_by_scope",
		`CREATE INDEX coordinator_project_spaces_by_scope
 ON ${records} (group_id, scope_id)`,
	],
	[
		"table",
		changes,
		`CREATE TABLE ${changes} (
 group_id TEXT NOT NULL CHECK (${text("group_id", 256)}),
 revision INTEGER NOT NULL CHECK (revision ${revision}),
 effect_id TEXT NOT NULL UNIQUE CHECK (${text("effect_id", 128)}),
 project_name TEXT NOT NULL CHECK (${text("project_name", 256)}),
 from_scope_id TEXT REFERENCES coordinator_scopes(scope_id),
 to_scope_id TEXT REFERENCES coordinator_scopes(scope_id),
 source_scope_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (${remotes("source_scope_ids_json")}),
 approved_remotes_json TEXT NOT NULL CHECK (${remotes("approved_remotes_json")}),
 actor_type TEXT NOT NULL CHECK (actor_type = 'admin'),
 actor_id TEXT,
 created_at TEXT NOT NULL,
 PRIMARY KEY (group_id, revision),
 CHECK (from_scope_id IS NOT NULL OR to_scope_id IS NOT NULL)
) STRICT`,
	],
	[
		"index",
		"coordinator_project_space_changes_from",
		`CREATE INDEX coordinator_project_space_changes_from
 ON ${changes} (group_id, from_scope_id, revision) WHERE from_scope_id IS NOT NULL`,
	],
	[
		"index",
		"coordinator_project_space_changes_to",
		`CREATE INDEX coordinator_project_space_changes_to
 ON ${changes} (group_id, to_scope_id, revision) WHERE to_scope_id IS NOT NULL`,
	],
] as const;

export const PROJECT_SPACE_TABLES = [records, changes] as const;

export const PROJECT_SPACE_SCHEMA_SQL = `${definitions
	.map(([, , sql]) => `${sql.replace(/^CREATE (TABLE|INDEX) /u, "CREATE $1 IF NOT EXISTS ")};`)
	.join("\n")}\n`;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
export const PROJECT_SPACE_PRESENT_SQL = `SELECT
 (count(*)=${definitions.length} AND NOT EXISTS (
  SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name IN ('${records}', '${changes}')
 )) AS present
 FROM main.sqlite_schema WHERE (type,name,sql) IN (VALUES ${definitions
		.map((entry) => `(${entry.map(quote).join(",")})`)
		.join(",\n")})`;
