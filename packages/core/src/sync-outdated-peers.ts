import type { Database } from "./db.js";
import { tableExists } from "./db.js";
import { columnExists } from "./schema-lookups.js";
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

/*
 * A device that dials this one with an earlier protocol leaves no attempt here, and one that only
 * this side can't dial would never be named. So the listener notes it on the pairing, once the
 * device has signed the upgrade with its pinned key.
 */

/** The paired device has proven its key and speaks an earlier protocol. */
export function noteOlderPeerVersion(db: Database, peerDeviceId: string): void {
	db.prepare(`UPDATE sync_peers SET older_version_seen_at = ?
		WHERE peer_device_id = ? AND older_version_seen_at IS NULL`).run(
		new Date().toISOString(),
		peerDeviceId,
	);
}

/** The paired device and this one connected with the current protocol. */
export function noteCurrentPeerVersion(db: Database, peerDeviceId: string): void {
	if (!columnExists(db, "sync_peers", "older_version_seen_at")) return;
	db.prepare(`UPDATE sync_peers SET older_version_seen_at = NULL
		WHERE peer_device_id = ? AND older_version_seen_at IS NOT NULL`).run(peerDeviceId);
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
			`SELECT p.peer_device_id, p.name, ${LATEST_PEER_ATTEMPT_ERROR_SQL} AS error,
				${olderVersionSql(db)} AS seen
			FROM sync_peers AS p ORDER BY p.name, p.peer_device_id`,
		)
		.all() as Array<{
		peer_device_id: string;
		name: string | null;
		error: string | null;
		seen: string | null;
	}>;
	return rows
		.filter((row) => row.seen !== null || isOutdatedPeerError(row.error))
		.map((row) => ({
			peer_device_id: row.peer_device_id,
			label: (row.name?.trim() || row.peer_device_id).replace(
				/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,
				" ",
			),
		}));
}

/** A store that a read-only command opens may not have the column yet. */
const olderVersionSql = (db: Database): string =>
	columnExists(db, "sync_peers", "older_version_seen_at") ? "p.older_version_seen_at" : "NULL";

const dialedWithEarlierProtocol = (db: Database, peerDeviceId: string): boolean =>
	db
		.prepare(`SELECT ${olderVersionSql(db)} FROM sync_peers AS p WHERE p.peer_device_id = ?`)
		.pluck()
		.get(peerDeviceId) != null;

/**
 * The devices that dialed with an earlier protocol and haven't connected with the current one since.
 * A failed attempt of our own isn't among them: a newer exchange can already have overtaken it.
 */
export function olderVersionDialers(db: Database): Set<string> {
	if (!columnExists(db, "sync_peers", "older_version_seen_at")) return new Set();
	const ids = db
		.prepare("SELECT peer_device_id FROM sync_peers WHERE older_version_seen_at IS NOT NULL")
		.pluck()
		.all() as string[];
	return new Set(ids);
}

export function outdatedPeerMessage(label: string): string {
	return `${label} runs a version of codemem that can't sync with this one. Update codemem on it.`;
}

export type PeerUpdateAdvice = "needs_update" | "may_need_update";

/** How old a successful sync may be before the device's sync counts as stale. */
export function syncStaleAfterMs(syncIntervalS: number): number {
	return Math.max(10 * 60_000, syncIntervalS * 3_000);
}

export function mayNeedUpdateMessage(label: string): string {
	return `${label} hasn't connected directly over an encrypted connection yet, so it may need a newer codemem. Check that it's on and that both devices run the latest codemem.`;
}

/**
 * Whether a device's codemem version is why it doesn't sync. An outdated answer
 * says so. A device never reached directly over an encrypted connection only may
 * be old, and only while its sync is failing or stale: it can also be off or
 * unreachable. A recent success over the relay counts as syncing. An older one
 * doesn't, and no recorded failure reason tells a sleeping device from an old one.
 */
export function peerUpdateAdvice(
	db: Database,
	peerDeviceId: string,
	options: { staleAfterMs: number; now?: number },
): PeerUpdateAdvice | null {
	if (!tableExists(db, "sync_attempts")) return null;
	if (dialedWithEarlierProtocol(db, peerDeviceId)) return "needs_update";
	const latest = (where: string) =>
		db
			.prepare(
				`SELECT * FROM sync_attempts WHERE peer_device_id = ? ${where}
				ORDER BY started_at DESC, id DESC LIMIT 1`,
			)
			.get(peerDeviceId) as { error: string | null; finished_at: string | null } | undefined;
	const attempt = latest("");
	if (!attempt) return null;
	if (isOutdatedPeerError(attempt.error)) return "needs_update";
	if (readPeerTransportPolicy(db, peerDeviceId) !== "legacy_plaintext") return null;
	const success = latest("AND ok <> 0");
	const age = (options.now ?? Date.now()) - Date.parse(success?.finished_at ?? "");
	return age <= options.staleAfterMs ? null : "may_need_update";
}
