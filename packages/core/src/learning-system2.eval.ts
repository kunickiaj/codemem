import { z } from "zod";
import { learningProposal } from "./learning-judgment.js";

const key = z.string().trim().min(1).max(128);
const instant = z.iso.datetime({ precision: 3 });
const count = z.int().nonnegative();
const kind = learningProposal.shape.kind;
const attempt = z
	.strictObject({
		target: key,
		outcome: z.enum([
			...kind.options,
			"invalid_json",
			"invalid_schema",
			"failed",
			"cancelled",
			"refused",
			"missing_answer",
		]),
		reportedModel: key.nullable(),
		fencedJson: z.boolean().optional(),
		reportedEffort: key.nullable(),
		inputTokens: count.nullable(),
		outputTokens: count.nullable(),
		costUsdMicros: count.nullable(),
	})
	.refine((call) => call.fencedJson === undefined || call.outcome === "invalid_json");
export type TrialOutcome = z.infer<typeof attempt>["outcome"];
const trial = z.strictObject({
	revision: key,
	at: instant,
	// Wall time for processing this revision, including retrieval and all attempts.
	elapsedMs: z.number().nonnegative().nullable(),
	attempts: z.array(attempt).max(3),
});
const outcome = z.strictObject({
	revision: key,
	judgedAt: instant,
	// An empty list is an independently reviewed negative. Null means ungraded.
	relationships: z
		.array(z.strictObject({ target: key, kind: kind.exclude(["abstain", "unrelated"]) }))
		.nullable(),
	repeatedCorrections: count.nullable(),
});
type Trial = z.infer<typeof trial>;
type Outcome = z.infer<typeof outcome>;

function index<T extends { revision: string }>(rows: T[]) {
	const byId = new Map(rows.map((row) => [row.revision, row]));
	if (byId.size !== rows.length) throw new Error("duplicate_revision");
	return byId;
}

function validateTargets(trials: Map<string, Trial>, row: Trial, grade?: Outcome) {
	const targets = grade?.relationships?.map((link) => link.target) ?? [];
	if (new Set(targets).size !== targets.length) throw new Error("duplicate_reference");
	for (const target of [...targets, ...row.attempts.map((call) => call.target)]) {
		const previous = trials.get(target);
		if (!previous || previous.at >= row.at) throw new Error("nonhistorical_target");
	}
	for (const call of row.attempts.slice(0, -1)) {
		if (call.target !== row.attempts.at(-1)?.target) throw new Error("retry_changed_target");
		if (kind.safeParse(call.outcome).success) throw new Error("retry_after_answer");
	}
}

function relationshipScore(row: Trial, grade?: Outcome) {
	const answer = row.attempts.at(-1);
	const proposed = kind.safeParse(answer?.outcome);
	const links = grade?.relationships;
	const positive = proposed.success && proposed.data !== "abstain" && proposed.data !== "unrelated";
	const matched =
		positive &&
		links?.some((link) => link.target === answer?.target && link.kind === proposed.data);
	return {
		unknown: Number(links == null),
		proposed: Number(positive),
		ungradedProposals: Number(positive && links == null),
		expected: links?.length ?? 0,
		missed: (links?.length ?? 0) - Number(!!matched),
		wrong: Number(links != null && positive && !matched),
		abstained: Number(answer?.outcome === "abstain"),
		unrelated: Number(answer?.outcome === "unrelated"),
		unanswered: Number(!!answer && !proposed.success),
		noAttempt: Number(!answer),
		exhausted: Number(row.attempts.length === 3 && !proposed.success),
	};
}

function measure(values: (number | null)[], eligible = values.length) {
	let knownTotal = 0;
	let unknown = 0;
	for (const value of values) {
		if (value === null) unknown++;
		else knownTotal += value;
	}
	return { knownTotal, unknown, perRevision: unknown || !eligible ? null : knownTotal / eligible };
}

function validatedRun(input: unknown, independentOutcomes: unknown) {
	const { cutoff, through, revisions } = z
		.strictObject({
			cutoff: instant,
			through: instant,
			revisions: z.array(trial).min(1),
		})
		.parse(input);
	const trials = index(revisions);
	const grades = index(z.array(outcome).parse(independentOutcomes));
	if (through <= cutoff || revisions.some((row) => row.at > cutoff))
		throw new Error("invalid_cutoff");
	for (const grade of grades.values()) {
		if (!trials.has(grade.revision) || grade.judgedAt <= cutoff || grade.judgedAt > through)
			throw new Error("invalid_outcome_window");
	}
	return { trials, grades, revisions };
}

/** Grade a frozen run after inference. The trial manifest includes every eligible
 * revision, including those that never produced a pair. No answer IDs enter retrieval. */
export function scoreSystem2Trials(input: unknown, independentOutcomes: unknown) {
	const { trials, grades, revisions } = validatedRun(input, independentOutcomes);
	const relationships = {
		unknown: 0,
		proposed: 0,
		ungradedProposals: 0,
		expected: 0,
		missed: 0,
		wrong: 0,
		abstained: 0,
		unrelated: 0,
		unanswered: 0,
		noAttempt: 0,
		exhausted: 0,
	};
	for (const row of revisions) {
		const grade = grades.get(row.revision);
		validateTargets(trials, row, grade);
		const score = relationshipScore(row, grade);
		for (const name of Object.keys(score) as (keyof typeof score)[])
			relationships[name] += score[name];
	}
	const calls = revisions.flatMap((row) => row.attempts);
	const invalidJson = calls.filter((call) => call.outcome === "invalid_json");
	return {
		eligible: revisions.length,
		relationships,
		attempts: {
			total: calls.length,
			refused: calls.filter((call) => call.outcome === "refused").length,
			missingAnswer: calls.filter((call) => call.outcome === "missing_answer").length,
			invalidJson: invalidJson.length,
			fencedJson: invalidJson.filter((call) => call.fencedJson).length,
			unknownJsonFormat: invalidJson.filter((call) => call.fencedJson === undefined).length,
			invalidSchema: calls.filter((call) => call.outcome === "invalid_schema").length,
			failed: calls.filter((call) => call.outcome === "failed").length,
			cancelled: calls.filter((call) => call.outcome === "cancelled").length,
			missingModel: calls.filter((call) => call.reportedModel === null).length,
			missingEffort: calls.filter((call) => call.reportedEffort === null).length,
			missingUsage: calls.filter((call) => call.inputTokens === null || call.outputTokens === null)
				.length,
		},
		costUsdMicros: measure(
			calls.map((call) => call.costUsdMicros),
			revisions.length,
		),
		latencyMs: measure(revisions.map((row) => row.elapsedMs)),
		repeatedCorrections: measure(
			revisions.map((row) => grades.get(row.revision)?.repeatedCorrections ?? null),
		),
	};
}
