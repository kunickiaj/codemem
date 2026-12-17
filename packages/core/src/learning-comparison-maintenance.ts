import { beginLearningAccess, type LearningScanPosition } from "./learning-access.js";
import { compareNewObservation } from "./learning-observation-comparison.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import type { LearningMaintenanceClock } from "./learning-shadow-maintenance.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Schedule = Omit<Parameters<typeof compareNewObservation>[1], "memoryId" | "memoryRev"> & {
	/** First permitted observation update, in the store's canonical UTC format. */
	since: string;
	clock: LearningMaintenanceClock;
	onError: () => void;
};

/** The cursor only avoids repeated scans. Durable pair leases arbitrate restarts and retries. */
export function createComparisonMaintenance(store: PackDeliveryStore, options: Schedule) {
	if (!isComparisonPilotStore(store) || store.db.inTransaction) return;
	const { since, clock, onError, grant, repository, preferenceVersion } = options;
	if (!Number.isFinite(Date.parse(since)) || new Date(since).toISOString() !== since) return;
	const controller = new AbortController();
	const signal = AbortSignal.any([controller.signal, grant, options.signal]);
	if (signal.aborted) return;
	const request = { ...options, signal, wallTime: () => clock.now() };
	const access = beginLearningAccess(store, repository);
	const enabled = store.db.prepare(
		"SELECT 1 FROM local_adaptive_learning WHERE id=1 AND enabled=1 AND version=?",
	);
	const next = comparisonCursor(access, clock, [since, 0]);
	let cancel: (() => void) | undefined;
	let active: Promise<void> | undefined;

	async function pass() {
		if (signal.aborted || store.db.inTransaction || !enabled.get(preferenceVersion)) return;
		const row = next();
		if (!row) return;
		if (
			!Number.isFinite(Date.parse(row.updatedAt)) ||
			new Date(row.updatedAt).toISOString() !== row.updatedAt
		)
			return;
		await compareNewObservation(store, { ...request, memoryId: row.id, memoryRev: row.memoryRev });
	}

	function schedule(delay: number) {
		if (signal.aborted || cancel || active) return;
		cancel = clock.schedule(delay, async () => {
			cancel = undefined;
			active = pass();
			try {
				await active;
			} catch {
				if (!signal.aborted) onError();
			} finally {
				active = undefined;
				schedule(1000);
			}
		});
	}
	signal.addEventListener("abort", () => cancel?.(), { once: true });
	return {
		start: () => schedule(0),
		async stop() {
			controller.abort();
			await active?.catch(() => undefined);
		},
	};
}

function comparisonCursor(
	access: ReturnType<typeof beginLearningAccess>,
	clock: LearningMaintenanceClock,
	start: LearningScanPosition,
) {
	let after = start;
	let revisit = start;
	let rescanAt = clock.now() + 60_000;
	return () => {
		// Keep the live cursor at the newest commit while revisiting failed leases on idle ticks.
		const row = access.nextRevision(after);
		if (row) {
			after = [row.updatedAt, row.id];
			return row;
		}
		if (clock.now() < rescanAt) return;
		const previous = access.nextRevision(revisit);
		if (!previous) {
			revisit = start;
			rescanAt = clock.now() + 60_000;
			return;
		}
		revisit = [previous.updatedAt, previous.id];
		return previous;
	};
}
