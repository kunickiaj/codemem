/**
 * How long to leave a peer's relay route alone after it failed. What is known
 * about answers and handshakes is held per store, so incoming and outgoing
 * connections share it, and it isn't kept across restarts.
 */
import { resolve } from "node:path";
import { databaseFileAt } from "./database-file-identity.js";
import type { Database } from "./db.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { writeWithoutWaiting } from "./sync-locked-store.js";

const BACKOFF_MS = [2, 4, 8, 16, 30].map((minutes) => minutes * 60_000);
/** A peer that answered over the relay this recently is one the relay admits. */
const ADMITTED_MS = 30 * 60_000;
/** The wait after a busy relay refuses an admitted peer, spread so that devices don't retry together. */
const BUSY_PAUSE_MS = { least: 30_000, spread: 120_000 };

/** The wait after this many failures in a row. */
export function relayBackoffMs(failures: number): number {
	return BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1] ?? 0;
}

export function busyRelayPauseMs(): number {
	return BUSY_PAUSE_MS.least + Math.floor(Math.random() * BUSY_PAUSE_MS.spread);
}

interface PeerRelayState {
	answeredAtMs?: number;
	handshakeFailures?: number;
	handshakeRetryAtMs?: number;
	/** The pairing and peer key the failed handshakes used. Pairing again ends the wait. */
	handshakePairing?: string;
}

type Peers = Map<string, PeerRelayState>;
const memoryStores = new WeakMap<Database, Peers>();
const fileStores = new Map<string, Peers>();

function peersOfStore(db: Database): Peers {
	if (db.memory) {
		const peers = memoryStores.get(db) ?? new Map();
		memoryStores.set(db, peers);
		return peers;
	}
	const file = databaseFileAt(resolve(db.name))?.fileIdentity ?? db.name;
	const peers = fileStores.get(file) ?? new Map();
	fileStores.set(file, peers);
	return peers;
}

/**
 * Remembers what a relay pass showed about a peer. It writes nothing to the
 * store, so a locked store can't lose it.
 */
export function noteRelayOutcome(
	db: Database,
	peerDeviceId: string,
	result: { ok: boolean; peerAnswered?: boolean; relayFailureReason?: string },
): void {
	// An answer proves the handshake works, so earlier handshake failures no longer count.
	if (result.ok || result.peerAnswered)
		peersOfStore(db).set(peerDeviceId, { answeredAtMs: Date.now() });
	else if (result.relayFailureReason === "relay_handshake_failed")
		noteHandshakeFailure(db, peerDeviceId);
}

export function answeredOverRelayRecently(db: Database, peerDeviceId: string): boolean {
	const age = Date.now() - (peersOfStore(db).get(peerDeviceId)?.answeredAtMs ?? Number.NaN);
	return age >= 0 && age < ADMITTED_MS;
}

function pairingOf(db: Database, peerDeviceId: string): string {
	const row = db
		.prepare("SELECT pinned_fingerprint AS pin FROM sync_peers WHERE peer_device_id = ?")
		.get(peerDeviceId) as { pin: string | null } | undefined;
	return `${readPairingInstanceId(db, peerDeviceId)} ${row?.pin ?? null}`;
}

/** A peer on another codemem version fails every handshake, so each failure waits longer. */
function noteHandshakeFailure(db: Database, peerDeviceId: string): void {
	const peers = peersOfStore(db);
	const state = peers.get(peerDeviceId);
	const handshakePairing = pairingOf(db, peerDeviceId);
	// Failures under an earlier pairing or key don't count against this one.
	const earlier = state?.handshakePairing === handshakePairing ? (state.handshakeFailures ?? 0) : 0;
	const handshakeFailures = earlier + 1;
	const handshakeRetryAtMs = Date.now() + relayBackoffMs(handshakeFailures);
	peers.set(peerDeviceId, { ...state, handshakeFailures, handshakeRetryAtMs, handshakePairing });
}

export function relayHandshakePaused(db: Database, peerDeviceId: string): boolean {
	const state = peersOfStore(db).get(peerDeviceId);
	if (!state?.handshakeRetryAtMs || state.handshakeRetryAtMs <= Date.now()) return false;
	return state.handshakePairing === pairingOf(db, peerDeviceId);
}

export function clearStoredRelayPause(db: Database, peerDeviceId: string): void {
	db.prepare(
		"UPDATE sync_peers SET relay_retry_after = NULL, relay_rejections = 0 WHERE peer_device_id = ?",
	).run(peerDeviceId);
}

/**
 * The peer opened a relay channel to this device, so it is online, on relay and
 * able to finish a handshake. Every wait for it ends.
 */
export function noteRelayHandshake(db: Database, peerDeviceId: string): void {
	const peers = peersOfStore(db);
	peers.set(peerDeviceId, { answeredAtMs: peers.get(peerDeviceId)?.answeredAtMs });
	const paused = db
		.prepare(
			`SELECT 1 FROM sync_peers WHERE peer_device_id = ?
			AND (relay_retry_after IS NOT NULL OR relay_rejections > 0)`,
		)
		.get(peerDeviceId);
	// Serving the channel must not wait for a locked store.
	if (paused) writeWithoutWaiting(db, () => clearStoredRelayPause(db, peerDeviceId));
}
