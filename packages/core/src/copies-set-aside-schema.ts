import type { Database } from "./db.js";

/**
 * Adds the table of the copies that a person set aside on this device (copies-set-aside.ts), empty.
 * Running it again changes nothing. Earlier releases ignore it, so they show such a copy.
 */
export function addCopiesSetAsideSchema(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS memory_copies_set_aside (
			copy_id TEXT PRIMARY KEY NOT NULL,
			set_aside_at TEXT NOT NULL
		) STRICT, WITHOUT ROWID;
		CREATE TRIGGER IF NOT EXISTS memory_copies_set_aside_forget
		AFTER DELETE ON memory_copy_identities
		BEGIN DELETE FROM memory_copies_set_aside WHERE copy_id = OLD.copy_id; END;
		-- SQLite replaces a row without running the triggers for a deletion, so the new row would
		-- take over the choice made about the old one.
		CREATE TRIGGER IF NOT EXISTS memory_copies_set_aside_end_replaced
		AFTER INSERT ON memory_items
		WHEN EXISTS (SELECT 1 FROM memory_copy_identities WHERE memory_id = NEW.id)
		BEGIN
			DELETE FROM memory_copies_set_aside WHERE copy_id =
				(SELECT copy_id FROM memory_copy_identities WHERE memory_id = NEW.id);
		END;
	`);
}
