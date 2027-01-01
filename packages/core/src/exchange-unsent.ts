import type { Database } from "./db.js";
import { SHARED_COPY_SQL } from "./exchange-notices.js";
import { hasStartsToSpare } from "./exchange-start-over.js";
import type { SyncMemorySnapshotItem } from "./types.js";

/*
 * Memories that a written start over left out, because no request can carry them. An answer can
 * carry far more, so a peer that calls is told to start the Space over, and that start brings them
 * under the checks of any other row. They are kept with the notices that a peer didn't get, under
 * entries that no notice reads. `sent_position` is null until the peer reads the Space's rows
 * from their start, `read` after that, and `never` for a memory that no answer can carry either.
 */

export interface UnsentMemory {
	memoryKey: string;
	scopeId: string;
	rev: number;
	/** An answer has room for it. */
	fitsAnswer: boolean;
}

const entryId = ({ rev, scopeId, memoryKey }: Omit<UnsentMemory, "fitsAnswer">) =>
	`row:${rev}:${scopeId}:${memoryKey}`;

/** The memory of the entry `alias`, still shared in its Space at the revision that was left out. */
const stillShared = (alias: string) => `SELECT 1 FROM memory_items
	WHERE import_key = ${alias}.memory_key AND scope_id = ${alias}.scope_id
		AND ${alias}.op_id = 'row:' || rev || ':' || scope_id || ':' || import_key
		AND ${SHARED_COPY_SQL}`;

/** True when the memory wasn't listed as it is now, also when an earlier entry was settled. */
export function recordUnsentMemory(
	db: Database,
	peerDeviceId: string,
	memory: UnsentMemory,
): boolean {
	const stored = db
		.prepare(`INSERT INTO withheld_notices
				(peer_device_id, op_id, memory_key, scope_id, withheld_at, sent_position)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (peer_device_id, op_id) DO UPDATE
			SET sent_position = excluded.sent_position, delivered_at = NULL
			WHERE delivered_at IS NOT NULL OR sent_position IS NOT excluded.sent_position`)
		.run(
			peerDeviceId,
			entryId(memory),
			memory.memoryKey,
			memory.scopeId,
			new Date().toISOString(),
			memory.fitsAnswer ? null : "never",
		);
	return stored.changes > 0;
}

export interface OwedStartOver {
	peerDeviceId: string;
	scopeId: string;
	writerDeviceId: string;
	/** Rows of other devices move over a direct connection only. */
	direct: boolean;
	now: Date;
}

/**
 * Whether a start over would bring the peer something that was left out. Not when the Space holds a
 * memory that no answer can carry, where the start would stop, and only while neither side is near
 * its limit of starts.
 */
export function owesStartOver(db: Database, owed: OwedStartOver): boolean {
	const { peerDeviceId, scopeId, writerDeviceId, direct } = owed;
	const waiting = db
		.prepare(`SELECT 1 FROM withheld_notices AS unsent
			WHERE unsent.peer_device_id = @peerDeviceId AND unsent.scope_id = @scopeId
				AND unsent.op_id LIKE 'row:%' AND unsent.sent_position IS NULL
				AND unsent.delivered_at IS NULL
				AND EXISTS (${stillShared("unsent")}
					AND (@direct OR origin_device_id = @writerDeviceId))
				AND NOT EXISTS (SELECT 1 FROM withheld_notices AS over
					WHERE over.scope_id = @scopeId AND over.sent_position = 'never'
						AND EXISTS (${stillShared("over")}))
			LIMIT 1`)
		.get({ peerDeviceId, scopeId, writerDeviceId, direct: direct ? 1 : 0 });
	return waiting !== undefined && hasStartsToSpare(db, owed);
}

/**
 * The peer is reading one kind of rows from their start, and it goes on to their end, so it isn't
 * told to start over for one of that kind again. Asking for a start doesn't show as much: it may be
 * only for the rows of other devices.
 */
export function noteRowsRead(
	db: Database,
	of: { peerDeviceId: string; scopeId: string; writerDeviceId: string; others: boolean },
): void {
	db.prepare(`UPDATE withheld_notices SET sent_position = 'read'
		WHERE peer_device_id = @peerDeviceId AND scope_id = @scopeId AND op_id LIKE 'row:%'
			AND sent_position IS NULL AND EXISTS (SELECT 1 FROM memory_items
				WHERE import_key = withheld_notices.memory_key AND scope_id = @scopeId
					AND (origin_device_id IS @writerDeviceId) = @own)`).run({
		...of,
		own: of.others ? 0 : 1,
	});
}

/** What a page of rows carries to the peer is no longer missing there. */
export function noteMemoriesServed(
	db: Database,
	peerDeviceId: string,
	scopeId: string,
	items: readonly SyncMemorySnapshotItem[],
): void {
	const note = db.prepare(`UPDATE withheld_notices SET delivered_at = ?
		WHERE peer_device_id = ? AND op_id = ? AND delivered_at IS NULL`);
	const now = new Date().toISOString();
	for (const item of items) {
		const id = entryId({ rev: item.clock_rev, scopeId, memoryKey: item.entity_id });
		note.run(now, peerDeviceId, id);
	}
}
