import type { beginLearningAccess } from "./learning-access.js";
import { beginComparisonStore } from "./learning-comparison-store.js";
import {
	comparisonDisplayBinding,
	currentComparisonSubscription,
	localComparisonPolicy,
} from "./learning-delivery.js";
import { eligibleObservation, passage } from "./learning-observation-comparison.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Reads = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
type Candidate = { id: string; from_id: number; to_id: number };

function recentCandidates(store: PackDeliveryStore, owner: string) {
	return store.db
		.prepare<[string, string], Candidate>(`
		SELECT c.id,c.from_id,c.to_id FROM local_learning_pending n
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
	const record = records.replay(row.id);
	if (!record) return;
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
	return {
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
	const proposals = [];
	for (const row of recentCandidates(store, read.ownerStamp)) {
		const proposal = displayProposal(records, row, read, version, grant);
		if (proposal) proposals.push(proposal);
		if (proposals.length === 5) break;
	}
	if (proposals.length) return { binding: comparisonDisplayBinding(store, version), proposals };
}
