import { useLayoutEffect, useRef, useState } from "preact/hooks";
import {
	confirmPassage,
	type PassageDraft,
	type PassagePreview,
	previewPassage,
	SCOPE_LABELS,
} from "../lib/api/learning";
import { createReadDeadline, waitForAbort } from "../lib/read-request";

export function passageFields(form: HTMLFormElement) {
	const fields = new FormData(form);
	const get = (name: string) => String(fields.get(name) ?? "");
	const branch = get("branch");
	const environment = get("environment");
	return {
		memoryId: Number(get("memoryId")),
		conditions: {
			taskKey: get("taskKey"),
			tool: get("tool"),
			toolVersion: get("toolVersion"),
			...(branch && { branch }),
			...(environment && { environment }),
		},
	};
}

function draft(form: HTMLFormElement): PassageDraft {
	const fields = new FormData(form);
	const get = (name: string) => String(fields.get(name) ?? "");
	const position = get("trailing") ? { position: "trailing" as const } : {};
	return {
		...passageFields(form),
		change: get("undo")
			? { action: "undo", ...position }
			: { action: "suppress", remove: get("remove"), ...position },
	};
}

export function MemoryConditions() {
	return (
		<div className="learning-conditions">
			<label>
				Memory ID <input name="memoryId" type="number" min="1" required />
			</label>
			{Object.entries(SCOPE_LABELS).map(([key, label]) => {
				const optional = key === "branch" || key === "environment";
				return (
					<label key={key}>
						{label}
						{optional && " (optional)"} <input name={key} required={!optional} maxLength={256} />
					</label>
				);
			})}
		</div>
	);
}

function PassageFields() {
	const [undo, setUndo] = useState(false);
	return (
		<>
			<MemoryConditions />
			<p className="learning-hint">
				Leave branch or environment blank to match only memories missing that information.
			</p>
			<div className="learning-channel-options">
				<label>
					<input
						type="checkbox"
						name="undo"
						checked={undo}
						onChange={(e) => setUndo(e.currentTarget.checked)}
					/>{" "}
					Undo a saved correction
				</label>
				<label>
					<input type="checkbox" name="trailing" /> The passage is at the end of the memory
				</label>
			</div>
			{!undo && (
				<label>
					Text to omit
					<textarea name="remove" required maxLength={4096} rows={3} aria-describedby="omit-help" />
					<span id="omit-help" className="learning-hint">
						Copy the exact beginning or end. Leave out the space separating it from the text to
						keep.
					</span>
				</label>
			)}
			<button className="settings-button settings-save" type="submit">
				Preview change
			</button>
		</>
	);
}

function Comparison({ preview, repository }: { preview: PassagePreview; repository: string }) {
	const undo = preview.change.action === "undo";
	const original =
		preview.change.position === "trailing"
			? `${preview.retain} ${preview.remove}`
			: `${preview.remove} ${preview.retain}`;
	return (
		<>
			<h3 tabIndex={-1}>
				{preview.title} · Memory #{preview.memoryId} · Revision {preview.memoryRev}
			</h3>
			<p>{repository}</p>
			<dl className="learning-scope">
				{Object.entries(SCOPE_LABELS).map(([key, label]) => (
					<div key={key}>
						<dt>{label}</dt>
						<dd>{preview.conditions[key as keyof PassageDraft["conditions"]] ?? "Absent"}</dd>
					</div>
				))}
			</dl>
			<figure className="learning-passage">
				<figcaption>Before</figcaption>
				<blockquote style={{ whiteSpace: "pre-wrap" }}>
					{undo ? preview.retain : original}
				</blockquote>
			</figure>
			<figure className="learning-passage">
				<figcaption>After</figcaption>
				<blockquote style={{ whiteSpace: "pre-wrap" }}>
					{undo ? original : preview.retain}
				</blockquote>
			</figure>
		</>
	);
}

async function submitPassage(
	repository: string,
	input: PassageDraft | PassagePreview,
	signal: AbortSignal,
) {
	if (!("token" in input))
		return { preview: await previewPassage(repository, input, signal), message: "" };
	await confirmPassage(repository, input, signal);
	return {
		preview: null,
		message:
			input.change.action === "undo" ? "Correction undone." : "Correction saved for local replay.",
	};
}

type PassageProps = {
	repository: string;
	onConfirmationChange: (memoryId: number | null) => void;
	onPreview: (memoryId: number) => void;
};

function passageFailure(input: PassageDraft | PassagePreview) {
	return "token" in input
		? "Could not verify the change. Preview the current correction before trying again."
		: "Could not preview this change. Check the memory ID, scope, passage position and text.";
}

function usePassage({ repository, onConfirmationChange, onPreview }: PassageProps) {
	const [preview, setPreview] = useState<PassagePreview | null>(null);
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState(false);
	const request = useRef<ReturnType<typeof createReadDeadline> | null>(null);
	const panel = useRef<HTMLDetailsElement>(null);
	useLayoutEffect(
		() => () => {
			request.current?.abort();
			request.current = null;
			onConfirmationChange(null);
		},
		[onConfirmationChange],
	);
	useLayoutEffect(() => {
		if (preview) panel.current?.querySelector("h3")?.focus();
		else if (message) panel.current?.querySelector("summary")?.focus();
	}, [preview, message]);

	function applyResult(result: Awaited<ReturnType<typeof submitPassage>>) {
		setPreview(result.preview);
		setMessage(result.message);
		if (result.preview) onPreview(result.preview.memoryId);
	}

	async function run(input: PassageDraft | PassagePreview) {
		if (request.current) return;
		const read = createReadDeadline();
		request.current = read;
		onConfirmationChange("token" in input ? input.memoryId : null);
		setBusy(true);
		setMessage("");
		try {
			const result = await waitForAbort(submitPassage(repository, input, read.signal), read.signal);
			if (request.current !== read) return;
			applyResult(result);
		} catch {
			if (request.current !== read) return;
			setPreview(null);
			setMessage(passageFailure(input));
		} finally {
			read.dispose();
			if (request.current === read) {
				request.current = null;
				onConfirmationChange(null);
				setBusy(false);
			}
		}
	}
	return { panel, preview, setPreview, message, busy, run };
}

export function PassageCorrections(props: PassageProps) {
	const { panel, preview, setPreview, message, busy, run } = usePassage(props);
	return (
		<details ref={panel} className="learning-panel">
			<summary>Passage corrections</summary>
			<p className="learning-hint">
				Omit a passage when replaying a memory on this device. This leaves the original memory and
				automatic recall unchanged.
			</p>
			<div hidden={!!preview}>
				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (!preview) void run(draft(event.currentTarget));
					}}
				>
					<fieldset className="field" disabled={busy || !!preview}>
						<PassageFields />
					</fieldset>
				</form>
			</div>
			{preview && (
				<div>
					<Comparison preview={preview} repository={props.repository} />
					<button
						className="settings-button"
						type="button"
						disabled={busy}
						onClick={() => void run(preview)}
					>
						{preview.change.action === "undo" ? "Confirm undo" : "Confirm correction"}
					</button>
					<button
						className="settings-button"
						type="button"
						disabled={busy}
						onClick={() => {
							setPreview(null);
							panel.current?.querySelector("summary")?.focus();
						}}
					>
						Cancel
					</button>
				</div>
			)}
			<p role="status">{busy ? "Checking passage…" : message}</p>
		</details>
	);
}
