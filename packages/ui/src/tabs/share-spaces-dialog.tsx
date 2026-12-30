import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { DialogCloseButton } from "../components/primitives/dialog-close-button";
import { NativeSelect } from "../components/primitives/native-select";
import { RadixDialog } from "../components/primitives/radix-dialog";
import { type ManagedSpace, SpaceAccessError, type TeamChoice } from "../lib/api/space-access";
import { showGlobalNotice } from "../lib/notice";
import { shownName } from "../lib/project-names";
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
interface LeftOut {
	readonly space: ManagedSpace;
	readonly reason: string;
}

const LOSES = "A device would lose access.";
const count = (spaces: number) => (spaces === 1 ? "1 Space" : `${spaces} Spaces`);
const spaceNames = (spaces: readonly ManagedSpace[]) =>
	spaces.map((space) => shownName(space.name)).join(", ");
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

function useShareSpaces(all: readonly ManagedSpace[], calls: ShareCalls, onSaved: () => void) {
	const { run, stop, progress } = useAdminWork();
	const [groupId, setGroupId] = useState(all[0]?.groupId ?? "");
	const [step, setStep] = useState<Step>({ name: "loading" });
	const [working, setWorking] = useState<Working | null>(null);
	const [attempt, setAttempt] = useState(0);
	const spaces = all.filter((space) => space.groupId === groupId);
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
	const work = async (
		{ teams, teamId, spaces: chosenSpaces }: Chosen,
		send: (chosen: Chosen) => Promise<Step>,
	) => {
		const chosen = { teams, teamId, spaces: chosenSpaces };
		try {
			setStep(await send(chosen));
		} catch (error) {
			setStep({ name: "failed", message: messageFor(error), chosen });
		} finally {
			setWorking(null);
		}
	};
	const review = (choices: Chosen) =>
		work(choices, async (chosen) => {
			const named = spaces.filter((space) => chosen.spaces.has(spaceKey(space)));
			const onSpace = (index: number) => setWorking({ doing: "Reviewing", spaces: named, index });
			const shares = await reviewSpaces(
				{ spaces: named, teamId: chosen.teamId },
				{ calls, run, onSpace },
			);
			return { ...chosen, name: "review", shares, selected: firstSelection(shares) };
		});
	const save = (reviewed: Review, adminDevicesUpgraded: boolean) =>
		work(reviewed, async (chosen) => {
			const shares = selectedShares(reviewed.shares, reviewed.selected);
			const named = shares.map(({ space }) => space);
			const onSpace = (index: number) => setWorking({ doing: "Saving", spaces: named, index });
			const outcome = await saveShares(shares, { calls, run, adminDevicesUpgraded, onSpace });
			const isRefused = outcome.saved.length === 0 && outcome.stopped?.isRefusal;
			if (!isRefused) onSaved();
			return { ...chosen, name: "result", outcome, leftOut: leftOutOf(reviewed) };
		});
	return {
		...{ step, setStep, working, progress, spaces, groupId, setGroupId, review, save },
		/** Reads the group's Teams again. */
		reload: () => setAttempt((last) => last + 1),
	};
}

type Flow = ReturnType<typeof useShareSpaces>;

/**
 * For a dialog that closes while a save waits. The save may be under way again by then, so the page
 * says what is known of each Space. Returns whether there was a save.
 */
function leaveUnconfirmed({ working }: Flow): boolean {
	if (working?.doing !== "Saving") return false;
	const { spaces, index } = working;
	const saved = spaces.slice(0, index);
	const notStarted = spaces.slice(index + 1);
	const parts = [
		...(saved.length > 0 ? [`Shared with the Team: ${spaceNames(saved)}.`] : []),
		`Couldn't confirm: ${spaceNames(spaces.slice(index, index + 1))}. Check the Space on the Sharing tab.`,
		...(notStarted.length > 0 ? [`Not started: ${spaceNames(notStarted)}.`] : []),
	];
	showGlobalNotice(parts.join(" "), "warning");
	return true;
}

function ChooseStep({
	step,
	flow,
	groupIds,
}: {
	step: Choose;
	flow: Flow;
	groupIds: readonly string[];
}) {
	const radio = useId();
	const groupField = useId();
	const busy = flow.working !== null;
	if (step.teams.length === 0)
		return <p>No Teams are connected to this group. Set up a Team on the Sharing tab first.</p>;
	return (
		<>
			{groupIds.length > 1 ? (
				<div className="space-access-device">
					<label htmlFor={groupField}>Group</label>
					<NativeSelect
						id={groupField}
						disabled={busy}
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
			) : null}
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
						<span>
							<Name name={space.name} />
						</span>
					</label>
				))}
			</fieldset>
			<button
				className="settings-button"
				disabled={busy || !step.teamId || step.spaces.size === 0}
				onClick={() => void flow.review(step)}
				type="button"
			>
				{busy ? "Reviewing…" : "Review changes"}
			</button>
		</>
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
						<span>
							<Name name={space.name} />
						</span>
					</label>
				) : (
					<Name name={space.name} />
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
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => heading.current?.focus(), []);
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
}: {
	title: string;
	spaces: readonly { space: ManagedSpace; reason?: string }[];
}) {
	if (spaces.length === 0) return null;
	return (
		<div>
			<strong>{title}</strong>
			<ul>
				{spaces.map(({ space, reason }) => (
					<li key={spaceKey(space)}>
						<Name name={space.name} />
						{reason ? `: ${reason}` : ""}
					</li>
				))}
			</ul>
		</div>
	);
}

const named = (spaces: readonly ManagedSpace[]) => spaces.map((space) => ({ space }));

function ResultStep({ step, flow }: { step: Result; flow: Flow }) {
	const status = useRef<HTMLDivElement>(null);
	useEffect(() => status.current?.focus(), []);
	const { saved, stopped, notStarted } = step.outcome;
	const stoppedAt = stopped ? [{ space: stopped.space, reason: stopped.message }] : [];
	const rest = [...(stopped ? [stopped.space] : []), ...notStarted];
	return (
		<>
			<div ref={status} role={stopped ? "alert" : "status"} tabIndex={-1}>
				<SpaceList spaces={named(saved)} title="Shared" />
				<SpaceList
					spaces={stoppedAt}
					title={stopped?.isRefusal ? "Not shared" : "May or may not be shared"}
				/>
				<SpaceList spaces={named(notStarted)} title="Not started" />
				<SpaceList spaces={step.leftOut} title="Left out" />
			</div>
			{rest.length > 0 ? (
				<button
					className="settings-button"
					disabled={flow.working !== null}
					onClick={() => void flow.review({ ...step, spaces: new Set(rest.map(spaceKey)) })}
					type="button"
				>
					Review remaining Spaces
				</button>
			) : null}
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
			return <ChooseStep flow={flow} groupIds={groupIds} step={step} />;
		case "review":
			return <ReviewStep flow={flow} step={step} />;
		case "result":
			return <ResultStep flow={flow} step={step} />;
		case "failed":
			return (
				<>
					<p role="alert">{step.message}</p>
					<button
						className="settings-button"
						onClick={() =>
							step.chosen ? flow.setStep({ ...step.chosen, name: "choose" }) : flow.reload()
						}
						type="button"
					>
						{step.chosen ? "Back" : "Try again"}
					</button>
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
		if (leaveUnconfirmed(flow)) onSaved();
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
