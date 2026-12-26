import type { Database } from "./db.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { recordSyncTransferFailure } from "./sync-transfer-failure.js";
import { recordingUnapplied } from "./unapplied-changes.js";

/**
 * Runs everything that reads or writes the changes of one push. A push that touches a selected
 * source has one write transaction for all of it. While arriving authors are checked every push
 * has, so that nothing can change between the check and the write.
 */
export function writingPush<T>(
	db: Database,
	{ peerDeviceId, selected }: { peerDeviceId: string; selected: boolean },
	write: () => T,
): T {
	if (!selected && !MEMORY_AUTHOR_CHECK_ENABLED) return write();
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
