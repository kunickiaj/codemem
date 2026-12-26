/** A pack with proof of the memories its text came from, so it can be checked after a wait. */
import { inOneSnapshot } from "./memory-reads.js";
import type { PackArtifacts } from "./pack.js";
import { packArtifactMemoryIds } from "./pack-memory-ids.js";
import { ownershipFilterContext, type StoreHandle } from "./search.js";
import { sourceTokens, stillReadable } from "./source-tokens.js";

export interface HeldPack {
	artifacts: PackArtifacts;
	/** A token for each memory whose text or ID is in the pack. Null when one has none. */
	sources: readonly string[] | null;
}

/** Runs `assemble` and makes the tokens in one snapshot, so they stand for the text in the pack. */
export function holdPack(store: StoreHandle, assemble: () => PackArtifacts): HeldPack {
	return inOneSnapshot(store.db, () => {
		const artifacts = assemble();
		const ids = packArtifactMemoryIds(withoutRemovedIds(artifacts));
		const tokens = ids && sourceTokens(readerOf(store), ids, "pack");
		const complete = tokens?.size === ids?.length;
		return { artifacts, sources: tokens && complete ? [...tokens.values()] : null };
	});
}

/** Whether there is a token for each memory of the pack, and for no other. */
export function hasCompleteSources({ artifacts, sources }: HeldPack): boolean {
	const ids = new Set(packArtifactMemoryIds(withoutRemovedIds(artifacts)));
	const held = new Set(sources?.map((token) => Number(token.split(".")[0])));
	return held.size === ids.size && [...held].every((id) => ids.has(id));
}

/** Whether every memory in the pack is still readable and unchanged. */
export function isHeldPackReadable(
	store: StoreHandle,
	sources: readonly string[] | null | undefined,
): boolean {
	return !!sources && stillReadable(readerOf(store), sources).size === new Set(sources).size;
}

/**
 * Assembles a pack that is readable once it is complete. A memory can change meanwhile, because
 * other processes write too, so a second try reads the store again. Null when that one fails too.
 */
export function holdReadablePack(
	store: StoreHandle,
	assemble: () => PackArtifacts,
): HeldPack | null {
	for (let attempt = 0; attempt < 2; attempt++) {
		const held = holdPack(store, assemble);
		if (isHeldPackReadable(store, held.sources)) return held;
	}
	return null;
}

/** The memories that the previous pack had and this one leaves out are IDs without any text. */
function withoutRemovedIds(artifacts: PackArtifacts): PackArtifacts {
	const { response } = artifacts;
	const metrics = { ...response.metrics, removed_ids: [] };
	return { ...artifacts, response: { ...response, metrics } };
}

function readerOf(store: StoreHandle) {
	return {
		db: store.db,
		actorId: store.actorId,
		deviceId: store.deviceId,
		ownershipFilterContext: () => ownershipFilterContext(store),
		databaseFile: () => store.databaseFile?.() ?? null,
	};
}
