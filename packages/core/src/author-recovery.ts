import type { Database } from "./db.js";

/*
 * Once the check of who wrote an arriving memory is on, a person's answer about a device can make
 * memories acceptable that it sent earlier. So each answer leaves a request to read that device's
 * memories again. Nothing reads the requests yet.
 */

export type AuthorRecoveryCause = "device_confirmed" | "key_approved";

/**
 * Replaces every earlier request for the device, so reading starts at the first page again. Call it
 * in the transaction that stores the answer.
 *
 * The cause only says which answer came last. Whether the request still counts has to be read from
 * the confirmation and the accepted key when it is used, because both can end within one pairing.
 */
export function requestAuthorRecovery(
	db: Database,
	{ deviceId, pairingInstanceId }: { deviceId: string; pairingInstanceId: string },
	cause: AuthorRecoveryCause,
): void {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	db.prepare("DELETE FROM authorship_recovery WHERE peer_device_id = ?").run(deviceId);
	db.prepare(`INSERT INTO authorship_recovery(peer_device_id, pairing_instance_id, scope_id, cause,
		requested_at) VALUES (?, ?, '', ?, ?)`).run(
		deviceId,
		pairingInstanceId,
		cause,
		new Date().toISOString(),
	);
}
