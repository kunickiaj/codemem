import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Database } from "./db.js";
import { readExchangeLog, storedExchangeLog } from "./exchange-log.js";
import { type ExchangeStream, spaceStream } from "./exchange-positions.js";
import { DEFAULT_SYNC_SCOPE_ID } from "./sync-replication.js";

/*
 * The writer of a log gives each reader a position that only the writer can open. An open one would
 * show the time and the ID of a change that the reader may not get. All have the same length.
 * A position is never a permission: what comes after it is decided like everything else.
 */

/** Who a sealed position is for. It opens only with the same values. */
export interface PositionBinding {
	purpose: "position" | "snapshot_page" | "look_ahead";
	stream: ExchangeStream;
	writer: { deviceId: string; pairingInstanceId: string };
	reader: { deviceId: string; pairingInstanceId: string };
}

export interface SealedPlace {
	/** The last entry that the position covers, as `created_at|op_id`. Empty before the first one. */
	place: string;
	/** SHA-256, in hex, of the filter that decided what this reader gets. */
	filterHash: string;
}

const CIPHER = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HASH_BYTES = 32;
/**
 * An entry of this device's own log takes about 100 bytes. One made later for an imported memory
 * holds its import key, which can name a Project and two paths.
 */
const PLACE_BYTES = 1024;
const PLAIN_BYTES = HASH_BYTES + 2 + PLACE_BYTES;
/** A multiple of three, so base64url has exactly one form for it. */
const SEALED_BYTES = NONCE_BYTES + PLAIN_BYTES + TAG_BYTES;
const SEALED_PATTERN = new RegExp(`^[A-Za-z0-9_-]{${(SEALED_BYTES / 3) * 4}}$`);

/** Authenticated with the position but not part of it, so another pair or purpose can't open it. */
const boundTo = ({ purpose, stream, writer, reader }: PositionBinding) =>
	Buffer.from(
		JSON.stringify([
			purpose,
			stream,
			writer.deviceId,
			writer.pairingInstanceId,
			reader.deviceId,
			reader.pairingInstanceId,
		]),
	);

export function sealPosition(
	db: Database,
	binding: PositionBinding,
	{ place, filterHash }: SealedPlace,
): string {
	const hash = Buffer.from(filterHash, "hex");
	const placeBytes = Buffer.from(place);
	if (hash.length !== HASH_BYTES) throw new Error("exchange_filter_hash_invalid");
	if (placeBytes.length > PLACE_BYTES) throw new Error("exchange_place_too_long");
	const plain = Buffer.alloc(PLAIN_BYTES);
	hash.copy(plain);
	plain.writeUInt16BE(placeBytes.length, HASH_BYTES);
	placeBytes.copy(plain, HASH_BYTES + 2);
	const nonce = randomBytes(NONCE_BYTES);
	const cipher = createCipheriv(CIPHER, readExchangeLog(db).sealingKey, nonce);
	cipher.setAAD(boundTo(binding));
	const sealed = [nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()];
	return Buffer.concat(sealed).toString("base64url");
}

/** Null unless this device sealed exactly this value for this pair, stream and purpose. */
function openPosition(db: Database, binding: PositionBinding, sealed: unknown): SealedPlace | null {
	if (typeof sealed !== "string" || !SEALED_PATTERN.test(sealed)) return null;
	const log = storedExchangeLog(db);
	if (!log) return null;
	const bytes = Buffer.from(sealed, "base64url");
	const decipher = createDecipheriv(CIPHER, log.sealingKey, bytes.subarray(0, NONCE_BYTES), {
		authTagLength: TAG_BYTES,
	});
	decipher.setAAD(boundTo(binding));
	decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
	try {
		const plain = Buffer.concat([
			decipher.update(bytes.subarray(NONCE_BYTES, -TAG_BYTES)),
			decipher.final(),
		]);
		const placeStart = HASH_BYTES + 2;
		const placeEnd = placeStart + plain.readUInt16BE(HASH_BYTES);
		return {
			filterHash: plain.toString("hex", 0, HASH_BYTES),
			place: plain.toString("utf8", placeStart, placeEnd),
		};
	} catch {
		return null;
	}
}

export type PositionAnswer =
	| { answer: "good"; place: string }
	/** Nothing changes on either side. It must not start a snapshot. */
	| { answer: "bad_position" }
	| { answer: "start_over"; reason: "pruned" | "restored" | "filter_changed" };

/** What the writer does with a position in a Space's log that a reader sent back. */
export function checkSpacePosition(
	db: Database,
	{
		scopeId,
		filterHash,
		purpose = "position",
		...pair
	}: Omit<PositionBinding, "purpose" | "stream"> & {
		scopeId: string;
		/** The filter that decides now what this reader gets. */
		filterHash: string;
		/** A place reached by reading ahead for removals can't serve as the reader's position. */
		purpose?: "position" | "look_ahead";
	},
	sealed: unknown,
): PositionAnswer {
	const binding = { ...pair, purpose, stream: spaceStream(scopeId) } as const;
	return checkLogPosition(db, { binding, scopeId, filterHash }, sealed);
}

/** The same for a position in the list of cleanup notices, which is part of the Local-only log. */
export function checkNoticePosition(
	db: Database,
	{ filterHash, ...pair }: Omit<PositionBinding, "purpose" | "stream"> & { filterHash: string },
	sealed: unknown,
): PositionAnswer {
	const binding = { ...pair, purpose: "position", stream: "notices" } as const;
	return checkLogPosition(db, { binding, scopeId: DEFAULT_SYNC_SCOPE_ID, filterHash }, sealed);
}

function checkLogPosition(
	db: Database,
	log: { binding: PositionBinding; scopeId: string; filterHash: string },
	sealed: unknown,
): PositionAnswer {
	const { binding, scopeId, filterHash } = log;
	const opened = openPosition(db, binding, sealed);
	if (!opened) return { answer: "bad_position" };
	const { place } = opened;
	const prunedThrough = readPrunedThrough(db, scopeId);
	if (place < prunedThrough) return { answer: "start_over", reason: "pruned" };
	if (place !== prunedThrough && !logHasEntry(db, scopeId, place))
		return { answer: "start_over", reason: "restored" };
	if (opened.filterHash !== filterHash) return { answer: "start_over", reason: "filter_changed" };
	return { answer: "good", place };
}

/**
 * Whether a reader may go on at the position that an earlier release stored. Its entry must still be
 * in this Space's log. Entry IDs are random, so the log is then the one that was read.
 */
export function acceptsOlderPosition(db: Database, scopeId: string, cursor: string): boolean {
	return cursor >= readPrunedThrough(db, scopeId) && logHasEntry(db, scopeId, cursor);
}

/** The last entry that was pruned from this Space's log, or empty. It only reads. */
export function readPrunedThrough(db: Database, scopeId: string): string {
	const floor = db
		.prepare("SELECT retained_floor_cursor FROM sync_reset_state_v2 WHERE scope_id = ?")
		.pluck()
		.get(scopeId) as string | null | undefined;
	return floor ?? "";
}

function logHasEntry(db: Database, scopeId: string, place: string): boolean {
	const separator = place.indexOf("|");
	if (separator < 0) return false;
	// Older entries of the Local-only log name no Space.
	const filed =
		scopeId === DEFAULT_SYNC_SCOPE_ID ? "(scope_id IS NULL OR scope_id = ?)" : "scope_id = ?";
	return (
		db
			.prepare(`SELECT 1 FROM replication_ops WHERE op_id = ? AND created_at = ? AND ${filed}`)
			.get(place.slice(separator + 1), place.slice(0, separator), scopeId) !== undefined
	);
}
