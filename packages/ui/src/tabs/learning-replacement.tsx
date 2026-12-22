import { useState } from "preact/hooks";
import {
	confirmReplacement,
	type LearningPage,
	learningPage,
	previewReplacement,
	type ReplacementPreview,
} from "../lib/api/learning";
import { useLearningRequest } from "./learning-request";
import { ScopeList, SubjectLine } from "./learning-view";

type Props = { repository: string; replacement: string };

function useReplacement({ repository, replacement }: Props) {
	const [page, setPage] = useState<LearningPage | null>(null);
	const [original, select] = useState("");
	const [preview, show] = useState<ReplacementPreview | null>(null);
	const pair = { replacement, original };
	const { busy, run, message, notify } = useLearningRequest(() => {
		show(null);
		setPage(null);
		select("");
		return "Could not verify the replacement. Reload the lessons and preview again.";
	});
	const load = (after?: string) =>
		run(async (signal) => {
			const result = await learningPage(
				{ repositoryIdentity: repository, operation: { kind: "list", after } },
				signal,
			);
			return () => {
				setPage(result);
				select("");
			};
		});
	const inspect = () =>
		run(async (signal) => {
			const result = await previewReplacement(repository, pair, signal);
			return () => show(result);
		});
	function confirm() {
		if (!preview) return;
		return run(async (signal) => {
			await confirmReplacement(repository, pair, preview, signal);
			return () => {
				show(null);
				notify(preview.action === "replace" ? "Replacement confirmed." : "Replacement withdrawn.");
			};
		});
	}
	return { page, original, select, preview, show, message, busy, load, inspect, confirm };
}

type Model = ReturnType<typeof useReplacement>;

function Passage({ label, source }: { label: string; source: ReplacementPreview["original"] }) {
	const { scope } = source;
	return (
		<figure className="learning-passage">
			<figcaption>
				<strong>{label}</strong> · Memory {source.memoryId}, revision {source.memoryRev} ·{" "}
				{source.field} {source.start}–{source.end}
			</figcaption>
			<blockquote>{source.excerpt}</blockquote>
			<SubjectLine subject={source.subject} />
			<ScopeList scope={scope} />
			<p>
				Scope version {scope.version} · From {scope.validFrom} · Expires:{" "}
				{scope.validUntil ?? "Never"}
			</p>
		</figure>
	);
}

function Preview({ preview, show, confirm, busy }: Model) {
	if (!preview) return null;
	const withdraw = preview.action === "withdraw";
	return (
		<>
			<div className="learning-queue">
				<Passage label="Original" source={preview.original} />
				<Passage label="Correction" source={preview.replacement} />
			</div>
			<p>
				{withdraw
					? "Withdrawing the replacement keeps both passages."
					: "Check that both passages stand alone and address the same decision. The correction replaces the original only under the conditions shown for the correction."}
			</p>
			<div className="section-actions">
				<button
					type="button"
					className="settings-button"
					disabled={busy}
					onClick={() => void confirm()}
				>
					{withdraw ? "Confirm withdrawal" : "Confirm replacement"}
				</button>
				<button
					type="button"
					className="settings-button"
					disabled={busy}
					onClick={() => show(null)}
				>
					Cancel preview
				</button>
			</div>
		</>
	);
}

function Picker({ current, model }: { current: string; model: Model }) {
	const { page, busy, original, select, inspect, load } = model;
	if (!page)
		return (
			<button type="button" className="settings-button" disabled={busy} onClick={() => void load()}>
				Choose original lesson
			</button>
		);
	const items = page.items.filter(
		(item) => item.displayRevision !== current && item.channel === "review" && !item.hasConflict,
	);
	return (
		<div className="section-actions learning-toolbar">
			<label>
				Original lesson{" "}
				<select
					name="originalLesson"
					className="native-select"
					value={original}
					disabled={busy}
					onChange={(event) => select(event.currentTarget.value)}
				>
					<option value="">
						{items.length ? "Select a lesson" : "No other lessons on this page"}
					</option>
					{items.map((item) => (
						<option key={item.displayRevision} value={item.displayRevision}>
							{item.title}
						</option>
					))}
				</select>
			</label>
			<button
				type="button"
				className="settings-button"
				disabled={busy || !original}
				onClick={() => void inspect()}
			>
				Preview replacement
			</button>
			<button
				type="button"
				className="settings-button"
				disabled={busy}
				onClick={() => void load(page.next ?? undefined)}
			>
				{page.next ? "Next lessons" : "Reload lessons"}
			</button>
		</div>
	);
}

export function Replacement(props: Props) {
	const model = useReplacement(props);
	return (
		<section className="learning-claim" aria-labelledby="replacement-heading">
			<h3 id="replacement-heading">Replace earlier guidance</h3>
			<p>
				Choose another confirmed lesson in {props.repository}. Both lessons must be approved to
				create a replacement. A preference and a project convention cannot replace each other. You
				can withdraw a replacement even after undoing approval. This affects local replay only.
				Automatic recall does not change.
			</p>
			{model.preview ? (
				<Preview {...model} />
			) : (
				<Picker current={props.replacement} model={model} />
			)}
			<p role="status">{model.message}</p>
		</section>
	);
}
