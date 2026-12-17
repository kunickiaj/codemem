import { buildDistillReport } from "./distill.js";
import { gitIdentity } from "./learning-checkout-discovery.js";
import { learningProposal } from "./learning-judgment.js";
import { compareNewObservation } from "./learning-observation-comparison.js";
import { openLearningPilotStore } from "./learning-pilot-store.js";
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
type Store = ReturnType<typeof openLearningPilotStore>;
type Runtime = {
	directory: string;
	signal: AbortSignal;
	grant: AbortSignal;
	provider: string;
	requestedModel: string;
	prepare: (signal: AbortSignal) => ReturnType<typeof preflightComparison>;
};

function append(store: Store, repository: string, body: string, day: number) {
	const at = `2026-01-0${day}T00:00:00.000Z`;
	const key = `revision-${day}`;
	const session = store.db
		.prepare("INSERT INTO sessions(started_at,project,metadata_json) VALUES (?,?,?)")
		.run(
			at,
			project,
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

async function processRevision(store: Store, runtime: Runtime, repository: string, id: number) {
	const { signal, grant, provider, requestedModel } = runtime;
	const started = performance.now();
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
		});
		if (saved) outcome = saved.proposal.kind;
	} catch (error) {
		if (error instanceof InvalidComparisonReply) metadata = error.metadata;
		outcome = failure(error);
	}
	signal.throwIfAborted();
	grant.throwIfAborted();
	const attempts = recordAttempts(store, id, outcome, metadata);
	return { revision: String(id), elapsedMs: performance.now() - started, attempts };
}

function recordAttempts(
	store: Store,
	id: number,
	outcome: import("./learning-system2.eval.js").TrialOutcome | "no_attempt",
	metadata: Partial<InvalidComparisonReply["metadata"]>,
) {
	// The actual reservation identifies the selected target even for malformed replies.
	const pair = store.db
		.prepare<[number], { to_id: number }>(
			"SELECT to_id FROM project_learning_comparisons WHERE from_id=?",
		)
		.get(id);
	if (!pair && outcome !== "no_attempt") throw new Error("comparison_preflight_failed");
	if (!pair) return [];
	if (outcome === "no_attempt") throw new Error("comparison_not_started");
	return [
		{
			target: String(pair.to_id),
			outcome,
			reportedModel: metadata.reportedModel ?? null,
			reportedEffort: metadata.reportedEffort ?? null,
			inputTokens: metadata.inputTokens ?? null,
			outputTokens: metadata.outputTokens ?? null,
			costUsdMicros: null,
		},
	];
}

async function packs(store: Store, pin: Parameters<typeof replayWorkflowSuccessor>[2]) {
	const baseline = buildMemoryPackWithTrace(
		store,
		"CI job shards true",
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

/** One pass, no retries or supplied targets. Only the fixed synthetic corpus can
 * reach the injected comparison runner. Outcomes are graded after this returns. */
export async function replaySyntheticWorkflow(runtime: Runtime) {
	const { directory, signal, grant, provider, requestedModel } = runtime;
	const { root, git, commit } = createWorkflowRepository(directory);
	const repository = await gitIdentity(root, signal);
	if (!repository) throw new Error("missing_fixture_identity");
	const store = openLearningPilotStore();
	try {
		ensureMemorySourceIdentitySchema(store.db);
		store.db.exec("INSERT INTO local_adaptive_learning VALUES (1,1,1)");
		const revisions = [];
		for (const [i, body] of observations.entries()) {
			if (i === 2) commit("false");
			const { id, at } = append(store, repository, body, i + 1);
			revisions.push({ at, ...(await processRevision(store, runtime, repository, id)) });
		}
		const pin = {
			root,
			repository,
			branch: "main",
			head: git("rev-parse", "HEAD"),
			signal,
			grant,
			preferenceVersion: 1,
		};
		const output = await packs(store, pin);
		signal.throwIfAborted();
		grant.throwIfAborted();
		return {
			provider,
			requestedModel,
			manifest: { cutoff, through: "2026-01-04T00:00:00.000Z", revisions },
			output,
			verdict: "NO GO",
			reason: "rollback_unverified",
		};
	} finally {
		store.close();
	}
}
