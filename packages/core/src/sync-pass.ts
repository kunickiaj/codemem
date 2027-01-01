/**
 * Sync pass orchestrator: coordinates a single sync exchange with a peer device.
 *
 * Handles the pull→apply→push cycle for replication ops, with address
 * fallback, fingerprint verification, and cursor tracking.
 * Ported from codemem/sync/sync_pass.py.
 */

import { and, desc, eq, gt, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { MAX_PEER_ADDRESSES, mergeAddresses } from "./address-utils.js";
import { readCoordinatorSyncConfig } from "./coordinator-runtime.js";
import type { Database } from "./db.js";
import { ensureAdditiveSchemaCompatibility } from "./db.js";
import {
	type DeliveryDenial,
	refusals,
	sendingRefusals,
	spaceDecision,
} from "./delivery-decision.js";
import { type DeviceAnswers, readDeviceAnswers } from "./device-answers.js";
import type { StreamOutcome } from "./exchange-pass-space.js";
import type { HeldPullWaits, PullStream } from "./held-pull-waits.js";
import {
	captureLegacySourceAdmission,
	hasCurrentLegacyAdmission,
	type LegacySourceAdmission,
	type LegacySourceCutoffSelection,
	requireLegacySourceAdmission,
} from "./legacy-source-cutoff.js";
import {
	legacySourceGenerationFields,
	legacySourceResponseMatches,
	setLegacySourceGenerationQuery,
} from "./legacy-source-generation-wire.js";
import { legacySourceTransportScopes } from "./legacy-source-history-store.js";
import { isTransientSqliteBusy } from "./maintenance-jobs.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { isProjectScopeWithdrawn } from "./project-scope-withdrawal.js";
import { refreshProjectSpacesForSync, rereadProjectSpaces } from "./project-space-sync-refresh.js";
import { cleanUpReceivedCopies, deleteCopiesWithoutAccess } from "./received-copy-cleanup.js";
import type { RelayFailureReason } from "./relay-failure-reason.js";
import { releaseChannelForVersion } from "./release-discovery.js";
import {
	coordinatorPeersWhileRemoved,
	REMOVED_FROM_SHARING_REASON,
} from "./removed-device-peers.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import * as schema from "./schema.js";
import { type PinnedKeyBinding, pinnedKeyBinding } from "./scope-membership-cache-read.js";
import type { SecretScanner } from "./secret-scanner.js";
import { clearSnapshotResume, readSnapshotResume, saveSnapshotResume } from "./snapshot-resume.js";
import { snapshotArrivalWaits } from "./space-content-hold.js";
import { buildDirectPeerAuthHeaders } from "./sync-auth.js";
import {
	applyBootstrapSnapshot,
	type BootstrapApplicationOptions,
	type BootstrapResult,
	COPY_UNCLEAR_ERROR,
	fetchAllSnapshotPages,
	fetchSnapshotPage,
	hasLocalRowsInScope,
	MEMORIES_APPEARED_ERROR,
	mergeBootstrapSnapshot,
	SnapshotRecordsOutdatedError,
} from "./sync-bootstrap.js";
import {
	LOCAL_SYNC_CAPABILITY,
	LOCAL_SYNC_FEATURES,
	normalizeSyncFeatures,
	pushSyncFeatures,
	SYNC_AUTHORIZATION_REFRESH_HEADER,
	SYNC_CAPABILITY_HEADER,
	SYNC_FEATURES_HEADER,
	supportsSyncFeature,
	syncProtocolMismatch,
} from "./sync-capability.js";
import {
	getSyncChannelProgress,
	hasCompletedSyncChannelBoundary,
} from "./sync-channel-progress.js";
import { recordPeerSuccess } from "./sync-discovery.js";
import {
	entryTooLargeOf,
	hasStatement,
	parseSyncEntryTooLarge,
	type SyncEntryTooLargeRefusal,
	SyncEntryTooLargeReply,
	statementsThatFit,
	syncEntryTooLargeMessage,
	withoutStatement,
} from "./sync-entry-size.js";
import {
	categorizeSyncFailure,
	storedAddressFailureCategory,
} from "./sync-failure-classification.js";
import { buildBaseUrl, type RequestJsonExecutor } from "./sync-http-client.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { writeSyncAttempt, writeWithoutWaiting } from "./sync-locked-store.js";
import { peerTransportExecutorFor } from "./sync-peer-transport.js";
import {
	ACCESS_CLEANUP_OP_TYPE,
	applyReplicationOps,
	chunkOpsBySize,
	clearReplicationCursorLastApplied,
	DEFAULT_SYNC_SCOPE_ID,
	emptyApplyResult,
	extractReplicationOps,
	type FilterReplicationSkipped,
	filterReplicationOpsForSyncWithStatus,
	getReplicationCursor,
	hasUnsyncedSharedMemoryChanges,
	opsStillSendableToPeer,
	parseAccessCleanupPayload,
	parseReassignScopePayload,
	REASSIGN_SCOPE_OP_TYPE,
	SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
	setReplicationCursor,
	withoutWithdrawnScopeOps,
} from "./sync-replication.js";
import {
	isTransferPausedReply,
	type SyncScopeResetReason,
	scopeResetReason,
	TRANSFER_PAUSED_ERROR,
	TRANSFER_PAUSED_STATUS,
} from "./sync-scope-protocol.js";
import {
	recordSyncTransferObservation,
	recordSyncTransferReceipts,
	type SyncTransferErrorCode,
} from "./sync-transfer-activity.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { ReplicationOp, SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";
import { recordingUnapplied } from "./unapplied-changes.js";
import { queueVectorBackfillForIncrementalSync } from "./vector-migration.js";
import { bestEffortMaintainVectorsForSyncFallback } from "./vectors.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default max body size for sync POST requests (1 MiB). */
const MAX_SYNC_BODY_BYTES = 1_048_576;

/**
 * One-shot warning latch so sync-apply paths log a single line per process if
 * a caller forgot to thread the scanner through. Workspace-level rule overrides
 * silently fail to apply to peer-shipped content otherwise.
 */
let syncOnceScannerWarned = false;

/**
 * Default op fetch/push limit per round.
 *
 * The server caps this at 1000 per request (see viewer-server /v1/ops).
 * Callers can override via SyncPassOptions.limit; the sync daemon resolves
 * it from the sync_ops_limit config key / CODEMEM_SYNC_OPS_LIMIT env var.
 */
const DEFAULT_LIMIT = 500;

/** Elevated page size for initial bootstrap of never-synced peers. */
const BOOTSTRAP_PAGE_SIZE = 2000;

/**
 * Per-page snapshot fetch timeout for bootstrap / scoped merge recovery.
 * Larger than the default incremental timeout because snapshot pages can be
 * substantially bigger and slower to assemble on the serving peer.
 */
const BOOTSTRAP_REQUEST_TIMEOUT_S = 60;

/** How long a single pass goes on pulling one Space, as long as a background pass may take. */
const WHOLE_LOG_PULL_MS = 60_000;

// Initiated windows share one observation. Only the final receive result resolves errors.
const RECEIVE_WINDOW_OPTIONS = { activityOptions: { preserveError: true } };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SyncFailureCategory = "trust" | "scope" | "connectivity" | "compatibility" | "other";

/**
 * Category persisted on `sync_attempts.failure_category`.
 */
export type SyncAttemptFailureCategory = SyncFailureCategory;

export interface SyncResult {
	ok: boolean;
	transport?: "direct" | "traversal" | "relay" | "wait";
	/** Why a `wait` result skipped relay on purpose. The direct attempt record stands alone. */
	relaySkipped?: "relay_peer_unsupported" | "relay_backoff";
	/** Another pass holds this peer, so this one exchanged nothing and says nothing about it. */
	busy?: true;
	/** This pass made the first copy from the peer. Its errors never block shared saves. */
	firstContact?: true;
	/** An error ended this pass, so it says nothing about what an earlier one left blocked. */
	threw?: true;
	/** A pass of the single exchange stopped with more to send or read. */
	more?: true;
	/**
	 * A pass of the single exchange left changes waiting, here or on the peer. `incoming` when some
	 * are still to come here, and `here` when this device keeps them, so that its doctor names them.
	 */
	waiting?: { incoming: boolean; here: boolean };
	/** How each Space of a pass of the single exchange ended, for what this device receives. */
	exchangeSpaces?: { scopeId: string; in: StreamOutcome }[];
	error?: string;
	failureCategory?: SyncFailureCategory;
	receiveFailureCode?: SyncTransferErrorCode;
	address?: string;
	opsIn: number;
	opsOut: number;
	opsSkipped?: number;
	skippedOut?: FilterReplicationSkipped | null;
	addressErrors: Array<{ address: string; error: string }>;
	resetRequired?: SyncResetRequired;
	/**
	 * Per-Space sync outcomes. Each entry covers a non-default scope returned by
	 * the peer's `authorized_scopes` advertisement. Unset when the pass ran only
	 * the default scope, in which case the top-level `opsIn` / `opsOut` describe it.
	 *
	 * Top-level `opsIn` / `opsOut` aggregate the default-scope pass plus every
	 * scoped pass, so existing callers stay correct without per-scope
	 * awareness. A failure in a single scope sets the entry's `ok=false` but
	 * does not block other scopes, and does not affect the default-scope
	 * outcome. The top-level `ok` is true only when every per-scope result is
	 * `ok`, matching the design's "all-or-nothing" report.
	 */
	perScopeResults?: SyncScopeResult[];
}

/**
 * Outcome of a single per-Space sync pass within a larger `syncOnce` exchange.
 *
 * Lives alongside `SyncResult` rather than nested into it because each scope
 * has its own cursor / reset state and can fail independently. Aggregating the
 * per-scope counts into `SyncResult.opsIn` / `opsOut` preserves backward
 * compatibility for callers that only need totals.
 */
export interface SyncScopeResult {
	scope_id: string;
	label?: string;
	ok: boolean;
	failureCategory?: SyncFailureCategory;
	receiveFailureCode?: SyncTransferErrorCode;
	opsIn: number;
	opsOut: number;
	error?: string;
	/** Set on a failed channel pass that got the peer's status first, so the error is from later. */
	peerAnswered?: true;
	/** First local relay route failure for a relay channel pass. Never sent to peers. */
	relayFailureReason?: RelayFailureReason;
	resetRequired?: SyncResetRequired;
	/** The peer's checked refusal of an entry too large for this connection. */
	entryTooLarge?: SyncEntryTooLargeRefusal;
	/**
	 * True when the pass began with an empty cursor and no local rows in the
	 * scope, triggering a `/v1/snapshot` bootstrap. False for incremental
	 * `/v1/ops` passes. Useful for diagnostics and UI progress reporting.
	 */
	bootstrapped: boolean;
	/**
	 * The scope's transfer waits. Its cursors and baselines are kept
	 * for a later pass, and the pause does not fail the pass.
	 */
	paused?: true;
	/** The peer said that it holds changes back. It doesn't say which, how many or why. */
	heldBack?: true;
}

/** Whether a pass left changes waiting, here or on the peer. That is no failure. */
export function changesHeldBack(result: Pick<SyncResult, "perScopeResults" | "waiting">): boolean {
	if (result.waiting) return true;
	return result.perScopeResults?.some((scope) => scope.paused || scope.heldBack) ?? false;
}

/** Older peers don't send the mark, and their answer then counts as it always did. */
function heldBackMark(payload: object): Pick<SyncScopeResult, "heldBack"> {
	return "held_back" in payload && payload.held_back === true ? { heldBack: true } : {};
}

export interface SyncPassOptions {
	requestExecutor?: RequestJsonExecutor;
	/** @internal A selected pass defers address-level diagnostics to its final result. */
	attemptRecorder?: typeof recordSyncAttempt;
	reachability?: import("./sync-reachability-pass.js").SyncReachabilityOptions;
	/**
	 * Says that the caller stops, also where no route carries its signal. It doesn't cancel the
	 * pass: an error that ends the pass is then thrown, so that no other peer's pass begins.
	 */
	stopSignal?: AbortSignal;
	limit?: number;
	keysDir?: string;
	dbPath?: string;
	refreshAuthorization?: boolean;
	/**
	 * Secret scanner used to redact peer-shipped content on apply. Callers that
	 * own a `MemoryStore` should pass `store.scanner` so workspace-level rule
	 * overrides apply uniformly to local writes and sync-receive. Omitting it
	 * falls back to default rules only and prints a one-time warning.
	 */
	scanner?: SecretScanner;
	/** The daemon's waits before it repeats a pull that failed to apply. Others always pull. */
	heldPulls?: HeldPullWaits;
	/** For a single pass: looks through the whole log, as no later pass remembers how far it got. */
	wholeLog?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Check if a cursor candidate advances beyond the current position.
 *
 * Cursors are `timestamp|op_id` strings that sort lexicographically.
 */
export function cursorAdvances(current: string | null, candidate: string | null): boolean {
	if (!candidate) return false;
	if (!candidate.includes("|")) return false;
	if (!current) return true;
	return candidate > current;
}

/** A scope failure's text, with the peer's checked size refusal when there is one. */
function scopeError(
	error: string,
	entryTooLarge: SyncEntryTooLargeRefusal | null | undefined,
): Pick<SyncScopeResult, "error" | "entryTooLarge"> {
	return entryTooLarge ? { error, entryTooLarge } : { error };
}

/**
 * Extract an error detail string from a JSON response payload.
 */
function errorDetail(payload: Record<string, unknown> | null): string | null {
	if (!payload) return null;
	const tooLarge = parseSyncEntryTooLarge(payload);
	if (tooLarge) return syncEntryTooLargeMessage(tooLarge);
	const error = payload.error;
	const reason = payload.reason;
	if (typeof error === "string" && typeof reason === "string") {
		return `${error}:${reason}`;
	}
	if (typeof error === "string") return error;
	return null;
}

/**
 * Summarize address errors into a single error string.
 */
export function summarizeAddressErrors(
	addressErrors: Array<{ address: string; error: string }>,
): string | null {
	if (addressErrors.length === 0) return null;
	const parts = addressErrors.map((item) => `${item.address}: ${item.error}`);
	return `all addresses failed | ${parts.join(" || ")}`;
}

function asOptionalCursor(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function parsePeerResetBoundary(payload: Record<string, unknown> | null): {
	scope_id: string | null;
	generation: number;
	snapshot_id: string;
	baseline_cursor: string | null;
	retained_floor_cursor: string | null;
} | null {
	const raw = payload?.sync_reset;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const boundary = raw as Record<string, unknown>;
	if (!Number.isFinite(boundary.generation)) return null;
	if (typeof boundary.snapshot_id !== "string" || boundary.snapshot_id.trim().length === 0) {
		return null;
	}
	const baseline = asOptionalCursor(boundary.baseline_cursor);
	return {
		scope_id: asOptionalCursor(boundary.scope_id),
		generation: Number(boundary.generation),
		snapshot_id: boundary.snapshot_id.trim(),
		baseline_cursor: baseline,
		retained_floor_cursor: asOptionalCursor(boundary.retained_floor_cursor),
	};
}

function isValidIncrementalOpsResponse(payload: Record<string, unknown> | null): payload is {
	reset_required: false;
	generation: number;
	snapshot_id: string;
	baseline_cursor: string | null;
	retained_floor_cursor: string | null;
	ops: unknown[];
	next_cursor: string | null;
	scan_cursor?: unknown;
	log_end?: unknown;
	skipped: number;
} {
	if (payload?.reset_required !== false) return false;
	if (!Number.isFinite(payload.generation)) return false;
	if (typeof payload.snapshot_id !== "string" || payload.snapshot_id.trim().length === 0)
		return false;
	if (!(payload.baseline_cursor == null || typeof payload.baseline_cursor === "string"))
		return false;
	if (
		!(payload.retained_floor_cursor == null || typeof payload.retained_floor_cursor === "string")
	) {
		return false;
	}
	if (!Array.isArray(payload.ops)) return false;
	if (!(payload.next_cursor == null || typeof payload.next_cursor === "string")) return false;
	if (!Number.isFinite(payload.skipped)) return false;
	return true;
}

export function capabilityHeader(): Record<string, string> {
	// Advertisement only, and unsigned. This build no longer reads a peer's, but
	// released 0.52.0 peers treat a device without it as too old for scoped sync.
	return {
		[SYNC_CAPABILITY_HEADER]: LOCAL_SYNC_CAPABILITY,
		[SYNC_FEATURES_HEADER]: LOCAL_SYNC_FEATURES.join(","),
	};
}

function persistPeerRuntimeVersion(
	db: Database,
	peerDeviceId: string,
	statusPayload: Record<string, unknown>,
): void {
	const matchingDevice = statusPayload.device_id === peerDeviceId;
	const reported = statusPayload.runtime_version;
	// Stable releases and alpha, beta and rc prereleases have a channel; anything else is dropped.
	const runtimeVersion =
		matchingDevice && releaseChannelForVersion(reported) !== null ? (reported as string) : null;
	// A status reply without the field is an older peer: store an empty list, which
	// is a known answer, so relay fallback can tell "no relay" from "never seen".
	const features = matchingDevice
		? JSON.stringify(normalizeSyncFeatures(statusPayload.sync_features))
		: null;
	try {
		db.prepare(
			`UPDATE sync_peers
			 SET runtime_version = ?, runtime_version_observed_at = ?,
			     sync_features_json = COALESCE(?, sync_features_json),
			     sync_features_observed_at = COALESCE(?, sync_features_observed_at)
			 WHERE peer_device_id = ?`,
		).run(
			runtimeVersion,
			runtimeVersion ? new Date().toISOString() : null,
			features,
			features === null ? null : new Date().toISOString(),
			peerDeviceId,
		);
	} catch {
		// Informational metadata must never affect sync availability or trust.
	}
}

/**
 * Record a sync attempt in the sync_attempts table.
 */
export function recordSyncAttempt(
	db: Database,
	peerDeviceId: string,
	options: {
		ok: boolean;
		opsIn?: number;
		opsOut?: number;
		error?: string;
		failureCategory?: SyncAttemptFailureCategory;
		transport?: SyncResult["transport"];
		pairingInstanceId?: string | null;
	},
): void {
	const now = new Date().toISOString();
	const row = {
		peer_device_id: peerDeviceId,
		started_at: now,
		finished_at: now,
		ok: options.ok ? 1 : 0,
		ops_in: options.opsIn ?? 0,
		ops_out: options.opsOut ?? 0,
		error: options.error ?? null,
		failure_category: options.ok ? null : (options.failureCategory ?? "other"),
		transport:
			options.transport === "direct" || options.transport === "relay" ? options.transport : null,
	};
	writeSyncAttempt(db, row, options.pairingInstanceId);
}

/**
 * Load outbound replication ops for the local device since a cursor.
 *
 * Returns `[ops, nextCursor]`. The cursor is `created_at|op_id`.
 */
function loadLocalOpsSince(
	db: Database,
	cursor: string | null,
	deviceId: string,
	limit: number,
): [ReplicationOp[], string | null] {
	const d = drizzle(db);
	const { replicationOps: ops } = schema;
	let rows: ReplicationOp[];
	if (cursor) {
		const sepIdx = cursor.indexOf("|");
		const cursorTs = sepIdx >= 0 ? cursor.slice(0, sepIdx) : cursor;
		const cursorOpId = sepIdx >= 0 ? cursor.slice(sepIdx + 1) : "";
		rows = d
			.select()
			.from(ops)
			.where(
				and(
					eq(ops.device_id, deviceId),
					or(
						gt(ops.created_at, cursorTs),
						and(eq(ops.created_at, cursorTs), gt(ops.op_id, cursorOpId)),
					),
				),
			)
			.orderBy(ops.created_at, ops.op_id)
			.limit(limit)
			.all() as ReplicationOp[];
	} else {
		rows = d
			.select()
			.from(ops)
			.where(eq(ops.device_id, deviceId))
			.orderBy(ops.created_at, ops.op_id)
			.limit(limit)
			.all() as ReplicationOp[];
	}

	if (rows.length === 0) return [[], null];
	const last = rows.at(-1);
	if (!last) return [[], null];
	const nextCursor = `${last.created_at}|${last.op_id}`;
	return [rows, nextCursor];
}

// ---------------------------------------------------------------------------
// Push ops
// ---------------------------------------------------------------------------

/**
 * Push ops to a peer endpoint with auth headers.
 *
 * On 413 (too large), splits the batch in half and retries recursively.
 */
const MAX_PUSH_SPLIT_DEPTH = 8;

function hasPeerApplyErrors(payload: Record<string, unknown>): boolean {
	if (Object.hasOwn(payload, "error")) {
		const error = payload.error;
		if (error != null) return true;
	}
	// Legacy peers may omit errors. A present field must explicitly report no failures.
	if (!Object.hasOwn(payload, "errors")) return false;
	const errors = payload.errors;
	return !Array.isArray(errors) || errors.length > 0;
}

/** Peer reason codes are short identifiers. Anything else the peer sent is dropped. */
const PEER_REASON_CODE = /^[a-z][a-z0-9_]{0,47}$/;

/**
 * Why a peer refused a push: how many ops it refused and its reason codes, so the attempt
 * record says which ops to look at. The message keeps only checked reason codes, never peer text.
 */
export function peerApplyErrorMessage(payload: Record<string, unknown>, sent: number): string {
	const base = "peer ops push failed (200: peer reported apply errors";
	const rejections = Array.isArray(payload.rejections) ? payload.rejections : [];
	const reasons = new Map<string, number>();
	for (const rejection of rejections) {
		const reason = (rejection as { reason?: unknown } | null)?.reason;
		if (typeof reason !== "string" || !PEER_REASON_CODE.test(reason)) continue;
		reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
	}
	const errors = Array.isArray(payload.errors) ? payload.errors.length : 0;
	const refused = Math.max(rejections.length, errors);
	if (!refused) return `${base})`;
	const codes = [...reasons].map(([reason, count]) => `${reason} x${count}`).join(", ");
	return `${base}: refused ${refused} of ${sent} ops${codes ? `, ${codes}` : ""})`;
}

interface PushRequest {
	postUrl: string;
	deviceId: string;
	recipientId: string;
	requestExecutor: RequestJsonExecutor;
	onAcknowledged: (ops: ReplicationOp[]) => void;
	/** Checked again before every request, because the push spans network waits. */
	stillSendable: (ops: ReplicationOp[]) => ReplicationOp[];
	keysDir?: string;
	dbPath?: string;
	selected?: LegacySourceCutoffSelection;
	holdOp?: (op: ReplicationOp) => void;
	/** Set after the peer found a request with statements too large. */
	withoutStatements?: boolean;
}

async function pushOps(push: PushRequest, batch: ReplicationOp[], depth = 0): Promise<void> {
	const current = push.stillSendable(batch);
	const ops = push.withoutStatements ? current.map(withoutStatement) : statementsThatFit(current);
	// An empty batch is still sent to verify the signed path, but not one emptied here.
	if (ops.length === 0 && batch.length > 0) return;
	const admission = selectedPushAdmission(push, ops[0]);
	const [status, payload] = await sendPushBatch(push, ops, admission);
	if (status === 200 && payload != null) return acknowledgePush(push, ops, payload, admission);
	const detail = errorDetail(payload);
	if (canSplitPush(status, detail, ops, depth)) {
		const mid = Math.floor(ops.length / 2);
		for (const half of [ops.slice(0, mid), ops.slice(mid)]) await pushOps(push, half, depth + 1);
		return;
	}
	// The peer's limit can be below this device's. What can't split goes again without statements.
	if (status === 413 && hasStatement(ops))
		return pushOps({ ...push, withoutStatements: true }, batch, depth);
	const paused = pausedPushScope(status, detail, payload);
	if (paused) throw new TransferPausedError(paused);
	if (push.holdOp && status === TRANSFER_PAUSED_STATUS && detail === TRANSFER_PAUSED_ERROR)
		throw new UnnamedPushPause();
	const suffix = detail ? ` (${status}: ${detail})` : ` (${status})`;
	throw new Error(`peer ops push failed${suffix}`);
}

function acknowledgePush(
	push: PushRequest,
	ops: ReplicationOp[],
	payload: Record<string, unknown>,
	admission?: LegacySourceAdmission,
) {
	if (hasPeerApplyErrors(payload)) throw new Error(peerApplyErrorMessage(payload, ops.length));
	if (admission && !legacySourceResponseMatches(admission, payload))
		throw new TransferPausedError(admission.sourceScopeId);
	push.onAcknowledged(ops);
}

function selectedPushAdmission(push: PushRequest, op: ReplicationOp | undefined) {
	if (!push.selected) return;
	const scopeId = postBatchScope(op, push.selected);
	if (!scopeId) return;
	const admission = push.selected.postAdmissions?.get(scopeId);
	if (!admission) throw new TransferPausedError(scopeId);
	return admission;
}

function canSplitPush(status: number, detail: string | null, ops: ReplicationOp[], depth: number) {
	return (
		status === 413 &&
		ops.length > 1 &&
		depth < MAX_PUSH_SPLIT_DEPTH &&
		(detail === "payload_too_large" || detail === "too_many_ops")
	);
}

function sendPushBatch(push: PushRequest, ops: ReplicationOp[], admission?: LegacySourceAdmission) {
	const { postUrl, deviceId, recipientId, requestExecutor, keysDir, dbPath } = push;
	const scopeId = admission?.sourceScopeId;
	const body = {
		ops,
		sync_capability: LOCAL_SYNC_CAPABILITY,
		sync_features: pushSyncFeatures(),
		...(scopeId ? { scope_id: scopeId, ...legacySourceGenerationFields(scopeId, admission) } : {}),
	};
	const bodyBytes = Buffer.from(JSON.stringify(body), "utf-8");
	const headers = {
		...buildDirectPeerAuthHeaders({
			deviceId,
			recipientId,
			method: "POST",
			url: postUrl,
			bodyBytes,
			keysDir,
			dbPath,
		}),
		...capabilityHeader(),
	};
	return requestExecutor("POST", postUrl, {
		operation: "push",
		headers,
		body,
		bodyBytes,
	});
}

class UnnamedPushPause extends Error {}

/** The scope a peer's pause names. Only that scope's ops wait. */
function pausedPushScope(
	status: number,
	detail: string | null,
	payload: Record<string, unknown> | null,
): string | null {
	if (status !== TRANSFER_PAUSED_STATUS || detail !== TRANSFER_PAUSED_ERROR) return null;
	return typeof payload?.scope_id === "string" && payload.scope_id ? payload.scope_id : null;
}

/**
 * Pushes every batch, holding back the ops of each scope whose transfer waits
 * on either side, and adds each such scope to `held`. Their ops stay
 * unacknowledged for a later pass, and the other scopes' ops still go out.
 */
async function pushHoldingPausedScopes(
	push: PushRequest,
	batches: ReplicationOp[][],
	held: Set<string>,
): Promise<void> {
	for (const batch of batches) await pushHoldingPausedBatch(push, batch, held);
}

async function pushHoldingPausedBatch(
	push: PushRequest,
	batch: ReplicationOp[],
	held: Set<string>,
) {
	for (;;) {
		const remaining = batch.filter((op) => !opInHeldScope(op, held));
		if (batch.length > 0 && remaining.length === 0) return;
		try {
			await pushOps(push, remaining);
			return;
		} catch (error) {
			if (push.holdOp && remaining.length && shouldIsolatePushPause(error, remaining))
				return isolatePushPause(push, remaining, held, push.holdOp);
			if (!(error instanceof TransferPausedError) || held.has(error.scopeId)) throw error;
			held.add(error.scopeId);
		}
	}
}

function shouldIsolatePushPause(error: unknown, ops: ReplicationOp[]) {
	if (error instanceof UnnamedPushPause) return true;
	if (!(error instanceof TransferPausedError)) return false;
	const source = new Set([error.scopeId]);
	return !ops.some((op) => opInHeldScope(op, source));
}

async function isolatePushPause(
	push: PushRequest,
	batch: ReplicationOp[],
	held: Set<string>,
	holdOp: (op: ReplicationOp) => void,
) {
	// The receiver may hold a copy in a scope absent from this batch.
	if (batch.length === 1 && batch[0]) return holdOp(batch[0]);
	const middle = Math.floor(batch.length / 2);
	await pushHoldingPausedScopes(push, [batch.slice(0, middle), batch.slice(middle)], held);
}

function opInHeldScope(op: ReplicationOp, held: ReadonlySet<string>): boolean {
	return [carriedScope(op), retractedScope(op)].some(
		(scopeId) => scopeId !== null && held.has(scopeId),
	);
}

/**
 * How far a push with held scopes may acknowledge: up to the op before the first
 * held one in the window, so every held op is sent again on a later pass.
 */
function cursorBeforeHeldOps(
	window: readonly ReplicationOp[],
	held: ReadonlySet<string>,
	{
		lastAcked,
		windowEnd,
		heldMoves,
	}: {
		lastAcked: string | null;
		windowEnd: string | null;
		heldMoves: ReadonlyMap<string, string>;
	},
): string | null {
	if (held.size === 0 && heldMoves.size === 0) return windowEnd;
	const first = window.findIndex((op) => opInHeldScope(op, held) || heldMoves.has(op.op_id));
	const previous = first > 0 ? window[first - 1] : undefined;
	// The cursor format of loadLocalOpsSince.
	return previous ? `${previous.created_at}|${previous.op_id}` : lastAcked;
}

// ---------------------------------------------------------------------------
// Per-scope sync helpers (scoped capability path)
// ---------------------------------------------------------------------------

/**
 * Wire shape of a single entry in the `authorized_scopes` array returned by
 * `/v1/status`.
 */
interface PeerAuthorizedScope {
	scope_id: string;
	label?: string;
	authority_type?: string;
	membership_epoch?: number;
	sync_reset: {
		scope_id: string | null;
		generation: number;
		snapshot_id: string;
		baseline_cursor: string | null;
		retained_floor_cursor: string | null;
	};
	/** The peer's pull cursor for this device's ops in the scope, when it reports one. */
	applied_cursor: string | null;
}

/** A reported `created_at|op_id` pull cursor, or null when absent or malformed. */
function asAppliedCursor(value: unknown): string | null {
	const cursor = asOptionalCursor(value);
	if (!cursor) return null;
	// Both parts must be present: a bare separator would sort after every real cursor.
	const separator = cursor.indexOf("|");
	return separator > 0 && separator < cursor.length - 1 ? cursor : null;
}

/**
 * Parse and validate a peer's `authorized_scopes` advertisement.
 *
 * Returns an empty array (not null) for any malformed value so the per-scope
 * loop is a safe no-op for legacy peers that don't emit the field. Each
 * accepted entry must carry a non-empty `scope_id` and a complete
 * `sync_reset` boundary; partially-formed entries are dropped silently rather
 * than failing the whole pass.
 */
function parseAuthorizedScopes(value: unknown): PeerAuthorizedScope[] {
	if (!Array.isArray(value)) return [];
	const entries: PeerAuthorizedScope[] = [];
	for (const raw of value) {
		if (!raw || typeof raw !== "object") continue;
		const record = raw as Record<string, unknown>;
		const scopeId = typeof record.scope_id === "string" ? record.scope_id.trim() : "";
		if (!scopeId) continue;
		const reset = record.sync_reset;
		if (!reset || typeof reset !== "object") continue;
		const resetRecord = reset as Record<string, unknown>;
		const generation = Number(resetRecord.generation);
		if (!Number.isFinite(generation)) continue;
		const snapshotId =
			typeof resetRecord.snapshot_id === "string" ? resetRecord.snapshot_id.trim() : "";
		if (!snapshotId) continue;
		entries.push({
			scope_id: scopeId,
			applied_cursor: asAppliedCursor(record.applied_cursor),
			label: typeof record.label === "string" ? record.label : undefined,
			authority_type: typeof record.authority_type === "string" ? record.authority_type : undefined,
			membership_epoch:
				typeof record.membership_epoch === "number" ? record.membership_epoch : undefined,
			sync_reset: {
				scope_id: typeof resetRecord.scope_id === "string" ? resetRecord.scope_id : null,
				generation,
				snapshot_id: snapshotId,
				baseline_cursor: asOptionalCursor(resetRecord.baseline_cursor),
				retained_floor_cursor: asOptionalCursor(resetRecord.retained_floor_cursor),
			},
		});
	}
	return entries;
}

function scopedSnapshotAccessFailure(
	db: Database,
	options: ScopedSnapshotAccess,
): SyncResetRequired["reason"] | null {
	const { scopeId, localDeviceId, peerDeviceId } = options;
	const pin = db
		.prepare("SELECT pinned_fingerprint, public_key FROM sync_peers WHERE peer_device_id = ?")
		.get(peerDeviceId) as PeerPin | undefined;
	const local = spaceDecision(db, { deviceId: localDeviceId, scopeId, key: NO_KEY });
	// This device may ask with no proof of its own membership. The serving peer decides then.
	const localFailure = snapshotFailure(refusals(local, ["unproven", ...PULLED_TODAY]));
	if (localFailure) return localFailure;
	const key = pinnedKeyBinding(pin) ?? NO_KEY;
	const peer = spaceDecision(db, { deviceId: peerDeviceId, scopeId, key });
	return snapshotFailure(refusals(peer, PULLED_TODAY)) ?? servingPairingFailure(db, options, pin);
}

type PeerPin = { pinned_fingerprint: string | null; public_key: string | null };

/** A key no proof names. */
const NO_KEY: PinnedKeyBinding = { expectedPublicKey: "" };

/**
 * A pull accepts a Space whose kind of manager this version does not know. A Space this device
 * left is skipped before a pull starts, and refused again when a snapshot is applied.
 */
const PULLED_TODAY: readonly DeliveryDenial[] = ["unknown_authority", "left_here"];

/** What is wrong with the Space itself is named before any membership reason. */
function snapshotFailure(denials: readonly DeliveryDenial[]): SyncScopeResetReason | null {
	if (denials.includes("space_inactive")) return "scope_inactive";
	if (denials.includes("space_unknown") || denials.includes("unmanaged")) return "missing_scope";
	return scopeResetReason(denials);
}

/** The serving peer must still be paired as when the exchange was admitted. */
function servingPairingFailure(
	db: Database,
	options: ScopedSnapshotAccess,
	pin: PeerPin | undefined,
): SyncResetRequired["reason"] | null {
	if (!pin) return "missing_scope";
	if (
		options.pinnedFingerprint !== undefined &&
		pin.pinned_fingerprint !== options.pinnedFingerprint
	)
		return "missing_scope";
	if (pairingInstanceChanged(db, options.peerDeviceId, options.pairingInstanceId))
		return "missing_scope";
	return pinnedKeyBinding(pin) ? null : "missing_scope";
}

function scopedSnapshotAccessDeniedResult(
	baseUrl: string,
	resetInfo: SyncResetRequired,
	reason: SyncResetRequired["reason"],
): SyncResult {
	return {
		ok: false,
		address: baseUrl,
		error: `reset_required:${reason}`,
		failureCategory: scopeResetFailureCategory(reason),
		opsIn: 0,
		opsOut: 0,
		addressErrors: [],
		resetRequired: { ...resetInfo, reason },
	};
}

function scopeFailureCategory(error: string | undefined): SyncFailureCategory {
	return categorizeSyncFailure(error);
}

function scopeResetFailureCategory(reason: SyncResetRequired["reason"]): SyncFailureCategory {
	switch (reason) {
		case "missing_scope":
		case "scope_inactive":
		case "stale_epoch":
			return "scope";
		case "boundary_mismatch":
		case "generation_mismatch":
		case "initial_bootstrap":
		case "stale_cursor":
		case "unsupported_scope":
			return "other";
	}
	return "other";
}

interface ScopeResultsOutcome {
	ok: boolean;
	error: string | undefined;
	failureCategory: SyncFailureCategory | undefined;
}

/**
 * How scoped results count toward a pass: whether it is ok, what goes into its
 * error, and its failure category. A paused scope waited for a verified refresh
 * and changed nothing, so it is neither a failure nor part of the error. Every
 * pass result built from scoped results uses this.
 */
function aggregateScopeResults(results: readonly SyncScopeResult[]): ScopeResultsOutcome {
	const failed = results.filter((result) => !result.ok && !result.paused);
	if (failed.length === 0) return { ok: true, error: undefined, failureCategory: undefined };
	const categories = new Set(
		failed.map((result) => result.failureCategory ?? scopeFailureCategory(result.error)),
	);
	return {
		ok: false,
		error: `scoped sync incomplete: ${failed
			.map((result) => `${result.scope_id}=${result.error ?? "unknown"}`)
			.join("; ")}`,
		failureCategory: categories.size === 1 ? Array.from(categories)[0] : "other",
	};
}

/**
 * Run the per-Space iteration after a successful default-scope sync.
 *
 * Returns the per-scope outcomes plus the aggregate inbound op count so the
 * caller can update its top-level `SyncResult`. Failures inside individual
 * scopes are reported in the returned array; the function itself never
 * throws.
 */
async function runScopedSync(
	db: Database,
	requestExecutor: RequestJsonExecutor,
	options: {
		peerDeviceId: string;
		baseUrl: string;
		deviceId: string;
		statusPayload: Record<string, unknown>;
		keysDir?: string;
		dbPath?: string;
		scanner?: SecretScanner;
		limit: number;
		pinnedFingerprint: string;
		pairingInstanceId: string | null;
		heldPulls?: HeldPullWaits;
		wholeLog?: boolean;
	},
): Promise<{ results: SyncScopeResult[]; totalOpsIn: number }> {
	const authorizedScopes = parseAuthorizedScopes(options.statusPayload.authorized_scopes);
	const results: SyncScopeResult[] = [];
	let totalOpsIn = 0;
	for (const scope of authorizedScopes) {
		// A peer still advertises a Project this device left locally; don't pull it.
		// Checked per scope, because earlier pulls wait on the network.
		if (isProjectScopeWithdrawn(db, scope.scope_id)) continue;
		const pull = options.wholeLog ? pullToLogEnd : syncOneScope;
		const scopeResult = await pull(db, {
			peerDeviceId: options.peerDeviceId,
			baseUrl: options.baseUrl,
			deviceId: options.deviceId,
			requestExecutor,
			scope,
			keysDir: options.keysDir,
			dbPath: options.dbPath,
			scanner: options.scanner,
			limit: options.limit,
			pinnedFingerprint: options.pinnedFingerprint,
			pairingInstanceId: options.pairingInstanceId,
			heldPulls: options.heldPulls,
		});
		results.push(scopeResult);
		if (!scopeResult.ok)
			writeWithoutWaiting(db, () =>
				recordSyncTransferObservation(db, options.peerDeviceId, "receive", {
					scopeId: scope.scope_id,
					pairingInstanceId: options.pairingInstanceId,
					pinnedFingerprint: options.pinnedFingerprint,
					errorCode: scopeReceiveFailure(scopeResult),
				}),
			);
		if (scopeResult.ok) totalOpsIn += scopeResult.opsIn;
	}
	return { results, totalOpsIn };
}

function scopeReceiveFailure(result: SyncScopeResult): SyncTransferErrorCode {
	if (result.receiveFailureCode) return result.receiveFailureCode;
	return result.failureCategory === "scope" ? "scope_rejected" : "exchange_failed";
}

// A successful sibling window cannot resolve another scope's failed apply.
function aggregateReceiveFailure(
	results: SyncScopeResult[],
	options: { applyErrors?: readonly string[] } = {},
): SyncTransferErrorCode | undefined {
	const failures = results.filter((result) => !result.ok).map(scopeReceiveFailure);
	if ((options.applyErrors?.length ?? 0) > 0 || failures.includes("apply_failed"))
		return "apply_failed";
	if (failures.includes("scope_rejected")) return "scope_rejected";
	if (failures.length > 0) return "exchange_failed";
	return undefined;
}

function applyReceiveFailure(errors: readonly string[]): "apply_failed" | undefined {
	return errors.length > 0 ? "apply_failed" : undefined;
}

function mergedReceiveVectorWork(
	work: ReturnType<typeof applyReplicationOps>["vectorWork"],
	deletedMemoryIds: number[],
) {
	return {
		upsertMemoryIds: work.upsertMemoryIds,
		deleteMemoryIds: [...work.deleteMemoryIds, ...deletedMemoryIds],
	};
}

interface ScopedSnapshotAccess {
	scopeId: string;
	peerDeviceId: string;
	localDeviceId: string;
	/** The pairing the exchange was admitted with. */
	pinnedFingerprint?: string;
	/** The pairing instance the exchange started under. */
	pairingInstanceId?: string | null;
	deviceAnswers?: DeviceAnswers;
	legacySourceScopeIds?: ReadonlySet<string>;
	/** Set for a copy that runs outside a sync pass: see `lastReceivedCleanup`. */
	cleanupAtStart?: number;
	/**
	 * Set for a copy that runs outside a sync pass: the last cleanup notice received before the
	 * command began. What a later notice removes isn't stored again: see `withoutRemovedSince`.
	 */
	noticesAtStart?: number;
	/** For a Space copy: whether the peer counts as removed from sharing by now. */
	peerRemoved?: () => boolean;
}

/** True when the peer's pairing was deleted and created again since the exchange began. */
/** Whether the peer's pairing or its pinned key is another one than when the exchange started. */
export function peerPairingChanged(
	db: Database,
	started: {
		peerDeviceId: string;
		pinnedFingerprint: string;
		pairingInstanceId: string | null | undefined;
	},
): boolean {
	const pinned = db
		.prepare("SELECT pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?")
		.pluck()
		.get(started.peerDeviceId);
	return (
		pairingInstanceChanged(db, started.peerDeviceId, started.pairingInstanceId) ||
		pinned !== started.pinnedFingerprint
	);
}

function pairingInstanceChanged(
	db: Database,
	peerDeviceId: string,
	expected: string | null | undefined,
): boolean {
	return Boolean(expected) && readPairingInstanceId(db, peerDeviceId) !== expected;
}

function scopedSnapshotAccess(options: ScopedPeerPullOptions): ScopedSnapshotAccess {
	return {
		scopeId: options.scope.scope_id,
		peerDeviceId: options.peerDeviceId,
		localDeviceId: options.deviceId,
		pinnedFingerprint: options.pinnedFingerprint,
		pairingInstanceId: options.pairingInstanceId,
		deviceAnswers: options.deviceAnswers,
		legacySourceScopeIds: legacySourceReadScopeIds(options),
	};
}

/** Snapshot admission is checked again inside the apply transaction, after the download. */
function scopedSnapshotApplication(
	db: Database,
	access: ScopedSnapshotAccess,
): BootstrapApplicationOptions {
	return {
		...RECEIVE_WINDOW_OPTIONS,
		authorCheck: {
			localDeviceId: access.localDeviceId,
			sender: {
				deviceId: access.peerDeviceId,
				fingerprint: access.pinnedFingerprint,
				pairingInstanceId: access.pairingInstanceId,
			},
		},
		legacySourceInbound: access.legacySourceScopeIds?.size
			? {
					scopeIds: access.legacySourceScopeIds,
					verifiedSender: {
						deviceId: access.peerDeviceId,
						pinnedFingerprint: access.pinnedFingerprint,
					},
				}
			: undefined,
		deviceAnswers: access.deviceAnswers,
		refusal: () =>
			scopedSnapshotAccessFailure(db, access) ??
			(access.peerRemoved?.() ? REMOVED_FROM_SHARING_REASON : null) ??
			(access.cleanupAtStart !== undefined &&
			access.cleanupAtStart !== lastReceivedCleanup(db, access.localDeviceId)
				? CLEANUP_ARRIVED
				: null),
	};
}

/**
 * How many times one merged snapshot may read the Project records again. A peer decides how many
 * pages it sends and what they hold, so without a limit it would decide how often this device asks
 * the coordinator. After the limit the Space pauses at that page and the next pass goes on from it.
 */
const MAX_RECORD_READS_PER_MERGE = 10;

/** The record reads one snapshot has left. */
interface RecordReads {
	left: number;
}

/** Says whether the stored Project records were read after the data being applied had arrived. */
type RecordsRead = Pick<BootstrapApplicationOptions, "recordsReadSinceArrival">;

/**
 * Applies a snapshot, or a page of one, that has just arrived. When this device's Project records
 * refuse an item, they are read again and the snapshot is applied once more, so an item is left out
 * only on records at least as new as its sender's. `apply` repeats every check of its own, because
 * the read waits on the network. If the read fails, the Space pauses.
 */
async function applyWithCurrentRecords<T>(
	db: Database,
	{ keysDir, dbPath }: { keysDir?: string; dbPath?: string },
	apply: (records: RecordsRead) => T,
	reads: RecordReads = { left: 1 },
): Promise<T> {
	try {
		return apply({});
	} catch (error) {
		if (!(error instanceof SnapshotRecordsOutdatedError) || reads.left <= 0) throw error;
		reads.left--;
		const recordsReadSinceArrival = await rereadProjectSpaces(db, { keysDir, dbPath });
		if (!recordsReadSinceArrival) throw error;
		return apply({ recordsReadSinceArrival });
	}
}

function mergeScopeSnapshot(
	db: Database,
	access: ScopedSnapshotAccess,
	items: SyncMemorySnapshotItem[],
	resetInfo: SyncResetRequired,
	scanner: SecretScanner | undefined,
	{
		recordsReadSinceArrival,
		finalPage = true,
		pagedMerge = false,
		keepPosition = false,
	}: RecordsRead & { finalPage?: boolean; pagedMerge?: boolean; keepPosition?: boolean },
) {
	const offered = withoutRemovedSince(db, access, items);
	const application = {
		...scopedSnapshotApplication(db, access),
		recordsReadSinceArrival,
		// Only the last page moves the cursor to the snapshot's baseline and queues vectors.
		...(!finalPage && { cursorPolicy: "preserve" as const, vectorCatchUp: "defer" as const }),
		...(finalPage && pagedMerge && { vectorCatchUp: "full" as const }),
		...(keepPosition && { cursorPolicy: "preserve" as const }),
	};
	return pausedOnRefusal(
		mergeBootstrapSnapshot(db, access.peerDeviceId, offered, resetInfo, scanner, application),
		access.scopeId,
	);
}

/**
 * Merges a peer's scoped snapshot into a Space this device already holds rows in. Pages are
 * applied as they arrive, and the next page's position is saved, so a large snapshot that
 * outlasts one pass continues from there on the next one. Only the last page moves the cursor.
 * A Space that carries moved rows from older devices still applies the whole snapshot at once,
 * because their receipts are checked against the complete download.
 *
 * With `keepPosition` it starts at the first page and saves neither a page nor a cursor, so
 * what sync has read or still has to read is left as it is.
 */
async function mergeScopeSnapshotPages(
	db: Database,
	options: ScopedPeerPullOptions,
	access: ScopedSnapshotAccess,
	resetInfo: SyncResetRequired,
	{ keepPosition = false }: { keepPosition?: boolean } = {},
): Promise<{ ok: boolean; applied: number; error?: string }> {
	const { baseUrl, deviceId, scanner, validateCurrentAuthorization: validate } = options;
	const bootstrapOptions = scopedBootstrapOptions(options);
	if (access.legacySourceScopeIds?.size) {
		const { items } = await fetchAllSnapshotPages(baseUrl, resetInfo, deviceId, bootstrapOptions);
		return applyWithCurrentRecords(db, options, (records) => {
			validate?.();
			return mergeScopeSnapshot(db, access, items, resetInfo, scanner, {
				...records,
				keepPosition,
			});
		});
	}
	const fetchPage = (token: string | null) =>
		fetchSnapshotPage(baseUrl, resetInfo, deviceId, bootstrapOptions, token);
	const peer = access.peerDeviceId;
	const scopeId = resetInfo.scope_id ?? "";
	let token = keepPosition ? null : (readSnapshotResume(db, peer, resetInfo)?.pageToken ?? null);
	let applied = 0;
	const reads: RecordReads = { left: MAX_RECORD_READS_PER_MERGE };
	for (;;) {
		const page = await fetchPage(token);
		const finalPage = page.nextPageToken === null;
		const result = await applyWithCurrentRecords(
			db,
			options,
			(records) => {
				validate?.();
				return mergeScopeSnapshot(db, access, page.items, resetInfo, scanner, {
					...records,
					finalPage,
					pagedMerge: true,
					keepPosition,
				});
			},
			reads,
		);
		if (!result.ok) return { ok: false, applied, error: result.error };
		applied += result.applied;
		if (page.nextPageToken === null) {
			if (!keepPosition) clearSnapshotResume(db, peer, scopeId);
			return { ok: true, applied };
		}
		token = page.nextPageToken;
		if (!keepPosition) saveSnapshotResume(db, peer, resetInfo, token, access.deviceAnswers);
	}
}

/**
 * Admission for a first snapshot, which replaces the rows of an empty Space. Another process can
 * commit a memory there until this write takes the lock, so the Space is checked for rows inside
 * it. Access is checked first, so losing it is still what the pull
 * reports.
 */
function firstSnapshotApplication(
	db: Database,
	access: ScopedSnapshotAccess,
): BootstrapApplicationOptions {
	const admission = scopedSnapshotApplication(db, access);
	return {
		...admission,
		refusal: () =>
			admission.refusal?.() ??
			(hasLocalRowsInScope(db, access.scopeId) ? MEMORIES_APPEARED_ERROR : null),
	};
}

/** Applies a peer's first snapshot of a Space. */
function applyScopeSnapshot(
	db: Database,
	access: ScopedSnapshotAccess,
	items: SyncMemorySnapshotItem[],
	resetInfo: SyncResetRequired,
	{ scanner, recordsReadSinceArrival }: RecordsRead & { scanner: SecretScanner | undefined },
) {
	const application = { ...firstSnapshotApplication(db, access), recordsReadSinceArrival };
	return pausedOnRefusal(
		applyBootstrapSnapshot(db, access.peerDeviceId, items, resetInfo, scanner, application),
		access.scopeId,
	);
}

/** A first snapshot that was not applied. Only an arrival is named, as the next pass merges it. */
function firstSnapshotFailure(
	scope: ScopedPeerPullOptions["scope"],
	refusal: string | undefined,
): SyncScopeResult {
	return {
		scope_id: scope.scope_id,
		label: scope.label,
		ok: false,
		failureCategory: "other",
		opsIn: 0,
		opsOut: 0,
		error: refusal === MEMORIES_APPEARED_ERROR ? refusal : "bootstrap apply failed",
		bootstrapped: true,
	};
}

/**
 * A write refused as paused after the download is the scope's pause, as when a page
 * request is paused. Nothing was applied.
 */
function pausedOnRefusal<T extends { ok: boolean; error?: string }>(result: T, scopeId: string): T {
	if (!result.ok && result.error === TRANSFER_PAUSED_ERROR) throw new TransferPausedError(scopeId);
	return result;
}

interface LegacySourceReadSelection {
	/** Explicit scoped ops support. Never supplied by the ordinary sync pass. */
	legacySourceOpsScopeIds?: ReadonlySet<string>;
	/** Explicit paired scoped snapshot support, separate from scoped ops. */
	legacySourceSnapshotScopeIds?: ReadonlySet<string>;
}

function legacySourceReadScopeIds({
	legacySourceOpsScopeIds: ops,
	legacySourceSnapshotScopeIds: snapshots,
}: LegacySourceReadSelection): ReadonlySet<string> | undefined {
	if (!snapshots?.size) return ops;
	if (!ops?.size) return snapshots;
	return new Set([...ops, ...snapshots]);
}

interface ScopedPeerPullOptions extends LegacySourceReadSelection {
	peerDeviceId: string;
	baseUrl: string;
	deviceId: string;
	scope: PeerAuthorizedScope;
	requestExecutor: RequestJsonExecutor;
	keysDir?: string;
	dbPath?: string;
	scanner?: SecretScanner;
	limit: number;
	/** Explicit per-peer completion overrides the legacy marker, including on boundary changes. */
	completedNullBaseline?: boolean;
	/** The pairing the exchange was admitted with. */
	pinnedFingerprint: string;
	/** The pairing instance the exchange started under. Progress is saved only into it. */
	pairingInstanceId?: string | null;
	/** Set by a caller that read progress before the pull. Otherwise the pull reads it at its start. */
	deviceAnswers?: DeviceAnswers;
	sourceDeviceId?: string;
	/** Set by `codemem sync bootstrap`, which takes a page size and a grant from the person. */
	snapshotPageSize?: number;
	bootstrapGrantId?: string;
	validateCurrentAuthorization?: () => void;
	heldPulls?: HeldPullWaits;
	/** Filled by a pull: whether the peer answered, how far it looked, and where its log ends. */
	reach?: { answered?: boolean; at?: string | null; end?: unknown };
	/** Must finish synchronously before the inbound cursor can be cleared. */
	invalidateCompletedBoundary?: () => void;
	/** Channel completion belongs to the transaction that applies selected content and progress. */
	completeSelectedPull?: () => void;
}

// Read-ahead is a hint, separate from the durable cursor. A restart can safely
// replay it, as op IDs make a repeated delivery idempotent.
const scopedPullScanPositions = new Map<string, string>();
const MAX_SCOPED_PULL_SCAN_POSITIONS = 256;

function scopedPullScanKey(
	db: Database,
	options: ScopedPeerPullOptions,
	since: string | null,
	admission?: LegacySourceAdmission,
) {
	if (db.memory) return null;
	const { scope, peerDeviceId, pairingInstanceId, pinnedFingerprint } = options;
	return JSON.stringify([
		db.name,
		options.deviceId,
		peerDeviceId,
		pairingInstanceId,
		pinnedFingerprint,
		scope.scope_id,
		scope.sync_reset,
		since,
		...(admission ? [admission.generation] : []),
	]);
}

function rememberScopedPullScan(
	db: Database,
	options: ScopedPeerPullOptions,
	input: { since: string | null; ack: string | null; scan: unknown; requested: string | undefined },
	admission?: LegacySourceAdmission,
) {
	const previous = scopedPullScanKey(db, options, input.since, admission);
	if (previous) scopedPullScanPositions.delete(previous);
	const { scan, requested, ack } = input;
	// The answer started again at the position, so its scan can end before the one asked for.
	if (options.reach && ack !== input.since) options.reach.at = ack;
	if (typeof scan !== "string" || scan.length > 512 || !cursorAdvances(requested ?? ack, scan))
		return;
	const key = scopedPullScanKey(db, options, ack, admission);
	if (!key) return;
	scopedPullScanPositions.set(key, scan);
	if (options.reach) options.reach.at = scan;
	if (scopedPullScanPositions.size <= MAX_SCOPED_PULL_SCAN_POSITIONS) return;
	const oldest = scopedPullScanPositions.keys().next().value;
	if (oldest !== undefined) scopedPullScanPositions.delete(oldest);
}

function scopedIncrementalPullTarget(
	db: Database,
	options: ScopedPeerPullOptions,
	since: string | null,
	admission?: LegacySourceAdmission,
) {
	const { baseUrl, scope, limit } = options;
	const scanKey = scopedPullScanKey(db, options, since, admission);
	const scanSince = scanKey === null ? undefined : scopedPullScanPositions.get(scanKey);
	const query = new URLSearchParams({
		scope_id: scope.scope_id,
		since: since ?? "",
		limit: String(limit),
		generation: String(scope.sync_reset.generation),
		snapshot_id: scope.sync_reset.snapshot_id,
	});
	if (scope.sync_reset.baseline_cursor)
		query.set("baseline_cursor", scope.sync_reset.baseline_cursor);
	if (scanSince) query.set("scan_since", scanSince);
	setLegacySourceGenerationQuery(query, admission);
	return { url: `${baseUrl}/v1/ops?${query}`, scanSince };
}

function saveScopedIncrementalProgress(
	db: Database,
	options: ScopedPeerPullOptions,
	lastApplied: string | null,
	payload: { next_cursor: string | null; scan_cursor?: unknown },
	scanSince?: string,
) {
	const ack = writeScopedIncrementalCursor(db, options, lastApplied, payload.next_cursor);
	rememberScopedPullScan(db, options, {
		since: lastApplied,
		ack,
		scan: payload.scan_cursor,
		requested: scanSince,
	});
}

function writeScopedIncrementalCursor(
	db: Database,
	options: ScopedPeerPullOptions,
	lastApplied: string | null,
	next: string | null,
) {
	const candidate = asOptionalCursor(next);
	if (!cursorAdvances(lastApplied, candidate)) return lastApplied;
	saveInboundScopeCursor(db, options, candidate);
	return candidate;
}

function resetScopedPullProgress(db: Database, options: ScopedPeerPullOptions): void {
	// Dropping completion first prevents an interrupted reset from skipping recovery.
	options.invalidateCompletedBoundary?.();
	clearReplicationCursorLastApplied(
		db,
		options.peerDeviceId,
		options.scope.scope_id,
		options.pairingInstanceId,
	);
}

function scopedNullBaselineIsCurrent(options: {
	marker: boolean;
	completed?: boolean;
	baseline: string | null;
}): boolean {
	return (options.completed ?? options.marker) && options.baseline == null;
}

/** A scope whose transfer waited for a verified refresh. No cursor or baseline changed. */
function pausedScopeResult(
	scope: Pick<ScopedPeerPullOptions["scope"], "scope_id" | "label">,
): SyncScopeResult {
	return {
		scope_id: scope.scope_id,
		label: scope.label,
		ok: false,
		failureCategory: "other",
		opsIn: 0,
		opsOut: 0,
		error: TRANSFER_PAUSED_ERROR,
		bootstrapped: false,
		paused: true,
	};
}

/** The result of a scoped exchange that threw. A pause changes nothing. */
function scopeExchangeFailure(
	scope: ScopedPeerPullOptions["scope"],
	err: unknown,
	context: { stage: string; bootstrapped: boolean },
): SyncScopeResult {
	if (err instanceof TransferPausedError) return pausedScopeResult(scope);
	const detail = err instanceof Error ? err.message.trim() || err.constructor.name : "unknown";
	const error = `${context.stage}: ${detail}`;
	return {
		scope_id: scope.scope_id,
		label: scope.label,
		ok: false,
		failureCategory: scopeFailureCategory(error),
		opsIn: 0,
		opsOut: 0,
		...scopeError(error, entryTooLargeOf(err)),
		bootstrapped: context.bootstrapped,
	};
}

function scopedBootstrapOptions(options: ScopedPeerPullOptions) {
	return {
		requestExecutor: options.requestExecutor,
		keysDir: options.keysDir,
		dbPath: options.dbPath,
		recipientId: options.peerDeviceId,
		pageSize: options.snapshotPageSize ?? BOOTSTRAP_PAGE_SIZE,
		bootstrapGrantId: options.bootstrapGrantId,
		timeoutS: BOOTSTRAP_REQUEST_TIMEOUT_S,
		sourceDeviceId: options.sourceDeviceId,
	};
}

/**
 * Sync a single Sharing-domain scope with a peer. Caller is responsible for
 * having already authenticated against the peer (via legacy default-scope
 * sync) and having an `authorized_scopes` entry from `/v1/status`.
 *
 * Branches on per-scope cursor state:
 * - `bootstrapped=true`: no cursor and no local rows in this scope → fetch
 *   the full snapshot page-by-page via `/v1/snapshot?scope_id=X` and apply
 *   atomically via `applyBootstrapSnapshot`.
 * - `bootstrapped=false`: pull `/v1/ops?scope_id=X&since=<cursor>` and apply
 *   through the normal `applyReplicationOps` path.
 *
 * Outbound ops are NOT pushed per-scope here. The default-scope outbound push
 * that ran in `syncOnce` already streams ops with their per-op `scope_id`
 * metadata intact, and the peer's outbound filter (`outboundScopeAllowed`)
 * applies the same membership gate per row. Re-pushing per scope would be a
 * waste; the receiver's per-scope pull on the next pass picks up anything it
 * missed.
 */
/** Saves the inbound position into the pairing this scope's pull started under, and no other. */
function saveInboundScopeCursor(
	db: Database,
	options: ScopedPeerPullOptions,
	cursor: string | null,
): void {
	setReplicationCursor(
		db,
		options.peerDeviceId,
		{
			lastApplied: cursor,
			pairingInstanceId: options.pairingInstanceId,
			deviceAnswers: options.deviceAnswers,
		},
		options.scope.scope_id,
	);
}

function syncOneScope(db: Database, options: ScopedPeerPullOptions): Promise<SyncScopeResult> {
	const durable = legacySourceTransportScopes(db);
	options = {
		...options,
		deviceAnswers: options.deviceAnswers ?? readDeviceAnswers(db),
		sourceDeviceId: durable?.has(options.scope.scope_id)
			? options.peerDeviceId
			: options.sourceDeviceId,
		legacySourceOpsScopeIds: legacySourceTransportScopes(db, options.legacySourceOpsScopeIds),
		legacySourceSnapshotScopeIds: legacySourceTransportScopes(
			db,
			options.legacySourceSnapshotScopeIds,
		),
	};
	const selected = legacySourceReadScopeIds(options);
	if (selected?.has(options.scope.scope_id)) return syncSelectedScopedRead(db, options, selected);
	return syncRegularScope(db, options);
}

/**
 * Pulls on past changes the peer holds back, so that every deletion in its log arrives. It ends
 * where the log ended at the first answer, or when a pull gets no further, isn't answered or takes
 * too long. Only a peer that says where its log ends is asked again. The first result's mark stays.
 */
async function pullToLogEnd(db: Database, options: ScopedPeerPullOptions) {
	const reach: NonNullable<ScopedPeerPullOptions["reach"]> = {};
	const stopAt = performance.now() + WHOLE_LOG_PULL_MS;
	let result = await syncOneScope(db, { ...options, reach });
	const { end } = reach;
	while (typeof end === "string" && reach.at && reach.at < end) {
		if (performance.now() >= stopAt || isProjectScopeWithdrawn(db, options.scope.scope_id)) break;
		Object.assign(reach, { answered: false, at: null });
		const next = await syncOneScope(db, { ...options, reach });
		if (!reach.answered) break;
		result = { ...result, ...next, opsIn: result.opsIn + next.opsIn };
	}
	return result;
}

/** What a pull of a Space brought, or the result that ends it there. */
type PulledScopeWindow =
	| { result: SyncScopeResult }
	| {
			ops: ReplicationOp[];
			payload: { next_cursor: string | null; scan_cursor?: unknown };
			scanSince: string | undefined;
	  };

/** Stands for a pull that waits: the pass goes on, with nothing new to apply. */
const NOTHING_PULLED = { ops: [], payload: { next_cursor: null }, scanSince: undefined };

function scopedPullStream(options: ScopedPeerPullOptions, position: string | null): PullStream {
	return {
		peerDeviceId: options.peerDeviceId,
		scopeId: options.scope.scope_id,
		pairingInstanceId: options.pairingInstanceId,
		position,
		boundary: options.scope.sync_reset,
	};
}

/**
 * The ops that keep the read position where it is: the ones that just failed, or while the stream
 * waits, the ones that failed when it was last pulled.
 */
function settleHeldPull(
	waits: HeldPullWaits | undefined,
	stream: PullStream,
	{ applied, held }: { applied: AppliedReplicationOps; held: readonly string[] | null | undefined },
): readonly string[] {
	if (held) return held;
	waits?.record(stream, applied);
	return applied.errors;
}

/** Downloads the Space's ops after the read position: /v1/ops?scope_id=X&since=<lastApplied>. */
async function pullScopedWindow(
	db: Database,
	options: ScopedPeerPullOptions,
	lastApplied: string | null,
): Promise<PulledScopeWindow> {
	const { peerDeviceId, scope } = options;
	const failed = (
		failureCategory: SyncFailureCategory,
		error: Pick<SyncScopeResult, "error" | "entryTooLarge">,
	): PulledScopeWindow => ({
		result: {
			scope_id: scope.scope_id,
			label: scope.label,
			ok: false,
			failureCategory,
			opsIn: 0,
			opsOut: 0,
			...error,
			bootstrapped: false,
		},
	});
	const { url, scanSince } = scopedIncrementalPullTarget(db, options, lastApplied);
	const headers = scopedOpsHeaders(options, url);
	const [status, payload] = await pullOps(options.requestExecutor, url, headers);
	options.validateCurrentAuthorization?.();

	if (status === 409 && payload?.reset_required === true) {
		// The peer reset this Space. Clear the stale read position so the next pass takes the
		// Space's snapshot instead of asking from the same invalid boundary forever. That pass
		// merges it when the Space has rows here, so memories that no peer has are kept.
		// A pull that goes on leaves that to the next pass, which asks from the new boundary first.
		if (options.reach?.answered !== false) resetScopedPullProgress(db, options);
		return { result: scopedResetResult(scope, payload) };
	}

	// The peer paused this scope. It is a pause, which changes nothing.
	if (isTransferPausedReply(status, payload)) return { result: pausedScopeResult(scope) };
	if (status !== 200 || payload == null) {
		const detail = errorDetail(payload);
		const suffix = detail ? ` (${status}: ${detail})` : ` (${status})`;
		const error = `peer scoped ops fetch failed${suffix}`;
		return failed(scopeFailureCategory(error), scopeError(error, parseSyncEntryTooLarge(payload)));
	}

	if (!isValidIncrementalOpsResponse(payload))
		return failed("other", { error: "invalid scoped ops response" });

	const ops = extractReplicationOps(payload);
	const error = scopedWindowError(ops, payload.ops.length, peerDeviceId);
	if (error) return failed("other", { error });
	if (options.reach) Object.assign(options.reach, { answered: true, end: payload.log_end });
	return { ops, payload, scanSince };
}

/** Why the Space's snapshot isn't asked for now, or null when it may be. */
function snapshotNotStarted(
	db: Database,
	scope: ScopedPeerPullOptions["scope"],
	access: ReturnType<typeof scopedSnapshotAccess>,
): SyncScopeResult | null {
	const scopeId = scope.scope_id;
	const accessFailure = scopedSnapshotAccessFailure(db, access);
	if (accessFailure) {
		return {
			scope_id: scopeId,
			label: scope.label,
			ok: false,
			failureCategory: scopeResetFailureCategory(accessFailure),
			opsIn: 0,
			opsOut: 0,
			error: `reset_required:${accessFailure}`,
			resetRequired: {
				reset_required: true,
				reason: accessFailure,
				scope_id: scopeId,
				generation: scope.sync_reset.generation,
				snapshot_id: scope.sync_reset.snapshot_id,
				baseline_cursor: scope.sync_reset.baseline_cursor,
				retained_floor_cursor: scope.sync_reset.retained_floor_cursor,
			},
			bootstrapped: false,
		};
	}
	// Applying the snapshot would pause as well, after the download.
	return snapshotArrivalWaits(db, scopeId) ? pausedScopeResult(scope) : null;
}

/** The selected legacy sources stay out, because their copies have a check of their own. */
function deleteCopiesAfterScopedPull(db: Database, options: ScopedPeerPullOptions): number[] {
	return deleteCopiesWithoutAccess(db, {
		localDeviceId: options.deviceId,
		peerDeviceId: options.peerDeviceId,
		keysDir: options.keysDir,
		excludedScopeIds: legacySourceReadScopeIds(options),
	});
}

async function syncRegularScope(
	db: Database,
	options: ScopedPeerPullOptions,
): Promise<SyncScopeResult> {
	const { peerDeviceId, baseUrl, deviceId, scope, scanner } = options;
	const bootstrapOptions = scopedBootstrapOptions(options);
	const scopeId = scope.scope_id;

	const access = scopedSnapshotAccess(options);
	const [lastApplied, lastAcked] = getReplicationCursor(db, peerDeviceId, scopeId);
	const hasNullBaselineBootstrapMarker = lastAcked === SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER;
	const nullBaselineBootstrapStillCurrent = scopedNullBaselineIsCurrent({
		marker: hasNullBaselineBootstrapMarker,
		completed: options.completedNullBaseline,
		baseline: scope.sync_reset.baseline_cursor,
	});
	const localRowsPresent = hasLocalRowsInScope(db, scopeId);
	const shouldMergeRecoverScope =
		lastApplied == null && localRowsPresent && !nullBaselineBootstrapStillCurrent;
	const shouldBootstrapEmptyScope =
		lastApplied == null && !localRowsPresent && !nullBaselineBootstrapStillCurrent;
	if (shouldMergeRecoverScope || shouldBootstrapEmptyScope) {
		const refused = snapshotNotStarted(db, scope, access);
		if (refused) return refused;
	}

	// If this peer/scope has no cursor but the receiver already has rows in the
	// scope, a destructive bootstrap is unsafe and incremental from an empty
	// cursor can be a permanent no-op on peers that only retain snapshot state.
	// Recover additively by merging the advertised scoped snapshot: missing or
	// stale copies of the same snapshot entity are applied, but rows absent from
	// the peer snapshot are preserved.
	if (shouldMergeRecoverScope) {
		try {
			const resetInfo: SyncResetRequired = {
				scope_id: scopeId,
				generation: scope.sync_reset.generation,
				snapshot_id: scope.sync_reset.snapshot_id,
				baseline_cursor: scope.sync_reset.baseline_cursor,
				retained_floor_cursor: scope.sync_reset.retained_floor_cursor,
				reset_required: true,
				reason: "initial_bootstrap" as SyncResetRequired["reason"],
			};
			const mergeResult = await mergeScopeSnapshotPages(db, options, access, resetInfo);
			if (!mergeResult.ok) {
				const error = "scoped merge bootstrap apply failed";
				return {
					scope_id: scopeId,
					label: scope.label,
					ok: false,
					failureCategory: "other",
					opsIn: 0,
					opsOut: 0,
					error,
					bootstrapped: true,
				};
			}
			return {
				scope_id: scopeId,
				label: scope.label,
				ok: true,
				opsIn: mergeResult.applied,
				opsOut: 0,
				bootstrapped: true,
			};
		} catch (err) {
			return scopeExchangeFailure(scope, err, {
				stage: "scoped merge bootstrap failed",
				bootstrapped: true,
			});
		}
	}

	// Bootstrap when this device has never pulled the scope and has no local
	// rows. Populated scopes without a peer cursor are handled by the additive
	// merge-recovery branch above so this destructive bootstrap path stays safe.
	if (shouldBootstrapEmptyScope) {
		try {
			const resetInfo: SyncResetRequired = {
				scope_id: scopeId,
				generation: scope.sync_reset.generation,
				snapshot_id: scope.sync_reset.snapshot_id,
				baseline_cursor: scope.sync_reset.baseline_cursor,
				retained_floor_cursor: scope.sync_reset.retained_floor_cursor,
				reset_required: true,
				reason: "initial_bootstrap" as SyncResetRequired["reason"],
			};
			const { items } = await fetchAllSnapshotPages(baseUrl, resetInfo, deviceId, bootstrapOptions);
			const bootstrapResult = await applyWithCurrentRecords(db, options, (records) => {
				options.validateCurrentAuthorization?.();
				return applyScopeSnapshot(db, access, items, resetInfo, { scanner, ...records });
			});
			if (!bootstrapResult.ok) return firstSnapshotFailure(scope, bootstrapResult.error);
			return {
				scope_id: scopeId,
				label: scope.label,
				ok: true,
				opsIn: bootstrapResult.applied,
				opsOut: 0,
				bootstrapped: true,
			};
		} catch (err) {
			return scopeExchangeFailure(scope, err, {
				stage: "scoped bootstrap failed",
				bootstrapped: true,
			});
		}
	}

	// Incremental: pull what the peer wrote after the read position.
	try {
		const position = scopedPullStream(options, lastApplied);
		const held = options.heldPulls?.failingWhileWaiting(position);
		const pulled = held ? NOTHING_PULLED : await pullScopedWindow(db, options, lastApplied);
		if ("result" in pulled) return pulled.result;
		const { ops, payload, scanSince } = pulled;

		const inbound = regularScopedInboundOptions(options);
		// Applying nothing would record a successful receive.
		const applied = held
			? emptyApplyResult()
			: applyReplicationOps(db, ops, deviceId, scanner, inbound);
		if (applied.rejected > 0) {
			const reason = applied.rejections[0]?.reason ?? "scope_rejected";
			const error = `inbound scope rejected:${reason}`;
			return {
				scope_id: scopeId,
				label: scope.label,
				ok: false,
				failureCategory: "scope",
				opsIn: 0,
				opsOut: 0,
				error,
				bootstrapped: false,
			};
		}

		const failing = settleHeldPull(options.heldPulls, position, { applied, held });
		const deletedCopies = deleteCopiesAfterScopedPull(db, options);
		const vectorWork = mergedReceiveVectorWork(applied.vectorWork, deletedCopies);
		try {
			queueVectorBackfillForIncrementalSync(db, vectorWork);
		} catch (queueErr) {
			const fallback = await bestEffortMaintainVectorsForSyncFallback(db, vectorWork);
			if (fallback.errors.length > 0) {
				const error = `vector catch-up failed: ${queueErr instanceof Error ? queueErr.message : String(queueErr)}; fallback failed: ${fallback.errors.join("; ")}`;
				return {
					scope_id: scopeId,
					label: scope.label,
					ok: false,
					failureCategory: "other",
					receiveFailureCode: applyReceiveFailure(failing),
					opsIn: 0,
					opsOut: 0,
					error,
					bootstrapped: false,
				};
			}
		}

		options.validateCurrentAuthorization?.();
		// Never advance the inbound cursor past a pass that had apply errors: a
		// failed op that was not durably recorded would otherwise be skipped
		// forever (silent data loss). Holding the cursor retries it next pass.
		// Do NOT "fix" a persistent stall by recording throwing ops — that
		// reintroduces the silent data loss this guards against.
		if (failing.length > 0 && !held) {
			process.stderr.write(
				`[codemem] sync: holding inbound cursor for scope ${scopeId} — ${failing.length} op(s) failed to apply and will be retried\n`,
			);
		}
		if (failing.length === 0)
			saveScopedIncrementalProgress(db, options, lastApplied, payload, scanSince);

		if (failing.length > 0) {
			// Cursor was held (apply errors) — inbound replication for this scope
			// is incomplete and stalled on this window. Report failure so a
			// persistent stall surfaces instead of looking like a healthy sync.
			return {
				scope_id: scopeId,
				label: scope.label,
				ok: false,
				failureCategory: "other",
				opsIn: applied.applied,
				receiveFailureCode: "apply_failed",
				opsOut: 0,
				error: `inbound apply incomplete: ${failing.length} op(s) failed; cursor held for retry`,
				bootstrapped: hasNullBaselineBootstrapMarker,
			};
		}
		return pulledScopeResult(scope, payload, applied.applied, hasNullBaselineBootstrapMarker);
	} catch (err) {
		return scopeExchangeFailure(scope, err, {
			stage: "scoped incremental failed",
			bootstrapped: false,
		});
	}
}

function pulledScopeResult(
	scope: ScopedPeerPullOptions["scope"],
	payload: object,
	opsIn: number,
	bootstrapped = false,
): SyncScopeResult {
	return {
		scope_id: scope.scope_id,
		label: scope.label,
		ok: true,
		opsIn,
		opsOut: 0,
		bootstrapped,
		...heldBackMark(payload),
	};
}

/** Why a pulled scoped window can't be applied, or null when it can. */
function scopedWindowError(ops: ReplicationOp[], received: number, peerDeviceId: string) {
	// Extraction drops malformed ops, so saving the position would skip them for good.
	if (ops.length !== received) return "scoped ops response has malformed ops";
	const mismatched = ops.find(
		(op) => op.device_id !== peerDeviceId || op.clock_device_id !== peerDeviceId,
	);
	return mismatched ? `inbound op device mismatch:${mismatched.op_id}` : null;
}

function scopedOpsHeaders(options: ScopedPeerPullOptions, url: string) {
	return {
		...buildDirectPeerAuthHeaders({
			deviceId: options.deviceId,
			recipientId: options.peerDeviceId,
			method: "GET",
			url,
			bodyBytes: Buffer.alloc(0),
			keysDir: options.keysDir,
			dbPath: options.dbPath,
		}),
		...capabilityHeader(),
	};
}

function scopedResetReason(value: unknown): SyncResetRequired["reason"] {
	switch (value) {
		case "generation_mismatch":
		case "boundary_mismatch":
		case "missing_scope":
		case "scope_inactive":
		case "stale_epoch":
		case "unsupported_scope":
			return value;
		default:
			return "stale_cursor";
	}
}

function scopedResetResult(
	scope: ScopedPeerPullOptions["scope"],
	payload: Record<string, unknown>,
): SyncScopeResult {
	const reason = scopedResetReason(payload.reason);
	return {
		scope_id: scope.scope_id,
		label: scope.label,
		ok: false,
		failureCategory: scopeResetFailureCategory(reason),
		opsIn: 0,
		opsOut: 0,
		error: `reset_required:${reason}`,
		resetRequired: {
			reset_required: true,
			reason,
			scope_id: typeof payload.scope_id === "string" ? payload.scope_id : scope.scope_id,
			generation: Number(payload.generation ?? scope.sync_reset.generation),
			snapshot_id: String(payload.snapshot_id ?? scope.sync_reset.snapshot_id),
			baseline_cursor:
				typeof payload.baseline_cursor === "string" ? payload.baseline_cursor.trim() : null,
			retained_floor_cursor:
				typeof payload.retained_floor_cursor === "string"
					? payload.retained_floor_cursor.trim()
					: null,
		},
		bootstrapped: false,
	};
}

function requireOptedScopedOpsAccess(db: Database, options: ScopedPeerPullOptions) {
	options.validateCurrentAuthorization?.();
	if (scopedSnapshotAccessFailure(db, scopedSnapshotAccess(options)))
		throw new TransferPausedError(options.scope.scope_id);
}

function applyOptedScopedOps(
	db: Database,
	options: ScopedPeerPullOptions,
	{
		ops,
		payload,
		lastApplied,
		scanSince,
		window,
	}: {
		ops: ReplicationOp[];
		payload: { next_cursor: string | null; scan_cursor?: unknown };
		lastApplied: string | null;
		scanSince?: string;
		window: { scopeIds: ReadonlySet<string>; admission: LegacySourceAdmission };
	},
): SyncScopeResult {
	const { scope, deviceId } = options;
	const apply = db.transaction(() => {
		requireOptedScopedOpsAccess(db, options);
		const applied = applyReplicationOps(db, ops, deviceId, options.scanner, {
			...scopedInboundOptions(options),
			legacySourceInbound: {
				...window,
				scopeId: scope.scope_id,
				originalOps: ops,
			},
		});
		if (applied.errors.length || applied.rejected) throw new Error("scoped ops apply incomplete");
		queueVectorBackfillForIncrementalSync(db, applied.vectorWork);
		const ack = writeScopedIncrementalCursor(db, options, lastApplied, payload.next_cursor);
		options.completeSelectedPull?.();
		return { applied, ack };
	});
	const { ack, applied } = recordingUnapplied(db, () => apply.immediate());
	rememberScopedPullScan(
		db,
		options,
		{
			since: lastApplied,
			ack,
			scan: payload.scan_cursor,
			requested: scanSince,
		},
		window.admission,
	);
	return pulledScopeResult(scope, payload, applied.applied);
}

async function receiveOptedScopedSnapshot(
	db: Database,
	options: ScopedPeerPullOptions,
	window: { scopeIds: ReadonlySet<string>; admission: LegacySourceAdmission },
): Promise<SyncScopeResult> {
	const { scope, peerDeviceId, deviceId, scanner, baseUrl } = options;
	const scopeId = scope.scope_id;
	// A source-only snapshot cannot replace copies authored by other devices.
	const merge = Boolean(options.sourceDeviceId) || hasLocalRowsInScope(db, scopeId);
	const reset: SyncResetRequired = {
		...scope.sync_reset,
		scope_id: scopeId,
		reset_required: true,
		reason: "initial_bootstrap",
	};
	const checkAccess = () => {
		requireOptedScopedOpsAccess(db, options);
		requireLegacySourceAdmission(db, scopeId, window.admission);
	};
	const bootstrap = scopedBootstrapOptions(options);
	const { items } = await fetchAllSnapshotPages(baseUrl, reset, deviceId, {
		...bootstrap,
		pageSize: options.sourceDeviceId
			? Math.min(options.limit, bootstrap.pageSize)
			: bootstrap.pageSize,
		legacySourceSnapshot: { admission: window.admission },
		beforeRequest: checkAccess,
	});
	const apply = merge ? mergeBootstrapSnapshot : applyBootstrapSnapshot;
	const applied = await applyWithCurrentRecords(db, options, (records) =>
		pausedOnRefusal(
			apply(db, peerDeviceId, items, reset, scanner, {
				...RECEIVE_WINDOW_OPTIONS,
				...records,
				authorCheck: {
					localDeviceId: deviceId,
					sender: {
						deviceId: peerDeviceId,
						fingerprint: options.pinnedFingerprint,
						pairingInstanceId: options.pairingInstanceId,
					},
				},
				legacySourceInbound: {
					...window,
					verifiedSender: { deviceId: peerDeviceId, pinnedFingerprint: options.pinnedFingerprint },
				},
				deviceAnswers: options.deviceAnswers,
				refusal: () => {
					checkAccess();
					return !merge && hasLocalRowsInScope(db, scopeId) ? MEMORIES_APPEARED_ERROR : null;
				},
				onApplied: options.completeSelectedPull,
			}),
			scopeId,
		),
	);
	if (!applied.ok) throw new Error(applied.error ?? "scoped snapshot apply failed");
	return {
		scope_id: scopeId,
		label: scope.label,
		ok: true,
		opsIn: applied.applied,
		opsOut: 0,
		bootstrapped: true,
	};
}

async function syncSelectedScopedRead(
	db: Database,
	options: ScopedPeerPullOptions,
	scopeIds: ReadonlySet<string>,
): Promise<SyncScopeResult> {
	const { scope, peerDeviceId } = options;
	const scopeId = scope.scope_id;
	try {
		requireOptedScopedOpsAccess(db, options);
		const admission = captureLegacySourceAdmission(db, scopeId);
		if (!admission) return pausedScopeResult(scope);
		const window = { scopeIds, admission };
		const [lastApplied, lastAcked] = getReplicationCursor(db, peerDeviceId, scopeId);
		if (
			lastApplied === null &&
			!scopedNullBaselineIsCurrent({
				marker: lastAcked === SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
				completed: options.completedNullBaseline,
				baseline: scope.sync_reset.baseline_cursor,
			})
		) {
			if (!options.legacySourceSnapshotScopeIds?.has(scopeId)) return pausedScopeResult(scope);
			return await receiveOptedScopedSnapshot(db, options, window);
		}
		if (!options.legacySourceOpsScopeIds?.has(scopeId)) return pausedScopeResult(scope);
		return await pullOptedScopedOpsPage(db, options, window, lastApplied);
	} catch (err) {
		return scopeExchangeFailure(scope, err, {
			stage: "scoped incremental failed",
			bootstrapped: false,
		});
	}
}

async function pullOptedScopedOpsPage(
	db: Database,
	options: ScopedPeerPullOptions,
	window: { scopeIds: ReadonlySet<string>; admission: LegacySourceAdmission },
	lastApplied: string | null,
): Promise<SyncScopeResult> {
	const { scope, peerDeviceId } = options;
	const scopeId = scope.scope_id;
	const { admission } = window;
	const { url, scanSince } = scopedIncrementalPullTarget(db, options, lastApplied, admission);
	const [status, payload] = await pullOps(
		options.requestExecutor,
		url,
		scopedOpsHeaders(options, url),
	);
	if (isTransferPausedReply(status, payload) || !legacySourceResponseMatches(admission, payload))
		return pausedScopeResult(scope);
	if (payload?.scope_id !== scopeId) return pausedScopeResult(scope);
	const tooLarge = status === 409 ? parseSyncEntryTooLarge(payload) : null;
	if (tooLarge?.kind === "op") {
		db.transaction(() => {
			requireOptedScopedOpsAccess(db, options);
			requireLegacySourceAdmission(db, scopeId, admission);
		})();
		throw new SyncEntryTooLargeReply(tooLarge, "peer scoped ops fetch failed");
	}
	if (status === 409 && payload.reset_required === true) {
		db.transaction(() => {
			requireOptedScopedOpsAccess(db, options);
			requireLegacySourceAdmission(db, scopeId, admission);
			resetScopedPullProgress(db, options);
		}).immediate();
		return scopedResetResult(scope, payload);
	}
	if (status !== 200 || !isValidIncrementalOpsResponse(payload))
		throw new Error(`invalid scoped ops response (${status})`);
	const ops = extractReplicationOps(payload);
	if (
		ops.length !== payload.ops.length ||
		ops.some(
			(op) =>
				op.scope_id !== scopeId ||
				op.device_id !== peerDeviceId ||
				op.clock_device_id !== peerDeviceId,
		)
	)
		throw new Error("scoped ops response does not match its peer or scope");
	return applyOptedScopedOps(db, options, { ops, payload, lastApplied, scanSince, window });
}

// Internal transport entrypoint. The caller authenticates one selected scope first.
export { syncOneScope as syncScopedPeerPull };

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

/**
 * Before a sync pass: give memories written since the last pass their device-scoped import
 * key and replication op. This reads only new and changed rows, within a time limit, so a
 * sync tick never scans the store; the maintenance worker completes the first full check.
 */
export function syncPassPreflight(db: Database, options: { maxRuntimeMs?: number } = {}): void {
	ensureAdditiveSchemaCompatibility(db);
	// The daemon runs on the Viewer's event loop, so its slice does not wait behind another
	// writer. A skipped slice costs nothing: the next tick or the maintenance worker does it.
	runReplicationBackfillSlice(db, { maxRuntimeMs: options.maxRuntimeMs, waitForWriteLock: false });
}

type PeerResetBoundary = NonNullable<ReturnType<typeof parsePeerResetBoundary>>;

function scopedInboundOptions(options: ScopedPeerPullOptions) {
	const { peerDeviceId, pinnedFingerprint } = options;
	return {
		activityOptions: {
			preserveError: true,
			scopeId: options.scope.scope_id,
			pairingInstanceId: options.pairingInstanceId,
			pinnedFingerprint,
		},
		activityPeerDeviceId: peerDeviceId,
		inboundScopeValidation: { peerDeviceId, pinnedFingerprint },
		admittedPairing: options.pairingInstanceId,
		keysDir: options.keysDir,
	};
}

function regularScopedInboundOptions(options: ScopedPeerPullOptions) {
	const scopeIds = legacySourceReadScopeIds(options);
	return {
		...scopedInboundOptions(options),
		unappliedStream: options.scope.scope_id,
		// Unrelated reads stay on v1, but applying them can touch a selected old copy.
		legacySourceInbound: scopeIds?.size ? { scopeIds, scopeId: options.scope.scope_id } : undefined,
	};
}

interface SyncExchangeContext {
	requestExecutor: RequestJsonExecutor;
	recordAttempt: typeof recordSyncAttempt;
	db: Database;
	peerDeviceId: string;
	deviceId: string;
	pinnedFingerprint: string;
	/** The pairing instance this exchange started under. Progress is saved only into it. */
	pairingInstanceId: string | null;
	/** How many answers about devices there were then. A named Space's progress requires as many. */
	deviceAnswers: DeviceAnswers;
	pendingBootstrapGrantId: string | undefined;
	limit: number;
	keysDir: string | undefined;
	dbPath: string | undefined;
	scanner: SecretScanner | undefined;
	refreshAuthorization: boolean;
	heldPulls?: HeldPullWaits;
	wholeLog?: boolean;
	directPost?: LegacySourceCutoffSelection;
	pushOnly?: boolean;
}

interface SyncCursorState {
	lastApplied: string | null;
	lastAcked: string | null;
}

interface NegotiatedPeerExchange {
	baseUrl: string;
	statusPayload: Record<string, unknown>;
	resetBoundary: PeerResetBoundary;
}

class PeerProtocolMismatchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PeerProtocolMismatchError";
	}
}

class PeerNegotiationError extends Error {
	readonly protocolMismatch: boolean;

	constructor(message: string, options: { protocolMismatch: boolean }) {
		super(message);
		this.name = "PeerNegotiationError";
		this.protocolMismatch = options.protocolMismatch;
	}
}

/** What a status request needs to know. */
export interface PeerStatusRequest {
	requestExecutor: RequestJsonExecutor;
	db: Database;
	peerDeviceId: string;
	deviceId: string;
	pinnedFingerprint: string;
	pendingBootstrapGrantId: string | undefined;
	keysDir: string | undefined;
	dbPath: string | undefined;
	refreshAuthorization?: boolean;
}

/** Asks one address for its status, checks that the pinned peer answered, and keeps its version. */
export async function readPeerStatus(
	context: PeerStatusRequest,
	baseUrl: string,
	limits: { signal?: AbortSignal; timeoutS?: number } = {},
): Promise<Record<string, unknown>> {
	const statusUrl = `${baseUrl}/v1/status`;
	const statusHeaders = {
		...buildDirectPeerAuthHeaders({
			deviceId: context.deviceId,
			recipientId: context.peerDeviceId,
			method: "GET",
			url: statusUrl,
			bodyBytes: Buffer.alloc(0),
			keysDir: context.keysDir,
			dbPath: context.dbPath,
			bootstrapGrantId: context.pendingBootstrapGrantId,
		}),
		...capabilityHeader(),
		...(context.refreshAuthorization ? { [SYNC_AUTHORIZATION_REFRESH_HEADER]: "1" } : {}),
	};
	const [statusCode, statusPayload] = await context.requestExecutor("GET", statusUrl, {
		operation: "status",
		headers: statusHeaders,
		...limits,
	});
	if (statusCode !== 200 || !statusPayload) {
		const detail = errorDetail(statusPayload);
		const suffix = detail ? ` (${statusCode}: ${detail})` : ` (${statusCode})`;
		throw new Error(`peer status failed${suffix}`);
	}
	if (statusPayload.fingerprint !== context.pinnedFingerprint) {
		throw new Error("peer fingerprint mismatch");
	}
	persistPeerRuntimeVersion(context.db, context.peerDeviceId, statusPayload);
	return statusPayload;
}

/** The bootstrap grant has done its work once the peer answered a status. */
export function consumeBootstrapGrant(db: Database, peerDeviceId: string, grantId: string): void {
	db.prepare(`UPDATE sync_peers SET pending_bootstrap_grant_id = NULL
		WHERE peer_device_id = ? AND pending_bootstrap_grant_id = ?`).run(peerDeviceId, grantId);
}

async function negotiatePeerExchange(
	context: SyncExchangeContext,
	baseUrl: string,
): Promise<NegotiatedPeerExchange> {
	const statusPayload = await readPeerStatus(context, baseUrl);
	try {
		const mismatch = syncProtocolMismatch(statusPayload);
		if (mismatch) throw new PeerProtocolMismatchError(mismatch);
		const resetBoundary = parsePeerResetBoundary(statusPayload);
		if (!resetBoundary) throw new Error("peer status missing sync_reset boundary");
		if (!context.pushOnly) await prepareReceiveAfterStatus(context);
		return { baseUrl, statusPayload, resetBoundary };
	} catch (error) {
		const message =
			error instanceof Error ? error.message.trim() || error.constructor.name : "unknown";
		throw new PeerNegotiationError(message, {
			protocolMismatch: error instanceof PeerProtocolMismatchError,
		});
	}
}

async function prepareReceiveAfterStatus(context: SyncExchangeContext) {
	await cleanUpReceivedCopies(context.db, {
		localDeviceId: context.deviceId,
		peerDeviceId: context.peerDeviceId,
		keysDir: context.keysDir,
	});
	if (context.pendingBootstrapGrantId) {
		consumeBootstrapGrant(context.db, context.peerDeviceId, context.pendingBootstrapGrantId);
	}
}

function sharedMemoryCount(db: Database): number {
	return Number(
		(
			db.prepare("SELECT count(*) as n FROM memory_items WHERE import_key IS NOT NULL").get() as {
				n: number;
			}
		)?.n ?? 0,
	);
}

function directSnapshotAccess(context: SyncExchangeContext, scopeId: string): ScopedSnapshotAccess {
	return {
		scopeId,
		peerDeviceId: context.peerDeviceId,
		localDeviceId: context.deviceId,
		pinnedFingerprint: context.pinnedFingerprint,
		pairingInstanceId: context.pairingInstanceId,
		deviceAnswers: context.deviceAnswers,
		legacySourceScopeIds: legacySourceTransportScopes(context.db),
	};
}

/**
 * The boundary in a peer's status can name a Space. Its snapshot is then a first snapshot of that
 * Space, with the same checks inside the write.
 */
function directSnapshotApplication(
	context: SyncExchangeContext,
	reset: SyncResetRequired,
): BootstrapApplicationOptions {
	if (reset.scope_id)
		return firstSnapshotApplication(context.db, directSnapshotAccess(context, reset.scope_id));
	// An unscoped snapshot writes no content but still sets this peer's cursor and the
	// default boundary, so it needs the pairing that was admitted. A first bootstrap has no proof.
	return {
		...RECEIVE_WINDOW_OPTIONS,
		authorCheck: {
			localDeviceId: context.deviceId,
			sender: {
				deviceId: context.peerDeviceId,
				fingerprint: context.pinnedFingerprint,
				pairingInstanceId: context.pairingInstanceId,
			},
		},
		refusal: () => pairingChangedSince(context),
	};
}

function pairingChangedSince(context: SyncExchangeContext): "missing_scope" | null {
	return peerPairingChanged(context.db, context) ? "missing_scope" : null;
}

/** A scoped snapshot the peer named waits on this device. Nothing changes. */
function pausedDirectSnapshot(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	scopeId: string,
): SyncResult {
	// The snapshot's scope is paused, which counts as it does among other scopes.
	const perScopeResults = [pausedScopeResult({ scope_id: scopeId, label: scopeId })];
	const { ok, error, failureCategory } = aggregateScopeResults(perScopeResults);
	context.recordAttempt(context.db, context.peerDeviceId, {
		ok,
		error,
		failureCategory,
		opsIn: 0,
		opsOut: 0,
	});
	return {
		ok,
		address: peer.baseUrl,
		error,
		failureCategory,
		opsIn: 0,
		opsOut: 0,
		addressErrors: [],
		perScopeResults,
	};
}

function directSnapshotFetchOptions(context: SyncExchangeContext) {
	return {
		requestExecutor: context.requestExecutor,
		keysDir: context.keysDir,
		dbPath: context.dbPath,
		recipientId: context.peerDeviceId,
		timeoutS: BOOTSTRAP_REQUEST_TIMEOUT_S,
	};
}

function snapshotAccessDenied(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	reset: SyncResetRequired,
): SyncResult | null {
	if (!reset.scope_id) return null;
	const failure = scopedSnapshotAccessFailure(
		context.db,
		directSnapshotAccess(context, reset.scope_id),
	);
	if (!failure) return null;
	const result = scopedSnapshotAccessDeniedResult(peer.baseUrl, reset, failure);
	context.recordAttempt(context.db, context.peerDeviceId, {
		ok: false,
		error: `reset_required:${failure}`,
		failureCategory: result.failureCategory,
	});
	return result;
}

type SnapshotItems = Awaited<ReturnType<typeof fetchAllSnapshotPages>>["items"];

/** Applies a snapshot the peer named directly. A paused refusal is the pause. */
function applyDirectSnapshot(
	context: SyncExchangeContext,
	reset: SyncResetRequired,
	items: SnapshotItems,
	records: RecordsRead = {},
) {
	return pausedOnRefusal(
		applyBootstrapSnapshot(context.db, context.peerDeviceId, items, reset, context.scanner, {
			...directSnapshotApplication(context, reset),
			...records,
		}),
		reset.scope_id ?? "",
	);
}

/** After a failed Space, promoting the address that answered doesn't wait for a locked store. */
function notePeerAnswered(
	context: SyncExchangeContext,
	baseUrl: string,
	results: SyncScopeResult[],
): void {
	const note = () => {
		recordPeerSuccess(context.db, context.peerDeviceId, baseUrl);
	};
	if (results.every((result) => result.ok)) note();
	else writeWithoutWaiting(context.db, note);
}

async function finishInitialBootstrap(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	bootstrap: BootstrapResult,
): Promise<SyncResult> {
	if (!bootstrap.ok) throw new Error("initial bootstrap apply failed");
	const scoped = await runScopedSync(context.db, context.requestExecutor, {
		peerDeviceId: context.peerDeviceId,
		baseUrl: peer.baseUrl,
		deviceId: context.deviceId,
		statusPayload: peer.statusPayload,
		keysDir: context.keysDir,
		dbPath: context.dbPath,
		scanner: context.scanner,
		limit: context.limit,
		pinnedFingerprint: context.pinnedFingerprint,
		pairingInstanceId: context.pairingInstanceId,
	});
	const { ok, error, failureCategory } = aggregateScopeResults(scoped.results);
	notePeerAnswered(context, peer.baseUrl, scoped.results);
	context.recordAttempt(context.db, context.peerDeviceId, {
		ok,
		opsIn: bootstrap.applied + scoped.totalOpsIn,
		opsOut: 0,
		error,
		failureCategory,
	});
	return {
		ok,
		firstContact: true,
		address: peer.baseUrl,
		error,
		failureCategory,
		opsIn: bootstrap.applied + scoped.totalOpsIn,
		opsOut: 0,
		addressErrors: [],
		receiveFailureCode: aggregateReceiveFailure(scoped.results),
		perScopeResults: scoped.results.length > 0 ? scoped.results : undefined,
	};
}

async function performInitialBootstrap(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
): Promise<SyncResult> {
	const resetInfo = {
		scope_id: peer.resetBoundary.scope_id,
		generation: peer.resetBoundary.generation,
		snapshot_id: peer.resetBoundary.snapshot_id,
		baseline_cursor: peer.resetBoundary.baseline_cursor ?? null,
		retained_floor_cursor: peer.resetBoundary.retained_floor_cursor ?? null,
		reset_required: true as const,
		reason: "initial_bootstrap" as const,
	};
	const accessDenied = snapshotAccessDenied(context, peer, resetInfo);
	if (accessDenied) return accessDenied;
	const { items } = await fetchAllSnapshotPages(peer.baseUrl, resetInfo, context.deviceId, {
		...directSnapshotFetchOptions(context),
		pageSize: BOOTSTRAP_PAGE_SIZE,
	});
	const outcome = await applyWithCurrentRecords(context.db, context, (records) => {
		const appeared = sharedMemoryCount(context.db);
		if (appeared > 0) return { appeared };
		const applied = applyDirectSnapshot(context, resetInfo, items, records);
		// Another process wrote to the Space after that count and before the write took the lock.
		if (applied.error === MEMORIES_APPEARED_ERROR)
			return { appeared: sharedMemoryCount(context.db) };
		return applied;
	});
	if ("appeared" in outcome) {
		context.recordAttempt(context.db, context.peerDeviceId, {
			ok: false,
			error: MEMORIES_APPEARED_ERROR,
			failureCategory: "other",
		});
		return {
			ok: false,
			address: peer.baseUrl,
			error: `needs attention: ${outcome.appeared} shared memory change(s) appeared during initial bootstrap fetch`,
			failureCategory: "other",
			opsIn: 0,
			opsOut: 0,
			addressErrors: [],
		};
	}
	return finishInitialBootstrap(context, peer, outcome);
}

async function tryInitialBootstrap(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	cursors: SyncCursorState,
): Promise<SyncResult | null> {
	if (cursors.lastApplied !== null || cursors.lastAcked !== null) return null;
	if (sharedMemoryCount(context.db) !== 0) return null;
	try {
		return await performInitialBootstrap(context, peer);
	} catch (error) {
		if (error instanceof TransferPausedError)
			return pausedDirectSnapshot(context, peer, error.scopeId);
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`initial bootstrap failed: ${detail}`);
	}
}

function resetRequiredFromPayload(payload: Record<string, unknown>): SyncResetRequired {
	const reason =
		payload.reason === "generation_mismatch" ||
		payload.reason === "boundary_mismatch" ||
		payload.reason === "missing_scope" ||
		payload.reason === "unsupported_scope"
			? payload.reason
			: "stale_cursor";
	return {
		reset_required: true,
		reason,
		scope_id: asOptionalCursor(payload.scope_id),
		generation: Number(payload.generation ?? 1),
		snapshot_id: String(payload.snapshot_id ?? ""),
		baseline_cursor: asOptionalCursor(payload.baseline_cursor),
		retained_floor_cursor: asOptionalCursor(payload.retained_floor_cursor),
	};
}

/**
 * The reset that answers a pull of the default stream. No release names a Space there. Taking that
 * Space's snapshot would replace its rows, and some may exist only on this device, so the answer
 * is invalid and nothing is downloaded or changed.
 */
function defaultResetFromPayload(payload: Record<string, unknown>): SyncResetRequired {
	const reset = resetRequiredFromPayload(payload);
	if (reset.scope_id)
		throw new Error("invalid reset response: a reset of the default stream names a Space");
	return reset;
}

function resetBlockedResult(
	baseUrl: string,
	count: number,
	resetRequired: SyncResetRequired,
	when: "before" | "during",
): SyncResult {
	const timing = when === "during" ? " appeared during bootstrap fetch" : " block automatic reset";
	return {
		ok: false,
		address: baseUrl,
		error: `needs attention: ${count} unsynced shared memory change(s)${timing}`,
		failureCategory: "other",
		opsIn: 0,
		opsOut: 0,
		addressErrors: [],
		resetRequired,
	};
}

function failedResetBootstrap(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	resetRequired: SyncResetRequired,
	error: unknown,
): SyncResult {
	const detail = error instanceof Error ? error.message : String(error);
	context.recordAttempt(context.db, context.peerDeviceId, {
		ok: false,
		error: `bootstrap_failed:${detail}`,
		failureCategory: "other",
	});
	return {
		ok: false,
		address: peer.baseUrl,
		error: `bootstrap failed: ${detail}`,
		failureCategory: "other",
		opsIn: 0,
		opsOut: 0,
		addressErrors: [],
		resetRequired,
	};
}

/** Recovers from a reset of the default stream, which names no Space. */
async function performResetBootstrap(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	resetRequired: SyncResetRequired,
): Promise<SyncResult> {
	const dirtyLocal = hasUnsyncedSharedMemoryChanges(context.db);
	if (dirtyLocal.dirty) {
		context.recordAttempt(context.db, context.peerDeviceId, {
			ok: false,
			error: `needs_attention:local_unsynced_shared_memory:${dirtyLocal.count}`,
			failureCategory: "other",
		});
		return resetBlockedResult(peer.baseUrl, dirtyLocal.count, resetRequired, "before");
	}
	try {
		const { items } = await fetchAllSnapshotPages(
			peer.baseUrl,
			resetRequired,
			context.deviceId,
			directSnapshotFetchOptions(context),
		);
		const local = hasUnsyncedSharedMemoryChanges(context.db);
		if (local.dirty) {
			context.recordAttempt(context.db, context.peerDeviceId, {
				ok: false,
				error: `needs_attention:local_unsynced_shared_memory:${local.count}`,
				failureCategory: "other",
			});
			return resetBlockedResult(peer.baseUrl, local.count, resetRequired, "during");
		}
		const outcome = applyDirectSnapshot(context, resetRequired, items);
		if (!outcome.ok) throw new Error("bootstrap apply failed");
		recordPeerSuccess(context.db, context.peerDeviceId, peer.baseUrl);
		context.recordAttempt(context.db, context.peerDeviceId, {
			ok: true,
			opsIn: outcome.applied,
			opsOut: 0,
		});
		return {
			ok: true,
			address: peer.baseUrl,
			opsIn: outcome.applied,
			opsOut: 0,
			addressErrors: [],
		};
	} catch (error) {
		if (error instanceof TransferPausedError)
			return pausedDirectSnapshot(context, peer, error.scopeId);
		return failedResetBootstrap(context, peer, resetRequired, error);
	}
}

interface PulledDefaultOps {
	kind: "ops";
	payload: Record<string, unknown>;
	ops: ReplicationOp[];
	/** The ops that failed when the stream was last pulled, while it waits. */
	held?: readonly string[];
}

function defaultPullStream(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	position: string | null,
): PullStream {
	const { peerDeviceId, pairingInstanceId } = context;
	return { peerDeviceId, scopeId: null, pairingInstanceId, position, boundary: peer.resetBoundary };
}

interface PulledResetResult {
	kind: "result";
	result: SyncResult;
}

async function pullDefaultScope(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	lastApplied: string | null,
): Promise<PulledDefaultOps | PulledResetResult> {
	const queryParams = new URLSearchParams({
		since: lastApplied ?? "",
		limit: String(context.limit),
		generation: String(peer.resetBoundary.generation),
		snapshot_id: peer.resetBoundary.snapshot_id,
	});
	if (peer.resetBoundary.baseline_cursor) {
		queryParams.set("baseline_cursor", peer.resetBoundary.baseline_cursor);
	}
	const getUrl = `${peer.baseUrl}/v1/ops?${queryParams.toString()}`;
	const getHeaders = {
		...buildDirectPeerAuthHeaders({
			deviceId: context.deviceId,
			recipientId: context.peerDeviceId,
			method: "GET",
			url: getUrl,
			bodyBytes: Buffer.alloc(0),
			keysDir: context.keysDir,
			dbPath: context.dbPath,
		}),
		...capabilityHeader(),
	};
	const [status, payload] = await pullOps(context.requestExecutor, getUrl, getHeaders);
	if (status === 409 && payload?.reset_required === true) {
		return {
			kind: "result",
			result: await performResetBootstrap(context, peer, defaultResetFromPayload(payload)),
		};
	}
	if (status !== 200 || payload == null) {
		const detail = errorDetail(payload);
		const suffix = detail ? ` (${status}: ${detail})` : ` (${status})`;
		throw new Error(`peer ops fetch failed${suffix}`);
	}
	if (!isValidIncrementalOpsResponse(payload)) throw new Error("invalid ops response");
	const ops = extractReplicationOps(payload);
	// Extraction drops malformed ops, so saving the position would skip them for good.
	if (ops.length !== payload.ops.length) throw new Error("ops response has malformed ops");
	const mismatchedOp = ops.find(
		(op) => op.device_id !== context.peerDeviceId || op.clock_device_id !== context.peerDeviceId,
	);
	if (mismatchedOp) throw new Error(`inbound op device mismatch:${mismatchedOp.op_id}`);
	return { kind: "ops", payload, ops };
}

type AppliedReplicationOps = Pick<ReturnType<typeof applyReplicationOps>, "applied" | "errors">;

function applyMixedWindow(context: SyncExchangeContext, ops: ReplicationOp[]) {
	const admitted = {
		peerDeviceId: context.peerDeviceId,
		pinnedFingerprint: context.pinnedFingerprint,
	};
	try {
		return applyReplicationOps(context.db, ops, context.deviceId, context.scanner, {
			...RECEIVE_WINDOW_OPTIONS,
			activityPeerDeviceId: context.peerDeviceId,
			inboundScopeValidation: admitted,
			admittedPairing: context.pairingInstanceId,
			keysDir: context.keysDir,
			legacySourceInbound: {
				scopeIds: context.directPost?.scopeIds ?? new Set(),
				preserveScopeRejection: true,
			},
		});
	} catch (error) {
		if (
			!(error instanceof TransferPausedError) ||
			!legacySourceTransportScopes(context.db)?.has(error.scopeId)
		)
			throw error;
		// The apply transaction rolled back the entire window. Push and scoped receives can proceed.
		return null;
	}
}

async function applyPulledDefaultOps(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	pulled: PulledDefaultOps,
	lastApplied: string | null,
): Promise<{ applied: AppliedReplicationOps; lastApplied: string | null }> {
	// Applying nothing would record a successful receive.
	const applied = pulled.held ? emptyApplyResult() : applyMixedWindow(context, pulled.ops);
	if (!applied) return { applied: { applied: 0, errors: [] }, lastApplied };
	if (applied.rejected > 0) {
		const firstReason = applied.rejections[0]?.reason ?? "scope_rejected";
		throw new Error(`inbound scope rejected:${firstReason}`);
	}
	const failing = settleHeldPull(context.heldPulls, defaultPullStream(context, peer, lastApplied), {
		applied,
		held: pulled.held,
	});
	const deletedCopies = deleteCopiesWithoutAccess(context.db, {
		localDeviceId: context.deviceId,
		peerDeviceId: context.peerDeviceId,
		keysDir: context.keysDir,
	});
	const vectorWork = {
		upsertMemoryIds: applied.vectorWork.upsertMemoryIds,
		deleteMemoryIds: [...applied.vectorWork.deleteMemoryIds, ...deletedCopies],
	};
	try {
		queueVectorBackfillForIncrementalSync(context.db, vectorWork);
	} catch (queueError) {
		const fallback = await bestEffortMaintainVectorsForSyncFallback(context.db, vectorWork);
		if (fallback.errors.length > 0) {
			const details = fallback.errors.join("; ");
			throw new Error(
				`vector catch-up queue failed: ${queueError instanceof Error ? queueError.message : String(queueError)}; fallback failed: ${details}`,
			);
		}
	}
	const inboundCursor = asOptionalCursor(pulled.payload.next_cursor);
	if (failing.length > 0) {
		if (!pulled.held)
			process.stderr.write(
				`[codemem] sync: holding inbound cursor for peer ${context.peerDeviceId} — ${failing.length} op(s) failed to apply and will be retried\n`,
			);
		return { applied: { applied: applied.applied, errors: [...failing] }, lastApplied };
	}
	if (!cursorAdvances(lastApplied, inboundCursor)) return { applied, lastApplied };
	setReplicationCursor(context.db, context.peerDeviceId, {
		lastApplied: inboundCursor,
		pairingInstanceId: context.pairingInstanceId,
	});
	return { applied, lastApplied: inboundCursor };
}

/**
 * Drop scoped ops the peer already holds, so a path switch does not resend them.
 *
 * The relay channel acknowledges per scope in `sync_channel_progress`, while
 * this legacy push tracks one interleaved cursor. A scope's position is the
 * later of the channel ACK, when its boundary still matches the peer's current
 * one, and the pull cursor the peer reports in status. Ops at or before that
 * position were already applied there. Legacy peers report no scopes, so
 * nothing is dropped for them.
 */
function withoutOpsPeerAlreadyHolds(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	ops: ReplicationOp[],
): ReplicationOp[] {
	const held = new Map<string, string>();
	for (const scope of parseAuthorizedScopes(peer.statusPayload.authorized_scopes)) {
		const progress = getSyncChannelProgress(context.db, context.peerDeviceId, scope.scope_id);
		const acked = hasCompletedSyncChannelBoundary(progress, scope.sync_reset)
			? (progress?.last_acked_cursor ?? null)
			: null;
		const position = [acked, scope.applied_cursor]
			.filter((cursor): cursor is string => cursor !== null)
			.sort()
			.at(-1);
		if (position) held.set(scope.scope_id, position);
	}
	if (held.size === 0) return ops;
	return ops.filter((op) => {
		if (context.directPost && postBatchScope(op, context.directPost)) return true;
		const position = op.scope_id ? held.get(op.scope_id) : undefined;
		return position === undefined || `${op.created_at}|${op.op_id}` > position;
	});
}

function isOldSideMove(op: ReplicationOp): boolean {
	try {
		return parseReassignScopePayload(op).side === "old";
	} catch {
		return false;
	}
}

/** The scope whose content an outbound op carries, or null for cleanup and unscoped ops. */
function carriedScope(op: ReplicationOp): string | null {
	if (op.entity_type !== "memory_item" || op.op_type === ACCESS_CLEANUP_OP_TYPE) return null;
	// The old side of a move tells a peer to drop its copy, so it carries no content.
	if (op.op_type === REASSIGN_SCOPE_OP_TYPE && isOldSideMove(op)) return null;
	const scopeId = op.scope_id?.trim();
	return scopeId && scopeId !== DEFAULT_SYNC_SCOPE_ID ? scopeId : null;
}

/**
 * The managed scope a move retraction removes the peer's copy from, or null.
 * Only this device's access to it is rechecked: the retraction carries no content.
 * A retraction from the legacy default scope keeps its own outbound rule.
 */
function retractedScope(op: ReplicationOp): string | null {
	if (op.entity_type !== "memory_item" || op.op_type !== REASSIGN_SCOPE_OP_TYPE) return null;
	if (!isOldSideMove(op)) return null;
	const scopeId = op.scope_id?.trim();
	return scopeId && scopeId !== DEFAULT_SYNC_SCOPE_ID ? scopeId : null;
}

/**
 * Throws when a batch may no longer be sent. The peer's pin must still exist
 * and pin the same key, and the effective authorization the serving routes
 * use, with retained proofs and deny overlays, must still allow every carried
 * scope for both the peer and this device under its current signing key.
 * This device must also still have access to every managed scope a move
 * retraction in the batch removes copies from.
 * The pass start filtered with raw membership, and a push spans network waits.
 */
function requirePeerStillAuthorized(context: SyncExchangeContext, ops: ReplicationOp[]): void {
	const pin = context.db
		.prepare("SELECT pinned_fingerprint, public_key FROM sync_peers WHERE peer_device_id = ?")
		.get(context.peerDeviceId) as
		| { pinned_fingerprint: string | null; public_key: string | null }
		| undefined;
	const binding = pinnedKeyBinding(pin);
	if (!pin || !binding || pin.pinned_fingerprint !== context.pinnedFingerprint)
		throw new Error("peer access ended during push");
	if (pairingInstanceChanged(context.db, context.peerDeviceId, context.pairingInstanceId))
		throw new Error("peer access ended during push");
	const scopeIds = new Set(ops.map(carriedScope).filter((scopeId) => scopeId !== null));
	const localScopeIds = new Set([
		...scopeIds,
		...ops.map(retractedScope).filter((scopeId) => scopeId !== null),
	]);
	if (localScopeIds.size === 0) return;
	for (const scopeId of scopeIds) {
		const peer = { deviceId: context.peerDeviceId, scopeId, key: binding };
		if (sendingRefusals(spaceDecision(context.db, peer), "push").length > 0)
			throw new Error("peer access ended during push");
	}
	const localPublicKey = context.db
		.prepare("SELECT public_key FROM sync_device WHERE device_id = ?")
		.pluck()
		.get(context.deviceId) as string | null | undefined;
	for (const scopeId of localScopeIds) {
		// An absent key must not match any proof, so it is passed as an empty key.
		const key = { expectedPublicKey: localPublicKey ?? "" };
		const local = { deviceId: context.deviceId, scopeId, key };
		if (sendingRefusals(spaceDecision(context.db, local), "push").length > 0)
			throw new Error("this device's access ended during push");
	}
}

interface PushedDefaultOps {
	outboundOps: ReplicationOp[];
	skippedOutbound: FilterReplicationSkipped | null | undefined;
	opsSkipped: number;
	lastAcked: string | null;
}

/**
 * How far a push that held back paused scopes has scanned past its acknowledged
 * cursor, per store and peer. From `from` through `through`, the peer has
 * acknowledged every op outside `held` and `heldOps`, so a later pass decides
 * only those again in that range and scans on past it. Without it, a held op at the
 * front of a full page would keep later pages, and other Projects' ops, from
 * ever being sent. It lives in memory: after a restart the range is sent once
 * more, and the peer applies it again without effect.
 */
interface HeldPushScan {
	from: string | null;
	through: string;
	held: ReadonlySet<string>;
	/** Ops the peer didn't acknowledge, including refused ones, which its filter may allow later. */
	heldOps?: ReadonlySet<string>;
}
const heldScansByPath = new Map<string, Map<string, HeldPushScan>>();
const heldScansByHandle = new WeakMap<Database, Map<string, HeldPushScan>>();

function heldPushScans(db: Database): Map<string, HeldPushScan> {
	const existing = db.memory ? heldScansByHandle.get(db) : heldScansByPath.get(db.name);
	if (existing) return existing;
	const made = new Map<string, HeldPushScan>();
	if (db.memory) heldScansByHandle.set(db, made);
	else heldScansByPath.set(db.name, made);
	return made;
}

/** The default stream's push. Every op the peer acknowledges is added to `acknowledged`. */
function defaultPushRequest(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	acknowledged: ReplicationOp[],
	onProjectMoveHeld: (op: ReplicationOp) => void,
): PushRequest {
	return {
		postUrl: `${peer.baseUrl}/v1/ops`,
		deviceId: context.deviceId,
		recipientId: context.peerDeviceId,
		requestExecutor: context.requestExecutor,
		onAcknowledged: (ops) => {
			const record = context.db.transaction(() => {
				const confirmed = confirmPushedOps(context, ops, onProjectMoveHeld);
				if (ops.length && !confirmed.length) return confirmed;
				recordSyncTransferReceipts(
					context.db,
					context.peerDeviceId,
					"send",
					confirmed.map((op) => op.op_id),
				);
				recordSyncTransferObservation(context.db, context.peerDeviceId, "send");
				return confirmed;
			});
			acknowledged.push(...(context.directPost ? record.immediate() : record()));
		},
		stillSendable: (ops) => {
			const sendable = withoutWithdrawnScopeOps(context.db, ops);
			requirePeerStillAuthorized(context, sendable);
			return opsStillSendableToPeer(context.db, sendable, context.peerDeviceId, context.deviceId, {
				onProjectMoveHeld,
				legacySourceCutoff: context.directPost,
				keysDir: context.keysDir,
			});
		},
		selected: context.directPost,
		holdOp: context.directPost ? onProjectMoveHeld : undefined,
		keysDir: context.keysDir,
		dbPath: context.dbPath,
	};
}

function confirmPushedOps(
	context: SyncExchangeContext,
	ops: ReplicationOp[],
	hold: (op: ReplicationOp) => void,
) {
	if (!context.directPost) return ops;
	requirePeerStillAuthorized(context, ops);
	const current = opsStillSendableToPeer(context.db, ops, context.peerDeviceId, context.deviceId, {
		legacySourceCutoff: context.directPost,
		keysDir: context.keysDir,
	});
	const ids = new Set(current.map((op) => op.op_id));
	for (const op of ops) if (!ids.has(op.op_id)) hold(op);
	return ops.filter((op) => ids.has(op.op_id));
}

function postBatchScope(first: ReplicationOp | undefined, selection: LegacySourceCutoffSelection) {
	if (!first) return;
	const scopeId = first.scope_id?.trim();
	if (scopeId && selection.scopeIds.has(scopeId)) return scopeId;
	if (first.op_type === ACCESS_CLEANUP_OP_TYPE) {
		const cleanupScope = parseAccessCleanupPayload(first).cleanup_scope_id;
		if (cleanupScope && selection.scopeIds.has(cleanupScope)) return cleanupScope;
	}
}

function pushBatches(ops: ReplicationOp[], push: PushRequest, first: boolean) {
	if (!ops.length) return first ? [[]] : [];
	if (!push.selected) return chunkOpsBySize(ops, MAX_SYNC_BODY_BYTES);
	const groups: ReplicationOp[][] = [];
	let previousScope: string | undefined;
	for (const op of ops) {
		const scopeId = postBatchScope(op, push.selected);
		const current = groups.at(-1);
		if (current && previousScope === scopeId) current.push(op);
		else groups.push([op]);
		previousScope = scopeId;
	}
	return groups.flatMap((group) => chunkOpsBySize(group, MAX_SYNC_BODY_BYTES));
}

interface PushedDefaultPage {
	window: ReplicationOp[];
	/** The ops in the window that no earlier scan had finished with. */
	decided: string[];
	/** Where the next page starts. */
	cursor: string | null;
	/** How far this page may acknowledge when nothing in it is held. */
	end: string | null;
	full: boolean;
	skipped: FilterReplicationSkipped | null | undefined;
}

/** Loads one page of local ops after `from` and pushes it, adding each paused scope to `held`. */
async function pushDefaultPage(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	push: PushRequest,
	page: {
		from: string | null;
		scanned: HeldPushScan | undefined;
		held: Set<string>;
		onProjectMoveHeld: (op: ReplicationOp) => void;
		first: boolean;
	},
): Promise<PushedDefaultPage> {
	const [window, cursor] = loadLocalOpsSince(
		context.db,
		page.from,
		context.deviceId,
		context.limit,
	);
	const [allowedOps, filteredCursor, skipped] = filterReplicationOpsForSyncWithStatus(
		context.db,
		window,
		context.peerDeviceId,
		{
			localDeviceId: context.deviceId,
			keysDir: context.keysDir,
			onProjectMoveHeld: page.onProjectMoveHeld,
			legacySourceCutoff: context.directPost,
			supportsReassignScope: supportsSyncFeature(
				peer.statusPayload.sync_features,
				"reassign_scope",
			),
		},
	);
	const undecided = (op: ReplicationOp) => shouldAttemptScannedOp(op, page.scanned, push.selected);
	// Ops the peer acknowledged on an earlier pass are not sent again.
	const attempted = withoutOpsPeerAlreadyHolds(context, peer, allowedOps).filter(undecided);
	// An idle sender still verifies the signed POST path without claiming any transfer.
	await pushHoldingPausedScopes(push, pushBatches(attempted, push, page.first), page.held);
	return {
		window,
		decided: window.filter(undecided).map((op) => op.op_id),
		cursor,
		end: filteredCursor ?? cursor,
		full: window.length >= context.limit,
		skipped,
	};
}

function withoutAcknowledged(opIds: string[], acknowledged: ReplicationOp[]): Set<string> {
	const rest = new Set(opIds);
	for (const op of acknowledged) rest.delete(op.op_id);
	return rest;
}

function shouldAttemptScannedOp(
	op: ReplicationOp,
	scanned?: HeldPushScan,
	selected?: LegacySourceCutoffSelection,
) {
	return (
		!scanned ||
		`${op.created_at}|${op.op_id}` > scanned.through ||
		opInHeldScope(op, scanned.held) ||
		scanned.heldOps?.has(op.op_id) ||
		// Selected rows are not acknowledged by a scan from an older source generation.
		Boolean(selected && postBatchScope(op, selected))
	);
}

function laterCursor(current: string | null, next: string | null): string | null {
	if (!current) return next;
	if (!next) return current;
	return next > current ? next : current;
}

/** A full page goes on to the next while an op is held, or while an earlier scan covers it. */
function scanContinues(
	page: PushedDefaultPage,
	hasHeld: boolean,
	scanned: HeldPushScan | undefined,
): boolean {
	if (!page.full || !page.cursor) return false;
	return hasHeld || (scanned !== undefined && page.cursor < scanned.through);
}

function rememberHeldScan(
	scans: Map<string, HeldPushScan>,
	peerDeviceId: string,
	scan: Omit<HeldPushScan, "through"> & { through: string | null },
): void {
	if ((scan.held.size || scan.heldOps?.size) && scan.through)
		scans.set(peerDeviceId, { ...scan, through: scan.through });
	else scans.delete(peerDeviceId);
}

/**
 * Pushes this device's default stream after `lastAcked`. When a paused scope's
 * ops are held, it scans on past them so other scopes' ops still go out, and
 * acknowledges only up to the op before the first held one.
 */
async function pushDefaultScope(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	lastAcked: string | null,
): Promise<PushedDefaultOps> {
	const scans = heldPushScans(context.db);
	const scanKey = context.directPost ? `post:${context.peerDeviceId}` : context.peerDeviceId;
	const previous = scans.get(scanKey);
	const scanned = previous?.from === lastAcked ? previous : undefined;
	// Only what the peer acknowledged counts as sent. Held ops wait for a later pass.
	const outboundOps: ReplicationOp[] = [];
	const heldMoves = new Map<string, string>();
	const onProjectMoveHeld = (op: ReplicationOp) => {
		if (op.scope_id || context.directPost) heldMoves.set(op.op_id, op.scope_id ?? "");
	};
	const push = defaultPushRequest(context, peer, outboundOps, onProjectMoveHeld);
	const held = new Set<string>();
	const decided: string[] = [];
	let skippedOutbound: FilterReplicationSkipped | null | undefined;
	let opsSkipped = 0;
	let from = lastAcked;
	let ackCursor: string | null = lastAcked;
	let ackStopped = false;
	let scanEnd = scanned?.through ?? null;
	for (let first = true; ; first = false) {
		const page = await pushDefaultPage(context, peer, push, {
			from,
			scanned,
			held,
			first,
			onProjectMoveHeld,
		});
		const hasHeld = held.size > 0 || heldMoves.size > 0;
		decided.push(...page.decided);
		skippedOutbound ??= page.skipped;
		opsSkipped += page.skipped?.skipped_count ?? 0;
		// Once an op is held, the acknowledgement stays before it.
		if (!ackStopped) {
			ackCursor = cursorBeforeHeldOps(page.window, held, {
				lastAcked: from,
				windowEnd: page.end,
				heldMoves,
			});
			ackStopped = hasHeld;
		}
		scanEnd = laterCursor(scanEnd, page.cursor);
		if (!page.cursor || !scanContinues(page, hasHeld, scanned)) break;
		from = page.cursor;
	}
	const nextLastAcked = savePushCursor(context, { lastAcked, ackCursor, outboundOps });
	rememberHeldScan(scans, scanKey, {
		from: nextLastAcked,
		through: nextLastAcked !== ackCursor ? null : scanEnd,
		held: context.directPost ? held : new Set([...held, ...heldMoves.values()]),
		heldOps: ackStopped ? withoutAcknowledged(decided, outboundOps) : undefined,
	});
	return { outboundOps, skippedOutbound, opsSkipped, lastAcked: nextLastAcked };
}

function savePushCursor(
	context: SyncExchangeContext,
	{
		lastAcked,
		ackCursor,
		outboundOps,
	}: {
		lastAcked: string | null;
		ackCursor: string | null;
		outboundOps: ReplicationOp[];
	},
) {
	if (!ackCursor || !cursorAdvances(lastAcked, ackCursor)) return lastAcked;
	const save = () => {
		if (context.directPost && !pushedSourcesStillCurrent(context, outboundOps)) return lastAcked;
		setReplicationCursor(context.db, context.peerDeviceId, {
			lastAcked: ackCursor,
			pairingInstanceId: context.pairingInstanceId,
		});
		return ackCursor;
	};
	return context.directPost ? context.db.transaction(save).immediate() : save();
}

function pushedSourcesStillCurrent(context: SyncExchangeContext, ops: ReplicationOp[]) {
	const selection = context.directPost;
	if (!selection) return true;
	try {
		requirePeerStillAuthorized(context, ops);
	} catch (error) {
		if (!(error instanceof TransferPausedError)) throw error;
		return false;
	}
	const sources = new Set(ops.map((op) => postBatchScope(op, selection)));
	for (const source of sources)
		if (
			source &&
			!hasCurrentLegacyAdmission(context.db, source, selection.postAdmissions?.get(source))
		)
			return false;
	return (
		opsStillSendableToPeer(context.db, ops, context.peerDeviceId, context.deviceId, {
			legacySourceCutoff: selection,
			keysDir: context.keysDir,
		}).length === ops.length
	);
}

function incrementalReceiveErrors(
	applyErrors: readonly string[],
	scopes: ScopeResultsOutcome,
): string[] {
	const errors: string[] = [];
	if (applyErrors.length > 0) {
		errors.push(
			`inbound apply incomplete: ${applyErrors.length} op(s) failed; cursor held for retry`,
		);
	}
	if (scopes.error) errors.push(scopes.error);
	return errors;
}

async function finishIncrementalExchange(
	context: SyncExchangeContext,
	peer: NegotiatedPeerExchange,
	applied: AppliedReplicationOps,
	pushed: PushedDefaultOps,
): Promise<SyncResult> {
	const scoped = await runScopedSync(context.db, context.requestExecutor, {
		peerDeviceId: context.peerDeviceId,
		baseUrl: peer.baseUrl,
		deviceId: context.deviceId,
		statusPayload: peer.statusPayload,
		keysDir: context.keysDir,
		dbPath: context.dbPath,
		scanner: context.scanner,
		limit: context.limit,
		pinnedFingerprint: context.pinnedFingerprint,
		pairingInstanceId: context.pairingInstanceId,
		heldPulls: context.heldPulls,
		wholeLog: context.wholeLog,
	});
	const scopes = aggregateScopeResults(scoped.results);
	const inboundIncomplete = applied.errors.length > 0;
	const errors = incrementalReceiveErrors(applied.errors, scopes);
	const ok = scopes.ok && !inboundIncomplete;
	const error = errors.length > 0 ? errors.join("; ") : undefined;
	const failureCategory = inboundIncomplete ? "other" : scopes.failureCategory;
	if (!inboundIncomplete) notePeerAnswered(context, peer.baseUrl, scoped.results);
	context.recordAttempt(context.db, context.peerDeviceId, {
		ok,
		opsIn: applied.applied + scoped.totalOpsIn,
		opsOut: pushed.outboundOps.length,
		error,
		failureCategory,
	});
	return {
		ok,
		address: peer.baseUrl,
		error,
		failureCategory,
		opsIn: applied.applied + scoped.totalOpsIn,
		opsOut: pushed.outboundOps.length,
		opsSkipped: pushed.opsSkipped,
		skippedOut: pushed.skippedOutbound ?? null,
		addressErrors: [],
		receiveFailureCode: aggregateReceiveFailure(scoped.results, { applyErrors: applied.errors }),
		perScopeResults: scoped.results.length > 0 ? scoped.results : undefined,
	};
}

type SyncAddressOutcome =
	| { kind: "success"; result: SyncResult }
	| { kind: "failure"; error: unknown };

function recordReceiveResult<
	T extends {
		ok: boolean;
		failureCategory?: SyncFailureCategory;
		receiveFailureCode?: SyncTransferErrorCode;
	},
>(context: SyncExchangeContext, result: T, options: { preserveError?: boolean } = {}): T {
	let errorCode: SyncTransferErrorCode | undefined;
	if (!result.ok) {
		errorCode =
			result.receiveFailureCode ??
			(result.failureCategory === "scope" ? "scope_rejected" : "exchange_failed");
	}
	writeWithoutWaiting(context.db, () =>
		recordSyncTransferObservation(context.db, context.peerDeviceId, "receive", {
			...options,
			errorCode,
		}),
	);
	return result;
}

async function syncAddress(
	context: SyncExchangeContext,
	baseUrl: string,
	cursors: SyncCursorState,
): Promise<SyncAddressOutcome> {
	let peer: NegotiatedPeerExchange;
	try {
		peer = await negotiatePeerExchange(context, baseUrl);
	} catch (error) {
		return { kind: "failure", error };
	}
	let direction: "send" | "receive" = "receive";
	try {
		const bootstrap = await tryInitialBootstrap(context, peer, cursors);
		if (bootstrap) {
			recordReceiveResult(context, bootstrap);
			return { kind: "success", result: bootstrap };
		}
		const stream = defaultPullStream(context, peer, cursors.lastApplied);
		const held = context.heldPulls?.failingWhileWaiting(stream);
		const pulled = held
			? { kind: "ops" as const, ops: [], payload: {}, held }
			: await pullDefaultScope(context, peer, cursors.lastApplied);
		if (pulled.kind === "result") {
			// Reset recovery checks only the default scope, not the remaining receive scopes.
			recordReceiveResult(context, pulled.result, RECEIVE_WINDOW_OPTIONS.activityOptions);
			return { kind: "success", result: pulled.result };
		}
		const applied = await applyPulledDefaultOps(context, peer, pulled, cursors.lastApplied);
		cursors.lastApplied = applied.lastApplied;
		direction = "send";
		const pushed = await pushDefaultScope(context, peer, cursors.lastAcked);
		cursors.lastAcked = pushed.lastAcked;
		direction = "receive";
		return {
			kind: "success",
			result: recordReceiveResult(
				context,
				await finishIncrementalExchange(context, peer, applied.applied, pushed),
			),
		};
	} catch (error) {
		writeWithoutWaiting(context.db, () =>
			recordSyncTransferObservation(context.db, context.peerDeviceId, direction, {
				errorCode: "exchange_failed",
			}),
		);
		return { kind: "failure", error };
	}
}

function warnMissingSyncScanner(scanner: SecretScanner | undefined): void {
	if (scanner || syncOnceScannerWarned) return;
	syncOnceScannerWarned = true;
	process.stderr.write(
		"[codemem] sync apply running without explicit scanner — workspace-level secret rules will not apply to inbound peer content\n",
	);
}

export function peerPin(
	db: Database,
	peerDeviceId: string,
): { pinnedFingerprint: string; pendingBootstrapGrantId: string | undefined } {
	const d = drizzle(db);
	const row = d
		.select({
			pinned_fingerprint: schema.syncPeers.pinned_fingerprint,
			pending_bootstrap_grant_id: schema.syncPeers.pending_bootstrap_grant_id,
		})
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.peer_device_id, peerDeviceId))
		.get();
	return {
		pinnedFingerprint: row?.pinned_fingerprint ?? "",
		pendingBootstrapGrantId: row?.pending_bootstrap_grant_id?.trim() || undefined,
	};
}

/** A GET /v1/ops request, named as such for the transport policy. */
function pullOps(execute: RequestJsonExecutor, url: string, headers: Record<string, string>) {
	return execute("GET", url, { operation: "ops", headers });
}

function unavailableIdentityResult(
	db: Database,
	peerDeviceId: string,
	error: unknown,
	recordAttempt = recordSyncAttempt,
): SyncResult {
	const detail =
		error instanceof Error ? error.message.trim() || error.constructor.name : "unknown";
	const message = `device identity unavailable: ${detail}`;
	recordAttempt(db, peerDeviceId, { ok: false, error: message, failureCategory: "other" });
	return {
		ok: false,
		error: message,
		failureCategory: "other",
		opsIn: 0,
		opsOut: 0,
		addressErrors: [],
	};
}

/** This exchange dials a peer directly. Relay selection happens outside syncOnce. */
function directAttemptRecorder(
	recorder: typeof recordSyncAttempt | undefined,
	pairingInstanceId: string | null,
): typeof recordSyncAttempt {
	return (db, peerDeviceId, attempt) => {
		const record = recorder ?? recordSyncAttempt;
		record(db, peerDeviceId, { ...attempt, transport: "direct", pairingInstanceId });
	};
}

type PreparedSyncExchange =
	| { kind: "ready"; context: SyncExchangeContext; cursors: SyncCursorState }
	| { kind: "result"; result: SyncResult };

function prepareSyncExchange(
	db: Database,
	peerDeviceId: string,
	options: SyncPassOptions | undefined,
): PreparedSyncExchange {
	ensureAdditiveSchemaCompatibility(db);
	warnMissingSyncScanner(options?.scanner);
	const { pinnedFingerprint, pendingBootstrapGrantId } = peerPin(db, peerDeviceId);
	if (!pinnedFingerprint) {
		return {
			kind: "result",
			result: {
				ok: false,
				error: "peer not pinned",
				failureCategory: "trust",
				opsIn: 0,
				opsOut: 0,
				addressErrors: [],
			},
		};
	}
	let deviceId: string;
	try {
		[deviceId] = ensureDeviceIdentity(db, { keysDir: options?.keysDir });
	} catch (error) {
		return {
			kind: "result",
			result: unavailableIdentityResult(db, peerDeviceId, error, options?.attemptRecorder),
		};
	}
	const [lastApplied, lastAcked] = getReplicationCursor(db, peerDeviceId);
	const scopes = legacySourceTransportScopes(db);
	return {
		kind: "ready",
		context: {
			requestExecutor:
				options?.requestExecutor ?? peerTransportExecutorFor(db, peerDeviceId, options),
			recordAttempt: directAttemptRecorder(
				options?.attemptRecorder,
				readPairingInstanceId(db, peerDeviceId),
			),
			db,
			peerDeviceId,
			deviceId,
			pinnedFingerprint,
			pairingInstanceId: readPairingInstanceId(db, peerDeviceId),
			deviceAnswers: readDeviceAnswers(db),
			pendingBootstrapGrantId,
			limit: options?.limit ?? DEFAULT_LIMIT,
			keysDir: options?.keysDir,
			dbPath: options?.dbPath,
			scanner: options?.scanner,
			refreshAuthorization: options?.refreshAuthorization ?? false,
			heldPulls: options?.heldPulls,
			wholeLog: options?.wholeLog,
			...(scopes && {
				directPost: { scopeIds: scopes, postAdmissions: capturePostAdmissions(db, scopes) },
			}),
		},
		cursors: { lastApplied, lastAcked },
	};
}

/** One-way direct POST. No pull, bootstrap, or transport fallback is started. */
export async function syncDirectPeerPush(
	db: Database,
	peerDeviceId: string,
	options: Pick<SyncPassOptions, "limit" | "keysDir" | "dbPath" | "scanner"> & {
		baseUrl: string;
		requestExecutor: RequestJsonExecutor;
		legacySourcePostScopeIds: ReadonlySet<string>;
	},
) {
	const prepared = prepareSyncExchange(db, peerDeviceId, options);
	if (prepared.kind !== "ready") throw new Error(prepared.result.error ?? "peer push unavailable");
	const { context, cursors } = prepared;
	context.pushOnly = true;
	context.directPost = {
		scopeIds: options.legacySourcePostScopeIds,
		postAdmissions: capturePostAdmissions(db, options.legacySourcePostScopeIds),
	};
	context.pendingBootstrapGrantId = undefined;
	const peer = await negotiatePeerExchange(context, options.baseUrl);
	return pushDefaultScope(context, peer, cursors.lastAcked);
}

function capturePostAdmissions(db: Database, scopeIds: ReadonlySet<string>) {
	const result = new Map<string, LegacySourceAdmission>();
	for (const scopeId of scopeIds) {
		try {
			const admission = captureLegacySourceAdmission(db, scopeId);
			if (admission) result.set(scopeId, admission);
		} catch (error) {
			if (!(error instanceof TransferPausedError)) throw error;
		}
	}
	return result;
}

function failedAddressResult(
	db: Database,
	peerDeviceId: string,
	addressErrors: Array<{ address: string; error: string }>,
	attemptedAny: boolean,
	options: { protocolMismatch: boolean; recordAttempt: typeof recordSyncAttempt },
): SyncResult {
	let error = summarizeAddressErrors(addressErrors);
	if (!attemptedAny) error = "no dialable peer addresses";
	if (!error) error = "sync failed without diagnostic detail";
	const failureCategory = categorizeSyncFailure(error);
	options.recordAttempt(db, peerDeviceId, {
		ok: false,
		error,
		failureCategory: options.protocolMismatch
			? "compatibility"
			: storedAddressFailureCategory(addressErrors, error),
	});
	return {
		ok: false,
		error,
		failureCategory,
		opsIn: 0,
		opsOut: 0,
		addressErrors,
	};
}

async function tryPeerAddresses(
	context: SyncExchangeContext,
	cursors: SyncCursorState,
	addresses: string[],
): Promise<SyncResult> {
	const addressErrors: Array<{ address: string; error: string }> = [];
	let attemptedAny = false;
	// A protocol mismatch is only reported after the pinned fingerprint
	// matched, so the peer was reachable and trusted but incompatible.
	let protocolMismatch = false;
	const boundedAddresses = mergeAddresses(addresses, [], {
		maxAddresses: MAX_PEER_ADDRESSES,
	});
	for (const address of boundedAddresses) {
		const baseUrl = buildBaseUrl(address);
		if (!baseUrl) continue;
		attemptedAny = true;
		const exchange = await syncAddress(context, baseUrl, cursors);
		if (exchange.kind === "success") return exchange.result;
		if (exchange.error instanceof PeerNegotiationError && exchange.error.protocolMismatch) {
			protocolMismatch = true;
		}
		const detail =
			exchange.error instanceof Error
				? exchange.error.message.trim() || exchange.error.constructor.name
				: "unknown";
		addressErrors.push({ address: baseUrl, error: detail });
		// Another address can't help with a locked store, and would wait for it again.
		if (isTransientSqliteBusy(exchange.error)) break;
	}
	return failedAddressResult(context.db, context.peerDeviceId, addressErrors, attemptedAny, {
		protocolMismatch,
		recordAttempt: context.recordAttempt,
	});
}

// ---------------------------------------------------------------------------
// Main sync loop
// ---------------------------------------------------------------------------

/**
 * Execute a single sync exchange with a peer across the given addresses.
 *
 * Tries each address in order. On first success, returns immediately.
 * On all failures, collects address-level errors and returns them.
 */
export async function syncOnce(
	db: Database,
	peerDeviceId: string,
	addresses: string[],
	options?: SyncPassOptions,
): Promise<SyncResult> {
	const prepared = prepareSyncExchange(db, peerDeviceId, options);
	if (prepared.kind === "result") return prepared.result;
	return tryPeerAddresses(prepared.context, prepared.cursors, addresses);
}

// ---------------------------------------------------------------------------
// Connectivity backoff (for daemon use)
// ---------------------------------------------------------------------------

/** Connectivity error patterns indicating peer is offline. */
const CONNECTIVITY_ERROR_PATTERNS = [
	"no route to host",
	"connection refused",
	"network is unreachable",
	"timed out",
	"name or service not known",
	"nodename nor servname provided",
	"errno 65",
	"errno 61",
	"errno 60",
	"errno 111",
] as const;

const PEER_BACKOFF_BASE_S = 120;
const PEER_BACKOFF_MAX_S = 1800;

/** Check if an error string indicates a network connectivity failure. */
export function isConnectivityError(error: string | null): boolean {
	// The lock is on this device, so the peer had answered.
	if (error && isTransientSqliteBusy(new Error(error))) return false;
	if (!error) return false;
	const lower = error.toLowerCase();
	return CONNECTIVITY_ERROR_PATTERNS.some((pattern) => lower.includes(pattern));
}

/** Count consecutive recent failures that are connectivity errors. */
export function consecutiveConnectivityFailures(
	db: Database,
	peerDeviceId: string,
	limit = 10,
): number {
	const d = drizzle(db);
	const rows = d
		.select({ ok: schema.syncAttempts.ok, error: schema.syncAttempts.error })
		.from(schema.syncAttempts)
		.where(eq(schema.syncAttempts.peer_device_id, peerDeviceId))
		.orderBy(desc(schema.syncAttempts.started_at))
		.limit(limit)
		.all();

	let count = 0;
	for (const row of rows) {
		if (row.ok) break;
		if (isConnectivityError(row.error)) {
			count++;
		} else {
			break;
		}
	}
	return count;
}

/** Calculate backoff duration with jitter to avoid thundering herd. */
export function peerBackoffSeconds(consecutiveFailures: number): number {
	if (consecutiveFailures <= 1) return 0;
	const exponent = Math.min(consecutiveFailures - 1, 8);
	const base = Math.min(PEER_BACKOFF_BASE_S * 2 ** (exponent - 1), PEER_BACKOFF_MAX_S);
	// Add 50% jitter: base * [0.5, 1.0)
	return base * (0.5 + Math.random() * 0.5);
}

/** Check if a peer should be skipped due to repeated connectivity failures. */
export function shouldSkipOfflinePeer(db: Database, peerDeviceId: string): boolean {
	const failures = consecutiveConnectivityFailures(db, peerDeviceId);
	if (failures < 2) return false;
	const backoffS = peerBackoffSeconds(failures);
	if (backoffS <= 0) return false;

	const d = drizzle(db);
	const row = d
		.select({ started_at: schema.syncAttempts.started_at })
		.from(schema.syncAttempts)
		.where(eq(schema.syncAttempts.peer_device_id, peerDeviceId))
		.orderBy(desc(schema.syncAttempts.started_at))
		.limit(1)
		.get();

	if (!row?.started_at) return false;
	try {
		const lastAttempt = new Date(row.started_at).getTime();
		const now = Date.now();
		const elapsedS = (now - lastAttempt) / 1000;
		return elapsedS < backoffS;
	} catch {
		return false;
	}
}

/** What merging one Space from a peer did. */
export interface PeerSpaceMerge {
	scopeId: string;
	label: string;
	/** Memories this device now has, or has a changed copy of. */
	applied: number;
	/** Memories the peer's deletions removed here. */
	removed: number;
	/**
	 * Set when the Space was not merged completely. `not_available` says no more than sync
	 * status does about why this device can't copy it. `sync_ran` and `failed` can be retried.
	 */
	skipped?: "not_available" | "sync_ran" | "failed";
	/** What went wrong, when the copy `failed`. */
	detail?: string;
}

export interface MergeFromPeerOptions {
	peerDeviceId: string;
	deviceId: string;
	baseUrl: string;
	/** The peer's status, already checked against its pinned fingerprint. */
	statusPayload: Record<string, unknown>;
	requestExecutor: RequestJsonExecutor;
	keysDir?: string;
	dbPath?: string;
	scanner?: SecretScanner;
	pageSize?: number;
	bootstrapGrantId?: string;
	/** The pairing the run started with. A page is refused when it has changed. */
	pinnedFingerprint: string;
	pairingInstanceId: string | null | undefined;
}

const CLEANUP_ARRIVED = "cleanup_arrived_during_copy";
/** How often the command fetches a Space again by itself after a cleanup notice arrived. */
const MAX_REFETCHES = 3;

/**
 * The newest cleanup notice this device received. A page fetched before a notice can still hold
 * the memory the notice removed, and storing it would bring the copy back for good. There is no
 * lock between processes, so a page is only stored while no notice arrived since its fetch began.
 * Newer versions and deletions need no such check, because the merge compares versions.
 */
function lastReceivedCleanup(db: Database, localDeviceId: string): number {
	const row = db
		.prepare("SELECT MAX(rowid) FROM replication_ops WHERE op_type = ? AND device_id IS NOT ?")
		.pluck()
		.get(ACCESS_CLEANUP_OP_TYPE, localDeviceId);
	return Number(row ?? 0);
}

/**
 * The page without the memories that a cleanup notice removed from the Space since the command
 * began. The peer can still hold such a memory, because it syncs with the author on its own, so
 * fetching again doesn't show that it is gone. The notice is read before the write, and a notice
 * that arrives in between refuses the write (`cleanupAtStart`).
 */
function withoutRemovedSince(
	db: Database,
	{ noticesAtStart, scopeId, localDeviceId }: ScopedSnapshotAccess,
	items: SyncMemorySnapshotItem[],
): SyncMemorySnapshotItem[] {
	if (noticesAtStart === undefined) return items;
	const rows = db
		.prepare(
			`SELECT entity_id FROM replication_ops WHERE rowid > ? AND op_type = ?
			 AND device_id IS NOT ? AND json_extract(payload_json, '$.cleanup_scope_id') = ?`,
		)
		.pluck()
		.all(noticesAtStart, ACCESS_CLEANUP_OP_TYPE, localDeviceId, scopeId) as string[];
	const removed = new Set(rows);
	return items.filter((item) => item.op_type !== "upsert" || !removed.has(item.entity_id));
}

/** The memories of a Space that can be read here, each with its version. */
function liveMemories(db: Database, scopeId: string): Map<string, string> {
	const rows = db
		.prepare(
			`SELECT import_key, rev || '|' || updated_at AS version FROM memory_items
			 WHERE scope_id = ? AND import_key IS NOT NULL AND active = 1 AND deleted_at IS NULL`,
		)
		.all(scopeId) as { import_key: string; version: string }[];
	return new Map(rows.map((row) => [row.import_key, row.version]));
}

function changedMemories(before: Map<string, string>, after: Map<string, string>) {
	let applied = 0;
	for (const [key, version] of after) if (before.get(key) !== version) applied++;
	let removed = 0;
	for (const key of before.keys()) if (!after.has(key)) removed++;
	return { applied, removed };
}

/** One fetch of the Space. Says why it did not finish. */
async function attemptSpaceMerge(
	db: Database,
	options: ScopedPeerPullOptions,
	noticesAtStart: number,
): Promise<Pick<PeerSpaceMerge, "skipped" | "detail"> & { cleanupArrived?: boolean }> {
	const scopeId = options.scope.scope_id;
	const access: ScopedSnapshotAccess = {
		...scopedSnapshotAccess(options),
		cleanupAtStart: lastReceivedCleanup(db, options.deviceId),
		noticesAtStart,
		// Another process can record the removal while a page is on its way.
		peerRemoved: () => isRemovedFromSharing(db, access.peerDeviceId),
	};
	if (legacySourceTransportScopes(db)?.has(scopeId) || scopedSnapshotAccessFailure(db, access))
		return { skipped: "not_available" };
	const reset: SyncResetRequired = {
		...options.scope.sync_reset,
		scope_id: scopeId,
		reset_required: true,
		reason: "initial_bootstrap",
	};
	try {
		const merge = await mergeScopeSnapshotPages(db, options, access, reset, {
			keepPosition: true,
		});
		if (merge.ok) return {};
		if (merge.error === CLEANUP_ARRIVED) return { skipped: "sync_ran", cleanupArrived: true };
		// This says what the user can do about it, and is this device's own text.
		if (merge.error === COPY_UNCLEAR_ERROR)
			return { skipped: "failed", detail: COPY_UNCLEAR_ERROR };
		return { skipped: "not_available" };
	} catch (error) {
		// Access that ended during the fetch says no more than access that had already ended.
		if (error instanceof TransferPausedError || scopedSnapshotAccessFailure(db, access))
			return { skipped: "not_available" };
		return { skipped: "failed", detail: copyFailureDetail(error) };
	}
}

/** Without the error's own text, which can hold whatever the peer put in its reply. */
function copyFailureDetail(error: unknown): string {
	const { message = "", code } = (error ?? {}) as { message?: string; code?: unknown };
	if (message.startsWith("snapshot fetch failed")) return "snapshot fetch failed";
	return typeof code === "string" && /^SQLITE_[A-Z_]+$/.test(code) ? code : "unexpected error";
}

const isRemovedFromSharing = (db: Database, peerDeviceId: string) =>
	coordinatorPeersWhileRemoved(db, readCoordinatorSyncConfig()).has(peerDeviceId);

async function mergeSpaceFromPeer(
	db: Database,
	options: ScopedPeerPullOptions,
	noticesAtStart: number,
): Promise<PeerSpaceMerge> {
	const { scope } = options;
	const scopeId = scope.scope_id;
	const before = liveMemories(db, scopeId);
	let outcome = await attemptSpaceMerge(db, options, noticesAtStart);
	for (let refetch = 0; outcome.cleanupArrived && refetch < MAX_REFETCHES; refetch++)
		outcome = await attemptSpaceMerge(db, options, noticesAtStart);
	const { skipped, detail } = outcome;
	const label = scope.label?.trim() || scopeId;
	// Pages stored before a failure are counted: they stay.
	const changed = changedMemories(before, liveMemories(db, scopeId));
	return { scopeId, label, ...changed, skipped, detail };
}

/**
 * Merges the peer's snapshot of every Space it offers this device, for `codemem sync bootstrap`.
 * Nothing is deleted because a snapshot lacks it, and no sync position moves. The exchange's
 * start over replaces this (codemem-5od6i.4.23).
 */
export async function mergeSpacesFromPeer(
	db: Database,
	options: MergeFromPeerOptions,
): Promise<{ spaces: PeerSpaceMerge[]; refused?: string }> {
	const { peerDeviceId, keysDir, dbPath } = options;
	await refreshProjectSpacesForSync(db, { keysDir, dbPath });
	if (isRemovedFromSharing(db, peerDeviceId))
		return { spaces: [], refused: REMOVED_FROM_SHARING_REASON };
	// A sync stops at a status without one, so this does too.
	if (!parsePeerResetBoundary(options.statusPayload))
		return { spaces: [], refused: "peer status missing sync_reset boundary" };
	const noticesAtStart = lastReceivedCleanup(db, options.deviceId);
	const spaces: PeerSpaceMerge[] = [];
	for (const scope of parseAuthorizedScopes(options.statusPayload.authorized_scopes)) {
		// A peer still advertises a Project this device left; sync doesn't pull it either.
		if (isProjectScopeWithdrawn(db, scope.scope_id)) continue;
		const pull = {
			...options,
			scope,
			limit: options.pageSize ?? BOOTSTRAP_PAGE_SIZE,
			snapshotPageSize: options.pageSize,
			deviceAnswers: readDeviceAnswers(db),
		};
		spaces.push(await mergeSpaceFromPeer(db, pull, noticesAtStart));
	}
	return { spaces };
}
