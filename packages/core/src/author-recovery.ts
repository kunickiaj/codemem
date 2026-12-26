import type { Database } from "./db.js";

/*
 * Once the check of who wrote an arriving memory is on, a person's answer about a device can make
 * memories acceptable that it sent earlier. So each answer leaves a request to read that device's
 * memories again. Nothing reads the requests yet.
 */

export type AuthorRecoveryCause = "device_confirmed" | "key_approved";

interface AnsweredKey {
	deviceId: string;
	/** Fingerprint of the key that the answer was given for. */
	fingerprint: string;
	pairingInstanceId: string;
}

/**
 * Replaces every earlier request for the device, so reading starts at the first page again. Call it
 * in the transaction that stores the answer.
 *
 * One cause is enough for both answers. An approval ends only when the key changes or the pairing
 * ends, which also ends a confirmation. A confirmation can end alone, so it never replaces an
 * approval that still waits. Whoever uses a request has to check that its cause still counts.
 */
export function requestAuthorRecovery(
	db: Database,
	key: AnsweredKey,
	answer: AuthorRecoveryCause,
): void {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	const cause = approvalWaits(db, key) ? "key_approved" : answer;
	db.prepare("DELETE FROM authorship_recovery WHERE peer_device_id = ?").run(key.deviceId);
	db.prepare(`INSERT INTO authorship_recovery(peer_device_id, pairing_instance_id, scope_id, cause,
		requested_at) VALUES (?, ?, '', ?, ?)`).run(
		key.deviceId,
		key.pairingInstanceId,
		cause,
		new Date().toISOString(),
	);
}

/** Whether a request from approving exactly this key, in this pairing, isn't finished. */
function approvalWaits(
	db: Database,
	{ deviceId, fingerprint, pairingInstanceId }: AnsweredKey,
): boolean {
	const waiting = db
		.prepare(`SELECT 1 FROM authorship_recovery AS request
			JOIN memory_author_keys AS accepted ON accepted.device_id = request.peer_device_id
			WHERE request.peer_device_id = ? AND request.pairing_instance_id = ?
				AND request.cause = 'key_approved' AND request.finished_at IS NULL
				AND accepted.fingerprint = ?`)
		.get(deviceId, pairingInstanceId, fingerprint);
	return waiting !== undefined;
}
