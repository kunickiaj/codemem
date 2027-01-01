/**
 * Whether anything was removed that should stop a person invitation from being approved. These are
 * SQL conditions over one JSON value named `q.j`, so that a later write can check them in the same
 * statement as the rest of its authorization. `readRemovalKeyIds` is the one read made before that
 * statement, and nothing here writes.
 *
 * Membership audit: every write that ends a stored Space membership records a row in
 * `coordinator_scope_membership_audit_log` in the same transaction or batch. That covers direct
 * revokes, audience, roster and event grant changes, group adoption, Team member removal, device
 * blocks and device removals. No trigger stops that table's rows being updated or deleted.
 *
 * The statement can only be prepared where `teamMembershipHistoryInstalled` holds.
 */
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import { rowsOf } from "./coordinator-person-invitation-sign-in.js";
import { teamMembershipHistoryTrusted } from "./coordinator-team-membership-history-read.js";
import { DEFAULT_TIME_WINDOW_S } from "./sync-auth-constants.js";

/** Key IDs that the coordinator computed from stored removal key text, as a JSON object. */
export type RemovalKeyIds = string & { readonly __brand: "RemovalKeyIds" };

/** The stored invitation and confirmed claim that the conditions compare against. */
export interface RemovalClaimValues {
	readonly group_id: string;
	/** The Team that the invitation is for. */
	readonly destination_id: string;
	readonly coordinator_id: string;
	readonly created_at: string;
	readonly issued_after_removal_seq: number;
	readonly issued_after_membership_event_id: number;
	readonly claim_identity_id: string;
	readonly claim_device_id: string;
	readonly claim_public_key: string;
	/** The canonical ID of `claim_public_key`. */
	readonly key_id: string;
}

/** Everything in `q.j`. The key IDs come from `readRemovalKeyIds`, never from a request. */
export interface RemovalEvidenceValues extends RemovalClaimValues {
	readonly removal_key_ids: RemovalKeyIds;
}

/** For a known person whose device has no record as theirs, whatever they were invited to. */
export const DEVICE_NOT_REGISTERED_MESSAGE =
	"This device isn't registered as theirs yet. Ask them to use Add a device on a device they already use, and to sign in with Google on this one. Then approve again.";
export const ACCESS_REMOVED_MESSAGE =
	"Access was removed after this invitation was sent. Send a new invitation.";
export const REMOVAL_KEY_UNVERIFIED_MESSAGE =
	"Approval is unavailable because the coordinator could not verify a key on an active device removal. Contact the coordinator operator. A new invitation will not clear the removal.";

/**
 * The coordinator stamps both times that this margin compares, on instances whose clocks it can't
 * check against each other. It reuses the skew that signed requests are allowed. That is a
 * tolerance, not a proof of order, so a time only ever refuses, or sets aside a removal or a
 * binding that is older by more than this.
 */
const MARGIN_DAYS = `${DEFAULT_TIME_WINDOW_S}.0 / 86400`;

const value = (name: keyof RemovalEvidenceValues) => `json_extract(q.j, '$.${name}')`;

const isText = (sql: string) => `length(trim(${sql})) > 0 AND instr(${sql}, char(0)) = 0`;
/** The form of `ed25519KeyId`. */
const isKeyId = (sql: string) =>
	`typeof(${sql}) = 'text' AND length(${sql}) = 64 AND ${sql} NOT GLOB '*[^a-f0-9]*'
  AND instr(${sql}, char(0)) = 0`;
/** The one format of `Date.toISOString`, as the invitation table requires of `created_at`. */
const isTimestamp = (sql: string) =>
	`length(${sql}) = 24 AND instr(${sql}, char(0)) = 0
  AND strftime('%Y-%m-%dT%H:%M:%fZ', ${sql}, '+0 seconds') IS ${sql}`;

const slot = (name: keyof RemovalEvidenceValues, type: "text" | "integer") =>
	`json_type(q.j, '$.${name}') IS '${type}'`;

/** The looked-up key IDs as stored in `q.j`, or null when they aren't JSON. */
const KEY_IDS = `CASE WHEN json_valid(${value("removal_key_ids")}) THEN ${value("removal_key_ids")} END`;

// A missing or malformed value can make a comparison match nothing, which reads as "not removed".
// Two conditions, because one holding every value nests deeper than D1 allows.
const NAMED = (
	[
		"group_id",
		"destination_id",
		"coordinator_id",
		"claim_identity_id",
		"claim_device_id",
		"claim_public_key",
	] as const
)
	.map((name) => `${slot(name, "text")} AND ${isText(value(name))}`)
	.join("\n AND ");

const FORMATTED = [
	`${slot("key_id", "text")} AND ${isKeyId(value("key_id"))}`,
	`${slot("created_at", "text")} AND ${isTimestamp(value("created_at"))}`,
	`${slot("removal_key_ids", "text")}
  AND CASE WHEN json_valid(${value("removal_key_ids")}) THEN json_type(${value("removal_key_ids")}) END IS 'object'`,
	...(["issued_after_removal_seq", "issued_after_membership_event_id"] as const).map(
		(name) => `${slot(name, "integer")} AND ${value(name)} >= 0`,
	),
].join("\n AND ");

/** More distinct key texts to compute than this, and none of them is computed. */
export const REMOVAL_KEY_LIMIT = 500;

/**
 * SQL can't compute a key ID, so removals that could still block and have no canonical one get
 * theirs here, from the stored key text. Keyed by that exact text. A removal that is missing from
 * the result still blocks: one made after this read, an unreadable key, or too many to compute.
 */
export async function readRemovalKeyIds(
	backend: ReturnType<PersonInvitationOperations["storage"]>["backend"],
	{ created_at }: Pick<RemovalClaimValues, "created_at">,
): Promise<RemovalKeyIds> {
	const [result] = await backend.batch([
		{
			sql: `SELECT json_group_array(public_key) AS keys FROM
		 (SELECT DISTINCT d.public_key FROM main.coordinator_device_removals d
		  WHERE (${isKeyId("d.key_id")}) IS NOT 1
		   AND typeof(d.public_key) = 'text' AND instr(d.public_key, char(0)) = 0
		   AND (d.lifted_at IS NULL OR ${removedSince("?")})
		  LIMIT ?)`,
			values: [created_at, REMOVAL_KEY_LIMIT + 1],
			read: true,
		},
	]);
	const [found] = rowsOf<{ keys: string }>(result);
	if (!found) throw new Error("removal_evidence_unavailable");
	const texts = JSON.parse(found.keys) as string[];
	const computed: [string, string][] = [];
	if (texts.length <= REMOVAL_KEY_LIMIT)
		for (const text of texts) {
			const keyId = await ed25519KeyIdForRevocation(text);
			if (keyId) computed.push([text, keyId]);
		}
	return JSON.stringify(Object.fromEntries(computed)) as RemovalKeyIds;
}

/** Any removal from the Team that the invitation is for. Nothing here readmits. */
const NEVER_REMOVED = `NOT EXISTS (SELECT 1 FROM main.coordinator_team_member_removals m
 WHERE m.group_id = ${value("group_id")} AND m.team_id = ${value("destination_id")}
  AND m.identity_id = ${value("claim_identity_id")})`;

/**
 * A removal from any Team of the group, after the invitation's place in the history. Removing a
 * person cancels what this refuses, so both use it. The caller adds whose removal it is.
 */
export const TEAM_REMOVAL_AFTER = ({ groupId, seq }: { groupId: string; seq: string }) =>
	`SELECT 1 FROM main.coordinator_team_membership_events v
 WHERE v.group_id = ${groupId} AND v.seq > ${seq} AND v.kind = 'removed'`;

const NO_TEAM_REMOVAL_SINCE = `NOT EXISTS (${TEAM_REMOVAL_AFTER({
	groupId: value("group_id"),
	seq: value("issued_after_removal_seq"),
})}
  AND (v.identity_id = ${value("claim_identity_id")} OR trim(v.identity_id) = ''))`;

const CLAIMANT = value("claim_identity_id");

/**
 * The audit row `a`'s device was certainly somebody else's when its access ended. That takes an
 * ownership binding, which never changes and of which a device has one, naming another Identity
 * and clearly older than the ending. Current enrollments don't show it: rebinding, or removing and
 * enrolling again, can give a device a new owner. A record that ever gave the device to the claimed
 * person leaves it uncertain.
 */
const SOMEBODY_ELSES = `(EXISTS (SELECT 1 FROM main.coordinator_device_ownership_bindings b
  WHERE b.device_id = a.device_id AND b.coordinator_id = ${value("coordinator_id")}
   AND b.identity_id IS NOT ${CLAIMANT}
   AND julianday(b.bound_at) < julianday(a.created_at) - ${MARGIN_DAYS})
 AND NOT EXISTS (SELECT 1 FROM main.enrolled_devices e
  WHERE e.device_id = a.device_id AND e.identity_id = ${CLAIMANT})
 AND NOT EXISTS (SELECT 1 FROM main.coordinator_device_removals d
  WHERE d.device_id = a.device_id AND d.identity_id = ${CLAIMANT}))`;

/**
 * Space access that ended after the invitation: an audit row that isn't a grant and whose access
 * wasn't already ended. In this group it counts unless the device was somebody else's. Without a
 * group that exists, it counts whoever the device was.
 */
const NO_ACCESS_ENDED_SINCE = `NOT EXISTS (
 SELECT 1 FROM main.coordinator_scope_membership_audit_log a
 WHERE a.event_id > ${value("issued_after_membership_event_id")}
  AND a.action IS NOT 'grant' AND a.previous_status IS NOT 'revoked'
  AND (NOT EXISTS (SELECT 1 FROM main.groups g WHERE g.group_id = a.group_id)
   OR (a.group_id = ${value("group_id")}
    AND (a.device_id = ${value("claim_device_id")} OR NOT ${SOMEBODY_ELSES}))))`;

/** The ID that was computed from the row's exact key text, if any, as `k.value`. */
const LOOKED_UP = `SELECT 1 FROM json_each(${KEY_IDS}) k
   WHERE k.key = d.public_key AND ${isKeyId("k.value")}`;

/** A removal that isn't clearly older than `createdAt`. */
const removedSince = (createdAt: string) => `(julianday(d.removed_at) IS NULL
  OR julianday(d.removed_at) >= julianday(${createdAt}) - ${MARGIN_DAYS})`;

/** SQL expressions for one device's ID, canonical key ID and public key. */
interface DeviceSql {
	readonly deviceId: string;
	readonly keyId: string;
	readonly publicKey: string;
}

/**
 * Removals that may be of this device or key. One without a canonical key ID counts, whatever
 * device it names, unless its own key text is known to name a different key.
 */
const removalsOf = ({ deviceId, keyId, publicKey }: DeviceSql) =>
	`SELECT 1 FROM main.coordinator_device_removals d
 WHERE (d.device_id = ${deviceId} OR d.key_id = ${keyId}
  OR d.public_key = ${publicKey}
  OR ((${isKeyId("d.key_id")}) IS NOT 1 AND NOT EXISTS (${LOOKED_UP} AND k.value <> ${keyId})))`;

/** Removals that may be of the claimed device or key. */
export const CLAIMED_REMOVAL = removalsOf({
	deviceId: value("claim_device_id"),
	keyId: value("key_id"),
	publicKey: value("claim_public_key"),
});

/**
 * No removal since the invitation of any device in `gains`, a list of
 * `[device ID, key ID, public key]` in `q.j`. For an approval that gives access to more devices
 * than the claimed one. It needs `created_at` and `removal_key_ids` too.
 */
export const NO_GAINED_DEVICE_REMOVED_SINCE = `NOT EXISTS (
 SELECT 1 FROM json_each(q.j, '$.gains') g WHERE EXISTS (${removalsOf({
		deviceId: "json_extract(g.value, '$[0]')",
		keyId: "json_extract(g.value, '$[1]')",
		publicKey: "json_extract(g.value, '$[2]')",
 })} AND ${removedSince("json_extract(q.j, '$.created_at')")}))`;

/**
 * An active removal with neither a stored nor a computed key ID may be of any device, so it
 * refuses every claim. It is reported as the coordinator's problem, unless the row names the
 * claimed device or key text. Missing from the lookup doesn't show that the text can't be read.
 */
const ACTIVE_KEYS_VERIFIED = `NOT EXISTS (SELECT 1 FROM main.coordinator_device_removals d
 WHERE d.lifted_at IS NULL AND (${isKeyId("d.key_id")}) IS NOT 1
  AND d.device_id IS NOT ${value("claim_device_id")}
  AND d.public_key IS NOT ${value("claim_public_key")} AND NOT EXISTS (${LOOKED_UP}))`;

/** Device removals have no number that an invitation records, so only their time can set one aside. */
const NO_DEVICE_REMOVAL_SINCE = `NOT EXISTS (${CLAIMED_REMOVAL}
 AND ${removedSince(value("created_at"))})`;

const NOT_REMOVED_OR_BLOCKED = `NOT EXISTS (${CLAIMED_REMOVAL} AND d.lifted_at IS NULL)
 AND NOT EXISTS (SELECT 1 FROM main.coordinator_device_revocations r
  WHERE (r.subject_kind = 'device_id' AND r.subject_value = ${value("claim_device_id")})
   OR (r.subject_kind = 'ed25519_key' AND r.subject_value = ${value("key_id")}))`;

/** Each must hold, in the order that a refusal reports them. */
export function removalEvidenceConditions(checkTemp: boolean) {
	return [
		["claim_not_approvable", NAMED],
		["claim_not_approvable", FORMATTED],
		["membership_history_untrusted", teamMembershipHistoryTrusted(checkTemp)],
		// Before the guard below, so that a removal since the invitation says so.
		["access_removed_after_invitation", NO_TEAM_REMOVAL_SINCE],
		["member_removed", NEVER_REMOVED],
		// Before the conditions on ended access and on the device, which would blame a new
		// invitation or the claimed device for such a row.
		["coordinator_removal_key_unverified", ACTIVE_KEYS_VERIFIED],
		// Before the conditions on dates: an active removal or block stands whenever it was made,
		// and a new invitation wouldn't clear it.
		["device_removed_or_blocked", NOT_REMOVED_OR_BLOCKED],
		["access_removed_after_invitation", NO_ACCESS_ENDED_SINCE],
		["access_removed_after_invitation", NO_DEVICE_REMOVAL_SINCE],
	] as const;
}

const REMOVAL_MESSAGES: Record<string, string> = {
	access_removed_after_invitation: ACCESS_REMOVED_MESSAGE,
	coordinator_removal_key_unverified: REMOVAL_KEY_UNVERIFIED_MESSAGE,
};

/** The refusal for one result per condition, 1 where it held. Null when all did. */
export function removalRefusal(held: readonly number[]) {
	const conditions = removalEvidenceConditions(false);
	if (held.length !== conditions.length) throw new Error("removal_evidence_unavailable");
	const failed = held.findIndex((result) => result !== 1);
	const reason = conditions[failed]?.[0];
	if (!reason) return null;
	const message = REMOVAL_MESSAGES[reason];
	return message ? { reason, message } : { reason };
}
