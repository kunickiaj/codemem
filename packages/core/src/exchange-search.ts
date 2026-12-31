import type { Database } from "./db.js";
import { queueVectorBackfillForIncrementalSync } from "./vector-migration.js";
import { bestEffortMaintainVectorsForSyncFallback } from "./vectors.js";

/** The memories that an exchange stored or removed here. */
export interface ExchangeSearchWork {
	upsertMemoryIds?: number[];
	deletedMemoryIds?: number[];
}

/**
 * Notes the search vector work for what an exchange changed, and does it right away when it can't
 * be queued. Returns what failed, or null.
 */
export async function updateExchangeSearch(
	db: Database,
	{ upsertMemoryIds = [], deletedMemoryIds = [] }: ExchangeSearchWork,
): Promise<string | null> {
	const work = { upsertMemoryIds, deleteMemoryIds: deletedMemoryIds };
	try {
		queueVectorBackfillForIncrementalSync(db, work);
		return null;
	} catch (queueError) {
		const fallback = await bestEffortMaintainVectorsForSyncFallback(db, work);
		if (!fallback.errors.length) return null;
		const message = queueError instanceof Error ? queueError.message : String(queueError);
		return `vector catch-up failed: ${message}; fallback failed: ${fallback.errors.join("; ")}`;
	}
}
