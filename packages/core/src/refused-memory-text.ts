import type { Database } from "./db.js";
import type { AuthorRefusal } from "./memory-author-decision.js";
import { isReservedSpaceId } from "./reserved-space-ids.js";
import { loadCachedScope } from "./scope-membership-cache-read.js";

/*
 * Remembers which arriving changes were refused for good, without any of their text. A refused
 * change is never checked further, so each of its fields can hold anything the peer chose.
 */

/** A changed pairing says nothing about one change, so it refuses the batch and isn't kept here. */
export type RefusalReason = Exclude<AuthorRefusal, "pairing_changed"> | "unreadable";

/** The fields that identify a change, as they arrived. */
export interface RefusedChange {
	entity_id: unknown;
	scope_id?: unknown;
	clock_rev: unknown;
	clock_updated_at: unknown;
	clock_device_id: unknown;
}

export interface Refusal<Change extends RefusedChange = RefusedChange> {
	change: Change;
	reason: RefusalReason;
}

/** For each peer and Space. */
const MAX_VERSIONS = 200;
const KEPT_MS = 30 * 86_400_000;
const MAX_FIELD_LENGTH = 512;
export const UNKNOWN_SPACE = "";

/**
 * Records refused changes in the transaction that took them out. Each version has one row, and
 * one more row for the peer and Space counts every refusal, repeated ones included. Returns how
 * many versions got a row that they didn't have.
 *
 * It also drops the expired versions of every peer and Space. That reads the whole table, so a
 * caller that comes back for single changes of the same batch leaves it out.
 */
export function recordRefusedChanges(
	db: Database,
	peerDeviceId: string,
	refusals: readonly Refusal[],
	{ expire = true } = {},
): number {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	const now = new Date();
	const spaces = new Set<string>();
	let added = 0;
	for (const { change, reason } of refusals) {
		const stored = { peer: peerDeviceId, space: knownSpace(db, change.scope_id), reason };
		spaces.add(stored.space);
		const version = storableVersion(change);
		if (version && count(db, { ...stored, ...version }, now) === 1) added++;
		count(db, { ...stored, ...TOTAL }, now);
	}
	if (expire && spaces.size > 0) dropExpired(db, now);
	for (const space of spaces) keepNewest(db, { peer: peerDeviceId, space });
	return added;
}

/**
 * The key of the one row per peer and Space that counts all refusals. It names a reason only once the
 * Space is to be read again, until something is refused there after that.
 */
const TOTAL = { id: "", rev: 0, updatedAt: "", writer: "", reason: "" };
const READ_AGAIN = "read_again";

/**
 * The Spaces in which something from the peer was refused since this was last called for it. The
 * counts and the refused versions stay, because reading them again may refuse them again.
 */
export function takeSpacesRefusedSinceReadAgain(db: Database, peerDeviceId: string): string[] {
	const spaces = db
		.prepare(`UPDATE refused_memory_text SET reason = '${READ_AGAIN}'
			WHERE peer_device_id = ? AND entity_id = '' AND reason = '' RETURNING scope_id`)
		.pluck()
		.all(peerDeviceId) as string[];
	return spaces.sort();
}

/**
 * The Space a change names, if this device knows it. A peer could otherwise get past the limits
 * by naming a new Space each time.
 */
export function knownSpace(db: Database, scopeId: unknown): string {
	const space = typeof scopeId === "string" ? scopeId.trim() : "";
	if (!space || isReservedSpaceId(space)) return space;
	return loadCachedScope(db, space) ? space : UNKNOWN_SPACE;
}

/** What identifies the version, or null when a field can't be stored as what it should be. */
function storableVersion(change: RefusedChange) {
	const { entity_id: id, clock_rev: rev } = change;
	const { clock_updated_at: updatedAt, clock_device_id: writer } = change;
	if (!isShortText(id) || !isShortText(updatedAt) || !isShortText(writer)) return null;
	if (id === "" || typeof rev !== "number" || !Number.isSafeInteger(rev)) return null;
	return { id, rev, updatedAt, writer };
}

const isShortText = (value: unknown): value is string =>
	typeof value === "string" && value.length <= MAX_FIELD_LENGTH;

interface Row {
	peer: string;
	space: string;
	id: string;
	rev: number;
	updatedAt: string;
	writer: string;
	reason: string;
}

/** Returns how often the row was counted, this time included. */
function count(db: Database, row: Row, now: Date): number {
	return db
		.prepare(`INSERT INTO refused_memory_text(peer_device_id, scope_id, entity_id, clock_rev,
			clock_updated_at, clock_device_id, reason, refused_at)
		VALUES (@peer, @space, @id, @rev, @updatedAt, @writer, @reason, @now)
		ON CONFLICT DO UPDATE SET refusals = refusals + 1, reason = excluded.reason,
			refused_at = excluded.refused_at
		RETURNING refusals`)
		.pluck()
		.get({ ...row, now: now.toISOString() }) as number;
}

function dropExpired(db: Database, now: Date): void {
	db.prepare("DELETE FROM refused_memory_text WHERE entity_id <> '' AND refused_at < ?").run(
		new Date(now.getTime() - KEPT_MS).toISOString(),
	);
}

function keepNewest(db: Database, place: { peer: string; space: string }): void {
	const versions = "peer_device_id = @peer AND scope_id = @space AND entity_id <> ''";
	db.prepare(`DELETE FROM refused_memory_text WHERE ${versions}
		AND (entity_id, clock_rev, clock_updated_at, clock_device_id) NOT IN (
			SELECT entity_id, clock_rev, clock_updated_at, clock_device_id
			FROM refused_memory_text WHERE ${versions}
			ORDER BY refused_at DESC, entity_id, clock_rev DESC, clock_updated_at, clock_device_id
			LIMIT ${MAX_VERSIONS})`).run(place);
}
