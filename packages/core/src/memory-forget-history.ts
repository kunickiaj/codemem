/* Whether a hidden copy of a memory was deleted, by what this device still holds about the write
 * that hid it. The row can't show that: a cleanup, half of a move to another Space and a deletion
 * can all leave the same row, and so can a snapshot or an import of any of them. */
import { type Database, fromJson } from "./db.js";
import { clockDeviceIdFromMetadataJson } from "./memory-clock.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { projectMoveDeletionEvidence } from "./project-move-deletion-evidence.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./reserved-space-ids.js";
import type * as schema from "./schema.js";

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

/** A memory that this user may not forget for others: only its device made it theirs, and it no longer is. */
export class ForgetDeviceNotYoursError extends Error {
	readonly code = "forget_device_not_yours";
	constructor() {
		super(
			"You can't forget this memory here, because codemem can't confirm that the device it came from is yours. Confirming the device isn't enough for this. Nothing changed. If the device is yours, forget the memory on it.",
		);
		this.name = "ForgetDeviceNotYoursError";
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
	| "origin_device_id"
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
 * An op that names no copy can be about another one. Without `amongCopyIds`, such an op counts
 * unless another copy changed at the same time. A caller that names the copies it asks about
 * gets an answer that a copy it left out can't change: the op counts only in this copy's own
 * Space, and only if none of the named copies there changed at the same time. It also gets
 * ForgetMemoryMovedError when the copy itself records that a move hid it: a deletion with the same
 * clock can arrive later, and is stored without changing the copy.
 */
export function isDeletedCopy(
	db: Database,
	row: MemoryRow,
	localDeviceId: string,
	amongCopyIds?: readonly number[],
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
	if (amongCopyIds && hiddenByMove(db, row, revision)) throw new ForgetMemoryMovedError();
	const [change, ...conflicting] = changesByOps(db, revision, amongCopyIds);
	if (change === undefined || change === "unclear" || conflicting.length > 0)
		throw new ForgetHistoryUncertainError();
	if (change === "moved") throw new ForgetMemoryMovedError();
	return change === "deleted";
}

/** Every stored copy of a memory. `isDeletedCopy` compares those in the copy's own Space. */
export function copiesOfMemory(
	db: Database,
	{ id, import_key }: Pick<MemoryRow, "id" | "import_key">,
): number[] {
	return db
		.prepare("SELECT id FROM memory_items WHERE id = ? OR import_key = ?")
		.pluck()
		.all(id, import_key) as number[];
}

function hiddenByMove(db: Database, row: MemoryRow, revision: HiddenRevision): boolean {
	const evidence = projectMoveDeletionEvidence(db, {
		source: "row",
		key: revision.key,
		scopeId: row.scope_id,
		origin: row.origin_device_id,
		clock: [revision.rev, revision.updatedAt, revision.writer],
		metadata: fromJson(row.metadata_json),
	});
	return evidence.kind === "retracted";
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

/**
 * Whether this device forgot this exact copy at its current revision: a deletion recorded here
 * names the copy. A received deletion names none, so it never counts. Neither does one that a
 * backfill made to repeat a hidden row. Ask `isDeletedCopy` too: it tells a deletion from a move
 * and refuses history that disagrees.
 */
export function copyForgottenHere(
	db: Database,
	row: Pick<MemoryRow, "id" | "rev" | "updated_at">,
	localDeviceId: string,
): boolean {
	const deletion = db.prepare(`SELECT 1 FROM memory_copy_identities
		JOIN replication_op_copies USING (copy_id) JOIN replication_ops USING (op_id)
		WHERE memory_id = @memoryId AND entity_type = 'memory_item' AND op_type = 'delete'
			AND device_id = @deviceId AND clock_device_id = @deviceId
			AND clock_rev = @rev AND clock_updated_at = @updatedAt
			AND op_id NOT GLOB 'backfill:*' AND op_id NOT GLOB 'rescoped:backfill:*'`);
	const revision = { rev: row.rev ?? 0, updatedAt: row.updated_at };
	return deletion.get({ memoryId: row.id, deviceId: localDeviceId, ...revision }) !== undefined;
}

type Change = "deleted" | "moved" | "saved" | "unclear";
const PAYLOAD = "CASE WHEN json_valid(payload_json) THEN payload_json END";
/** Local only when none is named. Otherwise the exact ID, as reading a memory compares it. */
const spaceSql = (scopeId: string) => `COALESCE(${scopeId}, '${LOCAL_DEFAULT_SCOPE_ID}')`;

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
	amongCopyIds?: readonly number[],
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
					THEN (@among IS NULL OR ${spaceSql("replication_ops.scope_id")} = ${spaceSql("@scopeId")})
						AND NOT EXISTS (SELECT 1 FROM memory_items AS other WHERE import_key = @key
							AND id <> @memoryId AND updated_at = @updatedAt
							AND (@among IS NULL OR (id IN (SELECT value FROM json_each(@among))
								AND ${spaceSql("other.scope_id")} = ${spaceSql("@scopeId")})))
					ELSE copy_id = (SELECT copy_id FROM memory_copy_identities
						WHERE memory_id = @memoryId) END`)
		.pluck()
		.all({
			...revision,
			among: amongCopyIds ? JSON.stringify(amongCopyIds) : null,
		}) as Change[];
}
