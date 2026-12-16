import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import { repositoryDiscoveryRevision } from "./repository-discovery-index.js";

interface CaptureCheck {
	// A committed check has no live row in the transaction-local table.
	token: string | null;
	expected: bigint;
}

interface CommittedCheck {
	version: number;
	expected: bigint;
	discovery: number | null;
}

interface Batch {
	check?: CaptureCheck;
}

const batches = new WeakMap<Database, Batch>();
const committed = new WeakMap<Database, CommittedCheck>();
const rawEvents = new WeakMap<Database, CommittedCheck>();

/** Carry an existing check through a synchronous raw-event transaction. Never
 * publish from a savepoint or refresh the peer version outside the capture lock. */
export function rawEventTransaction<T>(
	db: Database,
	write: () => T,
	mode: "immediate" | "deferred" = "immediate",
): T {
	const run = db.transaction(write)[mode];
	const prior = committed.get(db);
	if (!prior) return run();
	committed.delete(db);
	if (db.inTransaction) return run();
	rawEvents.set(db, prior);
	try {
		const result = run();
		const next = rawEvents.get(db);
		if (next && !db.inTransaction && next.expected === changes(db)) committed.set(db, next);
		return result;
	} finally {
		rawEvents.delete(db);
	}
}

/** Only direct raw-event writes, including single-row RETURNING results. */
export function accountRawEventWrite(db: Database, rows: number): void {
	const prior = rawEvents.get(db);
	if (prior) prior.expected += BigInt(rows);
}

function finishCheck(db: Database, batch: Batch, version: number): CommittedCheck | undefined {
	const check = batch.check;
	if (check?.token) {
		const receipt = db
			.prepare("DELETE FROM project_learning_capture_check WHERE token = ? AND phase = 'verified'")
			.run(check.token);
		// Include the exact receipt deletion, never absorb an unexpected tail write.
		const expected = check.expected + 1n;
		if (receipt.changes === 1 && expected === changes(db)) {
			return { version, expected, discovery: repositoryDiscoveryRevision(db) };
		}
	}
	db.exec("DELETE FROM project_learning_capture_check");
	return undefined;
}

/** Only publish after our own COMMIT succeeds. A nested RELEASE is not a commit. */
export function captureTransaction<T>(db: Database, write: () => T): T {
	if (db.inTransaction) return db.transaction(write).immediate();
	const prior = committed.get(db);
	committed.delete(db);
	let next: CommittedCheck | undefined;
	const result = db
		.transaction(() => {
			// data_version only detects *other* connections. Read it under the write lock.
			const version = db.pragma("data_version", { simple: true }) as number;
			const batch: Batch = {};
			if (prior && prior.version === version && prior.expected === changes(db)) {
				batch.check = { token: null, expected: prior.expected };
			}
			batches.set(db, batch);
			try {
				const value = write();
				next = finishCheck(db, batch, version);
				return value;
			} finally {
				batches.delete(db);
			}
		})
		.immediate();
	if (next && !db.inTransaction && next.expected === changes(db)) committed.set(db, next);
	return result;
}

/** Inside a raw flush, the session update is provisional until the owned commit. */
export function accountSessionWrite(db: Database, rows: number): void {
	if (db.inTransaction) committed.delete(db);
	const checks = db.inTransaction ? rawEvents : committed;
	const prior = checks.get(db);
	if (!prior) return;
	checks.delete(db);
	if (rows !== 1 || prior.discovery === null) return;
	// The discovery trigger increments its revision for each new or edited session.
	// Require evidence for that second write rather than allowing an arbitrary delta.
	const discovery = repositoryDiscoveryRevision(db);
	if (discovery !== prior.discovery + 1 || !Number.isSafeInteger(discovery)) return;
	const expected = prior.expected + 2n;
	if (expected === changes(db)) checks.set(db, { ...prior, expected, discovery });
}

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

function corpusEpoch(db: Database): bigint | undefined {
	try {
		return db
			.prepare<[], bigint>(
				"SELECT epoch FROM vector_corpus_epoch WHERE id = 1 AND typeof(epoch) = 'integer'",
			)
			.safeIntegers()
			.pluck()
			.get();
	} catch {
		// The epoch table is optional. Without it the next insert must verify again.
		return undefined;
	}
}

/** The full UPDATE guard still runs. Only reuse its result when the retirement
 * and its vector invalidation explain every write, including trigger effects. */
export function retireCaptureSummary(db: Database, retire: () => { changes: number }): void {
	const batch = batches.get(db);
	const prior = batch?.check;
	if (!batch || !prior?.token || prior.expected !== changes(db)) {
		retire();
		return;
	}
	batch.check = undefined;
	const before = corpusEpoch(db);
	const result = retire();
	if (before === undefined || result.changes !== 1 || corpusEpoch(db) !== before + 1n) return;
	const expected = prior.expected + BigInt(result.changes) + 1n;
	if (changes(db) === expected) batch.check = { token: prior.token, expected };
}

export function insertWithCaptureCheck(db: Database, insert: () => number): number {
	const batch = batches.get(db);
	if (!batch || !db.inTransaction) return insert();
	const prior = batch.check;
	batch.check = undefined;
	const token = randomUUID();
	// Rollback restores the previous token, but SQLite never rewinds total_changes().
	const reuse = prior && prior.expected === changes(db) ? prior : undefined;
	db.prepare(`INSERT INTO project_learning_capture_check(id, token, phase) VALUES(1, ?, ?)
		ON CONFLICT(id) DO UPDATE SET token = excluded.token, verified_ids = '[]',
			phase = CASE WHEN phase = 'verified' AND token = ? THEN 'reuse' ELSE 'full' END,
			before_count = NULL`).run(
		token,
		reuse?.token === null ? "reuse" : "full",
		reuse?.token ?? null,
	);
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
