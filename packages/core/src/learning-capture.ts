import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";

interface CaptureCheck {
	token: string;
	expected: bigint;
}

const batches = new WeakMap<Database, { check?: CaptureCheck }>();

/** Only the synchronous persistence loop shares checks. A savepoint is not a batch. */
export function withCaptureBatch<T>(db: Database, persist: () => T): T {
	if (!db.inTransaction || batches.has(db)) return persist();
	batches.set(db, {});
	try {
		return persist();
	} finally {
		batches.delete(db);
		db.exec("DELETE FROM project_learning_capture_check");
	}
}

/** Credit direct side-table rows only. Trigger effects remain visible in total_changes(). */
export function accountCaptureWrite(db: Database, result: { changes: number }): void {
	const check = batches.get(db)?.check;
	if (check) check.expected += BigInt(result.changes);
}

function changes(db: Database): bigint {
	return db.prepare<[], bigint>("SELECT total_changes()").safeIntegers().pluck().get() as bigint;
}

export function insertWithCaptureCheck(db: Database, insert: () => number): number {
	const batch = batches.get(db);
	if (!batch || !db.inTransaction) return insert();
	const prior = batch.check;
	batch.check = undefined;
	const token = randomUUID();
	// Rollback restores the previous token, but SQLite never rewinds total_changes().
	const reuse = prior && prior.expected === changes(db) ? prior.token : null;
	db.prepare(`INSERT INTO project_learning_capture_check(id, token, phase) VALUES(1, ?, 'full')
		ON CONFLICT(id) DO UPDATE SET token = excluded.token, verified_ids = '[]',
			phase = CASE WHEN phase = 'verified' AND token = ? THEN 'reuse' ELSE 'full' END,
			before_count = NULL`).run(token, reuse);
	const id = insert();
	// Flush deferred FTS writes before taking the counter snapshot.
	db.exec("SAVEPOINT capture_flush; RELEASE capture_flush");
	const verified = db
		.prepare<[string, number], { phase: string }>(`SELECT phase FROM project_learning_capture_check
		WHERE id = 1 AND token = ? AND EXISTS (SELECT 1 FROM json_each(verified_ids) WHERE value = ?)`)
		.get(token, id);
	if (!verified) throw new Error("learning_source_replacement");
	if (verified.phase === "verified") batch.check = { token, expected: changes(db) };
	return id;
}
