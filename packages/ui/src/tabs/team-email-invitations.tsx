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

/** `unsure`: the request may have created the invitation. */
type Outcome = "done" | "refused" | "unsure";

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
	const change = async (work: () => Promise<void>): Promise<Outcome> => {
		let outcome: Outcome = "done";
		setBusy(true);
		setError("");
		setLink(null);
		try {
			await work();
		} catch (cause) {
			outcome = cause instanceof SpaceAccessError && cause.isRefusal ? "refused" : "unsure";
			if (open.current) setError(textOf(cause));
		}
		await load();
		if (open.current) setBusy(false);
		return outcome;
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

/** The address stays until its invitation is created. */
function InviteForm({ state }: { state: State }) {
	const [email, setEmail] = useState("");
	/** Sent without an answer. It has to be changed before it can be sent again. */
	const [unsure, setUnsure] = useState("");
	const address = email.trim();
	const blocked = state.busy || !address.includes("@") || address === unsure;
	const submit = async (event: Event) => {
		event.preventDefault();
		if (blocked) return;
		const outcome = await state.invite(address);
		if (outcome === "done") setEmail("");
		setUnsure(outcome === "unsure" ? address : "");
	};
	return (
		<form className="team-email-invite" onSubmit={(event) => void submit(event)}>
			<label className="field">
				<span>Email address</span>
				<input
					autoComplete="off"
					onInput={(event) => setEmail(event.currentTarget.value)}
					readOnly={state.busy}
					type="email"
					value={email}
				/>
			</label>
			<button className="settings-button" disabled={blocked} type="submit">
				Invite
			</button>
		</form>
	);
}

function SentLink({ link }: { link: Link }) {
	const sent = link.copied
		? `Link copied. Send it to ${link.email}.`
		: `Copy this link and send it to ${link.email}.`;
	return (
		<div className="team-email-link">
			<p role="status">{sent} codemem doesn't send email.</p>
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

/** The link is of use before they sign in, and again once they are approved. */
const HAS_LINK = new Set<TeamInvitation["status"]>(["invited", "waiting_for_sign_in"]);
const HAS_REVIEW = new Set<TeamInvitation["status"]>(["needs_approval", "waiting_for_sign_in"]);

type RowButton = (label: string, run: () => void, off?: boolean) => preact.JSX.Element;

/*
 * Asked on a line of its own, so that the row's buttons don't move and a double click on
 * "Cancel invitation" lands on that button again.
 */
function ConfirmCancel({ action, onKeep, onCancel }: ConfirmProps) {
	const keep = useRef<HTMLDivElement>(null);
	useEffect(() => keep.current?.querySelector("button")?.focus(), []);
	return (
		<div className="recipient-policy-team-device-confirm" ref={keep}>
			{action("Keep invitation", onKeep)}
			{action("Confirm cancellation", onCancel)}
		</div>
	);
}

interface ConfirmProps {
	action: RowButton;
	onKeep: () => void;
	onCancel: () => void;
}

function InvitationRow({ item, state, onReview }: RowProps) {
	const [confirming, setConfirming] = useState(false);
	const { email, status, expiresAt } = item;
	const action: RowButton = (label, run, off = false) => (
		<button
			aria-label={`${label} for ${email}`}
			className={BUTTON}
			disabled={state.busy || off}
			onClick={run}
			type="button"
		>
			{label}
		</button>
	);
	return (
		<li className="recipient-policy-team-device">
			<div className="recipient-policy-team-device-summary">
				<div className="recipient-policy-team-device-name">
					<strong>{email}</strong>
					<span className="small">
						{STATUS[status]} · Expires {formatTimestamp(expiresAt)}
					</span>
				</div>
				<div className="team-access-actions">
					{HAS_REVIEW.has(status) ? action("Review", onReview) : null}
					{HAS_LINK.has(status) ? action("Copy link", () => void state.copy(item)) : null}
					{action("Cancel invitation", () => setConfirming(true), confirming)}
				</div>
			</div>
			{confirming ? (
				<ConfirmCancel
					action={action}
					onCancel={() => void state.cancel(item)}
					onKeep={() => setConfirming(false)}
				/>
			) : null}
		</li>
	);
}

export function TeamEmailInvitations({
	teamId,
	calls = teamInvitationCalls,
	onAdded,
}: {
	teamId: string;
	calls?: TeamInvitationCalls;
	/** The person is, or may now be, in the Team. */
	onAdded?: () => void;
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
	if (reviewing) {
		const shown = { calls, item: reviewing, teamId, onAdded };
		return <TeamInvitationApproval {...shown} onBack={back} />;
	}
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
