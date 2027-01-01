/**
 * Reporting a failed sync must not wait for a locked store: waiting blocks the process for
 * another timeout, and the report that then fails would take the place of the result.
 */
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { type Database, ensureSyncAttemptTransportColumn, withoutBusyWait } from "./db.js";
import { isTransientSqliteBusy } from "./maintenance-jobs.js";
import { pairingStillExists, readPairingInstanceId } from "./pairing-instance.js";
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

/**
 * For a status record that a later pass writes again. A store that stays locked past the busy
 * timeout is left as it was, so that a pass that worked isn't reported as failed.
 */
export function writeUnlessLocked(write: () => void): void {
	try {
		write();
	} catch (error) {
		if (!isTransientSqliteBusy(error)) throw error;
	}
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
	drizzle(db).insert(schema.syncAttempts).values(row).run();
}

/** A kept row is written only while the pairing it began under still exists. */
function insertKept(db: Database, { row, pairing }: KeptAttempt): void {
	// An empty peer ID is a device-wide diagnostic, which belongs to no pairing.
	if (row.peer_device_id !== "") {
		const exists = pairingStillExists(row.peer_device_id, null);
		if (db.prepare(`SELECT ${exists.sql}`).pluck().get(exists.params) !== 1) return;
		// Exact, so that a row from before the peer was paired isn't written for that pairing.
		if (readPairingInstanceId(db, row.peer_device_id) !== pairing) return;
	}
	insert(db, row);
}

/** Writes the kept failures, oldest first. Throws when the store is locked. */
function drain(db: Database): void {
	const queue = kept.get(keyOf(db));
	// A transaction that rolls back would take the kept rows with it.
	if (!queue || db.inTransaction) return;
	for (let next = queue[0]; next; next = queue[0]) {
		const attempt = next;
		try {
			db.transaction(() => insertKept(db, attempt)).immediate();
		} catch (error) {
			if (isTransientSqliteBusy(error)) throw error;
			// A row that can't be written would hold back every later one.
			console.warn("[codemem] dropped a failed sync attempt that could not be written");
		}
		queue.shift();
	}
	kept.delete(keyOf(db));
}

/** Writes what is kept, and leaves it kept when the store is locked. */
export function writeKeptSyncAttempts(db: Database): void {
	try {
		drain(db);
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
	const write = () => {
		drain(db);
		// A failure of a pairing that has ended is dropped, whether or not it had to be kept.
		if (row.ok || pairing === undefined) insert(db, row);
		else db.transaction(() => insertKept(db, { row, pairing })).immediate();
	};
	if (row.ok || db.inTransaction) {
		write();
		return;
	}
	if (writeWithoutWaiting(db, write)) return;
	const queue = kept.get(keyOf(db)) ?? [];
	queue.push({
		row,
		pairing: pairing === undefined ? readPairingInstanceId(db, row.peer_device_id) : pairing,
	});
	if (queue.length > MAX_KEPT) queue.shift();
	kept.set(keyOf(db), queue);
}
