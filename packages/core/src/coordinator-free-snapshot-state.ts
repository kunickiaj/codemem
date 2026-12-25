import type { Database } from "./db.js";

/*
 * Sync without a coordinator, which codemem no longer has, kept snapshot progress and receipts
 * for each pairing. A store that still has those tables loses a device's rows when it is
 * unpaired.
 */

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
