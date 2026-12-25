import { type Database, withoutBusyWait } from "./db.js";
import { isTransientSqliteBusy } from "./maintenance-jobs.js";
import {
	recordSyncTransferObservation,
	type SyncTransferErrorCode,
	type SyncTransferObservationSource,
} from "./sync-transfer-activity.js";

/**
 * Records that a transfer failed with `error`. When the store was locked, this does not wait for
 * the lock again: that would block the process for a second timeout and replace the first error.
 */
export function recordSyncTransferFailure(
	db: Database,
	peerDeviceId: string,
	direction: "send" | "receive",
	failure: {
		error: unknown;
		errorCode: SyncTransferErrorCode;
		source?: SyncTransferObservationSource;
	},
): void {
	const { error, ...observation } = failure;
	const record = () => recordSyncTransferObservation(db, peerDeviceId, direction, observation);
	if (isTransientSqliteBusy(error)) withoutBusyWait(db, record);
	else record();
}
