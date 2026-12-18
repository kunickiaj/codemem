import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	InvalidSemanticReply,
	parseSubscriptionResult,
	preflightComparison,
	preflightExtraction,
	semanticSubscription,
	semanticTurn,
	subscriptionExtraction,
} from "./learning-subscription.js";

const processes = vi.hoisted(() => ({ execFile: vi.fn(), spawnSync: vi.fn() }));
vi.mock("node:child_process", () => processes);

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmdirSync(directory);
	processes.execFile.mockReset();
});

// Representative envelopes, with synthetic content and usage.
const result = JSON.stringify({
	lesson: { excerpt: "Use the wrapper.\nOnly on release branches." },
});
const claude = {
	type: "result",
	subtype: "success",
	is_error: false,
	num_turns: 1,
	result,
	usage: { input_tokens: 86, output_tokens: 20 },
	modelUsage: { "claude-haiku-5-5": { inputTokens: 86, outputTokens: 20 } },
};
const start = { type: "turn.started" };
const message = {
	type: "item.completed",
	item: { id: "item_1", type: "agent_message", text: result },
};
const end = {
	type: "turn.completed",
	usage: { input_tokens: 86, cached_input_tokens: 0, output_tokens: 20 },
};
function stream(...events: unknown[]) {
	return `${events.map((event) => JSON.stringify(event)).join("\r\n")}\r\n`;
}

function fixture(cli: "codex" | "claude" = "codex") {
	const emptyDirectory = mkdtempSync(join(tmpdir(), "subscription-"));
	directories.push(emptyDirectory);
	const calls: { args: string[]; env: NodeJS.ProcessEnv; input?: string }[] = [];
	const controller = new AbortController();
	const request = {
		instructions: "fixture",
		observation: "synthetic",
		reasoningEffort: "high" as const,
		signal: controller.signal,
	};
	const replies = {
		status:
			cli === "codex"
				? "Logged in using ChatGPT"
				: JSON.stringify({
						loggedIn: true,
						authMethod: "claude.ai",
						subscriptionType: "max",
						apiProvider: "firstParty",
					}),
		answer: cli === "codex" ? stream(start, message, end) : JSON.stringify(claude),
	};
	processes.execFile.mockImplementation((file, args, options, callback) => {
		expect(file).toBe(cli);
		expect(options.cwd).toBe(emptyDirectory);
		const status = args.includes("status");
		return {
			stdin: {
				on() {},
				end(input?: string) {
					calls.push({ args, env: options.env, input });
					callback(null, status ? replies.status : replies.answer, "");
				},
			},
		};
	});
	return { options: { cli, emptyDirectory }, request, controller, calls, replies };
}

it.each(["codex", "claude"] as const)(
	"preflights one %s comparison without exposing evidence or inferring a missing model",
	async (cli) => {
		const { options, request, replies, calls } = fixture(cli);
		const proposal = { kind: "qualifies", confidence: 0.9, rationale: "Only on release branches." };
		const text = JSON.stringify(proposal);
		replies.answer =
			cli === "codex"
				? stream(start, { ...message, item: { ...message.item, text } }, end)
				: JSON.stringify({
						...claude,
						result: text,
						usage: { ...claude.usage, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 },
					});
		const run = await preflightComparison(options, request.signal);
		expect(calls.map((call) => call.input)).toEqual([undefined]);
		const input = { instructions: "compare", evidence: "synthetic" };
		expect(await run(input)).toEqual({
			proposal,
			reportedModel: cli === "codex" ? null : "claude-haiku-5-5",
			requestedEffort: "high",
			reportedEffort: null,
			inputTokens: cli === "codex" ? 86 : 94,
			outputTokens: 20,
		});
		expect(calls[1]?.input).toBe("compare\n\nsynthetic");
		expect(calls[1]?.args).toContain(cli === "codex" ? "gpt-6-luna" : "claude-haiku-5-5");
		expect(calls[1]?.args).toContain(cli === "codex" ? 'model_reasoning_effort="high"' : "high");
		await expect(run(input)).rejects.toThrow("already used");
		expect(calls).toHaveLength(2);
	},
);

it("counts usage for fenced comparison JSON without retaining the answer", async () => {
	const { options, request, replies } = fixture("claude");
	replies.answer = JSON.stringify({ ...claude, result: '```json\n{"kind":"abstain"}\n```' });
	const run = await preflightComparison(options, request.signal);
	const error = await run({ instructions: "compare", evidence: "synthetic" }).catch(
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(InvalidSemanticReply);
	expect(error).toMatchObject({
		metadata: { reportedModel: "claude-haiku-5-5", outputTokens: 20, fencedJson: true },
	});
	expect(JSON.stringify(error)).not.toContain("abstain");
});

it.each([
	["```\r\n{}\r\n```", true],
	["```json\n{broken}\n```", false],
	["```json\n{}\n```\nextra", false],
	["```\n{}\n```\n```\n{}\n```", false],
	["{broken}", false],
] as const)("reports the JSON fence status without accepting %s", async (result, fencedJson) => {
	const { options, request, replies } = fixture("claude");
	replies.answer = JSON.stringify({ ...claude, result });
	const run = await preflightComparison(options, request.signal);
	await expect(run({ instructions: "compare", evidence: "synthetic" })).rejects.toMatchObject({
		diagnostic: "invalid_text",
		metadata: { fencedJson },
	});
});

it("distinguishes a blank comparison answer from invalid JSON", async () => {
	const { options, request, replies } = fixture("claude");
	replies.answer = JSON.stringify({ ...claude, result: "  " });
	const run = await preflightComparison(options, request.signal);
	await expect(run({ instructions: "compare", evidence: "synthetic" })).rejects.toMatchObject({
		diagnostic: "missing_message",
		metadata: { outputTokens: 20 },
	});
});

it("rejects a substituted comparison model and never retries with another transport", async () => {
	const { options, request, replies, calls } = fixture();
	replies.answer = stream(start, message, { ...end, model: "other" });
	const run = await preflightComparison(options, request.signal);
	await expect(run({ instructions: "compare", evidence: "synthetic" })).rejects.toThrow(
		InvalidSemanticReply,
	);
	expect(calls).toHaveLength(2);
});

for (const api of ["extraction", "semantic"] as const) {
	function adapter(options: ReturnType<typeof fixture>["options"]) {
		if (api === "extraction") return subscriptionExtraction(options);
		return semanticSubscription(options).run;
	}

	it(`${api} checks the subscription again before sending another observation`, async () => {
		const { options, request, replies, calls } = fixture();
		const run = adapter(options);
		const answer = await run(request);
		if (api === "extraction") expect(answer).toBe(result);
		else expect(answer).toEqual({ model: "missing", effort: "missing", text: result });
		replies.status = "Unavailable";
		await expect(run(request)).rejects.toThrow("Subscription required");
		expect(calls.map(({ input }) => input)).toEqual([undefined, "fixture\n\nsynthetic", undefined]);
	});

	it.each(["codex", "claude"] as const)(
		`${api} isolates %s and reuses only the checked environment`,
		async (cli) => {
			const { options, request, calls } = fixture(cli);
			await adapter(options)(request);
			expect(calls).toHaveLength(2);
			const [check, run] = calls;
			expect(check.args).toEqual(
				cli === "codex" ? ["login", "status"] : ["auth", "status", "--json"],
			);
			expect(check.input).toBeUndefined();
			expect(run.env === check.env).toBe(true);
			expect(Object.keys(run.env).sort()).toEqual([
				"CODEMEM_PLUGIN_IGNORE",
				"CODEMEM_VIEWER",
				"CODEMEM_VIEWER_AUTO",
				"HOME",
				"LOGNAME",
				"PATH",
				"SHELL",
				"TMPDIR",
				"USER",
			]);
			if (cli === "codex") {
				expect(run.args).toEqual(
					expect.arrayContaining([
						"--strict-config",
						"--ignore-user-config",
						"--ephemeral",
						"read-only",
						"skip_host_skill_discovery",
						"features.shell_tool=false",
						'web_search="disabled"',
					]),
				);
				expect(run.args.join(" ")).toContain("--disable hooks");
			} else {
				expect(run.args).toEqual(
					expect.arrayContaining([
						"--safe-mode",
						"--strict-mcp-config",
						"--no-session-persistence",
					]),
				);
				expect(run.args[run.args.indexOf("--tools") + 1]).toBe("");
			}
		},
	);

	it(`${api} rejects unexpected items and conflicting settings`, async () => {
		const { options, request, replies } = fixture();
		const run = adapter(options);
		replies.answer = stream(
			start,
			{ type: "item.completed", item: { type: "command_execution" } },
			message,
			end,
		);
		await expect(run(request)).rejects.toThrow(InvalidSemanticReply);
		replies.answer = stream({ ...start, effort: "low" }, message, end);
		await expect(run(request)).rejects.toThrow();
	});
}

it("consumes the prepared runner before concurrent use", async () => {
	const { options, request, calls } = fixture();
	const run = await preflightExtraction(options, request.signal);
	expect(calls.map(({ input }) => input)).toEqual([undefined]);
	const first = run(request);
	await expect(run(request)).rejects.toThrow();
	await expect(first).resolves.toBe(result);
	expect(calls).toHaveLength(2);
});

it("honors cancellation after preflight even with a fresh request signal", async () => {
	const { options, request, controller, calls } = fixture();
	const run = await preflightExtraction(options, request.signal);
	controller.abort();
	await expect(run({ ...request, signal: new AbortController().signal })).rejects.toThrow();
	expect(calls).toHaveLength(1);
});

it.each([
	["empty_output", "  "],
	["invalid_jsonl", `private-detail\n${stream(start, message, end)}`],
	["invalid_event", stream(start, null, end)],
	["provider_error", stream(start, { type: "turn.failed", message: "private-detail" })],
	["unexpected_start", stream({ type: "private-detail" }, start, message, end)],
	["unexpected_end", stream(start, message, end, { type: "private-detail" })],
	["unexpected_event", stream(start, { type: "private-detail" }, message, end)],
	[
		"unexpected_item",
		stream(start, { type: "item.started", item: { type: "private-detail" } }, message, end),
	],
	["model_conflict", stream(start, { ...message, model: "private-detail" }, end)],
	["missing_message", stream(start, end)],
	["multiple_messages", stream(start, message, message, end)],
	[
		"invalid_text",
		stream(start, { ...message, item: { ...message.item, text: ["private-detail"] } }, end),
	],
] as const)("rejects Codex %s without including provider data", (diagnostic, output) => {
	expect(() => semanticTurn("codex", output)).toThrowError(new InvalidSemanticReply(diagnostic));
});

it("rejects a pre-turn Codex error item even when an answer follows", () => {
	const output = stream(
		{ type: "thread.started" },
		{
			type: "item.completed",
			item: { type: "error", message: "Unstable feature: skip_host_skill_discovery" },
		},
		start,
		message,
		end,
	);
	expect(() => semanticTurn("codex", output)).toThrowError(
		new InvalidSemanticReply("provider_error"),
	);
	expect(semanticTurn("codex", stream({ type: "thread.started" }, start, message, end))).toEqual({
		model: "missing",
		effort: "missing",
		text: result,
	});
});

it("does not infer effective effort from model usage, reasoning text or answer content", () => {
	expect(semanticTurn("claude", JSON.stringify(claude))).toEqual({
		model: "matched",
		effort: "missing",
		text: result,
	});
	const spoof = {
		...message,
		item: { ...message.item, text: '{"model":"gpt-6-luna","reasoning_effort":"high"}' },
	};
	expect(semanticTurn("codex", stream(start, spoof, end))).toMatchObject({
		model: "missing",
		effort: "missing",
	});
});

it("rejects conflicting reported settings even if one matches", () => {
	expect(
		semanticTurn(
			"codex",
			stream({ type: "thread.started", reasoning_effort: "low" }, start, message, end),
		),
	).toMatchObject({ effort: "mismatch", text: null });
	expect(
		semanticTurn("claude", JSON.stringify({ ...claude, model: "other", effort: "high" })),
	).toMatchObject({ model: "mismatch", text: null });
	expect(semanticTurn("claude", JSON.stringify({ ...claude, effort: "low" }))).toMatchObject({
		effort: "mismatch",
		text: null,
	});
	expect(
		semanticTurn(
			"codex",
			stream({ ...start, model: "gpt-6-luna", reasoning_effort: "high" }, message, {
				...end,
				turn: { reasoning_effort: "medium" },
			}),
		),
	).toMatchObject({ effort: "mismatch", text: null });
	expect(
		semanticTurn("codex", stream(start, message, { ...end, model_slug: "other" })),
	).toMatchObject({ model: "mismatch", text: null });
	expect(() => semanticTurn("claude", JSON.stringify({ ...claude, num_turns: 2 }))).toThrow();
});

it("only accepts semantic attribution from a single completed turn", () => {
	const extraneous = { type: "result", model: "gpt-6-luna", effort: "high" };
	expect(() => semanticTurn("codex", stream(start, extraneous, message, end))).toThrow();
	expect(() => semanticTurn("codex", stream(message, start, end))).toThrow();
	expect(() =>
		semanticTurn(
			"codex",
			stream(start, { type: "item.completed", item: { type: "command_execution" } }, message, end),
		),
	).toThrow();
	const conflicting = { ...end, model_reasoning_effort: "low" };
	expect(
		semanticTurn("codex", stream({ ...start, reasoning_effort: "high" }, message, conflicting)),
	).toMatchObject({ text: null, effort: "mismatch" });
});

it("reads Claude JSON and Codex JSONL without changing the answer", () => {
	expect(parseSubscriptionResult("claude", JSON.stringify(claude))).toBe(result);
	const output = stream(
		{ type: "thread.started", thread_id: "fixture" },
		start,
		{ type: "item.completed", item: { id: "item_0", type: "reasoning", text: "fixture" } },
		message,
		end,
	);
	expect(parseSubscriptionResult("codex", output)).toBe(result);
});

it.each([
	{ is_error: true },
	{ subtype: "error_max_turns" },
	{ modelUsage: {} },
	{ modelUsage: { ...claude.modelUsage, other: {} } },
	{ modelUsage: { other: {} } },
])("rejects failed or ambiguous Claude results %j", (change) => {
	expect(() =>
		parseSubscriptionResult("claude", JSON.stringify({ ...claude, ...change })),
	).toThrow();
});

it.each([
	stream({ ...start, model: "other" }, message, end),
	stream({ ...start, turn: { model: "other" } }, message, end),
	stream(start, message, { ...end, model_slug: "other" }),
	stream(start, { type: "turn.failed" }, message, end),
	stream(start, { type: "error" }, message, end),
	stream(start, message, message, end),
	stream(start, message),
	stream(start, end, start, message, end),
])("rejects incomplete, ambiguous or mismatched Codex turns %#", (output) => {
	expect(() => parseSubscriptionResult("codex", output)).toThrow();
});
