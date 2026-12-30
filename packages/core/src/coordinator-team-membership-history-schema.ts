/*
 * The ordered history of removals from a Team and, later, readmissions to it. Migration 0069 and
 * SQLite startup install it. It only adds objects: the removals of migration 0052 stay as they
 * are, and a trigger copies each new one here. Nothing records a readmission yet, and nothing
 * reads the history yet.
 *
 * For the readers that will use it:
 * - `seq` orders every event. It is `removal_seq` until the first readmission and is never below
 *   the highest `removal_seq` afterwards.
 * - A person is removed from a Team when their event with the highest `seq` is 'removed'.
 * - The number an invitation is issued after is `COALESCE(max(seq), 0)` over the whole table, all
 *   groups and kinds. A removal came after it when `kind = 'removed' AND seq >` that number.
 * - A check for changes in one group compares `max(seq) WHERE group_id = ?`.
 * - Never use `max(removal_seq)` or `sqlite_sequence` for either.
 * - Refuse unless the storage is present, and on SQLite also check for temporary triggers.
 */

export const TEAM_MEMBERSHIP_HISTORY_MIGRATION = "0069_add_team_membership_history.sql";

const EVENTS = "coordinator_team_membership_events";
const REMOVALS = "coordinator_team_member_removals";
const COLUMNS =
	"seq, group_id, team_id, identity_id, kind, actor_device_id, occurred_at, removal_seq";

type Definition = readonly [
	type: "table" | "index" | "trigger",
	name: string,
	table: string,
	sql: string,
];

const trigger = (name: string, on: string, table: string, body: string): Definition => [
	"trigger",
	name,
	table,
	`CREATE TRIGGER ${name}
${on} ON ${table}
${body}`,
];

const refuse = (error: string) => `BEGIN
 SELECT RAISE(ABORT, '${error}');
END`;

const definitions: readonly Definition[] = [
	[
		"table",
		EVENTS,
		EVENTS,
		// Not STRICT: a removal that 0052 accepts must never fail to be copied.
		`CREATE TABLE ${EVENTS} (
 seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK (seq > 0),
 group_id TEXT NOT NULL,
 team_id TEXT NOT NULL,
 identity_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('removed', 'readmitted')),
 actor_device_id TEXT,
 occurred_at TEXT NOT NULL,
 removal_seq INTEGER UNIQUE,
 CHECK (removal_seq IS NULL OR (kind = 'removed' AND seq >= removal_seq))
)`,
	],
	[
		"index",
		`${EVENTS}_by_member`,
		EVENTS,
		`CREATE INDEX ${EVENTS}_by_member
 ON ${EVENTS} (group_id, team_id, identity_id, seq)`,
	],
	[
		"index",
		`${EVENTS}_by_group`,
		EVENTS,
		`CREATE INDEX ${EVENTS}_by_group ON ${EVENTS} (group_id, seq)`,
	],
	/*
	 * INSERT OR REPLACE deletes a row without its DELETE trigger, so an insert can't collide. An
	 * automatic seq reads as -1 here. A person's first event is the copy of a 0052 removal, which
	 * older readers see, and their events alternate from then on.
	 */
	trigger(
		`${EVENTS}_append_only`,
		"BEFORE INSERT",
		EVENTS,
		`WHEN (NEW.seq <> -1 AND NEW.seq <= COALESCE((SELECT max(seq) FROM ${EVENTS}), 0))
 OR EXISTS (SELECT 1 FROM ${EVENTS} WHERE removal_seq = NEW.removal_seq)
 OR NEW.kind = COALESCE((SELECT kind FROM ${EVENTS} WHERE group_id = NEW.group_id
  AND team_id = NEW.team_id AND identity_id = NEW.identity_id ORDER BY seq DESC LIMIT 1), 'readmitted')
 OR (NEW.removal_seq IS NULL AND NOT EXISTS (SELECT 1 FROM ${EVENTS} WHERE group_id = NEW.group_id
  AND team_id = NEW.team_id AND identity_id = NEW.identity_id))
${refuse("team_membership_history_append_only")}`,
	),
	...(["UPDATE", "DELETE"] as const).map((verb) =>
		trigger(
			`${EVENTS}_no_${verb.toLowerCase()}`,
			`BEFORE ${verb}`,
			EVENTS,
			refuse("team_membership_history_immutable"),
		),
	),
	// In the statement that records the removal, so neither is stored without the other.
	trigger(
		`${EVENTS}_from_removal`,
		"AFTER INSERT",
		REMOVALS,
		`BEGIN
 INSERT INTO ${EVENTS} (${COLUMNS})
 SELECT max(NEW.removal_seq, COALESCE(max(seq), 0) + 1), NEW.group_id, NEW.team_id,
  NEW.identity_id, 'removed', NEW.removed_by_device_id, NEW.removed_at, NEW.removal_seq
 FROM ${EVENTS};
END`,
	),
];

/** Every object 0069 installs. */
export const TEAM_MEMBERSHIP_HISTORY_OBJECTS = definitions.map(([type, name]) => ({ type, name }));

export const TEAM_MEMBERSHIP_HISTORY_SCHEMA_SQL = `${definitions
	.map(
		([, , , sql]) =>
			`${sql.replace(/^CREATE (TABLE|INDEX|TRIGGER) /u, "CREATE $1 IF NOT EXISTS ")};`,
	)
	.join("\n\n")}\n`;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const onEvents = definitions.filter(([, , table]) => table === EVENTS).length;

/** 1 only when every definition matches and the history table has no other index or trigger. */
export const TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL = `SELECT
 (count(*) = ${definitions.length} AND ${onEvents} = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) = '${EVENTS}' AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE (type, name, tbl_name, sql) IN (VALUES ${definitions
		.map((entry) => `(${entry.map(quote).join(", ")})`)
		.join(",\n")})`;

/** Copies the removals that have no event yet, oldest first. Changes no removal. */
export const TEAM_MEMBERSHIP_HISTORY_BACKFILL_SQL = `INSERT INTO ${EVENTS} (${COLUMNS})
 SELECT r.removal_seq, r.group_id, r.team_id, r.identity_id, 'removed', r.removed_by_device_id,
  r.removed_at, r.removal_seq
 FROM ${REMOVALS} r
 WHERE NOT EXISTS (SELECT 1 FROM ${EVENTS} e WHERE e.removal_seq = r.removal_seq)
 ORDER BY r.removal_seq;
`;

/**
 * IF NOT EXISTS skips an object whose name is taken. The check then fails the migration before
 * anything is copied, so it is not recorded and none of it stays.
 */
export const TEAM_MEMBERSHIP_HISTORY_MIGRATION_SQL = `${TEAM_MEMBERSHIP_HISTORY_SCHEMA_SQL}
SELECT CASE WHEN (${TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL}) THEN 1
 ELSE json('team_membership_history_schema_conflict') END AS installed;

${TEAM_MEMBERSHIP_HISTORY_BACKFILL_SQL}`;
