import { type Database, fromJson } from "./db.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import { retainedMemoryTombstones, type TombstoneRecord } from "./memory-tombstones.js";
import { isLaterVersion, type MoveClock } from "./project-move-arrival-plan.js";
import { REMOVED_ROW_AUTHOR } from "./project-move-deletion-evidence.js";
import type { SyncMemorySnapshotItem } from "./types.js";
import { readVersionClock } from "./version-clock.js";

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
	/** A copy that is here already and would move. The record of a dropped row doesn't stop that. */
	isStored?: boolean;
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

/**
 * Whether this device recorded a deletion of the memory in this Space that is at least as new as
 * the version, so that storing the version there would bring the memory back. A record from before
 * releases kept a person's deletions apart counts too, although it can come from a move. So does the
 * record of a deleted row that was removed here, whoever its clock names, but only for a version that
 * arrives.
 */
export function deletedBeforeVersion(db: Database, version: StoredVersion): boolean {
	const recorded = retainedMemoryTombstones(db, version.key, version.scopeId);
	if (recorded.length === 0) return false;
	const authors = deletionAuthors(db, version, recorded);
	const counts = ({ author_device_id: author }: TombstoneRecord) =>
		author.startsWith(REMOVED_ROW_AUTHOR) ? !version.isStored : authors.has(author);
	return recorded.some(
		(deletion) =>
			counts(deletion) &&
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
		clock: readVersionClock(item),
		writer: item.clock_device_id,
	});
}
