/** A pack with proof of the memories its text came from, so it can be checked after a wait. */
import { inOneSnapshot } from "./memory-reads.js";
import type { PackArtifacts } from "./pack.js";
import { packArtifactMemoryIds, packResponseMemoryIds } from "./pack-memory-ids.js";
import { ownershipFilterContext, type StoreHandle } from "./search.js";
import { sharingReads } from "./shared-reads.js";
import { sourceTokens, stillReadable } from "./source-tokens.js";
import type { PackResponse } from "./types.js";

export interface HeldPack {
	artifacts: PackArtifacts;
	/** A token for each memory whose text or ID is in the pack. Null when one has none. */
	sources: readonly string[] | null;
}

/**
 * Runs `assemble` and makes the tokens in one snapshot, so they stand for the text in the pack.
 * `assemble` may only read.
 */
export function holdPack(store: StoreHandle, assemble: () => PackArtifacts): HeldPack {
	return inOneSnapshot(store.db, () => {
		const artifacts = sharingReads(store.db, assemble);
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

/**
 * The tokens a plugin gets with a pack: those of the memories in it, merged ones included. The
 * others stand for memories that were only considered, whose IDs and changes don't concern it.
 */
export function packSources(response: PackResponse, sources: readonly string[]): string[] {
	const ids = packResponseMemoryIds(withoutRemoved(response));
	const tokens = new Map(sources.map((token) => [Number(token.split(".")[0]), token]));
	return (ids ?? [Number.NaN]).map((id) => {
		const token = tokens.get(id);
		if (!token) throw new Error("a memory in the pack has no source token");
		return token;
	});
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
	return { ...artifacts, response: withoutRemoved(artifacts.response) };
}

function withoutRemoved(response: PackResponse): PackResponse {
	return { ...response, metrics: { ...response.metrics, removed_ids: [] } };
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
