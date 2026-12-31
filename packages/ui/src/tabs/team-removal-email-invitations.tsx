/* The invitations that name a person by email, when the person is removed from a Team. */
import type { EmailInvitations } from "../lib/api/team-member-removal-team-access";

const emailInvitations = (count: number) =>
	`${count} email ${count === 1 ? "invitation" : "invitations"}`;
const toSpaces = (count: number) =>
	`${emailInvitations(count)} to ${count === 1 ? "a Space" : "Spaces"}`;

function reviewText(
	{ cancelled, spacesOpen }: { cancelled: number; spacesOpen: number },
	name: string,
) {
	if (cancelled > 0) {
		// Only an older coordinator leaves Space invitations open.
		const others = spacesOpen > 0 ? "other Teams" : "Spaces and other Teams";
		return `${emailInvitations(cancelled)} for ${name} will be cancelled, including any to ${others}.`;
	}
	if (spacesOpen > 0) return `No email invitations for ${name} will be cancelled.`;
	return `The coordinator found no pending email invitations for ${name}.`;
}

export function EmailInvitationsReview({
	invitations,
	personName,
}: {
	invitations: EmailInvitations;
	personName: string;
}) {
	if (!invitations.checked)
		return (
			<p className="small" role="alert">
				The coordinator couldn't check email invitations for {personName}. Pending ones may stay
				open.
			</p>
		);
	const { spacesOpen } = invitations;
	return (
		<p className="small">
			{reviewText(invitations, personName)}
			{spacesOpen > 0
				? ` ${toSpaces(spacesOpen)} ${spacesOpen === 1 ? "stays" : "stay"} open.`
				: null}{" "}
			An invitation to an address that isn't connected to {personName}'s account stays open.
		</p>
	);
}

/** The numbers after the removal, which can differ from the review. */
export function EmailInvitationsOutcome({
	invitations,
	personName,
	personId,
	teamId,
}: {
	invitations: EmailInvitations;
	personName: string;
	personId: string;
	teamId: string;
}) {
	if (!invitations.checked)
		return (
			<p className="small" role="alert">
				The coordinator couldn't check email invitations for {personName}. Pending ones may still be
				open. To check them, run{" "}
				<code>
					codemem coordinator team remove-person {teamId} {personId}
				</code>{" "}
				on this device.
			</p>
		);
	const { cancelled, spacesOpen } = invitations;
	return (
		<p className="small">
			{cancelled > 0 ? emailInvitations(cancelled) : "No email invitations"}{" "}
			{cancelled === 1 ? "was" : "were"} cancelled.
			{spacesOpen > 0
				? ` ${toSpaces(spacesOpen)} ${spacesOpen === 1 ? "is" : "are"} still open.`
				: null}
		</p>
	);
}
