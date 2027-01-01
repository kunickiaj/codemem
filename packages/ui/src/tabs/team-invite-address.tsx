import { useState } from "preact/hooks";
import type { TeamInvitation } from "../lib/api/team-invitations";
import { InvitationRow, type Invitations, SentLink } from "./team-email-invitations";

/* What "Add people" offers for an email address: its open invitation, or a new one. */

/** As the coordinator compares addresses. */
const addressKey = (address: string) => address.trim().toLowerCase();

const IS_ADDRESS = /^[^\s@]+@[^\s@]+$/;

interface Props {
	query: string;
	state: Invitations;
	onReview: (item: TeamInvitation) => void;
}

/** This only reads the Team's open invitations. The coordinator isn't asked who has an address. */
export function InviteAddress({ query, state, onReview }: Props) {
	/** Sent without an answer. The same address can't be sent again from here. */
	const [unsure, setUnsure] = useState("");
	const address = query.trim();
	const key = addressKey(address);
	const open = state.list?.items.find((item) => addressKey(item.email) === key);
	const sent = state.link && addressKey(state.link.email) === key ? state.link : null;
	const invite = async () => {
		const outcome = await state.invite(address);
		setUnsure(outcome === "unsure" ? key : "");
	};
	const offer = IS_ADDRESS.test(address) ? (
		<div className="team-email-invite">
			<button
				className="settings-button"
				disabled={state.busy || key === unsure}
				onClick={() => void invite()}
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
		<div>
			{state.error ? <p role="alert">{state.error}</p> : null}
			{open && !sent ? <p>Already invited.</p> : null}
			{open ? (
				<ul className="recipient-policy-team-devices">
					<InvitationRow item={open} onReview={() => onReview(open)} state={state} />
				</ul>
			) : (
				offer
			)}
			{sent ? <SentLink link={sent} /> : null}
		</div>
	);
}
