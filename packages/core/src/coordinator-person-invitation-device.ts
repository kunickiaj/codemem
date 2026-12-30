/**
 * The device of a person invitation, as the recipient confirms it and as an admin reviews the
 * claim. Both show the name the device sent when it proved its key, and the short form of that key.
 *
 * A claim made after a confirmation stores its fingerprint as `confirmed-v1:<fingerprint>`. A
 * claim without that prefix was made by a page that submitted by itself. Approval must read claims
 * through `claimedPersonDevice`, and refuse one it returns null for. The prefix says nothing about
 * when the invitation was issued: `coordinator-person-invitation-approval.ts` checks that too.
 */
import { formatShortKeyFingerprint } from "./coordinator-auth-key-fingerprint.js";
import {
	KNOWN_STORAGE_VERSIONS,
	type PersonInvitationOperations,
} from "./coordinator-person-invitation.js";

export const CONFIRMED_KEY_PREFIX = "confirmed-v1:";

export interface PersonInvitationDevice {
	deviceName: string;
	shortKey: string;
}

/** The device columns of a sign-in. */
export interface PersonSignInDevice {
	sign_in_id: string;
	device_id: string;
	public_key: string;
	key_fingerprint: string;
	device_display_name: string | null;
}

const sha256 = async (value: string) =>
	Array.from(
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("");

/** Null when the stored fingerprint isn't the stored key's. */
async function shownDevice(
	publicKey: string,
	fingerprint: string,
	name: string | null,
): Promise<PersonInvitationDevice | null> {
	if (fingerprint !== (await sha256(publicKey))) return null;
	return {
		deviceName: name || "Unnamed device",
		shortKey: formatShortKeyFingerprint(fingerprint),
	};
}

/**
 * What the recipient is shown, and a digest of the sign-in and device behind it. The digest is
 * posted back and bound into the callback's state, so a change to either ends the sign-in.
 */
export async function confirmableSignIn(signIn: PersonSignInDevice) {
	const { sign_in_id, device_id, public_key, key_fingerprint, device_display_name } = signIn;
	const device = await shownDevice(public_key, key_fingerprint, device_display_name);
	if (!device) return null;
	const confirmation = await sha256(
		JSON.stringify([
			"codemem-person-invitation-device-v1",
			sign_in_id,
			device_id,
			public_key,
			device_display_name,
		]),
	);
	return { device, confirmation };
}

/** The state stored for a confirmed sign-in. A sign-in bound without one can't match it. */
export const confirmedStateHash = (confirmation: string, state: string) =>
	sha256(JSON.stringify(["codemem-person-invitation-confirmed-v1", confirmation, state]));

export async function claimedPersonDevice(claim: {
	claim_public_key: string | null;
	claim_key_fingerprint: string | null;
	claim_device_display_name: string | null;
}): Promise<PersonInvitationDevice | null> {
	const { claim_public_key: publicKey, claim_key_fingerprint: stored } = claim;
	if (!publicKey || !stored?.startsWith(CONFIRMED_KEY_PREFIX)) return null;
	const fingerprint = stored.slice(CONFIRMED_KEY_PREFIX.length);
	return shownDevice(publicKey, fingerprint, claim.claim_device_display_name);
}

/**
 * The device of a pending, confirmed claim, for an admin's review. The caller authenticates the
 * admin. No list of invitations carries it.
 */
export async function readClaimedPersonDevice(
	operations: PersonInvitationOperations,
	groupId: string,
	invitationId: string,
): Promise<PersonInvitationDevice | null> {
	const { backend, ready, clock } = operations.storage();
	if (!(await ready())) return null;
	const [result] = await backend.batch([
		{
			sql: `SELECT claim_public_key, claim_key_fingerprint, claim_device_display_name
 FROM main.coordinator_person_invitations
 WHERE ${KNOWN_STORAGE_VERSIONS} AND invitation_id = ? AND group_id = ? AND state = 'claimed' AND expires_at > ?`,
			values: [invitationId, groupId, new Date(clock()).toISOString()],
			read: true,
		},
	]);
	const [claim] = (result as { results: Parameters<typeof claimedPersonDevice>[0][] }).results;
	return claim ? claimedPersonDevice(claim) : null;
}
