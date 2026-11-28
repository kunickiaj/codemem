/**
 * Memories this device stores more than one copy of in one scope, now. Sync
 * serves, sends and applies none of their copies while that lasts
 * (storedCopyWithheld and opTargetsAmbiguousCopies in sync-replication.ts), so
 * `codemem sync duplicates` lists them for someone to remove the extra copies.
 */

import type { Database } from "./db.js";

/** A memory stored more than once in one scope, with its copies' row IDs. */
export interface DuplicatedMemoryCopies {
	scope_id: string | null;
	memory_ids: number[];
}

export function listDuplicatedMemoryCopies(db: Database): DuplicatedMemoryCopies[] {
	const groups = db
		.prepare(
			`SELECT scope_id, GROUP_CONCAT(id) AS ids FROM memory_items
			 WHERE import_key IS NOT NULL
			 GROUP BY import_key, scope_id HAVING COUNT(*) > 1
			 ORDER BY scope_id, MIN(id)`,
		)
		.all() as Array<{ scope_id: string | null; ids: string }>;
	return groups.map((group) => ({
		scope_id: group.scope_id,
		memory_ids: group.ids
			.split(",")
			.map(Number)
			.sort((left, right) => left - right),
	}));
}
