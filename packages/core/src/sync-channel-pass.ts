import { performance } from "node:perf_hooks";
import { UnexpectedPeerError } from "@libp2p/interface";
import {
	applyCoordinatorFreeOps,
	COORDINATOR_FREE_CURSOR_SCOPE,
	COORDINATOR_FREE_LANE,
	COORDINATOR_FREE_RECOVERY_UNAVAILABLE,
	coordinatorFreeEligibility,
	coordinatorFreeOutboundOps,
	coordinatorFreeSendableNow,
} from "./coordinator-free-lane.js";
import type { Database } from "./db.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { createPeerHttpExecutor, type PeerHttpConnectionFactory } from "./peer-http-client.js";
import { adoptPeerHttpConnection } from "./peer-http-client-lifecycle.js";
import { parseRelayEd25519PublicKey } from "./relay-ed25519.js";
import type { RelayFailureReason } from "./relay-failure-reason.js";
import { readAuthenticatedRelayNoisePeerPin } from "./relay-noise.js";
import type { SecretScanner } from "./secret-scanner.js";
import { buildDirectPeerAuthHeaders } from "./sync-auth.js";
import {
	LOCAL_SYNC_FEATURES,
	SYNC_CAPABILITY_HEADER,
	SYNC_FEATURES_HEADER,
	supportsSyncFeature,
} from "./sync-capability.js";
import {
	clearSyncChannelProgress,
	getSyncChannelProgress,
	hasCompletedSyncChannelBoundary,
	type SyncChannelBoundary,
	saveSyncChannelCompletedBoundary,
	saveSyncChannelOutboundAck,
} from "./sync-channel-progress.js";
import { syncEntryTooLargeMessage } from "./sync-entry-size.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import { ensureDeviceIdentity, fingerprintPublicKey } from "./sync-identity.js";
import {
	recordSyncAttempt,
	type SyncFailureCategory,
	type SyncScopeResult,
	syncScopedPeerPull,
} from "./sync-pass.js";
import {
	DEFAULT_SYNC_SCOPE_ID,
	extractReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	getReplicationCursor,
	getSyncResetState,
	opsStillSendableToPeer,
	setReplicationCursor,
} from "./sync-replication.js";
import { parseSyncScopeRequest } from "./sync-scope-protocol.js";
import {
	recordSyncTransferObservation,
	recordSyncTransferReceipts,
} from "./sync-transfer-activity.js";
import type { ReplicationOp } from "./types.js";

const MAX_BODY_BYTES = 1_048_576;
export interface ScopedChannelSyncOptions {
	db: Database;
	peerDeviceId: string;
	scopeId: string;
	logicalOrigin: string;
	/** Relay factories report their first route failure, which the result records locally. */
	factory: PeerHttpConnectionFactory & { failureReason?: () => RelayFailureReason | undefined };
	keysDir?: string;
	dbPath?: string;
	scanner?: SecretScanner;
	limit?: number;
	signal?: AbortSignal;
	deadlineMs?: number;
}

/** Sync without a coordinator runs in the default scope's place, so it names no scope. */
export type CoordinatorFreeChannelSyncOptions = Omit<ScopedChannelSyncOptions, "scopeId">;

type ChannelInput = ScopedChannelSyncOptions & { coordinatorFreeLane?: boolean };
type Identity = { device_id: string; public_key: string; fingerprint: string };
type Peer = { public_key: string; pinned_fingerprint: string };
type Scope = Parameters<typeof syncScopedPeerPull>[1]["scope"];
type Context = ReturnType<typeof captureContext>;

class ChannelNegotiationError extends Error {
	constructor(readonly category: SyncFailureCategory) {
		super("channel negotiation failed");
	}
}

function canonicalKey(key: string): string {
	return `ssh-ed25519 ${Buffer.from(parseRelayEd25519PublicKey(key).wireKey).toString("base64")}`;
}

function currentIdentity(db: Database): Identity {
	const row = db
		.prepare("SELECT device_id, public_key, fingerprint FROM sync_device LIMIT 1")
		.get() as Identity | undefined;
	if (!row?.device_id || fingerprintPublicKey(row.public_key) !== row.fingerprint)
		throw new Error("channel identity invalid");
	canonicalKey(row.public_key);
	return row;
}

function currentPeer(db: Database, peerDeviceId: string): Peer {
	const row = db
		.prepare("SELECT public_key, pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?")
		.get(peerDeviceId) as Peer | undefined;
	if (
		!row?.public_key ||
		!row.pinned_fingerprint ||
		fingerprintPublicKey(row.public_key) !== row.pinned_fingerprint
	)
		throw new ChannelNegotiationError("trust");
	canonicalKey(row.public_key);
	return row;
}

function captureContext(input: ChannelInput) {
	const passDeadline = performance.now() + 60_000;
	const options = { ...input };
	const origin = new URL(options.logicalOrigin);
	if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== options.logicalOrigin)
		throw new Error("channel origin invalid");
	if (!options.scopeId || options.scopeId.trim() !== options.scopeId)
		throw new Error("channel scope invalid");
	if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1))
		throw new Error("channel limit invalid");
	if (options.deadlineMs !== undefined && !Number.isFinite(options.deadlineMs))
		throw new Error("channel deadline invalid");
	ensureDeviceIdentity(options.db, { keysDir: options.keysDir });
	return {
		...options,
		deadlineMs: Math.min(options.deadlineMs ?? passDeadline, passDeadline),
		limit: Math.min(options.limit ?? 500, 1000),
		local: currentIdentity(options.db),
		peer: currentPeer(options.db, options.peerDeviceId),
		// Progress is saved only into this pairing, even if it is deleted and created again.
		pairingInstanceId: readPairingInstanceId(options.db, options.peerDeviceId),
		open: options.factory.open.bind(options.factory),
	};
}

function checkAuthorization(context: Context): void {
	const local = currentIdentity(context.db);
	const peer = currentPeer(context.db, context.peerDeviceId);
	if (
		local.device_id !== context.local.device_id ||
		local.public_key !== context.local.public_key ||
		peer.public_key !== context.peer.public_key ||
		peer.pinned_fingerprint !== context.peer.pinned_fingerprint ||
		// A pairing deleted and created again is not the one this pass started under.
		(context.pairingInstanceId &&
			readPairingInstanceId(context.db, context.peerDeviceId) !== context.pairingInstanceId)
	)
		throw new ChannelNegotiationError("trust");
	if (context.coordinatorFreeLane) {
		const eligibility = coordinatorFreeEligibility(context.db, {
			peerDeviceId: context.peerDeviceId,
			channelAuthenticated: true,
			keysDir: context.keysDir,
		});
		if (!eligibility.eligible) throw new ChannelNegotiationError("scope");
		return;
	}
	const admission = parseSyncScopeRequest(context.scopeId, true, {
		db: context.db,
		localDeviceId: local.device_id,
		localSigningPublicKey: local.public_key,
		peerDeviceId: context.peerDeviceId,
		authenticatedPeerSigningKey: peer.public_key,
		negotiatedCapability: "scoped",
	});
	if (!admission.ok) throw new ChannelNegotiationError("scope");
}

function validatePullPayload(context: Context, url: URL, payload: Record<string, unknown>): void {
	if (payload.scope_id !== context.scopeId) throw new Error("channel response scope invalid");
	if (url.pathname === "/v1/ops") {
		if (!Array.isArray(payload.ops)) throw new Error("channel ops invalid");
		for (const raw of payload.ops) {
			const op = raw as Partial<ReplicationOp> | null;
			if (
				!op ||
				op.scope_id !== context.scopeId ||
				op.device_id !== context.peerDeviceId ||
				op.clock_device_id !== context.peerDeviceId
			)
				throw new Error("channel op source or scope invalid");
		}
	}
	if (url.pathname === "/v1/snapshot" && !Array.isArray(payload.items))
		throw new Error("channel snapshot invalid");
}

async function openChannelConnection(context: Context, options: Parameters<Context["open"]>[0]) {
	checkAuthorization(context);
	const connection = await context.open(options);
	const owned = adoptPeerHttpConnection(connection);
	try {
		checkAuthorization(context);
		if (
			!owned.valid ||
			readAuthenticatedRelayNoisePeerPin(owned.duplex) !== canonicalKey(context.peer.public_key)
		)
			throw new ChannelNegotiationError("trust");
		return owned;
	} catch (error) {
		await owned.dispose(new Error("channel trust invalid"));
		throw error;
	}
}

function channelExecutor(context: Context): RequestJsonExecutor {
	let negotiationFailure: ChannelNegotiationError | undefined;
	const execute = createPeerHttpExecutor({
		signal: context.signal,
		deadlineMs: context.deadlineMs,
		factory: {
			open: async (options) => {
				try {
					return await openChannelConnection(context, options);
				} catch (error) {
					if (error instanceof ChannelNegotiationError) negotiationFailure = error;
					if (error instanceof UnexpectedPeerError)
						negotiationFailure = new ChannelNegotiationError("trust");
					throw error;
				}
			},
		},
	});
	return async (method, target, options = {}) => {
		checkAuthorization(context);
		const url = new URL(target);
		if (url.origin !== context.logicalOrigin) throw new Error("channel target invalid");
		// The HTTP executor sanitizes transport exceptions, so retain local
		// authorization failures separately without changing its error contract.
		const response = await execute(method, target, options).catch((error) => {
			throw negotiationFailure ?? error;
		});
		checkAuthorization(context);
		const [status, payload] = response;
		if (method === "GET" && url.pathname !== "/v1/status" && status === 200 && payload)
			validatePullPayload(context, url, payload);
		if (status === 401) throw new ChannelNegotiationError("trust");
		if (status === 403) throw new ChannelNegotiationError("scope");
		if (status >= 400 && status !== 409 && status !== 413)
			throw new Error("channel request failed");
		return response;
	};
}

function signedHeaders(context: Context, method: string, url: string, bodyBytes: Buffer) {
	return {
		...buildDirectPeerAuthHeaders({
			deviceId: context.local.device_id,
			recipientId: context.peerDeviceId,
			method,
			url,
			bodyBytes,
			keysDir: context.keysDir,
			dbPath: context.dbPath,
		}),
		[SYNC_CAPABILITY_HEADER]: "scoped",
		[SYNC_FEATURES_HEADER]: LOCAL_SYNC_FEATURES.join(","),
	};
}

function checkedBoundary(value: unknown, scopeId: string): Scope["sync_reset"] {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("channel status invalid");
	const b = value as Scope["sync_reset"];
	if (
		b.scope_id !== scopeId ||
		!Number.isSafeInteger(b.generation) ||
		b.generation < 1 ||
		typeof b.snapshot_id !== "string" ||
		!b.snapshot_id.trim() ||
		!(b.baseline_cursor === null || typeof b.baseline_cursor === "string") ||
		!(b.retained_floor_cursor === null || typeof b.retained_floor_cursor === "string")
	)
		throw new Error("channel status invalid");
	return b;
}

async function fetchStatus(context: Context, execute: RequestJsonExecutor) {
	const url = `${context.logicalOrigin}/v1/status?${new URLSearchParams({ scope_id: context.scopeId })}`;
	const [status, payload] = await execute("GET", url, {
		headers: signedHeaders(context, "GET", url, Buffer.alloc(0)),
	});
	if (status === 409 && payload?.error === "reset_required")
		throw new ChannelNegotiationError("scope");
	if (
		status === 200 &&
		payload &&
		(payload.device_id !== context.peerDeviceId ||
			payload.fingerprint !== context.peer.pinned_fingerprint)
	)
		throw new ChannelNegotiationError("trust");
	if (status === 200 && payload && String(payload.protocol_version) !== "2")
		throw new ChannelNegotiationError("compatibility");
	if (
		status !== 200 ||
		!payload ||
		payload.device_id !== context.peerDeviceId ||
		payload.fingerprint !== context.peer.pinned_fingerprint ||
		String(payload.protocol_version) !== "2" ||
		payload.sync_capability !== "scoped" ||
		!Array.isArray(payload.authorized_scopes) ||
		payload.authorized_scopes.length !== 1
	)
		throw new Error("channel status invalid");
	const scope = payload.authorized_scopes[0] as Scope | null;
	if (!scope || scope.scope_id !== context.scopeId) throw new Error("channel status invalid");
	const boundary = checkedBoundary(scope.sync_reset, context.scopeId);
	const top = checkedBoundary(payload.sync_reset, context.scopeId);
	for (const key of [
		"generation",
		"snapshot_id",
		"baseline_cursor",
		"retained_floor_cursor",
	] as const)
		if (top[key] !== boundary[key]) throw new Error("channel status invalid");
	return { scope, features: payload.sync_features, appliedCursor: appliedCursor(scope) };
}

/** The peer's pull cursor for this device, when it reports one in the right shape. */
function appliedCursor(scope: Scope): string | null {
	const value = (scope as { applied_cursor?: unknown }).applied_cursor;
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	const separator = trimmed.indexOf("|");
	return separator > 0 && separator < trimmed.length - 1 ? trimmed : null;
}

/** Cursors order by `created_at` text, then op ID, the same order the push window uses. */
function laterCursor(a: string | null, b: string | null): string | null {
	if (!a) return b;
	if (!b) return a;
	const [aTime, aOp] = [a.slice(0, a.indexOf("|")), a.slice(a.indexOf("|") + 1)];
	const [bTime, bOp] = [b.slice(0, b.indexOf("|")), b.slice(b.indexOf("|") + 1)];
	if (aTime !== bTime) return aTime > bTime ? a : b;
	return aOp >= bOp ? a : b;
}

function loadOutbound(
	context: Context,
	boundary: SyncChannelBoundary,
	appliedByPeer: string | null,
): ReplicationOp[] {
	const progress = getSyncChannelProgress(context.db, context.peerDeviceId, context.scopeId);
	if (!hasCompletedSyncChannelBoundary(progress, boundary))
		throw new Error("channel progress changed");
	// The peer may already hold ops this channel never sent, for example from
	// direct sync before relay. Start after whichever position is later.
	const cursor = laterCursor(progress?.last_acked_cursor ?? null, appliedByPeer);
	const separator = cursor?.indexOf("|") ?? -1;
	const timestamp = cursor?.slice(0, separator) ?? "";
	const opId = cursor?.slice(separator + 1) ?? "";
	return context.db
		.prepare(`SELECT * FROM replication_ops WHERE device_id = ? AND scope_id = ?
		AND (? IS NULL OR created_at > ? OR (created_at = ? AND op_id > ?))
		ORDER BY created_at, op_id LIMIT ?`)
		.all(
			context.local.device_id,
			context.scopeId,
			cursor,
			timestamp,
			timestamp,
			opId,
			context.limit,
		) as ReplicationOp[];
}

function pushBody(scopeId: string, ops: ReplicationOp[]): Buffer {
	return Buffer.from(
		JSON.stringify({
			scope_id: scopeId,
			ops,
			sync_capability: "scoped",
			sync_features: LOCAL_SYNC_FEATURES,
		}),
	);
}

function planBatches(scopeId: string, ops: ReplicationOp[]): ReplicationOp[][] {
	if (ops.length === 0) return [];
	if (pushBody(scopeId, ops).length <= MAX_BODY_BYTES) return [ops];
	if (ops.length === 1) throw new Error("channel operation too large");
	const middle = Math.floor(ops.length / 2);
	return [
		...planBatches(scopeId, ops.slice(0, middle)),
		...planBatches(scopeId, ops.slice(middle)),
	];
}

function checkPushReply(payload: Record<string, unknown> | null, scopeId: string): void {
	if (
		!payload ||
		payload.scope_id !== scopeId ||
		payload.error != null ||
		(payload.errors !== undefined &&
			(!Array.isArray(payload.errors) || payload.errors.length !== 0)) ||
		(payload.rejected !== undefined && payload.rejected !== 0) ||
		(payload.rejections !== undefined &&
			(!Array.isArray(payload.rejections) || payload.rejections.length !== 0))
	)
		throw new Error("channel push rejected");
}

/** The ops of a batch the peer may receive now, as they go out. */
function sendableNow(context: Context, batch: ReplicationOp[]): ReplicationOp[] {
	if (context.coordinatorFreeLane)
		return coordinatorFreeSendableNow(context.db, batch, laneOf(context));
	return opsStillSendableToPeer(context.db, batch, context.peerDeviceId, context.local.device_id);
}

function laneOf(context: Context) {
	return {
		localDeviceId: context.local.device_id,
		peerDeviceId: context.peerDeviceId,
		keysDir: context.keysDir,
	};
}

async function pushBatch(
	context: Context,
	execute: RequestJsonExecutor,
	batch: ReplicationOp[],
): Promise<void> {
	// Opening a channel can wait on the network, so the body is decided, built and
	// signed only once it is open. This first check only avoids opening a channel
	// for a batch with nothing left to send. Split retries come back here.
	if (sendableNow(context, batch).length === 0) return;
	const lane = context.coordinatorFreeLane ? `?lane=${COORDINATOR_FREE_LANE}` : "";
	const url = `${context.logicalOrigin}/v1/ops${lane}`;
	let ops: ReplicationOp[] = [];
	const [status, payload] = await execute("POST", url, {
		prepare: () => {
			ops = sendableNow(context, batch);
			const bodyBytes = pushBody(context.scopeId, ops);
			return { bodyBytes, headers: signedHeaders(context, "POST", url, bodyBytes) };
		},
	});
	if (
		status === 413 &&
		(payload?.error === "payload_too_large" || payload?.error === "too_many_ops") &&
		ops.length > 1
	) {
		const middle = Math.floor(ops.length / 2);
		await pushBatch(context, execute, ops.slice(0, middle));
		await pushBatch(context, execute, ops.slice(middle));
		return;
	}
	if (status !== 200) throw new Error("channel push failed");
	checkPushReply(payload, context.scopeId);
	checkAuthorization(context);
	context.db.transaction(() => {
		recordSyncTransferReceipts(
			context.db,
			context.peerDeviceId,
			"send",
			ops.map((op) => op.op_id),
		);
		recordSyncTransferObservation(context.db, context.peerDeviceId, "send");
	})();
}

async function pushOutbound(
	context: Context,
	execute: RequestJsonExecutor,
	features: unknown,
	boundary: SyncChannelBoundary,
	appliedByPeer: string | null,
): Promise<number> {
	checkAuthorization(context);
	const window = loadOutbound(context, boundary, appliedByPeer);
	const [ops, cursor] = filterReplicationOpsForSyncWithStatus(
		context.db,
		window,
		context.peerDeviceId,
		{
			localDeviceId: context.local.device_id,
			supportsReassignScope: supportsSyncFeature(features, "reassign_scope"),
		},
	);
	const save = (acked: string) =>
		saveSyncChannelOutboundAck(context.db, {
			peerDeviceId: context.peerDeviceId,
			scopeId: context.scopeId,
			boundary,
			cursor: acked,
			pairingInstanceId: context.pairingInstanceId,
		});
	// Each confirmed batch saves its own ACK, so a pass that runs out of time keeps
	// what the peer already applied instead of resending the whole window next pass.
	for (const batch of planBatches(context.scopeId, ops)) {
		await pushBatch(context, execute, batch);
		checkAuthorization(context);
		const last = batch.at(-1);
		if (last) save(`${last.created_at}|${last.op_id}`);
	}
	checkAuthorization(context);
	// The window cursor also covers ops filtered out after the last one sent. An
	// empty window means the peer's reported position already covers everything.
	const saved = getSyncChannelProgress(context.db, context.peerDeviceId, context.scopeId);
	const reached = laterCursor(laterCursor(cursor, appliedByPeer), saved?.last_acked_cursor ?? null);
	// A peer whose reported position is behind the saved ACK changes nothing.
	if (reached && reached !== saved?.last_acked_cursor) save(reached);
	return ops.length;
}

/** Appends the factory's first relay reason, if any, to the existing generic local error. */
function failedResult(
	result: SyncScopeResult,
	factory: ScopedChannelSyncOptions["factory"],
	error: string,
): SyncScopeResult {
	const reason = factory.failureReason?.();
	if (!reason) return { ...result, ok: false, error };
	return { ...result, ok: false, error: `${error}: ${reason}`, relayFailureReason: reason };
}

function failedPullResult(
	options: ScopedChannelSyncOptions,
	result: SyncScopeResult,
): SyncScopeResult {
	const errorCode =
		result.receiveFailureCode ??
		(result.failureCategory === "scope" ? "scope_rejected" : "exchange_failed");
	recordSyncTransferObservation(options.db, options.peerDeviceId, "receive", { errorCode });
	// Only guidance composed here from a checked refusal is kept. Peer text never is.
	const guidance = result.entryTooLarge ? syncEntryTooLargeMessage(result.entryTooLarge) : null;
	const error = guidance ? `channel pull failed: ${guidance}` : "channel pull failed";
	return failedResult(result, options.factory, error);
}

function completeChannelPull(context: Context, boundary: SyncChannelBoundary): void {
	// One Space per pass proves the receive path works, but other scopes stay unretried.
	recordSyncTransferObservation(context.db, context.peerDeviceId, "receive", {
		preserveScopedError: true,
	});
	checkAuthorization(context);
	saveSyncChannelCompletedBoundary(context.db, {
		peerDeviceId: context.peerDeviceId,
		scopeId: context.scopeId,
		boundary,
		pairingInstanceId: context.pairingInstanceId,
	});
}

function failedChannelExchange(
	options: ScopedChannelSyncOptions,
	result: SyncScopeResult,
	error: unknown,
	phase: { established: boolean; sending: boolean },
): SyncScopeResult {
	if (phase.established)
		recordSyncTransferObservation(
			options.db,
			options.peerDeviceId,
			phase.sending ? "send" : "receive",
			{
				errorCode: "exchange_failed",
			},
		);
	if (!phase.established && error instanceof ChannelNegotiationError)
		result = { ...result, failureCategory: error.category };
	return failedResult(result, options.factory, "scoped channel exchange failed");
}

/** Internal, opt-in scoped exchange. Never discovers addresses or refreshes authorization. */
export async function syncScopedChannelOnce(
	options: ScopedChannelSyncOptions,
): Promise<SyncScopeResult> {
	let established = false;
	let sending = false;
	let result: SyncScopeResult = {
		scope_id: options.scopeId,
		ok: false,
		opsIn: 0,
		opsOut: 0,
		bootstrapped: false,
	};
	try {
		const context = captureContext(options);
		checkAuthorization(context);
		const execute = channelExecutor(context);
		const status = await fetchStatus(context, execute);
		established = true;
		checkAuthorization(context);
		const progress = getSyncChannelProgress(context.db, context.peerDeviceId, context.scopeId);
		result = await syncScopedPeerPull(context.db, {
			peerDeviceId: context.peerDeviceId,
			baseUrl: context.logicalOrigin,
			deviceId: context.local.device_id,
			scope: status.scope,
			requestExecutor: execute,
			keysDir: context.keysDir,
			dbPath: context.dbPath,
			scanner: context.scanner,
			limit: context.limit,
			completedNullBaseline: hasCompletedSyncChannelBoundary(progress, status.scope.sync_reset),
			pinnedFingerprint: context.peer.pinned_fingerprint,
			pairingInstanceId: context.pairingInstanceId,
			sourceDeviceId: context.peerDeviceId,
			validateCurrentAuthorization: () => checkAuthorization(context),
			invalidateCompletedBoundary: () =>
				clearSyncChannelProgress(
					context.db,
					context.peerDeviceId,
					context.scopeId,
					context.pairingInstanceId,
				),
		});
		if (!result.ok) return failedPullResult(options, result);
		completeChannelPull(context, status.scope.sync_reset);
		sending = true;
		const opsOut = await pushOutbound(
			context,
			execute,
			status.features,
			status.scope.sync_reset,
			status.appliedCursor,
		);
		return { ...result, opsOut };
	} catch (error) {
		return failedChannelExchange(options, result, error, { established, sending });
	}
}

const LANE_QUERY = { lane: COORDINATOR_FREE_LANE };

/** The peer's boundary when it takes part in sync without a coordinator, or null. */
async function fetchLaneStatus(context: Context, execute: RequestJsonExecutor) {
	const url = `${context.logicalOrigin}/v1/status?${new URLSearchParams(LANE_QUERY)}`;
	const [status, payload] = await execute("GET", url, {
		headers: signedHeaders(context, "GET", url, Buffer.alloc(0)),
	});
	if (
		status !== 200 ||
		payload?.device_id !== context.peerDeviceId ||
		payload.fingerprint !== context.peer.pinned_fingerprint
	)
		throw new ChannelNegotiationError("trust");
	const lane = payload.coordinator_free as { consent?: unknown; sync_reset?: unknown } | undefined;
	if (lane?.consent !== true) return null;
	return checkedBoundary(lane.sync_reset, DEFAULT_SYNC_SCOPE_ID);
}

/** The ops applied, or null when the peer can't continue from this device's position. */
async function pullLane(
	context: Context,
	execute: RequestJsonExecutor,
	boundary: Scope["sync_reset"],
): Promise<number | null> {
	const [since] = getReplicationCursor(
		context.db,
		context.peerDeviceId,
		COORDINATOR_FREE_CURSOR_SCOPE,
	);
	const query = new URLSearchParams({
		...LANE_QUERY,
		limit: String(context.limit),
		generation: String(boundary.generation),
		snapshot_id: boundary.snapshot_id,
	});
	if (boundary.baseline_cursor) query.set("baseline_cursor", boundary.baseline_cursor);
	if (since) query.set("since", since);
	const url = `${context.logicalOrigin}/v1/ops?${query}`;
	const [status, payload] = await execute("GET", url, {
		headers: signedHeaders(context, "GET", url, Buffer.alloc(0)),
	});
	if (status === 409 && payload?.error === "reset_required") return null;
	if (status !== 200 || !payload) throw new Error("channel pull failed");
	const ops = extractReplicationOps(payload);
	if (!Array.isArray(payload.ops) || ops.length !== payload.ops.length)
		throw new Error("channel pull returned malformed ops");
	checkAuthorization(context);
	const applied = applyCoordinatorFreeOps(context.db, ops, {
		localDeviceId: context.local.device_id,
		peerDeviceId: context.peerDeviceId,
		peerFingerprint: context.peer.pinned_fingerprint,
		scanner: context.scanner,
	});
	if (applied.rejections.length > 0) throw new Error("channel pull rejected");
	if (typeof payload.next_cursor === "string")
		setReplicationCursor(
			context.db,
			context.peerDeviceId,
			{ lastApplied: payload.next_cursor },
			COORDINATOR_FREE_CURSOR_SCOPE,
		);
	return applied.applied;
}

/**
 * Whether this device can still send the peer everything after its lane push cursor. Once it has
 * pruned history the peer hasn't acknowledged, a push would carry only the surviving ops and then
 * advance the cursor as if the peer had them all.
 */
function laneHistoryRetained(context: Context): boolean {
	const floor = getSyncResetState(context.db).retained_floor_cursor;
	if (floor == null) return true;
	const [, acked] = getReplicationCursor(
		context.db,
		context.peerDeviceId,
		COORDINATOR_FREE_CURSOR_SCOPE,
	);
	return acked != null && acked >= floor;
}

async function pushLane(context: Context, execute: RequestJsonExecutor): Promise<number> {
	const cursor = getReplicationCursor(
		context.db,
		context.peerDeviceId,
		COORDINATOR_FREE_CURSOR_SCOPE,
	)[1];
	const [timestamp = "", opId = ""] = cursor
		? [cursor.slice(0, cursor.indexOf("|")), cursor.slice(cursor.indexOf("|") + 1)]
		: [];
	const window = context.db
		.prepare(`SELECT * FROM replication_ops WHERE device_id = ? AND scope_id = ?
		AND (? IS NULL OR created_at > ? OR (created_at = ? AND op_id > ?))
		ORDER BY created_at, op_id LIMIT ?`)
		.all(
			context.local.device_id,
			DEFAULT_SYNC_SCOPE_ID,
			cursor,
			timestamp,
			timestamp,
			opId,
			context.limit,
		) as ReplicationOp[];
	const { allowed, nextCursor } = coordinatorFreeOutboundOps(context.db, window, laneOf(context));
	const save = (acked: string) =>
		setReplicationCursor(
			context.db,
			context.peerDeviceId,
			{ lastAcked: acked },
			COORDINATOR_FREE_CURSOR_SCOPE,
		);
	for (const batch of planBatches(DEFAULT_SYNC_SCOPE_ID, allowed)) {
		await pushBatch(context, execute, batch);
		const last = batch.at(-1);
		if (last) save(`${last.created_at}|${last.op_id}`);
	}
	if (nextCursor) save(nextCursor);
	return allowed.length;
}

/**
 * Sync without a coordinator over an authenticated channel: pull the peer's shared memories,
 * then send this device's. Nothing moves unless both devices consider each other eligible.
 * When the peer can't continue from this device's position, the exchange records that
 * recovery is unavailable and leaves every cursor where it was.
 */
export async function syncCoordinatorFreeChannelOnce(
	options: CoordinatorFreeChannelSyncOptions,
): Promise<SyncScopeResult> {
	const result: SyncScopeResult = {
		scope_id: DEFAULT_SYNC_SCOPE_ID,
		ok: false,
		opsIn: 0,
		opsOut: 0,
		bootstrapped: false,
	};
	try {
		const input = { ...options, scopeId: DEFAULT_SYNC_SCOPE_ID, coordinatorFreeLane: true };
		const context = captureContext(input);
		checkAuthorization(context);
		const execute = channelExecutor(context);
		const boundary = await fetchLaneStatus(context, execute);
		if (!boundary) return { ...result, ok: true };
		// Checked before anything moves, so every cursor stays where it was.
		const opsIn = laneHistoryRetained(context) ? await pullLane(context, execute, boundary) : null;
		if (opsIn === null) {
			recordSyncAttempt(context.db, context.peerDeviceId, {
				ok: false,
				error: COORDINATOR_FREE_RECOVERY_UNAVAILABLE,
			});
			return { ...result, error: COORDINATOR_FREE_RECOVERY_UNAVAILABLE };
		}
		const opsOut = await pushLane(context, execute);
		return { ...result, ok: true, opsIn, opsOut };
	} catch (error) {
		const category = error instanceof ChannelNegotiationError ? error.category : undefined;
		const failed = category ? { ...result, failureCategory: category } : result;
		return failedResult(failed, options.factory, "coordinator-free channel exchange failed");
	}
}
