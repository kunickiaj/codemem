import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { DialogCloseButton } from "../../../components/primitives/dialog-close-button";
import { RadixDialog, RadixDialogTitle } from "../../../components/primitives/radix-dialog";
import { TextArea } from "../../../components/primitives/text-area";
import {
	CONFLICTING_PROJECT_NAMES,
	CorrectionError,
	type MemoryCorrection,
	NO_MATCHING_PROJECT_RECORD,
	requestMemoryCorrection,
} from "../../../lib/api/memories";
import { formatDate } from "../../../lib/format";
import { showGlobalNotice } from "../../../lib/notice";

type Props = {
	memoryId: number;
	memory: MemoryCorrection;
	title: string;
	onClose: () => void;
	restoreFocus: () => void;
	onSaved: () => Promise<void>;
};

// Textareas collapse CRLF to LF. The server compares offsets against the untouched body.
function originalOffset(body: string, offset: number) {
	let result = offset;
	for (let i = body.indexOf("\r\n"); i >= 0 && i < result; i = body.indexOf("\r\n", i + 2)) {
		result++;
	}
	return result;
}

function Change({ before, after }: { before: string; after: string }) {
	return (
		<dl className="correction-change">
			<dt>Before</dt>
			<dd dir="auto">{before}</dd>
			<dt>After</dt>
			<dd dir="auto">{after}</dd>
		</dl>
	);
}

function History({ history }: Pick<MemoryCorrection, "history">) {
	return (
		<details className="correction-history">
			<summary>Recent corrections on this device ({history.length})</summary>
			{!history.length && <div className="small">No corrections yet.</div>}
			{history.map((change, index) => (
				<div key={`${change.changedAt}-${index}`}>
					<time className="small" dateTime={change.changedAt}>
						{formatDate(change.changedAt)}
					</time>
					<Change {...change} />
				</div>
			))}
		</details>
	);
}

function useCorrectionSave(props: Props) {
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const save = async (draft: { start: number; end: number; replacement: string }) => {
		if (saving) return;
		setSaving(true);
		const { body, revision, visibility, audience } = props.memory;
		try {
			const saved = await requestMemoryCorrection(props.memoryId, {
				edit: { body, revision, visibility, audienceToken: audience?.token, ...draft },
			});
			if (!saved)
				throw new CorrectionError("You can no longer edit this memory. Refresh the Feed.");
		} catch (cause) {
			setError(
				cause instanceof CorrectionError
					? cause.message
					: "Couldn’t confirm the save. Reopen the memory to check its history.",
			);
			setSaving(false);
			return;
		}
		props.onClose();
		showGlobalNotice("Correction saved.");
		await props.onSaved();
	};
	return { saving, error, save, clearError: () => setError("") };
}

function useDraft(body: string) {
	// Back remounts the textarea. Its offsets use normalized line endings, unlike the saved draft.
	const selection = useRef<[number, number, HTMLTextAreaElement["selectionDirection"]] | null>(
		null,
	);
	const [{ start, end }, setRange] = useState({ start: 0, end: 0 });
	const [replacement, setReplacement] = useState("");
	const before = body.slice(start, end);
	const select = (field: HTMLTextAreaElement) => {
		selection.current = [field.selectionStart, field.selectionEnd, field.selectionDirection];
		setRange({
			start: originalOffset(body, field.selectionStart),
			end: originalOffset(body, field.selectionEnd),
		});
	};
	let problem = "";
	if (replacement && !replacement.trim()) problem = "Enter text other than spaces.";
	else if (replacement && before === replacement) problem = "Enter different text.";
	else if (replacement.length > 4096) problem = "Use at most 4,096 characters.";
	else if (body.length - before.length + replacement.length > 65536)
		problem = "Shorten the corrected memory to 65,536 characters or fewer.";
	const valid = Boolean(before && replacement && !problem);
	return {
		before,
		select,
		selection,
		setReplacement,
		problem,
		valid,
		draft: { start, end, replacement },
	};
}

function Editor({ body, edit }: { body: string; edit: ReturnType<typeof useDraft> }) {
	return (
		<>
			<label className="field" htmlFor="correctionBody">
				Select the text to correct
				<TextArea
					id="correctionBody"
					readOnly
					spellcheck={false}
					rows={6}
					value={body}
					onKeyUp={(event) => edit.select(event.currentTarget)}
					onPointerUp={(event) => edit.select(event.currentTarget)}
					onSelect={(event) => edit.select(event.currentTarget)}
				/>
			</label>
			{edit.before && (
				<div className="correction-selection">
					<span className="small">Selected text</span>
					<div dir="auto">{edit.before}</div>
				</div>
			)}
			<label className="field" htmlFor="correctionReplacement">
				Replacement text
				<TextArea
					id="correctionReplacement"
					rows={3}
					spellcheck={false}
					value={edit.draft.replacement}
					onInput={(event) => edit.setReplacement(event.currentTarget.value)}
				/>
			</label>
			{edit.problem && <div role="alert">{edit.problem}</div>}
		</>
	);
}

function Audience({ audience }: Pick<MemoryCorrection, "audience">) {
	if (!audience) return <>This memory will stay private.</>;
	if (audience.devices === 0)
		return (
			<>
				{audience.space && (
					<>
						Space: <bdi>{audience.space}</bdi>.{" "}
					</>
				)}
				No current sync recipients.
			</>
		);
	const devices = `${audience.devices} ${audience.devices === 1 ? "device" : "devices"}`;
	const hold = audience.held ? " Sync is on hold." : "";
	if (audience.space === null)
		return (
			<>
				Direct sync: {devices} paired for this project.{hold}
			</>
		);
	return (
		<>
			Space: <bdi>{audience.space}</bdi>. Potential recipients: {devices} besides this one.{hold}
		</>
	);
}

function Review({ edit }: { edit: ReturnType<typeof useDraft> }) {
	return (
		<>
			<Change before={edit.before} after={edit.draft.replacement} />
			<div>Future recall will use the corrected text. The rest of the memory stays the same.</div>
			<div className="small">
				Correction history stays on this device until you delete the memory.
			</div>
		</>
	);
}

/** Why the memory can't be corrected, or null when it can. No record settles two names. */
function refusal(audience: MemoryCorrection["audience"]): string | null {
	if (audience?.projectsConflict) return CONFLICTING_PROJECT_NAMES;
	return audience?.needsProjectConfirmation ? NO_MATCHING_PROJECT_RECORD : null;
}

function DraftStep({
	memory,
	edit,
	review,
}: {
	memory: MemoryCorrection;
	edit: ReturnType<typeof useDraft>;
	review: boolean;
}) {
	if (review) return <Review edit={edit} />;
	const refused = refusal(memory.audience);
	return (
		<>
			{refused && (
				// Takes the focus the editor would get when the dialog opens.
				<div role="alert" tabIndex={-1}>
					{refused}
				</div>
			)}
			{!refused && <Editor body={memory.body} edit={edit} />}
			<History history={memory.history} />
		</>
	);
}

export function CorrectionDialog(props: Props) {
	const edit = useDraft(props.memory.body);
	const [review, setReview] = useState(false);
	const { saving, error, save, clearError } = useCorrectionSave(props);
	const content = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		if (content.current) content.current.scrollTop = 0;
		const target = content.current?.querySelector<HTMLElement>("textarea, [tabindex]");
		target?.focus();
		if (target instanceof HTMLTextAreaElement && edit.selection.current) {
			target.setSelectionRange(...edit.selection.current);
		}
	}, [review, edit.selection]);
	const back = () => {
		clearError();
		if (review) setReview(false);
		else props.onClose();
	};
	const confirm = () => {
		if (!review) setReview(true);
		else void save(edit.draft);
	};
	const label = review ? "Save correction" : "Review correction";
	return (
		<RadixDialog
			open
			contentClassName="modal"
			contentId="correctionDialog"
			overlayClassName="modal-backdrop"
			overlayId="correctionBackdrop"
			ariaLabelledby="correctionTitle"
			ariaDescribedby="correctionMemory"
			onOpenAutoFocus={(event) => {
				event.preventDefault();
				content.current?.querySelector<HTMLElement>("textarea, [tabindex]")?.focus();
			}}
			onCloseAutoFocus={(event) => {
				event.preventDefault();
				props.restoreFocus();
			}}
			onOpenChange={(open) => {
				if (!open && !saving) props.onClose();
			}}
		>
			<div className="modal-card correction-card">
				<div className="modal-header">
					<RadixDialogTitle id="correctionTitle">
						{review ? "Review correction" : "Correct memory"}
					</RadixDialogTitle>
					<DialogCloseButton
						ariaLabel="Close correction"
						disabled={saving}
						onClick={props.onClose}
					/>
				</div>
				<div className="modal-body" ref={content}>
					<div className="small" id="correctionMemory" tabIndex={review ? -1 : undefined}>
						{props.title}
						<div>
							<strong>
								Revision {props.memory.revision}. <Audience audience={props.memory.audience} />
							</strong>
						</div>
					</div>
					<DraftStep memory={props.memory} edit={edit} review={review} />
					{error && <div role="alert">{error}</div>}
				</div>
				<div className="modal-footer">
					<button type="button" className="settings-button" disabled={saving} onClick={back}>
						{review ? "Back" : "Cancel"}
					</button>
					<button
						type="button"
						className="settings-button sync-dialog-confirm"
						disabled={saving || !edit.valid || !!error}
						onClick={confirm}
					>
						{saving ? "Saving…" : label}
					</button>
				</div>
			</div>
		</RadixDialog>
	);
}
