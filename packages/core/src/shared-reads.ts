import type { Database } from "./db.js";

const shared = new WeakMap<Database, Map<string, unknown>>();

/**
 * Runs `read` so that {@link sharedRead} asks each question once. `read` must run in a transaction
 * and may not write: nothing an answer depends on can change then, also not by another process.
 */
export function sharingReads<T>(db: Database, read: () => T): T {
	if (!db.inTransaction) throw new Error("shared_reads_transaction_required");
	if (shared.has(db)) return read();
	shared.set(db, new Map());
	try {
		return read();
	} finally {
		shared.delete(db);
	}
}

/** The answer of this query, from an earlier call when {@link sharingReads} is running. */
export function sharedRead<T>(
	db: Database,
	{ sql, params }: { sql: string; params: readonly unknown[] },
	run: () => T,
): T {
	const answers = shared.get(db);
	if (!answers) return run();
	const key = JSON.stringify([sql, params]);
	if (!answers.has(key)) answers.set(key, run());
	return answers.get(key) as T;
}

/** Whether {@link sharingReads} is running, so that looking something up apart pays off. */
export const isSharingReads = (db: Database): boolean => shared.has(db);
