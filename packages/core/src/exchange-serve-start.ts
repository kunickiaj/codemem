import type { Database } from "./db.js";
import { ExchangePositionRefusedError, spaceStream } from "./exchange-positions.js";
import { openForWriter } from "./exchange-serve-write.js";
import {
	applyRowsPageWithCurrentRecords,
	type RowsPageToApply,
	readRowsPage,
} from "./exchange-start-apply.js";
import { acceptStart, type StartedAnswer, startForWriter } from "./exchange-start-reading.js";
import type { SecretScanner } from "./secret-scanner.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { TransferPausedError } from "./transfer-paused.js";

/*
 * The two kinds of `write` that belong to a start over which the writer takes for this device: the
 * start that it offers, and a page of its rows. The removals between them are written as pages of
 * its log. This device saves where the start stands, as for one that it reads itself. Nothing
 * outside tests calls this yet.
 */

const RECORD_READS_PER_PEER = 10;
const RECORD_READS_WINDOW_MS = 60 * 60 * 1000;

/**
 * Says whether the Project records may be read again for a peer's rows. The peer decides how often
 * a row of its is refused, so this device decides how often that reaches the coordinator.
 */
export function recordReadLimit(clock: () => number) {
	const reads = new Map<string, number[]>();
	return (peerDeviceId: string): boolean => {
		const now = clock();
		const recent = (reads.get(peerDeviceId) ?? []).filter(
			(at) => now - at < RECORD_READS_WINDOW_MS,
		);
		if (recent.length >= RECORD_READS_PER_PEER) return false;
		reads.set(peerDeviceId, [...recent, now]);
		return true;
	};
}

interface StartServer {
	db: Database;
	localDeviceId: string;
	keysDir?: string;
	scanner?: SecretScanner;
	today?: () => Date;
	mayReadRecords: (peerDeviceId: string) => boolean;
}

export interface StartWritten {
	peer: { deviceId: string; publicKey: string; direct?: boolean };
	/** This device's pairing with the peer. */
	pairingInstanceId: string;
	space: string;
	attempt: number;
	logId: string;
	part: WrittenStart;
	/** Whether this device may still take text in the Space from this peer. */
	admit: () => boolean;
}

export type WrittenStart =
	| { kind: "start"; started: StartedAnswer; others: boolean }
	| {
			kind: "rows";
			step: { others: boolean; mark: string; page: string };
			answer: RowsPageToApply["answer"];
	  };

type StartWriteAnswer = "started" | "start_later" | "stored" | "stale" | "wait" | "removals_only";

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

function readStart(value: Record<string, unknown>): WrittenStart | null {
	const { mark, removals_from, page, others_page, others } = value;
	if (!isText(mark) || !isText(removals_from) || !isText(page) || !isText(others_page)) return null;
	if (typeof others !== "boolean") return null;
	return { kind: "start", started: { mark, removals_from, page, others_page }, others };
}

function readRows(value: Record<string, unknown>): WrittenStart | null {
	const { mark, page, others, items, next, renewed_mark: renewed } = value;
	if (!isText(mark) || !isText(page) || typeof others !== "boolean") return null;
	const answer = readRowsPage({ items, next, mark: renewed });
	return answer && { kind: "rows", step: { others, mark, page }, answer };
}

/** The part of a `write` body that belongs to a start over, or null when it is asked badly. */
export function readWrittenStart({
	start,
	snapshot,
}: Record<string, unknown>): WrittenStart | null {
	if (start !== undefined && snapshot !== undefined) return null;
	const value = start ?? snapshot;
	if (!value || typeof value !== "object") return null;
	return (start === undefined ? readRows : readStart)(value as Record<string, unknown>);
}

/** Whether the request is about what this device waits for, and over a connection that may bring it. */
function isAwaited(server: StartServer, request: StartWritten): boolean {
	const { peer, pairingInstanceId, space, part } = request;
	const of = { peerDeviceId: peer.deviceId, pairingInstanceId, stream: spaceStream(space) };
	const now = server.today?.() ?? new Date();
	const { starting } = startForWriter(server.db, of, { direct: peer.direct === true, now });
	// A new start over the peer's own rows is taken at any time, as for an answer that says one is due.
	// One over the rows of others is taken while they are still to come, also in the middle of them.
	if (part.kind === "start")
		return (
			!part.others ||
			starting === "others" ||
			(typeof starting === "object" && starting.others === true)
		);
	if (typeof starting !== "object") return false;
	const { mark, page, others } = part.step;
	return starting.mark === mark && starting.page === page && starting.others === others;
}

async function storeRows(
	server: StartServer,
	request: StartWritten & { part: { kind: "rows" } },
): Promise<StartWriteAnswer> {
	const { db, localDeviceId, keysDir, scanner } = server;
	const { peer, pairingInstanceId, part, admit } = request;
	if (!admit()) return "removals_only";
	const opened = openForWriter(server, request, request);
	if (!opened) return "stale";
	const sender = {
		deviceId: peer.deviceId,
		fingerprint: fingerprintPublicKey(peer.publicKey.trim()),
		pairingInstanceId,
	};
	const input: RowsPageToApply = {
		reading: opened.reading,
		localDeviceId,
		step: part.step,
		answer: part.answer,
		options: { authorCheck: { localDeviceId, sender } },
		scanner,
		direct: peer.direct === true,
		admit,
	};
	const mayRead = () => server.mayReadRecords(peer.deviceId);
	const applied = await applyRowsPageWithCurrentRecords(db, input, { keysDir, mayRead });
	return applied.stopped ? "wait" : "stored";
}

function takeStart(
	server: StartServer,
	request: StartWritten & { part: { kind: "start" } },
): StartWriteAnswer {
	const { started, others } = request.part;
	const opened = openForWriter(server, request, request);
	if (!opened) return "stale";
	const now = server.today?.() ?? new Date();
	const taken = acceptStart(server.db, opened.reading, started, { others, now });
	return taken === "later" ? "start_later" : "started";
}

export async function applyWrittenStart(
	server: StartServer,
	request: StartWritten,
): Promise<StartWriteAnswer> {
	if (!isAwaited(server, request)) return "stale";
	const { part } = request;
	try {
		if (part.kind === "start") return takeStart(server, { ...request, part });
		return await storeRows(server, { ...request, part });
	} catch (error) {
		// This device's records don't allow the rows yet, so the same page is asked for again.
		if (error instanceof TransferPausedError) return "wait";
		// Something overtook the request, or this device may no longer take the rows.
		if (error instanceof ExchangePositionRefusedError)
			return request.admit() ? "stale" : "removals_only";
		throw error;
	}
}
