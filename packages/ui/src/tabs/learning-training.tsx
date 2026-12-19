import { useEffect, useRef, useState } from "preact/hooks";
import {
	ratingLabels,
	type TrainingAttempt,
	type TrainingPage,
	type TrainingRequest,
	trainingPage,
} from "../lib/api/training";
import { createReadDeadline, type ReadDeadline, waitForAbort } from "../lib/read-request";

type Run = (operation: TrainingRequest["operation"]) => void;
const latest = { kind: "trainingHistory" } as const;

function Attempt({ entry, binding, run }: { entry: TrainingAttempt; binding: string; run: Run }) {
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
					<button type="button" onClick={() => setConfirm(false)}>
						Cancel
					</button>
					<button type="button" onClick={() => run({ kind: "eraseTraining", ...snapshot })}>
						Confirm deletion
					</button>
				</div>
			) : (
				<button type="button" onClick={() => setConfirm(true)}>
					Delete feedback
				</button>
			)}
		</li>
	);
}

function History({ page, run }: { page: TrainingPage; run: Run }) {
	const { enabled, binding, attempts, next } = page;
	return (
		<>
			<label>
				<input
					type="checkbox"
					checked={enabled}
					onChange={() => run({ kind: "setTraining", binding, enabled: !enabled })}
				/>{" "}
				Interactive training
			</label>
			<p>
				Review future OpenCode turns across projects on this device. Turning training off keeps past
				feedback and closes those reviews.
			</p>
			<h3>Feedback history</h3>
			{!attempts.length && <p>{page.before ? "No older attempts." : "No saved attempts."}</p>}
			<ol>
				{attempts.map((entry) => (
					<Attempt key={entry.anchor} entry={entry} binding={binding} run={run} />
				))}
			</ol>
			{next && (
				<button type="button" onClick={() => run({ kind: "trainingHistory", before: next })}>
					Older attempts
				</button>
			)}
		</>
	);
}

export function TrainingControls() {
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
		setPage(null);
		setStatus("Loading feedback…");
		try {
			const result = await waitForAbort(
				trainingPage(operation, request.signal, page?.before),
				request.signal,
			);
			if (active.current !== request) return;
			setPage(result);
			setStatus("");
		} catch {
			if (active.current === request)
				setStatus("Could not verify feedback. Refresh before making another change.");
		} finally {
			request.dispose();
			if (active.current === request) active.current = null;
		}
	}
	return (
		<section className="learning-preferences training-history" aria-label="Interactive training">
			<button type="button" disabled={!!active.current} onClick={() => run(latest)}>
				{page || status ? "Refresh feedback" : "Interactive training and feedback"}
			</button>
			<p role="status">{status}</p>
			{page && <History page={page} run={run} />}
		</section>
	);
}
