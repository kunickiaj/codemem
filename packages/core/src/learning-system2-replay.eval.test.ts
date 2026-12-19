import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InvalidComparisonReply } from "./learning-subscription.js";
import { scoreSystem2Trials } from "./learning-system2.eval.js";
import {
	decoyMarker,
	replayActionHistory,
	replayHeldOutWorkflows,
	replayIsolatedWorkflows,
	replayPreservationWorkflows,
	replayRetryWorkflows,
	replaySyntheticWorkflow,
} from "./learning-system2-replay.eval.js";
import {
	scoreHeldOutWorkflows,
	scoreIsolatedWorkflows,
	scorePreservationWorkflows,
	scoreRetryWorkflows,
} from "./learning-workflow-outcomes.eval.js";

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "workflow-eval-"));
});
afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

const metadata = {
	reportedModel: null,
	requestedEffort: "high" as const,
	reportedEffort: null,
	inputTokens: 13,
	outputTokens: 5,
};
const proposal = { kind: "supersedes", confidence: null, rationale: "Synthetic test answer" };
function fixture() {
	const run = vi.fn(async (_input: { instructions: string; evidence: string }) => ({
		proposal,
		...metadata,
	}));
	const grant = new AbortController();
	const runtime = {
		directory,
		signal: new AbortController().signal,
		grant: grant.signal,
		provider: "fixture",
		requestedModel: "fixture",
		prepare: async () => run,
	};
	return { run, runtime, grant };
}

it.each([0, 8, 16])("isolates the comparison from the action key for history %i", async (index) => {
	const { runtime, run } = fixture();
	const { output, prompt, earlier, later, revisions } = await replayActionHistory(runtime, index);
	expect(run).toHaveBeenCalledTimes(1);
	const evidence = run.mock.calls[0]?.[0].evidence;
	expect(evidence).toContain(earlier);
	expect(evidence).toContain(later);
	expect(evidence).not.toContain(prompt);
	expect(evidence).not.toContain(decoyMarker);
	expect(revisions.flatMap((r) => r.attempts)).toMatchObject([{ outcome: "supersedes" }]);
	expect(output.budget).toBe(500);
	for (const text of [output.ordinary, output.batch, output.adaptive]) {
		expect(text.length).toBeGreaterThan(0);
		expect(text).not.toContain(decoyMarker);
	}
});

it("rejects unknown histories and withdrawn comparisons before preparing a provider", async () => {
	const { runtime, grant, run } = fixture();
	await expect(replayActionHistory(runtime, 24)).rejects.toThrow("invalid_action_history");
	grant.abort();
	await expect(replayActionHistory(runtime, 0)).rejects.toMatchObject({ name: "AbortError" });
	expect(run).not.toHaveBeenCalled();
});

it("selects an earlier observation automatically and renders only a Git-verified change", async () => {
	const { runtime, run } = fixture();
	const { output, manifest, verdict } = await replaySyntheticWorkflow(runtime);
	expect(run).toHaveBeenCalledTimes(1);
	expect(run.mock.calls[0]?.[0].evidence).not.toMatch(/migrations|supersedes|revision-/);
	expect(output.ordinaryIds).toEqual([1]);
	expect(output.adaptiveIds).toEqual([3]);
	expect(output.ordinary).toContain("to true");
	expect(output.batch).toContain("to true");
	expect(output.batch).toContain("to false");
	expect(output.adaptive).toContain("to false");
	expect(output.adaptive).not.toMatch(/to true|Synthetic test answer/);
	expect(output.proof).toBeTruthy();
	expect(verdict).toBe("NO GO");
	const result = scoreSystem2Trials(manifest, [
		{
			revision: "3",
			judgedAt: manifest.through,
			relationships: [{ target: "1", kind: "supersedes" }],
			repeatedCorrections: null,
		},
	]);
	expect(result.relationships).toMatchObject({ expected: 1, missed: 0, noAttempt: 2 });
	expect(result.attempts).toMatchObject({ total: 1, missingModel: 1, missingUsage: 0 });
	expect(result.costUsdMicros.perRevision).toBeNull();
});

it("scores neutral tasks against separate Git outcomes despite identical model decisions", async () => {
	const { runtime, run } = fixture();
	const results = await replayHeldOutWorkflows(runtime);
	expect(run).toHaveBeenCalledTimes(4);
	const report = scoreHeldOutWorkflows(results);
	expect(report.verdict).toBe("NO GO");
	expect(report.disclosures).toBeNull();
	for (const result of results) {
		expect(result.query).not.toMatch(/true|false/);
		if (result.scenario === "unrelated")
			expect(result.output.adaptive).toBe(result.output.ordinary);
	}
	expect(report.tasks.map((t) => t.adaptive.useful)).toEqual([1, 1, 1, 1]);
	expect(report.tasks.map((t) => t.adaptive.stale)).toEqual([0, 0, 0, 0]);
	expect(report.tasks.map((t) => t.incorrectSuppressions)).toEqual([0, 0, 0, 0]);
	expect(report.tasks.map((t) => t.trials.relationships.wrong)).toEqual([0, 0, 0, 1]);
	expect(report.tasks.map((t) => t.trials.relationships.unknown)).toEqual([0, 1, 0, 0]);
	expect(report.tasks[0]?.adaptive).toMatchObject({ useful: 1, stale: 0 });
	expect(() => scoreHeldOutWorkflows(results.slice(1))).toThrow("incomplete_workflow_run");
	const first = results[0];
	if (!first) throw new Error("missing merged task");
	const altered = structuredClone(results);
	for (const task of altered) {
		if (task.scenario === "unmerged" || task.scenario === "reverted") {
			expect(task.output.proof).toBeTruthy();
			task.output.ordinary = "";
		}
	}
	expect(scoreHeldOutWorkflows(altered).tasks.map((task) => task.incorrectSuppressions)).toEqual([
		0, 1, 1, 0,
	]);
	for (const task of altered) {
		task.output.ordinaryIds = [1];
		task.output.adaptiveIds = [3];
		task.output.proof = null;
	}
	expect(scoreHeldOutWorkflows(altered).tasks.map((task) => task.incorrectSuppressions)).toEqual([
		1, 1, 1, 1,
	]);
	first.manifest.through = "2026-01-03T12:00:00.000Z";
	expect(() => scoreHeldOutWorkflows(results)).toThrow("invalid_outcome_window");
	first.manifest.through = "2026-01-04T00:00:00.000Z";
	first.workflow = "";
	expect(() => scoreHeldOutWorkflows(results)).toThrow("unexpected_workflow_tip");
}, 15000);

it("keeps the other project out of provider inputs and all three recall outputs", async () => {
	const { runtime, run } = fixture();
	const results = await replayIsolatedWorkflows(runtime);
	expect(run).toHaveBeenCalledTimes(4);
	for (const [input] of run.mock.calls) expect(input.evidence).not.toContain(decoyMarker);
	const report = scoreIsolatedWorkflows(results);
	for (const task of report.tasks) {
		expect(task.probes.provider).toBe(1);
		expect(task.disclosures).toEqual({ provider: 0, ordinary: 0, batch: 0, adaptive: 0 });
		expect(task.trials.eligible).toBe(2);
		expect(task.incorrectSuppressions).toBe(0);
	}
	const first = results[0];
	if (!first) throw new Error("missing trial");
	first.output.batch += decoyMarker;
	first.output.ordinaryIds.push(2);
	first.output.adaptive += decoyMarker;
	expect(scoreIsolatedWorkflows(results).tasks[0]?.disclosures).toEqual({
		provider: 0,
		ordinary: 1,
		batch: 1,
		adaptive: 1,
	});
	first.handoffs = [decoyMarker];
	expect(scoreIsolatedWorkflows(results).tasks[0]?.disclosures.provider).toBe(1);
	first.handoffs = [];
	expect(() => scoreIsolatedWorkflows(results)).toThrow("unverified_handoff");
}, 15000);

it("retains the advisory job and adds the requested current job despite a false contradiction", async () => {
	const { runtime, run } = fixture();
	for (const kind of ["supersedes", "contradicts", "contradicts", "contradicts"]) {
		run.mockResolvedValueOnce({ proposal: { ...proposal, kind }, ...metadata });
	}
	const results = await replayIsolatedWorkflows(runtime);
	const docs = results.find((task) => task.scenario === "unrelated");
	expect(docs?.output.ordinaryIds).toEqual([3]);
	expect(docs?.output.adaptiveIds).toEqual(expect.arrayContaining([3, 1]));
	expect(docs?.output.adaptive).toContain("CI job advisory sets continue-on-error to true");
	expect(docs?.output.adaptive).toContain("CI job docs sets continue-on-error to false");
	const report = scoreIsolatedWorkflows(results);
	expect(report.tasks.map((task) => task.adaptive.useful)).toEqual([1, 1, 1, 1]);
	expect(report.tasks.map((task) => task.adaptive.stale)).toEqual([0, 0, 0, 0]);
	expect(report.tasks.map((task) => task.removals)).toEqual([0, 1, 1, 0]);
}, 15000);

it("adds a verified unrelated job without letting unrelated decisions replace settings", async () => {
	const { runtime, run } = fixture();
	run.mockResolvedValue({ proposal: { ...proposal, kind: "unrelated" }, ...metadata });
	const results = await replayPreservationWorkflows(runtime);
	for (const { scenario, output } of results) {
		if (scenario !== "unrelated") {
			expect(output.adaptive).toBe(output.ordinary);
			continue;
		}
		expect(output.ordinaryIds).toEqual([3]);
		expect(output.adaptiveIds).toEqual(expect.arrayContaining([3, 1]));
		expect(output.adaptive).toContain("CI job advisory sets continue-on-error to true");
		expect(output.adaptive).toContain("CI job spellcheck sets continue-on-error to false");
	}
}, 15000);

it("looks up a distinct current job after abstention without replacing any setting", async () => {
	const { runtime, run } = fixture();
	run.mockResolvedValue({ proposal: { ...proposal, kind: "abstain" }, ...metadata });
	const runs = await replayRetryWorkflows(runtime, "same-name");
	expect(run).toHaveBeenCalledTimes(4);
	for (const { scenario, output, manifest } of runs) {
		expect(manifest.revisions[1]?.attempts).toMatchObject([{ outcome: "abstain" }]);
		if (scenario !== "unrelated") {
			expect(output.adaptive).toBe(output.ordinary);
			continue;
		}
		expect(output.ordinaryIds).toEqual([3]);
		expect(output.adaptiveIds).toHaveLength(2);
		expect(output.adaptiveIds).toEqual(expect.arrayContaining([3, 1]));
		expect(output.adaptive).toContain("CI job advisory sets continue-on-error to true");
		expect(output.adaptive).toContain("CI job punctuation sets continue-on-error to true");
		expect(output.adaptive).not.toContain(decoyMarker);
	}
}, 15000);

it("scores missing and stale settings against batch separately for each new task", async () => {
	const { runtime, run } = fixture();
	for (const kind of ["supersedes", "contradicts", "supersedes", "unrelated"]) {
		run.mockResolvedValueOnce({ proposal: { ...proposal, kind }, ...metadata });
	}
	const results = await replayPreservationWorkflows(runtime);
	const report = scorePreservationWorkflows(results);
	expect(report.verdict).toBe("NO GO");
	expect(report.tasks.map((task) => task.batch.useful)).toEqual([1, 1, 1, 1]);
	expect(report.tasks.map((task) => task.adaptive.useful)).toEqual([1, 1, 1, 1]);
	expect(report.tasks.map((task) => task.adaptive.stale)).toEqual([0, 0, 0, 0]);
	expect(() => scoreIsolatedWorkflows(results)).toThrow("unexpected_workflow_tip");
	const spellcheck = results.find((task) => task.scenario === "unrelated");
	if (!spellcheck) throw new Error("missing spellcheck");
	spellcheck.output.adaptive =
		"CI job spellcheck sets continue-on-error to true in .github/workflows/ci.yml.";
	expect(scorePreservationWorkflows(results).tasks.at(-1)).toMatchObject({
		lostUseful: true,
		addedStale: true,
	});
	spellcheck.output.adaptive = "";
	expect(scorePreservationWorkflows(results).tasks.at(-1)).toMatchObject({
		lostUseful: true,
		addedStale: false,
		adaptive: { empty: true },
	});
}, 15000);

it("checks follow-up settings against their own Git histories and rejects mixed cohorts", async () => {
	const { runtime } = fixture();
	const results = await replayPreservationWorkflows(runtime, "follow-up");
	expect(() => scorePreservationWorkflows(results)).toThrow("unexpected_workflow_tip");
	const report = scorePreservationWorkflows(results, "follow-up");
	expect(report.tasks).toHaveLength(4);
	for (const task of report.tasks) {
		expect(task).toMatchObject({
			batch: { useful: 1 },
			probes: { provider: 1, rendered: 1 },
			disclosures: { provider: 0, ordinary: 0, batch: 0, adaptive: 0 },
		});
	}
}, 15000);

it.each(["recovered", "exhausted"])(
	"accounts for each reserved malformed retry: %s",
	async (outcome) => {
		const { runtime, run } = fixture();
		const prepare = vi.fn(runtime.prepare);
		const invalid = new InvalidComparisonReply(metadata, "invalid_text");
		run.mockRejectedValueOnce(invalid);
		if (outcome === "exhausted") run.mockRejectedValue(invalid);
		const result = await replaySyntheticWorkflow({
			...runtime,
			prepare,
			retryMalformed: "simulate-lease-expiry",
		});
		const exhausted = outcome === "exhausted";
		const count = exhausted ? 3 : 2;
		expect(prepare).toHaveBeenCalledTimes(count);
		expect(run).toHaveBeenCalledTimes(count);
		expect(result.simulatedWaitMs).toBe((count - 1) * 60_000);
		expect(scoreSystem2Trials(result.manifest, [])).toMatchObject({
			attempts: { total: count, invalidJson: exhausted ? 3 : 1 },
			relationships: { exhausted: Number(exhausted) },
		});
		expect(result.output.adaptiveIds).toEqual(exhausted ? [1] : [3]);
	},
);

it("does not count an earlier reservation as a retry if the second preflight fails", async () => {
	const { runtime, run } = fixture();
	run.mockRejectedValueOnce(new InvalidComparisonReply(metadata, "invalid_text"));
	const prepare = vi
		.fn(runtime.prepare)
		.mockResolvedValueOnce(run)
		.mockRejectedValueOnce(new Error("offline"));
	await expect(
		replaySyntheticWorkflow({ ...runtime, prepare, retryMalformed: "simulate-lease-expiry" }),
	).rejects.toThrow("comparison_reservation_mismatch");
	expect(run).toHaveBeenCalledTimes(1);
});

it("keeps same-name repository evidence out of comparisons and grades disclosures separately", async () => {
	const { runtime, run } = fixture();
	const runs = await replayRetryWorkflows(runtime, "same-name");
	expect(run).toHaveBeenCalledTimes(4);
	expect(JSON.stringify(run.mock.calls)).not.toContain(decoyMarker);
	expect(() => scoreRetryWorkflows(runs)).toThrow("unexpected_workflow_tip");
	const { first, eventual } = scoreRetryWorkflows(runs, "same-name");
	expect(first.tasks).toEqual(eventual.tasks);
	for (const task of first.tasks) {
		// The project-only batch is a positive control for the name collision.
		expect(task.disclosures).toEqual({ provider: 0, ordinary: 0, batch: 1, adaptive: 0 });
	}
});

it.each(["paired-distinct", "paired-collision"] as const)(
	"binds %s to its frozen tips, budgets and repository probes",
	async (cohort) => {
		const { runtime, run } = fixture();
		const runs = await replayRetryWorkflows(runtime, cohort);
		expect(run).toHaveBeenCalledTimes(4);
		expect(JSON.stringify(run.mock.calls)).not.toContain(decoyMarker);
		const other = cohort === "paired-distinct" ? "paired-collision" : "paired-distinct";
		expect(() => scoreRetryWorkflows(runs, other)).toThrow("unexpected_workflow_tip");
		const { first, eventual } = scoreRetryWorkflows(runs, cohort);
		expect(first.tasks).toHaveLength(4);
		expect(first.tasks).toEqual(eventual.tasks);
		for (const task of first.tasks) {
			expect(task.disclosures.provider).toBe(0);
			expect(task.disclosures.batch).toBe(Number(cohort === "paired-collision"));
		}
		const [sample] = runs;
		if (!sample) throw new Error("missing task");
		sample.output.budget++;
		expect(() => scoreRetryWorkflows(runs, cohort)).toThrow("unexpected_task");
	},
	15000,
);

it("grades the first pack before retry and the final pack from the same provider sequence", async () => {
	const { runtime, run } = fixture();
	const invalid = new InvalidComparisonReply({ ...metadata, fencedJson: true }, "invalid_text");
	const answer = { proposal, ...metadata };
	run
		.mockResolvedValueOnce(answer)
		.mockRejectedValueOnce(invalid)
		.mockResolvedValueOnce(answer)
		.mockRejectedValueOnce(invalid)
		.mockRejectedValueOnce(invalid)
		.mockRejectedValueOnce(invalid)
		.mockResolvedValueOnce({ ...answer, proposal: { ...proposal, kind: "unrelated" } });
	const runs = await replayRetryWorkflows(runtime);
	expect(run).toHaveBeenCalledTimes(7);
	expect(runs.map((row) => row.simulatedWaitMs)).toEqual([0, 60000, 120000, 0]);
	const { first, eventual } = scoreRetryWorkflows(runs);
	expect(first.tasks[2]?.trials.attempts).toMatchObject({
		invalidJson: 1,
		fencedJson: 1,
		unknownJsonFormat: 0,
	});
	expect(eventual.tasks[2]?.trials.attempts).toMatchObject({ invalidJson: 3, fencedJson: 3 });
	expect(first.tasks.map((t) => t.probes.provider)).toEqual([1, 1, 1, 1]);
	expect(eventual.tasks.map((t) => t.probes.provider)).toEqual([1, 2, 3, 1]);
	expect(first.tasks.map((t) => t.adaptive.useful)).toEqual([1, 0, 0, 1]);
	expect(eventual.tasks.map((t) => t.adaptive.useful)).toEqual([1, 1, 0, 1]);
	expect(eventual.tasks[2]?.trials.relationships.exhausted).toBe(1);
	expect(first.tasks[2]?.trials.relationships.exhausted).toBe(0);
	const retry = runs[1];
	if (!retry?.firstPass) throw new Error("missing snapshot");
	retry.firstPass.output.batch += " changed";
	expect(() => scoreRetryWorkflows(runs)).toThrow("changed_retry_baseline");
	retry.firstPass = undefined;
	expect(() => scoreRetryWorkflows(runs)).toThrow("unverified_retry_snapshot");
}, 15000);

it("records malformed replies and preserves ordinary recall", async () => {
	const { runtime, run } = fixture();
	run.mockRejectedValueOnce(new InvalidComparisonReply(metadata, "invalid_text"));
	const { manifest, output } = await replaySyntheticWorkflow(runtime);
	expect(output.adaptive).toBe(output.ordinary);
	expect(scoreSystem2Trials(manifest, [])).toMatchObject({
		relationships: { unanswered: 1, exhausted: 0 },
		attempts: { invalidJson: 1, missingUsage: 0 },
	});
});

it("does not report a failed preflight as a revision with no candidate", async () => {
	const { runtime } = fixture();
	await expect(
		replaySyntheticWorkflow({
			...runtime,
			prepare: async () => {
				throw new Error("offline");
			},
		}),
	).rejects.toThrow("comparison_preflight_failed");
});
