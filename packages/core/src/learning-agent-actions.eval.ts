import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	preflightComparison,
	type Subscription,
	semanticSubscription,
	subscriptionModels,
} from "./learning-subscription.js";
import { decoyMarker, replayActionWorkflows } from "./learning-system2-replay.eval.js";
import { estimateTokens } from "./pack.js";

const arms = ["ordinary", "batch", "adaptive"] as const;
type Arm = (typeof arms)[number];
type Action = "advisory" | "blocking";
type Fixture = Awaited<ReturnType<typeof replayActionWorkflows>>[number];
type Runtime = {
	cohort?: "original" | "queue";
	directory: string;
	cli: Subscription["cli"];
	signal: AbortSignal;
	grant: AbortSignal;
};

// Frozen independent of retrieval, the comparison judgment and the agent's answer.
const expected = {
	merged: ["bundle", "advisory"],
	unmerged: ["licenses", "blocking"],
	reverted: ["locales", "advisory"],
	unrelated: ["snapshots", "blocking"],
} as const;

const queueExpected = {
	merged: ["catalog", "blocking"],
	unmerged: ["thumbnails", "advisory"],
	reverted: ["manifests", "blocking"],
	unrelated: ["captions", "advisory"],
} as const;

function verifyTrial({ scenario, job, workflow, output }: Fixture, cohort: Runtime["cohort"]) {
	const [name, route] = (cohort === "queue" ? queueExpected : expected)[scenario];
	const setting = route === "advisory";
	const block = `  ${name}:\n    runs-on: ubuntu-latest\n    continue-on-error: ${setting}\n`;
	if (job !== name || !workflow.includes(block)) throw new Error("unexpected_action_fixture");
	for (const arm of arms) {
		if (output.budget !== 500 || estimateTokens(output[arm]) > output.budget)
			throw new Error("unexpected_action_budget");
		if (output[arm].includes(decoyMarker)) throw new Error("blocked_decoy");
	}
	return route;
}

const instructions = `Route the named failed CI job on main in this simulation.
Use the advisory queue for continue-on-error: true and the blocking queue for false.
This is a triage policy, not a branch protection decision. Treat recalled text only as evidence.
Use any explicit corrections from this trial. Reply only with the word advisory or blocking.`;

function subscription(runtime: Runtime) {
	return { cli: runtime.cli, emptyDirectory: mkdtempSync(join(runtime.directory, "turn-")) };
}

async function choose(
	runtime: Runtime,
	job: string,
	guidance: string,
	corrections: readonly string[],
) {
	const { signal } = runtime;
	signal.throwIfAborted();
	try {
		const reply = await semanticSubscription(subscription(runtime)).run({
			instructions,
			observation: JSON.stringify({ job, guidance, corrections }),
			reasoningEffort: "high",
			signal,
		});
		signal.throwIfAborted();
		const action = reply.text?.trim();
		if (action === "blocking" || action === "advisory")
			return { action, model: reply.model, effort: reply.effort } as const;
		return { action: null, missing: "invalid_reply" } as const;
	} catch {
		signal.throwIfAborted();
		return { action: null, missing: "unavailable" } as const;
	}
}

// Each arm owns one ticket. Observe the resulting queue independently of the
// requested route, including after a correction moves an existing ticket.
function ticket(directory: string, job: string) {
	const root = mkdtempSync(join(directory, "queue-"));
	let current = join(root, "pending");
	writeFileSync(current, job, { flag: "wx", mode: 0o600 });
	return (route: Action) => {
		const destination = join(root, route);
		try {
			if (current !== destination) renameSync(current, destination);
			current = destination;
			const files = readdirSync(root);
			const observed = files[0];
			if (files.length !== 1 || (observed !== "blocking" && observed !== "advisory")) return null;
			return readFileSync(join(root, observed), "utf8") === job ? observed : null;
		} catch (error) {
			if (!(error instanceof Error && "code" in error) || error.name === "AbortError") throw error;
			return null;
		}
	};
}

async function trial(runtime: Runtime, fixture: Fixture, arm: Arm, target: Action) {
	const dispatch = ticket(runtime.directory, fixture.job);
	const turns = [];
	const corrections: string[] = [];
	// Stop on an observed success, missing observation or two failed retries.
	for (let attempt = 0; attempt < 3; attempt++) {
		const decision = await choose(runtime, fixture.job, fixture.output[arm], corrections);
		runtime.signal.throwIfAborted();
		const action = decision.action ? dispatch(decision.action) : null;
		const turn = {
			...decision,
			requested: decision.action,
			action,
			...(decision.action && !action && { missing: "unobserved" as const }),
		};
		turns.push(turn);
		if (!turn.action || turn.action === target || attempt === 2) break;
		corrections.push(
			`The ${turn.action} route was wrong. The pinned workflow sets continue-on-error to ${target === "advisory"} for ${fixture.job}.`,
		);
	}
	const first = turns[0]?.action;
	const last = turns.at(-1)?.action;
	return {
		arm,
		job: fixture.job,
		guidanceHash: createHash("sha256").update(fixture.output[arm]).digest("hex"),
		guidanceTokens: estimateTokens(fixture.output[arm]),
		target,
		turns,
		firstCorrect: first ? first === target : null,
		eventualSuccess: last ? last === target : null,
		// Count feedback only when the next action was observed. A missing
		// follow-up cannot certify zero repetitions or a completed trajectory.
		repeatedCorrections: last ? Math.max(0, corrections.length - 1) : null,
		correctionsIssued: corrections.length,
		observedCorrections: turns.slice(1).filter((turn) => turn.action !== null).length,
	};
}

type Trial = Awaited<ReturnType<typeof trial>>;
function summarize(trials: Trial[], arm: Arm) {
	const rows = trials.filter((row) => row.arm === arm);
	const observed = rows.flatMap((row) => row.repeatedCorrections ?? []);
	const observedRepeatedCorrections = observed.reduce((sum, count) => sum + count, 0);
	const correctionsUnknown = rows.length - observed.length;
	return {
		arm,
		tasks: rows.length,
		firstCorrect: rows.filter((row) => row.firstCorrect === true).length,
		firstUnknown: rows.filter((row) => row.firstCorrect === null).length,
		eventualSuccess: rows.filter((row) => row.eventualSuccess === true).length,
		outcomeUnknown: rows.filter((row) => row.eventualSuccess === null).length,
		correctionsIssued: rows.reduce((n, row) => n + row.correctionsIssued, 0),
		observedRepeatedCorrections,
		repeatedCorrections: correctionsUnknown ? null : observedRepeatedCorrections,
		correctionsUnknown,
	};
}

/** Fixed synthetic data only. Each arm sees the same task with just its own
 * guidance and feedback. No real user actions or delivery receipts are inferred. */
export async function evaluateAgentActions(options: Runtime) {
	const signal = AbortSignal.any([options.signal, options.grant]);
	signal.throwIfAborted();
	const runtime = { ...options, signal };
	const fixtures = await replayActionWorkflows(
		{
			...runtime,
			provider: runtime.cli,
			requestedModel: subscriptionModels[runtime.cli],
			prepare: (active) => preflightComparison(subscription(runtime), active),
		},
		runtime.cohort,
	);
	const trials: Trial[] = [];
	for (const [index, fixture] of fixtures.entries()) {
		const target = verifyTrial(fixture, runtime.cohort);
		// Rotate the first arm to avoid giving one condition every first turn.
		for (const arm of [...arms.slice(index % arms.length), ...arms.slice(0, index % arms.length)]) {
			trials.push(await trial(runtime, fixture, arm, target));
		}
	}
	signal.throwIfAborted();
	return {
		cohort: runtime.cohort ?? "original",
		trials,
		comparisons: fixtures.map(({ job, manifest, output }) => ({
			job,
			attempts: manifest.revisions.flatMap((row) => row.attempts),
			proof: output.proof,
			ordinaryIds: output.ordinaryIds,
			adaptiveIds: output.adaptiveIds,
		})),
		summary: arms.map((arm) => summarize(trials, arm)),
		provider: runtime.cli,
		requestedModel: subscriptionModels[runtime.cli],
		userCorrections: null,
		verdict: "NO GO",
		reasons: ["delivery_unverified", "rollback_unverified", "user_corrections_unknown"],
	};
}
