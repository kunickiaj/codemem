/**
 * Where a view offers to choose a copy: under the devices whose changes wait or were left out for it.
 * It only names memories that this device can read more than one undecided copy of, so an offer never
 * leads to "nothing to choose".
 */
import { type NamedCopy, readWaitingChanges } from "./exchange-waiting-status.js";
import { type OtherCopies, readOtherCopies } from "./memory-reads.js";
import type { MemoryStore } from "./store.js";
import type { UnappliedReason } from "./unapplied-changes.js";
import { printable, readCopiesOfOpenChanges } from "./unapplied-changes-status.js";

/** Entries of other kinds stay listed, whichever copy a person uses. */
export const SETTLED_BY_COPY_CHOICE: readonly UnappliedReason[] = ["two_copies", "several_copies"];

export interface DeviceCopyChoices {
	peer_device_id: string;
	choices: NamedCopy[];
	/** Whether more memories follow once a copy of these was chosen. */
	more: boolean;
}

export function readDeviceCopyChoices(store: MemoryStore, limit: number): DeviceCopyChoices[] {
	return store.db.transaction(() => {
		const changes = copiesByChange(store, limit + 1);
		if (changes.length === 0) return [];
		const copies = readOtherCopies(
			store,
			changes.flatMap(({ ids }) => ids),
		);
		return [...Map.groupBy(changes, ({ peer }) => peer)].flatMap(([peer, ofPeer]) => {
			const named = nameUpTo(store, limit + 1, undecidedMemories(ofPeer, copies));
			if (named.length === 0) return [];
			const more = named.length > limit;
			return [{ peer_device_id: peer, choices: named.slice(0, limit), more }];
		});
	})();
}

/** The copies of each memory once, for those where no copy was picked. */
function undecidedMemories(
	changes: ReadonlyArray<{ ids: readonly number[] }>,
	copies: ReadonlyMap<number, OtherCopies>,
): Array<readonly number[]> {
	const byKey = new Map<string, readonly number[]>();
	for (const { ids } of changes) {
		const found = ids.flatMap((id) => copies.get(id) ?? []).find(({ undecided }) => undecided);
		if (found) byKey.set(found.key, ids);
	}
	return [...byKey.values()];
}

/** Reads titles only until there are enough. */
function nameUpTo(
	store: MemoryStore,
	count: number,
	memories: ReadonlyArray<readonly number[]>,
): NamedCopy[] {
	const named: NamedCopy[] = [];
	for (const ids of memories) {
		if (named.length === count) break;
		const copy = nameOne(store, ids);
		if (copy) named.push(copy);
	}
	return named;
}

/** One entry per change, also when several changes are about the same memory. */
function copiesByChange(
	store: MemoryStore,
	maxTitles: number,
): Array<{ peer: string; ids: readonly number[] }> {
	const visibleScopeIds = () => store.visibleScopeIds();
	const titleOf = (id: number) => store.get(id)?.title ?? null;
	const waiting = readWaitingChanges(store.db, { visibleScopeIds, titleOf, maxTitles });
	return [
		...waiting.devices.flatMap(({ peer_device_id: peer, spaces }) =>
			spaces.flatMap(({ changes }) =>
				changes.flatMap(({ choices }) =>
					choices.map(({ memory_id }) => ({ peer, ids: [memory_id] })),
				),
			),
		),
		...readCopiesOfOpenChanges(store.db, { visibleScopeIds, reasons: SETTLED_BY_COPY_CHOICE }),
	];
}

/** From a copy in use only, so that the title of a forgotten one isn't shown again. */
function nameOne(store: MemoryStore, ids: readonly number[]): NamedCopy | null {
	for (const id of ids) {
		const memory = store.get(id);
		if (memory?.title && memory.active === 1 && !memory.deleted_at)
			return { memory_id: id, title: printable(memory.title) };
	}
	return null;
}
