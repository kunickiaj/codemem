import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { UnexpectedPeerError } from "@libp2p/interface";
import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import type { Database } from "./db.js";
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
import {
	legacySourceTransportScopes,
	readPreparedLegacyAssignment,
} from "./legacy-source-history-store.js";
import { persistPrivateProjectAssignment } from "./opaque-project-assignment.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { createPeerHttpExecutor, type PeerHttpConnectionFactory } from "./peer-http-client.js";
import { adoptPeerHttpConnection } from "./peer-http-client-lifecycle.js";
import {
	PRIVATE_PROJECT_ASSIGNMENT_PATH,
	privateAssignmentFields,
	readPrivateAssignmentName,
} from "./private-project-assignment-wire.js";
import { parseRelayEd25519PublicKey } from "./relay-ed25519.js";
import type { RelayFailureReason } from "./relay-failure-reason.js";
import { readAuthenticatedRelayNoisePeerPin } from "./relay-noise.js";
import { canonicalKeyId } from "./retired-device-aliases.js";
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
import { type SyncFailureCategory, type SyncScopeResult, syncScopedPeerPull } from "./sync-pass.js";
import {
	filterReplicationOpsForSyncWithStatus,
	opsStillSendableToPeer,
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
import { TransferPausedError } from "./transitioned-transfer-window.js";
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
	/** Explicit generation-bound scoped ops pulls. */
	legacySourceChannelOpsScopeIds?: ReadonlySet<string>;
	/** Explicit generation-bound source-only snapshot pulls, separate from ops. */
	legacySourceChannelSnapshotScopeIds?: ReadonlySet<string>;
	/** Explicit generation-bound POST scopes. Also fences writes into these scopes from other scopes. */
	legacySourceChannelPostScopeIds?: ReadonlySet<string>;
}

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

function captureContext(input: ScopedChannelSyncOptions) {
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
		open: options.factory.open.bind(options.factory),
	};
}

function durableChannelSelection(options: ScopedChannelSyncOptions) {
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
	return ops?.has(scopeId) === true || snapshots?.has(scopeId) === true;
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
		Boolean(
			context.legacySourceChannelOpsScopeIds?.size ||
				context.legacySourceChannelSnapshotScopeIds?.size,
		)
	);
}

function channelPostScopes(context: Context) {
	if (context.legacySourceChannelPostScopeIds?.size) return context.legacySourceChannelPostScopeIds;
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

/**
 * Fetch a private name only through a fresh owned Noise connection. The caller provides
 * the factory explicitly. There is no plaintext fallback or coordinator acknowledgement.
 */
export async function pullPreparedProjectAssignment(
	options: ScopedChannelSyncOptions,
	key: AttachmentKey,
): Promise<boolean> {
	if (options.scopeId !== key.sourceScopeId) return false;
	try {
		const prepared = readPreparedLegacyAssignment(options.db, key);
		if (!prepared || prepared.initiatorDeviceId !== options.peerDeviceId) return false;
		const context = captureContext(options);
		if (
			!prepared.participantDeviceIds.includes(context.local.device_id) ||
			canonicalKeyId(context.peer.public_key) !== prepared.initiatorKeyId
		)
			return false;
		const fields = privateAssignmentFields(prepared.key, prepared.sourceGeneration);
		const params = new URLSearchParams(
			Object.entries(fields).map(([field, value]): [string, string] => [field, String(value)]),
		);
		const url = `${context.logicalOrigin}${PRIVATE_PROJECT_ASSIGNMENT_PATH}?${params}`;
		const [status, payload] = await channelExecutor(context)("GET", url, {
			headers: signedHeaders(context, "GET", url, Buffer.alloc(0)),
			maxResponseBytes: 16_384,
		});
		if (status !== 200 || !payload) return false;
		const projectName = readPrivateAssignmentName(payload, prepared.key, prepared.sourceGeneration);
		if (projectName === undefined) return false;
		return context.db
			.transaction(() => {
				checkAuthorization(context);
				return persistPrivateProjectAssignment(context.db, prepared.key, {
					sourceGeneration: prepared.sourceGeneration,
					localDeviceId: context.local.device_id,
					initiatorDeviceId: prepared.initiatorDeviceId,
					initiatorKeyId: prepared.initiatorKeyId,
					projectName,
				});
			})
			.immediate();
	} catch {
		return false;
	}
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
			sync_features: LOCAL_SYNC_FEATURES,
		}),
	);
}

function planBatches(
	scopeId: string,
	ops: ReplicationOp[],
	admission?: LegacySourceAdmission,
): ReplicationOp[][] {
	if (ops.length === 0) return [];
	if (pushBody(scopeId, ops, admission).length <= MAX_BODY_BYTES) return [ops];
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

type DecideBatch = (context: Context, batch: ReplicationOp[]) => ReplicationOp[];

interface ChannelPushBatch {
	/** The ops of a batch the peer may receive now, as they go out. */
	decide: DecideBatch;
	admission?: LegacySourceAdmission;
	acknowledge?: (ops: ReplicationOp[]) => void;
	holdReceiverOnly?: (op: ReplicationOp) => void;
}

async function pushBatch(
	context: Context,
	execute: RequestJsonExecutor,
	batch: ReplicationOp[],
	options: ChannelPushBatch,
): Promise<void> {
	const { decide, admission } = options;
	// Opening a channel can wait on the network, so the body is decided, built and
	// signed only once it is open. This first check only avoids opening a channel
	// for a batch with nothing left to send. Split retries come back here.
	if (decide(context, batch).length === 0) return;
	const url = `${context.logicalOrigin}/v1/ops`;
	let ops: ReplicationOp[] = [];
	let preparingFailed: unknown;
	const prepare = () => {
		try {
			ops = decide(context, batch);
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
	if (status !== 200) throw new Error("channel push failed");
	checkPushReply(payload, context.scopeId);
	checkAuthorization(context);
	if (!legacySourceResponseMatches(admission, payload))
		throw new TransferPausedError(context.scopeId);
	if (options.acknowledge) return options.acknowledge(ops);
	context.db.transaction(() => recordChannelSend(context, ops))();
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
		if (!page.next) return { sent, held };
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
	const { db, peerDeviceId, scopeId, pairingInstanceId } = context;
	const window = loadOutboundPage(context, scan.from);
	const fence = projectMoveOutboundFence(window, scan.from);
	const [ops, cursor] = filterReplicationOpsForSyncWithStatus(db, window, peerDeviceId, {
		localDeviceId: context.local.device_id,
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
		const target = { peerDeviceId, scopeId, boundary, pairingInstanceId };
		if (safe !== saved) saveSyncChannelOutboundAck(db, { ...target, cursor: safe });
		scan.acked = safe;
	};
	const unsent = ops.filter((op) => !scan.delivered.has(op.op_id));
	// Each confirmed batch saves its own ACK, so a pass that runs out of time keeps
	// what the peer already applied instead of resending the whole window next pass.
	for (const batch of planBatches(scopeId, unsent)) {
		await pushBatch(context, execute, batch, {
			decide: (ctx, pending) =>
				opsStillSendableToPeer(ctx.db, pending, ctx.peerDeviceId, ctx.local.device_id, {
					onProjectMoveHeld: fence.record,
				}),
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
		return await pushOutboundPages(context, execute, features, boundary, scan);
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
	if (error instanceof TransferPausedError && channelPostScopeEnabled(options))
		return pausedChannelPost(result);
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
		if (!result.ok) return failedPullResult(options, result);
		// Selected reads cannot fall back to an unpaired v1 write.
		if (selectedRead && !postScopes?.has(context.scopeId)) return result;
		if (!selectedRead) completeChannelPull(context, status.scope.sync_reset);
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
