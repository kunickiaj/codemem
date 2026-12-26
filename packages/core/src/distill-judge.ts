import type { DistillCandidate, DistillReport } from "./distill.js";
import { type DistillRuleDrafter, stripSurroundingQuotes } from "./distill-draft.js";
import { askWhileReadable, type HeldSources, SourcesUnavailableError } from "./held-sources.js";

/**
 * B-side worthiness gate for distill candidates.
 *
 * The deterministic A-side clusters by recurrence, but recurrence alone cannot
 * distinguish a recurring lesson from recurring routine activity (releases,
 * review passes, context lookups recur by definition). An LLM judge makes that
 * call per candidate — a handful of short calls per run instead of
 * reclassifying the whole corpus.
 */

export type DistillJudgeVerdict = "lesson" | "routine" | "unjudged";

export interface DistillCandidateJudgement {
	verdict: DistillJudgeVerdict;
	/** Short model-provided justification; null when unjudged. */
	reason: string | null;
	/** Raw model output, for debugging/--json. */
	raw: string | null;
}

export interface JudgedDistillCandidate extends DistillCandidate {
	judge: DistillCandidateJudgement;
}

const MAX_EVIDENCE_FOR_PROMPT = 8;
const VERDICT_PATTERN = /^(lesson|routine)\b[\s:—–-]*(.*)$/i;

export interface DistillJudgePrompt {
	system: string;
	user: string;
}

export function buildDistillJudgePrompt(candidate: DistillCandidate): DistillJudgePrompt {
	const system = [
		"You judge whether a cluster of recurring engineering observations carries a durable lesson worth promoting into a context file (a repo AGENTS.md or user-global context).",
		"A durable lesson is a constraint, gotcha, root cause, decision with rationale, or how-something-works insight that changes how future work should be done.",
		"Routine activity is NOT a lesson, no matter how often it recurs:",
		"- release/CI/pipeline status narration",
		"- review or validation passes that found no issues",
		"- context/docs lookups and their results, even when phrased as guidance or a fallback rule",
		"- restating workflow policy that is already established",
		"- bootstrap/setup narration",
		"Judge skeptically: a true statement is not automatically a lesson — it must change how future work is done. Recurrence is evidence of routine, not of value. Default to ROUTINE when uncertain.",
		'Output exactly one line: "LESSON: <short reason>" or "ROUTINE: <short reason>".',
	].join("\n");

	const evidence = candidate.evidence
		.slice(0, MAX_EVIDENCE_FOR_PROMPT)
		.map((item) => `- ${item}`)
		.join("\n");

	const user = [
		`Scope: ${candidate.scope}`,
		`Projects: ${candidate.projects.join(", ") || "(unknown)"}`,
		`Concepts: ${candidate.concepts.join(", ") || "(none)"}`,
		`Times observed: ${candidate.recurrence}`,
		"",
		"Recurring observations:",
		evidence || "(no evidence)",
	].join("\n");

	return { system, user };
}

/** Parse a model response into a verdict; unparseable output stays unjudged. */
export function parseJudgeVerdict(text: string | null | undefined): {
	verdict: DistillJudgeVerdict;
	reason: string | null;
} {
	if (!text) return { verdict: "unjudged", reason: null };
	const firstLine = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstLine) return { verdict: "unjudged", reason: null };

	const cleaned = stripSurroundingQuotes(firstLine.replace(/^[-*+]\s+/, "")).trim();
	const match = cleaned.match(VERDICT_PATTERN);
	if (!match) return { verdict: "unjudged", reason: null };

	const verdict = match[1]?.toLowerCase() === "lesson" ? "lesson" : "routine";
	const reason = match[2]?.trim() || null;
	return { verdict, reason };
}

export async function judgeDistillCandidate(
	candidate: DistillCandidate,
	drafter: DistillRuleDrafter,
	sources: HeldSources,
): Promise<DistillCandidateJudgement> {
	const { system, user } = buildDistillJudgePrompt(candidate);
	const raw = await askWhileReadable(
		() => sources.areReadable(candidate.member_ids),
		() => drafter(system, user),
	);
	const { verdict, reason } = parseJudgeVerdict(raw);
	return { verdict, reason, raw: raw ?? null };
}

export interface DistillJudgeOptions {
	/** The members of all candidates, held since the report was made. */
	sources: HeldSources;
	/** Concurrent judge calls; candidates stay in order. */
	concurrency?: number;
}

const DEFAULT_JUDGE_CONCURRENCY = 4;

export async function judgeDistillCandidates(
	candidates: DistillCandidate[],
	drafter: DistillRuleDrafter,
	options: DistillJudgeOptions,
): Promise<JudgedDistillCandidate[]> {
	const concurrency = Math.max(1, options.concurrency ?? DEFAULT_JUDGE_CONCURRENCY);
	const results: JudgedDistillCandidate[] = new Array(candidates.length);
	let nextIndex = 0;
	const errors = new Map<DistillCandidate, unknown>();
	const workers = Array.from(
		{ length: Math.min(concurrency, candidates.length) },
		async (): Promise<void> => {
			while (true) {
				const index = nextIndex;
				nextIndex += 1;
				if (index >= candidates.length) return;
				const candidate = candidates[index];
				if (!candidate) continue;
				// A single transient failure (rate limit, timeout) must not void
				// the verdicts already collected for other candidates — mark just
				// this one unjudged and keep it (fail open, human review follows).
				let judge: DistillCandidateJudgement;
				try {
					judge = await judgeDistillCandidate(candidate, drafter, options.sources);
				} catch (error) {
					if (error instanceof SourcesUnavailableError) continue;
					errors.set(candidate, error);
					judge = { verdict: "unjudged", reason: null, raw: null };
				}
				results[index] = { ...candidate, judge };
			}
		},
	);
	await Promise.all(workers);
	const readable = candidates.flatMap((candidate, index) => {
		const judged = results[index];
		return judged && options.sources.areReadable(candidate.member_ids)
			? [{ candidate, judged }]
			: [];
	});
	// Every call failing means the judge itself is unavailable (no observer
	// configured, auth broken) — surface that to the caller's fallback path
	// instead of returning a silently all-unjudged report. An error can repeat the
	// prompt, so one of a candidate that isn't readable any more isn't used.
	const [first] = readable;
	if (first && readable.every(({ candidate }) => errors.has(candidate)))
		throw errors.get(first.candidate);
	return readable.map(({ judged }) => judged);
}

/**
 * Judge every candidate in a report and drop routine-activity clusters.
 * Unjudged candidates (model unavailable or unparseable output) are kept —
 * the report feeds a human review step, so failing open is the safe default.
 */
export async function judgeDistillReport(
	report: DistillReport,
	drafter: DistillRuleDrafter,
	options: DistillJudgeOptions,
): Promise<DistillReport> {
	const judged = await judgeDistillCandidates(report.candidates, drafter, options);
	const kept = judged.filter((item) => item.judge.verdict !== "routine");
	return {
		...report,
		candidates: kept,
		metadata: {
			...report.metadata,
			candidate_count: kept.length,
			judged: true,
			routine_filtered_count: judged.length - kept.length,
		},
	};
}

const JUDGE_ERROR_LEFT_OUT =
	"The request failed, and a memory behind it changed or isn't readable any more";

/**
 * The report without the candidates whose memories changed or aren't readable any more. A model's
 * error can repeat the text of one of them, so it's left out too. Call it right before the report is
 * printed or sent.
 */
export function withReadableCandidates(report: DistillReport, sources: HeldSources): DistillReport {
	const candidates = report.candidates.filter(({ member_ids }) => sources.areReadable(member_ids));
	if (candidates.length === report.candidates.length) return report;
	return {
		...report,
		candidates,
		metadata: {
			...report.metadata,
			candidate_count: candidates.length,
			...(report.metadata.judge_error ? { judge_error: JUDGE_ERROR_LEFT_OUT } : {}),
		},
	};
}

/** The first candidates of a report, for a caller that asked for more than it gives out. */
export function limitCandidates(report: DistillReport, limit: number): DistillReport {
	if (report.candidates.length <= limit) return report;
	return {
		...report,
		candidates: report.candidates.slice(0, limit),
		metadata: { ...report.metadata, candidate_count: limit },
	};
}
