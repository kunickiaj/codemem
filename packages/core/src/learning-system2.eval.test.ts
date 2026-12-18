import { expect, it } from "vitest";
import { scoreSystem2Trials } from "./learning-system2.eval.js";

const at = "2026-01-01T00:00:00.000Z";
const cutoff = "2026-01-02T00:00:00.000Z";
const through = "2026-01-03T00:00:00.000Z";
const old = { revision: "old", at, elapsedMs: 2, attempts: [] };
const link = { target: "old", kind: "supersedes" };
const grade = { revision: "new", judgedAt: through, relationships: [link], repeatedCorrections: 1 };
const negative = { ...grade, revision: "old", relationships: [], repeatedCorrections: 0 };
function call(outcome: string) {
	return {
		target: "old",
		outcome,
		reportedModel: "model",
		reportedEffort: "high",
		inputTokens: 20,
		outputTokens: 5,
		costUsdMicros: 4,
	};
}
function run(...outcomes: string[]) {
	const latest = { revision: "new", at: cutoff, elapsedMs: 8, attempts: outcomes.map(call) };
	return { cutoff, through, revisions: [old, latest] };
}

it("charges each attempt but credits the recovered relationship once", () => {
	const report = scoreSystem2Trials(run("invalid_json", "failed", "supersedes"), [negative, grade]);
	expect(report).toMatchObject({
		eligible: 2,
		relationships: {
			expected: 1,
			missed: 0,
			wrong: 0,
			unknown: 0,
			proposed: 1,
			noAttempt: 1,
			exhausted: 0,
		},
		attempts: { total: 3, invalidJson: 1, fencedJson: 0, unknownJsonFormat: 1, failed: 1 },
		costUsdMicros: { knownTotal: 12, unknown: 0, perRevision: 6 },
		latencyMs: { perRevision: 5 },
		repeatedCorrections: { perRevision: 0.5 },
	});
});

it.each([
	[[], { noAttempt: 2, wrong: 0 }],
	[["abstain"], { abstained: 1, wrong: 0 }],
	[["unrelated"], { unrelated: 1, wrong: 0 }],
	[["cancelled"], { unanswered: 1, exhausted: 0 }],
	[["failed", "refused"], { unanswered: 1, exhausted: 0 }],
	[["contradicts"], { wrong: 1 }],
	[["invalid_schema", "missing_answer", "refused"], { exhausted: 1, wrong: 0 }],
] as const)("counts missed links for %j", (answers, expected) => {
	const report = scoreSystem2Trials(run(...answers), [negative, grade]);
	expect(report.relationships).toMatchObject({ ...expected, missed: 1, expected: 1 });
	const { proposed, abstained, unrelated, noAttempt, unanswered } = report.relationships;
	expect(proposed + abstained + unrelated + noAttempt + unanswered).toBe(report.eligible);
});

it("rejects attempts against unknown targets and retries against different targets", () => {
	const input = run("failed", "supersedes");
	const retry = { ...call("supersedes"), target: "other" };
	const latest = { ...input.revisions[1], attempts: [call("failed"), retry] };
	expect(() => scoreSystem2Trials({ ...input, revisions: [old, latest] }, [])).toThrow(
		"nonhistorical_target",
	);
	const other = { ...old, revision: "other" };
	expect(() => scoreSystem2Trials({ ...input, revisions: [old, other, latest] }, [])).toThrow(
		"retry_changed_target",
	);
});

it("distinguishes negative grades from unknown outcomes and incomplete billing", () => {
	const input = run("failed", "supersedes");
	const latest = input.revisions[1];
	const partial = {
		...call("failed"),
		reportedModel: null,
		reportedEffort: null,
		inputTokens: null,
		costUsdMicros: null,
	};
	const report = scoreSystem2Trials(
		{
			...input,
			revisions: [old, { ...latest, elapsedMs: null, attempts: [partial, call("supersedes")] }],
		},
		[negative],
	);
	expect(report).toMatchObject({
		relationships: { unknown: 1, ungradedProposals: 1, wrong: 0 },
		attempts: { missingModel: 1, missingEffort: 1, missingUsage: 1 },
		costUsdMicros: { knownTotal: 4, unknown: 1, perRevision: null },
		latencyMs: { unknown: 1, perRevision: null },
		repeatedCorrections: { unknown: 1, perRevision: null },
	});
	expect(
		scoreSystem2Trials(input, [negative, { ...grade, relationships: [] }]).relationships.wrong,
	).toBe(1);
});

it("rejects duplicate credit, future evidence and grades outside the outcome window", () => {
	const input = run("supersedes");
	expect(() => scoreSystem2Trials(input, [grade, grade])).toThrow("duplicate_revision");
	expect(() => scoreSystem2Trials(input, [{ ...grade, relationships: [link, link] }])).toThrow(
		"duplicate_reference",
	);
	expect(() => scoreSystem2Trials({ ...input, cutoff: at }, [])).toThrow("invalid_cutoff");
	expect(() =>
		scoreSystem2Trials(input, [{ ...negative, relationships: [{ ...link, target: "new" }] }]),
	).toThrow("nonhistorical_target");
	for (const judgedAt of [cutoff, "2026-01-04T00:00:00.000Z"]) {
		expect(() => scoreSystem2Trials(input, [{ ...grade, judgedAt }])).toThrow(
			"invalid_outcome_window",
		);
	}
	expect(() => scoreSystem2Trials(run("abstain", "supersedes"), [])).toThrow("retry_after_answer");
});
