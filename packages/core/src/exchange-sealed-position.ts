import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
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
 * holds its import key, which can have any length. A longer place is sealed as its time and a hash
 * of its ID.
 */
const PLACE_BYTES = 256;
/** Marks, in the length field, a place that holds the hash of the ID. */
const HASHED = 0x8000;
/**
 * Behind such a place: the number of its row, or 0. Finding an ID by its hash takes long when many
 * entries share a time. The number is a hint only, because a VACUUM or a pruned log reuses it.
 */
const ROW_BYTES = 8;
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

const idHash = (opId: string) => createHash("sha256").update(opId).digest("hex");

/** The two halves of `created_at|op_id`. A time holds no `|`, and an ID may. */
function halves(place: string): [time: string, opId: string] {
	const separator = place.indexOf("|");
	return separator < 0 ? [place, ""] : [place.slice(0, separator), place.slice(separator + 1)];
}

function rowOf(db: Database, place: string): bigint {
	const row = db
		.prepare("SELECT rowid FROM replication_ops WHERE op_id = ?")
		.pluck()
		.safeIntegers()
		.get(halves(place)[1]) as bigint | undefined;
	return row ?? 0n;
}

/** What is sealed for a place: itself, or its time and the hash of an ID that doesn't fit. */
function sealedForm(place: string): { bytes: Buffer; flag: number } {
	const whole = Buffer.from(place);
	if (whole.length <= PLACE_BYTES) return { bytes: whole, flag: 0 };
	const [time, opId] = halves(place);
	const short = Buffer.from(`${time}|${idHash(opId)}`);
	if (!opId || short.length > PLACE_BYTES - ROW_BYTES) throw new Error("exchange_place_too_long");
	return { bytes: short, flag: HASHED };
}

export function sealPosition(
	db: Database,
	binding: PositionBinding,
	{ place, filterHash }: SealedPlace,
): string {
	const hash = Buffer.from(filterHash, "hex");
	if (hash.length !== HASH_BYTES) throw new Error("exchange_filter_hash_invalid");
	const { bytes: placeBytes, flag } = sealedForm(place);
	const plain = Buffer.alloc(PLAIN_BYTES);
	hash.copy(plain);
	plain.writeUInt16BE(flag | placeBytes.length, HASH_BYTES);
	placeBytes.copy(plain, HASH_BYTES + 2);
	if (flag) plain.writeBigInt64BE(rowOf(db, place), HASH_BYTES + 2 + placeBytes.length);
	const nonce = randomBytes(NONCE_BYTES);
	const cipher = createCipheriv(CIPHER, readExchangeLog(db).sealingKey, nonce);
	cipher.setAAD(boundTo(binding));
	const sealed = [nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()];
	return Buffer.concat(sealed).toString("base64url");
}

/** Null unless this device sealed exactly this value for this pair, stream and purpose. */
function openPosition(
	db: Database,
	binding: PositionBinding,
	sealed: unknown,
): (SealedPlace & { hashed: boolean; row: bigint }) | null {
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
		const length = plain.readUInt16BE(HASH_BYTES);
		const placeEnd = placeStart + (length & ~HASHED);
		const hashed = (length & HASHED) !== 0;
		return {
			filterHash: plain.toString("hex", 0, HASH_BYTES),
			place: plain.toString("utf8", placeStart, placeEnd),
			hashed,
			row: hashed ? plain.readBigInt64BE(placeEnd) : 0n,
		};
	} catch {
		return null;
	}
}

/** Where the next page of a snapshot starts. */
export interface SnapshotCursor {
	/** The position that the reader goes on from once it has all pages. */
	mark: string;
	/** Whether the pages hold the rows of other devices. */
	others: boolean;
	/** What the loader of the rows goes on after. Empty for the first page. */
	cursor: string;
}

/** A cursor names a memory's key. Padding hides most of its length. */
const CURSOR_BLOCK = 512;
/**
 * A key can have any length, and the token has to fit into a request. The loader's cursor is
 * `key|id`, so a longer one is sealed as the row's ID and a hash of its key.
 */
const CURSOR_BYTES = 1024;

function sealedCursor(cursor: string): string {
	if (Buffer.byteLength(cursor) <= CURSOR_BYTES) return `=${cursor}`;
	const separator = cursor.lastIndexOf("|");
	return `#${cursor.slice(separator + 1)}|${idHash(cursor.slice(0, separator))}`;
}

/** Null once the row that a short form names is gone or has another key. */
function wholeCursor(db: Database, sealed: string): string | null {
	if (sealed.startsWith("=")) return sealed.slice(1);
	const [id, hash] = halves(sealed.slice(1));
	const stored = db.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck().get(id);
	const key = String(stored ?? "").trim();
	return key && idHash(key) === hash ? `${key}|${id}` : null;
}

const boundToSnapshot = (
	binding: Omit<PositionBinding, "purpose">,
	logId: string,
	{ mark, others }: Omit<SnapshotCursor, "cursor">,
) =>
	Buffer.concat([
		boundTo({ ...binding, purpose: "snapshot_page" }),
		Buffer.from(JSON.stringify([logId, mark, others])),
	]);

export function sealSnapshotCursor(
	db: Database,
	binding: Omit<PositionBinding, "purpose">,
	{ cursor, ...of }: SnapshotCursor,
): string {
	const { sealingKey, logId } = readExchangeLog(db);
	const bytes = Buffer.from(sealedCursor(cursor));
	const plain = Buffer.alloc(Math.ceil((bytes.length + 4) / CURSOR_BLOCK) * CURSOR_BLOCK);
	plain.writeUInt32BE(bytes.length);
	bytes.copy(plain, 4);
	const nonce = randomBytes(NONCE_BYTES);
	const cipher = createCipheriv(CIPHER, sealingKey, nonce);
	cipher.setAAD(boundToSnapshot(binding, logId, of));
	const sealed = [nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()];
	return Buffer.concat(sealed).toString("base64url");
}

/**
 * The cursor, or why there is none: `foreign` unless this device sealed it for this pair, Space,
 * mark and set of rows, and `lost` when the row it goes on after can't be found again.
 */
export function openSnapshotCursor(
	db: Database,
	binding: Omit<PositionBinding, "purpose">,
	{ sealed, ...of }: Omit<SnapshotCursor, "cursor"> & { sealed: string },
): { cursor: string } | "foreign" | "lost" {
	const log = storedExchangeLog(db);
	const bytes = Buffer.from(sealed, "base64url");
	if (!log || bytes.length < NONCE_BYTES + CURSOR_BLOCK + TAG_BYTES) return "foreign";
	const decipher = createDecipheriv(CIPHER, log.sealingKey, bytes.subarray(0, NONCE_BYTES), {
		authTagLength: TAG_BYTES,
	});
	decipher.setAAD(boundToSnapshot(binding, log.logId, of));
	decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
	try {
		const plain = Buffer.concat([
			decipher.update(bytes.subarray(NONCE_BYTES, -TAG_BYTES)),
			decipher.final(),
		]);
		const cursor = wholeCursor(db, plain.toString("utf8", 4, 4 + plain.readUInt32BE(0)));
		return cursor === null ? "lost" : { cursor };
	} catch {
		return "foreign";
	}
}

export type PositionAnswer =
	/** `fresh` replaces a position whose row number no longer led to its entry. */
	| { answer: "good"; place: string; fresh?: string }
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

/**
 * The same for the mark that rows from other devices are asked under. They don't depend on the log,
 * so it may have been pruned past the mark. The reader's position shows that when it reads on.
 */
export function checkOthersMark(
	db: Database,
	{
		scopeId,
		filterHash,
		...pair
	}: Omit<PositionBinding, "purpose" | "stream"> & { scopeId: string; filterHash: string },
	sealed: unknown,
): PositionAnswer {
	const binding = { ...pair, purpose: "position", stream: spaceStream(scopeId) } as const;
	const opened = openPosition(db, binding, sealed);
	if (!opened) return { answer: "bad_position" };
	if (opened.filterHash !== filterHash) return { answer: "start_over", reason: "filter_changed" };
	return { answer: "good", place: opened.place };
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
	const prunedThrough = readPrunedThrough(db, scopeId);
	const found = opened.hashed
		? wholePlace(db, scopeId, { ...opened, prunedThrough })
		: { place: opened.place, scanned: false };
	if (found === null) {
		const pruned = halves(opened.place)[0] <= halves(prunedThrough)[0];
		return { answer: "start_over", reason: pruned ? "pruned" : "restored" };
	}
	const { place, scanned } = found;
	if (place < prunedThrough) return { answer: "start_over", reason: "pruned" };
	if (place !== prunedThrough && !logHasEntry(db, scopeId, place))
		return { answer: "start_over", reason: "restored" };
	if (opened.filterHash !== filterHash) return { answer: "start_over", reason: "filter_changed" };
	if (!scanned) return { answer: "good", place };
	return { answer: "good", place, fresh: sealPosition(db, binding, { place, filterHash }) };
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

/** Older entries of the Local-only log name no Space. */
const filedIn = (scopeId: string) =>
	scopeId === DEFAULT_SYNC_SCOPE_ID ? "(scope_id IS NULL OR scope_id = ?)" : "scope_id = ?";

/**
 * The place that was sealed as a time and the hash of an ID, while the log or its pruned end still
 * has it. It reads the row with the sealed number, and looks through the entries of that time only
 * when that row is another one.
 */
function wholePlace(
	db: Database,
	scopeId: string,
	{ place, row, prunedThrough }: { place: string; row: bigint; prunedThrough: string },
): { place: string; scanned: boolean } | null {
	const [time, hash] = halves(place);
	const [prunedTime, prunedId] = halves(prunedThrough);
	if (prunedTime === time && idHash(prunedId) === hash)
		return { place: prunedThrough, scanned: false };
	// Everything of an earlier time is pruned.
	if (time < prunedTime) return null;
	const of = `FROM replication_ops WHERE created_at = ? AND ${filedIn(scopeId)}`;
	const hinted = db.prepare(`SELECT op_id ${of} AND rowid = ?`).pluck().get(time, scopeId, row) as
		| string
		| undefined;
	if (hinted !== undefined && idHash(hinted) === hash)
		return { place: `${time}|${hinted}`, scanned: false };
	const ids = db
		.prepare(`SELECT op_id ${of}`)
		.pluck()
		.iterate(time, scopeId) as IterableIterator<string>;
	for (const opId of ids)
		if (idHash(opId) === hash) return { place: `${time}|${opId}`, scanned: true };
	return null;
}

function logHasEntry(db: Database, scopeId: string, place: string): boolean {
	const [time, opId] = halves(place);
	if (!opId) return false;
	const filed = filedIn(scopeId);
	return (
		db
			.prepare(`SELECT 1 FROM replication_ops WHERE op_id = ? AND created_at = ? AND ${filed}`)
			.get(opId, time, scopeId) !== undefined
	);
}
