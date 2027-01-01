/* The invitations that name a person by email, when the person is removed from a Team. */
import type { EmailInvitations } from "../lib/api/team-member-removal-team-access";

const emailInvitations = (count: number) =>
	`${count} email ${count === 1 ? "invitation" : "invitations"}`;
const toSpaces = (count: number) =>
	`${emailInvitations(count)} to ${count === 1 ? "a Space" : "Spaces"}`;

type Counts = Extract<EmailInvitations, { checked: true }>;

/** Nothing when the coordinator found none. */
function reviewTexts({ cancelled, spacesOpen }: Counts, name: string): string[] {
	const open =
		spacesOpen > 0 ? [`${toSpaces(spacesOpen)} ${spacesOpen === 1 ? "stays" : "stay"} open.`] : [];
	if (cancelled > 0) {
		// Only an older coordinator leaves Space invitations open.
		const others = spacesOpen > 0 ? "other Teams" : "Spaces and other Teams";
		return [
			`${emailInvitations(cancelled)} for ${name} will be cancelled, including any to ${others}.`,
			...open,
		];
	}
	return spacesOpen > 0 ? [`No email invitations for ${name} will be cancelled.`, ...open] : [];
}

export function EmailInvitationsReview({
	canInviteByEmail,
	invitations,
	personName,
}: {
	canInviteByEmail: boolean;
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
	const texts = reviewTexts(invitations, personName);
	if (canInviteByEmail)
		texts.push(
			`An invitation to an address that isn't connected to ${personName}'s account stays open.`,
		);
	return texts.length > 0 ? <p className="small">{texts.join(" ")}</p> : null;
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
	if (cancelled === 0 && spacesOpen === 0) return null;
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
