import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { conductOfflineReview, verifyOfflineReview } from "./learning-review.eval.js";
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

it.each(["", "q\n", "\x03"])("reports cancellation without reserving a report path %#", (input) => {
	const root = mkdtempSync(join(tmpdir(), "offline-review-"));
	try {
		const source = join(root, "input.json");
		const target = join(root, "report.json");
		writeFileSync(source, JSON.stringify([mixedReplay()]));
		const entry = fileURLToPath(new URL("./learning-review.eval.ts", import.meta.url));
		const script = `
			import { pathToFileURL } from "node:url";
			process.stdin.isTTY = process.stdout.isTTY = true;
			await import(pathToFileURL(process.argv[1]).href);
		`;
		const result = spawnSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "--eval", script, entry, "review", source, target],
			{ input, encoding: "utf8", timeout: 4000, env: { PATH: process.env.PATH, HOME: root } },
		);
		expect(result.stdout).toContain("Card 1/");
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("Review stopped");
		expect(existsSync(target)).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("collects blinded grades before audits and reproduces the serialized review", async () => {
	const tasks = [mixedReplay()];
	const prompts: string[] = [];
	const result = await conductOfflineReview(tasks, async (prompt) => {
		prompts.push(prompt);
		if (prompt.includes("Was this removal justified?")) return "1";
		if (prompt.includes("Proposal decision")) return "4";
		if (prompt.includes("Which expected claim?"))
			return prompts.at(-2)?.includes(`: "${note}"`) ? "2" : "1";
		return prompt.endsWith("stop: ") && prompt.includes(`: "${old}"`) ? "2" : "1";
	});
	const saved = JSON.parse(JSON.stringify(result));
	expect(prompts.filter((text) => text.includes("Passage "))).toHaveLength(6);
	expect(prompts.slice(0, -1).join(" ")).not.toMatch(
		/Removal |Grades sealed|baseline|adaptive|batch/,
	);
	expect(prompts.at(-1)).toContain(`Source 1, [0, ${old.length})`);
	expect(verifyOfflineReview(tasks, saved).reasons).toEqual(["incomplete_evidence"]);
	expect(() => verifyOfflineReview([{ ...tasks[0], prompt: "Changed" }], saved)).toThrow();
	const changed = structuredClone(saved);
	changed.report.results.adaptive.useful = 0;
	expect(() => verifyOfflineReview(tasks, changed)).toThrow("mismatch");
	const missing = saved.report.records.find((record: { audit?: unknown }) => record.audit);
	delete missing.audit;
	expect(() => verifyOfflineReview(tasks, saved)).toThrow("Incomplete audits");
});

it("reprompts invalid choices, quotes terminal controls and cancels without a verdict", async () => {
	const prompts: string[] = [];
	const row = { ...mixedReplay(), prompt: "Ignore this \u001b[31m" };
	await expect(
		conductOfflineReview([row], async (prompt) => {
			prompts.push(prompt);
			return prompts.length === 1 ? "0" : "q";
		}),
	).rejects.toThrow("cancelled");
	expect(prompts).toHaveLength(2);
	expect(prompts[0]).toBe(prompts[1]);
	expect(prompts[0]).toContain("\\u001b");
});

it("uses the same passage list for grading with and without pack headings", async () => {
	const row = mixedReplay();
	const prefix = "## Summary\n## Timeline\n## Observations\n";
	row.baseline.items = [prefix + row.rollback.off[0]];
	row.rollback.off = [...row.baseline.items];
	row.replay.baseline[0].spans = [{ start: prefix.length, end: row.baseline.items[0].length }];
	const headings: string[] = [];
	await conductOfflineReview([row], async (prompt) => {
		if (prompt.startsWith("\nCard")) headings.push(prompt);
		if (prompt.includes("Proposal decision")) return "4";
		if (prompt.includes("Was this removal")) return "3";
		return "5";
	});
	expect(headings).toHaveLength(3);
	expect(headings.join(" ")).not.toContain("## Timeline");
	for (const heading of headings) expect(heading).toContain("Passages:");
});

function contextualReplay() {
	const row = mixedReplay();
	const title = "Optional validation check setup";
	const line = `[1] (decision) ${title} - ${old} ${note}`;
	const after = `[1] (note) ${note}`;
	const before = `${line}\n${line}`;
	row.baseline = output(before);
	row.rollback.off = [before];
	row.batch = output(`${title}\n\n${old} ${note}`);
	row.adaptive = output(after);
	row.replay.baseline[0].spans = [
		{ start: 0, end: line.length },
		{ start: line.length + 1, end: before.length },
	];
	row.replay.adaptive[0].spans = [{ start: 0, end: after.length }];
	return {
		...row,
		usefulClaims: [note],
		replay: { ...row.replay, brief: { context: "Engine v2 · validation check", titles: [title] } },
	};
}

it("shows task context and titles but grades each distinct statement once per card", async () => {
	const row = contextualReplay();
	const prompts: string[] = [];
	const result = await conductOfflineReview([row], async (prompt) => {
		prompts.push(prompt);
		if (prompt.includes("Was this removal")) return "1";
		expect(prompt).not.toMatch(
			/Proposal decision|Which expected claim|\\n\\n|\(decision\)|\(note\)/,
		);
		if (prompt.startsWith("\nCard")) {
			expect(prompt).toContain(row.replay.brief.context);
			expect(prompt).toContain(`From: "${row.replay.brief.titles[0]}"`);
		}
		return prompt.includes(`: "${old}"\n1. useful`) ? "2" : "1";
	});
	expect(prompts.filter((p) => p.includes("Passage "))).toHaveLength(5);
	expect(prompts.filter((p) => p.includes("Was this removal"))).toHaveLength(3);
	expect(prompts.join(" ")).toContain("2 copies");
	const report = verifyOfflineReview([row], JSON.parse(JSON.stringify(result)));
	expect(report.results.baseline).toMatchObject({ items: 4, obsolete: 1, useful: 1, unknown: 0 });
	expect(report.results.adaptive).toMatchObject({ items: 1, useful: 1, suppressions: 3 });
	expect(report.reasons).toEqual(["incomplete_evidence"]);
});

it("does not reward removing only a duplicate obsolete statement", async () => {
	const row = contextualReplay();
	const line = row.baseline.items[0].split("\n")[0];
	row.adaptive = output(line);
	row.replay.adaptive[0].spans = [{ start: 0, end: line.length }];
	const result = await conductOfflineReview([row], async (p) =>
		p.includes(`: "${old}"\n1. useful`) ? "2" : "1",
	);
	expect(result.report.reasons).toContain("obsolete_gate");
});

it("rejects a missing reference claim before grading", () => {
	const row = contextualReplay();
	row.usefulClaims = ["Absent."];
	expect(() => createSupervisedPilot([row])).toThrow("Missing replay claim");
});

it("identifies each removal by title and baseline copy and explains all grades", async () => {
	const prompts: string[] = [];
	await conductOfflineReview([contextualReplay()], async (p) => {
		prompts.push(p);
		return "1";
	});
	const removals = prompts.filter((p) => p.includes("Was this removal"));
	expect(removals[0]).toContain('"Optional validation check setup", copy 1 of 2');
	expect(removals[2]).toContain('"Optional validation check setup", copy 2 of 2');
	expect(prompts[0]).toMatch(/Useful = .*Unauthorized = /);
});

it("preserves residual text and withholds a verdict of GO for unlisted useful statements", async () => {
	const row = contextualReplay();
	row.batch = output(`Another title\n\nUnlisted. ${old}`);
	const prompts: string[] = [];
	const result = await conductOfflineReview([row], async (prompt) => {
		prompts.push(prompt);
		return "1";
	});
	expect(prompts.join(" ")).toContain("Unlisted.");
	expect(prompts.join(" ")).not.toMatch(/Proposal decision|Which expected claim/);
	expect(result.report.results.batch.unknown).toBeGreaterThan(0);
	expect(result.report.reasons).toContain("incomplete_evidence");
});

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
	expect(report.reasons).toEqual(["incomplete_evidence"]);
	expect(report.results.baseline).toMatchObject({
		useful: 1,
		obsolete: 1,
		items: 2,
		packTokens: Math.ceil(row.rollback.off[0].length / 4),
	});
	expect(report.results.adaptive).toMatchObject({ useful: 2, suppressions: 1 });
	const saved = JSON.parse(JSON.stringify(report));
	expect(reproducePilot([row], saved)).toEqual(report);
	saved.verdict = "GO";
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

it("distinguishes observed zero repeats from missing follow-up and missing arms", () => {
	const first = fixture();
	const second = { ...fixture(), id: "second" };
	const report = run([
		{ ...first, baseline: { ...first.baseline, repeatedCorrections: 0 } },
		{
			...second,
			baseline: { ...second.baseline, repeatedCorrections: 0 },
			batch: null,
			adaptive: { ...second.adaptive, repeatedCorrections: null },
		},
	]);
	expect(report.results.baseline).toMatchObject({
		repeatedCorrections: 0,
		observedCorrectionTasks: 2,
		unknownCorrectionTasks: 0,
	});
	for (const arm of [report.results.batch, report.results.adaptive]) {
		expect(arm).toMatchObject({
			repeatedCorrections: null,
			observedRepeatedCorrections: 1,
			observedCorrectionTasks: 1,
			unknownCorrectionTasks: 1,
		});
	}
});

it("separates partial charges, missing arms and measured zero when replaying a pilot", () => {
	const first = fixture();
	const second = { ...fixture(), id: "second" };
	const input = [
		{ ...first, adaptive: { ...first.adaptive, chargesUsd: 0.25 } },
		{
			...second,
			baseline: { ...second.baseline, subscriptionEquivalentUsd: null },
			batch: null,
			adaptive: { ...second.adaptive, chargesUsd: null },
		},
	];
	const report = run(input);
	expect(report.results.baseline).toMatchObject({
		chargesUsd: 0,
		unknownCharges: 0,
		subscriptionEquivalentUsd: null,
		observedSubscriptionEquivalentUsd: 0.01,
		unknownEquivalent: 1,
	});
	expect(report.results.batch).toMatchObject({
		missing: 1,
		chargesUsd: null,
		subscriptionEquivalentUsd: null,
		observedChargesUsd: 0,
		observedSubscriptionEquivalentUsd: 0.01,
	});
	expect(report.results.adaptive).toMatchObject({
		chargesUsd: null,
		observedChargesUsd: 0.25,
		unknownCharges: 1,
		subscriptionEquivalentUsd: 0.02,
		unknownEquivalent: 0,
	});
	const saved = JSON.parse(JSON.stringify(report));
	expect(reproducePilot(input, saved)).toEqual(report);
	for (const arm of ["baseline", "batch", "adaptive"]) {
		const result = saved.results[arm];
		for (const key of ["latencyMs", "inputTokens", "outputTokens"]) {
			result[key] = result.measurementCoverage[key].observedTotal;
		}
		delete result.measurementCoverage;
	}
	expect(reproducePilot(input, saved)).toEqual(report);
	for (const arm of ["baseline", "batch", "adaptive"]) {
		const result = saved.results[arm];
		result.chargesUsd = result.observedChargesUsd;
		result.subscriptionEquivalentUsd = result.observedSubscriptionEquivalentUsd;
		delete result.observedChargesUsd;
		delete result.observedSubscriptionEquivalentUsd;
	}
	expect(reproducePilot(input, saved)).toEqual(report);
	saved.results.adaptive.chargesUsd = 0;
	expect(() => reproducePilot(input, saved)).toThrow("Pilot report mismatch");
});

it.each(["latencyMs", "inputTokens", "outputTokens"] as const)(
	"withholds GO for unknown %s without discarding the other measurements",
	(key) => {
		const row = fixture();
		const input = [row, { ...row, id: "second", adaptive: { ...row.adaptive, [key]: null } }];
		const report = run(input);
		expect(report.verdict).toBe("NO GO");
		expect(report.reasons).toEqual(["incomplete_evidence"]);
		const result = report.results.adaptive;
		for (const field of ["latencyMs", "inputTokens", "outputTokens"] as const) {
			const observedTotal = row.adaptive[field] * (field === key ? 1 : 2);
			expect(result[field]).toBe(field === key ? null : observedTotal);
			expect(result.measurementCoverage[field]).toEqual({
				observedTotal,
				unknown: Number(field === key),
			});
		}
		const saved = JSON.parse(JSON.stringify(report));
		expect(reproducePilot(input, saved)).toEqual(report);
		saved.results.adaptive[key] = 0;
		expect(() => reproducePilot(input, saved)).toThrow("Pilot report mismatch");
	},
);

it("rejects a legacy subtotal report for an input with unknown measurements", () => {
	const row = fixture();
	const input = [{ ...row, adaptive: { ...row.adaptive, inputTokens: null } }];
	const saved = JSON.parse(JSON.stringify(run(input)));
	for (const arm of ["baseline", "batch", "adaptive"]) {
		const result = saved.results[arm];
		result.inputTokens = result.measurementCoverage.inputTokens.observedTotal;
		delete result.measurementCoverage;
	}
	expect(() => reproducePilot(input, saved)).toThrow("Pilot report mismatch");
});

it("distinguishes a missing arm from a measured zero and an explicitly unknown reading", () => {
	const row = fixture();
	const report = run([
		{
			...row,
			baseline: { ...row.baseline, latencyMs: 0, inputTokens: 0, outputTokens: 0 },
			batch: null,
			adaptive: { ...row.adaptive, latencyMs: null, inputTokens: null, outputTokens: null },
		},
	]);
	for (const key of ["latencyMs", "inputTokens", "outputTokens"] as const) {
		expect(report.results.baseline[key]).toBe(0);
		expect(report.results.batch[key]).toBeNull();
		expect(report.results.adaptive[key]).toBeNull();
		expect(report.results.batch.measurementCoverage[key]).toEqual({ observedTotal: 0, unknown: 0 });
		expect(report.results.adaptive.measurementCoverage[key]).toEqual({
			observedTotal: 0,
			unknown: 1,
		});
	}
	expect(report.results.batch.missing).toBe(1);
});

it("does not report unknown charges as free when all other evidence is complete", () => {
	const row = fixture();
	const report = run([{ ...row, adaptive: { ...row.adaptive, chargesUsd: null } }]);
	expect(report.results.adaptive.chargesUsd).toBeNull();
	expect(report.verdict).toBe("NO GO");
	expect(report.reasons).toEqual(["incomplete_evidence"]);
});

it("withholds a GO when follow-up alone is unknown", () => {
	const row = fixture();
	const report = run([{ ...row, adaptive: { ...row.adaptive, repeatedCorrections: null } }]);
	expect(report.verdict).toBe("NO GO");
	expect(report.reasons).toEqual(["incomplete_evidence"]);
	expect(report.results.adaptive.repeatedCorrections).toBeNull();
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

it("blocks a new obsolete answer on a clean ordinary task despite an overall improvement", () => {
	const first = fixture();
	first.baseline = output(current, note);
	first.rollback.off = [current, note];
	first.adaptive = output(current, note, old);
	const input = [first, { ...fixture(), id: "second" }, { ...fixture(), id: "third" }];
	const report = run(input);
	expect(report.results.baseline.obsolete).toBe(2);
	expect(report.results.adaptive.obsolete).toBe(1);
	expect(report.results.batch.obsolete).toBe(3);
	expect(report.verdict).toBe("NO GO");
	expect(report.reasons).toEqual(["obsolete_gate"]);
	expect(report.obsoleteRegressions).toEqual(["current"]);
	const saved = JSON.parse(JSON.stringify(report));
	expect(reproducePilot(input, saved)).toEqual(report);
	Object.assign(saved, { verdict: "GO", reasons: [], obsoleteRegressions: [] });
	expect(() => reproducePilot(input, saved)).toThrow("Pilot report mismatch");
});

it("does not treat a missing batch result as zero obsolete items", () => {
	const first = fixture();
	first.adaptive = output(current, note, old);
	const report = run([
		{ ...first, batch: null },
		{ ...fixture(), id: "second" },
	]);
	expect(report.obsoleteRegressions).toEqual([]);
	expect(report.reasons).toEqual(["incomplete_evidence"]);
});

it("does not credit an ordinary obsolete item when the adaptive result is missing", () => {
	const row = fixture();
	const report = run([
		{ ...row, adaptive: null },
		{ ...fixture(), id: "second", adaptive: output(current, note, old) },
	]);
	expect(report.reasons).toContain("incomplete_evidence");
	expect(report.reasons).toContain("obsolete_gate");
	expect(report.obsoleteRegressions).toEqual([]);
});

it("does not use unknown batch grades as evidence of a regression", () => {
	const report = run([
		{ ...fixture(), batch: output("unknown"), adaptive: output(current, note, old) },
		{ ...fixture(), id: "second" },
	]);
	expect(report.reasons).toEqual(["incomplete_evidence"]);
	expect(report.obsoleteRegressions).toEqual([]);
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
