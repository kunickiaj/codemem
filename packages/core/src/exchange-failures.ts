import type { Database } from "./db.js";
import type { ExchangeStream } from "./exchange-positions.js";
import { sentOpId } from "./logged-op-id.js";
import type { ReplicationOp } from "./types.js";

/*
 * How often a change of a peer failed to apply here. A change that keeps failing is left out, so
 * that it doesn't hold up a Space until another version of codemem. The rows outlive returning to
 * the position, and hold no title or text. The count of a change that was left out stays until the
 * position is past it, so that reading it again doesn't start the count over.
 */

/** Per peer. When it is full, a change isn't counted, so its Space waits as without a count. */
export const EXCHANGE_FAILURES_LIMIT = 1_000;
export const LEFT_OUT_TRIES = 10;
export const LEFT_OUT_AFTER_MS = 24 * 60 * 60_000;
/** A failed change is tried again after this long, and only tries this far apart count. */
export const APPLY_RETRY_MS = 2 * 60_000;

export interface FailureStream {
	peerDeviceId: string;
	stream: ExchangeStream;
}

/** The same change counts once, under whichever of its IDs it is sent. */
function changeKey(db: Database, { peerDeviceId, stream }: FailureStream, op: ReplicationOp) {
	return {
		peerDeviceId,
		stream,
		opId: sentOpId(db, op),
		memoryKey: op.entity_id,
		opType: op.op_type,
		clockRev: Number.isSafeInteger(op.clock_rev) ? op.clock_rev : 0,
	};
}

const SAME_CHANGE_SQL = `peer_device_id = @peerDeviceId AND stream = @stream AND op_id = @opId
	AND memory_key = @memoryKey AND op_type = @opType AND clock_rev = @clockRev`;

interface Failure {
	tries: number;
	firstFailedAt: string;
	lastFailedAt: string;
}

function addFailure(db: Database, change: ReturnType<typeof changeKey>, at: string): void {
	const counted = db
		.prepare("SELECT COUNT(*) FROM exchange_failures WHERE peer_device_id = ?")
		.pluck()
		.get(change.peerDeviceId) as number;
	if (counted >= EXCHANGE_FAILURES_LIMIT) return;
	db.prepare(`INSERT INTO exchange_failures (peer_device_id, stream, op_id, memory_key, op_type,
			clock_rev, tries, first_failed_at, last_failed_at)
		VALUES (@peerDeviceId, @stream, @opId, @memoryKey, @opType, @clockRev, 1, @at, @at)`).run({
		...change,
		at,
	});
}

/** A count that reached this was stored with the try that left its change out. */
const isLeftOut = ({ tries, firstFailedAt, lastFailedAt }: Failure): boolean =>
	tries >= LEFT_OUT_TRIES &&
	Date.parse(lastFailedAt) - Date.parse(firstFailedAt) >= LEFT_OUT_AFTER_MS;

/**
 * Counts that a change failed by itself. True when it failed often enough, over long enough, to be
 * left out, and from then on whenever it fails again.
 */
export function countExchangeFailure(
	db: Database,
	of: FailureStream,
	op: ReplicationOp,
	now: number,
): boolean {
	const change = changeKey(db, of, op);
	const at = new Date(now).toISOString();
	const failure = db
		.prepare(`SELECT tries, first_failed_at AS firstFailedAt, last_failed_at AS lastFailedAt
			FROM exchange_failures WHERE ${SAME_CHANGE_SQL}`)
		.get(change) as Failure | undefined;
	if (!failure) {
		addFailure(db, change, at);
		return false;
	}
	if (isLeftOut(failure)) return true;
	const sinceLast = now - Date.parse(failure.lastFailedAt);
	// A clock that was set back shows nothing about how long the change has failed.
	if (sinceLast < 0) {
		db.prepare(`UPDATE exchange_failures SET first_failed_at = @at, last_failed_at = @at
			WHERE ${SAME_CHANGE_SQL}`).run({ ...change, at });
		return false;
	}
	if (sinceLast < APPLY_RETRY_MS) return false;
	const tries = failure.tries + 1;
	db.prepare(`UPDATE exchange_failures SET tries = @tries, last_failed_at = @at
		WHERE ${SAME_CHANGE_SQL}`).run({ ...change, tries, at });
	return isLeftOut({ ...failure, tries, lastFailedAt: at });
}

/** The position is past these changes, so none of them is read again. */
export function forgetPassedFailures(
	db: Database,
	of: FailureStream,
	passed: readonly ReplicationOp[],
): void {
	const any = db
		.prepare("SELECT 1 FROM exchange_failures WHERE peer_device_id = ? AND stream = ?")
		.get(of.peerDeviceId, of.stream);
	if (!any) return;
	const forget = db.prepare(`DELETE FROM exchange_failures WHERE ${SAME_CHANGE_SQL}`);
	for (const op of passed) forget.run(changeKey(db, of, op));
}

/** Ends the count of a change that is stored or decided, and of older versions of its memory. */
export function settleExchangeFailures(db: Database, of: FailureStream, op: ReplicationOp): void {
	const change = changeKey(db, of, op);
	db.prepare(`DELETE FROM exchange_failures WHERE peer_device_id = @peerDeviceId
		AND stream = @stream AND memory_key = @memoryKey
		AND (clock_rev < @clockRev OR (op_id = @opId AND op_type = @opType))`).run(change);
}

/**
 * For streams that start over or that this device lost access to: one peer's, one stream's of every
 * peer, one of both, or all. Returning to the position keeps the counts.
 */
export function clearExchangeFailures(
	db: Database,
	{
		peerDeviceId = null,
		stream = null,
	}: { peerDeviceId?: string | null; stream?: ExchangeStream | null },
): void {
	db.prepare(`DELETE FROM exchange_failures
		WHERE peer_device_id = COALESCE(?, peer_device_id) AND stream = COALESCE(?, stream)`).run(
		peerDeviceId,
		stream,
	);
}
