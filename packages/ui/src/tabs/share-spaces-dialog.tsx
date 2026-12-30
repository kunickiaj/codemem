import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { DialogCloseButton } from "../components/primitives/dialog-close-button";
import { NativeSelect } from "../components/primitives/native-select";
import { RadixDialog } from "../components/primitives/radix-dialog";
import { type ManagedSpace, SpaceAccessError, type TeamChoice } from "../lib/api/space-access";
import { showGlobalNotice } from "../lib/notice";
import { quotedProject, shownName } from "../lib/project-names";
import { AdminWorkProgress, useAdminWork } from "./admin-work-progress";
import { Name, nameWithId } from "./name-with-id";
import { ReturningDevices } from "./returning-devices";
import {
	firstSelection,
	loadTeams,
	losesAccess,
	type ReadyShare,
	reviewSpaces,
	type ShareCalls,
	type ShareOutcome,
	type SpaceShare,
	saveShares,
	selectedShares,
	shareCalls,
	spaceKey,
} from "./share-spaces-flow";
import { FiledProjects, Names, TeamPeople } from "./space-access-dialog";

/* Shares several Spaces with a Team: choose, one review for each Space, save, and the result. */

interface Chosen {
	readonly teams: readonly TeamChoice[];
	readonly teamId: string;
	readonly spaces: ReadonlySet<string>;
}

type Step =
	| { name: "loading" }
	| ({ name: "choose" } & Chosen)
	| ({ name: "review"; shares: readonly SpaceShare[]; selected: ReadonlySet<string> } & Chosen)
	| ({ name: "result"; outcome: ShareOutcome; leftOut: readonly LeftOut[] } & Chosen)
	| { name: "failed"; message: string; chosen: Chosen | null };

type Choose = Extract<Step, { name: "choose" }>;
type Review = Extract<Step, { name: "review" }>;
type Result = Extract<Step, { name: "result" }>;
type Failed = Extract<Step, { name: "failed" }>;
interface LeftOut {
	readonly space: ManagedSpace;
	readonly reason: string;
}

const LOSES = "A device would lose access.";
const count = (spaces: number) => (spaces === 1 ? "1 Space" : `${spaces} Spaces`);
/** Whether only the ID tells this Space from another one. */
const needsId = (space: ManagedSpace, all: readonly ManagedSpace[]) =>
	all.some(
		(other) => other.spaceId !== space.spaceId && shownName(other.name) === shownName(space.name),
	);
/** In quotes, so that a name with a comma can't pass for two Spaces. */
const spaceNames = (spaces: readonly ManagedSpace[], all: readonly ManagedSpace[]) =>
	spaces
		.map((space) => {
			const name = quotedProject(space.name);
			return needsId(space, all) ? `${name} (${quotedProject(space.spaceId)})` : name;
		})
		.join(", ");
const messageFor = (error: unknown) =>
	error instanceof SpaceAccessError ? error.message : "Couldn't finish the request. Try again.";

function toggled(ids: ReadonlySet<string>, id: string): Set<string> {
	const next = new Set(ids);
	if (!next.delete(id)) next.add(id);
	return next;
}

/** The Spaces that the review named and that won't be saved, each with the reason. */
const leftOutOf = ({ shares, selected }: Review): LeftOut[] =>
	shares.flatMap((share) => {
		if (share.state === "already_shared") return [];
		const { space } = share;
		if (share.state === "left_out") return [{ space, reason: share.reason }];
		if (share.blocked) return [{ space, reason: share.blocked }];
		if (selected.has(spaceKey(space))) return [];
		return [{ space, reason: losesAccess(share) ? LOSES : "Not selected in the review." }];
	});

interface Working {
	readonly doing: "Reviewing" | "Saving";
	readonly spaces: readonly ManagedSpace[];
	readonly index: number;
}

/** The step that the dialog shows, and the request that leads to the next one. */
function useSteps(stop: () => void) {
	const [step, setStep] = useState<Step>({ name: "loading" });
	const [working, setWorking] = useState<Working | null>(null);
	const isClosed = useRef(false);
	useEffect(
		() => () => {
			isClosed.current = true;
		},
		[],
	);
	return {
		...{ step, setStep, working, setWorking, isClosed },
		/** What a request answers after the dialog closed changes nothing any more. */
		work: async (chosen: Chosen, send: () => Promise<Step>) => {
			const next = await send().catch(
				(error): Step => ({ name: "failed", message: messageFor(error), chosen }),
			);
			if (isClosed.current) return;
			setStep(next);
			setWorking(null);
		},
		/** Stops what is running, for a dialog that closes. */
		leave: () => {
			isClosed.current = true;
			stop();
		},
	};
}

/** Every record of the group's Spaces since the dialog opened, also of those the list has lost. */
function useSeenSpaces(spaces: readonly ManagedSpace[], groupId: string): ManagedSpace[] {
	const seen = useRef(new Map<string, ManagedSpace>());
	for (const space of spaces)
		seen.current.set(JSON.stringify([spaceKey(space), space.name]), space);
	return [...seen.current.values()].filter((space) => space.groupId === groupId);
}

function useShareSpaces(all: readonly ManagedSpace[], calls: ShareCalls, onSaved: () => void) {
	const { run, stop, progress } = useAdminWork();
	const [groupId, setGroupId] = useState(all[0]?.groupId ?? "");
	const { step, setStep, working, setWorking, isClosed, work, leave } = useSteps(stop);
	const [attempt, setAttempt] = useState(0);
	const spaces = all.filter((space) => space.groupId === groupId);
	const seen = useSeenSpaces(spaces, groupId);
	useEffect(() => {
		let isCurrent = true;
		const show = (next: Step) => {
			if (isCurrent) setStep(next);
		};
		show({ name: "loading" });
		loadTeams(spaces, { calls, run }).then(
			(teams) => {
				const [only, second] = teams;
				const teamId = only && !second ? only.teamId : "";
				show({ name: "choose", teams, teamId, spaces: new Set() });
			},
			(error) => show({ name: "failed", message: messageFor(error), chosen: null }),
		);
		return () => {
			isCurrent = false;
			stop();
		};
	}, [calls, groupId, attempt]);
	/** A Space that the list has lost is reviewed too, so that the answer says what became of it. */
	const review = ({ teams, teamId, spaces: keys }: Chosen, rest: readonly ManagedSpace[] = []) => {
		const listed = new Set(spaces.map(spaceKey));
		const lost = rest.filter((space) => !listed.has(spaceKey(space)));
		const named = [...spaces.filter((space) => keys.has(spaceKey(space))), ...lost];
		const chosen = { teams, teamId, spaces: new Set(named.map(spaceKey)) };
		return work(chosen, async () => {
			const onSpace = (index: number) => setWorking({ doing: "Reviewing", spaces: named, index });
			const shares = await reviewSpaces({ spaces: named, teamId }, { calls, run, onSpace });
			return { ...chosen, name: "review", shares, selected: firstSelection(shares) };
		});
	};
	const save = (reviewed: Review, adminDevicesUpgraded: boolean) => {
		const { teams, teamId, spaces: keys } = reviewed;
		const chosen = { teams, teamId, spaces: keys };
		return work(chosen, async () => {
			const shares = selectedShares(reviewed.shares, reviewed.selected);
			const named = shares.map(({ space }) => space);
			const onSpace = (index: number) => setWorking({ doing: "Saving", spaces: named, index });
			const outcome = await saveShares(shares, { calls, run, adminDevicesUpgraded, onSpace });
			const isRefused = outcome.saved.length === 0 && outcome.stopped?.isRefusal;
			if (!isRefused && !isClosed.current) onSaved();
			return { ...chosen, name: "result", outcome, leftOut: leftOutOf(reviewed) };
		});
	};
	return {
		...{ step, setStep, working, progress, spaces, seen, groupId, setGroupId, review, save, leave },
		/** Reads the group's Teams again. */
		reload: () => setAttempt((last) => last + 1),
	};
}

type Flow = ReturnType<typeof useShareSpaces>;

/**
 * For a dialog that closes while a save waits. The save may be under way again by then, so the page
 * says what is known of each Space. Returns whether there was a save.
 */
function leaveUnconfirmed({ working, seen: all }: Flow): boolean {
	if (working?.doing !== "Saving") return false;
	const { spaces, index } = working;
	const saved = spaces.slice(0, index);
	const notStarted = spaces.slice(index + 1);
	const parts = [
		...(saved.length > 0 ? [`Shared with the Team: ${spaceNames(saved, all)}.`] : []),
		`Couldn't confirm: ${spaceNames(spaces.slice(index, index + 1), all)}. Check the Space on the Sharing tab.`,
		...(notStarted.length > 0 ? [`Not started: ${spaceNames(notStarted, all)}.`] : []),
	];
	showGlobalNotice(parts.join(" "), "warning");
	return true;
}

/** The group whose Teams and Spaces the dialog offers. */
function GroupChoice({ flow, groupIds }: { flow: Flow; groupIds: readonly string[] }) {
	const field = useId();
	if (groupIds.length < 2) return null;
	return (
		<div className="space-access-device">
			<label htmlFor={field}>Group</label>
			<NativeSelect
				disabled={flow.working !== null}
				id={field}
				onChange={(event) => flow.setGroupId(event.currentTarget.value)}
				value={flow.groupId}
			>
				{groupIds.map((id) => (
					<option key={id} value={id}>
						{shownName(id)}
					</option>
				))}
			</NativeSelect>
		</div>
	);
}

/** A Space's name, with its ID when another Space has the same name. */
function SpaceName({ space, flow }: { space: ManagedSpace; flow: Flow }) {
	return (
		<>
			<span>
				<Name name={space.name} />
			</span>
			{needsId(space, flow.seen) ? <code className="small">{shownName(space.spaceId)}</code> : null}
		</>
	);
}

/** Has the focus when its step appears, because the control that led here is gone. */
function useFocusOnce<T extends HTMLElement>() {
	const target = useRef<T>(null);
	useEffect(() => target.current?.focus(), []);
	return target;
}

function ChooseStep({ step, flow }: { step: Choose; flow: Flow }) {
	const start = useFocusOnce<HTMLElement & HTMLParagraphElement>();
	const radio = useId();
	const busy = flow.working !== null;
	const hasSpace = flow.spaces.some((space) => step.spaces.has(spaceKey(space)));
	if (step.teams.length === 0)
		return (
			<p ref={start} tabIndex={-1}>
				No Teams are connected to this group. Set up a Team on the Sharing tab first.
			</p>
		);
	return (
		<section aria-label="Team and Spaces" ref={start} tabIndex={-1}>
			<fieldset disabled={busy}>
				<legend>Team</legend>
				{step.teams.map((team) => (
					<label className="space-access-device" key={team.teamId}>
						<input
							checked={step.teamId === team.teamId}
							name={radio}
							onChange={() => flow.setStep({ ...step, teamId: team.teamId })}
							type="radio"
						/>
						<span>
							<Name name={team.name} />
						</span>
						<code className="small">{team.shortId}</code>
					</label>
				))}
			</fieldset>
			<fieldset disabled={busy}>
				<legend>Spaces</legend>
				{flow.spaces.map((space) => (
					<label className="space-access-device" key={spaceKey(space)}>
						<input
							checked={step.spaces.has(spaceKey(space))}
							onChange={() =>
								flow.setStep({ ...step, spaces: toggled(step.spaces, spaceKey(space)) })
							}
							type="checkbox"
						/>
						<SpaceName flow={flow} space={space} />
					</label>
				))}
			</fieldset>
			<button
				className="settings-button sync-dialog-confirm"
				disabled={busy || !step.teamId || !hasSpace}
				onClick={() => void flow.review(step)}
				type="button"
			>
				{busy ? "Reviewing…" : "Review changes"}
			</button>
		</section>
	);
}

/** What sharing with the Team does in one Space. */
function SpaceChange({ share }: { share: ReadyShare }) {
	const { preview, throughTeam, blocked } = share;
	const waiting = new Set(preview.needsReview.map(({ shortId }) => shortId));
	const loses = preview.loses.filter(({ shortId }) => !waiting.has(shortId));
	const changes = [preview.gains, preview.returning, loses].some((list) => list.length > 0);
	return (
		<>
			{blocked ? <p role="note">Can't share this Space: {blocked}</p> : null}
			<Names devices={preview.refusedHere} title="This device refuses to give access to" />
			<Names devices={preview.needsReview} title="Not reviewed in their Team" />
			{changes || blocked ? null : <p>No device gets or loses access now.</p>}
			{blocked && (changes || throughTeam.length > 0) ? <p>Sharing it would change:</p> : null}
			<Names devices={preview.gains} title="Gets access" />
			<ReturningDevices devices={preview.returning} />
			<Names devices={loses} title="Loses access" />
			<Names
				devices={throughTeam}
				note="If you stop sharing this Space with the Team later, they lose access unless another Team or person covers them. To keep their direct access too, choose Change access on this Space instead."
				title="Keeps access, now through the Team"
			/>
			<Names devices={preview.deniedForGood} title="Can't be given access to this Space again" />
			<Names devices={preview.withoutAccess} title="Still won't have access" />
			<Names devices={preview.staysRemoved} title="Lost access earlier, and still without access" />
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
			<FiledProjects projects={preview.projects} />
		</>
	);
}

function SpaceSection({ share, step, flow }: { share: SpaceShare; step: Review; flow: Flow }) {
	const titleId = useId();
	const { space } = share;
	const key = spaceKey(space);
	const canSelect = share.state === "ready" && !share.blocked;
	return (
		<section aria-labelledby={titleId} className="share-spaces-section">
			<h4 id={titleId}>
				{canSelect ? (
					<label className="space-access-device">
						<input
							checked={step.selected.has(key)}
							disabled={flow.working !== null}
							onChange={() => flow.setStep({ ...step, selected: toggled(step.selected, key) })}
							type="checkbox"
						/>
						<SpaceName flow={flow} space={space} />
					</label>
				) : (
					<SpaceName flow={flow} space={space} />
				)}
			</h4>
			{share.state === "already_shared" ? <p>Already shared with this Team.</p> : null}
			{share.state === "left_out" ? (
				<p role="note">Can't share this Space: {share.reason}</p>
			) : null}
			{canSelect && losesAccess(share) ? (
				<p role="note">{LOSES} To share this Space anyway, select it.</p>
			) : null}
			{share.state === "ready" ? <SpaceChange share={share} /> : null}
		</section>
	);
}

/** What every Space's review says once: the Team's people, and what the coordinator warns about. */
function SharedNotes({ shares }: { shares: readonly ReadyShare[] }) {
	const [first] = shares;
	const warnings = new Set(shares.flatMap(({ preview }) => preview.warnings));
	const isUnchecked = shares.some(({ preview }) => !preview.checkedHere);
	return (
		<>
			{first?.preview.addedTeams.map((team) => (
				<TeamPeople key={team.shortId} team={team} />
			))}
			{isUnchecked ? (
				<p className="small">This device has no sharing records to check this change against.</p>
			) : null}
			{[...warnings].map((warning) => (
				<p className="small" key={warning}>
					{warning}
				</p>
			))}
		</>
	);
}

function ReviewStep({ step, flow }: { step: Review; flow: Flow }) {
	const heading = useFocusOnce<HTMLHeadingElement>();
	const [upgraded, setUpgraded] = useState(false);
	const busy = flow.working !== null;
	const chosen = selectedShares(step.shares, step.selected);
	const needsUpgrade = chosen.some(({ preview }) => preview.needsUpgradeConfirmation);
	const ready = step.shares.filter((share): share is ReadyShare => share.state === "ready");
	const team = step.teams.find(({ teamId }) => teamId === step.teamId);
	return (
		<>
			<h3 ref={heading} tabIndex={-1}>
				Share with Team {team ? nameWithId(team) : ""}
			</h3>
			<SharedNotes shares={ready} />
			{step.shares.map((share) => (
				<SpaceSection flow={flow} key={spaceKey(share.space)} share={share} step={step} />
			))}
			{needsUpgrade ? (
				<label className="space-access-device">
					<input
						checked={upgraded}
						disabled={busy}
						onChange={() => setUpgraded(!upgraded)}
						type="checkbox"
					/>
					<span>Every admin device runs codemem 0.55 or newer.</span>
				</label>
			) : null}
			{chosen.length === 0 ? <p>No Space selected to share.</p> : null}
			<div className="peer-actions">
				<button
					className="settings-button"
					disabled={busy}
					onClick={() => flow.setStep({ ...step, name: "choose" })}
					type="button"
				>
					Back
				</button>
				{chosen.length > 0 ? (
					<button
						className="settings-button sync-dialog-confirm"
						disabled={busy || (needsUpgrade && !upgraded)}
						onClick={() => void flow.save(step, upgraded)}
						type="button"
					>
						{busy ? "Saving…" : `Share ${count(chosen.length)}`}
					</button>
				) : null}
			</div>
		</>
	);
}

function SpaceList({
	title,
	spaces,
	flow,
}: {
	title: string;
	flow: Flow;
	spaces: readonly { space: ManagedSpace; reason?: string }[];
}) {
	if (spaces.length === 0) return null;
	return (
		<div>
			<strong>{title}</strong>
			<ul>
				{spaces.map(({ space, reason }) => (
					<li key={spaceKey(space)}>
						<SpaceName flow={flow} space={space} />
						{reason ? `: ${reason}` : ""}
					</li>
				))}
			</ul>
		</div>
	);
}

const named = (spaces: readonly ManagedSpace[]) => spaces.map((space) => ({ space }));

function ResultStep({ step, flow }: { step: Result; flow: Flow }) {
	const status = useFocusOnce<HTMLDivElement>();
	const { saved, stopped, notStarted } = step.outcome;
	const stoppedAt = stopped ? [{ space: stopped.space, reason: stopped.message }] : [];
	const rest = [...(stopped ? [stopped.space] : []), ...notStarted];
	return (
		<>
			<div ref={status} role={stopped ? "alert" : "status"} tabIndex={-1}>
				<SpaceList flow={flow} spaces={named(saved)} title="Shared" />
				<SpaceList
					flow={flow}
					spaces={stoppedAt}
					title={stopped?.isRefusal ? "Not shared" : "May or may not be shared"}
				/>
				<SpaceList flow={flow} spaces={named(notStarted)} title="Not started" />
				<SpaceList flow={flow} spaces={step.leftOut} title="Not included" />
			</div>
			{rest.length > 0 ? (
				<button
					className="settings-button"
					disabled={flow.working !== null}
					onClick={() => void flow.review({ ...step, spaces: new Set(rest.map(spaceKey)) }, rest)}
					type="button"
				>
					Review remaining Spaces
				</button>
			) : null}
		</>
	);
}

function FailedStep({ step, flow }: { step: Failed; flow: Flow }) {
	const alert = useFocusOnce<HTMLParagraphElement>();
	const { chosen, message } = step;
	return (
		<>
			<p ref={alert} role="alert" tabIndex={-1}>
				{message}
			</p>
			<button
				className="settings-button"
				onClick={() => (chosen ? flow.setStep({ ...chosen, name: "choose" }) : flow.reload())}
				type="button"
			>
				{chosen ? "Back" : "Try again"}
			</button>
		</>
	);
}

function ShareSteps({
	flow,
	groupIds,
}: {
	flow: Flow;
	groupIds: readonly string[];
}): ComponentChildren {
	const { step } = flow;
	switch (step.name) {
		case "loading":
			return <p role="status">Loading Teams…</p>;
		case "choose":
			return (
				<>
					<GroupChoice flow={flow} groupIds={groupIds} />
					<ChooseStep flow={flow} step={step} />
				</>
			);
		case "review":
			return <ReviewStep flow={flow} step={step} />;
		case "result":
			return <ResultStep flow={flow} step={step} />;
		case "failed":
			return (
				<>
					{step.chosen ? null : <GroupChoice flow={flow} groupIds={groupIds} />}
					<FailedStep flow={flow} step={step} />
				</>
			);
	}
}

export function ShareSpacesDialog({
	spaces,
	calls = shareCalls,
	onClose,
	onSaved,
}: {
	spaces: readonly ManagedSpace[];
	/** It has to keep its identity, or the steps start again. */
	calls?: ShareCalls;
	onClose: () => void;
	onSaved: () => void;
}) {
	const flow = useShareSpaces(spaces, calls, onSaved);
	const { working, progress } = flow;
	const titleId = useId();
	const groupIds = [...new Set(spaces.map((space) => space.groupId))];
	// A save in progress is waited for, so that its result is seen.
	const isLocked = working?.doing === "Saving" && !progress?.isWaiting;
	const close = () => {
		if (isLocked) return;
		const mayHaveSaved = leaveUnconfirmed(flow);
		flow.leave();
		if (mayHaveSaved) onSaved();
		onClose();
	};
	return (
		<RadixDialog
			ariaLabelledby={titleId}
			contentClassName="modal"
			contentId="shareSpacesDialog"
			onOpenChange={(open) => {
				if (!open) close();
			}}
			open
			overlayClassName="modal-backdrop"
			overlayId="shareSpacesDialogBackdrop"
		>
			<div className="modal-card sync-dialog-card">
				<div className="modal-header">
					<h2 id={titleId}>Share Spaces with a Team</h2>
					<DialogCloseButton ariaLabel="Close" disabled={isLocked} onClick={close} />
				</div>
				<div aria-busy={working !== null} className="modal-body">
					<ShareSteps flow={flow} groupIds={groupIds} />
					{working ? (
						<p role="status">
							{working.doing} {working.index + 1} of {count(working.spaces.length)}
						</p>
					) : null}
					<AdminWorkProgress progress={progress} />
				</div>
			</div>
		</RadixDialog>
	);
}
