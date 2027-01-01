import type { Database } from "./db.js";

/*
 * Changes from paired devices that this device did not apply. The record is local, holds no
 * memory text. Sync reads it only to ask for changes again (`exchange-skipped.ts`), and never to
 * decide what may be stored. The writer is in `unapplied-changes.ts`.
 */

/** Adds the two tables. Running it again changes nothing. */
export function addUnappliedChangesSchema(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS unapplied_changes (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			peer_device_id TEXT NOT NULL,
			pairing_instance TEXT NOT NULL,
			stream TEXT NOT NULL,
			change_token TEXT NOT NULL,
			key_token TEXT,
			writer_token TEXT,
			kind TEXT NOT NULL,
			reason TEXT NOT NULL,
			path TEXT NOT NULL,
			version INTEGER,
			changed_at TEXT,
			copy_ids TEXT NOT NULL,
			first_seen_at TEXT NOT NULL,
			last_seen_at TEXT NOT NULL,
			dismissed_at TEXT,
			UNIQUE (peer_device_id, pairing_instance, stream, change_token)
		) STRICT;
		CREATE TABLE IF NOT EXISTS unapplied_change_marks (
			peer_device_id TEXT PRIMARY KEY NOT NULL,
			since TEXT,
			dismissed_at TEXT
		) STRICT;
		-- The one mark for the whole store, set when a peer can't get a mark of its own.
		INSERT OR IGNORE INTO unapplied_change_marks (peer_device_id, since) VALUES ('', NULL);
	`);
}
