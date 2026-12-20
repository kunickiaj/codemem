import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	type LearningAttributionCase,
	measureLearningAttribution,
} from "./learning-attribution.js";
import { scoreAttemptCorrections } from "./learning-correction-attribution.eval.js";
import {
	receiptClaimId,
	receiptMarker,
	scoreReceivedCorrections,
} from "./learning-receipts.eval.js";
import { conductOfflineReview, verifyOfflineReview } from "./learning-review.eval.js";
import { followUpBinding } from "./learning-supervised.eval.js";
import {
	getRetrievalAttempt,
	purgeStaleNonSelectedExposures,
	type RecordRetrievalAttemptInput,
	type RetrievalExposureInput,
	recordRetrievalAttempt,
} from "./retrieval-ledger.js";
import { initTestSchema } from "./test-utils.js";

const promptAt = "2026-01-01T00:00:00.000Z";
const cutoff = "2026-01-02T00:00:00.000Z";
const later = "2026-01-16T00:00:00.000Z";
const revision = { memoryImportKey: "synthetic-private-key", memoryRev: 2, observedAt: promptAt };
const selected: RetrievalExposureInput = {
	memoryImportKey: revision.memoryImportKey,
	memoryRev: revision.memoryRev,
	rank: 1,
	disposition: "selected",
	handoffStatus: "handed_off",
};
const trimmed: RetrievalExposureInput = {
	...selected,
	disposition: "trimmed",
	handoffStatus: "not_attempted",
};
const target: LearningAttributionCase = {
	promptEventId: "synthetic-prompt",
	promptAt,
	observation: revision,
	attemptId: null,
	attempt: null,
	followUp: null,
};

let db: Database.Database;
let sequence: number;
beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	sequence = 0;
});
afterEach(() => db.close());

function sample(
	exposures: RetrievalExposureInput[],
	overrides: Partial<RecordRetrievalAttemptInput> = {},
): LearningAttributionCase {
	const attemptId =
		overrides.attemptId ?? `018f2db4-f9d3-7a22-8d18-${String(++sequence).padStart(12, "0")}`;
	const chosen = exposures.filter((row) => row.disposition === "selected");
	recordRetrievalAttempt(db, {
		attemptId,
		surface: "prompt_pack",
		trigger: "automatic",
		startedAt: promptAt,
		completedAt: "2026-01-01T00:00:01.000Z",
		retrievalStatus: exposures.length ? "succeeded" : "no_results",
		deliveryStatus: chosen[0]?.handoffStatus ?? "not_attempted",
		candidateCount: exposures.length,
		selectedCount: chosen.length,
		recorderVersion: "synthetic-source-text",
		exposures,
		...overrides,
	});
	return {
		...target,
		promptEventId: `prompt-${sequence}`,
		attemptId,
		attempt: getRetrievalAttempt(db, attemptId),
	};
}

function correctionTrial(
	exposure: RetrievalExposureInput = selected,
	overrides: Partial<RecordRetrievalAttemptInput> = {},
) {
	const scope = { project: "engine", sourceSessionId: "session", source: "opencode" };
	const claimId = "node-pin";
	const first = sample([exposure], { ...scope, ...overrides });
	const second = sample([selected], {
		...scope,
		startedAt: "2026-01-01T01:00:00Z",
		completedAt: "2026-01-01T01:00:01Z",
	});
	const targets = [
		{ ...first, claimId, handedOffAt: "2026-01-01T00:00:02Z" },
		{ ...second, claimId, promptAt: "2026-01-01T01:00:00Z", handedOffAt: "2026-01-01T01:00:02Z" },
	];
	const links = targets.map(({ promptEventId, attemptId }) => ({
		...revision,
		claimId,
		promptEventId,
		attemptId: attemptId ?? "",
	}));
	const corrections = links.map((link, index) => ({
		...link,
		eventId: `event-${index}`,
		at: `2026-01-01T0${index}:05:00Z`,
	}));
	return {
		...scope,
		targets,
		claimId,
		cutoff,
		review: { through: cutoff, links, corrections },
	};
}

const runtimeUrl = new URL("../../opencode-plugin/.opencode/lib/runtime.js", import.meta.url);
const { __testUtils: runtime } = await import(runtimeUrl.href);

function receivedTrial() {
	const sourceSessionId = "ses_trial";
	const claim = "Pin Node 22.";
	const claimId = receiptClaimId(claim);
	const source = { ...revision, memoryId: 7, body: `Keep the release notes.\n\n- ${claim}` };
	const turns = [0, 1].map((index) => {
		const messageId = `msg_${index}`;
		const prompt = "Check the release";
		const queryHash = runtime.hashPromptPackQuery(prompt);
		const ids = runtime.promptPackIdentity({
			sessionID: sourceSessionId,
			requestKey: messageId,
			surface: "message",
			promptNumber: index,
			queryHash,
		});
		const { attempt } = sample([selected], {
			...ids,
			project: "engine",
			source: "opencode",
			sourceSessionId,
			promptNumber: index,
			queryHashSha256: queryHash,
		});
		if (!attempt) throw new Error("Missing fixture attempt");
		const context = `[codemem context]\n## Summary\n\n## Observations\n[7] (decision) Node\n${source.body}`;
		return {
			messageId,
			prompt,
			promptAt,
			context,
			attempt: {
				...attempt,
				exposures: attempt.exposures.map((row) => ({ ...row, memoryId: 7 })),
			},
		};
	});
	const links = turns.map(({ attempt, messageId }) => ({
		attemptId: attempt.attemptId,
		promptEventId: messageId,
		claimId,
		...revision,
	}));
	const corrections = links.map((link, index) => ({
		...link,
		eventId: `event-${index}`,
		at: `2026-01-01T00:0${index}:05Z`,
	}));
	const receipts = turns.map(({ prompt, context, messageId }, index) => ({
		receiptId: `receipt-${index}`,
		at: `2026-01-01T00:0${index}:02Z`,
		text: prompt + context + receiptMarker(sourceSessionId, messageId),
	}));
	const trial = {
		project: "engine",
		sourceSessionId,
		claim,
		source,
		turns,
		cutoff,
		review: { through: cutoff, links, corrections },
	};
	return { trial, receipts };
}

it("matches independent receipts by message rather than prompt text or arrival order", () => {
	const { trial, receipts } = receivedTrial();
	expect(scoreReceivedCorrections(trial, receipts.reverse(), runtime.promptPackIdentity)).toEqual({
		corrections: 2,
		repeatedCorrections: 1,
	});
});

it.each([
	"missing",
	"truncated",
	"reused",
	"cross-turn",
	"wrong request",
	"wrong attempt",
	"wrong source",
	"wrong revision",
	"claim only in prompt",
	"wrong correction",
	"duplicate correction",
	"partial",
	"no review",
])("keeps counts unknown for %s evidence", (problem) => {
	const { trial, receipts } = receivedTrial();
	const [first, second] = receipts;
	const turn = trial.turns[1];
	if (!first || !second || !turn) throw new Error("Missing fixture turn");
	const { review } = trial;
	const [a, b] = review.corrections;
	if (!a || !b) throw new Error("Missing fixture correction");
	switch (problem) {
		case "missing":
			receipts.pop();
			break;
		case "truncated":
			second.text = second.text.replace(trial.claim, "Pin Node");
			break;
		case "reused":
			second.receiptId = first.receiptId;
			break;
		case "cross-turn":
			second.text = first.text;
			break;
		case "wrong request":
			turn.attempt.requestId = "foreign";
			break;
		case "wrong attempt":
			turn.attempt.queryHashSha256 = "f".repeat(64);
			break;
		case "wrong source":
			trial.source.memoryId++;
			break;
		case "wrong revision":
			trial.source.memoryRev++;
			break;
		case "claim only in prompt":
			turn.prompt += trial.claim;
			turn.context = turn.context.replace(trial.claim, "Other.");
			second.text =
				turn.prompt + turn.context + receiptMarker(trial.sourceSessionId, turn.messageId);
			break;
		case "wrong correction":
			b.promptEventId = a.promptEventId;
			break;
		case "duplicate correction":
			b.eventId = a.eventId;
			break;
		case "partial":
			review.through = promptAt;
			break;
		case "no review":
			break;
	}
	const window = { ...trial, review: problem === "no review" ? null : review };
	expect(scoreReceivedCorrections(window, receipts, runtime.promptPackIdentity)).toEqual({
		corrections: null,
		repeatedCorrections: null,
	});
});

function frozenReplay() {
	const identity = "a".repeat(64);
	const old = "Pin Node 22.";
	const current = "Pin Node 24.";
	const output = (text: string) => ({
		identity,
		budget: 512,
		items: [text],
		suppressionReviews: [],
		latencyMs: 1,
		repeatedCorrections: 99,
		duplicateInterruptions: 0,
		inputTokens: 1,
		outputTokens: 1,
		chargesUsd: 0,
		subscriptionEquivalentUsd: 0,
	});
	const span = (text: string) => [
		{ id: 1, fingerprint: identity, spans: [{ start: 0, end: text.length }] },
	];
	const arms = ["baseline", "batch", "adaptive"] as const;
	const windows = arms.map((arm, index) => {
		const window = correctionTrial();
		window.review.corrections = window.review.corrections
			.slice(0, 2 - index)
			.map((event) => ({ ...event, eventId: `${arm}-${event.eventId}` }));
		return { arm, window };
	});
	const attempts = Object.fromEntries(
		windows.map(({ arm, window }) => [arm, window.review.links.map((link) => link.attemptId)]),
	);
	const row = {
		id: "pin",
		prompt: "Which version?",
		at: promptAt,
		cutoff: "2025-12-31T00:00:00Z",
		identity,
		budget: 512,
		usefulClaims: [current],
		baseline: output(old),
		batch: output(current),
		adaptive: output(current),
		replay: {
			claims: [old, current],
			baseline: span(old),
			adaptive: span(current),
			followUp: { project: "engine", claimId: "node-pin", through: cutoff, attempts },
		},
		rollback: {
			off: [old],
			historyBefore: identity,
			historyAfter: identity,
			staleAttemptRejected: true,
		},
	};
	const evidence = windows.map(({ arm, window }) => ({
		binding: followUpBinding(row, arm),
		window,
	}));
	return { row, evidence };
}

async function answer(prompt: string) {
	expect(prompt).not.toMatch(/node-pin|synthetic-private-key|018f2db4/);
	return prompt.includes('1: "Pin Node 22."') && prompt.endsWith("stop: ") ? "2" : "1";
}

it("reproduces reviewed repeats without exposing the ledger to blinded graders", async () => {
	const { row, evidence } = frozenReplay();
	const saved = await conductOfflineReview([row], answer, evidence);
	expect(JSON.stringify(saved)).not.toMatch(/node-pin|synthetic-private-key|018f2db4/);
	const report = verifyOfflineReview([row], JSON.parse(JSON.stringify(saved)), evidence);
	expect(report.results.baseline.repeatedCorrections).toBe(1);
	expect(report.results.batch.repeatedCorrections).toBe(0);
	expect(report.results.adaptive.repeatedCorrections).toBe(0);
	expect(report.verdict).toBe("GO");
	expect(() => verifyOfflineReview([row], saved, evidence.slice(1))).toThrow();
});

it("keeps a correction attributed to two arms out of both totals", async () => {
	const { row, evidence } = frozenReplay();
	const [baseline, batch] = evidence;
	batch.window.review.corrections[0].eventId = baseline.window.review.corrections[0].eventId;
	const saved = await conductOfflineReview([row], answer, evidence);
	const report = verifyOfflineReview([row], JSON.parse(JSON.stringify(saved)), evidence);
	expect(report.verdict).not.toBe("GO");
	expect(report.reasons).toContain("incomplete_evidence");
	expect(report.results.baseline.repeatedCorrections).toBeNull();
	expect(report.results.batch.repeatedCorrections).toBeNull();
	expect(report.results.adaptive.repeatedCorrections).toBe(0);
});

it.each(["shared", "chained"])(
	"excludes all three arms with %s correction events",
	async (scenario) => {
		const { row, evidence } = frozenReplay();
		const [baseline, batch, adaptive] = evidence.map(({ window }) => window.review);
		const [first, second] = baseline.corrections;
		batch.corrections[0].eventId = first.eventId;
		// The middle arm must still index its next event after the first collision.
		if (scenario === "chained") {
			baseline.corrections.pop();
			batch.corrections.push({ ...second, ...batch.links[1] });
		}
		const index = batch.corrections.length - 1;
		adaptive.corrections.push({ ...batch.corrections[index], ...adaptive.links[index] });
		for (const { window } of evidence)
			expect(scoreAttemptCorrections(window).corrections).toBe(window.review.corrections.length);

		const saved = await conductOfflineReview([row], answer, evidence);
		const report = verifyOfflineReview([row], JSON.parse(JSON.stringify(saved)), evidence);
		expect(report.reasons).toContain("incomplete_evidence");
		for (const result of Object.values(report.results))
			expect(result.repeatedCorrections).toBeNull();
	},
);

it("allows independent sessions to reuse local correction IDs", async () => {
	const { row, evidence } = frozenReplay();
	const [baseline, batch] = evidence;
	batch.window.review.corrections[0].eventId = baseline.window.review.corrections[0].eventId;
	batch.window.sourceSessionId = "separate-session";
	for (const target of batch.window.targets) {
		if (!target.attempt) throw new Error("Missing fixture attempt");
		target.attempt.sourceSessionId = batch.window.sourceSessionId;
	}
	const { report } = await conductOfflineReview([row], answer, evidence);
	expect(report.results.baseline.repeatedCorrections).toBe(1);
	expect(report.results.batch.repeatedCorrections).toBe(0);
});

function terminalReview(...args: string[]) {
	const entry = fileURLToPath(new URL("./learning-review.eval.ts", import.meta.url));
	const script = `
		import { Interface } from "node:readline/promises";
		import { pathToFileURL } from "node:url";
		process.stdin.isTTY = process.stdout.isTTY = true;
		Interface.prototype.question = async prompt => prompt.includes('Passage 1/1: "Pin Node 22."') ? "2" : "1";
		await import(pathToFileURL(process.argv[1]).href);
	`;
	return spawnSync(
		process.execPath,
		["--import", "tsx", "--input-type=module", "--eval", script, entry, ...args],
		{
			encoding: "utf8",
			timeout: 4000,
			env: { PATH: process.env.PATH, HOME: tmpdir() },
		},
	);
}

it("reviews and verifies the same separate evidence file through the terminal", () => {
	const { row, evidence } = frozenReplay();
	const root = mkdtempSync(join(tmpdir(), "review-windows-"));
	try {
		const source = join(root, "tasks.json");
		const report = join(root, "report.json");
		const windows = join(root, "windows.json");
		writeFileSync(source, JSON.stringify([row]));
		writeFileSync(windows, JSON.stringify(evidence));
		const review = terminalReview("review", source, report, windows);
		expect(review.status, review.stderr).toBe(0);
		const saved = JSON.parse(readFileSync(report, "utf8"));
		expect(saved.report.results.baseline.repeatedCorrections).toBe(1);
		expect(verifyOfflineReview([row], saved, evidence).verdict).toBe("GO");
		const verified = terminalReview("verify", source, report, windows);
		expect(verified.status, verified.stderr).toBe(0);
		expect(verified.stdout).toContain("Reproduced offline result: GO");
		expect(terminalReview("verify", source, report).status).toBe(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("ignores supplied replay counts when independent reviews are absent, ambiguous or stale", async () => {
	const { row, evidence } = frozenReplay();
	const [baseline, batch, adaptive] = evidence;
	for (const reviews of [
		[],
		[baseline, batch],
		[...evidence, adaptive],
		[
			baseline,
			batch,
			{ ...adaptive, binding: followUpBinding({ ...row, prompt: "changed" }, "adaptive") },
		],
		[baseline, batch, { ...adaptive, window: batch.window }],
	]) {
		const { report } = await conductOfflineReview([row], answer, reviews);
		expect(report.results.adaptive.repeatedCorrections).toBeNull();
		expect(report.reasons).toContain("incomplete_evidence");
	}
});

it("requires the reviewed project, deadline and first prompt to match the frozen plan", async () => {
	const { row, evidence } = frozenReplay();
	const plan = row.replay.followUp;
	for (const task of [
		{ ...row, replay: { ...row.replay, followUp: { ...plan, project: "other" } } },
		{
			...row,
			replay: { ...row.replay, followUp: { ...plan, through: "2026-01-02T00:01:00.000Z" } },
		},
		{ ...row, at: "2026-01-01T00:00:01.000Z" },
	]) {
		const reviews = (["baseline", "batch", "adaptive"] as const).map((arm, index) => ({
			binding: followUpBinding(task, arm),
			window: evidence[index].window,
		}));
		const { report } = await conductOfflineReview([task], answer, reviews);
		expect(report.reasons).toEqual(["incomplete_evidence"]);
		for (const result of Object.values(report.results))
			expect(result.repeatedCorrections).toBeNull();
	}
});

it("links two later corrections to separate delivered attempts for one claim", () => {
	const trial = correctionTrial();
	db.pragma("query_only = ON");
	expect(scoreAttemptCorrections(trial)).toEqual({ corrections: 2, repeatedCorrections: 1 });
	for (const count of [0, 1]) {
		const review = { ...trial.review, corrections: trial.review.corrections.slice(0, count) };
		expect(scoreAttemptCorrections({ ...trial, review })).toEqual({
			corrections: count,
			repeatedCorrections: 0,
		});
	}
});

it("requires a complete review of the exact claim and delivered attempt set", () => {
	const trial = correctionTrial();
	const { review, targets } = trial;
	const first = targets[0];
	const cases = [
		{ ...trial, review: null },
		{ ...trial, review: { ...review, corrections: [], links: [] } },
		{
			...trial,
			review: {
				...review,
				corrections: [],
				links: review.links.map((link) => ({ ...link, claimId: "other" })),
			},
		},
		{ ...trial, review: { ...review, through: promptAt } },
		{ ...trial, targets: [first, first] },
		{ ...trial, project: "other" },
		{ ...trial, sourceSessionId: "other" },
		{ ...trial, targets: [{ ...first, handedOffAt: null }, targets[1]] },
		{ ...trial, targets: [{ ...first, handedOffAt: promptAt }, targets[1]] },
		{
			...trial,
			targets: [{ ...first, handedOffAt: cutoff }, targets[1]],
			review: { ...review, corrections: [] },
		},
		{ ...trial, targets: [{ ...first, attempt: null }, targets[1]] },
		correctionTrial(trimmed),
		correctionTrial(selected, { trigger: "explicit" }),
		correctionTrial(selected, { surface: "mcp_pack" }),
		correctionTrial(selected, { source: "other" }),
		correctionTrial({ ...selected, handoffStatus: "unknown" }),
		correctionTrial({ ...selected, memoryRev: 1 }),
		correctionTrial({ ...selected, memoryActive: false }),
	];
	for (const row of cases)
		expect(scoreAttemptCorrections(row)).toEqual({ corrections: null, repeatedCorrections: null });
});

it("does not attribute follow-up to expired attempts", () => {
	const trial = correctionTrial(selected, { retentionDays: 7 });
	const review = { ...trial.review, through: later };
	expect(
		scoreAttemptCorrections({ ...trial, cutoff: later, review }).repeatedCorrections,
	).toBeNull();
});

it("leaves same-instant corrections on one attempt unknown even with distinct event IDs", () => {
	const trial = correctionTrial();
	const [first, second] = trial.review.corrections;
	const copy = { ...first, eventId: "copy", at: "2026-01-01T01:05:00+01:00" };
	const review = { ...trial.review, corrections: [first, copy] };
	expect(scoreAttemptCorrections({ ...trial, review }).repeatedCorrections).toBeNull();
	const concurrent = { ...trial.review, corrections: [{ ...first, at: second.at }, second] };
	expect(scoreAttemptCorrections({ ...trial, review: concurrent }).repeatedCorrections).toBe(1);
});

it("rejects duplicate, premature, late or mismatched correction evidence", () => {
	const trial = correctionTrial();
	const [first, second] = trial.review.corrections;
	for (const change of [
		{ eventId: first.eventId },
		{ at: trial.targets[1].handedOffAt },
		{ at: later },
		{ attemptId: first.attemptId },
		{ promptEventId: first.promptEventId },
		{ claimId: "other" },
		{ memoryRev: 1 },
		{ memoryImportKey: "other" },
	]) {
		const review = { ...trial.review, corrections: [first, { ...second, ...change }] };
		expect(scoreAttemptCorrections({ ...trial, review }).repeatedCorrections).toBeNull();
	}
});

it("partitions each eligible stage without emitting identifiers, source fields or model use", () => {
	const correction = {
		promptEventId: target.promptEventId,
		at: cutoff,
		outcome: "correction",
	} as const;
	const cases: LearningAttributionCase[] = [
		{ ...target, observation: "absent", followUp: correction },
		{ ...target, observation: "unknown" },
		target,
		sample([]),
		sample([{ ...trimmed, memoryImportKey: "other" }]),
		sample([trimmed]),
		sample([{ ...trimmed, disposition: "dropped" }]),
		sample([{ ...trimmed, disposition: "deduped" }]),
		sample([{ ...trimmed, disposition: "compressed" }]),
		sample([selected]),
		sample([{ ...selected, handoffStatus: "failed" }]),
		sample([{ ...selected, handoffStatus: "not_attempted" }]),
		sample([{ ...selected, handoffStatus: "unknown" }]),
	];
	db.pragma("query_only = ON");
	expect(measureLearningAttribution(cases, cutoff)).toEqual({
		observation: { denominator: 13, known: 12, unknown: 1, counts: { observed: 11, absent: 1 } },
		retrieval: { denominator: 11, known: 10, unknown: 1, counts: { found: 8, missed: 2 } },
		selection: {
			denominator: 8,
			known: 8,
			unknown: 0,
			counts: { selected: 4, trimmed: 1, dropped: 1, deduped: 1, compressed: 1 },
		},
		handoff: {
			denominator: 4,
			known: 3,
			unknown: 1,
			counts: { handed_off: 1, failed: 1, not_attempted: 1 },
		},
		laterCorrection: {
			denominator: 13,
			known: 1,
			unknown: 12,
			counts: { correction: 1, reviewed_without_correction: 0 },
		},
	});
});

it("requires explicit links, complete misses and unambiguous revisions", () => {
	const linked = sample([selected]);
	const rows = [
		{ ...linked, attemptId: null },
		{ ...linked, promptEventId: "" },
		{ ...linked, attemptId: "other" },
		{ ...linked, attempt: null },
		sample([], { retrievalStatus: "skipped" }),
		sample([selected], { completedAt: later }),
		sample([{ ...selected, memoryRev: null }]),
		sample([{ ...selected, memoryRev: 1 }]),
		sample([{ ...selected, memoryImportKey: null }]),
		sample([{ ...selected, memoryImportKey: "other" }], { candidateCount: 3 }),
		sample([selected, { ...trimmed, rank: 2 }]),
	];
	const result = measureLearningAttribution(rows, cutoff);
	expect(result.retrieval).toEqual({
		denominator: rows.length,
		known: 0,
		unknown: rows.length,
		counts: { found: 0, missed: 0 },
	});
	expect(result.selection.denominator).toBe(0);
});

it("counts only explicitly linked later events and complete negative reviews", () => {
	const followUp = {
		promptEventId: target.promptEventId,
		at: cutoff,
		outcome: "correction",
	} as const;
	const cases: LearningAttributionCase[] = [
		{ ...target, followUp },
		{ ...target, followUp: { ...followUp, promptEventId: "other" } },
		{ ...target, followUp: { ...followUp, at: later } },
		{ ...target, followUp: { ...followUp, at: promptAt } },
		{ ...target, followUp: { ...followUp, outcome: "reviewed_without_correction" } },
		{
			...target,
			followUp: {
				...followUp,
				outcome: "reviewed_without_correction",
				at: "2026-01-01T12:00:00Z",
			},
		},
		{ ...target, promptAt: later },
		{ ...target, observation: { ...revision, observedAt: later } },
	];
	const result = measureLearningAttribution(cases, cutoff);
	expect(result.laterCorrection).toEqual({
		denominator: 7,
		known: 2,
		unknown: 5,
		counts: { correction: 1, reviewed_without_correction: 1 },
	});
	expect(result.observation.unknown).toBe(1);
	expect(() => measureLearningAttribution([], "invalid")).toThrow(RangeError);
});

it("treats expired diagnostics as unknown before and after pruning while retaining selected evidence", () => {
	const pair = [selected, { ...trimmed, memoryImportKey: "other", rank: 2 }];
	const row = sample(pair);
	const pinned = sample([trimmed], { retentionPinned: true, experimentId: "synthetic" });
	const expired = sample([selected], { retentionDays: 7 });
	function replay(snapshot: LearningAttributionCase) {
		return measureLearningAttribution(
			[
				snapshot,
				{ ...snapshot, observation: { ...revision, memoryImportKey: "other" } },
				pinned,
				expired,
			],
			later,
		);
	}
	const before = replay(row);
	expect(before.retrieval).toEqual({
		denominator: 4,
		known: 2,
		unknown: 2,
		counts: { found: 2, missed: 0 },
	});
	expect(before.selection.counts).toMatchObject({ selected: 1, trimmed: 1 });
	expect(purgeStaleNonSelectedExposures(db, later, { limit: 10 })).toEqual({
		attempts: 1,
		exposures: 1,
	});
	db.pragma("query_only = ON");
	const attempt = getRetrievalAttempt(db, row.attemptId ?? "");
	expect(attempt?.nonSelectedExposuresRemoved).toBe(true);
	const snapshot = Object.freeze({ ...row, attempt });
	const original = structuredClone(snapshot);
	expect(replay(snapshot)).toEqual(before);
	expect(snapshot).toEqual(original);
});
