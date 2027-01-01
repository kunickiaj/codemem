import type { TeamInvitation } from "../lib/api/team-invitations";
import { addressKey, InvitationRow, type Invitations, SentLink } from "./team-email-invitations";

/* What "Add people" offers for an email address: its open invitation, or a new one. */

const IS_ADDRESS = /^[^\s@]+@[^\s@]+$/;

interface Props {
	query: string;
	state: Invitations;
	onReview: (item: TeamInvitation) => void;
}

/** This only reads the Team's open invitations. The coordinator isn't asked who has an address. */
export function InviteAddress({ query, state, onReview }: Props) {
	const address = query.trim();
	const key = addressKey(address);
	const open = state.list?.items.find((item) => addressKey(item.email) === key);
	const sent = state.link && addressKey(state.link.email) === key ? state.link : null;
	const offer = IS_ADDRESS.test(address) ? (
		<div className="team-email-invite">
			<button
				className="settings-button"
				disabled={state.busy || state.held.has(key)}
				onClick={() => void state.invite(address)}
				type="button"
			>
				Invite {address}
			</button>
			<span className="small">Already sharing with them? Search for their name instead.</span>
		</div>
	) : (
		<p className="small">Enter the whole email address to invite them.</p>
	);
	return (
		<div className="team-email-offer">
			{state.error ? <p role="alert">{state.error}</p> : null}
			{open && !sent ? <p>Already invited.</p> : null}
			{open ? (
				<ul className="recipient-policy-team-devices">
					<InvitationRow
						item={open}
						key={open.invitationId}
						onReview={() => onReview(open)}
						state={state}
					/>
				</ul>
			) : (
				offer
			)}
			{sent ? <SentLink link={sent} /> : null}
		</div>
	);
}
