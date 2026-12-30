import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
	ratingLabels,
	type TrainingAttempt,
	type TrainingPage,
	type TrainingRequest,
	trainingModes,
	trainingPage,
} from "../lib/api/training";
import { createReadDeadline, type ReadDeadline, waitForAbort } from "../lib/read-request";
import { LearningPlaceholder, LoadingStatus } from "./learning-loading";

type Run = (operation: TrainingRequest["operation"]) => void;
const latest = { kind: "trainingHistory" } as const;

type Actions = { run: Run; locked: boolean };

function ConfirmDeletion({
	label,
	warning,
	locked,
	onConfirm,
}: {
	label: string;
	warning: string;
	locked: boolean;
	onConfirm: () => void;
}) {
	const [confirm, setConfirm] = useState(false);
	const focusTarget = useRef<HTMLButtonElement>(null);
	const opened = useRef(false);
	useLayoutEffect(() => {
		// Switching views removes the focused button, so focus its counterpart.
		if (confirm || opened.current) focusTarget.current?.focus();
		opened.current = confirm;
	}, [confirm]);
	if (!confirm)
		return (
			<button
				key="open"
				ref={focusTarget}
				className="settings-button"
				disabled={locked}
				type="button"
				onClick={() => setConfirm(true)}
			>
				{label}
			</button>
		);
	return (
		<div className="learning-channel-options">
			<p>{warning}</p>
			<button
				className="settings-button"
				ref={focusTarget}
				type="button"
				onClick={() => setConfirm(false)}
			>
				Cancel
			</button>
			<button
				className="settings-button danger"
				disabled={locked}
				type="button"
				onClick={onConfirm}
			>
				Confirm deletion
			</button>
		</div>
	);
}

function RatedMemory({ memory }: { memory?: string | null }) {
	if (memory === undefined) return null;
	return <strong>{memory ?? "Memory unavailable"}: </strong>;
}

function Attempt({
	entry,
	binding,
	run,
	locked,
}: Actions & { entry: TrainingAttempt; binding: string }) {
	const { anchor, token, ratings, active } = entry;
	const snapshot = { binding, anchor, token };
	return (
		<li className="training-attempt">
			<time dateTime={entry.startedAt}>{new Date(entry.startedAt).toLocaleString()}</time>
			{!active && <span> · Previous training period</span>}
			{ratings.map(({ target, rating, memory }) => (
				<div key={target} className="learning-channel-options">
					<span>
						<RatedMemory memory={memory} />
						{ratingLabels[rating]}
					</span>
					{active && (
						<button
							className="settings-button"
							disabled={locked}
							type="button"
							onClick={() => run({ kind: "undoTraining", ...snapshot, target })}
						>
							Undo rating
						</button>
					)}
				</div>
			))}
			<ConfirmDeletion
				label="Delete feedback"
				warning="Delete this turn’s ratings and correction notes? You can’t undo this."
				locked={locked}
				onConfirm={() => run({ kind: "eraseTraining", ...snapshot })}
			/>
		</li>
	);
}

function History({ page, run, locked, error }: Actions & { page: TrainingPage; error: string }) {
	const { enabled, binding, attempts, next } = page;
	return (
		<>
			<label className="learning-toggle">
				<input
					role="switch"
					aria-checked={enabled}
					type="checkbox"
					disabled={locked}
					checked={enabled}
					onChange={() => run({ kind: "setTraining", binding, enabled: !enabled })}
				/>{" "}
				Interactive training
			</label>
			<p>Turning training off keeps past feedback and closes those reviews.</p>
			{enabled && page.mode && (
				<fieldset className="learning-modes">
					<legend>Review suggestions</legend>
					<div className="learning-channel-options">
						{(Object.keys(trainingModes) as (keyof typeof trainingModes)[]).map((mode) => (
							<label key={mode}>
								<input
									type="radio"
									name="training-mode"
									aria-disabled={locked}
									onClick={(event) => {
										if (locked) event.preventDefault();
									}}
									checked={page.mode === mode}
									onChange={() => run({ kind: "setTraining", enabled: true, binding, mode })}
								/>
								{trainingModes[mode]}
							</label>
						))}
					</div>
					<p role="status">{error}</p>
					<p>
						On demand keeps review manual. Active prompts on selected turns. Intensive offers one
						memory after each eligible turn. You can keep typing or skip the prompt.
					</p>
				</fieldset>
			)}
			<h4>Feedback history</h4>
			<p>Ratings are kept until you delete them, or the memory changes or is deleted.</p>
			{!attempts.length && <p>{page.before ? "No older ratings." : "No saved ratings."}</p>}
			<ol>
				{attempts.map((entry) => (
					<Attempt key={entry.anchor} entry={entry} binding={binding} run={run} locked={locked} />
				))}
			</ol>
			{next && (
				<button
					className="settings-button"
					disabled={locked}
					type="button"
					onClick={() => run({ kind: "trainingHistory", before: next })}
				>
					Older ratings
				</button>
			)}
			<ConfirmDeletion
				key={binding}
				label="Delete all feedback"
				warning="Delete every rating and correction note on this device, including any from a previous identity? You can’t undo this."
				locked={locked}
				onConfirm={() => run({ kind: "eraseAllTraining", binding })}
			/>
		</>
	);
}

function pendingView(operation: TrainingRequest["operation"], page: TrainingPage | null) {
	if (!page || operation.kind !== "setTraining" || !operation.mode)
		return { page: null, status: "Loading feedback…" };
	return { page: { ...page, mode: operation.mode }, status: "Saving review mode…" };
}

function useTrainingPage() {
	const active = useRef<ReadDeadline | null>(null);
	const [page, setPage] = useState<TrainingPage | null>(null);
	const [status, setStatus] = useState("");
	useEffect(
		() => () => {
			active.current?.abort();
			active.current = null;
		},
		[],
	);
	async function run(operation: TrainingRequest["operation"]) {
		if (active.current) return;
		const request = createReadDeadline();
		active.current = request;
		const pending = pendingView(operation, page);
		setPage(pending.page);
		setStatus(pending.status);
		try {
			const result = await waitForAbort(
				trainingPage(operation, request.signal, page?.before),
				request.signal,
			);
			if (active.current !== request) return;
			setPage(result);
			setStatus("");
		} catch {
			if (active.current !== request) return;
			// The write may have succeeded before the history read failed. Keep actions locked
			// until Refresh feedback supplies a current binding.
			if (pending.page) setPage(page);
			setStatus("Could not verify feedback. Refresh before making another change.");
		} finally {
			request.dispose();
			if (active.current === request) active.current = null;
		}
	}
	return { page, run, status, busy: !!active.current };
}

export function TrainingControls() {
	const { page, run, status, busy } = useTrainingPage();
	const error = busy ? "" : status;
	return (
		<section className="learning-preferences training-history" aria-label="Interactive training">
			<div className="learning-setting-row">
				<h3>Interactive training</h3>
				<button
					type="button"
					className="settings-button learning-refresh"
					aria-busy={busy}
					aria-disabled={busy}
					onClick={() => run(latest)}
				>
					{page || status ? "Refresh feedback" : "Manage training and feedback"}
				</button>
			</div>
			{busy && (
				<>
					<LoadingStatus message={status} />
					{!page && <LearningPlaceholder />}
				</>
			)}
			<p>
				Training now covers older, synced and shared memories you can read when codemem supplies
				them to OpenCode on new turns across projects. Your ratings stay on this device and never
				edit a shared memory.
			</p>
			{!page && !status && (
				<p>Your existing setting still applies. Choose On demand for manual review only.</p>
			)}
			{page ? (
				<History page={page} run={run} locked={!!status} error={error} />
			) : (
				<p role="status">{error}</p>
			)}
		</section>
	);
}
