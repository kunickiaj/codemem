/**
 * Private storage for invitations that name a person by email. Nothing that reads or accepts
 * `coordinator_invites` reads these tables, and no row here gives anyone access.
 *
 * An invitation goes from `invited` to `claimed` to `approved`, and `cancelled` ends either
 * pending state. Expiry is read from `expires_at`. The sign-ins table holds a claim in progress:
 * a device starts it, then its browser verifies the account.
 *
 * A claim that follows the recipient's confirmation of the device stores its fingerprint with a
 * prefix. `coordinator-person-invitation-device.ts` reads it.
 *
 * An invitation that ends, `cancelled` or `approved`, keeps only its receipt: no email, token or
 * claim field except the claim time, and no sign-ins. A later claim or approval must check
 * `expires_at` itself, because an expired row is only ended by the admin's next request.
 *
 * Whoever starts a sign-in passes the coordinator's time as `created_at_ms`. The insert is refused
 * unless its invitation is `invited` or `claimed` and unexpired at that time, and it deletes every
 * sign-in that had expired by then. A sign-in never moves to another invitation.
 */
export const PERSON_INVITATION_MIGRATION = "0068_add_person_invitations.sql";

const invitations = "coordinator_person_invitations";
const signIns = "coordinator_person_invitation_sign_ins";

export const PERSON_INVITATION_TABLES = [invitations, signIns] as const;

const id = (column: string, max = 256) =>
	`length(trim(${column})) > 0 AND length(${column}) <= ${max} AND instr(${column}, char(0)) = 0`;
const digest = (column: string) =>
	`length(${column}) = 64 AND ${column} NOT GLOB '*[^a-f0-9]*' AND instr(${column}, char(0)) = 0`;

/** Set together with the claim time, and held only while claimed. */
const CLAIM = [
	"claim_issuer",
	"claim_subject",
	"claim_email",
	"claim_auth_config_revision",
	"claim_device_id",
	"claim_public_key",
	"claim_key_fingerprint",
] as const;
/** Held only while claimed, and only when they apply. A first-time recipient has no Identity. */
const OPTIONAL_CLAIM = ["claim_identity_id", "claim_display_name", "claim_device_display_name"];
const APPROVAL = ["approved_at", "approval_commit_id", "approved_identity_id"] as const;
/** What an invitation that has ended no longer holds. */
export const PERSON_INVITATION_ENDED_COLUMNS: readonly string[] = [
	"intended_email",
	"token_ciphertext",
	"token_key_id",
	...CLAIM,
	...OPTIONAL_CLAIM,
];
/** Never change after the insert. */
const PINNED = [
	"rowid",
	"invitation_id",
	"version",
	"group_id",
	"destination_kind",
	"destination_id",
	"coordinator_id",
	"token_digest",
	"issued_after_removal_seq",
	"issued_after_membership_event_id",
	"issued_destination_revision",
	"created_at",
	"expires_at",
];

const changed = (columns: readonly string[]) =>
	columns.map((column) => `NEW.${column} IS NOT OLD.${column}`).join("\n OR ");
/** The one format of `Date.toISOString`, for a real date and time. */
const timestamp = (column: string) =>
	`length(${column}) = 24 AND instr(${column}, char(0)) = 0
  AND strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '+0 seconds') IS ${column}`;
const together = (columns: readonly string[], when: string) =>
	columns.map((column) => ` CHECK ((${column} IS NOT NULL) = (${when}))`).join(",\n");

const trigger = (name: string, on: string, when: string | null, error: string) =>
	[
		"trigger",
		name,
		`CREATE TRIGGER ${name}
${on} ON ${invitations}${when ? `\nWHEN ${when}` : ""}
BEGIN
 SELECT RAISE(ABORT, '${error}');
END`,
	] as const;

const definitions: readonly (readonly [type: string, name: string, sql: string])[] = [
	[
		"table",
		invitations,
		`CREATE TABLE ${invitations} (
 invitation_id TEXT PRIMARY KEY NOT NULL CHECK (${id("invitation_id", 128)}),
 version INTEGER NOT NULL CHECK (version >= 1),
 group_id TEXT NOT NULL REFERENCES groups(group_id),
 destination_kind TEXT NOT NULL CHECK (destination_kind IN ('team', 'space')),
 destination_id TEXT NOT NULL CHECK (${id("destination_id")}),
 coordinator_id TEXT NOT NULL CHECK (${id("coordinator_id")}),
 intended_email TEXT CHECK (${id("intended_email", 320)}),
 token_digest TEXT NOT NULL UNIQUE CHECK (${digest("token_digest")}),
 token_ciphertext TEXT,
 token_key_id TEXT,
 state TEXT NOT NULL CHECK (state IN ('invited', 'claimed', 'approved', 'cancelled')),
 issued_after_removal_seq INTEGER NOT NULL CHECK (issued_after_removal_seq >= 0),
 issued_after_membership_event_id INTEGER NOT NULL CHECK (issued_after_membership_event_id >= 0),
 issued_destination_revision INTEGER NOT NULL CHECK (issued_destination_revision >= 0),
 created_at TEXT NOT NULL CHECK (${timestamp("created_at")}),
 expires_at TEXT NOT NULL CHECK (${timestamp("expires_at")}),
 cancelled_at TEXT,
${["claimed_at", ...CLAIM, ...OPTIONAL_CLAIM, ...APPROVAL].map((column) => ` ${column} TEXT,`).join("\n")}
 CHECK (expires_at > created_at),
 CHECK ((intended_email IS NOT NULL) = (state IN ('invited', 'claimed'))),
 CHECK ((token_ciphertext IS NOT NULL) = (state IN ('invited', 'claimed'))),
 CHECK ((token_key_id IS NOT NULL) = (token_ciphertext IS NOT NULL)),
 CHECK ((cancelled_at IS NOT NULL) = (state = 'cancelled')),
 CHECK (state = 'cancelled' OR (claimed_at IS NOT NULL) = (state IN ('claimed', 'approved'))),
${together(CLAIM, "state = 'claimed'")},
${OPTIONAL_CLAIM.map((column) => ` CHECK (${column} IS NULL OR (state = 'claimed' AND claimed_at IS NOT NULL))`).join(",\n")},
${together(APPROVAL, "state = 'approved'")}
) STRICT`,
	],
	[
		"index",
		`${invitations}_by_destination`,
		`CREATE INDEX ${invitations}_by_destination
 ON ${invitations} (group_id, destination_kind, destination_id, state)`,
	],
	// INSERT OR REPLACE deletes a row without its DELETE trigger, so an insert can't collide.
	trigger(
		`${invitations}_starts_invited`,
		"BEFORE INSERT",
		`NEW.state IS NOT 'invited' OR EXISTS (SELECT 1 FROM ${invitations}
 WHERE rowid = NEW.rowid OR invitation_id = NEW.invitation_id OR token_digest = NEW.token_digest)`,
		"person_invitation_immutable",
	),
	trigger(`${invitations}_rowid`, "AFTER INSERT", "NEW.rowid < 1", "person_invitation_immutable"),
	trigger(
		`${invitations}_forward_only`,
		"BEFORE UPDATE",
		`NOT ((OLD.state = 'invited' AND NEW.state IN ('claimed', 'cancelled'))
  OR (OLD.state = 'claimed' AND NEW.state IN ('approved', 'cancelled')))
 OR ${changed(PINNED)}
 OR (NEW.state = 'claimed' AND (${changed(["intended_email", "token_ciphertext", "token_key_id"])}))
 OR (NEW.state <> 'claimed' AND (NEW.claimed_at IS NOT OLD.claimed_at
  OR ${PERSON_INVITATION_ENDED_COLUMNS.map((column) => `NEW.${column} IS NOT NULL`).join("\n  OR ")}))`,
		"person_invitation_immutable",
	),
	trigger(`${invitations}_no_delete`, "BEFORE DELETE", null, "person_invitation_immutable"),
	[
		"table",
		signIns,
		`CREATE TABLE ${signIns} (
 sign_in_id TEXT PRIMARY KEY NOT NULL CHECK (${id("sign_in_id", 128)}),
 invitation_id TEXT NOT NULL REFERENCES ${invitations}(invitation_id),
 device_id TEXT NOT NULL CHECK (${id("device_id")}),
 public_key TEXT NOT NULL,
 key_fingerprint TEXT NOT NULL CHECK (${digest("key_fingerprint")}),
 device_display_name TEXT,
 browser_start_hash TEXT NOT NULL UNIQUE CHECK (${digest("browser_start_hash")}),
 state TEXT NOT NULL CHECK (state IN ('started', 'pending', 'consumed', 'expired')),
 state_hash TEXT UNIQUE CHECK (${digest("state_hash")}),
 binder_hash TEXT UNIQUE CHECK (${digest("binder_hash")}),
 issuer TEXT NOT NULL,
 auth_config_revision TEXT NOT NULL CHECK (${digest("auth_config_revision")}),
 redirect_uri TEXT NOT NULL,
 nonce TEXT,
 pkce_verifier TEXT,
 created_at_ms INTEGER NOT NULL,
 expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > created_at_ms),
${together(["state_hash", "binder_hash", "nonce", "pkce_verifier"], "state = 'pending'")}
) STRICT`,
	],
	[
		"index",
		`${signIns}_by_invitation`,
		`CREATE INDEX ${signIns}_by_invitation
 ON ${signIns} (invitation_id, expires_at_ms)`,
	],
	[
		"index",
		`${signIns}_by_expiry`,
		`CREATE INDEX ${signIns}_by_expiry
 ON ${signIns} (expires_at_ms)`,
	],
	[
		"trigger",
		`${invitations}_ends_sign_ins`,
		`CREATE TRIGGER ${invitations}_ends_sign_ins
AFTER UPDATE ON ${invitations}
WHEN NEW.state IN ('cancelled', 'approved')
BEGIN
 DELETE FROM ${signIns} WHERE invitation_id = NEW.invitation_id;
END`,
	],
	// An expiry that SQLite can't read as the stored format counts as expired.
	[
		"trigger",
		`${signIns}_needs_pending`,
		`CREATE TRIGGER ${signIns}_needs_pending
BEFORE INSERT ON ${signIns}
WHEN NOT EXISTS (SELECT 1 FROM ${invitations}
 WHERE invitation_id = NEW.invitation_id AND state IN ('invited', 'claimed')
  AND ${timestamp("expires_at")}
  AND CAST(strftime('%s', expires_at) AS INTEGER) * 1000 + CAST(substr(expires_at, 21, 3) AS INTEGER)
   > NEW.created_at_ms)
BEGIN
 SELECT RAISE(ABORT, 'person_invitation_sign_in_unavailable');
END`,
	],
	[
		"trigger",
		`${signIns}_keeps_parent`,
		`CREATE TRIGGER ${signIns}_keeps_parent
BEFORE UPDATE ON ${signIns}
WHEN NEW.invitation_id IS NOT OLD.invitation_id
BEGIN
 SELECT RAISE(ABORT, 'person_invitation_immutable');
END`,
	],
	[
		"trigger",
		`${signIns}_purges_expired`,
		`CREATE TRIGGER ${signIns}_purges_expired
AFTER INSERT ON ${signIns}
BEGIN
 DELETE FROM ${signIns} WHERE expires_at_ms <= NEW.created_at_ms;
END`,
	],
];

/** Every object 0068 installs. */
export const PERSON_INVITATION_OBJECTS = definitions.map(([type, name]) => ({ type, name }));

export const PERSON_INVITATION_SCHEMA_SQL = `${definitions
	.map(
		([, , sql]) => `${sql.replace(/^CREATE (TABLE|INDEX|TRIGGER) /u, "CREATE $1 IF NOT EXISTS ")};`,
	)
	.join("\n\n")}\n`;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const tableNames = PERSON_INVITATION_TABLES.map(quote).join(", ");

/** Present only when every definition matches and the tables have no other index or trigger. */
export const PERSON_INVITATION_PRESENT_SQL = `SELECT
 (count(*) = ${definitions.length} AND ${definitions.length} = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) IN (${tableNames}) AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE (type, name, sql) IN (VALUES ${definitions
		.map((entry) => `(${entry.map(quote).join(", ")})`)
		.join(",\n")})`;

/** SQLite connections can also install a temporary trigger on a main-schema table. */
export const SQLITE_PERSON_INVITATION_PRESENT_SQL = `SELECT present AND NOT EXISTS (
 SELECT 1 FROM temp.sqlite_schema WHERE type = 'trigger' AND lower(tbl_name) IN (${tableNames})
 ) AS present FROM (${PERSON_INVITATION_PRESENT_SQL})`;

/**
 * IF NOT EXISTS skips an object whose name is taken. The last statement fails the migration
 * then, so it is not recorded and none of it stays.
 */
export const PERSON_INVITATION_MIGRATION_SQL = `${PERSON_INVITATION_SCHEMA_SQL}
SELECT CASE WHEN (${PERSON_INVITATION_PRESENT_SQL}) THEN 1
 ELSE json('person_invitation_schema_conflict') END AS installed;
`;
