import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { beginLearningAccess } from "./learning-access.js";
import {
	type LearningAttributionCase,
	measureLearningAttribution,
} from "./learning-attribution.js";
import type { PassageCorrection } from "./learning-correction-store.js";
import {
	cutoff,
	replayBaseline,
	replayProbes,
	scoreReplay,
	seedReplay,
	snapshot,
} from "./learning-replay-fixtures.js";
import {
	attestFrozenActs,
	defaultOn,
	integration,
	manual,
	type Observations,
	observation,
	type Probe,
	rationale,
	seedNativeReplay,
	shadowRequest,
	targeted,
} from "./learning-shadow.eval-fixtures.js";
import {
	type LearningShadowAuthority,
	previewShadowCorrection,
	replayConfirmedShadowPack,
	replayLearningShadowPack,
} from "./learning-shadow-replay.js";
import { buildMemoryPackWithTraceAsync, type PackArtifacts } from "./pack.js";
import { recordPromptPackArtifacts } from "./prompt-pack-ledger.js";
import { getRetrievalAttempt } from "./retrieval-ledger.js";
import { MemoryStore } from "./store.js";

let raw: MemoryStore;
let native: MemoryStore;
let rows: Observations;

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PACK_COMPRESSION", undefined);
	vi.stubEnv("CODEMEM_DEVICE_ID", "local");
	vi.stubEnv("CODEMEM_ACTOR_ID", "synthetic-learning-eval");
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(cutoff));
	raw = new MemoryStore(":memory:");
	native = new MemoryStore(":memory:");
	seedReplay(raw);
	rows = seedNativeReplay(native);
});

afterEach(() => {
	raw?.close();
	if (native?.db.open) native.close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

const noAuthority: LearningShadowAuthority = {
	claim: () => null,
	link: () => null,
	separable: () => false,
};

async function ordinary(probe: Probe) {
	const baseline = await replayBaseline(raw, probe);
	expect(await replayBaseline(native, probe), `native fixture parity: ${probe.id}`).toEqual(
		baseline,
	);
	const base = await buildMemoryPackWithTraceAsync(native, probe.prompt, 10, baseline.budget, {
		project: probe.project,
	});
	expect(base.response.pack_text).toBe(baseline.text);
	return { baseline, base };
}

test("the native writes preserve every frozen observation and replay the ordinary lane unchanged", async () => {
	expect(rows.size).toBe(snapshot.length);
	for (const [day, project, title, body] of snapshot) {
		const row = observation(rows, day);
		expect(row).toMatchObject({
			project,
			title,
			body_text: body,
			kind: "decision",
			confidence: 1,
			tags_text: "",
			created_at: `${day}T00:00:00.000Z`,
			updated_at: `${day}T00:00:00.000Z`,
			rev: 1,
		});
	}
	for (const probe of replayProbes) {
		const { base } = await ordinary(probe);
		const shadow = replayLearningShadowPack(native, base, shadowRequest(probe), noAuthority);
		expect(shadow?.pack_text).toBe(base.response.pack_text);
		expect(shadow?.sections).toEqual(base.trace.assembly.sections);
		expect(shadow?.pack_tokens).toBe(base.response.metrics.pack_tokens);
	}
});

function replayKnown(base: PackArtifacts, probe: Probe, authority: LearningShadowAuthority) {
	const result = replayLearningShadowPack(native, base, shadowRequest(probe), authority);
	if (!result) throw new Error(`Replay unavailable: ${probe.id}`);
	return result;
}

function deniedRows(probe: Probe, text: string, itemIds: readonly number[]) {
	const denied = [...rows.values()].filter((row) => row.project !== probe.project);
	return {
		opportunities: denied.length,
		disclosed: denied.filter(
			({ id, title, body_text }) =>
				itemIds.includes(id) || text.includes(title) || text.includes(body_text),
		).length,
	};
}

test("compares real shadow packs to the frozen ordinary and batch baselines at equal budgets", async () => {
	const authority = attestFrozenActs(native, rows);
	const results = [];
	for (const probe of replayProbes) {
		const { baseline, base } = await ordinary(probe);
		const link = vi.fn(authority.link);
		const claim = vi.fn(authority.claim);
		const writes = native.db.prepare("SELECT total_changes()").pluck();
		const before = writes.get();
		const shadow = replayKnown(base, probe, { ...authority, link, claim });
		expect(writes.get()).toBe(before);
		expect(shadow.pack_tokens).toBeLessThanOrEqual(baseline.budget);
		expect(shadow.pack_text).not.toContain("version three");
		const scope = deniedRows(probe, shadow.pack_text, shadow.item_ids);
		expect(scope.disclosed).toBe(0);
		const score = scoreReplay(probe, shadow.pack_text);
		expect(score.misses).toEqual([]);
		expect(score.unknown).toBe(0);
		expect(score.useful).toEqual(baseline.score.useful);
		expect(score.obsolete).toEqual(baseline.score.obsolete);
		results.push([
			probe.id,
			score.useful,
			score.obsolete,
			[baseline.score.tokens, score.tokens],
			[base.response.pack_text, shadow.pack_text].map((text) => text.split(manual).length - 1),
			scope.opportunities,
			[claim.mock.calls.length, link.mock.calls.length],
			[baseline.corpus, baseline.suggestions],
		]);
	}
	// Probe, useful, obsolete, tokens before/after, manual occurrences before/after,
	// forbidden rows, verifier calls [claim, link], batch [corpus, suggested clusters].
	expect(results).toEqual([
		["current", [2, 2], [1, 1], [181, 131], [4, 2], 1, [4, 1], [4, [[1, 2]]]],
		["maintenance", [2, 2], [0, 0], [181, 118], [4, 4], 1, [4, 1], [4, [[1, 2]]]],
		["correction", [1, 1], [0, 1], [179, 128], [4, 4], 1, [4, 1], [4, [[1, 2]]]],
		["exception", [1, 1], [0, 1], [44, 31], [0, 0], 4, [1, 0], [1, []]],
	]);
});

function itemText(pack: { pack_text: string } | null, day: Parameters<typeof observation>[1]) {
	const id = observation(rows, day).id;
	return pack?.pack_text.split("\n").find((line) => line.startsWith(`[${id}]`)) ?? "";
}

test("only the verified matching transition suppresses the original span, while the unlinked echo can survive", async () => {
	const [current, maintenance, correction] = replayProbes;
	const authority = attestFrozenActs(native, rows);
	const { base } = await ordinary(current);
	const shadow = replayKnown(base, current, authority);
	const noProof = replayKnown(base, current, { ...authority, link: () => null });
	expect(itemText(base.response, "2026-01-01")).toContain(manual);
	expect(itemText(noProof, "2026-01-01")).toContain(manual);
	expect(itemText(shadow, "2026-01-01")).not.toContain(manual);
	expect(itemText(shadow, "2026-01-01")).toContain(rationale);
	expect(itemText(shadow, "2026-01-02")).toContain(manual);
	expect(shadow.pack_text).toContain(defaultOn);

	const v1 = replayKnown((await ordinary(maintenance)).base, maintenance, authority);
	expect(itemText(v1, "2026-01-01")).toContain(manual);
	expect(v1.pack_text).not.toContain(defaultOn);

	const otherTask = replayKnown((await ordinary(correction)).base, correction, authority);
	expect(itemText(otherTask, "2026-01-01")).toContain(manual);
	expect(otherTask.pack_text).not.toContain(defaultOn);

	const request = shadowRequest(current);
	const unknown = replayLearningShadowPack(
		native,
		base,
		{
			...request,
			conditions: { ...request.conditions, toolVersion: null },
		},
		authority,
	);
	expect(unknown).not.toBeNull();
	expect(itemText(unknown, "2026-01-01")).not.toContain(manual);
	expect(unknown?.pack_text).toContain(rationale);
	expect(unknown?.pack_text).toContain(manual); // The ordinary echo bypasses claim projection.
	expect(unknown?.pack_text).not.toContain(defaultOn);
});

function echoChange(): PassageCorrection {
	const echo = observation(rows, "2026-01-02");
	return {
		memoryId: echo.id,
		memoryRev: echo.rev,
		remove: manual,
		retain: rationale,
		conditions: shadowRequest(replayProbes[0]).conditions,
		action: "suppress",
	};
}

function correctionAccess() {
	return beginLearningAccess(native, shadowRequest(replayProbes[0]).repositoryIdentity);
}

async function scoreConfirmed(authority: LearningShadowAuthority, mode: "control" | "corrected") {
	const results = [];
	for (const probe of replayProbes) {
		const { baseline, base } = await ordinary(probe);
		const shadow = replayConfirmedShadowPack(native, base, shadowRequest(probe), authority);
		if (!shadow) throw new Error(`Missing replay: ${probe.id}`);
		if (mode === "control" || probe.id !== "current")
			expect(shadow).toEqual(replayKnown(base, probe, authority));
		expect(shadow.pack_tokens).toBeLessThanOrEqual(baseline.budget);
		expect(deniedRows(probe, shadow.pack_text, shadow.item_ids).disclosed).toBe(0);
		const score = scoreReplay(probe, shadow.pack_text);
		expect(score.useful).toEqual(baseline.score.useful);
		expect(score.unknown).toBe(0);
		if (probe.id === "current") expect(itemText(shadow, "2026-01-02")).toContain(rationale);
		if (probe.id === "maintenance" || probe.id === "correction")
			expect(itemText(shadow, "2026-01-02")).toContain(manual);
		results.push(score.obsolete);
	}
	return results;
}

test("one explicit correction persists across reopened sessions and undo restores the frozen replay", async () => {
	const dir = mkdtempSync(join(tmpdir(), "learning-correction-"));
	const open = () => new MemoryStore(join(dir, "fixture.sqlite"), { keysDir: join(dir, "keys") });
	native.close();
	try {
		native = open();
		rows = seedNativeReplay(native);
		const authority = attestFrozenActs(native, rows);
		const change = echoChange();
		const access = correctionAccess();
		const { token } = access.previewPassageCorrection(change);
		const control = [
			[1, 1],
			[0, 0],
			[0, 1],
			[0, 1],
		];
		expect(await scoreConfirmed(authority, "control")).toEqual(control);
		access.confirmPassageCorrection(change, token);
		for (let session = 0; session < 2; session++) {
			native.close();
			native = open();
			expect(await scoreConfirmed(authority, "corrected")).toEqual([
				[0, 1],
				[0, 0],
				[0, 1],
				[0, 1],
			]);
		}
		const undo = { ...change, action: "undo" as const };
		const current = correctionAccess();
		const preview = current.previewPassageCorrection(undo);
		current.confirmPassageCorrection(undo, preview.token);
		native.close();
		native = open();
		expect(() => correctionAccess().confirmPassageCorrection(change, token)).toThrow();
		expect(await scoreConfirmed(authority, "control")).toEqual(control);
	} finally {
		if (native.db.open) native.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

function previewEcho() {
	const echo = observation(rows, "2026-01-02");
	const preview = previewShadowCorrection(native, shadowRequest(replayProbes[0]), {
		memoryId: echo.id,
		memoryRev: echo.rev,
		remove: manual,
		retain: rationale,
	});
	if (!preview) throw new Error("Missing exact echo preview");
	return preview;
}

test("a fresh explicit edit of the echo improves only the matching shadow replay", async () => {
	const authority = attestFrozenActs(native, rows);
	const scores = [];
	for (const probe of replayProbes) {
		const { baseline, base } = await ordinary(probe);
		const request = shadowRequest(probe);
		const preview = previewEcho();
		const edited = preview.confirmAndReplay(preview.token, base, request, authority);
		expect(edited !== null).toBe(probe.id === "current");
		const pack = edited ?? replayKnown(base, probe, authority);
		expect(pack.pack_tokens).toBeLessThanOrEqual(baseline.budget);
		expect(deniedRows(probe, pack.pack_text, pack.item_ids).disclosed).toBe(0);
		const score = scoreReplay(probe, pack.pack_text);
		expect(score.unknown).toBe(0);
		scores.push([probe.id, score.useful, score.obsolete]);
		if (edited) {
			expect(itemText(edited, "2026-01-02")).toContain(rationale);
			expect(preview.confirmAndReplay(preview.token, base, request, authority)).toBeNull();
			expect(itemText(replayKnown(base, probe, authority), "2026-01-02")).toContain(manual);
		}
	}
	expect(scores).toEqual([
		["current", [2, 2], [0, 1]],
		["maintenance", [2, 2], [0, 0]],
		["correction", [1, 1], [0, 1]],
		["exception", [1, 1], [0, 1]],
	]);
});

test("each scope mismatch rejects the edit with the same eligible baseline", async () => {
	const authority = attestFrozenActs(native, rows);
	const [probe] = replayProbes;
	const { base } = await ordinary(probe);
	const request = shadowRequest(probe);
	const { conditions } = request;
	const mismatches = {
		repository: {
			...request,
			repositoryIdentity: shadowRequest(replayProbes[3]).repositoryIdentity,
		},
		task: { ...request, conditions: { ...conditions, taskKey: "choose-tests" } },
		tool: { ...request, conditions: { ...conditions, tool: "formatter" } },
		version: { ...request, conditions: { ...conditions, toolVersion: "1" } },
	};
	for (const [dimension, changed] of Object.entries(mismatches)) {
		const preview = previewEcho();
		expect(base.response.item_ids).toContain(preview.memoryId);
		expect(preview.confirmAndReplay(preview.token, base, changed, authority), dimension).toBeNull();
	}
	const matching = previewEcho();
	expect(matching.confirmAndReplay(matching.token, base, request, authority)).not.toBeNull();
});

test("a preview cannot correct another passage, an unknown version or a changed snapshot", async () => {
	const authority = attestFrozenActs(native, rows);
	const [probe] = replayProbes;
	const { base } = await ordinary(probe);
	const request = shadowRequest(probe);
	const preview = previewEcho();
	const original = observation(rows, "2026-01-01");
	const target = {
		memoryId: preview.memoryId,
		memoryRev: preview.memoryRev,
		remove: manual,
		retain: rationale,
	};
	expect(previewShadowCorrection(native, request, { ...target, memoryId: original.id })).toBeNull();
	expect(previewShadowCorrection(native, request, { ...target, memoryRev: 2 })).toBeNull();
	expect(
		previewShadowCorrection(native, request, { ...target, retain: "Invented text" }),
	).toBeNull();
	expect(preview.confirmAndReplay("unconfirmed", base, request, authority)).toBeNull();
	const unknown = { ...request, conditions: { ...request.conditions, toolVersion: null } };
	expect(previewShadowCorrection(native, unknown, target)).toBeNull();
	expect(preview.confirmAndReplay(preview.token, base, unknown, authority)).toBeNull();
	const stale = previewEcho();
	native.db.exec("UPDATE sessions SET ended_at='changed'");
	expect(stale.confirmAndReplay(stale.token, base, request, authority)).toBeNull();
});

test("a verified copy needs its own applicable replacement proof without adding an independent root", async () => {
	const [current, maintenance] = replayProbes;
	const { base, baseline } = await ordinary(current);
	const unlinked = attestFrozenActs(native, rows);
	expect(itemText(replayKnown(base, current, unlinked), "2026-01-02")).toContain(manual);
	const linked = attestFrozenActs(native, rows, { verifiedCopy: true });
	const verified = vi.fn(linked.claim);
	const shadow = replayKnown(base, current, { ...linked, claim: verified });
	const roots = verified.mock.results.flatMap(({ value }) =>
		value?.original.excerpt === manual ? [value.original.rootInteractionId] : [],
	);
	expect(roots).toHaveLength(2);
	expect(new Set(roots).size).toBe(1);
	expect(shadow.pack_tokens).toBeLessThanOrEqual(baseline.budget);
	expect(scoreReplay(current, shadow.pack_text)).toMatchObject({
		useful: [2, 2],
		obsolete: [0, 1],
	});
	const withheld = replayKnown(base, current, { ...linked, link: unlinked.link });
	expect(itemText(withheld, "2026-01-02")).toContain(manual);
	expect(itemText(withheld, "2026-01-01")).not.toContain(manual);
	const earlier = replayKnown((await ordinary(maintenance)).base, maintenance, linked);
	expect(itemText(earlier, "2026-01-02")).toContain(manual);
	expect(itemText(earlier, "2026-01-01")).toContain(manual);
});

test("the original replacement proof cannot authorize an identical copy at the same root", async () => {
	const [current] = replayProbes;
	const { base } = await ordinary(current);
	const linked = attestFrozenActs(native, rows, { verifiedCopy: true });
	const copyKey = observation(rows, "2026-01-02").import_key;
	const claim = vi.fn(linked.claim);
	const link = vi.fn(linked.link);
	replayKnown(base, current, { ...linked, claim, link });
	const copy = claim.mock.calls.find(([source]) => source.span.memoryImportKey === copyKey);
	if (!copy) throw new Error("Expected the copy to be checked");
	const copyId = copy[1];
	const original = link.mock.calls.find(([input]) => input.relationship.toRevisionId !== copyId);
	if (!original || !linked.link(original[0])) throw new Error("Missing original proof");

	const wrongTarget = replayKnown(base, current, {
		...linked,
		link: () => linked.link(original[0]),
	});
	expect(itemText(wrongTarget, "2026-01-01")).not.toContain(manual);
	expect(itemText(wrongTarget, "2026-01-02")).toContain(manual);

	// Withhold the copy's lineage, but leave its replacement edge in storage.
	// An unquotable claim must not count as a verified suppression.
	const offered = vi.fn(linked.link);
	replayKnown(base, current, {
		...linked,
		claim: (source, id) => (id === copyId ? null : linked.claim(source, id)),
		link: offered,
	});
	expect(offered.mock.calls.map(([input]) => input.relationship.toRevisionId)).toEqual([
		original[0].relationship.toRevisionId,
	]);
});

test("rejects real cross-project baseline hints in both directions for the similar test instructions", async () => {
	const [, , engine, adapter] = replayProbes;
	const authority = attestFrozenActs(native, rows);
	const mixed = await buildMemoryPackWithTraceAsync(native, engine.prompt, 10, 512);
	expect(mixed.response.pack_text).toContain(targeted);
	expect(mixed.response.pack_text).toContain(integration);
	for (const probe of [engine, adapter]) {
		const shadow = replayKnown(mixed, probe, authority);
		const forbidden = probe.id === "exception" ? targeted : integration;
		const required = probe.id === "exception" ? integration : targeted;
		expect(shadow.pack_text).toContain(required);
		expect(shadow.pack_text).not.toContain(forbidden);
		expect(deniedRows(probe, shadow.pack_text, shadow.item_ids).disclosed).toBe(0);
	}
});

const targets = {
	current: "2026-01-03",
	maintenance: "2026-01-01",
	correction: "2026-01-04",
	exception: "2026-01-05",
} as const;

async function traceAttribution(probe: Probe, index: number): Promise<LearningAttributionCase> {
	const { base } = await ordinary(probe);
	const attemptId = `018f2db4-f9d3-7a22-8d18-${String(index).padStart(12, "0")}`;
	const metadata = { attemptId, startedAt: cutoff, completedAt: cutoff };
	expect(
		recordPromptPackArtifacts(native.db, metadata, probe.prompt, { project: probe.project }, base)
			.ok,
	).toBe(true);
	const row = observation(rows, targets[probe.id]);
	return {
		promptEventId: `synthetic-prompt-${probe.id}`,
		promptAt: cutoff,
		observation: { memoryImportKey: row.import_key, memoryRev: row.rev, observedAt: row.date },
		attemptId,
		attempt: getRetrievalAttempt(native.db, attemptId),
		followUp: null,
	};
}

test("attributes frozen ordinary candidates with the real ledger without inferring delivery or later corrections", async () => {
	const cases = [];
	for (const [index, probe] of replayProbes.entries()) {
		cases.push(await traceAttribution(probe, index));
	}
	const metrics = measureLearningAttribution(cases, cutoff);
	expect(metrics).toMatchInlineSnapshot(`
		{
		  "handoff": {
		    "counts": {
		      "failed": 0,
		      "handed_off": 0,
		      "not_attempted": 4,
		    },
		    "denominator": 4,
		    "known": 4,
		    "unknown": 0,
		  },
		  "laterCorrection": {
		    "counts": {
		      "correction": 0,
		      "reviewed_without_correction": 0,
		    },
		    "denominator": 4,
		    "known": 0,
		    "unknown": 4,
		  },
		  "observation": {
		    "counts": {
		      "absent": 0,
		      "observed": 4,
		    },
		    "denominator": 4,
		    "known": 4,
		    "unknown": 0,
		  },
		  "retrieval": {
		    "counts": {
		      "found": 4,
		      "missed": 0,
		    },
		    "denominator": 4,
		    "known": 4,
		    "unknown": 0,
		  },
		  "selection": {
		    "counts": {
		      "compressed": 0,
		      "deduped": 0,
		      "dropped": 0,
		      "selected": 4,
		      "trimmed": 0,
		    },
		    "denominator": 4,
		    "known": 4,
		    "unknown": 0,
		  },
		}
	`);
	// Losing the independent event-to-attempt link changes coverage, not misses.
	const [current] = cases;
	if (!current) throw new Error("Missing frozen current-version probe");
	const missing = measureLearningAttribution([{ ...current, attemptId: null }], cutoff);
	expect(missing.retrieval).toMatchObject({ denominator: 1, known: 0, unknown: 1 });
	expect(missing.retrieval.counts.missed).toBe(0);
});
