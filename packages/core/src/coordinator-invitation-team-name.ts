/**
 * The Team's name for a person's invitation, as the admin saw it. The coordinator otherwise knows a
 * Team only by its ID. Only the verified claimant may read a name. Each write that ends an invitation
 * also runs `deleteEndedTeamNames`. A trigger on the invitations can't do that, because a Worker
 * without 0073 refuses invitation storage with a trigger that it doesn't know.
 *
 * Migration 0073 and SQLite startup install the table, and nothing repairs it.
 */

import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { forSpacesToo } from "./coordinator-invitation-space-destinations.js";
import { normalizeHumanPresentationName } from "./project-invite-identity.js";

export const INVITATION_TEAM_NAME_MIGRATION = "0073_add_invitation_team_names.sql";

export const INVITATION_TEAM_NAME_TABLE = "coordinator_invitation_team_names";

const PENDING_ONLY = `${INVITATION_TEAM_NAME_TABLE}_pending_only`;

/** The definitions, as `sqlite_schema` stores them. */
const definitions: readonly (readonly [type: string, name: string, sql: string])[] = [
	[
		"table",
		INVITATION_TEAM_NAME_TABLE,
		`CREATE TABLE ${INVITATION_TEAM_NAME_TABLE} (
 invitation_id TEXT PRIMARY KEY NOT NULL CHECK (
  length(invitation_id) BETWEEN 1 AND 128 AND invitation_id = trim(invitation_id)
  AND instr(invitation_id, char(0)) = 0),
 team_name TEXT NOT NULL CHECK (
  length(team_name) BETWEEN 1 AND 120 AND team_name = trim(team_name)
  AND instr(team_name, char(0)) = 0)
) STRICT, WITHOUT ROWID`,
	],
	[
		"trigger",
		PENDING_ONLY,
		`CREATE TRIGGER ${PENDING_ONLY}
BEFORE INSERT ON ${INVITATION_TEAM_NAME_TABLE}
WHEN NOT EXISTS (
 SELECT 1 FROM coordinator_person_invitations p
 WHERE p.invitation_id = NEW.invitation_id AND p.version = 2
  AND p.destination_kind = 'team' AND p.state IN ('invited', 'claimed')
)
BEGIN
 SELECT RAISE(ABORT, 'invitation_team_name_not_pending');
END`,
	],
];

export const INVITATION_TEAM_NAME_SCHEMA_SQL = `${definitions
	.map(([, , sql]) => `${sql.replace(/^CREATE (TABLE|TRIGGER) /u, "CREATE $1 IF NOT EXISTS ")};`)
	.join("\n\n")}\n`;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const table = quote(INVITATION_TEAM_NAME_TABLE);

/** Present only when every definition matches one of `accepted`, with no other index or trigger. */
const presentAs = (accepted: typeof definitions) => `SELECT
 (count(*) = ${definitions.length} AND ${definitions.length} = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) = ${table} AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE (type, name, sql) IN (VALUES
 ${accepted.map((entry) => `(${entry.map(quote).join(", ")})`).join(",\n ")})`;

const spaceDefinitions = definitions.map(
	([type, name, sql]) => [type, name, forSpacesToo(sql)] as const,
);
const widened = spaceDefinitions.filter(([, , sql], index) => sql !== definitions[index]?.[2]);

/** Present as 0073 or 0074 left it. Either one holds a Team's name. */
export const INVITATION_TEAM_NAME_PRESENT_SQL = presentAs([...definitions, ...widened]);

/** A temporary object on a SQLite connection could stand in for the table or change its writes. */
const onSqlite = (present: string) => `SELECT present AND NOT EXISTS (
 SELECT 1 FROM temp.sqlite_schema WHERE lower(name) = ${table} OR lower(tbl_name) = ${table}
 ) AS present FROM (${present})`;

export const SQLITE_INVITATION_TEAM_NAME_PRESENT_SQL = onSqlite(INVITATION_TEAM_NAME_PRESENT_SQL);

/** Present only as 0074 left it, which also holds a Space's name. */
export const INVITATION_TEAM_NAME_SPACES_PRESENT_SQL = presentAs(spaceDefinitions);
export const SQLITE_INVITATION_TEAM_NAME_SPACES_PRESENT_SQL = onSqlite(
	INVITATION_TEAM_NAME_SPACES_PRESENT_SQL,
);

/** What 0074 runs for this table. */
export const INVITATION_TEAM_NAME_SPACE_TRIGGERS_SQL = widened
	.map(([, name, sql]) => `DROP TRIGGER IF EXISTS ${name};\n${sql};`)
	.join("\n\n");

/** Whether any of the names is taken, or the table already has an object. */
export const INVITATION_TEAM_NAME_TAKEN_SQL = `SELECT count(*) FROM main.sqlite_schema
 WHERE lower(tbl_name) = ${table}
  OR lower(name) IN (${definitions.map(([, name]) => quote(name)).join(", ")})`;

const COMMENT = `-- The Team's name as the admin saw it, for the page that the invited person reads before joining.
-- The write that ends an invitation deletes its name. An invitation that only expired keeps the row
-- until the next invitation action or scheduled run. Nobody may read it after the expiry, not even
-- the invited person, so a reader has to check expires_at.
`;

/** The last statement fails the migration where IF NOT EXISTS skipped a taken name. */
/** Its check accepts the trigger that 0074 puts in place, so 0073 can run again after 0074. */
export const INVITATION_TEAM_NAME_MIGRATION_SQL = `${COMMENT}${INVITATION_TEAM_NAME_SCHEMA_SQL}
SELECT CASE WHEN (${INVITATION_TEAM_NAME_PRESENT_SQL}
) THEN 1 ELSE json('invitation_team_name_schema_conflict') END AS installed;
`;

/** The present check for one store. Its value is 1 only while the storage is exactly as shipped. */
export const invitationTeamNamesPresent = (checkTemp: boolean | undefined) =>
	`(SELECT present FROM (${checkTemp ? SQLITE_INVITATION_TEAM_NAME_PRESENT_SQL : INVITATION_TEAM_NAME_PRESENT_SQL}))`;

/**
 * The rule for a Team's name on a device, already applied: at most 120 characters, none of them a
 * control or text-direction character, and nothing that looks like an ID.
 */
export function isInvitationTeamName(value: unknown): value is string {
	if (typeof value !== "string" || /\p{Cs}/u.test(value)) return false;
	try {
		return normalizeHumanPresentationName(value, "team_name") === value;
	} catch {
		return false;
	}
}

const MAIN = `main.${INVITATION_TEAM_NAME_TABLE}`;

/**
 * Deletes the name of every invitation that has ended or expired, whoever ended it. The table holds
 * one row for each name that is still needed, so this stays one small statement. Run it only while
 * `invitationTeamNamesPresent` is 1, so that a coordinator without 0073 can still end invitations.
 */
export const deleteEndedTeamNames = (now: string): AuthLinkStatement => ({
	sql: `DELETE FROM ${MAIN} AS n WHERE NOT EXISTS (
 SELECT 1 FROM main.coordinator_person_invitations p WHERE p.invitation_id = n.invitation_id
  AND p.state IN ('invited', 'claimed') AND p.expires_at > ?)`,
	values: [now],
});
