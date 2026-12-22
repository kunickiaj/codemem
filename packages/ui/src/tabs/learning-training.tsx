import { useEffect, useRef, useState } from "preact/hooks";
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
function Attempt({
	entry,
	binding,
	run,
	locked,
}: Actions & { entry: TrainingAttempt; binding: string }) {
	const [confirm, setConfirm] = useState(false);
	const { anchor, token, ratings, active } = entry;
	const snapshot = { binding, anchor, token };
	return (
		<li className="training-attempt">
			<time dateTime={entry.startedAt}>{new Date(entry.startedAt).toLocaleString()}</time>
			{!active && <span> · Previous training period</span>}
			{!ratings.length && <p>No ratings</p>}
			{ratings.map(({ target, rating }, index) => (
				<div key={target} className="learning-channel-options">
					<span>
						{index + 1}. {ratingLabels[rating]}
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
			{confirm ? (
				<div className="learning-channel-options">
					<p>Delete this attempt’s review items, ratings and corrections? You can’t undo this.</p>
					<button className="settings-button" type="button" onClick={() => setConfirm(false)}>
						Cancel
					</button>
					<button
						className="settings-button"
						disabled={locked}
						type="button"
						onClick={() => run({ kind: "eraseTraining", ...snapshot })}
					>
						Confirm deletion
					</button>
				</div>
			) : (
				<button
					className="settings-button"
					disabled={locked}
					type="button"
					onClick={() => setConfirm(true)}
				>
					Delete feedback
				</button>
			)}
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
			{!attempts.length && <p>{page.before ? "No older attempts." : "No saved attempts."}</p>}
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
					Older attempts
				</button>
			)}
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
