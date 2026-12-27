import { currentIdentity } from "./current-identity.js";
import { type Database, fromJson } from "./db.js";
import { sentPersonRecordPresentSql } from "./memory-author-schema.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { memoryCopyId } from "./memory-copy-provenance.js";
import { ownerOf } from "./memory-owner.js";
import { tableExists } from "./schema-lookups.js";

/*
 * The person IDs that an arriving memory named, kept while others or none are stored with it.
 *
 * Four decisions still have to hold, refuse or leave out what they would for the memory as it was
 * sent: what goes out to a peer, what a deletion or a move may tell a peer, which old devices can be
 * claimed, and whether this device's first Identity is unused. Nothing else may read this
 * (sent-memory-person-readers.test.ts), except that an export marks a memory that has a row here, that
 * this user loses what only a confirmation gave them once its device is somebody else's, and that a
 * confirmation leaves out the earlier memories that named somebody else. An ID here is what a sender
 * claimed. It is never shown, sent or exported, and it can only make one of those decisions stricter.
 */

export interface SentPerson {
	/** What the memory's own field would hold without the check. */
	actorId: string | null;
	/** The ID in its metadata, which a private memory's Space is also judged by. */
	metadataActorId: string | null;
}

/** For a copy whose person was unknown when it was imported, and that no update has named since. */
const UNKNOWN_PERSON = Symbol("unknown person");

/** `lost` when this store can't say what the copy named, unless it was written only here. */
export type KeptPerson = SentPerson | "lost" | null;

/** Keeps what an accepted memory named, after the memory is stored and in the same transaction. */
export function recordSentPerson(
	db: Database,
	memoryId: number,
	sent: { actorId: unknown; metadata: unknown },
): void {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	const metadataActorId = (sent.metadata as { actor_id?: unknown } | null)?.actor_id;
	const inMetadata = typeof metadataActorId === "string" ? metadataActorId : null;
	const unknown = sent.actorId === UNKNOWN_PERSON;
	const actorId = typeof sent.actorId === "string" ? sent.actorId : null;
	const copyId = memoryCopyId(db, memoryId);
	const stored = db.prepare("SELECT actor_id FROM memory_items WHERE id = ?").pluck().get(memoryId);
	if (!unknown && inMetadata === null && stored === actorId) {
		db.prepare("DELETE FROM sent_memory_persons WHERE copy_id = ?").run(copyId);
		return;
	}
	db.prepare(`INSERT OR REPLACE INTO sent_memory_persons(copy_id, actor_id, metadata_actor_id, unknown)
		VALUES (?, ?, ?, ?)`).run(copyId, actorId, inMetadata, Number(unknown));
}

/**
 * Keeps, for a memory that an import just stored, that nobody can say whom it named. The file can
 * mark it so. Without a mark, that also goes for a memory that names nobody and wasn't created
 * here, because the file can be older than the mark or changed. So a file can only add a hold.
 */
export function recordImportedPerson(
	db: Database,
	memoryId: number,
	{ marked, localDeviceId }: { marked: boolean; localDeviceId: string },
): void {
	const namesNobody = db.prepare(`SELECT 1 FROM memory_items
		WHERE id = ? AND COALESCE(TRIM(actor_id), '') = '' AND origin_device_id IS NOT ?`);
	if (marked || (MEMORY_AUTHOR_CHECK_ENABLED && namesNobody.get(memoryId, localDeviceId)))
		recordSentPerson(db, memoryId, { actorId: UNKNOWN_PERSON, metadata: null });
}

/** What the memory's own field would hold now without the check. An update that names nobody keeps it. */
export function personKeptByUpdate(
	db: Database,
	memoryId: number,
): string | typeof UNKNOWN_PERSON | null {
	const row = db
		.prepare(`SELECT memory.actor_id AS stored, sent.copy_id IS NOT NULL AS kept,
			sent.actor_id AS actorId, unknown FROM memory_items AS memory
			LEFT JOIN memory_copy_identities AS copy ON copy.memory_id = memory.id
			LEFT JOIN sent_memory_persons AS sent USING (copy_id) WHERE memory.id = ?`)
		.get(memoryId) as
		| { stored: string | null; kept: 0 | 1; actorId: string | null; unknown: 0 | 1 | null }
		| undefined;
	if (row?.unknown) return UNKNOWN_PERSON;
	return (row?.kept ? row.actorId : row?.stored) ?? null;
}

/** The version of a copy that a decision has already read. */
export interface ReadVersion {
	rev: number | null;
	updated_at: string;
	metadata_json: string | null;
}

/**
 * What a stored copy named when it arrived, or null when that is what is stored. The answer is
 * about the version that the caller read. Another process can store the next one in between, and
 * what that one names says nothing about the text the caller holds.
 */
export function keptPerson(db: Database, memoryId: number, read: ReadVersion): KeptPerson {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return null;
	const lost = () => (writtenOnlyHere(db, memoryId) ? null : "lost");
	if (!tableExists(db, "sent_memory_persons")) return lost();
	// One statement, so another process can't drop the trigger between the two answers.
	const row = db
		.prepare(`SELECT ${sentPersonRecordPresentSql()} AS present, sent.copy_id IS NOT NULL AS kept,
			sent.actor_id AS actorId, metadata_actor_id AS metadataActorId, unknown FROM memory_items AS memory
			LEFT JOIN memory_copy_identities AS copy ON copy.memory_id = memory.id
			LEFT JOIN sent_memory_persons AS sent USING (copy_id)
			WHERE memory.id = ? AND memory.rev IS ? AND memory.updated_at IS ?
				AND memory.metadata_json IS ?`)
		.get(memoryId, read.rev, read.updated_at, read.metadata_json) as
		| (SentPerson & { present: 0 | 1; kept: 0 | 1; unknown: 0 | 1 | null })
		| undefined;
	if (!row?.present) return lost();
	if (row.unknown) return "lost";
	return row.kept ? { actorId: row.actorId, metadataActorId: row.metadataActorId } : null;
}

/**
 * Takes a person off the memories of a device that this user just assigned to somebody else in
 * Devices, where only the confirmation made here had named them. Without the check those memories
 * name whom the sender named, and what a sender named as its person stays. So does a person when
 * nothing says whom the sender named, as after an import. Never call it for an
 * assignment that another system made: no other system may change whose memory this device says it is.
 */
export function takeBackConfirmedPerson(
	db: Database,
	{ deviceId, identityId }: { deviceId: string; identityId: string },
): void {
	if (!MEMORY_AUTHOR_CHECK_ENABLED || !tableExists(db, "sent_memory_persons")) return;
	const confirmed = db
		.prepare(`SELECT memory.id, memory.actor_id AS person FROM memory_items AS memory
			JOIN memory_copy_identities AS copy ON copy.memory_id = memory.id
			JOIN sent_memory_persons AS sent USING (copy_id)
			WHERE memory.origin_device_id = ? AND memory.actor_id IS NOT NULL AND unknown = 0
				AND COALESCE(NULLIF(TRIM(sent.actor_id), ''), NULLIF(TRIM(sent.metadata_actor_id), ''))
					IS NOT memory.actor_id
				AND NOT EXISTS (SELECT 1 FROM memory_copy_creations AS created
					WHERE created.copy_id = copy.copy_id)`)
		.all(deviceId) as Array<{ id: number; person: string }>;
	const takeBack = db.prepare(
		"UPDATE memory_items SET actor_id = NULL, actor_display_name = NULL WHERE id = ?",
	);
	const assigned = currentIdentity(db, identityId);
	for (const { id, person } of confirmed)
		if (currentIdentity(db, person) !== assigned) takeBack.run(id);
}

/**
 * Stores a person with received memories that have none, once this user confirmed that their device is
 * theirs, and keeps whom the senders named as an arrival does. Returns the ones it changed. It leaves
 * a memory when its sender named somebody else, or when nothing says whom.
 */
export function givePersonToUnnamed(
	db: Database,
	memoryIds: readonly number[],
	person: { actorId: string; name: string },
): number[] {
	const sent = db
		.prepare(`SELECT memory_id AS id, actor_id AS actorId, metadata_actor_id AS metadataActorId
			FROM json_each(?) JOIN memory_copy_identities ON memory_id = value
			LEFT JOIN sent_memory_persons USING (copy_id)
			WHERE COALESCE(unknown, 0) = 0 AND ${sentPersonRecordPresentSql()}`)
		.all(JSON.stringify(memoryIds)) as Array<SentPerson & { id: number }>;
	const changed = sent.filter(({ actorId, metadataActorId }) => {
		const named = ownerOf({ actor_id: actorId, metadata: { actor_id: metadataActorId } }).actorId;
		return named === null || currentIdentity(db, named) === person.actorId;
	});
	const ids = JSON.stringify(changed.map(({ id }) => id));
	db.prepare(`UPDATE memory_items SET actor_id = ?, actor_display_name = ?
		WHERE id IN (SELECT value FROM json_each(?))`).run(person.actorId, person.name, ids);
	// As `recordSentPerson`: a row for each copy, unless its sender named exactly whom it has now.
	const copies = `SELECT copy_id FROM memory_copy_identities
		WHERE memory_id IN (SELECT value FROM json_each(?))`;
	db.prepare(`INSERT OR IGNORE INTO sent_memory_persons(copy_id) ${copies}`).run(ids);
	db.prepare(`DELETE FROM sent_memory_persons WHERE copy_id IN (${copies})
		AND actor_id = ? AND metadata_actor_id IS NULL`).run(ids, person.actorId);
	return changed.map(({ id }) => id);
}

/** A memory as it is stored. */
export interface OwnedCopy extends ReadVersion {
	id: number;
}

/**
 * Whether a memory that counts as this user's also does by what its sender named, as it would
 * without the check. A confirmation made here isn't enough to change the memory on other devices.
 * The device is the stored one, whatever the sender had put there (received-device-field.test.ts).
 */
export function ownedAsItArrived(
	db: Database,
	copy: OwnedCopy,
	isOwned: (row: Record<string, unknown>) => boolean,
): boolean {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return true;
	const kept = keptPerson(db, copy.id, copy);
	if (kept === null) return true;
	// Only the device can answer then.
	if (kept === "lost") return isOwned({ origin_device_id: ownerOf({ ...copy }).deviceId });
	const arrived = withSentPerson({ ...copy, metadata_json: fromJson(copy.metadata_json) }, kept);
	return isOwned({ ...arrived, metadata: arrived.metadata_json });
}

/**
 * Forgets whom a memory named when this user claims it with its device. The claim stores them as its
 * person also without the check, so from then on what is stored is the whole answer.
 */
export function endSentPerson(db: Database, memoryId: number): void {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	if (!tableExists(db, "sent_memory_persons")) return;
	db.prepare(`DELETE FROM sent_memory_persons WHERE copy_id =
		(SELECT copy_id FROM memory_copy_identities WHERE memory_id = ?)`).run(memoryId);
}

/**
 * Whether an export has to say that the stored person isn't the whole answer. That doesn't depend on
 * the check, because the store that imports the file can have it on.
 */
export function exportsPersonAsUnknown(db: Database, memoryId: number, read: ReadVersion): boolean {
	if (MEMORY_AUTHOR_CHECK_ENABLED) return keptPerson(db, memoryId, read) !== null;
	if (!tableExists(db, "sent_memory_persons")) return false;
	const row = db.prepare(`SELECT 1 FROM memory_copy_identities
		JOIN sent_memory_persons USING (copy_id) WHERE memory_id = ?`);
	return row.get(memoryId) !== undefined;
}

/**
 * Whether this copy was created here and no other device has changed it since. What is stored with a
 * copy can't show that, because this person's other devices send memories back that were made here.
 */
export function writtenOnlyHere(db: Database, memoryId: number): boolean {
	const evidence = ["memory_copy_creations", "memory_copy_foreign_writes"];
	if (!evidence.every((table) => tableExists(db, table))) return false;
	return (
		db
			.prepare(`SELECT 1 FROM memory_copy_identities AS copy JOIN memory_copy_creations USING (copy_id)
				WHERE memory_id = ? AND NOT EXISTS (SELECT 1 FROM memory_copy_foreign_writes AS changed
					WHERE changed.copy_id = copy.copy_id AND op_id IS NOT NULL)`)
			.get(memoryId) !== undefined
	);
}

/** The payload with the names it arrived with, for a decision only. It must not go anywhere else. */
export function withSentPerson(
	payload: Record<string, unknown>,
	sent: SentPerson,
): Record<string, unknown> {
	const stored = payload.metadata_json;
	const metadata = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
	return {
		...payload,
		actor_id: sent.actorId,
		metadata_json: { ...metadata, actor_id: sent.metadataActorId },
	};
}

/**
 * SQL for whether a row of `memory_items` arrived without naming a person, for the devices from
 * before sync that can be claimed. Always true while the check is off.
 */
export function arrivedWithoutPersonSql(db: Database): string {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return "1";
	if (!tableExists(db, "sent_memory_persons")) return "0";
	return `(${sentPersonRecordPresentSql()} AND NOT EXISTS (
		SELECT 1 FROM memory_copy_identities AS copy JOIN sent_memory_persons AS sent USING (copy_id)
		WHERE copy.memory_id = memory_items.id AND (unknown = 1 OR (
			COALESCE(TRIM(sent.actor_id), '') != '' AND sent.actor_id NOT LIKE 'legacy-sync:%'))))`;
}

/** Whether a received memory named this Identity, or this store can't say. */
export function sentMemoryNames(db: Database, identityId: string): boolean {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return false;
	if (!tableExists(db, "sent_memory_persons")) return true;
	return (
		db
			.prepare(`SELECT NOT ${sentPersonRecordPresentSql()}
				OR EXISTS (SELECT 1 FROM sent_memory_persons WHERE actor_id = ? OR unknown = 1)`)
			.pluck()
			.get(identityId) === 1
	);
}
