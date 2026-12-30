/**
 * Sharing a Project in an adopted group. A Project that has a Space opens that Space's access
 * dialog. One that doesn't gets a Space with no members, then who has access, then its record.
 */
import { type ComponentChildren, render } from "preact";
import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import { DialogCloseButton } from "../../components/primitives/dialog-close-button";
import { RadixDialog } from "../../components/primitives/radix-dialog";
import { loadAdoptedGroups } from "../../lib/adopted-group";
import type { Follow } from "../../lib/api/admin-work";
import {
	addNewRecord,
	type NewSpaceStart,
	previewNewAccess,
	previewNewRecord,
	type RecordAdded,
	type ShareStart,
	saveNewAccess,
	startProjectShare,
} from "../../lib/api/new-project";
import {
	type DetectedRemote,
	loadDetectedRemotes,
	type ProjectRecordPreview,
} from "../../lib/api/project-records";
import { type ManagedSpace, SpaceAccessError } from "../../lib/api/space-access";
import { showGlobalNotice } from "../../lib/notice";
import { AdminWorkProgress, useAdminWork } from "../admin-work-progress";
import {
	type AccessCalls,
	AccessSteps,
	FiledProjects,
	leaveUnconfirmed,
	SpaceAccessDialog,
	useSpaceAccess,
} from "../space-access-dialog";
import { heldLabel, RemoteInput, RemoteList, useRemoteEntry } from "./ProjectRecordDialogs";
import { openChooseSpace } from "./ProjectSpaceCell";
import { previewSections, previewWarnings, unconfirmedMessage } from "./project-record-copy";
import {
	type RecordDraft,
	refreshProjectRecords,
	spaceLabel,
	spacesEditable,
} from "./project-record-state";

/** Whether this device shares Projects through the coordinator: an admin of an adopted group. */
export function useAdoptedSharing(): boolean {
	const admin = spacesEditable();
	const [adopted, setAdopted] = useState(false);
	useEffect(() => {
		if (!admin) return;
		const read = new AbortController();
		void loadAdoptedGroups({ signal: read.signal }).then(({ all }) => {
			if (!read.signal.aborted) setAdopted(all);
		});
		return () => read.abort();
	}, [admin]);
	return admin && adopted;
}

const messageFor = (error: unknown) =>
	error instanceof SpaceAccessError
		? error.message
		: "Couldn't finish the request. Reload the page.";

function Frame(props: {
	title: string;
	busy: boolean;
	/** Set when the change waits, and the dialog can close although it is busy. */
	isWaiting?: boolean;
	onClose: () => void;
	children: ComponentChildren;
}) {
	const titleId = useId();
	// A save in progress is waited for, so that its result is seen.
	const isLocked = props.busy && !props.isWaiting;
	const close = () => {
		if (!isLocked) props.onClose();
	};
	return (
		<RadixDialog
			ariaLabelledby={titleId}
			contentClassName="modal"
			contentId="shareProjectDialog"
			onOpenChange={(open) => {
				if (!open) close();
			}}
			open
			overlayClassName="modal-backdrop"
			overlayId="shareProjectBackdrop"
		>
			<div className="modal-card sync-dialog-card">
				<div className="modal-header">
					<h2 id={titleId}>{props.title}</h2>
					<DialogCloseButton ariaLabel="Close" disabled={isLocked} onClick={close} />
				</div>
				<div aria-busy={props.busy} className="modal-body">
					{props.children}
				</div>
			</div>
		</RadixDialog>
	);
}

/** Refusals that the admin settles by seeing who has access to the new Space. */
const ACCESS_REFUSALS = new Set([
	"space_access_destination_changed",
	"space_access_access_unconfirmed",
]);

/** Ways out of this dialog, to the screen that settles what stopped it. */
interface Exits {
	checkAccess: (space: ManagedSpace) => void;
	editRemotes: () => void;
}

function CheckAccess({ code, onCheck }: { code: string | undefined; onCheck: () => void }) {
	if (!code || !ACCESS_REFUSALS.has(code)) return null;
	return (
		<button className="settings-button" onClick={onCheck} type="button">
			Check who has access
		</button>
	);
}

type RecordStep =
	| { name: "remotes"; error?: string; code?: string; projects?: readonly string[] }
	| { name: "review"; preview: ProjectRecordPreview }
	/** `earlierRemotes`: an earlier save added it, with these remotes and not the ones sent now. */
	| { name: "added"; earlierRemotes?: readonly string[] };

const addedStep = (added: RecordAdded): RecordStep => ({
	name: "added",
	earlierRemotes: added.result === "recorded_earlier" ? added.approvedRemotes : undefined,
});

function useNewRecord(setupId: string, projectName: string) {
	const [step, setStep] = useState<RecordStep>({ name: "remotes" });
	// Held here, so that the chosen remotes outlast Back and a failed save.
	const [draft, setDraft] = useState<RecordDraft>({
		projectName,
		scopeId: null,
		approvedRemotes: [],
	});
	const [busy, setBusy] = useState(false);
	const { progress, run: runWork } = useAdminWork();
	const run = async (work: (follow: Follow) => Promise<RecordStep>) => {
		setBusy(true);
		let next: RecordStep;
		try {
			next = await runWork(work);
		} catch (error) {
			const refusal = error instanceof SpaceAccessError ? error : undefined;
			const { projects, code } = refusal ?? {};
			next = { name: "remotes", error: messageFor(error), code, projects };
		}
		setStep(next);
		setBusy(false);
		if (next.name === "added") void refreshProjectRecords();
	};
	return {
		step,
		busy,
		/** The only request that the review sends is the save. */
		adding: busy && step.name === "review",
		progress,
		draft,
		setDraft,
		back: () => setStep({ name: "remotes" }),
		review: (remotes: string[]) =>
			run(async (follow) => {
				const review = await previewNewRecord(setupId, remotes, follow);
				return "result" in review ? addedStep(review) : { name: "review", ...review };
			}),
		add: (preview: ProjectRecordPreview) =>
			run(async (follow) => addedStep(await addNewRecord(setupId, preview, follow))),
	};
}

type RecordFlow = ReturnType<typeof useNewRecord>;

function RemoteChoice({ projectName, flow }: { projectName: string; flow: RecordFlow }) {
	const { draft, setDraft } = flow;
	const [detected, setDetected] = useState<DetectedRemote[]>([]);
	const remote = useRemoteEntry(draft, setDraft);
	useEffect(() => {
		loadDetectedRemotes(projectName).then(setDetected, () => setDetected([]));
	}, [projectName]);
	const review = () => {
		// A remote typed but not yet added with Enter is part of the change too.
		const committed = remote.commit();
		if (committed) void flow.review(committed.approvedRemotes);
	};
	return (
		<>
			<section aria-labelledby="projectRecordRemotesHeading">
				<h3 id="projectRecordRemotesHeading">Approved remotes</h3>
				<RemoteList
					approved={draft.approvedRemotes}
					detected={detected}
					onChange={(approvedRemotes) => setDraft({ ...draft, approvedRemotes })}
					unknownRemoteMemories={0}
				/>
				<RemoteInput
					error={remote.error}
					onAdd={remote.add}
					onInput={remote.setValue}
					value={remote.value}
				/>
			</section>
			<button
				className="settings-button sync-dialog-confirm"
				disabled={flow.busy}
				onClick={review}
				type="button"
			>
				{flow.busy ? "Previewing…" : "Preview change"}
			</button>
		</>
	);
}

interface RecordReviewProps {
	preview: ProjectRecordPreview;
	spaceName: string;
	flow: RecordFlow;
}

function RecordReview({ preview, spaceName, flow }: RecordReviewProps) {
	const label = (scopeId: string | null) =>
		scopeId === preview.proposed.scope_id ? spaceName : spaceLabel(scopeId, {});
	const held = heldLabel(preview);
	return (
		<>
			{previewSections(preview).map((section) => (
				<section key={section.heading}>
					<h3>{section.heading}</h3>
					<ul>
						{section.rows.map((row) => (
							<li key={row}>{row}</li>
						))}
					</ul>
				</section>
			))}
			{previewWarnings(preview, label).map((warning) => (
				<p className="project-record-warning" key={warning} role="status">
					{warning}
				</p>
			))}
			<div className="peer-actions">
				<button className="settings-button" disabled={flow.busy} onClick={flow.back} type="button">
					Back
				</button>
				<button
					className="settings-button sync-dialog-confirm"
					disabled={flow.busy || held !== null}
					onClick={() => void flow.add(preview)}
					type="button"
				>
					{held ?? (flow.busy ? "Adding…" : `Add ${preview.project_name}`)}
				</button>
			</div>
		</>
	);
}

interface NewRecordProps {
	projectName: string;
	setup: NewSpaceStart["setup"];
	flow: RecordFlow;
	exits: Exits;
}

interface EarlierSaveProps {
	projectName: string;
	spaceName: string;
	remotes: readonly string[];
	onEdit: () => void;
}

function EarlierSave({ projectName, spaceName, remotes, onEdit }: EarlierSaveProps) {
	const added = `Your earlier save added ${projectName} to ${spaceName}`;
	return (
		<div role="status">
			{remotes.length === 0 ? (
				<p>{added} with no approved remotes.</p>
			) : (
				<>
					<p>{added} with these approved remotes:</p>
					<ul>
						{remotes.map((remote) => (
							<li key={remote}>
								<code>{remote}</code>
							</li>
						))}
					</ul>
				</>
			)}
			<p>The remotes you just chose weren't saved.</p>
			<p>To change the approved remotes, choose Edit approved remotes.</p>
			<button className="settings-button" onClick={onEdit} type="button">
				Edit approved remotes
			</button>
		</div>
	);
}

function NewRecord({ projectName, setup, flow, exits }: NewRecordProps) {
	const { step } = flow;
	if (step.name === "added" && step.earlierRemotes)
		return (
			<EarlierSave
				onEdit={exits.editRemotes}
				projectName={projectName}
				remotes={step.earlierRemotes}
				spaceName={setup.name}
			/>
		);
	if (step.name === "added")
		return (
			<p role="status">
				{projectName} added to {setup.name}. Each device moves its memories on its next sync.
			</p>
		);
	const saved = (
		<p className="small">
			Saved on the coordinator: the Space {setup.name} and who has access to it.
		</p>
	);
	if (step.name === "review")
		return (
			<>
				{saved}
				<RecordReview flow={flow} preview={step.preview} spaceName={setup.name} />
			</>
		);
	return (
		<>
			{step.error ? <p role="alert">{step.error}</p> : null}
			{step.projects ? <FiledProjects projects={step.projects} /> : null}
			<CheckAccess code={step.code} onCheck={() => exits.checkAccess(setup.space)} />
			{saved}
			<RemoteChoice flow={flow} projectName={projectName} />
		</>
	);
}

/** The access steps for the new Space. Starting again asks the server for a Space again. */
function useNewSpaceCalls(projectName: string, started: NewSpaceStart) {
	const current = useRef<{ start: NewSpaceStart; used: boolean }>({ start: started, used: false });
	const calls = useMemo<AccessCalls>(
		() => ({
			async load(follow) {
				if (current.current.used) {
					const next = await startProjectShare(projectName, follow);
					if (!("setup" in next))
						throw new SpaceAccessError(
							"This Project has a Space now. Close this, then share it again.",
						);
					current.current.start = next;
				}
				current.current.used = true;
				return current.current.start.access;
			},
			preview: (edit, follow) => previewNewAccess(current.current.start.setup.id, edit, follow),
			commit: (change, follow) => saveNewAccess(current.current.start.setup.id, change, follow),
		}),
		[projectName],
	);
	return { calls, setup: () => current.current.start.setup };
}

interface NewProjectProps {
	projectName: string;
	started: NewSpaceStart;
	onClose: () => void;
	exits: Exits;
}

function NewProjectDialog({ projectName, started, onClose, exits }: NewProjectProps) {
	const { calls, setup } = useNewSpaceCalls(projectName, started);
	const access = useSpaceAccess(calls, () => undefined);
	const record = useNewRecord(setup().id, projectName);
	const saved = access.step.name === "saved";
	const progress = access.progress ?? record.progress;
	const close = () => {
		leaveUnconfirmed(access, setup().name);
		if (record.adding) {
			showGlobalNotice(unconfirmedMessage(projectName), "warning");
			void refreshProjectRecords();
		}
		onClose();
	};
	return (
		<Frame
			busy={access.busy || record.busy}
			isWaiting={progress?.isWaiting}
			onClose={close}
			title={`Share ${projectName}`}
		>
			<p>Every Project named {projectName} uses this Space.</p>
			{saved ? (
				<NewRecord exits={exits} flow={record} projectName={projectName} setup={setup()} />
			) : (
				<>
					<AccessSteps flow={access} />
					{access.step.name === "failed" ? (
						<>
							<p className="small">Saved on the coordinator: the Space {setup().name}.</p>
							<CheckAccess
								code={access.step.code}
								onCheck={() => exits.checkAccess(setup().space)}
							/>
						</>
					) : null}
				</>
			)}
			<AdminWorkProgress progress={progress} />
		</Frame>
	);
}

/** What the admin sees before changing the access of a Space that already has Projects. */
const filedNote = (projects: string[]) => (
	<>
		<FiledProjects projects={projects} />
		{projects.length > 1 ? (
			<p className="small">A change in access applies to every Project in the Space.</p>
		) : null}
	</>
);

function ShareProjectDialog({
	projectName,
	onClose,
	onEditRemotes,
}: {
	projectName: string;
	onClose: () => void;
	onEditRemotes: () => void;
}) {
	const [start, setStart] = useState<ShareStart | { error: string } | null>(null);
	/** The new Space whose access dialog takes this dialog's place. */
	const [checking, setChecking] = useState<ManagedSpace | null>(null);
	const { progress, run } = useAdminWork();
	useEffect(() => {
		void run((follow) => startProjectShare(projectName, follow)).then(setStart, (error) =>
			setStart({ error: messageFor(error) }),
		);
	}, [projectName]);
	if (checking)
		return <SpaceAccessDialog onClose={onClose} onSaved={() => undefined} target={checking} />;
	if (start && "existing" in start) {
		const { space, projects } = start.existing;
		return (
			<SpaceAccessDialog
				note={filedNote(projects)}
				onClose={onClose}
				onSaved={() => undefined}
				target={space}
			/>
		);
	}
	if (start && "setup" in start)
		return (
			<NewProjectDialog
				exits={{ checkAccess: setChecking, editRemotes: onEditRemotes }}
				onClose={onClose}
				projectName={projectName}
				started={start}
			/>
		);
	return (
		<Frame
			busy={!start}
			isWaiting={progress?.isWaiting}
			onClose={onClose}
			title={`Share ${projectName}`}
		>
			{start && "error" in start ? (
				<p role="alert">{start.error}</p>
			) : (
				<p role="status">Loading the Space…</p>
			)}
			<AdminWorkProgress progress={progress} />
		</Frame>
	);
}

/** Its own mount, so that the inventory rendering again doesn't close it. */
export function openShareProject(projectName: string, trigger: HTMLElement): void {
	const mount = document.createElement("div");
	document.body.append(mount);
	const close = () => {
		render(null, mount);
		mount.remove();
		trigger.focus();
	};
	const editRemotes = () => {
		close();
		void openChooseSpace(projectName, { trigger });
	};
	render(
		<ShareProjectDialog onClose={close} onEditRemotes={editRemotes} projectName={projectName} />,
		mount,
	);
}
