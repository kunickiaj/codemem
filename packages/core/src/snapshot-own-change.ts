import { type Database, fromJson } from "./db.js";
import { receivedEvidence } from "./received-memory-evidence.js";
import { readSnapshotItemClock } from "./snapshot-item-clock.js";
import { confirmedPerson } from "./stored-memory-author.js";
import { isNewerClock, localReplicationDeviceId, MOVE_RECORDS } from "./sync-replication.js";
import type { SyncMemorySnapshotItem } from "./types.js";

interface StoredCopy {
	id: number;
	visibility: string | null;
	rev: number | null;
	updated_at: string | null;
	metadata_json: string | null;
}

/**
 * Whether the user already decided about an item without a shared copy in the snapshot's Space. The
 * memory is private here, or was moved and last changed on this device, and the item isn't newer
 * than that copy. Another device can still hold the version from before. Added beside the copy, it
 * would show or share again what the user took back.
 *
 * It can also be somebody else's edit that is older than the user's change. That one is left out
 * too, because nothing that is kept after old changes are pruned tells the two apart.
 */
export function olderThanPrivateOrMovedCopy(db: Database, item: SyncMemorySnapshotItem): boolean {
	const clock = item.op_type === "upsert" ? readSnapshotItemClock(item) : null;
	if (!clock) return false;
	const copies = db
		.prepare(`SELECT id, visibility, rev, updated_at, metadata_json
			FROM memory_items WHERE import_key = ?`)
		.all(item.entity_id) as StoredCopy[];
	if (copies.length === 0) return false;
	const localDeviceId = localReplicationDeviceId(db);
	return copies.some((copy) => {
		const metadata = fromJson(copy.metadata_json);
		const writer = String(metadata.clock_device_id ?? "");
		const changedHereAfterMove =
			writer === localDeviceId && MOVE_RECORDS.some((record) => metadata[record]);
		if (copy.visibility !== "private" && !changedHereAfterMove) return false;
		if (isNewerClock(clock, [copy.rev ?? 0, copy.updated_at ?? "", writer])) return false;
		return !arrivedFromSomebodyElse(db, copy);
	});
}

/**
 * Whether this version of the copy came from a device that isn't confirmed as the user's own. What it
 * says about its writer, a move or its visibility is then no decision of the user. A change made
 * here ends the evidence of an arrival. A copy that arrived without the author check has none, so
 * it counts by what it says.
 */
function arrivedFromSomebodyElse(db: Database, copy: StoredCopy): boolean {
	const arrival = receivedEvidence(db, copy.id);
	return arrival !== null && !confirmedPerson(db, arrival)?.self;
}
