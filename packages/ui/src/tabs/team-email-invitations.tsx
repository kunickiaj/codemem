import { useEffect, useRef, useState } from "preact/hooks";
import { SpaceAccessError } from "../lib/api/space-access";
import {
	approveTeamInvitation,
	cancelTeamInvitation,
	copyTeamInvitationLink,
	createTeamInvitation,
	loadTeamInvitations,
	reviewTeamInvitation,
	type TeamInvitation,
	type TeamInvitations,
} from "../lib/api/team-invitations";
import { formatTimestamp } from "../lib/format";
import { TeamInvitationApproval } from "./team-invitation-approval";

/* Inviting someone to a Team by email, in a group whose Spaces the coordinator manages. */

export const teamInvitationCalls = {
	load: loadTeamInvitations,
	create: createTeamInvitation,
	copy: copyTeamInvitationLink,
	cancel: cancelTeamInvitation,
	review: reviewTeamInvitation,
	approve: approveTeamInvitation,
};

export type TeamInvitationCalls = typeof teamInvitationCalls;

const STATUS: Record<TeamInvitation["status"], string> = {
	invited: "Invited",
	needs_approval: "Needs your approval",
	waiting_for_sign_in: "Approved, waiting for them to sign in",
	signed_in: "Signed in",
};

const textOf = (cause: unknown) =>
	cause instanceof SpaceAccessError ? cause.message : "Couldn't finish the request.";

/** The link to send, which stays on screen in case the clipboard can't take it. */
interface Link {
	email: string;
	url: string;
	copied: boolean;
}

async function copied(url: string) {
	try {
		await navigator.clipboard.writeText(url);
		return true;
	} catch {
		return false;
	}
}

function useInvitations(teamId: string, calls: TeamInvitationCalls) {
	const [list, setList] = useState<TeamInvitations | null>(null);
	const [loadError, setLoadError] = useState("");
	const [error, setError] = useState("");
	const [link, setLink] = useState<Link | null>(null);
	const [busy, setBusy] = useState(false);
	const open = useRef(true);
	const load = async () => {
		try {
			const next = await calls.load(teamId);
			if (!open.current) return;
			setList(next);
			setLoadError("");
		} catch (cause) {
			if (open.current) setLoadError(textOf(cause));
		}
	};
	useEffect(() => {
		open.current = true;
		void load();
		return () => {
			open.current = false;
		};
	}, []);
	/** One change at a time. The list is read again whether or not the change was confirmed. */
	const change = async (work: () => Promise<void>) => {
		setBusy(true);
		setError("");
		setLink(null);
		try {
			await work();
		} catch (cause) {
			if (open.current) setError(textOf(cause));
		}
		await load();
		if (open.current) setBusy(false);
	};
	const show = async (email: string, url: string) => {
		const next = { email, url, copied: await copied(url) };
		if (open.current) setLink(next);
	};
	const invite = (email: string) =>
		change(async () => show(email, await calls.create(teamId, email)));
	const copy = ({ invitationId, email }: TeamInvitation) =>
		change(async () => show(email, await calls.copy(teamId, invitationId)));
	const cancel = ({ invitationId }: TeamInvitation) =>
		change(() => calls.cancel(teamId, invitationId));
	return { list, loadError, error, link, busy, load, invite, copy, cancel };
}

type State = ReturnType<typeof useInvitations>;

const BUTTON = "settings-button recipient-policy-sharing-target recipient-policy-sharing-target-24";

function InviteForm({ state }: { state: State }) {
	const [email, setEmail] = useState("");
	const address = email.trim();
	const submit = (event: Event) => {
		event.preventDefault();
		if (state.busy || !address.includes("@")) return;
		setEmail("");
		void state.invite(address);
	};
	return (
		<form onSubmit={submit}>
			<label className="field">
				<span>Email address</span>
				<input
					autoComplete="off"
					onInput={(event) => setEmail(event.currentTarget.value)}
					type="email"
					value={email}
				/>
			</label>
			<button
				className="settings-button"
				disabled={state.busy || !address.includes("@")}
				type="submit"
			>
				Invite
			</button>
		</form>
	);
}

function SentLink({ link }: { link: Link }) {
	return (
		<div>
			<p role="status">
				{link.copied ? "Link copied." : "Copy this link."} Send it to {link.email}. codemem doesn't
				send email.
			</p>
			<label className="field">
				<span>Invitation link</span>
				<input onFocus={(event) => event.currentTarget.select()} readOnly value={link.url} />
			</label>
		</div>
	);
}

interface RowProps {
	item: TeamInvitation;
	state: State;
	onReview: () => void;
}

/** Cancelling asks once more, in place of the row's other buttons. */
function RowActions({ item, state, onReview }: RowProps) {
	const [confirming, setConfirming] = useState(false);
	const action = (label: string, run: () => void) => (
		<button
			aria-label={`${label} for ${item.email}`}
			className={BUTTON}
			disabled={state.busy}
			onClick={run}
			type="button"
		>
			{label}
		</button>
	);
	if (confirming)
		return (
			<div className="team-access-actions">
				{action("Keep invitation", () => setConfirming(false))}
				{action("Confirm cancellation", () => void state.cancel(item))}
			</div>
		);
	return (
		<div className="team-access-actions">
			{item.status === "needs_approval" || item.status === "waiting_for_sign_in"
				? action("Review", onReview)
				: null}
			{action("Copy link", () => void state.copy(item))}
			{action("Cancel invitation", () => setConfirming(true))}
		</div>
	);
}

function InvitationRow({ item, state, onReview }: RowProps) {
	const { email, status, expiresAt } = item;
	return (
		<li className="recipient-policy-team-device">
			<div className="recipient-policy-team-device-summary">
				<div className="recipient-policy-team-device-name">
					<strong>{email}</strong>
					<span className="small">
						{STATUS[status]} · Expires {formatTimestamp(expiresAt)}
					</span>
				</div>
				<RowActions item={item} onReview={onReview} state={state} />
			</div>
		</li>
	);
}

export function TeamEmailInvitations({
	teamId,
	calls = teamInvitationCalls,
}: {
	teamId: string;
	calls?: TeamInvitationCalls;
}) {
	const state = useInvitations(teamId, calls);
	const { list, loadError, error, link } = state;
	const [reviewing, setReviewing] = useState<TeamInvitation | null>(null);
	if (loadError && !list)
		return (
			<div>
				<p className="small">{loadError}</p>
				<button className="settings-button" onClick={() => void state.load()} type="button">
					Try again
				</button>
			</div>
		);
	if (!list || (!list.canInvite && list.items.length === 0)) return null;
	const back = () => {
		setReviewing(null);
		void state.load();
	};
	if (reviewing)
		return <TeamInvitationApproval calls={calls} item={reviewing} onBack={back} teamId={teamId} />;
	return (
		<section>
			<h4>Email invitations</h4>
			{list.canInvite ? <InviteForm state={state} /> : null}
			{error ? <p role="alert">{error}</p> : null}
			{loadError ? <p className="small">{loadError}</p> : null}
			{link ? <SentLink link={link} /> : null}
			<ul className="recipient-policy-team-devices">
				{list.items.map((item) => (
					<InvitationRow
						item={item}
						key={item.invitationId}
						onReview={() => setReviewing(item)}
						state={state}
					/>
				))}
			</ul>
		</section>
	);
}
