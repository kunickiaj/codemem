import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { confirmStanding, previewStanding, type StandingPreview } from "../lib/api/learning";
import { useLearningRequest } from "./learning-request";
import { ScopeList } from "./learning-view";

function StandingContext({ preview }: { preview: StandingPreview }) {
	const { origin, memoryId, memoryRev, scope, body, start, end, excerpt } = preview;
	return (
		<>
			<h3 tabIndex={-1}>
				{origin === "correction" ? "Correction" : "Request"} · Memory {memoryId}, revision{" "}
				{memoryRev}
			</h3>
			<p>{scope.projectKey} · Confirmed passage highlighted</p>
			<blockquote style={{ whiteSpace: "pre-wrap" }}>
				{body.slice(0, start)}
				<mark>{excerpt}</mark>
				{body.slice(end)}
			</blockquote>
			<ScopeList
				scope={{
					taskKey: scope.taskKey ?? "Any task",
					branch: scope.branch ?? "Any branch",
					tool: scope.tool ?? "Any tool",
					toolVersion: scope.toolVersion ?? "Any version",
					environment: scope.environment ?? "Any environment",
				}}
			/>
			<p>
				From {scope.validFrom} · {scope.validUntil ? `Until ${scope.validUntil}` : "No expiry"}
			</p>
			<p>
				{preview.action === "withdraw"
					? "Withdrawal keeps the evidence and any existing reviews."
					: "Confirm only if the highlighted instruction applies to future work under these conditions."}
			</p>
		</>
	);
}

function standingFailure(preview: StandingPreview | null) {
	if (preview)
		return "Could not verify the instruction. Preview the memory again to check whether the change was saved.";
	return "Could not verify the instruction. Refresh Learning and preview the confirmed memory again.";
}

export function StandingInstructions({ repository }: { repository: string }) {
	const [preview, show] = useState<StandingPreview | null>(null);
	const panel = useRef<HTMLDetailsElement>(null);
	const { run, busy, message, notify } = useLearningRequest(() => {
		show(null);
		return standingFailure(preview);
	});
	useLayoutEffect(() => {
		if (
			document.activeElement !== document.body &&
			!panel.current?.contains(document.activeElement)
		)
			return;
		if (preview) panel.current?.querySelector("h3")?.focus();
		else if (message) panel.current?.querySelector("summary")?.focus();
	}, [preview, message]);
	function inspect(form: HTMLFormElement) {
		if (preview) return;
		const id = Number(new FormData(form).get("memoryId"));
		void run(async (signal) => {
			const result = await previewStanding(repository, id, signal);
			return () => show(result);
		});
	}
	function save() {
		if (!preview) return;
		void run(async (signal) => {
			await confirmStanding(repository, preview, signal);
			return () => {
				show(null);
				notify(
					preview.action === "withdraw"
						? "Standing instruction withdrawn."
						: "Standing instruction saved locally.",
				);
			};
		});
	}
	return (
		<details ref={panel} className="learning-panel">
			<summary>Standing instructions</summary>
			<p className="learning-hint">
				Preview a memory you confirmed under Confirm evidence. Saving a standing instruction does
				not approve a lesson or change recall.
			</p>
			<form
				hidden={!!preview}
				onSubmit={(event) => {
					event.preventDefault();
					inspect(event.currentTarget);
				}}
			>
				<fieldset className="field learning-standing-fields" disabled={busy || !!preview}>
					<label>
						Confirmed memory ID <input name="memoryId" type="number" min="1" required />
					</label>
					<button type="submit" className="settings-button">
						Preview standing instruction
					</button>
				</fieldset>
			</form>
			{preview && (
				<>
					<StandingContext preview={preview} />
					<button type="button" className="settings-button" disabled={busy} onClick={save}>
						{preview.action === "withdraw"
							? "Withdraw standing instruction"
							: "Confirm standing instruction"}
					</button>
					<button
						type="button"
						className="settings-button"
						disabled={busy}
						onClick={() => {
							show(null);
							panel.current?.querySelector("summary")?.focus();
						}}
					>
						Cancel
					</button>
				</>
			)}
			<p role="status">{message}</p>
		</details>
	);
}
