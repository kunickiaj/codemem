/**
 * The newest authorized delete each memory's author sent for it in a scope.
 *
 * A delete for a memory this device doesn't store leaves no row to compare a
 * later upsert against, and op retention prunes the delete op itself. So the
 * incremental apply that accepts a delete from its author writes its clock here,
 * keyed by import key, scope and author device, in the same transaction, and so
 * does forgetting a memory this device created. Retention never prunes this table.
 * `newerTombstoneSuppresses` in sync-replication.ts reads it before an incremental
 * upsert creates a memory again, and `deletedBeforeSnapshotItem` before a snapshot does.
 *
 * A tombstone is verified when this device stored the key with matching
 * provenance. A sender can add unverified tombstones without limit, one per key,
 * so each sender keeps at most UNVERIFIED_TOMBSTONES_PER_SENDER of them, and the
 * oldest go first. Verified tombstones are never evicted; each needs a stored row.
 * `person_delete_clock` is independent of the ordinary clock. Only new writes
 * with deletion provenance populate it. Backfill may include re-filing ops.
 */

import { compiledRead } from "./compiled-read.js";
import type { Database } from "./db.js";
import { UNVERIFIED_TOMBSTONES_PER_SENDER } from "./memory-tombstone-limits.js";
import { columnExists, tableExists } from "./schema-lookups.js";

export interface TombstoneRecord {
	import_key: string;
	scope_id: string;
	author_device_id: string;
	clock_rev: number;
	clock_updated_at: string;
	clock_device_id: string;
	verified: boolean;
}

/** The retained delete clock for this key, scope and creator. */
export function retainedMemoryTombstoneClock(
	db: Database,
	key: string,
	scopeId: string,
	author: string,
): readonly [number, string, string] | null {
	if (!tableExists(db, "memory_tombstones")) return null;
	const row = compiledRead(
		db,
		`SELECT clock_rev, clock_updated_at, clock_device_id FROM memory_tombstones
		WHERE import_key = ? AND scope_id = ? AND author_device_id = ?`,
	).get(key, scopeId, author) as
		| Pick<TombstoneRecord, "clock_rev" | "clock_updated_at" | "clock_device_id">
		| undefined;
	return row ? [row.clock_rev, row.clock_updated_at, row.clock_device_id] : null;
}

/** Every deletion recorded for this key in this scope, one per author. */
export function retainedMemoryTombstones(
	db: Database,
	key: string,
	scopeId: string,
): TombstoneRecord[] {
	if (!tableExists(db, "memory_tombstones")) return [];
	const rows = db
		.prepare(`SELECT import_key, scope_id, author_device_id, clock_rev, clock_updated_at,
			clock_device_id, verified FROM memory_tombstones WHERE import_key = ? AND scope_id = ?`)
		.all(key, scopeId) as Array<Omit<TombstoneRecord, "verified"> & { verified: number }>;
	return rows.map((row) => ({ ...row, verified: row.verified === 1 }));
}

/**
 * Creates the table. The transaction that creates it also records the delete ops
 * already stored, oldest first so each key keeps its newest, then applies the cap.
 * An old store whose op log has no scope column, or whose memories have no import
 * key or origin column, gets the table on the first open after those columns are
 * added, and that backfill covers deletes applied meanwhile.
 */
export function ensureMemoryTombstoneSchema(db: Database): void {
	if (tableExists(db, "memory_tombstones")) {
		ensurePersonDeleteClockColumn(db);
		return;
	}
	const opLog = tableExists(db, "replication_ops");
	if (opLog && !backfillColumnsPresent(db)) return;
	db.transaction(() => {
		db.exec(`CREATE TABLE memory_tombstones (
			import_key TEXT NOT NULL,
			scope_id TEXT NOT NULL,
			author_device_id TEXT NOT NULL,
			clock_rev INTEGER NOT NULL,
			clock_updated_at TEXT NOT NULL,
			clock_device_id TEXT NOT NULL,
			verified INTEGER NOT NULL DEFAULT 0,
			person_delete_clock TEXT,
			PRIMARY KEY (import_key, scope_id, author_device_id)
		);
		CREATE INDEX idx_memory_tombstones_author ON memory_tombstones(author_device_id, verified);`);
		if (!opLog) return;
		db.exec(`INSERT INTO memory_tombstones
			(import_key, scope_id, author_device_id, clock_rev, clock_updated_at, clock_device_id, verified)
			SELECT op.entity_id, TRIM(op.scope_id), op.clock_device_id, op.clock_rev, op.clock_updated_at,
				op.clock_device_id,
				EXISTS (SELECT 1 FROM memory_items AS memory
				        WHERE memory.import_key = op.entity_id AND memory.origin_device_id = op.clock_device_id)
			FROM replication_ops AS op
			WHERE op.entity_type = 'memory_item' AND op.op_type = 'delete'
			  AND TRIM(COALESCE(op.scope_id, '')) != '' AND TRIM(COALESCE(op.clock_device_id, '')) != ''
			  AND op.device_id = op.clock_device_id
			ORDER BY op.clock_rev, op.clock_updated_at, op.clock_device_id
			ON CONFLICT(import_key, scope_id, author_device_id) DO UPDATE SET
				clock_rev = excluded.clock_rev,
				clock_updated_at = excluded.clock_updated_at,
				clock_device_id = excluded.clock_device_id,
				verified = MAX(verified, excluded.verified)`);
		db.prepare(
			`DELETE FROM memory_tombstones WHERE rowid IN (
				SELECT rowid FROM (
					SELECT rowid, ROW_NUMBER() OVER (PARTITION BY author_device_id ORDER BY rowid DESC) AS newest
					FROM memory_tombstones WHERE verified = 0)
				WHERE newest > ?)`,
		).run(UNVERIFIED_TOMBSTONES_PER_SENDER);
	})();
}

function ensurePersonDeleteClockColumn(db: Database): void {
	if (columnExists(db, "memory_tombstones", "person_delete_clock")) return;
	try {
		db.exec("ALTER TABLE memory_tombstones ADD COLUMN person_delete_clock TEXT");
	} catch (error) {
		// Another process opening the store may have added it after our check.
		if (!columnExists(db, "memory_tombstones", "person_delete_clock")) throw error;
	}
}

function backfillColumnsPresent(db: Database): boolean {
	return (
		columnExists(db, "replication_ops", "scope_id") &&
		columnExists(db, "memory_items", "import_key") &&
		columnExists(db, "memory_items", "origin_device_id")
	);
}

/**
 * Stores a tombstone. `replaceClock` is false when the stored one is at least as
 * new: then only its verification can change. Recording an unverified tombstone
 * evicts its sender's oldest unverified ones past the cap.
 */
export function storeTombstone(
	db: Database,
	tombstone: TombstoneRecord,
	options: { replaceClock: boolean },
): void {
	db.prepare(
		`INSERT INTO memory_tombstones
		 (import_key, scope_id, author_device_id, clock_rev, clock_updated_at, clock_device_id, verified)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(import_key, scope_id, author_device_id) DO UPDATE SET
			clock_rev = CASE WHEN ? THEN excluded.clock_rev ELSE clock_rev END,
			clock_updated_at = CASE WHEN ? THEN excluded.clock_updated_at ELSE clock_updated_at END,
			clock_device_id = CASE WHEN ? THEN excluded.clock_device_id ELSE clock_device_id END,
			verified = MAX(verified, excluded.verified)`,
	).run(
		tombstone.import_key,
		tombstone.scope_id,
		tombstone.author_device_id,
		tombstone.clock_rev,
		tombstone.clock_updated_at,
		tombstone.clock_device_id,
		tombstone.verified ? 1 : 0,
		...Array(3).fill(options.replaceClock ? 1 : 0),
	);
	if (!tombstone.verified) evictUnverifiedTombstones(db, tombstone.author_device_id);
}

/** Removes a sender's oldest unverified tombstones beyond the cap, read from its index. */
function evictUnverifiedTombstones(db: Database, author: string): void {
	const count = Number(
		db
			.prepare("SELECT COUNT(*) FROM memory_tombstones WHERE author_device_id = ? AND verified = 0")
			.pluck()
			.get(author),
	);
	if (count <= UNVERIFIED_TOMBSTONES_PER_SENDER) return;
	db.prepare(
		`DELETE FROM memory_tombstones WHERE rowid IN (
			SELECT rowid FROM memory_tombstones WHERE author_device_id = ? AND verified = 0
			ORDER BY rowid LIMIT ?)`,
	).run(author, count - UNVERIFIED_TOMBSTONES_PER_SENDER);
}
