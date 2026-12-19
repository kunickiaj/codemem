import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	type LearningAttributionCase,
	measureLearningAttribution,
} from "./learning-attribution.js";
import { scoreAttemptCorrections } from "./learning-correction-attribution.eval.js";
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
