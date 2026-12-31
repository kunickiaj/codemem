/**
 * Reporting a sync that gave up on a locked store must not wait for that lock again: it blocks
 * the process for another timeout, and the failing write would take the place of the result.
 */
import { type Database, withoutBusyWait } from "./db.js";
import { isTransientSqliteBusy } from "./maintenance-jobs.js";
import { readPairingInstanceId } from "./pairing-instance.js";

export const isStoreLocked = (error: string | null | undefined): boolean =>
	error != null && isTransientSqliteBusy(new Error(error));

/** Does the write, or skips it when `error` says the store is locked and it still is. */
export function writeUnlessLocked(
	db: Database,
	error: string | null | undefined,
	write: () => void,
): void {
	if (isStoreLocked(error)) withoutBusyWait(db, write);
	else write();
}

interface KeptWrite {
	peerDeviceId: string;
	pairing: string | null;
	write: () => void;
}

/** By database file, so that a later connection writes what an earlier one couldn't. */
const kept = new Map<string | Database, KeptWrite[]>();
const MAX_KEPT = 100;

const keyOf = (db: Database) => (db.memory ? db : db.name);

/**
 * Writes what was kept, oldest first, and stops at a locked store. A write for a pairing that
 * has ended since is dropped.
 */
export function writeKeptSyncAttempts(db: Database): void {
	const queue = kept.get(keyOf(db));
	// A transaction that rolls back would take the kept writes with it.
	if (!queue || db.inTransaction) return;
	try {
		for (let next = queue[0]; next; next = queue[0]) {
			if (readPairingInstanceId(db, next.peerDeviceId) === next.pairing) next.write();
			queue.shift();
		}
		kept.delete(keyOf(db));
	} catch (error) {
		if (!isTransientSqliteBusy(error)) {
			queue.shift();
			throw error;
		}
	}
}

/**
 * Writes an attempt row, after any that are still kept. A locked store never makes this throw:
 * the row is kept and written with the next one. It doesn't wait when the attempt itself failed
 * on the lock.
 */
export function writeOrKeepSyncAttempt(
	db: Database,
	attempt: { peerDeviceId: string; error: string | null | undefined; write: () => void },
): void {
	const { peerDeviceId, error, write } = attempt;
	if (db.inTransaction) {
		write();
		return;
	}
	const queue = kept.get(keyOf(db)) ?? [];
	queue.push({ peerDeviceId, pairing: readPairingInstanceId(db, peerDeviceId), write });
	if (queue.length > MAX_KEPT) queue.shift();
	kept.set(keyOf(db), queue);
	writeUnlessLocked(db, error, () => writeKeptSyncAttempts(db));
}
