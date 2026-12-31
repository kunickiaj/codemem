import type { MemoryStore } from "@codemem/core";

/** How many memories both Feed lists count together, and how many of them are summaries. */
export interface FeedCounts {
	total: number;
	summaries: number;
}

interface CountQuery {
	/** Returns one row with the columns of `FeedCounts`. */
	sql: string;
	params: unknown[];
}

interface KeptCount {
	key: string;
	counts: FeedCounts;
}

const kept = new WeakMap<MemoryStore["db"], KeptCount>();

/** Changes with every write to the database, by this connection or another one. */
function databaseState(db: MemoryStore["db"]): [string, number] {
	const own = db.prepare("SELECT total_changes()").safeIntegers().pluck().get() as bigint;
	return [String(own), Number(db.pragma("data_version", { simple: true }))];
}

/**
 * Runs `query` unless nothing was written since the last time. It reads every memory, and the Feed
 * asks for the count of both lists on each refresh.
 */
export function countUnlessUnchanged(
	db: MemoryStore["db"],
	{ sql, params }: CountQuery,
): FeedCounts {
	// Read before counting, so a write in between makes the kept counts look old, not new.
	const key = JSON.stringify([databaseState(db), sql, params]);
	const last = kept.get(db);
	if (last?.key === key) return last.counts;
	const counts = db.prepare(sql).get(...params) as FeedCounts;
	// A rollback takes writes back without changing the state, so keep no counts of open writes.
	if (!db.inTransaction) kept.set(db, { key, counts });
	return counts;
}
