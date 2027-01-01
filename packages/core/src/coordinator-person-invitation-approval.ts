/**
 * What an admin's approval of a person invitation may rest on. It is evidence, not permission:
 * the reviewed write has to check it again, along with the admin, the account, the device, the
 * destination and every removal since the invitation was issued.
 */
import {
	DESTINATION_ACTIVE,
	PERSON_INVITATION_STORAGE_VERSION,
	type PersonInvitationOperations,
} from "./coordinator-person-invitation.js";
import {
	claimedPersonDevice,
	type PersonInvitationDevice,
} from "./coordinator-person-invitation-device.js";

/** The stored invitation and claim, without its link. It names the person, so no list returns it. */
export interface PersonApprovalClaim {
	invitation_id: string;
	group_id: string;
	destination_kind: "team" | "space";
	destination_id: string;
	coordinator_id: string;
	intended_email: string;
	created_at: string;
	expires_at: string;
	issued_after_removal_seq: number;
	issued_after_membership_event_id: number;
	issued_destination_revision: number;
	claimed_at: string;
	claim_issuer: string;
	claim_subject: string;
	claim_email: string;
	claim_auth_config_revision: string;
	claim_device_id: string;
	claim_public_key: string;
	claim_key_fingerprint: string;
	claim_identity_id: string | null;
	claim_display_name: string | null;
	claim_device_display_name: string | null;
}

export interface PersonApprovalEvidence {
	claim: PersonApprovalClaim;
	/** The same name and short key that the recipient confirmed. */
	device: PersonInvitationDevice;
}

const EVIDENCE_SQL = `SELECT invitation_id, group_id, destination_kind, destination_id,
 coordinator_id, intended_email, created_at, expires_at, issued_after_removal_seq,
 issued_after_membership_event_id, issued_destination_revision, claimed_at, claim_issuer,
 claim_subject, claim_email, claim_auth_config_revision, claim_device_id, claim_public_key,
 claim_key_fingerprint, claim_identity_id, claim_display_name, claim_device_display_name
 FROM main.coordinator_person_invitations p
 WHERE version = ${PERSON_INVITATION_STORAGE_VERSION} AND invitation_id = ? AND group_id = ? AND destination_kind = ? AND destination_id = ?
  AND state = 'claimed' AND claim_email = intended_email AND expires_at > ?
  AND ${DESTINATION_ACTIVE}`;

const ENDED_SQL = `SELECT 1 AS ended FROM main.coordinator_person_invitations
 WHERE invitation_id = ? AND group_id = ? AND destination_kind = ? AND destination_id = ?
  AND (state = 'cancelled' OR (state IN ('invited', 'claimed') AND expires_at <= ?))`;
export const INVITATION_ENDED_MESSAGE =
	"This invitation was cancelled or has expired. Send a new invitation.";

interface WantedInvitation {
	readonly groupId: string;
	readonly invitationId: string;
	readonly destinationKind: "team" | "space";
	readonly destinationId: string;
}

const keyOf = (wanted: WantedInvitation) => [
	wanted.invitationId,
	wanted.groupId,
	wanted.destinationKind,
	wanted.destinationId,
];

/**
 * Tells the admin to send a new invitation when an approval was refused because this one was
 * cancelled, also by a removal, or has expired. `claim_not_approvable` has other causes too, and a
 * new invitation wouldn't help with those.
 */
export async function explainEndedInvitation<Result extends { readonly kind: string }>(
	operations: PersonInvitationOperations,
	wanted: WantedInvitation,
	result: Result,
): Promise<Result> {
	if (!("reason" in result) || result.reason !== "claim_not_approvable") return result;
	const { backend, ready, clock } = operations.storage();
	if (!(await ready())) return result;
	const values = [...keyOf(wanted), new Date(clock()).toISOString()];
	const [found] = await backend.batch([{ sql: ENDED_SQL, values, read: true }]);
	const isEnded = (found as { results: unknown[] }).results.length > 0;
	return isEnded ? { ...result, message: INVITATION_ENDED_MESSAGE } : result;
}

/** Whether this invitation ended by being approved, so that repeating the approval changes nothing. */
export async function isApprovedInvitation(
	operations: PersonInvitationOperations,
	wanted: WantedInvitation,
): Promise<boolean> {
	const { backend, ready } = operations.storage();
	if (!(await ready())) return false;
	const sql = `SELECT 1 AS approved FROM main.coordinator_person_invitations
	 WHERE invitation_id = ? AND group_id = ? AND destination_kind = ? AND destination_id = ?
	  AND state = 'approved'`;
	const [found] = await backend.batch([{ sql, values: keyOf(wanted), read: true }]);
	return (found as { results: unknown[] }).results.length > 0;
}

/**
 * Null unless this invitation of this destination is waiting for approval, was issued with a
 * watermark that can be proved, and was claimed by a confirmed device. The caller authenticates
 * the admin.
 */
export async function readPersonApprovalEvidence(
	operations: PersonInvitationOperations,
	wanted: WantedInvitation,
): Promise<PersonApprovalEvidence | null> {
	const { backend, ready, clock } = operations.storage();
	if (!(await ready())) return null;
	const [result] = await backend.batch([
		{
			sql: EVIDENCE_SQL,
			values: [...keyOf(wanted), new Date(clock()).toISOString()],
			read: true,
		},
	]);
	const [claim] = (result as { results: PersonApprovalClaim[] }).results;
	if (!claim) return null;
	const device = await claimedPersonDevice(claim);
	return device ? { claim, device } : null;
}
