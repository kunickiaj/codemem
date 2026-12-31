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
import { copyWithPlacementId, storedPlacementId } from "./memory-placement.js";
import type { SecretScanner } from "./secret-scanner.js";
import {
	ACCESS_CLEANUP_OP_TYPE,
	type ApplyReplicationOpsOptions,
	applyReplicationOps,
	DEFAULT_SYNC_SCOPE_ID,
	filterReplicationOpsForSyncWithStatus,
	outboundOldSideMove,
	parseAccessCleanupPayload,
	parseReassignScopePayload,
	REASSIGN_SCOPE_OP_TYPE,
} from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";

/*
 * The list of cleanup notices that one device sends a peer, apart from the logs of the Spaces. It is
 * read from the Local-only log, where the notices are filed. It holds removals only: access
 * cleanups, and the old side of a move out of Local only. What may go out is decided and applied by
 * the same code as today. Nothing outside tests calls this yet.
 */

/** The most notices on a page, and the most log entries that one request looks through. */
export const NOTICE_PAGE_LIMIT = 500;
export const NOTICE_SCAN_LIMIT = 20_000;

const TWO_COPIES = "two_copies";
const APPLY_FAILED = "apply_failed";

export interface NoticeRequest {
	writer: PositionBinding["writer"];
	reader: PositionBinding["reader"];
	/** The position that the reader saved, or null for the start of the list. */
	position: string | null;
	/** The filter that decides now what this reader gets. */
	filterHash: string;
	limit?: number;
	scanLimit?: number;
}

export type NoticePage =
	| Exclude<PositionAnswer, { answer: "good" }>
	| { answer: "page"; ops: ReplicationOp[]; position: string; more: boolean };

/**
 * The next notices for a peer, decided from what is stored now. Nothing is recorded as delivered: the
 * peer has a notice once it sends back the position after it. A page that waits before it is sent has
 * to go through `noticesAsSentNow`.
 */
export function nextNoticePage(db: Database, request: NoticeRequest): NoticePage {
	const { writer, reader, filterHash } = request;
	const { limit = NOTICE_PAGE_LIMIT, scanLimit = NOTICE_SCAN_LIMIT } = request;
	const pair = { writer, reader };
	return db
		.transaction((): NoticePage => {
			let after = readPrunedThrough(db, DEFAULT_SYNC_SCOPE_ID);
			if (request.position !== null) {
				const checked = checkNoticePosition(db, { ...pair, filterHash }, request.position);
				if (checked.answer !== "good") return checked;
				after = checked.place;
			}
			const scanned = scanLocalOnlyLog(db, writer.deviceId, after, { limit, scanLimit });
			const [allowed] = filterReplicationOpsForSyncWithStatus(db, scanned.ops, reader.deviceId, {
				localDeviceId: writer.deviceId,
				supportsReassignScope: true,
			});
			const binding = { ...pair, purpose: "position", stream: "notices" } as const;
			return {
				answer: "page",
				ops: allowed.filter((op) => !holdBack(db, op, reader.deviceId)),
				position: sealPosition(db, binding, { place: scanned.place, filterHash }),
				more: scanned.more,
			};
		})
		.immediate();
}

/**
 * The notices of a page as they may go to the peer now. The old side of a move goes only to a peer
 * that is shown to be in the new Space at this moment. Every other peer gets the cleanup notice,
 * also one that was in the Space when the page was built.
 */
export function noticesAsSentNow(
	db: Database,
	peerDeviceId: string,
	ops: readonly ReplicationOp[],
): ReplicationOp[] {
	return db
		.transaction(() =>
			ops
				.map((op) => asSentNow(db, op, peerDeviceId))
				.filter((op) => !holdBack(db, op, peerDeviceId)),
		)
		.immediate();
}

function asSentNow(db: Database, op: ReplicationOp, peerDeviceId: string): ReplicationOp {
	if (op.op_type !== REASSIGN_SCOPE_OP_TYPE) return op;
	return outboundOldSideMove(db, op, peerDeviceId, { applyScopeFilter: true });
}

const cursorOf = (entry: { created_at: string; op_id: string }) =>
	`${entry.created_at}|${entry.op_id}`;

/**
 * The next cleanups and moves of this device in the Local-only log after `after`, and the place up
 * to which it looked. Both reads go in the order of the log's index, so a request looks through no
 * more than `scanLimit` entries. Notices are always filed under the scope's name.
 */
function scanLocalOnlyLog(
	db: Database,
	deviceId: string,
	after: string,
	{ limit, scanLimit }: { limit: number; scanLimit: number },
): { ops: ReplicationOp[]; place: string; more: boolean } {
	const separator = after.indexOf("|");
	const from = `FROM replication_ops WHERE scope_id = ? AND (created_at, op_id) > (?, ?)`;
	const start = [
		DEFAULT_SYNC_SCOPE_ID,
		separator < 0 ? "" : after.slice(0, separator),
		separator < 0 ? "" : after.slice(separator + 1),
	];
	const lastInReach = (db
		.prepare(`SELECT created_at, op_id ${from} ORDER BY created_at, op_id LIMIT 1 OFFSET ?`)
		.get(...start, scanLimit - 1) ??
		db
			.prepare(`SELECT created_at, op_id ${from} ORDER BY created_at DESC, op_id DESC LIMIT 1`)
			.get(...start)) as { created_at: string; op_id: string } | undefined;
	if (!lastInReach) return { ops: [], place: after, more: false };
	const found = db
		.prepare(`SELECT op_id, entity_type, entity_id, op_type, payload_json, clock_rev,
				clock_updated_at, clock_device_id, device_id, created_at, scope_id
			${from} AND (created_at, op_id) <= (?, ?) AND op_type IN (?, ?)
				AND ((device_id = ? AND clock_device_id = ?) OR device_id = 'local')
			ORDER BY created_at, op_id LIMIT ?`)
		.all(
			...start,
			lastInReach.created_at,
			lastInReach.op_id,
			ACCESS_CLEANUP_OP_TYPE,
			REASSIGN_SCOPE_OP_TYPE,
			deviceId,
			deviceId,
			limit + 1,
		) as ReplicationOp[];
	const ops = found.slice(0, limit);
	const last = ops.at(-1);
	if (found.length > limit && last) return { ops, place: cursorOf(last), more: true };
	const beyond = db
		.prepare(`SELECT 1 ${from} LIMIT 1`)
		.get(DEFAULT_SYNC_SCOPE_ID, lastInReach.created_at, lastInReach.op_id);
	return { ops, place: cursorOf(lastInReach), more: beyond !== undefined };
}

/** Whether a change only removes. A reader takes nothing else from this list. */
function isRemovalNotice(op: ReplicationOp): boolean {
	if (op.entity_type !== "memory_item") return false;
	if (op.op_type === ACCESS_CLEANUP_OP_TYPE) return true;
	if (op.op_type !== REASSIGN_SCOPE_OP_TYPE) return false;
	try {
		const move = parseReassignScopePayload(op);
		return move.side === "old" && move.old_scope_id === DEFAULT_SYNC_SCOPE_ID;
	} catch {
		return false;
	}
}

/**
 * A notice without a placement could delete the copy that this device shares in that Space again.
 * It is noted and not sent.
 */
function holdBack(db: Database, op: ReplicationOp, peerDeviceId: string): boolean {
	if (op.op_type !== ACCESS_CLEANUP_OP_TYPE) return false;
	const { cleanup_scope_id: scopeId, placement_id: placementId } = parseAccessCleanupPayload(op);
	if (!scopeId || placementId) return false;
	const sharedAgain = db
		.prepare(`SELECT 1 FROM memory_items
			WHERE import_key = ? AND scope_id = ? AND active = 1 AND deleted_at IS NULL
				AND (visibility = 'shared' OR scope_id LIKE 'personal:%')`)
		.get(op.entity_id, scopeId);
	if (!sharedAgain) return false;
	db.prepare(`INSERT OR IGNORE INTO withheld_notices
			(peer_device_id, op_id, memory_key, scope_id, withheld_at)
		VALUES (?, ?, ?, ?, ?)`).run(
		peerDeviceId,
		op.op_id,
		op.entity_id,
		scopeId,
		new Date().toISOString(),
	);
	return true;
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
	return db
		.transaction(() => {
			const applied: Omit<AppliedNotices, "reading"> = {
				applied: 0,
				listFull: false,
				deletedMemoryIds: [],
			};
			for (const op of page.ops.filter(isRemovalNotice)) {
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
	// Nothing later for a memory is applied before the change of it that waits.
	if (hasExchangeWaiting(db, waiting)) return "next";
	const wait = (reason: string) => {
		applied.listFull = noteExchangeWaiting(db, { ...waiting, reason }) === "full";
		return applied.listFull ? "full" : "next";
	};
	const target = cleanupTarget(db, op);
	if (target === TWO_COPIES) return wait(TWO_COPIES);
	const result = applyReplicationOps(db, [op], page.localDeviceId, page.scanner, {
		...page.options,
		cleanupCopyId: target,
	});
	if (result.errors.length > 0) return wait(APPLY_FAILED);
	applied.applied += result.applied;
	applied.deletedMemoryIds.push(...result.vectorWork.deleteMemoryIds);
	return "next";
}

/**
 * The copy that a cleanup means when it names no placement that is stored here: the one copy without
 * a placement in the notice's Space. Undefined leaves the choice to the apply, which finds nothing
 * to remove, or the copy that the notice names.
 */
function cleanupTarget(db: Database, op: ReplicationOp): number | typeof TWO_COPIES | undefined {
	if (op.op_type !== ACCESS_CLEANUP_OP_TYPE) return undefined;
	// An applied notice stays applied, whatever copies exist now.
	if (db.prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(op.op_id)) return undefined;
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
