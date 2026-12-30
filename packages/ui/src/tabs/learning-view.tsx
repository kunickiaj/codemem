import { useState } from "preact/hooks";
import {
	type Comparison,
	type ComparisonRating,
	type Decision,
	type Excerpt,
	type LearningDetail,
	type LearningItem,
	type LearningPage,
	RATINGS,
	RELATIONSHIPS,
	SCOPE_LABELS,
	type Scope,
	STATUS_LABELS,
	SUBJECT_LABELS,
	type Subject,
} from "../lib/api/learning";
import { checkScopeRestriction } from "./learning-scope";

function Badge({ item }: { item: Pick<LearningItem, "channel" | "status"> }) {
	return (
		<span className="learning-badge">
			{item.channel === "shadow" ? "Shadow preview" : STATUS_LABELS[item.status]}
		</span>
	);
}

function QueueSection({
	title,
	items,
	open,
}: {
	title: string;
	items: LearningItem[];
	open: (id: string) => void;
}) {
	return (
		<section>
			<h3>{title}</h3>
			{items.length === 0 ? (
				<p className="small">No items.</p>
			) : (
				<ul className="learning-items">
					{items.map((item) => (
						<li key={item.displayRevision}>
							<div>
								<Badge item={item} />{" "}
								{item.hasConflict && <span className="learning-badge">Conflicting evidence</span>}
							</div>
							<p>{item.title}</p>
							<button
								type="button"
								className="settings-button"
								data-learning-revision={item.displayRevision}
								onClick={() => open(item.displayRevision)}
							>
								Review evidence<span className="sr-only">: {item.title}</span>
							</button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

type Rate = (request: ComparisonRating) => void;
function RatingControls({ item, rate }: { item: Comparison; rate: Rate }) {
	const { id, token, rating } = item;
	if (!token) return null;
	const choices = Object.keys(RATINGS) as (keyof typeof RATINGS)[];
	const save = (choice: ComparisonRating["rating"]) =>
		rate({ kind: "rateComparison", id, token, rating: choice });
	return (
		<fieldset>
			<legend>Is this relationship accurate?</legend>
			{rating && <p>Your rating: {RATINGS[rating]}</p>}
			{choices.map((choice) => (
				<button
					key={choice}
					type="button"
					className="settings-button"
					disabled={choice === rating}
					onClick={() => save(choice)}
				>
					{RATINGS[choice]}
				</button>
			))}
			{rating && (
				<button type="button" className="settings-button" onClick={() => save("undo")}>
					Undo rating
				</button>
			)}
		</fieldset>
	);
}

function HistoricalCheck({ item }: { item: Comparison }) {
	if (item.kind !== "supersedes") return null;
	if (!item.checkout) return <p>No Git check recorded.</p>;
	const { branch, commit, matched } = item.checkout;
	const result = matched
		? "Git history confirms the setting changed"
		: "Git history was inconclusive";
	return (
		<p>
			{result} on <bdi>{branch}</bdi> at <code>{commit}</code>.
		</p>
	);
}

const proposalLabels = {
	supersedes: "Proposed replacement",
	qualifies: "Proposed condition",
	reinforces: "Supporting passage",
	contradicts: "Conflicting passage",
	resolves: "Proposed resolution",
};
function ProposedRelationships({ proposals, rate }: { proposals: Comparison[]; rate: Rate }) {
	return (
		<section className="learning-proposals">
			<h3>Proposed relationships</h3>
			{!proposals.length && <p className="learning-hint">No suggestions to review.</p>}
			<ul className="learning-items">
				{proposals.map((item) => (
					<li key={item.id}>
						<details className="learning-panel" id={`comparison-${item.id}`}>
							<summary>
								{item.newer.title || "Newer observation"} · {RELATIONSHIPS[item.kind]}{" "}
								{item.earlier.title || "earlier observation"}
							</summary>
							<div className="learning-queue">
								<figure className="learning-passage">
									<figcaption>Original passage</figcaption>
									<blockquote>{item.earlier.body}</blockquote>
								</figure>
								<figure className="learning-passage">
									<figcaption>{proposalLabels[item.kind]}</figcaption>
									<blockquote>{item.newer.body}</blockquote>
								</figure>
							</div>
							<h4>Why the model suggested this</h4>
							<p>{item.rationale}</p>
							<HistoricalCheck item={item} />
							<p className="small">
								Requested model: {item.requestedModel} ({item.provider})
							</p>
							<p className="learning-hint">
								A rating records feedback on this suggestion. It does not edit either memory,
								approve a lesson or change recall.
							</p>
							<RatingControls item={item} rate={rate} />
						</details>
					</li>
				))}
			</ul>
		</section>
	);
}

export function LearningQueue({
	page,
	comparisonBinding,
	rate,
	open,
	more,
}: {
	page: LearningPage;
	comparisonBinding?: string;
	rate: Rate;
	open: (id: string) => void;
	more: () => void;
}) {
	const needsReview = (item: LearningItem) =>
		item.channel === "review" && ["pending", "corrected", "narrowed"].includes(item.status);
	return (
		<>
			{page.comparisons && page.comparisons.binding === comparisonBinding && (
				<ProposedRelationships proposals={page.comparisons.proposals} rate={rate} />
			)}
			<div className="learning-queue">
				<QueueSection title="Needs review" items={page.items.filter(needsReview)} open={open} />
				<QueueSection
					title="Recent activity"
					items={page.items.filter((item) => !needsReview(item))}
					open={open}
				/>
			</div>
			{page.next && (
				<button type="button" className="settings-button" onClick={more}>
					Next page
				</button>
			)}
		</>
	);
}

export function ScopeList({ scope }: { scope: Scope }) {
	const fields = Object.entries(SCOPE_LABELS).filter(([key]) => scope[key as keyof Scope] != null);
	return fields.length ? (
		<dl className="learning-scope">
			{fields.map(([key, label]) => (
				<div key={key}>
					<dt>{label}</dt>
					<dd>{scope[key as keyof Scope]}</dd>
				</div>
			))}
		</dl>
	) : (
		<p className="small">No additional conditions.</p>
	);
}

export function SubjectLine({ subject = "unknown" }: { subject?: Subject }) {
	return <p>Describes: {SUBJECT_LABELS[subject]}</p>;
}

function Passage({ source, role }: { source: Excerpt; role: "supports" | "opposes" }) {
	return (
		<figure className="learning-passage">
			<figcaption>
				{role === "supports" ? "Supporting evidence" : "Opposing evidence"} ·{" "}
				{source.origin.replaceAll("_", " ")}
			</figcaption>
			<blockquote>{source.excerpt}</blockquote>
			<p className="small">
				Memory #{source.memoryId} · Revision {source.memoryRev}
			</p>
		</figure>
	);
}

type LessonEdit = { detail: LearningDetail; decide: (decision: Decision) => void };

function CorrectLesson({ detail, decide }: LessonEdit) {
	const [error, setError] = useState("");
	const supporting = detail.claims.filter((claim) => claim.role === "supports");
	const initial =
		detail.state.correction ?? (supporting.length === 1 ? supporting[0].source.excerpt : "");
	function save(form: HTMLFormElement) {
		const correction = String(new FormData(form).get("correction") ?? "").trim();
		if (!correction || correction === initial.trim())
			return setError("Change the wording before saving.");
		if (correction.length > 256) return setError("Shorten the lesson to 256 characters or fewer.");
		if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(correction))
			return setError("Remove line breaks and control or formatting characters before saving.");
		decide({ action: "correct", correction });
	}
	return (
		<details className="learning-panel">
			<summary>Correct lesson</summary>
			<p className="learning-hint">
				Edit the lesson without changing the source memory in Feed. Review the updated lesson before
				approving it.
			</p>
			<form
				className="field"
				onSubmit={(event) => {
					event.preventDefault();
					save(event.currentTarget);
				}}
			>
				<label>
					Corrected wording
					<textarea name="correction" defaultValue={initial} required maxLength={256} />
				</label>
				{error && <p role="alert">{error}</p>}
				<button type="submit" className="settings-button settings-save">
					Save correction
				</button>
			</form>
		</details>
	);
}

function ScopeField({ detail, name }: { detail: LearningDetail; name: keyof Scope }) {
	const scopes = [detail.state.scope, ...detail.claims.map((claim) => claim.scope)];
	const values = new Set(scopes.map((scope) => scope?.[name]).filter((value) => value != null));
	if (values.size > 1) return <p>{SCOPE_LABELS[name]} has conflicting conditions.</p>;
	const [fixed] = values;
	return (
		<label>
			{SCOPE_LABELS[name]}
			<input name={name} disabled={fixed != null} defaultValue={fixed ?? ""} maxLength={256} />
		</label>
	);
}

function NarrowLesson({ detail, decide }: LessonEdit) {
	const [error, setError] = useState("");
	function save(form: HTMLFormElement) {
		const scope: Scope = {};
		const data = new FormData(form);
		for (const key of Object.keys(SCOPE_LABELS) as (keyof Scope)[]) {
			const value = String(data.get(key) ?? "").trim();
			if (value) scope[key] = value;
		}
		const problem = checkScopeRestriction(detail, scope);
		if (problem) return setError(problem);
		decide({ action: "narrow", scope });
	}
	return (
		<details className="learning-panel">
			<summary>Narrow scope</summary>
			<p className="learning-hint">
				Add a condition to limit when this lesson applies. Existing conditions stay in effect. Leave
				other fields blank.
			</p>
			<form
				className="field"
				onSubmit={(event) => {
					event.preventDefault();
					save(event.currentTarget);
				}}
			>
				<div className="learning-conditions">
					<ScopeField detail={detail} name="taskKey" />
					<ScopeField detail={detail} name="branch" />
					<ScopeField detail={detail} name="environment" />
				</div>
				<details className="learning-panel">
					<summary>Advanced tool restrictions</summary>
					<div className="learning-conditions">
						<ScopeField detail={detail} name="tool" />
						<ScopeField detail={detail} name="toolVersion" />
					</div>
				</details>
				{error && <p role="alert">{error}</p>}
				<button type="submit" className="settings-button settings-save">
					Save scope restriction
				</button>
			</form>
		</details>
	);
}

export function LearningDetailView({
	detail,
	decide,
	preview,
}: {
	detail: LearningDetail;
	decide: (decision: Decision) => void;
	preview: () => void;
}) {
	const { state } = detail;
	return (
		<section aria-labelledby="learning-detail">
			<h3 id="learning-detail" tabIndex={-1}>
				Review evidence
			</h3>
			<Badge item={state} />
			{state.correction !== null && (
				<>
					<h4>Corrected lesson</h4>
					<p>{state.correction}</p>
				</>
			)}
			{state.scope && (
				<>
					<h4>Scope restriction</h4>
					<ScopeList scope={state.scope} />
				</>
			)}
			{state.snoozeUntilMs !== null && (
				<p>Snoozed until {new Date(state.snoozeUntilMs).toLocaleString()}</p>
			)}
			{detail.claims.map(({ source, role, scope, subject, evidence }, index) => (
				<section key={index} className="learning-claim">
					<Passage source={source} role={role} />
					<SubjectLine subject={subject} />
					<h4>Applies when</h4>
					{scope ? (
						<>
							<ScopeList scope={scope} />
							<p className="small">
								From {new Date(scope.validFrom).toLocaleString()}
								{scope.validUntil && ` until ${new Date(scope.validUntil).toLocaleString()}`}
							</p>
						</>
					) : (
						<p className="small">Applicability has not been established.</p>
					)}
					{evidence.map((item, itemIndex) => (
						<Passage key={itemIndex} source={item} role={item.role} />
					))}
				</section>
			))}
			{detail.channel === "shadow" ? (
				<p>Shadow previews are read-only.</p>
			) : (
				<>
					<p>
						Approval records a local decision. It does not change instruction files or enable
						adaptive recall.
					</p>
					<CorrectLesson detail={detail} decide={decide} />
					<NarrowLesson detail={detail} decide={decide} />
					<div className="section-actions learning-actions">
						{state.approvalNeedsRefresh && (
							<button type="button" className="settings-button" onClick={preview}>
								Review updated lesson
							</button>
						)}
						{detail.approvalToken && state.status !== "approved" && (
							<button
								type="button"
								className="settings-button"
								onClick={() => decide({ action: "approve" })}
							>
								Approve lesson
							</button>
						)}
						<button
							type="button"
							className="settings-button"
							onClick={() => decide({ action: "dismiss" })}
						>
							Dismiss
						</button>
						<button
							type="button"
							className="settings-button"
							onClick={() => decide({ action: "snooze", snoozeUntilMs: Date.now() + 86_400_000 })}
						>
							Snooze for 1 day
						</button>
						{state.version > 0 && (
							<button
								type="button"
								className="settings-button"
								onClick={() => decide({ action: "undo" })}
							>
								Undo decision
							</button>
						)}
					</div>
				</>
			)}
		</section>
	);
}
