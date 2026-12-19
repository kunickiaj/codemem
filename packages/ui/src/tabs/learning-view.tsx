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
		? "Git history confirms the workflow setting changed"
		: "Git history was inconclusive";
	return (
		<p>
			{result} on <bdi>{branch}</bdi> at <code>{commit}</code>.
		</p>
	);
}

function ProposedRelationships({ proposals, rate }: { proposals: Comparison[]; rate: Rate }) {
	return (
		<section>
			<h3>Proposed relationships</h3>
			<p className="small">
				Model suggestions, historical checks and your ratings do not change recall.
			</p>
			<ul className="learning-items">
				{proposals.map((item) => (
					<li key={item.id}>
						<details id={`comparison-${item.id}`}>
							<summary>
								{item.newer.title || "Newer observation"} · {RELATIONSHIPS[item.kind]}{" "}
								{item.earlier.title || "earlier observation"}
							</summary>
							<p>{item.rationale}</p>
							<p className="small">
								Requested model: {item.requestedModel} ({item.provider})
							</p>
							<HistoricalCheck item={item} />
							<strong>Newer observation</strong>
							<blockquote>{item.newer.body}</blockquote>
							<strong>Earlier observation</strong>
							<blockquote>{item.earlier.body}</blockquote>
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
			<div className="learning-queue">
				<QueueSection title="Needs review" items={page.items.filter(needsReview)} open={open} />
				<QueueSection
					title="Recent activity"
					items={page.items.filter((item) => !needsReview(item))}
					open={open}
				/>
			</div>
			{page.comparisons && page.comparisons.binding === comparisonBinding && (
				<ProposedRelationships proposals={page.comparisons.proposals} rate={rate} />
			)}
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

function EditForms({
	detail,
	decide,
}: {
	detail: LearningDetail;
	decide: (decision: Decision) => void;
}) {
	const [scopeError, setScopeError] = useState("");
	const [correctionError, setCorrectionError] = useState("");
	return (
		<div className="learning-edit">
			<details>
				<summary>Correct lesson</summary>
				<form
					className="field"
					onSubmit={(event) => {
						event.preventDefault();
						const correction = String(
							new FormData(event.currentTarget).get("correction") ?? "",
						).trim();
						if (!correction) return setCorrectionError("Enter a correction.");
						if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(correction))
							return setCorrectionError("Remove control or formatting characters before saving.");
						decide({ action: "correct", correction });
					}}
				>
					<label>
						Correction <input name="correction" required maxLength={256} />
					</label>
					{correctionError && <p role="alert">{correctionError}</p>}
					<button className="settings-button" type="submit">
						Save correction
					</button>
				</form>
			</details>
			<details>
				<summary>Narrow scope</summary>
				<form
					className="field"
					onSubmit={(event) => {
						event.preventDefault();
						const data = new FormData(event.currentTarget);
						const fields = Object.keys(SCOPE_LABELS).map((key) => [
							key,
							String(data.get(key) ?? "").trim(),
						]);
						const scope = Object.fromEntries(fields.filter(([, value]) => value));
						const error = checkScopeRestriction(detail, scope);
						setScopeError(error);
						if (!error) decide({ action: "narrow", scope });
					}}
				>
					{Object.entries(SCOPE_LABELS).map(([key, label]) => (
						<label key={key}>
							{label} <input name={key} maxLength={256} />
						</label>
					))}
					{scopeError && <p role="alert">{scopeError}</p>}
					<button className="settings-button" type="submit">
						Save scope restriction
					</button>
				</form>
			</details>
		</div>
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
			{detail.claims.map(({ source, role, scope, evidence }, index) => (
				<section key={index} className="learning-claim">
					<Passage source={source} role={role} />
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
					<EditForms detail={detail} decide={decide} />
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
