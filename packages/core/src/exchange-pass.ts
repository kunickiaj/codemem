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
import type { AuthorizedSpace, PassRun, StreamOutcome } from "./exchange-pass-space.js";
import { startOverWithEveryPeer } from "./exchange-positions.js";
import {
	AUTHORIZE_BODY_LIMIT,
	AUTHORIZE_SPACE_LIMIT,
	coordinatorSpaceAccess,
	type ExchangePeer,
	pinnedPairing,
	type SpaceAccess,
} from "./exchange-serve.js";
import { cleanUpReceivedCopies } from "./received-copy-cleanup.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import type { SecretScanner } from "./secret-scanner.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

/*
 * One pass of the single exchange with one peer: authorize, the cleanup after lost access, and
 * cleanup notices both ways. The Spaces aren't read or written yet. Nothing outside tests calls
 * this.
 */

/** What passes with all peers remember between them. It is lost on restart. */
export interface ExchangeMemory {
	/** When each peer's Space last had its turn, as a count of turns. */
	turns: Map<string, number>;
	turn: number;
}

export const newExchangeMemory = (): ExchangeMemory => ({
	turns: new Map(),
	turn: 0,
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
}

export interface ExchangePassResult {
	/** Null when the pass did everything that it does. */
	ended: PassEnd | null;
	notices: StreamOutcome | null;
	/** The Spaces that had their turn. `error` says why one failed. */
	spaces: { space: string; in: StreamOutcome; out: StreamOutcome; error?: string }[];
	/** Memories that the pass stored or removed here, for the search index. */
	upsertMemoryIds: number[];
	deletedMemoryIds: number[];
}

const keyOf = (peer: ExchangePeer, space: string) => `${peer.deviceId}\0${space}`;

/** By this device's records, the Spaces that it shares with the peer. */
function sharedSpaces(db: Database, access: (space: string) => SpaceAccess): Map<string, string> {
	const active = db
		.prepare("SELECT scope_id FROM replication_scopes WHERE status = 'active' ORDER BY scope_id")
		.pluck()
		.all() as string[];
	const shared = new Map<string, SpaceAccess>();
	for (const space of active) {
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
	const place = { attempt, position, look_ahead, older_cursor } as AuthorizedSpace["place"];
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
		upsertMemoryIds: result.upsertMemoryIds,
		deletedMemoryIds: result.deletedMemoryIds,
	};
}

/** What the cleanup after lost access goes by: this device's own records of its Spaces. */
const ownAccess = (db: Database, localDeviceId: string): string =>
	JSON.stringify(
		db
			.prepare(`SELECT s.scope_id, s.status, s.authority_type, s.membership_epoch, m.status,
					m.membership_epoch
				FROM replication_scopes AS s LEFT JOIN scope_memberships AS m
					ON m.scope_id = s.scope_id AND m.device_id = ?
				ORDER BY s.scope_id`)
			.raw()
			.all(localDeviceId),
	);

/** The steps after `authorize` has shown that the peer is there. */
async function exchange(pass: Pass, shared: Iterable<string>): Promise<void> {
	const { options, link, result } = pass;
	const { db, localDeviceId, keysDir, peer } = options;
	const spaces = spacesToName(shared, options);
	const reply = await ask(link, "authorize", { spaces });
	// The peer has proved its key. This comes before its answer is looked at and before anything is
	// read, so that nothing the peer does can delay it.
	const cleanup = { localDeviceId, peerDeviceId: peer.deviceId, keysDir };
	const before = ownAccess(db, localDeviceId);
	await cleanUpReceivedCopies(db, cleanup);
	try {
		const answered = readAuthorization(reply, spaces);
		const run = passRun(pass, answered);
		result.notices = await exchangeNoticeLists(run).catch((error) => {
			if (error instanceof ExchangeRequestError) return "failed" as const;
			throw error;
		});
	} finally {
		// Access that ended during the pass takes its copies now, and no later.
		if (ownAccess(db, localDeviceId) !== before) await cleanUpReceivedCopies(db, cleanup);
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
