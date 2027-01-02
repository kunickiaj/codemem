import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { connect, initDatabase, MemoryStore } from "@codemem/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as embeddings from "../../../core/src/embeddings.js";
import { DATABASE_BUSY_MESSAGE } from "../database-busy.js";
import {
	createExtractionDiagnosticsCommand,
	createMemoryDiagnosticsCommand,
	estimateBenchmarkAttemptCost,
	forgetMemoryCommand,
	formatBenchmarkPromptBudget,
	formatBenchmarkReasoningEffort,
	formatPromptBudget,
	formatTransmittedReasoningEffort,
	memoryCommand,
	reconcileExtractionBenchmarkStatus,
	rememberMemoryCommand,
	resolveOpenAIResponsesOverride,
	showMemoryCommand,
	summarizeBenchmarkReasoning,
	summarizeBenchmarkReasoningReport,
	summarizeExtractionBenchmarkAttempts,
	summarizeExtractionBenchmarkReporting,
} from "./memory.js";

vi.mock("../../../core/src/embeddings.js", async () => {
	const actual = await vi.importActual<typeof import("../../../core/src/embeddings.js")>(
		"../../../core/src/embeddings.js",
	);
	return {
		...actual,
		embedTexts: vi.fn(),
		getEmbeddingClient: vi.fn(),
		resolveEmbeddingModel: vi.fn(() => "test-model"),
		resolveEmbeddingClientVectorIdentityLabel: vi.fn(() => "test-model"),
		resolveEmbeddingVectorIdentityLabel: vi.fn(() => "test-model"),
	};
});

function insertCoordinatorScope(store: MemoryStore, scopeId: string): void {
	const now = "2026-01-01T00:00:00Z";
	store.db
		.prepare(
			`INSERT INTO replication_scopes(
				scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES (?, ?, 'team', 'coordinator', 1, 'active', ?, ?)`,
		)
		.run(scopeId, scopeId, now, now);
}

function insertHiddenOwnedMemory(store: MemoryStore): number {
	insertCoordinatorScope(store, "unauthorized-team");
	const sessionId = store.startSession({ cwd: process.cwd(), project: "secret-project" });
	const memoryId = store.remember(sessionId, "discovery", "Hidden owned memory", "Hidden body");
	store.db
		.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?")
		.run("unauthorized-team", memoryId);
	return memoryId;
}

async function forgetVisibleMemory(extraArgs: string[]) {
	const tmpDir = mkdtempSync(join(tmpdir(), "codemem-memory-command-forget-"));
	const dbPath = join(tmpDir, "test.sqlite");
	initDatabase(dbPath);
	const store = new MemoryStore(dbPath);
	const sessionId = store.startSession({ cwd: process.cwd(), project: "codemem" });
	const memoryId = store.remember(sessionId, "discovery", "Forgettable memory", "Body");
	await store.flushPendingVectorWrites();
	store.close();

	const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	const successSpy = vi.spyOn(p.log, "success").mockImplementation(() => {});
	try {
		await forgetMemoryCommand.parseAsync([String(memoryId), "--db-path", dbPath, ...extraArgs], {
			from: "user",
		});
		return { memoryId, printed: logSpy.mock.calls.flat(), successes: successSpy.mock.calls.flat() };
	} finally {
		logSpy.mockRestore();
		successSpy.mockRestore();
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

describe("memory show --json", () => {
	it("leaves out the name that a memory from another device only claims", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "codemem-memory-command-show-"));
		const dbPath = join(tmpDir, "test.sqlite");
		initDatabase(dbPath);
		const store = new MemoryStore(dbPath);
		const sessionId = store.startSession({ cwd: process.cwd(), project: "codemem" });
		const memoryId = store.remember(sessionId, "discovery", "Received memory", "Body");
		await store.flushPendingVectorWrites();
		store.db
			.prepare(`UPDATE memory_items SET origin_device_id = 'device-of-mia', actor_id = 'claimed-id',
				actor_display_name = 'Claimed Name', metadata_json = '{"actor_id":"claimed-id"}' WHERE id = ?`)
			.run(memoryId);
		store.close();

		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			await showMemoryCommand.parseAsync([String(memoryId), "--db-path", dbPath, "--json"], {
				from: "user",
			});
			const printed = String(log.mock.calls[0]?.[0]);
			expect(JSON.parse(printed)).toMatchObject({ author_check: "unchecked", actor_id: null });
			expect(printed).not.toMatch(/claimed/i);
		} finally {
			log.mockRestore();
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("memory command aliases", () => {
	it("keeps memory subcommands available under the memory group", () => {
		// Arrange
		const command = memoryCommand;
		// Act
		const names = command.commands.map((child) => child.name());
		// Assert
		expect(names).toEqual([
			"list",
			"search",
			"show",
			"remember",
			"forget",
			"context",
			"pack",
			"check-sources",
			"distill",
			"stats",
			"export",
			"import",
		]);
	});

	it("exports top-level compatibility aliases", () => {
		expect(showMemoryCommand.name()).toBe("show");
		expect(forgetMemoryCommand.name()).toBe("forget");
		expect(rememberMemoryCommand.name()).toBe("remember");
	});

	it("requires a task argument for context with the full retrieval flag set", () => {
		// Arrange
		const context = memoryCommand.commands.find((command) => command.name() === "context");
		// Act
		const options = context?.options.map((option) => option.long);
		// Assert
		expect(context).toBeDefined();
		expect(context?.registeredArguments[0]?.required).toBe(true);
		expect(context?.registeredArguments[0]?.name()).toBe("task");
		expect(options).toEqual(
			expect.arrayContaining([
				"--working-set-file",
				"--project",
				"--all-projects",
				"--limit",
				"--token-budget",
				"--compact",
				"--compact-detail",
				"--compression-mode",
				"--json",
				"--db-path",
			]),
		);
	});
});

describe("memory and extraction diagnostics options", () => {
	it("registers roles with shared analysis options", () => {
		const roleReport = createMemoryDiagnosticsCommand().commands.find(
			(command) => command.name() === "roles",
		);
		expect(roleReport).toBeDefined();
		const longs = roleReport?.options.map((option) => option.long) ?? [];
		expect(longs).toContain("--db");
		expect(longs).toContain("--db-path");
		expect(longs).toContain("--project");
		expect(longs).toContain("--all-projects");
		expect(longs).toContain("--probe");
		expect(longs).toContain("--scenario");
		expect(longs).toContain("--inactive");
		expect(longs).toContain("--json");
	});

	it("registers role-compare under memory with scenario options", () => {
		const roleCompare = createMemoryDiagnosticsCommand().commands.find(
			(command) => command.name() === "compare",
		);
		expect(roleCompare).toBeDefined();
		const longs = roleCompare?.options.map((option) => option.long) ?? [];
		expect(longs).toContain("--project");
		expect(longs).toContain("--all-projects");
		expect(longs).toContain("--probe");
		expect(longs).toContain("--scenario");
		expect(longs).toContain("--inactive");
		expect(longs).toContain("--json");
	});
});

describe("extraction diagnostics options", () => {
	it("registers report with session eval options", () => {
		const extractionReport = createExtractionDiagnosticsCommand().commands.find(
			(command) => command.name() === "report",
		);
		expect(extractionReport).toBeDefined();
		const longs = extractionReport?.options.map((option) => option.long) ?? [];
		expect(longs).toContain("--db");
		expect(longs).toContain("--db-path");
		expect(longs).toContain("--session-id");
		expect(longs).toContain("--batch-id");
		expect(longs).toContain("--scenario");
		expect(longs).toContain("--inactive");
		expect(longs).toContain("--json");
	});

	it("registers extraction-replay under memory with replay eval options", () => {
		const extractionReplay = createExtractionDiagnosticsCommand().commands.find(
			(command) => command.name() === "replay",
		);
		expect(extractionReplay).toBeDefined();
		const longs = extractionReplay?.options.map((option) => option.long) ?? [];
		expect(longs).toContain("--db");
		expect(longs).toContain("--db-path");
		expect(longs).toContain("--batch-id");
		expect(longs).toContain("--observer-tier-routing");
		expect(longs).toContain("--openai-responses");
		expect(longs).toContain("--reasoning-effort");
		expect(longs).toContain("--reasoning-summary");
		expect(longs).toContain("--max-output-tokens");
		expect(longs).toContain("--observer-temperature");
		expect(longs).toContain("--transcript-budget");
		expect(longs).toContain("--scenario");
		expect(longs).toContain("--json");
	});

	it("registers extraction-benchmark under memory with benchmark-runner options", () => {
		const extractionBenchmark = createExtractionDiagnosticsCommand().commands.find(
			(command) => command.name() === "benchmark",
		);
		expect(extractionBenchmark).toBeDefined();
		const longs = extractionBenchmark?.options.map((option) => option.long) ?? [];
		expect(longs).toContain("--db");
		expect(longs).toContain("--db-path");
		expect(longs).toContain("--benchmark");
		expect(longs).toContain("--observer-provider");
		expect(longs).toContain("--observer-model");
		expect(longs).toContain("--observer-tier-routing");
		expect(longs).toContain("--openai-responses");
		expect(longs).toContain("--reasoning-effort");
		expect(longs).toContain("--reasoning-summary");
		expect(longs).toContain("--max-output-tokens");
		expect(longs).toContain("--observer-temperature");
		expect(longs).toContain("--transcript-budget");
		expect(longs).toContain("--repetitions");
		expect(longs).toContain("--json");
	});

	it("registers relink-report under memory with dry-run analysis options", () => {
		const relinkReport = createMemoryDiagnosticsCommand().commands.find(
			(command) => command.name() === "relink",
		);
		expect(relinkReport).toBeDefined();
		const longs = relinkReport?.options.map((option) => option.long) ?? [];
		expect(longs).toContain("--db");
		expect(longs).toContain("--db-path");
		expect(longs).toContain("--project");
		expect(longs).toContain("--all-projects");
		expect(longs).toContain("--limit");
		expect(longs).toContain("--json");
	});

	it("registers relink-plan under memory with dry-run planning options", () => {
		const relinkPlan = createMemoryDiagnosticsCommand().commands.find(
			(command) => command.name() === "relink-plan",
		);
		expect(relinkPlan).toBeDefined();
		const longs = relinkPlan?.options.map((option) => option.long) ?? [];
		expect(longs).toContain("--db");
		expect(longs).toContain("--db-path");
		expect(longs).toContain("--project");
		expect(longs).toContain("--all-projects");
		expect(longs).toContain("--limit");
		expect(longs).toContain("--json");
	});
});

describe("replay reasoning effort labels", () => {
	it.each([
		[
			{
				reasoningEffort: "high",
				requestedReasoningEffort: "high",
				reasoningEffortFallbackReason: null,
			},
			"high",
		],
		[
			{
				reasoningEffort: null,
				requestedReasoningEffort: null,
				reasoningEffortFallbackReason: null,
			},
			"not transmitted",
		],
		[
			{
				reasoningEffort: null,
				requestedReasoningEffort: "max",
				reasoningEffortFallbackReason: "variant not listed for model",
			},
			"not transmitted (requested max; variant not listed for model)",
		],
	])("labels %j as %s", (observer, label) => {
		expect(formatTransmittedReasoningEffort(observer)).toBe(label);
	});
});

describe("benchmark reasoning effort fallbacks", () => {
	const run = (applied: string | null, fellBack: boolean) => ({
		reasoningEffort: applied,
		reasoningSummary: null,
		requestedReasoningEffort: "xhigh",
		reasoningEffortFallbackApplied: fellBack,
		reasoningEffortFallbackReason: fellBack ? "variant not listed for model" : null,
	});

	it("reports what was requested and how many runs used the service default", () => {
		const summary = summarizeBenchmarkReasoningReport([run(null, true), run(null, true)], {
			reasoningEffort: "xhigh",
			reasoningSummary: null,
		});

		expect(summary).toEqual({
			reasoningEffort: null,
			reasoningSummary: null,
			requestedReasoningEffort: "xhigh",
			reasoningEffortFallbackRuns: 2,
		});
		expect(formatBenchmarkReasoningEffort(summary)).toBe(
			"not transmitted (requested xhigh; 2 run(s) used the service default)",
		);
	});

	it("labels an applied effort without a fallback note", () => {
		const summary = summarizeBenchmarkReasoningReport([run("xhigh", false)], {
			reasoningEffort: "xhigh",
			reasoningSummary: null,
		});

		expect(formatBenchmarkReasoningEffort(summary)).toBe("xhigh");
	});
});

describe("prompt budget labels", () => {
	const budget = {
		maxChars: 12_000,
		instructionChars: 10_419,
		contentBudgetChars: 3_000,
		contentChars: 8_100,
		sentContentChars: 3_000,
		contentClipped: true,
		instructionsOverBudget: false,
		sections: null,
	};

	it("labels one call's lengths", () => {
		expect(formatPromptBudget(budget)).toBe(
			"instructions 10419, content 8100 -> 3000 (clipped) of budget 12000",
		);
		expect(formatPromptBudget({ ...budget, instructionsOverBudget: true })).toContain(
			"; instructions exceed the budget",
		);
		expect(formatPromptBudget(null)).toBe("not measured");
		expect(
			formatPromptBudget({
				...budget,
				sections: [
					{ name: "request", chars: 306, sentChars: 306 },
					{ name: "transcript", chars: 4_788, sentChars: 756 },
				],
			}),
		).toContain("; sections request 306 -> 306, transcript 4788 -> 756");
	});

	it("counts clipped runs across a benchmark", () => {
		const unclipped = {
			...budget,
			contentChars: 2_000,
			sentContentChars: 2_000,
			contentClipped: false,
		};

		expect(
			formatBenchmarkPromptBudget([
				{ promptBudget: budget },
				{ promptBudget: unclipped },
				{ promptBudget: null },
			]),
		).toBe("12000; content clipped in 1/2 run(s); instructions over budget in 0");
	});
});

describe("benchmark output for a batch its builder fitted", () => {
	it("reports the content as clipped with its length before fitting", () => {
		const fitted = {
			maxChars: 12_000,
			instructionChars: 10_419,
			contentBudgetChars: 3_000,
			contentChars: 13_358,
			sentContentChars: 3_000,
			contentClipped: true,
			instructionsOverBudget: false,
			sections: [
				{ name: "request", chars: 306, sentChars: 306 },
				{ name: "transcript", chars: 4_788, sentChars: 756 },
				{ name: "tool_events", chars: 7_308, sentChars: 1_155 },
				{ name: "summary_context", chars: 923, sentChars: 750 },
			],
		};

		expect(formatBenchmarkPromptBudget([{ promptBudget: fitted }])).toBe(
			"12000; content clipped in 1/1 run(s); instructions over budget in 0",
		);
		expect(formatPromptBudget(fitted)).toContain("content 13358 -> 3000 (clipped)");
		expect(formatPromptBudget(fitted)).toContain("tool_events 7308 -> 1155");
	});
});

describe("benchmark reasoning summaries", () => {
	it("preserves explicit null reasoning from tier-routed benchmark runs", () => {
		expect(
			summarizeBenchmarkReasoning([{ reasoningEffort: null, reasoningSummary: null }], {
				reasoningEffort: "medium",
				reasoningSummary: "auto",
			}),
		).toEqual({ reasoningEffort: null, reasoningSummary: null });
		expect(
			summarizeBenchmarkReasoning([], {
				reasoningEffort: "medium",
				reasoningSummary: "auto",
			}),
		).toEqual({ reasoningEffort: "medium", reasoningSummary: "auto" });
		expect(
			summarizeBenchmarkReasoning(
				[
					{ reasoningEffort: "low", reasoningSummary: null },
					{ reasoningEffort: "medium", reasoningSummary: null },
				],
				{ reasoningEffort: "high", reasoningSummary: "auto" },
			),
		).toEqual({ reasoningEffort: "mixed", reasoningSummary: null });
	});
});

describe("benchmark output-mode reporting", () => {
	it("prices failed attempts when model and usage are known", () => {
		const cost = estimateBenchmarkAttemptCost("gpt-5.4-mini", {
			inputTokens: 100,
			outputTokens: 20,
			totalTokens: 120,
		});

		expect(cost.unavailableReason).toBeNull();
		expect(cost.total?.totalCostUsd).toBeGreaterThan(0);
	});

	it("reports comparable transport, validity, retry, token, and quality metrics", () => {
		const report = summarizeExtractionBenchmarkReporting([
			{
				requestedOutputMode: "json_schema",
				actualOutputMode: "json_schema",
				outputValidation: "valid",
				repairAttempted: false,
				retryAttempted: true,
				observations: 2,
				telemetry: {
					totalElapsedMs: 20,
					totalUsage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
				},
				quality: {
					reviewStatus: "reviewed",
					schemaCompliance: { compliant: true, score: 1, violations: [] },
					summaryDisposition: { score: 1 },
					weightedQualityScore: 0.8,
				} as never,
			},
			{
				requestedOutputMode: "json_schema",
				actualOutputMode: "legacy_xml",
				outputValidation: "not_applicable",
				repairAttempted: true,
				retryAttempted: false,
				observations: 1,
				telemetry: {
					totalElapsedMs: 40,
					totalUsage: { inputTokens: 200, outputTokens: 60 },
				},
				quality: {
					reviewStatus: "reviewed",
					schemaCompliance: { compliant: false, score: 0, violations: ["loss"] },
					summaryDisposition: { score: 0 },
					weightedQualityScore: 0.4,
				} as never,
			},
		]);

		expect(report.requestedOutputModes).toEqual({ json_schema: 2 });
		expect(report.actualOutputModes).toEqual({ json_schema: 1, legacy_xml: 1 });
		expect(report.overall).toEqual(
			expect.objectContaining({
				validOutputRate: 0.5,
				repairRate: 0.5,
				retryRate: 0.5,
				meanLatencyMs: 30,
				inputTokens: 300,
				outputTokens: 90,
				retainedObservations: 3,
			}),
		);
		expect(report.overall.summaryDispositionMatchRate).toBe(0.5);
		expect(report.overall.contractIntegrityRate).toBe(0.5);
		expect(report.overall.meanSemanticQuality).toBe(0.5);
		expect(report.byActualOutputMode.json_schema?.meanSemanticQuality).toBe(1);
		expect(report.byActualOutputMode.legacy_xml?.repairRate).toBe(1);
	});

	it("includes failed attempts in stability denominators", () => {
		const report = summarizeExtractionBenchmarkAttempts(
			[
				{
					iteration: 2,
					batchId: 1,
					purpose: "shape_quality",
					status: "pass",
					expectedTier: "rich",
					tier: "rich",
				},
				{
					iteration: 1,
					batchId: 1,
					purpose: "shape_quality",
					status: "output_failure",
					expectedTier: "rich",
					tier: "simple",
				},
				{
					iteration: 1,
					batchId: 2,
					purpose: "replay_robustness",
					status: "output_failure",
					expectedTier: null,
					tier: null,
				},
			],
			[
				{ batchId: 1, purpose: "shape_quality" },
				{ batchId: 2, purpose: "replay_robustness" },
			],
		);

		expect(report).toEqual(
			expect.objectContaining({
				total: 3,
				shapeQualityTotal: 2,
				shapeQualityPasses: 1,
				shapeQualityFails: 1,
				robustnessNoOutput: 1,
				expectedTierTotal: 2,
				expectedTierMatches: 1,
			}),
		);
		expect(report.perBatchStability[0]).toEqual(
			expect.objectContaining({
				total: 2,
				passes: 1,
				passRate: 0.5,
				statuses: ["output_failure", "pass"],
			}),
		);
	});

	it("uses canonical semantic weights for redundancy and segmentation", () => {
		const report = summarizeExtractionBenchmarkReporting([
			{
				requestedOutputMode: "json_schema",
				actualOutputMode: "json_schema",
				outputValidation: "valid",
				repairAttempted: false,
				retryAttempted: false,
				observations: 1,
				telemetry: { totalElapsedMs: null, totalUsage: null },
				quality: {
					reviewStatus: "reviewed",
					summaryDisposition: { score: 0 },
					requiredRecall: { score: 0 },
					optionalRecall: { score: 0 },
					worthinessPrecision: { score: 0 },
					summaryBreadth: { score: 0 },
					observationSignals: { redundancyAvoidance: 1, segmentation: 1 },
					schemaCompliance: { compliant: true, score: 1, violations: [] },
					weightedQualityScore: 0,
				} as never,
			},
		]);

		expect(report.overall.meanSemanticQuality).toBeCloseTo(0.2);
	});

	it("excludes unreviewed runs from semantic quality", () => {
		const report = summarizeExtractionBenchmarkReporting([
			{
				requestedOutputMode: "json_schema",
				actualOutputMode: "json_schema",
				outputValidation: "valid",
				repairAttempted: false,
				retryAttempted: false,
				observations: 1,
				telemetry: { totalElapsedMs: null, totalUsage: null },
				quality: {
					reviewStatus: "unreviewed",
					summaryDisposition: { score: 1 },
					observationSignals: { redundancyAvoidance: 1, segmentation: 1 },
					schemaCompliance: { compliant: true, score: 1, violations: [] },
					weightedQualityScore: null,
				} as never,
			},
		]);

		expect(report.overall.semanticQualityEvaluated).toBe(0);
		expect(report.overall.meanSemanticQuality).toBeNull();
	});

	it("includes failed-attempt telemetry in output-mode totals", () => {
		const report = summarizeExtractionBenchmarkReporting([
			{
				requestedOutputMode: "json_schema",
				actualOutputMode: "json_schema",
				outputValidation: "invalid",
				repairAttempted: false,
				retryAttempted: true,
				observations: 0,
				telemetry: {
					totalElapsedMs: 15,
					totalUsage: { inputTokens: 40, outputTokens: 5, totalTokens: 45 },
				},
				quality: null,
			},
		]);

		expect(report.overall).toEqual(
			expect.objectContaining({
				runs: 1,
				validOutputs: 0,
				knownLatencyRuns: 1,
				totalLatencyMs: 15,
				knownTokenRuns: 1,
				totalTokens: 45,
			}),
		);
	});
});

describe("benchmark observer overrides", () => {
	it("preserves configured Responses transport unless the CLI flag enables it", () => {
		expect(resolveOpenAIResponsesOverride(undefined, true)).toBe(true);
		expect(resolveOpenAIResponsesOverride(undefined, false)).toBe(false);
		expect(resolveOpenAIResponsesOverride(true, false)).toBe(true);
	});
});

describe("memory command error boundaries", () => {
	it("preserves a repaired benchmark pass when the initial disposition failed", () => {
		const initialQuality = {
			summaryDisposition: { expected: "required", actual: "none", score: 0 },
		};
		const finalQuality = {
			summaryDisposition: { expected: "required", actual: "summary", score: 1 },
		};
		const result = reconcileExtractionBenchmarkStatus({
			purpose: "shape_quality",
			classification: { status: "pass", reason: "repaired output satisfies rubric" },
			finalFailureReasons: [],
			initialQuality,
			finalQuality,
		});

		expect(result).toEqual({
			status: "pass",
			reason: "repaired output satisfies rubric",
			quality: finalQuality,
			initialQuality,
		});
	});

	it("preserves observer_no_output before summary disposition scoring", () => {
		const quality = {
			summaryDisposition: { expected: "required", actual: "none", score: 0 },
		};
		const result = reconcileExtractionBenchmarkStatus({
			purpose: "shape_quality",
			classification: { status: "observer_no_output", reason: "observer returned no output" },
			finalFailureReasons: ["observer returned no output"],
			initialQuality: quality,
			finalQuality: quality,
		});

		expect(result).toEqual({
			status: "observer_no_output",
			reason: "observer returned no output",
			quality,
			initialQuality: quality,
		});
	});

	it("does not accept a repaired skip with non-summary final failures", () => {
		const quality = {
			summaryDisposition: { expected: "skip", actual: "skip", score: 1 },
		};
		const result = reconcileExtractionBenchmarkStatus({
			purpose: "shape_quality",
			classification: { status: "shape_fail", reason: "observation count outside range" },
			finalFailureReasons: [
				"summary count 0 outside expected range 1-1",
				"observation count 1 outside expected range 0-0",
			],
			initialQuality: quality,
			finalQuality: quality,
		});

		expect(result).toEqual({
			status: "shape_fail",
			reason: "observation count outside range",
			quality,
			initialQuality: quality,
		});
	});

	it("accepts a valid skip when the final failure is only summary count", () => {
		const quality = {
			summaryDisposition: { expected: "skip", actual: "skip", score: 1 },
		};
		const result = reconcileExtractionBenchmarkStatus({
			purpose: "shape_quality",
			classification: { status: "shape_fail", reason: "summary count outside range" },
			finalFailureReasons: ["summary count 0 outside expected range 1-1"],
			initialQuality: quality,
			finalQuality: quality,
		});

		expect(result.status).toBe("pass");
		expect(result.reason).toBe("valid low-signal skip satisfies benchmark disposition");
	});

	it("does not throw and emits a JSON error for an invalid extraction-replay batch id", async () => {
		const extractionReplay = createExtractionDiagnosticsCommand().commands.find(
			(command) => command.name() === "replay",
		);
		expect(extractionReplay).toBeDefined();
		if (!extractionReplay) throw new Error("expected extraction-replay command");

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const originalExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			await expect(
				extractionReplay.parseAsync(
					["--batch-id", "not-a-number", "--scenario", "anything", "--json"],
					{ from: "user" },
				),
			).resolves.toBeDefined();

			const output = logSpy.mock.calls.at(-1)?.[0];
			expect(JSON.parse(String(output))).toMatchObject({ error: expect.any(String) });
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = originalExitCode;
			logSpy.mockRestore();
		}
	});

	it("does not throw and emits a JSON error for an unknown extraction-benchmark id", async () => {
		const extractionBenchmark = createExtractionDiagnosticsCommand().commands.find(
			(command) => command.name() === "benchmark",
		);
		expect(extractionBenchmark).toBeDefined();
		if (!extractionBenchmark) throw new Error("expected extraction-benchmark command");

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const originalExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			await expect(
				extractionBenchmark.parseAsync(["--benchmark", "does-not-exist", "--json"], {
					from: "user",
				}),
			).resolves.toBeDefined();

			const output = logSpy.mock.calls.at(-1)?.[0];
			expect(JSON.parse(String(output))).toMatchObject({ error: expect.any(String) });
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = originalExitCode;
			logSpy.mockRestore();
		}
	});

	it("rejects unsafe extraction-benchmark repetition counts before running a model", async () => {
		const extractionBenchmark = createExtractionDiagnosticsCommand().commands.find(
			(command) => command.name() === "benchmark",
		);
		if (!extractionBenchmark) throw new Error("expected extraction-benchmark command");

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const originalExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			await extractionBenchmark.parseAsync(
				["--benchmark", "balanced-observer-quality-v1", "--repetitions", "11", "--json"],
				{ from: "user" },
			);

			const output = logSpy.mock.calls.at(-1)?.[0];
			expect(JSON.parse(String(output))).toMatchObject({
				error: "extraction_benchmark_failed",
				message: expect.stringContaining("Invalid repetitions"),
			});
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = originalExitCode;
			logSpy.mockRestore();
		}
	});
});

describe("memory remember confidence", () => {
	it("stores the --confidence flag on manually remembered memories", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "codemem-memory-command-confidence-"));
		const dbPath = join(tmpDir, "test.sqlite");
		initDatabase(dbPath);
		vi.mocked(embeddings.getEmbeddingClient).mockResolvedValue({
			model: "test-model",
			dimensions: 384,
			identity: {
				package: "@huggingface/transformers",
				version: "4.2.0",
				model: "test-model",
				revision: "0123456789abcdef0123456789abcdef01234567",
				requestedRevision: "test-revision",
				dtype: "fp32",
				device: "cpu",
				pooling: "mean",
				normalization: "l2",
				dimensions: 384,
			},
			embed: vi.fn(),
		});
		vi.mocked(embeddings.embedTexts).mockResolvedValue([new Float32Array(384)]);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const originalExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			await rememberMemoryCommand.parseAsync(
				[
					"--kind",
					"discovery",
					"--title",
					"Manual confidence memory",
					"--body",
					"Manual confidence body",
					"--confidence",
					"0.9",
					"--project",
					"garden-api",
					"--db-path",
					dbPath,
					"--json",
				],
				{ from: "user" },
			);

			const output = logSpy.mock.calls.at(-1)?.[0];
			const parsed = JSON.parse(String(output)) as { id: number };
			expect(parsed.id).toBeGreaterThan(0);

			const verifyStore = new MemoryStore(dbPath);
			try {
				const row = verifyStore.get(parsed.id);
				expect(row?.confidence).toBe(0.9);
				// --project names the Project on purpose, so it files by name.
				expect(row?.metadata_json?.project_name_source).toBe("chosen");
			} finally {
				verifyStore.close();
			}
		} finally {
			process.exitCode = originalExitCode;
			logSpy.mockRestore();
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

const SYNC_BLOCKED =
	"Sync on this device needs attention, so this memory wasn't forgotten. Nothing changed. Run `codemem sync attempts` to see why, then try Forget again after sync recovers.";

/** Runs a real Forget after `prepare` breaks its store, and reports what the person sees. */
async function forgetFrom(prepare: (store: MemoryStore) => void, extraArgs: string[] = []) {
	const tmpDir = mkdtempSync(join(tmpdir(), "codemem-memory-command-forget-failure-"));
	const dbPath = join(tmpDir, "test.sqlite");
	initDatabase(dbPath);
	const store = new MemoryStore(dbPath);
	const sessionId = store.startSession({ cwd: process.cwd(), project: "codemem" });
	const memoryId = store.remember(sessionId, "discovery", "Forgettable memory", "Body");
	await store.flushPendingVectorWrites();
	prepare(store);
	const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	const errorSpy = vi.spyOn(p.log, "error").mockImplementation(() => {});
	const successSpy = vi.spyOn(p.log, "success").mockImplementation(() => {});
	const originalExitCode = process.exitCode;
	process.exitCode = undefined;
	try {
		await forgetMemoryCommand.parseAsync([String(memoryId), "--db-path", dbPath, ...extraArgs], {
			from: "user",
		});
		return {
			printed: logSpy.mock.calls.flat(),
			errors: errorSpy.mock.calls.flat(),
			successes: successSpy.mock.calls.flat(),
			exitCode: process.exitCode,
			active: store.db
				.prepare("SELECT active FROM memory_items WHERE id = ?")
				.pluck()
				.get(memoryId),
		};
	} finally {
		process.exitCode = originalExitCode;
		vi.restoreAllMocks();
		store.close();
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

/** Another process takes the write lock just before the command's Forget needs it. */
function lockBeforeForget(store: MemoryStore) {
	const actualForget = MemoryStore.prototype.forgetForUser;
	vi.spyOn(MemoryStore.prototype, "forgetForUser").mockImplementation(function (
		this: MemoryStore,
		id,
	) {
		this.db.pragma("busy_timeout = 0");
		const other = connect(store.dbPath);
		other.exec("BEGIN IMMEDIATE");
		try {
			return actualForget.call(this, id);
		} finally {
			other.close();
		}
	});
}

describe("memory forget failures", () => {
	it("says that a Forget wasn't saved, without the database error", async () => {
		const result = await forgetFrom((store) =>
			store.db.exec(`CREATE TRIGGER fixture_failure BEFORE INSERT ON replication_ops
				BEGIN SELECT RAISE(ABORT, 'fixture_database_detail'); END`),
		);

		expect(result).toEqual({
			printed: [],
			errors: ["Could not forget this memory. Nothing changed. Try again."],
			successes: [],
			exitCode: 1,
			active: 1,
		});
	});

	it("keeps the busy-database advice when another process holds the write lock", async () => {
		const failed = { successes: [], exitCode: 1, active: 1 };

		expect(await forgetFrom(lockBeforeForget)).toEqual({
			...failed,
			printed: [],
			errors: [DATABASE_BUSY_MESSAGE],
		});
		expect(await forgetFrom(lockBeforeForget, ["--json"])).toEqual({
			...failed,
			printed: [JSON.stringify({ error: "forget_not_saved", message: DATABASE_BUSY_MESSAGE })],
			errors: [],
		});
	});

	const needsAttention = (store: MemoryStore) =>
		store.db.exec("INSERT INTO sync_daemon_state (id, phase) VALUES (1, 'needs_attention')");

	it("says to check sync when sync recovery blocks a Forget", async () => {
		const failed = { successes: [], exitCode: 1, active: 1 };

		expect(await forgetFrom(needsAttention)).toEqual({
			...failed,
			printed: [],
			errors: [SYNC_BLOCKED],
		});
		expect(await forgetFrom(needsAttention, ["--json"])).toEqual({
			...failed,
			printed: [JSON.stringify({ error: "sync_rebootstrap_in_progress", message: SYNC_BLOCKED })],
			errors: [],
		});
	});

	it("reports a database that can't be opened without a stack trace", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const exitCode = process.exitCode;
		const directory = mkdtempSync(join(tmpdir(), "codemem-forget-open-"));
		try {
			const file = join(directory, "not-a-directory");
			writeFileSync(file, "");

			await forgetMemoryCommand.parseAsync(["1", "--db-path", join(file, "db"), "--json"], {
				from: "user",
			});

			const message =
				"codemem couldn't open its database, so this memory wasn't forgotten. Check the database path and its permissions, then try again.";
			expect(log.mock.calls).toEqual([[JSON.stringify({ error: "forget_not_saved", message })]]);
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = exitCode;
			log.mockRestore();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("tells an older codemem to upgrade instead of to check the database path", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const exitCode = process.exitCode;
		const directory = mkdtempSync(join(tmpdir(), "codemem-forget-newer-"));
		try {
			const dbPath = join(directory, "mem.sqlite");
			const newer = new MemoryStore(dbPath);
			newer.db
				.prepare("INSERT INTO schema_migrations VALUES (9999, 'from_a_newer_release', ?, 1)")
				.run("2026-12-25T00:00:00.000Z");
			newer.close();

			await forgetMemoryCommand.parseAsync(["1", "--db-path", dbPath, "--json"], {
				from: "user",
			});

			expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
				error: "forget_not_saved",
				message: expect.stringContaining("Upgrade this codemem"),
			});
		} finally {
			process.exitCode = exitCode;
			log.mockRestore();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("reports an unexpected error without its details", async () => {
		const unexpected = () =>
			void vi.spyOn(MemoryStore.prototype, "forgetForUser").mockImplementation(() => {
				throw new Error("fixture_database_detail");
			});
		const message = "codemem couldn't forget this memory. Check the memory before trying again.";

		expect(await forgetFrom(unexpected)).toMatchObject({ errors: [message], exitCode: 1 });
		expect(await forgetFrom(unexpected, ["--json"])).toMatchObject({
			printed: [JSON.stringify({ error: "forget_failed", message })],
			exitCode: 1,
		});
	});
});

describe("memory forget device notice", () => {
	it("says in forget help that earlier copies may be readable on other devices", () => {
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			// outputHelp includes addHelpText sections; helpInformation leaves them out.
			forgetMemoryCommand.outputHelp();
			const help = writeSpy.mock.calls.map(([chunk]) => String(chunk)).join("");

			expect(help).toContain("\nMark a memory inactive on this device\n");
			expect(help).toContain(
				"\nEarlier copies may still be readable on other devices. Its text stays in this database.\n",
			);
		} finally {
			writeSpy.mockRestore();
		}
	});

	it("keeps the memory command list summary short", () => {
		const help = memoryCommand.helpInformation();

		expect(help).toMatch(/forget \[options\] <id> +Mark a memory inactive on this device\n/);
		expect(help).not.toContain("Earlier copies");
	});

	it("says after forgetting that earlier copies may be readable on other devices", async () => {
		const { memoryId, printed, successes } = await forgetVisibleMemory([]);

		expect(successes).toEqual([
			`Memory ${memoryId} marked inactive on this device. Earlier copies may still be readable on other devices. Its text stays in this database.`,
		]);
		expect(printed).toEqual([]);
	});

	it("keeps forget JSON output free of the notice", async () => {
		const { memoryId, printed, successes } = await forgetVisibleMemory(["--json"]);

		expect(printed).toEqual([JSON.stringify({ id: memoryId, status: "forgotten" })]);
		expect(successes).toEqual([]);
	});
});

describe("memory forget repeated", () => {
	/** The memory, every op and every tombstone, read through a store of its own. */
	function readForgetState(dbPath: string, memoryId: number) {
		const store = new MemoryStore(dbPath);
		try {
			return {
				memory: store.get(memoryId),
				ops: store.db.prepare("SELECT * FROM replication_ops ORDER BY op_id").all(),
				tombstones: store.db.prepare("SELECT * FROM memory_tombstones").all(),
			};
		} finally {
			store.close();
		}
	}

	/** Saves a memory. `forget` runs the command and returns what it printed, by stream. */
	async function saveMemory(flags: string[], prepare?: (store: MemoryStore) => void) {
		const tmpDir = mkdtempSync(join(tmpdir(), "codemem-memory-command-forget-again-"));
		const dbPath = join(tmpDir, "test.sqlite");
		initDatabase(dbPath);
		const store = new MemoryStore(dbPath);
		const sessionId = store.startSession({ cwd: process.cwd(), project: "codemem" });
		const memoryId = store.remember(sessionId, "discovery", "Forgotten twice", "Body");
		await store.flushPendingVectorWrites();
		prepare?.(store);
		store.close();
		const spies = {
			log: vi.spyOn(console, "log").mockImplementation(() => {}),
			success: vi.spyOn(p.log, "success").mockImplementation(() => {}),
			error: vi.spyOn(p.log, "error").mockImplementation(() => {}),
		};
		const originalExitCode = process.exitCode;
		process.exitCode = undefined;
		onTestFinished(() => {
			process.exitCode = originalExitCode;
			for (const spy of Object.values(spies)) spy.mockRestore();
			rmSync(tmpDir, { recursive: true, force: true });
		});
		// Each command opens the database again, as a new process does.
		const forget = async () => {
			for (const spy of Object.values(spies)) spy.mockClear();
			await forgetMemoryCommand.parseAsync([String(memoryId), "--db-path", dbPath, ...flags], {
				from: "user",
			});
			const { log, success, error } = spies;
			return {
				log: log.mock.calls.flat(),
				success: success.mock.calls.flat(),
				error: error.mock.calls.flat(),
			};
		};
		return { forget, read: () => readForgetState(dbPath, memoryId) };
	}

	it.each([
		{ output: "text", flags: [] },
		{ output: "JSON", flags: ["--json"] },
	])("succeeds again in $output without a newer deletion", async ({ flags }) => {
		const { forget, read } = await saveMemory(flags);

		const first = await forget();
		const deleted = read();
		const repeated = await forget();

		expect([...first.log, ...first.success]).toHaveLength(1);
		expect(first.error).toEqual([]);
		expect(repeated).toEqual(first);
		expect(process.exitCode).toBeUndefined();
		expect(deleted.memory).toMatchObject({ active: 0, rev: 2 });
		expect(read()).toEqual(deleted);
	});

	const REFUSALS = [
		{
			error: "forget_history_uncertain",
			message:
				"This memory is already inactive on this device, but codemem can't verify that it was forgotten. Nothing changed, and no new deletion was sent.",
			// An imported copy can look like this, with no op that shows whether a Forget hid it.
			history: "DELETE FROM replication_ops",
		},
		{
			error: "forget_memory_moved",
			message: "This memory moved. Try Forget again on a device where you can see it now.",
			history: `UPDATE replication_ops SET op_type = 'reassign_scope',
				payload_json = json_object('side', 'old', 'new_scope_id', 'fixture-destination')`,
		},
	].flatMap(({ error, message, history }) => {
		const json = JSON.stringify({ error, message });
		return [
			{ error, history, flags: [], printed: { log: [], success: [], error: [message] } },
			{ error, history, flags: ["--json"], printed: { log: [json], success: [], error: [] } },
		];
	});

	it.each(REFUSALS)("reports $error with $flags without a write", async (refusal) => {
		const { forget, read } = await saveMemory(refusal.flags, ({ db }) => {
			db.prepare("UPDATE memory_items SET active = 0, deleted_at = updated_at").run();
			db.prepare(refusal.history).run();
		});
		const before = read();
		expect(before).toMatchObject({ memory: { active: 0, rev: 1 }, tombstones: [] });

		expect(await forget()).toEqual(refusal.printed);

		expect(process.exitCode).toBe(1);
		expect(read()).toEqual(before);
	});
});

describe("memory command scope safety", () => {
	it.each([1, 2])("embeds a manual memory once across %i remember calls", async (calls) => {
		// Arrange: keep cross-session dedup deterministic and mock all embedding work.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		vi.stubEnv("CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS", "60000");
		const tmpDir = mkdtempSync(join(tmpdir(), "codemem-memory-command-vector-"));
		const dbPath = join(tmpDir, "test.sqlite");
		initDatabase(dbPath);
		vi.mocked(embeddings.getEmbeddingClient).mockResolvedValue({
			model: "test-model",
			dimensions: 384,
			identity: {
				package: "@huggingface/transformers",
				version: "4.2.0",
				model: "test-model",
				revision: "0123456789abcdef0123456789abcdef01234567",
				requestedRevision: "test-revision",
				dtype: "fp32",
				device: "cpu",
				pooling: "mean",
				normalization: "l2",
				dimensions: 384,
			},
			embed: vi.fn(),
		});
		vi.mocked(embeddings.embedTexts)
			.mockReset()
			.mockResolvedValue([new Float32Array(384)]);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const originalExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			// Act: a replay must return the original ID without embedding it again.
			for (let attempt = 0; attempt < calls; attempt++) {
				await rememberMemoryCommand.parseAsync(
					[
						"--kind",
						"discovery",
						"--title",
						"Manual vector memory",
						"--body",
						"Manual vector body",
						"--db-path",
						dbPath,
						"--json",
					],
					{ from: "user" },
				);
			}

			// Assert: both first creation and duplicate replay have one stored vector.
			const output = logSpy.mock.calls.at(-1)?.[0];
			const parsed = JSON.parse(String(output)) as { id: number };
			expect(parsed.id).toBeGreaterThan(0);
			expect(process.exitCode).toBeUndefined();
			expect(logSpy.mock.calls.map(([output]) => JSON.parse(String(output)).id)).toEqual(
				Array(calls).fill(parsed.id),
			);
			expect(embeddings.embedTexts).toHaveBeenCalledTimes(1);

			const verifyStore = new MemoryStore(dbPath);
			try {
				const row = verifyStore.db
					.prepare("SELECT COUNT(*) AS n FROM memory_vectors WHERE memory_id = ?")
					.get(parsed.id) as { n: number };
				expect(row.n).toBe(1);
			} finally {
				verifyStore.close();
			}
		} finally {
			vi.useRealTimers();
			vi.unstubAllEnvs();
			process.exitCode = originalExitCode;
			logSpy.mockRestore();
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("does not forget memories outside visible sharing domains", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "codemem-memory-command-scope-"));
		const dbPath = join(tmpDir, "test.sqlite");
		initDatabase(dbPath);
		const store = new MemoryStore(dbPath);
		const memoryId = insertHiddenOwnedMemory(store);
		await store.flushPendingVectorWrites();
		store.close();

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const originalExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			await forgetMemoryCommand.parseAsync([String(memoryId), "--db-path", dbPath, "--json"], {
				from: "user",
			});

			const output = logSpy.mock.calls.at(-1)?.[0];
			expect(JSON.parse(String(output))).toMatchObject({
				error: "not_found",
				message: `Memory ${memoryId} not found`,
			});
			expect(process.exitCode).toBe(1);

			const verifyStore = new MemoryStore(dbPath);
			try {
				const row = verifyStore.db
					.prepare("SELECT active FROM memory_items WHERE id = ?")
					.get(memoryId) as { active: number };
				expect(row.active).toBe(1);
			} finally {
				verifyStore.close();
			}
		} finally {
			process.exitCode = originalExitCode;
			logSpy.mockRestore();
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("memory remember visibility", () => {
	it("saves a private memory, and refuses any other value by naming both", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "codemem-memory-command-visibility-"));
		const dbPath = join(tmpDir, "test.sqlite");
		initDatabase(dbPath);
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		let refusal = "";
		rememberMemoryCommand.exitOverride().configureOutput({
			writeErr: (text) => {
				refusal += text;
			},
		});
		const remember = (visibility: string) =>
			rememberMemoryCommand.parseAsync(
				[
					"-k",
					"discovery",
					"-t",
					"t",
					"-b",
					"b",
					"--visibility",
					visibility,
					"--db-path",
					dbPath,
					"--json",
				],
				{ from: "user" },
			);
		try {
			await remember("private");
			const { id } = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as { id: number };
			await expect(remember("personal")).rejects.toThrow();

			expect(refusal).toContain("Allowed choices are private, shared");
			const store = new MemoryStore(dbPath);
			try {
				expect(store.get(id)?.visibility).toBe("private");
			} finally {
				store.close();
			}
		} finally {
			logSpy.mockRestore();
			vi.unstubAllEnvs();
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
