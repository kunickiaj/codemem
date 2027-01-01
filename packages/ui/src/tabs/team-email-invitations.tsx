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

/*
 * Open email invitations to a Team, in a group whose Spaces the coordinator manages. Inviting is
 * part of "Add people".
 */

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

/** As the coordinator compares addresses. */
export const addressKey = (address: string) => address.trim().toLowerCase();

export function useInvitations(teamId: string, calls: TeamInvitationCalls) {
	/** Undefined until read. Null for a Team without email invitations. */
	const [list, setList] = useState<TeamInvitations | null | undefined>(undefined);
	const [loadError, setLoadError] = useState("");
	const [error, setError] = useState("");
	const [link, setLink] = useState<Link | null>(null);
	const [busy, setBusy] = useState(false);
	/** Created, or sent without an answer, and not in the list yet. These can't be sent again. */
	const [held, setHeld] = useState<ReadonlySet<string>>(new Set());
	const open = useRef(true);
	const load = async () => {
		try {
			const next = await calls.load(teamId);
			if (!open.current) return;
			setList(next);
			setLoadError("");
			const listed = new Set(next?.items.map((item) => addressKey(item.email)));
			setHeld((before) => new Set([...before].filter((key) => !listed.has(key))));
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
	const invite = async (email: string) => {
		const key = addressKey(email);
		// Held before the request, so that reading the list afterwards can let it go.
		setHeld((before) => new Set(before).add(key));
		const outcome = await change(async () => show(email, await calls.create(teamId, email)));
		if (outcome === "refused" && open.current)
			setHeld((before) => new Set([...before].filter((other) => other !== key)));
	};
	const copy = ({ invitationId, email }: TeamInvitation) =>
		change(async () => show(email, await calls.copy(teamId, invitationId)));
	const cancel = ({ invitationId }: TeamInvitation) =>
		change(() => calls.cancel(teamId, invitationId));
	return { list, loadError, error, link, busy, held, load, invite, copy, cancel };
}

export type Invitations = ReturnType<typeof useInvitations>;

const BUTTON = "settings-button recipient-policy-sharing-target recipient-policy-sharing-target-24";

export function SentLink({ link }: { link: Link }) {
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
	/** Left out, the row only offers the review, as a Space's does. */
	state?: Invitations;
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

export function InvitationRow({ item, state, onReview }: RowProps) {
	const [confirming, setConfirming] = useState(false);
	const { email, status, expiresAt } = item;
	const action: RowButton = (label, run, off = false) => (
		<button
			aria-label={`${label} for ${email}`}
			className={BUTTON}
			disabled={state?.busy || off}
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
					<strong className="team-email-address">{email}</strong>
					<span className="small">
						{STATUS[status]} · Expires {formatTimestamp(expiresAt)}
					</span>
				</div>
				<div className="team-access-actions">
					{HAS_REVIEW.has(status) ? action("Review", onReview) : null}
					{state && HAS_LINK.has(status) ? action("Copy link", () => void state.copy(item)) : null}
					{state ? action("Cancel invitation", () => setConfirming(true), confirming) : null}
				</div>
			</div>
			{confirming && state ? (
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
	onReview,
}: {
	teamId: string;
	calls?: TeamInvitationCalls;
	/** The dialog shows the review in place of all this. */
	onReview: (item: TeamInvitation) => void;
}) {
	const state = useInvitations(teamId, calls);
	const { list, loadError, error, link } = state;
	if (loadError && !list)
		return (
			<div>
				<p className="small">{loadError}</p>
				<button className="settings-button" onClick={() => void state.load()} type="button">
					Try again
				</button>
			</div>
		);
	if (!list || list.items.length === 0) return null;
	return (
		<section>
			<h4>Email invitations</h4>
			{error ? <p role="alert">{error}</p> : null}
			{loadError ? <p className="small">{loadError}</p> : null}
			{link ? <SentLink link={link} /> : null}
			<ul className="recipient-policy-team-devices">
				{list.items.map((item) => (
					<InvitationRow
						item={item}
						key={item.invitationId}
						onReview={() => onReview(item)}
						state={state}
					/>
				))}
			</ul>
		</section>
	);
}
