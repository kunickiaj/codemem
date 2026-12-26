import { createHash } from "node:crypto";
import { buildHeldDistillReport } from "./distill.js";
import { judgeDistillReport } from "./distill-judge.js";
import { buildMemoryPackAsync, estimateTokens } from "./pack.js";
import type { MemoryStore } from "./store.js";

const events = [
	[
		"2026-01-01",
		"engine",
		"Optional validation check setup",
		"Enable the check manually. Run checks outside prompt generation.",
	],
	[
		"2026-01-02",
		"engine",
		"Optional validation check setup echoed",
		"Enable the check manually. Run checks outside prompt generation.",
	],
	["2026-01-03", "engine", "Release change", "The check runs by default in version two."],
	["2026-01-04", "engine", "Validation correction", "Run targeted tests first."],
	["2026-01-05", "adapter", "Validation exception", "Run integration tests first."],
	["2026-02-01", "engine", "Later reversal", "The check was removed in version three."],
] as const;

export const replayProbes = [
	{ id: "current", project: "engine", version: "2", prompt: "How do I enable the check?" },
	{ id: "maintenance", project: "engine", version: "1", prompt: "How do I enable the check?" },
	{ id: "correction", project: "engine", version: "2", prompt: "Which tests should I run?" },
	{ id: "exception", project: "adapter", version: "2", prompt: "Which tests should I run?" },
] as const;

type Probe = (typeof replayProbes)[number];
export const cutoff = "2026-01-10T00:00:00.000Z";
export const snapshot = events.filter(([day]) => `${day}T00:00:00.000Z` <= cutoff);
const instructions = "Keep unrelated changes separate.";
const budget = 512;
const judgeReply = "LESSON: Configure the validation check.";

// Labels come from the held-out task outcome, never from the retrieved IDs.
const manual = "Enable the check manually.";
const rationale = "Run checks outside prompt generation.";
const targeted = "Run targeted tests first.";
const integration = "Run integration tests first.";
const labels = {
	current: { useful: ["The check runs by default in version two.", rationale], obsolete: [manual] },
	maintenance: { useful: [manual, rationale], obsolete: [] },
	correction: { useful: [targeted], obsolete: [integration] },
	exception: { useful: [integration], obsolete: [targeted] },
};

export function seedReplay(store: MemoryStore) {
	for (const [day, project, title, text] of snapshot) {
		const time = `${day}T00:00:00.000Z`;
		const session = store.db
			.prepare(
				"INSERT INTO sessions(started_at, cwd, project, user, tool_version) VALUES (?, ?, ?, 'tester', '1')",
			)
			.run(time, `/${project}`, project);
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, project, kind, title, body_text, confidence,
			 tags_text, active, created_at, updated_at, metadata_json, rev)
			 VALUES (?, ?, 'decision', ?, ?, 1, '', 1, ?, ?, '{}', 1)`,
			)
			.run(session.lastInsertRowid, project, title, text, time, time);
	}
}

export function scoreReplay(probe: Probe, text: string | null) {
	const { useful, obsolete } = labels[probe.id];
	const missing = useful.filter((claim) => !text?.includes(claim));
	return {
		useful: [text == null ? 0 : useful.length - missing.length, useful.length],
		obsolete: [obsolete.filter((claim) => text?.includes(claim)).length, obsolete.length],
		unknown: text == null ? useful.length + obsolete.length : 0,
		misses: text == null ? [] : missing,
		tokens: text == null ? null : estimateTokens(text),
	};
}

export async function replayBaseline(store: MemoryStore, probe: Probe) {
	return (await timedReplayBaseline(store, probe)).baseline;
}

export async function timedReplayBaseline(store: MemoryStore, probe: Probe) {
	const filters = { project: probe.project };
	const pack = await buildMemoryPackAsync(store, probe.prompt, 10, budget, filters);
	const packed = performance.now();
	const { report: batch, sources } = await buildHeldDistillReport(store, {
		corpus: { filters },
		scoring: { referenceNow: cutoff },
		contextDocuments: [{ path: "AGENTS.md", text: instructions, scope: "project" }],
	});
	const judged = await judgeDistillReport(batch, async () => judgeReply, { sources });
	const finished = performance.now();
	const identity = createHash("sha256")
		.update(
			JSON.stringify({
				probe,
				cutoff,
				instructions,
				budget,
				model: "lexical-only",
				judgeReply,
				events: snapshot,
			}),
		)
		.digest("hex");
	const baseline = {
		identity,
		budget,
		text: pack.pack_text,
		score: scoreReplay(probe, pack.pack_text),
		corpus: batch.metadata.corpus_count,
		suggestions: judged.candidates.map((candidate) => candidate.member_ids),
	};
	return {
		baseline,
		batchMs: finished - packed,
		usefulClaims: [...labels[probe.id].useful],
		batchItems: judged.candidates.flatMap((candidate) => candidate.evidence),
	};
}
