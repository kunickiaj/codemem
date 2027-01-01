/* What saving who has access to a Space does to the pending email invitations to it. */
import type { SpaceSaveInvitations } from "../lib/api/space-access";

const counted = (count: number) =>
	count === 1 ? "1 pending email invitation" : `${count} pending email invitations`;

const MAY_BE_OTHERS =
	"Someone being removed has no device with access, so some of these may be for other people. Send those again.";
const MAY_HAVE_BEEN_OTHERS =
	"Someone removed had no device with access, so some of these may have been for other people. Send those again.";

const UNCHECKED =
	"The coordinator couldn't check email invitations. Pending ones to this Space may stay open.";

/** The save is refused: nothing else would record that the person was taken out. */
export const savesNothing = (invitations: SpaceSaveInvitations | null | undefined) =>
	invitations?.checked === false && invitations.mayBeOthers;

const BLOCKED =
	"The coordinator couldn't check email invitations, and it has to before it removes a person who has no device with access. This change can't be saved. Go back and review it again. If this keeps happening, update the coordinator.";

/** Before a save, in the review. */
export function ReviewedInvitations({
	invitations,
}: {
	invitations: SpaceSaveInvitations | null | undefined;
}) {
	if (!invitations) return null;
	if (savesNothing(invitations)) return <p role="alert">{BLOCKED}</p>;
	if (!invitations.checked) return <p>{UNCHECKED}</p>;
	if (invitations.cancelled === 0) return null;
	return (
		<div>
			<p>Saving cancels {counted(invitations.cancelled)} to this Space.</p>
			{invitations.mayBeOthers ? <p className="small">{MAY_BE_OTHERS}</p> : null}
		</div>
	);
}

/** After a save, said with "Access saved." */
export function savedInvitationsText(invitations: SpaceSaveInvitations | null | undefined) {
	if (!invitations) return "";
	if (!invitations.checked) return UNCHECKED;
	if (invitations.cancelled === 0) return "";
	const cancelled = `Cancelled ${counted(invitations.cancelled)} to this Space.`;
	return invitations.mayBeOthers ? `${cancelled} ${MAY_HAVE_BEEN_OTHERS}` : cancelled;
}
