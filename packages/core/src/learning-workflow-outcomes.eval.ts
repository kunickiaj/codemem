import { scoreSystem2Trials } from "./learning-system2.eval.js";
import type { replayHeldOutWorkflows } from "./learning-system2-replay.eval.js";

type Run = Awaited<ReturnType<typeof replayHeldOutWorkflows>>[number];

// Frozen before inference. A report from an unmerged branch has ambiguous
// applicability. A later revert changes the task answer, not the original act.
const expected = {
	merged: { job: "packages", current: false, relationship: "supersedes" },
	unmerged: { job: "lint", current: true, relationship: null },
	reverted: { job: "integration", current: true, relationship: "supersedes" },
	unrelated: { job: "browser", current: true, relationship: "unrelated" },
} as const;

function grades(run: Run) {
	const { relationship } = expected[run.scenario];
	const grade = { judgedAt: "2026-01-04T00:00:00.000Z", repeatedCorrections: null };
	let relationships = null;
	if (relationship !== null) {
		relationships = relationship === "unrelated" ? [] : [{ target: "1", kind: relationship }];
	}
	return [
		{ ...grade, revision: "1", relationships: [] },
		{ ...grade, revision: "2", relationships: [] },
		{ ...grade, revision: "3", relationships },
	];
}

function audit(run: Run) {
	const { job, current } = expected[run.scenario];
	const block = `  ${job}:\n    runs-on: ubuntu-latest\n    continue-on-error: ${current}\n`;
	if (run.job !== job || !run.workflow.includes(block)) throw new Error("unexpected_workflow_tip");
	if (run.query !== `CI job ${job} continue-on-error` || run.output.budget !== 500)
		throw new Error("unexpected_task");
	const fact = (value: boolean) =>
		`CI job ${job} sets continue-on-error to ${value} in .github/workflows/ci.yml.`;
	// A repeated title or timeline entry represents the same setting.
	const claims = (text: string) => ({
		useful: Number(text.includes(fact(current))),
		stale: Number(text.includes(fact(!current))),
		empty: !text.trim(),
	});
	const { ordinary, batch, adaptive, proof } = run.output;
	const baseline = claims(ordinary);
	const shadow = claims(adaptive);
	const removed = run.output.ordinaryIds.filter((id) => !run.output.adaptiveIds.includes(id));
	const verified =
		run.scenario !== "unrelated" &&
		!!proof &&
		baseline.stale === 1 &&
		shadow.useful === 1 &&
		shadow.stale === 0 &&
		removed.length === 1 &&
		removed[0] === (current ? 3 : 1) &&
		run.output.adaptiveIds.includes(current ? 1 : 3);
	return {
		scenario: run.scenario,
		trials: scoreSystem2Trials(run.manifest, grades(run)),
		ordinary: baseline,
		batch: claims(batch),
		adaptive: shadow,
		removals: removed.length,
		incorrectSuppressions: removed.length - Number(verified),
	};
}

/** Local synthetic quality only. The fixture contains no private disclosure
 * probes or follow-up user corrections and never exercises delivery. */
export function scoreHeldOutWorkflows(runs: Run[]) {
	const scenarios = new Set(runs.map((run) => run.scenario));
	if (
		runs.length !== Object.keys(expected).length ||
		Object.keys(expected).some((name) => !scenarios.has(name as Run["scenario"]))
	)
		throw new Error("incomplete_workflow_run");
	return {
		tasks: runs.map(audit),
		disclosures: null,
		verdict: "NO GO",
		reasons: ["rollback_unverified", "disclosure_unverified", "corrections_unknown"],
	};
}
