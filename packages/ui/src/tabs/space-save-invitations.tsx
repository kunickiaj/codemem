/* What saving who has access to a Space does to the pending email invitations to it. */
import type { SpaceSaveInvitations } from "../lib/api/space-access";
import { shownName } from "../lib/project-names";

const counted = (count: number) =>
	count === 1 ? "1 pending email invitation" : `${count} pending email invitations`;

const notListed = (count: number) =>
	count === 1
		? "codemem couldn't list the address of 1 of them."
		: `codemem couldn't list the addresses of ${count} of them.`;

const MAY_BE_OTHERS =
	"Someone being removed has no device with access, so some of these may be for other people. Send those again.";
const MAY_HAVE_BEEN_OTHERS =
	"Someone removed had no device with access, so some of these may have been for other people. Send those again.";

const MAY_BE_UNFAMILIAR =
	"Someone removed had no device with access, so some of these may be for other people.";

const UNCHECKED =
	"The coordinator couldn't check email invitations. Pending ones to this Space may stay open.";

/** The save is refused: nothing else would record that the person was taken out. */
export const savesNothing = (invitations: SpaceSaveInvitations | null | undefined) =>
	invitations?.checked === false && invitations.mayBeOthers;

const BLOCKED =
	"The coordinator couldn't check email invitations, and it has to before it removes a person who has no device with access. This change can't be saved. Go back and review it again. If this keeps happening, update the coordinator.";

/** The addresses of the cancelled invitations, to copy when the admin invites them again. */
export function CancelledAddresses({
	invitations,
}: {
	invitations: SpaceSaveInvitations | null | undefined;
}) {
	if (!invitations?.checked || !invitations.addresses || invitations.cancelled === 0) return null;
	const { addresses, cancelled } = invitations;
	const unlisted = cancelled - addresses.length;
	return (
		<>
			<ul>
				{[...new Set(addresses)].map((address) => (
					<li className="team-email-address" key={address}>
						{shownName(address)}
					</li>
				))}
			</ul>
			{unlisted > 0 ? <p className="small">{notListed(unlisted)}</p> : null}
		</>
	);
}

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
			<CancelledAddresses invitations={invitations} />
			{invitations.mayBeOthers ? <p className="small">{MAY_BE_OTHERS}</p> : null}
		</div>
	);
}

/** The review's list is all that a lost answer leaves, and the save may have cancelled newer ones. */
const LATE = "Invitations created after your review may have been cancelled too.";
const ONLY_LATE = "Invitations created after your review may have been cancelled.";

/**
 * After a save whose answer was lost: what the review listed may have been cancelled. Empty when
 * the save takes nobody out.
 */
export function unansweredInvitationsText(invitations: SpaceSaveInvitations | null | undefined) {
	if (!invitations) return "";
	if (!invitations.checked) return `${UNCHECKED} ${LATE}`;
	const { cancelled, addresses, mayBeOthers } = invitations;
	if (cancelled === 0) return ONLY_LATE;
	const one = cancelled === 1;
	const which = addresses
		? `${one ? "The invitation" : "Invitations"} to this Space for ${one ? "this address" : "these addresses"}`
		: `${counted(cancelled)} to this Space`;
	const said = `${which} may have been cancelled. Send ${one ? "it" : "them"} again if needed.`;
	return [said, ...(mayBeOthers ? [MAY_BE_UNFAMILIAR] : []), LATE].join(" ");
}

/** After a save, said with "Access saved." */
export function savedInvitationsText(invitations: SpaceSaveInvitations | null | undefined) {
	if (!invitations) return "";
	if (!invitations.checked) return UNCHECKED;
	if (invitations.cancelled === 0) return "";
	const cancelled = `Cancelled ${counted(invitations.cancelled)} to this Space.`;
	return invitations.mayBeOthers ? `${cancelled} ${MAY_HAVE_BEEN_OTHERS}` : cancelled;
}
