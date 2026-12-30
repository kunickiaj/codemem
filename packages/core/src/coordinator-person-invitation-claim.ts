/**
 * The recipient's side of a person invitation: a device starts a sign-in, its browser verifies the
 * account, and one write pins both to the invitation as a claim that awaits an admin. Nothing here
 * links an account, enrolls a device, issues a session or grants access.
 */
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import {
	DESTINATION_ACTIVE,
	KNOWN_STORAGE_VERSIONS,
	type PersonInvitationOperations,
} from "./coordinator-person-invitation.js";
import {
	CONFIRMED_KEY_PREFIX,
	type PersonSignInDevice,
} from "./coordinator-person-invitation-device.js";
import {
	clockValues,
	configValues,
	INVITATIONS,
	input,
	PENDING,
	type PersonSignInConfig,
	rowsOf,
	SIGN_INS,
} from "./coordinator-person-invitation-sign-in.js";

export interface PersonSignInBrowser {
	signInId: string;
	startCodeHash: string;
	stateHash: string;
	binderHash: string;
	nonce: string;
	pkceVerifier: string;
}

/** A sign-in that no browser has taken, and whose link is still usable. */
const STARTED = `s.sign_in_id = ? AND s.browser_start_hash = ? AND s.state = 'started' AND s.expires_at_ms > ?
  AND s.issuer = ? AND s.auth_config_revision = ? AND s.redirect_uri = ?
  AND EXISTS (SELECT 1 FROM ${INVITATIONS} p WHERE p.invitation_id = s.invitation_id
   AND ${PENDING} AND p.coordinator_id = ? AND p.expires_at > ? AND ${DESTINATION_ACTIVE})`;

function startedValues(
	operations: PersonInvitationOperations,
	config: PersonSignInConfig,
	browser: Pick<PersonSignInBrowser, "signInId" | "startCodeHash">,
) {
	const { now, now_ms } = clockValues(operations);
	return [
		browser.signInId,
		browser.startCodeHash,
		now_ms,
		config.issuer,
		config.revision,
		config.redirectUri,
		config.coordinatorId,
		now,
	];
}

const DEVICE_COLUMNS = "sign_in_id, device_id, public_key, key_fingerprint, device_display_name";

/** The device of the sign-in that this start code can still take to a browser. */
export async function readStartedPersonSignIn(
	operations: PersonInvitationOperations,
	config: PersonSignInConfig,
	browser: Pick<PersonSignInBrowser, "signInId" | "startCodeHash">,
): Promise<PersonSignInDevice | null> {
	const { backend, ready } = operations.storage();
	if (!(await ready())) return null;
	const [result] = await backend.batch([
		{
			sql: `SELECT ${DEVICE_COLUMNS} FROM ${SIGN_INS} AS s WHERE ${STARTED}`,
			values: startedValues(operations, config, browser),
			read: true,
		},
	]);
	return rowsOf<PersonSignInDevice>(result)[0] ?? null;
}

/** Binds a started sign-in to one browser, once. */
export async function beginPersonSignInBrowser(
	operations: PersonInvitationOperations,
	config: PersonSignInConfig,
	browser: PersonSignInBrowser,
): Promise<boolean> {
	const { backend, ready } = operations.storage();
	if (!(await ready())) return false;
	const match = `sign_in_id = ? AND state_hash = ?`;
	const results = await backend.batch([
		{
			sql: `UPDATE ${SIGN_INS} AS s SET state = 'pending', state_hash = ?, binder_hash = ?,
 nonce = ?, pkce_verifier = ?
WHERE ${STARTED}`,
			values: [
				browser.stateHash,
				browser.binderHash,
				browser.nonce,
				browser.pkceVerifier,
				...startedValues(operations, config, browser),
			],
		},
		{
			sql: `SELECT 1 AS bound FROM ${SIGN_INS} WHERE ${match}`,
			values: [browser.signInId, browser.stateHash],
			read: true,
		},
	]);
	return rowsOf(results[1]).length === 1;
}

export interface ConsumedPersonSignIn extends PersonSignInDevice {
	nonce: string;
	pkce_verifier: string;
}

/** The device of the sign-in that this browser is bound to, before its callback is spent. */
export async function readPendingPersonSignIn(
	operations: PersonInvitationOperations,
	config: PersonSignInConfig,
	binderHash: string,
): Promise<PersonSignInDevice | null> {
	const { backend, ready } = operations.storage();
	if (!(await ready())) return null;
	const [result] = await backend.batch([
		{
			sql: `SELECT ${DEVICE_COLUMNS} FROM ${SIGN_INS} WHERE binder_hash = ? AND state = 'pending'
 AND expires_at_ms > ? AND issuer = ? AND auth_config_revision = ? AND redirect_uri = ?`,
			values: [
				binderHash,
				clockValues(operations).now_ms,
				config.issuer,
				config.revision,
				config.redirectUri,
			],
			read: true,
		},
	]);
	return rowsOf<PersonSignInDevice>(result)[0] ?? null;
}

/** Spends a callback's state before the provider response is read. Null if it isn't ours. */
export async function consumePersonSignIn(
	operations: PersonInvitationOperations,
	config: PersonSignInConfig,
	callback: { stateHash: string; binderHash: string },
): Promise<ConsumedPersonSignIn | null> {
	const { backend, ready } = operations.storage();
	if (!(await ready())) return null;
	const where = `state_hash = ? AND binder_hash = ? AND state = 'pending' AND expires_at_ms > ?
 AND issuer = ? AND auth_config_revision = ? AND redirect_uri = ?`;
	const values = [
		callback.stateHash,
		callback.binderHash,
		clockValues(operations).now_ms,
		config.issuer,
		config.revision,
		config.redirectUri,
	];
	const results = await backend.batch([
		{
			sql: `SELECT ${DEVICE_COLUMNS}, nonce, pkce_verifier FROM ${SIGN_INS} WHERE ${where}`,
			values,
			read: true,
		},
		{
			sql: `UPDATE ${SIGN_INS} SET state = 'consumed', state_hash = NULL, binder_hash = NULL,
 nonce = NULL, pkce_verifier = NULL WHERE ${where}`,
			values,
		},
	]);
	return rowsOf<ConsumedPersonSignIn>(results[0])[0] ?? null;
}

/** Every Identity this account has ever been connected to. Disconnected links keep theirs. */
const accountIdentities = (connections: boolean) =>
	(connections
		? ["coordinator_auth_account_links", "coordinator_auth_account_connection_history"]
		: ["coordinator_auth_account_links"]
	)
		.map(
			(table) => `SELECT l.identity_id FROM main.${table} l, input i
 WHERE l.coordinator_id = i.coordinator_id AND l.issuer = i.issuer AND l.subject = i.subject`,
		)
		.join(" UNION ");

const revokedIdentity = (table: string) => `NOT EXISTS (SELECT 1 FROM main.${table} r
 WHERE r.coordinator_id = s.coordinator_id AND r.identity_id IN (SELECT identity_id FROM account)
  AND r.revoked_at_ms IS NOT NULL)`;

/** One Identity at most, and not one whose account access was revoked. */
const accountUsable = (connections: boolean) =>
	[
		"(SELECT count(*) FROM account) <= 1",
		revokedIdentity("coordinator_auth_account_links"),
		...(connections ? [revokedIdentity("coordinator_auth_account_connection_history")] : []),
	].join(" AND ");

/** More enrollments without a key ID than this and no claim is accepted. */
const UNFILLED_ENROLLMENT_LIMIT = 500;

/**
 * SQL can't compute a key ID, so enrollments that an older release left unfilled get theirs here,
 * from the key text, as the enrollment ownership verifier does. Keyed by that text. Null when
 * there are too many to check.
 */
async function unfilledEnrollmentKeys(
	backend: ReturnType<PersonInvitationOperations["storage"]>["backend"],
): Promise<string | null> {
	const [result] = await backend.batch([
		{
			sql: `SELECT json_group_array(public_key) AS keys FROM
 (SELECT public_key FROM main.enrolled_devices WHERE key_id IS NULL LIMIT ?)`,
			values: [UNFILLED_ENROLLMENT_LIMIT + 1],
			read: true,
		},
	]);
	const [found] = rowsOf<{ keys: string }>(result);
	if (!found) return null;
	const keys = JSON.parse(found.keys) as string[];
	if (keys.length > UNFILLED_ENROLLMENT_LIMIT) return null;
	const entries = await Promise.all(
		keys.map(async (key) => [key, (await ed25519KeyIdForRevocation(key)) ?? ""]),
	);
	return JSON.stringify(Object.fromEntries(entries));
}

const UNFILLED_KEY_ID =
	"(SELECT k.value FROM json_each(s.unfilled_keys) k WHERE k.key = e.public_key)";
const ENROLLED_KEY_ID = `coalesce(e.key_id, ${UNFILLED_KEY_ID})`;

/**
 * The device and its key may not be revoked, or belong to anyone but this account's Identity: not
 * by an ownership binding, and not by an enrollment of the same device or key under another key,
 * device ID or Identity. An account with no Identity yet owns no enrollment that names one. An
 * unfilled enrollment that appeared after the key IDs were computed refuses the claim.
 */
const DEVICE_USABLE = `NOT EXISTS (SELECT 1 FROM main.coordinator_device_revocations r
  WHERE (r.subject_kind = 'device_id' AND r.subject_value = s.device_id)
   OR (r.subject_kind = 'ed25519_key' AND r.subject_value = s.key_id))
 AND NOT EXISTS (SELECT 1 FROM main.coordinator_device_ownership_bindings b
  WHERE (b.device_id = s.device_id OR b.key_id = s.key_id)
   AND NOT (b.device_id = s.device_id AND b.key_id = s.key_id AND b.coordinator_id = s.coordinator_id
    AND b.identity_id IS (SELECT max(identity_id) FROM account)))
 AND NOT EXISTS (SELECT 1 FROM main.enrolled_devices e
  WHERE (e.key_id IS NULL AND ${UNFILLED_KEY_ID} IS NULL)
   OR ((e.device_id = s.device_id OR ${ENROLLED_KEY_ID} = s.key_id)
    AND NOT (e.device_id = s.device_id AND ${ENROLLED_KEY_ID} IS s.key_id
     AND (e.identity_id IS NULL
      OR e.identity_id IS (SELECT max(identity_id) FROM account)))))`;

export interface VerifiedPersonAccount {
	subject: string;
	/** Verified by the provider, trimmed and lowercased. */
	email: string;
	displayName: string | null;
}

export type PersonClaimOutcome = "waiting" | "wrong_account" | "unavailable";

/**
 * Pins the verified account and the proven device in one write, which re-checks the invitation,
 * its destination, the settings and both owners. A claim never changes once made, so a repeat by
 * the same account and device reports it, and anything else is refused without touching it.
 */
export async function claimPersonInvitation(
	operations: PersonInvitationOperations,
	config: PersonSignInConfig,
	claim: { signIn: ConsumedPersonSignIn; account: VerifiedPersonAccount; connections: boolean },
): Promise<PersonClaimOutcome> {
	const { backend, ready } = operations.storage();
	const keyId = await ed25519KeyId(claim.signIn.public_key);
	if (!(await ready()) || keyId === null) return "unavailable";
	const unfilledKeys = await unfilledEnrollmentKeys(backend);
	if (unfilledKeys === null) return "unavailable";
	const bound = input({
		...configValues(config),
		...clockValues(operations),
		sign_in_id: claim.signIn.sign_in_id,
		device_id: claim.signIn.device_id,
		public_key: claim.signIn.public_key,
		fingerprint: claim.signIn.key_fingerprint,
		device_name: claim.signIn.device_display_name,
		confirmed_prefix: CONFIRMED_KEY_PREFIX,
		subject: claim.account.subject,
		email: claim.account.email,
		display_name: claim.account.displayName,
		key_id: keyId,
		unfilled_keys: unfilledKeys,
	});
	const signed = `${bound.cte},
signed AS (SELECT s.invitation_id, s.device_display_name,
 i.confirmed_prefix || s.key_fingerprint AS confirmed_fingerprint, i.*
 FROM input i JOIN ${SIGN_INS} s ON s.sign_in_id = i.sign_in_id
 WHERE s.state = 'consumed' AND s.expires_at_ms > i.now_ms AND s.issuer = i.issuer
  AND s.auth_config_revision = i.revision AND s.redirect_uri = i.redirect_uri
  AND s.device_id = i.device_id AND s.public_key = i.public_key
  AND s.key_fingerprint = i.fingerprint AND s.device_display_name IS i.device_name),
account AS (${accountIdentities(claim.connections)})`;
	const current = `p.invitation_id = s.invitation_id AND p.${KNOWN_STORAGE_VERSIONS}
 AND p.coordinator_id = s.coordinator_id AND p.expires_at > s.now AND p.intended_email = s.email
 AND ${DESTINATION_ACTIVE}`;
	const results = await backend.batch([
		{
			sql: `WITH ${signed}
UPDATE ${INVITATIONS} AS p SET state = 'claimed', claimed_at = s.now, claim_issuer = s.issuer,
 claim_subject = s.subject, claim_email = s.email, claim_auth_config_revision = s.revision,
 claim_device_id = s.device_id, claim_public_key = s.public_key,
 claim_key_fingerprint = s.confirmed_fingerprint,
 claim_identity_id = (SELECT max(identity_id) FROM account),
 claim_display_name = s.display_name, claim_device_display_name = s.device_display_name
FROM signed s
WHERE ${current} AND p.state = 'invited' AND ${accountUsable(claim.connections)}
 AND ${DEVICE_USABLE}`,
			values: bound.values,
		},
		{
			sql: `WITH ${signed}
SELECT p.intended_email IS s.email AS invited,
 EXISTS (SELECT 1 FROM ${INVITATIONS} p WHERE ${current} AND p.state = 'claimed'
  AND p.claim_issuer = s.issuer AND p.claim_subject = s.subject
  AND p.claim_device_id = s.device_id AND p.claim_public_key = s.public_key
  AND p.claim_key_fingerprint = s.confirmed_fingerprint
  AND p.claim_device_display_name IS s.device_name
  AND p.claim_auth_config_revision = s.revision) AS claimed
FROM signed s JOIN ${INVITATIONS} p ON p.invitation_id = s.invitation_id`,
			values: bound.values,
			read: true,
		},
	]);
	const [row] = rowsOf<{ invited: number; claimed: number }>(results[1]);
	if (row?.claimed === 1) return "waiting";
	return row?.invited === 0 ? "wrong_account" : "unavailable";
}
