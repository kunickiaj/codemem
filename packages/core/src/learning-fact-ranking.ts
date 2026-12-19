import type { beginLearningAccess } from "./learning-access.js";
import { timestamp } from "./learning-candidate-ranking.js";
import { latestComparisonFeedback, readCheckoutOutcome } from "./learning-comparison-display.js";
import { beginComparisonStore, projectionRows, replayPair } from "./learning-comparison-store.js";
import { localComparisonPolicy } from "./learning-delivery.js";
import { nodePinStatement } from "./learning-node-pin.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Reads = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
type Observation = NonNullable<ReturnType<Reads["memory"]>>;

// Only literal statements understood by the checkout verifier qualify. A mention
// inside a historical sentence or a title is not a claim about the current value.
const setting =
	/^CI job ([A-Za-z_][A-Za-z0-9_-]*) sets continue-on-error to (true|false) in \.github\/workflows\/ci\.yml\.$/;

export function checkoutStatement(row: Observation, subject?: string) {
	const matches = (claim: ReturnType<typeof parseStatement>) =>
		claim && (subject === undefined || claim.subject === subject);
	if (!row.facts && !row.narrative) {
		const claim = parseStatement(row.body_text);
		return matches(claim) ? claim : undefined;
	}
	try {
		const facts: unknown = JSON.parse(row.facts ?? "[]");
		if (!Array.isArray(facts) || facts.some((item) => typeof item !== "string")) return;
		const bullets = facts.map((item) => `- ${item}`).join("\n");
		if ([row.narrative, bullets].filter(Boolean).join("\n\n") !== row.body_text) return;
		const claims = [row.narrative, ...facts].map(parseStatement).filter(matches);
		if (claims.length === 1) return claims[0];
	} catch {
		// Malformed optional fields leave ordinary word-overlap ranking intact.
		return;
	}
}

function parseStatement(body: string | null) {
	if (!body) return;
	const job = setting.exec(body)?.[1];
	if (job) return { subject: `.github/workflows/ci.yml:jobs.${job}.continue-on-error`, body };
	return nodePinStatement(body);
}

function branch(store: PackDeliveryStore, row: Observation) {
	return store.db
		.prepare<[number], string | null>("SELECT git_branch FROM sessions WHERE id=?")
		.pluck()
		.get(row.session_id);
}

function successor(
	store: PackDeliveryStore,
	read: Reads,
	version: number,
	id: number,
	before: number,
) {
	// Later observations can dispute the transition, but cannot become the
	// predecessor. Exclude the queued observation's own comparison on retry.
	const edges = projectionRows(store.db, read.ownerStamp, version, id)?.filter(
		(row) => row.to_id === id && row.from_id !== before,
	);
	const edge = edges?.[0];
	if (!edge || edges?.length !== 1 || edge.pending || edge.from_id <= id || edge.from_id >= before)
		return;
	const feedback = latestComparisonFeedback(store, edge.id);
	if (feedback && feedback.rating !== "undo" && feedback.rating !== "accurate") return;
	return edge;
}

function verifiedAtCapture(
	store: PackDeliveryStore,
	records: ReturnType<typeof beginComparisonStore>,
	id: string,
	scope: string,
	created: string,
) {
	const pair = replayPair(records, id);
	if (
		!pair ||
		pair === "corrupt" ||
		pair.result.proposal.kind !== "supersedes" ||
		pair.input.policyVersion !== localComparisonPolicy ||
		(pair.result.reportedModel !== null && pair.result.reportedModel !== pair.input.requestedModel)
	)
		return false;
	const raw = store.db
		.prepare<[string], string | null>(
			"SELECT checkout_outcome FROM project_learning_comparisons WHERE id=?",
		)
		.pluck()
		.get(id);
	const outcome = readCheckoutOutcome(raw ?? null);
	if (!outcome?.proofId || outcome.branch !== scope || outcome.checkedAt === undefined)
		return false;
	const age = timestamp(created) - outcome.checkedAt;
	return age >= 0 && age < 60_000;
}

// Compare against the last verified value as of the observation, not today's
// checkout. Replaying the queue tomorrow must not spend another lease just
// because the hint aged while waiting for the daily budget.
export function preferVerifiedFact(
	store: PackDeliveryStore,
	read: Reads,
	repository: string,
	newer: Observation,
	candidates: Map<number, Observation>,
	best: Observation,
) {
	const claim = checkoutStatement(newer);
	if (!claim || !checkoutStatement(best, claim.subject)) return best;
	const scope = branch(store, newer);
	if (!scope || scope !== branch(store, best)) return best;
	const version = store.db
		.prepare<[], number>(
			"SELECT preference FROM local_learning_discovery WHERE id=1 AND length(comparison_grant)>0",
		)
		.pluck()
		.get();
	if (!version) return best;
	const records = beginComparisonStore(store, repository, new AbortController().signal);
	let selected = best;
	while (true) {
		const edge = successor(store, read, version, selected.id, newer.id);
		if (!edge) return selected;
		const next = candidates.get(edge.from_id);
		if (
			!next ||
			branch(store, next) !== scope ||
			checkoutStatement(next)?.subject !== claim.subject
		)
			return selected;
		if (!verifiedAtCapture(store, records, edge.id, scope, newer.created_at)) return selected;
		selected = next;
	}
}
