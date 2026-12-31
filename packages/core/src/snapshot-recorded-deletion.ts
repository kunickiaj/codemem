import { type Database, fromJson } from "./db.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import { retainedMemoryTombstones, type TombstoneRecord } from "./memory-tombstones.js";
import { compareMoveClock, type MoveClock } from "./project-move-arrival-plan.js";
import { readSnapshotItemClock } from "./snapshot-item-clock.js";
import type { SyncMemorySnapshotItem } from "./types.js";

/** A version of a memory, as it would be stored in a Space. */
export interface StoredVersion {
	key: string;
	scopeId: string;
	/** What the version says. The creator that the key or a binding proves comes first. */
	origin: unknown;
	/** Null when it can't order versions. */
	clock: MoveClock | null;
	writer: unknown;
	/** Other devices whose deletions count, although the key or a binding proves the creator. */
	alsoDeletedBy?: Iterable<string>;
}

/**
 * The devices whose recorded deletions decide about this memory. When its key or binding proves the
 * creator, only the creator's do: a version's writer and origin are what the serving peer says, and
 * any member can send a deletion for a memory this device never held. An older key proves no
 * creator, so a deletion then counts from a device that the version names, or from one this device
 * recorded as the author of the copy it held.
 */
function deletionAuthors(
	db: Database,
	{ key, origin, writer, alsoDeletedBy = [] }: StoredVersion,
	recorded: readonly TombstoneRecord[],
): Set<unknown> {
	const creator = verifiedMemoryCreator(db, key);
	if (creator) return new Set([creator, ...alsoDeletedBy]);
	return new Set([
		writer,
		origin,
		...recorded.filter(({ verified }) => verified).map((deletion) => deletion.author_device_id),
	]);
}

/** Times are compared as text, so only one that starts with date and time can prove a later version. */
const DATE_AND_TIME = /^\d{4}-\d{2}-\d{2}[T ]/;

/**
 * Whether this is a later version than the deletion, in the order that every stored copy uses.
 * That order compares times as text, so at the same revision the moment itself must not be earlier.
 */
function isLaterVersion(clock: MoveClock | null, deletion: MoveClock): boolean {
	if (!clock || !DATE_AND_TIME.test(clock[1])) return false;
	if (compareMoveClock(clock, deletion) <= 0) return false;
	return clock[0] !== deletion[0] || !(Date.parse(clock[1]) < Date.parse(deletion[1]));
}

/**
 * Whether this device recorded a deletion of the memory in this Space that is at least as new as
 * the version, so that storing the version there would bring the memory back. A record from before
 * releases kept a person's deletions apart counts too, although it can come from a move.
 */
export function deletedBeforeVersion(db: Database, version: StoredVersion): boolean {
	const recorded = retainedMemoryTombstones(db, version.key, version.scopeId);
	if (recorded.length === 0) return false;
	const authors = deletionAuthors(db, version, recorded);
	return recorded.some(
		(deletion) =>
			authors.has(deletion.author_device_id) &&
			!isLaterVersion(version.clock, [
				deletion.clock_rev,
				deletion.clock_updated_at,
				deletion.clock_device_id,
			]),
	);
}

/**
 * The same for a snapshot item in its own Space. A received change is compared with the deletions
 * of the device that sent it. A snapshot can come from any member, so the memory's creator is
 * looked up here and not taken from the item.
 */
export function deletedBeforeSnapshotItem(
	db: Database,
	item: SyncMemorySnapshotItem,
	scopeId: string | null,
): boolean {
	if (item.op_type !== "upsert" || !scopeId) return false;
	return deletedBeforeVersion(db, {
		key: item.entity_id,
		scopeId,
		origin: fromJson(item.payload_json).origin_device_id,
		clock: readSnapshotItemClock(item),
		writer: item.clock_device_id,
	});
}
