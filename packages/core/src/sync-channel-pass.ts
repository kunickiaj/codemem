import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { UnexpectedPeerError } from "@libp2p/interface";
import {
	applyCoordinatorFreeOps,
	applyCoordinatorFreeSnapshot,
	COORDINATOR_FREE_CURSOR_SCOPE,
	COORDINATOR_FREE_LANE,
	COORDINATOR_FREE_PAIR_ACCEPTED_FIELD,
	COORDINATOR_FREE_RECOVERY_UNAVAILABLE,
	COORDINATOR_FREE_SNAPSHOT,
	coordinatorFreeEligibility,
	coordinatorFreeOutboundOps,
	coordinatorFreeSendableNow,
	coordinatorFreeSnapshotTransferId,
	readCoordinatorFreeSnapshot,
	saveCoordinatorFreeSnapshot,
	snapshotResumeCursor,
	withAcceptedPairing,
} from "./coordinator-free-lane.js";
import type { Database } from "./db.js";
import { deviceAnswersChanged, readDeviceAnswers } from "./device-answers.js";
import {
	captureLegacySourceAdmission,
	type LegacySourceAdmission,
	type LegacySourceCutoffSelection,
	requireLegacySourceAdmission,
} from "./legacy-source-cutoff.js";
import {
	legacySourceGenerationFields,
	legacySourceResponseMatches,
} from "./legacy-source-generation-wire.js";
import { legacySourceTransportScopes } from "./legacy-source-history-store.js";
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
	pushSyncFeatures,
	SYNC_CAPABILITY_HEADER,
	SYNC_FEATURES_HEADER,
	supportsSyncFeature,
	syncProtocolMismatch,
} from "./sync-capability.js";
import {
	clearSyncChannelProgress,
	getSyncChannelProgress,
	hasCompletedSyncChannelBoundary,
	type SyncChannelBoundary,
	saveSyncChannelCompletedBoundary,
	saveSyncChannelOutboundAck,
} from "./sync-channel-progress.js";
import {
	hasStatement,
	statementsThatFit,
	syncEntryTooLargeMessage,
	withoutStatement,
} from "./sync-entry-size.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import { ensureDeviceIdentity, fingerprintPublicKey } from "./sync-identity.js";
import { writeWithoutWaiting } from "./sync-locked-store.js";
import { todaysSyncRefusalCode } from "./sync-outdated-peers.js";
import {
	recordSyncAttempt,
	type SyncFailureCategory,
	type SyncScopeResult,
	syncScopedPeerPull,
} from "./sync-pass.js";
import {
	coordinatorFreeSnapshotItemsForKeys,
	DEFAULT_SYNC_SCOPE_ID,
	extractReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	getReplicationCursor,
	getSyncResetState,
	loadCoordinatorFreeSnapshotPage,
	opsStillSendableToPeer,
	setReplicationCursor,
} from "./sync-replication.js";
import {
	isTransferPausedReply,
	parseSyncScopeRequest,
	TRANSFER_PAUSED_ERROR,
} from "./sync-scope-protocol.js";
import {
	recordSyncTransferObservation,
	recordSyncTransferReceipts,
} from "./sync-transfer-activity.js";
import { completeScopePull } from "./sync-transfer-scope-settle.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

const MAX_BODY_BYTES = 1_048_576;
export interface ScopedChannelSyncOptions {
	db: Database;
	peerDeviceId: string;
	scopeId: string;
	/** Every Space the relay serves for this device, of which this pass pulls `scopeId`. */
	servedScopeIds?: readonly string[];
	logicalOrigin: string;
	/** Relay factories report their first route failure, which the result records locally. */
	factory: PeerHttpConnectionFactory & { failureReason?: () => RelayFailureReason | undefined };
	keysDir?: string;
	dbPath?: string;
	scanner?: SecretScanner;
	limit?: number;
	signal?: AbortSignal;
	deadlineMs?: number;
	/** Explicit generation-bound scoped ops pulls. */
	legacySourceChannelOpsScopeIds?: ReadonlySet<string>;
	/** Explicit generation-bound source-only snapshot pulls, separate from ops. */
	legacySourceChannelSnapshotScopeIds?: ReadonlySet<string>;
	/** Explicit generation-bound POST scopes. Also fences writes into these scopes from other scopes. */
	legacySourceChannelPostScopeIds?: ReadonlySet<string>;
}

/** Sync without a coordinator runs in the default scope's place, so it names no scope. */
export type CoordinatorFreeChannelSyncOptions = Omit<
	ScopedChannelSyncOptions,
	| "scopeId"
	| "legacySourceChannelOpsScopeIds"
	| "legacySourceChannelSnapshotScopeIds"
	| "legacySourceChannelPostScopeIds"
>;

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
		...durableChannelSelection(options),
		deadlineMs: Math.min(options.deadlineMs ?? passDeadline, passDeadline),
		limit: Math.min(options.limit ?? 500, 1000),
		local: currentIdentity(options.db),
		peer: currentPeer(options.db, options.peerDeviceId),
		// Progress is saved only into this pairing, even if it is deleted and created again.
		pairingInstanceId: readPairingInstanceId(options.db, options.peerDeviceId),
		// How far it read is saved only while nobody has answered a question about a device since.
		deviceAnswers: readDeviceAnswers(options.db),
		open: options.factory.open.bind(options.factory),
	};
}

function durableChannelSelection(options: ChannelInput) {
	if (options.coordinatorFreeLane) return {};
	const { db } = options;
	return {
		legacySourceChannelOpsScopeIds: legacySourceTransportScopes(
			db,
			options.legacySourceChannelOpsScopeIds,
		),
		legacySourceChannelSnapshotScopeIds: legacySourceTransportScopes(
			db,
			options.legacySourceChannelSnapshotScopeIds,
		),
		legacySourceChannelPostScopeIds: legacySourceTransportScopes(
			db,
			options.legacySourceChannelPostScopeIds,
		),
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
		checkChannelReply(context, method, url, response);
		return response;
	};
}

function selectsChannelScope(context: Context): boolean {
	const {
		scopeId,
		legacySourceChannelOpsScopeIds: ops,
		legacySourceChannelSnapshotScopeIds: snapshots,
	} = context;
	return (
		!context.coordinatorFreeLane && (ops?.has(scopeId) === true || snapshots?.has(scopeId) === true)
	);
}

function isSelectedChannelRead(context: Context, method: string, path: string) {
	return (
		method === "GET" &&
		(path === "/v1/ops" || path === "/v1/snapshot") &&
		selectsChannelScope(context)
	);
}

function mayPauseForSnapshotReceipt(context: Context, method: string, path: string) {
	return (
		method === "GET" &&
		path === "/v1/snapshot" &&
		!context.coordinatorFreeLane &&
		Boolean(
			context.legacySourceChannelOpsScopeIds?.size ||
				context.legacySourceChannelSnapshotScopeIds?.size,
		)
	);
}

function channelPostScopes(context: Context) {
	if (!context.coordinatorFreeLane && context.legacySourceChannelPostScopeIds?.size)
		return context.legacySourceChannelPostScopeIds;
}

function checkChannelReply(
	context: Context,
	method: string,
	url: URL,
	[status, payload]: Awaited<ReturnType<RequestJsonExecutor>>,
): void {
	// The selected apply path checks the echo and content before touching progress.
	const selected = isSelectedChannelRead(context, method, url.pathname);
	if (
		isTransferPausedReply(status, payload) &&
		(selected ||
			mayPauseForSnapshotReceipt(context, method, url.pathname) ||
			(method === "POST" && url.pathname === "/v1/ops" && channelPostScopes(context)))
	)
		return;
	if (!selected && method === "GET" && url.pathname !== "/v1/status" && status === 200 && payload)
		validatePullPayload(context, url, payload);
	if (status === 401) throw new ChannelNegotiationError("trust");
	if (status === 403) throw new ChannelNegotiationError("scope");
	if (status >= 400 && status !== 409 && status !== 413) throw new Error("channel request failed");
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

/** Where the peer's copy of this Space's stream ends, so where the next push starts. */
function outboundStart(
	context: Context,
	boundary: SyncChannelBoundary,
	appliedByPeer: string | null,
): string | null {
	const progress = getSyncChannelProgress(context.db, context.peerDeviceId, context.scopeId);
	if (!hasCompletedSyncChannelBoundary(progress, boundary))
		throw new Error("channel progress changed");
	// The peer may already hold ops this channel never sent, for example from
	// direct sync before relay. Start after whichever position is later.
	return laterCursor(progress?.last_acked_cursor ?? null, appliedByPeer);
}

function loadOutboundPage(context: Context, cursor: string | null): ReplicationOp[] {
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

function pushBody(
	scopeId: string,
	ops: ReplicationOp[],
	admission?: LegacySourceAdmission,
): Buffer {
	return Buffer.from(
		JSON.stringify({
			scope_id: scopeId,
			...legacySourceGenerationFields(scopeId, admission),
			ops,
			sync_capability: "scoped",
			sync_features: pushSyncFeatures(),
		}),
	);
}

function planBatches(
	scopeId: string,
	ops: ReplicationOp[],
	admission?: LegacySourceAdmission,
): ReplicationOp[][] {
	if (ops.length === 0) return [];
	if (pushBody(scopeId, ops.map(withoutStatement), admission).length <= MAX_BODY_BYTES)
		return [ops];
	if (ops.length === 1) throw new Error("channel operation too large");
	const middle = Math.floor(ops.length / 2);
	return [
		...planBatches(scopeId, ops.slice(0, middle), admission),
		...planBatches(scopeId, ops.slice(middle), admission),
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
function sendableNow(
	context: Context,
	batch: ReplicationOp[],
	onProjectMoveHeld?: (op: ReplicationOp) => void,
): ReplicationOp[] {
	if (context.coordinatorFreeLane)
		return coordinatorFreeSendableNow(context.db, batch, laneOf(context));
	return opsStillSendableToPeer(context.db, batch, context.peerDeviceId, context.local.device_id, {
		keysDir: context.keysDir,
		onProjectMoveHeld,
	});
}

function laneOf(context: Context) {
	return {
		localDeviceId: context.local.device_id,
		peerDeviceId: context.peerDeviceId,
		keysDir: context.keysDir,
	};
}

type DecideBatch = (context: Context, batch: ReplicationOp[]) => ReplicationOp[];

interface ChannelPushBatch {
	decide?: DecideBatch;
	admission?: LegacySourceAdmission;
	acknowledge?: (ops: ReplicationOp[]) => void;
	holdReceiverOnly?: (op: ReplicationOp) => void;
	/** Set after the peer found a request with statements too large. */
	withoutStatements?: boolean;
}

async function pushBatch(
	context: Context,
	execute: RequestJsonExecutor,
	batch: ReplicationOp[],
	options: ChannelPushBatch = {},
): Promise<void> {
	const { decide = sendableNow, admission } = options;
	// Opening a channel can wait on the network, so the body is decided, built and
	// signed only once it is open. This first check only avoids opening a channel
	// for a batch with nothing left to send. Split retries come back here.
	if (decide(context, batch).length === 0) return;
	const lane = context.coordinatorFreeLane ? `?${new URLSearchParams(LANE_QUERY)}` : "";
	const url = `${context.logicalOrigin}/v1/ops${lane}`;
	let ops: ReplicationOp[] = [];
	let preparingFailed: unknown;
	const prepare = () => {
		try {
			ops = decide(context, batch);
			ops = options.withoutStatements ? ops.map(withoutStatement) : statementsThatFit(ops);
			const bodyBytes = pushBody(context.scopeId, ops, admission);
			return { bodyBytes, headers: signedHeaders(context, "POST", url, bodyBytes) };
		} catch (error) {
			preparingFailed = error;
			throw error;
		}
	};
	const [status, payload] = await execute("POST", url, { prepare }).catch((error) => {
		throw preparingFailed ?? error;
	});
	if (isTransferPausedReply(status, payload))
		return holdChannelPush(context, execute, ops, payload, options);
	if (canSplitChannelPush(status, payload, ops))
		return splitChannelPush(context, execute, ops, options);
	// The peer's limit can be below this device's. One entry goes again as it would without a statement.
	if (status === 413 && hasStatement(ops))
		return pushBatch(context, execute, batch, { ...options, withoutStatements: true });
	if (status !== 200) throw new Error("channel push failed");
	checkPushReply(payload, context.scopeId);
	checkAuthorization(context);
	if (!legacySourceResponseMatches(admission, payload))
		throw new TransferPausedError(context.scopeId);
	if (options.acknowledge) return options.acknowledge(ops);
	saveChannelSend(context, ops);
}

function saveChannelSend(context: Context, ops: ReplicationOp[]): void {
	const record = () => recordChannelSend(context, ops);
	if (context.coordinatorFreeLane) inAcceptedPairing(context, record);
	else context.db.transaction(record)();
}

function canSplitChannelPush(
	status: number,
	payload: Record<string, unknown> | null,
	ops: ReplicationOp[],
) {
	return (
		status === 413 &&
		ops.length > 1 &&
		(payload?.error === "payload_too_large" || payload?.error === "too_many_ops")
	);
}

async function splitChannelPush(
	context: Context,
	execute: RequestJsonExecutor,
	ops: ReplicationOp[],
	options: ChannelPushBatch,
) {
	const middle = Math.floor(ops.length / 2);
	await pushBatch(context, execute, ops.slice(0, middle), options);
	await pushBatch(context, execute, ops.slice(middle), options);
}

async function holdChannelPush(
	context: Context,
	execute: RequestJsonExecutor,
	ops: ReplicationOp[],
	payload: Record<string, unknown> | null,
	options: ChannelPushBatch,
) {
	// The receiver can hold an old copy in a source absent from this scoped request.
	if (!options.holdReceiverOnly || options.admission || payload?.scope_id || !ops.length)
		throw new TransferPausedError(context.scopeId);
	if (ops.length === 1 && ops[0]) return options.holdReceiverOnly(ops[0]);
	return splitChannelPush(context, execute, ops, options);
}

function recordChannelSend(context: Context, ops: ReplicationOp[]) {
	recordSyncTransferReceipts(
		context.db,
		context.peerDeviceId,
		"send",
		ops.map((op) => op.op_id),
	);
	recordSyncTransferObservation(context.db, context.peerDeviceId, "send");
}

function requireChannelPostWindow(
	context: Context,
	boundary: SyncChannelBoundary,
	admission: LegacySourceAdmission | undefined,
) {
	checkAuthorization(context);
	if (admission) requireLegacySourceAdmission(context.db, context.scopeId, admission);
	const progress = getSyncChannelProgress(context.db, context.peerDeviceId, context.scopeId);
	if (!hasCompletedSyncChannelBoundary(progress, boundary))
		throw new Error("channel progress changed");
	return progress;
}

function channelPostAdmission(context: Context, scopeIds: ReadonlySet<string>) {
	if (!scopeIds.has(context.scopeId)) return;
	const admission = captureLegacySourceAdmission(context.db, context.scopeId);
	if (!admission) throw new TransferPausedError(context.scopeId);
	return admission;
}

type FencedPostPageInput = {
	admission: LegacySourceAdmission | undefined;
	scopeIds: ReadonlySet<string>;
	appliedByPeer: string | null;
	/** Non-null only after an earlier page encountered a held op. */
	scanAfter: string | null;
};

function openFencedPostPage(
	context: Context,
	boundary: SyncChannelBoundary,
	{ admission, scopeIds, appliedByPeer, scanAfter }: FencedPostPageInput,
) {
	const { db, peerDeviceId, local } = context;
	const progress = requireChannelPostWindow(context, boundary, admission);
	// A status cursor carries no source generation. Only checked POSTs acknowledge selected rows.
	const peerPosition = admission ? null : appliedByPeer;
	const from = scanAfter ?? laterCursor(progress?.last_acked_cursor ?? null, peerPosition);
	const window = loadOutboundPage(context, from);
	const fence = projectMoveOutboundFence(window, from);
	let held = false;
	const cutoff: LegacySourceCutoffSelection = {
		scopeIds,
		admission,
		onRefusal: (_scope, reason) => {
			if (reason === "source_receipt_unavailable") held = true;
		},
	};
	const decide = (_ctx: Context, ops: ReplicationOp[]) =>
		db.transaction(() => {
			requireChannelPostWindow(context, boundary, admission);
			return opsStillSendableToPeer(db, ops, peerDeviceId, local.device_id, {
				keysDir: context.keysDir,
				legacySourceCutoff: cutoff,
				onProjectMoveHeld: fence.record,
			});
		})();
	return {
		admission,
		peerPosition,
		scanAfter,
		window,
		fence,
		cutoff,
		decide,
		get held() {
			return held;
		},
		holdReceiverOnly(op: ReplicationOp) {
			held = true;
			fence.record(op);
		},
	};
}

type FencedPostPage = ReturnType<typeof openFencedPostPage>;

function commitFencedPost(
	context: Context,
	boundary: SyncChannelBoundary,
	post: FencedPostPage,
	input: { acknowledged?: ReplicationOp[]; cursor: string | null },
) {
	return context.db
		.transaction(() => {
			const progress = requireChannelPostWindow(context, boundary, post.admission);
			const acknowledged = input.acknowledged ?? [];
			const confirmed = post.decide(context, acknowledged);
			const confirmedIds = new Set(confirmed.map(({ op_id }) => op_id));
			for (const op of acknowledged) if (!confirmedIds.has(op.op_id)) post.fence.record(op);
			if (confirmed.length) recordChannelSend(context, confirmed);
			const safe = input.cursor && !post.scanAfter ? post.fence.cap(input.cursor) : null;
			const saved = progress?.last_acked_cursor ?? null;
			if (safe && saved !== safe && laterCursor(saved, safe) === safe)
				saveSyncChannelOutboundAck(context.db, {
					peerDeviceId: context.peerDeviceId,
					scopeId: context.scopeId,
					boundary,
					cursor: safe,
					pairingInstanceId: context.pairingInstanceId,
					deviceAnswers: context.deviceAnswers,
				});
			return confirmed.length;
		})
		.immediate();
}

async function pushFencedOutboundPage(
	context: Context,
	execute: RequestJsonExecutor,
	features: unknown,
	boundary: SyncChannelBoundary,
	input: FencedPostPageInput,
) {
	const post = context.db.transaction(() => openFencedPostPage(context, boundary, input))();
	const [ops, cursor] = filterReplicationOpsForSyncWithStatus(
		context.db,
		post.window,
		context.peerDeviceId,
		{
			localDeviceId: context.local.device_id,
			keysDir: context.keysDir,
			legacySourceCutoff: post.cutoff,
			onProjectMoveHeld: post.fence.record,
			supportsReassignScope: supportsSyncFeature(features, "reassign_scope"),
		},
	);
	let sent = 0;
	const options = {
		admission: post.admission,
		decide: post.decide,
		holdReceiverOnly: post.holdReceiverOnly,
		acknowledge: (ops: ReplicationOp[]) => {
			const last = ops.at(-1);
			sent += commitFencedPost(context, boundary, post, {
				acknowledged: ops,
				cursor: last ? `${last.created_at}|${last.op_id}` : null,
			});
		},
	};
	for (const batch of planBatches(context.scopeId, ops, post.admission))
		await pushBatch(context, execute, batch, options);
	commitFencedPost(context, boundary, post, { cursor: laterCursor(cursor, post.peerPosition) });
	const full = post.window.length >= context.limit;
	const next = full && (post.scanAfter || post.fence.blocked) ? cursor : null;
	return { sent, held: post.held, next };
}

function fencedAck({ db, peerDeviceId, scopeId }: Context) {
	return getSyncChannelProgress(db, peerDeviceId, scopeId)?.last_acked_cursor ?? null;
}

async function pushFencedOutbound(
	context: Context,
	execute: RequestJsonExecutor,
	features: unknown,
	boundary: SyncChannelBoundary,
	appliedByPeer: string | null,
	scopeIds: ReadonlySet<string>,
) {
	const admission = channelPostAdmission(context, scopeIds);
	let scanAfter: string | null = null;
	let sent = 0;
	let held = false;
	for (;;) {
		context.signal?.throwIfAborted();
		if (performance.now() >= context.deadlineMs) throw new Error("channel push timed out");
		const page = await pushFencedOutboundPage(context, execute, features, boundary, {
			admission,
			scopeIds,
			appliedByPeer,
			scanAfter,
		});
		sent += page.sent;
		held ||= page.held;
		if (!page.next) {
			if (!sent && !held) recordNothingToSend(context, fencedAck(context));
			return { sent, held };
		}
		// Scan beyond the held row without using that volatile cursor as an ACK.
		scanAfter = page.next;
	}
}

/**
 * What a push past a held op remembers for the next pass, because the ACK stays before that op. It
 * lives in memory: after a restart the changes after the ACK go out once more, without effect.
 */
interface OutboundScanMemory {
	/** The pairing, the peer's copy of the Space and the ACK that the rest holds for. */
	basis: string;
	/** Ops after the ACK that the peer acknowledged. Every other one is decided again. */
	delivered: Set<string>;
	/** Where the last pass ran out of time, and where the stream ended when a pass first did. */
	resume: { after: string; until: string } | null;
}
const outboundScans = new Map<string, OutboundScanMemory>();

interface OutboundScan extends Pick<OutboundScanMemory, "delivered"> {
	/** Where the next page starts. */
	from: string | null;
	/** Where a continued scan ends. */
	until: string | null;
	/** Whether an op before `from` may be held, so the ACK can't move. */
	pastHeld: boolean;
	/** The later of the saved ACK and the peer's own position. */
	acked: string | null;
	/** The last op this pass finished with, whether it was sent, held or refused. */
	reached: string | null;
	/** Whether the pass read every page it had to. */
	ended: boolean;
}

const opCursor = (op: ReplicationOp) => `${op.created_at}|${op.op_id}`;

/** Sends one page and saves the ACK its peer confirmed, unless an earlier op may be held. */
async function pushOutboundPage(
	context: Context,
	execute: RequestJsonExecutor,
	features: unknown,
	boundary: SyncChannelBoundary,
	scan: OutboundScan,
) {
	const { db, peerDeviceId, scopeId, pairingInstanceId, deviceAnswers } = context;
	const window = loadOutboundPage(context, scan.from);
	const fence = projectMoveOutboundFence(window, scan.from);
	const [ops, cursor] = filterReplicationOpsForSyncWithStatus(db, window, peerDeviceId, {
		localDeviceId: context.local.device_id,
		keysDir: context.keysDir,
		onProjectMoveHeld: fence.record,
		supportsReassignScope: supportsSyncFeature(features, "reassign_scope"),
	});
	const save = (reached: string | null) => {
		scan.reached = reached;
		const safe = !scan.pastHeld && reached ? fence.cap(reached) : null;
		if (!safe) return;
		for (const op of window)
			if (laterCursor(safe, opCursor(op)) === safe) scan.delivered.delete(op.op_id);
		const saved = getSyncChannelProgress(db, peerDeviceId, scopeId)?.last_acked_cursor ?? null;
		const target = { peerDeviceId, scopeId, boundary, pairingInstanceId, deviceAnswers };
		if (safe !== saved) saveSyncChannelOutboundAck(db, { ...target, cursor: safe });
		scan.acked = safe;
	};
	const unsent = ops.filter((op) => !scan.delivered.has(op.op_id));
	// Each confirmed batch saves its own ACK, so a pass that runs out of time keeps
	// what the peer already applied instead of resending the whole window next pass.
	for (const batch of planBatches(scopeId, unsent)) {
		await pushBatch(context, execute, batch, {
			decide: (ctx, pending) => sendableNow(ctx, pending, fence.record),
			acknowledge: (sent) => {
				db.transaction(() => recordChannelSend(context, sent))();
				for (const op of sent) scan.delivered.add(op.op_id);
			},
		});
		checkAuthorization(context);
		const last = batch.at(-1);
		if (last) save(opCursor(last));
	}
	checkAuthorization(context);
	// The window cursor also covers ops filtered out after the last one sent. An
	// empty window means the peer's reported position already covers everything.
	save(laterCursor(cursor, scan.from));
	scan.pastHeld ||= fence.blocked;
	return { next: window.length >= context.limit ? cursor : null, sent: unsent.length };
}

/** Sends one page, or while an op is held or an earlier pass sent past one, every page after it. */
async function pushOutboundPages(
	context: Context,
	execute: RequestJsonExecutor,
	features: unknown,
	boundary: SyncChannelBoundary,
	scan: OutboundScan,
): Promise<number> {
	let sent = 0;
	for (;;) {
		const page = await pushOutboundPage(context, execute, features, boundary, scan);
		sent += page.sent;
		const swept = scan.until !== null && laterCursor(page.next, scan.until) === page.next;
		scan.ended = !page.next || swept || !(scan.pastHeld || scan.delivered.size);
		if (scan.ended) return sent;
		// Pages that send nothing never wait, so let other work and an abort in between them.
		await setImmediate();
		context.signal?.throwIfAborted();
		if (performance.now() >= context.deadlineMs) return sent;
		scan.from = page.next;
	}
}

/**
 * Pushes the Space's stream from the peer's position. Held ops don't keep a deletion or another
 * Project's changes after them from going out.
 *
 * A pass that runs out of time first is continued by the next, up to where the stream ended then.
 * The pass after that starts from the ACK again, so new writes can't put off the held ops for good.
 */
/**
 * With nothing left in this Space's stream to send, the send check succeeded. A stored
 * error may belong to another Space, so it is kept.
 */
function recordNothingToSend(context: Context, acked: string | null) {
	context.db
		.transaction(() => {
			const end = outboundEnd(context);
			if (end && (!acked || laterCursor(acked, end) !== acked)) return;
			// A device paired again meanwhile hasn't had this check.
			checkAuthorization(context);
			recordSyncTransferObservation(context.db, context.peerDeviceId, "send", {
				preserveError: true,
			});
		})
		.immediate();
}

async function pushOutbound(
	context: Context,
	execute: RequestJsonExecutor,
	features: unknown,
	boundary: SyncChannelBoundary,
	appliedByPeer: string | null,
): Promise<number> {
	checkAuthorization(context);
	const start = outboundStart(context, boundary, appliedByPeer);
	const key = JSON.stringify([context.db.name, context.peerDeviceId, context.scopeId]);
	const known = outboundScans.get(key);
	const current = known?.basis === outboundScanBasis(context, boundary, start) ? known : undefined;
	const { delivered = new Set<string>(), resume = null } = current ?? {};
	const scan: OutboundScan = {
		from: resume?.after ?? start,
		until: resume?.until ?? null,
		pastHeld: resume !== null,
		acked: start,
		reached: null,
		ended: false,
		delivered,
	};
	try {
		const sent = await pushOutboundPages(context, execute, features, boundary, scan);
		if (sent === 0) recordNothingToSend(context, scan.acked);
		return sent;
	} finally {
		const next = outboundResume(context, scan);
		const basis = outboundScanBasis(context, boundary, scan.acked);
		if (delivered.size || next) outboundScans.set(key, { basis, delivered, resume: next });
		else outboundScans.delete(key);
	}
}

/**
 * Where the next pass goes on, or null when this one didn't run out of time. A pass that finished
 * no page leaves no such place either, so a change that times out every time can't keep held ones
 * from being rechecked.
 */
function outboundResume(
	context: Context,
	{ acked, ended, reached, until }: OutboundScan,
): OutboundScanMemory["resume"] {
	if (ended || performance.now() < context.deadlineMs) return null;
	if (!reached || laterCursor(acked, reached) === acked) return null;
	return { after: reached, until: until ?? outboundEnd(context) ?? reached };
}

function outboundScanBasis(context: Context, boundary: SyncChannelBoundary, ack: string | null) {
	const { generation, snapshot_id, baseline_cursor } = boundary;
	return JSON.stringify([context.pairingInstanceId, generation, snapshot_id, baseline_cursor, ack]);
}

/** The last op now in the stream that this device pushes for the Space. */
function outboundEnd({ db, local, scopeId }: Context) {
	return db
		.prepare(`SELECT created_at || '|' || op_id FROM replication_ops
			WHERE device_id = ? AND scope_id = ? ORDER BY created_at DESC, op_id DESC LIMIT 1`)
		.pluck()
		.get(local.device_id, scopeId) as string | undefined;
}

function projectMoveOutboundFence(window: ReplicationOp[], from: string | null) {
	let first = window.length;
	return {
		get blocked() {
			return first < window.length;
		},
		record(op: ReplicationOp) {
			const index = window.findIndex(({ op_id }) => op_id === op.op_id);
			if (index >= 0) first = Math.min(index, first);
		},
		cap(cursor: string): string | null {
			if (first === window.length) return cursor;
			const before = window[first - 1];
			const limit = before ? `${before.created_at}|${before.op_id}` : from;
			if (!limit) return null;
			return cursor > limit ? limit : cursor;
		},
	};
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

function failedPullResult(context: Context, result: SyncScopeResult): SyncScopeResult {
	const errorCode =
		result.receiveFailureCode ??
		(result.failureCategory === "scope" ? "scope_rejected" : "exchange_failed");
	writeWithoutWaiting(context.db, () =>
		recordSyncTransferObservation(context.db, context.peerDeviceId, "receive", {
			errorCode,
			scopeId: context.scopeId,
			pairingInstanceId: context.pairingInstanceId,
			pinnedFingerprint: context.peer.pinned_fingerprint,
		}),
	);
	// Only guidance composed here from a checked refusal is kept. Peer text never is.
	const guidance = result.entryTooLarge ? syncEntryTooLargeMessage(result.entryTooLarge) : null;
	const refusal = todaysSyncRefusalCode(result.error);
	const answer = refusal ? ` (409: ${refusal})` : "";
	const error = guidance ? `channel pull failed: ${guidance}` : `channel pull failed${answer}`;
	return failedResult({ ...result, peerAnswered: true }, context.factory, error);
}

function completeChannelPull(context: Context, boundary: SyncChannelBoundary): void {
	// One Space per pass proves the receive path works, but other scopes stay unretried.
	recordSyncTransferObservation(context.db, context.peerDeviceId, "receive", {
		preserveScopedError: true,
	});
	checkAuthorization(context);
	completeScopePull(context.db, {
		peerDeviceId: context.peerDeviceId,
		scopeId: context.scopeId,
		pairingInstanceId: context.pairingInstanceId,
		pinnedFingerprint: context.peer.pinned_fingerprint,
		servedScopeIds: context.servedScopeIds ?? [],
	});
	saveSyncChannelCompletedBoundary(context.db, {
		peerDeviceId: context.peerDeviceId,
		scopeId: context.scopeId,
		boundary,
		pairingInstanceId: context.pairingInstanceId,
		deviceAnswers: context.deviceAnswers,
	});
}

function failedChannelExchange(
	options: ScopedChannelSyncOptions,
	result: SyncScopeResult,
	error: unknown,
	phase: { established: boolean; sending: boolean },
): SyncScopeResult {
	if (error instanceof TransferPausedError && channelPostScopeEnabled(options))
		return pausedChannelPost(result);
	if (phase.established) result = { ...result, peerAnswered: true };
	if (phase.established)
		writeWithoutWaiting(options.db, () =>
			recordSyncTransferObservation(
				options.db,
				options.peerDeviceId,
				phase.sending ? "send" : "receive",
				{ errorCode: "exchange_failed" },
			),
		);
	if (!phase.established && error instanceof ChannelNegotiationError)
		result = { ...result, failureCategory: error.category };
	return failedResult(result, options.factory, "scoped channel exchange failed");
}

function channelPostScopeEnabled(options: ScopedChannelSyncOptions) {
	return Boolean(
		legacySourceTransportScopes(options.db, options.legacySourceChannelPostScopeIds)?.size,
	);
}

function pausedChannelPost(result: SyncScopeResult): SyncScopeResult {
	return { ...result, ok: false, paused: true, error: TRANSFER_PAUSED_ERROR };
}

function pullChannelScope(context: Context, scope: Scope, execute: RequestJsonExecutor) {
	const { db, peerDeviceId, scopeId, pairingInstanceId } = context;
	const progress = getSyncChannelProgress(db, peerDeviceId, scopeId);
	return syncScopedPeerPull(db, {
		peerDeviceId,
		baseUrl: context.logicalOrigin,
		deviceId: context.local.device_id,
		scope,
		requestExecutor: execute,
		keysDir: context.keysDir,
		dbPath: context.dbPath,
		scanner: context.scanner,
		limit: context.limit,
		completedNullBaseline: hasCompletedSyncChannelBoundary(progress, scope.sync_reset),
		pinnedFingerprint: context.peer.pinned_fingerprint,
		pairingInstanceId,
		deviceAnswers: context.deviceAnswers,
		sourceDeviceId: peerDeviceId,
		validateCurrentAuthorization: () => checkAuthorization(context),
		invalidateCompletedBoundary: () =>
			clearSyncChannelProgress(db, peerDeviceId, scopeId, pairingInstanceId),
		legacySourceOpsScopeIds: context.legacySourceChannelOpsScopeIds,
		legacySourceSnapshotScopeIds: context.legacySourceChannelSnapshotScopeIds,
		completeSelectedPull: () => completeChannelPull(context, scope.sync_reset),
	});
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
		const postScopes = channelPostScopes(context);
		const selectedRead = selectsChannelScope(context);
		if (postScopes?.has(context.scopeId) && !selectedRead) return pausedChannelPost(result);
		const execute = channelExecutor(context);
		const status = await fetchStatus(context, execute);
		established = true;
		checkAuthorization(context);
		result = await pullChannelScope(context, status.scope, execute);
		if (result.paused && selectedRead) return result;
		if (!result.ok) return failedPullResult(context, result);
		// Selected reads cannot fall back to an unpaired v1 write.
		if (selectedRead && !postScopes?.has(context.scopeId)) return result;
		if (!selectedRead) completeChannelPull(context, status.scope.sync_reset);
		// Sending needs the completion that an answer has just cleared, so the next pass sends.
		if (deviceAnswersChanged(context.db, context.deviceAnswers)) return result;
		sending = true;
		if (postScopes) {
			const pushed = await pushFencedOutbound(
				context,
				execute,
				status.features,
				status.scope.sync_reset,
				status.appliedCursor,
				postScopes,
			);
			const exchanged = { ...result, opsOut: pushed.sent };
			return pushed.held ? pausedChannelPost(exchanged) : exchanged;
		}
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

// Every lane request follows a check that this device's own acceptance holds.
const LANE_QUERY = {
	lane: COORDINATOR_FREE_LANE,
	[COORDINATOR_FREE_PAIR_ACCEPTED_FIELD]: "1",
};

/** The peer's boundary and snapshot support when it takes part, or null. */
async function fetchLaneStatus(
	context: Context,
	execute: RequestJsonExecutor,
): Promise<{ boundary: Scope["sync_reset"]; snapshot: boolean } | null> {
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
	if (syncProtocolMismatch(payload)) throw new ChannelNegotiationError("compatibility");
	const lane = payload.coordinator_free as
		| { consent?: unknown; pair_accepted?: unknown; sync_reset?: unknown; snapshot?: unknown }
		| undefined;
	// `consent` alone comes from a build that asked nobody, so the peer's acceptance is separate.
	if (lane?.consent !== true || lane[COORDINATOR_FREE_PAIR_ACCEPTED_FIELD] !== true) return null;
	return {
		boundary: checkedBoundary(lane.sync_reset, DEFAULT_SYNC_SCOPE_ID),
		snapshot: lane.snapshot === COORDINATOR_FREE_SNAPSHOT,
	};
}

/** The ops applied, or null when the peer can't continue from this device's position. */
/** Writes what a lane pass applied or sent only while its pairing still holds. */
function inAcceptedPairing<T>(context: Context, work: () => T): T {
	const pairing = {
		peerDeviceId: context.peerDeviceId,
		fingerprint: context.peer.pinned_fingerprint,
		instanceId: context.pairingInstanceId,
		access: "write" as const,
	};
	return withAcceptedPairing(context.db, pairing, work);
}

function forgetLaneSnapshot(context: Context, direction: "pull" | "push"): void {
	inAcceptedPairing(context, () =>
		saveCoordinatorFreeSnapshot(context.db, context.peerDeviceId, direction, null),
	);
}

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
	const cursor = payload.next_cursor;
	return inAcceptedPairing(context, () => {
		const applied = applyCoordinatorFreeOps(context.db, ops, {
			localDeviceId: context.local.device_id,
			peerDeviceId: context.peerDeviceId,
			peerFingerprint: context.peer.pinned_fingerprint,
			pairingInstanceId: context.pairingInstanceId,
			scanner: context.scanner,
		});
		if (applied.rejections.length > 0) throw new Error("channel pull rejected");
		if (typeof cursor === "string")
			setReplicationCursor(
				context.db,
				context.peerDeviceId,
				{ lastApplied: cursor, deviceAnswers: context.deviceAnswers },
				COORDINATOR_FREE_CURSOR_SCOPE,
			);
		return applied.applied;
	});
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

interface PushWindow {
	/** The push cursor the window starts after. */
	start: string | null;
	allowed: ReplicationOp[];
	nextCursor: string | null;
}

/**
 * The ops after the push cursor and the ones of them that may go, or null when history the
 * peer hasn't acknowledged was pruned. The floor, the ops and the decision are read in one read
 * transaction, so a prune that lands between them can't hide ops from the window.
 */
function pushWindow(context: Context): PushWindow | null {
	return context.db.transaction((): PushWindow | null => {
		if (!laneHistoryRetained(context)) return null;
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
		return { start: cursor, ...coordinatorFreeOutboundOps(context.db, window, laneOf(context)) };
	})();
}

/**
 * Moves the push cursor, in one transaction with the check that no history after where the
 * window started was pruned since. A request decides its ops again as it is sent, so an op
 * pruned meanwhile may have been left out of it. False, and nothing saved, when one may have.
 */
function saveAckedIfRetained(context: Context, window: PushWindow, acked: string): boolean {
	return inAcceptedPairing(context, () => {
		const floor = getSyncResetState(context.db).retained_floor_cursor;
		if (floor != null && (window.start == null || floor > window.start)) return false;
		setReplicationCursor(
			context.db,
			context.peerDeviceId,
			{ lastAcked: acked },
			COORDINATOR_FREE_CURSOR_SCOPE,
		);
		return true;
	});
}

/** The ops sent, or null when this device can no longer send everything after the cursor. */
async function pushLane(context: Context, execute: RequestJsonExecutor): Promise<number | null> {
	const window = pushWindow(context);
	if (window === null) return null;
	for (const batch of planBatches(DEFAULT_SYNC_SCOPE_ID, window.allowed)) {
		await pushBatch(context, execute, batch);
		const last = batch.at(-1);
		if (last && !saveAckedIfRetained(context, window, `${last.created_at}|${last.op_id}`))
			return null;
	}
	if (window.nextCursor && !saveAckedIfRetained(context, window, window.nextCursor)) return null;
	return window.allowed.length;
}

type SnapshotState = NonNullable<ReturnType<typeof readCoordinatorFreeSnapshot>>;
type SnapshotBoundary = { generation: number; snapshot_id: string };

/*
 * A snapshot spans as many passes as it needs, and each pass stops within the request limits
 * the peer's sync app sets per authenticated device each minute (sync-app.ts): 120 reads and 30
 * writes. Each pass also reads the peer's status and ops, and may push ops, against the same
 * limits. A page holds at most a request body of items, so it takes one or two requests.
 */

/** Snapshot pages one pass takes from the peer before it stops and resumes on the next pass. */
const SNAPSHOT_PULL_PAGES_PER_PASS = 60;

/** Snapshot requests after which a pass gives no further page and resumes on the next pass. */
const SNAPSHOT_PUSH_REQUESTS_PER_PASS = 20;

/** Times one pass may start its own snapshot over because its history changed under it. */
const SNAPSHOT_RESTARTS_PER_PASS = 2;

interface PushProgress {
	sent: number;
	restarts: number;
	/** Snapshot requests made this pass, split retries included. */
	requests: number;
}

interface PullProgress {
	applied: number;
	/** Snapshot pages taken this pass, across every start. */
	pages: number;
}

function sameBoundary(state: SnapshotState | null, boundary: SnapshotBoundary): boolean {
	return (
		state != null &&
		state.generation === boundary.generation &&
		state.snapshot_id === boundary.snapshot_id
	);
}

function snapshotUnderway(
	state: SnapshotState | null,
	boundary: SnapshotBoundary,
): state is SnapshotState {
	return sameBoundary(state, boundary) && state?.completed_at == null;
}

function snapshotComplete(state: SnapshotState | null, boundary: SnapshotBoundary): boolean {
	return sameBoundary(state, boundary) && state?.completed_at != null;
}

function freshSnapshot(boundary: SnapshotBoundary, resumeCursor: string | null): SnapshotState {
	return {
		generation: boundary.generation,
		snapshot_id: boundary.snapshot_id,
		page_token: null,
		resume_cursor: resumeCursor,
		completed_at: null,
	};
}

const SNAPSHOT_ITEM_FIELDS = {
	entity_id: "string",
	op_type: "string",
	clock_rev: "number",
	clock_updated_at: "string",
	clock_device_id: "string",
} as const;

function wellFormedItem(item: unknown): boolean {
	const record = (item ?? {}) as Record<string, unknown>;
	const typed = Object.entries(SNAPSHOT_ITEM_FIELDS).every(
		([field, type]) => typeof record[field] === type,
	);
	if (!typed) return false;
	if (record.op_type === "delete") return true;
	return record.op_type === "upsert" && typeof record.payload_json === "string";
}

/**
 * The page's items, after checking that the page is one this device asked for: under the same
 * boundary, no more items than it asked for, each well formed, and a next token that moves past
 * every token already seen in this pass.
 */
function checkedSnapshotPage(
	payload: Record<string, unknown>,
	state: SnapshotState,
	limit: number,
	seen: Set<string>,
): { items: SyncMemorySnapshotItem[]; next: string | null } {
	if (payload.generation !== state.generation || payload.snapshot_id !== state.snapshot_id)
		throw new Error("channel snapshot answered under another boundary");
	const items = payload.items;
	if (!Array.isArray(items) || items.length > limit || !items.every(wellFormedItem))
		throw new Error("channel snapshot returned malformed items");
	const next = payload.next_page_token;
	if (next != null && (typeof next !== "string" || next === "" || seen.has(next)))
		throw new Error("channel snapshot did not advance");
	if (typeof next === "string") seen.add(next);
	return { items: items as SyncMemorySnapshotItem[], next: next ?? null };
}

async function fetchSnapshotPage(
	context: Context,
	execute: RequestJsonExecutor,
	state: SnapshotState,
): Promise<Record<string, unknown>> {
	const query = new URLSearchParams({
		...LANE_QUERY,
		limit: String(context.limit),
		generation: String(state.generation),
		snapshot_id: state.snapshot_id,
	});
	if (state.page_token) query.set("page_token", state.page_token);
	const url = `${context.logicalOrigin}/v1/snapshot?${query}`;
	const [status, payload] = await execute("GET", url, {
		headers: signedHeaders(context, "GET", url, Buffer.alloc(0)),
	});
	if (status === 409 && payload?.error === "reset_required") {
		// The peer's boundary changed, so the snapshot starts over on the next exchange.
		forgetLaneSnapshot(context, "pull");
		throw new Error("channel snapshot boundary changed");
	}
	if (status !== 200 || !payload) throw new Error("channel snapshot failed");
	return payload;
}

/**
 * Takes the peer's current shared state page by page, up to SNAPSHOT_PULL_PAGES_PER_PASS pages
 * in a pass.
 * Each page is applied and its position saved in one transaction, so a pass that stops resumes
 * at the next page. Pages only add and update. The pull cursor moves to where the snapshot
 * leaves off only once the last page is applied. True when the snapshot completed.
 */
async function pullSnapshot(
	context: Context,
	execute: RequestJsonExecutor,
	boundary: SnapshotBoundary,
	counts: PullProgress,
): Promise<boolean> {
	const saved = readCoordinatorFreeSnapshot(context.db, context.peerDeviceId, "pull");
	let state = snapshotUnderway(saved, boundary) ? saved : freshSnapshot(boundary, null);
	const seen = new Set<string>(state.page_token ? [state.page_token] : []);
	for (; counts.pages < SNAPSHOT_PULL_PAGES_PER_PASS; counts.pages += 1) {
		const payload = await fetchSnapshotPage(context, execute, state);
		const { items, next } = checkedSnapshotPage(payload, state, context.limit, seen);
		checkAuthorization(context);
		const first = state.page_token == null;
		const resume = typeof payload.resume_cursor === "string" ? payload.resume_cursor : null;
		state = {
			...state,
			page_token: next,
			resume_cursor: first ? resume : state.resume_cursor,
			completed_at: next ? null : new Date().toISOString(),
		};
		const page = applySnapshotPage(context, items, state);
		counts.applied += page.applied;
		if (!page.saved) return false;
		if (!next) return true;
	}
	return false;
}

function applySnapshotPage(
	context: Context,
	items: SyncMemorySnapshotItem[],
	state: SnapshotState,
): { applied: number; saved: boolean } {
	return inAcceptedPairing(context, () => {
		const result = applyCoordinatorFreeSnapshot(context.db, items, {
			localDeviceId: context.local.device_id,
			peerDeviceId: context.peerDeviceId,
			peerFingerprint: context.peer.pinned_fingerprint,
			pairingInstanceId: context.pairingInstanceId,
			snapshotId: state.snapshot_id,
			scanner: context.scanner,
		});
		if (result.rejections.length > 0) throw new Error("channel snapshot rejected");
		const { applied } = result;
		// An answer since the pass started may have cleared the position, so the next pass starts over.
		if (deviceAnswersChanged(context.db, context.deviceAnswers)) return { applied, saved: false };
		saveCoordinatorFreeSnapshot(context.db, context.peerDeviceId, "pull", state);
		if (state.completed_at && state.resume_cursor)
			setReplicationCursor(
				context.db,
				context.peerDeviceId,
				{ lastApplied: state.resume_cursor },
				COORDINATOR_FREE_CURSOR_SCOPE,
			);
		return { applied, saved: true };
	});
}

/**
 * The peer's memories: its snapshot first when this device hasn't completed one under the
 * peer's current boundary, then its ops. When the peer can't continue from this device's op
 * cursor, the snapshot starts over instead of the exchange giving up. A snapshot that doesn't
 * finish in this pass leaves the ops for a later pass.
 */
async function pullWithSnapshot(
	context: Context,
	execute: RequestJsonExecutor,
	boundary: Scope["sync_reset"],
): Promise<number> {
	const counts: PullProgress = { applied: 0, pages: 0 };
	const saved = readCoordinatorFreeSnapshot(context.db, context.peerDeviceId, "pull");
	if (
		!snapshotComplete(saved, boundary) &&
		!(await pullSnapshot(context, execute, boundary, counts))
	)
		return counts.applied;
	const opsIn = await pullLane(context, execute, boundary);
	if (opsIn !== null) return counts.applied + opsIn;
	inAcceptedPairing(context, () => {
		saveCoordinatorFreeSnapshot(context.db, context.peerDeviceId, "pull", null);
		setReplicationCursor(
			context.db,
			context.peerDeviceId,
			{ lastApplied: null },
			COORDINATOR_FREE_CURSOR_SCOPE,
		);
	});
	if (!(await pullSnapshot(context, execute, boundary, counts))) return counts.applied;
	const afterSnapshot = await pullLane(context, execute, boundary);
	if (afterSnapshot === null) throw new Error("channel pull reset after snapshot");
	return counts.applied + afterSnapshot;
}

function laneSnapshotOptions(context: Context) {
	return {
		localDeviceId: context.local.device_id,
		peerDeviceId: context.peerDeviceId,
		keysDir: context.keysDir,
	};
}

/**
 * Sends one batch of this device's snapshot. The items are rebuilt from the rows as they are
 * right before the request is signed, split retries included, so a row made private or moved
 * since the page was read is not sent.
 */
async function pushSnapshotBatch(
	context: Context,
	execute: RequestJsonExecutor,
	state: SnapshotState,
	keys: string[],
	progress: PushProgress,
	withoutStatements = false,
): Promise<number> {
	const itemsNow = () =>
		coordinatorFreeSnapshotItemsForKeys(context.db, keys, laneSnapshotOptions(context));
	if (itemsNow().length === 0) return 0;
	const url = `${context.logicalOrigin}/v1/snapshot?${new URLSearchParams(LANE_QUERY)}`;
	let items: SyncMemorySnapshotItem[] = [];
	progress.requests += 1;
	const [status, payload] = await execute("POST", url, {
		prepare: () => {
			items = itemsNow();
			items = withoutStatements ? items.map(withoutStatement) : statementsThatFit(items);
			const bodyBytes = Buffer.from(
				JSON.stringify({
					generation: state.generation,
					snapshot_id: state.snapshot_id,
					items,
				}),
			);
			return { bodyBytes, headers: signedHeaders(context, "POST", url, bodyBytes) };
		},
	});
	if (status === 413 && keys.length > 1) {
		const middle = Math.floor(keys.length / 2);
		const first = await pushSnapshotBatch(context, execute, state, keys.slice(0, middle), progress);
		return first + (await pushSnapshotBatch(context, execute, state, keys.slice(middle), progress));
	}
	if (status === 413 && hasStatement(items))
		return pushSnapshotBatch(context, execute, state, keys, progress, true);
	if (status !== 200) throw new Error("channel snapshot push failed");
	checkPushReply(payload, DEFAULT_SYNC_SCOPE_ID);
	checkAuthorization(context);
	// The peer acknowledged these items, so they count as sent, as a pushed op batch does.
	inAcceptedPairing(context, () => {
		recordSyncTransferReceipts(
			context.db,
			context.peerDeviceId,
			"send",
			items.map(coordinatorFreeSnapshotTransferId),
			{ kind: "snapshot" },
		);
		recordSyncTransferObservation(context.db, context.peerDeviceId, "send");
	});
	return items.length;
}

/**
 * Whether a push snapshot still covers everything the peer would otherwise miss: this device's
 * boundary is the one it started under, and history up to where it leaves off is retained.
 */
function pushSnapshotStillValid(context: Context, state: SnapshotState): boolean {
	const boundary = getSyncResetState(context.db);
	if (!sameBoundary(state, boundary)) return false;
	const floor = boundary.retained_floor_cursor;
	return floor == null || (state.resume_cursor != null && state.resume_cursor >= floor);
}

function startPushSnapshot(context: Context): SnapshotState {
	const boundary = getSyncResetState(context.db);
	return freshSnapshot(boundary, snapshotResumeCursor(context.db, context.local.device_id));
}

/** Counts a restart of the push snapshot, failing the pass once there have been too many. */
function countPushRestart(progress: PushProgress): void {
	progress.restarts += 1;
	if (progress.restarts > SNAPSHOT_RESTARTS_PER_PASS)
		throw new Error("channel push history changed during the snapshot");
}

/** Starts the push snapshot over, failing the pass once it has done so too often. */
function restartPushSnapshot(context: Context, progress: PushProgress): SnapshotState {
	countPushRestart(progress);
	forgetLaneSnapshot(context, "push");
	return startPushSnapshot(context);
}

/**
 * Marks the push snapshot complete and moves the push cursor to where it leaves off, in one
 * transaction with the check that history up to there is still retained. False when it isn't.
 */
function completePushSnapshot(context: Context, state: SnapshotState): boolean {
	return context.db
		.transaction(() => {
			if (!pushSnapshotStillValid(context, state)) return false;
			savePushSnapshot(context, { ...state, completed_at: new Date().toISOString() });
			return true;
		})
		.immediate();
}

/**
 * Gives the peer this device's current shared state, page by page, starting no page once the
 * pass has made SNAPSHOT_PUSH_REQUESTS_PER_PASS snapshot requests. After the last page it checks that its boundary and retained
 * history still match what it started under, and starts over when they don't, so history
 * pruned while it ran is never acknowledged. The push cursor moves past the snapshot only once
 * a last page is sent under a still-valid start. True when the snapshot completed.
 */
async function pushSnapshot(context: Context, execute: RequestJsonExecutor, counts: PushProgress) {
	const saved = readCoordinatorFreeSnapshot(context.db, context.peerDeviceId, "push");
	let state =
		saved && saved.completed_at == null && pushSnapshotStillValid(context, saved)
			? saved
			: startPushSnapshot(context);
	while (counts.requests < SNAPSHOT_PUSH_REQUESTS_PER_PASS) {
		const read = loadCoordinatorFreeSnapshotPage(context.db, {
			...laneSnapshotOptions(context),
			pageToken: state.page_token,
			limit: context.limit,
		});
		for (const batch of planBatches(DEFAULT_SYNC_SCOPE_ID, read.items.map(asBatchEntry)))
			counts.sent += await pushSnapshotBatch(
				context,
				execute,
				state,
				batch.map((op) => op.entity_id),
				counts,
			);
		state = { ...state, page_token: read.nextPageToken };
		if (!read.nextPageToken && completePushSnapshot(context, state)) return true;
		if (!read.nextPageToken) state = restartPushSnapshot(context, counts);
		savePushSnapshot(context, state);
	}
	return false;
}

/** planBatches sizes ops, so each item is sized as the op it stands for. */
function asBatchEntry(item: SyncMemorySnapshotItem): ReplicationOp {
	return {
		op_id: item.entity_id,
		entity_type: "memory_item",
		entity_id: item.entity_id,
		op_type: item.op_type,
		payload_json: item.payload_json,
		clock_rev: item.clock_rev,
		clock_updated_at: item.clock_updated_at,
		clock_device_id: item.clock_device_id,
		device_id: "",
		created_at: item.clock_updated_at,
		scope_id: DEFAULT_SYNC_SCOPE_ID,
	};
}

function savePushSnapshot(context: Context, state: SnapshotState): void {
	inAcceptedPairing(context, () => {
		saveCoordinatorFreeSnapshot(context.db, context.peerDeviceId, "push", state);
		if (state.completed_at && state.resume_cursor)
			setReplicationCursor(
				context.db,
				context.peerDeviceId,
				{ lastAcked: state.resume_cursor },
				COORDINATOR_FREE_CURSOR_SCOPE,
			);
	});
}

/**
 * This device's memories: a snapshot when one is due, then the ops after it. History pruned
 * before the ops are read calls for a new snapshot. Every start after the first counts toward
 * SNAPSHOT_RESTARTS_PER_PASS, with the restarts inside the snapshot.
 */
async function pushWithSnapshot(context: Context, execute: RequestJsonExecutor): Promise<number> {
	const progress: PushProgress = { sent: 0, restarts: 0, requests: 0 };
	for (let snapshots = 0; ; snapshots += 1) {
		const saved = readCoordinatorFreeSnapshot(context.db, context.peerDeviceId, "push");
		if (snapshotComplete(saved, getSyncResetState(context.db))) {
			const sent = await pushLane(context, execute);
			if (sent !== null) return progress.sent + sent;
		}
		// A completed snapshot that no longer covers the ops is done with. One underway resumes.
		if (saved?.completed_at) forgetLaneSnapshot(context, "push");
		if (snapshots > 0) countPushRestart(progress);
		if (!(await pushSnapshot(context, execute, progress))) return progress.sent;
	}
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
		const lane = await fetchLaneStatus(context, execute);
		if (!lane) return { ...result, ok: true };
		if (lane.snapshot) {
			const opsIn = await pullWithSnapshot(context, execute, lane.boundary);
			const opsOut = await pushWithSnapshot(context, execute);
			return { ...result, ok: true, opsIn, opsOut };
		}
		// A peer without snapshots can't fill a gap, so a gap stops the exchange before anything
		// moves, and every cursor stays where it was.
		const boundary = lane.boundary;
		const opsIn = laneHistoryRetained(context) ? await pullLane(context, execute, boundary) : null;
		if (opsIn === null) {
			recordSyncAttempt(context.db, context.peerDeviceId, {
				ok: false,
				error: COORDINATOR_FREE_RECOVERY_UNAVAILABLE,
				pairingInstanceId: context.pairingInstanceId,
			});
			return { ...result, error: COORDINATOR_FREE_RECOVERY_UNAVAILABLE };
		}
		const opsOut = await pushLane(context, execute);
		if (opsOut === null) {
			recordSyncAttempt(context.db, context.peerDeviceId, {
				ok: false,
				error: COORDINATOR_FREE_RECOVERY_UNAVAILABLE,
				pairingInstanceId: context.pairingInstanceId,
			});
			return { ...result, opsIn, error: COORDINATOR_FREE_RECOVERY_UNAVAILABLE };
		}
		return { ...result, ok: true, opsIn, opsOut };
	} catch (error) {
		const category = error instanceof ChannelNegotiationError ? error.category : undefined;
		const failed = category ? { ...result, failureCategory: category } : result;
		return failedResult(failed, options.factory, "coordinator-free channel exchange failed");
	}
}
