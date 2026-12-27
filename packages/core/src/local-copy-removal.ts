/**
 * Removing one copy of someone else's memory from this device only.
 *
 * A memory shared before Spaces waits in the legacy review on the devices that received it.
 * Forget is refused there, because it also tells the devices the memory is shared with, and only
 * its owner may do that. This takes the one selected copy out of active results and tells no
 * other device. The row stays, inactive, at the revision and clock its author gave it. So an old
 * delivery still loses to it, and the author's later delete or access cleanup still applies.
 *
 * It takes two steps, because SQLite can give a deleted row's ID to another memory. Preparing
 * gives the copy its permanent identity and returns a confirmation of exactly what was shown.
 * Removing checks that confirmation again while holding the write lock.
 */

import { createHash } from "node:crypto";
import type { Database } from "./db.js";
import { belongsInLegacyReview } from "./legacy-memory-scope.js";
import { isImportedMemory } from "./local-origin-claim.js";
import { clockDeviceIdFromMetadataJson } from "./memory-clock.js";
import {
	copyRemovedHere,
	memoryCopyId,
	memoryWrittenHere,
	recordCopyRemovedHere,
	storedCopyId,
} from "./memory-copy-provenance.js";
import { REPLICATED_MEMORY_COLUMNS, writeMemoryRevision } from "./memory-revision-writes.js";
import type * as schema from "./schema.js";
import type { MemoryStore } from "./store.js";
import { localReplicationDeviceId } from "./sync-replication.js";

type MemoryRow = typeof schema.memoryItems.$inferSelect;

/**
 * Why nothing was removed:
 * - `not_found`: no such memory, or this device may not read it;
 * - `not_eligible`: it is this person's own, private, in a Space, imported or already inactive;
 * - `already_removed`: this copy was removed from this device before.
 */
export type LocalCopyRemovalRefusal = "not_found" | "not_eligible" | "already_removed";

export type LocalCopyRemovalPreparation =
	| { status: "ready"; confirmation: string }
	| { status: LocalCopyRemovalRefusal };

export interface LocalCopyRemovalResult {
	/** `changed`: the copy isn't the one that was confirmed, or no longer as it was shown. */
	status: "removed" | "changed" | LocalCopyRemovalRefusal;
}

/**
 * What a confirmation covers besides the copy's identity, revision and times. The scope is left
 * out because sorting may file a waiting copy while the person decides, and eligibility is
 * checked again anyway. The import key is left out because sync rewrites old ones. Leaving out
 * what a removal changes lets a retry recognize its own copy.
 */
const CONFIRMED_COLUMNS = REPLICATED_MEMORY_COLUMNS.filter(
	(column) => column !== "scope_id" && column !== "active" && column !== "deleted_at",
);

function readableRow(store: MemoryStore, memoryId: number): MemoryRow | null {
	if (!store.get(memoryId)) return null;
	return store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(memoryId) as MemoryRow;
}

/** A shared memory in the legacy review, or waiting for the backfill to file it there. */
function sharedBeforeSpaces(row: MemoryRow): boolean {
	// Without its scope the rule goes by visibility, which tells a private copy from a shared one.
	return belongsInLegacyReview(row) && belongsInLegacyReview({ ...row, scope_id: null });
}

/**
 * Whether `memory import` brought the copy here, which doesn't show that anyone shared it with
 * this device. The marker in a memory's metadata travels with the memory. So on a version that
 * sync delivered, which carries the clock of the device that wrote it, the marker may be the
 * author's and doesn't count. The session's marker is always this device's.
 */
function importedFromFile(db: Database, row: MemoryRow): boolean {
	const session = db
		.prepare("SELECT import_key, metadata_json FROM sessions WHERE id = ?")
		.get(row.session_id) as { import_key: string | null; metadata_json: string | null } | undefined;
	return isImportedMemory({
		metadataJson: clockDeviceIdFromMetadataJson(row.metadata_json) ? null : row.metadata_json,
		sessionImportKey: session?.import_key,
		sessionMetadataJson: session?.metadata_json,
	});
}

function removable(store: MemoryStore, row: MemoryRow): boolean {
	return (
		row.active === 1 &&
		row.deleted_at === null &&
		sharedBeforeSpaces(row) &&
		!importedFromFile(store.db, row) &&
		!store.mayChangeForOthers(row.id) &&
		!memoryWrittenHere(store.db, row.id, localReplicationDeviceId(store.db))
	);
}

function confirmationOf(row: MemoryRow, copyId: string): string {
	const state = [
		copyId,
		row.rev,
		row.created_at,
		row.updated_at,
		...CONFIRMED_COLUMNS.map((column) => row[column]),
	];
	return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

/** Whether the person can remove this copy from this device. Reads only, so a list can ask. */
export function canRemoveLocalCopy(store: MemoryStore, memoryId: number): boolean {
	const row = readableRow(store, memoryId);
	return row !== null && removable(store, row);
}

/**
 * Prepares the removal the person is about to confirm. Run it when they ask for the removal,
 * never while listing memories: it records an identity for a copy that has none.
 */
export function prepareLocalCopyRemoval(
	store: MemoryStore,
	memoryId: number,
): LocalCopyRemovalPreparation {
	return store.db
		.transaction((): LocalCopyRemovalPreparation => {
			const row = readableRow(store, memoryId);
			if (!row) return { status: "not_found" };
			if (copyRemovedHere(store.db, memoryId)) return { status: "already_removed" };
			if (!removable(store, row)) return { status: "not_eligible" };
			return {
				status: "ready",
				confirmation: confirmationOf(row, memoryCopyId(store.db, memoryId)),
			};
		})
		.immediate();
}

/** Removes the copy that `confirmation` was prepared for. Repeating it changes nothing more. */
export function removeLocalCopy(
	store: MemoryStore,
	memoryId: number,
	confirmation: string,
): LocalCopyRemovalResult {
	const { db } = store;
	return db
		.transaction((): LocalCopyRemovalResult => {
			const row = readableRow(store, memoryId);
			if (!row) return { status: "not_found" };
			const copyId = storedCopyId(db, memoryId);
			if (!copyId || confirmation !== confirmationOf(row, copyId)) return { status: "changed" };
			if (copyRemovedHere(db, memoryId)) return { status: "already_removed" };
			if (!removable(store, row)) return { status: "not_eligible" };
			deactivate(db, row);
			return { status: "removed" };
		})
		.immediate();
}

function deactivate(db: Database, row: MemoryRow): void {
	const written = writeMemoryRevision(db, {
		memoryId: row.id,
		changes: { active: 0, deleted_at: new Date().toISOString() },
		expectedRev: row.rev,
	});
	if (!written) throw new Error("local_copy_removal_conflict");
	recordCopyRemovedHere(db, row.id);
}
