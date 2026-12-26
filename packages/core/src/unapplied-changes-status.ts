/*
 * Reads the record of changes that were not applied, for status output only. Nothing that
 * applies, refuses or sends a change may import this.
 */

import type { Database } from "./db.js";

export interface UnappliedChangeCount {
	/** Changes and refused batches listed and not dismissed. */
	count: number;
	/** True when there were more than the record keeps. */
	more: boolean;
}

export function countUnappliedChanges(db: Database): UnappliedChangeCount {
	const count = db
		.prepare("SELECT COUNT(*) FROM unapplied_changes WHERE dismissed_at IS NULL")
		.pluck()
		.get() as number;
	const marked = db
		.prepare(
			"SELECT 1 FROM unapplied_change_marks WHERE since IS NOT NULL AND dismissed_at IS NULL LIMIT 1",
		)
		.get();
	return { count, more: marked !== undefined };
}
