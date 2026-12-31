import type { Database } from "./db.js";
import { columnExists } from "./schema-lookups.js";

/**
 * Adds the column and the triggers that clear it: on a successful attempt, and when the pairing gets
 * another key or instance. Running it again changes nothing. Earlier releases ignore all of it.
 */
export function addOlderVersionSchema(db: Database): void {
	if (!columnExists(db, "sync_peers", "older_version_seen_at"))
		db.exec("ALTER TABLE sync_peers ADD COLUMN older_version_seen_at TEXT");
	db.exec(`
		CREATE TRIGGER IF NOT EXISTS sync_peers_older_version_synced
		AFTER INSERT ON sync_attempts WHEN NEW.ok <> 0
		BEGIN
			UPDATE sync_peers SET older_version_seen_at = NULL
			WHERE peer_device_id = NEW.peer_device_id AND older_version_seen_at IS NOT NULL;
		END;
		CREATE TRIGGER IF NOT EXISTS sync_peers_older_version_repaired
		AFTER UPDATE OF pinned_fingerprint, public_key, pairing_instance_id ON sync_peers
		WHEN OLD.pinned_fingerprint IS NOT NEW.pinned_fingerprint
			OR OLD.public_key IS NOT NEW.public_key
			OR OLD.pairing_instance_id IS NOT NEW.pairing_instance_id
		BEGIN
			UPDATE sync_peers SET older_version_seen_at = NULL
			WHERE peer_device_id = NEW.peer_device_id;
		END;
	`);
}
