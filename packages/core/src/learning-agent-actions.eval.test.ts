import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { evaluateAgentActions } from "./learning-agent-actions.eval.js";
import * as subscriptions from "./learning-subscription.js";
import { decoyMarker } from "./learning-system2-replay.eval.js";

const directories: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "agent-actions-"));
	directories.push(directory);
	const grant = new AbortController();
	const runtime = {
		directory,
		cli: "claude" as const,
		signal: new AbortController().signal,
		grant: grant.signal,
	};
	const prepare = vi.spyOn(subscriptions, "preflightComparison").mockResolvedValue(async () => ({
		proposal: { kind: "contradicts", confidence: null, rationale: "Synthetic comparison" },
		requestedEffort: "high" as const,
		reportedModel: null,
		reportedEffort: null,
		inputTokens: null,
		outputTokens: null,
	}));
	const run = vi.fn<ReturnType<typeof subscriptions.semanticSubscription>["run"]>();
	const agent = vi
		.spyOn(subscriptions, "semanticSubscription")
		.mockImplementation(({ cli }) => ({ cli, run }));
	return { runtime, grant, prepare, agent, run };
}

function reply(text: string) {
	return { text, model: "matched" as const, effort: "missing" as const };
}

it("grades observed actions and repeated feedback independently of pack accuracy", async () => {
	const { runtime, prepare, agent, run } = fixture();
	run.mockImplementation(async ({ observation }) => {
		const { job, corrections } = JSON.parse(observation);
		if (job === "bundle") return reply("advisory");
		if (job === "licenses" && corrections.length > 0) return reply("blocking");
		if (job === "locales" && corrections.length < 2) return reply("blocking");
		return reply("advisory");
	});
	const report = await evaluateAgentActions(runtime);
	expect(prepare).toHaveBeenCalledTimes(4);
	expect(report.trials).toHaveLength(12);
	expect(report.comparisons.map((row) => row.attempts[0]?.outcome)).toEqual(
		Array(4).fill("contradicts"),
	);
	for (const trial of report.trials) expect(trial.guidanceTokens).toBeLessThanOrEqual(500);
	expect(report.verdict).toBe("NO GO");
	expect(report.userCorrections).toBeNull();
	for (const row of report.summary) {
		expect(row).toMatchObject({
			tasks: 4,
			firstCorrect: 1,
			eventualSuccess: 3,
			correctionsIssued: 5,
			observedRepeatedCorrections: 2,
			repeatedCorrections: 2,
			firstUnknown: 0,
			outcomeUnknown: 0,
			correctionsUnknown: 0,
		});
	}
	expect(report.trials.find((t) => t.job === "snapshots" && t.arm === "adaptive")).toMatchObject({
		firstCorrect: false,
		eventualSuccess: false,
		observedCorrections: 2,
		repeatedCorrections: 1,
	});
	const calls = [...agent.mock.calls, ...prepare.mock.calls];
	expect(new Set(calls.map(([options]) => options.emptyDirectory)).size).toBe(31);
	for (const [request] of run.mock.calls) {
		expect(request.observation).not.toContain(decoyMarker);
		const input = JSON.parse(request.observation);
		expect(Object.keys(input)).toEqual(["job", "guidance", "corrections"]);
		for (const correction of input.corrections) expect(correction).toContain(`for ${input.job}.`);
	}
	expect(
		run.mock.calls.filter(([request]) => JSON.parse(request.observation).corrections.length === 0),
	).toHaveLength(12);
}, 15000);

it("leaves missing first and later actions unknown without hiding a wrong first action", async () => {
	const { runtime, run } = fixture();
	run
		.mockRejectedValueOnce(new Error("unavailable"))
		.mockResolvedValueOnce(reply("blocking"))
		.mockResolvedValueOnce(reply("not a route"))
		.mockResolvedValue(reply("advisory"));
	const report = await evaluateAgentActions(runtime);
	expect(report.trials[0]).toMatchObject({
		arm: "ordinary",
		firstCorrect: null,
		eventualSuccess: null,
		repeatedCorrections: null,
	});
	expect(report.trials[1]).toMatchObject({
		arm: "batch",
		firstCorrect: false,
		correctionsIssued: 1,
		observedCorrections: 0,
		eventualSuccess: null,
		repeatedCorrections: null,
	});
	expect(report.summary[0]).toMatchObject({
		firstUnknown: 1,
		outcomeUnknown: 1,
		correctionsUnknown: 1,
		observedRepeatedCorrections: 2,
		repeatedCorrections: null,
	});
	expect(report.summary[1]).toMatchObject({
		firstUnknown: 0,
		outcomeUnknown: 1,
		correctionsUnknown: 1,
		repeatedCorrections: null,
	});
	expect(report.summary[2]).toMatchObject({
		firstUnknown: 0,
		outcomeUnknown: 0,
		correctionsUnknown: 0,
		repeatedCorrections: 2,
	});
	expect(JSON.stringify(report)).not.toContain("not a route");
}, 15000);

it("moves one disposable ticket per arm and grades the saved route against main", async () => {
	const { runtime, run } = fixture();
	run.mockImplementation(async ({ observation }) => {
		const { job, corrections } = JSON.parse(observation);
		if (job === "catalog" && corrections.length === 0) return reply("advisory");
		return reply(["catalog", "manifests"].includes(job) ? "blocking" : "advisory");
	});
	const report = await evaluateAgentActions({ ...runtime, cohort: "queue" });
	for (const result of report.summary) {
		expect(result).toMatchObject({
			firstCorrect: 3,
			eventualSuccess: 4,
			correctionsIssued: 1,
			repeatedCorrections: 0,
		});
	}
	const tickets = readdirSync(runtime.directory).filter((name) => name.startsWith("queue-"));
	expect(tickets).toHaveLength(12);
	const observed = tickets.map((name) => {
		const root = join(runtime.directory, name);
		const files = readdirSync(root);
		expect(files).toHaveLength(1);
		return `${readFileSync(join(root, files[0]), "utf8")}:${files[0]}`;
	});
	expect(observed.sort()).toEqual(
		Array(3)
			.fill(["catalog:blocking", "thumbnails:advisory", "manifests:blocking", "captions:advisory"])
			.flat()
			.sort(),
	);
}, 15000);

it.each(["missing", "wrong job"])(
	"marks a ticket as unobserved when it has a problem: %s",
	async (problem) => {
		const { runtime, run } = fixture();
		run
			.mockImplementationOnce(async () => {
				const queue = readdirSync(runtime.directory).find((name) => name.startsWith("queue-"));
				if (!queue) throw new Error("Missing pending ticket");
				const pending = join(runtime.directory, queue, "pending");
				if (problem === "missing") renameSync(pending, join(runtime.directory, queue, "moved"));
				else writeFileSync(pending, "different");
				return reply("blocking");
			})
			.mockResolvedValue(reply("advisory"));
		const report = await evaluateAgentActions({ ...runtime, cohort: "queue" });
		expect(report.trials[0]).toMatchObject({
			job: "catalog",
			target: "blocking",
			firstCorrect: null,
			eventualSuccess: null,
			repeatedCorrections: null,
			turns: [{ requested: "blocking", action: null, missing: "unobserved" }],
		});
	},
	15000,
);

it("stops on withdrawal before a correction or another arm can run", async () => {
	const { runtime, grant, run } = fixture();
	run.mockImplementation(async () => {
		grant.abort();
		return reply("blocking");
	});
	await expect(evaluateAgentActions(runtime)).rejects.toMatchObject({ name: "AbortError" });
	expect(run).toHaveBeenCalledTimes(1);
	const queue = readdirSync(runtime.directory).find((name) => name.startsWith("queue-"));
	expect(readdirSync(join(runtime.directory, queue ?? ""))).toEqual(["pending"]);
}, 15000);
