/**
 * Who may turn a stored memory's sharing on.
 *
 * Changing visibility takes a new revision, which replaces the creator's at every recipient.
 * A copy that arrived from another device, or an import, can hold text its creator has since
 * corrected or forgotten, so sharing one again could send that text back out. Only the device
 * that created the stored copy may do it, by the evidence in memory-copy-provenance.ts, and
 * only while no other device or import has changed that copy.
 */

import { type Database, fromJson } from "./db.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { hasLocalCreationBinding, localCreationSourceIds } from "./memory-local-capture.js";
import { tableExists } from "./schema-lookups.js";
import { resolveMemoryScopeId } from "./scope-stamping.js";
import type { MemoryStore } from "./store.js";
import {
	localReplicationDeviceId,
	type MemoryReachColumns,
	memoryPersonalScopeRequirement,
	storedMemoryReach,
} from "./sync-replication.js";

/** The same text for every copy without proof, so it can't reveal where the copy came from. */
export class MemorySharingUnavailableError extends Error {
	readonly code = "memory_sharing_unavailable";
	constructor() {
		super(
			"Sharing didn't change. This device can't verify that it created this copy. If you still have the original, try sharing it on the device where you saved it.",
		);
		this.name = "MemorySharingUnavailableError";
	}
}

/**
 * Whether the copy already has this visibility, so asking for it changes nothing. A copy counts
 * as shared only when sync treats it so: a personal workspace holds it back whatever its
 * visibility says. Some readers check the visibility alone, so it must say `private` itself.
 */
export function hasMemoryVisibility(
	row: MemoryReachColumns,
	visibility: "private" | "shared",
): boolean {
	if (visibility === "private") return row.visibility === "private";
	// No Space is named: a visibility change keeps the memory in the one it has.
	return !storedMemoryReach(row, "").private;
}

/**
 * The workspace ids a visibility leaves on the row and in its metadata. Sharing keeps a shared
 * workspace the row already names. Only me names the author's personal workspace, unless that
 * would put an already private copy in a personal Space sync keeps it out of, as when the copy
 * names two people's. Such a copy keeps both ids as they are.
 */
export function visibilityWorkspaceIds(
	row: MemoryReachColumns & { scope_id: string | null },
	visibility: "private" | "shared",
	actorId: string,
): { row: string | null; metadata: unknown } {
	if (visibility === "shared") {
		const shared = row.workspace_id?.startsWith("shared:") ? row.workspace_id : "shared:default";
		return { row: shared, metadata: shared };
	}
	const personal = `personal:${actorId}`;
	const metadata = fromJson(row.metadata_json);
	const before = memoryPersonalScopeRequirement(row, { ...row, metadata_json: metadata });
	const { scopeId } = memoryPersonalScopeRequirement(row, {
		...row,
		visibility,
		workspace_id: personal,
		metadata_json: { ...metadata, workspace_id: personal },
	});
	if (before.private && scopeId && scopeId !== before.scopeId)
		return { row: row.workspace_id, metadata: metadata.workspace_id };
	return { row: personal, metadata: personal };
}

interface CandidateCopy {
	id: number;
	import_key: string | null;
}

/**
 * Whether the memory was created with the key its device has now, and only this device has changed
 * this copy. A memory saved before enrollment has no key, so its adoption record is checked
 * instead.
 *
 * An update from another device or an import that changes the copy is recorded for good against
 * it (schema step 35), and so is a Project move from another device that refiles it (keepMoveCopy).
 * One that files a separate copy of the memory beside it is not.
 */
function creationStands(db: Database, memory: CandidateCopy): boolean {
	const evidence = [
		"memory_local_creation_snapshots",
		"memory_foreign_revisions",
		"memory_copy_foreign_writes",
	];
	if (!evidence.every((table) => tableExists(db, table))) return false;
	return (
		db
			.prepare(`SELECT 1 FROM memory_local_creation_snapshots AS creation
				JOIN memory_source_bindings AS source USING (entity_id)
				JOIN memory_copy_identities AS copy ON copy.memory_id = ?
				WHERE creation.entity_id = ? AND creation.source_public_key IS
					(SELECT public_key FROM sync_device WHERE device_id = source.source_device_id)
				AND NOT EXISTS (SELECT 1 FROM memory_copy_foreign_writes
					WHERE copy_id = copy.copy_id AND op_id IS NOT NULL)`)
			.get(memory.id, memory.import_key) !== undefined
	);
}

/**
 * Whether another copy of the memory is in the Space this one is in, or joins when it is shared.
 * Sync sends neither of the two (storedCopyWithheld in sync-replication.ts), so sharing would
 * report a change that reaches nobody.
 */
function hasCopyInSameSpace(db: Database, memory: CandidateCopy): boolean {
	return (
		db
			.prepare("SELECT 1 FROM memory_items WHERE import_key = ? AND scope_id IS ? AND id <> ?")
			.get(memory.import_key, resolveMemoryScopeId(db, memory.id), memory.id) !== undefined
	);
}

/** The store must also run as the device that created the copy now, with its signing key. */
export function assertMayTurnOnSharing(store: MemoryStore, memory: CandidateCopy): void {
	const { db, deviceId } = store;
	const allowed =
		memory.import_key !== null &&
		store.hasCurrentConfiguredIdentity() &&
		memoryWrittenHere(db, memory.id, localReplicationDeviceId(db)) &&
		creationStands(db, memory) &&
		!hasCopyInSameSpace(db, memory) &&
		hasLocalCreationBinding(
			db,
			memory.import_key,
			localCreationSourceIds(db, deviceId, store.scopeResolutionDeviceContext()),
		);
	if (!allowed) throw new MemorySharingUnavailableError();
}
