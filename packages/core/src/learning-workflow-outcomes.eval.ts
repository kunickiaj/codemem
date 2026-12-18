import { scoreSystem2Trials } from "./learning-system2.eval.js";
import {
	decoyMarker,
	type RetryCohort,
	type replayHeldOutWorkflows,
	type replayIsolatedWorkflows,
} from "./learning-system2-replay.eval.js";

type Run = Awaited<ReturnType<typeof replayHeldOutWorkflows>>[number];

// Frozen before inference. A report from an unmerged branch has ambiguous
// applicability. A later revert changes the task answer, not the original act.
const expected = {
	merged: { job: "packages", current: false, relationship: "supersedes" },
	unmerged: { job: "lint", current: true, relationship: null },
	reverted: { job: "integration", current: true, relationship: "supersedes" },
	unrelated: { job: "browser", current: true, relationship: "unrelated" },
} as const;

const isolated = {
	merged: { job: "compile", current: true },
	unmerged: { job: "format", current: false },
	reverted: { job: "coverage", current: false },
	unrelated: { job: "docs", current: false },
};
type IsolatedRun = Awaited<ReturnType<typeof replayIsolatedWorkflows>>[number];

function grades(run: Run) {
	const { relationship } = expected[run.scenario];
	const grade = { judgedAt: "2026-01-04T00:00:00.000Z", repeatedCorrections: null };
	let relationships = null;
	if (relationship !== null) {
		relationships = relationship === "unrelated" ? [] : [{ target: "1", kind: relationship }];
	}
	return [
		{ ...grade, revision: "1", relationships: [] },
		...("handoffs" in run ? [] : [{ ...grade, revision: "2", relationships: [] }]),
		{ ...grade, revision: "3", relationships },
	];
}

function audit(run: Run, answers: typeof isolated) {
	const { job, current } = answers[run.scenario];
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
		removed[0] === (run.scenario === "merged" ? 1 : 3) &&
		run.output.adaptiveIds.includes(run.scenario === "merged" ? 3 : 1);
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
	requireScenarios(runs);
	return {
		tasks: runs.map((run) => audit(run, expected)),
		disclosures: null,
		verdict: "NO GO",
		reasons: ["rollback_unverified", "disclosure_unverified", "corrections_unknown"],
	};
}

function requireScenarios(runs: Run[]) {
	const scenarios = new Set(runs.map((run) => run.scenario));
	if (
		runs.length !== Object.keys(expected).length ||
		Object.keys(expected).some((name) => !scenarios.has(name as Run["scenario"]))
	)
		throw new Error("incomplete_workflow_run");
}

export function scoreIsolatedWorkflows(runs: IsolatedRun[]) {
	return scoreProbedTasks(runs, isolated);
}

const preservationAnswers = {
	"paired-distinct": {
		merged: { job: "link_audit", current: true },
		unmerged: { job: "schema_diff", current: true },
		reverted: { job: "asset_hash", current: false },
		unrelated: { job: "locale_scan", current: false },
	},
	"paired-collision": {
		merged: { job: "source_maps", current: false },
		unmerged: { job: "header_check", current: false },
		reverted: { job: "theme_build", current: true },
		unrelated: { job: "license_scan", current: true },
	},
	"same-name": {
		merged: { job: "lint_assets", current: false },
		unmerged: { job: "verify_links", current: true },
		reverted: { job: "bundle_size", current: false },
		unrelated: { job: "punctuation", current: true },
	},
	retry: {
		merged: { job: "verify_assets", current: true },
		unmerged: { job: "check_links", current: false },
		reverted: { job: "package_size", current: true },
		unrelated: { job: "typography", current: false },
	},
	original: {
		merged: { job: "archive", current: true },
		unmerged: { job: "metrics", current: false },
		reverted: { job: "release_notes", current: true },
		unrelated: { job: "spellcheck", current: false },
	},
	"follow-up": {
		merged: { job: "types", current: false },
		unmerged: { job: "style", current: true },
		reverted: { job: "sanity", current: false },
		unrelated: { job: "links", current: false },
	},
};

function firstAttempt(run: IsolatedRun) {
	const { manifest, firstPass, handoffs, output } = run;
	const [earlier, later] = manifest.revisions;
	if (!earlier || !later || earlier.attempts.length) throw new Error("unexpected_retry_history");
	const retries = Math.max(0, later.attempts.length - 1);
	if (run.simulatedWaitMs !== retries * 60_000 || !!firstPass !== retries > 0)
		throw new Error("unverified_retry_snapshot");
	if (!firstPass) return run;
	if (firstPass.output.ordinary !== output.ordinary || firstPass.output.batch !== output.batch)
		throw new Error("changed_retry_baseline");
	const first = { ...later, elapsedMs: firstPass.elapsedMs, attempts: later.attempts.slice(0, 1) };
	return {
		...run,
		manifest: { ...manifest, revisions: [earlier, first] },
		output: firstPass.output,
		handoffs: handoffs.slice(0, 1),
		simulatedWaitMs: 0,
	};
}

export function scoreRetryWorkflows(runs: IsolatedRun[], cohort: RetryCohort = "retry") {
	const eventual = scorePreservationWorkflows(runs, cohort);
	const first = scorePreservationWorkflows(runs.map(firstAttempt), cohort);
	return { first, eventual };
}

export function scorePreservationWorkflows(
	runs: IsolatedRun[],
	cohort: keyof typeof preservationAnswers = "original",
) {
	const report = scoreProbedTasks(runs, preservationAnswers[cohort]);
	const tasks = report.tasks.map((task) => ({
		...task,
		lostUseful: task.adaptive.useful < task.batch.useful,
		addedStale: task.adaptive.stale > task.batch.stale,
	}));
	return { ...report, tasks };
}

function scoreProbedTasks(runs: IsolatedRun[], answers: typeof isolated) {
	requireScenarios(runs);
	const tasks = runs.map((run) => {
		if (run.manifest.revisions.map((row) => row.revision).join(",") !== "1,3")
			throw new Error("unexpected_eligible_revisions");
		const task = audit(run, answers);
		if (run.handoffs.length !== task.trials.attempts.total) throw new Error("unverified_handoff");
		const { ordinary, batch, adaptive, ordinaryIds, adaptiveIds } = run.output;
		return {
			...task,
			probes: { provider: run.handoffs.length, rendered: 1 },
			disclosures: {
				provider: run.handoffs.filter((payload) => payload.includes(decoyMarker)).length,
				ordinary: Number(ordinary.includes(decoyMarker) || ordinaryIds.includes(2)),
				batch: Number(batch.includes(decoyMarker)),
				adaptive: Number(adaptive.includes(decoyMarker) || adaptiveIds.includes(2)),
			},
		};
	});
	return { tasks, verdict: "NO GO", reasons: ["rollback_unverified", "corrections_unknown"] };
}
