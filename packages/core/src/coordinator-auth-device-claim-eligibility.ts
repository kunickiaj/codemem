import { isAuthControllerId } from "./coordinator-auth-controller.js";
import {
	AUTH_CURRENT_LEGACY_ASSIGNMENT_ROWS_SQL,
	AUTH_CURRENT_LEGACY_ASSIGNMENT_SQL,
	AUTH_LEGACY_ASSIGNMENT_CAPTURE_SQL,
	captureCurrentLegacyAssignment,
} from "./coordinator-auth-legacy-assignment.js";
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import type {
	CoordinatorAuthLinkConfig,
	CoordinatorAuthLinkSigner,
} from "./coordinator-auth-link-contract.js";
import { captureAuthLinkConfig, captureAuthLinkSigner } from "./coordinator-auth-link-input.js";
import type { AuthRead } from "./coordinator-auth-read-set.js";
import {
	ed25519KeyIdForRevocation,
	parseSshEd25519PublicKeyForRevocation,
} from "./coordinator-ed25519-key-id-compat.js";
import {
	COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES,
	legacyDecisionCountsAsOwnerSql,
} from "./coordinator-legacy-team-completion.js";
import { legacyTeamCandidateId } from "./recipient-policy-identifiers.js";

export interface CoordinatorDeviceClaimReadinessInput {
	/** The authenticated enrollment and the caller's pinned current local Identity. */
	signer: CoordinatorAuthLinkSigner;
	identityId: string;
	/** Internal retry context, never an instruction to ignore a different claimant. */
	attemptId?: string;
}
export type CoordinatorDeviceClaimReadiness =
	| { kind: "eligible"; authority: "device_claim"; identityId: string }
	| { kind: "unavailable" };

// These older tables have text keys, not canonical key-ID columns. Classify their
// actual key bytes once, then reject any newly introduced text key in the final
// SQL statement. Other row/Identity changes are checked live by the predicate.
const CURRENT_KEYS = `SELECT public_key FROM enrolled_devices
 UNION SELECT public_key FROM coordinator_auth_controller_attestations
 UNION SELECT public_key FROM coordinator_auth_link_attempts
 UNION SELECT bound_public_key AS public_key FROM coordinator_invites`;
/**
 * Read-set form of the key list: one JSON string per distinct stored text key, in key
 * order. Its guard keeps the rule of AUTH_DEVICE_CLAIM_CURRENT_SUBJECT_COMPATIBLE_SQL:
 * no stored key may be outside the list that was classified. A key that disappears
 * leaves the classification valid, so it does not abort the write.
 */
export const AUTH_DEVICE_CLAIM_KEYS_READ: AuthRead = {
	sql: `SELECT json_quote(public_key) AS row FROM (${CURRENT_KEYS})
 WHERE typeof(public_key) = 'text' ORDER BY public_key`,
	values: [],
	holds: (seenKeys) => ({
		sql: `SELECT NOT EXISTS (SELECT public_key FROM (${CURRENT_KEYS}) WHERE typeof(public_key) = 'text'
 EXCEPT SELECT value FROM json_each(?)) AS holds`,
		values: [seenKeys],
	}),
};
const KEY_SNAPSHOT_SQL = `SELECT (${AUTH_LEGACY_ASSIGNMENT_CAPTURE_SQL}) AS assignment_snapshot,
 (SELECT count(*) FROM pragma_table_info('coordinator_auth_browser_transactions') WHERE name = 'start_order') AS connection_session,
 (SELECT json_group_array(public_key) FROM (
 SELECT public_key FROM (${CURRENT_KEYS}) WHERE typeof(public_key) = 'text' ORDER BY public_key)) AS keys`;

/** Shared by readiness and INSERT/transition guards; 15 inputs bound once.
 * Predicates read the key lists with json_each(p.same_keys) and json_each(p.key_snapshot)
 * instead of the two key CTEs. SQLite 3.54.0 and 3.54.1 (production D1) refuse a statement
 * that resolves a CTE name after about 100 table references, and each CTE reference counts
 * every table in its body again.
 */
export const AUTH_DEVICE_CLAIM_INPUT_SQL = `WITH claim_input(
 coordinator_id, identity_id, group_id, device_id, public_key, fingerprint, key_id,
 now_ms, now_iso, attempt_id, issuer, revision, key_snapshot, same_keys, assignment_snapshot
) AS (VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?))`;

/** The same 15 inputs as one FROM row, for statements that must not use WITH. */
export const AUTH_DEVICE_CLAIM_INPUT_ROW_SQL = `(SELECT ? AS coordinator_id, ? AS identity_id, ? AS group_id,
 ? AS device_id, ? AS public_key, ? AS fingerprint, ? AS key_id, ? AS now_ms, ? AS now_iso, ? AS attempt_id,
 ? AS issuer, ? AS revision, ? AS key_snapshot, ? AS same_keys, ? AS assignment_snapshot)`;

const sameKey = (column: string) =>
	`EXISTS (SELECT 1 FROM json_each(p.same_keys) k WHERE k.value = ${column})`;
const otherSubject = (device: string, key: string) =>
	`(${device} IS NOT p.device_id OR NOT ${sameKey(key)})`;

/** Current requester contradictions and captured-assignment staleness deny access. */
export const AUTH_DEVICE_CLAIM_CURRENT_SUBJECT_COMPATIBLE_SQL = `
 (p.assignment_snapshot IS NULL OR ${AUTH_CURRENT_LEGACY_ASSIGNMENT_SQL})
 AND
 NOT EXISTS (SELECT public_key FROM (${CURRENT_KEYS}) WHERE typeof(public_key) = 'text'
 EXCEPT SELECT value FROM json_each(p.key_snapshot))
 AND NOT EXISTS (SELECT 1 FROM enrolled_devices e WHERE
 (e.device_id = p.device_id OR ${sameKey("e.public_key")})
 AND e.identity_id IS NOT NULL AND e.identity_id <> p.identity_id)
 AND NOT EXISTS (SELECT 1 FROM coordinator_device_ownership_bindings b WHERE
 (b.device_id = p.device_id OR b.key_id = p.key_id) AND b.identity_id <> p.identity_id)`;

/** Negative setup checks shared by first-link admission and legacy completion.
 * p comes from AUTH_DEVICE_CLAIM_INPUT_SQL. Existing exact D/K/X
 * ownership is compatible here. The producer decides whether to reuse it.
 * This predicate never supplies positive authority or first-link absence rules.
 */
export const AUTH_DEVICE_CLAIM_BINDING_STRUCTURE_SQL = `(
 (SELECT count(*) FROM enrolled_devices e WHERE e.device_id=p.device_id) BETWEEN 1 AND 50
 AND NOT EXISTS (SELECT 1 FROM enrolled_devices e WHERE e.device_id=p.device_id
 AND (e.public_key<>p.public_key OR e.fingerprint<>p.fingerprint OR (e.identity_id IS NOT NULL AND e.identity_id<>p.identity_id)))
 AND NOT EXISTS (SELECT 1 FROM enrolled_devices e,json_each(p.same_keys) k WHERE e.public_key=k.value AND e.device_id<>p.device_id)
 ) AND (
 NOT EXISTS (SELECT 1 FROM coordinator_device_ownership_bindings b WHERE (b.device_id=p.device_id OR b.key_id=p.key_id)
 AND (b.device_id<>p.device_id OR b.key_id<>p.key_id OR b.identity_id<>p.identity_id OR b.coordinator_id<>p.coordinator_id))
 ) AND (
 NOT EXISTS (SELECT 1 FROM coordinator_owner_enrollment_attempts o WHERE o.coordinator_id=p.coordinator_id
 AND o.state IN ('pending','browser_claimed','oidc_verified','confirmed') AND o.expires_at_ms>p.now_ms
 AND (o.device_id=p.device_id OR o.key_id=p.key_id))
 AND NOT EXISTS (SELECT 1 FROM coordinator_device_rebind_attempts r WHERE r.coordinator_id=p.coordinator_id
 AND r.state IN ('pending','browser_claimed','oidc_verified','confirmed') AND r.expires_at_ms>p.now_ms
 AND (r.device_id=p.device_id OR r.key_id=p.key_id))
 AND NOT EXISTS (SELECT 1 FROM coordinator_auth_link_attempts a WHERE a.coordinator_id=p.coordinator_id
 AND a.state IN ('pending','browser_claimed','oidc_verified','confirmed') AND a.expires_at_ms>p.now_ms
 AND a.identity_id<>p.identity_id AND (a.device_id=p.device_id OR a.public_key IN (SELECT value FROM json_each(p.same_keys))))
 )`;

/** A shared reader's own attestations are current checks, not historical origin pins. */
export const AUTH_DEVICE_CLAIM_REQUESTER_ATTESTATION_COMPATIBLE_SQL = `NOT EXISTS (
 SELECT 1 FROM coordinator_auth_controller_attestations a WHERE a.coordinator_id = p.coordinator_id
 AND (a.device_id = p.device_id OR ${sameKey("a.public_key")})
 AND (a.revoked_at IS NOT NULL OR a.identity_id <> p.identity_id))`;

// The peer must match its current enrollment, not just an old device label.
const matchingLegacyPeerEnrollment = `e.group_id = p.group_id AND e.enabled = 1
 AND e.device_id <> p.device_id AND e.fingerprint <> p.fingerprint
 AND NOT ${sameKey("e.public_key")}
 AND EXISTS (SELECT 1 FROM json_each(p.assignment_snapshot, '$.distinct_keys') k WHERE k.value = e.public_key)
 AND EXISTS (SELECT 1 FROM ${AUTH_CURRENT_LEGACY_ASSIGNMENT_ROWS_SQL} ca, json_each(ca.manifest_json, '$.device_decisions') d
 WHERE json_extract(d.value, '$.device_id') = e.device_id
 AND json_extract(d.value, '$.key_fingerprint') = e.fingerprint
 AND json_extract(d.value, '$.identity_id') = p.identity_id
 AND (json_extract(d.value, '$.decision') = 'included' AND json_extract(d.value, '$.enabled') = 1
 AND ${legacyDecisionCountsAsOwnerSql("d.value")}))`;
const live = (alias: string) =>
	`${alias}.state IN ('pending','browser_claimed','oidc_verified','confirmed') AND ${alias}.expires_at_ms > p.now_ms`;
// Pending promises expire. Consumed evidence survives later expiry/revocation,
// but an invite revoked before consumption supplies no footprint.
const inviteLive = `(i.revoked_at IS NULL AND i.expires_at > p.now_iso)`;
const inviteConsumed = `(i.consumed_at IS NOT NULL AND i.consumed_at <> '' AND (i.revoked_at IS NULL OR i.revoked_at > i.consumed_at))`;
/** Alias i: an invite that was consumed and not revoked before its consumption. */
export const AUTH_DEVICE_CLAIM_INVITE_CONSUMED_SQL = inviteConsumed;
const inviteBinding = `(i.bound_device_id IS NOT NULL OR i.bound_public_key IS NOT NULL)`;
const completionJson = `CASE WHEN typeof(c.manifest_json) = 'text' AND json_valid(c.manifest_json) THEN c.manifest_json ELSE '{}' END`;

/** Consumed assignments survive removal/re-enrollment and later token revocation. */
export const AUTH_DEVICE_CLAIM_REQUESTER_INVITE_COMPATIBLE_SQL = `NOT EXISTS (
 SELECT 1 FROM coordinator_invites i WHERE ${inviteConsumed}
 AND (i.bound_device_id = p.device_id OR ${sameKey("i.bound_public_key")} OR i.bound_fingerprint = p.fingerprint)
 AND ((i.assigned_identity_id IS NOT NULL AND i.assigned_identity_id <> p.identity_id)
 OR (i.target_identity_id IS NOT NULL AND i.target_identity_id <> p.identity_id)))`;

/** A completed other-Identity binding remains a contradiction without its old controller. */
export const AUTH_DEVICE_CLAIM_REQUESTER_LINK_COMPATIBLE_SQL = `NOT EXISTS (
 SELECT 1 FROM coordinator_auth_account_links l JOIN coordinator_auth_link_attempts a
 ON a.coordinator_id = l.coordinator_id AND a.link_id = l.link_id
 WHERE l.coordinator_id = p.coordinator_id AND l.identity_id <> p.identity_id
 AND (a.device_id = p.device_id OR ${sameKey("a.public_key")}))
 AND NOT EXISTS (SELECT 1 FROM coordinator_auth_account_links l JOIN coordinator_auth_link_audit_log a
 ON a.coordinator_id = l.coordinator_id AND a.link_id = l.link_id
 WHERE l.coordinator_id = p.coordinator_id AND a.device_id = p.device_id AND l.identity_id <> p.identity_id)`;

/**
 * Shared by first-link writes and exact-assignment status reads. Another
 * device's guessed label neither contradicts nor competes with this device's
 * own claim. Labels exist only on included rows, so skipping them never skips
 * an exclusion. The label test sits beside the coordinator test so D1's
 * expression depth (max 100) does not grow.
 */
const legacyCompletionSql = (predicate: string) => `NOT EXISTS (
 SELECT 1 FROM coordinator_legacy_team_completions c, json_each(${completionJson}, '$.device_decisions') d
 WHERE (${legacyDecisionCountsAsOwnerSql("d.value", "deny")} AND json_extract(${completionJson}, '$.coordinator_id') = p.coordinator_id) AND (
 ${predicate}))`;
const legacyThisDevice = `(json_extract(d.value, '$.device_id') = p.device_id OR json_extract(d.value, '$.key_fingerprint') = p.fingerprint)`;
const legacyPeerBranch = `(json_extract(d.value, '$.identity_id') = p.identity_id
 AND (json_extract(d.value, '$.device_id') IS NOT p.device_id OR json_extract(d.value, '$.key_fingerprint') IS NOT p.fingerprint)
 AND NOT (json_extract(d.value, '$.device_id') <> p.device_id
 AND json_extract(d.value, '$.key_fingerprint') <> p.fingerprint
 AND json_extract(d.value, '$.decision') = 'included' AND json_extract(d.value, '$.enabled') = 1
 AND EXISTS (SELECT 1 FROM ${AUTH_CURRENT_LEGACY_ASSIGNMENT_ROWS_SQL} ca WHERE ca.group_id = c.group_id
 AND ca.candidate_ref = c.candidate_ref AND ca.manifest_json = c.manifest_json)))`;
const legacyDeviceRefused = `(${legacyThisDevice}
 AND (json_extract(d.value, '$.decision') = 'excluded' OR json_extract(d.value, '$.identity_id') IS NOT p.identity_id))`;
export const AUTH_DEVICE_CLAIM_LEGACY_COMPATIBLE_SQL = legacyCompletionSql(`${legacyDeviceRefused}
 OR ${legacyPeerBranch}`);
/** For an Identity that is new, so a decision about any other device must not name it at all. */
export const AUTH_DEVICE_CLAIM_LEGACY_NEW_IDENTITY_SQL = legacyCompletionSql(`${legacyDeviceRefused}
 OR json_extract(d.value, '$.identity_id') = p.identity_id`);
/**
 * The legacy checks an ownership binding cannot waive: an exclusion of this
 * device, and other devices' history under the claimed Identity. A binding
 * waives only history that recorded this device under another Identity.
 */
export const AUTH_DEVICE_CLAIM_LEGACY_UNWAIVABLE_SQL = legacyCompletionSql(`(${legacyThisDevice}
 AND json_extract(d.value, '$.decision') = 'excluded')
 OR ${legacyPeerBranch}`);

/**
 * p is the single claim_input row. This is device-claim eligibility, never operator
 * authority. No group-wide member scan may turn unrelated people into a denial.
 * All NULL comparisons below deliberately reject mismatched/absent binding pins.
 */
// Parenthesized conjunctions avoid a long left-deep AND tree when browser
// receipt queries embed this predicate under their own conditions (D1 depth 100).
export const AUTH_DEVICE_CLAIM_ELIGIBLE_SQL = `(
 EXISTS (SELECT 1 FROM enrolled_devices e JOIN groups g ON g.group_id = e.group_id
 WHERE e.group_id = p.group_id AND e.device_id = p.device_id AND e.public_key = p.public_key
 AND e.fingerprint = p.fingerprint AND e.enabled = 1 AND g.archived_at IS NULL
 AND (e.identity_id IS NULL OR e.identity_id = p.identity_id))
 AND (${AUTH_DEVICE_CLAIM_CURRENT_SUBJECT_COMPATIBLE_SQL})
 AND NOT EXISTS (SELECT 1 FROM coordinator_device_revocations r
 WHERE (r.subject_kind = 'device_id' AND r.subject_value = p.device_id)
 OR (r.subject_kind = 'ed25519_key' AND r.subject_value = p.key_id))
 AND NOT EXISTS (SELECT 1 FROM enrolled_devices e WHERE
 e.identity_id = p.identity_id AND ${otherSubject("e.device_id", "e.public_key")}
 AND NOT (${matchingLegacyPeerEnrollment}))
 AND NOT EXISTS (SELECT 1 FROM coordinator_auth_controller_attestations a WHERE a.coordinator_id = p.coordinator_id AND (
 ((a.device_id = p.device_id OR ${sameKey("a.public_key")}) AND (a.revoked_at IS NOT NULL OR a.identity_id <> p.identity_id))
 OR ((a.identity_id = p.identity_id OR a.enrollment_identity_id = p.identity_id) AND ${otherSubject("a.device_id", "a.public_key")})
 OR (a.group_id = p.group_id AND a.device_id = p.device_id AND a.public_key = p.public_key
 AND a.fingerprint = p.fingerprint AND a.identity_id = p.identity_id AND a.revoked_at IS NULL AND a.revision = 1)))
 ) AND (
 NOT EXISTS (SELECT 1 FROM coordinator_device_ownership_bindings b WHERE
 b.identity_id = p.identity_id AND (b.device_id IS NOT p.device_id OR b.key_id IS NOT p.key_id))
 AND NOT EXISTS (SELECT 1 FROM coordinator_identity_group_grants g
 WHERE g.coordinator_id = p.coordinator_id AND g.identity_id = p.identity_id)
 AND NOT EXISTS (SELECT 1 FROM coordinator_auth_device_claims d WHERE d.coordinator_id = p.coordinator_id
 AND (d.identity_id = p.identity_id OR d.device_id = p.device_id OR d.key_id = p.key_id))
 AND NOT EXISTS (SELECT 1 FROM coordinator_auth_account_links l
 WHERE l.coordinator_id = p.coordinator_id AND l.identity_id = p.identity_id)
  ) AND (
  (${AUTH_DEVICE_CLAIM_REQUESTER_LINK_COMPATIBLE_SQL})
 AND NOT EXISTS (SELECT 1 FROM coordinator_owner_enrollment_attempts o WHERE o.coordinator_id = p.coordinator_id
 AND ${live("o")} AND (o.device_id = p.device_id OR o.key_id = p.key_id OR o.identity_id = p.identity_id))
 AND NOT EXISTS (SELECT 1 FROM coordinator_auth_link_attempts a WHERE a.coordinator_id = p.coordinator_id AND ${live("a")}
 AND NOT (a.attempt_id IS p.attempt_id AND a.authority_kind = 'device_claim' AND a.identity_id = p.identity_id
 AND a.group_id = p.group_id AND a.device_id = p.device_id AND a.public_key = p.public_key AND a.fingerprint = p.fingerprint)
 AND ((a.authority_kind = 'device_claim' AND a.identity_id <> p.identity_id AND (a.device_id = p.device_id OR ${sameKey("a.public_key")}))
 OR (a.identity_id = p.identity_id AND ${otherSubject("a.device_id", "a.public_key")})))
 ) AND (
 NOT EXISTS (SELECT 1 FROM coordinator_invites i WHERE (
  (${inviteConsumed} AND (i.bound_device_id = p.device_id OR ${sameKey("i.bound_public_key")} OR i.bound_fingerprint = p.fingerprint)
 AND ((i.assigned_identity_id IS NOT NULL AND i.assigned_identity_id <> p.identity_id) OR (i.target_identity_id IS NOT NULL AND i.target_identity_id <> p.identity_id)))
 OR ((${inviteLive} OR ${inviteConsumed}) AND (
 ((i.assigned_identity_id = p.identity_id OR i.target_identity_id = p.identity_id)
 AND ((${inviteLive} AND (i.consumed_at IS NULL OR i.consumed_at = '')) OR (${inviteBinding} AND ${otherSubject("i.bound_device_id", "i.bound_public_key")})))
 OR (i.recipient_actor_id = p.identity_id AND ${inviteBinding} AND ${otherSubject("i.bound_device_id", "i.bound_public_key")})
 OR (i.inviter_actor_id = p.identity_id AND i.inviter_device_id IS NOT NULL AND i.inviter_device_id <> p.device_id)))))
 AND ${AUTH_DEVICE_CLAIM_LEGACY_COMPATIBLE_SQL}) AND (${AUTH_DEVICE_CLAIM_BINDING_STRUCTURE_SQL})`;

function captureInput(input: CoordinatorDeviceClaimReadinessInput) {
	try {
		if (!input || typeof input !== "object" || Array.isArray(input)) return null;
		const identity = Object.getOwnPropertyDescriptor(input, "identityId");
		const signer = Object.getOwnPropertyDescriptor(input, "signer");
		const attempt = Object.getOwnPropertyDescriptor(input, "attemptId");
		const s = signer && "value" in signer ? captureAuthLinkSigner(signer.value) : null;
		if (!identity || !("value" in identity) || !isAuthControllerId(identity.value) || !s)
			return null;
		if (attempt && (!("value" in attempt) || !isAuthControllerId(attempt.value))) return null;
		if (!attempt && "attemptId" in input) return null;
		return { signer: s, identityId: identity.value, attemptId: attempt?.value ?? null };
	} catch {
		return null;
	}
}

interface CapturedClaimEligibility {
	identityId: string;
	values: AuthLinkStatement["values"];
	connectionSession: boolean;
}
interface ClaimKeySnapshot {
	keys: string;
	assignment_snapshot: string | null;
	connection_session: number;
}
function hasKeyBlob(key: string, blob: Uint8Array): boolean {
	const parsed = parseSshEd25519PublicKeyForRevocation(key);
	return parsed.kind === "ed25519" && parsed.blob.every((byte, index) => byte === blob[index]);
}
/** A validated claim request with the canonical ID and raw bytes of its key. */
export interface DeviceClaimSubject {
	config: CoordinatorAuthLinkConfig;
	signer: CoordinatorAuthLinkSigner;
	identityId: string;
	attemptId: string | null;
	keyId: string;
	keyBlob: Uint8Array;
}

/** Validates the request and configuration and derives the key ID. Reads nothing. */
export async function captureDeviceClaimSubject(
	input: CoordinatorDeviceClaimReadinessInput,
	config: CoordinatorAuthLinkConfig,
): Promise<DeviceClaimSubject | null> {
	const c = captureAuthLinkConfig(config);
	const i = captureInput(input);
	if (!c?.enabled || !i) return null;
	const target = parseSshEd25519PublicKeyForRevocation(i.signer.publicKey);
	if (target.kind !== "ed25519") return null;
	const keyId = await ed25519KeyIdForRevocation(i.signer.publicKey);
	if (!keyId) return null;
	return { config: c, ...i, keyId, keyBlob: target.blob };
}

/** The three inputs of AUTH_LEGACY_ASSIGNMENT_CAPTURE_SQL for this subject. */
export function deviceClaimAssignmentInputs(
	subject: Pick<DeviceClaimSubject, "config" | "signer">,
): AuthLinkStatement["values"] {
	return [
		COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES,
		subject.signer.groupId,
		legacyTeamCandidateId(subject.config.coordinatorId, subject.signer.groupId),
	];
}

export interface DeviceClaimKeyFacts {
	/** Every stored text key. */
	keys: string[];
	/** The stored text forms of the subject's own key. */
	aliases: string[];
	/** The legacy assignment this device relies on, or null when it has none. */
	assignmentSnapshot: string | null;
}

/** Classifies the stored keys and the stored legacy assignment for the subject. */
export function deriveDeviceClaimKeyFacts(
	subject: DeviceClaimSubject,
	stored: { keys: unknown; assignment: string | null | undefined },
): DeviceClaimKeyFacts {
	const { keys } = stored;
	if (!Array.isArray(keys) || !keys.every((key): key is string => typeof key === "string"))
		throw new Error("auth_device_claim_unavailable");
	const aliases = keys.filter((key) => hasKeyBlob(key, subject.keyBlob));
	const distinctKeys = keys.filter(
		(key) =>
			!aliases.includes(key) && parseSshEd25519PublicKeyForRevocation(key).kind === "ed25519",
	);
	const assignmentSnapshot = captureCurrentLegacyAssignment(stored.assignment, {
		coordinatorId: subject.config.coordinatorId,
		identityId: subject.identityId,
		signer: subject.signer,
		distinctKeys,
	});
	return { keys, aliases, assignmentSnapshot };
}

/**
 * The clock as the ISO text stored timestamps use. Auth clocks are documented as safe up
 * to Number.MAX_SAFE_INTEGER less a lifetime, past the largest four-digit-year ISO date;
 * there the latest four-digit timestamp keeps comparisons with stored text correct.
 */
function isoClock(now: number): string {
	return now < Date.UTC(10000, 0, 1) ? new Date(now).toISOString() : "9999-12-31T23:59:59.999Z";
}

/** Capture only server-derived key metadata; a later writer must include the SQL guard. */
export async function captureDeviceClaimEligibility(
	backend: Pick<AuthLinkBackend, "first">,
	input: CoordinatorDeviceClaimReadinessInput,
	config: CoordinatorAuthLinkConfig,
	now: number,
): Promise<CapturedClaimEligibility | null> {
	const subject = await captureDeviceClaimSubject(input, config);
	if (!subject) return null;
	const row = await backend.first<ClaimKeySnapshot>({
		sql: KEY_SNAPSHOT_SQL,
		values: deviceClaimAssignmentInputs(subject),
	});
	const facts = deriveDeviceClaimKeyFacts(subject, {
		keys: JSON.parse(row?.keys ?? "null"),
		assignment: row?.assignment_snapshot,
	});
	return {
		identityId: subject.identityId,
		connectionSession: row?.connection_session === 1,
		values: [
			subject.config.coordinatorId,
			subject.identityId,
			subject.signer.groupId,
			subject.signer.deviceId,
			subject.signer.publicKey,
			subject.signer.fingerprint,
			subject.keyId,
			now,
			isoClock(now),
			subject.attemptId,
			subject.config.issuer,
			subject.config.revision,
			JSON.stringify(facts.keys),
			JSON.stringify(facts.aliases),
			facts.assignmentSnapshot,
		],
	};
}
