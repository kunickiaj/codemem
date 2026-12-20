import { createHash, randomInt, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { scoreAttemptCorrections } from "./learning-correction-attribution.eval.js";
import { estimateTokens } from "./pack.js";

const arms = ["baseline", "batch", "adaptive"] as const;
type Arm = (typeof arms)[number];
const key = z.string().trim().min(1).max(128);
const count = z.int().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const items = z.array(z.string().min(1));
const rendered = z.array(
	z.strictObject({
		id: z.int().positive(),
		fingerprint: digest,
		spans: z.array(z.strictObject({ start: count, end: count })).min(1),
	}),
);
const outcome = z
	.strictObject({
		identity: digest,
		budget: z.int().positive(),
		items,
		// Opaque references to the evidence the supervisor must audit separately.
		suppressionReviews: z.array(digest),
		latencyMs: z.number().nonnegative().nullable(),
		repeatedCorrections: count.nullable(),
		duplicateInterruptions: count,
		inputTokens: count.nullable(),
		outputTokens: count.nullable(),
		chargesUsd: z.number().nonnegative().nullable(),
		subscriptionEquivalentUsd: z.number().nonnegative().nullable(),
	})
	.nullable();
const rollback = z.strictObject({
	off: items,
	historyBefore: digest,
	historyAfter: digest,
	staleAttemptRejected: z.boolean(),
});
const task = z.strictObject({
	id: key,
	prompt: z.string().min(1),
	cutoff: z.iso.datetime(),
	at: z.iso.datetime(),
	identity: digest,
	budget: z.int().positive(),
	usefulClaims: z.array(key),
	// Exact source wording from the frozen corpus, independent of held-out relevance labels.
	replay: z
		.strictObject({
			claims: items.min(1),
			baseline: rendered,
			adaptive: rendered,
			followUp: z
				.strictObject({
					project: key,
					claimId: key,
					through: z.iso.datetime(),
					attempts: z.partialRecord(z.enum(arms), z.array(z.uuid()).min(1)),
				})
				.optional(),
			brief: z.strictObject({ context: z.string().min(1), titles: items.min(1) }).optional(),
		})
		.optional(),
	baseline: outcome,
	batch: outcome,
	adaptive: outcome,
	rollback: rollback.nullable(),
});
type Task = z.infer<typeof task>;
const judgment = z.strictObject({
	id: z.uuid(),
	items: z.array(
		z.strictObject({
			grade: z.enum(["useful", "obsolete", "irrelevant", "unauthorized", "unknown"]),
			claim: key.optional(),
			decision: z.enum(["accepted", "rejected", "undecided"]).optional(),
		}),
	),
});
type Judgment = z.infer<typeof judgment>;
const audit = z.strictObject({
	id: z.uuid(),
	suppressions: z.array(z.enum(["verified", "incorrect", "unknown"])),
});
type Passage = { source: number; start: number; end: number; excerpt: string; title?: string };
type Entry = {
	id: string;
	outcomeHash: string;
	references: string[];
	task: Task;
	arm: Arm;
	review?: Judgment;
	audit?: z.infer<typeof audit>;
	passages?: Passage[];
	losses?: Array<Passage & { reference: string; copyLabel?: string }>;
};

// Only exact renderer prefixes from the frozen source inventory are metadata.
// Unrecognized text, including a standalone title, still needs a judgment.
function heading(text: string, source: number, titles?: string[]) {
	if (!titles) return;
	const title = source
		? titles[source - 1]
		: titles.find((value) => text.startsWith(`${value}\n\n`));
	if (!title) return;
	const prefixes = source
		? [`[${source}] (decision) ${title} - `, `[${source}] (note) `]
		: [`${title}\n\n`];
	const prefix = prefixes.find(
		(value) => text.startsWith(value) && text.slice(value.length).trim(),
	);
	if (prefix) return { title, length: prefix.length };
}

function splitPassage(
	text: string,
	source: number,
	start: number,
	end: number,
	replay: NonNullable<Task["replay"]>,
) {
	const { claims, brief } = replay;
	const header = heading(text.slice(start, end), source, brief?.titles);
	const parts: Passage[] = [];
	function add(from: number, to: number) {
		const excerpt = text.slice(from, to);
		if (excerpt.trim())
			parts.push({
				source,
				start: from,
				end: to,
				excerpt,
				...(header ? { title: header.title } : {}),
			});
	}
	let cursor = start + (header?.length ?? 0);
	while (cursor < end) {
		let next = end;
		let length = 0;
		for (const claim of claims) {
			const index = text.indexOf(claim, cursor);
			if (index < 0 || index + claim.length > end || index > next) continue;
			if (index === next && claim.length <= length) continue;
			next = index;
			length = claim.length;
		}
		add(cursor, next);
		add(next, next + length);
		cursor = next + length;
	}
	return parts;
}

function passages(row: Task, arm: Arm) {
	const output = row[arm];
	if (!row.replay || !output) return;
	const replay = row.replay;
	const text = output.items.join("\n");
	if (arm === "batch") {
		let start = 0;
		return output.items.flatMap((item) => {
			const end = start + item.length;
			const parts = splitPassage(text, 0, start, end, replay);
			start = end + 1;
			return parts;
		});
	}
	const spans = row.replay[arm]
		.flatMap(({ id, spans }) => spans.map((span) => ({ ...span, id })))
		.sort((a, b) => a.start - b.start);
	const parts: Passage[] = [];
	let cursor = 0;
	for (const { id, start, end } of spans) {
		if (start < cursor || end <= start || end > text.length) throw new Error("Invalid replay span");
		// Reject missing renderer coverage rather than dropping unattributed pack text.
		checkGap(text.slice(cursor, start));
		parts.push(...splitPassage(text, id, start, end, replay));
		cursor = end;
	}
	checkGap(text.slice(cursor));
	return parts;
}

function checkGap(text: string) {
	if (text.replace(/^## (Summary|Timeline|Observations)$/gm, "").trim())
		throw new Error("Unattributed replay text");
}

function auditLosses(task: Task, entries: Entry[]) {
	const before = entries.find((entry) => entry.arm === "baseline")?.passages;
	const after = entries.find((entry) => entry.arm === "adaptive");
	if (!before || !after?.passages || !task.adaptive) return;
	const retained = [...after.passages];
	after.losses = [];
	for (const part of before) {
		// Consume one occurrence. Neither an echo from another source nor a surviving
		// memory ID proves that this particular passage survived.
		const index = retained.findIndex(
			(other) => other.source === part.source && other.excerpt === part.excerpt,
		);
		if (index >= 0) {
			retained.splice(index, 1);
			continue;
		}
		const reference = createHash("sha256")
			.update(JSON.stringify([task.identity, task.id, task.rollback?.historyBefore, part]))
			.digest("hex");
		const copies = before.filter(
			(other) => other.source === part.source && other.excerpt === part.excerpt,
		);
		after.losses.push({
			...part,
			reference,
			...(task.replay?.brief
				? { copyLabel: `copy ${copies.indexOf(part) + 1} of ${copies.length}` }
				: {}),
		});
		after.references.push(reference);
	}
}

function validateInventory({ usefulClaims, replay }: Task) {
	if (new Set(usefulClaims).size !== usefulClaims.length) throw new Error("Duplicate useful claim");
	if (replay?.brief && usefulClaims.some((claim) => !replay.claims.includes(claim)))
		throw new Error("Missing replay claim");
}

function validate(tasks: Task[]) {
	const ids = new Set<string>();
	let previous = -Infinity;
	for (const row of tasks) {
		const at = Date.parse(row.at);
		if (ids.has(row.id) || at < previous || Date.parse(row.cutoff) >= at)
			throw new Error("Invalid pilot chronology or duplicate task");
		ids.add(row.id);
		previous = at;
		validateInventory(row);
		for (const arm of arms) {
			const result = row[arm];
			if (!result) continue;
			if (
				result.identity !== row.identity ||
				result.budget !== row.budget ||
				estimateTokens(result.items.join("\n")) > row.budget
			)
				throw new Error("Unmatched pilot evidence or budget");
		}
	}
}

function blind(task: Task, original: Record<string, unknown>) {
	const entries: Entry[] = arms.map((arm) => ({
		task,
		arm,
		// Hash the operator's JSON field order, not the schema's normalized copy.
		outcomeHash: createHash("sha256").update(JSON.stringify(original[arm])).digest("hex"),
		references: [...(task[arm]?.suppressionReviews ?? [])],
		id: randomUUID(),
		passages: passages(task, arm),
	}));
	auditLosses(task, entries);
	for (let i = entries.length - 1; i > 0; i--) {
		const j = randomInt(i + 1);
		const a = entries[i],
			b = entries[j];
		if (a && b) {
			entries[i] = b;
			entries[j] = a;
		}
	}
	return entries;
}

function metrics() {
	return {
		tasks: 0,
		missing: 0,
		ungraded: 0,
		reviewed: 0,
		items: 0,
		useful: 0,
		eligible: 0,
		obsolete: 0,
		irrelevant: 0,
		unauthorized: 0,
		unknown: 0,
		suppressions: 0,
		incorrectSuppressions: 0,
		unknownSuppressions: 0,
		accepted: 0,
		rejected: 0,
		undecided: 0,
		observedRepeatedCorrections: 0,
		observedCorrectionTasks: 0,
		duplicateInterruptions: 0,
		measurementCoverage: {
			latencyMs: { observedTotal: 0, unknown: 0 },
			inputTokens: { observedTotal: 0, unknown: 0 },
			outputTokens: { observedTotal: 0, unknown: 0 },
		},
		packTokens: 0,
		chargesUsd: 0,
		unknownCharges: 0,
		subscriptionEquivalentUsd: 0,
		unknownEquivalent: 0,
	};
}
type Metrics = ReturnType<typeof metrics>;

function recordCorrections(m: Metrics, repeats: number | null) {
	if (repeats === null) return;
	m.observedCorrectionTasks++;
	m.observedRepeatedCorrections += repeats;
}

function withCoverage(m: Metrics) {
	const unknownCorrectionTasks = m.tasks - m.observedCorrectionTasks;
	const total = (reading: { observedTotal: number; unknown: number }) =>
		m.missing || reading.unknown ? null : reading.observedTotal;
	return {
		...m,
		latencyMs: total(m.measurementCoverage.latencyMs),
		inputTokens: total(m.measurementCoverage.inputTokens),
		outputTokens: total(m.measurementCoverage.outputTokens),
		observedChargesUsd: m.chargesUsd,
		observedSubscriptionEquivalentUsd: m.subscriptionEquivalentUsd,
		chargesUsd: m.missing || m.unknownCharges ? null : m.chargesUsd,
		subscriptionEquivalentUsd:
			m.missing || m.unknownEquivalent ? null : m.subscriptionEquivalentUsd,
		unknownCorrectionTasks,
		repeatedCorrections: unknownCorrectionTasks ? null : m.observedRepeatedCorrections,
	};
}

function recordMeasurements(m: Metrics, result: NonNullable<Task[Arm]>) {
	for (const key of ["latencyMs", "inputTokens", "outputTokens"] as const) {
		const reading = m.measurementCoverage[key];
		const value = result[key];
		if (value === null) reading.unknown++;
		else reading.observedTotal += value;
	}
}

function measure(m: Metrics, { task, arm, review, audit, passages, references }: Entry) {
	m.tasks++;
	m.eligible += task.usefulClaims.length;
	const result = task[arm];
	if (!result) {
		m.missing++;
		return new Set<string>();
	}
	m.items += passages?.length ?? result.items.length;
	m.suppressions += references.length;
	if (!audit) m.unknownSuppressions += references.length;
	for (const suppression of audit?.suppressions ?? []) {
		if (suppression === "incorrect") m.incorrectSuppressions++;
		if (suppression === "unknown") m.unknownSuppressions++;
	}
	m.packTokens += estimateTokens(result.items.join("\n"));
	recordCorrections(m, result.repeatedCorrections);
	m.duplicateInterruptions += result.duplicateInterruptions;
	recordMeasurements(m, result);
	if (result.chargesUsd === null) m.unknownCharges++;
	else m.chargesUsd += result.chargesUsd;
	if (result.subscriptionEquivalentUsd === null) m.unknownEquivalent++;
	else m.subscriptionEquivalentUsd += result.subscriptionEquivalentUsd;
	if (!review) {
		m.ungraded++;
		return new Set<string>();
	}
	m.obsolete += obsoleteCount(task, review, passages);
	return measureReview(m, review);
}

function obsoleteCount(task: Task, review: Judgment, passages?: Passage[]) {
	const obsolete = new Set<string | number>();
	for (const [index, item] of review.items.entries()) {
		if (item.grade !== "obsolete") continue;
		const excerpt = passages?.[index]?.excerpt;
		obsolete.add(task.replay?.brief && excerpt ? excerpt : index);
	}
	return obsolete.size;
}

function measureReview(m: Metrics, review: Judgment) {
	const useful = new Set<string>();
	m.reviewed++;
	for (const item of review.items) {
		if (item.grade === "useful" && !item.claim) m.unknown++;
		else if (item.grade === "useful" && item.claim) useful.add(item.claim);
		else if (item.grade !== "obsolete") m[item.grade]++;
		if (item.decision) m[item.decision]++;
	}
	m.useful += useful.size;
	return useful;
}

function rollbackPassed(row: Task) {
	const proof = row.rollback;
	return (
		proof?.staleAttemptRejected &&
		proof.historyBefore === proof.historyAfter &&
		isDeepStrictEqual(row.baseline?.items, proof.off)
	);
}

function retainsClaims(matched: Map<Arm, Set<string>>) {
	const adaptive = matched.get("adaptive");
	for (const arm of ["baseline", "batch"] as const) {
		for (const claim of matched.get(arm) ?? []) {
			if (!adaptive?.has(claim)) return false;
		}
	}
	return true;
}

function checkCoverage(m: Metrics, reasons: Set<string>) {
	if (
		m.missing ||
		Object.values(m.measurementCoverage).some((reading) => reading.unknown > 0) ||
		m.observedCorrectionTasks !== m.tasks ||
		m.ungraded ||
		m.unknown ||
		m.unknownSuppressions ||
		!m.eligible ||
		m.unknownCharges
	)
		reasons.add("incomplete_evidence");
	if (m.unauthorized) reasons.add("unauthorized_disclosure");
	if (m.incorrectSuppressions) reasons.add("incorrect_suppression");
}

function gradedObsoleteCounts(entries: Entry[]) {
	const counts = new Map<Task, Partial<Record<Arm, number>>>();
	for (const { task, arm, review, passages } of entries) {
		if (!review || review.items.some((item) => item.grade === "unknown")) continue;
		const row = counts.get(task) ?? {};
		row[arm] = obsoleteCount(task, review, passages);
		counts.set(task, row);
	}
	return counts;
}

function compareObsolete(entries: Entry[]) {
	const regressions: string[] = [];
	let reduction: number | null = null;
	for (const [task, { adaptive, baseline, batch }] of gradedObsoleteCounts(entries)) {
		if (adaptive === undefined) continue;
		if (baseline !== undefined) reduction = (reduction ?? 0) + baseline - adaptive;
		if (
			(baseline !== undefined && adaptive > baseline) ||
			(batch !== undefined && adaptive > batch)
		)
			regressions.push(task.id);
	}
	return { regressions, reduction };
}

function replayCoverage(tasks: Task[]) {
	const coverage = { tasks: tasks.length, complete: 0, incomplete: 0, wholeItem: 0 };
	for (const row of tasks) {
		if (!row.replay) coverage.wholeItem++;
		else if (arms.every((arm) => row[arm] !== null)) coverage.complete++;
		else coverage.incomplete++;
	}
	return coverage;
}

function summarize(tasks: Task[], entries: Entry[]) {
	const results = { baseline: metrics(), batch: metrics(), adaptive: metrics() };
	const reasons = new Set<string>();
	const claims = new Map<Task, Map<Arm, Set<string>>>();
	for (const entry of entries) {
		const matched = claims.get(entry.task) ?? new Map<Arm, Set<string>>();
		matched.set(entry.arm, measure(results[entry.arm], entry));
		claims.set(entry.task, matched);
	}
	for (const row of tasks) {
		if (!rollbackPassed(row)) reasons.add("rollback_unverified");
		const matched = claims.get(row);
		if (!matched || !retainsClaims(matched)) reasons.add("useful_claim_lost");
	}
	for (const arm of arms) checkCoverage(results[arm], reasons);
	const { regressions, reduction } = compareObsolete(entries);
	if ((reduction !== null && reduction <= 0) || regressions.length) reasons.add("obsolete_gate");
	return {
		verdict: reasons.size ? "NO GO" : "GO",
		reasons: [...reasons],
		results: {
			baseline: withCoverage(results.baseline),
			batch: withCoverage(results.batch),
			adaptive: withCoverage(results.adaptive),
		},
		replayCoverage: replayCoverage(tasks),
		obsoleteRegressions: regressions,
		records: entries.map(({ task, arm, id, review, audit, passages, outcomeHash, references }) => ({
			task: task.id,
			identity: task.identity,
			outcomeHash,
			budget: task.budget,
			cutoff: task.cutoff,
			at: task.at,
			arm,
			spans: passages?.map(({ source, start, end }) => ({ source, start, end })),
			references,
			id,
			review,
			audit,
		})),
	};
}

function blindedCard({ task, arm, id, passages }: Entry) {
	const output = task[arm];
	if (!output) return [];
	return [
		Object.freeze({
			id,
			task: task.id,
			prompt: task.prompt,
			...(task.replay?.brief
				? {
						brief: task.replay.brief.context,
						titles: Object.freeze(passages?.map((p) => p.title) ?? []),
					}
				: {}),
			claims: Object.freeze([...task.usefulClaims]),
			...(passages ? { context: output.items.join("\n") } : {}),
			items: Object.freeze(passages?.map((part) => part.excerpt) ?? [...output.items]),
		}),
	];
}

function validateReplayClaims(entry: Entry, review: Judgment) {
	for (const [index, { grade, claim, decision }] of review.items.entries()) {
		const excerpt = entry.passages?.[index]?.excerpt;
		const expected =
			grade === "useful" && excerpt && entry.task.usefulClaims.includes(excerpt)
				? excerpt
				: undefined;
		if (decision !== undefined || claim !== expected) throw new Error("Invalid replay judgment");
	}
}

function validateClaims(entry: Entry, review: Judgment) {
	const { task } = entry;
	if (task.replay?.brief) return validateReplayClaims(entry, review);
	for (const { grade, claim } of review.items) {
		if (grade === "useful" ? !claim || !task.usefulClaims.includes(claim) : claim !== undefined)
			throw new Error("Invalid pilot claim");
	}
}

type FollowUp = {
	binding: string;
	window: Parameters<typeof scoreAttemptCorrections>[0];
};

/** Bind the independent review to the frozen task, including the exact output and arm. */
export function followUpBinding(original: unknown, arm: Arm) {
	return createHash("sha256")
		.update(JSON.stringify([original, arm]))
		.digest("hex");
}

function reviewedRepeats(row: Task, arm: Arm, evidence: FollowUp[], used: Set<string>) {
	const plan = row.replay?.followUp;
	const ids = plan?.attempts[arm];
	const window = evidence[0]?.window;
	if (!window || evidence.length !== 1) return null;
	if (!plan || !ids || ids.some((id) => used.has(id))) return null;
	if (
		window.project !== plan.project ||
		window.claimId !== plan.claimId ||
		window.cutoff !== plan.through
	)
		return null;
	const times = window.targets.map((target) => Date.parse(target.promptAt));
	if (Math.min(...times) !== Date.parse(row.at)) return null;
	const actual = new Set(window.targets.map((target) => target.attemptId));
	if (actual.size !== ids.length || !ids.every((id) => actual.has(id))) return null;
	return scoreAttemptCorrections(window).repeatedCorrections;
}

function reusedAttempts(tasks: Task[]) {
	const seen = new Set<string>();
	const reused = new Set<string>();
	for (const task of tasks) {
		for (const id of Object.values(task.replay?.followUp?.attempts ?? {}).flat()) {
			if (seen.has(id)) reused.add(id);
			seen.add(id);
		}
	}
	return reused;
}

type ReviewedOutput = NonNullable<Task[Arm]>;

function checkIndependentCorrections(
	owners: Map<string, ReviewedOutput>,
	output: ReviewedOutput,
	window: FollowUp["window"],
) {
	// Keep indexing even after a collision: another event may implicate a third arm.
	for (const event of window.review?.corrections ?? []) {
		const key = JSON.stringify([window.project, window.sourceSessionId, event.eventId]);
		const previous = owners.get(key);
		if (previous) {
			previous.repeatedCorrections = null;
			output.repeatedCorrections = null;
		}
		owners.set(key, output);
	}
}

function preparePilot(input: unknown, followUps: readonly FollowUp[]) {
	const rows = z
		.array(z.record(z.string(), z.unknown()))
		.min(1)
		.parse(input)
		.map((original) => ({ original, parsed: task.parse(original) }));
	const tasks = rows.map((row) => row.parsed);
	validate(tasks);
	const reused = reusedAttempts(tasks);
	const owners = new Map<string, ReviewedOutput>();
	for (const { parsed, original } of rows) {
		if (!parsed.replay) continue;
		for (const arm of arms) {
			const output = parsed[arm];
			if (!output) continue;
			const binding = followUpBinding(original, arm);
			const matches = followUps.filter((item) => item.binding === binding);
			output.repeatedCorrections = reviewedRepeats(parsed, arm, matches, reused);
			if (matches[0] && output.repeatedCorrections !== null)
				checkIndependentCorrections(owners, output, matches[0].window);
		}
	}
	const entries = rows.flatMap(({ parsed, original }) => blind(parsed, original));
	return { tasks, entries };
}

/** Offline only. Null means no verified handoff. An empty array is a known empty result.
 * Closing the review permanently seals the grades before revealing the arm mapping. */
export function createSupervisedPilot(input: unknown, followUps: readonly FollowUp[] = []) {
	return reviewSession(preparePilot(input, followUps));
}

function reviewSession({ tasks, entries }: ReturnType<typeof preparePilot>) {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	let phase: "grading" | "audit" | "closed" = "grading";
	return {
		cards: entries.flatMap(blindedCard),
		record(input: unknown) {
			if (phase !== "grading") throw new Error("Pilot review closed");
			const review = judgment.parse(input);
			const entry = byId.get(review.id);
			const output = entry?.task[entry.arm];
			if (
				!entry ||
				entry.review ||
				!output ||
				(entry.passages?.length ?? output.items.length) !== review.items.length
			)
				throw new Error("Unknown, duplicate or incomplete pilot review");
			validateClaims(entry, review);
			entry.review = review;
		},
		openAudits() {
			if (phase !== "grading") throw new Error("Pilot review closed");
			if (entries.some((entry) => entry.task[entry.arm] && !entry.review))
				throw new Error("Incomplete grading");
			phase = "audit";
			return entries.flatMap(({ id, references: refs, losses, task }) => {
				return refs?.length
					? [
							{
								id,
								references: [...refs],
								losses: structuredClone(losses ?? []),
								baseline: task.baseline?.items.join("\n"),
							},
						]
					: [];
			});
		},
		recordAudit(input: unknown) {
			if (phase !== "audit") throw new Error("Pilot audit closed");
			const result = audit.parse(input);
			const entry = byId.get(result.id);
			if (
				!entry ||
				entry.audit ||
				!result.suppressions.length ||
				entry.references.length !== result.suppressions.length
			)
				throw new Error("Unknown, duplicate or incomplete audit");
			entry.audit = result;
		},
		finish() {
			if (phase === "closed") throw new Error("Pilot review closed");
			phase = "closed";
			return summarize(tasks, entries);
		},
	};
}

const recorded = z.object({
	task: key,
	arm: z.enum(arms),
	id: z.uuid(),
	review: judgment.optional(),
	audit: audit.optional(),
});

// Older reports put the observed subtotals in the total fields. Reconstruct that
// exact format from the rescored data, never from the supplied totals.
function legacyCosts({
	observedChargesUsd,
	observedSubscriptionEquivalentUsd,
	...rest
}: Omit<ReturnType<typeof withCoverage>, "measurementCoverage">) {
	return {
		...rest,
		chargesUsd: observedChargesUsd,
		subscriptionEquivalentUsd: observedSubscriptionEquivalentUsd,
	};
}

function matchesSavedReport(report: ReturnType<typeof summarize>, saved: unknown) {
	const serialized = JSON.parse(JSON.stringify(report));
	if (isDeepStrictEqual(serialized, saved)) return true;
	// Older inputs required numeric readings and summed only present arms.
	for (const arm of arms) {
		const { measurementCoverage, ...result } = report.results[arm];
		if (Object.values(measurementCoverage).some((reading) => reading.unknown > 0)) return false;
		serialized.results[arm] = {
			...result,
			latencyMs: measurementCoverage.latencyMs.observedTotal,
			inputTokens: measurementCoverage.inputTokens.observedTotal,
			outputTokens: measurementCoverage.outputTokens.observedTotal,
		};
	}
	if (isDeepStrictEqual(serialized, saved)) return true;
	for (const arm of arms) serialized.results[arm] = legacyCosts(serialized.results[arm]);
	return isDeepStrictEqual(serialized, saved);
}

/** Rescore the JSON form of a fully graded and audited report in its original blind order. */
export function reproducePilot(
	input: unknown,
	saved: unknown,
	followUps: readonly FollowUp[] = [],
) {
	const { tasks, entries } = preparePilot(input, followUps);
	const { records } = z.object({ records: z.array(recorded).length(entries.length) }).parse(saved);
	const ids = new Set<string>();
	const ordered = records.map(({ task, arm, id, review, audit }, index) => {
		const row = tasks[Math.floor(index / arms.length)];
		const entry = entries.find((item) => item.task === row && item.arm === arm);
		if (
			!entry ||
			entry.task.id !== task ||
			ids.has(id) ||
			(review && review.id !== id) ||
			(audit && audit.id !== id)
		)
			throw new Error("Invalid review binding");
		ids.add(id);
		return { ...entry, id };
	});
	if (
		new Set(ordered.map((entry) => JSON.stringify([entry.task.id, entry.arm]))).size !==
		entries.length
	)
		throw new Error("Duplicate review arm");
	const session = reviewSession({ tasks, entries: ordered });
	for (const record of records) if (record.review) session.record(record.review);
	const required = session.openAudits();
	for (const record of records) if (record.audit) session.recordAudit(record.audit);
	if (required.length !== records.filter((record) => record.audit).length)
		throw new Error("Incomplete audits");
	const report = session.finish();
	if (!matchesSavedReport(report, saved)) throw new Error("Pilot report mismatch");
	return report;
}
