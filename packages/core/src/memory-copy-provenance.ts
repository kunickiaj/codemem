/**
 * Which stored copy of a memory something came from, and whether this device
 * wrote that memory.
 *
 * A memory's import key names the memory, and copies can share it: a received
 * copy in another scope, an imported one, a legacy duplicate. Each stored copy
 * gets its own copy identity, a random id that never changes and never moves to
 * another row, and every op this device records names the copy it was built
 * from. Sync can then tell an op's own copy from a sibling that only shares its
 * key, scope and revision.
 *
 * Authorship belongs to a stored copy, by creation evidence no update can
 * change: the copy was recorded as created here in the transaction that created
 * it, and its import key has a local creation binding for this device or for the
 * capture identity this device adopted. Nothing else counts. A blank or `local`
 * origin, a row imported or received under a key this device once created, and a
 * copy from before copies had identities are all copies this device cannot show
 * it wrote.
 */

import { randomUUID } from "node:crypto";
import type { Database } from "./db.js";
import { accountCaptureWrite } from "./learning-capture.js";
import { getVerifiedMemorySource } from "./memory-source-identity.js";
import { tableExists } from "./schema-lookups.js";

/** Creates the copy identity tables. Rows and ops gain an identity when first recorded. */
export function ensureMemoryCopyProvenanceSchema(db: Database): void {
	db.exec(`CREATE TABLE IF NOT EXISTS memory_copy_identities (
		memory_id INTEGER PRIMARY KEY,
		copy_id TEXT NOT NULL UNIQUE,
		created_at TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS replication_op_copies (
		op_id TEXT PRIMARY KEY,
		copy_id TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS memory_copy_creations (
		copy_id TEXT PRIMARY KEY,
		created_at TEXT NOT NULL
	);
	CREATE TRIGGER IF NOT EXISTS memory_copy_creations_no_update
	BEFORE UPDATE ON memory_copy_creations
	BEGIN SELECT RAISE(ABORT, 'memory_copy_identity_immutable'); END;
	CREATE TRIGGER IF NOT EXISTS memory_copy_identities_no_update
	BEFORE UPDATE ON memory_copy_identities
	BEGIN SELECT RAISE(ABORT, 'memory_copy_identity_immutable'); END;
	CREATE TRIGGER IF NOT EXISTS replication_op_copies_no_update
	BEFORE UPDATE ON replication_op_copies
	BEGIN SELECT RAISE(ABORT, 'memory_copy_identity_immutable'); END;`);
	// A deleted row's identity goes with it, so a row that later reuses its id is a new copy.
	if (tableExists(db, "memory_items"))
		db.exec(`CREATE TRIGGER IF NOT EXISTS memory_copy_identities_forget
			AFTER DELETE ON memory_items
			BEGIN DELETE FROM memory_copy_identities WHERE memory_id = OLD.id; END;`);
	if (tableExists(db, "replication_ops"))
		db.exec(`CREATE TRIGGER IF NOT EXISTS replication_op_copies_forget
			AFTER DELETE ON replication_ops
			BEGIN DELETE FROM replication_op_copies WHERE op_id = OLD.op_id; END;`);
}

/** The stored copy's identity, or null when it has none yet. Reads only. */
export function storedCopyId(db: Database, memoryId: number): string | null {
	if (!tableExists(db, "memory_copy_identities")) return null;
	return (
		(db
			.prepare("SELECT copy_id FROM memory_copy_identities WHERE memory_id = ?")
			.pluck()
			.get(memoryId) as string | undefined) ?? null
	);
}

/** The stored copy's identity, given to it now if it has none yet. */
export function memoryCopyId(db: Database, memoryId: number): string {
	ensureMemoryCopyProvenanceSchema(db);
	const existing = storedCopyId(db, memoryId);
	if (existing) return existing;
	const copyId = randomUUID();
	const result = db
		.prepare("INSERT INTO memory_copy_identities(memory_id, copy_id, created_at) VALUES (?, ?, ?)")
		.run(memoryId, copyId, new Date().toISOString());
	accountCaptureWrite(db, result);
	return copyId;
}

/** Records that the op was built from this stored copy. An op for no stored row names none. */
export function recordOpCopy(db: Database, opId: string, memoryId: number): void {
	if (!db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(memoryId)) return;
	const copyId = memoryCopyId(db, memoryId);
	const result = db
		.prepare("INSERT OR IGNORE INTO replication_op_copies(op_id, copy_id) VALUES (?, ?)")
		.run(opId, copyId);
	accountCaptureWrite(db, result);
}

/**
 * Records for good that another device changed this copy, if it was created here. Schema step 35
 * records a new revision together with its op. This is for a change that takes no new revision, or
 * whose op isn't here yet.
 */
export function recordForeignCopyChange(db: Database, memoryId: number): void {
	db.prepare(`INSERT INTO memory_copy_foreign_writes(copy_id, op_id)
		SELECT copy_id, '' FROM memory_copy_identities JOIN memory_copy_creations USING (copy_id)
		WHERE memory_id = ?
		ON CONFLICT(copy_id) DO UPDATE SET op_id = ''`).run(memoryId);
}

/**
 * Stops waiting for the op of a revision made here, when it could not be recorded. Otherwise
 * another device's op at the same revision and time would count as the one that made it.
 */
export function forgetUnrecordedRevision(db: Database, memoryId: number): void {
	db.prepare(`DELETE FROM memory_copy_foreign_writes WHERE op_id IS NULL
		AND copy_id = (SELECT copy_id FROM memory_copy_identities WHERE memory_id = ?)`).run(memoryId);
}

/** The copy an op was built from, or null for an op recorded before copies had identities. */
export function opCopyId(db: Database, opId: string): string | null {
	if (!tableExists(db, "replication_op_copies")) return null;
	return (
		(db.prepare("SELECT copy_id FROM replication_op_copies WHERE op_id = ?").pluck().get(opId) as
			| string
			| undefined) ?? null
	);
}

/**
 * Starts the name, in place of an op ID, under which `replication_op_copies` holds a copy that
 * was removed from this device only. The copy ID and revision follow. No op ever has the name,
 * so nothing sends or prunes it, and no metadata from a peer or an import can claim it.
 */
const REMOVED_HERE = "removed-here:";
/** Sorts right after every such name. */
const REMOVED_HERE_END = "removed-here;";

/**
 * Records that this copy, at its current revision, was removed from this device only, so sync
 * never writes the delete op an inactive memory otherwise gets. Call it in the transaction that
 * makes the copy inactive. A later revision from the memory's author isn't covered.
 */
export function recordCopyRemovedHere(db: Database, memoryId: number): void {
	if (!db.inTransaction) throw new Error("memory_source_transaction_required");
	const copyId = memoryCopyId(db, memoryId);
	const result = db
		.prepare(
			`INSERT OR IGNORE INTO replication_op_copies(op_id, copy_id)
			 SELECT '${REMOVED_HERE}' || ? || ':' || COALESCE(rev, 0), ? FROM memory_items WHERE id = ?`,
		)
		.run(copyId, copyId, memoryId);
	accountCaptureWrite(db, result);
}

/**
 * Ends that record, because a write from the memory's author now decides whether the copy is
 * active. Call it in the transaction of that write, before the write. The write can keep the
 * revision and even the clock, so nothing in the row would show later that the record is over.
 */
export function endCopyRemovedHere(db: Database, memoryId: number): void {
	db.prepare(
		`DELETE FROM replication_op_copies WHERE op_id = (
			SELECT '${REMOVED_HERE}' || copy.copy_id || ':' || COALESCE(memory.rev, 0)
			FROM memory_items AS memory JOIN memory_copy_identities AS copy ON copy.memory_id = memory.id
			WHERE memory.id = ?)`,
	).run(memoryId);
}

/**
 * SQL for the IDs of every copy that has such a record, current or not. It starts from the
 * records, so it reads no other inactive memory.
 */
export function removedHereIdsSql(db: Database): string {
	if (!tableExists(db, "memory_copy_identities") || !tableExists(db, "replication_op_copies"))
		return "SELECT NULL WHERE 0";
	return `SELECT copy.memory_id FROM replication_op_copies AS removal
		CROSS JOIN memory_copy_identities AS copy ON copy.copy_id = removal.copy_id
		WHERE removal.op_id >= '${REMOVED_HERE}' AND removal.op_id < '${REMOVED_HERE_END}'`;
}

/** SQL for whether the `memory_items` row under this alias is inactive because of such a removal. */
export function removedHereSql(db: Database, memory: string): string {
	if (!tableExists(db, "memory_copy_identities") || !tableExists(db, "replication_op_copies"))
		return "0";
	return `((${memory}.active = 0 OR ${memory}.deleted_at IS NOT NULL) AND EXISTS (
		SELECT 1 FROM memory_copy_identities AS copy
		JOIN replication_op_copies AS removal
			ON removal.op_id = '${REMOVED_HERE}' || copy.copy_id || ':' || COALESCE(${memory}.rev, 0)
		WHERE copy.memory_id = ${memory}.id AND removal.copy_id = copy.copy_id))`;
}

/** Whether this stored copy was removed from this device only, and hasn't changed since. */
export function copyRemovedHere(db: Database, memoryId: number): boolean {
	return (
		db
			.prepare(
				`SELECT 1 FROM memory_items AS memory
				 WHERE memory.id = ? AND ${removedHereSql(db, "memory")}`,
			)
			.get(memoryId) !== undefined
	);
}

/**
 * The creation sources that count as this device: its device id, and the
 * capture identity it adopted. Before this store has a device identity, its own
 * unadopted capture identity.
 */
export function localAuthorSourceIds(db: Database, localDeviceId: string): string[] {
	const sources = localDeviceId ? [localDeviceId] : [];
	if (!tableExists(db, "memory_local_capture")) return sources;
	const captureId = db
		.prepare("SELECT capture_id FROM memory_local_capture WHERE id = 1")
		.pluck()
		.get() as string | undefined;
	if (!captureId) return sources;
	const adoptedBy = tableExists(db, "memory_local_capture_adoption")
		? (db
				.prepare("SELECT device_id FROM memory_local_capture_adoption WHERE capture_id = ?")
				.pluck()
				.get(captureId) as string | undefined)
		: undefined;
	if (adoptedBy ? adoptedBy === localDeviceId : !localDeviceId) sources.push(captureId);
	return sources;
}

/**
 * Records that this stored copy was created here. Only the transaction that
 * creates a memory calls this, through recordLocalCreationSnapshot.
 */
export function recordCopyCreatedHere(db: Database, memoryId: number): void {
	if (!db.inTransaction) throw new Error("memory_source_transaction_required");
	const copyId = memoryCopyId(db, memoryId);
	const result = db
		.prepare("INSERT OR IGNORE INTO memory_copy_creations(copy_id, created_at) VALUES (?, ?)")
		.run(copyId, new Date().toISOString());
	accountCaptureWrite(db, result);
}

/** Whether this device created this stored copy: see the module comment. */
export function memoryWrittenHere(db: Database, memoryId: number, localDeviceId: string): boolean {
	if (!tableExists(db, "memory_copy_creations") || !tableExists(db, "memory_source_bindings"))
		return false;
	const row = db
		.prepare(
			`SELECT memory.import_key FROM memory_items AS memory
			 JOIN memory_copy_identities AS copy ON copy.memory_id = memory.id
			 JOIN memory_copy_creations AS creation ON creation.copy_id = copy.copy_id
			 WHERE memory.id = ?`,
		)
		.get(memoryId) as { import_key: string | null } | undefined;
	if (!row?.import_key) return false;
	const binding = getVerifiedMemorySource(db, row.import_key);
	return (
		binding?.evidence === "local_creation" &&
		localAuthorSourceIds(db, localDeviceId).includes(binding.sourceDeviceId)
	);
}
