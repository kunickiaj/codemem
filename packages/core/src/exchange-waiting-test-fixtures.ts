import type { Database } from "./db.js";
import type { ExchangeStream } from "./exchange-positions.js";
import { EXCHANGE_WAITING_LIMIT } from "./exchange-waiting.js";

/**
 * Fills a peer's list of waiting changes with one insert. Noting them one by one counts the list
 * each time, which takes seconds up to the limit.
 */
export function fillExchangeWaiting(
	db: Database,
	{ peerDeviceId, stream }: { peerDeviceId: string; stream: ExchangeStream },
): void {
	db.prepare(`WITH RECURSIVE numbers(n) AS
			(SELECT 0 UNION ALL SELECT n + 1 FROM numbers WHERE n + 1 < ?)
		INSERT INTO exchange_waiting
			(peer_device_id, stream, memory_key, op_id, op_type, reason, tried_at)
		SELECT ?, ?, 'memory:waiting-' || n, 'op-' || n, 'upsert', 'apply_failed', ? FROM numbers`).run(
		EXCHANGE_WAITING_LIMIT,
		peerDeviceId,
		stream,
		new Date().toISOString(),
	);
}
