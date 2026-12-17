import { createHash } from "node:crypto";
import { z } from "zod";
import { beginLearningAccess } from "./learning-access.js";
import type { LearningClaimRelationship } from "./learning-claim-store.js";
import { judgmentReviewState } from "./learning-review-repository.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Reads = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
const label = z.string().trim().min(1).max(128);
const count = z.number().int().nonnegative();
const endpoint = z.strictObject({ revisionId: label, applicabilityVersion: count.positive() });
const inputSchema = z.strictObject({
	from: endpoint,
	to: endpoint,
	provider: label,
	requestedModel: label,
	policyVersion: label,
});
type JudgmentInput = z.infer<typeof inputSchema>;

// Only this portion comes from the model. It cannot choose the evidence or write an edge.
const relationships = [
	"reinforces",
	"qualifies",
	"contradicts",
	"supersedes",
	"resolves",
] as const satisfies readonly LearningClaimRelationship["kind"][];
export const learningProposal = z.strictObject({
	kind: z.enum([...relationships, "unrelated", "abstain"]),
	confidence: z.number().min(0).max(1).nullable(),
	rationale: z.string().trim().min(1).max(1024),
});
export const learningJudgmentResult = z.strictObject({
	proposal: learningProposal,
	reportedModel: label.nullable(),
	requestedEffort: z.literal("high").optional(),
	reportedEffort: z.literal("high").nullable().optional(),
	elapsedMs: count,
	inputTokens: count.nullable(),
	outputTokens: count.nullable(),
	costUsdMicros: count.nullable(),
});
const verification = z.strictObject({
	eventKey: z.string().regex(/^[0-9a-f]{64}$/),
	outcome: z.enum(["verified", "rejected", "inconclusive"]),
});

function inspect(read: Reads, ref: JudgmentInput["from"], repository: string, at: string) {
	const revision = read.revision(ref.revisionId, 64);
	const scope = revision?.applicability.find((item) => item.version === ref.applicabilityVersion);
	if (!revision || !scope || scope.validFrom > at || (scope.validUntil && scope.validUntil <= at))
		return;
	if (scope.projectKey !== null && scope.projectKey !== repository) return;
	const stamp = read.selectionStamp(ref.revisionId);
	if (!stamp) return;
	return { revision, scope, stamp };
}

function snapshot(read: Reads, repository: string, input: JudgmentInput) {
	if (input.from.revisionId === input.to.revisionId) return null;
	const at = new Date().toISOString();
	const from = inspect(read, input.from, repository, at);
	const to = inspect(read, input.to, repository, at);
	if (!from || !to) return null;
	// A recomputed claim may reuse offsets and IDs after an edit. Include the
	// source generations and all opposing evidence in the dispatch identity.
	const id = createHash("sha256")
		.update(JSON.stringify(["judgment-v1", repository, read.ownerStamp, input, from, to]))
		.digest("hex");
	return { id, input, from, to };
}

/** Local predictions only. No resolver, review or recall action reads these as authority. */
export function beginLearningJudgments(store: PackDeliveryStore, repository: string) {
	const access = beginLearningAccess(store, repository);
	const db = store.db;
	const lookup = db.prepare<[string], { input: string; result: string }>(
		"SELECT input_json AS input, result_json AS result FROM project_learning_judgments WHERE id = ?",
	);
	const feedback = db.prepare<[string], z.infer<typeof verification>>(
		`SELECT event_key AS eventKey, outcome FROM project_learning_feedback WHERE judgment_id = ? ORDER BY event_key`,
	);

	function current(read: Reads, id: string) {
		const row = lookup.get(id);
		if (!row) return null;
		const pair = snapshot(read, repository, inputSchema.parse(JSON.parse(row.input)));
		if (pair?.id !== id) return null;
		return { ...pair, result: learningJudgmentResult.parse(JSON.parse(row.result)) };
	}

	return {
		prepare(input: JudgmentInput) {
			const request = inputSchema.parse(input);
			return access.useShadowReads((read) => snapshot(read, repository, request));
		},
		record(id: string, input: JudgmentInput, result: z.infer<typeof learningJudgmentResult>) {
			const request = inputSchema.parse(input);
			const answer = learningJudgmentResult.parse(result);
			return access.useShadowReads((read) => {
				if (snapshot(read, repository, request)?.id !== id) return null;
				db.prepare(`INSERT INTO project_learning_judgments
					(id,from_id,to_id,input_json,result_json) VALUES (?,?,?,?,?) ON CONFLICT(id) DO NOTHING`).run(
					id,
					request.from.revisionId,
					request.to.revisionId,
					JSON.stringify(request),
					JSON.stringify(answer),
				);
				// Retries return the original proposal, including its actual usage.
				return current(read, id);
			});
		},
		verify(id: string, event: z.infer<typeof verification>) {
			const { eventKey, outcome } = verification.parse(event);
			return access.useShadowReads((read) => {
				if (!current(read, id)) return false;
				db.prepare(`INSERT INTO project_learning_feedback (judgment_id,event_key,outcome)
					VALUES (?,?,?) ON CONFLICT(judgment_id,event_key) DO NOTHING`).run(id, eventKey, outcome);
				return feedback.all(id).some((row) => row.eventKey === eventKey && row.outcome === outcome);
			});
		},
		replay(id: string) {
			return access.useShadowReads((read) => {
				const judgment = current(read, id);
				if (!judgment) return null;
				return {
					...judgment,
					verifications: feedback.all(id),
					review: judgmentReviewState(db, read, repository, id, [
						judgment.input.from,
						judgment.input.to,
					]),
				};
			});
		},
	};
}
