import {
	nonSelectedExposureCutoff,
	type RetrievalAttemptRecord,
	type RetrievalExposureRecord,
} from "./retrieval-ledger.js";

type Revision = { memoryImportKey: string; memoryRev: number; observedAt: string };

/**
 * One synthetic evaluation target per prompt. Supply only authorized snapshots
 * frozen at the cutoff, in one project. Exclude revoked sources before counting.
 * "absent" requires independent ground truth, never an empty ledger lookup.
 */
export interface LearningAttributionCase {
	promptEventId: string;
	promptAt: string;
	observation: Revision | "absent" | "unknown";
	/** Explicit event-to-attempt link, independent of the available ledger row. */
	attemptId: string | null;
	attempt: RetrievalAttemptRecord | null;
	/** A negative requires explicit review of the follow-up window through the cutoff. */
	followUp: {
		promptEventId: string;
		at: string;
		outcome: "correction" | "reviewed_without_correction";
	} | null;
}

function stage<T extends string>(counts: Record<T, number>) {
	return { denominator: 0, known: 0, unknown: 0, counts };
}

function count<T extends string>(
	metric: ReturnType<typeof stage<T>>,
	outcome: NoInfer<T> | "unknown",
) {
	metric.denominator++;
	if (outcome === "unknown" || !Object.hasOwn(metric.counts, outcome)) {
		metric.unknown++;
		return;
	}
	metric.known++;
	metric.counts[outcome]++;
}

function report() {
	return {
		observation: stage({ observed: 0, absent: 0 }),
		retrieval: stage({ found: 0, missed: 0 }),
		selection: stage({ selected: 0, trimmed: 0, dropped: 0, deduped: 0, compressed: 0 }),
		handoff: stage({ handed_off: 0, failed: 0, not_attempted: 0 }),
		laterCorrection: stage({ correction: 0, reviewed_without_correction: 0 }),
	};
}

function followUpOutcome(target: LearningAttributionCase, cutoff: number) {
	const { followUp, promptEventId } = target;
	if (!promptEventId.trim() || followUp?.promptEventId !== promptEventId) return "unknown";
	const at = Date.parse(followUp.at);
	if (!(at > Date.parse(target.promptAt) && at <= cutoff)) return "unknown";
	if (followUp.outcome === "reviewed_without_correction" && at !== cutoff) return "unknown";
	return followUp.outcome;
}

function linkedAttempt(target: LearningAttributionCase, cutoff: number) {
	const { attempt, attemptId } = target;
	if (!target.promptEventId.trim() || !attemptId?.trim() || attempt?.attemptId !== attemptId)
		return null;
	if (attempt.retrievalStatus !== "succeeded" && attempt.retrievalStatus !== "no_results")
		return null;
	const start = Date.parse(attempt.startedAt);
	const end = Date.parse(attempt.completedAt ?? "");
	if (!(Date.parse(target.promptAt) <= start && start <= end && end <= cutoff)) return null;
	if (
		!attempt.retentionPinned &&
		attempt.retentionUntil !== null &&
		!(Date.parse(attempt.retentionUntil) > cutoff)
	)
		return null;
	return attempt;
}

function expiredDiagnostics(attempt: RetrievalAttemptRecord, cutoff: number) {
	return (
		!attempt.retentionPinned &&
		attempt.retentionUntil !== null &&
		Date.parse(attempt.startedAt) <
			Date.parse(nonSelectedExposureCutoff(new Date(cutoff).toISOString()))
	);
}

function candidate(
	attempt: RetrievalAttemptRecord,
	revision: Revision,
	cutoff: number,
): RetrievalExposureRecord | "missed" | "unknown" {
	const expired = expiredDiagnostics(attempt, cutoff);
	const retained = attempt.exposures.filter((row) => !expired || row.disposition === "selected");
	const matches = retained.filter((row) => row.memoryImportKey === revision.memoryImportKey);
	if (matches.length > 1) return "unknown";
	const match = matches[0];
	if (match) {
		if (
			match.attemptId !== attempt.attemptId ||
			match.memoryRev !== revision.memoryRev ||
			match.memoryActive === false ||
			match.memoryDeletedAt != null
		)
			return "unknown";
		return match;
	}
	// Absence is informative only if every candidate is still identifiable.
	if (
		attempt.nonSelectedExposuresRemoved ||
		retained.length !== attempt.candidateCount ||
		retained.some((row) => !row.memoryImportKey?.trim() || row.attemptId !== attempt.attemptId)
	)
		return "unknown";
	return "missed";
}

function measureRecall(
	result: ReturnType<typeof report>,
	target: LearningAttributionCase,
	cutoff: number,
) {
	const revision = target.observation;
	if (typeof revision === "string") {
		count(result.observation, revision);
		return;
	}
	if (
		!revision.memoryImportKey.trim() ||
		!Number.isSafeInteger(revision.memoryRev) ||
		revision.memoryRev < 0 ||
		!(Date.parse(revision.observedAt) <= Date.parse(target.promptAt))
	) {
		count(result.observation, "unknown");
		return;
	}
	count(result.observation, "observed");
	const attempt = linkedAttempt(target, cutoff);
	const exposure = attempt ? candidate(attempt, revision, cutoff) : "unknown";
	if (typeof exposure === "string") {
		count(result.retrieval, exposure);
		return;
	}
	count(result.retrieval, "found");
	count(result.selection, exposure.disposition);
	if (exposure.disposition === "selected") {
		count(
			result.handoff,
			exposure.handoffStatus === attempt?.deliveryStatus ? exposure.handoffStatus : "unknown",
		);
	}
}

/**
 * Coverage is known / denominator. The recall funnel includes only observed
 * revisions, then found candidates, then selected items. Follow-up is independent
 * of those stages. No outcome measures whether a model used the evidence.
 */
export function measureLearningAttribution(
	cases: readonly LearningAttributionCase[],
	cutoffAt: string,
) {
	const cutoff = Date.parse(cutoffAt);
	if (!Number.isFinite(cutoff)) throw new RangeError("Invalid attribution cutoff");
	const result = report();
	for (const target of cases) {
		if (!(Date.parse(target.promptAt) <= cutoff)) continue;
		measureRecall(result, target, cutoff);
		count(result.laterCorrection, followUpOutcome(target, cutoff));
	}
	return result;
}
