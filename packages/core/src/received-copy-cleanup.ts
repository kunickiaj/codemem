import type { Database } from "./db.js";
import { reconcileStalePeerReceivedRows } from "./sync-replication.js";
import { queueVectorBackfillForIncrementalSync } from "./vector-migration.js";
import { bestEffortMaintainVectorsForSyncFallback } from "./vectors.js";

/** The paired peer whose copies are cleaned up. */
export interface ReceivedCopyCleanup {
	localDeviceId: string;
	peerDeviceId: string;
	keysDir?: string;
	/** Spaces with a check of their own, whose copies stay as they are. */
	excludedScopeIds?: ReadonlySet<string>;
}

/**
 * Deletes the copies from one peer that this device may no longer keep, by the rules of
 * `reconcileStalePeerReceivedRows`. How far this device has read their Spaces, from any peer, is
 * forgotten in the same transaction. Returns the deleted memories' IDs, which the caller has to
 * take out of the search index.
 */
export function deleteCopiesWithoutAccess(
	db: Database,
	{ localDeviceId, peerDeviceId, keysDir, excludedScopeIds }: ReceivedCopyCleanup,
): number[] {
	// Without a peer the rules would go over the copies from every device.
	if (!peerDeviceId.trim()) throw new Error("peerDeviceId must be a non-empty string");
	return reconcileStalePeerReceivedRows(db, {
		localDeviceId,
		peerDeviceId,
		keysDir,
		excludedScopeIds,
		onlyDeletableScopes: true,
	}).deleted_memory_ids;
}

/** Deletes those copies and takes them out of the search index. */
export async function cleanUpReceivedCopies(
	db: Database,
	cleanup: ReceivedCopyCleanup,
): Promise<void> {
	const deleteMemoryIds = deleteCopiesWithoutAccess(db, cleanup);
	if (deleteMemoryIds.length === 0) return;
	const vectorWork = { upsertMemoryIds: [], deleteMemoryIds };
	try {
		queueVectorBackfillForIncrementalSync(db, vectorWork);
	} catch (queueError) {
		const fallback = await bestEffortMaintainVectorsForSyncFallback(db, vectorWork);
		if (fallback.errors.length === 0) return;
		const queueDetail = queueError instanceof Error ? queueError.message : String(queueError);
		throw new Error(
			`peer recovery vector cleanup failed: ${queueDetail}; fallback failed: ${fallback.errors.join("; ")}`,
		);
	}
}
