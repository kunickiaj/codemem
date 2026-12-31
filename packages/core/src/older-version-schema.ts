import type { Database } from "./db.js";
import { columnExists } from "./schema-lookups.js";

/**
 * Adds when a device last dialed with an earlier protocol, when one that had was last connected with
 * the current one, and a trigger that clears both when the pairing gets another key or instance. A
 * successful sync clears the first in code: an earlier release sharing the store also records successes,
 * with devices that still can't sync with this one. Running it again changes nothing. Earlier
 * releases ignore all of it.
 */
export function addOlderVersionSchema(db: Database): void {
	if (!columnExists(db, "sync_peers", "older_version_seen_at"))
		db.exec("ALTER TABLE sync_peers ADD COLUMN older_version_seen_at TEXT");
	if (!columnExists(db, "sync_peers", "current_version_seen_at"))
		db.exec("ALTER TABLE sync_peers ADD COLUMN current_version_seen_at TEXT");
	db.exec(`
		CREATE TRIGGER IF NOT EXISTS sync_peers_older_version_repaired
		AFTER UPDATE OF pinned_fingerprint, public_key, pairing_instance_id ON sync_peers
		WHEN OLD.pinned_fingerprint IS NOT NEW.pinned_fingerprint
			OR OLD.public_key IS NOT NEW.public_key
			OR OLD.pairing_instance_id IS NOT NEW.pairing_instance_id
		BEGIN
			UPDATE sync_peers SET older_version_seen_at = NULL, current_version_seen_at = NULL
			WHERE peer_device_id = NEW.peer_device_id;
		END;
	`);
}
