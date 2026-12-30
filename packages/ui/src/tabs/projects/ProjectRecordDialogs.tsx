import { useEffect, useState } from "preact/hooks";
import { NativeSelect } from "../../components/primitives/native-select";
import { RadixDialog } from "../../components/primitives/radix-dialog";
import {
	applyProjectRecord,
	type DetectedRemote,
	loadDetectedRemotes,
	type ProjectRecordPreview,
	previewProjectRecord,
} from "../../lib/api/project-records";
import { showGlobalNotice } from "../../lib/notice";
import {
	accessChangedMessage,
	appliedMessage,
	CONFLICT_MESSAGE,
	COORDINATOR_OUTDATED_MESSAGE,
	changeKind,
	confirmLabel,
	looksLikeGitRemote,
	memoryCount,
	olderClientMessage,
	previewSections,
	previewTitle,
	previewWarnings,
	spaceGoneMessage,
	UNNAMED_OLDER_CLIENT_MESSAGE,
	UNREACHABLE_MESSAGE,
	UPDATE_REQUIRED_MESSAGE,
	unchangedMessage,
	unconfirmedMessage,
	unknownRemoteRow,
	unverifiedMessage,
} from "./project-record-copy";
import {
	projectRecordsState,
	type RecordDraft,
	recordDialog,
	refreshProjectRecords,
	returnFocusToDialogTrigger,
	spaceLabel,
} from "./project-record-state";

type Labels = { scopeLabels: Record<string, string> };

const close = () => {
	recordDialog.value = null;
};

function errorCode(error: unknown): string {
	return error instanceof Error ? error.message : "";
}

function RecordDialogFrame(props: {
	id: string;
	title: string;
	children: preact.ComponentChildren;
	footer: preact.ComponentChildren;
	busy: boolean;
}) {
	return (
		<RadixDialog
			ariaLabelledby={`${props.id}-title`}
			contentClassName="modal"
			contentId={props.id}
			onCloseAutoFocus={(event) => {
				// Choose Space hands over to its preview: focus moves on only when no dialog follows.
				event.preventDefault();
				if (recordDialog.value === null) returnFocusToDialogTrigger();
			}}
			onOpenChange={(open) => {
				if (!open && !props.busy) close();
			}}
			open
			overlayClassName="modal-backdrop"
			overlayId={`${props.id}-backdrop`}
		>
			<div className="modal-card sync-dialog-card">
				<div className="modal-header">
					<h2 id={`${props.id}-title`}>{props.title}</h2>
				</div>
				<div aria-busy={props.busy} className="modal-body">
					{props.children}
				</div>
				<div className="modal-footer">{props.footer}</div>
			</div>
		</RadixDialog>
	);
}

/** The approved remotes, then the detected ones the record does not approve yet. */
export function RemoteList(props: {
	approved: string[];
	detected: DetectedRemote[];
	unknownRemoteMemories: number;
	onChange: (remotes: string[]) => void;
}) {
	const unapproved = props.detected.filter((item) => !props.approved.includes(item.remote));
	return (
		<ul className="project-record-remotes">
			{props.approved.length === 0 ? <li className="tertiary">No approved remotes</li> : null}
			{props.approved.map((remote) => (
				<li key={remote}>
					<span className="mono">{remote}</span>
					<button
						className="settings-button"
						onClick={() => props.onChange(props.approved.filter((item) => item !== remote))}
						type="button"
					>
						Remove
					</button>
				</li>
			))}
			{unapproved.map((item) => (
				<li key={item.remote}>
					<span className="mono">{`${item.remote} · ${memoryCount(item.memories)}`}</span>
					<button
						className="settings-button"
						onClick={() => props.onChange([...props.approved, item.remote])}
						type="button"
					>
						Approve
					</button>
				</li>
			))}
			{props.unknownRemoteMemories > 0 ? (
				<li>
					<span>{unknownRemoteRow(props.unknownRemoteMemories)}</span>
				</li>
			) : null}
		</ul>
	);
}

export function RemoteInput(props: {
	error: string | null;
	value: string;
	onInput: (value: string) => void;
	onAdd: () => void;
}) {
	return (
		<label className="field">
			<input
				aria-invalid={props.error ? true : undefined}
				aria-labelledby="projectRecordRemotesHeading"
				className="sync-dialog-input"
				onInput={(event) => props.onInput(event.currentTarget.value)}
				onKeyDown={(event) => {
					if (event.key !== "Enter") return;
					event.preventDefault();
					props.onAdd();
				}}
				placeholder="git@example.com:team/garden.git"
				type="text"
				value={props.value}
			/>
			{props.error ? <span role="alert">{props.error}</span> : null}
		</label>
	);
}

async function submitPreview(
	draft: RecordDraft,
	labels: Labels,
	setRemoteError: (error: string | null) => void,
): Promise<void> {
	try {
		const preview = await previewProjectRecord(draft);
		if (!preview.unchanged) {
			recordDialog.value = { kind: "preview", draft, preview };
			return;
		}
		showGlobalNotice(
			unchangedMessage(draft.projectName, spaceLabel(draft.scopeId, labels.scopeLabels)),
		);
		close();
	} catch (error) {
		const code = errorCode(error);
		if (code === "invalid_remote") return setRemoteError("Not a Git remote URL");
		const space = spaceLabel(draft.scopeId, labels.scopeLabels);
		showGlobalNotice(
			code === "space_not_found" ? spaceGoneMessage(space) : UNREACHABLE_MESSAGE,
			"warning",
		);
	}
}

/**
 * The remote typed in the field. `commit` adds it to the draft and returns the draft with it, the
 * draft as it is when the field is empty, or null when the text is not a Git remote URL.
 */
export function useRemoteEntry(draft: RecordDraft, setDraft: (draft: RecordDraft) => void) {
	const [value, setValue] = useState("");
	const [error, setError] = useState<string | null>(null);
	const commit = (): RecordDraft | null => {
		const remote = value.trim();
		if (!remote) return draft;
		if (!looksLikeGitRemote(remote)) {
			setError("Not a Git remote URL");
			return null;
		}
		const next = { ...draft, approvedRemotes: [...new Set([...draft.approvedRemotes, remote])] };
		setError(null);
		setValue("");
		setDraft(next);
		return next;
	};
	// Enter on an empty field still says it is not a remote.
	const add = () => (value.trim() ? void commit() : setError("Not a Git remote URL"));
	return { value, setValue, error, setError, commit, add };
}

function ChooseSpaceDialog({
	draft: initial,
	scopeLabels,
	unknownRemoteMemories,
}: Labels & { draft: RecordDraft; unknownRemoteMemories: number }) {
	const [draft, setDraft] = useState(initial);
	const [detected, setDetected] = useState<DetectedRemote[]>([]);
	const remote = useRemoteEntry(draft, setDraft);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		loadDetectedRemotes(initial.projectName).then(setDetected, () => setDetected([]));
	}, [initial.projectName]);
	const state = projectRecordsState.value;
	const scopes = state.status === "ready" ? state.list.scopes : [];
	const preview = async () => {
		// A remote typed but not yet added with Enter is part of the change too.
		const committed = remote.commit();
		if (!committed) return;
		setBusy(true);
		await submitPreview(committed, { scopeLabels }, remote.setError);
		setBusy(false);
	};
	const footer = (
		<>
			<button className="settings-button" disabled={busy} onClick={close} type="button">
				Cancel
			</button>
			<button
				className="settings-button sync-dialog-confirm"
				disabled={busy}
				onClick={() => void preview()}
				type="button"
			>
				Preview change
			</button>
		</>
	);
	return (
		<RecordDialogFrame
			busy={busy}
			footer={footer}
			id="projectRecordChooseDialog"
			title={`Choose Space for ${draft.projectName}`}
		>
			<label className="field" htmlFor="projectRecordSpace">
				<span>Space</span>
				<NativeSelect
					id="projectRecordSpace"
					onChange={(event) => setDraft({ ...draft, scopeId: event.currentTarget.value || null })}
					value={draft.scopeId ?? ""}
				>
					<option value="">This device only</option>
					{scopes.map((scope) => (
						<option key={scope.scope_id} value={scope.scope_id}>
							{scope.label}
						</option>
					))}
				</NativeSelect>
			</label>
			<section aria-labelledby="projectRecordRemotesHeading">
				<h3 id="projectRecordRemotesHeading">Approved remotes</h3>
				<RemoteList
					approved={draft.approvedRemotes}
					detected={detected}
					onChange={(approvedRemotes) => setDraft({ ...draft, approvedRemotes })}
					unknownRemoteMemories={unknownRemoteMemories}
				/>
				<RemoteInput
					error={remote.error}
					onAdd={remote.add}
					onInput={remote.setValue}
					value={remote.value}
				/>
			</section>
		</RecordDialogFrame>
	);
}

/**
 * An older client joined an affected Space after the preview. A fresh preview names it, and the
 * dialog shows that preview with its confirmation waiting.
 */
async function showOlderClients(draft: RecordDraft): Promise<boolean> {
	try {
		const preview = await previewProjectRecord(draft);
		if (preview.older_clients.length === 0) return false;
		showGlobalNotice(olderClientMessage(preview), "warning");
		recordDialog.value = { kind: "preview", draft, preview };
		return true;
	} catch {
		return false;
	}
}

async function submitApply(
	preview: ProjectRecordPreview,
	draft: RecordDraft,
	space: string,
): Promise<void> {
	const project = preview.project_name;
	try {
		const result = await applyProjectRecord(preview);
		showGlobalNotice(
			result === "unchanged"
				? unchangedMessage(project, space)
				: appliedMessage(changeKind(preview), project, space),
		);
	} catch (error) {
		const code = errorCode(error);
		if (code === "older_clients" && (await showOlderClients(draft))) return;
		const messages: Record<string, string> = {
			older_clients: UNNAMED_OLDER_CLIENT_MESSAGE,
			project_record_conflict: CONFLICT_MESSAGE(project),
			project_record_recipients_changed: accessChangedMessage(project),
			project_record_recipients_unverified: unverifiedMessage(project),
			coordinator_outdated: COORDINATOR_OUTDATED_MESSAGE,
			project_record_unconfirmed: unconfirmedMessage(project),
			codemem_update_required: UPDATE_REQUIRED_MESSAGE,
			space_not_found: spaceGoneMessage(space),
		};
		showGlobalNotice(messages[code] ?? UNREACHABLE_MESSAGE, "warning");
	}
	close();
	void refreshProjectRecords();
}

/** Why the change can't be confirmed yet, as the button's label, or null when it can be. */
export function heldLabel(preview: ProjectRecordPreview): string | null {
	if (preview.older_clients.length > 0) return "Waiting for updates";
	return preview.recipients_verified ? null : "Change unavailable";
}

function PreviewDialog({
	draft,
	preview,
	scopeLabels,
}: Labels & { draft: RecordDraft; preview: ProjectRecordPreview }) {
	const [busy, setBusy] = useState(false);
	const label = (scopeId: string | null) => spaceLabel(scopeId, scopeLabels);
	const kind = changeKind(preview);
	const project = preview.project_name;
	const target = label(preview.proposed.scope_id);
	const held = heldLabel(preview);
	const warnings = previewWarnings(preview, label);
	const apply = async () => {
		setBusy(true);
		await submitApply(preview, draft, target);
		setBusy(false);
	};
	const footer = (
		<>
			<button className="settings-button" disabled={busy} onClick={close} type="button">
				Cancel
			</button>
			<button
				className={`settings-button sync-dialog-confirm${kind === "stop" ? " danger" : ""}`}
				disabled={busy || held !== null}
				onClick={() => void apply()}
				type="button"
			>
				{held ?? confirmLabel(kind, project)}
			</button>
		</>
	);
	return (
		<RecordDialogFrame
			busy={busy}
			footer={footer}
			id="projectRecordPreviewDialog"
			title={previewTitle(kind, project, target)}
		>
			<p>{`${label(preview.current?.scope_id ?? null)} → ${target}`}</p>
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
			{warnings.map((warning) => (
				<p className="project-record-warning" key={warning} role="status">
					{warning}
				</p>
			))}
		</RecordDialogFrame>
	);
}

/** The record dialog open over the Projects tab, if any. */
export function ProjectRecordDialogHost({ scopeLabels }: Labels) {
	const dialog = recordDialog.value;
	if (!dialog) return null;
	if (dialog.kind === "choose")
		return (
			<ChooseSpaceDialog
				draft={dialog.draft}
				key={`choose:${dialog.draft.projectName}`}
				scopeLabels={scopeLabels}
				unknownRemoteMemories={dialog.unknownRemoteMemories ?? 0}
			/>
		);
	return (
		<PreviewDialog
			draft={dialog.draft}
			key={`preview:${dialog.preview.older_clients.length}`}
			preview={dialog.preview}
			scopeLabels={scopeLabels}
		/>
	);
}
