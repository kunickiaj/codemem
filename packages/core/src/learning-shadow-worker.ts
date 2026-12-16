import { isDeepStrictEqual } from "node:util";
import {
	beginLearningAccess,
	type LearningObservationProof,
	type LearningScanPosition,
	type LearningSourceProof,
	type LearningSourceRevision,
} from "./learning-access.js";
import {
	extractLearningSignals,
	type LearningCandidate,
	type LearningEventLink,
} from "./learning-signals.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Access = ReturnType<typeof beginLearningAccess>;
type Revision = NonNullable<ReturnType<Access["nextRevision"]>>;
type Decision = "record" | "skip" | "unavailable";
type Stop = "cancelled" | "budget_exhausted";
type Status = Stop | "disabled" | "caught_up" | "provider_pending" | "retry_exhausted" | "conflict";
type Contribution = {
	kind: "recorded" | "skipped" | "unknown";
	binding: LearningSourceProof | LearningObservationProof;
};
type Attempt =
	| { decision: "ignore" }
	| { decision: "unknown"; binding: LearningObservationProof }
	| { decision: "record" | "skip"; binding: LearningSourceProof }
	| { decision: "retry"; binding: LearningSourceProof; retry: Retry }
	| { decision: "wait"; binding: LearningSourceProof; retry: Retry };

const PROCESSOR = "shadow-revisions-v1";
const MAX_EXCERPT = 16_384;
const MAX_LINKS = 32;

export interface LearningShadowOptions {
	enabled?: boolean;
	repositoryIdentity: string;
	/** Starts under the access lock. Return promptly and keep asynchronous work local. */
	provider?: (text: string, signal: AbortSignal) => Decision | Promise<Decision>;
	/** Trusted acts, supplied separately from observation text and observer output. */
	trustedLinks?: (revision: Readonly<LearningSourceRevision>) => readonly LearningEventLink[];
	batchSize?: number;
	maxRuntimeMs?: number;
	resumeExhausted?: boolean;
	now?: () => number;
	signal?: AbortSignal;
}

type Budget = { rows: number; signal: AbortSignal; stop: () => Stop | undefined };
type Retry = { id: number; rev: number; failures: number; at?: number };
type Cursor = { after: LearningScanPosition | null; retry?: Retry };
type Progress = { generation: number; cursor: Cursor; restart?: boolean };

function savedProgress(access: Access): Progress {
	const saved = access.readCheckpoint(PROCESSOR);
	return {
		generation: saved?.generation ?? 0,
		cursor: saved?.cursorKey ? JSON.parse(saved.cursorKey) : { after: null },
		restart: saved?.cursorKey === null,
	};
}

function claimKey({ memoryImportKey, memoryRev }: LearningSourceRevision) {
	return JSON.stringify([PROCESSOR, memoryImportKey, memoryRev]);
}

function exactAct(
	observation: LearningCandidate["observation"],
	links: readonly LearningEventLink[],
) {
	const [link, ...others] = links.filter(({ span }) => span.memoryRev === observation.rev);
	if (!link || others.some((other) => !isDeepStrictEqual(link, other))) return;
	const { span, eventId, rootInteractionId, excerpt } = link;
	if (excerpt.length > MAX_EXCERPT || span.end - span.start !== excerpt.length) return;
	if (
		[eventId, rootInteractionId].some(
			(id) => !id || id.includes("\0") || Buffer.from(id).toString() !== id,
		)
	)
		return;
	const {
		signals: [signal],
		independentRoots,
	} = extractLearningSignals([{ observation, span, text: excerpt, eventId }], [link]);
	if (signal && independentRoots.length === 1) return { signal, excerpt };
}

async function askProvider(
	provider: LearningShadowOptions["provider"],
	text: string,
	signal: AbortSignal,
): Promise<Decision> {
	if (!provider || signal.aborted) return "unavailable";
	const { promise, resolve } = Promise.withResolvers<Decision>();
	const abort = () => resolve("unavailable");
	signal.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([promise, provider(text, signal)]);
	} catch {
		// Provider diagnostics may contain excerpts.
		return "unavailable";
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

function retryFor(cursor: Cursor, revision: Revision) {
	const { retry } = cursor;
	if (retry?.id === revision.id && retry.rev === revision.memoryRev) return retry;
}

function nextRetry(revision: Revision, now: number, previous?: Retry): Retry {
	const failures = previous?.at === undefined ? 1 : previous.failures + 1;
	const at = failures < 8 ? now + Math.min(1_000 * 2 ** (failures - 1), 60_000) : undefined;
	return { id: revision.id, rev: revision.memoryRev, failures, at };
}

function waits(retry: Retry | undefined, options: LearningShadowOptions) {
	if (!retry) return false;
	return retry.at === undefined ? !options.resumeExhausted : (options.now ?? Date.now)() < retry.at;
}

async function attempt(
	access: Access,
	revision: Revision,
	options: LearningShadowOptions,
	budget: Budget,
	retry: Retry | undefined,
): Promise<Attempt> {
	const { memoryImportKey, memoryRev } = revision;
	const sourceRef = { memoryImportKey, memoryRev };
	const read = access.readObservation(sourceRef);
	if (!read) return { decision: "ignore" };
	const supplied = options.trustedLinks?.(sourceRef) ?? [];
	if (supplied.length > MAX_LINKS) return { decision: "ignore" };
	const links = supplied.filter((link) => link.span.memoryImportKey === memoryImportKey);
	const act = exactAct(read.observation, links);
	if (!act) {
		const lineages = links.map(({ eventId, rootInteractionId }) => ({
			eventId,
			rootInteractionId,
		}));
		return { decision: "unknown", binding: { ...sourceRef, stamp: read.stamp, lineages } };
	}
	const waiting = waits(retry, options);
	const provider = options.provider;
	const handoff = access.startAttestedSource(act.signal, act.excerpt, (text, binding) => {
		const response = waiting || budget.stop() ? null : askProvider(provider, text, budget.signal);
		return { binding, response };
	});
	if (!handoff) return { decision: "ignore" };
	const decision = handoff.response ? await handoff.response : null;
	if (budget.stop()) return { decision: "ignore" };
	const { binding } = handoff;
	if (waiting && retry) return { decision: "wait", binding, retry };
	if (decision === "record" || decision === "skip") return { decision, binding };
	const now = (options.now ?? Date.now)();
	return { decision: "retry", binding, retry: nextRetry(revision, now, retry) };
}

type Committable = Exclude<Attempt, { decision: "wait" }>;
type Advance = NonNullable<Parameters<Access["write"]>[0]["checkpoint"]>;

function persist(
	access: Access,
	key: string,
	work: Committable,
	checkpoint: Advance,
): Contribution | undefined | null {
	try {
		switch (work.decision) {
			case "record": {
				const { source, proof } = work.binding;
				access.write({
					claim: { claimKey: key, claimRev: source.span.memoryRev, source },
					evidence: [{ stance: "supports", source }],
					sourceProofs: [proof],
					checkpoint,
				});
				return { kind: "recorded", binding: work.binding };
			}
			case "ignore":
				access.writeCheckpoint(checkpoint);
				return;
			case "retry":
				access.writeCheckpoint(checkpoint, work.binding);
				return;
			default:
				if (!access.writeCheckpoint(checkpoint, work.binding, { remember: true })) return;
				return { kind: work.decision === "skip" ? "skipped" : "unknown", binding: work.binding };
		}
	} catch (error) {
		if (!(error instanceof Error) || error.message !== "learning_sources_unavailable") throw error;
		return null;
	}
}

function checkpoint(progress: Progress, cursor: Cursor, scanned?: Revision): Advance {
	return {
		processorKey: PROCESSOR,
		expectedGeneration: progress.generation,
		cursorKey: JSON.stringify(cursor),
		scanned,
	};
}

function conflict(error: unknown) {
	return error instanceof Error && error.message === "learning_checkpoint_conflict";
}

function save(
	access: Access,
	revision: Revision,
	key: string,
	work: Committable,
	previous: Progress,
) {
	const advance = (progress: Progress, cursor: Cursor) => {
		const retry = work.decision === "retry" ? work.retry : undefined;
		const next = retry ? { ...progress.cursor, retry } : cursor;
		const done = persist(access, key, work, checkpoint(progress, next, revision));
		const unavailable = done === null;
		if (unavailable) access.writeCheckpoint(checkpoint(progress, cursor, revision));
		return {
			generation: progress.generation + 1,
			cursor: unavailable ? cursor : next,
			done,
			pending: unavailable ? undefined : retry,
		};
	};
	const retry = retryFor(previous.cursor, revision) ? undefined : previous.cursor.retry;
	try {
		return advance(previous, { after: [revision.updatedAt, revision.id], retry });
	} catch (error) {
		if (!conflict(error)) throw error;
		const fresh = savedProgress(access);
		if (fresh.generation === previous.generation || !fresh.restart) throw error;
		// Global erasure can reset this checkpoint even if this source is still permitted.
		// Commit under the new generation without swallowing the restart or resending the excerpt.
		return advance(fresh, { after: null });
	}
}

type Wait = { binding: LearningSourceProof; retry: Retry };

function currentCoverage(access: Access, rows: Contribution[], wait?: Wait) {
	const coverage = { recorded: 0, skipped: 0, unknown: 0, verified: 0 };
	const current = access.currentContributions<Contribution | Wait>(wait ? [...rows, wait] : rows);
	for (const row of current) {
		if (!("kind" in row)) continue;
		const { kind } = row;
		coverage[kind]++;
		if (kind !== "unknown") coverage.verified++;
	}
	return { coverage, waiting: wait && current.includes(wait) ? wait.retry : undefined };
}

function summary(access: Access, rows: Contribution[], status: Status) {
	return { status, coverage: currentCoverage(access, rows).coverage };
}

async function advanceOne(
	access: Access,
	options: LearningShadowOptions,
	budget: Budget,
	progress: Progress,
	counted: Contribution[],
) {
	const revision = access.nextRevision(progress.cursor.after);
	if (!revision) return { status: "caught_up" } as const;
	const key = claimKey(revision);
	const work = access.select(key).length
		? ({ decision: "ignore" } as const)
		: await attempt(access, revision, options, budget, retryFor(progress.cursor, revision));
	const status = budget.stop();
	if (status) return { status };
	if (work.decision === "wait") return { progress, wait: work };
	const saved = save(access, revision, key, work, progress);
	if (saved.done) counted.push(saved.done);
	const wait = saved.pending && work.decision === "retry" ? work : undefined;
	return { progress: saved, wait };
}

function finishWait(access: Access, counted: Contribution[], wait?: Wait) {
	if (!wait) return;
	const { coverage, waiting } = currentCoverage(access, counted, wait);
	if (!waiting) return;
	if (waiting.at === undefined) return { status: "retry_exhausted" as const, coverage };
	return { status: "provider_pending" as const, coverage, retryAt: waiting.at };
}

function checkBudget(access: Access, counted: Contribution[], budget: Budget) {
	const stop = budget.stop();
	if (stop) return summary(access, counted, stop);
	if (counted.length < budget.rows) return;
	const max = summary(access, counted, "budget_exhausted");
	if (max.coverage.verified + max.coverage.unknown >= budget.rows) return max;
}

async function runBatch(access: Access, options: LearningShadowOptions, budget: Budget) {
	let progress = savedProgress(access);
	const counted: Contribution[] = [];
	try {
		while (true) {
			const stop = checkBudget(access, counted, budget);
			if (stop) return stop;
			const next = await advanceOne(access, options, budget, progress, counted);
			if (!next.progress) return summary(access, counted, next.status);
			progress = next.progress;
			const waiting = finishWait(access, counted, next.wait);
			if (waiting) return waiting;
		}
	} catch (error) {
		if (!conflict(error)) throw error;
		return summary(access, counted, "conflict");
	}
}

function limit(value: number | undefined, fallback: number, max: number) {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 1 || value > max)
		throw new RangeError(`learning shadow budget must be between 1 and ${max}`);
	return value;
}

/** Internal forward pass. Periodic rescans and comparison belong to the host. */
export async function runLearningShadowBatch(
	store: PackDeliveryStore,
	options: LearningShadowOptions,
) {
	if (options.enabled !== true)
		return {
			status: "disabled" as const,
			coverage: { recorded: 0, skipped: 0, unknown: 0, verified: 0 },
		};
	const ms = limit(options.maxRuntimeMs, 5_000, 60_000);
	const end = performance.now() + ms;
	const deadline = AbortSignal.timeout(ms);
	const cancellation = options.signal;
	const signal = cancellation ? AbortSignal.any([cancellation, deadline]) : deadline;
	return runBatch(beginLearningAccess(store, options.repositoryIdentity), options, {
		rows: limit(options.batchSize, 16, 64),
		signal,
		stop: () => {
			if (cancellation?.aborted) return "cancelled";
			if (deadline.aborted || performance.now() >= end) return "budget_exhausted";
		},
	});
}
