import type { Database } from "./db.js";
import type { AuthorCheck } from "./feed-contract.js";
import { MADE_HERE_WITHOUT_ORIGIN_SQL } from "./local-origin-claim.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { localAuthorSourceIds } from "./memory-copy-provenance.js";
import { receivedEvidence } from "./received-memory-evidence.js";
import { confirmedPerson, withoutNames } from "./stored-memory-author.js";

/*
 * What to show about who wrote a memory from another device. It is worked out when the memory is
 * read, so a device that somebody confirms later gets its name on earlier memories too.
 */

export interface ShownAuthor {
	check: AuthorCheck;
	/** Only for a confirmed author, like the ID. */
	name: string | null;
	actorId: string | null;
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
	const none = { name: null, actorId: null, self: false };
	if (!evidence) return { check: "unchecked", ...none };
	const person = confirmedPerson(db, evidence);
	if (!person) return { check: "unconfirmed", ...none };
	return { check: "confirmed", name: person.name, actorId: person.actorId, self: person.self };
}

/** An answer that carries a memory: its stored columns, its metadata, or both. */
interface MemoryAnswer {
	id: number;
	actor_id?: unknown;
	actor_display_name?: unknown;
	workspace_id?: unknown;
	metadata?: unknown;
	metadata_json?: unknown;
}

/** A personal Space's ID holds a person's ID, so only the confirmed person's own stays. */
function namesAnother(workspaceId: unknown, author: ShownAuthor): boolean {
	const id = typeof workspaceId === "string" ? workspaceId.trim() : "";
	return id.startsWith("personal:") && id !== `personal:${author.actorId}`;
}

/** Takes other people's personal Spaces out of the metadata and of every earlier import's. */
function removeOtherSpaces(metadata: Record<string, unknown>, author: ShownAuthor): void {
	if (namesAnother(metadata.workspace_id, author)) delete metadata.workspace_id;
	const imported = metadata.import_metadata;
	if (imported && typeof imported === "object")
		removeOtherSpaces(imported as Record<string, unknown>, author);
}

/** Metadata without the names and person IDs that the check didn't confirm. */
function withoutPerson(metadata: unknown, author: ShownAuthor): Record<string, unknown> {
	const sent = metadata as Record<string, unknown>;
	const { origin_device_id } = sent;
	const own = withoutNames(sent);
	// `withoutNames` copied every level, so this changes nothing that was read.
	removeOtherSpaces(own, author);
	// The device ID names no person.
	return origin_device_id === undefined ? own : { ...own, origin_device_id };
}

function withShownPerson<T extends MemoryAnswer>(
	answer: T,
	author: ShownAuthor,
): T & { author_check: AuthorCheck } {
	const person = { actor_id: author.actorId, actor_display_name: author.name };
	const changes: Partial<MemoryAnswer> = "actor_id" in answer ? { ...person } : {};
	if (namesAnother(answer.workspace_id, author)) changes.workspace_id = null;
	if (answer.metadata_json) changes.metadata_json = withoutPerson(answer.metadata_json, author);
	if (answer.metadata) {
		const confirmed = author.check === "confirmed" ? person : {};
		changes.metadata = { ...withoutPerson(answer.metadata, author), ...confirmed };
	}
	return { ...answer, ...changes, author_check: author.check };
}

/**
 * The answers to give about these memories outside the Feed. One from another device gets
 * `author_check`, and keeps a person's name and ID only where the check confirmed them. Others, and
 * all of them while the check is off, are returned as they are. Call it in the transaction that
 * read the memories.
 */
export function withAuthorChecks<T extends MemoryAnswer>(
	db: Database,
	localDeviceId: string,
	answers: readonly T[],
): Array<T & { author_check?: AuthorCheck }> {
	const ids = answers.map((answer) => answer.id);
	const authors = shownAuthors(db, localDeviceId, ids);
	return answers.map((answer) => {
		const author = authors.get(answer.id);
		return author ? withShownPerson(answer, author) : answer;
	});
}
