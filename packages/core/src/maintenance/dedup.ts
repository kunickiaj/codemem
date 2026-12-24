/* Near-duplicate memory deactivation.
 */

import type { Database } from "../db.js";
import { writeMemoryRevision } from "../memory-revision-writes.js";

export interface DedupNearDuplicatesResult {
	checked: number;
	deactivated: number;
	pairs: Array<{ kept_id: number; deactivated_id: number; title: string }>;
}

export interface DedupNearDuplicatesOptions {
	/** Max time gap in milliseconds between duplicate candidates (default: 1 hour). */
	windowMs?: number;
	limit?: number | null;
	dryRun?: boolean;
}

interface DuplicateRow {
	id_a: number;
	conf_a: number;
	created_a: string;
	rev_a: number | null;
	title: string;
	id_b: number;
	conf_b: number;
	created_b: string;
	rev_b: number | null;
	title_b: string;
}

/** Whether the first of a pair is kept: the higher confidence, or on a tie the more recent one. */
function keepsFirst(row: DuplicateRow): boolean {
	if (row.conf_a > row.conf_b) return true;
	if (row.conf_b > row.conf_a) return false;
	return row.created_a > row.created_b;
}

/** The duplicate to hide, with the revision and title it was picked by. */
function duplicateToHide(row: DuplicateRow) {
	const { id_a, id_b, title } = row;
	return keepsFirst(row)
		? { pair: { kept_id: id_a, deactivated_id: id_b, title }, rev: row.rev_b, title: row.title_b }
		: { pair: { kept_id: id_b, deactivated_id: id_a, title }, rev: row.rev_a, title };
}

/**
 * Find and deactivate near-duplicate memories: cross-session pairs with
 * identical normalized titles created within a configurable time window.
 *
 * Keeps the higher-confidence member (ties: most recent). Does not delete
 * rows: it sets `active = 0` and clears any old deletion time.
 */
export function dedupNearDuplicateMemories(
	db: Database,
	opts: DedupNearDuplicatesOptions = {},
): DedupNearDuplicatesResult {
	const windowMs = opts.windowMs ?? 3_600_000; // 1 hour
	const windowSeconds = windowMs / 1000;
	const limitClause = opts.limit != null && opts.limit > 0 ? `LIMIT ${Number(opts.limit)}` : "";

	// Find cross-session pairs with identical normalized titles within the time window.
	// Self-join ordered so a.id < b.id to avoid duplicate pair reporting.
	const pairRows = db
		.prepare(
			`SELECT
				a.id AS id_a, a.confidence AS conf_a, a.created_at AS created_a,
				a.rev AS rev_a, a.title AS title,
				b.id AS id_b, b.confidence AS conf_b, b.created_at AS created_b,
				b.rev AS rev_b, b.title AS title_b
			 FROM memory_items a
			 JOIN memory_items b
			   ON LOWER(TRIM(a.title)) = LOWER(TRIM(b.title))
			   AND a.id < b.id
			   AND a.session_id != b.session_id
			   AND a.active = 1
			   AND b.active = 1
			   AND ABS(JULIANDAY(a.created_at) - JULIANDAY(b.created_at)) * 86400 <= ?
			 ORDER BY a.created_at DESC
			 ${limitClause}`,
		)
		.all(windowSeconds) as DuplicateRow[];

	const checked = pairRows.length;
	const duplicates = new Map<number, ReturnType<typeof duplicateToHide>>();
	for (const row of pairRows) {
		const duplicate = duplicateToHide(row);
		const { deactivated_id } = duplicate.pair;
		if (!duplicates.has(deactivated_id)) duplicates.set(deactivated_id, duplicate);
	}

	if (duplicates.size === 0 || opts.dryRun === true) {
		const pairs = [...duplicates.values()].map(({ pair }) => pair);
		return { checked, deactivated: pairs.length, pairs };
	}

	const now = new Date().toISOString();
	const pairs: DedupNearDuplicatesResult["pairs"] = [];
	// Each deactivation is a new revision with its delete op, so peers that hold the memory drop it.
	db.transaction(() => {
		for (const { pair, rev, title } of duplicates.values()) {
			// The same rules as deactivateLowSignalMemories: no old deletion time stays, and a memory
			// that another process forgot or changed since it was read is left alone.
			const written = writeMemoryRevision(db, {
				memoryId: pair.deactivated_id,
				changes: { active: 0, deleted_at: null },
				expectedRev: rev,
				expectedValues: { active: 1, title },
				now,
			});
			if (written) pairs.push(pair);
		}
	})();

	return { checked, deactivated: pairs.length, pairs };
}
