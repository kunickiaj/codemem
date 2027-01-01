import type { Database } from "./db.js";
import { readDeviceAnswers } from "./device-answers.js";
import { type ApplyPace, applySpacePage, goBackIfDue } from "./exchange-apply.js";
import { exchangeFilterHash, nextSpacePage, type SpaceReadFrom } from "./exchange-page.js";
import {
	ask,
	encodeRequest,
	PageWithdrawnError,
	PassEndedError,
	type PassLink,
} from "./exchange-pass-link.js";
import {
	admits,
	fromFields,
	type Page,
	type Read,
	requestPage,
	stopReading,
} from "./exchange-pass-read.js";
import { startOver, takeStartStep } from "./exchange-pass-start.js";
import { offerStart, readWritersStart, writeRows } from "./exchange-pass-write-start.js";
import {
	ExchangePositionRefusedError,
	type ExchangeReading,
	openExchangeStream,
	spaceStream,
} from "./exchange-positions.js";
import { REQUEST_BODY_LIMIT, type SpaceAccess } from "./exchange-serve.js";
import { type PlaceForWriter, placeForWriter, writesContent } from "./exchange-serve-write.js";
import { nextStartOverStep, type WritersStart } from "./exchange-start-reading.js";
import { countExchangeWaiting } from "./exchange-waiting.js";
import type { SecretScanner } from "./secret-scanner.js";
import { SyncEntryTooLargeError } from "./sync-entry-size.js";
import { writeWithoutWaiting } from "./sync-locked-store.js";
import { type ApplyReplicationOpsOptions, prepareReply } from "./sync-replication.js";
import { recordSyncTransferReceipts } from "./sync-transfer-activity.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { ReplicationOp } from "./types.js";

/*
 * One Space of one pass: the peer's changes are read and applied, then this device's own are written
 * to the peer. While a change waits on the side that receives, only removals are taken from behind it.
 */

/** The most pages of one Space in one direction, so that the other Spaces get their turn. */
export const PAGES_PER_SPACE = 10;

/** How one stream of a pass ended. */
export type StreamOutcome =
	/** Everything that the writer has now was taken. */
	| "done"
	/** The pass goes on here next time. */
	| "more"
	/** A change waits on the side that receives, or its content does. */
	| "waiting"
	| "refused"
	/** The stream has to be read again from the start. */
	| "start_over"
	| "bad_position"
	/** A change is larger than a request, or than any connection carries. */
	| "too_large"
	| "failed";

/** What the steps of one pass share. */
export interface PassRun {
	link: PassLink;
	db: Database;
	localDeviceId: string;
	keysDir?: string;
	scanner?: SecretScanner;
	/** The ID of this device's log. */
	logId: string;
	/** The ID of the peer's log, and its pairing with this device. */
	peerLogId: string;
	peerPairingInstanceId: string;
	/** By this device's own records, as they are now. */
	access: (space: string) => SpaceAccess;
	/** Reads those records again when the last read is too old. Called before each page. */
	rereadRecords: () => Promise<void>;
	/** For changes and notices received from this peer. */
	inbound: ApplyReplicationOpsOptions;
	pace: ApplyPace;
	/** Changes stored here, and changes of this device that the peer is past. */
	counts: { opsIn: number; opsOut: number };
	upsertMemoryIds: number[];
	deletedMemoryIds: number[];
	/** The Spaces whose page this device refused in this pass. A `no` of the peer is not one. */
	refusedHere: Set<string>;
	/** Whether the connection is direct. Only over one are the rows of other devices read. */
	direct: boolean;
	/** How often the pass may still read the Project records again for a page of a start over. */
	recordReads: number;
}

/** A Space that the peer takes part in, and where it is in this device's log. */
export interface AuthorizedSpace {
	space: string;
	answer: Exclude<SpaceAccess, "no">;
	place: PeerPlace;
}

const FROM_KINDS = {
	look_ahead: "look_ahead",
	position: "position",
	older_cursor: "older",
} as const;

function fromOf(fields: Record<string, string>): SpaceReadFrom | null {
	const [field] = Object.keys(fields) as (keyof typeof FROM_KINDS)[];
	return field ? { kind: FROM_KINDS[field], value: fields[field] as string } : null;
}

const samePlace = (a: PlaceForWriter, b: PlaceForWriter, ahead: boolean) =>
	JSON.stringify(fromFields(a, ahead)) === JSON.stringify(fromFields(b, ahead));

/** The stream of the peer's changes of the Space, opened as it is now. */
function openRead(run: PassRun, space: AuthorizedSpace) {
	const { db, link } = run;
	const stream = {
		peerDeviceId: link.peer.deviceId,
		pairingInstanceId: link.pairingInstanceId,
		stream: spaceStream(space.space),
	};
	// Read before the position, so that an answer given during the pass refuses what follows.
	const deviceAnswers = readDeviceAnswers(db);
	const saved = openSaved(run, stream);
	const { attempt, savedPages } = saved;
	return { run, space, reading: { ...stream, deviceAnswers, attempt, savedPages } };
}

const openSaved = (
	{ db, link, peerLogId }: PassRun,
	stream: Pick<ExchangeReading, "peerDeviceId" | "stream" | "pairingInstanceId">,
) =>
	openExchangeStream(db, stream, {
		writerLogId: peerLogId,
		acceptFilterHash: exchangeFilterHash(db, link.peer.deviceId),
	});

const readPlaceOf = ({ run, space }: Read): PlaceForWriter =>
	placeForWriter(run.db, run.link.peer.deviceId, run.link.pairingInstanceId, space.space);

type PageResult =
	| { outcome: StreamOutcome }
	| { outcome: null; ahead: boolean; tooLarge?: boolean };

/** What follows a request that brought no page. */
function noPage(read: Read, outcome: StreamOutcome, { ahead }: Page): PageResult {
	// The next step is a start over.
	if (outcome === "start_over") {
		startOver(read);
		return { outcome: null, ahead };
	}
	// The removals behind a change that can't be carried are still read.
	if (outcome === "too_large" && !ahead) return { outcome: null, ahead: true, tooLarge: true };
	return { outcome };
}

/** Takes one page. Returns how the Space ended, or null with whether to read ahead from now on. */
async function readPage(read: Read, asked: Page): Promise<PageResult> {
	const { run, space, reading } = read;
	const { db, localDeviceId, scanner } = run;
	const answer = await requestPage(read, asked);
	if (!answer.page) return noPage(read, answer.outcome, asked);
	const { page, heldBack } = answer;
	const applied = await applySpacePage(db, {
		reading,
		page,
		localDeviceId,
		options: run.inbound,
		scanner,
		pace: run.pace,
		admit: () => admits(run, space.space, writesContent(page.ops)),
		// Kept by the run also when a later batch is refused.
		vectorWork: run,
	});
	read.reading = applied.reading;
	run.counts.opsIn += applied.applied;
	if (applied.stopped) return { outcome: stopReading(read, applied.stopped) };
	const waits = heldBack || countExchangeWaiting(db, reading) > 0;
	if (!page.more) {
		// Reading has reached the end, so what waits is tried again from the position, in order.
		goBackIfDue(db, reading);
		return { outcome: waits || asked.ahead ? "waiting" : "done" };
	}
	const ahead = asked.ahead || waits;
	if (ahead === asked.ahead && samePlace(asked.place, readPlaceOf(read), ahead))
		return { outcome: waits ? "waiting" : "more" };
	return { outcome: null, ahead };
}

/** How a read ends that went past a change too large to carry. */
const leftBehind = (outcome: StreamOutcome): StreamOutcome =>
	outcome === "done" || outcome === "waiting" ? "too_large" : outcome;

/**
 * Takes the next step of a start over, or the next page of the log. Returns how the Space ended, or
 * null to go on.
 */
async function readNext(
	read: Read,
	progress: { ahead: boolean; tooLarge: boolean },
	{ mayReadAgain }: { mayReadAgain: boolean },
): Promise<StreamOutcome | null> {
	const { run } = read;
	const saved = openSaved(run, read.reading);
	// Forgotten, or gone back, since the Space was opened.
	if (saved.attempt !== read.reading.attempt) return "more";
	const now = new Date();
	const step = nextStartOverStep(run.db, read.reading, saved, {
		direct: run.direct,
		now,
		...(mayReadAgain && { readAgainFrom: run.inbound.inboundScopeValidation }),
	});
	if (step) return takeStartStep(read, step);
	const next = await readPage(read, { ahead: progress.ahead, place: readPlaceOf(read) });
	if (next.outcome !== null) return progress.tooLarge ? leftBehind(next.outcome) : next.outcome;
	progress.ahead = next.ahead;
	progress.tooLarge ||= next.tooLarge === true;
	return null;
}

/** Reads and applies the peer's changes of one Space. */
export async function readSpace(run: PassRun, space: AuthorizedSpace): Promise<StreamOutcome> {
	const read = openRead(run, space);
	const progress = { ahead: false, tooLarge: false };
	for (let pages = 0; pages < PAGES_PER_SPACE; pages++) {
		await run.rereadRecords();
		const access = run.access(space.space);
		if (access === "no") return "refused";
		const ready = access === "ready" && space.answer === "ready";
		progress.ahead ||= !ready;
		// Looked at once in a pass, before anything is read.
		const outcome = await readNext(read, progress, { mayReadAgain: ready && pages === 0 });
		if (outcome !== null) return outcome;
	}
	return "more";
}

/** The peer's place, with what a start over of its reading still needs. */
export type PeerPlace = PlaceForWriter & WritersStart;

export interface Write {
	run: PassRun;
	space: AuthorizedSpace;
	place: PeerPlace;
	/** Reads the place that an answer of the peer names. */
	readPlace: (reply: Record<string, unknown>) => PeerPlace;
	/** A start was offered in this pass. */
	offered?: boolean;
	/** Only removals are sent, from behind what waits. */
	ahead: boolean;
	/** A change can't go in a request, so it waits for the peer to read it. */
	tooLarge?: boolean;
}

/** The next page of this device's log for the peer, and the request that carries it. */
function buildWrite({ run, space, place, ahead }: Write) {
	const { db, localDeviceId, keysDir, logId, link } = run;
	const fields = fromFields(place, ahead);
	const next = () =>
		nextSpacePage(db, {
			scopeId: space.space,
			writer: { deviceId: localDeviceId, pairingInstanceId: link.pairingInstanceId },
			reader: { deviceId: link.peer.deviceId, pairingInstanceId: run.peerPairingInstanceId },
			from: fromOf(fields),
			removalsOnly: ahead,
			keysDir,
		});
	let page: ReturnType<typeof next>;
	try {
		page = next();
	} catch (error) {
		// A change that is larger than any connection carries.
		if (error instanceof SyncEntryTooLargeError) return { outcome: "too_large" as const };
		throw error;
	}
	if (page.answer !== "page") return { outcome: page.answer };
	const { ops, positions, more } = page;
	const body = encodeRequest({
		space: space.space,
		attempt: place.attempt,
		pairing_instance_id: link.pairingInstanceId,
		log_id: logId,
		...fields,
		ops,
		positions,
		more,
	});
	return { page, body };
}

/** The place that the peer's answer names. */
function writtenPlace(reply: Record<string, unknown>): PeerPlace {
	const { attempt, position, look_ahead, older_cursor } = reply;
	const text = (value: unknown) => value === undefined || typeof value === "string";
	if (!Number.isSafeInteger(attempt) || !(position === null || typeof position === "string"))
		throw new PassEndedError("protocol");
	if (!text(look_ahead) || !text(older_cursor)) throw new PassEndedError("protocol");
	const place = { attempt, position, look_ahead, older_cursor } as PlaceForWriter;
	return { ...place, ...readWritersStart(reply) };
}

type Built = Exclude<ReturnType<typeof buildWrite>, { outcome: unknown }>["page"];

/** How the Space goes on after the peer stored a page. */
function afterStored(write: Write, page: Built, next: PeerPlace): StreamOutcome | null {
	// The removals of a start over are all in, so its rows follow.
	if (write.place.starting === "removals" && next.starting !== "removals") {
		write.ahead = false;
		return null;
	}
	const reached = page.positions.findLast((place) => place.kind === "position")?.value;
	// The peer's position went as far as the page allows, so nothing waits there.
	const passed = reached !== undefined && next.position === reached && !page.heldBack;
	if (!page.more) return write.ahead || !passed ? "waiting" : "done";
	const ahead = write.ahead || !passed;
	if (ahead === write.ahead && samePlace(write.place, next, ahead))
		return ahead ? "waiting" : "more";
	write.ahead = ahead;
	return null;
}

/** Goes on with the removals behind a change that can't be sent, or ends the Space. */
function passTooLarge(write: Write): StreamOutcome | null {
	if (write.ahead) return "too_large";
	write.tooLarge = true;
	write.ahead = true;
	return null;
}

/**
 * What the peer is past counts as sent, as the changes that a peer acknowledges do. A locked store
 * only loses the count.
 */
export function countSent(run: PassRun, ops: readonly ReplicationOp[]): void {
	if (!ops.length) return;
	run.counts.opsOut += ops.length;
	const ids = ops.map((op) => op.op_id);
	writeWithoutWaiting(run.db, () =>
		recordSyncTransferReceipts(run.db, run.link.peer.deviceId, "send", ids),
	);
}

function countPassed(run: PassRun, page: Built, { position }: PlaceForWriter): void {
	const reached = page.positions.find(
		(place) => place.kind === "position" && place.value === position,
	);
	if (reached) countSent(run, page.ops.slice(0, reached.after));
}

type SentPage =
	| { kind: "answered"; page: Built; reply: Record<string, unknown> }
	/** Nothing was written, and the Space ends like this. */
	| { kind: "outcome"; outcome: StreamOutcome }
	| { kind: "too_large" };

/**
 * Builds the next page and sends it, and holds it back when something in it may not go any more by
 * the time the connection is open.
 */
async function sendPage(write: Write): Promise<SentPage> {
	const { run, space } = write;
	const peer = { peerDeviceId: run.link.peer.deviceId, localDeviceId: run.localDeviceId };
	// Made before the changes are read, so that it sees what changes from then on.
	const recheck = prepareReply(run.db, peer);
	const built = buildWrite(write);
	if (!built.page)
		return built.outcome === "too_large"
			? { kind: "too_large" }
			: { kind: "outcome", outcome: built.outcome };
	const { page, body } = built;
	if (body.byteLength > REQUEST_BODY_LIMIT) return { kind: "too_large" };
	recheck.carries({ ops: page.ops, options: {} });
	const stillSendable = () =>
		recheck.revision() === null && admits(run, space.space, writesContent(page.ops));
	try {
		const reply = await ask(run.link, "write", body, stillSendable);
		return { kind: "answered", page, reply };
	} catch (error) {
		// The next pass builds the page by what is true then.
		if (error instanceof PageWithdrawnError) return { kind: "outcome", outcome: "more" };
		throw error;
	}
}

/** What a page that wasn't sent leads to. */
function unsent(
	write: Write,
	sent: Exclude<SentPage, { kind: "answered" }>,
): StreamOutcome | null | Promise<StreamOutcome | null> {
	if (sent.kind === "too_large") return passTooLarge(write);
	// The peer can't go on from its position, so this device starts it over.
	return sent.outcome === "start_over" ? offerStart(write) : sent.outcome;
}

/** Sends what the peer's place asks for. Returns how the Space ended, or null to go on. */
async function writePage(write: Write): Promise<StreamOutcome | null> {
	const { starting } = write.place;
	if (starting === "others") return offerStart(write, { others: true });
	if (typeof starting === "object") return writeRows(write, starting);
	if (starting === "removals") write.ahead = true;
	const sent = await sendPage(write);
	if (sent.kind !== "answered") return unsent(write, sent);
	const { page, reply } = sent;
	if (reply.answer === "no") return "refused";
	if (reply.answer === "removals_only") {
		if (write.ahead) return "waiting";
		write.ahead = true;
		return null;
	}
	const next = writtenPlace(reply);
	if (reply.answer === "full" || reply.answer === "stored") countPassed(write.run, page, next);
	if (reply.answer === "full") return "waiting";
	// The page wasn't built from where the peer is, so the next one is.
	if (reply.answer === "stale") {
		write.place = next;
		return null;
	}
	if (reply.answer !== "stored") throw new PassEndedError("protocol");
	const outcome = afterStored(write, page, next);
	write.place = next;
	return outcome;
}

/** Sends this device's changes of one Space. */
export async function writeSpace(run: PassRun, space: AuthorizedSpace): Promise<StreamOutcome> {
	const write: Write = { run, space, place: space.place, readPlace: writtenPlace, ahead: false };
	for (let pages = 0; pages < PAGES_PER_SPACE; pages++) {
		await run.rereadRecords();
		const access = run.access(space.space);
		if (access === "no") return "refused";
		write.ahead ||= access !== "ready" || space.answer !== "ready";
		const outcome = await writePage(write);
		if (outcome === null) continue;
		const sentAll = outcome === "waiting" || outcome === "done";
		return write.tooLarge && sentAll ? "too_large" : outcome;
	}
	return "more";
}

/** A Space that fails doesn't stop the others. A change of pairing or protocol ends the pass. */
export async function spaceStep(
	step: () => Promise<StreamOutcome>,
): Promise<{ outcome: StreamOutcome; error?: string }> {
	try {
		return { outcome: await step() };
	} catch (error) {
		if (error instanceof PassEndedError) throw error;
		// The positions changed while the page was on its way. The next pass goes on from them.
		if (error instanceof ExchangePositionRefusedError) return { outcome: "more" };
		// This device's Project records don't allow the page yet, so its position stays.
		if (error instanceof TransferPausedError) return { outcome: "waiting" };
		const message = error instanceof Error ? error.message : String(error);
		if (message === "exchange_space_page_invalid") throw new PassEndedError("protocol");
		return { outcome: "failed", error: message };
	}
}
