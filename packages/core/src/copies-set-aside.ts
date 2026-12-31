/**
 * Copies that a person set aside on this device, because the same memory is stored more than once.
 *
 * Such a copy stays stored as it is, and sync sends what it sent before. Two things change here: this
 * device no longer shows it (`filters.ts`), and it no longer counts when a change by the memory's
 * author could mean several copies (`pickedCopyId` in `sync-replication.ts`).
 */
import type { Database } from "./db.js";
import { memoryCopyId, storedCopyId } from "./memory-copy-provenance.js";
import { tableExists } from "./schema-lookups.js";

/** A store from before schema step 57 has no choices to read. */
const keepsSetAsideCopies = (db: Database): boolean => tableExists(db, "memory_copies_set_aside");

/** SQL that is 1 unless the memory with this row ID was set aside. Most stores have none. */
export function notSetAsideSql(db: Database | undefined, memoryId: string): string {
	if (db && !keepsSetAsideCopies(db)) return "1";
	return `${memoryId} NOT IN (SELECT memory_id FROM memory_copies_set_aside
		CROSS JOIN memory_copy_identities USING (copy_id))`;
}

/** Leaves the copy out of what this device shows. A copy that already is keeps its time. */
export function setCopyAside(db: Database, memoryId: number, at: string): void {
	db.prepare(
		"INSERT OR IGNORE INTO memory_copies_set_aside(copy_id, set_aside_at) VALUES (?, ?)",
	).run(memoryCopyId(db, memoryId), at);
}

/** Shows the copy again, as it is stored now. */
export function endCopySetAside(db: Database, memoryId: number): void {
	const copyId = storedCopyId(db, memoryId);
	if (copyId === null || !keepsSetAsideCopies(db)) return;
	db.prepare("DELETE FROM memory_copies_set_aside WHERE copy_id = ?").run(copyId);
}

/** When the copy was set aside. Null for one that wasn't. */
export function copySetAsideAt(db: Database, memoryId: number): string | null {
	return allSetAsideAt(db, [memoryId]);
}

/** The row IDs of a memory's copies that were set aside. */
export function setAsideCopyIds(db: Database, importKey: string): number[] {
	if (!keepsSetAsideCopies(db)) return [];
	return db
		.prepare(`SELECT id FROM memory_items
			JOIN memory_copy_identities ON memory_id = id
			JOIN memory_copies_set_aside USING (copy_id)
			WHERE import_key = ? ORDER BY id`)
		.pluck()
		.all(importKey) as number[];
}

/** Which of these copies were set aside, with one read for all of them. */
export function setAsideAmong(db: Database, memoryIds: readonly number[]): Set<number> {
	if (memoryIds.length === 0 || !keepsSetAsideCopies(db)) return new Set();
	const ids = db
		.prepare(`SELECT memory_id FROM memory_copies_set_aside
			JOIN memory_copy_identities USING (copy_id)
			WHERE memory_id IN (SELECT value FROM json_each(?))`)
		.pluck()
		.all(JSON.stringify(memoryIds)) as number[];
	return new Set(ids);
}

/**
 * Whether the person already picked the copy to use, so that at most one is left that wasn't set
 * aside. Copies in `untouched` don't count, because the change that asks leaves them alone.
 */
export function isCopyPicked(
	db: Database,
	importKey: string,
	untouched: readonly number[] = [],
): boolean {
	const setAside = setAsideCopyIds(db, importKey);
	if (setAside.length === 0) return false;
	const ids = db
		.prepare("SELECT id FROM memory_items WHERE import_key = ?")
		.pluck()
		.all(importKey) as number[];
	return ids.filter((id) => !setAside.includes(id) && !untouched.includes(id)).length <= 1;
}

/** When the newest of these copies was set aside. Null unless all of them were. */
export function allSetAsideAt(db: Database, memoryIds: readonly number[]): string | null {
	if (memoryIds.length === 0 || !keepsSetAsideCopies(db)) return null;
	const { count, at } = db
		.prepare(`SELECT COUNT(*) AS count, MAX(set_aside_at) AS at FROM memory_copies_set_aside
			JOIN memory_copy_identities USING (copy_id)
			WHERE memory_id IN (SELECT value FROM json_each(?))`)
		.get(JSON.stringify(memoryIds)) as { count: number; at: string | null };
	return count === memoryIds.length ? at : null;
}
