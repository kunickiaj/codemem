import { createHash } from "node:crypto";
import { z } from "zod";
import type { beginLearningAccess } from "./learning-access.js";
import { beginComparisonStore, replayPair } from "./learning-comparison-store.js";
import {
	comparisonDisplayBinding,
	currentComparisonSubscription,
	localComparisonPolicy,
} from "./learning-delivery.js";
import { eligibleObservation, passage } from "./learning-observation-comparison.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Reads = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
type Candidate = { id: string; from_id: number; to_id: number; checkout_outcome: string | null };
const checkoutOutcome = z.strictObject({
	branch: z
		.string()
		.min(1)
		.max(512)
		.regex(/^[^\s\p{Cc}\p{Cf}]+$/u),
	head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
	checkedAt: z.number().int().nonnegative().optional(),
	rankingProof: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	proofId: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.nullable(),
});

export function readCheckoutOutcome(raw: string | null) {
	if (!raw) return;
	try {
		const result = checkoutOutcome.safeParse(JSON.parse(raw));
		if (!result.success) return;
		return result.data;
	} catch {
		// Invalid optional metadata must not hide the original suggestion.
		return;
	}
}

function historicalCheck(raw: string | null) {
	const outcome = readCheckoutOutcome(raw);
	if (!outcome) return;
	return {
		branch: outcome.branch,
		commit: outcome.head.slice(0, 12),
		matched: outcome.proofId !== null,
	};
}
type Rating = "accurate" | "inaccurate" | "unsure" | "undo";
export type ComparisonRating = {
	kind: "rateComparison";
	id: string;
	token: string;
	rating: Rating;
};

export function latestComparisonFeedback(store: PackDeliveryStore, id: string) {
	return store.db
		.prepare<[string], { version: number; token: string; rating: Rating }>(`
		SELECT version,token,rating FROM project_learning_comparison_feedback
		WHERE comparison_id=? ORDER BY version DESC LIMIT 1`)
		.get(id);
}

function feedback(
	store: PackDeliveryStore,
	binding: string,
	proposal: NonNullable<ReturnType<typeof displayProposal>>,
) {
	const last = latestComparisonFeedback(store, proposal.id);
	const token = createHash("sha256")
		.update(JSON.stringify(["comparison-rating", binding, proposal, last?.version ?? 0]))
		.digest("hex");
	const rating = last?.rating === "undo" ? null : (last?.rating ?? null);
	return { ...proposal, rating, token };
}

function recentCandidates(store: PackDeliveryStore, owner: string) {
	return store.db
		.prepare<[string, string], Candidate>(`
		SELECT c.id,c.from_id,c.to_id,c.checkout_outcome FROM local_learning_pending n
		JOIN local_learning_pending e ON e.memory_id=n.earlier_id
		JOIN project_learning_comparisons c ON c.from_id=n.memory_id AND c.to_id=e.memory_id
		WHERE n.owner_stamp=? AND e.owner_stamp=? AND n.ranked=1 AND c.result_json IS NOT NULL
		ORDER BY n.memory_id DESC,c.rowid DESC LIMIT 16`)
		.all(owner, owner);
}

function displayProposal(
	records: ReturnType<typeof beginComparisonStore>,
	row: Candidate,
	read: Reads,
	version: number,
	grant: NonNullable<ReturnType<typeof currentComparisonSubscription>>,
) {
	const record = replayPair(records, row.id);
	if (!record || record === "corrupt") return;
	const { input, result } = record;
	if (
		input.preferenceVersion !== version ||
		input.provider !== grant.provider ||
		input.requestedModel !== grant.model ||
		input.policyVersion !== localComparisonPolicy ||
		input.from.id !== row.from_id ||
		input.to.id !== row.to_id
	)
		return;
	const { kind, rationale } = result.proposal;
	if (kind === "abstain" || kind === "unrelated") return;
	const newer = read.memory(input.from.id);
	const earlier = read.memory(input.to.id);
	if (!eligibleObservation(newer) || !eligibleObservation(earlier)) return;
	const checkout = kind === "supersedes" ? historicalCheck(row.checkout_outcome) : undefined;
	return {
		...(checkout && { checkout }),
		id: row.id,
		kind,
		rationale,
		provider: grant.provider,
		requestedModel: grant.model,
		newer: passage(newer),
		earlier: passage(earlier),
	};
}

/** The list is a recent sample, separate from the paginated queue of actionable lessons. */
export function recentComparisons(store: PackDeliveryStore, repository: string, read: Reads) {
	if (isComparisonPilotStore(store)) return;
	const version = store.db
		.prepare<[], number>(
			"SELECT preference FROM local_learning_discovery WHERE id=1 AND comparison_grant IS NOT NULL",
		)
		.pluck()
		.get();
	if (!version) return;
	const grant = currentComparisonSubscription(store, version);
	if (!grant) return;
	const records = beginComparisonStore(store, repository, new AbortController().signal);
	const binding = comparisonDisplayBinding(store, version);
	const proposals = [];
	for (const row of recentCandidates(store, read.ownerStamp)) {
		const proposal = displayProposal(records, row, read, version, grant);
		if (proposal) proposals.push(feedback(store, binding, proposal));
		if (proposals.length === 5) break;
	}
	if (proposals.length) return { binding, proposals };
}

/** Rebuild the visible suggestion under the same lock as the append. A retry never overwrites a later decision. */
export function rateComparison(
	store: PackDeliveryStore,
	repository: string,
	read: Reads,
	operation: ComparisonRating,
) {
	const { id, token, rating } = operation;
	const item = recentComparisons(store, repository, read)?.proposals.find((p) => p.id === id);
	if (!item) return null;
	const last = latestComparisonFeedback(store, id);
	if (last?.token === token && last.rating === rating) return { id, rating: item.rating };
	if (token !== item.token || rating === item.rating || (rating === "undo" && !item.rating))
		return null;
	store.db
		.prepare(`INSERT INTO project_learning_comparison_feedback
		(comparison_id,version,token,rating,recorded_at) VALUES (?,?,?,?,?)`)
		.run(id, (last?.version ?? 0) + 1, token, rating, new Date().toISOString());
	return { id, rating: rating === "undo" ? null : rating };
}
