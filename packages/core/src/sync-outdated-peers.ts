import type { Database } from "./db.js";
import { tableExists } from "./db.js";
import { readPeerTransportPolicy } from "./sync-transport-policy.js";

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

export type PeerUpdateAdvice = "needs_update" | "may_need_update";

/** How old a successful sync may be before the device's sync counts as stale. */
export function syncStaleAfterMs(syncIntervalS: number): number {
	return Math.max(10 * 60_000, syncIntervalS * 3_000);
}

/** SQL condition for a relay handshake that broke after attempt `id`. */
function failedRelayHandshakeAfter(id: number): string {
	return `AND ok = 0 AND error LIKE '%relay_handshake_failed%' AND id > ${Math.trunc(id)}`;
}

export function mayNeedUpdateMessage(label: string): string {
	return `${label} hasn't connected directly over an encrypted connection yet, so it may need a newer codemem. Check that it's on and that both devices run the latest codemem.`;
}

/**
 * Whether a device's codemem version is why it doesn't sync. An outdated answer
 * says so. A device never reached directly over an encrypted connection only may
 * be old, and only while its sync is failing or stale: it can also be off or
 * unreachable. A device that last synced through the relay gets this advice only
 * once a relay handshake with it has failed since. One that is asleep doesn't
 * answer a handshake at all: the relay rejects the request, or it expires.
 */
export function peerUpdateAdvice(
	db: Database,
	peerDeviceId: string,
	options: { staleAfterMs: number; now?: number },
): PeerUpdateAdvice | null {
	if (!tableExists(db, "sync_attempts")) return null;
	const latest = (where: string) =>
		db
			.prepare(
				`SELECT * FROM sync_attempts WHERE peer_device_id = ? ${where}
				ORDER BY started_at DESC, id DESC LIMIT 1`,
			)
			.get(peerDeviceId) as
			| { id: number; error: string | null; finished_at: string | null; transport?: string | null }
			| undefined;
	const attempt = latest("");
	if (!attempt) return null;
	if (isOutdatedPeerError(attempt.error)) return "needs_update";
	if (readPeerTransportPolicy(db, peerDeviceId) !== "legacy_plaintext") return null;
	const success = latest("AND ok <> 0");
	const age = (options.now ?? Date.now()) - Date.parse(success?.finished_at ?? "");
	if (age <= options.staleAfterMs) return null;
	if (success?.transport === "relay" && !latest(failedRelayHandshakeAfter(success.id))) return null;
	return "may_need_update";
}
