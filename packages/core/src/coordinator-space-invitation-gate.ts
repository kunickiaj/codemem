/**
 * Space invitations have a switch of their own, off unless a coordinator turned them on as well as
 * Team invitations. Each HTTP route that can create, claim or finish one asks it. An admin's
 * listing and cancelling, removals and cleanup don't.
 */
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";

export type InvitationKind = "team" | "space";

const KIND = "SELECT p.destination_kind AS kind FROM main.coordinator_person_invitations p";

/** What a request names its invitation by. */
const NAMED_BY = {
	invitation: `${KIND} WHERE p.invitation_id = ?`,
	tokenDigest: `${KIND} WHERE p.token_digest = ?`,
	signIn: `${KIND} JOIN main.coordinator_person_invitation_sign_ins s
	 ON s.invitation_id = p.invitation_id WHERE s.sign_in_id = ?`,
	attempt: `${KIND} JOIN main.coordinator_invitation_link_reviews r
	 ON r.invitation_id = p.invitation_id WHERE r.attempt_id = ?`,
} as const;

/** What kind the named invitation is, or null when the name leads to none. It only reads. */
export async function invitationKind(
	invitations: PersonInvitationOperations,
	by: keyof typeof NAMED_BY,
	value: string,
): Promise<InvitationKind | null> {
	const { backend, ready } = invitations.storage();
	if (!(await ready())) return null;
	const result = await backend.all({ sql: NAMED_BY[by], values: [value] });
	return (result as { results: { kind: InvitationKind }[] }).results[0]?.kind ?? null;
}
