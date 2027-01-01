import type { Database } from "./db.js";
import { type ApplyPace, newApplyPace } from "./exchange-apply.js";
import { mustStartOverWithEveryPeer, readExchangeLog, startExchange } from "./exchange-log.js";
import {
	ask,
	ExchangeRequestError,
	type ExchangeSend,
	encodeRequest,
	type PassEnd,
	PassEndedError,
	type PassLink,
	SendFailedError,
} from "./exchange-pass-link.js";
import { exchangeNoticeLists } from "./exchange-pass-notices.js";
import {
	type AuthorizedSpace,
	type PassRun,
	readSpace,
	type StreamOutcome,
	spaceStep,
	writeSpace,
} from "./exchange-pass-space.js";
import { readWritersStart } from "./exchange-pass-write-start.js";
import { startOverWithEveryPeer } from "./exchange-positions.js";
import {
	AUTHORIZE_BODY_LIMIT,
	AUTHORIZE_SPACE_LIMIT,
	coordinatorSpaceAccess,
	type ExchangePeer,
	pinnedPairing,
	type SpaceAccess,
} from "./exchange-serve.js";
import { loadProjectSpaceRules } from "./project-space-send.js";
import { cleanUpReceivedCopies } from "./received-copy-cleanup.js";
import { listActiveSpaceIds, spaceRecordsMark } from "./scope-membership-cache-read.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import type { SecretScanner } from "./secret-scanner.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

/*
 * One pass of the single exchange with one peer: authorize, the cleanup after lost access, cleanup
 * notices both ways, and then the Spaces, each read and written. Nothing outside tests calls this
 * yet.
 */

/** A Space whose page this device refused isn't read again for this long. */
export const REFUSED_SPACE_WAIT_MS = 60 * 60_000;

/** What passes with all peers remember between them. It is lost on restart. */
export interface ExchangeMemory {
	/** When each peer's Space last had its turn, as a count of turns. */
	turns: Map<string, number>;
	turn: number;
	/** When this device last refused a page of the Space. */
	refused: Map<string, number>;
}

export const newExchangeMemory = (): ExchangeMemory => ({
	turns: new Map(),
	turn: 0,
	refused: new Map(),
});

export interface ExchangePassOptions {
	db: Database;
	localDeviceId: string;
	localPublicKey: string;
	/** The peer, under the key that the transport makes it prove. */
	peer: ExchangePeer;
	send: ExchangeSend;
	/** Keep one per process. */
	memory: ExchangeMemory;
	keysDir?: string;
	scanner?: SecretScanner;
	/** A clock in milliseconds. */
	now?: () => number;
	/** Nothing is sent from this time on, by the clock of `now`. */
	deadline?: number;
	/** Whether the caller may still contact the peer. Asked before and while each request goes. */
	maySend?: () => boolean;
	/** Reads this device's Project records again when the last read is too old. A throw fails the Space. */
	rereadRecords?: () => Promise<void>;
}

export interface ExchangePassResult {
	/** Null when the pass did everything that it does. */
	ended: PassEnd | null;
	notices: StreamOutcome | null;
	/** The Spaces that had their turn. `error` says why one failed. */
	spaces: { space: string; in: StreamOutcome; out: StreamOutcome; error?: string }[];
	/** How the Space had been read that the pass ended in, if it ended while the Space was written. */
	cutOff?: { in: StreamOutcome; error?: string };
	/** Changes that the pass stored here, and changes of this device that the peer is past. */
	opsIn: number;
	opsOut: number;
	/** Memories that the pass stored or removed here, for the search index. */
	upsertMemoryIds: number[];
	deletedMemoryIds: number[];
}

/** A peer decides how many pages it sends, so it mustn't decide how often records are read. */
const RECORD_READS_PER_PASS = 10;

const keyOf = (peer: ExchangePeer, space: string) => `${peer.deviceId}\0${space}`;

/** By this device's records, the Spaces that it shares with the peer. */
function sharedSpaces(db: Database, access: (space: string) => SpaceAccess): Map<string, string> {
	const shared = new Map<string, SpaceAccess>();
	for (const space of listActiveSpaceIds(db)) {
		if (space === LOCAL_DEFAULT_SCOPE_ID) continue;
		const answer = access(space);
		if (answer !== "no") shared.set(space, answer);
	}
	return shared;
}

/** The Spaces to name, those that waited longest first, and as many as one request holds. */
function spacesToName(shared: Iterable<string>, { peer, memory }: ExchangePassOptions): string[] {
	const turn = (space: string) => memory.turns.get(keyOf(peer, space)) ?? 0;
	const spaces = [...shared].sort((a, b) => turn(a) - turn(b)).slice(0, AUTHORIZE_SPACE_LIMIT);
	while (encodeRequest({ spaces }).byteLength > AUTHORIZE_BODY_LIMIT) spaces.pop();
	return spaces;
}

/** A Space that the peer denied had its turn too. Without it, it is named again before others. */
function takeDeniedTurns(
	{ memory, peer }: ExchangePassOptions,
	named: string[],
	authorized: AuthorizedSpace[],
): void {
	const shared = new Set(authorized.map(({ space }) => space));
	for (const space of named)
		if (!shared.has(space)) memory.turns.set(keyOf(peer, space), ++memory.turn);
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

function readSpaceAnswer(value: unknown): [string, AuthorizedSpace | null] {
	const answered = (value ?? {}) as Record<string, unknown>;
	const { space, answer, attempt, position, look_ahead, older_cursor } = answered;
	if (!isText(space)) throw new PassEndedError("protocol");
	if (answer === "no") return [space, null];
	const known = answer === "ready" || answer === "removals_only";
	const sealed = (at: unknown) => at === undefined || isText(at);
	if (!known || !Number.isSafeInteger(attempt) || !(position === null || isText(position)))
		throw new PassEndedError("protocol");
	if (!sealed(look_ahead) || !sealed(older_cursor)) throw new PassEndedError("protocol");
	const saved = { attempt, position, look_ahead, older_cursor } as AuthorizedSpace["place"];
	const place = { ...saved, ...readWritersStart(answered) };
	return [space, { space, answer, place }];
}

/** What the peer says about the Spaces, and what the later requests need to know of it. */
function readAuthorization(reply: Record<string, unknown>, spaces: readonly string[]) {
	const { log_id: peerLogId, pairing_instance_id: peerPairingInstanceId } = reply;
	if (!isText(peerLogId) || !isText(peerPairingInstanceId) || !Array.isArray(reply.spaces))
		throw new PassEndedError("protocol");
	// One answer for each Space that was named, and none for another. The count comes first, so that
	// a longer answer isn't read at all.
	if (reply.spaces.length !== spaces.length) throw new PassEndedError("protocol");
	const answers = new Map(reply.spaces.map(readSpaceAnswer));
	if (answers.size !== spaces.length || spaces.some((space) => !answers.has(space)))
		throw new PassEndedError("protocol");
	const authorized = spaces.map((space) => answers.get(space)).filter((space) => !!space);
	return { peerLogId, peerPairingInstanceId, authorized };
}

/** One Space's turn: the peer's changes first, then this device's. */
async function exchangeSpace(
	{ options: { memory, peer, now }, result }: Pass,
	run: PassRun,
	space: AuthorizedSpace,
): Promise<ExchangePassResult["spaces"][number]> {
	const key = keyOf(peer, space.space);
	memory.turns.set(key, ++memory.turn);
	const refusedAt = memory.refused.get(key);
	const resting = refusedAt !== undefined && now() - refusedAt < REFUSED_SPACE_WAIT_MS;
	const read = resting
		? { outcome: "refused" as const }
		: await spaceStep(() => readSpace(run, space));
	if (!resting && run.refusedHere.has(space.space)) memory.refused.set(key, now());
	else if (!resting) memory.refused.delete(key);
	const written = await spaceStep(() => writeSpace(run, space)).catch((error: unknown) => {
		result.cutOff = { in: read.outcome, ...(read.error && { error: read.error }) };
		throw error;
	});
	const error = read.error ?? written.error;
	return { space: space.space, in: read.outcome, out: written.outcome, ...(error && { error }) };
}

const isDeadline = (error: unknown) => error instanceof PassEndedError && error.end === "deadline";

interface Pass {
	options: ExchangePassOptions & { now: () => number };
	link: PassLink;
	access: (space: string) => SpaceAccess;
	result: ExchangePassResult;
}

function passRun(
	{ options, link, access, result }: Pass,
	peerSide: Pick<PassRun, "peerLogId" | "peerPairingInstanceId">,
): PassRun {
	const { db, localDeviceId, keysDir, scanner, peer } = options;
	const pinnedFingerprint = fingerprintPublicKey(peer.publicKey.trim());
	return {
		...peerSide,
		link,
		db,
		localDeviceId,
		keysDir,
		scanner,
		logId: readExchangeLog(db).logId,
		access,
		rereadRecords: options.rereadRecords ?? (async () => {}),
		// As for a pull: the sender is the peer that the transport admitted, under the pinned key.
		inbound: {
			keysDir,
			activityPeerDeviceId: peer.deviceId,
			activityOptions: { preserveError: true },
			inboundScopeValidation: { peerDeviceId: peer.deviceId, pinnedFingerprint },
			admittedPairing: link.pairingInstanceId,
			admittedFingerprint: pinnedFingerprint,
		},
		pace: newApplyPace() satisfies ApplyPace,
		counts: result,
		upsertMemoryIds: result.upsertMemoryIds,
		deletedMemoryIds: result.deletedMemoryIds,
		refusedHere: new Set(),
		direct: peer.direct === true,
		recordReads: RECORD_READS_PER_PASS,
	};
}

/**
 * Takes the Spaces in turn. Content can start to wait on the way, because this device's records got
 * too old and couldn't be read again. Those Spaces keep their place for the next pass. When nothing
 * else had a turn, all turns count, so that removals still reach every Space.
 *
 * A Space that the deadline cut off keeps its place too, so it is among the first next time. When it
 * was the first of this pass, its turn counts, so that it can't keep the others from theirs.
 */
async function exchangeSpaces(
	pass: Pass,
	run: PassRun,
	authorized: readonly AuthorizedSpace[],
): Promise<void> {
	const { options, access, result } = pass;
	const { db, memory, peer } = options;
	const outdated = () => loadProjectSpaceRules(db)?.confirmed === false;
	const outdatedBefore = outdated();
	const turnsBefore = new Map(memory.turns);
	const waited: string[] = [];
	try {
		for (const space of authorized) {
			result.spaces.push(await exchangeSpace(pass, run, space));
			if (access(space.space) === "removals_only" && outdated())
				waited.push(keyOf(peer, space.space));
		}
	} catch (error) {
		const cutOff = authorized[result.spaces.length];
		if (cutOff && result.spaces.length > 0 && isDeadline(error)) {
			const key = keyOf(peer, cutOff.space);
			memory.turns.set(key, turnsBefore.get(key) ?? 0);
		}
		throw error;
	} finally {
		if (!outdatedBefore && waited.length < result.spaces.length)
			for (const key of waited) memory.turns.set(key, turnsBefore.get(key) ?? 0);
	}
}

/** The steps after `authorize` has shown that the peer is there. */
async function exchange(pass: Pass, shared: Iterable<string>): Promise<void> {
	const { options, link, result } = pass;
	const { db, localDeviceId, keysDir, peer } = options;
	const spaces = spacesToName(shared, options);
	const reply = await ask(link, "authorize", { spaces });
	// The peer has proved its key. This comes before its answer is looked at and before anything is
	// read, so that nothing the peer does can delay it.
	const cleanup = { localDeviceId, peerDeviceId: peer.deviceId, keysDir };
	// What the cleanup goes by: this device's own records of its Spaces.
	const before = spaceRecordsMark(db, localDeviceId);
	await cleanUpReceivedCopies(db, cleanup);
	try {
		const answered = readAuthorization(reply, spaces);
		takeDeniedTurns(options, spaces, answered.authorized);
		const run = passRun(pass, answered);
		result.notices = await exchangeNoticeLists(run).catch((error) => {
			if (error instanceof ExchangeRequestError) return "failed" as const;
			throw error;
		});
		await exchangeSpaces(pass, run, answered.authorized);
	} finally {
		// Access that ended during the pass takes its copies now, and no later.
		if (spaceRecordsMark(db, localDeviceId) !== before) await cleanUpReceivedCopies(db, cleanup);
	}
}

/**
 * Runs one pass. It returns why it ended early, also when `send` throws, so that the caller always
 * learns which memories the pass stored or removed.
 */
export async function runExchangePass(options: ExchangePassOptions): Promise<ExchangePassResult> {
	const { db, peer, send, now = () => performance.now(), deadline } = options;
	const result: ExchangePassResult = {
		ended: null,
		notices: null,
		spaces: [],
		opsIn: 0,
		opsOut: 0,
		upsertMemoryIds: [],
		deletedMemoryIds: [],
	};
	const pairingInstanceId = pinnedPairing(db, peer);
	if (!pairingInstanceId) return { ...result, ended: "unpaired" };
	startExchange(db);
	// An earlier codemem has synced this store, so no position of it counts any more.
	if (mustStartOverWithEveryPeer(db)) startOverWithEveryPeer(db);
	const link: PassLink = {
		db,
		peer,
		pairingInstanceId,
		send,
		now,
		deadline: deadline ?? Number.POSITIVE_INFINITY,
		maySend: options.maySend,
	};
	const access = coordinatorSpaceAccess(options);
	const byPeer = (space: string) => access(space, peer);
	const pass: Pass = { options: { ...options, now }, link, access: byPeer, result };
	try {
		await exchange(pass, sharedSpaces(db, byPeer).keys());
	} catch (error) {
		if (error instanceof PassEndedError) return { ...result, ended: error.end };
		if (error instanceof ExchangeRequestError) return { ...result, ended: "protocol" };
		if (error instanceof SendFailedError) return { ...result, ended: "send_failed" };
		throw error;
	}
	return result;
}
