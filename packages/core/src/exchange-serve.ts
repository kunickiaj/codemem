import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { createPeerLimits } from "./exchange-limits.js";
import { readExchangeLog, startExchange } from "./exchange-log.js";
import { isRemovalNotice, type NoticePage } from "./exchange-notices.js";
import {
	carriesContent,
	nextSpacePage,
	type SpacePageContent,
	type SpaceReadFrom,
} from "./exchange-page.js";
import { spaceStream } from "./exchange-positions.js";
import {
	type CallerNoticePage,
	exchangeNotices,
	type NoticesRequest,
	recheckOwnList,
	SERVED_NOTICE_LIMIT,
} from "./exchange-serve-notices.js";
import { applyWrittenStart, readWrittenStart, recordReadLimit } from "./exchange-serve-start.js";
import {
	placeForWriter,
	readWrittenPage,
	writeSpacePage,
	writesContent,
} from "./exchange-serve-write.js";
import { nextSnapshotPage, startSpaceOver } from "./exchange-start-over.js";
import { startForWriter } from "./exchange-start-reading.js";
import { noteMemoriesServed, noteRowsRead, owesStartOver } from "./exchange-unsent.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { followsProjectRecords, loadProjectSpaceRules } from "./project-space-send.js";
import type { SecretScanner } from "./secret-scanner.js";
import { loadSpaceHolds } from "./space-content-hold.js";
import { SyncEntryTooLargeError } from "./sync-entry-size.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	extractReplicationOps,
	prepareReply,
	type ReplyRevision,
	watchSending,
} from "./sync-replication.js";
import { parseSyncScopeRequest } from "./sync-scope-protocol.js";

/*
 * What a device answers on the single exchange. The channel has authenticated the peer before a
 * request gets here, and the same code answers over direct and relay. Nothing outside tests calls
 * this yet.
 */

/** The most that the channel carries in one request. */
export const REQUEST_BODY_LIMIT = 1024 * 1024;
export const AUTHORIZE_BODY_LIMIT = 128 * 1024;
export const AUTHORIZE_SPACE_LIMIT = 500;
const ID_LENGTH = 256;
/** A sealed position has 424 characters. */
const POSITION_LENGTH = 1024;

/** `removals_only`: both devices are members, but the content of the Space waits. */
export type SpaceAccess = "no" | "removals_only" | "ready";

/** The device that the channel admitted, and the key it proved. */
export interface ExchangePeer {
	deviceId: string;
	publicKey: string;
	/** Set by a direct connection. Only over one do rows of other devices go out. */
	direct?: boolean;
}

export interface ExchangeReply {
	status: number;
	body: Record<string, unknown>;
}

export interface ExchangeAnswer extends ExchangeReply {
	/** Run it right before the reply is written. It returns what goes out instead, or null. */
	recheck?: () => ExchangeReply | null;
	/** Call once the reply is written or its connection ends. */
	release?: () => void;
	/** Memories that the request removed here. Their vectors have to go too. */
	deletedMemoryIds?: number[];
	/** Memories that the request stored here. They need vectors. */
	upsertMemoryIds?: number[];
}

export interface ExchangeServerOptions {
	db: Database;
	localDeviceId: string;
	localPublicKey: string;
	keysDir?: string;
	scanner?: SecretScanner;
	/** A clock in milliseconds, for the time limits of pages and requests. */
	now?: () => number;
	/** Sources of an older Space setup whose snapshots this server holds back. */
	legacySourceScopes?: ReadonlySet<string>;
	/** The time of day, for how often a device may start over. */
	today?: () => Date;
}

interface Server extends ExchangeServerOptions {
	/** Who may exchange a Space with this device, by the coordinator's records. */
	access: (scopeId: string, peer: ExchangePeer) => SpaceAccess;
	mayReadRecords: (peerDeviceId: string) => boolean;
}

interface Asked {
	peer: ExchangePeer;
	/** This device's pairing with the peer. */
	pairingInstanceId: string;
	body: Uint8Array;
}

const ok = (body: Record<string, unknown>): ExchangeReply => ({ status: 200, body });
const failed = (status: number, error: string): ExchangeReply => ({ status, body: { error } });
const unauthorized = () => failed(401, "unauthorized");
const invalid = () => failed(400, "invalid_request");

/** Who may exchange a Space with this device. The calling side asks the same. */
export function coordinatorSpaceAccess({
	db,
	localDeviceId,
	localPublicKey,
}: Pick<ExchangeServerOptions, "db" | "localDeviceId" | "localPublicKey">) {
	return (scopeId: string, peer: ExchangePeer): SpaceAccess => {
		const allowed = parseSyncScopeRequest(scopeId, true, {
			db,
			localDeviceId,
			localSigningPublicKey: localPublicKey,
			peerDeviceId: peer.deviceId,
			authenticatedPeerSigningKey: peer.publicKey,
		});
		if (!allowed.ok) return "no";
		const config = readCoordinatorSyncConfig();
		if (loadSpaceHolds(db, config)(scopeId) !== null) return "removals_only";
		const rules = loadProjectSpaceRules(db, config);
		return followsProjectRecords(rules, scopeId) && !rules.confirmed ? "removals_only" : "ready";
	};
}

/** This device's pairing with the peer, while it still pins the key that the channel proved. */
export function pinnedPairing(db: Database, peer: ExchangePeer): string | null {
	const pin = db
		.prepare("SELECT public_key, pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?")
		.get(peer.deviceId) as
		| { public_key: string | null; pinned_fingerprint: string | null }
		| undefined;
	const publicKey = pin?.public_key?.trim();
	if (!publicKey || publicKey !== peer.publicKey.trim()) return null;
	if (fingerprintPublicKey(publicKey) !== pin?.pinned_fingerprint?.trim()) return null;
	return readPairingInstanceId(db, peer.deviceId);
}

function parseBody(body: Uint8Array): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

const isText = (value: unknown, length: number): value is string =>
	typeof value === "string" && value !== "" && value === value.trim() && value.length <= length;

function spaceList(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length > AUTHORIZE_SPACE_LIMIT) return null;
	if (!value.every((space) => isText(space, ID_LENGTH))) return null;
	return new Set(value).size === value.length ? (value as string[]) : null;
}

function authorizedSpace(server: Server, asked: Asked, space: string) {
	const answer = server.access(space, asked.peer);
	if (answer === "no") return { space, answer };
	return { space, answer, ...placeOf(server, asked, space) };
}

/** Where the peer goes on when it writes to this device, also with a start over. */
function placeOf(server: Server, { peer, pairingInstanceId }: Asked, space: string) {
	const of = { peerDeviceId: peer.deviceId, pairingInstanceId, stream: spaceStream(space) };
	const now = server.today?.() ?? new Date();
	return {
		...placeForWriter(server.db, peer.deviceId, pairingInstanceId, space),
		...startForWriter(server.db, of, { direct: peer.direct === true, now }),
	};
}

/** It only reads, so a peer can't make this device work by asking again. */
function authorize(server: Server, asked: Asked): ExchangeAnswer {
	if (asked.body.byteLength > AUTHORIZE_BODY_LIMIT) return failed(413, "payload_too_large");
	const spaces = spaceList(parseBody(asked.body)?.spaces);
	if (!spaces) return invalid();
	const answer = () =>
		ok({
			log_id: readExchangeLog(server.db).logId,
			// The caller seals the positions of the pages it writes to this pairing, so that they also
			// hold when this device asks for the same pages.
			pairing_instance_id: asked.pairingInstanceId,
			supports: Object.keys(HANDLERS),
			spaces: spaces.map((space) => authorizedSpace(server, asked, space)),
		});
	const prepared = answer();
	return {
		...prepared,
		recheck: () => {
			if (pinnedPairing(server.db, asked.peer) !== asked.pairingInstanceId) return unauthorized();
			const current = answer();
			return JSON.stringify(current) === JSON.stringify(prepared) ? null : current;
		},
	};
}

/** Where the reader goes on from. Undefined when the request names it more than once, or badly. */
function readFrom(body: Record<string, unknown>): SpaceReadFrom | null | undefined {
	const named = (
		[
			["position", body.position],
			["look_ahead", body.look_ahead],
			["older", body.older_cursor],
		] as const
	).filter(([, value]) => value !== undefined);
	const [first] = named;
	if (!first) return null;
	const [kind, value] = first;
	// An earlier release's position holds the entry's ID as it is, whatever its length.
	const length = kind === "older" ? REQUEST_BODY_LIMIT : POSITION_LENGTH;
	return named.length === 1 && isText(value, length) ? { kind, value } : undefined;
}

function readRequest(body: Record<string, unknown> | null) {
	if (!body) return null;
	const { space, attempt, pairing_instance_id: readerPairing, removals_only = false } = body;
	const from = readFrom(body);
	if (!isText(space, ID_LENGTH) || !isText(readerPairing, ID_LENGTH)) return null;
	if (!Number.isSafeInteger(attempt) || (attempt as number) < 0 || from === undefined) return null;
	if (typeof removals_only !== "boolean") return null;
	return { space, attempt: attempt as number, readerPairing, from, removalsOnly: removals_only };
}

/** The page without the content that may no longer go, and without any place at or after it. */
function cutPage(page: SpacePageContent, revision: Exclude<ReplyRevision, null>): SpacePageContent {
	const kept = new Set(revision === "hold" ? [] : revision.ops);
	const mayGo = (op: SpacePageContent["ops"][number]) => kept.has(op) || !carriesContent(op);
	const cut = page.ops.findIndex((op) => !mayGo(op));
	const positions = page.positions.filter((position) => position.after <= cut);
	return { ...page, ops: page.ops.filter(mayGo), positions, more: true };
}

const pageBody = (
	echo: Record<string, unknown>,
	{ ops, positions, more, heldBack }: SpacePageContent,
) => ok({ answer: "page", ...echo, ops, positions, more, held_back: heldBack });

/** What a reader that starts over asks for: the start, or a page of the rows. */
type Starting = { start: true } | { mark: string; page: string; others: boolean };

/** Undefined when the request is no part of a start over, null when it asks for it badly. */
function readStarting(body: Record<string, unknown>): Starting | null | undefined {
	const { start_over: start, snapshot } = body;
	if (start === undefined && snapshot === undefined) return undefined;
	if (readFrom(body) !== null || (start !== undefined && snapshot !== undefined)) return null;
	if (start !== undefined) return start === true ? { start } : null;
	if (!snapshot || typeof snapshot !== "object") return null;
	const { mark, page, others = false } = snapshot as Record<string, unknown>;
	if (!isText(mark, POSITION_LENGTH) || !isText(page, REQUEST_BODY_LIMIT)) return null;
	return typeof others === "boolean" ? { mark, page, others } : null;
}

interface StartingAsked {
	asked: Asked;
	request: NonNullable<ReturnType<typeof readRequest>>;
	starting: Starting;
}

function startingOver(server: Server, { asked, request, starting }: StartingAsked): ExchangeAnswer {
	const { peer, pairingInstanceId } = asked;
	const { space, attempt, readerPairing } = request;
	const { db, localDeviceId, keysDir, legacySourceScopes, today = () => new Date() } = server;
	const echo = { space, attempt };
	const no = () => ok({ answer: "no", ...echo });
	const of = {
		scopeId: space,
		writer: { deviceId: localDeviceId, pairingInstanceId },
		reader: { deviceId: peer.deviceId, pairingInstanceId: readerPairing },
		keysDir,
		legacySourceScopes,
	};
	const direct = peer.direct === true;
	const stillRefused = () => {
		if (pinnedPairing(db, peer) !== pairingInstanceId) return unauthorized();
		return server.access(space, peer) === "no" ? no() : null;
	};
	if ("start" in starting) {
		const started = startSpaceOver(db, of, { now: today() });
		// `later` without a Space ends the caller's pass. This one is only about this Space.
		const answer = started.answer === "later" ? { answer: "start_later" } : started;
		return { ...ok({ ...answer, ...echo }), recheck: stillRefused };
	}
	const wait = () => ok({ answer: "wait", ...echo });
	if (starting.others && !direct) return no();
	if (server.access(space, peer) !== "ready") return wait();
	const changed = watchSending(db, peer.deviceId);
	const page = nextSnapshotPage(db, { ...of, ...starting });
	return {
		...ok({ ...page, ...echo }),
		recheck: () => {
			const refused = stillRefused();
			if (refused || page.answer !== "snapshot_page") return refused;
			if (server.access(space, peer) !== "ready") {
				const { mark, page: asked } = page;
				return ok({ answer: "wait", mark, page: asked, ...echo });
			}
			// The reader goes on after a page, so a page that may have changed is made again.
			const again = changed() ? nextSnapshotPage(db, { ...of, ...starting }) : null;
			const going = again ?? page;
			if (going.answer === "snapshot_page") {
				noteMemoriesServed(db, peer.deviceId, space, going.items);
				const { others } = starting;
				const owed = { peerDeviceId: peer.deviceId, scopeId: space, writerDeviceId: localDeviceId };
				noteRowsRead(db, { ...owed, others });
			}
			return again && ok({ ...again, ...echo });
		},
	};
}

function read(server: Server, asked: Asked): ExchangeAnswer {
	const { peer, pairingInstanceId } = asked;
	const body = parseBody(asked.body);
	const request = readRequest(body);
	if (!body || !request) return invalid();
	const starting = readStarting(body);
	if (starting === null) return invalid();
	const { space, attempt, readerPairing, from, removalsOnly } = request;
	const { db, localDeviceId, keysDir, now } = server;
	const echo = { space, attempt };
	const no = () => ok({ answer: "no", ...echo });
	if (server.access(space, peer) === "no") return no();
	if (starting) return startingOver(server, { asked, request, starting });
	const stillRefused = () => {
		if (pinnedPairing(db, peer) !== pairingInstanceId) return unauthorized();
		return server.access(space, peer) === "no" ? no() : null;
	};
	// Made before the changes are read, so that it sees what changes from then on.
	const reply = prepareReply(db, { peerDeviceId: peer.deviceId, localDeviceId });
	const page = nextSpacePage(db, {
		scopeId: space,
		writer: { deviceId: localDeviceId, pairingInstanceId },
		reader: { deviceId: peer.deviceId, pairingInstanceId: readerPairing },
		from,
		removalsOnly,
		keysDir,
		now,
	});
	if (page.answer !== "page") return { ...ok({ ...page, ...echo }), recheck: stillRefused };
	reply.carries({ ops: page.ops, options: {} });
	// A start of the peer's own would bring memories that were left out of what was written to it.
	const owed = owesStartOver(db, {
		peerDeviceId: peer.deviceId,
		scopeId: space,
		writerDeviceId: localDeviceId,
		direct: peer.direct === true,
		now: server.today?.() ?? new Date(),
	});
	const about = owed ? { ...echo, start_again: true } : echo;
	return {
		...pageBody(about, page),
		recheck: () => {
			const refused = stillRefused();
			if (refused) return refused;
			const revision = reply.revision();
			return revision && pageBody(about, cutPage(page, revision));
		},
	};
}

/** A page of the caller's log. It is applied as a page that this device asked for. */
/** A start over that the caller takes for this device: its start, or a page of its rows. */
async function writeStart(
	server: Server,
	asked: Asked,
	body: Record<string, unknown>,
): Promise<ExchangeAnswer> {
	const { peer, pairingInstanceId } = asked;
	const request = readRequest(body);
	const part = readWrittenStart(body);
	const logId = body.log_id;
	if (!request || request.from || !part || !isText(logId, ID_LENGTH)) return invalid();
	const { space, attempt } = request;
	const no = () => ok({ answer: "no", space });
	const pinned = () => pinnedPairing(server.db, peer) === pairingInstanceId;
	if (server.access(space, peer) === "no") return no();
	const admit = () => pinned() && server.access(space, peer) === "ready";
	const answer = await applyWrittenStart(server, {
		peer,
		pairingInstanceId,
		space,
		attempt,
		logId,
		part,
		admit,
	});
	const refused = () => {
		if (!pinned()) return unauthorized();
		return server.access(space, peer) === "no" ? no() : null;
	};
	return { ...ok({ answer, space, ...placeOf(server, asked, space) }), recheck: refused };
}

async function write(server: Server, asked: Asked): Promise<ExchangeAnswer> {
	const { peer, pairingInstanceId } = asked;
	const body = parseBody(asked.body);
	if (body && (body.start !== undefined || body.snapshot !== undefined))
		return writeStart(server, asked, body);
	const request = readRequest(body);
	const page = body && readWrittenPage(body);
	const logId = body?.log_id;
	if (!request?.from || !page || !isText(logId, ID_LENGTH)) return invalid();
	const { space, attempt, readerPairing: writerPairing, from } = request;
	const echo = { space };
	const no = () => ok({ answer: "no", ...echo });
	const pinned = () => pinnedPairing(server.db, peer) === pairingInstanceId;
	// Content waits in a Space that only takes removals, as it does in a page read from there.
	const hasContent = writesContent(page.ops);
	const admits = () => {
		const access = server.access(space, peer);
		return access === "ready" || (access === "removals_only" && !hasContent);
	};
	if (server.access(space, peer) === "no") return no();
	if (!admits()) return ok({ answer: "removals_only", ...echo });
	const written = { space, attempt, writerPairing, logId, from, ...page };
	const { answer, upsertMemoryIds, deletedMemoryIds } = await writeSpacePage(
		server,
		asked,
		written,
		() => pinned() && admits(),
	);
	if (answer === "invalid") return invalid();
	const refused = () => {
		if (!pinned()) return unauthorized();
		return server.access(space, peer) === "no" ? no() : null;
	};
	// An answer that says no says nothing more, as for a page that is asked for.
	const reply = answer === "no" ? no() : ok({ answer, ...echo, ...placeOf(server, asked, space) });
	return { ...reply, upsertMemoryIds, deletedMemoryIds, recheck: refused };
}

const isAttempt = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 0;

/** The caller's page of notices, which may only hold its own removals. */
function callerPage(value: unknown, peer: ExchangePeer): CallerNoticePage | null {
	if (!value || typeof value !== "object") return null;
	const { ops, position, from, log_id: logId, attempt } = value as Record<string, unknown>;
	if (!Array.isArray(ops) || ops.length > SERVED_NOTICE_LIMIT) return null;
	if (!isText(position, POSITION_LENGTH) || !isText(logId, ID_LENGTH)) return null;
	if (!(from === null || isText(from, POSITION_LENGTH)) || !isAttempt(attempt)) return null;
	const notices = extractReplicationOps({ ops });
	const ownRemovals = notices.every(
		(op) =>
			op.device_id === peer.deviceId && op.clock_device_id === peer.deviceId && isRemovalNotice(op),
	);
	if (notices.length !== ops.length || !ownRemovals) return null;
	return { ops: notices, position, from, logId, attempt };
}

function readNoticesRequest(
	body: Record<string, unknown> | null,
	peer: ExchangePeer,
): NoticesRequest | null {
	if (!body) return null;
	const { pairing_instance_id: readerPairing, position = null, applied = null } = body;
	const { restart = false } = body;
	if (!isText(readerPairing, ID_LENGTH) || typeof restart !== "boolean") return null;
	const isPlace = (place: unknown): place is string | null =>
		place === null || isText(place, POSITION_LENGTH);
	if (!isPlace(position) || !isPlace(applied)) return null;
	const asks = { readerPairing, position, applied, restart };
	if (body.page === undefined) return { ...asks, page: null };
	// A page was built from the place that a restart forgets.
	const page = restart ? null : callerPage(body.page, peer);
	return page && { ...asks, page };
}

/** The pairing and this device's own notices are decided again before the answer is written. */
function notices(server: Server, asked: Asked): ExchangeAnswer {
	const request = readNoticesRequest(parseBody(asked.body), asked.peer);
	if (!request) return invalid();
	const { list, read, attempts, deletedMemoryIds } = exchangeNotices(server, asked, request);
	if (list.answer === "not_paired") return unauthorized();
	const answer = (own: NoticePage) => ok({ answer: "notices", list: own, read, attempts });
	return {
		...answer(list),
		deletedMemoryIds,
		recheck: () => {
			if (pinnedPairing(server.db, asked.peer) !== asked.pairingInstanceId) return unauthorized();
			const current = recheckOwnList(server, asked, request, list);
			return current && answer(current);
		},
	};
}

type Handler = (server: Server, asked: Asked) => ExchangeAnswer | Promise<ExchangeAnswer>;

const HANDLERS: Record<string, Handler> = {
	authorize,
	read,
	write,
	notices,
};

/** What the handler of this kind answers, or why there is none. */
async function answerOf(server: Server, asked: Asked, kind: string): Promise<ExchangeAnswer> {
	if (asked.body.byteLength > REQUEST_BODY_LIMIT) return failed(413, "payload_too_large");
	const handler = Object.hasOwn(HANDLERS, kind) ? HANDLERS[kind] : undefined;
	if (!handler) return ok({ answer: "unsupported" });
	try {
		return await handler(server, asked);
	} catch (error) {
		if (!(error instanceof SyncEntryTooLargeError)) throw error;
		return { status: 409, body: error.toResponseBody() };
	}
}

export type ExchangeServer = ReturnType<typeof createExchangeServer>;

/**
 * Answers requests. Make one per store and keep it, because the limits live in it.
 * Whoever calls it turns an unexpected error into a refusal.
 */
export function createExchangeServer(options: ExchangeServerOptions) {
	const clock = options.now ?? (() => performance.now());
	const server: Server = {
		...options,
		access: coordinatorSpaceAccess(options),
		mayReadRecords: recordReadLimit(clock),
	};
	const take = createPeerLimits(clock);
	// Both write once per store. No request has to write for them.
	startExchange(server.db);
	readExchangeLog(server.db);
	return async (peer: ExchangePeer, kind: string, body: Uint8Array): Promise<ExchangeAnswer> => {
		const pairingInstanceId = pinnedPairing(server.db, peer);
		if (!pairingInstanceId) return unauthorized();
		// Every request counts. For `later` nothing more is read or changed, and the caller asks again
		// in a later pass.
		const release = take(peer.deviceId);
		if (!release) return ok({ answer: "later" });
		try {
			return { ...(await answerOf(server, { peer, pairingInstanceId, body }, kind)), release };
		} catch (error) {
			release();
			throw error;
		}
	};
}
