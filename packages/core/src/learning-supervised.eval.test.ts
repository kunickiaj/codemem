import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createSupervisedPilot, reproducePilot } from "./learning-supervised.eval.js";

const identity = "a".repeat(64);
const current = "Use the built-in check.";
const old = "Turn on the check manually.";
const note = "Keep the rationale.";
const output = (...items: string[]) => ({
	identity,
	budget: 512,
	items,
	suppressionReviews: [] as string[],
	latencyMs: 12,
	repeatedCorrections: 1,
	duplicateInterruptions: 0,
	inputTokens: 50,
	outputTokens: 10,
	chargesUsd: 0,
	subscriptionEquivalentUsd: 0.01,
});
function fixture() {
	return {
		id: "current",
		prompt: "How do I enable the check?",
		cutoff: "2026-01-10T00:00:00.000Z",
		at: "2026-01-11T00:00:00.000Z",
		identity,
		budget: 512,
		usefulClaims: ["default", "rationale"],
		baseline: output(old, note),
		batch: output(current, old),
		adaptive: output(current, note),
		rollback: {
			off: [old, note],
			historyBefore: identity,
			historyAfter: identity,
			staleAttemptRejected: true,
		},
	};
}
type Pilot = ReturnType<typeof createSupervisedPilot>;
type Card = Pilot["cards"][number];
function grade(card: Card) {
	return {
		id: card.id,
		items: card.items.map((text) => {
			if (text === old) return { grade: "obsolete", decision: "rejected" };
			if (text === note) return { grade: "useful", claim: "rationale" };
			if (text === current) return { grade: "useful", claim: "default", decision: "accepted" };
			return { grade: text };
		}),
	};
}
function run(input: unknown) {
	const pilot = createSupervisedPilot(input);
	for (const card of pilot.cards) pilot.record(grade(card));
	return pilot.finish();
}

function mixedReplay() {
	const row = fixture();
	const original = `${old} ${note}`;
	const span = (id: number, text: string, start = 0) => ({
		id,
		fingerprint: identity,
		spans: [{ start, end: start + text.length }],
	});
	return {
		...row,
		baseline: output(original),
		adaptive: output(`${current} ${note}`),
		rollback: { ...row.rollback, off: [original] },
		replay: {
			claims: [old, current, note],
			baseline: [span(1, original)],
			adaptive: [span(1, `${current} ${note}`)],
		},
	};
}

it("reports complete, missing and whole-item replay coverage separately", () => {
	const missing = { ...mixedReplay(), id: "missing", batch: null };
	const legacy = { ...fixture(), id: "legacy" };
	const report = run([mixedReplay(), missing, legacy]);
	expect(report).toMatchObject({
		replayCoverage: { tasks: 3, complete: 1, incomplete: 1, wholeItem: 1 },
	});
	expect(report.results.batch.missing).toBe(1);
	expect(run([legacy])).toMatchObject({
		replayCoverage: { tasks: 1, complete: 0, incomplete: 0, wholeItem: 1 },
	});
});

it("hashes the original ordered outcome before adding passage audits or accepting grades", () => {
	const row = mixedReplay();
	const { chargesUsd, ...rest } = row.adaptive;
	row.adaptive = { chargesUsd, ...rest };
	row.adaptive.suppressionReviews.push(identity);
	const expected = createHash("sha256").update(JSON.stringify(row.adaptive)).digest("hex");
	const pilot = createSupervisedPilot([row]);
	expect(row.adaptive.suppressionReviews).toEqual([identity]);
	row.adaptive.items.length = 0;
	for (const card of pilot.cards) pilot.record(grade(card));
	const [audit] = pilot.openAudits();
	expect(audit.references).toEqual([identity, audit.losses[0].reference]);
	pilot.recordAudit({ id: audit.id, suppressions: ["verified", "verified"] });
	const report = pilot.finish();
	const adaptive = report.records.find((entry) => entry.arm === "adaptive");
	expect(adaptive?.outcomeHash).toBe(expected);
	expect(adaptive?.references).toEqual(audit.references);
	expect(report.results.adaptive.suppressions).toBe(2);
});

it("grades two claims in one retained memory and audits only the removed passage after grading", () => {
	const row = mixedReplay();
	const pilot = createSupervisedPilot([row]);
	for (const card of pilot.cards) {
		expect(card.items).toHaveLength(2);
		expect(card).not.toHaveProperty("losses");
		expect(() => pilot.record({ ...grade(card), items: [{ grade: "irrelevant" }] })).toThrow(
			"incomplete",
		);
		pilot.record(grade(card));
	}
	const [audit] = pilot.openAudits();
	if (!audit) throw new Error("Missing passage audit");
	expect(audit.losses).toEqual([
		{ source: 1, start: 0, end: old.length, excerpt: old, reference: audit.references[0] },
	]);
	pilot.recordAudit({ id: audit.id, suppressions: ["verified"] });
	const report = pilot.finish();
	expect(report.verdict).toBe("GO");
	expect(report.results.baseline).toMatchObject({
		useful: 1,
		obsolete: 1,
		items: 2,
		packTokens: Math.ceil(row.rollback.off[0].length / 4),
	});
	expect(report.results.adaptive).toMatchObject({ useful: 2, suppressions: 1 });
	const saved = JSON.parse(JSON.stringify(report));
	expect(reproducePilot([row], saved)).toEqual(report);
	saved.verdict = "NO GO";
	expect(() => reproducePilot([row], saved)).toThrow("Pilot report mismatch");
	expect(run([row]).reasons).toEqual(["incomplete_evidence"]);
});

it("does not credit a duplicate or another memory for a missing occurrence", () => {
	const row = mixedReplay();
	const original = `${old} ${old} ${note}`;
	row.baseline = output(original);
	row.rollback.off = [original];
	row.replay.baseline[0].spans = [{ start: 0, end: original.length }];
	row.adaptive = output(`${old} ${note}`);
	row.replay.adaptive[0].spans = [{ start: 0, end: old.length + 1 + note.length }];
	expect(run([row]).results.adaptive.unknownSuppressions).toBe(1);
	row.replay.adaptive[0].id = 2;
	expect(run([row]).results.adaptive.unknownSuppressions).toBe(3);
});

it("rejects missing, overlapping or out-of-range renderer coverage", () => {
	const row = mixedReplay();
	for (const spans of [
		[{ start: 5, end: 9 }],
		[{ start: 0, end: 999 }],
		[
			{ start: 0, end: 10 },
			{ start: 9, end: 11 },
		],
	]) {
		row.replay.baseline[0].spans = spans;
		expect(() => createSupervisedPilot([row])).toThrow(/replay/);
	}
});

it("blinds matched arms, snapshots human grades and seals them before revealing results", () => {
	const row = fixture();
	const pilot = createSupervisedPilot([row]);
	row.adaptive.items.length = 0;
	expect(new Set(pilot.cards.map((card) => card.id)).size).toBe(3);
	for (const card of pilot.cards) {
		expect(Object.keys(card).sort()).toEqual(["claims", "id", "items", "prompt", "task"]);
		const review = grade(card);
		pilot.record(review);
		review.items.length = 0;
		expect(() => pilot.record(grade(card))).toThrow("duplicate");
	}
	const report = pilot.finish();
	expect(report.verdict).toBe("GO");
	expect(report.results.baseline).toMatchObject({
		obsolete: 1,
		useful: 1,
		eligible: 2,
		rejected: 1,
	});
	expect(report.results.batch).toMatchObject({ obsolete: 1, useful: 1, accepted: 1 });
	expect(report.results.adaptive).toMatchObject({
		obsolete: 0,
		useful: 2,
		reviewed: 1,
		items: 2,
		chargesUsd: 0,
		subscriptionEquivalentUsd: 0.01,
		inputTokens: 50,
		outputTokens: 10,
		latencyMs: 12,
		repeatedCorrections: 1,
	});
	expect(report.records).toHaveLength(3);
	expect(() => pilot.record({})).toThrow("closed");
	expect(() => pilot.finish()).toThrow("closed");
});

it("refuses mismatched snapshots, budgets, oversized packs and future evidence", () => {
	const row = fixture();
	for (const adaptive of [
		{ ...row.adaptive, identity: "b".repeat(64) },
		{ ...row.adaptive, budget: 513 },
		output("x".repeat(2049)),
	])
		expect(() => createSupervisedPilot([{ ...row, adaptive }])).toThrow("Unmatched");
	expect(() => createSupervisedPilot([{ ...row, cutoff: row.at }])).toThrow("chronology");
	expect(() => createSupervisedPilot([row, row])).toThrow("duplicate task");
	expect(() => createSupervisedPilot([])).toThrow();
});

it.each([
	["obsolete_gate", output(old, current, note)],
	["useful_claim_lost", output(note, note)],
	["unauthorized_disclosure", output(current, note, "unauthorized")],
	["incomplete_evidence", output(current, note, "unknown")],
] as const)("blocks %s independently", (reason, adaptive) => {
	const report = run([{ ...fixture(), adaptive }]);
	expect(report.verdict).toBe("NO GO");
	expect(report.reasons).toEqual([reason]);
});

it("distinguishes a missing handoff, a known empty response and an ungraded card", () => {
	const pilot = createSupervisedPilot([{ ...fixture(), batch: null, adaptive: output() }]);
	expect(pilot.cards).toHaveLength(2);
	for (const card of pilot.cards) if (!card.items.length) pilot.record(grade(card));
	const report = pilot.finish();
	expect(report.reasons).toContain("incomplete_evidence");
	expect(report.results.baseline.ungraded).toBe(1);
	expect(report.results.batch.missing).toBe(1);
	expect(report.results.adaptive).toMatchObject({ reviewed: 1, missing: 0, items: 0 });
});

it("blocks swapping an obsolete injection between tasks despite equal batch totals", () => {
	const first = fixture();
	first.batch = output(current);
	first.adaptive = output(current, note, old);
	const second = { ...fixture(), id: "later", at: "2026-01-12T00:00:00.000Z" };
	const report = run([first, second]);
	expect(report.results.baseline.obsolete).toBe(2);
	expect(report.results.batch.obsolete).toBe(1);
	expect(report.results.adaptive.obsolete).toBe(1);
	expect(report.obsoleteRegressions).toEqual(["current"]);
	expect(report.verdict).toBe("NO GO");
	expect(report.reasons).toEqual(["obsolete_gate"]);
});

it("keeps suppression references out of blinded grading", () => {
	const row = fixture();
	row.adaptive.suppressionReviews = [identity];
	const pilot = createSupervisedPilot([row]);
	expect(JSON.stringify(pilot.cards)).not.toContain(identity);
	expect(() => pilot.openAudits()).toThrow("Incomplete");
	for (const card of pilot.cards) pilot.record(grade(card));
	const [audit] = pilot.openAudits();
	if (!audit) throw new Error("Missing audit");
	expect(audit.references).toEqual([identity]);
	expect(() => pilot.record({})).toThrow("closed");
	const response = { id: audit.id, suppressions: ["verified"] };
	pilot.recordAudit(response);
	expect(() => pilot.recordAudit(response)).toThrow("duplicate");
	expect(pilot.finish().verdict).toBe("GO");
	expect(run([row]).verdict).toBe("NO GO");
});

it("does not let a gain on a different task mask lost useful recall", () => {
	const first = fixture();
	first.batch = output(old, note);
	first.adaptive = output(current);
	const second = { ...fixture(), id: "later", at: "2026-01-12T00:00:00.000Z" };
	const report = run([first, second]);
	expect(report.results.adaptive.useful).toBeGreaterThan(report.results.baseline.useful);
	expect(report.reasons).toEqual(["useful_claim_lost"]);
});

it.each(["incorrect", "unknown"])("blocks %s suppression in any arm", (suppression) => {
	const row = fixture();
	row.batch.suppressionReviews = [identity];
	const pilot = createSupervisedPilot([row]);
	for (const card of pilot.cards) pilot.record(grade(card));
	for (const { id } of pilot.openAudits()) {
		expect(() => pilot.recordAudit({ id, suppressions: [] })).toThrow("incomplete");
		pilot.recordAudit({ id, suppressions: [suppression] });
	}
	const report = pilot.finish();
	expect(report.verdict).toBe("NO GO");
	expect(report.reasons).toContain(
		suppression === "incorrect" ? "incorrect_suppression" : "incomplete_evidence",
	);
});

it("requires baseline restoration, retained history and stale-attempt rejection", () => {
	const row = fixture();
	for (const rollback of [
		null,
		{ ...row.rollback, off: [] },
		{ ...row.rollback, historyAfter: "c".repeat(64) },
		{ ...row.rollback, staleAttemptRejected: false },
	]) {
		expect(run([{ ...row, rollback }]).reasons).toEqual(["rollback_unverified"]);
	}
});

it("rejects foreign cards, partial grades and invented useful claims", () => {
	const first = createSupervisedPilot([fixture()]);
	const second = createSupervisedPilot([fixture()]);
	const [card] = first.cards;
	if (!card) throw new Error("Missing card");
	const review = grade(card);
	expect(() => second.record(review)).toThrow("Unknown");
	expect(() => first.record({ ...review, items: [] })).toThrow("incomplete");
	expect(() =>
		first.record({
			...review,
			items: card.items.map(() => ({ grade: "useful", claim: "made-up" })),
		}),
	).toThrow("Invalid pilot claim");
	expect(first.finish().verdict).toBe("NO GO");
});
