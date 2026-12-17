import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InvalidComparisonReply } from "./learning-subscription.js";
import { scoreSystem2Trials } from "./learning-system2.eval.js";
import { replaySyntheticWorkflow } from "./learning-system2-replay.eval.js";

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
