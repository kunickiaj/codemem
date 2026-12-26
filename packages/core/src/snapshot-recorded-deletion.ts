import { type Database, fromJson } from "./db.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import { retainedMemoryTombstones, type TombstoneRecord } from "./memory-tombstones.js";
import { readSnapshotItemClock, type SnapshotItemClock } from "./snapshot-item-clock.js";
import { isNewerClock } from "./sync-replication.js";
import type { SyncMemorySnapshotItem } from "./types.js";

/**
 * The devices whose recorded deletions decide about this memory. When its key or binding proves the
 * creator, only the creator's do: the item's writer and origin are what the serving peer says, and
 * any member can send a deletion for a memory this device never held. An older key proves no
 * creator, so a deletion then counts from a device that the item names, or from one this device
 * recorded as the author of the copy it held.
 */
function deletionAuthors(
	db: Database,
	item: SyncMemorySnapshotItem,
	recorded: readonly TombstoneRecord[],
): Set<unknown> {
	const creator = verifiedMemoryCreator(db, item.entity_id);
	if (creator) return new Set([creator]);
	return new Set([
		item.clock_device_id,
		fromJson(item.payload_json).origin_device_id,
		...recorded.filter(({ verified }) => verified).map((deletion) => deletion.author_device_id),
	]);
}

/** Times are compared as text, so only one that starts with date and time can prove a later version. */
const DATE_AND_TIME = /^\d{4}-\d{2}-\d{2}[T ]/;

/**
 * Whether the item is a later version than the deletion, in the order that every stored copy uses.
 * That order compares times as text, so at the same revision the moment itself must not be earlier.
 */
function isLaterVersion(item: SyncMemorySnapshotItem, deletion: SnapshotItemClock): boolean {
	const clock = readSnapshotItemClock(item);
	if (!clock || !DATE_AND_TIME.test(clock[1]) || !isNewerClock(clock, deletion)) return false;
	return clock[0] !== deletion[0] || !(Date.parse(clock[1]) < Date.parse(deletion[1]));
}

/**
 * Whether this device recorded a deletion of the memory in this Space that is at least as new as
 * the snapshot item, so that storing the item would bring the memory back. A received change is
 * compared with the deletions of the device that sent it. A snapshot can come from any member, so
 * the memory's creator is looked up here and not taken from the item.
 */
export function deletedBeforeSnapshotItem(
	db: Database,
	item: SyncMemorySnapshotItem,
	scopeId: string | null,
): boolean {
	if (item.op_type !== "upsert" || !scopeId) return false;
	const recorded = retainedMemoryTombstones(db, item.entity_id, scopeId);
	if (recorded.length === 0) return false;
	const authors = deletionAuthors(db, item, recorded);
	return recorded.some(
		(deletion) =>
			authors.has(deletion.author_device_id) &&
			!isLaterVersion(item, [
				deletion.clock_rev,
				deletion.clock_updated_at,
				deletion.clock_device_id,
			]),
	);
}
