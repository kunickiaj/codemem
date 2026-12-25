import { performance } from "node:perf_hooks";
import type { Database } from "./db.js";
import { DirectNoiseUnreachable } from "./direct-noise-switch.js";
import { PeerHttpExchangeError } from "./peer-http-policy.js";
import { isRelayPeerClient, type RelayPeerClient } from "./relay-peer-client.js";
import { isStableReleaseVersion } from "./release-discovery.js";
import { supportsSyncFeature } from "./sync-capability.js";
import { syncScopedChannelOnce } from "./sync-channel-pass.js";
import {
	type PeerOperation,
	peerOperationMatches,
	type RequestJsonExecutor,
} from "./sync-http-client.js";
import {
	type SyncPassOptions,
	type SyncResult,
	type SyncScopeResult,
	syncOnce,
} from "./sync-pass.js";
import { PeerTransportRefused, peerTransportExecutorFor } from "./sync-peer-transport.js";
import { recordSyncTransferObservation } from "./sync-transfer-activity.js";

export interface SyncReachabilityOptions {
	/** One explicitly authorized Space for relay fallback. Direct sync retains its existing scope behavior. */
	readonly scopeId: string;
	readonly logicalOrigin: string;
	readonly relay?: RelayPeerClient;
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
	/** Explicit paired channel scopes. A nonempty set makes this pass relay-only. */
	readonly legacySourceScopeIds?: ReadonlySet<string>;
}

/** The same caller-owned selection applies to both channel reads and writes. */
export function legacySourceRelayChannelOptions(scopeIds?: ReadonlySet<string>) {
	return {
		legacySourceChannelOpsScopeIds: scopeIds,
		legacySourceChannelSnapshotScopeIds: scopeIds,
		legacySourceChannelPostScopeIds: scopeIds,
	};
}

export type SyncReachabilityMaintenance = Pick<
	SyncReachabilityOptions,
	"relay" | "signal" | "deadlineMs"
>;

/**
 * Per-peer reachability for the sync daemon. The caller owns every relay
 * client's lifecycle and must close the clients during shutdown.
 */
export interface SyncPeerReachabilityResolver {
	/** This tick's relay route for one peer, or undefined for direct-only sync. */
	forPeer(db: Database, peerDeviceId: string): SyncReachabilityOptions | undefined;
	/** Wait if a failed lookup cannot rule out a fenced scope for this peer. */
	routeOnFailure?(
		db: Database,
		peerDeviceId: string,
	): Omit<SyncReachabilityOptions, "relay"> | undefined;
	/** Relay clients whose registration the daemon maintains once per tick. */
	clients(): readonly RelayPeerClient[];
	/** Cancels maintenance and every pass this resolver selects. */
	readonly signal?: AbortSignal;
}

/** Reuses the existing reconciliation tick. Maintenance failure never blocks direct sync. */
export async function maintainSyncReachability(
	options: SyncReachabilityMaintenance,
): Promise<void> {
	if (!isRelayPeerClient(options.relay)) return;
	try {
		await options.relay.maintainRegistration(
			options.signal ?? new AbortController().signal,
			Math.min(options.deadlineMs ?? Infinity, performance.now() + 3000),
		);
	} catch {
		// A later selected relay attempt reports failure through the normal pass result.
	}
}

const activePeers = new WeakMap<Database, Set<string>>();
const activeRelayPeers = new WeakMap<RelayPeerClient, Set<string>>();
const NETWORK_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ETIMEDOUT",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_SOCKET",
]);

function networkFailure(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const value = error as { name?: string; code?: string; cause?: unknown };
	if (value.name === "TimeoutError" || (value.code && NETWORK_CODES.has(value.code))) return true;
	if (!value.cause || typeof value.cause !== "object") return false;
	const cause = value.cause as { code?: string };
	return cause.code !== undefined && NETWORK_CODES.has(cause.code);
}

/**
 * A direct Noise exchange that timed out or lost its connection, such as a
 * listener that accepts TCP but never answers the upgrade. The plaintext
 * executor reports the same cases as network failures.
 */
function noiseExchangeUnreachable(error: unknown): boolean {
	return (
		error instanceof PeerHttpExchangeError &&
		(error.code === "deadline" || error.code === "transport")
	);
}

/**
 * Before commitment, an unreachable address or a refused plaintext downgrade
 * leaves the relay, which is always encrypted, to try instead.
 */
function fallbackAllowed(error: unknown): boolean {
	return (
		networkFailure(error) ||
		error instanceof DirectNoiseUnreachable ||
		noiseExchangeUnreachable(error) ||
		error instanceof PeerTransportRefused
	);
}

function failure(transport: "direct" | "wait", error: string): SyncResult {
	return {
		ok: false,
		transport,
		error,
		failureCategory: "other",
		opsIn: 0,
		opsOut: 0,
		addressErrors: [],
	};
}

function requireActive(signal: AbortSignal, deadline: number): void {
	if (signal.aborted || performance.now() >= deadline)
		throw new Error("Sync pass cancelled or expired");
}

class DirectPass {
	committedOrigin: string | null = null;
	terminal = false;
	attempts = 0;
	private readonly probeDeadline: number;
	constructor(
		private readonly execute: RequestJsonExecutor,
		private readonly fingerprint: string,
		private readonly signal: AbortSignal,
		private readonly deadline: number,
		private readonly directDeadline: number,
	) {
		this.probeDeadline = Math.min(deadline, performance.now() + 10_000);
	}

	/**
	 * Every request must name the operation of its route, and the first must be
	 * a status. The URL may carry a base-path prefix.
	 */
	private requestOrigin(method: string, url: string, operation?: PeerOperation): string {
		requireActive(this.signal, this.committedOrigin === null ? this.deadline : this.directDeadline);
		const origin = new URL(url).origin;
		if (this.terminal || (this.committedOrigin !== null && this.committedOrigin !== origin))
			throw new Error("Sync transport is already committed");
		if (!peerOperationMatches(operation, method, url)) {
			this.terminal = true;
			throw new Error("Sync request operation does not match its route");
		}
		if (this.committedOrigin === null && operation !== "status") {
			this.terminal = true;
			throw new Error("Sync status is required before application requests");
		}
		return origin;
	}

	/**
	 * A probe of an address fails fast, so the pass can try the next address or relay. Once a
	 * status has committed the pass to an address, its requests get a full exchange: an ops page
	 * of up to a megabyte can take a slow peer several seconds to serve.
	 */
	private defaultTimeoutS(): number {
		return this.committedOrigin === null ? 3 : 60;
	}

	readonly request: RequestJsonExecutor = async (method, url, options = {}) => {
		const origin = this.requestOrigin(method, url, options.operation);
		try {
			const remaining =
				(this.committedOrigin === null ? this.probeDeadline : this.directDeadline) -
				performance.now();
			if (remaining <= 0)
				throw new DOMException("Direct reachability deadline expired", "TimeoutError");
			this.attempts++;
			const response = await this.execute(method, url, {
				...options,
				redirect: "error",
				signal: this.signal,
				timeoutS: Math.min(options.timeoutS ?? this.defaultTimeoutS(), remaining / 1000),
			});
			requireActive(
				this.signal,
				this.committedOrigin === null ? this.deadline : this.directDeadline,
			);
			if (this.committedOrigin === null) {
				if (response[0] === 200 && response[1]?.fingerprint === this.fingerprint)
					this.committedOrigin = origin;
				else this.terminal = true;
			}
			return response;
		} catch (error) {
			if (this.committedOrigin !== null || this.signal.aborted || !fallbackAllowed(error))
				this.terminal = true;
			throw error;
		}
	};
}

async function selectedPass(
	db: Database,
	peerDeviceId: string,
	addresses: string[],
	options: SyncPassOptions,
	reachability: SyncReachabilityOptions,
): Promise<SyncResult> {
	const deadline = Math.min(reachability.deadlineMs ?? Infinity, performance.now() + 60_000);
	const signal = reachability.signal ?? new AbortController().signal;
	if (
		(reachability.deadlineMs !== undefined && !Number.isFinite(reachability.deadlineMs)) ||
		!Number.isFinite(deadline) ||
		!reachability.scopeId.trim()
	)
		return failure("wait", "Invalid sync pass configuration");
	requireActive(signal, deadline);
	const peer = db
		.prepare("SELECT pinned_fingerprint, public_key FROM sync_peers WHERE peer_device_id = ?")
		.get(peerDeviceId) as { pinned_fingerprint: string; public_key: string } | undefined;
	const relayOnly = Boolean(reachability.legacySourceScopeIds?.size);
	if (!peer?.pinned_fingerprint)
		return {
			...failure(relayOnly ? "wait" : "direct", "Peer is not pinned"),
			failureCategory: "trust",
		};
	if (relayOnly) {
		// The ordinary direct pass can touch multiple scopes, including a fenced one.
		const unavailable = failure("wait", "Scoped relay transport is unavailable");
		return relayPass(db, peerDeviceId, peer.public_key, options, reachability, signal, unavailable);
	}
	return directFirstPass(db, peerDeviceId, addresses, {
		peer,
		options,
		reachability,
		signal,
		deadline,
	});
}

async function directFirstPass(
	db: Database,
	peerDeviceId: string,
	addresses: string[],
	{
		peer,
		options,
		reachability,
		signal,
		deadline,
	}: {
		peer: { pinned_fingerprint: string; public_key: string };
		options: SyncPassOptions;
		reachability: SyncReachabilityOptions;
		signal: AbortSignal;
		deadline: number;
	},
): Promise<SyncResult> {
	// The direct attempt gets its executor from the shared transport policy, like any sync pass.
	const direct = new DirectPass(
		options.requestExecutor ?? peerTransportExecutorFor(db, peerDeviceId, options),
		peer.pinned_fingerprint,
		signal,
		deadline,
		reachability.deadlineMs ?? Infinity,
	);
	const result = await syncOnce(db, peerDeviceId, addresses, {
		...options,
		requestExecutor: direct.request,
		attemptRecorder: options.attemptRecorder ?? (() => {}),
	});
	if (result.ok || direct.committedOrigin !== null || direct.terminal)
		return { ...result, transport: "direct" };
	if (direct.attempts === 0 && result.error !== "no dialable peer addresses")
		return { ...result, transport: "direct" };
	// The traversal engine has no approved runtime capability. No RTC networking starts here.
	if (!reachability.relay) return { ...result, transport: "wait" };
	if (!isRelayPeerClient(reachability.relay))
		return {
			...failure("wait", "Relay transport is unavailable"),
			receiveFailureCode: result.receiveFailureCode,
		};
	requireActive(signal, deadline);
	return relayPass(db, peerDeviceId, peer.public_key, options, reachability, signal, result);
}

async function relayPass(
	db: Database,
	peerDeviceId: string,
	peerPublicKey: string,
	options: SyncPassOptions,
	reachability: SyncReachabilityOptions,
	signal: AbortSignal,
	direct: SyncResult,
): Promise<SyncResult> {
	if (!isRelayPeerClient(reachability.relay))
		return {
			...failure("wait", "Relay transport is unavailable"),
			receiveFailureCode: direct.receiveFailureCode,
		};
	// A skipped relay is a wait, so the pass records only the direct attempt, as it
	// does when no relay is configured.
	const skip = relaySkipReason(db, peerDeviceId);
	if (skip) return { ...direct, transport: "wait", relaySkipped: skip };
	const scoped = await syncScopedChannelOnce({
		...legacySourceRelayChannelOptions(reachability.legacySourceScopeIds),
		db,
		peerDeviceId,
		scopeId: reachability.scopeId,
		logicalOrigin: reachability.logicalOrigin,
		factory: reachability.relay.factory(peerDeviceId, peerPublicKey),
		keysDir: options.keysDir,
		dbPath: options.dbPath,
		scanner: options.scanner,
		limit: options.limit,
		signal,
		// Direct attempts to unreachable addresses can use most of the pass deadline.
		// Relay gets its own lifetime, bounded only by an explicit caller deadline.
		deadlineMs: reachability.deadlineMs,
	});
	recordRelayOutcome(db, peerDeviceId, scoped);
	return relayResult(scoped, direct);
}

const RELAY_REJECTION_BACKOFF_MS = [2, 4, 8, 16, 30].map((minutes) => minutes * 60_000);
/** A "no relay client" observation is trusted this long; after that the rejection back-off applies. */
const RELAY_UNSUPPORTED_TTL_MS = 24 * 60 * 60_000;

/**
 * Why relay is not tried for this peer right now, or null to try it.
 *
 * A peer that last advertised `relay_aware` without `relay` over direct sync runs
 * no relay client, so the realm has no route for it. That observation expires after
 * a day, because the peer may turn relay on while direct sync is unavailable. A peer
 * without `relay_aware` may still relay on an early build, unless a recent stable
 * version identifies it as pre-0.48. Unknown or expired versions remain eligible.
 * A peer that recently
 * sent REJECTED is retried on a growing schedule, since REJECTED carries no
 * reason and most often means the peer is offline or not on relay.
 */
function relaySkipReason(db: Database, peerDeviceId: string): SyncResult["relaySkipped"] | null {
	const row = db
		.prepare(
			`SELECT sync_features_json, sync_features_observed_at, relay_retry_after,
			runtime_version, runtime_version_observed_at
			FROM sync_peers WHERE peer_device_id = ?`,
		)
		.get(peerDeviceId) as
		| {
				sync_features_json: string | null;
				sync_features_observed_at: string | null;
				relay_retry_after: string | null;
				runtime_version: string | null;
				runtime_version_observed_at: string | null;
		  }
		| undefined;
	if (!row) return null;
	const features = row.sync_features_json === null ? null : parseJson(row.sync_features_json);
	const observedAt = Date.parse(row.sync_features_observed_at ?? "");
	const age = Date.now() - observedAt;
	if (
		features !== null &&
		age >= 0 &&
		age < RELAY_UNSUPPORTED_TTL_MS &&
		supportsSyncFeature(features, "relay_aware") &&
		!supportsSyncFeature(features, "relay")
	)
		return "relay_peer_unsupported";
	if (!supportsSyncFeature(features, "relay") && recentlyObservedLegacyPeer(row))
		return "relay_peer_unsupported";
	if (row.relay_retry_after && row.relay_retry_after > new Date().toISOString())
		return "relay_backoff";
	return null;
}

function recentlyObservedLegacyPeer(peer: {
	runtime_version: string | null;
	runtime_version_observed_at: string | null;
}): boolean {
	if (!isStableReleaseVersion(peer.runtime_version)) return false;
	const age = Date.now() - Date.parse(peer.runtime_version_observed_at ?? "");
	if (!(age >= 0 && age < RELAY_UNSUPPORTED_TTL_MS)) return false;
	const parts = peer.runtime_version.split(".");
	return Number(parts[0]) === 0 && Number(parts[1]) < 48;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function recordRelayOutcome(db: Database, peerDeviceId: string, result: SyncScopeResult): void {
	const now = new Date().toISOString();
	if (result.ok) {
		db.prepare(
			`UPDATE sync_peers SET last_sync_at = ?, last_seen_at = ?, last_error = NULL,
			relay_retry_after = NULL, relay_rejections = 0 WHERE peer_device_id = ?`,
		).run(now, now, peerDeviceId);
		return;
	}
	if (result.relayFailureReason !== "relay_rejected") return;
	const rejections =
		((
			db
				.prepare("SELECT relay_rejections FROM sync_peers WHERE peer_device_id = ?")
				.get(peerDeviceId) as { relay_rejections: number } | undefined
		)?.relay_rejections ?? 0) + 1;
	const backoff =
		RELAY_REJECTION_BACKOFF_MS[Math.min(rejections, RELAY_REJECTION_BACKOFF_MS.length) - 1];
	db.prepare(
		"UPDATE sync_peers SET relay_retry_after = ?, relay_rejections = ? WHERE peer_device_id = ?",
	).run(new Date(Date.now() + (backoff ?? 0)).toISOString(), rejections, peerDeviceId);
}

function relayResult(scoped: SyncScopeResult, direct: SyncResult): SyncResult {
	return {
		ok: scoped.ok,
		transport: "relay",
		opsIn: scoped.opsIn,
		opsOut: scoped.opsOut,
		error: scoped.error,
		failureCategory: scoped.failureCategory,
		resetRequired: scoped.resetRequired,
		perScopeResults: [scoped],
		addressErrors: direct.addressErrors,
	};
}

/** Opt-in direct → approved traversal when available → relay → wait. Never changes paths after status. */
export async function runReachableSyncPass(
	db: Database,
	peerDeviceId: string,
	addresses: string[],
	options: SyncPassOptions,
): Promise<SyncResult> {
	const reachability = options.reachability;
	if (!reachability) return syncOnce(db, peerDeviceId, addresses, options);
	let active = activePeers.get(db);
	if (!active) {
		active = new Set();
		activePeers.set(db, active);
	}
	let relayActive: Set<string> | undefined;
	if (isRelayPeerClient(reachability.relay)) {
		relayActive = activeRelayPeers.get(reachability.relay);
		if (!relayActive) {
			relayActive = new Set();
			activeRelayPeers.set(reachability.relay, relayActive);
		}
	}
	if (active.has(peerDeviceId) || relayActive?.has(peerDeviceId))
		return { ...failure("wait", "Peer sync is already in progress"), busy: true };
	// Manual and daemon passes can share a relay client through separate DB handles.
	// Acquire both before direct work so fallback never competes with an admitted pass.
	active.add(peerDeviceId);
	relayActive?.add(peerDeviceId);
	try {
		const result = await selectedPass(db, peerDeviceId, addresses, options, reachability);
		if (!result.ok && result.transport !== "relay" && result.receiveFailureCode) {
			recordSyncTransferObservation(db, peerDeviceId, "receive", {
				errorCode: result.receiveFailureCode,
			});
		}
		return result;
	} catch {
		return failure("wait", "Sync pass cancelled or failed");
	} finally {
		active.delete(peerDeviceId);
		relayActive?.delete(peerDeviceId);
	}
}
