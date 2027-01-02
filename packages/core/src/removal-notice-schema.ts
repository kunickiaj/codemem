import type { Database } from "./db.js";

/**
 * Lists the notices in the log that `removal-notice-records.ts` hasn't looked at. The trigger adds
 * later ones, also while an earlier release has the store open. It reads no memory and writes one
 * short row for each notice, so it is quick on any store.
 */
export function addRemovalNoticeSchema(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS removal_notices_to_record (op_id TEXT PRIMARY KEY) STRICT;
		INSERT OR IGNORE INTO removal_notices_to_record(op_id)
			SELECT op_id FROM replication_ops WHERE op_type = 'access_cleanup' ORDER BY rowid;
		CREATE TRIGGER IF NOT EXISTS removal_notice_logged AFTER INSERT ON replication_ops
		WHEN NEW.op_type = 'access_cleanup' BEGIN
			INSERT OR IGNORE INTO removal_notices_to_record(op_id) VALUES (NEW.op_id);
		END;
	`);
}
