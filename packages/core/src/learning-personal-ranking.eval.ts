import { beginLearningAccess } from "./learning-access.js";
import { discoveryOwner } from "./learning-delivery.js";
import { beginTurnFeedback } from "./learning-turn-feedback.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Candidate = { id: number; rev: number; tokens: number; score: number };
type Turn = Parameters<ReturnType<typeof beginTurnFeedback>["list"]>[0];

// Only break ties within an already authorized retrieval. Equal rendered cost
// keeps every budget boundary fixed. Conflicting ratings leave the tie intact.
function compareOrder(rows: readonly Candidate[], votes: Map<number, Set<string>>) {
	const signal = (id: number) => {
		const ratings = votes.get(id);
		if (ratings?.size !== 1) return 0;
		if (ratings.has("useful")) return 1;
		return ratings.has("irrelevant") ? -1 : 0;
	};
	const result = rows.map(({ id }, index) => ({ index, value: signal(id) }));
	for (let start = 0; start < rows.length; ) {
		const first = rows[start];
		if (!first) break;
		let end = start + 1;
		while (rows[end]?.score === first.score && rows[end]?.tokens === first.tokens) end++;
		const group = result.slice(start, end).sort((a, b) => b.value - a.value);
		result.splice(start, group.length, ...group);
		start = end;
	}
	return result.map((row) => row.index);
}

function priorVotes(
	feedback: ReturnType<typeof beginTurnFeedback>,
	prior: readonly Turn[],
	revisions: Map<number, number>,
) {
	const votes = new Map<number, Set<string>>();
	for (const turn of prior) {
		for (const { claim, rating } of feedback.list(turn)) {
			if (!claim || !rating) continue;
			const source = claim.replacement ?? claim.selected;
			if (revisions.get(source.id) !== source.rev) continue;
			const ratings = votes.get(source.id) ?? new Set<string>();
			ratings.add(rating);
			votes.set(source.id, ratings);
		}
	}
	return votes;
}

/** Offline only. The evaluator supplies a frozen ordinary retrieval and prior
 * turn coordinates from the same snapshot. Never return text or rating data. */
export function previewPersonalRanking(
	store: PackDeliveryStore,
	repository: string,
	candidates: readonly Candidate[],
	prior: readonly Turn[],
) {
	const access = beginLearningAccess(store, repository);
	const feedback = beginTurnFeedback(store, repository);
	return access.useShadowReads((read) => {
		if (candidates.length > 100 || prior.length > 32) return null;
		const eligible = candidates.filter(
			({ id, rev, tokens, score }) =>
				Number.isSafeInteger(tokens) &&
				tokens > 0 &&
				Number.isFinite(score) &&
				read.feedbackMemory(id)?.rev === rev,
		);
		const revisions = new Map(eligible.map((item) => [item.id, item.rev]));
		if (revisions.size !== candidates.length) return null;
		const active = store.db
			.prepare(`SELECT 1 FROM local_learning_discovery d
			JOIN local_adaptive_learning p ON p.id=d.id AND p.version=d.preference
			WHERE p.id=1 AND p.enabled=1 AND d.owner=?`)
			.get(discoveryOwner(store));
		if (!active) return eligible.map((_, index) => index);
		return compareOrder(eligible, priorVotes(feedback, prior, revisions));
	});
}
