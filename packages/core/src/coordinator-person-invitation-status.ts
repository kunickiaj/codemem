/**
 * What a device can learn about the invitation that it accepted. It sends the link's token and
 * signs with its key. The link alone shows only whether this device still has to sign in. How far
 * the approval is, and when the invitation expires, only the claimed device and key can read. An
 * invitation that ended keeps no claim, so cancelled, expired and unknown get the same answer.
 *
 * Nothing here names the Team, the admin, a person or an account, and nothing is written.
 */
import { isFreshDeviceRejoinStart } from "./coordinator-device-rejoin-start-input.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { notBlockedSql, spacePlaceSql } from "./coordinator-first-time-invitation-finished.js";
import {
	currentFirstTimeReview,
	type FirstTimeSignInStorage,
	readFirstTimeClaim,
} from "./coordinator-first-time-invitation-start.js";
import { verifyOwnerEnrollmentSignature } from "./coordinator-owner-enrollment-proof.js";
import {
	DESTINATION_ACTIVE,
	KNOWN_STORAGE_VERSIONS,
	type PersonInvitationOperations,
	personTokenDigest,
} from "./coordinator-person-invitation.js";
import {
	clockValues,
	INVITATIONS,
	input,
	type PersonSignInConfig,
	rowsOf,
	SIGN_INS,
} from "./coordinator-person-invitation-sign-in.js";

export interface PersonInvitationStatusProof {
	readonly token: string;
	readonly deviceId: string;
	readonly publicKey: string;
	readonly timestampMs: number;
}

export interface PersonInvitationStatusRequest extends PersonInvitationStatusProof {
	/** The device's signature over `personInvitationStatusMessage`. */
	readonly signature: string;
}

/** The exact JSON message that a device signs. */
export const personInvitationStatusMessage = (
	proof: PersonInvitationStatusProof & { origin: string },
): string =>
	JSON.stringify([
		"codemem-person-invitation-status-v1",
		proof.origin,
		proof.token,
		proof.deviceId,
		proof.publicKey,
		proof.timestampMs,
	]);

export type PersonInvitationStatus =
	/** Nobody has accepted yet. `tried`: a sign-in from this device ended without being accepted. */
	| { readonly kind: "sign_in_needed"; readonly tried: boolean }
	/** `approved`: this person can sign in again and join. Anyone else who waits is `waiting`. */
	| {
			readonly kind: "waiting" | "approved";
			readonly invitationId: string;
			readonly expiresAt: string;
	  }
	/**
	 * This device belongs to the person that an admin approved. The approval deletes which device
	 * claimed, so any of that person's devices on the Team gets this answer, also after the link ran
	 * out: a device that was offline still has to learn that it joined. It names the device's own
	 * group and person, which the device needs to set itself up. For a Space invitation, the asking
	 * device also has to be a member of the Space now, and neither removed nor blocked.
	 */
	| { readonly kind: "joined"; readonly groupId: string; readonly identityId: string }
	| { readonly kind: "unavailable" };

interface StoredStatus {
	readonly invitationId: string;
	readonly state: string;
	readonly expiresAt: string;
	readonly usable: number;
	readonly claimedHere: number;
	readonly tried: number;
	readonly joined: number;
	readonly groupId: string;
	readonly approvedIdentityId: string | null;
}

const OWN_SIGN_IN = `SELECT 1 FROM ${SIGN_INS} s WHERE s.invitation_id = p.invitation_id
 AND s.device_id = i.device_id AND s.public_key = i.public_key`;

/** The asking device's own access to the Space, as a completion retry judges it. */
const ON_SPACE = `${spacePlaceSql({
	group: "p.group_id",
	device: "i.device_id",
	space: "p.destination_id",
	identity: "p.approved_identity_id",
})} AND ${notBlockedSql("i.device_id", "i.key_id")}`;

/** The approved person's own device, while it and their place on the Team or Space are there. */
const JOINED = `p.state = 'approved' AND EXISTS (SELECT 1 FROM main.enrolled_devices e
  WHERE e.group_id = p.group_id AND e.device_id = i.device_id AND e.public_key = i.public_key
   AND e.identity_id = p.approved_identity_id AND e.enabled = 1)
 AND (p.destination_kind <> 'team' OR EXISTS (SELECT 1 FROM main.coordinator_team_members m
  WHERE m.team_id = p.destination_id AND m.identity_id = p.approved_identity_id))
 AND (p.destination_kind <> 'space' OR (${ON_SPACE}))`;

async function readStatus(
	invitations: PersonInvitationOperations,
	config: Pick<PersonSignInConfig, "coordinatorId">,
	{ token, deviceId, publicKey }: PersonInvitationStatusProof,
): Promise<StoredStatus | null> {
	const { backend, ready } = invitations.storage();
	if (!(await ready())) return null;
	const { cte, values } = input({
		...clockValues(invitations),
		coordinator_id: config.coordinatorId,
		token_digest: await personTokenDigest(token),
		device_id: deviceId,
		public_key: publicKey,
		key_id: await ed25519KeyId(publicKey),
	});
	const sql = `WITH ${cte}
SELECT p.invitation_id AS invitationId, p.state AS state, p.expires_at AS expiresAt,
 (p.expires_at > i.now AND ${DESTINATION_ACTIVE}) AS usable,
 (p.claim_device_id IS i.device_id AND p.claim_public_key IS i.public_key) AS claimedHere,
 (EXISTS (${OWN_SIGN_IN} AND s.state = 'consumed')
  AND NOT EXISTS (${OWN_SIGN_IN} AND s.state IN ('started', 'pending')
   AND s.expires_at_ms > i.now_ms)) AS tried,
 (${JOINED}) AS joined, p.group_id AS groupId, p.approved_identity_id AS approvedIdentityId
FROM input i JOIN ${INVITATIONS} p ON p.token_digest = i.token_digest
WHERE p.${KNOWN_STORAGE_VERSIONS} AND p.coordinator_id = i.coordinator_id`;
	const [result] = await backend.batch([{ sql, values, read: true }]);
	return rowsOf<StoredStatus>(result)[0] ?? null;
}

/**
 * Whether a first-time person can sign in again now. An approval that no longer matches waits. A
 * known person has no such approval: approving adds them at once.
 */
async function isApproved(
	storage: FirstTimeSignInStorage,
	config: PersonSignInConfig,
	invitationId: string,
): Promise<boolean> {
	const claim = await readFirstTimeClaim(storage, "p.invitation_id", invitationId);
	return !!claim && (await currentFirstTimeReview(storage, claim, config)).kind === "current";
}

/** Whether this device signed the request just now. */
export async function signedStatusRequest(
	request: PersonInvitationStatusRequest,
	{ redirectUri }: PersonSignInConfig,
	now: number,
): Promise<boolean> {
	if (!isFreshDeviceRejoinStart(request.timestampMs, now)) return false;
	const { origin } = new URL(redirectUri);
	const message = personInvitationStatusMessage({ ...request, origin });
	return verifyOwnerEnrollmentSignature(request.publicKey, message, request.signature);
}

/** The caller has checked the signature with `signedStatusRequest`. */
export async function personInvitationStatus(
	invitations: PersonInvitationOperations,
	storage: FirstTimeSignInStorage,
	config: PersonSignInConfig,
	request: PersonInvitationStatusProof,
): Promise<PersonInvitationStatus> {
	const found = await readStatus(invitations, config, request);
	if (found?.joined === 1 && found.approvedIdentityId)
		return { kind: "joined", groupId: found.groupId, identityId: found.approvedIdentityId };
	if (found?.usable !== 1) return { kind: "unavailable" };
	if (found.state === "invited") return { kind: "sign_in_needed", tried: found.tried === 1 };
	if (found.state !== "claimed" || found.claimedHere !== 1) return { kind: "unavailable" };
	const { invitationId, expiresAt } = found;
	const approved = await isApproved(storage, config, invitationId);
	return { kind: approved ? "approved" : "waiting", invitationId, expiresAt };
}
