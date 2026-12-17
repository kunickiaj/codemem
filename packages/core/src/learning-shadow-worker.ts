import { isDeepStrictEqual } from "node:util";
import {
	beginLearningAccess,
	type LearningObservationProof,
	type LearningScanPosition,
	type LearningSourceProof,
	type LearningSourceRevision,
} from "./learning-access.js";
import type { LearningApplicability, LearningProvenance } from "./learning-claim-store.js";
import { learningConfirmationAdapter } from "./learning-confirmation.js";
import { learningExtraction } from "./learning-extraction.js";
import { isLearningPilotStore } from "./learning-pilot-store.js";
import { SHADOW_LEARNING_PROCESSOR as PROCESSOR } from "./learning-retry-schema.js";
import { beginLearningReview, confirmedLessonKey } from "./learning-review-repository.js";
import {
	extractLearningSignals,
	type LearningCandidate,
	type LearningEventLink,
} from "./learning-signals.js";
import { learningStandingIntent } from "./learning-standing-intent.js";
import { preflightExtraction, type Subscription } from "./learning-subscription.js";
import {
	beginPackDelivery,
	type PackDeliveryGuard,
	type PackDeliveryStore,
} from "./pack-worker/pack-delivery-proof.js";
import { SemanticIdentityChangedError } from "./semantic/semantic-executor-seam.js";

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
	| { decision: "skip"; binding: LearningSourceProof }
	| {
			decision: "record" | "scope";
			review?: Review;
			binding: LearningSourceProof;
			applicability?: LearningApplicability;
			at: string;
	  }
	| {
			decision: "retry";
			binding: LearningSourceProof;
			retry: StoredRetry;
			fallback?: RetryFallback;
	  }
	| { decision: "wait"; binding: LearningSourceProof; retry: StoredRetry };

const MAX_EXCERPT = 16_384;
const MAX_LINKS = 32;
export const CONFIRMATION_PROCESSOR = "shadow-confirmed-revisions-v1";
const EXTRACTION_PROCESSOR = "shadow-confirmed-extraction-v1";

export interface LearningShadowOptions {
	enabled?: boolean;
	repositoryIdentity: string;
	/** Starts under the access lock. Return promptly and keep asynchronous work local. */
	provider?: (text: string, signal: AbortSignal) => Decision | Promise<Decision>;
	/** Trusted acts, supplied separately from observation text and observer output. */
	trustedLinks?: (revision: Readonly<LearningSourceRevision>) => readonly LearningEventLink[];
	/** An independent condition for this exact act. Omit it for a shadow-only claim. */
	trustedApplicability?: (
		act: Readonly<Pick<LearningEventLink, "span" | "eventId" | "rootInteractionId">>,
	) => LearningApplicability | undefined;
	batchSize?: number;
	maxRuntimeMs?: number;
	resumeExhausted?: boolean;
	now?: () => number;
	signal?: AbortSignal;
	/** Set only by offline maintenance. Normal forward batches never rewind on a schedule. */
	rescanEveryMs?: number;
	/** Visits explicit receipts and ignores the ordinary shadow provider. */
	confirmedReceiptsOnly?: true;
	/** Explicit synthetic extraction on a private pilot connection only. */
	confirmedExtraction?: LearningShadowOptions["provider"];
	/** Private pilot grants can be revoked until the confirmation transaction commits. */
	pilotRevocations?: ReadonlyMap<string, AbortSignal>;
	/** Permanent owner proof held by the injected host. */
	ownerGuard?: PackDeliveryGuard;
}

type Review = ReturnType<typeof beginLearningReview>;
type PassOptions = LearningShadowOptions & {
	review?: Review;
	standingDb?: PackDeliveryStore["db"];
};
type Budget = { rows: number; signal: AbortSignal; stop: () => Stop | undefined };
type Retry = NonNullable<ReturnType<Access["readShadowProgress"]>["retry"]>;
type StoredRetry = Retry & { bindingStamp: string };
type RetryFallback = NonNullable<Parameters<Access["writeRetryCheckpoint"]>[3]>;
type Cursor = {
	after: LearningScanPosition | null;
	retry?: Retry;
	rescanAt?: number;
	sweepThrough?: LearningScanPosition;
};
type Progress = {
	processorKey: string;
	generation: number;
	cursor: Cursor;
	inlineRetry?: boolean;
	restart?: boolean;
	scheduleChanged?: boolean;
};

function parseCursor(cursorKey: string | null | undefined): Cursor {
	return cursorKey ? JSON.parse(cursorKey) : { after: null };
}

function isForwardScan(cursor: Cursor) {
	return !cursor.retry && !cursor.sweepThrough;
}

function awaitingRescan(cursor: Cursor, now: number) {
	return cursor.rescanAt !== undefined && now < cursor.rescanAt;
}

/** Only a forward scan between sweeps can idle. Check separate retry slots before skipping. */
export function idleScanPosition(cursorKey: string | null | undefined, now: number) {
	const cursor = parseCursor(cursorKey);
	if (!isForwardScan(cursor) || !awaitingRescan(cursor, now)) return;
	return { after: cursor.after };
}

function savedProgress(
	access: Access,
	processorKey: string,
): Progress & { lastWriteGeneration: number } {
	const { checkpoint: saved, retry, lastWriteGeneration } = access.readShadowProgress(processorKey);
	const cursor = parseCursor(saved?.cursorKey);
	return {
		generation: saved?.generation ?? 0,
		processorKey,
		cursor: { ...cursor, retry: retry ?? cursor.retry },
		inlineRetry: !retry && !!cursor.retry,
		restart: saved?.cursorKey === null,
		lastWriteGeneration,
	};
}

export function shadowRevisionKey({ memoryImportKey, memoryRev }: LearningSourceRevision) {
	return JSON.stringify([PROCESSOR, memoryImportKey, memoryRev]);
}

export function exactShadowAct(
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
	if (signal && independentRoots.length === 1) return { signal, excerpt, link };
}

export function canonicalLearningTime(value: string): boolean {
	const date = new Date(value);
	return /^\d{4}-/.test(value) && Number.isFinite(date.getTime()) && value === date.toISOString();
}

function activeScope(scope: LearningApplicability | undefined, at: string) {
	if (!scope || !Number.isSafeInteger(scope.version) || scope.version < 1) return;
	const { validFrom, validUntil, taskKey, branch, tool, toolVersion, environment } = scope;
	if (!canonicalLearningTime(validFrom) || validFrom > at || (toolVersion !== null && !tool))
		return;
	if (validUntil !== null && (!canonicalLearningTime(validUntil) || validUntil <= at)) return;
	const invalid = [taskKey, branch, tool, toolVersion, environment].some(
		(label) =>
			label !== null &&
			(!label ||
				label.trim() !== label ||
				label.includes("\0") ||
				Buffer.from(label).toString() !== label),
	);
	if (!invalid) return scope;
}

export class SubscriptionNotStarted extends Error {}
class DispatchCancelled extends Error {}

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
	} catch (error) {
		if (error instanceof SubscriptionNotStarted || error instanceof DispatchCancelled) throw error;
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

function nextRetry(
	revision: Revision,
	now: number,
	bindingStamp: string,
	previous?: StoredRetry,
): StoredRetry {
	const failures = previous?.at === undefined ? 1 : previous.failures + 1;
	const at = failures < 8 ? now + Math.min(1_000 * 2 ** (failures - 1), 60_000) : undefined;
	return {
		id: revision.id,
		rev: revision.memoryRev,
		failures,
		bindingStamp,
		...(at === undefined ? {} : { at }),
	};
}

function inheritedRetryFallback(
	revision: Revision,
	now: number,
	bindingStamp: string,
	retry?: Retry,
): RetryFallback | undefined {
	if (retry?.at === undefined) return;
	return { inherited: retry, firstFailure: nextRetry(revision, now, bindingStamp) };
}

function waits(retry: Retry | undefined, options: LearningShadowOptions) {
	if (!retry) return false;
	return retry.at === undefined ? !options.resumeExhausted : (options.now ?? Date.now)() < retry.at;
}

async function attempt(
	access: Access,
	revision: Revision,
	options: PassOptions,
	budget: Budget,
	retry: Retry | undefined,
	prior?: LearningProvenance,
): Promise<Attempt> {
	const { memoryImportKey, memoryRev } = revision;
	const sourceRef = { memoryImportKey, memoryRev };
	const read = access.readObservation(sourceRef, options);
	if (!read) return { decision: "ignore" };
	const supplied = options.trustedLinks?.(sourceRef) ?? [];
	if (supplied.length > MAX_LINKS) return { decision: "ignore" };
	const links = supplied.filter((link) => link.span.memoryImportKey === memoryImportKey);
	const act = exactShadowAct(read.observation, links);
	if (!act) {
		if (prior || options.confirmedReceiptsOnly) return { decision: "ignore" };
		const lineages = links.map(({ eventId, rootInteractionId }) => ({
			eventId,
			rootInteractionId,
		}));
		return { decision: "unknown", binding: { ...sourceRef, stamp: read.stamp, lineages } };
	}
	return attemptAttested(access, revision, options, budget, { act, retry, prior });
}

type AttestedWork = {
	act: NonNullable<ReturnType<typeof exactShadowAct>>;
	retry?: Retry;
	prior?: LearningProvenance;
};

async function attemptAttested(
	access: Access,
	revision: Revision,
	options: PassOptions,
	budget: Budget,
	{ act, retry, prior }: AttestedWork,
): Promise<Attempt> {
	const { span, eventId, rootInteractionId } = act.link;
	const suppliedScope = options.trustedApplicability?.({
		span: { ...span },
		eventId,
		rootInteractionId,
	});
	const applicability =
		suppliedScope?.projectKey === options.repositoryIdentity ? { ...suppliedScope } : undefined;
	if (prior && !applicability) return { decision: "ignore" };
	// Read the caller's clock before revalidating the source for provider access.
	const delay = waits(retry, options);
	const start = (text: string, binding: LearningSourceProof) => {
		if (options.confirmedReceiptsOnly && !binding.confirmationScope) return null;
		const bindingStamp = access.retryBindingStamp(binding);
		const currentRetry =
			retry && (!retry.bindingStamp || retry.bindingStamp === bindingStamp)
				? { ...retry, bindingStamp }
				: undefined;
		const waiting = !!currentRetry && delay;
		const response = startDecision(options, budget, { text, binding, prior, waiting });
		return { binding, bindingStamp, currentRetry, waiting, response };
	};
	const handoff = access.startAttestedSource(act.signal, act.excerpt, start, {
		confirmedReceiptsOnly: options.confirmedReceiptsOnly,
		skipProcessor: options.confirmedExtraction ? EXTRACTION_PROCESSOR : undefined,
	});
	if (!handoff) return { decision: "ignore" };
	// Start only after the attestation transaction has successfully committed.
	const response = afterAttestation(handoff.response);
	const decision = response ? await response : null;
	if (budget.stop()) return { decision: "ignore" };
	const { binding, bindingStamp, currentRetry, waiting } = handoff;
	if (waiting && currentRetry) return { decision: "wait", binding, retry: currentRetry };
	if (decision === "skip") return { decision, binding };
	const now = (options.now ?? Date.now)();
	const at = new Date(now).toISOString();
	if (prior)
		return isDeepStrictEqual(prior, binding.source)
			? { decision: "scope", binding, applicability, at }
			: { decision: "ignore" };
	if (decision === "record")
		return { decision, binding, applicability, at, review: options.review };
	return {
		decision: "retry",
		binding,
		retry: nextRetry(revision, now, bindingStamp, currentRetry),
		fallback: inheritedRetryFallback(revision, now, bindingStamp, retry),
	};
}

function afterAttestation(response: ReturnType<typeof startDecision>) {
	return typeof response === "function" ? response() : response;
}

function startDecision(
	options: PassOptions,
	budget: Budget,
	{
		text,
		binding,
		prior,
		waiting,
	}: {
		text: string;
		binding: LearningSourceProof;
		prior?: LearningProvenance;
		waiting: boolean;
	},
) {
	if (prior || waiting || budget.stop()) return null;
	if (options.confirmedExtraction) {
		const { confirmedExtraction } = options;
		const eventId = binding.source.eventId;
		const revocation = eventId && options.pilotRevocations?.get(eventId);
		const signal = revocation ? AbortSignal.any([budget.signal, revocation]) : budget.signal;
		return () => askProvider(confirmedExtraction, text, signal);
	}
	if (options.confirmedReceiptsOnly) return binding.confirmationScope ? ("record" as const) : null;
	return askProvider(options.provider, text, budget.signal);
}

type Committable = Exclude<Attempt, { decision: "wait" }> & { revocation?: AbortSignal };
type Advance = NonNullable<Parameters<Access["write"]>[0]["checkpoint"]>;

function writeClaim(
	access: Access,
	key: string,
	work: Extract<Committable, { decision: "record" | "scope" }>,
	checkpoint: Advance,
): Contribution | undefined {
	const { source, proof } = work.binding;
	const scope = activeScope(work.binding.confirmationScope ?? work.applicability, work.at);
	if (work.binding.confirmationScope && !scope) throw new Error("learning_sources_unavailable");
	if (work.decision === "scope" && !scope) {
		access.writeCheckpoint(checkpoint, work.binding, { skipProcessor: work.binding.skipProcessor });
		return;
	}
	const claimRevisionId = access.write({
		claim: { claimKey: key, claimRev: source.span.memoryRev, source },
		evidence: [{ stance: "supports", source }],
		sourceProofs: [proof],
		applicability: scope ? [scope] : [],
		checkpoint,
	});
	// A failed registration must roll back the claim and checkpoint with it.
	if (work.review && work.binding.confirmationScope) {
		const proposal = work.review.register({
			lessonKey: confirmedLessonKey(claimRevisionId),
			presentationKey: "confirmed-passage-v1",
			channel: checkpoint.processorKey === EXTRACTION_PROCESSOR ? "shadow" : "review",
			dependencies: [
				{
					claimRevisionId,
					applicabilityVersion: work.binding.confirmationScope.version,
					role: "supports",
				},
			],
		});
		if (!proposal || !work.review.getCurrent(proposal.displayRevision))
			throw new Error("learning_confirmation_review_unavailable");
	}
	return work.decision === "record" ? { kind: "recorded", binding: work.binding } : undefined;
}

function persist(
	access: Access,
	key: string,
	work: Committable,
	checkpoint: Advance,
): Contribution | { kind: "retry"; retry: StoredRetry } | undefined | null {
	if ("binding" in work && "source" in work.binding)
		checkProcessor(work.binding, checkpoint.processorKey);
	try {
		const commit = () => {
			if (work.revocation?.aborted) throw new Error("learning_sources_unavailable");
			const result = persistDecision(access, key, work, checkpoint);
			if (work.revocation?.aborted) throw new Error("learning_sources_unavailable");
			return result;
		};
		if ("binding" in work && "source" in work.binding)
			return access.withCurrentConfirmation(work.binding, commit);
		return commit();
	} catch (error) {
		if (!unavailable(error)) throw error;
		return null;
	}
}

function persistDecision(
	access: Access,
	key: string,
	work: Committable,
	checkpoint: Advance,
): Contribution | { kind: "retry"; retry: StoredRetry } | undefined {
	switch (work.decision) {
		case "record":
		case "scope":
			return writeClaim(access, key, work, checkpoint);
		case "ignore":
			access.writeCheckpoint(checkpoint);
			return;
		case "retry":
			return {
				kind: "retry",
				retry: access.writeRetryCheckpoint(checkpoint, work.retry, work.binding, work.fallback),
			};
		default:
			if (
				!access.writeCheckpoint(checkpoint, work.binding, {
					remember: true,
					skipProcessor: work.decision === "skip" ? work.binding.skipProcessor : undefined,
				})
			)
				return;
			return { kind: work.decision === "skip" ? "skipped" : "unknown", binding: work.binding };
	}
}

function unavailable(error: unknown) {
	return error instanceof Error && error.message === "learning_sources_unavailable";
}

function checkpoint(progress: Progress, cursor: Cursor, scanned?: Revision): Advance {
	const { retry, ...position } = cursor;
	return {
		processorKey: progress.processorKey,
		expectedGeneration: progress.generation,
		cursorKey: JSON.stringify(position),
		scanned,
		retry: progress.cursor.retry && !retry ? null : undefined,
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
	outOfOrder: boolean,
) {
	const advance = (progress: Progress, cursor: Cursor) => {
		const next = work.decision === "retry" ? progress.cursor : cursor;
		const done = persist(access, key, work, checkpoint(progress, next, revision));
		if (done === null) access.writeCheckpoint(checkpoint(progress, cursor, revision));
		const pending = done?.kind === "retry" ? done.retry : undefined;
		return {
			generation: progress.generation + 1,
			processorKey: progress.processorKey,
			cursor: pending ? { ...next, retry: pending } : cursor,
			done: done?.kind === "retry" ? undefined : done,
			pending,
		};
	};
	const retry = retryFor(previous.cursor, revision) ? undefined : previous.cursor.retry;
	try {
		return advance(previous, {
			...previous.cursor,
			after: outOfOrder ? previous.cursor.after : [revision.updatedAt, revision.id],
			retry,
		});
	} catch (error) {
		if (!conflict(error)) throw error;
		const fresh = savedProgress(access, previous.processorKey);
		if (
			!fresh.restart ||
			fresh.generation <= previous.generation ||
			fresh.lastWriteGeneration > previous.generation
		)
			throw error;
		// Only erasure resets intervened. Preserve the rewind and revalidate the
		// binding when committing the completed attempt under the new generation.
		return advance(fresh, { after: null });
	}
}

type Wait = { binding: LearningSourceProof; retry: StoredRetry };
type ScanStep = { status: Status } | { progress: Progress; wait?: Wait };

function priorityRetry(
	access: Access,
	cursor: Cursor,
	head: Revision | undefined,
	options: LearningShadowOptions,
) {
	const { retry } = cursor;
	if (retry && (!head || !retryFor(cursor, head)))
		return { revision: access.findRetryRevision(retry.id, retry.rev, options) };
}

function clearRetry(access: Access, progress: Progress, budget: Budget): ScanStep {
	const status = budget.stop();
	if (status) return { status };
	const cursor = { ...progress.cursor, retry: undefined };
	access.writeCheckpoint(checkpoint(progress, cursor));
	return {
		progress: { processorKey: progress.processorKey, generation: progress.generation + 1, cursor },
	};
}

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

function checkProcessor(binding: LearningSourceProof, processorKey: string) {
	const expected = processorKey === EXTRACTION_PROCESSOR ? processorKey : undefined;
	if (binding.skipProcessor !== expected) throw new Error("learning_checkpoint_conflict");
}

function saveWait(access: Access, progress: Progress, revision: Revision, wait: Wait): ScanStep {
	checkProcessor(wait.binding, progress.processorKey);
	if (progress.cursor.retry?.bindingStamp) return { progress, wait };
	// Bind a staged retry only after proving the current source and event.
	const cursor = { ...progress.cursor, retry: wait.retry };
	try {
		const expectedSlot = progress.inlineRetry ? null : progress.cursor.retry;
		access.withCurrentConfirmation(wait.binding, () =>
			access.writeRetryCheckpoint(
				{ ...checkpoint(progress, cursor, revision), expectedSlot },
				wait.retry,
				wait.binding,
			),
		);
	} catch (error) {
		if (unavailable(error)) return { status: "conflict" };
		throw error;
	}
	return {
		progress: { processorKey: progress.processorKey, generation: progress.generation + 1, cursor },
		wait,
	};
}

function revisionWork(access: Access, revision: Revision, options: PassOptions) {
	if (options.confirmedReceiptsOnly) {
		const key = JSON.stringify([
			options.confirmedExtraction ? EXTRACTION_PROCESSOR : CONFIRMATION_PROCESSOR,
			revision.memoryImportKey,
			revision.memoryRev,
		]);
		return { key, existing: access.priorProcessing(key, revision)[0] };
	}
	const key = shadowRevisionKey(revision);
	return { key, existing: access.priorProcessing(key)[0] };
}

async function advanceOne(
	access: Access,
	options: PassOptions,
	budget: Budget,
	progress: Progress,
	counted: Contribution[],
): Promise<ScanStep> {
	const head = access.nextRevision(progress.cursor.after, options);
	if (progress.cursor.sweepThrough && beyondSweep(head, progress.cursor.sweepThrough))
		return finishSweep(access, options, progress, budget, head);
	// The durable retry slot belongs to its revision until it resolves or disappears.
	const priority = priorityRetry(access, progress.cursor, head, options);
	if (priority && !priority.revision) return clearRetry(access, progress, budget);
	const revision = priority?.revision ?? head;
	if (!revision) return endOfScan(access, options, progress, budget);
	const { key, existing } = revisionWork(access, revision, options);
	const work =
		existing && (!options.trustedApplicability || existing.scoped)
			? ({ decision: "ignore" } as const)
			: await attempt(
					access,
					revision,
					options,
					budget,
					retryFor(progress.cursor, revision),
					existing?.source,
				);
	const status = budget.stop();
	if (status) return { status };
	const commit = <T>(run: () => T) =>
		options.standingDb ? withoutBusyWait(options.standingDb, run) : run();
	if (work.decision === "wait") return commit(() => saveWait(access, progress, revision, work));
	const ready = bindPilotRevocation(work, options);
	const saved = commit(() => save(access, revision, key, ready, progress, priority !== undefined));
	if (saved.done) counted.push(saved.done);
	const wait =
		saved.pending && work.decision === "retry"
			? { binding: work.binding, retry: saved.pending }
			: undefined;
	return { progress: saved, wait };
}

function bindPilotRevocation(work: Committable, options: PassOptions): Committable {
	if (!options.pilotRevocations || !("binding" in work) || !("source" in work.binding)) return work;
	const id = work.binding.source.eventId;
	const revocation = id && options.pilotRevocations.get(id);
	if (!revocation || revocation.aborted) return { decision: "ignore" };
	return { ...work, revocation };
}

function finishWait(access: Access, processorKey: string, counted: Contribution[], wait?: Wait) {
	if (!wait) return;
	const { coverage, waiting } = currentCoverage(access, counted, wait);
	if (!waiting || !isDeepStrictEqual(waiting, savedProgress(access, processorKey).cursor.retry))
		return;
	if (waiting.at === undefined) return { status: "retry_exhausted" as const, coverage };
	return { status: "provider_pending" as const, coverage, retryAt: waiting.at };
}

function checkBudget(access: Access, counted: Contribution[], budget: Budget) {
	const stop = budget.stop();
	if (stop) return stop;
	if (counted.length < budget.rows) return;
	const { coverage } = currentCoverage(access, counted);
	if (coverage.verified + coverage.unknown >= budget.rows) return "budget_exhausted" as const;
}

function startScan(progress: Progress, options: LearningShadowOptions): Progress {
	const { cursor } = progress;
	const interval = options.rescanEveryMs;
	if (interval === undefined || !isForwardScan(cursor)) return progress;
	const now = (options.now ?? Date.now)();
	if (awaitingRescan(cursor, now)) return progress;
	if (!cursor.after || cursor.rescanAt === undefined)
		return { ...progress, scheduleChanged: true, cursor: { ...cursor, rescanAt: now + interval } };
	return { ...progress, cursor: { after: null, sweepThrough: cursor.after } };
}

function beyondSweep(revision: Revision | undefined, [at, id]: LearningScanPosition) {
	return !revision || revision.updatedAt > at || (revision.updatedAt === at && revision.id > id);
}

function finishSweep(
	access: Access,
	options: LearningShadowOptions,
	progress: Progress,
	budget: Budget,
	forward: Revision | undefined,
) {
	// Forward batches have no schedule. Let the next maintenance pass set its deadline.
	const interval = options.rescanEveryMs;
	const rescanAt = interval === undefined ? undefined : (options.now ?? Date.now)() + interval;
	const stopped = budget.stop();
	if (stopped) return { status: stopped };
	// Consume only the old range before returning to forward work, even as new rows arrive.
	const cursor: Cursor = {
		after: progress.cursor.sweepThrough ?? null,
		retry: progress.cursor.retry,
		rescanAt,
	};
	// If the batch stops at the fence, restart in forward mode even one interval later.
	// The first forward write persists the deadline carried in memory.
	access.writeCheckpoint(
		checkpoint(progress, forward ? { ...cursor, rescanAt: undefined } : cursor),
	);
	return {
		progress: { processorKey: progress.processorKey, generation: progress.generation + 1, cursor },
		wait: undefined,
	};
}

function endOfScan(
	access: Access,
	options: LearningShadowOptions,
	progress: Progress,
	budget: Budget,
) {
	const interval = options.rescanEveryMs;
	let status: Status = "caught_up";
	if (
		interval !== undefined &&
		(progress.scheduleChanged || progress.cursor.rescanAt === undefined || progress.cursor.retry)
	) {
		const rescanAt = progress.cursor.rescanAt ?? (options.now ?? Date.now)() + interval;
		const stopped = budget.stop();
		if (stopped) status = stopped;
		else
			access.writeCheckpoint(
				checkpoint(progress, { ...progress.cursor, rescanAt, retry: undefined }),
			);
	}
	return { status };
}

function visitLimit(options: PassOptions, cursor: Cursor, rows: number) {
	// Extraction can consume a call even when permission loss prevents a visible contribution.
	if (options.confirmedExtraction) return rows;
	const sweeping = options.rescanEveryMs !== undefined || cursor.sweepThrough;
	return sweeping ? rows * 4 : Infinity;
}

async function runBatch(
	access: Access,
	options: PassOptions,
	budget: Budget,
	processorKey: string,
): Promise<{ status: Status; counted: Contribution[]; wait?: Wait }> {
	let progress = startScan(savedProgress(access, processorKey), options);
	const counted: Contribution[] = [];
	try {
		const visits = visitLimit(options, progress.cursor, budget.rows);
		for (let index = 0; index < visits; index++) {
			const stop = checkBudget(access, counted, budget);
			if (stop) return { status: stop, counted };
			const next = await advanceOne(access, options, budget, progress, counted);
			if ("status" in next) return { status: next.status, counted };
			progress = next.progress;
			const waiting = finishWait(access, processorKey, counted, next.wait);
			if (waiting) return { status: waiting.status, counted, wait: next.wait };
			// A rejected wait leaves stale progress. Resume from storage on the next pass.
			if (next.wait) return { status: "conflict", counted };
		}
		return { status: "budget_exhausted", counted };
	} catch (error) {
		if (error instanceof SubscriptionNotStarted && options.pilotRevocations)
			return { status: "provider_pending", counted };
		if (!conflict(error)) throw error;
		return { status: "conflict", counted };
	}
}

function limit(value: number | undefined, fallback: number, max: number) {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 1 || value > max)
		throw new RangeError(`learning shadow budget must be between 1 and ${max}`);
	return value;
}

type ExtractLesson = Parameters<typeof learningExtraction>[1];
export type DiskExtraction = ExtractLesson | { subscription: Subscription };
type StandingPass = {
	repository: string;
	owner: string;
	version: number;
	extract: DiskExtraction;
	signal: AbortSignal;
	now: () => number;
};

// Restore the connection setting synchronously before yielding to the caller.
function withoutBusyWait<T>(db: PackDeliveryStore["db"], run: () => T) {
	if (db.inTransaction) throw new SemanticIdentityChangedError();
	const timeout = Number(db.pragma("busy_timeout", { simple: true }));
	db.pragma("busy_timeout = 0");
	try {
		return run();
	} finally {
		db.pragma(`busy_timeout = ${timeout}`);
	}
}

function standingProvider(
	store: PackDeliveryStore,
	provider: DiskExtraction,
	guard: PackDeliveryGuard,
	dispatched: () => void,
): ExtractLesson {
	const prepare =
		typeof provider === "function"
			? async () => provider
			: prepareSubscription({ ...provider.subscription });
	function check(signal: AbortSignal) {
		try {
			signal.throwIfAborted();
			withoutBusyWait(store.db, () => guard.assertCurrent());
		} catch (cause) {
			// A failed permission check must never consume a provider retry.
			throw new DispatchCancelled("Standing extraction not started", { cause });
		}
	}
	return async (request) => {
		// The outer scan temporarily changes busy_timeout. Yield before any external work.
		await Promise.resolve();
		check(request.signal);
		const extract = await prepare(request.signal);
		check(request.signal);
		dispatched();
		return extract(request);
	};
}

function prepareSubscription(subscription: Subscription) {
	return (signal: AbortSignal) =>
		preflightExtraction(subscription, signal).catch(() => {
			throw new SubscriptionNotStarted();
		});
}

function standingOptions(
	store: PackDeliveryStore,
	project: StandingPass,
	dispatched: () => void,
): PassOptions {
	const { repository, owner, version, signal } = project;
	const proof = beginPackDelivery(store);
	const preference = store.db.prepare(
		"SELECT 1 FROM local_adaptive_learning WHERE id=1 AND enabled=1 AND version=?",
	);
	const { standingGeneration } = learningStandingIntent(store);
	let current: (() => boolean) | undefined;
	const ownerGuard = {
		assertCurrent() {
			proof.assertCurrent();
			if (signal.aborted || !preference.get(version) || (current && !current()))
				throw new SemanticIdentityChangedError();
		},
	};
	const { worker } = learningConfirmationAdapter(store, repository, ownerGuard);
	const extraction = learningExtraction(
		(revision) => {
			const links = worker.trustedLinks(revision);
			const [link] = links;
			if (links.length !== 1 || !link?.rootInteractionId) return [];
			const act = {
				repositoryIdentity: repository,
				ownerStamp: owner,
				eventId: link.eventId,
				rootInteractionId: link.rootInteractionId,
				span: link.span,
			};
			const generation = standingGeneration(act);
			if (generation === undefined) return [];
			current = () => standingGeneration(act) === generation;
			return [{ link, intent: "standing_project" }];
		},
		standingProvider(store, project.extract, ownerGuard, dispatched),
	);
	return {
		standingDb: store.db,
		confirmedExtraction: extraction.provider,
		repositoryIdentity: repository,
		ownerGuard,
		confirmedReceiptsOnly: true,
		trustedLinks: extraction.trustedLinks,
		trustedApplicability: worker.trustedApplicability,
		review: beginLearningReview(store, repository),
		rescanEveryMs: 60_000,
		now: project.now,
	};
}

function startStandingPass(
	store: PackDeliveryStore,
	project: StandingPass,
	deadline: AbortSignal,
	dispatched: () => void,
) {
	const options = standingOptions(store, project, dispatched);
	const access = beginLearningAccess(store, project.repository, options.ownerGuard);
	if (!access.useShadowReads((read) => read.ownerStamp === project.owner)) return;
	const signal = AbortSignal.any([project.signal, deadline]);
	return runBatch(
		access,
		options,
		{
			rows: 1,
			signal,
			stop() {
				if (project.signal.aborted) return "cancelled";
				if (deadline.aborted) return "budget_exhausted";
			},
		},
		EXTRACTION_PROCESSOR,
	);
}

function sqliteBusy(error: unknown) {
	return error instanceof Error && "code" in error && String(error.code).startsWith("SQLITE_BUSY");
}

function standingFailure(error: unknown, dispatched: boolean) {
	if (error instanceof SubscriptionNotStarted) return "preflight_unavailable" as const;
	if (error instanceof DispatchCancelled) return;
	if (sqliteBusy(error)) return dispatched ? ("save_busy" as const) : undefined;
	if (error instanceof SemanticIdentityChangedError || unavailable(error)) return;
	throw error;
}

/** One supervised disk visit. Callers must back off on preflight, save or dispatch timeout failures. */
export async function runStandingExtractionPass(store: PackDeliveryStore, project: StandingPass) {
	if (store.db.memory || store.db.inTransaction || project.signal.aborted) return;
	const deadline = AbortSignal.timeout(60_000);
	let dispatched = false;
	try {
		const batch = await withoutBusyWait(store.db, () =>
			startStandingPass(store, { ...project }, deadline, () => {
				dispatched = true;
			}),
		);
		if (batch?.counted.some((item) => item.kind === "recorded")) return "recorded" as const;
		if (dispatched && deadline.aborted && !project.signal.aborted)
			return "deadline_after_dispatch" as const;
	} catch (error) {
		return standingFailure(error, dispatched);
	}
}

/** Keeps proof bindings inside the worker until the host finishes gathering its own inputs. */
export async function runLearningShadowPass(
	store: PackDeliveryStore,
	options: LearningShadowOptions,
) {
	const { confirmedExtraction, confirmedReceiptsOnly } = options;
	const extracting = confirmedExtraction !== undefined;
	if (
		options.enabled !== true ||
		extracting !== isLearningPilotStore(store) ||
		(extracting && (confirmedReceiptsOnly !== true || typeof confirmedExtraction !== "function"))
	)
		return {
			status: "disabled" as const,
			read: () => ({
				status: "disabled" as const,
				coverage: { recorded: 0, skipped: 0, unknown: 0, verified: 0 },
			}),
		};
	const ms = limit(options.maxRuntimeMs, 5_000, 60_000);
	const end = performance.now() + ms;
	const deadline = AbortSignal.timeout(ms);
	const cancellation = options.signal;
	const signal = cancellation ? AbortSignal.any([cancellation, deadline]) : deadline;
	const access = beginLearningAccess(store, options.repositoryIdentity, options.ownerGuard);
	let processorKey = confirmedReceiptsOnly ? CONFIRMATION_PROCESSOR : PROCESSOR;
	if (extracting) processorKey = EXTRACTION_PROCESSOR;
	const { status, counted, wait } = await runBatch(
		access,
		{
			...options,
			standingDb: undefined,
			pilotRevocations: extracting ? options.pilotRevocations : undefined,
			confirmedExtraction,
			confirmedReceiptsOnly,
			review: confirmedReceiptsOnly
				? beginLearningReview(store, options.repositoryIdentity)
				: undefined,
		},
		{
			rows: limit(options.batchSize, 16, 64),
			signal,
			stop: () => {
				if (cancellation?.aborted) return "cancelled";
				if (deadline.aborted || performance.now() >= end) return "budget_exhausted";
			},
		},
		processorKey,
	);
	return {
		status,
		read: () =>
			store.db
				.transaction(() =>
					wait
						? (finishWait(access, processorKey, counted, wait) ??
							summary(access, counted, "conflict"))
						: summary(access, counted, status),
				)
				.immediate(),
	};
}

export async function runLearningShadowBatch(
	store: PackDeliveryStore,
	options: LearningShadowOptions,
) {
	return (await runLearningShadowPass(store, options)).read();
}
