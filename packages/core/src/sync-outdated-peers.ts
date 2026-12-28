import type { Database } from "./db.js";
import { tableExists } from "./db.js";

/**
 * What a direct attempt records when the peer's listener speaks an earlier
 * encrypted protocol: it answers our upgrade with 400. A current listener
 * answers 400 only to a malformed request.
 */
const EARLIER_PEER_ANSWER = /noise_rejected: peer refused the encrypted connection \(status 400\)/;

export function isOutdatedPeerError(error: unknown): boolean {
	return typeof error === "string" && EARLIER_PEER_ANSWER.test(error);
}

/** SQL for the error of one peer's latest attempt, for a query over `sync_peers AS p`. */
export const LATEST_PEER_ATTEMPT_ERROR_SQL = `(SELECT a.error FROM sync_attempts AS a
	WHERE a.peer_device_id = p.peer_device_id ORDER BY a.started_at DESC, a.id DESC LIMIT 1)`;

export interface OutdatedPeer {
	peer_device_id: string;
	/** The device's name, or its ID. Another device chose it, so control characters are removed. */
	label: string;
}

/** Paired devices whose latest attempt shows they need a newer codemem. */
export function outdatedPeers(db: Database): OutdatedPeer[] {
	if (!tableExists(db, "sync_peers") || !tableExists(db, "sync_attempts")) return [];
	const rows = db
		.prepare(
			`SELECT p.peer_device_id, p.name, ${LATEST_PEER_ATTEMPT_ERROR_SQL} AS error
			FROM sync_peers AS p ORDER BY p.name, p.peer_device_id`,
		)
		.all() as Array<{ peer_device_id: string; name: string | null; error: string | null }>;
	return rows
		.filter((row) => isOutdatedPeerError(row.error))
		.map((row) => ({
			peer_device_id: row.peer_device_id,
			label: (row.name?.trim() || row.peer_device_id).replace(
				/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,
				" ",
			),
		}));
}

export function outdatedPeerMessage(label: string): string {
	return `${label} runs a version of codemem that can't sync with this one. Update codemem on it.`;
}
