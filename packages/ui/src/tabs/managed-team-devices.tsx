import type { ComponentChildren } from "preact";
import { useRef, useState } from "preact/hooks";
import { Chip } from "../components/primitives/chip";
import { type DeviceLabel, SpaceAccessError } from "../lib/api/space-access";
import {
	commitTeamAccess,
	loadManagedTeam,
	type ManagedDevice,
	type ManagedTeam,
	previewTeamAccess,
	type TeamAccessPreview,
	type TeamAccessSaved,
	type TeamChoice,
	type TeamOwnEntry,
	type TeamSpaceChange,
} from "../lib/api/team-access";
import { JoiningPerson, PeoplePicker } from "./managed-team-person";

/*
 * Who is in a Team and which of their devices it includes, in a group whose Spaces the
 * coordinator manages. Every change is
 * previewed, with who gets and loses access in each Space, before it can be saved.
 */

export const managedTeamCalls = {
	load: loadManagedTeam,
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
}

const entryKey = ({ spaceId, deviceId }: { spaceId: string; deviceId: string }) =>
	JSON.stringify([spaceId, deviceId]);

const messageFor = (cause: unknown) =>
	cause instanceof SpaceAccessError
		? cause.message
		: "Couldn't finish the request. Reload the page to see who has access now.";

const names = (devices: readonly DeviceLabel[]) =>
	devices.map(({ name, shortId }) => `${name} (${shortId})`).join(", ");

const unfinished = ({ ownEntriesNeedReview }: TeamAccessSaved) =>
	ownEntriesNeedReview
		? "Some direct access wasn't removed, because a device that its Team hasn't reviewed would lose access. Include that device in its Team, then choose Review direct access."
		: "Couldn't confirm that all direct access was removed. Choose Review direct access on the device to finish.";

function savedMessage(saved: TeamAccessSaved): string {
	const { ownEntriesDone, ownEntriesUnread, unrecorded, unrecordedPerson } = saved;
	const open: string[] = [];
	if (unrecordedPerson)
		open.push(
			`Couldn't update this device's Team list for ${unrecordedPerson}. Open Add person and choose Update this device.`,
		);
	if (!ownEntriesDone) open.push(unfinished(saved));
	if (ownEntriesUnread.length > 0)
		open.push(
			`${names(ownEntriesUnread)} may still have direct access. Choose Review direct access to remove it.`,
		);
	if (unrecorded.length > 0)
		open.push(
			`Couldn't update this device's Team list for ${names(unrecorded)}. Make the same change again.`,
		);
	const done = saved.onlyThisDevice
		? "Updated this device's Team list."
		: "Saved. Devices get the change the next time they sync.";
	return [done, ...open].join(" ");
}

/** One request at a time. A slow answer for a dialog that has since closed is dropped. */
function useLatestRequest(onSettled: () => void) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const session = useRef(0);
	const run = async (work: (isCurrent: () => boolean) => Promise<void>) => {
		const id = session.current;
		const isCurrent = () => session.current === id;
		setBusy(true);
		setError("");
		try {
			await work(isCurrent);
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
		setBusy(false);
		setError("");
	};
	return { busy, error, run, stop };
}

/** What the dialog shows in place of the device list. */
function useDialogPanel() {
	const [review, setReview] = useState<Review | null>(null);
	/** Set while the admin chooses a person to add. */
	const [adding, setAdding] = useState(false);
	return { review, setReview, adding, setAdding };
}

export function useManagedTeam(
	teamId: string,
	calls: ManagedTeamCalls,
	onChanged?: () => Promise<unknown> | unknown,
) {
	const [team, setTeam] = useState<ManagedTeam | null>(null);
	const panel = useDialogPanel();
	const { review, setReview, setAdding } = panel;
	const [saving, setSaving] = useState(false);
	const [status, setStatus] = useState("");
	const { busy, error, run, stop } = useLatestRequest(() => setSaving(false));
	const propose = (choices: TeamChoice[], addIdentityId?: string) =>
		run(async (isCurrent) => {
			setStatus("");
			const preview = await calls.preview(teamId, choices, addIdentityId);
			if (!isCurrent()) return;
			const suggested = preview.ownEntries.filter((entry) => entry.suggested).map(entryKey);
			const takeOut = new Set(suggested);
			setReview({ choices, addIdentityId, preview, takeOut, upgraded: false });
			setAdding(false);
		});
	const save = () =>
		run(async (isCurrent) => {
			if (!review) return;
			setSaving(true);
			const { choices, addIdentityId, preview, takeOut, upgraded } = review;
			const rows = preview.ownEntries.filter((entry) => takeOut.has(entryKey(entry)));
			// A refused save leaves nothing to approve, so the next try starts with a new preview.
			setReview(null);
			const saved = await calls.commit(teamId, {
				choices,
				addIdentityId,
				digest: preview.digest,
				takeOut: rows.map(({ spaceId, deviceId }) => ({ spaceId, deviceId })),
				adminDevicesUpgraded: upgraded,
			});
			if (!isCurrent()) return;
			setStatus(savedMessage(saved));
			const reloaded = await calls.load(teamId);
			if (isCurrent()) setTeam(reloaded);
			await onChanged?.();
		});
	const reset = () => {
		stop();
		setTeam(null);
		setReview(null);
		setSaving(false);
		setAdding(false);
		setStatus("");
	};
	return { ...panel, team, setTeam, busy, saving, error, status, propose, save, reset };
}

export type ManagedTeamState = ReturnType<typeof useManagedTeam>;

const STATE_LABEL: Record<ManagedDevice["state"], string> = {
	included: "Included",
	excluded: "Excluded",
	not_reviewed: "Not reviewed",
};

const ACTIONS: Record<ManagedDevice["state"], TeamChoice["decision"][]> = {
	included: ["excluded"],
	// Excluding it again finds the entries of its own that it still has.
	excluded: ["included", "excluded"],
	not_reviewed: ["included", "excluded"],
};

const ACTION_LABEL = { included: "Include", excluded: "Exclude" } as const;

/** An inclusion that this device doesn't have yet can be saved again, which keeps the access. */
const actionsFor = ({ state, recordedHere }: ManagedDevice): TeamChoice["decision"][] =>
	state === "included" && !recordedHere ? ["included", ...ACTIONS[state]] : ACTIONS[state];

function actionLabel({ state }: ManagedDevice, decision: TeamChoice["decision"]) {
	if (state !== decision) return ACTION_LABEL[decision];
	return decision === "included" ? "Update this device" : "Review direct access";
}

function DeviceRow({ device, state }: { device: ManagedDevice; state: ManagedTeamState }) {
	const { deviceId, name, shortId, person, enabled } = device;
	return (
		<li className="recipient-policy-team-device">
			<div className="recipient-policy-team-device-summary">
				<div className="recipient-policy-team-device-name">
					<strong>{name}</strong>
					<span className="small">
						{person} · <code>{shortId}</code>
						{enabled ? "" : " · turned off"}
					</span>
					{device.state === "included" && !device.recordedHere ? (
						<span className="small">Out of date on this device</span>
					) : null}
				</div>
				<Chip tone={device.state === "included" ? "badge-online" : "badge-offline"} variant="badge">
					{STATE_LABEL[device.state]}
				</Chip>
				<div className="team-access-actions">
					{actionsFor(device).map((decision) => (
						<button
							aria-label={`${actionLabel(device, decision)} ${name} (${shortId})`}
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
	const changes = [space.gains, space.loses, space.losesForNow].some((list) => list.length > 0);
	return (
		<section>
			<h4>{space.name}</h4>
			{changes ? null : <p>No access changes.</p>}
			<Devices devices={space.gains} label="Gets access:" />
			<Devices devices={space.loses} label="Loses access for good:" />
			<Devices devices={space.losesForNow} label="Loses access. An admin can give it back:" />
			<Devices devices={space.staysRemoved} label="Stays removed from this Space:" />
			<Devices devices={space.refusedHere} label="This device refuses:" />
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
	return (
		<div>
			<label className="space-access-device">
				<input checked={review.takeOut.has(key)} onChange={toggle} type="checkbox" />
				<span>
					Also remove {names([entry.device])}'s direct access to {entry.spaceName}
					{projects ? ` (${projects})` : ""}
				</span>
			</label>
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
			{review.takeOut.has(key) && entry.endsForGood.length > 0 ? (
				<p className="small">
					An admin can no longer give back access that {names(entry.endsForGood)} lost.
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
					<p className="small">Direct access doesn't depend on a Team. Removing it is permanent.</p>
					{ownEntries.map((entry) => (
						<OwnEntry entry={entry} key={entryKey(entry)} review={review} state={state} />
					))}
				</fieldset>
			) : null}
			{ownEntriesUnread.length > 0 ? (
				<p role="note">
					Can't check direct access for {names(ownEntriesUnread)} yet. Save, then exclude the device
					again to remove its direct access.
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
	if (preview.onlyThisDevice) return "Update this device";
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
	if (review.preview.onlyThisDevice) return "Update this device";
	if (review.preview.person) return "Add to Team";
	return review.takeOut.size > 0 ? "Save and remove direct access" : "Save";
}

/** Says what an update of this device copies. */
function UpdateNote({ review, team }: { review: Review; team: ManagedTeam }) {
	const { onlyThisDevice, person } = review.preview;
	if (!onlyThisDevice) return null;
	const deviceIds = review.choices.map((choice) => choice.deviceId);
	const devices = names(team.devices.filter((device) => deviceIds.includes(device.deviceId)));
	const what = person
		? `${person.name}'s membership in this Team`
		: `this Team's choice for ${devices}`;
	return (
		<p>
			This copies {what} from the coordinator to this device. Nothing changes on the coordinator or
			on other devices.
		</p>
	);
}

/** An update that starts or stops sharing here says so itself. */
const showsNoChange = ({
	spaces,
	nothingToSave,
	onlyThisDevice,
	onThisDevice,
}: TeamAccessPreview) =>
	spaces.length === 0 && !nothingToSave && !(onlyThisDevice && onThisDevice.length > 0);

function ReviewPanel({ review, state, team }: ReviewProps & { team: ManagedTeam }) {
	const { preview, upgraded } = review;
	const blocked = preview.missingReviews.length > 0 || preview.refusedHere.length > 0;
	const unconfirmed = preview.needsUpgradeConfirmation && !upgraded;
	// Only entries of its own are left, and none is selected.
	const noneChosen =
		!preview.changesTeam && preview.ownEntries.length > 0 && review.takeOut.size === 0;
	return (
		<div className="team-access-review">
			<h3>{choiceSummary(review, team)}</h3>
			{preview.nothingToSave ? <p>No changes.</p> : null}
			<UpdateNote review={review} team={team} />
			{preview.person ? (
				<JoiningPerson
					addIdentityId={review.addIdentityId ?? ""}
					choices={review.choices}
					person={preview.person}
					isJoined={preview.onlyThisDevice}
					state={state}
					takesReviewedOnly={team.takesReviewedOnly}
				/>
			) : null}
			{preview.spaces.map((space) => (
				<SpaceChange key={space.spaceId} space={space} />
			))}
			{showsNoChange(preview) ? <p>No access changes.</p> : null}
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
					{saveLabel(review)}
				</button>
			</div>
		</div>
	);
}

function DeviceList({ team, state }: { team: ManagedTeam; state: ManagedTeamState }) {
	return (
		<>
			<div className="recipient-policy-team-device-confirm">
				<button
					className="settings-button"
					disabled={state.busy}
					onClick={() => state.setAdding(true)}
					type="button"
				>
					Add person
				</button>
			</div>
			{team.devices.length === 0 ? <p>The Team's people have no enrolled devices.</p> : null}
			<ul className="recipient-policy-team-devices">
				{team.devices.map((device) => (
					<DeviceRow device={device} key={device.deviceId} state={state} />
				))}
			</ul>
			<Devices devices={team.withoutOwner} label="Sign-in required before a Team can include:" />
		</>
	);
}

function body(team: ManagedTeam, state: ManagedTeamState): ComponentChildren {
	if (state.review) return <ReviewPanel review={state.review} state={state} team={team} />;
	if (state.adding) return <PeoplePicker people={team.people} state={state} />;
	return <DeviceList state={state} team={team} />;
}

export function ManagedTeamBody({ state, team }: { state: ManagedTeamState; team: ManagedTeam }) {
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
				<p className="recipient-policy-team-devices-message" role="status">
					{state.status}
				</p>
			) : null}
			{state.busy ? (
				<p aria-live="polite" role="status">
					Checking with the coordinator…
				</p>
			) : null}
			{body(team, state)}
		</div>
	);
}
