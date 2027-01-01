/**
 * Storage for an admin's staged review of a first-time Team invitation. Nothing writes or reads it
 * yet, and a row gives nobody anything. The claim stays in the invitation tables: an invitation that
 * ends without knowing about this table leaves its row behind, so a reader will have to join it to a
 * claim that is still pending. Migration 0072 and SQLite startup install it, and nothing repairs it.
 */
import { forSpacesToo } from "./coordinator-invitation-space-destinations.js";
export const INVITATION_LINK_REVIEW_MIGRATION = "0072_add_invitation_link_reviews.sql";

export const INVITATION_LINK_REVIEW_TABLE = "coordinator_invitation_link_reviews";

type Definition = readonly [type: string, name: string, sql: string, comment?: string];

/** The approved definitions, as `sqlite_schema` stores them. */
const definitions: readonly Definition[] = [
	[
		"table",
		"coordinator_invitation_link_reviews",
		`CREATE TABLE coordinator_invitation_link_reviews (
 invitation_id TEXT PRIMARY KEY NOT NULL CHECK (
  length(invitation_id) BETWEEN 1 AND 128 AND invitation_id = trim(invitation_id)
  AND instr(invitation_id, char(0)) = 0),
 approval_id TEXT NOT NULL UNIQUE CHECK (
  length(approval_id) BETWEEN 1 AND 256 AND approval_id = trim(approval_id)
  AND instr(approval_id, char(0)) = 0),
 identity_id TEXT NOT NULL CHECK (
  length(identity_id) BETWEEN 1 AND 256 AND identity_id = trim(identity_id)
  AND instr(identity_id, char(0)) = 0),
 approved_by_device_id TEXT NOT NULL CHECK (
  length(approved_by_device_id) BETWEEN 1 AND 256
  AND approved_by_device_id = trim(approved_by_device_id)
  AND instr(approved_by_device_id, char(0)) = 0),
 approved_by_key_id TEXT NOT NULL CHECK (
  length(approved_by_key_id) = 64 AND approved_by_key_id NOT GLOB '*[^a-f0-9]*'
  AND instr(approved_by_key_id, char(0)) = 0),
 review_digest TEXT NOT NULL CHECK (
  length(review_digest) = 64 AND review_digest NOT GLOB '*[^a-f0-9]*'
  AND instr(review_digest, char(0)) = 0),
 claimed_at TEXT NOT NULL CHECK (
  length(claimed_at) = 24
  AND strftime('%Y-%m-%dT%H:%M:%fZ', claimed_at, '+0 seconds') IS claimed_at),
 approved_at TEXT NOT NULL CHECK (
  length(approved_at) = 24
  AND strftime('%Y-%m-%dT%H:%M:%fZ', approved_at, '+0 seconds') IS approved_at),
 expires_at TEXT NOT NULL CHECK (
  length(expires_at) = 24
  AND strftime('%Y-%m-%dT%H:%M:%fZ', expires_at, '+0 seconds') IS expires_at),
 attempt_id TEXT UNIQUE CHECK (attempt_id IS NULL OR (
  length(attempt_id) = 76 AND substr(attempt_id, 1, 12) = 'invite-link:'
  AND substr(attempt_id, 13) NOT GLOB '*[^a-f0-9]*' AND instr(attempt_id, char(0)) = 0)),
 CHECK (claimed_at <= approved_at AND approved_at < expires_at)
) STRICT, WITHOUT ROWID`,
	],
	[
		"trigger",
		"coordinator_invitation_link_reviews_from_claim",
		`CREATE TRIGGER coordinator_invitation_link_reviews_from_claim
BEFORE INSERT ON coordinator_invitation_link_reviews
WHEN NEW.attempt_id IS NOT NULL OR NOT EXISTS (
 SELECT 1 FROM coordinator_person_invitations p
 WHERE p.invitation_id = NEW.invitation_id AND p.version = 2 AND p.state = 'claimed'
  AND p.destination_kind = 'team' AND p.claim_identity_id IS NULL
  AND p.claimed_at = NEW.claimed_at AND p.claim_email = p.intended_email
  AND substr(p.claim_key_fingerprint, 1, 13) = 'confirmed-v1:'
  AND length(p.claim_key_fingerprint) = 77
  AND substr(p.claim_key_fingerprint, 14) NOT GLOB '*[^a-f0-9]*'
  AND instr(p.claim_key_fingerprint, char(0)) = 0
  AND p.expires_at >= NEW.expires_at
)
BEGIN
 SELECT RAISE(ABORT, 'invitation_link_review_claim_mismatch');
END`,
		"0068 retains the exact account and device proof until this invitation becomes terminal.",
	],
	[
		"trigger",
		"coordinator_invitation_link_reviews_no_replace",
		`CREATE TRIGGER coordinator_invitation_link_reviews_no_replace
BEFORE INSERT ON coordinator_invitation_link_reviews
WHEN EXISTS (
 SELECT 1 FROM coordinator_invitation_link_reviews r
 WHERE r.invitation_id = NEW.invitation_id OR r.approval_id = NEW.approval_id
)
BEGIN
 SELECT RAISE(ABORT, 'invitation_link_review_collision');
END`,
		"A new review first clears the prior one through the reviewed write, not REPLACE.",
	],
	[
		"trigger",
		"coordinator_invitation_link_reviews_pin_review",
		`CREATE TRIGGER coordinator_invitation_link_reviews_pin_review
BEFORE UPDATE ON coordinator_invitation_link_reviews
WHEN NEW.invitation_id IS NOT OLD.invitation_id OR NEW.approval_id IS NOT OLD.approval_id
 OR NEW.identity_id IS NOT OLD.identity_id
 OR NEW.approved_by_device_id IS NOT OLD.approved_by_device_id
 OR NEW.approved_by_key_id IS NOT OLD.approved_by_key_id
 OR NEW.review_digest IS NOT OLD.review_digest OR NEW.claimed_at IS NOT OLD.claimed_at
 OR NEW.approved_at IS NOT OLD.approved_at OR NEW.expires_at IS NOT OLD.expires_at
 OR NEW.attempt_id IS NULL OR NEW.attempt_id IS OLD.attempt_id
 OR EXISTS (SELECT 1 FROM coordinator_invitation_link_reviews r
   WHERE r.attempt_id = NEW.attempt_id AND r.invitation_id <> NEW.invitation_id)
BEGIN
 SELECT RAISE(ABORT, 'invitation_link_review_immutable');
END`,
		"Only the selected attempt may change; the writer proves the prior attempt can no longer finish.",
	],
];

export const INVITATION_LINK_REVIEW_SCHEMA_SQL = `${definitions
	.map(([, , sql, comment]) => {
		const rerunnable = sql.replace(/^CREATE (TABLE|TRIGGER) /u, "CREATE $1 IF NOT EXISTS ");
		return `${comment ? `-- ${comment}\n` : ""}${rerunnable};`;
	})
	.join("\n\n")}\n`;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const table = quote(INVITATION_LINK_REVIEW_TABLE);

/** Present only when every definition matches one of `accepted`, with no other index or trigger. */
const presentAs = (accepted: readonly Definition[]) => `SELECT
 (count(*) = ${definitions.length} AND ${definitions.length} = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) = ${table} AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE (type, name, sql) IN (VALUES
 ${accepted.map(([type, name, sql]) => `(${[type, name, sql].map(quote).join(", ")})`).join(",\n ")})`;

const spaceDefinitions = definitions.map(
	([type, name, sql, comment]) => [type, name, forSpacesToo(sql), comment] as const,
);
const widened = spaceDefinitions.filter(([, , sql], index) => sql !== definitions[index]?.[2]);

/** Present as 0072 or 0074 left it. Either one holds Team reviews. */
export const INVITATION_LINK_REVIEW_PRESENT_SQL = presentAs([...definitions, ...widened]);

/** A temporary object on a SQLite connection could stand in for the table or change its writes. */
const onSqlite = (present: string) => `SELECT present AND NOT EXISTS (
 SELECT 1 FROM temp.sqlite_schema WHERE lower(name) = ${table} OR lower(tbl_name) = ${table}
 ) AS present FROM (${present})`;

export const SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL = onSqlite(
	INVITATION_LINK_REVIEW_PRESENT_SQL,
);

/** Present only as 0074 left it, which also holds Space reviews. */
export const INVITATION_LINK_REVIEW_SPACES_PRESENT_SQL = presentAs(spaceDefinitions);
export const SQLITE_INVITATION_LINK_REVIEW_SPACES_PRESENT_SQL = onSqlite(
	INVITATION_LINK_REVIEW_SPACES_PRESENT_SQL,
);

/** What 0074 runs for this table. */
export const INVITATION_LINK_REVIEW_SPACE_TRIGGERS_SQL = widened
	.map(([, name, sql]) => `DROP TRIGGER IF EXISTS ${name};\n${sql};`)
	.join("\n\n");

/** Whether any of the names is taken, or the table already has an object. */
export const INVITATION_LINK_REVIEW_TAKEN_SQL = `SELECT count(*) FROM main.sqlite_schema
 WHERE lower(tbl_name) = ${table}
  OR lower(name) IN (${definitions.map(([, name]) => quote(name)).join(", ")})`;

/**
 * The last statement fails the migration where IF NOT EXISTS skipped a taken name. It accepts the
 * trigger that 0074 puts in place too, so that 0072 can run again after 0074.
 */
export const INVITATION_LINK_REVIEW_MIGRATION_SQL = `${INVITATION_LINK_REVIEW_SCHEMA_SQL}
SELECT CASE WHEN (${INVITATION_LINK_REVIEW_PRESENT_SQL}
) THEN 1 ELSE json('invitation_link_review_schema_conflict') END AS installed;
`;
