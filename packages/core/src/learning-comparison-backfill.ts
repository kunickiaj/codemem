import { z } from "zod";
import { beginLearningAccess } from "./learning-access.js";
import { compareNewObservation } from "./learning-observation-comparison.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Comparison = Parameters<typeof compareNewObservation>[1];
type Batch = Omit<Comparison, "memoryId" | "memoryRev" | "through" | "wallTime"> & {
	budget: number;
	/** Separate supervisor permission for all synthetic evidence through this inclusive cutoff. */
	history?: {
		store: PackDeliveryStore;
		repository: string;
		preferenceVersion: number;
		through: string;
		provider: string;
		requestedModel: string;
		policyVersion: string;
		signal: AbortSignal;
	};
};
const cursor = z.strictObject({
	after: z.tuple([z.string(), z.number().int().positive()]).nullable(),
	rescanAt: z.number().int().nonnegative(),
});

function authorize(store: PackDeliveryStore, options: Batch) {
	const {
		history,
		repository,
		preferenceVersion,
		provider,
		requestedModel,
		policyVersion,
		budget,
	} = options;
	if (!isComparisonPilotStore(store) || !store.db.open || store.db.inTransaction) return;
	if (
		!history ||
		history.store !== store ||
		history.repository !== repository ||
		history.preferenceVersion !== preferenceVersion
	)
		return;
	if (
		history.provider !== provider ||
		history.requestedModel !== requestedModel ||
		history.policyVersion !== policyVersion
	)
		return;
	if (!Number.isSafeInteger(budget) || budget < 1 || budget > 16) return;
	const { through } = history;
	if (!Number.isFinite(Date.parse(through)) || new Date(through).toISOString() !== through) return;
	const signal = AbortSignal.any([history.signal, options.signal, options.grant]);
	const processorKey = JSON.stringify([
		"comparison-history-v1",
		through,
		preferenceVersion,
		provider,
		requestedModel,
		policyVersion,
	]);
	const enabled = store.db.prepare(
		"SELECT 1 FROM local_adaptive_learning WHERE id=1 AND enabled=1 AND version=?",
	);
	const current = () =>
		!signal.aborted && store.db.open && !store.db.inTransaction && !!enabled.get(preferenceVersion);
	if (!current()) return;
	return { current, through, signal, processorKey };
}

function resume(access: ReturnType<typeof beginLearningAccess>, processorKey: string) {
	const checkpoint = access.readCheckpoint(processorKey);
	const position = checkpoint?.cursorKey
		? cursor.parse(JSON.parse(checkpoint.cursorKey))
		: { after: null, rescanAt: 0 };
	return { ...position, expectedGeneration: checkpoint?.generation ?? 0 };
}

/** One supervised batch, independent of the live scheduler. A crash between
 * completion and checkpointing is safe because both paths share pair leases. */
export async function runComparisonBackfill(store: PackDeliveryStore, options: Batch) {
	try {
		return await scanBatch(store, options);
	} catch (error) {
		// A concurrent batch advanced the cursor or the scanned revision changed.
		// The next visit must resume from the durable position, never this stale copy.
		if (error instanceof Error && error.message === "learning_checkpoint_conflict") return null;
		throw error;
	}
}

async function scanBatch(store: PackDeliveryStore, options: Batch) {
	const request = { ...options };
	const permit = authorize(store, request);
	if (!permit) return null;
	const { processorKey, signal, through, current } = permit;
	const access = beginLearningAccess(store, request.repository);
	let { after, rescanAt, expectedGeneration } = resume(access, processorKey);
	const progress = { scanned: 0, saved: 0, failures: 0 };
	if (Date.now() < rescanAt) return progress;
	while (progress.scanned < request.budget && current()) {
		const row = access.nextRevision(after);
		if (!row || row.updatedAt > through) {
			// Revisit expired leases and late commits, without repeatedly walking an idle store.
			access.writeCheckpoint({
				processorKey,
				expectedGeneration,
				cursorKey: JSON.stringify({ after: null, rescanAt: Date.now() + 60_000 }),
			});
			break;
		}
		progress.scanned++;
		try {
			const result = await compareNewObservation(store, {
				...request,
				signal,
				through,
				memoryId: row.id,
				memoryRev: row.memoryRev,
			});
			if (result) progress.saved++;
		} catch {
			progress.failures++;
		}
		if (!current()) return null;
		after = [row.updatedAt, row.id];
		access.writeCheckpoint({
			processorKey,
			expectedGeneration,
			scanned: row,
			cursorKey: JSON.stringify({ after, rescanAt: 0 }),
		});
		expectedGeneration++;
	}
	return progress;
}
