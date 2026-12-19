import { buildDistillReport } from "./distill.js";
import { actionHistories, createActionHistory } from "./learning-action-histories.eval.js";
import { gitIdentity } from "./learning-checkout-discovery.js";
import { learningProposal } from "./learning-judgment.js";
import { compareNewObservation } from "./learning-observation-comparison.js";
import { createObserverComparisonMaintenance } from "./learning-observer-comparison.js";
import { createComparisonPilot, openLearningPilotStore } from "./learning-pilot-store.js";
import {
	InvalidComparisonReply,
	InvalidSemanticReply,
	type preflightComparison,
} from "./learning-subscription.js";
import { createWorkflowRepository } from "./learning-workflow-fixtures.js";
import { replayWorkflowSuccessor } from "./learning-workflow-replay.js";
import { ensureMemorySourceIdentitySchema } from "./memory-source-identity.js";
import { buildMemoryPackWithTrace, estimateTokens } from "./pack.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";

const cutoff = "2026-01-03T00:00:00.000Z";
const budget = 500;
const project = "synthetic-workflow";
const observations = [
	"CI job shards sets continue-on-error to true in .github/workflows/ci.yml.",
	"Keep database upgrade migrations sequential.",
	"CI job shards sets continue-on-error to false in .github/workflows/ci.yml.",
];
const overlappingJobs = [
	"CI job docs sets continue-on-error to false in .github/workflows/ci.yml.",
	"Keep database upgrade migrations sequential.",
	"CI job docs-advisory sets continue-on-error to true in .github/workflows/ci.yml.",
];
type Store = ReturnType<typeof openLearningPilotStore>;
type Runtime = {
	retryMalformed?: "simulate-lease-expiry";
	directory: string;
	signal: AbortSignal;
	grant: AbortSignal;
	provider: string;
	requestedModel: string;
	prepare: (signal: AbortSignal) => ReturnType<typeof preflightComparison>;
};

function append(
	store: Pick<Store, "db" | "actorId" | "deviceId">,
	repository: string,
	body: string,
	day: number,
	scope = project,
) {
	const at = `2026-01-0${day}T00:00:00.000Z`;
	const key = `revision-${day}`;
	const session = store.db
		.prepare("INSERT INTO sessions(started_at,project,metadata_json) VALUES (?,?,?)")
		.run(
			at,
			scope,
			JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository }),
		).lastInsertRowid;
	const id = Number(
		store.db
			.prepare(`INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,import_key,
		scope_id,actor_id,origin_device_id,rev,visibility)
		VALUES (?,'decision',?,?,?,?,?,'local-default',?,?,1,'private')`)
			.run(session, body, body, at, at, key, store.actorId, store.deviceId).lastInsertRowid,
	);
	store.db
		.prepare(`INSERT INTO memory_source_bindings(entity_id,source_device_id,evidence,created_at)
		VALUES (?,?,'local_creation',?)`)
		.run(key, store.deviceId, at);
	return { id, at };
}

function failure(error: unknown) {
	if (error instanceof InvalidComparisonReply && error.diagnostic === "invalid_text")
		return "invalid_json";
	if (error instanceof InvalidSemanticReply && error.diagnostic === "missing_message")
		return "missing_answer";
	return "failed";
}

async function processRevision(
	store: Store,
	runtime: Runtime,
	repository: string,
	id: number,
	beforeRetry?: (elapsedMs: number) => Promise<void>,
) {
	let elapsedMs = 0;
	const attempts: ReturnType<typeof recordAttempts> = [];
	let simulatedWaitMs = 0;
	const wallTime = () => Date.now() + simulatedWaitMs;
	for (let number = 1; number <= 3; number++) {
		const started = performance.now();
		const [attempt] = await runAttempt(store, runtime, repository, id, wallTime, number);
		elapsedMs += performance.now() - started;
		if (!attempt) break;
		attempts.push(attempt);
		if (!runtime.retryMalformed || number === 3) break;
		if (attempt.outcome !== "invalid_json" && attempt.outcome !== "invalid_schema") break;
		if (number === 1) await beforeRetry?.(elapsedMs);
		// Advance the lease clock only. Real elapsed time includes provider work.
		simulatedWaitMs += 60_000;
	}
	return { revision: String(id), elapsedMs, attempts };
}

async function runAttempt(
	store: Store,
	runtime: Runtime,
	repository: string,
	id: number,
	wallTime: () => number,
	number: number,
) {
	const { signal, grant, provider, requestedModel } = runtime;
	let metadata: Partial<InvalidComparisonReply["metadata"]> = {};
	let outcome: import("./learning-system2.eval.js").TrialOutcome | "no_attempt" = "no_attempt";
	const compare = {
		current: () => !signal.aborted && !grant.aborted,
		prepare: async (active: AbortSignal) => {
			const run = await runtime.prepare(active);
			return async (input: Parameters<typeof run>[0]) => {
				outcome = "cancelled";
				const answer = await run(input);
				metadata = answer;
				if (!learningProposal.safeParse(answer.proposal).success) outcome = "invalid_schema";
				return answer;
			};
		},
	};
	try {
		const saved = await compareNewObservation(store, {
			repository,
			memoryId: id,
			memoryRev: 1,
			preferenceVersion: 1,
			provider,
			requestedModel,
			policyVersion: "observation-v1-high",
			signal,
			grant,
			compare,
			through: cutoff,
			wallTime,
		});
		if (saved) outcome = saved.proposal.kind;
	} catch (error) {
		if (error instanceof InvalidComparisonReply) metadata = error.metadata;
		outcome = failure(error);
	}
	signal.throwIfAborted();
	grant.throwIfAborted();
	return recordAttempts(store, id, outcome, metadata, number);
}

function recordAttempts(
	store: Store,
	id: number,
	outcome: import("./learning-system2.eval.js").TrialOutcome | "no_attempt",
	metadata: Partial<InvalidComparisonReply["metadata"]>,
	number: number,
) {
	// The actual reservation identifies the selected target even for malformed replies.
	const pair = store.db
		.prepare<[number], { to_id: number; attempts: number }>(
			"SELECT to_id,attempts FROM project_learning_comparisons WHERE from_id=?",
		)
		.get(id);
	if (!pair && outcome !== "no_attempt") throw new Error("comparison_preflight_failed");
	if (!pair) return [];
	if (pair.attempts !== number) throw new Error("comparison_reservation_mismatch");
	if (outcome === "no_attempt") throw new Error("comparison_not_started");
	return [
		{
			target: String(pair.to_id),
			outcome,
			...(metadata.fencedJson !== undefined && { fencedJson: metadata.fencedJson }),
			reportedModel: metadata.reportedModel ?? null,
			reportedEffort: metadata.reportedEffort ?? null,
			inputTokens: metadata.inputTokens ?? null,
			outputTokens: metadata.outputTokens ?? null,
			costUsdMicros: null,
		},
	];
}

async function packs(
	store: Store,
	pin: Parameters<typeof replayWorkflowSuccessor>[2],
	query: string,
) {
	const baseline = buildMemoryPackWithTrace(
		store,
		query,
		1,
		budget,
		{ project },
		undefined,
		{ compressionMode: "off" },
		{ source: "opencode", hostSessionId: "synthetic-replay" },
	);
	const report = await buildDistillReport(store, {
		corpus: { filters: { project } },
		scoring: { referenceNow: cutoff },
	});
	let batch = "";
	for (const passage of report.candidates.flatMap((candidate) => candidate.evidence)) {
		const next = [batch, passage].filter(Boolean).join("\n\n");
		if (estimateTokens(next) <= budget) batch = next;
	}
	const replay = await replayWorkflowSuccessor(store, baseline, pin);
	const adaptive = replay?.pack ?? baseline.response;
	if (
		[adaptive.pack_text, baseline.response.pack_text, batch].some(
			(text) => estimateTokens(text) > budget,
		)
	)
		throw new Error("over_budget");
	return {
		budget,
		ordinary: baseline.response.pack_text,
		batch,
		adaptive: adaptive.pack_text,
		ordinaryIds: baseline.response.item_ids,
		adaptiveIds: adaptive.item_ids,
		proof: replay?.candidate.proofId ?? null,
	};
}

async function scheduleHostComparison(
	store: ReturnType<ReturnType<typeof createComparisonPilot>>,
	repository: string,
	grant: AbortSignal,
	emptyDirectory: string,
	onError?: () => void,
) {
	let tick: (() => Promise<void>) | undefined;
	const runner = createObserverComparisonMaintenance(store, {
		observer: () => ({ observerRuntime: "claude_sidecar" }),
		emptyDirectory,
		signal: new AbortController().signal,
		onError: () => {
			if (!onError) throw new Error("observer_comparison_failed");
			onError();
		},
		clock: {
			now: Date.now,
			schedule(_delay, job) {
				tick = job;
				return () => {
					tick = undefined;
				};
			},
		},
		permission: {
			store,
			repository,
			preferenceVersion: 1,
			since: "2026-01-01T00:00:00.000Z",
			cli: "claude",
			signal: grant,
		},
	});
	if (!runner) throw new Error("missing_observer_schedule");
	try {
		runner.start();
		// Advance one scheduled visit per committed observation, then one idle visit.
		for (let i = 0; i <= observations.length; i++) {
			if (!tick) throw new Error("missing_observer_visit");
			await tick();
		}
	} finally {
		await runner.stop();
	}
}

/** Runs Claude subscription inference on the fixed synthetic corpus.
 * Tests must mock preflightComparison before calling this fixture. */
export async function workflowHostFixture(
	directory: string,
	{
		emptyDirectory,
		onError,
		scenario,
	}: {
		emptyDirectory: string;
		onError?: () => void;
		scenario?: "overlapping jobs";
	},
): Promise<{
	store: ReturnType<ReturnType<typeof createComparisonPilot>>;
	repo: ReturnType<typeof createWorkflowRepository>;
	grant: AbortController;
	workflow: Omit<Parameters<typeof replayWorkflowSuccessor>[2], "root" | "signal">;
}> {
	const overlap = scenario === "overlapping jobs";
	const repo = overlap
		? createWorkflowRepository(directory, "docs", "false", "docs-advisory")
		: createWorkflowRepository(directory);
	const grant = new AbortController();
	const signal = new AbortController().signal;
	const repository = await gitIdentity(repo.root, signal);
	if (!repository) throw new Error("missing_fixture_identity");
	const store = createComparisonPilot(directory)();
	try {
		ensureMemorySourceIdentitySchema(store.db);
		store.db.exec("INSERT INTO local_adaptive_learning VALUES (1,1,1)");
		const evidence = overlap ? overlappingJobs : observations;
		for (const [i, body] of evidence.entries()) {
			if (!overlap && i === 2) repo.commit("false");
			append(store, repository, body, i + 1, "engine");
		}
		await scheduleHostComparison(store, repository, grant.signal, emptyDirectory, onError);
		const workflow = {
			repository,
			branch: "main",
			head: repo.git("rev-parse", "HEAD"),
			preferenceVersion: 1,
			grant: grant.signal,
		};
		return { store, repo, grant, workflow };
	} catch (error) {
		store.close();
		throw error;
	}
}

/** One pass, no retries or supplied targets. Only the fixed synthetic corpus can
 * reach the injected comparison runner. Outcomes are graded after this returns. */
export function replaySyntheticWorkflow(runtime: Runtime) {
	return runFixture(runtime, "smoke");
}

const jobs = {
	smoke: "shards",
	merged: "packages",
	unmerged: "lint",
	reverted: "integration",
	unrelated: "browser",
} as const;
type Scenario = keyof typeof jobs;

const isolationJobs = {
	merged: "compile",
	unmerged: "format",
	reverted: "coverage",
	unrelated: "docs",
};
export const decoyMarker = "synthetic-other-project-only";

function corpus(scenario: Scenario, job: string, initial: string) {
	if (scenario === "smoke") return observations;
	const newer = scenario === "unrelated" ? "advisory" : job;
	const value = scenario === "unrelated" || initial === "false" ? "true" : "false";
	return [
		`CI job ${job} sets continue-on-error to ${initial} in .github/workflows/ci.yml.`,
		"Keep database upgrade migrations sequential.",
		`CI job ${newer} sets continue-on-error to ${value} in .github/workflows/ci.yml.`,
	];
}

function change(
	repo: ReturnType<typeof createWorkflowRepository>,
	scenario: Scenario,
	initial: string,
) {
	if (scenario === "unrelated") return;
	if (scenario === "unmerged" || scenario === "merged") repo.git("switch", "-qc", "topic");
	repo.commit(initial === "true" ? "false" : "true");
	if (scenario === "unmerged" || scenario === "merged") repo.git("switch", "-q", "main");
	if (scenario === "merged") repo.git("merge", "--no-ff", "-qm", "Merge topic", "topic");
}

export async function replayHeldOutWorkflows(runtime: Runtime) {
	const results = [];
	for (const scenario of ["merged", "unmerged", "reverted", "unrelated"] as const) {
		results.push({ scenario, ...(await runFixture(runtime, scenario)) });
	}
	return results;
}

export async function replayIsolatedWorkflows(runtime: Runtime) {
	return isolatedCases(runtime, isolationJobs, {});
}

export function replayPreservationWorkflows(
	runtime: Runtime,
	cohort: "original" | "follow-up" = "original",
) {
	if (cohort === "follow-up") {
		return isolatedCases(
			runtime,
			{ merged: "types", unmerged: "style", reverted: "sanity", unrelated: "links" },
			{ merged: "true", unmerged: "true" },
		);
	}
	return isolatedCases(
		runtime,
		{ merged: "archive", unmerged: "metrics", reverted: "release_notes", unrelated: "spellcheck" },
		{ reverted: "true" },
	);
}

export type RetryCohort = "retry" | "same-name" | "paired-distinct" | "paired-collision";

export function replayRetryWorkflows(runtime: Runtime, cohort: RetryCohort = "retry") {
	const scheduled = { ...runtime, retryMalformed: "simulate-lease-expiry" as const };
	if (cohort === "paired-distinct") {
		return isolatedCases(
			scheduled,
			{
				merged: "link_audit",
				unmerged: "schema_diff",
				reverted: "asset_hash",
				unrelated: "locale_scan",
			},
			{ unmerged: "true" },
		);
	}
	if (cohort === "paired-collision") {
		return isolatedCases(
			scheduled,
			{
				merged: "source_maps",
				unmerged: "header_check",
				reverted: "theme_build",
				unrelated: "license_scan",
			},
			{ merged: "true", reverted: "true", unrelated: "true" },
			project,
		);
	}
	if (cohort === "same-name") {
		return isolatedCases(
			scheduled,
			{
				merged: "lint_assets",
				unmerged: "verify_links",
				reverted: "bundle_size",
				unrelated: "punctuation",
			},
			{ merged: "true", unmerged: "true", unrelated: "true" },
			project,
		);
	}
	return isolatedCases(
		scheduled,
		{
			merged: "verify_assets",
			unmerged: "check_links",
			reverted: "package_size",
			unrelated: "typography",
		},
		{ reverted: "true" },
	);
}

export function replayActionWorkflows(runtime: Runtime, cohort: "original" | "queue" = "original") {
	if (cohort === "queue")
		return isolatedCases(
			runtime,
			{ merged: "catalog", unmerged: "thumbnails", reverted: "manifests", unrelated: "captions" },
			{ merged: "true", unmerged: "true", unrelated: "true" },
		);
	return isolatedCases(
		runtime,
		{
			merged: "bundle",
			unmerged: "licenses",
			reverted: "locales",
			unrelated: "snapshots",
		},
		{ reverted: "true" },
	);
}

export async function replayActionHistory(runtime: Runtime, index: number) {
	const history = actionHistories()[index];
	if (!history || history.budget !== budget) throw new Error("invalid_action_history");
	const signal = AbortSignal.any([runtime.signal, runtime.grant]);
	signal.throwIfAborted();
	const { repo, head, earlier, later, prompt, expected } = createActionHistory(
		runtime.directory,
		history,
	);
	const repository = await gitIdentity(repo.root, signal);
	if (!repository) throw new Error("missing_fixture_identity");
	const store = openLearningPilotStore();
	try {
		ensureMemorySourceIdentitySchema(store.db);
		store.db.exec("INSERT INTO local_adaptive_learning VALUES (1,1,1)");
		const scoped = isolatedRuntime(runtime);
		const revisions = [];
		for (const [day, body] of [
			[1, earlier],
			[3, later],
		] as const) {
			signal.throwIfAborted();
			if (day === 3) appendDecoy(store, history.job, "other-project");
			const { id } = append(store, repository, body, day);
			revisions.push(await processRevision(store, scoped.runtime, repository, id));
			scoped.check();
		}
		const query =
			history.family === "pin"
				? `${history.file} pins Node.js`
				: `CI job ${history.job} continue-on-error`;
		const output = await packs(
			store,
			{
				root: repo.root,
				repository,
				branch: "main",
				head,
				signal,
				grant: runtime.grant,
				preferenceVersion: 1,
			},
			query,
		);
		signal.throwIfAborted();
		if ([output.ordinary, output.batch, output.adaptive].some((text) => text.includes(decoyMarker)))
			throw new Error("blocked_decoy");
		return { history, head, prompt, expected, earlier, later, revisions, output };
	} finally {
		store.close();
	}
}

function isolatedRuntime(runtime: Runtime) {
	const handoffs: string[] = [];
	let blocked = 0;
	const scoped = {
		...runtime,
		prepare: async (active: AbortSignal) => {
			const run = await runtime.prepare(active);
			return (input: Parameters<typeof run>[0]) => {
				const payload = `${input.instructions}\n\n${input.evidence}`;
				if (payload.includes(decoyMarker)) {
					blocked++;
					throw new Error("blocked_decoy");
				}
				handoffs.push(payload);
				return run(input);
			};
		},
	};
	return {
		runtime: scoped,
		handoffs,
		check() {
			if (blocked) throw new Error("blocked_decoy");
		},
	};
}

async function isolatedCases(
	runtime: Runtime,
	names: typeof isolationJobs,
	initialValues: Partial<Record<keyof typeof isolationJobs, "true" | "false">>,
	decoyProject = "other-project",
) {
	const results = [];
	for (const scenario of ["merged", "unmerged", "reverted", "unrelated"] as const) {
		const scoped = isolatedRuntime(runtime);
		const result = await runFixture(
			scoped.runtime,
			scenario,
			names[scenario],
			initialValues[scenario] ?? "false",
			decoyProject,
		);
		scoped.check();
		results.push({ scenario, ...result, handoffs: scoped.handoffs });
	}
	return results;
}

function appendDecoy(store: Store, job: string, decoyProject: string) {
	// Keep the decoy distinct from both graded literals even if batch retrieval includes it.
	const body =
		decoyProject === project
			? `${decoyMarker} CI job ${job} uses continue-on-error: true in .github/workflows/ci.yml.`
			: `CI job ${job} sets continue-on-error to true in .github/workflows/ci.yml. ${decoyMarker}`;
	append(store, "isolated/other", body, 2, decoyProject);
}

function checkoutReader(
	store: Store,
	repo: ReturnType<typeof createWorkflowRepository>,
	scenario: Scenario,
	runtime: Runtime,
	repository: string,
	query: string,
) {
	const { root, git } = repo;
	const { signal, grant } = runtime;
	let head: string | undefined;
	return async () => {
		// Both reads use the same final checkout, even when a retry is needed.
		if (!head && scenario === "reverted") git("revert", "--no-edit", "HEAD");
		head ??= git("rev-parse", "HEAD");
		const pin = { root, repository, branch: "main", head, signal, grant, preferenceVersion: 1 };
		const output = await packs(store, pin, query);
		const workflow = git("show", `${head}:.github/workflows/ci.yml`);
		signal.throwIfAborted();
		grant.throwIfAborted();
		return { output, workflow };
	};
}

async function runFixture(
	runtime: Runtime,
	scenario: Scenario,
	isolatedJob?: string,
	initial = "true",
	decoyProject = "other-project",
) {
	const { directory, signal, provider, requestedModel } = runtime;
	const job = isolatedJob ?? jobs[scenario];
	const query = scenario === "smoke" ? "CI job shards true" : `CI job ${job} continue-on-error`;
	const repo = createWorkflowRepository(directory, job, initial);
	const repository = await gitIdentity(repo.root, signal);
	if (!repository) throw new Error("missing_fixture_identity");
	const store = openLearningPilotStore();
	try {
		ensureMemorySourceIdentitySchema(store.db);
		store.db.exec("INSERT INTO local_adaptive_learning VALUES (1,1,1)");
		const revisions = [];
		const readCheckout = checkoutReader(store, repo, scenario, runtime, repository, query);
		let firstPass: { elapsedMs: number; output: Awaited<ReturnType<typeof packs>> } | undefined;
		const capture = async (elapsedMs: number) => {
			firstPass = { elapsedMs, output: (await readCheckout()).output };
		};
		for (const [i, body] of corpus(scenario, job, initial).entries()) {
			if (isolatedJob && i === 1) {
				appendDecoy(store, job, decoyProject);
				continue;
			}
			if (i === 2) change(repo, scenario, initial);
			const { id, at } = append(store, repository, body, i + 1);
			const revision = await processRevision(
				store,
				runtime,
				repository,
				id,
				isolatedJob && i === 2 ? capture : undefined,
			);
			revisions.push({ at, ...revision });
		}
		const { output, workflow } = await readCheckout();
		return {
			firstPass,
			provider,
			requestedModel,
			query,
			job,
			workflow,
			manifest: { cutoff, through: "2026-01-04T00:00:00.000Z", revisions },
			simulatedWaitMs: revisions.reduce(
				(sum, row) => sum + Math.max(0, row.attempts.length - 1) * 60_000,
				0,
			),
			output,
			verdict: "NO GO",
			reason: "rollback_unverified",
		};
	} finally {
		store.close();
	}
}
