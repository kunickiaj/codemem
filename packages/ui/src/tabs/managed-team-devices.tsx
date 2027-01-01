import type { ComponentChildren, Ref } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Chip } from "../components/primitives/chip";
import type { Follow } from "../lib/api/admin-work";
import { type DeviceLabel, SpaceAccessError } from "../lib/api/space-access";
import {
	commitTeamAccess,
	loadManagedTeam,
	loadManagedTeamCopy,
	type ManagedDevice,
	type ManagedTeam,
	previewTeamAccess,
	type TeamAccessPreview,
	type TeamAccessSaved,
	type TeamChoice,
	type TeamOwnEntry,
	type TeamSpaceChange,
} from "../lib/api/team-access";
import type { TeamInvitation } from "../lib/api/team-invitations";
import { formatTimestamp } from "../lib/format";
import { AdminWorkProgress, useAdminWork } from "./admin-work-progress";
import { JoiningPerson, PeoplePicker } from "./managed-team-person";
import { Name, nameWithId } from "./name-with-id";
import { ReturningDevices } from "./returning-devices";
import { TeamEmailInvitations, teamInvitationCalls } from "./team-email-invitations";
import { TeamInvitationApproval } from "./team-invitation-approval";
import { problemText } from "./team-removal-own-entries";

/*
 * Who is in a Team and which of their devices it includes, in a group whose Spaces the
 * coordinator manages. Every change is
 * previewed, with who gets and loses access in each Space, before it can be saved.
 */

export const managedTeamCalls = {
	load: loadManagedTeam,
	loadCopy: loadManagedTeamCopy,
	preview: previewTeamAccess,
	commit: commitTeamAccess,
};

export type ManagedTeamCalls = typeof managedTeamCalls;

interface Review {
	choices: TeamChoice[];
	/** The person that the change adds. */
	addIdentityId?: string;
	preview: TeamAccessPreview;
	/** Own entries to take out, as `spaceId` and `deviceId`. */
	takeOut: ReadonlySet<string>;
	upgraded: boolean;
	/** Set after a save that left direct access: why each entry is still there. */
	left?: LeftEntries;
}

const entryKey = ({ spaceId, deviceId }: { spaceId: string; deviceId: string }) =>
	JSON.stringify([spaceId, deviceId]);

export const messageFor = (cause: unknown) =>
	cause instanceof SpaceAccessError
		? cause.message
		: "Couldn't finish the request. Reload the page to see who has access now.";

const names = (devices: readonly DeviceLabel[]) => devices.map(nameWithId).join(", ");

const SAVED = "Saved. Devices get the change the next time they sync.";
const NOT_CHECKED =
	"Couldn't check for remaining direct access. To check, choose Review direct access on the device.";

type Rest = Review | null | "unread";
type LeftEntries = ReadonlyMap<string, string | null>;

const exclusionsOf = ({ choices }: Review) =>
	choices.filter(({ decision }) => decision === "excluded");

function changeOf({ choices, addIdentityId, preview, takeOut, upgraded }: Review) {
	const rows = preview.ownEntries.filter((entry) => takeOut.has(entryKey(entry)));
	return {
		choices,
		addIdentityId,
		digest: preview.digest,
		takeOut: rows.map(({ spaceId, deviceId }) => ({ spaceId, deviceId })),
		adminDevicesUpgraded: upgraded,
	};
}

/** The direct access that a save left, for the admin to review. Null when none is left. */
function reviewOfRest(
	before: Review,
	preview: TeamAccessPreview,
	{ ownEntriesLeft }: TeamAccessSaved,
): Rest {
	const listed = new Set(preview.ownEntries.map(entryKey));
	// A Space that was archived since isn't read, so nobody knows whether the entry is gone.
	if (ownEntriesLeft.some((entry) => !listed.has(entryKey(entry)))) return "unread";
	const seen = new Map(before.preview.ownEntries.map((entry) => [entryKey(entry), entry]));
	const isKept = (entry: TeamOwnEntry) =>
		seen.has(entryKey(entry)) && !before.takeOut.has(entryKey(entry));
	if (preview.ownEntries.every(isKept))
		return preview.ownEntriesUnread.length > 0 ? "unread" : null;
	/** Selected as before, unless somebody else is now recorded as an owner of the device. */
	const isSelected = (entry: TeamOwnEntry) => {
		const earlier = seen.get(entryKey(entry));
		if (!earlier) return entry.suggested;
		return !isKept(entry) && `${earlier.otherOwners}` === `${entry.otherOwners}`;
	};
	return {
		choices: exclusionsOf(before),
		preview,
		takeOut: new Set(preview.ownEntries.filter(isSelected).map(entryKey)),
		upgraded: false,
		left: new Map(ownEntriesLeft.map((entry) => [entryKey(entry), entry.problem])),
	};
}

/** Reads the direct access again when the save couldn't read or remove all of it. */
async function readRest(
	read: () => Promise<TeamAccessPreview>,
	before: Review,
	saved: TeamAccessSaved,
): Promise<Rest> {
	if (saved.ownEntriesDone && saved.ownEntriesUnread.length === 0) return null;
	const preview = await read().catch(() => null);
	return preview ? reviewOfRest(before, preview, saved) : "unread";
}

/** One request at a time. A slow answer for a dialog that has since closed is dropped. */
function useLatestRequest(onSettled: () => void) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const session = useRef(0);
	const adminWork = useAdminWork();
	const { progress, isWaiting } = adminWork;
	const run = async (work: (isCurrent: () => boolean, follow: Follow) => Promise<void>) => {
		const id = session.current;
		const isCurrent = () => session.current === id;
		setBusy(true);
		setError("");
		try {
			await adminWork.run((follow) => work(isCurrent, follow));
		} catch (cause) {
			if (isCurrent()) setError(messageFor(cause));
		} finally {
			if (isCurrent()) {
				setBusy(false);
				onSettled();
			}
		}
	};
	const stop = () => {
		session.current += 1;
		adminWork.stop();
		setBusy(false);
		setError("");
	};
	return { busy, progress, isWaiting, error, run, stop };
}

/** What the dialog shows in place of the device list. */
function useDialogPanel() {
	const [review, setReview] = useState<Review | null>(null);
	/** Set while the admin chooses a person to add. */
	const [adding, setAdding] = useState(false);
	/** Set while the admin reviews an invited person. */
	const [invitation, setInvitation] = useState<TeamInvitation | null>(null);
	/** Set while that approval has no answer. */
	const [approving, setApproving] = useState(false);
	const invited = { invitation, setInvitation, approving, setApproving };
	return { review, setReview, adding, setAdding, ...invited };
}

/** Reads the Team after a change made outside the review, such as approving an invited person. */
const reread =
	(
		load: () => Promise<ManagedTeam>,
		setTeam: (team: ManagedTeam) => void,
		onChanged?: () => Promise<unknown> | unknown,
	) =>
	async (isCurrent: () => boolean) => {
		const next = await load();
		if (isCurrent()) setTeam(next);
		await onChanged?.();
	};

export function useManagedTeam(
	teamId: string,
	calls: ManagedTeamCalls,
	onChanged?: () => Promise<unknown> | unknown,
) {
	const [team, setTeam] = useState<ManagedTeam | null>(null);
	/** Why this device's copy is still shown, once the coordinator couldn't be asked. */
	const [copyError, setCopyError] = useState("");
	const panel = useDialogPanel();
	const { review, setReview, setAdding, setInvitation, setApproving } = panel;
	const [saving, setSaving] = useState(false);
	const [status, setStatus] = useState("");
	const { run, stop, ...request } = useLatestRequest(() => setSaving(false));
	const propose = (choices: TeamChoice[], addIdentityId?: string) =>
		run(async (isCurrent, follow) => {
			setStatus("");
			const preview = await calls.preview(teamId, choices, addIdentityId, follow);
			if (!isCurrent()) return;
			const suggested = preview.ownEntries.filter((entry) => entry.suggested).map(entryKey);
			const takeOut = new Set(suggested);
			setReview({ choices, addIdentityId, preview, takeOut, upgraded: false });
			setAdding(false);
		});
	const showSaved = async (rest: Rest, isCurrent: () => boolean, follow: Follow) => {
		const notChecked = rest === "unread" ? new SpaceAccessError(NOT_CHECKED) : null;
		if (!rest) setStatus(SAVED);
		if (rest !== "unread") setReview(rest);
		const reloaded = await calls.load(teamId, follow).catch((cause) => {
			throw notChecked ?? cause;
		});
		if (isCurrent()) setTeam(reloaded);
		await onChanged?.();
		if (notChecked) throw notChecked;
	};
	const save = () =>
		run(async (isCurrent, follow) => {
			if (!review) return;
			setSaving(true);
			setStatus("");
			// A refused save leaves nothing to approve, so the next try starts with a new preview.
			setReview(null);
			const saved = await calls.commit(teamId, changeOf(review), follow);
			if (!isCurrent()) return;
			if (saved.saved) setStatus(SAVED);
			const read = () => calls.preview(teamId, exclusionsOf(review), undefined, follow);
			const rest = await readRest(read, review, saved);
			if (isCurrent()) await showSaved(rest, isCurrent, follow);
		});
	const reload = () => run(reread(() => calls.load(teamId), setTeam, onChanged));
	const reset = () => {
		stop();
		setTeam(null);
		setCopyError("");
		setReview(null);
		setSaving(false);
		setAdding(false);
		setInvitation(null);
		setApproving(false);
		setStatus("");
	};
	const shown = { teamId, team, setTeam, copyError, setCopyError };
	return { ...panel, ...shown, ...request, saving, status, propose, save, reload, reset };
}

export type ManagedTeamState = ReturnType<typeof useManagedTeam>;

const STATE_LABEL: Record<ManagedDevice["state"], string> = {
	included: "Included",
	excluded: "Excluded",
	not_reviewed: "Not reviewed",
};

const ACTIONS: Record<ManagedDevice["state"], TeamChoice["decision"][]> = {
	// Including it again finds the Spaces that it lost earlier.
	included: ["excluded", "included"],
	// Excluding it again finds the entries of its own that it still has.
	excluded: ["included", "excluded"],
	not_reviewed: ["included", "excluded"],
};

const ACTION_LABEL = { included: "Include", excluded: "Exclude" } as const;

function actionLabel({ state }: ManagedDevice, decision: TeamChoice["decision"]) {
	if (state !== decision) return ACTION_LABEL[decision];
	return decision === "included" ? "Review lost access" : "Review direct access";
}

function DeviceRow({ device, state }: { device: ManagedDevice; state: ManagedTeamState }) {
	const { deviceId, shortId, person, enabled } = device;
	return (
		<li className="recipient-policy-team-device">
			<div className="recipient-policy-team-device-summary">
				<div className="recipient-policy-team-device-name">
					<strong>
						<Name name={device.name} />
					</strong>
					<span className="small">
						{person} · <code>{shortId}</code>
						{enabled ? "" : " · turned off"}
					</span>
				</div>
				<Chip tone={device.state === "included" ? "badge-online" : "badge-offline"} variant="badge">
					{STATE_LABEL[device.state]}
				</Chip>
				<div className="team-access-actions">
					{ACTIONS[device.state].map((decision) => (
						<button
							aria-label={`${actionLabel(device, decision)} ${nameWithId(device)}`}
							className="settings-button recipient-policy-sharing-target recipient-policy-sharing-target-24"
							disabled={state.busy}
							key={decision}
							onClick={() => void state.propose([{ deviceId, decision }])}
							type="button"
						>
							{actionLabel(device, decision)}
						</button>
					))}
				</div>
			</div>
		</li>
	);
}

function Devices({ label, devices }: { label: string; devices: readonly DeviceLabel[] }) {
	if (devices.length === 0) return null;
	return (
		<p>
			<strong>{label}</strong> {names(devices)}
		</p>
	);
}

function SpaceChange({ space }: { space: TeamSpaceChange }) {
	const changes = [space.gains, space.returning, space.loses].some((list) => list.length > 0);
	return (
		<section>
			<h4>{space.name}</h4>
			{changes ? null : <p>No access changes.</p>}
			<Devices devices={space.gains} label="Gets access:" />
			<ReturningDevices devices={space.returning} />
			<Devices devices={space.loses} label="Loses access:" />
			<Devices
				devices={space.staysRemoved}
				label="Lost access earlier, and still without access:"
			/>
			<Devices devices={space.refusedHere} label="This device refuses to give access to:" />
			{space.projects && space.projects.length > 0 ? (
				<p className="space-access-project">Projects in this Space: {space.projects.join(", ")}</p>
			) : null}
		</section>
	);
}

interface ReviewProps {
	review: Review;
	state: ManagedTeamState;
}

/** Removing an own entry doesn't always end access: a person or a Team can still give it. */
const ACCESS_WITHOUT = {
	loses: "If removed, this device loses access.",
	keeps:
		"If removed, this device keeps access through a person or Team that the Space is shared with.",
	depends:
		"If removed, this device keeps access only if a person or another Team that the Space is shared with includes it.",
} as const;

function OwnEntry({ entry, review, state }: ReviewProps & { entry: TeamOwnEntry }) {
	const key = entryKey(entry);
	const toggle = () => {
		const takeOut = new Set(review.takeOut);
		if (!takeOut.delete(key)) takeOut.add(key);
		state.setReview({ ...review, takeOut });
	};
	const projects = entry.projects?.join(", ");
	const problem = review.left?.get(key);
	return (
		<div>
			<label className="space-access-device">
				<input checked={review.takeOut.has(key)} onChange={toggle} type="checkbox" />
				<span>
					{review.preview.changesTeam ? "Also remove" : "Remove"} {names([entry.device])}'s direct
					access to {entry.spaceName}
					{projects ? ` (${projects})` : ""}
				</span>
			</label>
			{problem === undefined ? null : (
				<p role="note">
					{problem ? `Not removed: ${problemText(problem)}.` : "Couldn't confirm the removal."}
				</p>
			)}
			<p className="small">{ACCESS_WITHOUT[entry.access]}</p>
			{entry.otherOwners.length > 0 ? (
				<p className="small">Also recorded as a device of {entry.otherOwners.join(", ")}.</p>
			) : null}
			{review.takeOut.has(key) && entry.alsoGains.length > 0 ? (
				<p>
					<strong>Removing it also gives access to</strong> {names(entry.alsoGains)}.
				</p>
			) : null}
			{review.takeOut.has(key) && entry.alsoLoses.length > 0 ? (
				<p>
					<strong>Removing it also ends access for</strong> {names(entry.alsoLoses)}.
				</p>
			) : null}
		</div>
	);
}

function OwnEntries({ review, state }: ReviewProps) {
	const { ownEntries, ownEntriesUnread } = review.preview;
	return (
		<>
			{ownEntries.length > 0 ? (
				<fieldset>
					<legend>Direct access</legend>
					<p className="small">Direct access doesn't depend on a Team.</p>
					{ownEntries.map((entry) => (
						<OwnEntry entry={entry} key={entryKey(entry)} review={review} state={state} />
					))}
				</fieldset>
			) : null}
			{ownEntriesUnread.length > 0 ? (
				<p role="note">
					Can't check direct access for {names(ownEntriesUnread)} until this change is saved. You
					can review it after saving.
				</p>
			) : null}
		</>
	);
}

/** Why nothing can be saved, and how to go on. */
function Blocked({ review, state }: ReviewProps) {
	const { missingReviews, refusedHere } = review.preview;
	const chosen = new Set(review.choices.map((choice) => choice.deviceId));
	const waiting = [...new Set(missingReviews.map(({ deviceId }) => deviceId))].filter(
		(deviceId) => !chosen.has(deviceId),
	);
	const includeToo = () =>
		void state.propose(
			[
				...review.choices,
				...waiting.map((deviceId) => ({ deviceId, decision: "included" as const })),
			],
			review.addIdentityId,
		);
	return (
		<div role="alert">
			{missingReviews.map(({ deviceId, device, space }) => (
				<p key={`${deviceId} ${space}`}>
					{names([device])} would lose access to {space} only because the Team hasn't reviewed it.
					Include it, or first remove it from the Space.
				</p>
			))}
			{waiting.length > 0 ? (
				<button
					className="settings-button"
					disabled={state.busy}
					onClick={includeToo}
					type="button"
				>
					Include these devices and review again
				</button>
			) : null}
			{refusedHere.length > 0 ? (
				<p>This device refuses to give {names(refusedHere)} access, so nothing can be saved.</p>
			) : null}
		</div>
	);
}

function choiceSummary({ choices, preview }: Review, team: ManagedTeam): string {
	if (preview.person) return `Add ${preview.person.name} to the Team`;
	return choices
		.map(({ deviceId, decision }) => {
			const device = team.devices.find((row) => row.deviceId === deviceId);
			const label = device ? names([device]) : deviceId;
			return `${ACTION_LABEL[decision]} ${label}`;
		})
		.join(". ");
}

function saveLabel(review: Review): string {
	if (review.preview.person) return "Add to Team";
	return review.takeOut.size > 0 ? "Save and remove direct access" : "Save";
}

export function ReviewPanel({
	review,
	state,
	team,
	saveText = saveLabel(review),
}: ReviewProps & { team: ManagedTeam; saveText?: string }) {
	const { addIdentityId, left, preview, upgraded } = review;
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		if (addIdentityId || left) heading.current?.focus();
	}, [addIdentityId, left]);
	const blocked = preview.missingReviews.length > 0 || preview.refusedHere.length > 0;
	const unconfirmed = preview.needsUpgradeConfirmation && !upgraded;
	// Only entries of its own are left, and none is selected.
	const noneChosen =
		!preview.changesTeam && preview.ownEntries.length > 0 && review.takeOut.size === 0;
	return (
		<div className="team-access-review">
			<h3 ref={heading} tabIndex={-1}>
				{left && !preview.changesTeam ? "Remaining direct access" : choiceSummary(review, team)}
			</h3>
			{preview.nothingToSave ? <p>No changes.</p> : null}
			{preview.person ? (
				<JoiningPerson
					addIdentityId={review.addIdentityId ?? ""}
					choices={review.choices}
					person={preview.person}
					state={state}
					takesReviewedOnly={team.takesReviewedOnly}
				/>
			) : null}
			{preview.spaces.map((space) => (
				<SpaceChange key={space.spaceId} space={space} />
			))}
			{preview.spaces.length === 0 && preview.changesTeam ? <p>No access changes.</p> : null}
			{preview.onThisDevice.map(({ device, space, now }) => (
				<p key={`${device.shortId} ${space}`}>
					This device {now === "shared" ? "starts" : "stops"} sharing {space} with {names([device])}
					.
				</p>
			))}
			<OwnEntries review={review} state={state} />
			{preview.checkedHere ? null : (
				<p>This device has no sharing records to check this change against.</p>
			)}
			{preview.warnings.map((warning) => (
				<p key={warning}>{warning}</p>
			))}
			{blocked ? <Blocked review={review} state={state} /> : null}
			{preview.needsUpgradeConfirmation ? (
				<label className="space-access-device">
					<input
						checked={upgraded}
						onChange={() => state.setReview({ ...review, upgraded: !upgraded })}
						type="checkbox"
					/>
					<span>Every admin device runs codemem 0.55 or newer.</span>
				</label>
			) : null}
			<div className="recipient-policy-team-device-confirm">
				<button
					className="settings-button"
					disabled={state.busy}
					onClick={() => state.setReview(null)}
					type="button"
				>
					Back
				</button>
				<button
					aria-busy={state.busy ? "true" : "false"}
					className="settings-button sync-dialog-confirm"
					disabled={state.busy || blocked || unconfirmed || noneChosen || preview.nothingToSave}
					onClick={() => void state.save()}
					type="button"
				>
					{saveText}
				</button>
			</div>
		</div>
	);
}

function DeviceList({
	team,
	state,
	addPeople,
}: {
	team: ManagedTeam;
	state: ManagedTeamState;
	addPeople: Ref<HTMLButtonElement>;
}) {
	return (
		<>
			<div className="recipient-policy-team-device-confirm">
				<button
					className="settings-button"
					disabled={state.busy}
					onClick={() => state.setAdding(true)}
					ref={addPeople}
					type="button"
				>
					Add people
				</button>
			</div>
			{team.devices.length === 0 ? <p>The Team's people have no enrolled devices.</p> : null}
			<ul className="recipient-policy-team-devices">
				{team.devices.map((device) => (
					<DeviceRow device={device} key={device.deviceId} state={state} />
				))}
			</ul>
			<Devices devices={team.withoutOwner} label="Sign-in required before a Team can include:" />
			{team.readAt ? null : (
				<TeamEmailInvitations
					key={state.teamId}
					onReview={state.setInvitation}
					teamId={state.teamId}
				/>
			)}
		</>
	);
}

function BodyPanel({
	team,
	state,
	onInvite,
}: {
	team: ManagedTeam;
	state: ManagedTeamState;
	onInvite?: () => void;
}): ComponentChildren {
	const addPeople = useRef<HTMLButtonElement>(null);
	if (state.review) return <ReviewPanel review={state.review} state={state} team={team} />;
	if (state.invitation)
		return (
			<TeamInvitationApproval
				calls={teamInvitationCalls}
				item={state.invitation}
				onAdded={state.reload}
				onBack={() => state.setInvitation(null)}
				onSaving={state.setApproving}
				teamId={state.teamId}
			/>
		);
	if (state.adding) {
		const back = () => {
			state.setAdding(false);
			setTimeout(() => addPeople.current?.focus(), 0);
		};
		return <PeoplePicker onBack={back} onInvite={onInvite} people={team.people} state={state} />;
	}
	return <DeviceList addPeople={addPeople} state={state} team={team} />;
}

/** This device's copy stays on screen when the coordinator can't be asked. */
function CopyNotice({
	team,
	error,
	onRetry,
}: {
	team: ManagedTeam;
	error: string;
	onRetry?: () => void;
}) {
	return (
		<div role="alert">
			<p className="recipient-policy-team-devices-message">{error}</p>
			<p>
				Last updated {formatTimestamp(team.readAt)}. You can't change this Team until the
				coordinator can be reached.
			</p>
			<button className="settings-button" onClick={onRetry} type="button">
				Try again
			</button>
		</div>
	);
}

export function ManagedTeamBody({
	state,
	team,
	onInvite,
	onRetry,
}: {
	state: ManagedTeamState;
	team: ManagedTeam;
	onInvite?: () => void;
	onRetry?: () => void;
}) {
	const isCopy = team.readAt !== undefined;
	const checking = state.busy || (isCopy && !state.copyError);
	const saved = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		if (!state.busy && state.status) saved.current?.focus();
	}, [state.busy, state.status]);
	return (
		<div className="modal-body">
			<p className="small" id="recipient-policy-team-devices-description">
				{team.takesReviewedOnly
					? "Only included devices get this Team's access."
					: "Every member device gets this Team's access unless you exclude it."}
			</p>
			{state.error ? (
				<p className="recipient-policy-team-devices-message" role="alert">
					{state.error}
				</p>
			) : null}
			{state.status ? (
				<p
					className="recipient-policy-team-devices-message"
					ref={saved}
					role="status"
					tabIndex={-1}
				>
					{state.status}
				</p>
			) : null}
			{state.copyError ? (
				<CopyNotice error={state.copyError} onRetry={onRetry} team={team} />
			) : null}
			{checking ? (
				<p aria-live="polite" role="status">
					Checking with the coordinator…
				</p>
			) : null}
			<AdminWorkProgress progress={state.progress} />
			<BodyPanel onInvite={onInvite} state={{ ...state, busy: state.busy || isCopy }} team={team} />
		</div>
	);
}
