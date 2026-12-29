import type { ComponentChildren } from "preact";
import { useEffect, useId, useMemo, useState } from "preact/hooks";
import { DialogCloseButton } from "../components/primitives/dialog-close-button";
import { RadixDialog } from "../components/primitives/radix-dialog";
import {
	type AddedTeam,
	commitSpaceAccess,
	type DeviceLabel,
	loadSpaceAccess,
	type ManagedSpace,
	previewSpaceAccess,
	type SpaceAccess,
	type SpaceAccessCommit,
	type SpaceAccessEdit,
	SpaceAccessError,
	type SpaceAccessPreview,
} from "../lib/api/space-access";

interface Choices {
	space: SpaceAccess;
	selected: ReadonlySet<string>;
	/** Devices to take out that have an outdated entry, or none and need a review. */
	removed: ReadonlySet<string>;
	/** Devices that a review named because their Team hasn't reviewed them. */
	unreviewed: ReadonlySet<string>;
	teamIds: ReadonlySet<string>;
	identityIds: ReadonlySet<string>;
}

type Step =
	| { name: "loading" }
	| ({ name: "choose" } & Choices)
	| ({ name: "review"; preview: SpaceAccessPreview } & Choices)
	| { name: "saved" }
	| { name: "failed"; message: string; projects?: readonly string[] };

type Device = SpaceAccess["devices"][number];
type Choose = Extract<Step, { name: "choose" }>;
type Review = Extract<Step, { name: "review" }>;

const messageFor = (error: unknown) =>
	error instanceof SpaceAccessError
		? error.message
		: "Couldn't finish the request. Reload the page to see who has access now.";

/** The calls behind the steps. It has to keep its identity, or the steps start again. */
export interface AccessCalls {
	load(signal: AbortSignal): Promise<SpaceAccess>;
	preview(edit: SpaceAccessEdit): Promise<SpaceAccessPreview>;
	commit(change: SpaceAccessCommit): Promise<void>;
}

const failed = (error: unknown): Step => ({
	name: "failed",
	message: messageFor(error),
	projects: error instanceof SpaceAccessError ? error.projects : undefined,
});

const idsOf = <T extends { selected: boolean }>(items: readonly T[], id: (item: T) => string) =>
	new Set(items.filter((item) => item.selected).map(id));

/** The choices as the Space has them now. */
const firstChoice = (space: SpaceAccess): Choose => ({
	name: "choose",
	space,
	selected: idsOf(space.devices, (device) => device.deviceId),
	removed: new Set(),
	unreviewed: new Set(),
	teamIds: idsOf(space.teams, (team) => team.teamId),
	identityIds: idsOf(space.people, (person) => person.identityId),
});

export function useSpaceAccess(calls: AccessCalls, onSaved: () => void) {
	const [step, setStep] = useState<Step>({ name: "loading" });
	const [busy, setBusy] = useState(false);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		const read = new AbortController();
		setStep({ name: "loading" });
		void calls.load(read.signal).then(
			(space) => {
				if (read.signal.aborted) return;
				setStep(firstChoice(space));
			},
			(error) => {
				if (!read.signal.aborted) setStep(failed(error));
			},
		);
		return () => read.abort();
	}, [calls, attempt]);

	const run = async (work: () => Promise<Step>) => {
		setBusy(true);
		try {
			setStep(await work());
		} catch (error) {
			setStep(failed(error));
		} finally {
			setBusy(false);
		}
	};
	const editOf = ({ space, selected, removed, ...chosen }: Choose | Review) => ({
		revision: space.revision,
		inventory: space.inventory,
		deviceIds: [...selected],
		removeOldEntries: [...removed].filter((deviceId) => !selected.has(deviceId)),
		teamIds: [...chosen.teamIds],
		identityIds: [...chosen.identityIds],
	});
	return {
		step,
		setStep,
		busy,
		reload: () => setAttempt((previous) => previous + 1),
		review: (choose: Choose) =>
			run(async () => {
				const preview = await calls.preview(editOf(choose));
				return { ...choose, name: "review", preview };
			}),
		save: (review: Review, adminDevicesUpgraded: boolean) =>
			run(async () => {
				const { digest, projectsDigest } = review.preview;
				const reviewed = { digest, projectsDigest, adminDevicesUpgraded };
				await calls.commit({ ...editOf(review), ...reviewed });
				onSaved();
				return { name: "saved" };
			}),
	};
}

type Flow = ReturnType<typeof useSpaceAccess>;

function toggled(ids: ReadonlySet<string>, id: string): Set<string> {
	const next = new Set(ids);
	if (!next.delete(id)) next.add(id);
	return next;
}

function Label({ device }: { device: DeviceLabel }) {
	// The ID is an element of its own, which a name can't imitate.
	return (
		<>
			<span>{device.name}</span>
			<code className="small">{device.shortId}</code>
		</>
	);
}

/** Its entry is for a key or an ownership record that it no longer has. */
const isOutdated = ({ keyChanged, ownershipChanged }: Device) => keyChanged || ownershipChanged;

/** The next change would end its access, or the one that was just reviewed. */
const isUnreviewed = ({ unreviewed }: Choose, { needsReview, deviceId }: Device) =>
	needsReview || unreviewed.has(deviceId);

/** With another Team or person, a device that only the last review named may keep its access. */
function withSubjects(step: Choose, chosen: Partial<Pick<Choose, "teamIds" | "identityIds">>) {
	const canStay = new Set(
		step.space.devices
			.filter((device) => device.needsReview || isOutdated(device))
			.map(({ deviceId }) => deviceId),
	);
	const removed = new Set([...step.removed].filter((id) => canStay.has(id)));
	return { ...step, ...chosen, removed, unreviewed: new Set<string>() };
}

/** Back to the choices, where the devices that the review named can be taken out. */
const backToChoices = ({ preview, ...step }: Review): Choose => ({
	...step,
	name: "choose",
	unreviewed: new Set([
		...step.unreviewed,
		...preview.needsReview.map((device) => device.deviceId),
	]),
});

function DeviceChoice({ step, flow, device }: { step: Choose; flow: Flow; device: Device }) {
	const selected = step.selected.has(device.deviceId);
	const { deviceId } = device;
	const unreviewed = isUnreviewed(step, device);
	const canTakeOut = unreviewed && device.hasAccess && !device.selected;
	return (
		<div>
			<label className="space-access-device">
				<input
					checked={selected}
					onChange={() => flow.setStep({ ...step, selected: toggled(step.selected, deviceId) })}
					type="checkbox"
				/>
				<Label device={device} />
				{device.thisDevice ? <span className="small">This device</span> : null}
				{device.hasAccess ? <span className="small">Has access</span> : null}
				{device.enabled ? null : <span className="small">Turned off</span>}
			</label>
			<div className="space-access-more">
				{device.keyChanged ? (
					<p className="small">Key changed. Select the device to give the new key access.</p>
				) : null}
				{device.ownershipChanged ? (
					<p className="small">Ownership record changed. Select the device to renew its access.</p>
				) : null}
				{unreviewed ? (
					<p className="small">
						Nobody has reviewed this device in its Team. Before you change this Space, include the
						device in the Team or take it out here.
					</p>
				) : null}
				{!selected && (isOutdated(device) || canTakeOut) ? (
					<label className="space-access-device">
						<input
							checked={step.removed.has(deviceId)}
							onChange={() => flow.setStep({ ...step, removed: toggled(step.removed, deviceId) })}
							type="checkbox"
						/>
						<span>{isOutdated(device) ? "Remove the old entry" : "Take this device out"}</span>
					</label>
				) : null}
			</div>
		</div>
	);
}

interface SubjectProps {
	legend: string;
	note?: string;
	busy: boolean;
	subjects: ReadonlyArray<DeviceLabel & { id: string }>;
	chosen: ReadonlySet<string>;
	onToggle: (id: string) => void;
}

/** The Teams or the people that the Space can be shared with. */
function SubjectChoices({ legend, note, busy, subjects, chosen, onToggle }: SubjectProps) {
	if (subjects.length === 0) return null;
	return (
		<fieldset disabled={busy}>
			<legend>{legend}</legend>
			{note ? <p className="small">{note}</p> : null}
			{subjects.map((subject) => (
				<label className="space-access-device" key={subject.id}>
					<input
						checked={chosen.has(subject.id)}
						onChange={() => onToggle(subject.id)}
						type="checkbox"
					/>
					<Label device={subject} />
				</label>
			))}
		</fieldset>
	);
}

function ChooseDevices({ step, flow }: { step: Choose; flow: Flow }) {
	const { teams, people } = step.space;
	const undecided = step.space.devices.some(
		(device) =>
			isOutdated(device) &&
			!step.selected.has(device.deviceId) &&
			!step.removed.has(device.deviceId),
	);
	return (
		<>
			<SubjectChoices
				busy={flow.busy}
				chosen={step.teamIds}
				legend="Teams"
				onToggle={(id) => flow.setStep(withSubjects(step, { teamIds: toggled(step.teamIds, id) }))}
				subjects={teams.map((team) => ({ ...team, id: team.teamId }))}
			/>
			<SubjectChoices
				busy={flow.busy}
				chosen={step.identityIds}
				legend="People"
				note="A person's new device waits until you review and save this Space again."
				onToggle={(id) =>
					flow.setStep(withSubjects(step, { identityIds: toggled(step.identityIds, id) }))
				}
				subjects={people.map((person) => ({ ...person, id: person.identityId }))}
			/>
			<fieldset disabled={flow.busy}>
				<legend>Devices</legend>
				{teams.length + people.length > 0 ? (
					<p className="small">
						A selected device keeps access when its owner leaves a Team. A device with access only
						through a Team or a person isn't selected. Saving a new Team or person clears the
						devices it covers that were selected before. To keep one selected, select it again
						afterward.
					</p>
				) : null}
				{step.space.devices.map((device) => (
					<DeviceChoice device={device} flow={flow} key={device.deviceId} step={step} />
				))}
			</fieldset>
			<button
				className="settings-button"
				disabled={flow.busy || undecided}
				onClick={() => void flow.review(step)}
				type="button"
			>
				{flow.busy ? "Reviewing…" : "Review changes"}
			</button>
		</>
	);
}

interface NamesProps {
	title: string;
	/** What the title is about, whose name another one can have too. */
	subject?: DeviceLabel;
	note?: string;
	devices: readonly DeviceLabel[];
}

function Names({ title, subject, note, devices }: NamesProps) {
	if (devices.length === 0) return null;
	return (
		<div>
			{subject ? (
				<div className="space-access-device">
					<strong>{title}</strong>
					<Label device={subject} />
				</div>
			) : (
				<strong>{title}</strong>
			)}
			{note ? <p className="small">{note}</p> : null}
			<ul>
				{devices.map((device) => (
					<li className="space-access-device" key={device.shortId}>
						<Label device={device} />
					</li>
				))}
			</ul>
		</div>
	);
}

/** What can't be seen in a name, or looks like a plain space. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/gu;

const escaped = (character: string) =>
	Array.from(
		{ length: character.length },
		(_, at) => `\\u${character.charCodeAt(at).toString(16).padStart(4, "0")}`,
	).join("");

/** A name in quotes, with escapes, so that two names never read alike for hidden characters. */
const quoted = (name: string) => JSON.stringify(name).replace(UNSEEN, escaped);

export function FiledProjects({ projects }: { projects: readonly string[] | null }) {
	if (projects === null)
		return (
			<p className="small">
				This coordinator is older, so the Projects filed in this Space weren't checked. Update the
				coordinator to check them.
			</p>
		);
	if (projects.length === 0) return <p>No Projects are filed in this Space.</p>;
	return (
		<div>
			<strong>Projects filed in this Space</strong>
			<ul>
				{projects.map((name) => (
					<li key={name}>
						<code className="space-access-project">{quoted(name)}</code>
					</li>
				))}
			</ul>
		</div>
	);
}

function TeamPeople({ team }: { team: AddedTeam }) {
	return (
		<Names
			devices={team.people}
			note={
				team.takesReviewedOnly
					? "A new device of these people gets access once an admin includes it in the Team."
					: "A new device of these people gets access when its owner signs in on it."
			}
			subject={team}
			title="People in the Team"
		/>
	);
}

/** What a new Team or person changes about the devices that are listed on their own. */
function SharingChanges({ preview }: { preview: SpaceAccessPreview }) {
	return (
		<>
			{preview.addedTeams.map((team) => (
				<TeamPeople key={team.shortId} team={team} />
			))}
			<Names
				devices={preview.coveredNow}
				note="These are no longer listed on their own. Their access now comes from the Team or person."
				title="Covered by the new Team or person"
			/>
			<Names
				devices={preview.stillOnTheirOwn}
				note="These keep access when their owner leaves a Team."
				title="Still listed on their own"
			/>
			<Names
				devices={preview.withoutOwnershipRecord}
				note="No Team or person can cover these until their owner signs in on them. They keep their own access."
				title="Devices without an ownership record"
			/>
		</>
	);
}

/** Losing access only for a missing review is never saved. */
function MissingReviews({ devices }: { devices: SpaceAccessPreview["needsReview"] }) {
	if (devices.length === 0) return null;
	return (
		<div role="alert">
			<strong>Not reviewed in their Team</strong>
			<p className="small">
				These would lose access only because nobody has reviewed them. To save, include each one in
				the Team, or go back and take it out.
			</p>
			<ul>
				{devices.map((device) => (
					<li className="space-access-device" key={`${device.shortId} ${device.team.shortId}`}>
						<Label device={device} />
						<span className="small">Team</span>
						<Label device={device.team} />
					</li>
				))}
			</ul>
		</div>
	);
}

/** Without those that only need a review, because nothing is saved while they do. */
const exceptUnreviewed = (
	{ needsReview }: SpaceAccessPreview,
	devices: readonly DeviceLabel[],
): DeviceLabel[] =>
	devices.filter((device) => !needsReview.some(({ shortId }) => shortId === device.shortId));

function ReviewChanges({ step, flow }: { step: Review; flow: Flow }) {
	const { preview } = step;
	const [upgraded, setUpgraded] = useState(false);
	const { gains, needsReview } = preview;
	const loses = exceptUnreviewed(preview, preview.loses);
	const losesForNow = exceptUnreviewed(preview, preview.losesForNow);
	const unchanged = gains.length + preview.loses.length + preview.losesForNow.length === 0;
	const unconfirmed = preview.needsUpgradeConfirmation && !upgraded;
	const refused = preview.refusedHere.length > 0;
	const blocked = refused || needsReview.length > 0;
	return (
		<>
			{unchanged ? <p>No device gains or loses access.</p> : null}
			<Names devices={preview.refusedHere} title="This device refuses to give access to" />
			{refused ? <p className="small">Go back and clear those devices to save.</p> : null}
			<MissingReviews devices={needsReview} />
			<Names devices={preview.gains} title="Gains access" />
			<Names
				devices={loses}
				note="Adding one of these again won't give it access back."
				title="Loses access for good"
			/>
			<Names
				devices={losesForNow}
				note="A Team excluded these or hasn't reviewed them. Adding one again won't give it access back. An admin can change that in the Team and then run codemem coordinator domain give-back, until this Space's access is edited again."
				title="Loses access because of a Team"
			/>
			<Names
				devices={preview.becomesPermanent}
				note="These lost access earlier. After you save, nobody can give it back."
				title="Can't get this Space back after saving"
			/>
			<Names devices={preview.deniedForGood} title="Can't be given access to this Space again" />
			<Names devices={preview.withoutAccess} title="Still won't have access" />
			<Names devices={preview.staysRemoved} title="Removed earlier, and still without access" />
			<SharingChanges preview={preview} />
			<FiledProjects projects={preview.projects} />
			{preview.checkedHere ? null : (
				<p className="small">
					This device has no sharing records, so it can't check these devices against them.
				</p>
			)}
			{preview.warnings.map((warning) => (
				<p className="small" key={warning}>
					{warning}
				</p>
			))}
			{preview.needsUpgradeConfirmation ? (
				<label className="space-access-device">
					<input checked={upgraded} onChange={() => setUpgraded(!upgraded)} type="checkbox" />
					<span>Every admin device has been updated</span>
				</label>
			) : null}
			<div className="peer-actions">
				<button
					className="settings-button"
					disabled={flow.busy}
					onClick={() => flow.setStep(backToChoices(step))}
					type="button"
				>
					Back
				</button>
				<button
					className="settings-button"
					disabled={flow.busy || unconfirmed || blocked}
					onClick={() => void flow.save(step, upgraded)}
					type="button"
				>
					{flow.busy ? "Saving…" : "Save access"}
				</button>
			</div>
		</>
	);
}

export function AccessSteps({ flow }: { flow: Flow }): ComponentChildren {
	const { step } = flow;
	switch (step.name) {
		case "loading":
			return <p role="status">Loading devices…</p>;
		case "choose":
			return <ChooseDevices flow={flow} step={step} />;
		case "review":
			return <ReviewChanges flow={flow} step={step} />;
		case "saved":
			return <p role="status">Access saved.</p>;
		case "failed":
			return (
				<>
					<p role="alert">{step.message}</p>
					{step.projects ? <FiledProjects projects={step.projects} /> : null}
					<button className="settings-button" onClick={flow.reload} type="button">
						Start again
					</button>
				</>
			);
	}
}

export function SpaceAccessDialog({
	target,
	note,
	onClose,
	onSaved,
}: {
	target: ManagedSpace;
	/** Shown above the devices. */
	note?: ComponentChildren;
	onClose: () => void;
	onSaved: () => void;
}) {
	const calls = useMemo<AccessCalls>(
		() => ({
			load: (signal) => loadSpaceAccess(target, signal),
			preview: (edit) => previewSpaceAccess(target, edit),
			commit: (change) => commitSpaceAccess(target, change),
		}),
		[target],
	);
	const flow = useSpaceAccess(calls, onSaved);
	const titleId = useId();
	const close = () => {
		// A save in progress is waited for, so that its result is seen.
		if (!flow.busy) onClose();
	};
	return (
		<RadixDialog
			ariaLabelledby={titleId}
			contentClassName="modal"
			contentId="spaceAccessDialog"
			onOpenChange={(open) => {
				if (!open) close();
			}}
			open
			overlayClassName="modal-backdrop"
			overlayId="spaceAccessDialogBackdrop"
		>
			<div className="modal-card sync-dialog-card">
				<div className="modal-header">
					<h2 id={titleId}>Access to {target.name}</h2>
					<DialogCloseButton ariaLabel="Close" disabled={flow.busy} onClick={close} />
				</div>
				<div aria-busy={flow.busy} className="modal-body">
					{note}
					<AccessSteps flow={flow} />
				</div>
			</div>
		</RadixDialog>
	);
}
