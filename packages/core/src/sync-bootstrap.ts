/**
 * Sync bootstrap: client-side snapshot consumer for re-bootstrapping
 * shared memories from a peer when the incremental op log is no longer
 * sufficient (generation mismatch, stale cursor beyond retained floor).
 *
 * The bootstrap protocol:
 * 1. Fetch paginated snapshot pages from GET /v1/snapshot
 * 2. Collect all canonical shared memory items (including tombstones)
 * 3. In a single transaction: wipe local synced memories for the requested
 *    scope, apply snapshot, update replication cursor to baseline_cursor,
 *    bump generation
 */

import { and, eq, isNotNull, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import type { ApiSyncMemorySnapshotPageResponse } from "./api-types.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { allSetAsideAt, setAsideCopyIds, setCopyAside } from "./copies-set-aside.js";
import type { Database } from "./db.js";
import { fromJson, toJson } from "./db.js";
import type { DeviceAnswers } from "./device-answers.js";
import { asExchangeWrite } from "./exchange-log.js";
import { readSpaceFromStart } from "./exchange-positions.js";
import {
	type LegacySourceAdmission,
	requireLegacySourceAdmission,
} from "./legacy-source-cutoff.js";
import {
	legacySourceResponseMatches,
	setLegacySourceGenerationQuery,
} from "./legacy-source-generation-wire.js";
import { legacySourceTransportScopes } from "./legacy-source-history-store.js";
import {
	LEGACY_SOURCE_RECEIPT_FIELD,
	type LegacySourceReceiptPair,
	requireLegacySourceReceipt,
} from "./legacy-source-receipt.js";
import { keepImportMarker } from "./local-origin-claim.js";
import { decideWithoutCopies, lostCopyIds } from "./lost-copies.js";
import { authorDecisions } from "./memory-author-check.js";
import type { AuthorDecision, AuthorEvidence } from "./memory-author-decision.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { clockDeviceIdFromMetadataJson } from "./memory-clock.js";
import { recordForeignCopyChange } from "./memory-copy-provenance.js";
import { recordForeignMemoryRevision } from "./memory-creation-provenance.js";
import {
	allAreCreator,
	namedPlacementId,
	type StoredPlacement,
	storedPlacementId,
	storedPlacements,
	storePlacementId,
} from "./memory-placement.js";
import { retirementAllowsSnapshot } from "./memory-retirement-snapshot-guard.js";
import { memorySourceNamespace } from "./memory-source-identity.js";
import { olderThanPrivateOrMovedCopy } from "./own-copy-change.js";
import {
	decideProjectMoveArrival,
	deleteMoveCopy,
	keepMoveCopy,
	lacksText,
	type MoveArrival,
	type MoveArrivalPlan,
	markProjectMoveDeletion,
	markProjectMoveRetraction,
	projectMovePairs,
	stampMoveMetadata,
} from "./project-move-arrival.js";
import type { MoveClock } from "./project-move-arrival-plan.js";
import {
	projectMoveDeletionEvidence,
	recordDeletionWithoutRow,
	retainSnapshotMoveDelete,
} from "./project-move-deletion-evidence.js";
import { isProjectScopeWithdrawn } from "./project-scope-withdrawal.js";
import {
	arrivalRefusal,
	awaitsRefile,
	loadProjectSpaceRules,
	type ProjectSpaceRules,
} from "./project-space-send.js";
import {
	deleteStoredCopies,
	deletionFields,
	indexReceivedCopy,
	newCopyColumns,
	updatedCopyColumns,
	updateOfCopy,
} from "./received-copy.js";
import { recordReceivedEvidence } from "./received-memory-evidence.js";
import { decideReceive } from "./receiving-decision.js";
import { type RefusalReason, recordRefusedChanges } from "./refused-memory-text.js";
import { requestReplicationBackfillFrom } from "./replication-backfill-state.js";
import * as schema from "./schema.js";
import { redactMemoryFields, SecretScanner } from "./secret-scanner.js";
import { recordSentPerson } from "./sent-memory-person.js";
import { snapshotSessionExportKeysForMemoryIds } from "./session-export-identity-mutation.js";
import {
	type CrossScopeSnapshotContext,
	crossScopeSnapshotContext,
	type SnapshotMoveOrigin,
} from "./snapshot-cross-scope-reconcile.js";
import { deletedBeforeSnapshotItem } from "./snapshot-recorded-deletion.js";
import { recordRefusedUpdates } from "./snapshot-refused-updates.js";
import { snapshotArrivalWaits } from "./space-content-hold.js";
import { storedAuthor } from "./stored-memory-author.js";
import { buildAuthHeaders, buildDirectPeerAuthHeaders } from "./sync-auth.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import {
	LOCAL_SYNC_CAPABILITY,
	LOCAL_SYNC_FEATURES,
	SYNC_CAPABILITY_HEADER,
	SYNC_FEATURES_HEADER,
} from "./sync-capability.js";
import { parseSyncEntryTooLarge, SyncEntryTooLargeReply } from "./sync-entry-size.js";
import { type RequestJsonExecutor, requestJson } from "./sync-http-client.js";
import { copiesInSyncScope, storedSyncVisibilityFields } from "./sync-memory-copies.js";
import {
	claimedMemoryOrigin,
	clearReplicationCursorLastApplied,
	DEFAULT_SYNC_SCOPE_ID,
	isNewerClock,
	isRefusedOverStaleCopy,
	keepWriterStatement,
	type LegacySourceInboundWindow,
	type MemoryPayload,
	moveDiscards,
	parseMemoryPayload,
	pickedCopyForText,
	placeArrivingDeletion,
	placeArrivingText,
	privatePayloadOutsidePersonalScope,
	releaseCollidingDedupKey,
	repeatsHeldMemory,
	requireLegacyReceiptScopeAuthorization,
	SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
	setReplicationCursor,
	setSyncResetState,
	takeActivityLeftByAuthor,
} from "./sync-replication.js";
import { isTransferPausedReply } from "./sync-scope-protocol.js";
import {
	recordSyncTransferObservation,
	recordSyncTransferReceipts,
} from "./sync-transfer-activity.js";
import { DIRECT_NOISE_ACTIVE } from "./sync-transport-policy.js";
import { storedSyncVisibilityAllowed, syncVisibilityAllowed } from "./sync-visibility.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";
import {
	endAlreadyHere,
	endArrivedMove,
	endDeleted,
	listedDeletions,
	listUnappliedSnapshotItems,
	noteRefusedSnapshot,
	noteUnappliedSnapshotItem,
	recordingUnapplied,
	type UnappliedReason,
	type WhenListIsFull,
} from "./unapplied-changes.js";
import { reasonForUnclearCopy, unappliedOutcome } from "./unapplied-outcome.js";
import {
	queueVectorBackfillForIncrementalSync,
	queueVectorBackfillForReadPage,
	queueVectorBackfillForSyncBootstrap,
} from "./vector-migration.js";
import { readVersionClock } from "./version-clock.js";

export { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BootstrapResult {
	ok: boolean;
	applied: number;
	deleted: number;
	error?: string;
	/** Versions this call refused for the first time, when the author check is on. */
	authorRefusals?: number;
}

/**
 * This device's Project records refuse an item, but may have been read before the snapshot arrived,
 * so the sender may have decided with newer ones. Nothing was applied and the boundary did not
 * move. The caller reads the records again and applies the same snapshot once more.
 */
export class SnapshotRecordsOutdatedError extends TransferPausedError {}

export interface BootstrapApplicationOptions {
	/**
	 * Whether the stored Project records were read after the snapshot had arrived. Only then do they
	 * leave an item out. Otherwise, or without this, any item they refuse holds the snapshot.
	 */
	recordsReadSinceArrival?: () => boolean;
	activityOptions?: { preserveError?: boolean };
	cursorPolicy?: "preserve";
	/**
	 * A snapshot merged page by page queues the vector catch-up once. Earlier pages `defer` it.
	 * The last page asks for a `full` scan, whose total the runner counts, so it covers every page.
	 * With `changed`, each page queues the memories it added or changed, and starts a scan only when
	 * too many of them wait.
	 */
	vectorCatchUp?: "defer" | "full" | "changed";
	/** Explicit context for a snapshot fetched by an authenticated scoped caller. */
	legacySourceInbound?: Pick<LegacySourceInboundWindow, "scopeIds" | "admission"> & {
		/** From authenticated snapshot fetch, never from the item's fields. */
		verifiedSender?: { deviceId: string; pinnedFingerprint?: string };
	};
	/**
	 * This device as the exchange authenticated it, and the peer that sent the snapshot with the key
	 * and pairing the exchange started with. With the author check on, a snapshot without it, or from
	 * a peer that changed since, isn't applied.
	 */
	authorCheck?: AuthorCheckContext;
	/** For a memory that is left out while the list of those has no room. Refuses by default. */
	whenListIsFull?: WhenListIsFull;
	/**
	 * Set by a caller that reads the Space again once a copy no longer blocks a deletion. Where the
	 * Space has no copy of the memory, such a deletion is then only recorded, and no row is stored.
	 */
	rereadsBlockedDeletions?: boolean;
	/** The answers about devices that the pass started with. The position moves only with these. */
	deviceAnswers?: DeviceAnswers;
	/** Checked inside the write transaction. Returns why the snapshot can no longer be applied. */
	refusal?: () => string | null;
	/** Commit the authenticated channel's completion with snapshot content and cursors. */
	onApplied?: () => void;
}

type AuthorCheckContext = Parameters<typeof authorDecisions>[1];

/** The user reads this when a memory can neither be placed nor listed as left out. */
export const COPY_UNCLEAR_ERROR =
	"This device can't tell which stored copy of a memory a new version is for, and couldn't add it to " +
	"the list of unapplied changes. So it applied nothing from the other device this time. To see the " +
	"copies, run `codemem sync duplicates --all-spaces`. To keep using one of them on this device, run " +
	"`codemem sync duplicates use <id>`. Don't use forget to remove one of them, " +
	"because that can delete the memory on other devices too.";
export const MEMORIES_APPEARED_ERROR = "needs_attention:shared_memories_appeared_during_bootstrap";

/** The same as for a peer whose pairing changed during the exchange. */
const SENDER_UNKNOWN_ERROR = "missing_scope";

export function hasLocalRowsInScope(db: Database, scopeId: string): boolean {
	const row = db
		.prepare("SELECT 1 FROM memory_items WHERE import_key IS NOT NULL AND scope_id = ? LIMIT 1")
		.get(scopeId) as { 1: number } | undefined;
	return row !== undefined;
}

/**
 * A Project this device withdrew from takes no snapshot, whichever caller fetched
 * it. Checked inside the write transaction because the download can outlast the decision.
 */
function snapshotRefusal(
	db: Database,
	scopeId: string | null,
	options?: BootstrapApplicationOptions,
): string | null {
	const cutoff = options?.legacySourceInbound;
	if (cutoff?.scopeIds.size) {
		if (!scopeId) return "transfer_paused";
		if (cutoff.scopeIds.has(scopeId)) requireLegacySourceAdmission(db, scopeId, cutoff.admission);
	}
	if (scopeId && legacySourceTransportScopes(db)?.has(scopeId))
		requireLegacySourceAdmission(db, scopeId, cutoff?.admission);
	if (scopeId && isProjectScopeWithdrawn(db, scopeId)) return "project_withdrawn";
	return options?.refusal?.() ?? null;
}

interface ExistingSnapshotRow {
	id: number;
	active: number | null;
	deleted_at: string | null;
	rev: number | null;
	updated_at: string;
	metadata_json: string | null;
}

export interface BootstrapOptions {
	requestExecutor?: RequestJsonExecutor;
	/** Runs immediately before each page request. It throws to stop the fetch. */
	beforeRequest?: () => void;
	/** Source-only snapshots require recipient-bound transport and additive application. */
	sourceDeviceId?: string;
	keysDir?: string;
	dbPath?: string;
	bootstrapGrantId?: string;
	/** Direct peer identity used to add recipient-bound v3 auth headers. */
	recipientId?: string;
	/** Max items per page request. Defaults to 200. */
	pageSize?: number;
	/** Timeout per HTTP request in seconds. Defaults to 10. */
	timeoutS?: number;
	/** Safety cap on total snapshot items. Defaults to 100,000. */
	maxItems?: number;
	/** Explicit paired scoped snapshot read over the caller's authenticated executor. */
	legacySourceSnapshot?: { admission?: LegacySourceAdmission };
}

// ---------------------------------------------------------------------------
// Snapshot page fetcher
// ---------------------------------------------------------------------------

type SnapshotPageResponse = ApiSyncMemorySnapshotPageResponse;

function checkedSnapshotBoundary(
	page: SnapshotPageResponse & { source_device_id?: unknown },
	expected: SyncResetRequired,
	sourceDeviceId?: string,
) {
	if (sourceDeviceId && page.source_device_id !== sourceDeviceId)
		throw new Error("retirement_snapshot_source_required");
	if (
		page.generation !== expected.generation ||
		page.snapshot_id !== expected.snapshot_id ||
		page.baseline_cursor !== expected.baseline_cursor
	)
		throw new Error("snapshot_boundary_mismatch");
	return {
		generation: page.generation,
		snapshot_id: page.snapshot_id,
		baseline_cursor: page.baseline_cursor,
	};
}

function snapshotPageParams(
	resetInfo: SyncResetRequired,
	pageSize: number,
	pageToken: string | null,
	sourceDeviceId?: string,
) {
	const params = new URLSearchParams({
		generation: String(resetInfo.generation),
		snapshot_id: resetInfo.snapshot_id,
		limit: String(pageSize),
	});
	if (sourceDeviceId) params.set("source_device_id", sourceDeviceId);
	if (resetInfo.baseline_cursor) params.set("baseline_cursor", resetInfo.baseline_cursor);
	if (resetInfo.scope_id) params.set("scope_id", resetInfo.scope_id);
	if (pageToken) params.set("page_token", pageToken);
	return params;
}

function checkedSnapshotSource(options?: BootstrapOptions): string | undefined {
	const source = options?.sourceDeviceId;
	if (source !== undefined && (!source || source !== options?.recipientId?.trim()))
		throw new Error("retirement_snapshot_source_required");
	return source;
}

/**
 * Snapshot pages travel on the executor the shared transport policy chose for
 * the status before them. Once direct Noise is on, building a plaintext one
 * here would bypass that choice, so a caller must pass the policy's executor.
 */
function snapshotRequestExecutor(options?: BootstrapOptions): RequestJsonExecutor {
	if (options?.requestExecutor) return options.requestExecutor;
	if (DIRECT_NOISE_ACTIVE)
		throw new Error(
			"snapshot fetch needs the transport policy's executor while direct Noise is on",
		);
	return requestJson;
}

/** A refused snapshot page: the checked size refusal when there is one, else the detail. */
function snapshotPageFailure(
	status: number,
	payload: Record<string, unknown> | null,
	resetInfo: SyncResetRequired,
): Error {
	// The peer paused between pages. It is a pause, which changes nothing.
	if (isTransferPausedReply(status, payload))
		return new TransferPausedError(resetInfo.scope_id ?? "");
	const tooLarge = parseSyncEntryTooLarge(payload);
	if (tooLarge) return new SyncEntryTooLargeReply(tooLarge, "snapshot fetch failed");
	return new Error(`snapshot fetch failed: ${snapshotFailureDetail(status, payload)}`);
}

function snapshotFailureDetail(status: number, payload: Record<string, unknown> | null): string {
	const error = payload?.error ? String(payload.error) : "";
	const reason = payload?.reason ? String(payload.reason) : "";
	if (!error) return `status ${status}`;
	return reason ? `${error}:${reason}` : error;
}

function snapshotRequestHeaders(deviceId: string, url: string, options?: BootstrapOptions) {
	const recipientId = options?.recipientId?.trim() || undefined;
	const authOptions = {
		deviceId,
		method: "GET",
		url,
		bodyBytes: Buffer.alloc(0),
		bootstrapGrantId: options?.bootstrapGrantId?.trim() || undefined,
		keysDir: options?.keysDir,
		dbPath: options?.dbPath,
	};
	return {
		...(recipientId === undefined
			? buildAuthHeaders(authOptions)
			: buildDirectPeerAuthHeaders({ ...authOptions, recipientId })),
		[SYNC_CAPABILITY_HEADER]: LOCAL_SYNC_CAPABILITY,
		[SYNC_FEATURES_HEADER]: LOCAL_SYNC_FEATURES.join(","),
	};
}

function requireOptedSnapshotResponse(
	resetInfo: SyncResetRequired,
	payload: Record<string, unknown>,
	admission?: LegacySourceAdmission,
) {
	if (payload.scope_id !== resetInfo.scope_id || !legacySourceResponseMatches(admission, payload))
		throw new TransferPausedError(resetInfo.scope_id ?? "");
}

function nextSnapshotPageToken(page: SnapshotPageResponse, seen: Set<string> | undefined) {
	if (!seen) return page.has_more && page.next_page_token ? page.next_page_token : null;
	const token = page.next_page_token;
	if (page.has_more === false && token === null) return null;
	if (
		page.has_more !== true ||
		typeof token !== "string" ||
		!token ||
		seen.has(token) ||
		!page.items.length
	)
		throw new Error("snapshot_page_incomplete");
	seen.add(token);
	return token;
}

function checkedLegacySnapshotWire(resetInfo: SyncResetRequired, options?: BootstrapOptions) {
	const opted = options?.legacySourceSnapshot;
	if (!opted) return;
	if (
		!resetInfo.scope_id ||
		!options.recipientId?.trim() ||
		options.bootstrapGrantId ||
		!options.requestExecutor
	)
		throw new TransferPausedError(resetInfo.scope_id ?? "");
	return opted;
}

function readSnapshotPage(
	payload: Record<string, unknown>,
	resetInfo: SyncResetRequired,
	opted: BootstrapOptions["legacySourceSnapshot"],
	sourceDeviceId?: string,
) {
	if (opted) requireOptedSnapshotResponse(resetInfo, payload, opted.admission);
	const page = payload as unknown as SnapshotPageResponse;
	if (!Array.isArray(page.items) || page.generation == null)
		throw new Error("invalid snapshot response shape");
	if (opted && sourceDeviceId)
		requireSnapshotItemSource(page.items, sourceDeviceId, resetInfo.scope_id);
	return page;
}

function requireSnapshotItemSource(
	items: SyncMemorySnapshotItem[],
	deviceId: string,
	scopeId: SyncResetRequired["scope_id"],
): void {
	for (const item of items) {
		if (typeof item?.entity_id !== "string" || memorySourceNamespace(item.entity_id) !== deviceId)
			throw new Error("retirement_snapshot_source_required");
		const payload = parseSnapshotPayload(item);
		if (!payload || payload.scope_id !== scopeId) throw new Error("scope_mismatch");
	}
}

/**
 * Fetch one snapshot page, starting at a page token or the first page. A caller that applies
 * pages as they arrive can resume a large snapshot from its last applied page. Legacy-source
 * snapshots check tokens across the whole download, so they use fetchAllSnapshotPages.
 */
export async function fetchSnapshotPage(
	baseUrl: string,
	resetInfo: SyncResetRequired,
	deviceId: string,
	options: BootstrapOptions | undefined,
	pageToken: string | null,
): Promise<{ items: SyncMemorySnapshotItem[]; nextPageToken: string | null }> {
	if (options?.legacySourceSnapshot) throw new Error("snapshot_page_requires_full_fetch");
	options?.beforeRequest?.();
	const sourceDeviceId = checkedSnapshotSource(options);
	const params = snapshotPageParams(resetInfo, options?.pageSize ?? 200, pageToken, sourceDeviceId);
	const url = `${baseUrl}/v1/snapshot?${params.toString()}`;
	const [status, payload] = await snapshotRequestExecutor(options)("GET", url, {
		operation: "snapshot",
		headers: snapshotRequestHeaders(deviceId, url, options),
		timeoutS: options?.timeoutS ?? 10,
		redirect: "error",
	});
	if (status !== 200 || !payload) throw snapshotPageFailure(status, payload, resetInfo);
	const page = readSnapshotPage(payload, resetInfo, undefined, sourceDeviceId);
	checkedSnapshotBoundary(page, resetInfo, sourceDeviceId);
	return { items: page.items, nextPageToken: nextSnapshotPageToken(page, undefined) };
}

/**
 * Fetch all snapshot pages from a peer's /v1/snapshot endpoint.
 * Returns the full list of items and the boundary metadata.
 */
export async function fetchAllSnapshotPages(
	baseUrl: string,
	resetInfo: SyncResetRequired,
	deviceId: string,
	options?: BootstrapOptions,
): Promise<{
	items: SyncMemorySnapshotItem[];
	generation: number;
	snapshot_id: string;
	baseline_cursor: string | null;
}> {
	const pageSize = options?.pageSize ?? 200;
	const timeoutS = options?.timeoutS ?? 10;
	const requestExecutor = snapshotRequestExecutor(options);
	const maxItems = options?.maxItems ?? 100_000;
	const sourceDeviceId = checkedSnapshotSource(options);
	const opted = checkedLegacySnapshotWire(resetInfo, options);
	const seen = opted ? new Set<string>() : undefined;

	const allItems: SyncMemorySnapshotItem[] = [];
	let pageToken: string | null = null;
	let boundary: { generation: number; snapshot_id: string; baseline_cursor: string | null } | null =
		null;

	for (;;) {
		options?.beforeRequest?.();
		const params = snapshotPageParams(resetInfo, pageSize, pageToken, sourceDeviceId);
		setLegacySourceGenerationQuery(params, opted?.admission);

		const url = `${baseUrl}/v1/snapshot?${params.toString()}`;

		// A snapshot page never follows a redirect, even without a recipient header.
		const [status, payload] = await requestExecutor("GET", url, {
			operation: "snapshot",
			headers: snapshotRequestHeaders(deviceId, url, options),
			timeoutS,
			redirect: "error",
		});
		if (status !== 200 || !payload) throw snapshotPageFailure(status, payload, resetInfo);
		const page = readSnapshotPage(payload, resetInfo, opted, sourceDeviceId);
		boundary = checkedSnapshotBoundary(page, resetInfo, sourceDeviceId);
		allItems.push(...page.items);

		if (allItems.length > maxItems) {
			throw new Error(
				`snapshot too large: ${allItems.length} items exceeds safety limit of ${maxItems}`,
			);
		}

		pageToken = nextSnapshotPageToken(page, seen);
		if (!pageToken) break;
	}

	if (!boundary) {
		throw new Error("no snapshot pages returned");
	}

	return { items: allItems, ...boundary };
}

// ---------------------------------------------------------------------------
// Local application
// ---------------------------------------------------------------------------

/**
 * Parse a snapshot item's payload_json into memory fields.
 * Returns null if the payload is malformed.
 */
function parseSnapshotPayload(item: SyncMemorySnapshotItem): Record<string, unknown> | null {
	if (!item.payload_json) return null;
	try {
		const parsed = JSON.parse(item.payload_json);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

function isEmbeddableSnapshotPayload(payload: Record<string, unknown>): boolean {
	const title = typeof payload.title === "string" ? payload.title : "";
	const bodyText = typeof payload.body_text === "string" ? payload.body_text : "";
	return `${title}\n${bodyText}`.trim().length > 0;
}

function retirementSnapshotItems(
	db: Database,
	items: SyncMemorySnapshotItem[],
	scope: string | null,
): SyncMemorySnapshotItem[] {
	return items.filter((item) => {
		const payload = parseSnapshotPayload(item);
		return payload && retirementAllowsSnapshot(db, item.entity_id, payload, scope);
	});
}

function normalizeBootstrapScopeId(scopeId: unknown): string | null {
	if (typeof scopeId !== "string") return null;
	const trimmed = scopeId.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function snapshotPayloadScopeId(
	payload: Record<string, unknown>,
	bootstrapScopeId: string | null,
): string | null {
	if (bootstrapScopeId) return bootstrapScopeId;
	return normalizeBootstrapScopeId(payload.scope_id);
}

/** Whether this version can use an item. The peer sent it, so any field can have another type. */
export function isReadableItem(item: SyncMemorySnapshotItem): boolean {
	const received = (item ?? {}) as Partial<Record<keyof SyncMemorySnapshotItem, unknown>>;
	const { entity_id: key, op_type: type, payload_json: json } = received;
	if (type !== "upsert" && type !== "delete") return false;
	if (typeof key !== "string" || !key.trim()) return false;
	return typeof json === "string" && parseSnapshotPayload(item) !== null;
}

/** The list reads these fields as text, and a peer can send a value that can't be read as one. */
function listable(item: SyncMemorySnapshotItem): SyncMemorySnapshotItem {
	const fields = item && typeof item === "object" ? item : ({} as SyncMemorySnapshotItem);
	return {
		...fields,
		entity_id: textOrEmpty(fields.entity_id),
		clock_device_id: textOrEmpty(fields.clock_device_id),
		clock_updated_at: textOrEmpty(fields.clock_updated_at),
	};
}

/** One item that can't be read doesn't stop the others. It is listed, so it isn't lost unseen. */
function readableItems(
	target: SnapshotTarget,
	items: SyncMemorySnapshotItem[],
): SyncMemorySnapshotItem[] {
	return items.filter((item) => {
		if (isReadableItem(item)) return true;
		noteUnappliedSnapshotItem(target.db, snapshotSource(target), listable(item), "unreadable");
		return false;
	});
}

/**
 * Checks every item before anything is written. A snapshot that replaces the stored copies is
 * refused as a whole for an item that can't be read, because it would remove the copy without
 * storing what the item says. A merge leaves such an item out and lists it.
 */
function validateSnapshotItems(
	items: SyncMemorySnapshotItem[],
	bootstrapScopeId: string | null,
	{ replaces }: { replaces: boolean },
): void {
	if (bootstrapScopeId === DEFAULT_SYNC_SCOPE_ID) throw new Error("scope_mismatch");
	for (const item of items) {
		if (!isReadableItem(item)) {
			if (replaces) throw new Error("snapshot_item_invalid");
			continue;
		}
		const payload = parseSnapshotPayload(item) ?? {};
		const payloadScopeId = normalizeBootstrapScopeId(payload.scope_id);
		if (!bootstrapScopeId) throw new Error("scope_mismatch");
		if (payloadScopeId && payloadScopeId !== bootstrapScopeId) {
			throw new Error("scope_mismatch");
		}
		// A private memory comes only through its author's personal Space.
		if (privatePayloadOutsidePersonalScope(bootstrapScopeId, payload)) {
			throw new Error("scope_mismatch");
		}
	}
}

/** The sessions one snapshot uses, by Project. Null means no Project, so it never equals a name. */
const bootstrapSessionCache = new Map<string | null, number>();

function ensureSessionForBootstrap(
	d: ReturnType<typeof drizzle>,
	updatedAt: string,
	project: string | null,
): number {
	const cached = bootstrapSessionCache.get(project);
	if (cached != null) return cached;

	const cwd = project ? `${SYNC_BOOTSTRAP_CWD_PREFIX}:${project}` : SYNC_BOOTSTRAP_CWD_PREFIX;
	// A session's Project can change while its cwd keeps the earlier name, so both must match.
	const namesProject = project
		? eq(schema.sessions.project, project)
		: isNull(schema.sessions.project);
	const existing = d
		.select({ id: schema.sessions.id })
		.from(schema.sessions)
		.where(and(eq(schema.sessions.cwd, cwd), namesProject))
		.limit(1)
		.get();
	if (existing) {
		bootstrapSessionCache.set(project, existing.id);
		return existing.id;
	}

	const rows = d
		.insert(schema.sessions)
		.values({
			started_at: updatedAt,
			cwd,
			project,
			user: "sync",
			tool_version: "bootstrap",
		})
		.returning({ id: schema.sessions.id })
		.all();
	const id = rows[0]?.id ?? 0;
	bootstrapSessionCache.set(project, id);
	return id;
}

function shouldReplaceExistingSnapshotRows(
	existingRows: ExistingSnapshotRow[],
	item: SyncMemorySnapshotItem,
): boolean {
	if (existingRows.length === 0) return true;
	// Mirror the canonical last-writer-wins clock used by incremental
	// replication: rev → updated_at → clock_device_id. Without the device-id
	// tie-break, an exact rev+timestamp tie that the snapshot should win would
	// be skipped here while the scoped cursor/baseline still advances, leaving
	// the stale local row with no later pull to correct it.
	return existingRows.every((row) => isNewerClock(itemClock(item), storedClock(row)));
}

const itemClock = (item: SyncMemorySnapshotItem): [number, string, string] => [
	item.clock_rev,
	item.clock_updated_at,
	item.clock_device_id,
];

const storedClock = (row: ExistingSnapshotRow): [number, string, string] => [
	typeof row.rev === "number" ? row.rev : 0,
	row.updated_at,
	clockDeviceIdFromMetadataJson(row.metadata_json),
];

interface SnapshotInsertResult {
	embeddable: boolean;
	memoryId: number;
	/** The person IDs that the item names. */
	named: Parameters<typeof recordSentPerson>[2];
	deletion?: Omit<Parameters<typeof retainSnapshotMoveDelete>[1], "peer">;
}

/** What the item sends, without secrets. */
function sentPayload({ scanner }: SnapshotTarget, item: SyncMemorySnapshotItem) {
	return redactMemoryFields(parseSnapshotPayload(item) ?? {}, scanner).target;
}

/** The fields as a change with the same payload has them. */
function asChangePayload(sent: Record<string, unknown>): MemoryPayload {
	const parsed = parseMemoryPayload({ op_id: "snapshot", payload_json: toJson(sent) }, []);
	if (!parsed) throw new Error("snapshot_item_invalid");
	return parsed;
}

const newProjectSession = (d: ReturnType<typeof drizzle>, project: string | null | undefined) =>
	ensureSessionForBootstrap(d, new Date().toISOString(), project?.trim() || null);

/** A memory without a visibility isn't sent from a personal Space, so there it stays without one. */
const missingVisibility = (scopeId: string | null) =>
	scopeId?.startsWith("personal:") ? null : "shared";

function insertSnapshotItem(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	bootstrapScopeId: string | null,
	evidence: AuthorEvidence | undefined,
): SnapshotInsertResult {
	const sent = sentPayload(target, item);
	const { db, d } = target;
	const scopeId = snapshotPayloadScopeId(sent, bootstrapScopeId);
	const isDeleted = item.op_type === "delete";
	const { metadata, deletion, named } = acceptedSnapshotEvidence(db, item, scopeId, sent);
	const payload = asChangePayload(isDeleted ? deletionFields(sent) : sent);

	const { lastInsertRowid } = d
		.insert(schema.memoryItems)
		.values({
			session_id: newProjectSession(d, payload.project),
			...newCopyColumns(
				{
					...payload,
					visibility: payload.visibility ?? missingVisibility(scopeId),
					workspace_id: payload.workspace_id ?? "shared:default",
					workspace_kind: payload.workspace_kind ?? "shared",
					origin_device_id: payload.origin_device_id ?? item.clock_device_id,
					trust_state: payload.trust_state ?? "trusted",
				},
				item,
				{ active: isDeleted ? 0 : 1, deletedAt: isDeleted ? item.clock_updated_at : null, scopeId },
			),
			...storedAuthor(db, item, evidence, metadata),
		})
		.run();

	const memoryId = Number(lastInsertRowid);
	indexReceivedCopy(db, memoryId, payload);
	const embeddable = !isDeleted && isEmbeddableSnapshotPayload(sent);
	return { embeddable, memoryId, deletion, named: { ...named, actorId: payload.actor_id } };
}

interface SnapshotTarget {
	db: Database;
	d: ReturnType<typeof drizzle>;
	peerDeviceId: string;
	scopeId: string | null;
	recordsReadSinceArrival: () => boolean;
	legacySourceScopes?: ReadonlySet<string>;
	verifiedSender?: { deviceId: string; pinnedFingerprint?: string };
	authorCheck?: AuthorCheckContext;
	whenListIsFull?: WhenListIsFull;
	rereadsBlockedDeletions?: boolean;
	/** Decides about one item on what is stored now. Set while the author check is on. */
	decideAuthor?: (item: SyncMemorySnapshotItem) => AuthorDecision;
	/** Who vouches for each item that passed the author check. */
	vouched: Map<SyncMemorySnapshotItem, AuthorEvidence>;
	/** An item that passed the check at the start didn't pass it when it came to be written. */
	refusedWhileWriting: boolean;
	/** What the author check took out, recorded in one call when the transaction ends. */
	refusals: SnapshotRefusals;
	scanner: SecretScanner;
	result: BootstrapResult;
	moves: ReturnType<typeof projectMovePairs>;
	legacyMoves: CrossScopeSnapshotContext;
	omittedMoveOrigins: CrossScopeSnapshotContext;
	/** Placements of the copies the items can replace, read before any copy is removed. */
	placements: Map<string, StoredPlacement>;
	/** Updates whose version can't be read. They store nothing. */
	refused: Set<SyncMemorySnapshotItem>;
	/** Copies that a merge marked deleted where they are, with the time each now has. */
	deactivated: Array<{ id: number; updatedAt: string }>;
	/** New rows with a text, which have no vectors yet. */
	added: number[];
	/** Copies that a merge updated where they are. */
	updated: number[];
	/** Copies that a merge deleted, whose vectors have to go too. */
	removed: number[];
	/** The memories whose copies a replacement keeps, because the text goes to the one picked here. */
	pickedKeys: Set<string>;
	/**
	 * When the copies that an item's new row replaces were set aside, by memory. Null when one of
	 * them was in use, and then the new row is too.
	 */
	replacedSetAside: Map<string, string | null>;
}

function snapshotTarget(
	db: Database,
	peerDeviceId: string,
	scopeId: string | null,
	scanner: SecretScanner,
	result: BootstrapResult,
	options?: BootstrapApplicationOptions,
	refusals: SnapshotRefusals = [],
): SnapshotTarget {
	return {
		db,
		d: drizzle(db),
		peerDeviceId,
		scopeId,
		recordsReadSinceArrival: options?.recordsReadSinceArrival ?? (() => false),
		legacySourceScopes: legacySourceTransportScopes(db, options?.legacySourceInbound?.scopeIds),
		verifiedSender: options?.legacySourceInbound?.verifiedSender,
		authorCheck: options?.authorCheck,
		whenListIsFull: options?.whenListIsFull,
		rereadsBlockedDeletions: options?.rereadsBlockedDeletions,
		vouched: new Map(),
		refusedWhileWriting: false,
		refusals,
		scanner,
		result,
		moves: projectMovePairs(db),
		legacyMoves: crossScopeSnapshotContext(db, peerDeviceId),
		omittedMoveOrigins: crossScopeSnapshotContext(db, peerDeviceId, "one-way"),
		placements: new Map(),
		refused: new Set(),
		deactivated: [],
		removed: [],
		added: [],
		updated: [],
		pickedKeys: new Set(),
		replacedSetAside: new Map(),
	};
}

function requireSnapshotCopyWrites(
	target: SnapshotTarget,
	ids: number[],
	destination = target.scopeId,
	receipt?: LegacySourceReceiptPair,
): void {
	const selected = target.legacySourceScopes;
	if (!selected?.size) return;
	requireSnapshotWriteScope(target.scopeId, destination, selected);
	if (!ids.length) return;
	const scopes = target.db
		.prepare<[string], string | null>(
			"SELECT DISTINCT scope_id FROM memory_items WHERE id IN (SELECT value FROM json_each(?))",
		)
		.pluck()
		.all(JSON.stringify(ids));
	for (const scope of scopes) requireSnapshotWriteScope(target.scopeId, scope, selected, receipt);
}

function requireSnapshotWriteScope(
	requested: string | null,
	written: string | null,
	selected: ReadonlySet<string>,
	receipt?: LegacySourceReceiptPair,
) {
	if (requested === written) return;
	// The requested scope was checked at transaction start. Crossing it needs separate proof.
	if (requested && selected.has(requested)) throw new TransferPausedError(requested);
	if (receipt && receipt.source === written && receipt.boundary === requested) return;
	if (written && selected.has(written)) throw new TransferPausedError(written);
}

function readSnapshotReceipt(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
): LegacySourceReceiptPair | undefined {
	const { db, scopeId, legacySourceScopes: selected, verifiedSender } = target;
	if (!selected?.size || !scopeId || selected.has(scopeId)) return;
	const payload = parseSnapshotPayload(item);
	const proof = snapshotMoveMetadata(payload?.metadata_json)[LEGACY_SOURCE_RECEIPT_FIELD];
	if (proof === undefined) return;
	const scopes = db
		.prepare<[string, string], string>(
			"SELECT DISTINCT scope_id FROM memory_items WHERE import_key = ? AND scope_id <> ?",
		)
		.pluck()
		.all(item.entity_id, scopeId);
	const [sourceScopeId, extra] = scopes.filter((scope) => selected.has(scope));
	if (!sourceScopeId) return;
	const author = verifiedSender?.deviceId;
	if (
		extra ||
		!author ||
		author !== target.peerDeviceId ||
		item.op_type !== "upsert" ||
		item.clock_device_id !== author ||
		payload?.origin_device_id !== author
	)
		throw new TransferPausedError(sourceScopeId);
	const receipt = requireLegacySourceReceipt(db, {
		sourceScopeId,
		destinationScopeId: scopeId,
		entityId: item.entity_id,
		authenticatedAuthor: author,
		proof,
	});
	requireLegacyReceiptScopeAuthorization(db, author, receipt, verifiedSender);
	return receipt;
}

/**
 * Whether this device's Project records leave an item out of a Space. Throws, which applies
 * nothing, while the records can't decide that for good: unconfirmed, or not read since it arrived.
 */
function recordsRefuseItem(
	rules: ProjectSpaceRules | null,
	item: SyncMemorySnapshotItem,
	{ scopeId, recordsReadSinceArrival }: Pick<SnapshotTarget, "scopeId" | "recordsReadSinceArrival">,
): boolean {
	const content = item.op_type === "upsert";
	// An item without a Project name is refused, also when this device holds a copy that has one.
	const decision = decideReceive(rules, {
		content,
		scopeId,
		project: content ? parseSnapshotPayload(item)?.project : null,
		recordsReadSinceArrival,
	});
	if (decision === "records_unconfirmed") throw new TransferPausedError(scopeId ?? "");
	if (decision === "records_outdated") throw new SnapshotRecordsOutdatedError(scopeId ?? "");
	return decision === "refuse";
}

/**
 * The items this device's Project records accept in the snapshot's Space (ADR 0009 Decision 5).
 * A deletion carries no content and always applies. Unconfirmed records pause the Space, so a
 * replacing snapshot never drops copies it could not check.
 */
function recordedSnapshotItems(
	target: SnapshotTarget,
	items: SyncMemorySnapshotItem[],
): SyncMemorySnapshotItem[] {
	const { scopeId } = target;
	const config = readCoordinatorSyncConfig();
	const rules = loadProjectSpaceRules(target.db, config);
	// Checked once for the Space, so a snapshot with nothing to check pauses too.
	if (
		snapshotArrivalWaits(target.db, scopeId, config) ||
		arrivalRefusal(rules, scopeId, null) === "unconfirmed"
	)
		throw new TransferPausedError(scopeId ?? "");
	return items.filter((item) => !recordsRefuseItem(rules, item, target));
}

/**
 * The updates whose version can't be read. A deletion always applies, so a memory never stays
 * because its deletion's version is unreadable.
 */
function unreadableUpdates(items: SyncMemorySnapshotItem[]): Set<SyncMemorySnapshotItem> {
	return new Set(
		items.filter((item) => item.op_type === "upsert" && readVersionClock(item) === null),
	);
}

/**
 * The items that can pass the author check, or every item while it's off. The others are recorded
 * as refused and listed, and nothing later sees them. Passing here isn't final. Null when the
 * sender isn't the peer the exchange started with, which refuses the whole snapshot.
 */
function vouchedSnapshotItems(
	target: SnapshotTarget,
	items: SyncMemorySnapshotItem[],
): SyncMemorySnapshotItem[] | null {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return items;
	const { db, authorCheck, peerDeviceId } = target;
	if (authorCheck?.sender.deviceId !== peerDeviceId) return null;
	const decide = authorDecisions(db, authorCheck);
	if (!decide) return null;
	target.result.authorRefusals = 0;
	target.decideAuthor = (item) =>
		decide({
			entityId: item.entity_id,
			claimedOriginDeviceId: claimedMemoryOrigin(item.payload_json),
		});
	const refused: RefusedSnapshotItem[] = [];
	const vouched = items.filter((item) => {
		const reason = authorRefusal(target, item);
		if (reason) refused.push({ item, reason });
		return !reason;
	});
	refuseSnapshotItems(target, refused);
	return vouched;
}

/** Why the item doesn't pass the author check now, or null. Keeps who vouches for it. */
function authorRefusal(target: SnapshotTarget, item: SyncMemorySnapshotItem): RefusalReason | null {
	const author = target.decideAuthor?.(item);
	if (!author) return null;
	if (author.accepted) {
		target.vouched.set(item, author);
		return null;
	}
	if (author.reason === "pairing_changed") throw new Error("memory_author_sender_changed");
	return author.reason;
}

/**
 * Decides again right before anything is written for the item, because an earlier item of the same
 * snapshot can change the answer for an ID that names no creator.
 */
function stillVouched(target: SnapshotTarget, item: SyncMemorySnapshotItem): boolean {
	const reason = authorRefusal(target, item);
	if (!reason) return true;
	target.refused.delete(item);
	target.refusedWhileWriting = true;
	refuseSnapshotItems(target, [{ item, reason }]);
	return false;
}

const textOrEmpty = (value: unknown) => (typeof value === "string" ? value : "");

type SnapshotRefusals = Parameters<typeof recordRefusedChanges>[2][number][];

/** A snapshot's transaction, which ends by recording what the author check took out of it. */
function recordingAuthorRefusals(
	db: Database,
	{ peerDeviceId, result }: { peerDeviceId: string; result: BootstrapResult },
	apply: (refusals: SnapshotRefusals) => void,
) {
	return db.transaction(() => {
		const refusals: SnapshotRefusals = [];
		apply(refusals);
		if (refusals.length > 0)
			result.authorRefusals = recordRefusedChanges(db, peerDeviceId, refusals);
	});
}

interface RefusedSnapshotItem {
	item: SyncMemorySnapshotItem;
	reason: RefusalReason;
}

function refuseSnapshotItems(target: SnapshotTarget, refused: RefusedSnapshotItem[]): void {
	const { db, scopeId } = target;
	// An item for a memory retired here is dropped without a trace, whoever wrote it.
	const traced = refused.filter(
		({ item }) => retirementSnapshotItems(db, [item], scopeId).length > 0,
	);
	target.refusals.push(
		...traced.map(({ item, reason }) => ({ change: { ...item, scope_id: scopeId }, reason })),
	);
	const localDeviceId = target.authorCheck?.localDeviceId;
	for (const { item } of traced) {
		if (repeatsHeldMemory(db, { ...item, scope_id: scopeId }, localDeviceId)) continue;
		noteUnappliedSnapshotItem(db, snapshotSource(target), listable(item), "author_not_checked");
	}
}

/** Null when the snapshot is refused as a whole, because its sender isn't known. */
function snapshotItemsForApply(
	target: SnapshotTarget,
	items: SyncMemorySnapshotItem[],
	{ receiptsAtWrite = false } = {},
) {
	const vouched = vouchedSnapshotItems(target, readableItems(target, items));
	if (!vouched) return null;
	const allowed = recordedSnapshotItems(
		target,
		retirementSnapshotItems(target.db, vouched, target.scopeId),
	);
	target.refused = unreadableUpdates(allowed);
	const eligible = allowed.filter((item) => !target.refused.has(item));
	target.placements = storedPlacements(
		target.db,
		target.scopeId,
		eligible.map(({ entity_id }) => entity_id),
	);
	const receiptKeys: string[] = [];
	if (target.legacySourceScopes?.size && !receiptsAtWrite) {
		for (const item of allowed) {
			if (readSnapshotReceipt(target, item)) receiptKeys.push(item.entity_id);
		}
	}
	return { allowed, eligible, receiptKeys, refusedAny: vouched.length < items.length };
}

/**
 * The items a replacement applies, or null with the reason in the result. A refused item replaces
 * nothing, so what the Space holds must not be deleted for it.
 */
function replacementSnapshotItems(target: SnapshotTarget, items: SyncMemorySnapshotItem[]) {
	const checked = snapshotItemsForApply(target, items);
	if (!checked) {
		target.result.error = SENDER_UNKNOWN_ERROR;
		return null;
	}
	const { db, scopeId } = target;
	const holdsMemories = scopeId !== null && hasLocalRowsInScope(db, scopeId);
	if (checked.refusedAny && holdsMemories) {
		target.result.error = MEMORIES_APPEARED_ERROR;
		return null;
	}
	return { ...checked, holdsMemories };
}

/** The items a merge applies, or null with the reason in the result. */
function mergedSnapshotItems(target: SnapshotTarget, items: SyncMemorySnapshotItem[]) {
	// The author check can still take an item out when it's written, and its receipt with it.
	const receiptsAtWrite = MEMORY_AUTHOR_CHECK_ENABLED;
	const checked = snapshotItemsForApply(target, items, { receiptsAtWrite });
	if (!checked) target.result.error = SENDER_UNKNOWN_ERROR;
	return checked;
}

function replaceHeldItems(
	target: SnapshotTarget,
	{ allowed, holdsMemories }: { allowed: SyncMemorySnapshotItem[]; holdsMemories: boolean },
	held: Set<string>,
): number {
	const embeddableApplied = replaceSnapshotItems(target, allowed, held);
	if (holdsMemories && target.refusedWhileWriting) throw new RefusedWhileReplacing();
	return embeddableApplied;
}

/** Runs a replacement's transaction. One that had to be undone reports why. */
function runReplacement(db: Database, apply: () => void, result: BootstrapResult): BootstrapResult {
	try {
		recordingUnapplied(db, apply);
		return result;
	} catch (error) {
		if (!(error instanceof RefusedWhileReplacing)) throw error;
		return { ...newBootstrapResult(), error: MEMORIES_APPEARED_ERROR };
	}
}

/** Undoes a replacement that had deleted memories when one of its items was refused. */
class RefusedWhileReplacing extends Error {}

/** The creator's own version of a memory, sent by the creator. Only that sets a placement. */
function isCreatorsVersion(target: SnapshotTarget, item: SyncMemorySnapshotItem): boolean {
	const devices = [target.peerDeviceId, item.clock_device_id];
	return item.op_type === "upsert" && allAreCreator(target.db, item.entity_id, devices);
}

const itemPlacementId = (item: SyncMemorySnapshotItem) =>
	namedPlacementId(parseSnapshotPayload(item));

function snapshotSource({
	peerDeviceId,
	scopeId,
}: Pick<SnapshotTarget, "peerDeviceId" | "scopeId">) {
	return { peerDeviceId, stream: scopeId ?? "", path: "snapshot" as const };
}

const listLeftOut = (
	target: SnapshotTarget,
	items: SyncMemorySnapshotItem[],
	reason: UnappliedReason,
) =>
	listUnappliedSnapshotItems(
		target.db,
		snapshotSource(target),
		items,
		reason,
		target.whenListIsFull,
	);

/**
 * Leaves out the memories for which a snapshot can't tell which copy keeps a placement, and returns
 * the rest. A snapshot removes stored rows and adds new ones, and a new row takes over the placement
 * of the one it replaces. That is clear only between one stored copy and one item. Without a
 * placement ID there is nothing to confuse.
 *
 * The snapshot moves the read position past what it leaves out, so those memories are listed in its
 * own transaction. If they can't be listed, the whole snapshot is refused and this returns null.
 */
function withoutUnclearPlacements<T extends CheckedSnapshotItems>(
	target: SnapshotTarget,
	resetInfo: SyncResetRequired,
	checked: T,
	options: { replaces: boolean },
): (T & { leftOutKeys: string[] }) | null {
	const leftOut = keysWithUnclearPlacement(target, checked.eligible, options);
	const [firstKey] = leftOut;
	if (firstKey === undefined) return { ...checked, leftOutKeys: [] };
	// Every item of such a memory, because each of them is left out.
	const unclear = checked.eligible.filter(({ entity_id }) => leftOut.has(entity_id));
	const { db, result } = target;
	if (!listLeftOut(target, unclear, "unclear_placement")) {
		result.error = COPY_UNCLEAR_ERROR;
		noteRefusedSnapshot(db, snapshotSource(target), resetInfo, firstKey);
		return null;
	}
	const isClear = ({ entity_id }: SyncMemorySnapshotItem) => !leftOut.has(entity_id);
	return {
		...checked,
		allowed: checked.allowed.filter(isClear),
		eligible: checked.eligible.filter(isClear),
		leftOutKeys: [...leftOut],
	};
}

interface CheckedSnapshotItems {
	allowed: SyncMemorySnapshotItem[];
	/** Those of them with a version that can be read. */
	eligible: SyncMemorySnapshotItem[];
}

/**
 * The memories to leave out. A snapshot that replaces the stored copies can't tell two items of one
 * memory apart either. A merge puts items in one at a time, so there the later one takes over from
 * the one before it, as long as only one copy is stored. The author's own deletion removes every
 * copy, so it doesn't matter which one keeps the placement.
 */
function keysWithUnclearPlacement(
	target: SnapshotTarget,
	items: SyncMemorySnapshotItem[],
	{ replaces }: { replaces: boolean },
): Set<string> {
	const repeatedItems = replaces ? repeatedKeys(items) : new Set<string>();
	const unclear = items.filter((item) => {
		const stored = target.placements.get(item.entity_id);
		const repeated = repeatedItems.has(item.entity_id);
		if ((stored?.copies ?? 0) < 2 && !repeated) return false;
		if (!repeated && deletesEveryCopy(target, item)) return false;
		if (!repeated && goesToPickedCopy(target, item)) return false;
		if (stored?.placementId) return true;
		return itemPlacementId(item) !== null && isCreatorsVersion(target, item);
	});
	return new Set(unclear.map(({ entity_id }) => entity_id));
}

/**
 * Whether the item is a deletion that the memory's author wrote and sent, newer than every copy in
 * the Space. A device leaves out of its snapshots a memory that it stores twice in the Space, so
 * the author has no other copy there.
 */
function deletesEveryCopy(target: SnapshotTarget, item: SyncMemorySnapshotItem): boolean {
	const { db, d, scopeId, peerDeviceId } = target;
	if (item.op_type !== "delete" || !scopeId) return false;
	if (!allAreCreator(db, item.entity_id, [peerDeviceId, item.clock_device_id])) return false;
	const payload = parseSnapshotPayload(item) ?? {};
	if (snapshotDeletionEvidence(db, item, scopeId, payload).kind !== "deleted") return false;
	const inSpace = eq(schema.memoryItems.scope_id, scopeId);
	return shouldReplaceExistingSnapshotRows(copiesInSyncScope(d, item.entity_id, inSpace), item);
}

/**
 * Whether the item goes to the copy that the person picked here. Then only that copy's placement
 * counts, whatever the copies that were set aside have.
 */
function goesToPickedCopy(target: SnapshotTarget, item: SyncMemorySnapshotItem): boolean {
	if (!target.scopeId || item.op_type !== "upsert" || followsOldMove(target, item)) return false;
	const localDeviceId = target.authorCheck?.localDeviceId ?? "";
	const op = asOp(target, item);
	return pickedCopyForText(target.db, op, changeSource(target), localDeviceId) !== null;
}

/** The memories of which a replacement keeps every copy, and updates the picked one in place. */
function keysForPickedCopies(target: SnapshotTarget, items: SyncMemorySnapshotItem[]): Set<string> {
	const repeated = repeatedKeys(items);
	const picked = items.filter(
		(item) => !repeated.has(item.entity_id) && goesToPickedCopy(target, item),
	);
	return new Set(picked.map(({ entity_id }) => entity_id));
}

/** The memories that a snapshot names more than once. */
function repeatedKeys(items: SyncMemorySnapshotItem[]): Set<string> {
	const seen = new Set<string>();
	const repeated = new Set<string>();
	for (const { entity_id: key } of items) (seen.has(key) ? repeated : seen).add(key);
	return repeated;
}

/** Gives a new row the placement that its creator names, or else that of the row it replaced. */
function settleSnapshotPlacement(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	memoryId: number,
): void {
	const { db, placements } = target;
	const replaced = placements.get(item.entity_id);
	const named = itemPlacementId(item);
	if (!replaced && !named) return;
	const updated = replaced?.memoryId === memoryId;
	const removed = replaced && storedPlacementId(db, replaced.memoryId) === null;
	const inherited = updated || removed ? replaced.placementId : null;
	const placementId = isCreatorsVersion(target, item) ? named : inherited;
	if (placementId || updated) storePlacementId(db, memoryId, placementId);
	// A merge can replace this row in turn with a later item.
	placements.set(item.entity_id, { copies: 1, memoryId, placementId });
}

/**
 * The memories that a Space shares before a replacement clears it. An item for one of them takes its
 * place, so it isn't an addition that can be left out.
 */
function hasSnapshotMoves(target: SnapshotTarget): boolean {
	return target.moves.some(
		({ source, boundary }) => source === target.scopeId || boundary === target.scopeId,
	);
}

function heldKeys(target: SnapshotTarget): Set<string> {
	if (!target.scopeId) return new Set();
	return new Set(
		target.db
			.prepare(`SELECT DISTINCT import_key FROM memory_items
	 WHERE scope_id = ? AND import_key IS NOT NULL AND COALESCE(visibility, '') != 'private'`)
			.pluck()
			.all(target.scopeId) as string[],
	);
}

/** Notes which copies were set aside or in use in a Space, before a replacement clears it. */
function noteClearedSetAside({ db, replacedSetAside }: SnapshotTarget, scopeId: string): void {
	const rows = db
		.prepare(`SELECT import_key AS key,
				CASE COUNT(set_aside_at) WHEN COUNT(*) THEN MAX(set_aside_at) END AS at
			FROM memory_items
			LEFT JOIN memory_copy_identities ON memory_id = id
			LEFT JOIN memory_copies_set_aside USING (copy_id)
			WHERE scope_id = ? AND COALESCE(visibility, '') <> 'private'
				AND import_key IN (SELECT import_key FROM memory_copies_set_aside
					JOIN memory_copy_identities USING (copy_id)
					JOIN memory_items ON id = memory_id)
			GROUP BY import_key`)
		.all(scopeId) as Array<{ key: string; at: string | null }>;
	for (const { key, at } of rows) replacedSetAside.set(key, at);
}

/**
 * Whether an old move between Spaces decides about the item: one with a record, or a transfer that
 * hasn't finished. A change's rules could undo the first and would pause the second.
 */
function followsOldMove(target: SnapshotTarget, item: SyncMemorySnapshotItem): boolean {
	const { d, scopeId, legacyMoves, legacySourceScopes } = target;
	if (!scopeId) return false;
	if (!hasSnapshotMoves(target) && legacyMoves.links(item, scopeId)) return true;
	if (!legacySourceScopes?.size) return false;
	const copies = d
		.select({ scopeId: schema.memoryItems.scope_id })
		.from(schema.memoryItems)
		.where(eq(schema.memoryItems.import_key, item.entity_id))
		.all();
	return copies.some(
		(copy) =>
			copy.scopeId !== null && copy.scopeId !== scopeId && legacySourceScopes.has(copy.scopeId),
	);
}

function legacyMovePlan(target: SnapshotTarget, item: SyncMemorySnapshotItem) {
	return target.scopeId && !hasSnapshotMoves(target)
		? target.legacyMoves.decide(item, target.scopeId)
		: null;
}

/** Whether adding the item would undo what the user did to the copy that is here. */
function olderThanOwnCopy(db: Database, item: SyncMemorySnapshotItem): boolean {
	const clock = item.op_type === "upsert" ? readVersionClock(item) : null;
	return clock !== null && olderThanPrivateOrMovedCopy(db, { key: item.entity_id, clock });
}

function applyLegacySnapshotItem(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	hadCopy: boolean,
	existingIds: number[] = [],
): number {
	// Asked before any copy is removed, so a stored copy stays when the item is left out.
	if (deletedBeforeSnapshotItem(target.db, item, target.scopeId)) return 0;
	const plan = legacyMovePlan(target, item);
	if (plan?.kind === "keep_existing" && !hadCopy) return 0;
	// A recorded move between Spaces also decides about copies elsewhere.
	if (
		plan?.kind !== "replace" &&
		!hadCopy &&
		existingIds.length === 0 &&
		olderThanOwnCopy(target.db, item)
	) {
		endSkippedEntry(target, item);
		return 0;
	}
	const replaced = plan?.kind === "replace" ? plan.memoryIds : [];
	const deletions = [...replaced, ...existingIds];
	requireSnapshotCopyWrites(target, deletions);
	if (deletions.length > 0 && target.replacedSetAside.get(item.entity_id) !== null)
		target.replacedSetAside.set(item.entity_id, allSetAsideAt(target.db, deletions));
	removeCopies(target, deletions);
	// A deletion is stored as an empty deleted row, also when the Space holds only a private copy that
	// stays. Without the row, an older text in a later snapshot would be added to the Space again.
	return addSnapshotItem(target, item, plan?.kind === "replace" ? plan.originDeviceId : null);
}

/** Keeps the creating device of a copy the item replaces, when the item does not name one. */
function withReplacedOrigin(
	item: SyncMemorySnapshotItem,
	replacedOriginDeviceId: string | null,
): SyncMemorySnapshotItem {
	const payload = replacedOriginDeviceId ? parseSnapshotPayload(item) : null;
	if (!payload || typeof payload.origin_device_id === "string") return item;
	return {
		...item,
		payload_json: JSON.stringify({ ...payload, origin_device_id: replacedOriginDeviceId }),
	};
}

/** What a written copy records about where it came from. */
function settleSnapshotCopy(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	written: {
		memoryId: number;
		scopeId: string | null;
		named: SnapshotInsertResult["named"];
		coversCopy: boolean;
	},
): void {
	const { db, peerDeviceId } = target;
	const { memoryId, scopeId, named, coversCopy } = written;
	const evidence = target.vouched.get(item);
	if (evidence) recordSentPerson(db, memoryId, named);
	// A placement is a stay in the snapshot's Space, and a boundary move can file the row in another.
	if (scopeId === target.scopeId) settleSnapshotPlacement(target, item, memoryId);
	recordForeignMemoryRevision(db, item.entity_id, "bootstrap");
	target.result.applied++;
	recordSnapshotReceipt(db, peerDeviceId, item, target.scopeId);
	endAddedEntry(target, item, scopeId);
	// Last, because a later write to the copy ends the evidence.
	const deletion = item.op_type !== "upsert";
	if (evidence) recordReceivedEvidence(db, memoryId, evidence, { coversCopy, deletion });
	if (!deletion) keepWriterStatement(db, memoryId, item, { senderDeviceId: peerDeviceId, scopeId });
}

/** Inserts one item and records its receipt. Returns 1 when the new row can be embedded. */
function addSnapshotItem(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	replacedOriginDeviceId: string | null,
	scopeId = target.scopeId,
): number {
	const evidence = target.vouched.get(item);
	const inserted = insertSnapshotItem(
		target,
		withReplacedOrigin(item, replacedOriginDeviceId),
		scopeId,
		evidence,
	);
	if (scopeId && inserted.deletion) {
		const origin = replacedOriginDeviceId
			? parseSnapshotPayload(item)?.origin_device_id
			: inserted.deletion.origin;
		retainSnapshotMoveDelete(target.db, {
			...inserted.deletion,
			origin,
			peer: target.peerDeviceId,
		});
	}
	const setAsideAt = target.replacedSetAside.get(item.entity_id);
	if (setAsideAt) setCopyAside(target.db, inserted.memoryId, setAsideAt);
	settleSnapshotCopy(target, item, { ...inserted, scopeId, coversCopy: true });
	if (!inserted.embeddable) return 0;
	target.added.push(inserted.memoryId);
	return 1;
}

/** Ends the entries of an item that was just added to `scopeId`, or whose deletion was. */
function endAddedEntry(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	scopeId: string | null,
): void {
	if (item.op_type === "delete") endDeletedEntries(target, item);
	else endArrivedMove(target.db, { peerDeviceId: target.peerDeviceId, scopeId }, item);
}

/** Ends the entries of a deletion that was just applied, and of the versions that it deleted. */
function endDeletedEntries(target: SnapshotTarget, item: SyncMemorySnapshotItem): void {
	endSkippedEntry(target, item);
	endDeleted(target.db, { peerDeviceId: target.peerDeviceId, scopeId: target.scopeId }, item);
}

/** Ends the entries of an item that the author check let through and that is here already. */
function endSkippedEntry(target: SnapshotTarget, item: SyncMemorySnapshotItem): void {
	if (!target.vouched.has(item) || target.refused.has(item)) return;
	const { db, peerDeviceId, scopeId } = target;
	endAlreadyHere(db, { peerDeviceId, scopeId }, item);
}

/** As `mergeOrdinarySnapshotItem`, with what a deletion row also has to list. */
function mergeUnmovedItem(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	scope: SQL | undefined,
	ordinary: boolean,
): number {
	const merge = () => mergeOrdinarySnapshotItem(target, item, scope, ordinary);
	return item.op_type === "delete" ? mergeDeletionRow(target, item, merge) : merge();
}

/** Merges one item that no boundary move takes. Returns 1 when a new row can be embedded. */
function mergeOrdinarySnapshotItem(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	scope: SQL | undefined,
	ordinary: boolean,
): number {
	if (item.op_type === "upsert" && !followsOldMove(target, item)) return mergeText(target, item);
	const stored = ordinarySnapshotCopies(target, item, scope, ordinary);
	const deleted = item.op_type === "delete" ? mergeDeletionElsewhere(target, item, stored) : null;
	if (deleted !== null) return deleted;
	if (!shouldReplaceExistingSnapshotRows(stored, item)) {
		if (item.op_type === "delete") recordOlderDeletion(target, item, stored);
		endSkippedEntry(target, item);
		return 0;
	}
	const moves = legacyMovePlan(target, item)?.kind === "replace";
	const [only, ...others] = stored;
	if (!moves && only && others.length === 0 && deletesCopyInPlace(target, item)) {
		deactivateSnapshotCopy(target, item, only);
		return 0;
	}
	if (item.op_type === "upsert" && stored.length > 0 && lacksText(parseSnapshotPayload(item))) {
		noteUnappliedSnapshotItem(target.db, snapshotSource(target), item, "without_text");
		return 0;
	}
	const updates = item.op_type === "upsert" && !moves && only && others.length === 0;
	if (updates && !deletedBeforeSnapshotItem(target.db, item, target.scopeId)) {
		requireSnapshotCopyWrites(target, [only.id]);
		return updateSnapshotCopy(target, item, only);
	}
	const ids = stored.map((row) => row.id);
	return applyLegacySnapshotItem(target, item, stored.length > 0, ids);
}

/**
 * Merges a deletion whose Space holds no shared text of the memory, but at most a private one or
 * the empty rows that keep earlier deletions. Null when no other copy is meant.
 */
function mergeDeletionElsewhere(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	stored: ExistingSnapshotRow[],
): number | null {
	const { db, scopeId, authorCheck } = target;
	if (!scopeId || !authorCheck || hasSnapshotMoves(target) || followsOldMove(target, item))
		return null;
	const evidence = snapshotDeletionEvidence(db, item, scopeId, parseSnapshotPayload(item) ?? {});
	const rowIds = stored.map(({ id }) => id);
	const placed = placeArrivingDeletion(db, asOp(target, item), changeSource(target), {
		localDeviceId: authorCheck.localDeviceId,
		shared: rowIds,
		namesDeletion:
			evidence.kind === "deleted" && Boolean(target.vouched.get(item)?.creatorDeviceId),
	});
	if (placed.kind === "none") return null;
	const only = placed.kind === "only";
	// The removed copy's own row wouldn't pass the deletion on to every peer that an empty one reaches:
	// a private row is never sent, and one from another Space keeps a Project that a peer may exclude.
	if (only || shouldReplaceExistingSnapshotRows(stored, item))
		applyLegacySnapshotItem(target, item, true, only ? [placed.id, ...rowIds] : rowIds);
	// Last, because storing the row ends the entry of the deletion.
	if (!only) noteUnappliedSnapshotItem(db, snapshotSource(target), item, "copies_not_settled");
	return 0;
}

/** Records the author's deletion of an older version than the stored one, as a change does. */
function recordOlderDeletion(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	stored: ExistingSnapshotRow[],
): void {
	if (!stored.some((row) => isNewerClock(storedClock(row), itemClock(item)))) return;
	const { db, scopeId, peerDeviceId } = target;
	const payload = parseSnapshotPayload(item) ?? {};
	const { deletion } = acceptedSnapshotEvidence(db, item, scopeId, payload);
	if (deletion) retainSnapshotMoveDelete(db, { ...deletion, peer: peerDeviceId });
}

/** Lists what a merge leaves out. The read position moves past it, so it never goes unlisted. */
function listOrUndo(
	target: SnapshotTarget,
	items: SyncMemorySnapshotItem[],
	reason: UnappliedReason,
): void {
	const [first] = items;
	if (first && !listLeftOut(target, items, reason)) throw new TextNotListed(first.entity_id);
}

/**
 * Lists what a merge skipped without an entry before. A full list only marks that there is more, so
 * these never stop a merge that went through before.
 */
function listSkipped(
	target: SnapshotTarget,
	items: SyncMemorySnapshotItem[],
	reason: UnappliedReason,
): void {
	listOrUndo({ ...target, whenListIsFull: "mark" }, items, reason);
}

/**
 * Whether the row deletes a memory of which a copy is stored that its sender may not write. As a
 * change, that deletion is refused as a whole.
 */
function deletesUnsharedCopy(target: SnapshotTarget, item: SyncMemorySnapshotItem): boolean {
	if (item.op_type !== "delete" || !target.scopeId) return false;
	const payload = parseSnapshotPayload(item) ?? {};
	// The old side of a move deletes nothing.
	const { kind } = snapshotDeletionEvidence(target.db, item, target.scopeId, payload);
	if (kind === "retracted") return false;
	return isRefusedOverStaleCopy(target.db, asOp(target, item), changeSource(target));
}

/** Merges the row of a deletion, and lists it while a copy that it should remove stays. */
function mergeDeletionRow(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	merge: () => number,
): number {
	const { db, scopeId } = target;
	const source = snapshotSource(target);
	// An entry that already says "stored twice" goes on only while the row changes nothing here.
	const isHere = isLiveHere(db, item.entity_id, scopeId);
	const wasListed = listedDeletions(db, source, item.entity_id).some(
		(entry) => entry.reason === "copy_in_unshared_space" || !isHere,
	);
	if (scopeId && deletesUnsharedCopy(target, item)) {
		const merged = mergeIntoStoredCopy(target, item, scopeId, merge);
		// After the merge, which ends the entries that this Space no longer needs.
		const held = listedDeletions(db, source, item.entity_id).some(
			(entry) => entry.current && entry.reason === "copy_in_unshared_space",
		);
		if (!held) listSkipped(target, [item], "copy_in_unshared_space");
		return merged;
	}
	const merged = merge();
	// A row removes a copy in another Space only when this device knows who made the memory. The
	// merge ends the entry also when a later start sends the row again, so it is listed anew.
	if (wasListed && isLiveElsewhere(db, item.entity_id, scopeId))
		listSkipped(target, [item], "copies_not_settled");
	return merged;
}

/**
 * A change of a deletion that a copy blocks is refused as a whole. A caller that reads the Space
 * again does the same where the Space has no copy: an empty copy would give the deletion two to
 * choose from once the block is gone. The deletion is recorded, so that older text stays out.
 */
function mergeIntoStoredCopy(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	scopeId: string,
	merge: () => number,
): number {
	const here = eq(schema.memoryItems.scope_id, scopeId);
	const storesRow = copiesInSyncScope(target.d, item.entity_id, here).length > 0;
	if (storesRow || !target.rereadsBlockedDeletions) return merge();
	const clock: MoveClock = [item.clock_rev, item.clock_updated_at, item.clock_device_id];
	const { db, peerDeviceId: sender } = target;
	recordDeletionWithoutRow(db, { key: item.entity_id, scopeId, clock, sender });
	return 0;
}

const isLiveHere = (db: Database, entityId: string, scopeId: string | null): boolean =>
	db
		.prepare(`SELECT 1 FROM memory_items
			WHERE import_key = ? AND scope_id IS ? AND active = 1`)
		.get(entityId, scopeId) !== undefined;

const isLiveElsewhere = (db: Database, entityId: string, scopeId: string | null): boolean =>
	db
		.prepare(`SELECT 1 FROM memory_items
			WHERE import_key = ? AND scope_id IS NOT ? AND active = 1`)
		.get(entityId, scopeId) !== undefined;

/** Undoes a merge that would leave out a text without listing it. */
class TextNotListed extends Error {
	constructor(readonly key: string) {
		super(COPY_UNCLEAR_ERROR);
	}
}

function removeCopies(target: SnapshotTarget, ids: readonly number[]): void {
	target.result.deleted += deleteStoredCopies(target.db, ids);
	target.removed.push(...ids);
}

/** The item as the change that would bring the same version. */
const asOp = ({ scopeId }: SnapshotTarget, item: SyncMemorySnapshotItem) => ({
	...item,
	op_id: "snapshot",
	entity_type: "memory_item",
	device_id: item.clock_device_id,
	created_at: item.clock_updated_at,
	scope_id: scopeId,
});

function changeSource({ peerDeviceId, authorCheck }: SnapshotTarget) {
	const pinnedFingerprint = authorCheck?.sender.fingerprint ?? undefined;
	const inboundScopeValidation = authorCheck ? { peerDeviceId, pinnedFingerprint } : null;
	return { activityPeerDeviceId: peerDeviceId, inboundScopeValidation };
}

function placeText(target: SnapshotTarget, item: SyncMemorySnapshotItem) {
	const localDeviceId = target.authorCheck?.localDeviceId ?? "";
	return placeArrivingText(target.db, asOp(target, item), changeSource(target), localDeviceId);
}

/** Merges a text into the copy that a change with the same text goes to. */
function mergeText(target: SnapshotTarget, item: SyncMemorySnapshotItem): number {
	const { db } = target;
	const placed = placeText(target, item);
	if (placed.kind === "refused") {
		listSkipped(target, [item], "copy_in_unshared_space");
		// A Space that already holds this version lost nothing.
		endSkippedEntry(target, item);
		return 0;
	}
	if (placed.kind === "left_out") {
		listOrUndo(target, [item], reasonBesideLostCopies(target, item, placed.reason));
		return 0;
	}
	if (placed.kind === "add") {
		requireSnapshotCopyWrites(target, []);
		return addSnapshotItem(target, item, null);
	}
	const copy = placed.kind === "update" ? snapshotCopy(target, placed.copyId) : undefined;
	if (placed.kind !== "update" || !copy || !shouldReplaceExistingSnapshotRows([copy], item)) {
		endSkippedEntry(target, item);
		return 0;
	}
	if (lacksText(parseSnapshotPayload(item))) {
		noteUnappliedSnapshotItem(db, snapshotSource(target), item, "without_text");
		return 0;
	}
	requireSnapshotCopyWrites(target, [copy.id, ...placed.replacedIds]);
	removeCopies(target, placed.replacedIds);
	return updateSnapshotCopy(target, item, copy);
}

/**
 * Whether the item deletes the stored copy where it is, as the deletion's op does. Only the
 * device that wrote the deletion can say so. Moving a memory to another Space writes a deletion
 * for the old one too, and a device that passes that on can't tell the two apart. The device
 * that moved it can: it took its own copy along, so its snapshot of the old Space has no item.
 * After any other deletion the text may not stay here, so a blank row replaces the copy.
 */
function deletesCopyInPlace(target: SnapshotTarget, item: SyncMemorySnapshotItem): boolean {
	if (item.op_type !== "delete" || item.clock_device_id !== target.peerDeviceId) return false;
	const payload = parseSnapshotPayload(item) ?? {};
	return snapshotDeletionEvidence(target.db, item, target.scopeId, payload).kind !== "retracted";
}

/** Marks the stored copy deleted at the item's revision. Its row, text and placement stay. */
function deactivateSnapshotCopy(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	copy: ExistingSnapshotRow,
): void {
	const { db, d, scopeId, peerDeviceId } = target;
	const { id, metadata_json } = copy;
	requireSnapshotCopyWrites(target, [id]);
	// From here on the other device's deletion is why the copy is inactive.
	const { deleted_at } = takeActivityLeftByAuthor(db, copy);
	const accepted = acceptedSnapshotEvidence(db, item, scopeId, parseSnapshotPayload(item) ?? {});
	const metadata = { ...fromJson(metadata_json), clock_device_id: item.clock_device_id };
	if (accepted.deletion) markProjectMoveDeletion(metadata, accepted.deletion.clock);
	d.update(schema.memoryItems)
		.set({
			active: 0,
			deleted_at: deleted_at ?? item.clock_updated_at,
			rev: item.clock_rev,
			updated_at: item.clock_updated_at,
			metadata_json: toJson(metadata),
		})
		.where(eq(schema.memoryItems.id, id))
		.run();
	// The op may never arrive, and the one that a backfill then writes must not pass for a change
	// made here.
	recordForeignCopyChange(db, id);
	recordForeignMemoryRevision(db, item.entity_id, "bootstrap");
	if (accepted.deletion) retainSnapshotMoveDelete(db, { ...accepted.deletion, peer: peerDeviceId });
	endDeletedEntries(target, item);
	target.deactivated.push({ id, updatedAt: item.clock_updated_at });
	target.result.applied++;
	recordSnapshotReceipt(db, peerDeviceId, item, scopeId);
}

/**
 * The session a stored copy goes to when a version names another Project than its session. Sync sends
 * a copy on under its session's Project, and to nobody when the two names differ (docs/adr/0011).
 */
function sessionOfNewProject({ db, d }: SnapshotTarget, id: number, project: string | undefined) {
	const current = db
		.prepare(`SELECT NULLIF(TRIM(s.project), '') FROM memory_items m
			JOIN sessions s ON s.id = m.session_id WHERE m.id = ?`)
		.pluck()
		.get(id);
	if (!project || project === current) return {};
	// An export names a session by its first memory, which can be this one.
	snapshotSessionExportKeysForMemoryIds(db, [id]);
	// The key is unique in a session, and is set again once the copy is written.
	return { session_id: newProjectSession(d, project), dedup_key: null };
}

/** Writes a newer text to the stored copy, as a change does. */
function updateSnapshotCopy(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	copy: ExistingSnapshotRow,
	scopeId = target.scopeId,
): number {
	const { db, d } = target;
	const { id, metadata_json } = copy;
	takeActivityLeftByAuthor(db, copy);
	const sent = sentPayload(target, item);
	const payload = asChangePayload(sent);
	const { metadata, named } = acceptedSnapshotEvidence(db, item, scopeId, sent);
	const evidence = target.vouched.get(item);
	const update = updateOfCopy(db, id, payload, evidence);
	releaseCollidingDedupKey(db, id, payload, 1);
	d.update(schema.memoryItems)
		.set({
			...sessionOfNewProject(target, id, payload.project?.trim()),
			rev: item.clock_rev,
			...updatedCopyColumns(payload, item.clock_updated_at, {
				active: 1,
				deletedAt: null,
				scopeId,
			}),
			...storedAuthor(db, item, evidence, keepImportMarker(metadata, metadata_json)),
		})
		.where(eq(schema.memoryItems.id, id))
		.run();
	indexReceivedCopy(db, id, payload);
	recordForeignCopyChange(db, id);
	settleSnapshotCopy(target, item, {
		memoryId: id,
		scopeId,
		named: { ...named, actorId: update.sentActorId },
		coversCopy: update.coversCopy,
	});
	target.updated.push(id);
	return 0;
}

/** Has the vectors of changed copies updated, and their missing ops prepared. */
function followUpChangedCopies(
	{ db, deactivated, added, updated, removed }: SnapshotTarget,
	mode: BootstrapApplicationOptions["vectorCatchUp"],
): void {
	const selectLive = db.prepare<
		[string],
		{ id: number; updatedAt: string }
	>(`SELECT id, updated_at AS updatedAt
		FROM memory_items WHERE id IN (SELECT value FROM json_each(?)) AND active = 1`);
	// A later item of the same snapshot can delete a copy that an earlier one added or updated.
	const live = selectLive.all(JSON.stringify(updated));
	const changedMemoryIds = live.map(({ id }) => id);
	const deleteMemoryIds = [...removed, ...deactivated.map(({ id }) => id)];
	if (mode === "changed") {
		const addedMemoryIds = selectLive.all(JSON.stringify(added)).map(({ id }) => id);
		queueVectorBackfillForReadPage(db, { addedMemoryIds, changedMemoryIds, deleteMemoryIds });
	} else {
		queueVectorBackfillForIncrementalSync(db, {
			upsertMemoryIds: changedMemoryIds,
			deleteMemoryIds,
		});
	}
	const [earliest] = [...live, ...deactivated].map(({ updatedAt }) => updatedAt).sort();
	if (earliest !== undefined) requestReplicationBackfillFrom(db, earliest);
}

function snapshotDeletionEvidence(
	db: Database,
	item: SyncMemorySnapshotItem,
	scopeId: string | null,
	payload: Record<string, unknown>,
) {
	return projectMoveDeletionEvidence(db, {
		source: "snapshot",
		key: item.entity_id,
		scopeId,
		origin: typeof payload.origin_device_id === "string" ? payload.origin_device_id : null,
		clock: [item.clock_rev, item.clock_updated_at, item.clock_device_id],
		metadata: snapshotMoveMetadata(payload.metadata_json),
		wireKind: payload.inactive_kind,
	});
}

function acceptedSnapshotEvidence(
	db: Database,
	item: SyncMemorySnapshotItem,
	scopeId: string | null,
	payload: Record<string, unknown>,
) {
	const sent = snapshotMoveMetadata(payload.metadata_json);
	const metadata =
		item.op_type === "delete"
			? snapshotMoveMetadata(deletionFields(payload).metadata_json)
			: { ...sent };
	// Keep the classification from this item, never the peer's copy of a stored clock.
	delete metadata.project_move_delete_clock;
	delete metadata.project_move_retraction_clock;
	metadata.clock_device_id = item.clock_device_id;
	const named = { actorId: payload.actor_id, metadata: sent };
	if (item.op_type !== "delete") return { metadata, named };
	const evidence = snapshotDeletionEvidence(db, item, scopeId, payload);
	if (evidence.kind === "retracted")
		markProjectMoveRetraction(metadata, [
			item.clock_rev,
			item.clock_updated_at,
			item.clock_device_id,
		]);
	if (evidence.kind !== "deleted") return { metadata, named };
	markProjectMoveDeletion(metadata, evidence.clock);
	const deletion = scopeId
		? { key: item.entity_id, scopeId, origin: payload.origin_device_id, clock: evidence.clock }
		: undefined;
	return { metadata, deletion, named };
}

function snapshotMoveOrigin(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	origin: unknown,
	shared: boolean,
): SnapshotMoveOrigin {
	if (shared && origin === undefined && target.scopeId)
		return target.omittedMoveOrigins.omittedOrigin(item, target.scopeId);
	return { kind: "apply", origin: typeof origin === "string" ? origin : null };
}

/** What the recorded Project moves say about an item. Null without any, "hold" when it stores nothing. */
function planSnapshotMove(target: SnapshotTarget, item: SyncMemorySnapshotItem) {
	if (!target.scopeId) return null;
	const receipt = readSnapshotReceipt(target, item);
	if (!receipt && !hasSnapshotMoves(target)) return null;
	const payload = parseSnapshotPayload(item);
	if (!payload) return "hold";
	const shared = syncVisibilityAllowed(payload);
	const attribution = snapshotMoveOrigin(target, item, payload.origin_device_id, shared);
	if (attribution.kind === "hold") return "hold";
	const { origin } = attribution;
	const arrival = describeMoveSnapshot(target.db, item, target.scopeId, {
		origin,
		shared,
		payload,
	});
	const plan = decideProjectMoveArrival(target.db, arrival, receipt ? [receipt] : target.moves);
	return { plan, receipt, sent: { payload, origin, shared } };
}

/** Null leaves a snapshot item on the ordinary snapshot path. */
function applyMoveSnapshotItem(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
): number | "ordinary" | null {
	const planned = planSnapshotMove(target, item);
	if (!planned) return null;
	if (planned === "hold") return 0;
	const { plan, receipt, sent } = planned;
	if (receipt && (!plan || plan.action === "ordinary"))
		throw new TransferPausedError(receipt.source);
	if (!plan) return null;
	if (plan.action === "ordinary") return plan.unattributed ? "ordinary" : null;
	if (movePlanRefused(target, item, plan)) return 0;
	requirePlannedSnapshotWrites(target, plan, receipt);
	return applyPlannedSnapshotMove(target, item, plan, sent);
}

/**
 * Whether a retained move plan may not run. An update whose version can't be read replaces and
 * moves no copy, so only a plan that removes copies runs for it. Otherwise the Project's record can
 * refuse the Space the plan writes the item into: the item was checked against the snapshot's own
 * Space, and the plan can name another one. As on the incremental path, a refused item writes
 * nothing, its plan's discards included.
 */
function movePlanRefused(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	plan: MoveArrivalPlan,
): boolean {
	if (target.refused.has(item) && plan.action !== "none") return true;
	return recordsRefuseItem(loadProjectSpaceRules(target.db), item, {
		scopeId: plan.scopeId,
		recordsReadSinceArrival: target.recordsReadSinceArrival,
	});
}

/** The reason to list for an item whose stored copy is unclear, or undefined when it isn't. */
function unclearReason(
	{ db, peerDeviceId, scopeId, authorCheck }: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	{ unclear }: MoveArrivalPlan,
) {
	if (!unclear) return undefined;
	const devices = [peerDeviceId, item.clock_device_id];
	const localDeviceId = authorCheck?.localDeviceId ?? "";
	return reasonForUnclearCopy(
		db,
		unclear,
		{ ...item, scope_id: scopeId },
		{ devices, localDeviceId },
	);
}

/**
 * The reason to list for a text that several copies could be meant by. After a choice, a device reads
 * again for a text that needed one, which the sender can see. So that is decided as for a change,
 * without the copies in Spaces that this device lost.
 */
function reasonBesideLostCopies(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	reason: UnappliedReason,
): UnappliedReason {
	const { db, authorCheck } = target;
	const lost = lostCopyIds(db, item.entity_id, authorCheck?.localDeviceId ?? "");
	if (lost.length === 0) return reason;
	const alone = decideWithoutCopies(db, lost, () => reasonToListText(target, item));
	return alone && unappliedOutcome(alone) === "waits" ? alone : "copies_not_settled";
}

/** Why a text would be listed as the copies are stored now, or undefined when one is clearly meant. */
function reasonToListText(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
): UnappliedReason | undefined {
	const planned = planSnapshotMove(target, item);
	if (planned === "hold") return undefined;
	if (planned?.plan && planned.plan.action !== "ordinary")
		return unclearReason(target, item, planned.plan);
	const placed = placeText(target, item);
	return placed.kind === "left_out" ? placed.reason : undefined;
}

function snapshotCopy({ d }: SnapshotTarget, id: number): ExistingSnapshotRow | undefined {
	const { active, deleted_at, rev, updated_at, metadata_json } = schema.memoryItems;
	return d
		.select({ id: schema.memoryItems.id, active, deleted_at, rev, updated_at, metadata_json })
		.from(schema.memoryItems)
		.where(eq(schema.memoryItems.id, id))
		.get();
}

function applyPlannedSnapshotMove(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	plan: MoveArrivalPlan,
	{
		payload,
		origin,
		shared,
	}: { payload: Record<string, unknown>; origin: string | null; shared: boolean },
): number {
	const discards = moveDiscards(target.db, item.entity_id, plan, {
		deviceId: target.peerDeviceId,
		localDeviceId: target.authorCheck?.localDeviceId ?? "",
	});
	target.result.deleted += discardSnapshotMoveCopies(target.db, discards);
	if (plan.action === "none") {
		const reason = plan.withoutText ? "without_text" : unclearReason(target, item, plan);
		if (reason) noteUnappliedSnapshotItem(target.db, snapshotSource(target), item, reason);
		else endSkippedEntry(target, item);
		return 0;
	}
	if (plan.action === "move") {
		keepMoveCopy(target.db, plan);
		return 0;
	}
	const metadata = snapshotMoveMetadata(payload.metadata_json);
	stampMoveMetadata(metadata, target.scopeId, plan.scopeId);
	payload.metadata_json = metadata;
	if (!shared && typeof payload.visibility !== "string") payload.visibility = "private";
	payload.origin_device_id = origin ?? "";
	const moved = { ...item, payload_json: toJson(payload) };
	const evidence = target.vouched.get(item);
	if (evidence) target.vouched.set(moved, evidence);
	const copy = plan.copyId !== null ? snapshotCopy(target, plan.copyId) : undefined;
	if (copy && item.op_type === "upsert")
		return updateSnapshotCopy(target, moved, copy, plan.scopeId);
	if (copy) {
		deleteMoveCopy(target.db, copy.id);
		target.result.deleted++;
	}
	return addSnapshotItem(target, moved, null, plan.scopeId);
}

function requirePlannedSnapshotWrites(
	target: SnapshotTarget,
	plan: MoveArrivalPlan,
	receipt?: LegacySourceReceiptPair,
) {
	const discards = plan.discardCopyIds ?? [];
	// A stale arrival can name a surviving copy and its scope without writing either.
	if (plan.action === "none") {
		requireSnapshotCopyWrites(target, discards, target.scopeId, receipt);
		return;
	}
	const ids = plan.copyId === null ? discards : [...discards, plan.copyId];
	requireSnapshotCopyWrites(target, ids, plan.scopeId, receipt);
}

function discardSnapshotMoveCopies(db: Database, ids: readonly number[]): number {
	for (const id of ids) deleteMoveCopy(db, id);
	return ids.length;
}

function snapshotMoveMetadata(raw: unknown): Record<string, unknown> {
	return raw && typeof raw === "object" && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: {};
}

function describeMoveSnapshot(
	db: Database,
	item: SyncMemorySnapshotItem,
	scopeId: string,
	{
		origin,
		shared,
		payload,
	}: {
		origin: string | null;
		shared: boolean;
		payload: Record<string, unknown>;
	},
): MoveArrival {
	const kind = item.op_type === "delete" ? "delete" : "upsert";
	const evidence = kind === "delete" ? snapshotDeletionEvidence(db, item, scopeId, payload) : null;
	return {
		key: item.entity_id,
		scopeId,
		origin,
		shared,
		kind,
		reassignmentBoundary:
			evidence?.kind === "retracted" ? evidence.marker?.new_scope_id : undefined,
		clock: [item.clock_rev, item.clock_updated_at, item.clock_device_id] as const,
		state: evidence?.kind ?? "live",
		lacksText: lacksText(payload),
	};
}

function clearScopedAckedCursor(db: Database, peerDeviceId: string, scopeId: string): void {
	asExchangeWrite(db, () =>
		drizzle(db)
			.update(schema.replicationCursorsV2)
			.set({ last_acked_cursor: null, updated_at: new Date().toISOString() })
			.where(
				and(
					eq(schema.replicationCursorsV2.peer_device_id, peerDeviceId),
					eq(schema.replicationCursorsV2.scope_id, scopeId),
				),
			)
			.run(),
	);
}

/** Inserts a replacing snapshot's items. Returns how many need embeddings. */
function replaceSnapshotItems(
	target: SnapshotTarget,
	items: Iterable<SyncMemorySnapshotItem>,
	held: Set<string>,
): number {
	let embeddableApplied = 0;
	for (const item of items) {
		if (!stillVouched(target, item)) continue;
		const moved = applyRedirectedSnapshotItem(target, item);
		if (typeof moved === "number") {
			embeddableApplied += moved;
			continue;
		}
		if (target.pickedKeys.has(item.entity_id)) {
			embeddableApplied += mergeText(target, item);
			continue;
		}
		// The reset held back keys covered by a move so we could check for a replay.
		const existingIds = resetHeldSnapshotCopies(target, item, moved === "ordinary").map(
			(row) => row.id,
		);
		embeddableApplied += applyLegacySnapshotItem(
			target,
			item,
			held.has(item.entity_id),
			existingIds,
		);
	}
	return embeddableApplied;
}

/**
 * Applies an item that a boundary move takes. Otherwise returns the move plan. A refused update
 * ends here and stores nothing, but keeps its turn: a recorded deletion can remove the copies of a
 * moved memory when any version of it arrives, and a later item in the page can hide that.
 */
function applyRedirectedSnapshotItem(target: SnapshotTarget, item: SyncMemorySnapshotItem) {
	if (!target.refused.has(item)) return applyMoveSnapshotItem(target, item);
	applyMoveSnapshotItem(target, item);
	return 0;
}

function resetHeldSnapshotCopies(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	ordinary: boolean,
) {
	if (!target.scopeId || !hasSnapshotMoves(target)) return [];
	return ordinarySnapshotCopies(
		target,
		item,
		eq(schema.memoryItems.scope_id, target.scopeId),
		ordinary,
	);
}

function ordinarySnapshotCopies(
	target: SnapshotTarget,
	item: SyncMemorySnapshotItem,
	scope: SQL | undefined,
	ordinary: boolean,
): ExistingSnapshotRow[] {
	const rows = copiesInSyncScope(target.d, item.entity_id, scope);
	const copies =
		!ordinary && hasSnapshotMoves(target) ? rows.filter(storedSyncVisibilityAllowed) : rows;
	if (item.op_type !== "upsert" || copies.length < 2) return copies;
	// A newer text doesn't remove a copy that was set aside, while there is another one to take it.
	const setAside = setAsideCopyIds(target.db, item.entity_id);
	const used = copies.filter(({ id }) => !setAside.includes(id));
	return used.length > 0 ? used : copies;
}

/**
 * Moves the replication cursor to a replacing snapshot's baseline. For scoped
 * null-baseline snapshots, baseline_cursor can be null; a hidden marker in the
 * scoped cursor row lets status tell "this peer/scope bootstrap completed without
 * a cursor boundary" from "this scope was never attempted".
 */
function advanceReplacedSnapshotBoundary(
	db: Database,
	peerDeviceId: string,
	resetInfo: SyncResetRequired,
	deviceAnswers?: DeviceAnswers,
): void {
	const { scope_id: scopeId, baseline_cursor: baseline } = resetInfo;
	if (!baseline && !scopeId) return;
	if (scopeId && !baseline) clearReplicationCursorLastApplied(db, peerDeviceId, scopeId);
	if (scopeId && baseline) clearScopedAckedCursor(db, peerDeviceId, scopeId);
	setReplicationCursor(
		db,
		peerDeviceId,
		{
			lastApplied: baseline,
			lastAcked: baseline ? undefined : SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
			deviceAnswers,
		},
		scopeId,
	);
}

/**
 * Apply a bootstrap snapshot to the local database, atomically replacing
 * synced memories in the requested scope with the snapshot contents.
 *
 * This runs in a single IMMEDIATE transaction:
 * 1. For an explicit scope, delete local shared-visibility memory_items in
 *    that scope (preserving private and other-scope rows). Unscoped bootstrap
 *    is non-destructive because its serving lane contains no regular rows.
 * 2. Insert all snapshot items (upsert handles tombstones via active/deleted_at)
 * 3. Update the replication cursor to baseline_cursor
 * 4. Bump the local generation + snapshot_id to match the peer
 */
export function applyBootstrapSnapshot(
	db: Database,
	peerDeviceId: string,
	items: SyncMemorySnapshotItem[],
	resetInfo: SyncResetRequired,
	scanner?: SecretScanner,
	options?: BootstrapApplicationOptions,
): BootstrapResult {
	const result = newBootstrapResult();
	// Bootstrap items are peer-authored content. Run them through the same
	// scanner as locally-authored writes; without this, a single bootstrap
	// from a misbehaving peer could re-populate the local store with secrets
	// the peer emitted before they ran scanner-aware versions.
	const activeScanner = scanner ?? new SecretScanner();
	const bootstrapScopeId = normalizeBootstrapScopeId(resetInfo.scope_id);
	validateSnapshotItems(items, bootstrapScopeId, { replaces: true });

	const apply = db.transaction((refusals: SnapshotRefusals) => {
		const refused = snapshotRefusal(db, bootstrapScopeId, options);
		if (refused) {
			result.error = refused;
			return;
		}
		if (bootstrapScopeId && awaitsRefile(db, bootstrapScopeId))
			throw new TransferPausedError(bootstrapScopeId);

		// 1. Delete local sync-eligible memories only for an explicit bootstrap scope.
		// - Only memories with import_key (i.e. previously synced) are deleted.
		// - Bootstrap for one Sharing domain must not wipe rows from another.
		// - Only explicitly private memories are preserved; NULL visibility is
		//   treated as sync-eligible (matching syncVisibilityAllowed semantics)
		//   to avoid leaving stale rows that could create duplicate import_keys.
		//   A recorded move also protects rows marked private in legacy metadata.
		// - A sync pass applies this only to a Space without such rows (its `refusal`).
		const target = snapshotTarget(
			db,
			peerDeviceId,
			bootstrapScopeId,
			activeScanner,
			result,
			options,
			refusals,
		);
		const replacement = replacementSnapshotItems(target, items);
		if (!replacement) return;
		const checked = withoutUnclearPlacements(target, resetInfo, replacement, { replaces: true });
		if (!checked) return;
		const { allowed, receiptKeys, leftOutKeys } = checked;
		const held = heldKeys(target);
		if (bootstrapScopeId) {
			// The move planner needs the existing destination clock even when the pair
			// comes from an item receipt rather than a recorded move.
			const moveKeys = hasSnapshotMoves(target)
				? allowed.map(({ entity_id }) => entity_id)
				: undefined;
			target.pickedKeys = keysForPickedCopies(target, allowed);
			noteClearedSetAside(target, bootstrapScopeId);
			result.deleted = deleteSyncedMemoriesInScope(db, bootstrapScopeId, {
				moveKeys,
				receiptKeys,
				leftOutKeys: [...leftOutKeys, ...target.pickedKeys],
			});
		}

		// 2. Insert snapshot items, grouping by project.
		bootstrapSessionCache.clear();

		const embeddableApplied = replaceHeldItems(target, checked, held);
		recordRefusedUpdates(db, target, target.refused);

		// 3. Update replication cursor to baseline_cursor.
		advanceReplacedSnapshotBoundary(db, peerDeviceId, resetInfo, options?.deviceAnswers);

		// 4. Bump local generation + snapshot_id to match the peer.
		setSyncResetState(
			db,
			{
				generation: resetInfo.generation,
				snapshot_id: resetInfo.snapshot_id,
				baseline_cursor: resetInfo.baseline_cursor,
			},
			resetInfo.scope_id,
		);

		finishSnapshot(target, embeddableApplied, options);
	});
	const recorded = recordingAuthorRefusals(db, { peerDeviceId, result }, apply);
	return runReplacement(db, () => recorded.immediate(), result);
}

function deleteSyncedMemoriesInScope(
	db: Database,
	scopeId: string,
	{
		moveKeys,
		receiptKeys,
		leftOutKeys,
	}: { moveKeys?: string[]; receiptKeys: string[]; leftOutKeys: string[] },
): number {
	const d = drizzle(db);
	const held = [...(moveKeys ?? receiptKeys), ...leftOutKeys];
	const candidates = and(
		isNotNull(schema.memoryItems.import_key),
		eq(schema.memoryItems.scope_id, scopeId),
		ne(sql`COALESCE(${schema.memoryItems.visibility}, '')`, "private"),
		held.length
			? sql`${schema.memoryItems.import_key} NOT IN (SELECT value FROM json_each(${JSON.stringify(held)}))`
			: undefined,
	);
	const affectedRows = moveKeys
		? d
				.select({ id: schema.memoryItems.id, ...storedSyncVisibilityFields })
				.from(schema.memoryItems)
				.where(candidates)
				.all()
				.filter(storedSyncVisibilityAllowed)
		: d.select({ id: schema.memoryItems.id }).from(schema.memoryItems).where(candidates).all();
	const ids = affectedRows.map(({ id }) => id);
	if (!ids.length) return 0;
	const deletePredicate = moveKeys
		? sql`${schema.memoryItems.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`
		: candidates;
	snapshotSessionExportKeysForMemoryIds(db, ids);
	// Any peer can have delivered one of these copies, so the exchange reads the Space from all again.
	readSpaceFromStart(db, scopeId);
	return d.delete(schema.memoryItems).where(deletePredicate).run().changes;
}

function advanceMergedSnapshotBoundary(
	db: Database,
	peerDeviceId: string,
	resetInfo: SyncResetRequired,
	options?: BootstrapApplicationOptions,
): void {
	if (options?.cursorPolicy === "preserve") return;
	if (resetInfo.baseline_cursor || resetInfo.scope_id) {
		if (resetInfo.scope_id && !resetInfo.baseline_cursor)
			clearReplicationCursorLastApplied(db, peerDeviceId, resetInfo.scope_id);
		if (resetInfo.scope_id && resetInfo.baseline_cursor)
			clearScopedAckedCursor(db, peerDeviceId, resetInfo.scope_id);
		setReplicationCursor(
			db,
			peerDeviceId,
			{
				lastApplied: resetInfo.baseline_cursor,
				lastAcked: resetInfo.baseline_cursor
					? undefined
					: SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
				deviceAnswers: options?.deviceAnswers,
			},
			resetInfo.scope_id,
		);
	}
	setSyncResetState(
		db,
		{
			generation: resetInfo.generation,
			snapshot_id: resetInfo.snapshot_id,
			baseline_cursor: resetInfo.baseline_cursor,
		},
		resetInfo.scope_id,
	);
}

/** Runs a merge. One that would leave out a text without listing it changes nothing. */
function runMerge(
	db: Database,
	merge: {
		source: Pick<SnapshotTarget, "peerDeviceId" | "scopeId">;
		resetInfo: SyncResetRequired;
		result: BootstrapResult;
	},
	apply: () => void,
): BootstrapResult {
	return recordingUnapplied(db, () => {
		try {
			apply();
			return merge.result;
		} catch (error) {
			if (!(error instanceof TextNotListed)) throw error;
			noteRefusedSnapshot(db, snapshotSource(merge.source), merge.resetInfo, error.key);
			return { ...newBootstrapResult(), error: error.message };
		}
	});
}

/**
 * Additively merge a peer snapshot into an already-populated scope.
 *
 * Unlike `applyBootstrapSnapshot`, this does not delete local imported rows that
 * are absent from the peer snapshot. It only inserts missing snapshot entities
 * or replaces stale copies of the same snapshot entity. Use this when a scoped
 * peer has no cursor yet but the receiver already has rows in that scope from
 * another source, making destructive bootstrap unsafe.
 * Source subsets must preserve the whole-scope cursor and reset boundary.
 */
export function mergeBootstrapSnapshot(
	db: Database,
	peerDeviceId: string,
	items: SyncMemorySnapshotItem[],
	resetInfo: SyncResetRequired,
	scanner?: SecretScanner,
	options?: BootstrapApplicationOptions,
): BootstrapResult {
	const result = newBootstrapResult();
	const activeScanner = scanner ?? new SecretScanner();
	const bootstrapScopeId = normalizeBootstrapScopeId(resetInfo.scope_id);
	validateSnapshotItems(items, bootstrapScopeId, { replaces: false });
	const mergeScopePredicate = bootstrapScopeId
		? eq(schema.memoryItems.scope_id, bootstrapScopeId)
		: or(
				isNull(schema.memoryItems.scope_id),
				eq(schema.memoryItems.scope_id, DEFAULT_SYNC_SCOPE_ID),
			);

	const apply = db.transaction((refusals: SnapshotRefusals) => {
		const refused = snapshotRefusal(db, bootstrapScopeId, options);
		if (refused) {
			result.error = refused;
			return;
		}
		let embeddableApplied = 0;
		bootstrapSessionCache.clear();

		const target = snapshotTarget(
			db,
			peerDeviceId,
			bootstrapScopeId,
			activeScanner,
			result,
			options,
			refusals,
		);
		const merged = mergedSnapshotItems(target, items);
		const checked =
			merged && withoutUnclearPlacements(target, resetInfo, merged, { replaces: false });
		if (!checked) return;
		for (const item of checked.allowed) {
			if (!stillVouched(target, item)) continue;
			const moved = applyRedirectedSnapshotItem(target, item);
			if (typeof moved === "number") {
				embeddableApplied += moved;
				continue;
			}
			embeddableApplied += mergeUnmovedItem(
				target,
				item,
				mergeScopePredicate,
				moved === "ordinary",
			);
		}

		recordRefusedUpdates(db, target, target.refused);
		listSkipped(target, [...target.refused], "unreadable");

		advanceMergedSnapshotBoundary(db, peerDeviceId, resetInfo, options);

		finishSnapshot(target, embeddableApplied, options);
	});
	const recorded = recordingAuthorRefusals(db, { peerDeviceId, result }, apply);
	const source = { peerDeviceId, scopeId: bootstrapScopeId };
	return runMerge(db, { source, resetInfo, result }, () => recorded.immediate());
}

/** Queuing restarts the vector scan, so a page-by-page merge does it only once. */
function queueSnapshotVectors(
	db: Database,
	embeddableApplied: number,
	mode: BootstrapApplicationOptions["vectorCatchUp"],
): void {
	if (mode === "defer" || mode === "changed") return;
	queueVectorBackfillForSyncBootstrap(db, {
		embeddableTotal: mode === "full" ? null : embeddableApplied,
	});
}

function recordSnapshotReceipt(
	db: Database,
	peerDeviceId: string,
	item: SyncMemorySnapshotItem,
	scopeId: string | null,
): void {
	const id = JSON.stringify([
		scopeId,
		item.entity_id,
		item.op_type,
		item.clock_rev,
		item.clock_updated_at,
		item.clock_device_id,
	]);
	recordSyncTransferReceipts(db, peerDeviceId, "receive", [id], { kind: "snapshot" });
}

/**
 * Ends a snapshot, in the transaction that applied it. Only this sets `ok`, so no kind of snapshot
 * can skip the follow-up of the copies that it changed where they are.
 */
function finishSnapshot(
	target: SnapshotTarget,
	embeddableApplied: number,
	options?: BootstrapApplicationOptions,
): void {
	const { db, peerDeviceId, result } = target;
	followUpChangedCopies(target, options?.vectorCatchUp);
	queueSnapshotVectors(db, embeddableApplied, options?.vectorCatchUp);
	recordSyncTransferObservation(db, peerDeviceId, "receive", options?.activityOptions);
	options?.onApplied?.();
	result.ok = true;
}

function newBootstrapResult(): BootstrapResult {
	return { ok: false, applied: 0, deleted: 0 };
}
