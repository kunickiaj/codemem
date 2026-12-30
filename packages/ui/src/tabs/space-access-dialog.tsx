import type { ComponentChildren } from "preact";
import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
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
import { AddPeoplePicker } from "./add-people-picker";
import { Name, nameWithId } from "./name-with-id";
import { ReturningDevices } from "./returning-devices";

interface Choices {
	space: SpaceAccess;
	selected: ReadonlySet<string>;
	/** Listed devices that lost access and get it again. */
	addBack: ReadonlySet<string>;
	/** Devices to take out that have an outdated entry, or none and need a review. */
	removed: ReadonlySet<string>;
	/** Devices that a review named because their Team hasn't reviewed them. */
	unreviewed: ReadonlySet<string>;
	/** Devices that keep direct access next to a new Team or person that covers them. */
	keepDirect: ReadonlySet<string>;
	teamIds: ReadonlySet<string>;
	identityIds: ReadonlySet<string>;
}

type Step =
	| { name: "loading" }
	| ({ name: "choose" } & Choices)
	| ({ name: "review"; preview: SpaceAccessPreview; addedPerson?: DeviceLabel } & Choices)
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
	addBack: new Set(),
	removed: new Set(),
	unreviewed: new Set(),
	keepDirect: new Set(),
	teamIds: idsOf(space.teams, (team) => team.teamId),
	identityIds: idsOf(space.people, (person) => person.identityId),
});

/** The step, which starts with reading who has access. `reload` starts again. */
function useSteps(calls: AccessCalls) {
	const [step, setStep] = useState<Step>({ name: "loading" });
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
	return { step, setStep, reload: () => setAttempt((previous) => previous + 1) };
}

export function useSpaceAccess(calls: AccessCalls, onSaved: () => void) {
	const { step, setStep, reload } = useSteps(calls);
	const [busy, setBusy] = useState<false | "reviewing" | "saving">(false);
	const run = async (doing: "reviewing" | "saving", work: () => Promise<Step>) => {
		setBusy(doing);
		try {
			setStep(await work());
		} catch (error) {
			setStep(failed(error));
		} finally {
			setBusy(false);
		}
	};
	const editOf = ({ space, selected, addBack, removed, keepDirect, ...chosen }: Choices) => ({
		revision: space.revision,
		inventory: space.inventory,
		deviceIds: [...selected],
		addBack: [...addBack].filter((deviceId) => selected.has(deviceId)),
		removeOldEntries: [...removed].filter((deviceId) => !selected.has(deviceId)),
		keepDirect: [...keepDirect].filter((deviceId) => selected.has(deviceId)),
		teamIds: [...chosen.teamIds],
		identityIds: [...chosen.identityIds],
	});
	const review = (choices: Choices, addedPerson?: DeviceLabel) =>
		run("reviewing", async () => {
			const preview = await calls.preview(editOf(choices));
			return { ...choices, name: "review", preview, addedPerson };
		});
	return {
		step,
		setStep,
		busy: busy !== false,
		saving: busy === "saving",
		reload,
		review,
		/** Another choice in the review itself. Nothing can be saved until it is reviewed as well. */
		reviewAgain: (step: Review, changed: Pick<Choices, "keepDirect">) => {
			const next = { ...step, ...changed };
			setStep(next);
			return review(next, step.addedPerson);
		},
		save: (review: Review, adminDevicesUpgraded: boolean) =>
			run("saving", async () => {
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
	return (
		<>
			<span>
				<Name name={device.name} />
			</span>
			<code className="small">{device.shortId}</code>
		</>
	);
}

/** Its entry is for a key or an ownership record that it no longer has. */
const isOutdated = ({ keyChanged, ownershipChanged }: Device) => keyChanged || ownershipChanged;

const canGetBack = ({ lostAccess, enabled }: Device) => lostAccess && enabled;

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
const backToChoices = ({ preview, addedPerson: _addedPerson, ...step }: Review): Choose => ({
	...step,
	name: "choose",
	unreviewed: new Set([
		...step.unreviewed,
		...preview.needsReview.map((device) => device.deviceId),
	]),
});

interface DeviceProps {
	step: Choose;
	flow: Flow;
	device: Device;
}

/** What else the admin can decide about the device, and why. */
function DeviceOptions({ step, flow, device }: DeviceProps) {
	const { deviceId } = device;
	const selected = step.selected.has(deviceId);
	const unreviewed = isUnreviewed(step, device);
	const canTakeOut = unreviewed && device.hasAccess && !device.selected;
	const removeLabel = isOutdated(device) ? "Remove outdated access" : "Remove from this Space";
	return (
		<div className="space-access-more">
			{device.keyChanged ? (
				<p className="small">Key changed. Select the device to give the new key access.</p>
			) : null}
			{device.ownershipChanged ? (
				<p className="small">Sign-in changed. Select the device to renew its access.</p>
			) : null}
			{unreviewed ? (
				<p className="small">
					Not reviewed in its Team. Before you change this Space, include the device in the Team or
					remove it here.
				</p>
			) : null}
			{canGetBack(device) && device.selected && selected ? (
				<label className="space-access-device">
					<input
						aria-label={`Give access again: ${nameWithId(device)}`}
						checked={step.addBack.has(deviceId)}
						onChange={() => flow.setStep({ ...step, addBack: toggled(step.addBack, deviceId) })}
						type="checkbox"
					/>
					<span>Give access again</span>
				</label>
			) : null}
			{!selected && (isOutdated(device) || canTakeOut) ? (
				<label className="space-access-device">
					<input
						aria-label={`${removeLabel}: ${nameWithId(device)}`}
						checked={step.removed.has(deviceId)}
						onChange={() => flow.setStep({ ...step, removed: toggled(step.removed, deviceId) })}
						type="checkbox"
					/>
					<span>{removeLabel}</span>
				</label>
			) : null}
		</div>
	);
}

function DeviceChoice({ step, flow, device }: DeviceProps) {
	const { deviceId } = device;
	return (
		<div>
			<label className="space-access-device">
				<input
					checked={step.selected.has(deviceId)}
					onChange={() => flow.setStep({ ...step, selected: toggled(step.selected, deviceId) })}
					type="checkbox"
				/>
				<Label device={device} />
				{device.thisDevice ? <span className="small">This device</span> : null}
				{device.hasAccess ? <span className="small">Has access</span> : null}
				{canGetBack(device) ? <span className="small">Lost access</span> : null}
				{device.enabled ? null : <span className="small">Turned off</span>}
			</label>
			<DeviceOptions device={device} flow={flow} step={step} />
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

function ChooseDevices({
	step,
	flow,
	onInvite,
}: {
	step: Choose;
	flow: Flow;
	onInvite?: () => void;
}) {
	const [adding, setAdding] = useState(false);
	const addPeople = useRef<HTMLButtonElement>(null);
	const undecided = step.space.devices.some(
		(device) =>
			isOutdated(device) &&
			!step.selected.has(device.deviceId) &&
			!step.removed.has(device.deviceId),
	);
	if (adding && onInvite) {
		const candidates = step.space.people;
		return (
			<AddPeoplePicker
				busy={flow.busy}
				emptyNote="People appear here after they sign in on one of their devices."
				inviteNote="An invitation is for a Team. Add the person to this Space after they join."
				onBack={() => {
					setAdding(false);
					setTimeout(() => addPeople.current?.focus(), 0);
				}}
				onInvite={onInvite}
				onPick={(identityId) => {
					const person = candidates.find((candidate) => candidate.identityId === identityId);
					if (!person || step.identityIds.has(identityId)) return;
					const chosen = withSubjects(step, {
						identityIds: new Set([...step.identityIds, identityId]),
					});
					void flow.review(chosen, person);
				}}
				people={candidates.map((person) => ({
					...person,
					unavailable: step.identityIds.has(person.identityId) ? "Already selected" : undefined,
				}))}
			/>
		);
	}
	return (
		<>
			{onInvite ? (
				<button
					className="settings-button"
					disabled={flow.busy || undecided}
					onClick={() => setAdding(true)}
					ref={addPeople}
					type="button"
				>
					Add people
				</button>
			) : null}
			<AccessChoices flow={flow} step={step} undecided={undecided} />
		</>
	);
}

function AccessChoices({
	step,
	flow,
	undecided,
}: {
	step: Choose;
	flow: Flow;
	undecided: boolean;
}) {
	const { teams, people } = step.space;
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
				note="A person's new device gets no access until you review and save this Space again."
				onToggle={(id) =>
					flow.setStep(withSubjects(step, { identityIds: toggled(step.identityIds, id) }))
				}
				subjects={people.map((person) => ({ ...person, id: person.identityId }))}
			/>
			<fieldset disabled={flow.busy}>
				<legend>Devices</legend>
				{teams.length + people.length > 0 ? (
					<p className="small">
						Selected devices have direct access, which they keep when their owner leaves a Team.
						Devices with access only through a Team or person aren't selected. Saving a new Team or
						person removes direct access from the devices it covers, unless you keep it in the
						review.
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
				This coordinator is older, so the Projects in this Space weren't checked. Update the
				coordinator to check them.
			</p>
		);
	if (projects.length === 0) return <p>No Projects in this Space.</p>;
	return (
		<div>
			<strong>Projects in this Space</strong>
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
					? "New devices of these people get access once an admin includes them in the Team."
					: "New devices of these people get access when they sign in on them."
			}
			subject={team}
			title="People in the Team"
		/>
	);
}

const isKept =
	({ keepDirect }: Review) =>
	({ deviceId }: { deviceId: string }) =>
		keepDirect.has(deviceId);

/** The devices that a new Team or person covers, and whether each one keeps direct access. */
function CoveredDevices({ step, flow }: { step: Review; flow: Flow }) {
	const { keepDirect, preview } = step;
	const devices = [...preview.coveredNow, ...preview.stillOnTheirOwn.filter(isKept(step))].sort(
		(a, b) => a.name.localeCompare(b.name) || a.shortId.localeCompare(b.shortId),
	);
	if (devices.length === 0) return null;
	const toggle = (deviceId: string) => {
		if (!flow.busy) void flow.reviewAgain(step, { keepDirect: toggled(keepDirect, deviceId) });
	};
	return (
		<fieldset>
			<legend>Covered by the new Team or person</legend>
			<p className="small">
				Saving removes direct access from the devices that you don't select. Selected devices keep
				access when their owner leaves a Team.
			</p>
			{devices.map(({ deviceId, ...device }) => (
				<label className="space-access-device" key={deviceId}>
					<input
						aria-disabled={flow.busy}
						checked={keepDirect.has(deviceId)}
						onChange={() => toggle(deviceId)}
						type="checkbox"
					/>
					<Label device={device} />
					<span className="small">Keep direct access</span>
				</label>
			))}
		</fieldset>
	);
}

/** What a new Team or person changes about the devices that are listed on their own. */
function SharingChanges({ step, flow }: { step: Review; flow: Flow }) {
	const { preview } = step;
	const alsoSelected = preview.stillOnTheirOwn.filter((device) => !isKept(step)(device));
	return (
		<>
			{preview.addedTeams.map((team) => (
				<TeamPeople key={team.shortId} team={team} />
			))}
			<CoveredDevices flow={flow} step={step} />
			<Names
				devices={alsoSelected}
				note="They keep access when their owner leaves a Team."
				title="Keep direct access"
			/>
			<Names
				devices={preview.withoutOwnershipRecord}
				note="They keep their direct access."
				title="Sign-in required for Team or person access"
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
				the Team, or go back and remove it.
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

function saveLabel({ busy, saving }: Flow) {
	if (saving) return "Saving…";
	return busy ? "Reviewing…" : "Save access";
}

function ReviewChanges({ step, flow }: { step: Review; flow: Flow }) {
	const { addedPerson, preview } = step;
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => heading.current?.focus(), []);
	const [upgraded, setUpgraded] = useState(false);
	const { gains, returning, needsReview } = preview;
	const loses = exceptUnreviewed(preview, preview.loses);
	const unchanged = gains.length + returning.length + preview.loses.length === 0;
	const unconfirmed = preview.needsUpgradeConfirmation && !upgraded;
	const refused = preview.refusedHere.length > 0;
	const blocked = refused || needsReview.length > 0;
	return (
		<>
			{addedPerson ? (
				<h3 ref={heading} tabIndex={-1}>
					Add <Name name={addedPerson.name} /> (<code>{addedPerson.shortId}</code>) to this Space
				</h3>
			) : null}
			{unchanged ? <p>No access changes.</p> : null}
			<Names devices={preview.refusedHere} title="This device refuses to give access to" />
			{refused ? <p className="small">To save, go back and unselect the refused devices.</p> : null}
			<MissingReviews devices={needsReview} />
			<Names devices={preview.gains} title="Gets access" />
			<ReturningDevices devices={returning} />
			<Names devices={loses} title="Loses access" />
			<Names devices={preview.deniedForGood} title="Can't be given access to this Space again" />
			<Names devices={preview.withoutAccess} title="Still won't have access" />
			<Names
				devices={preview.staysRemoved}
				note="To give one access again, go back and select it, or choose Give access again if it is already selected."
				title="Lost access earlier, and still without access"
			/>
			<SharingChanges flow={flow} step={step} />
			<FiledProjects projects={preview.projects} />
			{preview.checkedHere ? null : (
				<p className="small">This device has no sharing records to check this change against.</p>
			)}
			{preview.warnings.map((warning) => (
				<p className="small" key={warning}>
					{warning}
				</p>
			))}
			{preview.needsUpgradeConfirmation ? (
				<label className="space-access-device">
					<input checked={upgraded} onChange={() => setUpgraded(!upgraded)} type="checkbox" />
					<span>Every admin device runs codemem 0.55 or newer.</span>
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
					{saveLabel(flow)}
				</button>
			</div>
		</>
	);
}

export function AccessSteps({
	flow,
	onInvite,
}: {
	flow: Flow;
	onInvite?: () => void;
}): ComponentChildren {
	const { step } = flow;
	const saved = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		if (step.name === "saved") saved.current?.focus();
	}, [step.name]);
	switch (step.name) {
		case "loading":
			return <p role="status">Loading devices…</p>;
		case "choose":
			return <ChooseDevices flow={flow} onInvite={onInvite} step={step} />;
		case "review":
			return <ReviewChanges flow={flow} step={step} />;
		case "saved":
			return (
				<p ref={saved} role="status" tabIndex={-1}>
					Access saved.
				</p>
			);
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
	onInvite,
	onSaved,
}: {
	target: ManagedSpace;
	/** Shown above the devices. */
	note?: ComponentChildren;
	onClose: () => void;
	onInvite?: () => void;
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
					<AccessSteps flow={flow} onInvite={onInvite} />
				</div>
			</div>
		</RadixDialog>
	);
}
