import type { Database } from "./db.js";
import type { ExchangeStream } from "./exchange-positions.js";

/*
 * Changes of a peer that can't be applied yet, at most one per memory and stream, and the notices
 * that this device holds back. Status and the next try read them. Nothing uses them as a
 * permission.
 */

/** Per peer, over its Spaces and notices together. */
export const EXCHANGE_WAITING_LIMIT = 10_000;

export interface WaitingChange {
	peerDeviceId: string;
	stream: ExchangeStream;
	memoryKey: string;
	opId: string;
	opType: string;
	reason: string;
}

type WaitingKey = Pick<WaitingChange, "peerDeviceId" | "stream" | "memoryKey">;

/** The change that a memory of this stream waits for, if it waits. */
export function readExchangeWaiting(
	db: Database,
	{ peerDeviceId, stream, memoryKey }: WaitingKey,
): { opId: string; reason: string; triedAt: string } | undefined {
	return db
		.prepare(`SELECT op_id AS opId, reason, tried_at AS triedAt FROM exchange_waiting
			WHERE peer_device_id = ? AND stream = ? AND memory_key = ?`)
		.get(peerDeviceId, stream, memoryKey) as
		| { opId: string; reason: string; triedAt: string }
		| undefined;
}

export const hasExchangeWaiting = (db: Database, key: WaitingKey): boolean =>
	readExchangeWaiting(db, key) !== undefined;

/** The streams in which a change of this memory waits until a person picks a copy. */
export function waitingForCopyChoice(
	db: Database,
	memoryKey: string,
): Array<{ peerDeviceId: string; stream: ExchangeStream }> {
	return db
		.prepare(`SELECT peer_device_id AS peerDeviceId, stream FROM exchange_waiting
			WHERE memory_key = ? AND reason IN ('two_copies', 'several_copies')
			ORDER BY peer_device_id, stream`)
		.all(memoryKey) as Array<{ peerDeviceId: string; stream: ExchangeStream }>;
}

/** The waiting change is stored or decided now, so the memory no longer waits. */
export function settleExchangeWaiting(
	db: Database,
	{ peerDeviceId, stream, memoryKey }: WaitingKey,
): void {
	db.prepare(`DELETE FROM exchange_waiting
		WHERE peer_device_id = ? AND stream = ? AND memory_key = ?`).run(
		peerDeviceId,
		stream,
		memoryKey,
	);
}

export function countExchangeWaiting(
	db: Database,
	{ peerDeviceId, stream = null }: { peerDeviceId: string; stream?: ExchangeStream | null },
): number {
	return db
		.prepare(`SELECT COUNT(*) FROM exchange_waiting
			WHERE peer_device_id = ? AND stream = COALESCE(?, stream)`)
		.pluck()
		.get(peerDeviceId, stream) as number;
}

/**
 * Notes a memory's first waiting change. "full" means that it couldn't be noted: reading ahead must
 * not go past it, because a later removal of the same memory could then come first.
 */
export function noteExchangeWaiting(db: Database, change: WaitingChange): "noted" | "full" {
	if (
		!hasExchangeWaiting(db, change) &&
		countExchangeWaiting(db, { peerDeviceId: change.peerDeviceId }) >= EXCHANGE_WAITING_LIMIT
	)
		return "full";
	db.prepare(`INSERT INTO exchange_waiting
			(peer_device_id, stream, memory_key, op_id, op_type, reason, tried_at)
		VALUES (@peerDeviceId, @stream, @memoryKey, @opId, @opType, @reason, @triedAt)
		ON CONFLICT DO UPDATE SET tried_at = @triedAt, reason = @reason`).run({
		...change,
		triedAt: new Date().toISOString(),
	});
	return "noted";
}

/**
 * For streams that are read again: one peer's, one stream's of every peer, or one of both. What
 * waited is noted anew if it still has to wait.
 */
export function clearExchangeWaiting(
	db: Database,
	{
		peerDeviceId = null,
		stream = null,
	}: { peerDeviceId?: string | null; stream?: ExchangeStream | null },
): void {
	db.prepare(`DELETE FROM exchange_waiting
		WHERE peer_device_id = COALESCE(?, peer_device_id) AND stream = COALESCE(?, stream)`).run(
		peerDeviceId,
		stream,
	);
}

/** For a pairing that is deleted. */
export function deleteExchangeWaiting(db: Database, peerDeviceId: string): void {
	db.prepare("DELETE FROM exchange_waiting WHERE peer_device_id = ?").run(peerDeviceId);
	db.prepare("DELETE FROM withheld_notices WHERE peer_device_id = ?").run(peerDeviceId);
}
