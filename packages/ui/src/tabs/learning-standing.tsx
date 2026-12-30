import { useLayoutEffect, useRef, useState } from "preact/hooks";
import {
	confirmStanding,
	listStanding,
	previewStanding,
	type StandingChoice,
	type StandingPage,
	type StandingPreview,
} from "../lib/api/learning";
import { useLearningRequest } from "./learning-request";
import { ScopeList } from "./learning-view";

function StandingContext({ preview }: { preview: StandingPreview }) {
	const { origin, scope, body, start, end, excerpt } = preview;
	return (
		<div className="learning-instruction">
			<h3 tabIndex={-1}>
				{origin === "correction" ? "Confirmed correction" : "Confirmed request"}
			</h3>
			<p className="learning-hint">Project: {scope.projectKey}</p>
			<blockquote style={{ whiteSpace: "pre-wrap" }}>
				{body.slice(0, start)}
				<mark>{excerpt}</mark>
				{body.slice(end)}
			</blockquote>
			<h4>Applies when</h4>
			<ScopeList
				scope={{
					taskKey: scope.taskKey ?? "Any task",
					branch: scope.branch ?? "Any branch",
					tool: scope.tool ?? "Any tool",
					toolVersion: scope.toolVersion ?? "Any version",
					environment: scope.environment ?? "Any environment",
				}}
			/>
			<p className="learning-hint">
				From {new Date(scope.validFrom).toLocaleString()} ·{" "}
				{scope.validUntil ? `Until ${new Date(scope.validUntil).toLocaleString()}` : "No expiry"}
			</p>
			<p>
				{preview.action === "withdraw"
					? "Withdrawal keeps the evidence and any existing reviews."
					: "Confirm only if the highlighted instruction applies to future work under these conditions."}
			</p>
		</div>
	);
}

function standingFailure(preview: StandingPreview | null) {
	if (preview)
		return "Could not verify the instruction. Preview the memory again to check whether the change was saved.";
	return "Could not verify the instruction. Refresh Learning and preview the confirmed memory again.";
}

function useStanding(repository: string, binding: string) {
	const [page, setPage] = useState<StandingPage | null>(null);
	const [preview, show] = useState<StandingPreview | null>(null);
	const { run, busy, message, notify } = useLearningRequest(() => {
		show(null);
		setPage(null);
		return standingFailure(preview);
	});
	function load() {
		void run(async (signal) => {
			const choices = await listStanding(repository, binding, signal, page?.next ?? undefined);
			return () => setPage(choices);
		});
	}
	function inspect(item: StandingChoice) {
		if (preview) return;
		void run(async (signal) => {
			const result = await previewStanding(repository, item.memoryId, signal);
			if (
				result.previewToken !== item.previewToken ||
				result.action !== item.action ||
				result.excerpt !== item.excerpt
			)
				throw new Error("Evidence changed");
			return () => show(result);
		});
	}
	function save() {
		if (!preview) return;
		void run(async (signal) => {
			await confirmStanding(repository, preview, signal);
			return () => {
				show(null);
				setPage(null);
				notify(
					preview.action === "withdraw"
						? "Standing instruction withdrawn."
						: "Standing instruction saved locally.",
				);
			};
		});
	}
	return { page, preview, show, busy, message, load, inspect, save };
}

function decisionClassName(action: string): string {
	return action === "withdraw" ? "settings-button danger" : "settings-button settings-save";
}

export function StandingInstructions({
	repository,
	binding,
}: {
	repository: string;
	binding: string;
}) {
	const { page, preview, show, busy, message, load, inspect, save } = useStanding(
		repository,
		binding,
	);
	const panel = useRef<HTMLDetailsElement>(null);
	useLayoutEffect(() => {
		if (
			document.activeElement !== document.body &&
			!panel.current?.contains(document.activeElement)
		)
			return;
		if (preview) panel.current?.querySelector("h3")?.focus();
		else if (message) panel.current?.querySelector("summary")?.focus();
		else if (page && document.activeElement !== panel.current?.querySelector("summary"))
			panel.current?.querySelector<HTMLButtonElement>("li button")?.focus();
	}, [preview, message, page]);
	return (
		<details ref={panel} className="learning-panel">
			<summary>Standing instructions</summary>
			<p className="learning-hint">
				Choose a confirmed passage to review its context and when it applies. Saving an instruction
				does not approve a lesson or change recall.
			</p>
			{!preview && (
				<>
					{page && !page.items.length && (
						<p>
							No eligible passages in this project. Only current, confirmed requests and corrections
							qualify.
						</p>
					)}
					{page && (
						<ul className="learning-items">
							{page.items.map((item) => (
								<li key={item.previewToken}>
									<p>{item.excerpt}</p>
									<button
										type="button"
										className="settings-button"
										disabled={busy}
										onClick={() => inspect(item)}
									>
										{item.action === "withdraw"
											? "Review existing instruction"
											: "Preview standing instruction"}
										<span className="sr-only">: {item.excerpt}</span>
									</button>
								</li>
							))}
						</ul>
					)}
					<button type="button" className="settings-button" disabled={busy} onClick={load}>
						{page?.next ? "Next passages" : "Show confirmed evidence"}
					</button>
				</>
			)}
			{preview && (
				<>
					<StandingContext preview={preview} />
					<button
						type="button"
						className={decisionClassName(preview.action)}
						disabled={busy}
						onClick={save}
					>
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
			<p role="status">{busy ? "Checking evidence…" : message}</p>
		</details>
	);
}
