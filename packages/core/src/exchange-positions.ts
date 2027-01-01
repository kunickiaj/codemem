import type { Database } from "./db.js";
import { type DeviceAnswers, sameDeviceAnswers } from "./device-answers.js";
import { clearExchangeFailures } from "./exchange-failures.js";
import { EXCHANGE_POSITIONS_COUNT_SQL } from "./exchange-log.js";
import { addExchangeTriggers } from "./exchange-schema.js";
import { clearExchangeWaiting, deleteExchangeWaiting } from "./exchange-waiting.js";
import { pairingStillExists } from "./pairing-instance.js";
import { RETURNED_PROJECTS_SQL } from "./project-space-returns.js";
import { tableExists } from "./schema-lookups.js";

/*
 * How far this device has read each peer's log. A position is a sealed value that only the peer can
 * open (exchange-sealed-position.ts). It is saved in the transaction that stores what was read.
 */

/** One list of changes that a peer sends: those of a Space, or its cleanup notices. */
export type ExchangeStream = "notices" | `space:${string}`;

export const spaceStream = (scopeId: string): ExchangeStream => `space:${scopeId}`;

/** Where reading goes on. Null means from the start. */
export interface ExchangeProgress {
	position: string | null;
	/** Pages of a snapshot: the peer's own memories, and those it passes on from other devices. */
	snapshotPage: string | null;
	snapshotOthersPage: string | null;
	/** How far removals were read ahead while the position waits. */
	lookAhead: string | null;
}

const COLUMNS: Record<keyof ExchangeProgress, string> = {
	position: "position",
	snapshotPage: "snapshot_page",
	snapshotOthersPage: "snapshot_others_page",
	lookAhead: "look_ahead",
};
const NOTHING_READ_SQL = Object.values(COLUMNS)
	.map((column) => `${column} = NULL`)
	.join(", ");
/** Forgets the progress, and refuses every page that was asked for before. */
const FORGET_SQL = `${NOTHING_READ_SQL}, attempt = attempt + 1, continues_older = 0, go_back = 0,
	start_kind = NULL`;

/** What a pass with one peer keeps about one stream from its start. */
export interface ExchangeReading {
	peerDeviceId: string;
	stream: ExchangeStream;
	pairingInstanceId: string;
	/** The answers about devices when the pass began (device-answers.ts). */
	deviceAnswers: DeviceAnswers;
	attempt: number;
	/** How many pages were saved when this one was asked for. */
	savedPages: number;
}

export interface OpenedExchangeStream extends ExchangeProgress {
	attempt: number;
	savedPages: number;
	/** Where an earlier release stopped, for the first contact only. The peer may refuse it. */
	olderCursor: string | null;
}

/** The exchange may not use or save a position now. Nothing was changed. */
export class ExchangePositionRefusedError extends Error {
	constructor() {
		super("exchange_position_refused");
		this.name = "ExchangePositionRefusedError";
	}
}

/**
 * Where reading a stream goes on. It starts over when the pairing is another one, the peer has
 * another log, or this device's own filter for the peer has changed. Every stream has its row before
 * anything is asked for, so forgetting positions also refuses the first page. The first contact
 * doesn't go on from an earlier release's position in a Space that a Project came back to.
 */
export function openExchangeStream(
	db: Database,
	stream: Pick<ExchangeReading, "peerDeviceId" | "stream" | "pairingInstanceId">,
	current: { writerLogId: string; acceptFilterHash: string },
): OpenedExchangeStream {
	const pairing = pairingStillExists(stream.peerDeviceId, stream.pairingInstanceId);
	const values = { ...stream, ...current };
	return db
		.transaction(() => {
			if (
				!db
					.prepare(`SELECT ${pairing.sql} AND ${EXCHANGE_POSITIONS_COUNT_SQL}`)
					.pluck()
					.get(...pairing.params)
			)
				throw new ExchangePositionRefusedError();
			const { changes } = db
				.prepare(`INSERT INTO exchange_positions (peer_device_id, stream, pairing_instance_id,
					writer_log_id, accept_filter_hash, continues_older)
				SELECT @peerDeviceId, @stream, @pairingInstanceId, @writerLogId, @acceptFilterHash,
					older_positions_count AND NOT EXISTS (SELECT 1 FROM (${RETURNED_PROJECTS_SQL})
						WHERE 'space:' || scope_id = @stream) FROM exchange_log WHERE true
				ON CONFLICT DO UPDATE SET ${FORGET_SQL}, pairing_instance_id = @pairingInstanceId,
					writer_log_id = @writerLogId, accept_filter_hash = @acceptFilterHash
				WHERE pairing_instance_id <> @pairingInstanceId OR writer_log_id <> @writerLogId
					OR accept_filter_hash <> @acceptFilterHash`)
				.run(values);
			if (changes) {
				clearExchangeWaiting(db, stream);
				clearExchangeFailures(db, stream);
			}
			return db
				.prepare(`SELECT attempt, saved_pages AS savedPages, position, snapshot_page AS snapshotPage,
						snapshot_others_page AS snapshotOthersPage, look_ahead AS lookAhead,
						CASE continues_older WHEN 1 THEN (SELECT last_applied_cursor
							FROM replication_cursors_v2 AS older
							WHERE older.peer_device_id = @peerDeviceId
								AND 'space:' || older.scope_id = @stream) END AS olderCursor
					FROM exchange_positions WHERE peer_device_id = @peerDeviceId AND stream = @stream`)
				.get({ peerDeviceId: stream.peerDeviceId, stream: stream.stream }) as OpenedExchangeStream;
		})
		.immediate();
}

/**
 * How far this device has read a stream of the peer's, for the peer to build its next page from.
 * It only reads. There is no position while this device has to start over. A stream that was never
 * opened gets the attempt number that it will start with.
 */
export function readPositionForPeer(
	db: Database,
	of: Pick<ExchangeReading, "peerDeviceId" | "stream" | "pairingInstanceId">,
): { position: string | null; lookAhead: string | null; attempt: number } {
	const saved = db
		.prepare(`SELECT CASE WHEN ${EXCHANGE_POSITIONS_COUNT_SQL} THEN position END AS position,
				CASE WHEN ${EXCHANGE_POSITIONS_COUNT_SQL} THEN look_ahead END AS lookAhead,
				attempt FROM exchange_positions
			WHERE peer_device_id = @peerDeviceId AND stream = @stream
				AND pairing_instance_id = @pairingInstanceId`)
		.get(of) as { position: string | null; lookAhead: string | null; attempt: number } | undefined;
	return saved ?? { position: null, lookAhead: null, attempt: 1 };
}

/**
 * Where an earlier release stopped in a stream that has no position yet, for the peer to build its
 * first page from. It only reads.
 */
export function readOlderPositionForPeer(
	db: Database,
	of: Pick<ExchangeReading, "peerDeviceId" | "stream" | "pairingInstanceId">,
): string | null {
	const cursor = db
		.prepare(`SELECT last_applied_cursor FROM replication_cursors_v2 AS older
			WHERE older.peer_device_id = @peerDeviceId AND 'space:' || older.scope_id = @stream
				AND ${EXCHANGE_POSITIONS_COUNT_SQL}
				AND CASE WHEN EXISTS (SELECT 1 FROM exchange_positions
						WHERE peer_device_id = @peerDeviceId AND stream = @stream)
					THEN EXISTS (SELECT 1 FROM exchange_positions
						WHERE peer_device_id = @peerDeviceId AND stream = @stream AND position IS NULL
							AND pairing_instance_id = @pairingInstanceId AND continues_older = 1)
					ELSE EXISTS (SELECT 1 FROM exchange_log WHERE older_positions_count = 1) END`)
		.pluck()
		.get(of) as string | null | undefined;
	return cursor ?? null;
}

/** The attempt number of every Space of the peer's that this device has read. */
export function readSpaceAttempts(
	db: Database,
	of: Pick<ExchangeReading, "peerDeviceId" | "pairingInstanceId">,
): { space: string; attempt: number }[] {
	return db
		.prepare(`SELECT substr(stream, 7) AS space, attempt FROM exchange_positions
			WHERE peer_device_id = @peerDeviceId AND pairing_instance_id = @pairingInstanceId
				AND stream LIKE 'space:%'
			ORDER BY stream`)
		.all(of) as { space: string; attempt: number }[];
}

/**
 * Saves how far a page got. `to` is only what the page changes: nothing when its first change waits.
 * Call it in the transaction that stores the page's changes. It throws when they may not be stored,
 * because the pairing or an answer about a device changed, the positions were forgotten, another page
 * was saved since this one was asked for, or an earlier codemem wrote. Returns what the next page
 * needs.
 */
export function saveExchangeProgress(
	db: Database,
	reading: ExchangeReading,
	to: Partial<ExchangeProgress>,
): ExchangeReading {
	if (!db.inTransaction) throw new Error("exchange_position_transaction_required");
	const keys = (Object.keys(COLUMNS) as Array<keyof ExchangeProgress>).filter(
		(key) => to[key] !== undefined,
	);
	const pairing = pairingStillExists(reading.peerDeviceId, reading.pairingInstanceId);
	const answers = sameDeviceAnswers(reading.deviceAnswers);
	const changed = keys.map((key) => `, ${COLUMNS[key]} = ?`).join("");
	// Reading ahead doesn't replace the position that the first contact goes on from.
	const startsHere = keys.some((key) => key !== "lookAhead") ? ", continues_older = 0" : "";
	const { changes } = db
		.prepare(`UPDATE exchange_positions SET saved_pages = saved_pages + 1${changed}${startsHere}
			WHERE peer_device_id = ? AND stream = ? AND attempt = ? AND saved_pages = ?
				AND ${pairing.sql} AND ${answers.sql} AND ${EXCHANGE_POSITIONS_COUNT_SQL}`)
		.run(
			...keys.map((key) => to[key]),
			reading.peerDeviceId,
			reading.stream,
			reading.attempt,
			reading.savedPages,
			...pairing.params,
			...answers.params,
		);
	if (changes !== 1) throw new ExchangePositionRefusedError();
	return { ...reading, savedPages: reading.savedPages + 1 };
}

/** The kinds of a start over that only brings back what was left out (exchange-skipped.ts). */
const READ_AGAIN = "read_again";
/** The rows from other devices are still those that a normal start over was to bring. */
const READ_AGAIN_OWN_ROWS = "read_again_own_rows";
type ReadAgainKind = typeof READ_AGAIN | typeof READ_AGAIN_OWN_ROWS;

/** Call before the positions are forgotten: what is pending of a normal start over stays normal. */
export const readAgainKind = (
	db: Database,
	{ peerDeviceId, stream }: Pick<ExchangeReading, "peerDeviceId" | "stream">,
): ReadAgainKind =>
	db
		.prepare(`SELECT 1 FROM exchange_positions WHERE peer_device_id = ? AND stream = ?
			AND snapshot_others_page IS NOT NULL AND start_kind IS NOT ?`)
		.get(peerDeviceId, stream, READ_AGAIN) === undefined
		? READ_AGAIN
		: READ_AGAIN_OWN_ROWS;

/** Forgetting the positions ends it, so any other reason to start over makes it a normal one. */
export function markReadAgain(
	db: Database,
	{ peerDeviceId, stream }: Pick<ExchangeReading, "peerDeviceId" | "stream">,
	kind: ReadAgainKind = READ_AGAIN,
): void {
	db.prepare(`UPDATE exchange_positions SET start_kind = ?
		WHERE peer_device_id = ? AND stream = ?`).run(kind, peerDeviceId, stream);
}

/** Whether these rows, the peer's own or those of `others`, are read for what was left out. */
export const isReadAgain = (
	db: Database,
	{ peerDeviceId, stream }: Pick<ExchangeReading, "peerDeviceId" | "stream">,
	{ others }: { others: boolean },
): boolean =>
	db
		.prepare(`SELECT 1 FROM exchange_positions
			WHERE peer_device_id = ? AND stream = ? AND start_kind IN (?, ?)`)
		.get(peerDeviceId, stream, READ_AGAIN, others ? READ_AGAIN : READ_AGAIN_OWN_ROWS) !== undefined;

/**
 * Whether the exchange has this Space from the peer: the peer's stored memories are in, and this
 * device reads its log.
 */
export function exchangeHasRead(db: Database, peerDeviceId: string, scopeId: string): boolean {
	if (!tableExists(db, "exchange_positions")) return false;
	const read = db.prepare(`SELECT 1 FROM exchange_positions
		WHERE peer_device_id = ? AND stream = ? AND position IS NOT NULL`);
	return read.get(peerDeviceId, spaceStream(scopeId)) !== undefined;
}

/** Lets the next pass read these streams from the start: one peer's, one Space's, or one of both. */
export function forgetExchangePositions(
	db: Database,
	of: { peerDeviceId: string; stream?: ExchangeStream } | { stream: ExchangeStream },
): void {
	const { peerDeviceId = null, stream = null } = { peerDeviceId: null, stream: null, ...of };
	if (!tableExists(db, "exchange_positions")) return;
	db.transaction(() => {
		db.prepare(`UPDATE exchange_positions SET ${FORGET_SQL}
			WHERE peer_device_id = COALESCE(?, peer_device_id) AND stream = COALESCE(?, stream)`).run(
			peerDeviceId,
			stream,
		);
		clearExchangeWaiting(db, { peerDeviceId, stream });
		clearExchangeFailures(db, { peerDeviceId, stream });
	})();
}

/**
 * Lets this device's next start there happen right away, for what a person asked for. Waits after
 * earlier starts hold back only what codemem reads again on its own. The peer's limit still counts.
 */
export function forgetReaderStarts(
	db: Database,
	{ peerDeviceId, stream }: { peerDeviceId: string; stream?: ExchangeStream },
): void {
	if (!tableExists(db, "exchange_starts")) return;
	db.prepare(`DELETE FROM exchange_starts
		WHERE peer_device_id = ? AND stream = COALESCE(?, stream) AND role = 'reader'`).run(
		peerDeviceId,
		stream ?? null,
	);
}

/**
 * A person asked to copy a peer's memories again, as with `codemem sync bootstrap`. Every Space is
 * read from the start, also one that would otherwise go on at an earlier release's position, and
 * this device's own wait between two starts begins again. The peer's limit still counts.
 */
export function readPeerFromStart(db: Database, peerDeviceId: string): void {
	db.transaction(() => {
		forgetExchangePositions(db, { peerDeviceId });
		// Opening forgets a row without a pairing again, and with it the earlier position.
		db.prepare(`INSERT INTO exchange_positions (peer_device_id, stream, pairing_instance_id,
				writer_log_id, accept_filter_hash, continues_older)
			SELECT peer_device_id, 'space:' || scope_id, '', '', '', 0 FROM replication_cursors_v2
			WHERE peer_device_id = ?
			ON CONFLICT DO NOTHING`).run(peerDeviceId);
		forgetReaderStarts(db, { peerDeviceId });
	}).immediate();
}

/**
 * For a Space where this device deleted copies that any peer can have delivered. Every peer is read
 * from the start there, also one that the exchange has never opened, which would otherwise go on at
 * its earlier position. That position stays as it is, for today's sync.
 */
export function readSpaceFromStart(db: Database, scopeId: string): void {
	if (!tableExists(db, "exchange_positions")) return;
	db.transaction(() => {
		const stream = spaceStream(scopeId);
		forgetExchangePositions(db, { stream });
		// Opening forgets a row without a pairing again, and with it the earlier position.
		db.prepare(`INSERT INTO exchange_positions (peer_device_id, stream, pairing_instance_id,
				writer_log_id, accept_filter_hash, continues_older)
			SELECT peer_device_id, ?, '', '', '', 0 FROM replication_cursors_v2
			WHERE scope_id = ? AND last_applied_cursor IS NOT NULL
			ON CONFLICT DO NOTHING`).run(stream, scopeId);
	})();
}

/**
 * Refuses the Space pages that were asked for before, and keeps what was read. For applied cleanup
 * notices: a page that the peer built earlier must not bring a copy back.
 */
export function refuseSpacePagesInFlight(db: Database, peerDeviceId: string): void {
	db.prepare(`UPDATE exchange_positions SET attempt = attempt + 1
		WHERE peer_device_id = ? AND stream LIKE 'space:%'`).run(peerDeviceId);
}

/** Lets a stream go back once reading ahead has reached the end of the log (`goBackIfDue`). */
export function askToGoBack(
	db: Database,
	{ peerDeviceId, stream }: { peerDeviceId: string; stream: ExchangeStream },
): void {
	db.prepare(`UPDATE exchange_positions SET go_back = 1
		WHERE peer_device_id = ? AND stream = ?`).run(peerDeviceId, stream);
}

/**
 * Lets a stream try its waiting changes again. Reading ahead returns to the position, and the
 * entries are built anew on the way, so a later removal can't come before an earlier one. While a
 * start over has rows to read, it does nothing: reading ahead then holds its removals.
 */
export function goBackToPosition(
	db: Database,
	{ peerDeviceId, stream }: { peerDeviceId: string; stream: ExchangeStream },
): boolean {
	return db
		.transaction(() => {
			const startingOver = db
				.prepare(`SELECT 1 FROM exchange_positions
				WHERE peer_device_id = ? AND stream = ? AND snapshot_page IS NOT NULL`)
				.get(peerDeviceId, stream);
			if (startingOver) return false;
			clearExchangeWaiting(db, { peerDeviceId, stream });
			db.prepare(`UPDATE exchange_positions SET look_ahead = NULL, go_back = 0, attempt = attempt + 1
			WHERE peer_device_id = ? AND stream = ?`).run(peerDeviceId, stream);
			return true;
		})
		.immediate();
}

/** For a pairing that is deleted. Pairing again starts over. */
export function deleteExchangePositions(db: Database, peerDeviceId: string): void {
	db.prepare("DELETE FROM exchange_positions WHERE peer_device_id = ?").run(peerDeviceId);
	deleteExchangeWaiting(db, peerDeviceId);
	clearExchangeFailures(db, { peerDeviceId });
}

/**
 * Reads everything from every peer again, after an earlier codemem synced this store. Positions of
 * earlier releases don't count any more either: what they received can have been deleted since.
 */
export function startOverWithEveryPeer(db: Database): void {
	db.transaction(() => {
		addExchangeTriggers(db);
		clearExchangeWaiting(db, {});
		clearExchangeFailures(db, {});
		db.exec(`UPDATE exchange_positions SET ${FORGET_SQL};
			UPDATE exchange_log SET older_wrote_at = NULL, older_positions_count = 0;`);
	}).immediate();
}
