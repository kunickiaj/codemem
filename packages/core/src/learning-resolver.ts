import type {
	LearningApplicability,
	LearningClaimEvidence,
	LearningClaimRelationship,
	LearningClaimRevision,
} from "./learning-claim-store.js";

const DIMENSIONS = [
	"taskKey",
	"projectKey",
	"branch",
	"tool",
	"toolVersion",
	"environment",
] as const;
type Dimension = (typeof DIMENSIONS)[number];
type Scope = Readonly<Omit<LearningApplicability, "version"> & { projectKey: string }>;
type SuppressionKind = Extract<LearningClaimRelationship["kind"], "supersedes" | "resolves">;

/** The caller supplies one already eligible applicability version for each revision. */
export type LearningResolverClaim = Readonly<
	Pick<LearningClaimRevision, "revisionId"> & {
		projectKey: string;
		applicability: Readonly<LearningApplicability>;
		evidenceIds: readonly LearningClaimEvidence["evidenceId"][];
		/** Null for general guidance, including claims about a failure mode or cause. */
		incidentKey: string | null;
	}
>;

/** Trust boundary: the caller independently verifies the act and supplies only active proofs. */
export type VerifiedLearningLink = Readonly<
	Pick<LearningClaimRelationship, "fromRevisionId" | "toRevisionId" | "evidenceId"> & {
		kind: SuppressionKind;
		fromApplicabilityVersion: number;
		toApplicabilityVersion: number;
		proofId: string;
		basis: "explicit_revision" | "state_transition" | "confirmation";
	}
>;

/** An absent fact is unknown. Tool versions are exact values, never ranges or inferred defaults. */
export type LearningResolverContext = Readonly<
	Partial<Record<Exclude<Dimension, "projectKey">, string | null>> & {
		projectKey: string;
		at: string;
	}
>;

export interface LearningResolverInput {
	readonly claims: readonly LearningResolverClaim[];
	readonly relationships: readonly Readonly<LearningClaimRelationship>[];
	readonly verifiedLinks: readonly VerifiedLearningLink[];
	readonly context: LearningResolverContext;
}

type ReviewReason =
	| "unknown_context"
	| "unverified_link"
	| "different_subject"
	| "contradiction"
	| "competing_successors"
	| "cycle"
	| "unresolved_successor";

export type LearningClaimDecision = Readonly<{
	relationship: Readonly<LearningClaimRelationship>;
	/** The link's overlapping conditions. The decision also depends on the full input context. */
	scope: Scope;
}> &
	(
		| Readonly<{ action: "keep"; reason: "corroboration" | "qualification" | "scoped_exception" }>
		| Readonly<{ action: "review"; reason: ReviewReason }>
		| Readonly<{
				action: "suppress";
				reason: "verified_replacement" | "verified_resolution";
				proof: VerifiedLearningLink;
		  }>
	);

type Candidate = {
	relationship: Readonly<LearningClaimRelationship>;
	scope: Scope;
	match: "known" | "unknown";
	subjectMatches: boolean;
	proof?: VerifiedLearningLink;
};

function suppressionKind(kind: LearningClaimRelationship["kind"]): kind is SuppressionKind {
	return kind === "supersedes" || kind === "resolves";
}

function intersectScope(
	from: LearningResolverClaim,
	to: LearningResolverClaim,
	projectKey: string,
): Scope | undefined {
	const a = from.applicability;
	const b = to.applicability;
	const dimensions = { ...a };
	for (const key of DIMENSIONS) {
		if (a[key] !== null && b[key] !== null && a[key] !== b[key]) return undefined;
		dimensions[key] = a[key] ?? b[key];
	}
	if (dimensions.projectKey !== null && dimensions.projectKey !== projectKey) return undefined;
	// The store requires canonical UTC timestamps, which sort in chronological order.
	const validFrom = a.validFrom > b.validFrom ? a.validFrom : b.validFrom;
	let validUntil = a.validUntil;
	if (validUntil === null || (b.validUntil !== null && b.validUntil < validUntil)) {
		validUntil = b.validUntil;
	}
	const { taskKey, branch, tool, toolVersion, environment } = dimensions;
	return { projectKey, taskKey, branch, tool, toolVersion, environment, validFrom, validUntil };
}

function matchScope(scope: Scope, context: LearningResolverContext): Candidate["match"] | "no" {
	if (
		context.at < scope.validFrom ||
		(scope.validUntil !== null && context.at >= scope.validUntil)
	) {
		return "no";
	}
	let match: Candidate["match"] = "known";
	for (const key of DIMENSIONS) {
		if (scope[key] === null) continue;
		const actual = context[key];
		if (actual == null || actual === "") match = "unknown";
		else if (actual !== scope[key]) return "no";
	}
	return match;
}

function proofKey(
	link: Readonly<
		Pick<LearningClaimRelationship, "fromRevisionId" | "toRevisionId" | "kind" | "evidenceId">
	>,
	fromVersion: number,
	toVersion: number,
): string {
	return JSON.stringify([
		link.fromRevisionId,
		link.toRevisionId,
		link.kind,
		link.evidenceId,
		fromVersion,
		toVersion,
	]);
}

function makeCandidate(
	link: Candidate["relationship"],
	claims: ReadonlyMap<string, LearningResolverClaim>,
	proofs: ReadonlyMap<string, VerifiedLearningLink>,
	context: LearningResolverContext,
): Candidate | undefined {
	const from = claims.get(link.fromRevisionId);
	const to = claims.get(link.toRevisionId);
	if (from?.projectKey !== context.projectKey || to?.projectKey !== context.projectKey) {
		return undefined;
	}
	if (!from.evidenceIds.includes(link.evidenceId)) return undefined;
	const scope = intersectScope(from, to, context.projectKey);
	if (!scope) return undefined;
	const match = matchScope(scope, context);
	if (match === "no") return undefined;
	const subjectMatches =
		from.incidentKey === to.incidentKey && (link.kind !== "resolves" || to.incidentKey !== null);
	const proof = proofs.get(proofKey(link, from.applicability.version, to.applicability.version));
	return { relationship: link, scope, match, subjectMatches, ...(proof && { proof }) };
}

function isScopedException(exception: Scope, general: Scope): boolean {
	// A narrower condition can take precedence. A later start time alone cannot break a tie.
	const containsWindow =
		general.validFrom <= exception.validFrom &&
		(general.validUntil === null ||
			(exception.validUntil !== null && exception.validUntil <= general.validUntil));
	return (
		containsWindow &&
		DIMENSIONS.every((key) => general[key] === null || exception[key] === general[key]) &&
		DIMENSIONS.some((key) => general[key] === null && exception[key] !== null)
	);
}

type Choice = { winners: readonly Candidate[]; reason?: ReviewReason };

function chooseSuccessor(candidates: readonly Candidate[]): Choice {
	const possible = candidates.filter(({ subjectMatches }) => subjectMatches);
	const winners = possible.filter(
		(candidate) =>
			!possible.some(
				(other) =>
					other.match === "known" && other.proof && isScopedException(other.scope, candidate.scope),
			),
	);
	if (winners.length === 0) return { winners };
	if (winners.some(({ match }) => match === "unknown"))
		return { winners, reason: "unknown_context" };
	const first = winners[0]?.relationship;
	if (
		winners.some(
			({ relationship }) =>
				relationship.fromRevisionId !== first?.fromRevisionId || relationship.kind !== first?.kind,
		)
	) {
		return { winners, reason: "competing_successors" };
	}
	if (!winners.some(({ proof }) => proof)) return { winners, reason: "unverified_link" };
	return { winners };
}

function groupChoices(candidates: readonly Candidate[]): Map<string, Choice> {
	const groups = new Map<string, Candidate[]>();
	for (const candidate of candidates) {
		const { kind, toRevisionId } = candidate.relationship;
		if (!suppressionKind(kind)) continue;
		const group = groups.get(toRevisionId);
		if (group) group.push(candidate);
		else groups.set(toRevisionId, [candidate]);
	}
	return new Map([...groups].map(([id, group]) => [id, chooseSuccessor(group)]));
}

function collectContradictions(candidates: readonly Candidate[]): Map<string, ReviewReason | null> {
	const reviews = new Map<string, ReviewReason | null>();
	for (const { relationship } of candidates) {
		if (relationship.kind !== "contradicts") continue;
		reviews.set(relationship.fromRevisionId, "contradiction");
		reviews.set(relationship.toRevisionId, "contradiction");
	}
	return reviews;
}

type Edges = Map<string, string[]>;

function addEdge(edges: Edges, from: string, to: string): void {
	const adjacent = edges.get(from);
	if (adjacent) adjacent.push(to);
	else edges.set(from, [to]);
}

function visitPostorder(start: string, edges: Edges, seen: Set<string>): string[] {
	const pending = [{ id: start, finished: false }];
	const order: string[] = [];
	while (pending.length > 0) {
		const step = pending.pop();
		if (!step) break;
		const { id, finished } = step;
		if (finished) {
			order.push(id);
			continue;
		}
		if (seen.has(id)) continue;
		seen.add(id);
		pending.push({ id, finished: true });
		for (const next of edges.get(id) ?? []) pending.push({ id: next, finished: false });
	}
	return order;
}

function findVerifiedCycles(candidates: readonly Candidate[]): Set<string> {
	const outgoing: Edges = new Map();
	const incoming: Edges = new Map();
	for (const { relationship, match, subjectMatches, proof } of candidates) {
		if (match !== "known" || !subjectMatches || !proof || !suppressionKind(relationship.kind)) {
			continue;
		}
		const { toRevisionId, fromRevisionId } = relationship;
		addEdge(outgoing, toRevisionId, fromRevisionId);
		addEdge(incoming, fromRevisionId, toRevisionId);
	}
	// Walk the reversed edges in decreasing finish order to collect strongly connected components.
	const seen = new Set<string>();
	const finishOrder = [...outgoing.keys()].flatMap((id) => visitPostorder(id, outgoing, seen));
	const assigned = new Set<string>();
	const cycles = new Set<string>();
	for (const id of finishOrder.reverse()) {
		const component = visitPostorder(id, incoming, assigned);
		if (component.length > 1 || outgoing.get(id)?.includes(id)) {
			for (const member of component) cycles.add(member);
		}
	}
	return cycles;
}

function followSuccessors(
	start: string,
	choices: ReadonlyMap<string, Choice>,
	reviews: Map<string, ReviewReason | null>,
): void {
	const path: string[] = [];
	let cursor = start;
	// Every chosen edge has a verified proof, so its cycles were already marked.
	while (!reviews.has(cursor)) {
		const choice = choices.get(cursor);
		const next = choice?.winners[0]?.relationship.fromRevisionId;
		if (choice?.reason || next === undefined) {
			reviews.set(cursor, choice?.reason ?? null);
			break;
		}
		path.push(cursor);
		cursor = next;
	}
	const reason = reviews.get(cursor) === null ? null : "unresolved_successor";
	for (const id of path) reviews.set(id, reason);
}

function decide(
	candidate: Candidate,
	choices: ReadonlyMap<string, Choice>,
	reviews: ReadonlyMap<string, ReviewReason | null>,
): LearningClaimDecision {
	const { relationship, scope, match, subjectMatches, proof } = candidate;
	const decision = { relationship, scope };
	const { kind, toRevisionId } = relationship;
	if (match === "unknown") return { ...decision, action: "review", reason: "unknown_context" };
	if (kind === "reinforces") return { ...decision, action: "keep", reason: "corroboration" };
	if (kind === "qualifies") return { ...decision, action: "keep", reason: "qualification" };
	if (kind === "contradicts") return { ...decision, action: "review", reason: "contradiction" };
	if (!subjectMatches) return { ...decision, action: "review", reason: "different_subject" };
	const review = reviews.get(toRevisionId);
	if (review === "cycle" || review === "contradiction") {
		return { ...decision, action: "review", reason: review };
	}
	const choice = choices.get(toRevisionId);
	if (!choice?.winners.includes(candidate)) {
		return { ...decision, action: "keep", reason: "scoped_exception" };
	}
	if (review) return { ...decision, action: "review", reason: review };
	if (!proof) return { ...decision, action: "review", reason: "unverified_link" };
	const reason = kind === "resolves" ? "verified_resolution" : "verified_replacement";
	return { ...decision, action: "suppress", reason, proof };
}

/**
 * Evaluate links in order for one context. Only suppress the linked toRevisionId.
 * Recompute when the context, eligible snapshot or active proofs change.
 */
export function resolveLearningClaims(
	input: LearningResolverInput,
): readonly LearningClaimDecision[] {
	const { context } = input;
	const at = new Date(context.at);
	if (
		!context.projectKey ||
		!/^\d{4}-/.test(context.at) ||
		!Number.isFinite(at.getTime()) ||
		at.toISOString() !== context.at
	)
		return [];
	const claims = new Map(input.claims.map((claim) => [claim.revisionId, claim]));
	if (claims.size !== input.claims.length) return [];
	const proofs = new Map(
		input.verifiedLinks.map((proof) => [
			proofKey(proof, proof.fromApplicabilityVersion, proof.toApplicabilityVersion),
			proof,
		]),
	);
	const candidates = input.relationships.flatMap((link) => {
		const candidate = makeCandidate(link, claims, proofs, context);
		return candidate ? [candidate] : [];
	});
	const reviews = collectContradictions(candidates);
	for (const id of findVerifiedCycles(candidates)) reviews.set(id, "cycle");
	const choices = groupChoices(candidates);
	for (const id of choices.keys()) followSuccessors(id, choices, reviews);
	return candidates.map((candidate) => decide(candidate, choices, reviews));
}
