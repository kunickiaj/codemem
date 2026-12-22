import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { beginLearningAccess } from "./learning-access.js";
import type { LearningApplicability } from "./learning-claim-store.js";
import { hasOneOffLimit, interpretLesson } from "./learning-meaning.js";
import { isLearningPilotStore } from "./learning-pilot-store.js";
import { beginLearningReview } from "./learning-review-repository.js";
import { proposeChoices, type SemanticProvider } from "./learning-semantic-provider.js";
import { learningStandingIntent } from "./learning-standing-intent.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { SemanticIdentityChangedError } from "./semantic/semantic-executor-seam.js";

type Reads = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
type Review = ReturnType<typeof beginLearningReview>;

// Offline human judgements describe meaning, never permission. A confirmation
// alone attests neither to cross-project intent nor to equivalence of wording.
const label = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[a-z0-9_-]+$/);
const judgement = z.strictObject({
	displayRevision: z.string().length(64),
	eventId: z.string().min(1).max(128),
	intent: z.enum(["personal", "project"]),
	decision: label,
	alternative: label,
});
type Judgement = z.infer<typeof judgement>;
type Meaning = Omit<Judgement, "intent"> & { intent?: Judgement["intent"] };

function passage(read: Reads, review: Review, displayRevision: string, repository: string) {
	const proposal = review.getCurrent(displayRevision);
	if (proposal?.channel !== "shadow" || proposal.dependencies.length !== 1) return;
	const [dep] = proposal.dependencies;
	if (dep?.role !== "supports") return;
	const claim = read.reviewClaim(dep.claimRevisionId);
	const scope = claim?.confirmedScope;
	if (
		!claim ||
		!scope ||
		scope.projectKey !== repository ||
		scope.version !== dep.applicabilityVersion
	)
		return;
	if (!claim.applicability.some((item) => isDeepStrictEqual(item, scope))) return;
	const revision = read.revision(dep.claimRevisionId, 64);
	if (!revision) return;
	const { source } = revision;
	// The worker records the confirmed act itself as support. Any other
	// evidence needs its own review, even if its excerpt is identical.
	if (
		revision.evidence.some(
			(item) => item.stance !== "supports" || !isDeepStrictEqual(item.source, source),
		)
	)
		return;
	const root = source.rootInteractionId;
	const memory = read.memory(claim.primary.memoryId);
	const session = memory?.session_id;
	const field = memory?.[claim.primary.field];
	if (!root || !session || !field || hasOneOffLimit(field)) return;
	const lesson = interpretLesson(claim.primary, { field, repository, confirmedScope: scope });
	if (lesson.subject === "fact" || lesson.subject === "other_preference") return;
	return {
		lesson,
		root,
		session,
		eventId: source.eventId,
		span: source.span,
		displayRevision,
		scope,
		primary: claim.primary,
	};
}

type Passage = NonNullable<ReturnType<typeof passage>>;
const conditions = ["taskKey", "branch", "tool", "toolVersion", "environment"] as const;

function windowEnd({ validUntil }: LearningApplicability) {
	return validUntil === null ? Infinity : Date.parse(validUntil);
}

function compareScope(a: LearningApplicability, b: LearningApplicability) {
	const endA = windowEnd(a);
	const endB = windowEnd(b);
	let narrower = b.validFrom > a.validFrom || endB < endA;
	let broader = b.validFrom < a.validFrom || endB > endA;
	for (const key of conditions) {
		if (a[key] === b[key]) continue;
		if (a[key] === null) narrower = true;
		else if (b[key] === null) broader = true;
		else return "disjoint";
	}
	if (narrower && broader) return "partial";
	if (narrower) return "narrower";
	if (broader) return "broader";
	return "same";
}

function compareMeaning(anchor: Passage, other: Passage, labels?: ReadonlyMap<string, Meaning>) {
	if (!labels)
		return { same: anchor.primary.excerpt === other.primary.excerpt, projectOnly: false };
	const a = labels.get(anchor.displayRevision);
	const b = labels.get(other.displayRevision);
	if (
		!a ||
		!b ||
		a.eventId !== anchor.eventId ||
		b.eventId !== other.eventId ||
		a.decision !== b.decision
	)
		return;
	if (a.intent === "project" && b.intent === "personal") return;
	return {
		same: a.alternative === b.alternative,
		projectOnly: a.intent === "personal" && b.intent === "project",
	};
}

function compare(anchor: Passage, other: Passage, labels?: ReadonlyMap<string, Meaning>) {
	const scope = compareScope(anchor.scope, other.scope);
	if (scope !== "same" && scope !== "narrower") return;
	const meaning = compareMeaning(anchor, other, labels);
	if (!meaning) return;
	const { same, projectOnly } = meaning;
	if (projectOnly) return same ? "project_support" : "possible_project_exception";
	if (scope === "same") return same ? "reinforcement" : "competing_guidance";
	return same ? "scoped_support" : "possible_exception";
}

function reconcile(passages: Passage[], labels?: ReadonlyMap<string, Meaning>) {
	// Confirmation request IDs distinguish decisions, not source sessions.
	if (new Set(passages.map((item) => item.session)).size !== passages.length) return null;
	const [anchor, ...others] = passages;
	if (!anchor || !others.length) return null;
	const comparisons = [];
	for (const other of others) {
		const relation = compare(anchor, other, labels);
		if (!relation) return null;
		comparisons.push({
			subject: other.lesson.subject,
			intent: labels?.get(other.displayRevision)?.intent,
			displayRevision: other.displayRevision,
			primary: other.primary,
			scope: other.scope,
			relation,
		});
	}
	return {
		anchor: {
			subject: anchor.lesson.subject,
			intent: labels?.get(anchor.displayRevision)?.intent,
			displayRevision: anchor.displayRevision,
			primary: anchor.primary,
			scope: anchor.scope,
		},
		comparisons,
	};
}

/** The caller selects related passages, broadest first. Rebuild on each preview:
 * no stored summary, inferred replacement, approval or change to the source reviews. */
export function previewLearningSynthesis(
	store: PackDeliveryStore,
	repository: string,
	displays: readonly string[],
) {
	return preview(store, repository, displays);
}

/** Supply the personal default first when comparing it with project guidance. */
export function previewGuidanceReconciliation(
	store: PackDeliveryStore,
	repository: string,
	annotations: unknown,
) {
	const parsed = z.array(judgement).min(2).max(16).safeParse(annotations);
	if (!parsed.success) return null;
	const labels = new Map(parsed.data.map((item) => [item.displayRevision, item]));
	if (labels.size !== parsed.data.length) return null;
	return preview(store, repository, [...labels.keys()], labels);
}

/** Offline suggestions only. Keep the actual confirmation scope even for a personal preference. */
export function previewAutomaticReconciliation(
	store: PackDeliveryStore,
	repository: string,
	displays: readonly string[],
) {
	return preview(store, repository, displays, "automatic");
}

function automaticComparison(passages: Passage[]) {
	const labels = new Map<string, Judgement>();
	for (const { lesson, eventId, displayRevision } of passages) {
		const meaning = lesson.guidance;
		if (!meaning || !eventId) return null;
		labels.set(displayRevision, { ...meaning, eventId, displayRevision });
	}
	return broadComparison(passages, labels);
}

type SupervisedProject = { repository: string; owner: string; version: number };
export type ReconciliationReader = () => ReturnType<typeof automaticComparison>;

function currentShadowDisplays(
	store: PackDeliveryStore,
	{ owner, version }: SupervisedProject,
	read: Reads,
) {
	if (
		read.ownerStamp !== owner ||
		!store.db
			.prepare("SELECT 1 FROM local_adaptive_learning WHERE id=1 AND enabled=1 AND version=?")
			.get(version)
	)
		return [];
	// Never discard the seventeenth display: it could contradict the others.
	return store.db
		.prepare<
			[string],
			{ display_revision: string }
		>(`SELECT display_revision FROM project_learning_review_proposals
		WHERE owner_stamp=? AND channel='shadow' AND is_current=1 ORDER BY display_revision LIMIT 17`)
		.all(owner);
}

function supervisedSnapshot(
	store: PackDeliveryStore,
	project: SupervisedProject,
	signal: AbortSignal,
) {
	if (signal.aborted || !store.db.open || store.db.inTransaction || store.db.memory) return null;
	const { repository, owner } = project;
	const review = beginLearningReview(store, repository);
	const standing = learningStandingIntent(store);
	return beginLearningAccess(store, repository).useShadowReads((read) => {
		const displays = currentShadowDisplays(store, project, read);
		if (displays.length < 2 || displays.length > 16) return null;
		const passages: Passage[] = [];
		const roots = new Set<string>();
		const binding = [];
		for (const { display_revision: id } of displays) {
			const next = passage(read, review, id, repository);
			if (!next?.eventId || roots.has(next.root)) return null;
			const generation = standing.standingGeneration({
				repositoryIdentity: repository,
				ownerStamp: owner,
				eventId: next.eventId,
				rootInteractionId: next.root,
				span: next.span,
			});
			if (generation === undefined) return null;
			roots.add(next.root);
			passages.push(next);
			binding.push([id, generation]);
		}
		const preview = automaticComparison(passages);
		if (!preview || passages.some((p) => windowEnd(p.scope) <= Date.now())) return null;
		return { preview, binding };
	});
}

/** The host retains opaque revisions and grant generations, never cached excerpts. */
export function prepareSupervisedReconciliation(
	store: PackDeliveryStore,
	project: SupervisedProject,
	signal: AbortSignal,
): ReconciliationReader | undefined {
	const binding = supervisedSnapshot(store, project, signal)?.binding;
	if (!binding) return;
	return () => {
		try {
			const current = supervisedSnapshot(store, project, signal);
			return current && isDeepStrictEqual(binding, current.binding) ? current.preview : null;
		} catch (error) {
			if (error instanceof SemanticIdentityChangedError) return null;
			throw error;
		}
	};
}

function broadComparison(passages: Passage[], labels?: ReadonlyMap<string, Meaning>) {
	// Memory IDs break ties for display only. Every reference must still
	// cover all the other passages, and none gains replacement authority.
	const ordered = passages.toSorted((a, b) => a.primary.memoryId - b.primary.memoryId);
	for (const anchor of ordered) {
		const result = reconcile([anchor, ...ordered.filter((item) => item !== anchor)], labels);
		if (result) return result;
	}
	return null;
}

function preview(
	store: PackDeliveryStore,
	repository: string,
	displays: readonly string[],
	labels?: ReadonlyMap<string, Judgement> | "automatic",
) {
	const snapshot = readSnapshot(store, repository, displays);
	if (!snapshot) return null;
	if (labels === "automatic") return automaticComparison(snapshot.passages);
	if (!labels) {
		if (snapshot.passages.some(({ lesson }) => !lesson.guidance)) return null;
		return reconcile(snapshot.passages);
	}
	// Offline labels may group choices, but cannot supply or change a subject.
	const choices = new Map<string, Meaning>();
	for (const { displayRevision, lesson } of snapshot.passages) {
		const label = labels.get(displayRevision);
		if (!label || (lesson.guidance && lesson.guidance.intent !== label.intent)) return null;
		choices.set(displayRevision, { ...label, intent: lesson.guidance?.intent });
	}
	return reconcile(snapshot.passages, choices);
}

function readSnapshot(store: PackDeliveryStore, repository: string, displays: readonly string[]) {
	if (
		!isLearningPilotStore(store) ||
		store.db.inTransaction ||
		displays.length < 2 ||
		displays.length > 16
	)
		return null;
	const review = beginLearningReview(store, repository);
	return beginLearningAccess(store, repository).useShadowReads((read) => {
		const version = store.db
			.prepare("SELECT version FROM local_adaptive_learning WHERE id=1 AND enabled=1")
			.pluck()
			.get();
		if (typeof version !== "number") return null;
		const roots = new Map<string, Passage>();
		for (const display of displays) {
			const next = passage(read, review, display, repository);
			if (!next || roots.has(next.root)) return null;
			roots.set(next.root, next);
		}
		return { owner: read.ownerStamp, version, passages: [...roots.values()] };
	});
}

function modelSnapshot(store: PackDeliveryStore, repository: string, selected: readonly string[]) {
	if (!store.db.open) return null;
	try {
		const snapshot = readSnapshot(store, repository, selected);
		if (!snapshot || snapshot.passages.length !== selected.length) return null;
		// The same group must yield the same numbered input regardless of click order.
		snapshot.passages.sort((a, b) => a.primary.memoryId - b.primary.memoryId);
		return snapshot;
	} catch (error) {
		if (error instanceof SemanticIdentityChangedError) return null;
		throw error;
	}
}

/** Disposable pilot only. The model groups choices, never scopes, source IDs or suppression. */
export async function previewModelReconciliation(
	store: PackDeliveryStore,
	repository: string,
	displays: readonly string[],
	provider: SemanticProvider,
	cancellation?: AbortSignal,
) {
	const assessment = await assessModelReconciliation(
		store,
		repository,
		displays,
		provider,
		cancellation,
	);
	return assessment?.preview ?? null;
}

/** Retain only a rejected pair's classification for offline model scoring. */
export async function assessModelReconciliation(
	store: PackDeliveryStore,
	repository: string,
	displays: readonly string[],
	provider: SemanticProvider,
	cancellation?: AbortSignal,
) {
	const timeout = AbortSignal.timeout(60_000);
	const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
	if (signal.aborted || displays.length > 16) return null;
	const selected = [...displays];
	const before = modelSnapshot(store, repository, selected);
	if (!before || !broadComparison(before.passages)) return null;
	const excerpts = before.passages.map((item) => item.primary.excerpt);
	const choices = await proposeChoices(excerpts, provider, signal);
	if (!choices || signal.aborted) return null;
	const current = modelSnapshot(store, repository, selected);
	if (!current || !isDeepStrictEqual(before, current)) return null;
	return assessChoices(current.passages, choices);
}

function assessChoices(passages: Passage[], choices: readonly number[]) {
	const labels = new Map<string, Meaning>();
	for (const [index, { eventId, displayRevision }] of passages.entries()) {
		const choice = choices[index];
		if (!eventId || choice === undefined) return null;
		labels.set(displayRevision, {
			eventId,
			displayRevision,
			decision: "proposed",
			alternative: String(choice),
		});
	}
	const preview = broadComparison(passages, labels);
	if (!preview) return null;
	if (passages.some(({ primary }) => hasOneOffLimit(primary.excerpt))) {
		const withheld =
			preview.comparisons.length === 1 ? preview.comparisons[0]?.relation : undefined;
		return { preview: null, withheld };
	}
	return { preview, withheld: undefined };
}
