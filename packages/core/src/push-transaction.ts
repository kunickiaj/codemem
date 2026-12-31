import type { Database } from "./db.js";
import { recordSyncTransferFailure } from "./sync-transfer-failure.js";
import { recordingUnapplied } from "./unapplied-changes.js";

/**
 * Runs everything that reads or writes the changes of one push in one write transaction, so
 * nothing can change between a check and the write.
 */
export function writingPush<T>(
	db: Database,
	{ peerDeviceId, selected }: { peerDeviceId: string; selected: boolean },
	write: () => T,
): T {
	try {
		// The record of skipped changes waits for the end of this transaction.
		return recordingUnapplied(db, () => db.transaction(write).immediate());
	} catch (error) {
		// The apply recorded the failure inside the transaction, which took it back.
		if (!selected)
			recordSyncTransferFailure(db, peerDeviceId, "receive", {
				error,
				errorCode: "apply_failed",
				source: "inbound",
			});
		throw error;
	}
}
