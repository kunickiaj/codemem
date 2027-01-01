/**
 * What has to hold before a Team invitation can give a first-time person anything: the account was
 * never connected to anyone, and the device and key have no earlier owner. Each condition reads its
 * values from one JSON value named `q.j`, so that a later write can run it as a guard.
 */
import { AUTH_DEVICE_CLAIM_LEGACY_NEW_IDENTITY_SQL } from "./coordinator-auth-device-claim-eligibility.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { type AtomicReader, readSnapshot, snapshotGuard } from "./coordinator-auth-read-set.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import {
	CLAIMED_REMOVAL,
	REMOVAL_KEY_LIMIT,
	removalEvidenceConditions,
} from "./coordinator-person-invitation-removal-checks.js";
import { TEAM_APPROVAL_SHARED_CONDITIONS } from "./coordinator-person-invitation-team-approval-checks.js";

type Condition = readonly [reason: string, sql: string];

const value = (name: string) => `json_extract(q.j, '$.${name}')`;
const PROSPECTIVE = value("prospective_identity_id");
const DEVICE = value("claim_device_id");
const KEY_ID = value("key_id");
const PUBLIC_KEY = value("claim_public_key");

const none = (table: string, where: string) =>
	`NOT EXISTS (SELECT 1 FROM main.${table} r WHERE ${where})`;

/**
 * An unfinished invitation-only attempt on this device only proposes an Identity, so it records no
 * owner: this completion's attempt, or one that an earlier invitation left behind.
 */
const NOT_UNFINISHED_INVITATION = `NOT (r.attempt_id GLOB 'invite-link:*'
  AND r.state NOT IN ('finalized', 'session_redeemed') AND r.device_id IS ${DEVICE})`;

/** Records that tie an account to an Identity: table, subject column, Identity column, filter. */
const ACCOUNT_RECORDS: readonly (readonly [string, string, string, string?])[] = [
	["coordinator_auth_account_links", "subject", "identity_id"],
	["coordinator_auth_account_connection_history", "subject", "identity_id"],
	["coordinator_auth_sessions", "subject", "identity_id"],
	["coordinator_headless_link_provenance", "subject", "identity_id"],
	[
		"coordinator_auth_link_attempts",
		"account_subject",
		"identity_id",
		"r.state IN ('finalized', 'session_redeemed')",
	],
	["coordinator_owner_enrollment_attempts", "account_subject", "identity_id"],
	["coordinator_device_rebind_attempts", "account_subject", "target_identity_id"],
	["coordinator_account_change_attempts", "target_subject", "identity_id"],
	["coordinator_auth_account_connection_unlinks", "target_subject", "identity_id"],
];

const ofAccount = (subject: string, filter = "1") => `r.coordinator_id = ${value("coordinator_id")}
  AND r.issuer = ${value("claim_issuer")} AND r.${subject} = ${value("claim_subject")} AND ${filter}`;

/** Whether this Identity is the claim's, or any record ties the account to it. */
const isOfAccount = (identity: string) =>
	[
		`${identity} = ${value("claim_identity_id")}`,
		...ACCOUNT_RECORDS.map(
			([table, subject, column, filter]) => `EXISTS (SELECT 1 FROM main.${table} r
   WHERE ${ofAccount(subject, filter)} AND r.${column} = ${identity})`,
		),
	].join("\n  OR ");

const notRemoved = (table: string) =>
	`NOT EXISTS (SELECT 1 FROM main.${table} m WHERE ${isOfAccount("m.identity_id")})`;

const ACCOUNT_CONDITIONS: readonly Condition[] = [
	["account_belongs_to_removed_person", notRemoved("coordinator_team_member_removals")],
	[
		"account_already_linked",
		none("coordinator_auth_account_links", `${ofAccount("subject")} AND r.revoked_at_ms IS NULL`),
	],
	["account_previously_linked", `${value("claim_identity_id")} IS NULL`],
	...ACCOUNT_RECORDS.map(
		([table, subject, , filter]) =>
			["account_previously_linked", none(table, ofAccount(subject, filter))] as const,
	),
];

/** Nobody has the prospective Identity yet. */
const IDENTITY_CONDITIONS: readonly Condition[] = [
	...[
		"enrolled_devices",
		"coordinator_device_ownership_bindings",
		"coordinator_auth_account_links",
		"coordinator_auth_account_connection_history",
		"coordinator_team_members",
		"coordinator_team_member_removals",
		"coordinator_device_removals",
	].map(
		(table) => ["identity_unavailable", none(table, `r.identity_id = ${PROSPECTIVE}`)] as const,
	),
	[
		"identity_unavailable",
		none(
			"coordinator_space_audience_entries",
			`r.kind = 'identity' AND r.subject_id = ${PROSPECTIVE}`,
		),
	],
];

interface DeviceRecord {
	readonly table: string;
	/** `key_id`, where the table always stores a canonical one. */
	readonly keyId?: "key_id";
	readonly publicKey?: string;
	/** Who the record says has the device or key. */
	readonly person?: string;
	readonly device?: string;
	readonly filter?: string;
}

/** Not every store has installed these. */
const OPTIONAL_TABLES = [
	"coordinator_owner_enrollment_qualifications",
	"coordinator_legacy_owner_resolutions",
	"coordinator_readiness_bindings",
	"coordinator_project_inventory",
	"coordinator_source_attachment_acks",
];

const isInstalled = (table: string, installed: ReadonlySet<string>) =>
	!OPTIONAL_TABLES.includes(table) || installed.has(table);

/** Records that keep a canonical key ID beside a device's exact key text. */
const CANONICAL_RECORDS = [
	"enrolled_devices",
	"coordinator_device_removals",
	"coordinator_auth_device_claims",
]
	.map(
		(table) => `SELECT device_id, public_key, key_id FROM main.${table} WHERE length(key_id) = 64`,
	)
	.join(" UNION ALL ");

/** Whether such a record, matching `where`, has this device's exact key text. */
const hasCanonicalRecord = (device: string, text: string, where = "1") =>
	`((r.${device}, r.${text}) IN
  (SELECT device_id, public_key FROM (${CANONICAL_RECORDS}) c WHERE ${where})) IS 1`;

/** Everything that can record a device or key, apart from enrollments and removals. */
const DEVICE_RECORDS: readonly DeviceRecord[] = [
	{ table: "coordinator_device_ownership_bindings", keyId: "key_id", person: "identity_id" },
	{
		table: "coordinator_auth_link_attempts",
		publicKey: "public_key",
		person: "identity_id",
		filter: NOT_UNFINISHED_INVITATION,
	},
	{
		table: "coordinator_auth_controller_attestations",
		publicKey: "public_key",
		person: "identity_id",
	},
	{ table: "coordinator_auth_link_audit_log", person: "identity_id" },
	{
		table: "coordinator_auth_device_claims",
		keyId: "key_id",
		publicKey: "public_key",
		person: "identity_id",
	},
	{
		table: "coordinator_account_change_attempts",
		keyId: "key_id",
		publicKey: "public_key",
		person: "identity_id",
	},
	{
		table: "coordinator_auth_account_connection_unlinks",
		publicKey: "public_key",
		person: "identity_id",
	},
	{
		table: "coordinator_device_rebind_attempts",
		keyId: "key_id",
		publicKey: "public_key",
		person: "current_identity_id",
	},
	{ table: "coordinator_device_rebind_audit_log", person: "previous_identity_id" },
	{
		table: "coordinator_device_rejoin_attempts",
		keyId: "key_id",
		publicKey: "public_key",
		person: "identity_id",
	},
	{ table: "coordinator_device_rejoin_audit_log", person: "identity_id" },
	{
		table: "coordinator_owner_enrollment_attempts",
		keyId: "key_id",
		publicKey: "public_key",
		person: "identity_id",
	},
	{
		table: "coordinator_owner_enrollment_qualifications",
		keyId: "key_id",
		publicKey: "public_key",
		person: "identity_id",
	},
	{
		table: "coordinator_legacy_owner_resolutions",
		keyId: "key_id",
		publicKey: "source_public_key",
		person: "owner_identity_id",
	},
	{
		table: "coordinator_invites",
		device: "bound_device_id",
		publicKey: "bound_public_key",
		person: "coalesce(r.assigned_identity_id, r.target_identity_id, r.recipient_actor_id)",
	},
	{ table: "coordinator_join_requests", publicKey: "public_key" },
	{ table: "coordinator_readiness_bindings", keyId: "key_id", publicKey: "public_key" },
	{ table: "coordinator_project_inventory", publicKey: "public_key" },
	{ table: "coordinator_source_attachment_acks", keyId: "key_id" },
	{
		table: "coordinator_device_revocations",
		device: "evidence_device_id",
		publicKey: "evidence_public_key",
	},
	{ table: "coordinator_person_invitation_sign_ins", publicKey: "public_key" },
	// A claim outlasts its sign-in row. This one names the claimed device and, first-time, no owner.
	{
		table: "coordinator_person_invitations",
		device: "claim_device_id",
		publicKey: "claim_public_key",
		person: "claim_identity_id",
	},
];

/**
 * A key text that wasn't looked up may be the claimed key. One that was, and is some other key or
 * none that the coordinator accepts, isn't. Nor is one that a canonical record gives another key.
 */
const mayBeClaimedKey = (device: string, text: string) => `(r.${text} IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM json_each(${value("removal_key_ids")}) k
  WHERE k.key = r.${text} AND k.value IS NOT ${KEY_ID})
  AND NOT ${hasCanonicalRecord(device, text, `c.key_id <> ${KEY_ID}`)})`;

function noEarlierOwner(record: DeviceRecord): Condition {
	const { table, keyId, publicKey, person, device = "device_id", filter = "1" } = record;
	const matches = [`r.${device} IS ${DEVICE}`];
	if (keyId) matches.push(`r.${keyId} IS ${KEY_ID}`);
	if (publicKey) matches.push(`r.${publicKey} IS ${PUBLIC_KEY}`);
	if (publicKey && !keyId) matches.push(mayBeClaimedKey(device, publicKey));
	const named = person?.startsWith("coalesce") ? person : person && `r.${person}`;
	const owned = [`r.${device} IS NOT ${DEVICE}`, ...(named ? [`${named} IS NOT NULL`] : [])];
	const where = `(${matches.join(" OR ")}) AND (${owned.join(" OR ")}) AND ${filter}`;
	return ["device_previously_recorded", none(table, where)];
}

/** The only enrollment a first-time device may have: this one, unowned, in this group. */
const UNOWNED_ENROLLMENT_ONLY = none(
	"enrolled_devices",
	`(r.device_id = ${DEVICE} OR r.key_id = ${KEY_ID} OR r.public_key = ${PUBLIC_KEY}
    OR (r.key_id IS NULL AND ${mayBeClaimedKey("device_id", "public_key")}))
   AND (r.group_id = ${value("group_id")} AND r.device_id = ${DEVICE}
    AND r.public_key = ${PUBLIC_KEY} AND (r.key_id IS NULL OR r.key_id = ${KEY_ID})
    AND r.enabled = 1 AND r.identity_id IS NULL) IS NOT 1`,
);

/**
 * As in `isCurrentScopeMember`: membership `r` counts only with the own source of its Space `s`,
 * or none.
 */
export const FROM_ITS_SPACE = [
	"group_id",
	"coordinator_id",
	"manifest_issuer_device_id",
	"manifest_hash",
]
	.map((field) => `(r.${field} IS NULL OR r.${field} IS s.${field})`)
	.join(" AND ");

/**
 * A membership that this review couldn't show as the device's own access: enrolling the device
 * would bring it back, it is in a Space of another group, or it doesn't count as it is stored.
 */
const NO_HIDDEN_ACCESS = none(
	"coordinator_scope_memberships",
	`r.device_id = ${DEVICE} AND r.status = 'active' AND NOT (EXISTS (
     SELECT 1 FROM main.coordinator_scopes s
     WHERE s.scope_id = r.scope_id AND s.group_id = ${value("group_id")}
      AND r.membership_epoch >= s.membership_epoch AND ${FROM_ITS_SPACE})
    AND EXISTS (SELECT 1 FROM main.enrolled_devices e
     WHERE e.group_id = ${value("group_id")} AND e.device_id = ${DEVICE}))`,
);

/** A removal that names the device or key, by stored ID, by its text or by the looked-up ID. */
const NAMED_REMOVAL = none(
	"coordinator_device_removals",
	`r.device_id = ${DEVICE} OR r.key_id = ${KEY_ID} OR r.public_key = ${PUBLIC_KEY}
    OR EXISTS (SELECT 1 FROM json_each(${value("removal_key_ids")}) k
     WHERE k.key = r.public_key AND k.value = ${KEY_ID})`,
);

/**
 * An admin's review of an older Team didn't exclude this device or key or give it to somebody, and
 * gave no device to the prospective Identity.
 */
const NO_LEGACY_DECISION = `(SELECT ${AUTH_DEVICE_CLAIM_LEGACY_NEW_IDENTITY_SQL}
  FROM (SELECT ${value("coordinator_id")} AS coordinator_id, ${DEVICE} AS device_id,
   ${value("key_fingerprint")} AS fingerprint, ${PROSPECTIVE} AS identity_id) p)`;

const deviceConditions = (installed: ReadonlySet<string>): readonly Condition[] => [
	// Any removal, lifted ones and other groups' included.
	["device_previously_removed", NAMED_REMOVAL],
	// What still matches here has a key that nobody can read.
	["device_history_unverified", `NOT EXISTS (${CLAIMED_REMOVAL})`],
	["device_not_eligible", UNOWNED_ENROLLMENT_ONLY],
	["device_previously_recorded", NO_HIDDEN_ACCESS],
	["device_previously_recorded", NO_LEGACY_DECISION],
	...DEVICE_RECORDS.filter(({ table }) => isInstalled(table, installed)).map(noEarlierOwner),
];

/** Which optional tables are there, with a guard that the answer stays the same. */
async function readOptionalTables(backend: AtomicReader & Parameters<typeof readSnapshot>[0]) {
	const { rows, guards } = await readSnapshot<{ tables: { name: string }[] }>(backend, {
		tables: {
			sql: `SELECT json_object('name', name) AS row FROM main.sqlite_schema
			 WHERE type = 'table' AND name IN (SELECT value FROM json_each(?)) ORDER BY row`,
			values: [JSON.stringify(OPTIONAL_TABLES)],
		},
	});
	return { installed: new Set(rows.tables.map(({ name }) => name)), guard: guards.tables };
}

const CLAIM_CONDITIONS: readonly Condition[] = [
	["claim_not_approvable", TEAM_APPROVAL_SHARED_CONDITIONS.claim],
	["claim_not_approvable", `${value("claimed_at")} <= ${value("now")}`],
	["sign_in_settings_changed", TEAM_APPROVAL_SHARED_CONDITIONS.settings],
	["signer_not_current", TEAM_APPROVAL_SHARED_CONDITIONS.signer],
];

/** Key text with no canonical key ID beside it: table, text column, device column, filter. */
const UNVERIFIED_KEY_SOURCES: readonly (readonly [string, string, string, string?])[] = [
	["enrolled_devices", "public_key", "device_id", "r.key_id IS NULL"],
	["coordinator_auth_link_attempts", "public_key", "device_id"],
	["coordinator_auth_controller_attestations", "public_key", "device_id"],
	["coordinator_auth_account_connection_unlinks", "public_key", "device_id"],
	["coordinator_invites", "bound_public_key", "bound_device_id"],
	["coordinator_join_requests", "public_key", "device_id"],
	["coordinator_project_inventory", "public_key", "device_id"],
	["coordinator_device_revocations", "evidence_public_key", "evidence_device_id"],
	["coordinator_person_invitation_sign_ins", "public_key", "device_id"],
	["coordinator_person_invitations", "claim_public_key", "claim_device_id"],
];

/** Removals are always looked up: `CLAIMED_REMOVAL` counts any text that wasn't. */
const UNVERIFIED_REMOVAL_KEYS = `SELECT DISTINCT r.public_key AS key
 FROM main.coordinator_device_removals r
 WHERE typeof(r.public_key) = 'text' AND (r.key_id IS NULL OR length(r.key_id) <> 64) LIMIT ?`;

const unverifiedKeys = ([
	table,
	text,
	device,
	where = "1",
]: (typeof UNVERIFIED_KEY_SOURCES)[number]) =>
	`SELECT DISTINCT r.${text} AS key FROM main.${table} r
 WHERE typeof(r.${text}) = 'text' AND (${where}) AND NOT ${hasCanonicalRecord(device, text)} LIMIT ?`;

/**
 * SQL can't compute a key ID, so stored key texts that no canonical record covers get theirs here,
 * keyed by the exact text. Null when there are more than the limit, because none can then be ruled
 * out.
 */
export async function readRecordedKeyIds(
	backend: Parameters<typeof readOptionalTables>[0],
): Promise<string | null> {
	const { installed } = await readOptionalTables(backend);
	const sources = UNVERIFIED_KEY_SOURCES.filter(([table]) => isInstalled(table, installed));
	const found = await backend.readBatch<{ key: string }>(
		[UNVERIFIED_REMOVAL_KEYS, ...sources.map(unverifiedKeys)].map((sql) => ({
			sql,
			values: [REMOVAL_KEY_LIMIT + 1],
		})),
	);
	const texts = new Set(found.flatMap((rows) => rows.map(({ key }) => key)));
	if (texts.size > REMOVAL_KEY_LIMIT) return null;
	const computed: [string, string][] = [];
	for (const text of texts) computed.push([text, (await ed25519KeyIdForRevocation(text)) ?? ""]);
	return JSON.stringify(Object.fromEntries(computed));
}

/** Conditions over one JSON value, as a guard of a write and as the read that says what failed. */
function gate(conditions: readonly Condition[], bound: object) {
	const json = JSON.stringify(bound);
	// One result per condition, in a subquery, because D1 limits the depth of an expression.
	const held = `json_array(${conditions.map(([, sql]) => `(${sql}) IS 1`).join(", ")})`;
	const from = `(SELECT ${held} AS held FROM (SELECT ? AS j) q LIMIT 1) c`;
	const all = JSON.stringify(conditions.map(() => 1));
	return {
		guard: snapshotGuard({
			sql: `EXISTS (SELECT 1 FROM ${from} WHERE c.held IS ?)`,
			values: [json, all],
		}),
		read: { sql: `SELECT c.held FROM ${from}`, values: [json] } satisfies AuthLinkStatement,
		reason({ held: found }: { held: string }) {
			const results = JSON.parse(found) as number[];
			return conditions[results.findIndex((result) => result !== 1)]?.[0] ?? null;
		},
	};
}

/** D1 takes at most 32 arguments in one function call. */
const GATE_SIZE = 16;

export interface FirstTimeValues {
	/** The stored claim with the admin, the settings and the time, as `boundValues` gives them. */
	readonly claim: object;
	/** The same with the Identity that the person will get in place of the claim's. */
	readonly prospective: object;
	/** The same for the history of the device and key, with its fingerprint and `readRecordedKeyIds`. */
	readonly history: object;
}

/**
 * Every condition, checked in one read batch. `reason` is the first that failed, in this order, or
 * null. The guards abort a write batch unless all of them still hold.
 */
export async function checkFirstTimeInvitation(
	backend: Parameters<typeof readOptionalTables>[0],
	{ claim, prospective, history }: FirstTimeValues,
	checkTemp: boolean,
) {
	const optional = await readOptionalTables(backend);
	const parts: (readonly [readonly Condition[], object])[] = [
		[CLAIM_CONDITIONS, claim],
		[ACCOUNT_CONDITIONS, claim],
		[removalEvidenceConditions(checkTemp), prospective],
		[IDENTITY_CONDITIONS, claim],
		[deviceConditions(optional.installed), history],
	];
	const gates = parts.flatMap(([conditions, bound]) =>
		Array.from({ length: Math.ceil(conditions.length / GATE_SIZE) }, (_, at) =>
			gate(conditions.slice(at * GATE_SIZE, (at + 1) * GATE_SIZE), bound),
		),
	);
	const results = await backend.readBatch<{ held: string }>(gates.map((found) => found.read));
	const reasons = gates.map((found, index) => {
		const [result] = results[index] ?? [];
		if (!result) throw new Error("first_time_invitation_unavailable");
		return found.reason(result);
	});
	return {
		reason: reasons.find((reason) => reason !== null) ?? null,
		guards: [optional.guard, ...gates.map((found) => found.guard)],
	};
}
