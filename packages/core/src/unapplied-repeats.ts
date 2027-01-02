/*
 * Ends the entries of sync unapplied for refused versions that repeat what is stored here. A new
 * repeat is never listed (repeatsHeldMemory). An entry that is there already may not be offered
 * again, so the sync daemon looks through the stored list. It changes only the list.
 */

import { type Database, fromJson, withoutBusyWait } from "./db.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import type { MoveClock } from "./project-move-arrival-plan.js";
import { projectMoveDeletionEvidence } from "./project-move-deletion-evidence.js";
import { receivedEvidence } from "./received-memory-evidence.js";
import { tableExists } from "./schema-lookups.js";
import {
	fixedTime,
	MOVE_OLD_SIDE,
	memoryToken,
	unprovenVersionToken,
	versionToken,
	writerToken,
} from "./unapplied-changes.js";

/** Entries that one write transaction ends at most, so that it doesn't hold the lock for long. */
const BATCH = 100;

interface Entry {
	id: number;
	stream: string;
	kind: string;
	version: number | null;
	changedAt: string | null;
	writer: string | null;
	keyToken: string;
	copyIds: string;
	versionToken: string | null;
}

interface Copy {
	id: number;
	rev: number;
	updatedAt: string;
	writer: string | null;
	active: number;
	deletedAt: string | null;
	origin: string | null;
	metadata: string | null;
}

/** Call outside a transaction. A failure leaves the list as it is. */
export function endRepeatedEntries(db: Database): void {
	if (db.inTransaction) return;
	try {
		const localDeviceId = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
		if (typeof localDeviceId !== "string") return;
		// Looked up without the write lock, which is then taken only for entries that can end.
		const ending = openEntries(db).filter((entry) => repeatsStored(db, entry, localDeviceId));
		for (let start = 0; start < ending.length; start += BATCH) {
			endUnderLock(db, ending.slice(start, start + BATCH), localDeviceId);
		}
	} catch (error) {
		console.warn(`[codemem] couldn't end repeated entries of sync unapplied: ${String(error)}`);
	}
}

/** Reads each entry again, because another process can have changed it or the stored copy. */
function endUnderLock(db: Database, entries: Entry[], localDeviceId: string): void {
	const end = db.prepare("DELETE FROM unapplied_changes WHERE id = ?");
	const reread = db.prepare(`${OPEN} AND id = ?`);
	const write = db.transaction(() => {
		for (const { id } of entries) {
			const entry = reread.get(id) as Entry | undefined;
			if (entry && repeatsStored(db, entry, localDeviceId)) end.run(id);
		}
	});
	withoutBusyWait(db, () => write.immediate());
}

/** The entries that can end. */
const OPEN = `SELECT id, stream, kind, version, changed_at AS changedAt, writer_token AS writer,
		key_token AS keyToken, copy_ids AS copyIds, version_token AS versionToken
	FROM unapplied_changes
	WHERE reason = 'author_not_checked' AND dismissed_at IS NULL AND key_token IS NOT NULL
		AND stream <> ''`;

const openEntries = (db: Database): Entry[] => db.prepare(OPEN).all() as Entry[];

function repeatsStored(db: Database, entry: Entry, localDeviceId: string): boolean {
	const key = entryKey(db, entry);
	if (key === undefined || entry.version === null || entry.changedAt === null) return false;
	if (entry.kind === "deletion") return repeatsDeletion(db, entry, key);
	if (entry.kind !== "content" && entry.kind !== "move_new") return false;
	return copiesIn(db, key, entry.stream).some(
		(copy) =>
			copy.active === 1 &&
			copy.deletedAt === null &&
			isVersion(key, copy, entry) &&
			isVouchedFor(db, copy, localDeviceId),
	);
}

/** The list names a memory only by a hash, and keeps the IDs of the copies that were stored. */
function entryKey(db: Database, { copyIds, keyToken }: Entry): string | undefined {
	const keys = db
		.prepare(`SELECT DISTINCT import_key FROM memory_items
			WHERE id IN (SELECT value FROM json_each(?)) AND import_key IS NOT NULL`)
		.pluck()
		.all(copyIds) as string[];
	return keys.find((key) => memoryToken(key) === keyToken);
}

const copiesIn = (db: Database, key: string, scopeId: string | null): Copy[] =>
	db
		.prepare(`SELECT id, rev, updated_at AS updatedAt, active, deleted_at AS deletedAt,
				origin_device_id AS origin, metadata_json AS metadata,
				COALESCE(NULLIF(TRIM(CASE WHEN json_valid(metadata_json)
					THEN json_extract(metadata_json, '$.clock_device_id') END), ''), origin_device_id) AS writer
			FROM memory_items WHERE import_key = ? AND scope_id IS ?`)
		.all(key, scopeId) as Copy[];

/**
 * The copies of a memory in a Space when each is deleted here, or null. A copy that only moved
 * away wasn't deleted.
 */
export function deletedCopiesIn(db: Database, key: string, scopeId: string | null): Copy[] | null {
	const copies = copiesIn(db, key, scopeId);
	const isDeleted = (copy: Copy) =>
		(copy.active === 0 || copy.deletedAt !== null) &&
		projectMoveDeletionEvidence(db, {
			source: "row",
			key,
			scopeId,
			origin: copy.origin,
			metadata: fromJson(copy.metadata),
			clock: [copy.rev, copy.updatedAt, copy.writer ?? ""],
		}).kind !== "retracted";
	return copies.length > 0 && copies.every(isDeleted) ? copies : null;
}

/**
 * Whether a person's deletion is recorded here that is at least as new as a version. Only the
 * record of a person's deletion counts, because a move also leaves a deletion behind. It is the
 * creator's when the ID proves one, and otherwise one whose author this device checked.
 * `covers` says whether a recorded one is at least as new.
 */
export function recordedDeletionCovers(
	db: Database,
	{ key, scopeId }: { key: string; scopeId: string },
	covers: (recorded: MoveClock) => boolean,
): boolean {
	if (!tableExists(db, "memory_tombstones")) return false;
	const records = db
		.prepare(`SELECT author_device_id AS author, verified, person_delete_clock AS clock
			FROM memory_tombstones
			WHERE import_key = ? AND scope_id = ? AND person_delete_clock IS NOT NULL`)
		.all(key, scopeId) as Array<{ author: string; verified: number; clock: string }>;
	const creator = verifiedMemoryCreator(db, key);
	return records
		.filter(({ author, verified }) => (creator ? author === creator : verified === 1))
		.some(({ clock }) => covers(JSON.parse(clock) as MoveClock));
}

/** Every copy in the Space is deleted, and the entry's deletion is nothing newer than that. */
function repeatsDeletion(db: Database, entry: Entry, key: string): boolean {
	// A memory that only moved away wasn't deleted.
	if (entry.versionToken === MOVE_OLD_SIDE) return false;
	const copies = deletedCopiesIn(db, key, entry.stream);
	if (!copies) return false;
	if (copies.some((copy) => isVersion(key, copy, entry))) return true;
	return recordedDeletionCovers(db, { key, scopeId: entry.stream }, (recorded) => {
		const [rev, updatedAt] = recorded;
		if (rev !== entry.version) return rev > (entry.version as number);
		// The list keeps a time in one form only, so within a second only the very version counts.
		const second = (time: string) => Math.floor(Date.parse(time) / 1000);
		return isListed(key, recorded, entry) || second(updatedAt) > second(entry.changedAt as string);
	});
}

/** Whether a version is the very one that the entry lists. */
function isListed(key: string, [rev, updatedAt, writer]: MoveClock, entry: Entry): boolean {
	const clock = { clock_rev: rev, clock_updated_at: updatedAt, clock_device_id: writer };
	const named = { entity_id: key, op_type: "delete", ...clock };
	return [versionToken(named), unprovenVersionToken(named)].includes(entry.versionToken ?? "");
}

/** An entry that an earlier release listed has no token, and is matched by the parts it kept. */
const isVersion = (key: string, copy: Copy, entry: Entry): boolean =>
	copy.rev === entry.version &&
	fixedTime(copy.updatedAt) === entry.changedAt &&
	copy.writer !== null &&
	writerToken(copy.writer) === entry.writer &&
	(entry.versionToken === null || isListed(key, [copy.rev, copy.updatedAt, copy.writer], entry));

const isVouchedFor = (db: Database, copy: Copy, localDeviceId: string): boolean =>
	receivedEvidence(db, copy.id) !== null ||
	(copy.writer === localDeviceId && memoryWrittenHere(db, copy.id, localDeviceId));
