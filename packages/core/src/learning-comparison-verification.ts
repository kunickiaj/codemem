import { createHash } from "node:crypto";
import { beginLearningAccess } from "./learning-access.js";
import { latestComparisonFeedback } from "./learning-comparison-display.js";
import { beginComparisonStore, projectionRows, replayPair } from "./learning-comparison-store.js";
import { currentComparisonSubscription, localComparisonPolicy } from "./learning-delivery.js";
import { checkoutStatement } from "./learning-fact-ranking.js";
import { matchesLocalRanking } from "./learning-local-candidates.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import {
	type LearningResolverClaim,
	resolveLearningClaims,
	type VerifiedLearningLink,
} from "./learning-resolver.js";
import { shardSchedulePair } from "./learning-shard-schedule.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

/** Independent, permitted repository facts in first-parent order through the pinned
 * checkout. Each subject identifies one setting, including its job and enforcement
 * scope. Neither the model nor the observation supplies these snapshots. */
export interface BranchHistory {
	repository: string;
	branch: string;
	snapshots: readonly {
		commit: string;
		firstParent: string | null;
		facts: readonly { subject: string; body: string }[];
	}[];
}

type Request = {
	repository: string;
	branch: string;
	head: string;
	preferenceVersion: number;
	grant: AbortSignal;
	history: BranchHistory;
	seedId: number;
	query?: string;
	project?: string | null;
};
type Reads = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
type Pair = NonNullable<ReturnType<ReturnType<typeof beginComparisonStore>["replay"]>>;
type Snapshot = BranchHistory["snapshots"][number];

function fact(snapshot: Snapshot, body: string) {
	const matches = snapshot.facts.filter((item) => item.body === body);
	const subject = matches[0]?.subject;
	if (matches.length !== 1 || !subject?.trim() || !body.trim()) return null;
	if (snapshot.facts.filter((item) => item.subject === subject).length !== 1) return null;
	return subject;
}

export function transition(
	{
		history,
		head,
		branch,
		repository,
	}: Pick<Request, "history" | "head" | "branch" | "repository">,
	earlier: string,
	newer: string,
) {
	if (
		!branch.trim() ||
		history.repository !== repository ||
		history.branch !== branch ||
		earlier === newer
	)
		return null;
	const { snapshots } = history;
	const tip = snapshots.at(-1);
	if (!tip || !head.trim() || tip.commit !== head) return null;
	if (tip.facts.some((item) => item.body === earlier)) return null;
	const subject = fact(tip, newer);
	if (!subject || new Set(snapshots.map((item) => item.commit)).size !== snapshots.length)
		return null;
	// Require the immediate preceding value, not merely some ancestor with a similar passage.
	for (let i = snapshots.length - 2; i >= 0; i--) {
		const before = snapshots[i];
		if (!before?.commit.trim() || snapshots[i + 1]?.firstParent !== before.commit) return null;
		if (fact(before, newer) === subject) continue;
		if (fact(before, earlier) !== subject) return null;
		return createHash("sha256")
			.update(
				JSON.stringify([
					repository,
					branch,
					head,
					subject,
					before.commit,
					snapshots[i + 1]?.commit,
					earlier,
					newer,
				]),
			)
			.digest("hex");
	}
	return null;
}

export function shardScheduleProof(
	pin: Parameters<typeof transition>[0],
	...rows: Parameters<typeof shardSchedulePair>
) {
	const pair = shardSchedulePair(...rows);
	return pair ? transition(pin, pair.before, pair.after) : null;
}

type Observation = NonNullable<ReturnType<Reads["memory"]>>;

// The exact source field may differ from the canonical statement Git verifies.
function projectionStatements(earlier: Observation, newer: Observation) {
	const claim = checkoutStatement(newer);
	if (!claim) {
		const pair = shardSchedulePair(earlier, newer);
		if (pair) return { ...pair, excerpt: true };
		return;
	}
	const before = checkoutStatement(earlier, claim.subject)?.body;
	if (before)
		return {
			before,
			after: claim.body,
			source: before,
			excerpt: !!(newer.narrative || newer.facts),
		};
}

// Only separable fields may be edited or attributed as replacements.
export function recallStatements(earlier: Observation, newer: Observation) {
	const pair = projectionStatements(earlier, newer);
	if (pair?.source) return { ...pair, source: pair.source };
}

function verify(
	read: Reads,
	request: Request,
	id: string,
	pair: Pair,
	scope: "body" | "statement" = "body",
) {
	const { from, to, preferenceVersion } = pair.input;
	if (to.id !== request.seedId || preferenceVersion !== request.preferenceVersion) return null;
	const newer = read.memory(from.id);
	const earlier = read.memory(to.id);
	if (!newer || !earlier || newer.created_at <= earlier.created_at) return null;
	const { kind } = pair.result.proposal;
	if (kind === "unrelated" || kind === "abstain") return null;
	if (kind === "qualifies" || kind === "reinforces") return { action: "keep" as const, id, kind };
	if (kind !== "supersedes") return { action: "review" as const, id, kind };
	const statements =
		scope === "statement"
			? projectionStatements(earlier, newer)
			: { before: earlier.body_text, after: newer.body_text, source: earlier.body_text };
	const proofId = statements && transition(request, statements.before, statements.after);
	if (!proofId) return { action: "review" as const, id, kind };
	const link: VerifiedLearningLink = {
		fromRevisionId: from.stamp,
		toRevisionId: to.stamp,
		evidenceId: proofId,
		fromApplicabilityVersion: 1,
		toApplicabilityVersion: 1,
		kind,
		basis: "state_transition",
		proofId,
	};
	const supplement = statements.source === null ? statements.after : null;
	return { action: "candidate" as const, id, kind, link, successorId: from.id, supplement };
}

type Finding = NonNullable<ReturnType<typeof verify>>;
function resolve(request: Request, findings: Finding[]) {
	const candidates = findings.filter((item) => item.action === "candidate");
	const links = candidates.map((item) => item.link);
	const projectKey = request.repository;
	const at = new Date().toISOString();
	const revisions = new Set(links.flatMap((link) => [link.fromRevisionId, link.toRevisionId]));
	const claims: LearningResolverClaim[] = [...revisions].map((revisionId) => ({
		revisionId,
		projectKey,
		incidentKey: null,
		evidenceIds: links
			.filter((link) => link.fromRevisionId === revisionId)
			.map((link) => link.evidenceId),
		applicability: {
			version: 1,
			projectKey,
			branch: request.branch,
			validFrom: at,
			validUntil: null,
			taskKey: null,
			tool: null,
			toolVersion: null,
			environment: null,
		},
	}));
	const decisions = resolveLearningClaims({
		context: { projectKey, branch: request.branch, at },
		claims,
		verifiedLinks: links,
		relationships: links.map((link) => ({ ...link, reasonCode: "state_transition" })),
	});
	const disputed = findings.some((item) => item.action !== "candidate");
	return findings.map((item) => {
		if (item.action !== "candidate") return item;
		const accepted = decisions.some(
			(decision) =>
				decision.action === "suppress" &&
				decision.proof.fromRevisionId === item.link.fromRevisionId,
		);
		if (disputed || !accepted) return { action: "review" as const, id: item.id, kind: item.kind };
		return {
			action: "successor" as const,
			id: item.id,
			successorId: item.successorId,
			proofId: item.link.proofId,
		};
	});
}

/** Shadow retrieval hints only. Never suppress a whole observation or render model text. */
export function verifyComparisonSuccessors(store: PackDeliveryStore, request: Request) {
	const { grant, repository } = request;
	if (!isComparisonPilotStore(store) || grant.aborted || store.db.inTransaction) return [];
	return beginLearningAccess(store, repository).useShadowReads((read) =>
		verifySeed(store, request, read),
	);
}

function verifySeed(store: PackDeliveryStore, request: Request, read: Reads) {
	const { grant, seedId, repository } = request;
	const comparisons = beginComparisonStore(store, repository, grant);
	if (!read.memory(seedId)) return [];
	const rows = store.db
		.prepare<[number], { id: string }>(`SELECT id FROM project_learning_comparisons
			WHERE to_id=? AND result_json IS NOT NULL ORDER BY id LIMIT 65`)
		.all(seedId);
	if (rows.length > 64) return [];
	const findings: Finding[] = [];
	for (const { id } of rows) {
		const pair = replayPair(comparisons, id);
		if (pair === "corrupt") return [];
		if (!pair) continue;
		const finding = verify(read, request, id, pair);
		if (finding) findings.push(finding);
	}
	return resolve(request, findings);
}

function requestsJob({ query, project }: Request, job: string) {
	const exact = `CI job ${job} continue-on-error`;
	// OpenCode appends the project name to its retrieval query.
	return query === exact || (!!project && query === `${exact} ${project}`);
}

// A newer observation may describe another branch or an already reverted change.
// The pinned value proves applicability here, never a reverse supersession edge.
function checkoutProof(request: Request, selected: string, alternative: string) {
	const { history, repository, branch, head } = request;
	const tip = history.snapshots.at(-1);
	if (!tip || tip.commit !== head || history.repository !== repository || history.branch !== branch)
		return null;
	const subject = fact(tip, alternative);
	if (!subject) return null;
	const setting =
		/^CI job ([A-Za-z_][A-Za-z0-9_-]*) sets continue-on-error to (true|false) in \.github\/workflows\/ci\.yml\.$/.exec(
			alternative,
		);
	if (!setting?.[1] || subject !== `.github/workflows/ci.yml:jobs.${setting[1]}.continue-on-error`)
		return null;
	const evidence = [repository, branch, head, subject, selected, alternative];
	// Both jobs exist at the tip. The comparison locates the requested job
	// but cannot justify removing the other one.
	if (tip.facts.some((item) => item.body === selected)) {
		const other = fact(tip, selected);
		if (!other || other === subject || !requestsJob(request, setting[1])) return null;
		const proofId = createHash("sha256")
			.update(JSON.stringify(["checkout-supplement-v1", ...evidence, other, request.query]))
			.digest("hex");
		return { action: "supplement" as const, proofId };
	}
	const opposite = setting[2] === "true" ? "false" : "true";
	if (
		selected !==
		`CI job ${setting[1]} sets continue-on-error to ${opposite} in .github/workflows/ci.yml.`
	)
		return null;
	const proofId = createHash("sha256")
		.update(JSON.stringify(["checkout-value-v1", ...evidence]))
		.digest("hex");
	return { action: "checkout" as const, proofId };
}

function checkoutAlternative(store: PackDeliveryStore, request: Request, read: Reads, id: string) {
	const { seedId, repository, grant } = request;
	const pair = replayPair(beginComparisonStore(store, repository, grant), id);
	if (!pair || pair === "corrupt" || pair.input.preferenceVersion !== request.preferenceVersion)
		return null;
	const { from, to } = pair.input;
	const { kind } = pair.result.proposal;
	if (from.id !== seedId) return null;
	const canReplace = kind === "supersedes" || kind === "contradicts";
	// An abstention locates a pair for exact lookup, never a replacement.
	if (!canReplace && kind !== "unrelated" && kind !== "abstain") return null;
	const siblings = projectionRows(store.db, read.ownerStamp, request.preferenceVersion, to.id);
	if (siblings?.length !== 1 || siblings[0]?.id !== id) return null;
	const selected = read.memory(from.id);
	const alternative = read.memory(to.id);
	if (!selected || !alternative || selected.created_at <= alternative.created_at) return null;
	const proof = checkoutProof(request, selected.body_text, alternative.body_text);
	if (!proof || (!canReplace && proof.action !== "supplement")) return null;
	return { ...proof, id, successorId: to.id };
}

function uncontestedEdge(store: PackDeliveryStore, request: Request, read: Reads) {
	const { preferenceVersion, seedId } = request;
	const rows = projectionRows(store.db, read.ownerStamp, preferenceVersion, seedId);
	const row = rows?.[0];
	if (!row || rows?.length !== 1 || row.pending || row.to_id !== seedId) return null;
	const siblings = projectionRows(store.db, read.ownerStamp, preferenceVersion, row.from_id);
	if (siblings?.length !== 1 || siblings[0]?.id !== row.id) return null;
	const feedback = latestComparisonFeedback(store, row.id);
	if (feedback && feedback.rating !== "undo" && feedback.rating !== "accurate") return null;
	return row;
}

/** Ordinary shadow projection supports only one forward, independently verified edge. */
export function localWorkflowSuccessor(store: PackDeliveryStore, request: Request, read: Reads) {
	const { repository, preferenceVersion, seedId, grant } = request;
	if (isComparisonPilotStore(store) || grant.aborted || !store.db.inTransaction) return null;
	const subscription = currentComparisonSubscription(store, preferenceVersion);
	if (!subscription) return null;
	const row = uncontestedEdge(store, request, read);
	if (!row) return null;
	const pair = replayPair(beginComparisonStore(store, repository, grant), row.id);
	if (!pair || pair === "corrupt") return null;
	const { input, result } = pair;
	if (
		input.provider !== subscription.provider ||
		input.requestedModel !== subscription.model ||
		input.policyVersion !== localComparisonPolicy ||
		(result.reportedModel !== null && result.reportedModel !== subscription.model)
	)
		return null;
	if (
		!matchesLocalRanking(
			store,
			read,
			{ repository, preferenceVersion, memoryId: row.from_id },
			seedId,
		)
	)
		return null;
	const finding = verify(read, request, row.id, pair, "statement");
	if (finding?.action !== "candidate") return null;
	const [candidate] = resolve(request, [finding]);
	if (candidate?.action !== "successor") return null;
	if (finding.supplement)
		return { ...candidate, action: "supplement" as const, statement: finding.supplement };
	return candidate;
}

/** The renderer must use the same authorized read for selection and projection. */
export function workflowSuccessor(store: PackDeliveryStore, request: Request, read: Reads) {
	if (!isComparisonPilotStore(store) || request.grant.aborted || !store.db.inTransaction)
		return null;
	const rows = projectionRows(store.db, read.ownerStamp, request.preferenceVersion, request.seedId);
	if (!rows || rows.some((row) => row.pending)) return null;
	if (rows.length === 1 && rows[0]?.from_id === request.seedId)
		return checkoutAlternative(store, request, read, rows[0].id);
	const results = verifySeed(store, request, read);
	const [candidate] = results;
	if (results.length !== 1 || candidate?.action !== "successor") return null;
	const siblings = projectionRows(
		store.db,
		read.ownerStamp,
		request.preferenceVersion,
		candidate.successorId,
	);
	// This projection supports a single transition. A second change or dispute
	// targeting the successor needs a full chain decision before it can be shown.
	if (!siblings || siblings.some((row) => row.pending || row.to_id === candidate.successorId))
		return null;
	return candidate;
}
