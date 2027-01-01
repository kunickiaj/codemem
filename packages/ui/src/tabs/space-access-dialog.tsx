import type { ComponentChildren } from "preact";
import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import { DialogCloseButton } from "../components/primitives/dialog-close-button";
import { RadixDialog } from "../components/primitives/radix-dialog";
import type { Follow, WorkProgress } from "../lib/api/admin-work";
import {
	type AddedTeam,
	commitSpaceAccess,
	type DeviceLabel,
	loadSpaceAccess,
	type ManagedSpace,
	NO_ANSWER,
	previewSpaceAccess,
	type SpaceAccess,
	type SpaceAccessCommit,
	type SpaceAccessEdit,
	SpaceAccessError,
	type SpaceAccessPreview,
	type SpaceSaveInvitations,
} from "../lib/api/space-access";
import type { SpaceInvitation } from "../lib/api/space-invitations";
import { showGlobalNotice } from "../lib/notice";
import { AddPeoplePicker } from "./add-people-picker";
import { AdminWorkProgress, useAdminWork } from "./admin-work-progress";
import {
	IncludeInTeam,
	outcomeText,
	type TeamOutcome,
	type UnreviewedDevice,
} from "./include-in-team";
import { Name, nameWithId } from "./name-with-id";
import { ReturningDevices } from "./returning-devices";
import {
	SpaceEmailInvitations,
	SpaceInvitationApproval,
	type SpaceInvitationCalls,
} from "./space-invitation-approval";
import {
	CancelledAddresses,
	ReviewedInvitations,
	savedInvitationsText,
	savesNothing,
	unansweredInvitationsText,
} from "./space-save-invitations";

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
	/**
	 * The Team saves made from this dialog, which hold whatever happens to the Space's change. No
	 * review of the Space settles an unknown one, because the lost save can still arrive later.
	 */
	teamOutcomes: readonly TeamOutcome[];
}

type Step =
	| { name: "loading" }
	| ({ name: "choose" } & Choices)
	| ({ name: "review"; preview: SpaceAccessPreview; addedPerson?: DeviceLabel } & Choices)
	/** With `unanswered`, `invitations` are the reviewed ones, not what the save did. */
	| ({
			name: "saved";
			invitations?: SpaceSaveInvitations | null;
			unanswered?: boolean;
	  } & Pick<Choices, "teamOutcomes">)
	| ({ name: "failed"; message: string; projects?: readonly string[]; code?: string } & Pick<
			Choices,
			"teamOutcomes"
	  >);

type Device = SpaceAccess["devices"][number];
type Choose = Extract<Step, { name: "choose" }>;
type Review = Extract<Step, { name: "review" }>;

const messageFor = (error: unknown) =>
	error instanceof SpaceAccessError
		? error.message
		: "Couldn't finish the request. Reload the page to see who has access now.";

/** The calls behind the steps. It has to keep its identity, or the steps start again. */
export interface AccessCalls {
	load(follow: Follow): Promise<SpaceAccess>;
	preview(edit: SpaceAccessEdit, follow: Follow): Promise<SpaceAccessPreview>;
	commit(
		change: SpaceAccessCommit,
		follow: Follow,
	): Promise<SpaceSaveInvitations | typeof NO_ANSWER | null | undefined>;
}

/** What the Team saves came to, before anything that is said about the Space's change. */
const withOutcomes = (outcomes: readonly TeamOutcome[], text: string) =>
	[...outcomes.map(outcomeText), text].join(" ");

const failed = (error: unknown, outcomes: readonly TeamOutcome[]): Step => ({
	name: "failed",
	message: withOutcomes(
		outcomes,
		outcomes.length > 0 ? `For this Space: ${messageFor(error)}` : messageFor(error),
	),
	projects: error instanceof SpaceAccessError ? error.projects : undefined,
	code: error instanceof SpaceAccessError ? error.code : undefined,
	teamOutcomes: outcomes,
});

const idsOf = <T extends { selected: boolean }>(items: readonly T[], id: (item: T) => string) =>
	new Set(items.filter((item) => item.selected).map(id));

/** The choices as the Space has them now. */
const firstChoice = (space: SpaceAccess, teamOutcomes: readonly TeamOutcome[]): Choose => ({
	name: "choose",
	space,
	selected: idsOf(space.devices, (device) => device.deviceId),
	addBack: new Set(),
	removed: new Set(),
	unreviewed: new Set(),
	keepDirect: new Set(),
	teamIds: idsOf(space.teams, (team) => team.teamId),
	identityIds: idsOf(space.people, (person) => person.identityId),
	teamOutcomes,
});

/**
 * The step, which starts with reading who has access. `reload` starts again. What the Team saves
 * came to stays, because reading the Space doesn't settle it.
 */
function useSteps(calls: AccessCalls, { run, stop }: ReturnType<typeof useAdminWork>) {
	const [step, setStep] = useState<Step>({ name: "loading" });
	const [start, setStart] = useState<Pick<Choices, "teamOutcomes">>({ teamOutcomes: [] });
	useEffect(() => {
		let isCurrent = true;
		setStep({ name: "loading" });
		void run(calls.load).then(
			(space) => {
				if (isCurrent) setStep(firstChoice(space, start.teamOutcomes));
			},
			(error) => {
				if (isCurrent) setStep(failed(error, start.teamOutcomes));
			},
		);
		return () => {
			isCurrent = false;
			stop();
		};
	}, [calls, start]);
	const reload = ({ teamOutcomes }: Pick<Choices, "teamOutcomes">) => setStart({ teamOutcomes });
	return { step, setStep, reload };
}

/**
 * The same choices after a Team save. The Space isn't read again: the change keeps the revision it
 * started from, so the server refuses it if somebody else changed the Space.
 */
function afterTeamSave(step: Review, outcome: TeamOutcome): Review {
	const { deviceId, team } = outcome.device;
	const others = step.teamOutcomes.filter(
		({ device }) => device.deviceId !== deviceId || device.team.teamId !== team.teamId,
	);
	const teamOutcomes = [...others, outcome];
	if (!outcome.isKnown) return { ...step, teamOutcomes };
	const devices = step.space.devices.map((device) =>
		device.deviceId === deviceId ? { ...device, needsReview: false } : device,
	);
	const unreviewed = new Set([...step.unreviewed].filter((id) => id !== deviceId));
	return { ...step, space: { ...step.space, devices }, unreviewed, teamOutcomes };
}

export function useSpaceAccess(calls: AccessCalls, onSaved: () => void) {
	const adminWork = useAdminWork();
	const { run: runWork } = adminWork;
	const { step, setStep, reload } = useSteps(calls, adminWork);
	const [busy, setBusy] = useState<false | "reviewing" | "saving">(false);
	const [savingTeam, setSavingTeam] = useState<TeamOutcome | null>(null);
	const [teamProgress, setTeamProgress] = useState<WorkProgress | null>(null);
	const run = async (
		doing: "reviewing" | "saving",
		{ teamOutcomes }: Choices,
		work: (follow: Follow) => Promise<Step>,
	) => {
		setBusy(doing);
		try {
			setStep(await runWork(work));
		} catch (error) {
			setStep(failed(error, teamOutcomes));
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
		run("reviewing", choices, async (follow) => {
			const preview = await calls.preview(editOf(choices), follow);
			return { ...choices, name: "review", preview, addedPerson };
		});
	/** Another version of the change in the review. Only its own review allows a save. */
	const reviewAgain = (next: Review) => {
		setStep(next);
		return review(next, next.addedPerson);
	};
	return {
		step,
		setStep,
		busy: busy !== false || savingTeam !== null,
		savingTeam,
		setSavingTeam,
		saving: busy === "saving",
		reload,
		review,
		reviewAgain,
		/** Of the Space's request, or the Team's while a device is being included. */
		progress: adminWork.progress ?? teamProgress,
		setTeamProgress,
		save: (review: Review, adminDevicesUpgraded: boolean) =>
			run("saving", review, async (follow) => {
				const { digest, projectsDigest } = review.preview;
				const reviewed = { digest, projectsDigest, adminDevicesUpgraded };
				const answer = await calls.commit({ ...editOf(review), ...reviewed }, follow);
				onSaved();
				return savedStep(answer, review);
			}),
	};
}

type Flow = ReturnType<typeof useSpaceAccess>;

/** What the saved step says. A lost answer leaves only the reviewed invitations. */
const savedStep = (
	answer: Awaited<ReturnType<AccessCalls["commit"]>>,
	{ teamOutcomes, preview }: Review,
): Step =>
	answer === NO_ANSWER
		? { name: "saved", teamOutcomes, invitations: preview.invitations, unanswered: true }
		: { name: "saved", teamOutcomes, invitations: answer };

/**
 * For a dialog that closes. A save that waited may be under way again by then, so the page says what
 * it doesn't know, in place of the dialog. Returns whether there was a save.
 */
export function leaveUnconfirmed({ saving, savingTeam }: Flow, spaceName: string): boolean {
	if (!saving && !savingTeam) return false;
	const unconfirmed = savingTeam
		? outcomeText(savingTeam)
		: `Couldn't confirm that the change to Space ${spaceName} was saved. Check the Space on the Sharing tab.`;
	showGlobalNotice(unconfirmed, "warning");
	return true;
}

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
const backToChoices = ({ preview, addedPerson: _person, ...step }: Review): Choose => ({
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
					Not reviewed in its Team. Before you save, include the device in the Team or remove it
					here. You can include it from the review.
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
				note="A person's new device usually gets access when they sign in on it. If it's missing here, review and save this Space again."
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
				className="settings-button sync-dialog-confirm"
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

export function Names({ title, subject, note, devices }: NamesProps) {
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

export function FiledProjectNames({ projects }: { projects: readonly string[] }) {
	return (
		<ul>
			{projects.map((name) => (
				<li key={name}>
					<code className="space-access-project">{quoted(name)}</code>
				</li>
			))}
		</ul>
	);
}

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
			<FiledProjectNames projects={projects} />
		</div>
	);
}

export function TeamPeople({ team }: { team: AddedTeam }) {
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

/** The devices that a new Team or person covers, and whether each one keeps direct access. */
function CoveredDevices({ step, flow }: { step: Review; flow: Flow }) {
	const { keepDirect, preview } = step;
	const devices = [...preview.coveredNow, ...preview.keptDirect].sort(
		(a, b) => a.name.localeCompare(b.name) || a.shortId.localeCompare(b.shortId),
	);
	if (devices.length === 0) return null;
	const toggle = (deviceId: string) => {
		if (!flow.busy) void flow.reviewAgain({ ...step, keepDirect: toggled(keepDirect, deviceId) });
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
	return (
		<>
			{preview.addedTeams.map((team) => (
				<TeamPeople key={team.shortId} team={team} />
			))}
			<CoveredDevices flow={flow} step={step} />
			<Names
				devices={preview.stillOnTheirOwn}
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
function MissingReviews({
	devices,
	busy,
	onInclude,
}: {
	devices: readonly UnreviewedDevice[];
	busy: boolean;
	onInclude: (device: UnreviewedDevice) => void;
}) {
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
						<button
							aria-label={`Include ${nameWithId(device)} in Team ${nameWithId(device.team)}`}
							className="settings-button"
							disabled={busy}
							onClick={() => onInclude(device)}
							type="button"
						>
							Include in Team
						</button>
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

/** The Space's review, or the Team's while the admin includes a device from here. */
function ReviewStep({ step, flow }: { step: Review; flow: Flow }) {
	const [including, setIncluding] = useState<UnreviewedDevice | null>(null);
	if (!including) return <ReviewChanges flow={flow} onInclude={setIncluding} step={step} />;
	return (
		<IncludeInTeam
			device={including}
			onBack={(triedSave, outcome) => {
				setIncluding(null);
				if (triedSave) void flow.reviewAgain(outcome ? afterTeamSave(step, outcome) : step);
			}}
			onIncluded={(outcome) => {
				setIncluding(null);
				void flow.reviewAgain(afterTeamSave(step, outcome));
			}}
			onSaving={flow.setSavingTeam}
			onProgress={flow.setTeamProgress}
		/>
	);
}

function ReviewChanges({
	step,
	flow,
	onInclude,
}: {
	step: Review;
	flow: Flow;
	onInclude: (device: UnreviewedDevice) => void;
}) {
	const { addedPerson, preview } = step;
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => heading.current?.focus(), []);
	const notice = useRef<HTMLParagraphElement>(null);
	useEffect(() => notice.current?.focus(), [step.teamOutcomes.length]);
	const [upgraded, setUpgraded] = useState(false);
	const { gains, returning, needsReview } = preview;
	const loses = exceptUnreviewed(preview, preview.loses);
	const unchanged = gains.length + returning.length + preview.loses.length === 0;
	const unconfirmed = preview.needsUpgradeConfirmation && !upgraded;
	const refused = preview.refusedHere.length > 0;
	const blocked = refused || needsReview.length > 0 || savesNothing(preview.invitations);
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
			{step.teamOutcomes.length > 0 ? (
				<p ref={notice} role="status" tabIndex={-1}>
					{withOutcomes(step.teamOutcomes, "The change to this Space isn't saved yet.")}
				</p>
			) : null}
			<MissingReviews busy={flow.busy} devices={needsReview} onInclude={onInclude} />
			<Names devices={preview.gains} title="Gets access" />
			<ReturningDevices devices={returning} />
			<Names devices={loses} title="Loses access" />
			<ReviewedInvitations invitations={preview.invitations} />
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
					className="settings-button sync-dialog-confirm"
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
			return <ReviewStep flow={flow} step={step} />;
		case "saved":
			return (
				<div>
					<p ref={saved} role="status" tabIndex={-1}>
						{withOutcomes(
							step.teamOutcomes.filter(({ isKnown }) => !isKnown),
							[
								"Access saved.",
								(step.unanswered ? unansweredInvitationsText : savedInvitationsText)(
									step.invitations,
								),
							]
								.filter(Boolean)
								.join(" "),
						)}
					</p>
					<CancelledAddresses invitations={step.invitations} />
				</div>
			);
		case "failed":
			return (
				<>
					<p role="alert">{step.message}</p>
					{step.projects ? <FiledProjects projects={step.projects} /> : null}
					<button className="settings-button" onClick={() => flow.reload(step)} type="button">
						Start again
					</button>
				</>
			);
	}
}

/** The access steps, or the review of an invited person in their place. */
function WithEmailInvitations({
	target,
	calls,
	flow,
	onSaved,
	onApproving,
	children,
}: {
	target: ManagedSpace;
	calls?: SpaceInvitationCalls;
	flow: Flow;
	onSaved: () => void;
	onApproving: (approving: boolean) => void;
	children: ComponentChildren;
}) {
	const [invitation, setInvitation] = useState<SpaceInvitation | null>(null);
	/** An approval may have changed who has access, so the Space is read again. */
	const isStale = useRef(false);
	const { step } = flow;
	if (!calls || step.name !== "choose") return <>{children}</>;
	if (invitation)
		return (
			<SpaceInvitationApproval
				calls={calls}
				item={invitation}
				onAdded={() => {
					isStale.current = true;
					onSaved();
				}}
				onBack={() => {
					setInvitation(null);
					if (isStale.current) flow.reload(step);
					isStale.current = false;
				}}
				onSaving={onApproving}
				space={target}
			/>
		);
	return (
		<>
			<SpaceEmailInvitations calls={calls} onReview={setInvitation} space={target} />
			{children}
		</>
	);
}

export function SpaceAccessDialog({
	target,
	note,
	onClose,
	onInvite,
	onSaved,
	emailInvitations,
}: {
	target: ManagedSpace;
	/** Shown above the devices. */
	note?: ComponentChildren;
	onClose: () => void;
	onInvite?: () => void;
	onSaved: () => void;
	/** Lists who signed in from an email invitation to this Space, to approve them. */
	emailInvitations?: SpaceInvitationCalls;
}) {
	const calls = useMemo<AccessCalls>(
		() => ({
			load: (follow) => loadSpaceAccess(target, follow),
			preview: (edit, follow) => previewSpaceAccess(target, edit, follow),
			commit: (change, follow) => commitSpaceAccess(target, change, follow),
		}),
		[target],
	);
	const flow = useSpaceAccess(calls, onSaved);
	const [isApproving, setApproving] = useState(false);
	const isLocked = isApproving || (flow.busy && !flow.progress?.isWaiting);
	const titleId = useId();
	const close = () => {
		// A save or an approval in progress is waited for, so that its result is seen.
		if (isLocked) return;
		if (leaveUnconfirmed(flow, target.name)) onSaved();
		onClose();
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
					<DialogCloseButton ariaLabel="Close" disabled={isLocked} onClick={close} />
				</div>
				<div aria-busy={flow.busy} className="modal-body">
					{note}
					<WithEmailInvitations
						calls={emailInvitations}
						flow={flow}
						onApproving={setApproving}
						onSaved={onSaved}
						target={target}
					>
						<AccessSteps flow={flow} onInvite={onInvite} />
					</WithEmailInvitations>
					<AdminWorkProgress progress={flow.progress} />
				</div>
			</div>
		</RadixDialog>
	);
}
