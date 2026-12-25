/* Whether a hidden copy of a memory was deleted, by what this device still holds about the write
 * that hid it. The row can't show that: a cleanup, half of a move to another Space and a deletion
 * can all leave the same row, and so can a snapshot or an import of any of them. */
import type { Database } from "./db.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import type * as schema from "./schema.js";
import { clockDeviceIdFromMetadataJson } from "./sync-replication.js";

/** The same text for every copy, so it can't reveal where the copy came from. */
export class ForgetHistoryUncertainError extends Error {
	readonly code = "forget_history_uncertain";
	constructor() {
		super(
			"This memory is already inactive on this device, but codemem can't verify that it was forgotten. Nothing changed, and no new deletion was sent.",
		);
		this.name = "ForgetHistoryUncertainError";
	}
}

/** A copy that a move left behind. This doesn't say where to, since this device may not know it. */
export class ForgetMemoryMovedError extends Error {
	readonly code = "forget_memory_moved";
	constructor() {
		super("This memory moved. Try Forget again on a device where you can see it now.");
		this.name = "ForgetMemoryMovedError";
	}
}

type MemoryRow = Pick<
	typeof schema.memoryItems.$inferSelect,
	| "id"
	| "active"
	| "deleted_at"
	| "scope_id"
	| "import_key"
	| "rev"
	| "updated_at"
	| "metadata_json"
>;
interface HiddenRevision {
	memoryId: number;
	scopeId: string | null;
	key: string;
	rev: number;
	updatedAt: string;
	writer: string;
}

/**
 * Whether this copy is deleted, so another Forget has nothing to record. Otherwise its first
 * Forget has to record a deletion: the copy is active, or a cleanup hid it.
 *
 * Throws ForgetMemoryMovedError when the copy is the old side of a move, since the memory can still
 * be active elsewhere, and ForgetHistoryUncertainError when nothing here shows which of these it is.
 *
 * Another copy changed at the same time can make this uncertain. A caller that shows the answer
 * passes the copies the person may read, so that a hidden copy can't change it.
 */
export function isDeletedCopy(
	db: Database,
	row: MemoryRow,
	localDeviceId: string,
	readableCopyIds?: readonly number[],
): boolean {
	// A deletion always sets a time, and a cleanup clears it.
	if (row.active !== 0 || !row.deleted_at) return false;
	const revision = {
		memoryId: row.id,
		scopeId: row.scope_id,
		key: row.import_key ?? String(row.id),
		rev: row.rev ?? 0,
		updatedAt: row.updated_at,
		// A row that names no writer gets this device's ID in its ops.
		writer: clockDeviceIdFromMetadataJson(row.metadata_json) || localDeviceId,
	};
	if (wasForgottenHere(db, revision, localDeviceId)) return true;
	const [change, ...conflicting] = changesByOps(db, revision, readableCopyIds);
	if (change === undefined || change === "unclear" || conflicting.length > 0)
		throw new ForgetHistoryUncertainError();
	if (change === "moved") throw new ForgetMemoryMovedError();
	return change === "deleted";
}

/**
 * Forgetting a memory created here leaves a record that outlasts the op. A received deletion can
 * leave one too, but so can a backfilled op or a snapshot, which don't show what hid the copy.
 */
function wasForgottenHere(
	db: Database,
	{ memoryId, key, rev, updatedAt, writer }: HiddenRevision,
	localDeviceId: string,
): boolean {
	if (!memoryWrittenHere(db, memoryId, localDeviceId)) return false;
	const record = db.prepare(
		"SELECT 1 FROM memory_tombstones WHERE import_key = ? AND person_delete_clock = ?",
	);
	return record.get(key, JSON.stringify([rev, updatedAt, writer])) !== undefined;
}

type Change = "deleted" | "moved" | "saved" | "unclear";
const PAYLOAD = "CASE WHEN json_valid(payload_json) THEN payload_json END";

/**
 * What the ops that wrote this revision did. A save, or the new side of a move, left the memory
 * active for something to hide later without a new revision. That lets a Forget record a deletion,
 * so the op has to name this copy. One that doesn't can be about another copy: the two sides of a
 * move have the same revision, and so does a save that a backfill adds after it.
 *
 * The old side of a move is a reassign_scope op, or in the older form a delete that its ID tells
 * from a real one. The device that made the move holds both sides at the same revision, so there
 * the old one doesn't count for a copy that is in the Space the move went to.
 *
 * A backfilled delete only repeats the row, whatever hid it, and so does the same delete sent
 * again after it was placed in a Space. An op recorded here names its copy. One that names none
 * doesn't count while another copy was changed at the same time.
 */
function changesByOps(
	db: Database,
	revision: HiddenRevision,
	otherCopyIds?: readonly number[],
): Change[] {
	return db
		.prepare(`SELECT DISTINCT CASE
				WHEN op_type = 'delete' AND op_id GLOB '~scope-reassign:*' THEN 'moved'
				WHEN op_type = 'reassign_scope' AND json_extract(${PAYLOAD}, '$.side') = 'old'
					THEN CASE WHEN json_extract(${PAYLOAD}, '$.new_scope_id') IS NOT @scopeId
						THEN 'moved' END
				WHEN json_extract(${PAYLOAD}, '$.active') = 1
					THEN CASE WHEN copy_id IS NULL THEN 'unclear' ELSE 'saved' END
				WHEN op_type = 'delete' AND op_id NOT GLOB 'backfill:*'
					AND op_id NOT GLOB 'rescoped:backfill:*' THEN 'deleted' END AS change
			FROM replication_ops LEFT JOIN replication_op_copies USING (op_id)
			WHERE change IS NOT NULL AND entity_type = 'memory_item' AND entity_id = @key
				AND clock_rev = @rev AND clock_updated_at = @updatedAt AND clock_device_id = @writer
				AND CASE WHEN copy_id IS NULL
					THEN NOT EXISTS (SELECT 1 FROM memory_items WHERE import_key = @key
						AND id <> @memoryId AND updated_at = @updatedAt
						AND (@otherCopyIds IS NULL OR id IN (SELECT value FROM json_each(@otherCopyIds))))
					ELSE copy_id = (SELECT copy_id FROM memory_copy_identities
						WHERE memory_id = @memoryId) END`)
		.pluck()
		.all({
			...revision,
			otherCopyIds: otherCopyIds ? JSON.stringify(otherCopyIds) : null,
		}) as Change[];
}
