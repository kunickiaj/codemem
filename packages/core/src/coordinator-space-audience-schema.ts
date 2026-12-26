/**
 * Storage for Space audiences: which devices, people and Teams a Space admits, which devices it
 * never admits, whether a group's Spaces are managed this way, and a record of every change.
 *
 * `coordinator_managed_scopes` holds each audience's revision. A Space without a row there has
 * no audience, and an entry can't exist without one.
 */
export const SPACE_AUDIENCE_MIGRATION = "0067_add_space_audiences.sql";

const id = (column: string, max = 256) =>
	`length(trim(${column})) > 0 AND length(${column}) <= ${max} AND instr(${column}, char(0)) = 0`;
const digest = (column: string) =>
	`length(${column}) = 64 AND ${column} NOT GLOB '*[^a-f0-9]*' AND instr(${column}, char(0)) = 0`;

const access = "coordinator_group_access";
const entries = "coordinator_space_audience_entries";
const denials = "coordinator_space_device_denials";
const commits = "coordinator_access_commits";

export const SPACE_AUDIENCE_TABLES = [access, entries, denials, commits] as const;

const trigger = (options: {
	name: string;
	table: string;
	on: "BEFORE INSERT" | "AFTER INSERT" | "BEFORE UPDATE" | "BEFORE DELETE";
	when?: string;
	error: string;
}) =>
	[
		"trigger",
		options.name,
		`CREATE TRIGGER ${options.name}
${options.on} ON ${options.table}${options.when ? `\nWHEN ${options.when}` : ""}
BEGIN
 SELECT RAISE(ABORT, '${options.error}');
END`,
	] as const;

// SQLite reads -1 for an automatic rowid before the insert. Keeping stored rowids positive
// stops that from matching a row in the collision checks below.
const positiveRowid = (name: string, table: string, error: string) =>
	trigger({ name: `${name}_rowid`, table, on: "AFTER INSERT", when: "NEW.rowid < 1", error });

// INSERT OR REPLACE deletes the old row without running its DELETE trigger, so each protected
// table also refuses an insert that collides with a row it already has, by key or by rowid.
const appendOnly = (options: { name: string; table: string; collision: string; error: string }) => {
	const { name, table, collision, error } = options;
	return [
		trigger({
			name: `${name}_insert_collision`,
			table,
			on: "BEFORE INSERT",
			when: `EXISTS (SELECT 1 FROM ${table} WHERE rowid = NEW.rowid OR ${collision})`,
			error,
		}),
		positiveRowid(name, table, error),
		trigger({ name: `${name}_no_update`, table, on: "BEFORE UPDATE", error }),
		trigger({ name: `${name}_no_delete`, table, on: "BEFORE DELETE", error }),
	];
};

const definitions: readonly (readonly [type: string, name: string, sql: string])[] = [
	// No row: the group's Spaces work as they did before audiences.
	[
		"table",
		access,
		`CREATE TABLE ${access} (
 group_id TEXT PRIMARY KEY NOT NULL REFERENCES groups(group_id),
 state TEXT NOT NULL CHECK (state IN ('frozen', 'adopted')),
 coordinator_id TEXT NOT NULL CHECK (${id("coordinator_id")}),
 frozen_by_device_id TEXT NOT NULL CHECK (${id("frozen_by_device_id")}),
 frozen_at TEXT NOT NULL,
 adopted_by_device_id TEXT CHECK (${id("adopted_by_device_id")}),
 adopted_at TEXT,
 plan_digest TEXT CHECK (${digest("plan_digest")}),
 CHECK ((state = 'adopted') = (adopted_by_device_id IS NOT NULL)),
 CHECK ((state = 'adopted') = (adopted_at IS NOT NULL)),
 CHECK ((state = 'adopted') = (plan_digest IS NOT NULL))
) STRICT`,
	],
	trigger({
		name: "coordinator_group_access_starts_frozen",
		table: access,
		on: "BEFORE INSERT",
		when: `NEW.state IS NOT 'frozen' OR EXISTS (
 SELECT 1 FROM ${access} WHERE rowid = NEW.rowid OR group_id = NEW.group_id)`,
		error: "group_access_must_start_frozen",
	}),
	positiveRowid("coordinator_group_access", access, "group_access_immutable"),
	trigger({
		name: "coordinator_group_access_only_adopts",
		table: access,
		on: "BEFORE UPDATE",
		when: `OLD.state IS NOT 'frozen' OR NEW.state IS NOT 'adopted'
 OR NEW.rowid IS NOT OLD.rowid OR NEW.group_id IS NOT OLD.group_id
 OR NEW.coordinator_id IS NOT OLD.coordinator_id
 OR NEW.frozen_by_device_id IS NOT OLD.frozen_by_device_id OR NEW.frozen_at IS NOT OLD.frozen_at`,
		error: "group_access_immutable",
	}),
	trigger({
		name: "coordinator_group_access_keeps_adopted",
		table: access,
		on: "BEFORE DELETE",
		when: "OLD.state IS NOT 'frozen'",
		error: "group_access_immutable",
	}),
	// A device entry pins the device's key, and its ownership record when it has one.
	[
		"table",
		entries,
		`CREATE TABLE ${entries} (
 scope_id TEXT NOT NULL REFERENCES coordinator_managed_scopes(scope_id),
 kind TEXT NOT NULL CHECK (kind IN ('device', 'identity', 'team')),
 subject_id TEXT NOT NULL CHECK (${id("subject_id")}),
 key_fingerprint TEXT CHECK (${digest("key_fingerprint")}),
 ownership_binding_id TEXT CHECK (${id("ownership_binding_id")}),
 PRIMARY KEY (scope_id, kind, subject_id),
 CHECK ((kind = 'device') = (key_fingerprint IS NOT NULL)),
 CHECK (kind = 'device' OR ownership_binding_id IS NULL)
) STRICT`,
	],
	[
		"index",
		"coordinator_space_audience_entries_by_subject",
		`CREATE INDEX coordinator_space_audience_entries_by_subject
 ON ${entries} (kind, subject_id)`,
	],
	[
		"table",
		denials,
		`CREATE TABLE ${denials} (
 scope_id TEXT NOT NULL REFERENCES coordinator_scopes(scope_id),
 device_id TEXT NOT NULL CHECK (${id("device_id")}),
 source TEXT NOT NULL CHECK (${id("source", 64)}),
 recorded_by_device_id TEXT NOT NULL CHECK (${id("recorded_by_device_id")}),
 recorded_at TEXT NOT NULL,
 PRIMARY KEY (scope_id, device_id)
) STRICT`,
	],
	...appendOnly({
		name: "coordinator_space_device_denial",
		table: denials,
		collision: "(scope_id = NEW.scope_id AND device_id = NEW.device_id)",
		error: "space_device_denial_immutable",
	}),
	// `subject_id` is the Space, Team or group the change is about, or the device or person an
	// event is about. `event` names what happened when no one edited an audience or a Team.
	[
		"table",
		commits,
		`CREATE TABLE ${commits} (
 commit_id TEXT PRIMARY KEY NOT NULL CHECK (${id("commit_id", 128)}),
 group_id TEXT NOT NULL REFERENCES groups(group_id),
 kind TEXT NOT NULL CHECK (kind IN ('freeze', 'freeze_cancel', 'adoption', 'audience_edit', 'team_edit', 'event')),
 subject_id TEXT NOT NULL CHECK (${id("subject_id")}),
 event TEXT CHECK (${id("event", 64)}),
 revision INTEGER CHECK (revision BETWEEN 0 AND 9007199254740991),
 plan_digest TEXT CHECK (${digest("plan_digest")}),
 signed_by_device_id TEXT CHECK (${id("signed_by_device_id")}),
 created_at TEXT NOT NULL,
 CHECK ((kind = 'event') = (event IS NOT NULL)),
 CHECK ((kind IN ('audience_edit', 'team_edit')) = (revision IS NOT NULL)),
 CHECK ((kind IN ('adoption', 'audience_edit', 'team_edit')) = (plan_digest IS NOT NULL)),
 CHECK (kind = 'event' OR signed_by_device_id IS NOT NULL)
) STRICT`,
	],
	[
		"index",
		"coordinator_access_commits_by_revision",
		`CREATE UNIQUE INDEX coordinator_access_commits_by_revision
 ON ${commits} (kind, subject_id, revision) WHERE revision IS NOT NULL`,
	],
	[
		"index",
		"coordinator_access_commits_by_group",
		`CREATE INDEX coordinator_access_commits_by_group
 ON ${commits} (group_id, created_at)`,
	],
	...appendOnly({
		name: "coordinator_access_commit",
		table: commits,
		collision: `commit_id = NEW.commit_id
 OR (kind = NEW.kind AND subject_id = NEW.subject_id AND revision = NEW.revision)`,
		error: "access_commit_immutable",
	}),
];

/** Every object 0067 installs. */
export const SPACE_AUDIENCE_OBJECTS = definitions.map(([type, name]) => ({ type, name }));

export const SPACE_AUDIENCE_SCHEMA_SQL = `${definitions
	.map(
		([, , sql]) =>
			`${sql.replace(/^CREATE (TABLE|INDEX|UNIQUE INDEX|TRIGGER) /u, "CREATE $1 IF NOT EXISTS ")};`,
	)
	.join("\n\n")}\n`;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const tableNames = SPACE_AUDIENCE_TABLES.map(quote).join(", ");

/** Present only when every definition matches and the tables have no other index or trigger. */
export const SPACE_AUDIENCE_PRESENT_SQL = `SELECT
 (count(*) = ${definitions.length} AND ${definitions.length} = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) IN (${tableNames}) AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE (type, name, sql) IN (VALUES ${definitions
		.map((entry) => `(${entry.map(quote).join(", ")})`)
		.join(",\n")})`;

/** SQLite connections can also install a temporary trigger on a main-schema table. */
export const SQLITE_SPACE_AUDIENCE_PRESENT_SQL = `SELECT present AND NOT EXISTS (
 SELECT 1 FROM temp.sqlite_schema WHERE type = 'trigger' AND lower(tbl_name) IN (${tableNames})
 ) AS present FROM (${SPACE_AUDIENCE_PRESENT_SQL})`;

/**
 * IF NOT EXISTS skips an object whose name is taken. The last statement fails the migration
 * then, so it is not recorded and none of it stays.
 */
export const SPACE_AUDIENCE_MIGRATION_SQL = `${SPACE_AUDIENCE_SCHEMA_SQL}
SELECT CASE WHEN (${SPACE_AUDIENCE_PRESENT_SQL}) THEN 1
 ELSE json('space_audience_schema_conflict') END AS installed;
`;
