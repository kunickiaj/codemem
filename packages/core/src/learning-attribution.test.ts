import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	type LearningAttributionCase,
	measureLearningAttribution,
} from "./learning-attribution.js";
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
	const attemptId = `018f2db4-f9d3-7a22-8d18-${String(++sequence).padStart(12, "0")}`;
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
