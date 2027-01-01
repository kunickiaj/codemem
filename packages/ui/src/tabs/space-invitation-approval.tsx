import { useEffect, useRef, useState } from "preact/hooks";
import { type ManagedSpace, SpaceAccessError } from "../lib/api/space-access";
import {
	approveSpaceInvitation,
	type InvitedSpaceReview,
	loadSpaceInvitations,
	reviewSpaceInvitation,
	type SpaceInvitation,
} from "../lib/api/space-invitations";
import { formatTimestamp } from "../lib/format";
import { Name, NameWithId, nameWithId } from "./name-with-id";
import { LostDevice } from "./returning-devices";
import { InvitationRow } from "./team-email-invitations";
import { InvitationApproval } from "./team-invitation-approval";

/*
 * The people who signed in from a Space's email invitations, and what approving one gives. Only an
 * admin's device gets these, with the names of the person's account and devices.
 */

export const spaceInvitationCalls = {
	load: loadSpaceInvitations,
	review: reviewSpaceInvitation,
	approve: approveSpaceInvitation,
};

export type SpaceInvitationCalls = typeof spaceInvitationCalls;

const LOAD_FAILED = "Couldn't load email invitations.";

/** This dialog holds other things, so the message names what couldn't be read. */
function loadFailure(cause: unknown): string {
	if (!(cause instanceof SpaceAccessError) || cause.message === LOAD_FAILED) return LOAD_FAILED;
	return `${LOAD_FAILED} ${cause.message}`;
}

/** The list, or why it couldn't be read. The server answers an empty one when there is none. */
function useSignedIn(space: ManagedSpace, calls: SpaceInvitationCalls) {
	const [items, setItems] = useState<SpaceInvitation[]>([]);
	const [error, setError] = useState("");
	const current = useRef(0);
	const load = () => {
		const read = ++current.current;
		setError("");
		void calls.load(space).then(
			(next) => {
				if (read === current.current) setItems(next);
			},
			(cause) => {
				if (read !== current.current) return;
				setError(loadFailure(cause));
			},
		);
	};
	useEffect(() => {
		load();
		return () => {
			current.current++;
		};
	}, [calls, space]);
	return { items, error, load };
}

/** Shows nothing until someone signed in, unless the list couldn't be read. */
export function SpaceEmailInvitations({
	space,
	calls,
	onReview,
}: {
	space: ManagedSpace;
	calls: SpaceInvitationCalls;
	onReview: (item: SpaceInvitation) => void;
}) {
	const { items, error, load } = useSignedIn(space, calls);
	if (error)
		return (
			<div>
				<p className="small">{error}</p>
				<button className="settings-button" onClick={load} type="button">
					Try again
				</button>
			</div>
		);
	if (items.length === 0) return null;
	return (
		<section>
			<h3>Email invitations</h3>
			<ul className="recipient-policy-team-devices">
				{items.map((item) => (
					<InvitationRow item={item} key={item.invitationId} onReview={() => onReview(item)} />
				))}
			</ul>
		</section>
	);
}

/** In the order shown. Devices that lost the Space have a section of their own. */
const ACCESS: readonly [InvitedSpaceReview["devices"][number]["access"], string][] = [
	["gains", "Gets access"],
	["has", "Already has access"],
	["lost_earlier", "Lost access earlier, and stays without it"],
	["removed_or_blocked", "No access, removed or blocked in this group"],
	["turned_off", "No access, turned off"],
	["kept_out", "No access, excluded by this Space or one of its Teams"],
];

function Devices({ devices }: { devices: InvitedSpaceReview["devices"] }) {
	return ACCESS.map(([access, title]) => {
		const shown = devices.filter((device) => device.access === access);
		if (shown.length === 0) return null;
		return (
			<p key={access}>
				<strong>{title}:</strong> {shown.map(nameWithId).join(", ")}
			</p>
		);
	});
}

interface LostProps {
	lost: InvitedSpaceReview["lost"];
	busy: boolean;
	onToggle: (deviceId: string) => void;
}

function LostDevices({ lost, busy, onToggle }: LostProps) {
	if (lost.length === 0) return null;
	return (
		<div>
			<strong>Lost access to this Space earlier</strong>
			<p className="small">
				A device that gets access again gets the whole Space, including earlier memories.
			</p>
			<ul>
				{lost.map((device) => (
					<LostDevice device={device} key={device.deviceId}>
						<label className="space-access-device">
							<input
								aria-label={`Give access again: ${nameWithId(device)}`}
								checked={device.picked}
								disabled={busy}
								onChange={() => onToggle(device.deviceId)}
								type="checkbox"
							/>
							<span>Give access again</span>
						</label>
					</LostDevice>
				))}
			</ul>
		</div>
	);
}

function TeamRemovals({ removals }: { removals: InvitedSpaceReview["teamRemovals"] }) {
	return removals.map(({ team, removedAt }) => (
		<p key={`${team.shortId} ${removedAt}`}>
			They were removed from Team <NameWithId {...team} /> {formatTimestamp(removedAt)}, and stay
			out of it.
		</p>
	));
}

function SpaceGiven({ review }: { review: InvitedSpaceReview }) {
	const current = review.currentSpaces.map(({ name, archived }) =>
		archived ? `${name} (archived)` : name,
	);
	return (
		<>
			<p>
				<strong>Account:</strong>{" "}
				{review.accountName ? (
					<>
						<Name name={review.accountName} /> ({review.email})
					</>
				) : (
					review.email
				)}
			</p>
			<p>
				<strong>Space:</strong> <Name name={review.spaceName} />
			</p>
			<p className="space-access-project">
				{review.projects.length > 0
					? `Projects in this Space: ${review.projects.join(", ")}`
					: "No Projects are filed in this Space."}
			</p>
			{current.length > 0 ? <p>This device can already read: {current.join(", ")}</p> : null}
		</>
	);
}

function Access({ review }: { review: InvitedSpaceReview }) {
	const { withoutAccess, warnings } = review;
	return (
		<>
			<TeamRemovals removals={review.teamRemovals} />
			{withoutAccess.length > 0 ? (
				<p>
					<strong>Listed on this Space and still without access:</strong>{" "}
					{withoutAccess.map(nameWithId).join(", ")}
				</p>
			) : null}
			{warnings.map((warning) => (
				<p key={warning}>{warning}</p>
			))}
		</>
	);
}

interface Props {
	space: ManagedSpace;
	item: SpaceInvitation;
	calls: SpaceInvitationCalls;
	onBack: () => void;
	/** The person is, or may now be, on the Space. */
	onAdded?: () => void;
	/** Reads the page again when the approval is answered after this was closed. */
	onClosedAnswer?: () => void;
}

export function SpaceInvitationApproval(props: Props) {
	const { space, item, calls, onBack, onAdded, onClosedAnswer } = props;
	const { invitationId } = item;
	/** The lost devices that the admin picked. Undefined leaves that to the coordinator. */
	const picked = useRef<string[] | undefined>(undefined);
	const review = () =>
		calls.review(space, invitationId, picked.current).catch((error) => {
			// A choice that can't be reviewed is dropped, so that "Review again" can work.
			picked.current = undefined;
			throw error;
		});
	const toggle = ({ returning }: InvitedSpaceReview, deviceId: string) => {
		const next = returning.filter((id) => id !== deviceId);
		picked.current = next.length === returning.length ? [...returning, deviceId] : next;
	};
	return (
		<InvitationApproval<InvitedSpaceReview>
			added="Added to the Space. Their devices get access the next time they sync."
			approve={({ digest, replaces, returning }, adminDevicesUpgraded) =>
				calls.approve(space, invitationId, {
					digest,
					replaces,
					adminDevicesUpgraded,
					returning,
				})
			}
			email={item.email}
			onAdded={onAdded}
			onBack={onBack}
			onClosedAnswer={onClosedAnswer}
			review={review}
			then="add them to this Space by name"
		>
			{(shown, state) => (
				<>
					<SpaceGiven review={shown} />
					<Devices devices={shown.devices} />
					<LostDevices
						busy={state.busy}
						lost={shown.lost}
						onToggle={(deviceId) => {
							toggle(shown, deviceId);
							void state.load();
						}}
					/>
					<Access review={shown} />
				</>
			)}
		</InvitationApproval>
	);
}
