/**
 * The newest authorized delete each memory's author sent for it in a scope.
 *
 * A delete for a memory this device doesn't store leaves no row to compare a
 * later upsert against, and op retention prunes the delete op itself. So the
 * apply that accepts an authorized delete writes its clock here, keyed by import
 * key, scope and author device, in the same transaction. Retention never prunes
 * this table. `newerTombstoneSuppresses` in sync-replication.ts reads it before an
 * upsert or a snapshot item creates a memory again. A delete from another sender,
 * or for another scope, has its own key and suppresses nothing else.
 */

import type { Database } from "./db.js";
import { columnExists, tableExists } from "./schema-lookups.js";

/**
 * Creates the table. The transaction that creates it also records the delete ops
 * already stored, so deletes applied before this table existed keep suppressing
 * older upserts. Ops are inserted oldest first, so each key keeps its newest. An
 * old store whose op log has no scope column yet gets the table on the first open
 * after the column is added, and that backfill covers deletes applied meanwhile.
 */
export function ensureMemoryTombstoneSchema(db: Database): void {
	if (tableExists(db, "memory_tombstones")) return;
	const opLog = tableExists(db, "replication_ops");
	if (opLog && !columnExists(db, "replication_ops", "scope_id")) return;
	db.transaction(() => {
		db.exec(`CREATE TABLE memory_tombstones (
			import_key TEXT NOT NULL,
			scope_id TEXT NOT NULL,
			author_device_id TEXT NOT NULL,
			clock_rev INTEGER NOT NULL,
			clock_updated_at TEXT NOT NULL,
			clock_device_id TEXT NOT NULL,
			PRIMARY KEY (import_key, scope_id, author_device_id)
		)`);
		if (!opLog) return;
		db.exec(`INSERT INTO memory_tombstones
			(import_key, scope_id, author_device_id, clock_rev, clock_updated_at, clock_device_id)
			SELECT entity_id, TRIM(scope_id), clock_device_id, clock_rev, clock_updated_at, clock_device_id
			FROM replication_ops
			WHERE entity_type = 'memory_item' AND op_type = 'delete'
			  AND TRIM(COALESCE(scope_id, '')) != '' AND TRIM(COALESCE(clock_device_id, '')) != ''
			  AND device_id = clock_device_id
			ORDER BY clock_rev, clock_updated_at, clock_device_id
			ON CONFLICT(import_key, scope_id, author_device_id) DO UPDATE SET
				clock_rev = excluded.clock_rev,
				clock_updated_at = excluded.clock_updated_at,
				clock_device_id = excluded.clock_device_id`);
	})();
}
