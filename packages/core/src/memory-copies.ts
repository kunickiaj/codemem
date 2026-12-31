/**
 * The memories this device stores more than once in any Spaces, for `codemem sync duplicates
 * --all-spaces`. An incoming change can be left out while several copies are stored, so a person
 * needs to see which copies there are.
 *
 * Everything here is worked out from the copies this device may read now. A copy it may not read
 * changes nothing in the answer: no count, state or withheld flag shows that there is one.
 */

import { setAsideCopyIds } from "./copies-set-aside.js";
import { copyRemovedHere, memoryWrittenHere } from "./memory-copy-provenance.js";
import {
	ForgetHistoryUncertainError,
	ForgetMemoryMovedError,
	isDeletedCopy,
} from "./memory-forget-history.js";
import { LOCAL_DEFAULT_SCOPE_ID, RESERVED_SPACES } from "./reserved-space-ids.js";
import type { MemoryStore } from "./store.js";
import { localReplicationDeviceId, storedMemoryReach } from "./sync-replication.js";
import type { MemoryItem } from "./types.js";

/**
 * - `live`: in use, and shared where its Space is;
 * - `only_me`: in use, and never shared with other people;
 * - `set_aside`: the person uses another copy here, so this one isn't shown on this device;
 * - `forgotten`: a person or its author deleted it;
 * - `moved`: a move to another Space left it behind;
 * - `removed_here`: it was removed from this device only;
 * - `inactive`: not in use, and nothing stored here shows why.
 */
export type MemoryCopyState =
	| "live"
	| "only_me"
	| "set_aside"
	| "forgotten"
	| "moved"
	| "removed_here"
	| "inactive";

export interface StoredMemoryCopy {
	id: number;
	title: string;
	state: MemoryCopyState;
	written_here: boolean;
	/** Null when this device may read the copy but may not see its Space now. */
	space: { id: string; label: string | null } | null;
}

export interface MemoryWithCopies {
	/**
	 * Whether two of these copies are in one Space shown here, so sync sends neither. The copies
	 * are grouped as sync's own check groups them (duplicatedCopyKeys).
	 */
	withheld_from_sending: boolean;
	copies: StoredMemoryCopy[];
}

export function listMemoryCopies(store: MemoryStore): MemoryWithCopies[] {
	return store.db.transaction(() => {
		const byKey = new Map<string, MemoryItem[]>();
		for (const row of store.readableRowsStoredTwice()) {
			const key = String(row.import_key);
			byKey.set(key, [...(byKey.get(key) ?? []), row]);
		}
		const visible = new Set(store.visibleScopeIds());
		const describe = copyDescriber(store, visible);
		return [...byKey.values()]
			.filter((rows) => rows.length > 1)
			.map((rows) => {
				const ids = rows.map(({ id }) => id);
				return {
					withheld_from_sending: twoShareASpace(rows, visible),
					copies: rows.map((row) => describe(row, ids)),
				};
			});
	})();
}

/** Describes copies of one memory, all of them readable, as the list does. Call it in a transaction. */
export function describeCopies(
	store: MemoryStore,
	rows: readonly MemoryItem[],
): StoredMemoryCopy[] {
	const describe = copyDescriber(store, new Set(store.visibleScopeIds()));
	const ids = rows.map(({ id }) => id);
	return rows.map((row) => describe(row, ids));
}

/** Local only for a copy that was never filed. Otherwise the exact ID, as reading compares it. */
const spaceIdOf = (row: MemoryItem) => row.scope_id ?? LOCAL_DEFAULT_SCOPE_ID;

function twoShareASpace(rows: readonly MemoryItem[], visible: ReadonlySet<string>): boolean {
	const stored = rows.filter((row) => visible.has(spaceIdOf(row))).map((row) => row.scope_id);
	return new Set(stored).size < stored.length;
}

function copyDescriber(
	store: MemoryStore,
	visible: ReadonlySet<string>,
): (row: MemoryItem, readableCopyIds: readonly number[]) => StoredMemoryCopy {
	const localDeviceId = localReplicationDeviceId(store.db);
	const stored = store.db
		.prepare("SELECT scope_id, label FROM replication_scopes")
		.raw()
		.all() as Array<[string, string | null]>;
	const reserved = RESERVED_SPACES.map(({ scopeId, label }) => [scopeId, label] as const);
	const labels = new Map([...stored, ...reserved]);
	const spaceOf = (row: MemoryItem) => {
		const id = spaceIdOf(row);
		return visible.has(id) ? { id, label: labels.get(id) ?? null } : null;
	};
	return (row, readableCopyIds) => ({
		id: row.id,
		title: row.title,
		state: copyState(store, row, localDeviceId, readableCopyIds),
		written_here: memoryWrittenHere(store.db, row.id, localDeviceId),
		space: spaceOf(row),
	});
}

function copyState(
	store: MemoryStore,
	row: MemoryItem,
	localDeviceId: string,
	readableCopyIds: readonly number[],
): MemoryCopyState {
	if (row.active === 1 && !row.deleted_at) {
		if (setAsideCopyIds(store.db, String(row.import_key)).includes(row.id)) return "set_aside";
		return storedMemoryReach(row, row.scope_id ?? "").private ? "only_me" : "live";
	}
	if (copyRemovedHere(store.db, row.id)) return "removed_here";
	try {
		const deleted = isDeletedCopy(store.db, row, localDeviceId, readableCopyIds);
		return deleted ? "forgotten" : "inactive";
	} catch (error) {
		if (error instanceof ForgetMemoryMovedError) return "moved";
		if (error instanceof ForgetHistoryUncertainError) return "inactive";
		throw error;
	}
}
