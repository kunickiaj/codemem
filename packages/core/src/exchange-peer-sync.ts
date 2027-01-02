import { MAX_PEER_ADDRESSES, mergeAddresses } from "./address-utils.js";
import { readCoordinatorSyncConfig } from "./coordinator-runtime.js";
import { type Database, ensureAdditiveSchemaCompatibility } from "./db.js";
import { currentPeerPin } from "./direct-noise-client.js";
import {
	EXCHANGE_PATH_PREFIX,
	exchangeRequestOptions,
	exchangeSendOver,
} from "./exchange-channel.js";
import { type ExchangeMemory, type ExchangePassResult, runExchangePass } from "./exchange-pass.js";
import type { ExchangeSend } from "./exchange-pass-link.js";
import { pairingStillExists, recordExchangePass } from "./exchange-pass-record.js";
import { writeAllPassedProjectsAgain } from "./exchange-passed.js";
import { exchangeTurnedOff } from "./exchange-peer-kind.js";
import { updateExchangeSearch } from "./exchange-search.js";
import type { ExchangeServer } from "./exchange-serve.js";
import { isTransientSqliteBusy } from "./maintenance-jobs.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import {
	refreshProjectSpacesForSync,
	refreshRequestedProjectSpaces,
	rereadDueProjectSpaces,
} from "./project-space-sync-refresh.js";
import { isRelayPeerClient } from "./relay-peer-client.js";
import { noteRelayOutcome } from "./relay-retry.js";
import {
	coordinatorPeersWhileRemoved,
	REMOVED_FROM_SHARING_REASON,
} from "./removed-device-peers.js";
import type { SecretScanner } from "./secret-scanner.js";
import { syncProtocolMismatch } from "./sync-capability.js";
import { recordPeerSuccess } from "./sync-discovery.js";
import { buildBaseUrl, type RequestJsonExecutor } from "./sync-http-client.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { writeUnlessLocked, writeWithoutWaiting } from "./sync-locked-store.js";
import { isOutdatedPeerError } from "./sync-outdated-peers.js";
import {
	consumeBootstrapGrant,
	type PeerStatusRequest,
	peerPin,
	readPeerStatus,
	summarizeAddressErrors,
} from "./sync-pass.js";
import { loadPeerAddresses } from "./sync-peer-addresses.js";
import { PEER_KEY_MISSING_MESSAGE, peerTransportExecutorFor } from "./sync-peer-transport.js";
import {
	claimPeerPass,
	fallbackAllowed,
	recordRelayOutcome,
	relaySkipReason,
	type SyncReachabilityOptions,
} from "./sync-reachability-pass.js";
import { dropUnsharedScopeErrors } from "./sync-transfer-scope-settle.js";

/*
 * What surrounds one pass of the single exchange: the Project records and the removal check before
 * it, the way to the peer (each saved address, then the relay), and afterwards the search index, the
 * peer's addresses and the attempt.
 */

/** One pass, over all addresses and the relay, takes no longer than this. */
const PASS_MS = 90_000;
/** All addresses together must answer a status within this, and each within the second limit. */
const PROBE_MS = 10_000;
const PROBE_REQUEST_S = 3;
/** Writing passed Projects again stops after this, and goes on in a later call. */
const PASSED_MS = 10_000;
const PAIRED_AGAIN = "the pairing changed during sync";
const TURNED_OFF = "sync over the exchange is turned off on this device";
/** Holding back from a peer is no attempt, as for today's pass. */
const NOT_ATTEMPTS = new Set<string | undefined>([REMOVED_FROM_SHARING_REASON, TURNED_OFF]);

/** What one call with a peer showed. */
export interface ExchangeAttempt {
	/** No stream failed, was refused or has to be read from its start, and nothing ended the pass. */
	ok: boolean;
	/** `wait` when the peer was reached in no way. */
	transport: "direct" | "relay" | "wait";
	/** Null when no pass ran. */
	pass: ExchangePassResult | null;
	/** Why no pass ran, or what the connection said when a request couldn't be sent. */
	error?: string;
	/** The peer speaks another version of the sync protocol. */
	incompatible?: boolean;
	/** This device's pairing with the peer, as the pass began. */
	pairingInstanceId: string | null;
	/** Another pass with the peer runs. */
	busy?: boolean;
}

export interface ExchangePeerSyncOptions {
	db: Database;
	peerDeviceId: string;
	/** Keep one per process. */
	memory: ExchangeMemory;
	/** The relay route, cancellation and the caller's own deadline. */
	reachability?: SyncReachabilityOptions;
	keysDir?: string;
	dbPath?: string;
	scanner?: SecretScanner;
	/** Asks the peer to read its memberships again, as for the first sync after a share. */
	refreshAuthorization?: boolean;
}

interface Call extends ExchangePeerSyncOptions {
	/** The pairing and pinned key as they were before contact. */
	pairingInstanceId: string | null;
	pinnedFingerprint: string;
	/** By `performance.now()`. */
	deadline: number;
	/** Why nothing more may go to the peer, or null. */
	held: () => string | null;
	/** Runs one pass over a connection, and reports what the connection threw. */
	run: (send: ExchangeSend, connection: { direct: boolean }) => Promise<Ran>;
}

interface Ran {
	pass: ExchangePassResult;
	ok: boolean;
	answered: boolean;
	error?: string;
}

const messageOf = (error: unknown) => {
	if (typeof error === "string") return error;
	return error instanceof Error ? error.message.trim() || error.constructor.name : "unknown";
};

const removedFromSharing = (db: Database, peerDeviceId: string) =>
	coordinatorPeersWhileRemoved(db, readCoordinatorSyncConfig()).has(peerDeviceId);

/** Each can happen while a connection is waited for, so every request asks again. */
function heldBack(
	db: Database,
	peerDeviceId: string,
	pairing: { pairingInstanceId: string | null; pinnedFingerprint: string },
): string | null {
	if (removedFromSharing(db, peerDeviceId)) return REMOVED_FROM_SHARING_REASON;
	if (exchangeTurnedOff()) return TURNED_OFF;
	const { pairingInstanceId, pinnedFingerprint } = pairing;
	const same = { pairingInstanceId: pairingInstanceId ?? "", pinnedFingerprint };
	return pairingStillExists(db, peerDeviceId, same) ? null : PAIRED_AGAIN;
}

const notRun = (
	call: Pick<Call, "pairingInstanceId">,
	error: string,
	transport: ExchangeAttempt["transport"] = "wait",
): ExchangeAttempt => ({
	ok: false,
	transport,
	pass: null,
	error,
	pairingInstanceId: call.pairingInstanceId,
});

const UNFINISHED = new Set(["failed", "refused", "start_over", "bad_position"]);

const done = ({ ended, notices, spaces }: ExchangePassResult) =>
	ended === null &&
	![notices, ...spaces.flatMap((space) => [space.in, space.out])].some(
		(outcome) => outcome !== null && UNFINISHED.has(outcome),
	);

/** Why reading failed in the Space that the pass ended in. It isn't among the pass's Spaces. */
function cutOffRead({ cutOff }: ExchangePassResult): string | undefined {
	if (!cutOff || !UNFINISHED.has(cutOff.in)) return undefined;
	return cutOff.error ?? `exchange_space_${cutOff.in}`;
}

/**
 * Runs a pass over `send`, and then updates the search index for what it changed. `held` is asked
 * before every request, so a pass that began under a later pairing sends nothing.
 */
async function runOver(
	options: ExchangePeerSyncOptions,
	send: ExchangeSend,
	{ deadline, direct, held: heldBack }: Pick<Call, "deadline" | "held"> & { direct: boolean },
): Promise<Ran> {
	const { db, peerDeviceId, keysDir, dbPath, scanner, memory, reachability } = options;
	const stop = reachability?.signal;
	const publicKey = currentPeerPin(db, peerDeviceId);
	if (!publicKey) throw new Error(PEER_KEY_MISSING_MESSAGE);
	const [localDeviceId] = ensureDeviceIdentity(db, { keysDir });
	const localPublicKey = loadPublicKey(keysDir);
	if (!localPublicKey) throw new Error("public key missing");
	const left = Math.max(0, Math.ceil(deadline - performance.now()));
	const untilDeadline = signalOf(stop, AbortSignal.timeout(left));
	let answered = false;
	let thrown: unknown;
	/** What a request threw after the pass had stopped waiting for it. */
	let cutOff: unknown;
	const pass = await runExchangePass({
		db,
		localDeviceId,
		localPublicKey,
		// Rows of other devices move over a direct connection only.
		peer: { deviceId: peerDeviceId, publicKey, direct },
		send: async (kind, body, signal, beforeWrite) => {
			let stopped = false;
			const check =
				beforeWrite &&
				(() => {
					try {
						beforeWrite();
					} catch (error) {
						stopped = true;
						throw error;
					}
				});
			try {
				const reply = await send(kind, body, signalOf(signal, stop), check);
				answered = true;
				// As for a connection factory, only what the latest request met counts.
				thrown = undefined;
				return reply;
			} catch (error) {
				// A request that was held back says nothing about the connection.
				if (stopped) throw error;
				if (signal?.aborted) cutOff = error;
				else thrown = error;
				throw error;
			}
		},
		maySend: () => !stop?.aborted && !heldBack(),
		rereadRecords: () => rereadDueProjectSpaces(db, { keysDir, dbPath, signal: untilDeadline }),
		memory,
		keysDir,
		scanner,
		deadline,
	});
	const searchError = await updateExchangeSearch(db, pass);
	// Running out of time once a Space had its turn is no failure. What an earlier request met is.
	const outOfTime = pass.ended === "deadline" && pass.spaces.length > 0;
	const failure = thrown ?? cutOffRead(pass) ?? (outOfTime ? undefined : cutOff);
	const error = searchError ?? (failure === undefined ? undefined : messageOf(failure));
	return { pass, ok: done(pass) && !searchError, answered, ...(error && { error }) };
}

const signalOf = (...signals: (AbortSignal | undefined)[]) =>
	AbortSignal.any(signals.filter((signal) => signal !== undefined));

/** A pass's requests to one address, with the same refusals and busy retries as any direct one. */
const sendThrough =
	(execute: RequestJsonExecutor, baseUrl: string): ExchangeSend =>
	async (kind, body, signal, beforeWrite) => {
		const [status, payload] = await execute("POST", `${baseUrl}${EXCHANGE_PATH_PREFIX}${kind}`, {
			...exchangeRequestOptions(body, beforeWrite),
			operation: "exchange",
			redirect: "error",
			signal,
		});
		return { status, body: payload ?? {} };
	};

type Direct =
	| { reached: true; attempt: ExchangeAttempt }
	/** The peer may still be reached over the relay. */
	| { reached: false; error: string };

function statusRequest(call: Call): PeerStatusRequest {
	const { db, peerDeviceId, keysDir, dbPath, refreshAuthorization } = call;
	const [deviceId] = ensureDeviceIdentity(db, { keysDir });
	return {
		refreshAuthorization,
		...peerPin(db, peerDeviceId),
		requestExecutor: peerTransportExecutorFor(db, peerDeviceId, { keysDir, dbPath }),
		db,
		peerDeviceId,
		deviceId,
		keysDir,
		dbPath,
	};
}

/** Writes to the peer's row, but not after it was paired again or its pinned key changed. */
function updatePeer(call: Call, write: () => void): void {
	if (!call.pairingInstanceId) return;
	const update = call.db.transaction(() => {
		if (samePairing(call)) write();
	});
	writeUnlessLocked(() => update.immediate());
}

/** Reads only, so it answers while another process holds the write lock. */
function samePairing({ db, peerDeviceId, pairingInstanceId, pinnedFingerprint }: Call): boolean {
	if (!pairingInstanceId) return false;
	return pairingStillExists(db, peerDeviceId, { pairingInstanceId, pinnedFingerprint });
}

/** Asks again once the connection is open, right before the status request is written. */
const checkedBeforeWrite = (request: PeerStatusRequest, held: Call["held"]): PeerStatusRequest => ({
	...request,
	requestExecutor: (method, url, options = {}) =>
		request.requestExecutor(method, url, {
			...options,
			prepare: () => {
				const reason = held();
				if (reason) throw new Error(reason);
				return { headers: options.headers ?? {} };
			},
		}),
});

/** Asks one address for its status, and says whether another address or the relay may be tried. */
async function probe(
	request: PeerStatusRequest,
	baseUrl: string,
	{ timeoutS, signal }: { timeoutS: number; signal?: AbortSignal },
): Promise<{ status: Record<string, unknown> } | { error: string; tryNext: boolean }> {
	try {
		return { status: await readPeerStatus(request, baseUrl, { timeoutS, signal }) };
	} catch (error) {
		// Another address can't help with a locked store, and would wait for it again.
		const tryNext = !isTransientSqliteBusy(error) && !signal?.aborted && fallbackAllowed(error);
		return { error: messageOf(error), tryNext };
	}
}

/** The pass over an address that answered as the pinned peer. */
async function passAt(
	call: Call,
	request: PeerStatusRequest,
	{ baseUrl, status }: { baseUrl: string; status: Record<string, unknown> },
): Promise<ExchangeAttempt> {
	const { db, peerDeviceId, pairingInstanceId } = call;
	const held = call.held();
	if (held) return notRun(call, held, "direct");
	const mismatch = syncProtocolMismatch(status);
	if (mismatch) return { ...notRun(call, mismatch, "direct"), incompatible: true };
	const { requestExecutor, pendingBootstrapGrantId } = request;
	if (pendingBootstrapGrantId) consumeBootstrapGrant(db, peerDeviceId, pendingBootstrapGrantId);
	const send = sendThrough(requestExecutor, baseUrl);
	const { pass, ok, error } = await call.run(send, { direct: true });
	if (ok) updatePeer(call, () => recordPeerSuccess(db, peerDeviceId, baseUrl));
	return { ok, transport: "direct", pass, error, pairingInstanceId };
}

/**
 * Tries each saved address until one answers a status. From then on the pass belongs to that
 * address. An answer that isn't the pinned peer's ends the call.
 */
async function directPass(call: Call): Promise<Direct> {
	const { db, peerDeviceId, reachability } = call;
	const request = statusRequest(call);
	const probeEnd = Math.min(call.deadline, performance.now() + PROBE_MS);
	const errors: { address: string; error: string }[] = [];
	const failed = () => summarizeAddressErrors(errors) ?? "no dialable peer addresses";
	const stopped = (error: string): Direct => ({
		reached: true,
		attempt: notRun(call, error, "direct"),
	});
	const addresses = mergeAddresses(loadPeerAddresses(db, peerDeviceId), [], {
		maxAddresses: MAX_PEER_ADDRESSES,
	});
	for (const address of addresses) {
		const baseUrl = buildBaseUrl(address);
		const left = (probeEnd - performance.now()) / 1000;
		if (!baseUrl || left <= 0) continue;
		const answer = await probe(checkedBeforeWrite(request, call.held), baseUrl, {
			timeoutS: Math.min(PROBE_REQUEST_S, left),
			signal: reachability?.signal,
		});
		if ("status" in answer) {
			const at = { baseUrl, status: answer.status };
			return { reached: true, attempt: await passAt(call, request, at) };
		}
		// What held the request back is the reason, not what the connection then said.
		const held = call.held();
		if (held) return stopped(held);
		errors.push({ address: baseUrl, error: answer.error });
		if (!answer.tryNext) return stopped(failed());
	}
	return { reached: false, error: failed() };
}

async function relayPass(call: Call, directError: string): Promise<ExchangeAttempt> {
	const { db, peerDeviceId, reachability, pairingInstanceId } = call;
	const relay = reachability?.relay;
	// A relay that isn't tried leaves the direct error as what happened.
	if (!reachability || !relay || relaySkipReason(db, peerDeviceId))
		return notRun(call, directError);
	if (reachability.signal?.aborted) return notRun(call, directError);
	if (!isRelayPeerClient(relay)) return notRun(call, "Relay transport is unavailable");
	if (removedFromSharing(db, peerDeviceId)) return notRun(call, REMOVED_FROM_SHARING_REASON);
	const publicKey = currentPeerPin(db, peerDeviceId);
	if (!publicKey) return notRun(call, PEER_KEY_MISSING_MESSAGE);
	const factory = relay.factory(peerDeviceId, publicKey);
	const send = exchangeSendOver(factory, reachability.logicalOrigin);
	const ran = await call.run(send, { direct: false });
	const { pass, ok, answered } = ran;
	const reason = factory.failureReason();
	const outcome = { ok, relayFailureReason: reason, peerAnswered: answered };
	if (samePairing(call)) noteRelayOutcome(db, peerDeviceId, outcome);
	const store = () => updatePeer(call, () => recordRelayOutcome(db, peerDeviceId, outcome));
	if (ok) store();
	// A failed pass must return its own result, so this doesn't wait for a locked store.
	else writeWithoutWaiting(db, store);
	let error = ran.error && reason ? `${ran.error}: ${reason}` : ran.error;
	// A relay handshake can't say why it failed. The direct answer can.
	if (!answered && isOutdatedPeerError(directError)) error = directError;
	return { ok, transport: "relay", pass, error, pairingInstanceId };
}

async function reachPeer(call: Call): Promise<ExchangeAttempt> {
	if (!currentPeerPin(call.db, call.peerDeviceId))
		return notRun(call, PEER_KEY_MISSING_MESSAGE, "direct");
	// Here, because a device with no Space left on the relay has no route to clean up from.
	dropUnsharedScopeErrors(call.db, call.peerDeviceId);
	const direct = await directPass(call);
	return direct.reached ? direct.attempt : relayPass(call, direct.error);
}

/** Stores the attempt where status, doctor and Devices look. */
function record(db: Database, peerDeviceId: string, attempt: ExchangeAttempt, pin: string): void {
	const { ok, pass, error, transport, pairingInstanceId } = attempt;
	if (!pairingInstanceId || NOT_ATTEMPTS.has(error)) return;
	const store = () =>
		recordExchangePass(db, peerDeviceId, {
			pass,
			failure: error,
			// A peer that no way reached was last tried directly.
			transport: transport === "relay" ? "relay" : "direct",
			pairingInstanceId,
			pinnedFingerprint: pin,
		});
	if (ok) writeUnlessLocked(store);
	// A failed pass must return its own result, so this doesn't wait for a locked store.
	else writeWithoutWaiting(db, store);
}

async function contactPeer(
	options: ExchangePeerSyncOptions,
	deadline: number,
): Promise<ExchangeAttempt> {
	const { db, peerDeviceId, reachability } = options;
	// Read before contact, so that a late attempt is never stored for a later pairing.
	const pairingInstanceId = readPairingInstanceId(db, peerDeviceId);
	const { pinnedFingerprint } = peerPin(db, peerDeviceId);
	// Checked last before contact, because a removal can arrive while this device waits.
	if (removedFromSharing(db, peerDeviceId))
		return notRun({ pairingInstanceId }, REMOVED_FROM_SHARING_REASON);
	if (exchangeTurnedOff()) return notRun({ pairingInstanceId }, TURNED_OFF);
	const held = () => heldBack(db, peerDeviceId, { pairingInstanceId, pinnedFingerprint });
	const run: Call["run"] = (send, { direct }) => runOver(options, send, { deadline, direct, held });
	const call = { ...options, pairingInstanceId, pinnedFingerprint, deadline, held, run };
	const attempt = await reachPeer(call).catch((error: unknown) => notRun(call, messageOf(error)));
	if (!reachability?.signal?.aborted) record(db, peerDeviceId, attempt, pinnedFingerprint);
	return attempt;
}

/**
 * Reads the Project records, so that what the pass sends was confirmed during it, and writes passed
 * Projects again. False when the caller cancelled or the time was up.
 */
async function readRecords(
	{ db, keysDir, dbPath, reachability }: ExchangePeerSyncOptions,
	deadline: number,
): Promise<boolean> {
	const left = deadline - performance.now();
	if (left <= 0 || reachability?.signal?.aborted) return false;
	const signal = signalOf(reachability?.signal, AbortSignal.timeout(Math.ceil(left)));
	await refreshProjectSpacesForSync(db, { keysDir, dbPath, signal }).catch((error: unknown) => {
		if (!signal.aborted) throw error;
	});
	if (signal.aborted) return false;
	// A record can now name a Space for Projects that pages passed over. Readers are past them.
	await writeAllPassedProjectsAgain(db, {
		signal: signalOf(signal, AbortSignal.timeout(PASSED_MS)),
	});
	return true;
}

/** One pass with a peer, whichever way it can be reached. */
export async function syncPeerOverExchange(
	options: ExchangePeerSyncOptions,
): Promise<ExchangeAttempt> {
	const { db, peerDeviceId, reachability } = options;
	ensureAdditiveSchemaCompatibility(db);
	const deadline = Math.min(
		reachability?.deadlineMs ?? Number.POSITIVE_INFINITY,
		performance.now() + PASS_MS,
	);
	const unpaired = { pairingInstanceId: null };
	// Claimed before anything is read, so that a second call for the peer does nothing.
	const release = claimPeerPass(db, reachability?.relay, peerDeviceId);
	if (!release) return { ...notRun(unpaired, "Peer sync is already in progress"), busy: true };
	try {
		if (!(await readRecords(options, deadline)))
			return notRun(unpaired, "sync stopped before contacting the peer");
		return await contactPeer(options, deadline);
	} finally {
		release();
	}
}

/**
 * The answering side of the exchange, which reads the Project records again once an answer is out,
 * when a request asked for them. The listener that answers updates the search index itself.
 */
export function withExchangeRecordRereads(
	server: ExchangeServer,
	{ db, keysDir, dbPath }: { db: Database; keysDir?: string; dbPath?: string },
): ExchangeServer {
	return async (peer, kind, body) => {
		const answer = await server(peer, kind, body);
		const release = () => {
			answer.release?.();
			refreshRequestedProjectSpaces(db, { keysDir, dbPath }).catch((error: unknown) => {
				// The message can hold stored content, so only the kind of error is logged.
				const name = error instanceof Error ? error.name : "unknown";
				console.warn(`[sync] exchange follow-up failed: ${name}`);
			});
		};
		return { ...answer, release };
	};
}
