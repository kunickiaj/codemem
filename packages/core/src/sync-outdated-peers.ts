import { deviceHasCoordinatorHistory } from "./coordinator-history.js";
import type { Database } from "./db.js";
import { tableExists } from "./db.js";
import { exchangeClosedTo } from "./exchange-peer-kind.js";
import { columnExists } from "./schema-lookups.js";
import { readPeerTransportPolicy } from "./sync-transport-policy.js";

/**
 * What a direct attempt records when the peer's listener speaks an earlier
 * encrypted protocol: it answers our upgrade with 400. A current listener
 * answers 400 only to a malformed request.
 */
const EARLIER_PEER_ANSWER = "noise_rejected: peer refused the encrypted connection (status 400)";

export function isOutdatedPeerError(error: unknown): boolean {
	return typeof error === "string" && error.includes(EARLIER_PEER_ANSWER);
}

/**
 * Whether attempt `a` of peer `p` found an earlier version and the two devices have connected with
 * the current protocol since, so it says nothing any more. Needs `p.current_version_seen_at`.
 */
export const OVERTAKEN_REFUSAL_SQL = `(COALESCE(a.started_at <= p.current_version_seen_at, 0)
	AND instr(COALESCE(a.error, ''), '${EARLIER_PEER_ANSWER}') > 0)`;

/*
 * A device that dials this one with an earlier protocol leaves no attempt here, and one that only
 * this side can't dial would never be named. So the listener notes it on the pairing, once the
 * device has signed the upgrade with its pinned key.
 */

/** A column of one peer's latest attempt, for a query over `sync_peers AS p`. */
function latestAttemptSql(column: string): string {
	return `(SELECT ${column} FROM sync_attempts AS a
	WHERE a.peer_device_id = p.peer_device_id ORDER BY a.started_at DESC, a.id DESC LIMIT 1)`;
}

/** The paired device has proven its key and speaks an earlier protocol. */
export function noteOlderPeerVersion(db: Database, peerDeviceId: string): void {
	db.prepare(`UPDATE sync_peers SET older_version_seen_at = ?
		WHERE peer_device_id = ? AND older_version_seen_at IS NULL`).run(
		new Date().toISOString(),
		peerDeviceId,
	);
}

/**
 * The paired device and this one connected with the current protocol. Writes only when something
 * still calls the device outdated: a note of its own, or this device's latest attempt.
 */
export function noteCurrentPeerVersion(db: Database, peerDeviceId: string): void {
	if (!columnExists(db, "sync_peers", "current_version_seen_at")) return;
	db.prepare(`UPDATE sync_peers AS p SET older_version_seen_at = NULL, current_version_seen_at = ?
		WHERE p.peer_device_id = ? AND (p.older_version_seen_at IS NOT NULL
			OR instr(COALESCE(${latestAttemptSql("a.error")}, ''), '${EARLIER_PEER_ANSWER}') > 0)`).run(
		new Date().toISOString(),
		peerDeviceId,
	);
}

/** SQL for the error of one peer's latest attempt, without a refusal that was overtaken. */
export const LATEST_PEER_ATTEMPT_ERROR_SQL = latestAttemptSql(
	`CASE WHEN ${OVERTAKEN_REFUSAL_SQL} THEN NULL ELSE a.error END`,
);

export interface OutdatedPeer {
	peer_device_id: string;
	/** The device's name, or its ID. Another device chose it, so control characters are removed. */
	label: string;
}

interface NamedPeer extends OutdatedPeer {
	error: string | null;
	outdated: boolean;
}

/** Each paired device with the error of its latest attempt. */
function peersWithLatestError(db: Database): NamedPeer[] {
	if (!tableExists(db, "sync_peers") || !tableExists(db, "sync_attempts")) return [];
	const rows = db
		.prepare(
			`SELECT p.peer_device_id, p.name, ${latestErrorSql(db)} AS error,
				${olderVersionSql(db)} AS seen
			FROM sync_peers AS p ORDER BY p.name, p.peer_device_id`,
		)
		.all() as Array<{
		peer_device_id: string;
		name: string | null;
		error: string | null;
		seen: string | null;
	}>;
	return rows.map((row) => ({
		peer_device_id: row.peer_device_id,
		label: (row.name?.trim() || row.peer_device_id).replace(
			/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,
			" ",
		),
		error: row.error,
		outdated: row.seen !== null || isOutdatedPeerError(row.error),
	}));
}

/** Paired devices whose latest attempt shows they need a newer codemem. */
export const outdatedPeers = (db: Database): OutdatedPeer[] =>
	peersWithLatestError(db)
		.filter(({ outdated }) => outdated)
		.map(({ peer_device_id, label }) => ({ peer_device_id, label }));

/**
 * Why two devices that reach each other exchange nothing: one has the exchange turned off, or one
 * holds the two to be a pair without a coordinator. The reasons on this side end in `_here`. Each
 * device learns this only from its own calls.
 */
export type PeerMismatch = "peer_off" | "other_pair_kind" | "off_here" | "other_pair_kind_here";

/** What a pass over the exchange that ended for this reason is recorded with. */
const PASS_ERRORS: ReadonlyMap<unknown, PeerMismatch> = new Map([
	["exchange_pass_peer_off", "peer_off"],
	["exchange_pass_other_pair_kind", "other_pair_kind"],
]);

/** A peer's refusal of today's changes or snapshots, inside the text that today's sync records. */
const TODAYS_SYNC_REFUSED =
	/(?:(?:peer (?:scoped )?ops (?:fetch|push)|channel pull) failed \(409: |snapshot fetch failed: )(exchange_required|other_pair_kind)(?![\w:])/;

/** The code with which the peer refused today's sync, if that is what the error says. */
export const todaysSyncRefusalCode = (error: unknown): string | null =>
	(typeof error === "string" && TODAYS_SYNC_REFUSED.exec(error)?.[1]) || null;

/** The mismatch that an attempt's error names. */
export function peerMismatch(
	db: Database,
	peerDeviceId: string,
	error: unknown,
): PeerMismatch | null {
	const ended = PASS_ERRORS.get(error);
	if (ended) return ended;
	const refusal = todaysSyncRefusalCode(error);
	if (!refusal) return null;
	// Two devices that both know no group agree, so nothing differs between them.
	if (refusal === "other_pair_kind")
		return deviceHasCoordinatorHistory(db, peerDeviceId) ? "other_pair_kind" : null;
	// The peer only says that it uses the exchange. Why this device doesn't is its own to know, and
	// once it does, the refusal is out of date.
	const closed = exchangeClosedTo(db, peerDeviceId);
	return closed && (closed === "off" ? "off_here" : "other_pair_kind_here");
}

export interface MismatchedPeer extends OutdatedPeer {
	reason: PeerMismatch;
	message: string;
}

/**
 * Paired devices whose latest attempt ended in a mismatch. An outdated device isn't among them,
 * because it has to be updated first. Display only: nothing that sends or applies may use this.
 */
export const mismatchedPeers = (db: Database): MismatchedPeer[] =>
	peersWithLatestError(db).flatMap(({ peer_device_id, label, error, outdated }) => {
		const reason = outdated ? null : peerMismatch(db, peer_device_id, error);
		if (!reason) return [];
		return [{ peer_device_id, label, reason, message: MISMATCH_MESSAGES[reason](label) }];
	});

const MISMATCH_MESSAGES: Record<PeerMismatch, (label: string) => string> = {
	peer_off: (label) =>
		`${label} has \`sync_exchange\` turned off and this device has it on, so nothing moves between them. Set \`sync_exchange\` to the same value on both.`,
	other_pair_kind: (label) =>
		`${label} doesn't know this device from a coordinator group, but this device knows it from one, so nothing moves between them. Check that both use the same coordinator URL and group.`,
	off_here: (label) =>
		`This device has \`sync_exchange\` turned off and ${label} has it on, so nothing moves between them. Set \`sync_exchange\` to the same value on both.`,
	other_pair_kind_here: (label) =>
		`This device doesn't know ${label} from a coordinator group, but ${label} knows this device from one, so nothing moves between them. Check that both use the same coordinator URL and group.`,
};

/** A store that a read-only command opens may not have the columns yet. */
const latestErrorSql = (db: Database): string =>
	columnExists(db, "sync_peers", "current_version_seen_at")
		? LATEST_PEER_ATTEMPT_ERROR_SQL
		: latestAttemptSql("a.error");

const olderVersionSql = (db: Database): string =>
	columnExists(db, "sync_peers", "older_version_seen_at") ? "p.older_version_seen_at" : "NULL";

const overtaken = (db: Database, peerDeviceId: string, startedAt: string): boolean =>
	columnExists(db, "sync_peers", "current_version_seen_at") &&
	db
		.prepare(`SELECT 1 FROM sync_peers WHERE peer_device_id = ? AND current_version_seen_at >= ?`)
		.get(peerDeviceId, startedAt) !== undefined;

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
			.get(peerDeviceId) as
			| { error: string | null; started_at: string; finished_at: string | null }
			| undefined;
	const attempt = latest("");
	if (!attempt) return null;
	if (isOutdatedPeerError(attempt.error) && !overtaken(db, peerDeviceId, attempt.started_at))
		return "needs_update";
	// The device answered, so its version isn't the reason.
	if (peerMismatch(db, peerDeviceId, attempt.error)) return null;
	if (readPeerTransportPolicy(db, peerDeviceId) !== "legacy_plaintext") return null;
	const success = latest("AND ok <> 0");
	const age = (options.now ?? Date.now()) - Date.parse(success?.finished_at ?? "");
	return age <= options.staleAfterMs ? null : "may_need_update";
}
