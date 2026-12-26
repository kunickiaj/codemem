import { requestAuthorRecovery } from "./author-recovery.js";
import type { Database } from "./db.js";
import { type PinnedPeer, validPin } from "./memory-retirement-trust.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { tableExists } from "./schema-lookups.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

/*
 * The key accepted for each device that writes memories. It outlives the pairing, so a device ID
 * that comes back with another key isn't taken for the same author until a person says so.
 */

export interface PinnedKey {
	publicKey: string;
	fingerprint: string;
	pairingInstanceId: string;
	/** Whether a person paired exactly this key here. Otherwise a coordinator supplied it. */
	pairedByPerson: boolean;
}

/** The key pinned for a paired device now, or null when the pairing has no valid one. */
export function pinnedKey(db: Database, deviceId: string): PinnedKey | null {
	const row = db
		.prepare(`SELECT public_key, pinned_fingerprint, explicit_pairing_fingerprint
			FROM sync_peers WHERE peer_device_id = ?`)
		.get(deviceId) as
		| {
				public_key: string | null;
				pinned_fingerprint: string | null;
				explicit_pairing_fingerprint: string | null;
		  }
		| undefined;
	const pairingInstanceId = readPairingInstanceId(db, deviceId);
	if (!row?.public_key || !pairingInstanceId) return null;
	const fingerprint = fingerprintPublicKey(row.public_key);
	if (row.pinned_fingerprint !== fingerprint) return null;
	return {
		publicKey: row.public_key,
		fingerprint,
		pairingInstanceId,
		pairedByPerson: row.explicit_pairing_fingerprint === fingerprint,
	};
}

/**
 * - `accepted`: this is the key recorded for the device.
 * - `first_contact`: nothing shows that the device ever had another key.
 * - `changed`: the device had another key, and nobody approved this one.
 */
export type AuthorKeyState = "accepted" | "first_contact" | "changed";

/** How this key relates to what is known about the device. Reads only. */
export function authorKeyState(
	db: Database,
	deviceId: string,
	fingerprint: string,
): AuthorKeyState {
	const earlier = earlierAuthorKeys(db, deviceId);
	if (earlier.some((key) => key !== fingerprint)) return "changed";
	return acceptedAuthorKey(db, deviceId) === fingerprint ? "accepted" : "first_contact";
}

/**
 * The fingerprints a device is known by: the accepted one, or before any was accepted, the ones
 * that were kept when its pairing was removed.
 */
export function earlierAuthorKeys(db: Database, deviceId: string): string[] {
	const accepted = acceptedAuthorKey(db, deviceId);
	if (accepted) return [accepted];
	if (!tableExists(db, "memory_retirement_peer_trust")) return [];
	const kept = db
		.prepare(`SELECT public_key, pinned_fingerprint FROM memory_retirement_peer_trust
			WHERE peer_device_id = ? ORDER BY local_device_id`)
		.all(deviceId) as PinnedPeer[];
	return [...new Set(kept.filter(validPin).map((pin) => pin.pinned_fingerprint))];
}

function acceptedAuthorKey(db: Database, deviceId: string): string | null {
	const accepted = db
		.prepare("SELECT fingerprint FROM memory_author_keys WHERE device_id = ?")
		.pluck()
		.get(deviceId) as string | undefined;
	return accepted ?? null;
}

/**
 * Records the first key a device wrote with. Call it only in the transaction that accepts text the
 * device itself sent over a connection authenticated with this key. A known device keeps its key.
 */
export function recordFirstAuthorKey(db: Database, deviceId: string): void {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	const key = pinnedKey(db, deviceId);
	if (!key || authorKeyState(db, deviceId, key.fingerprint) !== "first_contact") return;
	db.prepare(`INSERT INTO memory_author_keys(device_id, public_key, fingerprint, source, accepted_at)
		VALUES (?, ?, ?, ?, ?)`).run(
		deviceId,
		key.publicKey,
		key.fingerprint,
		key.pairedByPerson ? "paired" : "coordinator",
		new Date().toISOString(),
	);
}

/**
 * Accepts a device's changed key, for a person who saw the earlier and the new fingerprint. Returns
 * false and changes nothing when either isn't the one stored now.
 */
export function approveAuthorKey(
	db: Database,
	input: { deviceId: string; shownEarlier: readonly string[]; shownFingerprint: string },
): boolean {
	return db
		.transaction(() => {
			const { deviceId, shownEarlier, shownFingerprint } = input;
			const key = pinnedKey(db, deviceId);
			if (key?.fingerprint !== shownFingerprint) return false;
			const earlier = earlierAuthorKeys(db, deviceId);
			if (JSON.stringify(earlier) !== JSON.stringify(shownEarlier)) return false;
			if (authorKeyState(db, deviceId, shownFingerprint) !== "changed") return false;
			db.prepare(`INSERT INTO memory_author_keys(device_id, public_key, fingerprint, source, accepted_at)
				VALUES (?, ?, ?, 'approved', ?)
				ON CONFLICT(device_id) DO UPDATE SET public_key = excluded.public_key,
					fingerprint = excluded.fingerprint, source = excluded.source,
					accepted_at = excluded.accepted_at`).run(
				deviceId,
				key.publicKey,
				key.fingerprint,
				new Date().toISOString(),
			);
			requestAuthorRecovery(db, { ...key, deviceId }, "key_approved");
			return true;
		})
		.immediate();
}
