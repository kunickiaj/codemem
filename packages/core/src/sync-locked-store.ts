/**
 * Reporting a failed sync must not wait for a locked store: waiting blocks the process for
 * another timeout, and the report that then fails would take the place of the result.
 */
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { type Database, ensureSyncAttemptTransportColumn, withoutBusyWait } from "./db.js";
import { isTransientSqliteBusy } from "./maintenance-jobs.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import * as schema from "./schema.js";

export type SyncAttemptRow = typeof schema.syncAttempts.$inferInsert;

/** Does the write unless the store is locked. Returns false when it didn't. */
export function writeWithoutWaiting(db: Database, write: () => void): boolean {
	let written = false;
	withoutBusyWait(db, () => {
		write();
		written = true;
	});
	return written;
}

interface KeptAttempt {
	row: SyncAttemptRow;
	pairing: string | null;
}

/** By database file, so that a later connection writes what an earlier one couldn't. */
const kept = new Map<string | Database, KeptAttempt[]>();
/** Each locked pass takes a whole busy timeout, so this covers many minutes of them. */
const MAX_KEPT = 100;

const keyOf = (db: Database) => (db.memory ? db : resolve(db.name));

function insert(db: Database, row: SyncAttemptRow): void {
	ensureSyncAttemptTransportColumn(db);
	drizzle(db, { schema }).insert(schema.syncAttempts).values(row).run();
}

/**
 * Writes the failures that are still kept, oldest first, and stops at a locked store. A failure
 * of a pairing that has ended since is dropped.
 */
export function writeKeptSyncAttempts(db: Database): void {
	const queue = kept.get(keyOf(db));
	// A transaction that rolls back would take the kept rows with it.
	if (!queue || db.inTransaction) return;
	try {
		for (let next = queue[0]; next; next = queue[0]) {
			const { row, pairing } = next;
			db.transaction(() => {
				if (readPairingInstanceId(db, row.peer_device_id) === pairing) insert(db, row);
			}).immediate();
			queue.shift();
		}
		kept.delete(keyOf(db));
	} catch (error) {
		if (!isTransientSqliteBusy(error)) throw error;
	}
}

/**
 * Writes an attempt row, after any that are still kept. A failed attempt never waits for a
 * locked store: its row is kept and written with a later one. A successful attempt is never
 * kept, so that a pass can't end up recorded as both.
 *
 * `pairing` is the peer's pairing when the attempt began, where the caller knows it.
 */
export function writeSyncAttempt(db: Database, row: SyncAttemptRow, pairing?: string | null): void {
	writeWithoutWaiting(db, () => writeKeptSyncAttempts(db));
	if (row.ok || db.inTransaction) {
		insert(db, row);
		return;
	}
	if (writeWithoutWaiting(db, () => insert(db, row))) return;
	const queue = kept.get(keyOf(db)) ?? [];
	queue.push({
		row,
		pairing: pairing === undefined ? readPairingInstanceId(db, row.peer_device_id) : pairing,
	});
	if (queue.length > MAX_KEPT) queue.shift();
	kept.set(keyOf(db), queue);
}
