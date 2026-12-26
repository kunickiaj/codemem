/* Near-duplicate memory deactivation.
 */

import type { Database } from "../db.js";
import type { CheckedReadContext } from "../filters.js";
import { localReadContext, readableMemorySql } from "../local-read-context.js";
import { inOneSnapshot } from "../memory-reads.js";
import { writeMemoryRevision } from "../memory-revision-writes.js";

export interface DedupNearDuplicatesResult {
	checked: number;
	deactivated: number;
	/** Memories planned to be hidden but left alone, because one of their pair changed first. */
	skipped: number;
	/** Memories planned to be hidden but left alone, because this device can't read the better one. */
	unreadable: number;
	/** The title is null when this device may not read the memory it comes from. */
	pairs: Array<{ kept_id: number; deactivated_id: number; title: string | null }>;
}

export interface DedupNearDuplicatesOptions {
	/** Max time gap in milliseconds between duplicate candidates (default: 1 hour). */
	windowMs?: number;
	limit?: number | null;
	dryRun?: boolean;
	/** What this device may read, asked again for each check. By default it comes from the store. */
	readContext?: () => CheckedReadContext;
}

/** Checks memories against the Spaces that this device may read, at the time of the call. */
type ReadableIds = (ids: readonly number[]) => Set<number>;

function readableIds(db: Database, context: () => CheckedReadContext): ReadableIds {
	return (ids) => {
		const readable = readableMemorySql(context());
		const rows = db
			.prepare(`SELECT id FROM memory_items
				WHERE id IN (SELECT value FROM json_each(?)) AND ${readable.sql}`)
			.pluck()
			.all(JSON.stringify(ids), ...readable.params) as number[];
		return new Set(rows);
	};
}

/** Whether hiding the duplicate would leave this device without a copy that it can read. */
function hidesLastReadable({ kept, hidden }: PlannedPair, readable: Set<number>): boolean {
	return readable.has(hidden.id) && !readable.has(kept.id);
}

function reportedPair({ kept, hidden }: PlannedPair, readable: Set<number>): HiddenPair {
	// Both titles are the same except for case and spaces. The older memory's is shown if possible.
	const byAge = [kept, hidden].sort((a, b) => a.id - b.id);
	const title = byAge.find(({ id }) => readable.has(id))?.title ?? null;
	return { kept_id: kept.id, deactivated_id: hidden.id, title };
}

interface DuplicateRow {
	id_a: number;
	conf_a: number;
	created_a: string;
	rev_a: number | null;
	updated_a: string;
	metadata_a: string | null;
	body_a: string;
	deleted_a: string | null;
	title: string;
	id_b: number;
	conf_b: number;
	created_b: string;
	rev_b: number | null;
	updated_b: string;
	metadata_b: string | null;
	body_b: string;
	deleted_b: string | null;
	title_b: string;
}

/** Whether the first of a pair is kept: the higher confidence, or on a tie the more recent one. */
function keepsFirst(row: DuplicateRow): boolean {
	if (row.conf_a > row.conf_b) return true;
	if (row.conf_b > row.conf_a) return false;
	return row.created_a > row.created_b;
}

/** One of a pair, as it was when the pair was found. */
interface MemoryAsRead {
	id: number;
	rev: number | null;
	updatedAt: string;
	title: string;
	confidence: number;
	metadata: string | null;
	body: string;
	deletedAt: string | null;
}

/** A duplicate to hide, and the better memory that is the reason to hide it. */
interface PlannedPair {
	kept: MemoryAsRead;
	hidden: MemoryAsRead;
}

type HiddenPair = DedupNearDuplicatesResult["pairs"][number];

function planPair(row: DuplicateRow): PlannedPair {
	const first: MemoryAsRead = {
		id: row.id_a,
		rev: row.rev_a,
		updatedAt: row.updated_a,
		title: row.title,
		confidence: row.conf_a,
		metadata: row.metadata_a,
		body: row.body_a,
		deletedAt: row.deleted_a,
	};
	const second: MemoryAsRead = {
		id: row.id_b,
		rev: row.rev_b,
		updatedAt: row.updated_b,
		title: row.title_b,
		confidence: row.conf_b,
		metadata: row.metadata_b,
		body: row.body_b,
		deletedAt: row.deleted_b,
	};
	const [kept, hidden] = keepsFirst(row) ? [first, second] : [second, first];
	return { kept, hidden };
}

/**
 * Whether a memory is still active and as it was read. Another device's change can win at the same
 * revision by its time, or at the same time by its device ID, which is in the metadata. Redacting a
 * secret in a copy from another device changes only its text.
 */
function isUnchanged(db: Database, memory: MemoryAsRead): boolean {
	const { id, rev, updatedAt, title, confidence, metadata, body } = memory;
	return (
		db
			.prepare(
				`SELECT 1 FROM memory_items
				 WHERE id = ? AND active = 1 AND rev IS ? AND updated_at IS ? AND title IS ?
				   AND confidence IS ? AND metadata_json IS ? AND body_text IS ?`,
			)
			.get(id, rev, updatedAt, title, confidence, metadata, body) !== undefined
	);
}

/**
 * Whether a memory has a deletion time, even a blank one. An import can leave one on an active
 * memory. Packs leave such a memory out, so it is no reason to hide another.
 */
function isMarkedDeleted(db: Database, id: number): boolean {
	return (
		db.prepare("SELECT 1 FROM memory_items WHERE id = ? AND deleted_at IS NOT NULL").get(id) !==
		undefined
	);
}

/**
 * Hide the planned duplicates and return the pairs that were carried out. A pair is left alone when
 * either memory was forgotten or changed since it was read, or when the better one is now marked
 * deleted. The caller's transaction must hold the write lock, so that nothing changes between a
 * check and its write.
 */
function hideDuplicates(db: Database, planned: PlannedPair[], readable: Set<number>): HiddenPair[] {
	const now = new Date().toISOString();
	const readableUntilHiddenHere = new Set<number>();
	const justifiesHiding = (kept: MemoryAsRead) =>
		// The better memory may itself have been hidden just now, for one that is better still.
		readableUntilHiddenHere.has(kept.id) ||
		(isUnchanged(db, kept) && !isMarkedDeleted(db, kept.id));
	const pairs: HiddenPair[] = [];
	for (const plan of planned) {
		const { kept, hidden } = plan;
		if (!justifiesHiding(kept) || !isUnchanged(db, hidden)) continue;
		// Hiding the memory clears its deletion time.
		const wasMarkedDeleted = isMarkedDeleted(db, hidden.id);
		const written = writeMemoryRevision(db, {
			memoryId: hidden.id,
			// As in deactivateLowSignalMemories, no old deletion time stays on a hidden memory.
			changes: { active: 0, deleted_at: null },
			now,
		});
		if (!written) continue;
		if (!wasMarkedDeleted) readableUntilHiddenHere.add(hidden.id);
		pairs.push(reportedPair(plan, readable));
	}
	return pairs;
}

/**
 * Find and deactivate near-duplicate memories: cross-session pairs with
 * identical normalized titles created within a configurable time window.
 *
 * Keeps the higher-confidence member (ties: most recent). Does not delete
 * rows: it sets `active = 0` and clears any old deletion time. Hides nothing for a
 * better memory that is marked deleted, or that this device can't read while it can read the
 * duplicate. Skips a pair when either memory was forgotten or changed after the pair was found.
 */
export function dedupNearDuplicateMemories(
	db: Database,
	opts: DedupNearDuplicatesOptions = {},
): DedupNearDuplicatesResult {
	// A dry run shows titles from the plan, so they are checked as of when they were read. Otherwise
	// the check runs again under the write lock, and each memory is compared with the plan.
	return opts.dryRun === true ? inOneSnapshot(db, () => dedup(db, opts)) : dedup(db, opts);
}

function dedup(db: Database, opts: DedupNearDuplicatesOptions): DedupNearDuplicatesResult {
	const windowMs = opts.windowMs ?? 3_600_000; // 1 hour
	const windowSeconds = windowMs / 1000;
	const limitClause = opts.limit != null && opts.limit > 0 ? `LIMIT ${Number(opts.limit)}` : "";

	// Find cross-session pairs with identical normalized titles within the time window.
	// Self-join ordered so a.id < b.id to avoid duplicate pair reporting.
	const pairRows = db
		.prepare(
			`SELECT
				a.id AS id_a, a.confidence AS conf_a, a.created_at AS created_a,
				a.rev AS rev_a, a.updated_at AS updated_a, a.metadata_json AS metadata_a,
				a.body_text AS body_a, a.deleted_at AS deleted_a,
				a.title AS title,
				b.id AS id_b, b.confidence AS conf_b, b.created_at AS created_b,
				b.rev AS rev_b, b.updated_at AS updated_b, b.metadata_json AS metadata_b,
				b.body_text AS body_b, b.deleted_at AS deleted_b,
				b.title AS title_b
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
	const duplicates = new Map<number, PlannedPair>();
	for (const row of pairRows) {
		const planned = planPair(row);
		if (!duplicates.has(planned.hidden.id)) duplicates.set(planned.hidden.id, planned);
	}
	// Dropped only after each memory has its one reason to be hidden. Choosing another reason
	// instead could hide a memory that would otherwise stay.
	const planned = [...duplicates.values()].filter(({ kept }) => kept.deletedAt === null);

	const readableNow = readableIds(db, opts.readContext ?? (() => localReadContext(db)));
	const allowed = () => {
		const readable = readableNow(planned.flatMap(({ kept, hidden }) => [kept.id, hidden.id]));
		return { readable, plans: planned.filter((plan) => !hidesLastReadable(plan, readable)) };
	};
	if (planned.length === 0 || opts.dryRun === true) {
		const { readable, plans } = allowed();
		const pairs = plans.map((plan) => reportedPair(plan, readable));
		const unreadable = planned.length - plans.length;
		return { checked, deactivated: pairs.length, skipped: 0, unreadable, pairs };
	}

	// Each deactivation is a new revision with its delete op, so peers that hold the memory drop it.
	return db
		.transaction(() => {
			const { readable, plans } = allowed();
			const pairs = hideDuplicates(db, plans, readable);
			return {
				checked,
				deactivated: pairs.length,
				skipped: plans.length - pairs.length,
				unreadable: planned.length - plans.length,
				pairs,
			};
		})
		.immediate();
}
