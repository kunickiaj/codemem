import type { Database } from "./db.js";
import { columnExists } from "./schema-lookups.js";

/*
 * A person's confirmation that sync without a coordinator may run for one pairing. Only
 * `codemem sync pair --accept` records it, so pairings saved any other way, or before this
 * confirmation existed, have none. It names the pinned key and the pairing instance it was
 * given for, and a schema trigger clears it when the pairing's key or instance changes.
 */

/** Records the confirmation for the pairing as it is stored now. */
export function recordPairAcceptance(db: Database, peerDeviceId: string): void {
	db.prepare(`UPDATE sync_peers SET pair_accepted_fingerprint = pinned_fingerprint,
		pair_accepted_instance_id = pairing_instance_id WHERE peer_device_id = ?`).run(peerDeviceId);
}

export function pairAccepted(db: Database, peerDeviceId: string): boolean {
	return (
		db
			.prepare(`SELECT 1 FROM sync_peers WHERE peer_device_id = ?
				AND pair_accepted_fingerprint = pinned_fingerprint
				AND pair_accepted_instance_id = pairing_instance_id`)
			.pluck()
			.get(peerDeviceId) === 1
	);
}

/** Adds the two columns and the trigger that clears them. Running it again changes nothing. */
export function addPairAcceptanceSchema(db: Database): void {
	for (const column of ["pair_accepted_fingerprint", "pair_accepted_instance_id"]) {
		if (columnExists(db, "sync_peers", column)) continue;
		db.exec(`ALTER TABLE sync_peers ADD COLUMN ${column} TEXT`);
	}
	db.exec(`
		CREATE TRIGGER IF NOT EXISTS sync_peers_pair_acceptance_cleared
		AFTER UPDATE OF pinned_fingerprint, public_key, pairing_instance_id ON sync_peers
		WHEN OLD.pinned_fingerprint IS NOT NEW.pinned_fingerprint
			OR OLD.public_key IS NOT NEW.public_key
			OR OLD.pairing_instance_id IS NOT NEW.pairing_instance_id
		BEGIN
			UPDATE sync_peers SET pair_accepted_fingerprint = NULL, pair_accepted_instance_id = NULL
			WHERE peer_device_id = NEW.peer_device_id;
		END;
	`);
}
