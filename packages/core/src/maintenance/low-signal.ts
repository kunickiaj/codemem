/* Low-signal memory deactivation for the maintenance surface.
 */

import type { Database } from "../db.js";
import { isLowSignalObservation } from "../ingest-filters.js";
import { writeMemoryRevision } from "../memory-revision-writes.js";

export interface DeactivateLowSignalResult {
	checked: number;
	deactivated: number;
}

export interface DeactivateLowSignalMemoriesOptions {
	kinds?: string[] | null;
	limit?: number | null;
	dryRun?: boolean;
}

const DEFAULT_LOW_SIGNAL_KINDS = [
	"observation",
	"discovery",
	"change",
	"feature",
	"bugfix",
	"refactor",
	"decision",
	"note",
	"entities",
	"session_summary",
];

const OBSERVATION_EQUIVALENT_KINDS = [
	"observation",
	"bugfix",
	"feature",
	"refactor",
	"change",
	"discovery",
	"decision",
	"exploration",
];

/**
 * Deactivate low-signal observations only.
 */
export function deactivateLowSignalObservations(
	db: Database,
	limit?: number | null,
	dryRun = false,
): DeactivateLowSignalResult {
	return deactivateLowSignalMemories(db, {
		kinds: OBSERVATION_EQUIVALENT_KINDS,
		limit,
		dryRun,
	});
}

/**
 * Deactivate low-signal memories across selected kinds (does not delete rows).
 */
export function deactivateLowSignalMemories(
	db: Database,
	opts: DeactivateLowSignalMemoriesOptions = {},
): DeactivateLowSignalResult {
	const selectedKinds =
		opts.kinds?.map((kind) => kind.trim()).filter((kind) => kind.length > 0) ?? [];
	const kinds = selectedKinds.length > 0 ? selectedKinds : DEFAULT_LOW_SIGNAL_KINDS;
	const placeholders = kinds.map(() => "?").join(",");
	const params: unknown[] = [...kinds];
	let limitClause = "";
	if (opts.limit != null && opts.limit > 0) {
		limitClause = "LIMIT ?";
		params.push(opts.limit);
	}

	const rows = db
		.prepare(
			`SELECT id, rev, title, body_text
			 FROM memory_items
			 WHERE kind IN (${placeholders}) AND active = 1
			 ORDER BY id DESC
			 ${limitClause}`,
		)
		.all(...params) as Array<{
		id: number;
		rev: number | null;
		title: string | null;
		body_text: string | null;
	}>;

	const checked = rows.length;
	const lowSignal = rows.filter((row) => isLowSignalObservation(row.body_text || row.title || ""));

	if (lowSignal.length === 0 || opts.dryRun === true) {
		return { checked, deactivated: lowSignal.length };
	}

	const now = new Date().toISOString();
	let deactivated = 0;
	// Each deactivation is a new revision with its delete op, so peers that hold the memory drop it.
	db.transaction(() => {
		for (const { id, rev, title, body_text } of lowSignal) {
			const written = writeMemoryRevision(db, {
				memoryId: id,
				// An import can be active with an old deletion time. Hidden with it, the memory would
				// look like one the person already forgot.
				changes: { active: 0, deleted_at: null },
				// Another process may have forgotten or changed the memory since it was read.
				expectedRev: rev,
				expectedValues: { active: 1, title, body_text },
				now,
			});
			if (written) deactivated++;
		}
	})();

	return { checked, deactivated };
}
