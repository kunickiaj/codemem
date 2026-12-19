import { beginLearningAccess } from "./learning-access.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Counts = {
	turns: number;
	attempts: number;
	unanswered: number;
	without_claims: number;
	claims: number;
	rated_claims: number;
	missing: number;
	useful: number;
	irrelevant: number;
	wrong: number;
	outdated: number;
	replacements: number;
	rated_replacements: number;
	incorrect: number;
};

// Retained targets are a self-selected sample. A retry has its own targets, but
// shares a turn with the original attempt. Skip and undo leave no current rating.
// Match the handoff gate in turn feedback. A missing-context target is available
// even when the plugin could not confirm that it supplied any claims.
const retained = `WITH retained AS (
	SELECT a.attempt_id,a.turn_key,
		r.retrieval_status='succeeded' AND r.delivery_status='handed_off'
		AND count(e.attempt_id)=r.selected_count
		AND count(e.attempt_id) FILTER (WHERE e.handoff_status='handed_off')=r.selected_count AS supplied
	FROM local_training_attempts a
	JOIN retrieval_attempts r ON r.attempt_id=a.attempt_id AND r.request_id=a.request_id
	LEFT JOIN retrieval_exposures e ON e.attempt_id=a.attempt_id AND e.disposition='selected'
	WHERE a.history_owner=?
	GROUP BY a.attempt_id
)`;
const counts = `${retained}, attempts AS (
	SELECT a.attempt_id,a.turn_key,
		count(f.claim_json) AS claims,
		count(f.rating) AS responses,
		count(f.rating) FILTER (WHERE f.claim_json IS NOT NULL) AS rated_claims,
		count(*) FILTER (WHERE f.rating='missing') AS missing,
		count(*) FILTER (WHERE f.rating='useful') AS useful,
		count(*) FILTER (WHERE f.rating='irrelevant') AS irrelevant,
		count(*) FILTER (WHERE f.rating='wrong') AS wrong,
		count(*) FILTER (WHERE f.rating='outdated') AS outdated,
		count(*) FILTER (WHERE json_type(f.claim_json,'$.replacement')='object') AS replacements,
		count(f.rating) FILTER (WHERE json_type(f.claim_json,'$.replacement')='object') AS rated_replacements,
		count(*) FILTER (WHERE f.rating='incorrect_replacement') AS incorrect
	FROM retained a
	JOIN local_training_feedback f ON f.attempt_id=a.attempt_id
	WHERE f.claim_json IS NULL OR a.supplied
	GROUP BY a.attempt_id
)
SELECT count(DISTINCT turn_key) AS turns,count(*) AS attempts,
	count(*) FILTER (WHERE responses=0) AS unanswered,
	count(*) FILTER (WHERE claims=0) AS without_claims,
	total(claims) AS claims,total(rated_claims) AS rated_claims,
	total(missing) AS missing,total(useful) AS useful,total(irrelevant) AS irrelevant,
	total(wrong) AS wrong,total(outdated) AS outdated,total(replacements) AS replacements,
	total(rated_replacements) AS rated_replacements,total(incorrect) AS incorrect
FROM attempts`;

type Split = "tuning" | "holdout" | "regression";
type Review = {
	target: string;
	version: number;
	group: string;
	evidence: string;
	split: Split;
	assessment: "confirmed" | "rejected";
};

// The offline reviewer supplies opaque evidence and topic IDs, never correction
// text. An assessment checks a rating, not model use or task completion.
export function reviewedFeedback(store: PackDeliveryStore, reviews: readonly Review[]) {
	return beginLearningAccess(store, "local-training").useShadowReads(({ trainingOwner }) => {
		const lookup = store.db.prepare<
			[string, string, number],
			{
				turn_key: string;
				rating: string;
				memory_id: number | null;
			}
		>(`${retained}
			SELECT a.turn_key,f.rating,s.memory_id FROM retained a
			JOIN local_training_feedback f ON f.attempt_id=a.attempt_id
			LEFT JOIN local_training_sources s ON s.attempt_id=a.attempt_id
			WHERE f.target=? AND f.version=? AND f.rating IS NOT NULL
			AND (f.claim_json IS NULL OR a.supplied)`);
		const targets = new Set<string>();
		const assignments = new Map<string, Split>();
		const bind = (key: string, split: Split) => {
			if (assignments.has(key) && assignments.get(key) !== split)
				throw new Error("Overlapping feedback groups");
			assignments.set(key, split);
		};
		return reviews.map(({ target, version, group, evidence, split, assessment }) => {
			if (
				typeof group !== "string" ||
				typeof evidence !== "string" ||
				!/^[a-z0-9_-]{1,128}$/.test(group) ||
				!/^[a-z0-9_-]{1,128}$/.test(evidence) ||
				!["tuning", "holdout", "regression"].includes(split) ||
				!["confirmed", "rejected"].includes(assessment) ||
				targets.has(target)
			)
				throw new Error("Invalid feedback review");
			targets.add(target);
			const rows = lookup.all(trainingOwner, target, version);
			const first = rows[0];
			if (!first) throw new Error("Unavailable feedback review");
			bind(`group:${group}`, split);
			bind(`evidence:${evidence}`, split);
			bind(`turn:${first.turn_key}`, split);
			for (const row of rows) if (row.memory_id !== null) bind(`source:${row.memory_id}`, split);
			return { target, version, group, evidence, split, assessment, rating: first.rating };
		});
	});
}

/** Offline only. No excerpts, corrections, target identifiers or inferred outcomes. */
export function evaluateLocalFeedback(store: PackDeliveryStore) {
	return beginLearningAccess(store, "local-training").useShadowReads(({ trainingOwner }) => {
		const row = store.db.prepare<[string], Counts>(counts).get(trainingOwner);
		if (!row) throw new Error("training_unavailable");
		return {
			sample: "retained voluntary feedback" as const,
			turns: row.turns,
			attempts: row.attempts,
			unansweredAttempts: row.unanswered,
			attemptsWithoutReviewableClaims: row.without_claims,
			missingContext: {
				reported: row.missing,
				unknown: row.attempts - row.missing,
			},
			claims: {
				total: row.claims,
				rated: row.rated_claims,
				unrated: row.claims - row.rated_claims,
				useful: row.useful,
				irrelevant: row.irrelevant,
				wrong: row.wrong,
				outdated: row.outdated,
				incorrectReplacement: row.incorrect,
			},
			replacements: {
				total: row.replacements,
				rated: row.rated_replacements,
				unrated: row.replacements - row.rated_replacements,
				incorrect: row.incorrect,
			},
		};
	});
}
