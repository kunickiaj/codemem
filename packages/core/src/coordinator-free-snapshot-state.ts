import type { Database } from "./db.js";
import { readPairingInstanceId } from "./pairing-instance.js";

/*
 * What sync without a coordinator keeps about snapshots between two devices: how far this
 * device got taking a peer's snapshot or giving it its own, and which snapshot items it has
 * already applied from a peer. Both belong to one pairing. A pairing removed and created again
 * starts with neither, and unpairing deletes both.
 */

export type CoordinatorFreeSnapshotDirection = "pull" | "push";

/** A snapshot this device is taking from, or giving to, one peer, and where it got to. */
export interface CoordinatorFreeSnapshotState {
	generation: number;
	snapshot_id: string;
	page_token: string | null;
	/** The op cursor the snapshot covers up to, where ops continue once it completes. */
	resume_cursor: string | null;
	completed_at: string | null;
}

const TABLES_SQL = `CREATE TABLE IF NOT EXISTS coordinator_free_snapshot_progress (
	peer_device_id TEXT NOT NULL,
	pairing_instance_id TEXT NOT NULL,
	direction TEXT NOT NULL CHECK (direction IN ('pull', 'push')),
	generation INTEGER NOT NULL,
	snapshot_id TEXT NOT NULL,
	page_token TEXT,
	resume_cursor TEXT,
	completed_at TEXT,
	PRIMARY KEY (peer_device_id, pairing_instance_id, direction)
);
CREATE TABLE IF NOT EXISTS coordinator_free_snapshot_receipts (
	peer_device_id TEXT NOT NULL,
	pairing_instance_id TEXT NOT NULL,
	snapshot_id TEXT NOT NULL,
	import_key TEXT NOT NULL,
	clock_rev INTEGER NOT NULL,
	PRIMARY KEY (peer_device_id, pairing_instance_id, snapshot_id, import_key, clock_rev)
);`;

/** The pairing the state belongs to. Without one, nothing is read or kept. */
function pairingOf(db: Database, peerDeviceId: string): string | null {
	return readPairingInstanceId(db, peerDeviceId);
}

export function readCoordinatorFreeSnapshot(
	db: Database,
	peerDeviceId: string,
	direction: CoordinatorFreeSnapshotDirection,
): CoordinatorFreeSnapshotState | null {
	const pairing = pairingOf(db, peerDeviceId);
	if (!pairing) return null;
	db.exec(TABLES_SQL);
	const row = db
		.prepare(`SELECT generation, snapshot_id, page_token, resume_cursor, completed_at
			FROM coordinator_free_snapshot_progress
			WHERE peer_device_id = ? AND pairing_instance_id = ? AND direction = ?`)
		.get(peerDeviceId, pairing, direction) as CoordinatorFreeSnapshotState | undefined;
	return row ?? null;
}

export function saveCoordinatorFreeSnapshot(
	db: Database,
	peerDeviceId: string,
	direction: CoordinatorFreeSnapshotDirection,
	state: CoordinatorFreeSnapshotState | null,
): void {
	db.exec(TABLES_SQL);
	db.prepare(
		"DELETE FROM coordinator_free_snapshot_progress WHERE peer_device_id = ? AND direction = ?",
	).run(peerDeviceId, direction);
	const pairing = pairingOf(db, peerDeviceId);
	if (!state || !pairing) return;
	db.prepare(`INSERT INTO coordinator_free_snapshot_progress(peer_device_id, pairing_instance_id,
		direction, generation, snapshot_id, page_token, resume_cursor, completed_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
		peerDeviceId,
		pairing,
		direction,
		state.generation,
		state.snapshot_id,
		state.page_token,
		state.resume_cursor,
		state.completed_at,
	);
}

export interface SnapshotReceipt {
	/** The device the channel authenticated as the sender. */
	peerDeviceId: string;
	snapshotId: string;
	importKey: string;
	clockRev: number;
}

/** Whether this device already applied this item of the sender's snapshot in this pairing. */
export function hasSnapshotReceipt(db: Database, receipt: SnapshotReceipt): boolean {
	const pairing = pairingOf(db, receipt.peerDeviceId);
	if (!pairing) return false;
	db.exec(TABLES_SQL);
	return (
		db
			.prepare(`SELECT 1 FROM coordinator_free_snapshot_receipts WHERE peer_device_id = ?
				AND pairing_instance_id = ? AND snapshot_id = ? AND import_key = ? AND clock_rev = ?`)
			.get(
				receipt.peerDeviceId,
				pairing,
				receipt.snapshotId,
				receipt.importKey,
				receipt.clockRev,
			) !== undefined
	);
}

export function recordSnapshotReceipt(db: Database, receipt: SnapshotReceipt): void {
	const pairing = pairingOf(db, receipt.peerDeviceId);
	if (!pairing) return;
	db.exec(TABLES_SQL);
	db.prepare(`INSERT OR IGNORE INTO coordinator_free_snapshot_receipts(peer_device_id,
		pairing_instance_id, snapshot_id, import_key, clock_rev) VALUES (?, ?, ?, ?, ?)`).run(
		receipt.peerDeviceId,
		pairing,
		receipt.snapshotId,
		receipt.importKey,
		receipt.clockRev,
	);
}

/**
 * Keeps the receipts of the snapshot being applied and of the one before it, and deletes the
 * rest, so a peer that starts snapshot after snapshot leaves at most two snapshots' receipts.
 */
export function keepRecentSnapshotReceipts(
	db: Database,
	peerDeviceId: string,
	snapshotId: string,
): void {
	const pairing = pairingOf(db, peerDeviceId);
	if (!pairing) return;
	db.exec(TABLES_SQL);
	// The latest receipt names the snapshot applied most recently, or this one if it is underway.
	const previous = db
		.prepare(`SELECT snapshot_id FROM coordinator_free_snapshot_receipts
			WHERE peer_device_id = ? AND pairing_instance_id = ? AND snapshot_id != ?
			ORDER BY rowid DESC LIMIT 1`)
		.pluck()
		.get(peerDeviceId, pairing, snapshotId);
	db.prepare(`DELETE FROM coordinator_free_snapshot_receipts
		WHERE peer_device_id = ? AND pairing_instance_id = ? AND snapshot_id NOT IN (?, ?)`).run(
		peerDeviceId,
		pairing,
		snapshotId,
		typeof previous === "string" ? previous : snapshotId,
	);
}

/** Unpairing deletes the device's snapshot progress and receipts with its other sync progress. */
export function deleteCoordinatorFreeSnapshotState(db: Database, peerDeviceId: string): void {
	for (const table of [
		"coordinator_free_snapshot_progress",
		"coordinator_free_snapshot_receipts",
	]) {
		const present = db
			.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(table);
		if (present) db.prepare(`DELETE FROM ${table} WHERE peer_device_id = ?`).run(peerDeviceId);
	}
}
