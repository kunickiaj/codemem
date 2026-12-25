/**
 * Placement IDs. When the device that created a memory moves it to another Space, the memory's
 * stay there gets a random ID, and the notice that later withdraws it names the stay it ends. A
 * late notice then can't remove a copy that has come back to the same Space since.
 *
 * Each device keeps the ID beside its stored copy (schema step 37), never in the memory's
 * metadata, which any member can write. Triggers remove it when the copy is removed or changes
 * Space. Only the creator's own version of a memory, sent by the creator, sets it.
 *
 * An ID only protects a copy. A copy without one takes the rules that came before IDs, because it
 * can be a first placement or one an earlier version made, and nothing stored tells them apart.
 */
import { randomUUID } from "node:crypto";
import type { Database } from "./db.js";
import { memoryCopyId, memoryWrittenHere } from "./memory-copy-provenance.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import { tableExists } from "./schema-lookups.js";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/** The placement ID a payload names, or null when it names none or something else. */
export function namedPlacementId(payload: Record<string, unknown> | null): string | null {
	const id = payload?.placement_id;
	return typeof id === "string" && UUID.test(id) ? id : null;
}

/** The payload field that names a placement. Without an ID there is no field. */
export function placementField(id: string | null): { placement_id?: string } {
	return id ? { placement_id: id } : {};
}

/** A store from before schema step 37 has no IDs to read. */
const keepsPlacements = (db: Database): boolean => tableExists(db, "memory_copy_placements");

/** The placement ID of a stored copy, by its row in memory_items. */
export function storedPlacementId(db: Database, memoryId: number): string | null {
	if (!keepsPlacements(db)) return null;
	const id = db
		.prepare(`SELECT placement_id FROM memory_copy_placements JOIN memory_copy_identities
			USING (copy_id) WHERE memory_id = ?`)
		.pluck()
		.get(memoryId) as string | undefined;
	return id ?? null;
}

/** What a Space stores of one memory: how many copies, and a placement ID if any copy has one. */
export interface StoredPlacement {
	copies: number;
	placementId: string | null;
	/** The copy's row. With several copies, one of them. */
	memoryId: number;
}

/**
 * The copies a snapshot of this Space can replace, by memory. Lists only the memories with a
 * placement ID or with several copies, because a snapshot has nothing to keep for the others.
 */
export function storedPlacements(
	db: Database,
	scopeId: string | null,
	importKeys: readonly string[],
): Map<string, StoredPlacement> {
	if (!keepsPlacements(db)) return new Map();
	const rows = db
		.prepare(`SELECT import_key, COUNT(*) AS copies, MAX(memory.id) AS memoryId,
				MAX(placement_id) AS placementId
			FROM memory_items AS memory
			LEFT JOIN memory_copy_identities ON memory_id = memory.id
			LEFT JOIN memory_copy_placements USING (copy_id)
			WHERE import_key IN (SELECT value FROM json_each(?)) AND scope_id = ?
				AND COALESCE(visibility, '') <> 'private'
			GROUP BY import_key HAVING COUNT(*) > 1 OR MAX(placement_id) IS NOT NULL`)
		.all(JSON.stringify(importKeys), scopeId) as Array<StoredPlacement & { import_key: string }>;
	return new Map(rows.map(({ import_key: key, ...stored }) => [key, stored]));
}

/** Sets a stored copy's placement ID, or removes it when there is none. */
export function storePlacementId(db: Database, memoryId: number, id: string | null): void {
	const copyId = memoryCopyId(db, memoryId);
	if (id)
		db.prepare(`INSERT INTO memory_copy_placements(copy_id, placement_id) VALUES (?, ?)
			ON CONFLICT(copy_id) DO UPDATE SET placement_id = excluded.placement_id`).run(copyId, id);
	else db.prepare("DELETE FROM memory_copy_placements WHERE copy_id = ?").run(copyId);
}

/**
 * Runs a move of a stored copy to another Space, and starts a new placement there when this
 * device created that exact copy. Returns the ID of the placement the move ends, if it had one.
 * An imported or received copy gets no ID, whatever device its origin names.
 */
export function withNewPlacement(
	db: Database,
	{ memoryId, deviceId }: { memoryId: number; deviceId: string },
	move: () => void,
): string | null {
	const ended = storedPlacementId(db, memoryId);
	const createdHere = memoryWrittenHere(db, memoryId, deviceId);
	move();
	if (createdHere) storePlacementId(db, memoryId, randomUUID());
	return ended;
}

/** Whether the memory's creator, by evidence no peer can change, is every one of these devices. */
export function allAreCreator(
	db: Database,
	importKey: string,
	devices: readonly (string | null)[],
): boolean {
	const creator = verifiedMemoryCreator(db, importKey);
	return creator !== null && devices.every((device) => device === creator);
}

/** The one copy in this Space with this placement ID. Null when there is none, or more than one. */
export function copyWithPlacementId(
	db: Database,
	copy: { importKey: string; scopeId: string; placementId: string },
): number | null {
	if (!keepsPlacements(db)) return null;
	const ids = db
		.prepare(`SELECT memory.id FROM memory_items AS memory
			JOIN memory_copy_identities ON memory_id = memory.id
			JOIN memory_copy_placements USING (copy_id)
			WHERE memory.import_key = ? AND memory.scope_id = ? AND placement_id = ?`)
		.pluck()
		.all(copy.importKey, copy.scopeId, copy.placementId) as number[];
	return ids.length === 1 ? (ids[0] ?? null) : null;
}
