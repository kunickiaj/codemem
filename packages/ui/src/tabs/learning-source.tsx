import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { AccountRequestError } from "../lib/api/account";
import {
	confirmSource,
	previewSource,
	type SourceDraft,
	type SourcePreview,
} from "../lib/api/learning";
import { MemoryConditions, passageFields } from "./learning-passages";
import { useLearningRequest } from "./learning-request";
import { ScopeList } from "./learning-view";

function draft(form: HTMLFormElement): SourceDraft {
	const data = new FormData(form);
	const until = data.get("until");
	return {
		...passageFields(form),
		sourceKind: data.get("sourceKind") === "correction" ? "correction" : "explicit_request",
		excerpt: String(data.get("excerpt") ?? ""),
		validUntil: until ? new Date(String(until)).toISOString() : null,
	};
}

function Fields() {
	return (
		<>
			<MemoryConditions />
			<div className="learning-conditions">
				<label>
					Evidence type{" "}
					<select className="native-select" name="sourceKind" required>
						<option value="">Choose a type</option>
						<option value="explicit_request">Request</option>
						<option value="correction">Correction</option>
					</select>
				</label>
				<label>
					Expires (optional, local time) <input type="datetime-local" name="until" />
				</label>
			</div>
			<label>
				Exact passage{" "}
				<textarea
					name="excerpt"
					required
					maxLength={4096}
					rows={3}
					aria-describedby="excerpt-help"
				/>
				<span id="excerpt-help" className="learning-hint">
					Copy text that appears exactly once in the memory.
				</span>
			</label>
			<button className="settings-button settings-save" type="submit">
				Preview evidence
			</button>
		</>
	);
}

type SourceProps = {
	repository: string;
	onConfirmationChange: (pending: boolean) => void;
};

export function SourceConfirmation({ repository, onConfirmationChange }: SourceProps) {
	const [preview, show] = useState<SourcePreview | null>(null);
	const panel = useRef<HTMLDetailsElement>(null);
	const { run, notify, busy, message } = useLearningRequest((error) => {
		const status = error instanceof AccountRequestError ? error.status : 0;
		if (preview && (!status || status >= 500))
			return "Evidence may have been saved. Retry confirmation to check the same request.";
		show(null);
		return "Could not verify this evidence. Check the memory, exact passage and conditions, then preview again.";
	});
	useLayoutEffect(() => {
		onConfirmationChange(busy && !!preview);
		return () => onConfirmationChange(false);
	}, [busy, preview, onConfirmationChange]);
	useLayoutEffect(() => {
		if (preview) panel.current?.querySelector("h3")?.focus();
		else if (message) panel.current?.querySelector("summary")?.focus();
	}, [preview, message]);
	function inspect(form: HTMLFormElement) {
		if (preview) return;
		void run(async (signal) => {
			const result = await previewSource(repository, draft(form), signal);
			return () => show(result);
		});
	}
	function confirm() {
		if (!preview) return;
		void run(async (signal) => {
			await confirmSource(repository, preview, signal);
			return () => {
				show(null);
				panel.current?.querySelector("form")?.reset();
				notify("Evidence confirmed locally. Lesson approval is separate.");
			};
		});
	}
	return (
		<details ref={panel} className="learning-panel">
			<summary>Confirm evidence</summary>
			<p className="learning-hint">
				Save one passage per memory revision as a request or correction. This keeps the evidence on
				this device without changing live recall.
			</p>
			<form
				hidden={!!preview}
				onSubmit={(event) => {
					event.preventDefault();
					inspect(event.currentTarget);
				}}
			>
				<fieldset className="field" disabled={busy || !!preview}>
					<Fields />
				</fieldset>
			</form>
			{preview && (
				<>
					<h3 tabIndex={-1}>
						{preview.sourceKind === "correction" ? "Correction" : "Request"} · Memory{" "}
						{preview.memoryId}, revision {preview.memoryRev}
					</h3>
					<p>
						{repository} · Body {preview.start}–{preview.end}
					</p>
					<blockquote style={{ whiteSpace: "pre-wrap" }}>{preview.excerpt}</blockquote>
					<ScopeList
						scope={{
							...preview.conditions,
							branch: preview.conditions.branch ?? "Any branch",
							environment: preview.conditions.environment ?? "Any environment",
						}}
					/>
					<p>
						From {preview.validFrom} ·{" "}
						{preview.validUntil ? `Until ${preview.validUntil}` : "No expiry"}
					</p>
					<button type="button" className="settings-button" disabled={busy} onClick={confirm}>
						{message ? "Retry confirmation" : "Confirm this passage"}
					</button>
					<button
						type="button"
						className="settings-button"
						disabled={busy}
						onClick={() => {
							notify("");
							show(null);
						}}
					>
						Edit evidence
					</button>
				</>
			)}
			<p role="status">{busy ? "Checking evidence…" : message}</p>
		</details>
	);
}
