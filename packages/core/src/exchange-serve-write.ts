import type { Database } from "./db.js";
import { readDeviceAnswers } from "./device-answers.js";
import { applySpacePage, goBackIfDue, newApplyPace, type VectorWork } from "./exchange-apply.js";
import { carriesContent, exchangeFilterHash, type PagePosition } from "./exchange-page.js";
import {
	ExchangePositionRefusedError,
	type ExchangeReading,
	type OpenedExchangeStream,
	openExchangeStream,
	readOlderPositionForPeer,
	readPositionForPeer,
	spaceStream,
} from "./exchange-positions.js";
import { saveRemovalsRead } from "./exchange-start-reading.js";
import type { SecretScanner } from "./secret-scanner.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { extractReplicationOps } from "./sync-replication.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { ReplicationOp } from "./types.js";

/*
 * The `write` request: the caller sends a page of its own log, and this device applies it as it
 * applies a page that it asked for. The answer says where the caller goes on. Nothing outside tests
 * calls this yet.
 */

/** A page that the caller built, and the place of this device's that it built it from. */
export interface WriteRequest {
	space: string;
	attempt: number;
	/** The caller's pairing with this device. */
	writerPairing: string;
	logId: string;
	from: { kind: "position" | "look_ahead" | "older"; value: string };
	ops: ReplicationOp[];
	positions: PagePosition[];
	/** Whether the caller's log goes on after the page. */
	more: boolean;
}

interface WriteServer {
	db: Database;
	localDeviceId: string;
	keysDir?: string;
	scanner?: SecretScanner;
	now?: () => number;
}

interface WriteAsked {
	peer: { deviceId: string; publicKey: string };
	/** This device's pairing with the peer. */
	pairingInstanceId: string;
}

/** Where the writer goes on. A field that doesn't apply is left out. */
export interface PlaceForWriter {
	attempt: number;
	position: string | null;
	look_ahead?: string;
	older_cursor?: string;
}

export function placeForWriter(
	db: Database,
	peerDeviceId: string,
	pairingInstanceId: string,
	space: string,
): PlaceForWriter {
	const of = { peerDeviceId, pairingInstanceId, stream: spaceStream(space) };
	const { attempt, position, lookAhead } = readPositionForPeer(db, of);
	const older = position === null ? readOlderPositionForPeer(db, of) : null;
	const place: PlaceForWriter = { attempt, position };
	if (lookAhead !== null) place.look_ahead = lookAhead;
	if (older !== null) place.older_cursor = older;
	return place;
}

export interface WriteResult extends VectorWork {
	/**
	 * `stale`: the page wasn't built from where this device is. `no`: it doesn't take the page any
	 * more. `full`: it can't note another waiting change. `later`: nothing can be stored now.
	 */
	answer: "stored" | "stale" | "full" | "later" | "no" | "invalid";
}

const nothingStored = (answer: WriteResult["answer"]): WriteResult => ({
	answer,
	upsertMemoryIds: [],
	deletedMemoryIds: [],
});

/**
 * The stream that a request of the writer is about, or null when something overtook the request.
 * Another log of the writer's starts the stream over.
 */
export function openForWriter(
	{ db }: Pick<WriteServer, "db">,
	{ peer, pairingInstanceId }: WriteAsked,
	{ space, attempt, logId }: Pick<WriteRequest, "space" | "attempt" | "logId">,
): { reading: ExchangeReading; saved: OpenedExchangeStream } | null {
	const stream = { peerDeviceId: peer.deviceId, pairingInstanceId, stream: spaceStream(space) };
	const deviceAnswers = readDeviceAnswers(db);
	// A late request changes nothing. Opening the stream for one with another log would start it over.
	if (attempt !== readPositionForPeer(db, stream).attempt) return null;
	const saved = openExchangeStream(db, stream, {
		writerLogId: logId,
		acceptFilterHash: exchangeFilterHash(db, peer.deviceId),
	});
	if (saved.attempt !== attempt) return null;
	const reading = { ...stream, deviceAnswers, attempt, savedPages: saved.savedPages };
	return { reading, saved };
}

/** The stream that the page is applied to, or null when it wasn't built from where this one is. */
function openForPage(server: WriteServer, asked: WriteAsked, request: WriteRequest) {
	const opened = openForWriter(server, asked, request);
	if (!opened) return null;
	const { position, lookAhead, olderCursor, snapshotPage } = opened.saved;
	const saved = { position, look_ahead: lookAhead, older: olderCursor };
	// A page that was built from anywhere else could pass over a change.
	if (saved[request.from.kind] !== request.from.value) return null;
	// While a start over is on its way, the page is one of the removals that it reads first.
	return { reading: opened.reading, startingOver: snapshotPage !== null };
}

/** As for a push: the sender is the peer that the channel admitted, under the key pinned here. */
export function writerApplyOptions(
	{ keysDir }: WriteServer,
	{ peer, pairingInstanceId }: WriteAsked,
) {
	const fingerprint = fingerprintPublicKey(peer.publicKey.trim());
	return {
		keysDir,
		peerDeviceId: peer.deviceId,
		activityPeerDeviceId: peer.deviceId,
		activitySource: "inbound" as const,
		activityOptions: { preserveError: true },
		inboundScopeValidation: { peerDeviceId: peer.deviceId, pinnedFingerprint: fingerprint },
		admittedPairing: pairingInstanceId,
		admittedFingerprint: fingerprint,
	};
}

const ANSWERS = {
	stored: "stored",
	refused: "no",
	list_full: "full",
	device_failed: "later",
} as const;

async function applyWritten(
	server: WriteServer,
	asked: WriteAsked,
	{
		request,
		reading,
		startingOver,
		admit,
		vectorWork,
	}: {
		request: WriteRequest;
		reading: ExchangeReading;
		startingOver: boolean;
		admit: () => boolean;
		vectorWork: VectorWork;
	},
): Promise<WriteResult> {
	const { db, localDeviceId, scanner, now } = server;
	const { ops, positions, more } = request;
	const applied = await applySpacePage(db, {
		reading,
		page: { ops, positions },
		localDeviceId,
		options: writerApplyOptions(server, asked),
		scanner,
		pace: newApplyPace(),
		now,
		startingOver,
		admit,
		vectorWork,
	});
	const { stopped, upsertMemoryIds, deletedMemoryIds } = applied;
	if (startingOver) saveRemovalsRead(db, applied.reading, { more, stopped });
	// Reading ahead has reached the end of what the caller has, or can't note another removal.
	if (stopped === "list_full" || (!stopped && !more)) goBackIfDue(db, reading);
	return { answer: ANSWERS[stopped ?? "stored"], upsertMemoryIds, deletedMemoryIds };
}

/**
 * Applies the caller's page. `admit` says whether this device may still take it, and is asked again
 * in every transaction that stores a part of it.
 */
export async function writeSpacePage(
	server: WriteServer,
	asked: WriteAsked,
	request: WriteRequest,
	admit: () => boolean,
): Promise<WriteResult> {
	const vectorWork: VectorWork = { upsertMemoryIds: [], deletedMemoryIds: [] };
	try {
		const opened = openForPage(server, asked, request);
		if (!opened) return nothingStored("stale");
		return await applyWritten(server, asked, { request, ...opened, admit, vectorWork });
	} catch (error) {
		// Batches that were stored stay, so any failure behind one is answered, with their work.
		const { upsertMemoryIds, deletedMemoryIds } = vectorWork;
		const storedSome = upsertMemoryIds.length > 0 || deletedMemoryIds.length > 0;
		const refused =
			error instanceof ExchangePositionRefusedError || error instanceof TransferPausedError;
		if (storedSome || refused) return { answer: "later", ...vectorWork };
		if (error instanceof Error && error.message === "exchange_space_page_invalid")
			return nothingStored("invalid");
		throw error;
	}
}

const isPosition = (value: unknown): value is PagePosition =>
	!!value &&
	typeof value === "object" &&
	typeof (value as PagePosition).after === "number" &&
	typeof (value as PagePosition).value === "string" &&
	((value as PagePosition).kind === "position" || (value as PagePosition).kind === "look_ahead");

/** The page of a request, or null when it isn't one. */
export function readWrittenPage(
	body: Record<string, unknown>,
): Pick<WriteRequest, "ops" | "positions" | "more"> | null {
	const { ops, positions, more } = body;
	if (!Array.isArray(ops) || !Array.isArray(positions) || typeof more !== "boolean") return null;
	const changes = extractReplicationOps({ ops });
	if (changes.length !== ops.length || !positions.every(isPosition)) return null;
	return { ops: changes, positions, more };
}

/** Whether any change of the page would store text, which a Space that waits doesn't take. */
export const writesContent = (ops: readonly ReplicationOp[]): boolean => ops.some(carriesContent);
