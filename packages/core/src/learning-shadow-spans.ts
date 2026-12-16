import type { LearningClaimRevision } from "./learning-claim-store.js";
import type {
	LearningClaimDecision,
	LearningResolverClaim,
	LearningResolverContext,
} from "./learning-resolver.js";
import {
	extractLearningSignals,
	type LearningCandidate,
	type LearningEventLink,
	type LearningSpan,
} from "./learning-signals.js";

type ShadowClaim = Readonly<
	Pick<LearningClaimRevision, "source"> &
		Pick<LearningResolverClaim, "revisionId" | "projectKey" | "applicability"> & {
			/** The whole excerpt, independently verified against the original act. */
			original: Readonly<LearningEventLink> | null;
		}
>;

export interface LearningShadowSource {
	readonly observation: LearningCandidate["observation"];
	/** Evidence outside retrieval can validate decisions without contributing text. */
	readonly role: "candidate" | "evidence-only";
	/** The caller has verified that independent excerpts can stand alone. */
	readonly separation: "separable" | "inseparable";
	/** Include all known claim ranges, even those without verified evidence. */
	readonly claims: readonly ShadowClaim[];
}

export interface LearningShadowSpan {
	readonly revisionId: string;
	readonly span: Readonly<LearningSpan>;
	readonly text: string;
}

export interface LearningShadowInput {
	readonly sources: readonly LearningShadowSource[];
	readonly context: LearningResolverContext;
	/** Complete decision set for the same authorized snapshot and context, before retrieval cuts. */
	readonly decisions: readonly LearningClaimDecision[];
}

type Scope = LearningClaimDecision["scope"] | ShadowClaim["applicability"];
const DIMENSIONS = [
	"projectKey",
	"taskKey",
	"branch",
	"tool",
	"toolVersion",
	"environment",
] as const;

function isTimestamp(value: string): boolean {
	const date = new Date(value);
	return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function matchScope(scope: Scope, context: LearningResolverContext): "known" | "unknown" | "no" {
	if (
		!isTimestamp(scope.validFrom) ||
		(scope.validUntil !== null && !isTimestamp(scope.validUntil)) ||
		context.at < scope.validFrom ||
		(scope.validUntil !== null && context.at >= scope.validUntil)
	) {
		return "no";
	}
	let match: "known" | "unknown" = "known";
	for (const key of DIMENSIONS) {
		const expected = scope[key];
		if (expected === null) continue;
		const actual = context[key];
		if (!actual?.trim()) match = "unknown";
		else if (actual !== expected) return "no";
	}
	return match;
}

function currentRange(span: LearningSpan, observation: LearningShadowSource["observation"]) {
	const { memoryImportKey, memoryRev, field, start, end } = span;
	if (memoryImportKey !== observation.import_key || memoryRev !== observation.rev) return false;
	if (field !== "title" && field !== "narrative" && field !== "body_text") return false;
	return (
		Number.isSafeInteger(start) &&
		Number.isSafeInteger(end) &&
		start >= 0 &&
		start < end &&
		end <= (observation[field]?.length ?? 0)
	);
}

function verifyExcerpt(claim: ShadowClaim, observation: LearningShadowSource["observation"]) {
	const { source, original } = claim;
	if (!original || !source.eventId || !source.rootInteractionId) return undefined;
	const { memoryImportKey, memoryRev, field, start, end } = source.span;
	const span = { memoryImportKey, memoryRev, field, start, end };
	const text = original.excerpt;
	const { signals, independentRoots } = extractLearningSignals(
		[{ observation, span, eventId: source.eventId, text }],
		[original],
	);
	const [signal] = signals;
	if (
		signal?.origin !== source.origin ||
		signal?.rootInteractionId !== source.rootInteractionId ||
		!independentRoots.includes(source.rootInteractionId)
	) {
		return undefined;
	}
	return { revisionId: claim.revisionId, span, text };
}

function overlapping(left: LearningSpan, right: LearningSpan): boolean {
	return left.field === right.field && left.start < right.end && right.start < left.end;
}

function duplicates(keys: Iterable<string>): ReadonlySet<string> {
	const seen = new Set<string>();
	const repeated = new Set<string>();
	for (const key of keys) {
		if (seen.has(key)) repeated.add(key);
		seen.add(key);
	}
	return repeated;
}

function verifySource(
	source: LearningShadowSource,
	context: LearningResolverContext,
	repeatedRevisions: ReadonlySet<string>,
) {
	const { observation } = source;
	if (observation.active !== 1 || observation.deleted_at !== null) return [];
	const current = source.claims.filter((claim) => currentRange(claim.source.span, observation));
	return current.flatMap((claim) => {
		const { revisionId, projectKey, applicability } = claim;
		if (
			!revisionId ||
			repeatedRevisions.has(revisionId) ||
			projectKey !== context.projectKey ||
			matchScope(applicability, context) !== "known"
		) {
			return [];
		}
		// The resolver's proof can be independent of permission to quote an excerpt.
		const renderable =
			source.role === "candidate" &&
			source.separation === "separable" &&
			!current.some(
				(other) => other !== claim && overlapping(claim.source.span, other.source.span),
			);
		const span = renderable ? verifyExcerpt(claim, observation) : undefined;
		return [{ revisionId, span, version: applicability.version }];
	});
}

function unknownContextRevisions(
	decisions: LearningShadowInput["decisions"],
	context: LearningResolverContext,
) {
	const unknown = new Set<string>();
	const unresolvedTargets = new Set<string>();
	const predecessors = new Map<string, string[]>();
	for (const decision of decisions) {
		if (decision.relationship.kind === "reinforces") continue;
		const match = matchScope(decision.scope, context);
		if (match === "no") continue;
		const { fromRevisionId, toRevisionId } = decision.relationship;
		if (match === "unknown" || decision.reason === "unknown_context") {
			unknown.add(fromRevisionId);
			unknown.add(toRevisionId);
			unresolvedTargets.add(toRevisionId);
			// Contradictions affect both endpoints. Replacements only affect their target.
			if (decision.relationship.kind === "contradicts") unresolvedTargets.add(fromRevisionId);
		} else if (decision.reason === "unresolved_successor") {
			const earlier = predecessors.get(fromRevisionId) ?? [];
			earlier.push(toRevisionId);
			predecessors.set(fromRevisionId, earlier);
		}
	}
	for (const id of includePredecessors(unresolvedTargets, predecessors)) unknown.add(id);
	return unknown;
}

function includePredecessors(targets: Set<string>, predecessors: ReadonlyMap<string, string[]>) {
	// Set iteration also visits newly discovered predecessors, once per revision.
	for (const id of targets) {
		for (const earlier of predecessors.get(id) ?? []) {
			targets.add(earlier);
		}
	}
	return targets;
}

function withheldRevisions(
	decisions: LearningShadowInput["decisions"],
	context: LearningResolverContext,
	versions: ReadonlyMap<string, number>,
) {
	const withheld = unknownContextRevisions(decisions, context);
	const preferred = new Set<string>();
	for (const decision of decisions) {
		if (decision.action !== "suppress" || matchScope(decision.scope, context) !== "known") continue;
		const { fromRevisionId, toRevisionId } = decision.relationship;
		if (
			versions.get(fromRevisionId) === decision.proof.fromApplicabilityVersion &&
			versions.get(toRevisionId) === decision.proof.toApplicabilityVersion
		) {
			withheld.add(toRevisionId);
			preferred.add(fromRevisionId);
		}
	}
	return { withheld, preferred };
}

/**
 * Shadow-only. The caller must revalidate identity, access, sources, active proofs, and every
 * connected revision together before supplying decisions. This helper grants no authority and
 * does not rebuild the relationship graph. The renderer may use only returned excerpts and
 * opaque locators, never backfill omitted text or metadata from the originals.
 */
export function projectLearningShadow(input: LearningShadowInput): {
	spans: readonly LearningShadowSpan[];
	preferredRevisions: ReadonlySet<string>;
} {
	const { sources, context, decisions } = input;
	if (!context.projectKey.trim() || !isTimestamp(context.at)) {
		return { spans: [], preferredRevisions: new Set() };
	}
	const repeatedSources = duplicates(
		sources.map(({ observation }) => observation.import_key ?? ""),
	);
	const repeatedRevisions = duplicates(
		sources.flatMap(({ claims }) => claims.map(({ revisionId }) => revisionId)),
	);
	const verified = sources.flatMap((source) =>
		repeatedSources.has(source.observation.import_key ?? "")
			? []
			: verifySource(source, context, repeatedRevisions),
	);
	const versions = new Map(verified.map(({ revisionId, version }) => [revisionId, version]));
	const { withheld, preferred } = withheldRevisions(decisions, context, versions);
	const spans = verified.flatMap(({ span }) =>
		span && !withheld.has(span.revisionId) ? [span] : [],
	);
	return {
		spans,
		preferredRevisions: new Set(
			spans.map(({ revisionId }) => revisionId).filter((id) => preferred.has(id)),
		),
	};
}

export function projectLearningShadowSpans(
	input: LearningShadowInput,
): readonly LearningShadowSpan[] {
	return projectLearningShadow(input).spans;
}
