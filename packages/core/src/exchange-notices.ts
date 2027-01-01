import type { Database } from "./db.js";
import {
	type ExchangeReading,
	refuseSpacePagesInFlight,
	saveExchangeProgress,
} from "./exchange-positions.js";
import {
	checkNoticePosition,
	type PositionAnswer,
	type PositionBinding,
	readPrunedThrough,
	sealPosition,
} from "./exchange-sealed-position.js";
import {
	countExchangeWaiting,
	hasExchangeWaiting,
	noteExchangeWaiting,
} from "./exchange-waiting.js";
import { loggedOpId } from "./logged-op-id.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import { copyWithPlacementId, storedPlacementId } from "./memory-placement.js";
import { pinnedKeyBinding } from "./scope-membership-cache-read.js";
import type { SecretScanner } from "./secret-scanner.js";
import {
	ACCESS_CLEANUP_OP_TYPE,
	type ApplyReplicationOpsOptions,
	accessCleanupTargetsPeer,
	applyReplicationOps,
	DEFAULT_SYNC_SCOPE_ID,
	filterReplicationOpsForSyncWithStatus,
	parseAccessCleanupPayload,
	parseReassignScopePayload,
	REASSIGN_SCOPE_OP_TYPE,
} from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";
import type { UnappliedReason } from "./unapplied-changes.js";

/*
 * The list of cleanup notices that one device sends a peer, apart from the logs of the Spaces. It is
 * read from the Local-only log, where the notices are filed. It holds removals only: access
 * cleanups, and the old side of a move out of Local only. What may go out is decided and applied by
 * the same code as today. Nothing outside tests calls this yet.
 */

/** The most notices on a page, and the most log entries that one request looks through. */
export const NOTICE_PAGE_LIMIT = 500;
export const NOTICE_SCAN_LIMIT = 20_000;
/** The most bytes of notices on a page, so that a request with one fits the channel. */
export const NOTICE_PAGE_BYTES = 768 * 1024;
/** The largest notice that a request can carry, with room for what is sent along with it. */
export const NOTICE_LARGEST_BYTES = 1024 * 1024 - 16 * 1024;

const TWO_COPIES = "two_copies";
const APPLY_FAILED = "apply_failed";

export interface NoticeRequest {
	writer: PositionBinding["writer"];
	reader: PositionBinding["reader"];
	/** The position that the reader saved, or null for the start of the list. */
	position: string | null;
	/**
	 * The position up to which the reader says that it has applied everything. It stays behind
	 * `position` while a notice waits there.
	 */
	applied?: string | null;
	/** The filter that decides now what this reader gets. */
	filterHash: string;
	limit?: number;
	scanLimit?: number;
	/**
	 * The notices of a page that was built for this request and isn't written yet. The position stays
	 * in front of one that may no longer go, so that the reader can still get it later.
	 */
	unsent?: readonly ReplicationOp[];
	/**
	 * Set for a page that goes in a request, which is limited in size. A notice that is too large for
	 * one is passed and recorded, and goes when this device answers instead.
	 */
	inRequest?: boolean;
}

export type NoticePage =
	| Exclude<PositionAnswer, { answer: "good" }>
	/** This device no longer holds the pinned pairing that the request is for. */
	| { answer: "not_paired" }
	| { answer: "page"; ops: ReplicationOp[]; position: string; more: boolean };

/**
 * The next notices for a peer. Every send and every retry builds its page here, so that it is decided
 * from what is stored then: don't keep a page to send later. Nothing is recorded as delivered. The
 * peer has a notice once it sends back the position after it.
 */
export function nextNoticePage(db: Database, request: NoticeRequest): NoticePage {
	const { writer, reader, filterHash } = request;
	const limit = capped(request.limit, NOTICE_PAGE_LIMIT);
	const scanLimit = capped(request.scanLimit, NOTICE_SCAN_LIMIT);
	const pair = { writer, reader };
	return db
		.transaction((): NoticePage => {
			if (!hasPinnedPairing(db, reader.deviceId, writer.pairingInstanceId))
				return { answer: "not_paired" };
			let after = readPrunedThrough(db, DEFAULT_SYNC_SCOPE_ID);
			if (request.position !== null) {
				const checked = checkNoticePosition(db, { ...pair, filterHash }, request.position);
				if (checked.answer !== "good") return checked;
				after = checked.place;
			}
			noteDelivered(db, request);
			const scanned = scanLocalOnlyLog(db, writer.deviceId, after, { limit, scanLimit });
			// As in today's pull, the position stays in front of a notice that is only held for now,
			// for example by an unfinished move from 0.51. Later notices of the page still go.
			let heldAfter: string | null = null;
			const [allowed] = filterReplicationOpsForSyncWithStatus(db, scanned.ops, reader.deviceId, {
				localDeviceId: writer.deviceId,
				supportsReassignScope: true,
				onProjectMoveHeld: (_op, cursorBefore) => {
					heldAfter ??= cursorBefore ?? after;
				},
			});
			const { goes, carried } = noticesToCarry(db, request, allowed);
			const ops = carried.slice(0, Math.min(limit, fitting(carried)));
			takeTurns(
				db,
				reader.deviceId,
				ops.filter((op) => !goes.includes(op)),
			);
			const dropped = placeBeforeDropped(scanned.ops, after, request.unsent ?? [], goes);
			const held = earlierPlace(heldAfter, dropped);
			// The next page starts in front of the first notice that had no room on this one.
			const cut = placeBeforeDropped(scanned.ops, after, carried.slice(ops.length), ops);
			const binding = { ...pair, purpose: "position", stream: "notices" } as const;
			const position = sealPosition(db, binding, {
				place: earlierPlace(held, cut) ?? scanned.place,
				filterHash,
			});
			noteCarried(db, request, ops, position);
			return {
				answer: "page",
				ops,
				position,
				// Nothing further is reached until the hold ends, so the reader isn't to ask again at once.
				more: held === null && (cut !== null || scanned.more),
			};
		})
		.immediate();
}

/**
 * Of the notices that may go: those that are next in the list, and with them those that an earlier
 * request couldn't carry.
 */
function noticesToCarry(db: Database, request: NoticeRequest, allowed: readonly ReplicationOp[]) {
	const { writer, reader, inRequest } = request;
	const sendable = allowed.filter((op) => !holdBack(db, op, reader.deviceId));
	// A peer applies only what this device wrote under its own ID. Others are never sent.
	const own = (op: ReplicationOp) =>
		op.device_id === writer.deviceId && op.clock_device_id === writer.deviceId;
	const fits = (op: ReplicationOp) => own(op) && (!inRequest || !tooLargeForRequest(op));
	const goes = sendable.filter(fits);
	for (const op of sendable) if (!fits(op)) recordWithheld(db, reader.deviceId, op);
	// Behind the others, so that one of them only goes when the page has room for it.
	return { goes, carried: [...goes, ...passedOver(db, request, sendable).filter(fits)] };
}

const holdsAll = (page: readonly ReplicationOp[], ops: readonly ReplicationOp[]) => {
	const held = new Set(page.map((op) => op.op_id));
	return ops.every((op) => held.has(op.op_id));
};

/** True while every notice of `ops` is on the page that was decided again. */
export const carriesAll = (again: NoticePage, ops: readonly ReplicationOp[]): boolean =>
	again.answer === "page" && holdsAll(again.ops, ops);

/**
 * Only one notice that large fits a page. Puts those that went behind the others that wait for an
 * answer, by moving the time that they are kept under.
 */
function takeTurns(db: Database, peerDeviceId: string, went: readonly ReplicationOp[]): void {
	if (!went.length) return;
	const latest = db
		.prepare("SELECT MAX(withheld_at) FROM withheld_notices")
		.pluck()
		.get() as string;
	const turn = new Date(Math.max(Date.now(), Date.parse(latest) + 1)).toISOString();
	const move = db.prepare(
		"UPDATE withheld_notices SET withheld_at = ? WHERE peer_device_id = ? AND op_id = ?",
	);
	for (const op of went) move.run(turn, peerDeviceId, op.op_id);
}

/**
 * A reader that asks from the start gets every withheld notice again. One that has applied
 * everything up to an answer has the notices that went in it. A page that is only decided again is
 * not another request of the reader's.
 */
function noteDelivered(db: Database, { reader, position, applied, unsent }: NoticeRequest): void {
	if (unsent) return;
	if (position === null)
		db.prepare(`UPDATE withheld_notices SET sent_position = NULL, delivered_at = NULL
			WHERE peer_device_id = ?`).run(reader.deviceId);
	else if (applied) noteNoticesDelivered(db, reader.deviceId, applied);
}

/** The peer has applied everything up to `applied`, a position that this device sealed. */
export function noteNoticesDelivered(db: Database, peerDeviceId: string, applied: string): void {
	db.prepare(`UPDATE withheld_notices SET delivered_at = ?
		WHERE peer_device_id = ? AND sent_position = ? AND delivered_at IS NULL`).run(
		new Date().toISOString(),
		peerDeviceId,
		applied,
	);
}

/** Notes the page that carries a withheld notice, by the position sealed with it. */
function noteCarried(
	db: Database,
	{ reader, unsent }: NoticeRequest,
	carried: readonly ReplicationOp[],
	position: string,
): void {
	// A page that is decided again replaces the first only when it leaves out one of its notices.
	if (unsent && holdsAll(carried, unsent)) return;
	const note = db.prepare(
		"UPDATE withheld_notices SET sent_position = ? WHERE peer_device_id = ? AND op_id = ?",
	);
	for (const op of carried) note.run(position, reader.deviceId, op.op_id);
}

/** How many of the notices fit a page. At least one goes, so that the list moves on. */
function fitting(notices: readonly ReplicationOp[]): number {
	let bytes = 0;
	const over = notices.findIndex((op) => {
		bytes += Buffer.byteLength(JSON.stringify(op));
		return bytes > NOTICE_PAGE_BYTES;
	});
	if (over < 0) return notices.length;
	return Math.max(1, over);
}

/** The place in front of the first notice of `unsent` that isn't among those that may go now. */
function placeBeforeDropped(
	scanned: readonly ReplicationOp[],
	after: string,
	unsent: readonly ReplicationOp[],
	goes: readonly ReplicationOp[],
): string | null {
	const stillGoes = new Set(goes.map((op) => op.op_id));
	const dropped = unsent.filter((op) => !stillGoes.has(op.op_id));
	const ids = new Set(dropped.map((op) => op.op_id));
	// A move out of Local only goes out as a cleanup under another ID. Its time and memory stay, so
	// those find its log entry. Two entries that share them put the position in front of the first.
	const entry = (op: ReplicationOp) => `${op.created_at}|${op.entity_id}`;
	const inLog = new Set(scanned.map((op) => op.op_id));
	const moved = new Set(dropped.filter((op) => !inLog.has(op.op_id)).map(entry));
	const first = scanned.findIndex(
		(op) => ids.has(op.op_id) || (!stillGoes.has(op.op_id) && moved.has(entry(op))),
	);
	if (first < 0) return null;
	const before = scanned[first - 1];
	return before ? cursorOf(before) : after;
}

/** The earlier of two places in the log, of which either may be missing. */
const earlierPlace = (a: string | null, b: string | null): string | null =>
	a === null || (b !== null && b < a) ? b : a;

const capped = (asked: number | undefined, most: number) =>
	asked !== undefined && Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, most) : most;

function hasPinnedPairing(db: Database, peerDeviceId: string, pairingInstanceId: string): boolean {
	const pin = db
		.prepare(`SELECT public_key, pinned_fingerprint FROM sync_peers
			WHERE peer_device_id = ? AND pairing_instance_id = ?`)
		.get(peerDeviceId, pairingInstanceId) as
		| { public_key: string | null; pinned_fingerprint: string | null }
		| undefined;
	return pinnedKeyBinding(pin) !== null;
}

const cursorOf = (entry: { created_at: string; op_id: string }) =>
	`${entry.created_at}|${entry.op_id}`;

/**
 * A read of the Local-only log as today's pull makes it: the entries filed under its name, and
 * older ones that name no Space. Each half is read in the order of the log's index, up to `@most`,
 * and the two are merged. `columns` must include `created_at` and `op_id`.
 */
function localOnlyRead(columns: string, condition: string, direction: "ASC" | "DESC"): string {
	const order = `ORDER BY created_at ${direction}, op_id ${direction}`;
	const half = (filed: string) =>
		`SELECT * FROM (SELECT ${columns} FROM replication_ops
			WHERE ${filed} AND (created_at, op_id) > (@afterTime, @afterId) ${condition}
			${order} LIMIT @most)`;
	return `${half("scope_id = @scope")} UNION ALL ${half("scope_id IS NULL")} ${order}`;
}

type LogPlace = { created_at: string; op_id: string };

/**
 * The next cleanups and moves of this device in the Local-only log after `after`, and the place up
 * to which it looked. A request looks through a limited number of entries: no more than
 * `scanLimit` of each half of the read.
 */
function scanLocalOnlyLog(
	db: Database,
	deviceId: string,
	after: string,
	{ limit, scanLimit }: { limit: number; scanLimit: number },
): { ops: ReplicationOp[]; place: string; more: boolean } {
	const separator = after.indexOf("|");
	const start = {
		scope: DEFAULT_SYNC_SCOPE_ID,
		afterTime: separator < 0 ? "" : after.slice(0, separator),
		afterId: separator < 0 ? "" : after.slice(separator + 1),
	};
	const places = (direction: "ASC" | "DESC") => localOnlyRead("created_at, op_id", "", direction);
	const lastInReach = (db
		.prepare(`${places("ASC")} LIMIT 1 OFFSET @skip`)
		.get({ ...start, most: scanLimit, skip: scanLimit - 1 }) ??
		db.prepare(`${places("DESC")} LIMIT 1`).get({ ...start, most: 1 })) as LogPlace | undefined;
	if (!lastInReach) return { ops: [], place: after, more: false };
	const notices = localOnlyRead(
		`op_id, entity_type, entity_id, op_type, payload_json, clock_rev, clock_updated_at,
			clock_device_id, device_id, created_at, scope_id`,
		`AND (created_at, op_id) <= (@reachTime, @reachId) AND op_type IN (@cleanup, @move)
			AND ((device_id = @device AND clock_device_id = @device) OR device_id = 'local')`,
		"ASC",
	);
	const found = db.prepare(`${notices} LIMIT @most`).all({
		...start,
		reachTime: lastInReach.created_at,
		reachId: lastInReach.op_id,
		cleanup: ACCESS_CLEANUP_OP_TYPE,
		move: REASSIGN_SCOPE_OP_TYPE,
		device: deviceId,
		most: limit + 1,
	}) as ReplicationOp[];
	const ops = found.slice(0, limit);
	const last = ops.at(-1);
	if (found.length > limit && last) return { ops, place: cursorOf(last), more: true };
	const beyond = db.prepare(`${places("ASC")} LIMIT 1`).get({
		scope: DEFAULT_SYNC_SCOPE_ID,
		afterTime: lastInReach.created_at,
		afterId: lastInReach.op_id,
		most: 1,
	});
	return { ops, place: cursorOf(lastInReach), more: beyond !== undefined };
}

/**
 * Whether a change only removes, and a cleanup names the Space it removes from. A reader takes
 * nothing else from this list.
 */
export function isRemovalNotice(op: ReplicationOp): boolean {
	if (op.entity_type !== "memory_item") return false;
	try {
		if (op.op_type === ACCESS_CLEANUP_OP_TYPE)
			return parseAccessCleanupPayload(op).cleanup_scope_id !== null;
		if (op.op_type !== REASSIGN_SCOPE_OP_TYPE) return false;
		const move = parseReassignScopePayload(op);
		return move.side === "old" && move.old_scope_id === DEFAULT_SYNC_SCOPE_ID;
	} catch {
		return false;
	}
}

/** A memory_items row that this device shares in its Space. */
export const SHARED_COPY_SQL = `active = 1 AND deleted_at IS NULL
	AND (visibility = 'shared' OR scope_id LIKE 'personal:%')`;

/**
 * A notice without a placement could delete a copy that the peer got when this device shared the
 * memory in that Space again. It is noted and never sent, also once the memory isn't shared there
 * any more: "Only me" doesn't recall copies, and leaving the Space again writes a notice of its own.
 */
function holdBack(db: Database, op: ReplicationOp, peerDeviceId: string): boolean {
	if (op.op_type !== ACCESS_CLEANUP_OP_TYPE) return false;
	const { cleanup_scope_id: scopeId, placement_id: placementId } = parseAccessCleanupPayload(op);
	if (!scopeId || placementId) return false;
	if (!wasHeldBack(db, op, peerDeviceId) && !isSharedAgain(db, op, scopeId)) return false;
	recordWithheld(db, peerDeviceId, op);
	return true;
}

/** A notice of this device's that fits a request is only ever noted because it was held back. */
function wasHeldBack(db: Database, op: ReplicationOp, peerDeviceId: string): boolean {
	if (tooLargeForRequest(op)) return false;
	const noted = db
		.prepare("SELECT 1 FROM withheld_notices WHERE peer_device_id = ? AND op_id = ?")
		.get(peerDeviceId, op.op_id);
	return noted !== undefined;
}

/** Whether this device shares the memory in the Space now, or wrote that it did after the notice. */
function isSharedAgain(db: Database, op: ReplicationOp, scopeId: string): boolean {
	const shared = db
		.prepare(`SELECT 1 FROM memory_items
				WHERE import_key = @key AND scope_id = @scope AND ${SHARED_COPY_SQL}
			UNION ALL SELECT 1 FROM replication_ops
				WHERE entity_type = 'memory_item' AND entity_id = @key AND op_type = 'upsert'
					AND COALESCE(scope_id, @localOnly) = @scope AND device_id IN (@device, 'local')
					AND created_at > @noticeTime AND (scope_id LIKE 'personal:%' OR json_extract(
						CASE WHEN json_valid(payload_json) THEN payload_json END, '$.visibility'
					) IS NOT 'private')
			LIMIT 1`)
		.get({
			key: op.entity_id,
			scope: scopeId,
			localOnly: DEFAULT_SYNC_SCOPE_ID,
			device: op.device_id,
			noticeTime: op.created_at,
		});
	return shared !== undefined;
}

/** Keeps a notice that the peer didn't get, for status. */
function recordWithheld(db: Database, peerDeviceId: string, op: ReplicationOp): void {
	const scopeId =
		op.op_type === ACCESS_CLEANUP_OP_TYPE
			? parseAccessCleanupPayload(op).cleanup_scope_id
			: DEFAULT_SYNC_SCOPE_ID;
	db.prepare(`INSERT OR IGNORE INTO withheld_notices
			(peer_device_id, op_id, memory_key, scope_id, withheld_at)
		VALUES (?, ?, ?, ?, ?)`).run(
		peerDeviceId,
		op.op_id,
		op.entity_id,
		scopeId ?? DEFAULT_SYNC_SCOPE_ID,
		new Date().toISOString(),
	);
}

/**
 * Keeps a memory of a start over that no request can carry, for status. It is listed with the
 * notices that a peer didn't get, under an entry of its own that no notice reads. True when it
 * wasn't listed yet.
 */
export function recordUnsentMemory(
	db: Database,
	peerDeviceId: string,
	{ memoryKey, scopeId, rev }: { memoryKey: string; scopeId: string; rev: number },
): boolean {
	const stored = db
		.prepare(`INSERT OR IGNORE INTO withheld_notices
			(peer_device_id, op_id, memory_key, scope_id, withheld_at)
		VALUES (?, ?, ?, ?, ?)`)
		.run(
			peerDeviceId,
			`row:${rev}:${scopeId}:${memoryKey}`,
			memoryKey,
			scopeId,
			new Date().toISOString(),
		);
	return stored.changes > 0;
}

const tooLargeForRequest = (op: ReplicationOp) =>
	Buffer.byteLength(JSON.stringify(op)) > NOTICE_LARGEST_BYTES;

/**
 * The withheld notices that were too large for a request, decided again, the one that waited longest
 * first. The reader is past them in the list, so an answer adds them until the reader has them.
 */
function passedOver(
	db: Database,
	{ writer, reader, unsent }: NoticeRequest,
	listed: readonly ReplicationOp[],
): ReplicationOp[] {
	const recorded = db
		.prepare(`SELECT op_id, memory_key FROM withheld_notices
			WHERE peer_device_id = ? AND delivered_at IS NULL ORDER BY withheld_at, op_id`)
		.all(reader.deviceId) as { op_id: string; memory_key: string }[];
	if (!recorded.length) return [];
	const entries = db
		.prepare(`SELECT op_id, entity_type, entity_id, op_type, payload_json, clock_rev,
				clock_updated_at, clock_device_id, device_id, created_at, scope_id
			FROM replication_ops
			WHERE entity_id IN (SELECT value FROM json_each(@keys))
				AND (scope_id = @scope OR scope_id IS NULL) AND op_type IN (@cleanup, @move)
				AND ((device_id = @device AND clock_device_id = @device) OR device_id = 'local')
			ORDER BY created_at, op_id`)
		.all({
			keys: JSON.stringify(recorded.map((row) => row.memory_key)),
			scope: DEFAULT_SYNC_SCOPE_ID,
			cleanup: ACCESS_CLEANUP_OP_TYPE,
			move: REASSIGN_SCOPE_OP_TYPE,
			device: writer.deviceId,
		}) as ReplicationOp[];
	const [allowed] = filterReplicationOpsForSyncWithStatus(db, entries, reader.deviceId, {
		localDeviceId: writer.deviceId,
		supportsReassignScope: true,
	});
	const turns = new Map(recorded.map((row, turn) => [row.op_id, turn]));
	for (const op of listed) turns.delete(op.op_id);
	// Those on a page that is being decided again stay first.
	const onPage = new Set(unsent?.map((op) => op.op_id));
	const rank = (op: ReplicationOp) => (onPage.has(op.op_id) ? -1 : (turns.get(op.op_id) as number));
	return allowed
		.filter((op) => turns.has(op.op_id) && !holdBack(db, op, reader.deviceId))
		.sort((a, b) => rank(a) - rank(b));
}

export interface NoticePageToApply {
	/** What `openExchangeStream` gave for the peer's "notices" stream. */
	reading: ExchangeReading;
	ops: readonly ReplicationOp[];
	/** The writer's position after the page. */
	position: string;
	localDeviceId: string;
	/** As for changes pulled from this peer. */
	options: ApplyReplicationOpsOptions;
	scanner?: SecretScanner;
}

export interface AppliedNotices {
	reading: ExchangeReading;
	applied: number;
	/** The list of waiting changes is full, so reading ahead has to stop here. */
	listFull: boolean;
	deletedMemoryIds: number[];
}

/**
 * Applies a page of notices and saves how far it got, in one transaction. A notice that has to wait
 * is noted, later ones still apply, and the position stays in front of it.
 */
export function applyNoticePage(db: Database, page: NoticePageToApply): AppliedNotices {
	const { peerDeviceId } = page.reading;
	// A longer page, or one with anything else in it, isn't from a writer of this list. Nothing of it
	// is applied, so the position can't pass a notice that was left out.
	if (page.ops.length > NOTICE_PAGE_LIMIT || !page.ops.every(isRemovalNotice))
		throw new Error("exchange_notice_page_invalid");
	return db
		.transaction(() => {
			const applied: Omit<AppliedNotices, "reading"> = {
				applied: 0,
				listFull: false,
				deletedMemoryIds: [],
			};
			for (const op of page.ops) {
				if (applyNotice(db, page, op, applied) === "full") break;
			}
			// A Space page that the peer built earlier could bring a removed copy back.
			if (page.ops.length > 0) refuseSpacePagesInFlight(db, peerDeviceId);
			const reading = saveExchangeProgress(db, page.reading, noticeProgress(db, page, applied));
			return { reading, ...applied };
		})
		.immediate();
}

function noticeProgress(
	db: Database,
	{ reading: { peerDeviceId }, position }: NoticePageToApply,
	{ listFull }: Pick<AppliedNotices, "listFull">,
) {
	if (listFull) return {};
	if (countExchangeWaiting(db, { peerDeviceId, stream: "notices" }) > 0)
		return { lookAhead: position };
	return { position, lookAhead: null };
}

function applyNotice(
	db: Database,
	page: NoticePageToApply,
	op: ReplicationOp,
	applied: Omit<AppliedNotices, "reading">,
): "next" | "full" {
	const waiting = {
		peerDeviceId: page.reading.peerDeviceId,
		stream: "notices",
		memoryKey: op.entity_id,
		opId: op.op_id,
		opType: op.op_type,
	} as const;
	// An applied notice stays applied, whatever copies exist now.
	if (loggedOpId(db, op).logged) return "next";
	// Nothing later for a memory is applied before the change of it that waits.
	if (hasExchangeWaiting(db, waiting)) return "next";
	const wait = (reason: string) => {
		applied.listFull = noteExchangeWaiting(db, { ...waiting, reason }) === "full";
		return applied.listFull ? "full" : "next";
	};
	const target = cleanupTarget(db, op, page.localDeviceId);
	if (target === TWO_COPIES) return wait(TWO_COPIES);
	let unapplied: UnappliedReason | null = null;
	const result = applyReplicationOps(db, [op], page.localDeviceId, page.scanner, {
		...page.options,
		cleanupCopyId: target,
		onUnapplied: (reason) => {
			unapplied = reason;
		},
	});
	if (result.errors.length > 0) return wait(APPLY_FAILED);
	// An old side of a move that was skipped as unclear waits as well.
	if (unapplied) return wait(unapplied);
	applied.applied += result.applied;
	applied.deletedMemoryIds.push(...result.vectorWork.deleteMemoryIds);
	return "next";
}

/**
 * The copy that a cleanup means when it names no placement that is stored here: the one copy without
 * a placement in the notice's Space. Undefined leaves the choice to the apply, which finds nothing
 * to remove, or the copy that the notice names.
 */
function cleanupTarget(
	db: Database,
	op: ReplicationOp,
	localDeviceId: string,
): number | typeof TWO_COPIES | undefined {
	if (op.op_type !== ACCESS_CLEANUP_OP_TYPE || !mayRemoveHere(db, op, localDeviceId))
		return undefined;
	const { cleanup_scope_id: scopeId, placement_id: placementId } = parseAccessCleanupPayload(op);
	if (!scopeId) return undefined;
	const importKey = op.entity_id;
	if (placementId && copyWithPlacementId(db, { importKey, scopeId, placementId }) !== null)
		return undefined;
	const unplaced = (
		db
			.prepare("SELECT id FROM memory_items WHERE import_key = ? AND scope_id = ?")
			.pluck()
			.all(importKey, scopeId) as number[]
	).filter((id) => storedPlacementId(db, id) === null);
	return unplaced.length > 1 ? TWO_COPIES : unplaced[0];
}

/** The apply's checks that don't depend on the copy. A notice that fails one removes nothing. */
function mayRemoveHere(db: Database, op: ReplicationOp, localDeviceId: string): boolean {
	if (!accessCleanupTargetsPeer(op, localDeviceId)) return false;
	const creator = verifiedMemoryCreator(db, op.entity_id);
	return !creator || creator === (op.clock_device_id || op.device_id);
}
