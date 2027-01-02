import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { type DeviceLabel, SpaceAccessError } from "../lib/api/space-access";
import type {
	approveTeamInvitation,
	InvitedPersonReview,
	reviewTeamInvitation,
	TeamInvitation,
} from "../lib/api/team-invitations";
import { formatTimestamp } from "../lib/format";
import { showGlobalNotice } from "../lib/notice";
import { nameWithId } from "./name-with-id";

/*
 * What approving an invited person gives, and the approval itself. Only the admin's button sends
 * it: after an answer that doesn't say whether it was saved, this only reads the review again.
 * `space-invitation-approval.tsx` shows a Space's review in the same frame.
 */

export interface ApprovalCalls {
	review: typeof reviewTeamInvitation;
	approve: typeof approveTeamInvitation;
}

interface Props {
	teamId: string;
	item: TeamInvitation;
	calls: ApprovalCalls;
	onBack: () => void;
	/** The person is, or may now be, in the Team. */
	onAdded?: () => void;
	/** Reads the page again when the approval is answered after this was closed. */
	onClosedAnswer?: () => void;
}

/** What a review of either destination says about the person and the approval. */
export interface ReviewedPerson
	extends Pick<
		InvitedPersonReview,
		"person" | "name" | "shortId" | "device" | "digest" | "approval" | "needsUpgradeConfirmation"
	> {}

interface Approval<Review extends ReviewedPerson> {
	review: () => Promise<Review>;
	approve: (
		review: Review,
		adminDevicesUpgraded: boolean,
	) => Promise<"added" | "waiting_for_sign_in">;
	/** Said once the person is added. */
	added: string;
	onAdded?: () => void;
	onClosedAnswer?: () => void;
	/** Names the invitation in a notice shown after this was closed. */
	email: string;
}

const WAITING = "Ask them to open the invitation link and sign in again.";

const textOf = (cause: unknown) =>
	cause instanceof SpaceAccessError ? cause.message : "Couldn't finish the request.";

const isUnconfirmed = (cause: unknown) => !(cause instanceof SpaceAccessError) || !cause.isRefusal;

/** What a review read after an unconfirmed approval says about it. */
const afterUnconfirmed = ({ approval }: ReviewedPerson) =>
	approval && !approval.needsApprovalAgain
		? `The approval was saved. ${WAITING}`
		: "The approval isn't saved so far. Check the access below, then approve again.";

const savedText = (result: "added" | "waiting_for_sign_in", added: string) =>
	result === "added" ? added : `Approved. ${WAITING}`;

const UNCONFIRMED_CLOSED =
	"Couldn't confirm the approval. Review it again to see whether it was saved.";

/** The admin closed the dialog before the answer, so a notice says it and the page is read again. */
function answeredClosed<Review extends ReviewedPerson>(
	{ email, onClosedAnswer }: Approval<Review>,
	text: string,
	type: "success" | "warning",
) {
	showGlobalNotice(`Invitation for ${email}: ${text}`, type);
	onClosedAnswer?.();
}

const failedClosed = <Review extends ReviewedPerson>(approval: Approval<Review>, cause: unknown) =>
	answeredClosed(approval, isUnconfirmed(cause) ? UNCONFIRMED_CLOSED : textOf(cause), "warning");

function useApproval<Review extends ReviewedPerson>(approval: Approval<Review>) {
	const { added, onAdded } = approval;
	const [review, setReview] = useState<Review | null>(null);
	const [error, setError] = useState("");
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState(true);
	/** An approval was sent and has no answer yet. Leaving then would miss what it changed. */
	const [saving, setSaving] = useState(false);
	const open = useRef(true);
	/** Reads the review, and says what it shows about an approval that wasn't confirmed. */
	const load = async (unconfirmed?: string) => {
		setBusy(true);
		setError("");
		try {
			const next = await approval.review();
			if (!open.current) return;
			setReview(next);
			setNote(unconfirmed ? afterUnconfirmed(next) : "");
		} catch (cause) {
			if (!open.current) return;
			setReview(null);
			setError(unconfirmed ? `${unconfirmed} ${textOf(cause)}` : textOf(cause));
		}
		setBusy(false);
	};
	useEffect(() => {
		open.current = true;
		void load();
		return () => {
			open.current = false;
		};
	}, []);
	const approve = async (adminDevicesUpgraded: boolean) => {
		if (!review) return;
		setBusy(true);
		setSaving(true);
		setNote("");
		try {
			const result = await approval.approve(review, adminDevicesUpgraded);
			if (!open.current) return answeredClosed(approval, savedText(result, added), "success");
			if (result === "added") onAdded?.();
			setSaving(false);
			setReview(null);
			setNote(savedText(result, added));
		} catch (cause) {
			if (!open.current) return failedClosed(approval, cause);
			setSaving(false);
			if (isUnconfirmed(cause)) {
				onAdded?.();
				return load("Couldn't confirm the approval.");
			}
			setReview(null);
			setError(textOf(cause));
		}
		setBusy(false);
	};
	return { review, error, note, busy, saving, load, approve };
}

const names = (devices: readonly DeviceLabel[]) => devices.map(nameWithId).join(", ");

function SpaceAccess({ space }: { space: InvitedPersonReview["spaces"][number] }) {
	const { name, gains, loses, projects } = space;
	return (
		<section>
			<h5>{name}</h5>
			{gains.length === 0 && loses.length === 0 ? <p>No access changes.</p> : null}
			{gains.length > 0 ? (
				<p>
					<strong>Gets access:</strong> {names(gains)}
				</p>
			) : null}
			{loses.length > 0 ? (
				<p>
					<strong>Loses access:</strong> {names(loses)}
				</p>
			) : null}
			{projects && projects.length > 0 ? (
				<p className="space-access-project">Projects in this Space: {projects.join(", ")}</p>
			) : null}
		</section>
	);
}

function WhoTheyAre({ review }: { review: ReviewedPerson }) {
	const { person, name, shortId } = review;
	if (person !== "known") return <p>They are new. Approving adds them as a person.</p>;
	if (!name)
		return (
			<p>
				You already share with this person, but this device has no name for them. Their short ID is{" "}
				<code>{shortId}</code>.
			</p>
		);
	return (
		<p>
			This device's records call them <strong>{name}</strong> (<code>{shortId}</code>).
		</p>
	);
}

function Person({ review, email }: { review: ReviewedPerson; email: string }) {
	const { device } = review;
	return (
		<>
			<p>
				<strong>Device:</strong> {device.name} <code>{device.shortKey}</code>
			</p>
			<p className="small">
				Check the device name and key with the person at {email} before you approve.
			</p>
			<WhoTheyAre review={review} />
		</>
	);
}

function Access({ review }: { review: InvitedPersonReview }) {
	const current = review.currentSpaces.map(({ name, archived }) =>
		archived ? `${name} (archived)` : name,
	);
	return (
		<>
			{review.spaces.map((space) => (
				<SpaceAccess key={space.spaceId} space={space} />
			))}
			{review.spaces.length === 0 ? <p>No access changes.</p> : null}
			{current.length > 0 ? <p>This device can already read: {current.join(", ")}</p> : null}
			{review.archivedSpaces.length > 0 ? (
				<p className="small">Archived, so nobody gets access: {review.archivedSpaces.join(", ")}</p>
			) : null}
			<p className="small">
				{review.reviewedDevicesOnly
					? "Devices they add later get no access until you include them."
					: "Devices they add later also get this Team's access."}
			</p>
			{review.warnings.map((warning) => (
				<p key={warning}>{warning}</p>
			))}
		</>
	);
}

type State<Review extends ReviewedPerson> = ReturnType<typeof useApproval<Review>>;

/** The way in for someone this device knows, whose account isn't connected yet. */
const AlreadyKnown = ({ then }: { then: string }) => (
	<p className="small">
		If you already know this person here, don't approve. Ask them to use Add a device on a device
		they already use, and to sign in with Google on both. Then {then}.
	</p>
);

interface DecisionProps<Review extends ReviewedPerson> {
	state: State<Review>;
	/** What to do after that, for someone this device knows already. */
	then: string;
	onBack: () => void;
}

/** The buttons, and what has to be read or ticked before approving. */
function Decision<Review extends ReviewedPerson>({ state, then, onBack }: DecisionProps<Review>) {
	const [upgraded, setUpgraded] = useState(false);
	const { review, error, busy, saving } = state;
	const approval = review?.approval;
	// Nothing to approve while an approval still matches what the admin approved.
	const pending = review && (!approval || approval.needsApprovalAgain) ? review : null;
	const needsTick = pending?.needsUpgradeConfirmation === true;
	return (
		<>
			{approval && !pending ? (
				<p>
					Approved {formatTimestamp(approval.approvedAt)}. They join when they open the invitation
					link and sign in again.
				</p>
			) : null}
			{approval && pending ? (
				<p role="note">Access changed since you approved them, so you need to approve again.</p>
			) : null}
			{needsTick ? (
				<label className="space-access-device">
					<input checked={upgraded} onChange={() => setUpgraded(!upgraded)} type="checkbox" />
					<span>Every admin device runs codemem 0.55 or newer.</span>
				</label>
			) : null}
			{pending?.person === "first_time" ? <AlreadyKnown then={then} /> : null}
			<div className="recipient-policy-team-device-confirm">
				<button className="settings-button" disabled={saving} onClick={onBack} type="button">
					Back
				</button>
				{error ? (
					<button
						className="settings-button"
						disabled={busy}
						onClick={() => void state.load()}
						type="button"
					>
						Review again
					</button>
				) : null}
				{pending ? (
					<button
						aria-busy={busy ? "true" : "false"}
						className="settings-button sync-dialog-confirm"
						disabled={busy || (needsTick && !upgraded)}
						onClick={() => void state.approve(upgraded)}
						type="button"
					>
						Approve
					</button>
				) : null}
			</div>
		</>
	);
}

interface FrameProps<Review extends ReviewedPerson> extends Approval<Review> {
	email: string;
	then: string;
	onBack: () => void;
	/** What the approval gives, below who the person is. */
	children: (review: Review, state: State<Review>) => ComponentChildren;
}

export function InvitationApproval<Review extends ReviewedPerson>(props: FrameProps<Review>) {
	const state = useApproval(props);
	const { review, error, note, busy } = state;
	const { email } = props;
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => heading.current?.focus(), []);
	return (
		<section className="team-access-review">
			<h4 ref={heading} tabIndex={-1}>
				Invitation for {email}
			</h4>
			{note ? <p role="status">{note}</p> : null}
			{error ? <p role="alert">{error}</p> : null}
			{busy && !review ? <p role="status">Checking with the coordinator…</p> : null}
			{review ? (
				<>
					<Person email={email} review={review} />
					{props.children(review, state)}
				</>
			) : null}
			{/* A new review asks for the confirmation again. */}
			<Decision key={review?.digest} onBack={props.onBack} state={state} then={props.then} />
		</section>
	);
}

export function TeamInvitationApproval(props: Props) {
	const { teamId, item, calls, onBack, onAdded, onClosedAnswer } = props;
	const { invitationId } = item;
	return (
		<InvitationApproval<InvitedPersonReview>
			added="Added to the Team. Their devices get access the next time they sync."
			approve={({ digest, replaces }, adminDevicesUpgraded) =>
				calls.approve(teamId, invitationId, { digest, replaces, adminDevicesUpgraded })
			}
			email={item.email}
			onAdded={onAdded}
			onBack={onBack}
			onClosedAnswer={onClosedAnswer}
			review={() => calls.review(teamId, invitationId)}
			then="cancel this invitation and add them by name"
		>
			{(review) => <Access review={review} />}
		</InvitationApproval>
	);
}
