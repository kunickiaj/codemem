import type { LearningClaimDecision } from "./learning-resolver.js";
import {
	type LearningComparisonGroup,
	prepareLearningShadowComparison,
} from "./learning-shadow-comparison.js";
import { type LearningShadowOptions, runLearningShadowPass } from "./learning-shadow-worker.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { SemanticIdentityChangedError } from "./semantic/semantic-executor-seam.js";

type Batch = ReturnType<Awaited<ReturnType<typeof runLearningShadowPass>>["read"]>;
type Report = { batch: Batch; decisions: readonly LearningClaimDecision[] };

export interface LearningMaintenanceClock {
	/** Read-only time source. Comparison samples it inside the report transaction. */
	now(): number;
	/** Schedule a one-shot job. Return a cancellation function. */
	schedule(delayMs: number, job: () => Promise<void>): () => void;
}

export interface LearningShadowMaintenanceOptions
	extends Omit<LearningShadowOptions, "now" | "rescanEveryMs" | "resumeExhausted"> {
	clock: LearningMaintenanceClock;
	pollEveryMs?: number;
	rescanEveryMs?: number;
	/** Independent input. Comparison requires a trust generation and never writes a decision. */
	comparison?: () => LearningComparisonGroup | undefined;
	/** Read-only, monotonic generation covering the plan, trusted acts and applicability. */
	comparisonTrustGeneration?: () => number;
	/** Synchronous reporting only. Return promptly while the snapshot is current. */
	onResult?: (report: Report) => void;
	onError?: () => void;
}

function gatherComparison(
	store: PackDeliveryStore,
	options: LearningShadowMaintenanceOptions,
	signal: AbortSignal,
) {
	const readGeneration = options.comparisonTrustGeneration;
	if (!readGeneration) return;
	const generation = readGeneration();
	if (!Number.isSafeInteger(generation) || generation < 0) return;
	const group = options.comparison?.();
	if (!group) return;
	const read = prepareLearningShadowComparison(store, { ...options, signal }, group);
	if (read) return { read, generation, readGeneration };
}

function interval(given: number | undefined, fallback: number) {
	if (given === undefined) return fallback;
	if (!Number.isSafeInteger(given) || given < 1 || given > 86_400_000)
		throw new RangeError("invalid learning maintenance interval");
	return given;
}

function nextDelay(batch: Batch, now: number, poll: number) {
	switch (batch.status) {
		case "provider_pending":
			return "retryAt" in batch && typeof batch.retryAt === "number"
				? Math.max(1, batch.retryAt - now)
				: poll;
		case "retry_exhausted":
			// Recheck the durable cursor at the normal polling cadence (a source may be gone).
			return poll;
		case "budget_exhausted":
			return Math.min(poll, 100);
		default:
			return poll;
	}
}

function ignoreRetiredOwner(signal: AbortSignal) {
	return (error: unknown): undefined => {
		if (!(signal.aborted && error instanceof SemanticIdentityChangedError)) throw error;
	};
}

async function execute(
	store: PackDeliveryStore,
	options: LearningShadowMaintenanceOptions,
	signal: AbortSignal,
	rescanEveryMs: number,
	resumeExhausted: boolean,
	comparisonDue: (status: Batch["status"]) => boolean,
) {
	const pass = await runLearningShadowPass(store, {
		...options,
		signal,
		now: () => options.clock.now(),
		rescanEveryMs,
		resumeExhausted,
	});
	if (signal.aborted) return;
	const compare = comparisonDue(pass.status) ? gatherComparison(store, options, signal) : undefined;
	const clock = options.clock;
	const reportTo = options.onResult;
	if (signal.aborted) return;
	return store.db
		.transaction(() => {
			const at = compare ? new Date(clock.now()) : null;
			const trusted = compare && compare.readGeneration() === compare.generation;
			if (signal.aborted) return;
			const decisions =
				trusted && at && Number.isFinite(at.getTime()) ? compare.read(at.toISOString()) : [];
			const report = { batch: pass.read(), decisions };
			reportTo?.(report);
			return report;
		})
		.immediate();
}

function comparisonSchedule(options: LearningShadowMaintenanceOptions, rescanEveryMs: number) {
	let compareAt = -Infinity;
	return (status: Batch["status"]) => {
		if (!options.comparison || status === "cancelled" || status === "conflict") return false;
		const now = options.clock.now();
		if (status !== "caught_up" && now < compareAt) return false;
		compareAt = now + rescanEveryMs;
		return true;
	};
}

function notifyFailure(options: LearningShadowMaintenanceOptions) {
	try {
		options.onError?.();
	} catch {
		// Notification failures must not expose host details or stop polling.
	}
}

/** Inert until the owner explicitly calls start or tick. No CLI, config, or provider wiring. */
export function createLearningShadowMaintenance(
	store: PackDeliveryStore,
	options: LearningShadowMaintenanceOptions,
) {
	const clock = options.clock;
	const rescanEveryMs = interval(options.rescanEveryMs, 60_000);
	const poll = Math.min(interval(options.pollEveryMs, 1_000), rescanEveryMs);
	const controller = new AbortController();
	const signal = options.signal
		? AbortSignal.any([options.signal, controller.signal])
		: controller.signal;
	const enabled = () => options.enabled === true && !signal.aborted;
	let running = false;
	let cancel: (() => void) | undefined;
	let active: Promise<Report | undefined> | undefined;
	const comparisonDue = comparisonSchedule(options, rescanEveryMs);

	function tick(request: { resumeExhausted?: boolean } = {}): Promise<Report | undefined> {
		if (!enabled()) return Promise.resolve(undefined);
		if (active && request.resumeExhausted) {
			// A scheduled poll cannot consume a concurrent explicit retry request.
			return active.then((report) =>
				report?.batch.status === "retry_exhausted" ? tick(request) : report,
			);
		}
		active ??= execute(
			store,
			options,
			signal,
			rescanEveryMs,
			request.resumeExhausted === true,
			comparisonDue,
		)
			.catch(ignoreRetiredOwner(signal))
			.finally(() => {
				active = undefined;
			});
		return active;
	}

	function schedule(delay: number) {
		if (!running || !enabled()) return;
		cancel = clock.schedule(delay, async () => {
			cancel = undefined;
			try {
				const report = await tick();
				if (report) schedule(nextDelay(report.batch, clock.now(), poll));
			} catch {
				// Host callbacks and provider internals may carry private data in errors.
				schedule(poll);
				if (enabled()) notifyFailure(options);
			}
		});
	}

	return {
		tick,
		start() {
			if (running || !enabled()) return;
			running = true;
			signal.addEventListener("abort", () => cancel?.(), { once: true });
			schedule(0);
		},
		async stop() {
			running = false;
			controller.abort();
			await active?.catch(() => undefined);
		},
	};
}
