import type { Database } from "./db.js";
import { clearExchangeFailures } from "./exchange-failures.js";
import { EXCHANGE_POSITIONS_COUNT_SQL } from "./exchange-log.js";
import {
	ExchangePositionRefusedError,
	type ExchangeProgress,
	type ExchangeReading,
	forgetExchangePositions,
	markReadAgain,
	type OpenedExchangeStream,
	readAgainKind,
	saveExchangeProgress,
} from "./exchange-positions.js";
import { noteReadAgain, skippedChangeIsFree } from "./exchange-skipped.js";
import { countExchangeWaiting } from "./exchange-waiting.js";
import type { InboundScopeValidationOptions } from "./sync-replication.js";

/*
 * What a reader does to read a Space again from its start: the removals that are still in the peer's
 * log, then its own rows in pages, then the rows that it passes on from other devices, then the log
 * from the mark that the peer gave at the start. Every step is saved with what it stored, so a
 * restart or a lost connection goes on at the same place. Nothing outside tests calls this yet.
 *
 * While pages are pending, their column holds the mark and the page token. Once the peer's own rows
 * are in, the mark is the position. Rows from others go only over a direct connection and keep their
 * page until one reads them. When the peer no longer takes that page, only they start again, and
 * until the peer has given a new start their page is empty.
 */

const HOUR_MS = 60 * 60 * 1000;
/** After this long without a start, the next one doesn't wait again. */
const QUIET_MS = 48 * HOUR_MS;
const LONGEST_WAIT_MS = 24 * HOUR_MS;
/** Enough starts to reach the longest wait. */
const KEPT_STARTS = 6;
/** How far a clock may be set back and the starts made before still count. */
const CLOCK_CORRECTION_MS = 5 * 60 * 1000;

export type StartOverStep =
	/**
	 * Ask the peer to start: `start_over: true`. It is counted when this step is given. With
	 * `others`, only the rows from other devices start again. With `again`, a change that was left
	 * out is free, and the log is read on until the peer has given the start.
	 */
	| { step: "start"; others?: true; again?: true }
	| { step: "later"; until: string }
	/** Read with `look_ahead` and `removals_only`. */
	| { step: "removals"; lookAhead: string }
	/** Read with `snapshot: { mark, page, others }`. */
	| { step: "rows"; others: boolean; mark: string; page: string };

export interface StartedAnswer {
	mark: string;
	removals_from: string;
	page: string;
	others_page: string;
}

const pending = (mark: string, page: string) => JSON.stringify([mark, page]);

function rowsStep(stored: string, others: boolean): StartOverStep {
	const [mark, page] = JSON.parse(stored) as [string, string];
	return { step: "rows", others, mark, page };
}

type StreamOfPeer = Pick<ExchangeReading, "peerDeviceId" | "stream">;

function startTimes(db: Database, { peerDeviceId, stream }: StreamOfPeer, now: Date): number[] {
	const stored = db
		.prepare(`SELECT started_at FROM exchange_starts
			WHERE peer_device_id = ? AND stream = ? AND role = 'reader'`)
		.pluck()
		.get(peerDeviceId, stream) as string | undefined;
	const times = (JSON.parse(stored ?? "[]") as string[]).map((time) => Date.parse(time));
	const last = times.at(-1);
	if (last === undefined) return [];
	const age = now.getTime() - last;
	return age >= -CLOCK_CORRECTION_MS && age < QUIET_MS ? times : [];
}

/** Counts a start that is asked for. Unpairing keeps the count. */
function noteStartAsked(db: Database, reading: ExchangeReading, now: Date): void {
	const times = [...startTimes(db, reading, now), now.getTime()].slice(-KEPT_STARTS);
	db.prepare(`INSERT INTO exchange_starts (peer_device_id, stream, role, started_at)
		VALUES (?, ?, 'reader', ?)
		ON CONFLICT DO UPDATE SET started_at = excluded.started_at`).run(
		reading.peerDeviceId,
		reading.stream,
		JSON.stringify(times.map((time) => new Date(time).toISOString())),
	);
}

/**
 * Takes back the start that was just counted, for a request that got no answer or an answer that
 * couldn't be saved: nothing was read, so the next pass asks again. The peer counts the requests
 * that reach it.
 */
export function forgetUnansweredStart(db: Database, { peerDeviceId, stream }: StreamOfPeer): void {
	db.prepare(`UPDATE exchange_starts SET started_at = json_remove(started_at, '$[#-1]')
		WHERE peer_device_id = ? AND stream = ? AND role = 'reader'`).run(peerDeviceId, stream);
}

/** A start right away the first time, then after 1, 2, 4 and up to 24 hours. */
function startStep(db: Database, reading: StreamOfPeer, now: Date): StartOverStep {
	const times = startTimes(db, reading, now);
	const last = times.at(-1);
	if (last === undefined) return { step: "start" };
	const until = last + Math.min(HOUR_MS * 2 ** (times.length - 1), LONGEST_WAIT_MS);
	if (now.getTime() >= until) return { step: "start" };
	return { step: "later", until: new Date(until).toISOString() };
}

/** Decides and counts in one transaction, so that two passes can't both take the same start. */
function takeStart(
	db: Database,
	reading: ExchangeReading,
	{ now, ignoreLimit }: { now: Date; ignoreLimit?: boolean },
): StartOverStep {
	return db
		.transaction(() => {
			const next: StartOverStep = ignoreLimit ? { step: "start" } : startStep(db, reading, now);
			if (next.step === "start") noteStartAsked(db, reading, now);
			return next;
		})
		.immediate();
}

export interface NextStepOptions {
	/** Whether this pass has a direct connection to the peer. */
	direct: boolean;
	now: Date;
	/** A person asked for it, as with `codemem sync bootstrap`. The peer's limit still counts. */
	ignoreLimit?: boolean;
	/** Who may write, when content of the Space may be read again for a change that was left out. */
	readAgainFrom?: InboundScopeValidationOptions | null;
}

const DAY_MS = 24 * HOUR_MS;

/** Whether any start began in the last day, for whatever reason. */
function startedInLastDay(db: Database, reading: ExchangeReading, now: Date): boolean {
	const readAgainAt = db
		.prepare(`SELECT read_again_at FROM exchange_starts
			WHERE peer_device_id = ? AND stream = ? AND role = 'reader' AND read_again_at IS NOT NULL`)
		.pluck()
		.all(reading.peerDeviceId, reading.stream) as string[];
	const times = [...startTimes(db, reading, now), ...readAgainAt.map((time) => Date.parse(time))];
	return times.some((time) => {
		const age = now.getTime() - time;
		return age >= -CLOCK_CORRECTION_MS && age < DAY_MS;
	});
}

/**
 * A start because a change that was left out is free now. Not while a change waits, which a start
 * over would pass, and at most once in a day. Its time is kept apart from the other starts, so that
 * none of them has to wait for it.
 */
function readAgainStep(
	db: Database,
	reading: ExchangeReading,
	{ now, readAgainFrom: sender }: NextStepOptions,
): StartOverStep | null {
	if (!sender || countExchangeWaiting(db, reading) > 0) return null;
	if (startedInLastDay(db, reading, now)) return null;
	if (!skippedChangeIsFree(db, { reading, sender })) return null;
	return db
		.transaction((): StartOverStep | null => {
			// Another pass may have taken it since.
			if (startedInLastDay(db, reading, now)) return null;
			db.prepare(`INSERT INTO exchange_starts
					(peer_device_id, stream, role, started_at, read_again_at)
				VALUES (?, ?, 'reader', '[]', ?)
				ON CONFLICT DO UPDATE SET read_again_at = excluded.read_again_at`).run(
				reading.peerDeviceId,
				reading.stream,
				now.toISOString(),
			);
			return { step: "start", again: true };
		})
		.immediate();
}

/**
 * The next step of a start over, or null when the log is read from the saved position. A `start` is
 * counted here, so that no second pass takes it. Without a saved answer, `forgetUnansweredStart`
 * takes it back.
 */
export function nextStartOverStep(
	db: Database,
	reading: ExchangeReading,
	saved: OpenedExchangeStream,
	options: NextStepOptions,
): StartOverStep | null {
	const { direct, now, ignoreLimit } = options;
	const { position, olderCursor, snapshotPage, snapshotOthersPage, lookAhead } = saved;
	if (position === null && snapshotPage === null) {
		// The first contact after the upgrade goes on from where an earlier release stopped.
		if (olderCursor !== null) return null;
		return takeStart(db, reading, { now, ignoreLimit });
	}
	if (snapshotPage !== null) {
		if (lookAhead !== null) return { step: "removals", lookAhead };
		return rowsStep(snapshotPage, false);
	}
	// In front of the rows from other devices, which can wait for long. They begin anew then.
	const again = readAgainStep(db, reading, options);
	if (again || !direct || snapshotOthersPage === null) return again;
	const others = rowsStep(snapshotOthersPage, true);
	if (others.step !== "rows" || others.page !== "") return others;
	// The log is read while this start waits, so there is no `later` here.
	const start = takeStart(db, reading, { now, ignoreLimit });
	return start.step === "start" ? { step: "start", others: true } : null;
}

/**
 * Saves a start that the peer gave. From here on the reading goes by what is saved. A start for the
 * rows from other devices changes only their page: the position and the peer's own rows are kept.
 * With `readAgainFrom`, it is a start for changes that were left out.
 */
export function saveStart(
	db: Database,
	reading: ExchangeReading,
	{ mark, removals_from, page, others_page }: StartedAnswer,
	{
		others = false,
		readAgainFrom: sender,
	}: { others?: boolean; readAgainFrom?: InboundScopeValidationOptions | null } = {},
): ExchangeReading {
	const snapshotOthersPage = pending(mark, others_page);
	const to = others
		? { snapshotOthersPage }
		: { snapshotPage: pending(mark, page), snapshotOthersPage, lookAhead: removals_from };
	return db
		.transaction(() => {
			if (!sender) return saveExchangeProgress(db, reading, to);
			// Since the peer was asked, a change may have begun to wait for a person. Starting over
			// would forget that, and a row could then remove the copies that they are to choose from.
			if (countExchangeWaiting(db, reading) > 0) throw new ExchangePositionRefusedError();
			// The old position counted until now.
			const kind = readAgainKind(db, reading);
			forgetForStartOver(db, reading);
			noteReadAgain(db, { reading, sender });
			markReadAgain(db, reading, kind);
			return saveExchangeProgress(db, { ...reading, ...attemptNow(db, reading) }, to);
		})
		.immediate();
}

/** What a reading goes on from after its positions were forgotten. */
export const attemptNow = (
	db: Database,
	{ peerDeviceId, stream }: StreamOfPeer,
): Pick<ExchangeReading, "attempt" | "savedPages"> =>
	db
		.prepare(`SELECT attempt, saved_pages AS savedPages FROM exchange_positions
			WHERE peer_device_id = ? AND stream = ?`)
		.get(peerDeviceId, stream) as Pick<ExchangeReading, "attempt" | "savedPages">;

/** A removal that can still be applied by asking again. */
const removalWaits = (db: Database, { peerDeviceId, stream }: ExchangeReading) =>
	db
		.prepare(`SELECT 1 FROM exchange_waiting
			WHERE peer_device_id = ? AND stream = ? AND reason <> 'two_copies'`)
		.get(peerDeviceId, stream) !== undefined;

/**
 * Call after applying a removals page. The removals count as read only when the page says that
 * there is no more, applying it did not stop and none of them waits. Otherwise the same step comes
 * again.
 */
export function saveRemovalsRead(
	db: Database,
	reading: ExchangeReading,
	{ more, stopped }: { more: boolean; stopped: string | null },
): ExchangeReading {
	if (more || stopped !== null) return reading;
	return db
		.transaction(() => {
			if (removalWaits(db, reading)) return reading;
			// The position goes past them with the rows, so nothing else ends their counts.
			clearExchangeFailures(db, reading);
			return saveExchangeProgress(db, reading, { lookAhead: null });
		})
		.immediate();
}

const readingAhead = (db: Database, { peerDeviceId, stream }: ExchangeReading) =>
	db
		.prepare(`SELECT 1 FROM exchange_positions
			WHERE peer_device_id = ? AND stream = ? AND look_ahead IS NOT NULL`)
		.get(peerDeviceId, stream) !== undefined;

/**
 * Stores a page of rows and where the next one starts, in one transaction. When storing the rows
 * fails, the page is asked for again, also when `apply` returns false and keeps what it noted.
 * `apply` must not start a transaction of its own that commits.
 * `mark` is the answer's, when it has one. A `wait` with a mark is saved the same way, with its
 * page as `next` and nothing to apply.
 */
export function saveRowsPage(
	db: Database,
	reading: ExchangeReading,
	{
		step,
		next,
		mark = step.mark,
	}: { step: { others: boolean; mark: string }; next: string | null; mark?: string },
	apply: () => boolean | undefined,
): ExchangeReading {
	const { others } = step;
	const column = others ? "snapshotOthersPage" : "snapshotPage";
	const to: Partial<ExchangeProgress> = { [column]: next === null ? null : pending(mark, next) };
	// The peer's own rows are all in, so the log goes on from the mark. A relay pass can read it.
	if (!others && next === null) to.position = mark;
	return db
		.transaction(() => {
			// The position must not pass removals that are still to be read.
			if (to.position !== undefined && readingAhead(db, reading))
				throw new ExchangePositionRefusedError();
			const stored = apply() !== false;
			// Saving nothing still checks that this device may store what the peer sent.
			return saveExchangeProgress(db, reading, stored ? to : {});
		})
		.immediate();
}

/**
 * For a `start_over` answer: forgets the progress, so that the next step is a start. An answer for a
 * page of rows from other devices keeps the position and only lets those rows start again. An answer
 * to a request that something else has overtaken changes nothing.
 */
export function forgetForStartOver(
	db: Database,
	reading: ExchangeReading,
	step?: { others: boolean; mark: string },
): void {
	db.transaction(() => {
		const current = db
			.prepare(`SELECT 1 FROM exchange_positions
				WHERE peer_device_id = ? AND stream = ? AND attempt = ? AND saved_pages = ?`)
			.get(reading.peerDeviceId, reading.stream, reading.attempt, reading.savedPages);
		if (!current) throw new ExchangePositionRefusedError();
		if (step?.others) {
			saveExchangeProgress(db, reading, { snapshotOthersPage: pending(step.mark, "") });
			return;
		}
		forgetExchangePositions(db, { peerDeviceId: reading.peerDeviceId, stream: reading.stream });
	}).immediate();
}

/** What a peer that writes to this reader has to send for a start over. */
export interface WritersStart {
	/** The removals still in its log, its rows, or a new start for the rows of other devices. */
	starting?: "removals" | "others" | { mark: string; page: string; others: boolean };
	/** This device wouldn't take a new start now. */
	start_later?: true;
}

interface SavedStart {
	position: string | null;
	snapshotPage: string | null;
	snapshotOthersPage: string | null;
	lookAhead: string | null;
}

function startingOf(saved: SavedStart | undefined, direct: boolean): WritersStart["starting"] {
	if (!saved) return undefined;
	const { position, snapshotPage, snapshotOthersPage, lookAhead } = saved;
	if (snapshotPage !== null) {
		if (lookAhead !== null) return "removals";
		const [mark, page] = JSON.parse(snapshotPage) as [string, string];
		return { mark, page, others: false };
	}
	if (!direct || position === null || snapshotOthersPage === null) return undefined;
	const [mark, page] = JSON.parse(snapshotOthersPage) as [string, string];
	return page === "" ? "others" : { mark, page, others: true };
}

/** It only reads, so that it can go into an answer that a peer may ask for as often as it likes. */
export function startForWriter(
	db: Database,
	of: Pick<ExchangeReading, "peerDeviceId" | "stream" | "pairingInstanceId">,
	{ direct, now }: { direct: boolean; now: Date },
): WritersStart {
	const saved = db
		.prepare(`SELECT position, snapshot_page AS snapshotPage,
				snapshot_others_page AS snapshotOthersPage, look_ahead AS lookAhead
			FROM exchange_positions WHERE peer_device_id = @peerDeviceId AND stream = @stream
				AND pairing_instance_id = @pairingInstanceId AND ${EXCHANGE_POSITIONS_COUNT_SQL}`)
		.get(of) as SavedStart | undefined;
	const starting = startingOf(saved, direct);
	const later = startStep(db, of, now).step === "later";
	return { ...(starting && { starting }), ...(later && { start_later: true }) };
}

/**
 * Takes a start that the writing peer offers, under the same limit as a start that this reader asks
 * for. A start that isn't taken forgets nothing.
 */
export function acceptStart(
	db: Database,
	reading: ExchangeReading,
	started: StartedAnswer,
	{ others, now }: { others: boolean; now: Date },
): "later" | "started" {
	return db
		.transaction(() => {
			if (startStep(db, reading, now).step === "later") return "later";
			if (!others) forgetForStartOver(db, reading);
			const current = attemptNow(db, reading);
			noteStartAsked(db, reading, now);
			saveStart(db, { ...reading, ...current }, started, { others });
			return "started";
		})
		.immediate();
}
