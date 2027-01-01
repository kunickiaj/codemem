import { readDeviceAnswers } from "./device-answers.js";
import { goBackIfDue } from "./exchange-apply.js";
import {
	applyNoticePage,
	carriesAll,
	nextNoticePage,
	noteNoticesDelivered,
} from "./exchange-notices.js";
import { exchangeFilterHash } from "./exchange-page.js";
import { ask, PageWithdrawnError, PassEndedError, type PassLink } from "./exchange-pass-link.js";
import { countSent, type PassRun, type StreamOutcome } from "./exchange-pass-space.js";
import {
	ExchangePositionRefusedError,
	type ExchangeReading,
	forgetExchangePositions,
	openExchangeStream,
} from "./exchange-positions.js";
import { type CallerNoticePage, SERVED_NOTICE_LIMIT } from "./exchange-serve-notices.js";
import { countExchangeWaiting } from "./exchange-waiting.js";
import { extractReplicationOps } from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";

/*
 * The cleanup notices of one pass, both ways in the same requests. Each request says how far this
 * device has read the peer's list and can carry a page of its own. The answer has the peer's page
 * and how far the peer has read.
 */

/** The most requests for notices in one pass. */
export const NOTICE_ROUNDS = 10;

/** How far the peer says it has read this device's list. */
interface PeerRead {
	position: string | null;
	/** Where the next page is built from. It is ahead of `position` while a notice waits there. */
	from: string | null;
	attempt: number;
}

interface PeerList {
	ops: ReplicationOp[];
	position: string;
	more: boolean;
}

interface NoticeState {
	/** Unknown until the peer's first answer. */
	peerRead: PeerRead | null;
	theirs: StreamOutcome | null;
	mine: StreamOutcome | null;
	/** The peer was asked to read this device's list from its start. */
	restarted: boolean;
}

const streamOf = ({ link }: PassRun) =>
	({
		peerDeviceId: link.peer.deviceId,
		pairingInstanceId: link.pairingInstanceId,
		stream: "notices",
	}) as const;

/** This device's page for the next request. */
function ownPage(run: PassRun, peerRead: PeerRead) {
	const { db, localDeviceId, logId, link } = run;
	const build = (unsent?: readonly ReplicationOp[]) =>
		nextNoticePage(db, {
			writer: { deviceId: localDeviceId, pairingInstanceId: link.pairingInstanceId },
			reader: { deviceId: link.peer.deviceId, pairingInstanceId: run.peerPairingInstanceId },
			position: peerRead.from,
			applied: peerRead.position,
			filterHash: exchangeFilterHash(db, link.peer.deviceId),
			limit: SERVED_NOTICE_LIMIT,
			inRequest: true,
			unsent,
		});
	const next = build();
	if (next.answer === "not_paired") throw new PassEndedError("unpaired");
	if (next.answer !== "page") return { outcome: next.answer };
	const { ops } = next;
	const page: CallerNoticePage = {
		ops,
		position: next.position,
		from: peerRead.from,
		logId,
		attempt: peerRead.attempt,
	};
	// Asked again once the connection is open, because the memory can be shared again by then.
	const stillSendable = () => ops.length === 0 || carriesAll(build(ops), ops);
	return { page, more: next.more, stillSendable };
}

const wire = ({ logId, ...page }: CallerNoticePage) => ({ ...page, log_id: logId });

function readPeerList(value: unknown): PeerList | StreamOutcome {
	const list = (value ?? {}) as Record<string, unknown>;
	if (list.answer === "bad_position" || list.answer === "start_over") return list.answer;
	const { ops, position, more } = list;
	if (list.answer !== "page" || !Array.isArray(ops)) throw new PassEndedError("protocol");
	const notices = extractReplicationOps({ ops });
	if (notices.length !== ops.length || typeof position !== "string" || typeof more !== "boolean")
		throw new PassEndedError("protocol");
	return { ops: notices, position, more };
}

function readPeerRead(value: unknown): PeerRead {
	const { position, from, attempt } = (value ?? {}) as Record<string, unknown>;
	const place = (at: unknown): at is string | null => at === null || typeof at === "string";
	if (!place(position) || !place(from) || !Number.isSafeInteger(attempt))
		throw new PassEndedError("protocol");
	return { position, from, attempt: attempt as number };
}

/** Applies the peer's page. Returns how its list ended, or null when there is more of it. */
function applyList(run: PassRun, reading: ExchangeReading, list: PeerList): StreamOutcome | null {
	const { db, localDeviceId, scanner, inbound } = run;
	const applied = applyNoticePage(db, {
		reading,
		ops: list.ops,
		position: list.position,
		localDeviceId,
		options: inbound,
		scanner,
	});
	run.deletedMemoryIds.push(...applied.deletedMemoryIds);
	run.counts.opsIn += applied.applied;
	if (!applied.listFull && list.more) return null;
	// Reading has reached as far as it can, so notices that wait are tried again.
	goBackIfDue(db, reading);
	return applied.listFull || countExchangeWaiting(db, reading) > 0 ? "waiting" : "done";
}

/** How this device's list stands after a page of it was sent, or null to send the next one. */
function afterSent(
	sent: { page: CallerNoticePage; more: boolean },
	peerRead: PeerRead,
): StreamOutcome | null {
	const taken = peerRead.from === sent.page.position;
	if (!sent.more) return taken && peerRead.position === peerRead.from ? "done" : "waiting";
	// The peer didn't move, so sending again would change nothing.
	if (peerRead.from === sent.page.from) return "more";
	return null;
}

/**
 * Takes in the peer's list. When the peer can't go on from the position that this device sent, the
 * position is forgotten and the next request asks from the start.
 */
function takeList(run: PassRun, reading: ExchangeReading, value: unknown): StreamOutcome | null {
	const list = readPeerList(value);
	if (list === "start_over") {
		const { peerDeviceId, stream } = reading;
		forgetExchangePositions(run.db, { peerDeviceId, stream });
		return null;
	}
	return typeof list === "string" ? list : applyList(run, reading, list);
}

/** Null when the request's page may no longer go. Nothing was written then. */
async function askForNotices(
	link: PassLink,
	body: Record<string, unknown>,
	stillSendable: (() => boolean) | undefined,
): Promise<Record<string, unknown> | null> {
	try {
		return await ask(link, "notices", body, stillSendable);
	} catch (error) {
		if (error instanceof PageWithdrawnError) return null;
		throw error;
	}
}

/** Sends one request and takes in its answer. */
async function exchangeRound(run: PassRun, state: NoticeState): Promise<void> {
	const { db, link } = run;
	// Read before the position, so that an answer given during the pass refuses what follows.
	const deviceAnswers = readDeviceAnswers(db);
	const opened = openExchangeStream(db, streamOf(run), {
		writerLogId: run.peerLogId,
		acceptFilterHash: exchangeFilterHash(db, link.peer.deviceId),
	});
	const reading = {
		...streamOf(run),
		deviceAnswers,
		attempt: opened.attempt,
		savedPages: opened.savedPages,
	};
	const own = state.peerRead && state.mine === null ? ownPage(run, state.peerRead) : null;
	// This device can't go on from where the peer stopped. The peer learns that only from this pass.
	const restart = own !== null && !own.page && !state.restarted;
	if (restart) state.restarted = true;
	else if (own && !own.page) state.mine = own.outcome;
	const body = {
		pairing_instance_id: link.pairingInstanceId,
		position: opened.lookAhead ?? opened.position,
		applied: opened.position,
		...(own?.page && { page: wire(own.page) }),
		...(restart && { restart }),
	};
	const reply = await askForNotices(link, body, own?.page ? own.stillSendable : undefined);
	// The next round builds the page by what is true then.
	if (!reply) return;
	if (reply.answer !== "notices") throw new PassEndedError("protocol");
	state.theirs = takeList(run, reading, reply.list);
	state.peerRead = readPeerRead(reply.read);
	if (!own?.page) return;
	if (state.peerRead.position === own.page.position) {
		countSent(run, own.page.ops);
		noteNoticesDelivered(db, link.peer.deviceId, own.page.position);
	}
	state.mine = afterSent(own, state.peerRead);
}

/** Exchanges both lists, as far as one pass goes. */
export async function exchangeNoticeLists(run: PassRun): Promise<StreamOutcome> {
	const state: NoticeState = { peerRead: null, theirs: null, mine: null, restarted: false };
	try {
		for (let round = 0; round < NOTICE_ROUNDS; round++) {
			await exchangeRound(run, state);
			if (state.theirs !== null && state.mine !== null) break;
		}
	} catch (error) {
		if (error instanceof ExchangePositionRefusedError) return "more";
		const message = error instanceof Error ? error.message : String(error);
		if (message === "exchange_notice_page_invalid") throw new PassEndedError("protocol");
		throw error;
	}
	const { theirs, mine } = state;
	if (theirs === null || mine === null) return "more";
	return theirs === "done" ? mine : theirs;
}
