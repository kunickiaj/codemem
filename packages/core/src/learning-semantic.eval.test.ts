import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	learningConfirmationAdapter,
	previewLearningConfirmation,
	recordLearningConfirmation,
} from "./learning-confirmation.js";
import type { LearningConfirmationInput } from "./learning-confirmation-store.js";
import { beginLearningDelivery } from "./learning-delivery.js";
import { openLearningPilotStore } from "./learning-pilot-store.js";
import {
	evaluateSemanticReconciliation,
	frozenSemanticRequests,
	heldOutSemanticHash,
	originalSemanticFixtureHash,
	type SemanticSet,
	semanticFixtureHash,
} from "./learning-semantic.eval.js";
import { semanticInstructions } from "./learning-semantic-provider.js";
import { runLearningShadowBatch } from "./learning-shadow-worker.js";
import { semanticTurn } from "./learning-subscription.js";
import { previewModelReconciliation } from "./learning-synthesis.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import type { MemoryStore } from "./store.js";

const REPO = "fixture/semantic";
const CLOCK = "2026-06-01T00:00:00.000Z";
let current: MemoryStore | undefined;
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(CLOCK));
});
afterEach(() => {
	vi.useRealTimers();
	current?.close();
	current = undefined;
});

function confirm(store: MemoryStore, text: string, branch: string | null) {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, metadata_json) VALUES (?,?)")
		.run(CLOCK, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: REPO }));
	const id = store.remember(
		Number(session.lastInsertRowid),
		"decision",
		`Fixture ${session.lastInsertRowid}`,
		`${text} Fixture note.`,
		0.8,
		[],
		{ actor_id: store.actorId, visibility: "private" },
		{ replicate: false },
	);
	const item = store.get(id);
	if (!item?.import_key) throw new Error("Missing source");
	const input: LearningConfirmationInput = {
		repositoryIdentity: REPO,
		memoryId: id,
		memoryRev: item.rev,
		field: "body_text",
		start: 0,
		end: text.length,
		expectedExcerpt: text,
		kind: "explicit_request",
		applicability: {
			version: 1,
			projectKey: REPO,
			taskKey: "fixture-task",
			branch,
			tool: null,
			toolVersion: null,
			environment: null,
			validFrom: CLOCK,
			validUntil: null,
		},
		requestKey: `request-${id}`,
	};
	recordLearningConfirmation(store, input, previewLearningConfirmation(store, input));
}

async function passage(store: MemoryStore, text: string, branch: string | null) {
	confirm(store, text, branch);
	const batch = await runLearningShadowBatch(store, {
		enabled: true,
		repositoryIdentity: REPO,
		confirmedReceiptsOnly: true,
		confirmedExtraction: () => "record",
		...learningConfirmationAdapter(store, REPO).worker,
	});
	expect(batch.coverage.recorded).toBe(1);
	const revision = store.db
		.prepare(
			"SELECT display_revision FROM project_learning_review_proposals ORDER BY rowid DESC LIMIT 1",
		)
		.pluck()
		.get();
	if (typeof revision !== "string") throw new Error("Missing display");
	return revision;
}

async function prepareSemanticPair(first: string, second: string, branch: string | null) {
	current?.close();
	const store = openLearningPilotStore();
	current = store;
	const delivery = beginLearningDelivery(store);
	const previous = delivery.preferences({ kind: "preferences" })?.adaptive;
	if (!previous) throw new Error("Missing preferences");
	delivery.preferences({ kind: "setAdaptive", binding: previous.binding, enabled: true });
	const a = await passage(store, first, null);
	const b = await passage(store, second, branch);
	return { store, repository: REPO, displays: [a, b] as const };
}

function excerpts({ observation }: { observation: string }) {
	const pair = JSON.parse(observation) as { index: number; excerpt: string }[];
	for (const item of pair) expect(Object.keys(item)).toEqual(["index", "excerpt"]);
	return pair;
}

it("pins instructions, effort, ordered evidence, scopes and labels for disjoint sets", () => {
	expect(originalSemanticFixtureHash).toBe(
		"aedd8d29cae11863f9ffd672366b71b3978ed78a32635c11c0531f0138b4715f",
	);
	expect(semanticFixtureHash).toBe(
		"37c2060cd4f0783b0cfe3a5c9c5f66f94d2e60cc41f79138ce45796eb5272ac2",
	);
	expect(heldOutSemanticHash).toBe(
		"849e8995cdea0419e15d4cef28fd4bde159746b42f567ee1771ee7909069b4aa",
	);
	const seen = new Set<string>();
	for (const set of ["regression", "held-out"] as const) {
		const requests = frozenSemanticRequests(set);
		expect(requests).toHaveLength(16);
		for (const request of requests) {
			expect(request.instructions).toBe(semanticInstructions);
			expect(request.reasoningEffort).toBe("high");
			const pair = excerpts(request);
			expect(pair.map((item) => item.index)).toEqual([0, 1]);
			for (const item of pair) seen.add(item.excerpt);
		}
	}
	expect(seen.size).toBe(64);
});

function matched(text: string) {
	return { text, model: "matched", effort: "matched" } as const;
}

function replies(set: SemanticSet, script: string) {
	return frozenSemanticRequests(set).map((request, index) => {
		const response = script[index];
		if (response === "-") return matched('{"choices":null}');
		const choices = excerpts(request).map((item) => ({
			...item,
			choice: response === "=" ? 7 : item.index,
		}));
		return matched(JSON.stringify({ choices }));
	});
}

it.each([
	["regression", 8, "=!-!!=!!!-=!-!!="],
	["held-out", 10, "-!=!!-=!=!!!-!!="],
] as const)(
	"scores %s without reading or dispatching the pre-withheld trial %i",
	async (set, position, script) => {
		const turns = replies(set, script);
		const read = vi.fn(() => turns.at(-1));
		Object.defineProperty(turns, position - 1, { get: read });
		const prepare = vi.fn(prepareSemanticPair);
		const report = await evaluateSemanticReconciliation(prepare, turns, set);
		expect(read).not.toHaveBeenCalled();
		expect(prepare).toHaveBeenCalledTimes(15);
		expect(report.fixture).toBe(set === "held-out" ? heldOutSemanticHash : semanticFixtureHash);
		expect(report.results).toHaveLength(16);
		expect(report.results[position - 1]).toEqual({
			trial: position,
			category: "abstention",
			outcome: "pre_withheld",
			withheld: "one_off",
			reported: null,
		});
		expect(report).toMatchObject({ verified: 15, preWithheld: 1, fullyAttributed: true });
		expect(report.categories.abstention).toEqual({
			trials: 3,
			hits: 3,
			failures: 0,
			preWithheld: 1,
		});
		for (const category of ["conflict", "exception", "paraphrase"] as const) {
			expect(report.categories[category]).toEqual({
				trials: 4,
				hits: 4,
				failures: 0,
				preWithheld: 0,
			});
		}
	},
);

it.each([
	["regression", 8],
	["held-out", 10],
] as const)(
	"blocks %s trial %i in the published preview before invoking a provider",
	async (set, trial) => {
		const request = frozenSemanticRequests(set)[trial - 1];
		if (!request) throw new Error("Missing pair");
		const [first, second] = excerpts(request);
		if (!first || !second) throw new Error("Incomplete pair");
		const { store, displays } = await prepareSemanticPair(first.excerpt, second.excerpt, null);
		const provider = vi.fn(async () => '{"choices":null}');
		for (const order of [displays, displays.toReversed()]) {
			expect(await previewModelReconciliation(store, REPO, order, provider)).toBeNull();
		}
		expect(provider).not.toHaveBeenCalled();
	},
);

it.each([
	[4, "stable"],
	[7, "audit"],
	[14, "fr"],
] as const)("uses the confirmed branch rather than wording for pair %i", async (trial, branch) => {
	const request = frozenSemanticRequests()[trial - 1];
	if (!request) throw new Error("Missing pair");
	const pair = excerpts(request);
	const [first, second] = pair;
	if (!first || !second) throw new Error("Incomplete pair");
	const provider = vi.fn(async () =>
		JSON.stringify({
			choices: pair.map((item) => ({ ...item, choice: item.index })),
		}),
	);
	for (const confirmed of [branch, null]) {
		const { store, displays } = await prepareSemanticPair(first.excerpt, second.excerpt, confirmed);
		const changes = store.db.prepare("SELECT total_changes()").pluck();
		const before = changes.get();
		const result = await previewModelReconciliation(store, REPO, displays.toReversed(), provider);
		expect(provider).toHaveBeenLastCalledWith({ ...request, signal: expect.any(AbortSignal) });
		expect(result?.comparisons).toMatchObject([
			{
				relation: confirmed ? "possible_exception" : "competing_guidance",
				scope: { branch: confirmed },
				primary: { excerpt: second.excerpt },
			},
		]);
		expect(changes.get()).toBe(before);
	}
});

it("separates missing metadata, rejected turns and unavailable turns", async () => {
	const turns = frozenSemanticRequests().map((_, index) => {
		if (index === 9) return null;
		const events = [
			index === 0
				? { type: "turn.started" }
				: {
						type: "turn.started",
						model: "gpt-6-luna",
						reasoning_effort: index === 2 ? "low" : "high",
					},
			{ type: "item.completed", item: { type: "agent_message", text: '{"choices":null}' } },
			{ type: "turn.completed" },
		];
		return semanticTurn("codex", events.map((event) => JSON.stringify(event)).join("\n"));
	});
	const report = await evaluateSemanticReconciliation(prepareSemanticPair, turns);
	expect(report.verified).toBe(12);
	expect(report.fullyAttributed).toBe(false);
	expect(report.results[0]).toMatchObject({
		reported: { model: "missing", effort: "missing" },
		outcome: "abstained",
	});
	expect(report.results[2]).toMatchObject({
		reported: { model: "matched", effort: "mismatch" },
		outcome: "failed",
	});
	expect(report.results[9]).toMatchObject({ reported: null, outcome: "failed" });
	expect(report.categories.abstention).toEqual({ trials: 3, hits: 1, failures: 2, preWithheld: 1 });
});

it("penalizes grouping every passage as a paraphrase", async () => {
	const report = await evaluateSemanticReconciliation(
		prepareSemanticPair,
		replies("regression", "=".repeat(16)),
	);
	expect(report.categories.paraphrase.hits).toBe(4);
	for (const key of ["conflict", "exception", "abstention"] as const) {
		expect(report.categories[key]).toMatchObject({ hits: 0, failures: 0 });
	}
	expect(report.results.filter((item) => item.outcome === "scoped_support")).toHaveLength(4);
});

it("credits only explicit abstentions, never policy withholding", async () => {
	const report = await evaluateSemanticReconciliation(
		prepareSemanticPair,
		replies("regression", "-".repeat(16)),
	);
	expect(report.categories.abstention.hits).toBe(3);
	for (const key of ["paraphrase", "conflict", "exception"] as const) {
		expect(report.categories[key]).toMatchObject({ hits: 0, failures: 0 });
	}
});

it("counts malformed and unavailable responses as failures without exposing diagnostics", async () => {
	const turns = frozenSemanticRequests().map((_, index) =>
		index % 2 ? null : matched('{"choices":null,"extra":"private diagnostic"}'),
	);
	const report = await evaluateSemanticReconciliation(prepareSemanticPair, turns);
	expect(report.verified).toBe(0);
	for (const score of Object.values(report.categories)) {
		expect(score.hits).toBe(0);
		expect(score.failures).toBe(score.trials);
	}
	expect(JSON.stringify(report)).not.toContain("private diagnostic");
});
