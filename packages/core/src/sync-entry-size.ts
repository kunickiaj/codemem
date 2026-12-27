import { PEER_HTTP_LIMITS } from "./peer-http-policy.js";

/**
 * A pull page always carries at least one entry, so a single entry larger than
 * a channel's response ceiling can never be delivered. Channels refuse it by
 * name instead of failing the exchange, and the reader's cursor stays where it
 * was until someone trims, deletes or excludes the entry.
 */
export type SyncEntryKind = "op" | "snapshot_item";

/** Room left in a channel response for the page envelope around one entry. */
const ENVELOPE_RESERVE_BYTES = 64 * 1024;

/** Largest serialized entry a relay or direct Noise channel response can carry. */
export const CHANNEL_MAX_ENTRY_BYTES = PEER_HTTP_LIMITS.responseBytes - ENVELOPE_RESERVE_BYTES;

export const SYNC_ENTRY_TOO_LARGE = "sync_entry_too_large";

export class SyncEntryTooLargeError extends Error {
	constructor(
		readonly kind: SyncEntryKind,
		readonly key: string,
		readonly bytes: number,
		readonly limit: number,
	) {
		super(SYNC_ENTRY_TOO_LARGE);
		this.name = "SyncEntryTooLargeError";
	}

	/** The 409 body a channel returns. The entry is one the peer may read, so naming it leaks nothing. */
	toResponseBody() {
		return {
			error: SYNC_ENTRY_TOO_LARGE,
			kind: this.kind,
			key: this.key,
			bytes: this.bytes,
			limit: this.limit,
		};
	}
}

/** The entry as it would be without a writer's statement. */
export function withoutStatement<T>(entry: T): T {
	if (!entry || typeof entry !== "object" || !("author_statement" in entry)) return entry;
	const { author_statement: _statement, ...rest } = entry;
	return rest as T;
}

export const hasStatement = (entries: readonly unknown[]) =>
	entries.some((entry) => withoutStatement(entry) !== entry);

const serializedBytes = (entry: unknown) => Buffer.byteLength(JSON.stringify(entry)) + 1;

/**
 * Serialized size of one page entry. A writer's statement is left out, so it never changes where a
 * page ends or which entry is refused.
 */
export function syncEntryBytes(entry: unknown): number {
	return serializedBytes(withoutStatement(entry));
}

/** Bytes of entries that one request or signed page can carry around the rest of its body. */
const REQUEST_ROOM_BYTES = 1_048_576 - 4096;

/** Each entry keeps its statement only while all the entries stay within the room. */
function fitting<T>(entries: readonly T[], roomBytes: number): T[] {
	let total = entries.reduce((sum, entry) => sum + syncEntryBytes(entry), 0);
	return entries.map((entry) => {
		const bare = withoutStatement(entry);
		if (bare === entry) return entry;
		const added = serializedBytes(entry) - serializedBytes(bare);
		if (total + added > roomBytes) return bare;
		total += added;
		return entry;
	});
}

/** The entries as they go out in a request or a signed page. */
export function statementsThatFit<T>(entries: readonly T[]): T[] {
	return fitting(entries, REQUEST_ROOM_BYTES);
}

/** The same for a pull reply, which has a channel's response ceiling and so far more room. */
export function replyStatementsThatFit<T>(
	entries: readonly T[],
	maxEntryBytes = CHANNEL_MAX_ENTRY_BYTES,
): T[] {
	return fitting(entries, maxEntryBytes);
}

/** Returns the entries unchanged, or throws for the first one over the limit. */
export function entriesWithinLimit<T>(
	kind: SyncEntryKind,
	entries: T[],
	keyOf: (entry: T) => string,
	limit: number | undefined,
): T[] {
	if (limit === undefined) return entries;
	for (const entry of entries) {
		const bytes = syncEntryBytes(entry);
		if (bytes > limit) throw new SyncEntryTooLargeError(kind, keyOf(entry), bytes, limit);
	}
	return entries;
}

function mebibytes(bytes: number): string {
	return (bytes / (1024 * 1024)).toFixed(1);
}

/** The peer chooses the key text, so only plain identifier characters reach local errors and logs. */
function printableKey(value: unknown): string {
	return typeof value === "string" && /^[A-Za-z0-9:_.+/=-]{1,200}$/.test(value) ? value : "unknown";
}

/** A peer's sync_entry_too_large reply, after every field was checked. */
export interface SyncEntryTooLargeRefusal {
	readonly kind: SyncEntryKind;
	/** Only plain identifier characters, or "unknown". */
	readonly key: string;
	readonly bytes: number;
	readonly limit: number;
}

const byteCount = (value: unknown): number | null =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** The checked refusal in a peer's reply, or null for any other reply. */
export function parseSyncEntryTooLarge(
	payload: Record<string, unknown> | null,
): SyncEntryTooLargeRefusal | null {
	if (payload?.error !== SYNC_ENTRY_TOO_LARGE) return null;
	if (payload.kind !== "op" && payload.kind !== "snapshot_item") return null;
	const bytes = byteCount(payload.bytes);
	const limit = byteCount(payload.limit);
	if (bytes === null || limit === null) return null;
	return { kind: payload.kind, key: printableKey(payload.key), bytes, limit };
}

/**
 * Recovery guidance, composed here from a checked refusal. Peer text never
 * reaches it, so callers keep it as structured data and build the message
 * from that, never by searching an error string.
 */
export function syncEntryTooLargeMessage(refusal: SyncEntryTooLargeRefusal): string {
	const size = `is ${mebibytes(refusal.bytes)} MiB, over the ${mebibytes(refusal.limit)} MiB this connection carries.`;
	// A peer sends an old change only while it is the memory's current revision, and a
	// snapshot sends a deleted memory without its content, so trimming or deleting works.
	if (refusal.kind === "op")
		return `${SYNC_ENTRY_TOO_LARGE}: change ${refusal.key} ${size} Trim or delete the memory on the peer, or exclude its Project from this pairing, then sync again.`;
	return `${SYNC_ENTRY_TOO_LARGE}: memory ${refusal.key} ${size} Trim or delete it on the peer, or exclude its Project from this pairing, then sync again.`;
}

/** A snapshot page refused as too large. It carries the checked refusal for the caller. */
export class SyncEntryTooLargeReply extends Error {
	constructor(
		readonly refusal: SyncEntryTooLargeRefusal,
		context: string,
	) {
		super(`${context}: ${syncEntryTooLargeMessage(refusal)}`);
		this.name = "SyncEntryTooLargeReply";
	}
}

/** The checked refusal an error carries, if it is a snapshot page refused as too large. */
export function entryTooLargeOf(error: unknown): SyncEntryTooLargeRefusal | undefined {
	return error instanceof SyncEntryTooLargeReply ? error.refusal : undefined;
}
