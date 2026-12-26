import type { Database } from "./db.js";
import type { AuthorCheck } from "./feed-contract.js";
import { MADE_HERE_WITHOUT_ORIGIN_SQL } from "./local-origin-claim.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { localAuthorSourceIds } from "./memory-copy-provenance.js";
import { receivedEvidence } from "./received-memory-evidence.js";
import { confirmedPerson } from "./stored-memory-author.js";

/*
 * What to show about who wrote a memory from another device. It is worked out when the memory is
 * read, so a device that somebody confirms later gets its name on earlier memories too.
 */

export interface ShownAuthor {
	check: AuthorCheck;
	/** Only for a confirmed author. */
	name: string | null;
	/** Whether the confirmed author is this device's person. */
	self: boolean;
}

/** A condition for `memory_items`. */
export interface MemoryCondition {
	sql: string;
	params: string[];
}

function fromOtherDevice(db: Database, localDeviceId: string): MemoryCondition {
	return {
		sql: `(COALESCE(TRIM(memory_items.origin_device_id), '') NOT IN (SELECT value FROM json_each(?))
			AND NOT (${MADE_HERE_WITHOUT_ORIGIN_SQL}))`,
		params: [JSON.stringify(localAuthorSourceIds(db, localDeviceId))],
	};
}

/** Selects memories from other devices without a check. Null while the check is off. */
export function uncheckedAuthorCondition(
	db: Database,
	localDeviceId: string,
): MemoryCondition | null {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return null;
	const { sql, params } = fromOtherDevice(db, localDeviceId);
	const checked = `EXISTS (SELECT 1 FROM memory_copy_identities
		JOIN received_memory_evidence USING (copy_id) WHERE memory_id = memory_items.id)`;
	return { sql: `${sql} AND NOT ${checked}`, params };
}

/**
 * What to show for each of these memories that came from another device. Empty while the check is
 * off. Call it in the transaction that read the memories, so that it is about the same text.
 */
export function shownAuthors(
	db: Database,
	localDeviceId: string,
	memoryIds: readonly number[],
): Map<number, ShownAuthor> {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return new Map();
	const { sql, params } = fromOtherDevice(db, localDeviceId);
	const received = db
		.prepare(`SELECT id FROM memory_items WHERE id IN (SELECT value FROM json_each(?)) AND ${sql}`)
		.pluck()
		.all(JSON.stringify(memoryIds), ...params) as number[];
	return new Map(received.map((id) => [id, shownAuthor(db, id)]));
}

function shownAuthor(db: Database, memoryId: number): ShownAuthor {
	const evidence = receivedEvidence(db, memoryId);
	if (!evidence) return { check: "unchecked", name: null, self: false };
	const person = confirmedPerson(db, evidence);
	if (!person) return { check: "unconfirmed", name: null, self: false };
	return { check: "confirmed", name: person.name, self: person.self };
}
