import { Readable } from "node:stream";
import * as p from "@clack/prompts";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logHookEvent } from "./claude-hook-plugin-log.js";

vi.mock("@clack/prompts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@clack/prompts")>();
	return { ...actual, intro: vi.fn(), outro: vi.fn(), note: vi.fn() };
});

const buildMemoryPackAsync = vi.fn();
const buildMemoryPackWithTraceAsync = vi.fn(async (...args: unknown[]) => {
	const response = await buildMemoryPackAsync(...args);
	return {
		response,
		trace: {
			version: 1,
			inputs: {
				query: String(args[0] ?? ""),
				project: null,
				working_set_files: [],
				token_budget: null,
				limit: Number(args[1] ?? 10),
			},
			mode: { selected: "default", reasons: [] },
			retrieval: { candidate_count: response.items.length, candidates: [] },
			assembly: {
				deduped_ids: [],
				collapsed_groups: [],
				compressed_clusters: [],
				trimmed_ids: [],
				trim_reasons: [],
				sections: { summary: [], timeline: [], observations: [] },
			},
			output: {
				estimated_tokens: response.metrics.pack_tokens,
				truncated: false,
				section_counts: { summary: 0, timeline: 0, observations: 0 },
				pack_text: response.pack_text,
			},
		},
	};
});
const buildMemoryPackTraceAsync = vi.fn();
const closeStore = vi.fn();
const assertStillReadable = vi.fn();
const closeStoreAsync = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
type MockLedgerOutcome =
	| { ok: true; value: { inserted: boolean } }
	| {
			ok: false;
			errorCode: "retrieval_ledger_write_failed";
			reason: "idempotency_conflict" | "storage_unavailable";
	  };
const { recordPromptPackArtifacts } = vi.hoisted(() => ({
	recordPromptPackArtifacts: vi.fn(
		(): MockLedgerOutcome => ({
			ok: true,
			value: { inserted: true },
		}),
	),
}));
const storePaths: Array<string | undefined> = [];

vi.mock("./claude-hook-plugin-log.js", () => ({ logHookEvent: vi.fn() }));

vi.mock("@codemem/core", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@codemem/core")>();
	return {
		...actual,
		// The mock store has no database to check authors in.
		inOneSnapshot: (_db: unknown, read: () => unknown) => read(),
		withAuthorChecks: (_db: unknown, _deviceId: string, items: unknown) => items,
		MemoryStore: class {
			db = { pragma: () => 0 };
			constructor(dbPath?: string) {
				storePaths.push(dbPath);
			}
			buildMemoryPackAsync = buildMemoryPackAsync;
			buildMemoryPackWithTraceAsync = buildMemoryPackWithTraceAsync;
			buildMemoryPackTraceAsync = buildMemoryPackTraceAsync;
			close = closeStore;
			closeAsync = closeStoreAsync;
			assertStillReadable = assertStillReadable;
		},
		promptPackArtifactFingerprint: () => "a".repeat(64),
		recordPromptPackArtifacts,
		resolveDbPath: (value?: string) => value,
		resolveProject: (_cwd: string, override?: string | null) =>
			override?.trim() || "default-project",
	};
});

import { registerRootCommands } from "../command-tree.js";
import { packCommand, parseInternalLedgerPayload, renderPackTrace } from "./pack.js";

beforeEach(() => vi.stubEnv("CODEMEM_PROJECT", ""));
afterEach(() => {
	buildMemoryPackAsync.mockReset();
	buildMemoryPackWithTraceAsync.mockClear();
	buildMemoryPackTraceAsync.mockReset();
	closeStore.mockReset();
	assertStillReadable.mockReset();
	closeStoreAsync.mockReset().mockResolvedValue(undefined);
	recordPromptPackArtifacts.mockReset();
	recordPromptPackArtifacts.mockReturnValue({ ok: true, value: { inserted: true } });
	storePaths.length = 0;
	process.exitCode = 0;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

async function parsePackCommand(args: string[]): Promise<void> {
	const root = new Command("codemem");
	root.enablePositionalOptions();
	root.addCommand(packCommand);
	await root.parseAsync(["pack", ...args], { from: "user" });
}

async function parseMemoryCommand(
	name: "context" | "pack",
	args: string[],
	inherited: string[] = [],
) {
	const root = registerRootCommands(new Command("codemem").enablePositionalOptions());
	await root.parseAsync(["memory", ...inherited, name, ...args], { from: "user" });
}

function packFixture(packText = "## Summary\n[101] (decision) Keep Search") {
	return {
		items: packText ? [{ id: 101, kind: "decision", title: "Keep Search", subtitle: null }] : [],
		metrics: {
			total_items: packText ? 1 : 0,
			pack_tokens: packText ? 42 : 0,
			fallback_used: false,
			sources: { fts: packText ? 1 : 0, semantic: 0, fuzzy: 0 },
		},
		pack_text: packText,
	};
}

describe("public context and compatibility pack contracts", () => {
	it.each(["body", "empty"])("prints only raw context text for %s results", async (kind) => {
		// Arrange: context output must be safe to insert directly into a prompt.
		const result = packFixture(kind === "body" ? "RAW\nPACK" : "");
		buildMemoryPackAsync.mockResolvedValue(result);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const wrappers = [
			vi.mocked(p.intro).mockClear(),
			vi.mocked(p.outro).mockClear(),
			vi.mocked(p.note).mockClear(),
			...(["info", "warn", "step", "error"] as const).map((method) =>
				vi.spyOn(p.log, method).mockImplementation(() => {}),
			),
		];
		// Act
		await parseMemoryCommand("context", ["task"]);
		// Assert
		expect(log.mock.calls).toEqual([[result.pack_text]]);
		for (const wrapper of wrappers) expect(wrapper).not.toHaveBeenCalled();
	});

	it.each(["body", "empty"])(
		"preserves exact JSON across all retrieval entrypoints for %s results",
		async (kind) => {
			// Arrange
			const result = packFixture(kind === "body" ? undefined : "");
			buildMemoryPackAsync.mockResolvedValue(result);
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			// Act
			await parsePackCommand(["task", "--json"]);
			await parseMemoryCommand("pack", ["task", "--json"]);
			await parseMemoryCommand("context", ["task", "--json"]);
			// Assert: equality rejects added envelopes, trace fields, or renamed metrics.
			expect(log.mock.calls.map(([output]) => JSON.parse(String(output)))).toEqual([
				result,
				result,
				result,
			]);
		},
	);

	it("honors database and JSON options plus the complete context request", async () => {
		// Arrange
		buildMemoryPackAsync.mockResolvedValue(packFixture());
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		// Act
		await parseMemoryCommand("context", [
			"task",
			"--project",
			"fixture",
			"--limit",
			"3",
			"--token-budget",
			"80",
			"--working-set-file",
			"src/a.ts",
			"--working-set-file",
			"src/b.ts",
			"--compact",
			"--compact-detail",
			"2",
			"--compression-mode",
			"ids",
			"--db-path",
			"fixture.sqlite",
			"--json",
		]);
		// Assert
		expect(storePaths).toEqual(["fixture.sqlite"]);
		expect(buildMemoryPackAsync).toHaveBeenCalledExactlyOnceWith(
			"task",
			3,
			80,
			{ project: "fixture", working_set_paths: ["src/a.ts", "src/b.ts"] },
			{ compact: true, compactDetailCount: 2, compressionMode: "ids" },
		);
		expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(packFixture());
	});
});

describe("context errors and trace routing", () => {
	it("keeps invalid plain context requests off stdout", async () => {
		// Arrange
		const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		const clackError = vi.spyOn(p.log, "error").mockImplementation(() => {});
		// Act
		await parseMemoryCommand("context", ["task", "--limit", "0"]);
		// Assert
		expect(stdout).not.toHaveBeenCalled();
		expect(stderr).toHaveBeenCalledExactlyOnceWith("limit must be a positive integer");
		expect(clackError).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(2);
		expect(buildMemoryPackAsync).not.toHaveBeenCalled();
	});

	it("keeps plain context trace failures off stdout", async () => {
		// Arrange
		buildMemoryPackTraceAsync.mockRejectedValue(new Error("trace failure"));
		const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		const clackError = vi.spyOn(p.log, "error").mockImplementation(() => {});
		// Act
		await parseMemoryCommand("context", ["trace", "task"]);
		// Assert
		expect(stdout).not.toHaveBeenCalled();
		expect(stderr).toHaveBeenCalledExactlyOnceWith("trace failure");
		expect(clackError).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
		expect(closeStoreAsync).toHaveBeenCalledOnce();
	});

	it.each(["context", "pack"] as const)(
		"returns structured errors and closes %s after retrieval failure",
		async (name) => {
			// Arrange
			buildMemoryPackAsync.mockRejectedValue(new Error("fixture failure"));
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			// Act
			await parseMemoryCommand(name, ["task", "--json"]);
			// Assert
			expect(log.mock.calls.map(([value]) => JSON.parse(String(value)))).toEqual([
				{ error: "pack_failed", message: "fixture failure" },
			]);
			expect(process.exitCode).toBe(1);
			expect(closeStoreAsync).toHaveBeenCalledOnce();
			expect(closeStore).not.toHaveBeenCalled();
		},
	);

	it.each([
		["--limit", "0"],
		["--compression-mode", "invalid"],
	])("rejects invalid context option %s before retrieval", async (flag, value) => {
		// Arrange
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		// Act
		await parseMemoryCommand("context", ["task", "--json", flag, value]);
		// Assert
		expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ error: "usage_error" });
		expect(process.exitCode).toBe(2);
		expect(buildMemoryPackAsync).not.toHaveBeenCalled();
	});

	it("routes context trace through parsed child options with the unchanged JSON shape", async () => {
		// Arrange
		const trace = { version: 1, inputs: { query: "task" }, output: { pack_text: "trace body" } };
		buildMemoryPackTraceAsync.mockResolvedValue(trace);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		// Act
		await parseMemoryCommand("context", [
			"trace",
			"task",
			"--json",
			"--db-path",
			"trace.sqlite",
			"--all-projects",
			"--limit",
			"2",
			"--token-budget",
			"60",
			"--working-set-file",
			"src/trace.ts",
			"--compression-mode",
			"compact",
		]);
		// Assert
		expect(buildMemoryPackTraceAsync).toHaveBeenCalledExactlyOnceWith(
			"task",
			2,
			60,
			{ working_set_paths: ["src/trace.ts"] },
			{ compressionMode: "compact" },
		);
		expect(buildMemoryPackAsync).not.toHaveBeenCalled();
		expect(log.mock.calls.map(([value]) => JSON.parse(String(value)))).toEqual([trace]);
		expect(storePaths).toEqual(["trace.sqlite"]);
		expect(closeStoreAsync).toHaveBeenCalledOnce();
	});

	it("reports context trace failures without escaping the command boundary", async () => {
		// Arrange
		buildMemoryPackTraceAsync.mockRejectedValue(new Error("trace failure"));
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		// Act
		await parseMemoryCommand("context", ["trace", "task", "--json"]);
		// Assert
		expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
			error: "pack_trace_failed",
			message: "trace failure",
		});
		expect(process.exitCode).toBe(1);
		expect(closeStoreAsync).toHaveBeenCalledOnce();
	});
});

describe("hidden pack compatibility", () => {
	it.each([
		{ route: "root", kind: "body" },
		{ route: "root", kind: "empty" },
		{ route: "memory", kind: "body" },
		{ route: "memory", kind: "empty" },
	])("keeps the $route pack human report for $kind results", async ({ route, kind }) => {
		// Arrange
		const result = packFixture(kind === "body" ? undefined : "");
		buildMemoryPackAsync.mockResolvedValue(result);
		const intro = vi.mocked(p.intro).mockClear();
		const outro = vi.mocked(p.outro).mockClear();
		const note = vi.mocked(p.note).mockClear();
		const warn = vi.spyOn(p.log, "warn").mockImplementation(() => {});
		vi.spyOn(p.log, "info").mockImplementation(() => {});
		vi.spyOn(p.log, "step").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		// Act
		if (route === "root") await parsePackCommand(["task"]);
		else await parseMemoryCommand("pack", ["task"]);
		// Assert
		expect(intro).toHaveBeenCalledWith('Memory pack for "task"');
		expect(outro).toHaveBeenCalledWith("done");
		expect(log).not.toHaveBeenCalled();
		if (kind === "body") expect(note).toHaveBeenCalledWith(result.pack_text, "Memory context");
		else {
			expect(warn).toHaveBeenCalledWith("No relevant memories found.");
			expect(note).not.toHaveBeenCalled();
		}
	});

	it.each(["valid", "malformed"])(
		"keeps hidden memory pack instrumentation for %s metadata",
		async (metadata) => {
			// Arrange
			const result = packFixture();
			buildMemoryPackAsync.mockResolvedValue(result);
			vi.spyOn(process, "stdin", "get").mockReturnValue(
				Readable.from([
					metadata === "valid"
						? JSON.stringify({
								attempt_id: "018f2db4-f9d3-7a22-8d18-000000000001",
								source: "opencode",
								source_session_id: "session-fixture",
							})
						: "not-json",
				]) as unknown as typeof process.stdin,
			);
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			// Act
			await parseMemoryCommand("pack", ["task", "--json", "--internal-ledger", "--all-projects"]);
			// Assert
			expect(buildMemoryPackWithTraceAsync).toHaveBeenCalledExactlyOnceWith(
				"task",
				10,
				undefined,
				{},
				undefined,
				metadata === "valid" ? { source: "opencode", hostSessionId: "session-fixture" } : null,
				{ usageLockWait: "short", onSources: expect.any(Function) },
			);
			expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
				...result,
				ledger_artifact_fingerprint: "a".repeat(64),
			});
			expect(recordPromptPackArtifacts).toHaveBeenCalledTimes(metadata === "valid" ? 1 : 0);
			expect(process.exitCode).toBe(0);
		},
	);
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function parseTraceCommand(args: string[]): Promise<void> {
	const trace = packCommand.commands.find((command) => command.name() === "trace");
	if (!trace) throw new Error("trace command missing");
	await trace.parseAsync(args, { from: "user" });
}

describe("pack command cleanup", () => {
	it.each([false, true])(
		"awaits semantic cleanup after pack execution (failure=%s)",
		async (failure) => {
			const cleanup = Promise.withResolvers<void>();
			closeStoreAsync.mockReturnValue(cleanup.promise);
			if (failure) {
				buildMemoryPackAsync.mockRejectedValue(new Error("pack failed"));
			} else {
				buildMemoryPackAsync.mockResolvedValue({ items: [], metrics: {}, pack_text: "" });
			}
			vi.spyOn(console, "log").mockImplementation(() => {});
			let finished = false;
			const execution = parsePackCommand(["semantic query", "--json"]).then(() => {
				finished = true;
			});
			await vi.waitFor(() => expect(closeStoreAsync).toHaveBeenCalledOnce());
			expect(finished).toBe(false);
			cleanup.resolve();
			await execution;
			expect(process.exitCode ?? 0).toBe(failure ? 1 : 0);
		},
	);
});

describe("pack command", () => {
	it("accepts only bounded allowlisted internal ledger metadata", () => {
		expect(
			parseInternalLedgerPayload(
				JSON.stringify({
					action: "delivery",
					attempt_id: "018f2db4-f9d3-7a22-8d18-000000000001",
					delivery_status: "handed_off",
				}),
			),
		).toMatchObject({ action: "delivery", delivery_status: "handed_off" });
		expect(() =>
			parseInternalLedgerPayload(JSON.stringify({ attempt_id: "safe", raw_prompt: "secret" })),
		).toThrow("rejects sensitive field");
		expect(() =>
			parseInternalLedgerPayload(
				JSON.stringify({ attempt_id: "safe", source_session_id: "/private/tmp/session.json" }),
			),
		).toThrow("rejects absolute paths");
		expect(() =>
			parseInternalLedgerPayload(
				JSON.stringify({ attempt_id: "safe", source_session_id: "C:\\private\\session.json" }),
			),
		).toThrow("rejects absolute paths");
		expect(() =>
			parseInternalLedgerPayload(
				JSON.stringify({ attempt_id: "safe", request_id: "x".repeat(17 * 1024) }),
			),
		).toThrow("exceeds 16384 bytes");
		expect(() =>
			parseInternalLedgerPayload(JSON.stringify({ action: "unknown", attempt_id: "safe" })),
		).toThrow("action is invalid");
		expect(() =>
			parseInternalLedgerPayload(
				JSON.stringify({ attempt_id: "safe", delivery_status: "not_attempted" }),
			),
		).toThrow("delivery_status is invalid");
		expect(() =>
			parseInternalLedgerPayload(JSON.stringify({ attempt_id: "safe", prompt_number: -1 })),
		).toThrow("non-negative integer");
	});

	it("registers trace as a pack subcommand with shared options", () => {
		const trace = packCommand.commands.find((command) => command.name() === "trace");
		expect(trace).toBeDefined();
		expect(trace?.registeredArguments[0]?.required).toBe(true);
		expect(trace?.registeredArguments[0]?.name()).toBe("context");
		const longs = trace?.options.map((option) => option.long) ?? [];
		expect(longs).toContain("--db-path");
		expect(longs).toContain("--json");
		expect(longs).toContain("--working-set-file");
		expect(longs).toContain("--project");
		expect(longs).toContain("--all-projects");
	});

	it.each([false, true])("renders grouped human-readable trace text (hybrid=%s)", (hybrid) => {
		const rendered = renderPackTrace({
			version: 1,
			inputs: {
				query: "continue viewer health work",
				sanitized_query: "viewer health work",
				project: "codemem",
				working_set_files: ["packages/ui/src/app.ts"],
				token_budget: 1800,
				limit: 10,
			},
			mode: {
				selected: "task",
				reasons: ["query matched task hints", "working set present"],
			},
			retrieval: {
				candidate_count: 2,
				candidates: [
					{
						id: 101,
						rank: 1,
						kind: "decision",
						title: "Keep Search as the inspector entry point",
						preview: "Search is the first manual query surface.",
						scores: {
							fusion: hybrid
								? {
										fts_score: 1.2,
										fts_rank: 1,
										semantic_score: null,
										semantic_rank: null,
										fused_score: 1 / 61,
										fusion_rank: 2,
										rank_constant: 60,
										secondary_score: 0.6,
									}
								: undefined,
							base_score: 1.2,
							combined_score: 2.4,
							recency: 0.9,
							kind_bonus: 0.2,
							quality_boost: 0.1,
							role_adjustment: 0.12,
							working_set_overlap: 0.16,
							query_path_overlap: 0,
							personal_bias: 0,
							shared_trust_penalty: 0,
							recap_penalty: 0,
							tasklike_penalty: 0,
							text_overlap: 2,
							tag_overlap: 1,
						},
						reasons: ["matched query terms", "selected for summary"],
						disposition: "selected",
						section: "summary",
						artifact_class: "unknown",
						inferred_role: "durable",
						role_reason: "durable_kind",
					},
					{
						id: 102,
						rank: 2,
						kind: "feature",
						title: "Viewer Inspector follow-on",
						preview: "Manual query inspection follows the CLI trace.",
						scores: {
							base_score: 0.8,
							combined_score: 1.4,
							recency: 0.8,
							kind_bonus: 0.18,
							quality_boost: 0.08,
							role_adjustment: 0.12,
							working_set_overlap: 0,
							query_path_overlap: 0,
							personal_bias: 0,
							shared_trust_penalty: 0,
							recap_penalty: 0,
							tasklike_penalty: 0,
							text_overlap: 1,
							tag_overlap: 0,
						},
						reasons: ["not selected for final pack"],
						disposition: "dropped",
						section: null,
						artifact_class: "unknown",
						inferred_role: "general",
						role_reason: "general",
					},
				],
			},
			assembly: {
				deduped_ids: [],
				collapsed_groups: [],
				compressed_clusters: [],
				trimmed_ids: [],
				trim_reasons: [],
				sections: {
					summary: [101],
					timeline: [],
					observations: [],
				},
			},
			output: {
				estimated_tokens: 42,
				truncated: false,
				section_counts: {
					summary: 1,
					timeline: 0,
					observations: 0,
				},
				pack_text: "## Summary\n[101] (decision) Keep Search as the inspector entry point",
			},
		});

		expect(rendered).toContain("Pack trace");
		expect(rendered).toContain("Sanitized query: viewer health work");
		expect(rendered).toContain("Mode reasons: query matched task hints, working set present");
		expect(rendered).toContain("Selected");
		expect(rendered).toContain("Dropped");
		expect(rendered).toContain("truncated: no");
		expect(rendered).toContain("Final pack");
		expect(rendered).toContain("## Summary");
		expect(rendered).toContain("combined=2.40 base=1.20");
		if (hybrid) {
			expect(rendered).toContain("fused_score=0.016393443 fusion_rank=2");
			expect(rendered).toContain(
				"combined_score is a legacy diagnostic, not the hybrid selection key",
			);
		} else {
			expect(rendered).not.toContain("fused_score=");
			expect(rendered).not.toContain("hybrid selection key");
		}
	});

	it("supports the main pack commander path with json output", async () => {
		buildMemoryPackAsync.mockResolvedValue({
			items: [{ id: 101, kind: "decision", title: "Keep Search", subtitle: null }],
			metrics: {
				total_items: 1,
				pack_tokens: 42,
				fallback_used: false,
				sources: { fts: 1, semantic: 0, fuzzy: 0 },
			},
			pack_text: "## Summary\n[101] (decision) Keep Search",
		});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand([
			"continue viewer health work",
			"--json",
			"--project",
			"codemem",
			"--working-set-file",
			"packages/ui/src/app.ts",
			"--token-budget",
			"120",
			"--compact",
			"--compact-detail",
			"2",
		]);

		expect(buildMemoryPackAsync).toHaveBeenCalledWith(
			"continue viewer health work",
			10,
			120,
			{ project: "codemem", working_set_paths: ["packages/ui/src/app.ts"] },
			{ compact: true, compactDetailCount: 2 },
		);
		expect(buildMemoryPackWithTraceAsync).not.toHaveBeenCalled();
		const output = logSpy.mock.calls.at(-1)?.[0];
		const parsed = JSON.parse(String(output));
		expect(parsed).toMatchObject({
			pack_text: "## Summary\n[101] (decision) Keep Search",
			metrics: { total_items: 1 },
		});
		expect(parsed).not.toHaveProperty("trace");
		expect(parsed).not.toHaveProperty("attempt_id");
		expect(parsed).not.toHaveProperty("delivery_status");
	});
});

describe("pack asynchronous store shutdown", () => {
	it.each(["success", "failure"] as const)(
		"awaits store shutdown after pack %s",
		async (outcome) => {
			// Arrange: CLI error formatting must not let the command finish before store shutdown.
			vi.useFakeTimers();
			if (outcome === "failure")
				buildMemoryPackAsync.mockRejectedValueOnce(new Error("fixture pack failure"));
			else
				buildMemoryPackAsync.mockResolvedValueOnce({
					items: [],
					metrics: { total_items: 0, pack_tokens: 0 },
					pack_text: "DRAIN PACK",
				});
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			const closeEntered = deferred();
			const closeRelease = deferred();
			closeStoreAsync.mockImplementation(() => {
				closeEntered.resolve();
				return closeRelease.promise;
			});
			const finished = vi.fn();

			// Act: release the deferred resource before asserting so failures leave no pending work.
			const command = parsePackCommand(["fixture drain query", "--json"])
				.then(
					() => ({ error: null }),
					(error: unknown) => ({ error }),
				)
				.then((result) => {
					finished();
					return result;
				});
			await closeEntered.promise;
			await vi.advanceTimersByTimeAsync(0);
			const completedBeforeClose = finished.mock.calls.length;
			closeRelease.resolve();
			const result = await command;

			// Assert
			expect(completedBeforeClose).toBe(0);
			expect(result).toEqual({ error: null });
			expect(closeStoreAsync).toHaveBeenCalledTimes(1);
			expect(closeStore).not.toHaveBeenCalled();
			expect(finished).toHaveBeenCalledTimes(1);
			expect(process.exitCode).toBe(outcome === "failure" ? 1 : 0);
			const expectedOutput =
				outcome === "failure"
					? { error: "pack_failed", message: "fixture pack failure" }
					: { pack_text: "DRAIN PACK" };
			expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject(expectedOutput);
		},
	);
});

describe("automatic ledger continuity", () => {
	it("emits pack JSON but marks automatic continuity unmapped when ledger stdin is malformed", async () => {
		buildMemoryPackAsync.mockResolvedValue({
			items: [{ id: 101, kind: "decision", title: "Safe output", subtitle: null }],
			metrics: {
				total_items: 1,
				pack_tokens: 20,
				fallback_used: false,
				sources: { fts: 1, semantic: 0, fuzzy: 0 },
			},
			pack_text: "## Summary\n[101] (decision) Safe output",
		});
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			Readable.from(["not-json"]) as unknown as typeof process.stdin,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand(["safe query", "--json", "--internal-ledger", "--all-projects"]);

		expect(process.exitCode).toBe(0);
		expect(buildMemoryPackWithTraceAsync).toHaveBeenCalledTimes(1);
		expect(buildMemoryPackWithTraceAsync).toHaveBeenCalledWith(
			"safe query",
			10,
			undefined,
			{},
			undefined,
			null,
			{ usageLockWait: "short", onSources: expect.any(Function) },
		);
		expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toMatchObject({
			pack_text: "## Summary\n[101] (decision) Safe output",
			metrics: { total_items: 1 },
			ledger_artifact_fingerprint: "a".repeat(64),
		});
	});

	it("reads internal metadata before selection and passes automatic requester context", async () => {
		buildMemoryPackAsync.mockResolvedValue({
			items: [],
			metrics: {
				total_items: 0,
				pack_tokens: 0,
				fallback_used: false,
				sources: { fts: 0, semantic: 0, fuzzy: 0 },
			},
			pack_text: "",
		});
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			Readable.from([
				JSON.stringify({
					attempt_id: "018f2db4-f9d3-7a22-8d18-000000000001",
					source: "opencode",
					source_session_id: "host-session-1",
				}),
			]) as unknown as typeof process.stdin,
		);
		vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand(["safe query", "--json", "--internal-ledger", "--all-projects"]);

		expect(buildMemoryPackWithTraceAsync).toHaveBeenCalledWith(
			"safe query",
			10,
			undefined,
			{},
			undefined,
			{ source: "opencode", hostSessionId: "host-session-1" },
			{ usageLockWait: "short", onSources: expect.any(Function) },
		);
	});

	it("marks valid identity-less internal metadata as unmapped automatic context", async () => {
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			Readable.from([
				JSON.stringify({ attempt_id: "018f2db4-f9d3-7a22-8d18-000000000004" }),
			]) as unknown as typeof process.stdin,
		);
		vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand(["safe query", "--json", "--internal-ledger", "--all-projects"]);

		expect(buildMemoryPackWithTraceAsync).toHaveBeenCalledWith(
			"safe query",
			10,
			undefined,
			{},
			undefined,
			null,
			{ usageLockWait: "short", onSources: expect.any(Function) },
		);
	});
});
describe("pack command ledger delivery", () => {
	it("prints no pack when access to a memory ended while it was recorded", async () => {
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			Readable.from([
				JSON.stringify({ attempt_id: "018f2db4-f9d3-7a22-8d18-000000000005" }),
			]) as unknown as typeof process.stdin,
		);
		buildMemoryPackAsync.mockResolvedValue(packFixture());
		assertStillReadable.mockImplementation(() => {
			expect(recordPromptPackArtifacts).toHaveBeenCalledOnce();
			throw new Error("not readable");
		});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand(["safe query", "--json", "--internal-ledger", "--all-projects"]);

		expect(log.mock.calls.map(([value]) => JSON.parse(String(value)))).toEqual([
			{ error: "pack_failed", message: "not readable" },
		]);
	});

	it("waits for internal ledger persistence before emitting instrumented pack output", async () => {
		buildMemoryPackAsync.mockResolvedValue({
			items: [{ id: 101, kind: "decision", title: "Early output", subtitle: null }],
			metrics: {
				total_items: 1,
				pack_tokens: 20,
				fallback_used: false,
				sources: { fts: 1, semantic: 0, fuzzy: 0 },
			},
			pack_text: "## Summary\n[101] (decision) Early output",
		});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const stdin = new Readable({
			read() {
				expect(logSpy).not.toHaveBeenCalled();
				this.push("not-json");
				this.push(null);
			},
		});
		vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);

		await parsePackCommand(["safe query", "--json", "--internal-ledger"]);

		expect(process.exitCode).toBe(0);
		expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({
			pack_text: "## Summary\n[101] (decision) Early output",
		});
	});

	it("emits a stable ledger conflict outcome with the built pack JSON", async () => {
		buildMemoryPackAsync.mockResolvedValue({
			items: [{ id: 101, kind: "decision", title: "Conflicting output", subtitle: null }],
			metrics: {
				total_items: 1,
				pack_tokens: 20,
				fallback_used: false,
				sources: { fts: 1, semantic: 0, fuzzy: 0 },
			},
			pack_text: "## Summary\n[101] (decision) Conflicting output",
		});
		recordPromptPackArtifacts.mockReturnValue({
			ok: false,
			errorCode: "retrieval_ledger_write_failed",
			reason: "idempotency_conflict",
		});
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			Readable.from([
				JSON.stringify({
					attempt_id: "018f2db4-f9d3-7a22-8d18-000000000001",
					request_id: "stable-request",
				}),
			]) as unknown as typeof process.stdin,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand(["safe query", "--json", "--internal-ledger"]);

		expect(process.exitCode).toBe(0);
		expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toMatchObject({
			pack_text: "## Summary\n[101] (decision) Conflicting output",
			ledger_outcome: {
				ok: false,
				errorCode: "retrieval_ledger_write_failed",
				reason: "idempotency_conflict",
			},
		});
	});

	it("keeps storage-unavailable ledger failures fail-open", async () => {
		buildMemoryPackAsync.mockResolvedValue({
			items: [{ id: 101, kind: "decision", title: "Available output", subtitle: null }],
			metrics: {
				total_items: 1,
				pack_tokens: 20,
				fallback_used: false,
				sources: { fts: 1, semantic: 0, fuzzy: 0 },
			},
			pack_text: "## Summary\n[101] (decision) Available output",
		});
		recordPromptPackArtifacts.mockReturnValue({
			ok: false,
			errorCode: "retrieval_ledger_write_failed",
			reason: "storage_unavailable",
		});
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			Readable.from([
				JSON.stringify({
					attempt_id: "018f2db4-f9d3-7a22-8d18-000000000002",
					request_id: "storage-request",
				}),
			]) as unknown as typeof process.stdin,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand(["safe query", "--json", "--internal-ledger"]);

		const output = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
		expect(output.pack_text).toContain("Available output");
		expect(output).not.toHaveProperty("ledger_outcome");
		expect(process.exitCode).toBe(0);
	});
});
describe("pack command request options", () => {
	it("omits project filters for all-projects pack requests", async () => {
		buildMemoryPackAsync.mockResolvedValue({
			items: [],
			metrics: {
				total_items: 0,
				pack_tokens: 0,
				fallback_used: false,
				sources: { fts: 0, semantic: 0, fuzzy: 0 },
			},
			pack_text: "",
		});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand([
			"continue viewer health work",
			"--json",
			"--all-projects",
			"--working-set-file",
			"packages/ui/src/app.ts",
		]);

		expect(buildMemoryPackAsync).toHaveBeenCalledWith(
			"continue viewer health work",
			10,
			undefined,
			{ working_set_paths: ["packages/ui/src/app.ts"] },
			undefined,
		);
		expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toMatchObject({ items: [] });
	});

	it("passes explicit compression mode through main pack command", async () => {
		buildMemoryPackAsync.mockResolvedValue({
			items: [],
			metrics: {
				total_items: 0,
				pack_tokens: 0,
				fallback_used: false,
				sources: { fts: 0, semantic: 0, fuzzy: 0 },
			},
			pack_text: "",
		});

		await parsePackCommand(["continue viewer health work", "--compression-mode", "ids"]);

		expect(buildMemoryPackAsync).toHaveBeenCalledWith(
			"continue viewer health work",
			10,
			undefined,
			expect.any(Object),
			{ compressionMode: "ids" },
		);
	});

	it("rejects invalid compression mode", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await parsePackCommand([
			"continue viewer health work",
			"--json",
			"--compression-mode",
			"banana",
		]);

		expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toEqual({
			error: "usage_error",
			message: "compression mode must be one of: off, compact, ids",
		});
		expect(process.exitCode).toBe(2);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(buildMemoryPackAsync).not.toHaveBeenCalled();
	});

	it("emits structured json errors for pack failures", async () => {
		buildMemoryPackAsync.mockRejectedValue(new Error("pack blew up"));
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await parsePackCommand(["continue viewer health work", "--json"]);

		expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toEqual({
			error: "pack_failed",
			message: "pack blew up",
		});
		expect(process.exitCode).toBe(1);
		expect(errorSpy).not.toHaveBeenCalled();
	});
});
describe("pack command validation and trace errors", () => {
	it("emits structured usage errors for invalid main pack numeric input", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await parsePackCommand(["continue viewer health work", "--json", "--limit", "nope"]);

		expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toEqual({
			error: "usage_error",
			message: "limit must be a positive integer",
		});
		expect(process.exitCode).toBe(2);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(buildMemoryPackAsync).not.toHaveBeenCalled();
	});

	it("supports the commander command path with json output", async () => {
		buildMemoryPackTraceAsync.mockResolvedValue({
			version: 1,
			inputs: {
				query: "continue viewer health work",
				project: "codemem",
				working_set_files: [],
				token_budget: null,
				limit: 10,
			},
			mode: { selected: "task", reasons: ["query matched task hints"] },
			retrieval: { candidate_count: 0, candidates: [] },
			assembly: {
				deduped_ids: [],
				collapsed_groups: [],
				trimmed_ids: [],
				trim_reasons: [],
				sections: { summary: [], timeline: [], observations: [] },
			},
			output: {
				estimated_tokens: 0,
				truncated: false,
				section_counts: { summary: 0, timeline: 0, observations: 0 },
				pack_text: "",
			},
		});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await parseTraceCommand(["continue viewer health work", "--json"]);

		const output = logSpy.mock.calls.at(-1)?.[0];
		expect(typeof output).toBe("string");
		expect(JSON.parse(String(output))).toMatchObject({
			version: 1,
			mode: { selected: "task" },
		});
	});

	it("emits structured json errors for trace failures", async () => {
		buildMemoryPackTraceAsync.mockRejectedValue(new Error("trace blew up"));
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await parseTraceCommand(["continue viewer health work", "--json"]);

		const output = logSpy.mock.calls.at(-1)?.[0];
		expect(JSON.parse(String(output))).toEqual({
			error: "pack_trace_failed",
			message: "trace blew up",
		});
		expect(process.exitCode).toBe(1);
		expect(errorSpy).not.toHaveBeenCalled();
	});

	it("emits structured usage errors for invalid numeric json input", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await parseTraceCommand(["continue viewer health work", "--json", "--limit", "nope"]);

		const output = logSpy.mock.calls.at(-1)?.[0];
		expect(JSON.parse(String(output))).toEqual({
			error: "usage_error",
			message: "limit must be a positive integer",
		});
		expect(process.exitCode).toBe(2);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(buildMemoryPackTraceAsync).not.toHaveBeenCalled();
	});
});
describe("pack command trace dispatch", () => {
	it("dispatches the nested pack trace commander path", async () => {
		buildMemoryPackTraceAsync.mockResolvedValue({
			version: 1,
			inputs: {
				query: "continue viewer health work",
				project: null,
				working_set_files: [],
				token_budget: null,
				limit: 10,
			},
			mode: { selected: "task", reasons: ["query matched task hints"] },
			retrieval: { candidate_count: 0, candidates: [] },
			assembly: {
				deduped_ids: [],
				collapsed_groups: [],
				trimmed_ids: [],
				trim_reasons: [],
				sections: { summary: [], timeline: [], observations: [] },
			},
			output: {
				estimated_tokens: 0,
				truncated: false,
				section_counts: { summary: 0, timeline: 0, observations: 0 },
				pack_text: "",
			},
		});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand(["trace", "continue viewer health work"]);

		expect(buildMemoryPackTraceAsync).toHaveBeenCalledTimes(1);
		expect(String(logSpy.mock.calls.at(-1)?.[0] ?? "")).toContain("Pack trace");
	});

	it("routes trace flags to the trace subcommand after the positional context", async () => {
		buildMemoryPackTraceAsync.mockResolvedValue({
			version: 1,
			inputs: {
				query: "continue viewer health work",
				project: null,
				working_set_files: [],
				token_budget: null,
				limit: 10,
			},
			mode: { selected: "task", reasons: ["query matched task hints"] },
			retrieval: { candidate_count: 0, candidates: [] },
			assembly: {
				deduped_ids: [],
				collapsed_groups: [],
				trimmed_ids: [],
				trim_reasons: [],
				sections: { summary: [], timeline: [], observations: [] },
			},
			output: {
				estimated_tokens: 0,
				truncated: false,
				section_counts: { summary: 0, timeline: 0, observations: 0 },
				pack_text: "",
			},
		});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand([
			"trace",
			"continue viewer health work",
			"--json",
			"--db-path",
			"/tmp/codemem-test.sqlite",
		]);

		expect(buildMemoryPackTraceAsync).toHaveBeenCalledTimes(1);
		expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toMatchObject({ version: 1 });
		expect(storePaths.at(-1)).toBe("/tmp/codemem-test.sqlite");
	});
});

describe("pack for a named host", () => {
	it("logs a pack whose record failed, without its text or IDs", async () => {
		const attemptId = "018f2db4-f9d3-7a22-8d18-000000000008";
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			Readable.from([
				JSON.stringify({ attempt_id: attemptId, source: "pi", source_session_id: "conversation" }),
			]) as unknown as typeof process.stdin,
		);
		buildMemoryPackAsync.mockResolvedValue({ ...packFixture(), item_ids: [7] });
		recordPromptPackArtifacts.mockReturnValue({
			ok: false,
			reason: "storage_unavailable",
		} as never);
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		const log = vi.mocked(logHookEvent).mockClear();
		await parsePackCommand(["safe query", "--json", "--internal-ledger", "--all-projects"]);
		expect(output).toHaveBeenCalledTimes(1);
		expect(log.mock.calls).toEqual([
			["codemem command pack given out without a record: storage_unavailable"],
		]);
	});

	it("logs a pack that came without metadata for its record", async () => {
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			Readable.from(["not-json"]) as unknown as typeof process.stdin,
		);
		buildMemoryPackAsync.mockResolvedValue(packFixture());
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.mocked(logHookEvent).mockClear();
		await parsePackCommand(["safe query", "--json", "--internal-ledger", "--all-projects"]);
		expect(vi.mocked(logHookEvent).mock.calls).toEqual([
			["codemem command pack given out without a record: no_metadata"],
		]);
	});

	it("gives a named host other than OpenCode an ordinary pack", async () => {
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			Readable.from([
				JSON.stringify({
					attempt_id: "018f2db4-f9d3-7a22-8d18-000000000009",
					source: "pi",
					source_session_id: "conversation",
				}),
			]) as unknown as typeof process.stdin,
		);
		buildMemoryPackAsync.mockResolvedValue(packFixture());
		vi.spyOn(console, "log").mockImplementation(() => {});

		await parsePackCommand(["safe query", "--json", "--internal-ledger", "--all-projects"]);

		expect(buildMemoryPackAsync.mock.calls[0]?.[5]).toBeUndefined();
		expect((recordPromptPackArtifacts.mock.calls[0] as unknown[])[1]).toMatchObject({
			source: "pi",
			sourceSessionId: "conversation",
		});
	});
});
