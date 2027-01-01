import type { Database } from "./db.js";
import { readDeviceAnswers } from "./device-answers.js";
import { goBackIfDue } from "./exchange-apply.js";
import {
	applyNoticePage,
	carriesAll,
	type NoticePage,
	nextNoticePage,
} from "./exchange-notices.js";
import { exchangeFilterHash } from "./exchange-page.js";
import {
	ExchangePositionRefusedError,
	forgetExchangePositions,
	openExchangeStream,
	readPositionForPeer,
	readSpaceAttempts,
} from "./exchange-positions.js";
import type { SecretScanner } from "./secret-scanner.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { ReplicationOp } from "./types.js";

/*
 * The `notices` request: this device applies a page of the caller's cleanup notices, if the request
 * has one, and answers with a page of its own. Nothing outside tests calls this yet.
 */

/** The most notices in one request, in either direction. */
export const SERVED_NOTICE_LIMIT = 100;

/** A page of the caller's own notices. */
export interface CallerNoticePage {
	ops: ReplicationOp[];
	/** The caller's place after the page, which only the caller can open. */
	position: string;
	/** The place that the page was built from: what this device last said it has read up to. */
	from: string | null;
	logId: string;
	attempt: number;
}

export interface NoticesRequest {
	/** The caller's pairing with this device. */
	readerPairing: string;
	/** The caller's place in this device's list, or null for its start. */
	position: string | null;
	/** The place up to which the caller has applied everything. */
	applied?: string | null;
	/**
	 * Set when the caller can't go on from the place that this device keeps in its list. This device
	 * forgets it, so that the caller sends the list from its start.
	 */
	restart?: boolean;
	page: CallerNoticePage | null;
}

interface NoticesServer {
	db: Database;
	localDeviceId: string;
	keysDir?: string;
	scanner?: SecretScanner;
}

interface NoticesPeer {
	peer: { deviceId: string; publicKey: string };
	/** This device's pairing with the peer. */
	pairingInstanceId: string;
}

export interface NoticesResult {
	list: NoticePage;
	/** How far this device has read the caller's list. The same whether a copy existed. */
	read: { position: string | null; from: string | null; attempt: number };
	/** Applying notices raises these, so that pages built earlier are refused. */
	attempts: { space: string; attempt: number }[];
	/** Memories that the caller's notices removed here. Their vectors have to go too. */
	deletedMemoryIds: number[];
}

/**
 * Applies the caller's page, when it was built from where this device stopped. Returns the memories
 * that it removed. A page that can't be applied now is left unread, and the caller sends it again.
 */
function applyCallerPage(
	{ db, localDeviceId, keysDir, scanner }: NoticesServer,
	{ peer, pairingInstanceId }: NoticesPeer,
	page: CallerNoticePage,
): number[] {
	const stream = { peerDeviceId: peer.deviceId, pairingInstanceId, stream: "notices" } as const;
	const deviceAnswers = readDeviceAnswers(db);
	const fingerprint = fingerprintPublicKey(peer.publicKey.trim());
	// A late page changes nothing. Opening the stream for one with another log would start it over.
	if (page.attempt !== readPositionForPeer(db, stream).attempt) return [];
	try {
		const { attempt, savedPages, position, lookAhead } = openExchangeStream(db, stream, {
			writerLogId: page.logId,
			acceptFilterHash: exchangeFilterHash(db, peer.deviceId),
		});
		// A page that was built from anywhere else could pass over a notice.
		if (attempt !== page.attempt || (lookAhead ?? position) !== page.from) return [];
		const { deletedMemoryIds } = applyNoticePage(db, {
			reading: { ...stream, deviceAnswers, attempt, savedPages },
			ops: page.ops,
			position: page.position,
			localDeviceId,
			scanner,
			options: {
				keysDir,
				activityPeerDeviceId: peer.deviceId,
				activitySource: "inbound",
				activityOptions: { preserveError: true },
				inboundScopeValidation: { peerDeviceId: peer.deviceId, pinnedFingerprint: fingerprint },
				admittedPairing: pairingInstanceId,
				admittedFingerprint: fingerprint,
			},
		});
		// An empty page is the end of the caller's list, so notices that wait here are tried again.
		if (page.ops.length === 0) goBackIfDue(db, stream);
		return deletedMemoryIds;
	} catch (error) {
		if (error instanceof ExchangePositionRefusedError || error instanceof TransferPausedError)
			return [];
		throw error;
	}
}

/** This device's page of notices for the caller, decided from what is stored now. */
function ownList(
	{ db, localDeviceId }: NoticesServer,
	{ peer, pairingInstanceId }: NoticesPeer,
	request: NoticesRequest,
	unsent?: readonly ReplicationOp[],
): NoticePage {
	return nextNoticePage(db, {
		writer: { deviceId: localDeviceId, pairingInstanceId },
		reader: { deviceId: peer.deviceId, pairingInstanceId: request.readerPairing },
		position: request.position,
		applied: request.applied,
		filterHash: exchangeFilterHash(db, peer.deviceId),
		limit: SERVED_NOTICE_LIMIT,
		unsent,
	});
}

/**
 * This device's page decided again right before the answer is written, without applying the caller's
 * page again. Null while every notice of `list` may still go.
 */
export function recheckOwnList(
	server: NoticesServer,
	asked: NoticesPeer,
	request: NoticesRequest,
	list: NoticePage,
): NoticePage | null {
	if (list.answer !== "page") return null;
	const again = ownList(server, asked, request, list.ops);
	return carriesAll(again, list.ops) ? null : again;
}

export function exchangeNotices(
	server: NoticesServer,
	asked: NoticesPeer,
	request: NoticesRequest,
): NoticesResult {
	const { db } = server;
	const { peer, pairingInstanceId } = asked;
	if (request.restart)
		forgetExchangePositions(db, { peerDeviceId: peer.deviceId, stream: "notices" });
	const deletedMemoryIds = request.page ? applyCallerPage(server, asked, request.page) : [];
	const list = ownList(server, asked, request);
	const of = { peerDeviceId: peer.deviceId, pairingInstanceId };
	const saved = readPositionForPeer(db, { ...of, stream: "notices" });
	return {
		list,
		// `position` stays behind `from` while a notice waits.
		read: {
			position: saved.position,
			from: saved.lookAhead ?? saved.position,
			attempt: saved.attempt,
		},
		attempts: readSpaceAttempts(db, of),
		deletedMemoryIds,
	};
}
