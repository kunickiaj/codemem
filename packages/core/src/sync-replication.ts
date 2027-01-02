/**
 * Sync replication: cursor tracking, op chunking, and payload extraction.
 *
 * Uses Drizzle ORM for all SQL queries so that column mismatches are
 * compile-time errors instead of silent data-loss bugs at runtime.
 *
 * Keeps replication functions decoupled from MemoryStore by accepting
 * a raw Database handle. Ported from codemem/sync/replication.py.
 */

import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	and,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	like,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import {
	type ArrivingVersion,
	copyForDeletion,
	type DeletedCopy,
	decidedAgainst,
	deletionRecorded,
	maybeDeletedBesideOlder,
	movedIntoItsSpace,
	newestOfOlderCopies,
	rowsNotMeant,
} from "./arriving-text-copy.js";
import { coordinatorGap } from "./coordinator-settings.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { isCopyPicked, setAsideCopyIds } from "./copies-set-aside.js";
import type { Database } from "./db.js";
import { fromJson, fromJsonStrict, toJson } from "./db.js";
import { refusals, spaceDecision } from "./delivery-decision.js";
import { countDeletedCopies, type DeviceAnswers, sameDeviceAnswers } from "./device-answers.js";
import { asExchangeWrite } from "./exchange-log.js";
import { forgetExchangePositions, spaceStream } from "./exchange-positions.js";
import { importedOrRecoveredCopy } from "./imported-copy.js";
import { accountCaptureWrite } from "./learning-capture.js";
import { belongsInLegacyReview, type LegacyReviewRow } from "./legacy-memory-scope.js";
import {
	hasCurrentLegacyAdmission,
	type LegacySourceAdmission,
	type LegacySourceCutoffSelection,
	legacySourceSendRefusal,
	requireLegacySourceAdmission,
} from "./legacy-source-cutoff.js";
import { legacySourceTransportScopes } from "./legacy-source-history-store.js";
import {
	LEGACY_SOURCE_RECEIPT_FIELD,
	type LegacySourceReceiptPair,
	type LegacySourceReceiptProof,
	matchesScopeReassignment,
	refreshOutboundLegacySourceReceipt,
	requireLegacySourceReceipt,
	resolveOutboundLegacySourceReceipt,
} from "./legacy-source-receipt.js";
import { claimLocalOrigin, keepImportMarker } from "./local-origin-claim.js";
import { loggedOpId, loggedRevision } from "./logged-op-id.js";
import { decideWithoutCopies, lostCopyIds } from "./lost-copies.js";
import {
	type ArrivingBatch,
	type ArrivingEffect,
	authorDecisions,
	type CheckedBatch,
	checkArrivingChanges,
	type SyncRules,
} from "./memory-author-check.js";
import { pinnedKey } from "./memory-author-keys.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { clockDeviceIdFromMetadataJson } from "./memory-clock.js";
import { chunkCopyLookups, copyScopeKey, duplicatedCopyKeys } from "./memory-copy-lookups.js";
import {
	copyRemovedHere,
	endCopyRemovedHere,
	memoryCopyId,
	memoryWrittenHere,
	recordOpCopy,
	removedHereIdsSql,
	removedHereSql,
} from "./memory-copy-provenance.js";
import {
	hasMatchingLocalCreation,
	hasRecordedLocalCreation,
	recordForeignMemoryRevision,
	verifiedMemoryCreator,
} from "./memory-creation-provenance.js";
import {
	copyForgottenHere,
	ForgetHistoryUncertainError,
	ForgetMemoryMovedError,
	isDeletedCopy,
} from "./memory-forget-history.js";
import { type LocalCreationContext, localCreationSourceIds } from "./memory-local-capture.js";
import {
	allAreCreator,
	copyWithPlacementId,
	namedPlacementId,
	placementField,
	storedPlacementId,
	storePlacementId,
	withNewPlacement,
} from "./memory-placement.js";
import { retirementAllowsSnapshot } from "./memory-retirement-snapshot-guard.js";
import {
	assertMemoryScopeNotRetired,
	hasMemoryScopeRetirement,
	isMemoryScopeRetired,
} from "./memory-scope-retirement.js";
import { memorySourceNamespace } from "./memory-source-identity.js";
import { retainedMemoryTombstoneClock, storeTombstone } from "./memory-tombstones.js";
import { readCodememConfigFile } from "./observer-config.js";
import { MOVE_RECORDS } from "./own-copy-change.js";
import { pairingStillExists } from "./pairing-instance.js";
import { readRetainedPeerProjectFilters } from "./peer-project-filter-retention.js";
import { projectBasename } from "./project.js";
import {
	decideProjectMoveArrival,
	decideProjectMoveDelete,
	deleteMoveCopy,
	keepMoveCopy,
	lacksText,
	type MoveArrival,
	type MoveArrivalPlan,
	markProjectMoveDeletion,
	stampMoveMetadata,
} from "./project-move-arrival.js";
import { isLaterVersion } from "./project-move-arrival-plan.js";
import {
	projectMoveDeletionEvidence,
	recordDeletionBeforeRemoval,
	retainPersonMoveDelete,
} from "./project-move-deletion-evidence.js";
import { isProjectScopeWithdrawn } from "./project-scope-withdrawal.js";
import {
	arrivalRefusalSettled,
	type CopyProjects,
	copyAwaitsFirstRecord,
	copyProjectsConflict,
	copySendRefusal,
	followsProjectRecords,
	loadProjectSpaceRules,
	PROJECT_SPACE_RECHECK_ERROR,
	PROJECT_SPACE_UNCONFIRMED_ERROR,
	type ProjectSpaceRules,
	projectOutsideSpace,
	requestProjectSpaceRefresh,
} from "./project-space-send.js";
import {
	deleteStoredCopies,
	deletionFields,
	indexReceivedCopy,
	newCopyColumns,
	updatedCopyColumns,
	updateOfCopy,
} from "./received-copy.js";
import { receivedEvidence, recordReceivedEvidence } from "./received-memory-evidence.js";
import { decideReceive } from "./receiving-decision.js";
import { clearMemoryRefs } from "./ref-populate.js";
import { knownSpace } from "./refused-memory-text.js";
import { requestReplicationBackfillRecheck } from "./replication-backfill-state.js";
import { nextOwnOpStamp, withOwnOpWriteLock } from "./replication-op-stamp.js";
import { isReservedSpaceId, LEGACY_SHARED_REVIEW_SCOPE_ID } from "./reserved-space-ids.js";
import * as schema from "./schema.js";
import { rememberingSchemaLookups, tableExists } from "./schema-lookups.js";
import {
	isRefusedApartFromTeamRemoval,
	isScopeDeviceAdmissionRefused,
} from "./scope-device-admission.js";
import {
	getCachedScopeAuthorization,
	getPeerCachedScopeAuthorization,
	type PinnedKeyBinding,
	pinnedKeyBinding,
} from "./scope-membership-cache.js";
import { ensureBackfilledOpScopeId, ensureMemoryScopeId } from "./scope-stamping.js";
import { redactMemoryFields, SecretScanner } from "./secret-scanner.js";
import {
	type KeptPerson,
	keptPerson,
	type ReadVersion,
	recordSentPerson,
	withSentPerson,
	writtenOnlyHere,
} from "./sent-memory-person.js";
import { snapshotSessionExportKeysForMemoryIds } from "./session-export-identity-mutation.js";
import { copiesMovedOutOfScope } from "./snapshot-moved-copy-guard.js";
import { openSnapshotReceiptWindow } from "./snapshot-receipt-continuation.js";
import { clearScopeSnapshotResume, clearSnapshotResume } from "./snapshot-resume.js";
import { loadSpaceHolds, type SpaceHolds } from "./space-content-hold.js";
import { storedAuthor, withoutNames } from "./stored-memory-author.js";
import { deleteScopeSyncChannelProgress } from "./sync-channel-progress.js";
import { SyncEntryTooLargeError, syncEntryBytes, withoutStatement } from "./sync-entry-size.js";
import { loadRuntimeSigningPublicKey } from "./sync-identity.js";
import {
	ensureSyncTransferActivitySchema,
	recordSyncTransferObservation,
	recordSyncTransferReceipts,
	type SyncTransferObservationSource,
} from "./sync-transfer-activity.js";
import { recordSyncTransferFailure } from "./sync-transfer-failure.js";
import { storedSyncVisibilityAllowed, syncVisibilityAllowed } from "./sync-visibility.js";
import { receivedTagsText } from "./tags.js";
import { TransferPausedError } from "./transfer-paused.js";
import type {
	ReplicationOp,
	ReplicationOpsAgePrunePlan,
	ReplicationOpsPruneResult,
	SyncDirtyLocalState,
	SyncMemorySnapshotItem,
} from "./types.js";
import {
	endAlreadyHere,
	endArrivedMove,
	endDeleted,
	fixedTime,
	isMoveOldSide,
	NOT_A_DELETION,
	noteUnappliedOp,
	noteUnappliedSnapshotItem,
	recordingUnapplied,
	type UnappliedItem,
	type UnappliedReason,
} from "./unapplied-changes.js";
import { reasonForUnclearCopy, unappliedOutcome } from "./unapplied-outcome.js";
import { deletedCopiesIn, recordedDeletionCovers } from "./unapplied-repeats.js";
import { compareVersions, readVersionClock } from "./version-clock.js";
import {
	ownWriterStatement,
	verifyWriterStatement,
	type WrittenVersion,
	withStatement,
	writerContentDigest,
} from "./writer-statement.js";
import { storeWriterStatement } from "./writer-statement-schema.js";

export { syncVisibilityAllowed } from "./sync-visibility.js";

export const DEFAULT_SYNC_SCOPE_ID = "local-default";
export const ACCESS_CLEANUP_OP_TYPE = "access_cleanup";
export const REASSIGN_SCOPE_OP_TYPE = "reassign_scope";
export const SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER =
	"__codemem_scoped_null_baseline_bootstrap__";

export interface SyncResetBoundary {
	scope_id?: string | null;
	generation: number;
	snapshot_id: string;
	baseline_cursor: string | null;
	retained_floor_cursor: string | null;
}

export interface SyncResetRequired extends SyncResetBoundary {
	reset_required: true;
	reason:
		| "stale_cursor"
		| "generation_mismatch"
		| "boundary_mismatch"
		| "missing_scope"
		| "scope_inactive"
		| "stale_epoch"
		| "unsupported_scope";
}

/**
 * Serialized bytes of ops or snapshot items one pull page may carry. A relayed
 * exchange on the Durable Object host carries at most 2 MiB, and real memory
 * items average about 5 KB, so a 500-op or 2000-item page by count alone
 * would not fit. This matches the push batch limit. A page always carries at
 * least one entry, so a single larger entry still makes progress.
 */
export const SYNC_PAGE_MAX_BYTES = 1_048_576;

/** One item's page bytes. Throws when the caller's transport cannot carry it at all. */
function snapshotItemBytes(item: SyncMemorySnapshotItem, key: string, limit: number | undefined) {
	const bytes = syncEntryBytes(item);
	if (limit !== undefined && bytes > limit)
		throw new SyncEntryTooLargeError("snapshot_item", key, bytes, limit);
	return bytes;
}

/** Returns how many leading entries fit in `maxBytes` of JSON, at least one. */
function entriesWithinBytes(entries: readonly unknown[], maxBytes: number): number {
	let total = 0;
	for (const [index, entry] of entries.entries()) {
		total += Buffer.byteLength(JSON.stringify(entry)) + 1;
		if (index > 0 && total > maxBytes) return index;
	}
	return entries.length;
}

interface LoadReplicationOpsForPeerBaseOptions {
	since: string | null;
	limit?: number;
	/** Serialized size cap for the returned ops. Defaults to SYNC_PAGE_MAX_BYTES. */
	maxBytes?: number;
	generation?: number | null;
	snapshotId?: string | null;
	baselineCursor?: string | null;
	/** Keep default-scope memory ops for sync without a coordinator, which filters them itself. */
	coordinatorFreeLane?: boolean;
}

export type LoadReplicationOpsForPeerOptions =
	| (LoadReplicationOpsForPeerBaseOptions & {
			deviceId?: string;
			scopeId?: null;
	  })
	| (LoadReplicationOpsForPeerBaseOptions & {
			deviceId: string;
			scopeId: string;
	  });

export type LoadReplicationOpsForPeerResult =
	| {
			reset_required: false;
			boundary: SyncResetBoundary;
			ops: ReplicationOp[];
			nextCursor: string | null;
	  }
	| {
			reset_required: true;
			reset: SyncResetRequired;
	  };

export interface LoadMemorySnapshotPageForPeerOptions {
	/** Excludes private rows even when the peer holds a separate personal grant. */
	sharedOnly?: true;
	/** Direct-source reset lane; the HTTP caller must require its own local device ID. */
	sourceDeviceId?: string;
	/** Authenticated local identity, distinct from the direct-source filter. */
	localDeviceId?: string | null;
	legacySourceCutoff?: LegacySourceCutoffSelection;
	limit?: number;
	/** Serialized size cap for the returned items. Defaults to SYNC_PAGE_MAX_BYTES. */
	maxBytes?: number;
	/** Largest single item the caller's transport can carry. Larger items throw SyncEntryTooLargeError. */
	maxEntryBytes?: number;
	pageToken?: string | null;
	peerDeviceId?: string | null;
	/** The receiver advertised Project boundary migration. */
	projectMoveEvidence?: boolean;
	scopeId?: string | null;
	generation?: number | null;
	snapshotId?: string | null;
	baselineCursor?: string | null;
	/** Where this device's signing key is, for statements about the versions it wrote. */
	keysDir?: string;
	/** Only the rows that this device (`localDeviceId`) created, or only those of other devices. */
	authors?: "local" | "others";
	/**
	 * Ends a page once this many rows of a Space were looked at, also if it holds nothing then. A
	 * reader goes on while there is a next page token.
	 */
	maxScanRows?: number;
	/**
	 * Called for a row that is left out because the confirmed records don't put its Project in the
	 * Space. A caller whose reader goes on past the row's change notes the name first.
	 */
	onProjectPassed?: (project: string) => void;
}

export interface LoadMemorySnapshotPageForPeerResult {
	boundary: SyncResetBoundary;
	items: SyncMemorySnapshotItem[];
	nextPageToken: string | null;
	hasMore: boolean;
}

type MemoryItemRow = typeof schema.memoryItems.$inferSelect;

export interface MemoryPayload {
	session_id: number | null;
	kind: string | null;
	title: string | null;
	subtitle: string | null;
	body_text: string | null;
	confidence: number | null;
	tags_text: string | null;
	active: number | null;
	created_at: string | null;
	updated_at: string | null;
	metadata_json: Record<string, unknown>;
	actor_id: string | null;
	actor_display_name: string | null;
	visibility: string | null;
	workspace_id: string | null;
	workspace_kind: string | null;
	origin_device_id: string | null;
	origin_source: string | null;
	trust_state: string | null;
	narrative: string | null;
	facts: unknown;
	concepts: unknown;
	files_read: unknown;
	files_modified: unknown;
	user_prompt_id: number | null;
	prompt_number: number | null;
	deleted_at: string | null;
	scope_id: string | null;
	// Wire payloads use this as "sender explicitly included deleted_at" so we can
	// distinguish a tombstone clear (`deleted_at: null`) from an omitted field.
	// Row-derived payloads set it from current storage truth instead.
	has_deleted_at: boolean;
	rev: number;
	import_key: string | null;
	project?: string | null;
}

interface AccessCleanupPayload {
	cleanup_scope_id: string | null;
	reason: string | null;
	target_peer_device_id: string | null;
	/** The placement the notice ends, when that had an ID (memory-placement.ts). */
	placement_id: string | null;
}

export interface ReassignScopePayload {
	operation_id: string;
	memory_id: string;
	old_scope_id: string;
	new_scope_id: string;
	revision: number;
	side: "old" | "new";
}

function requiredPayloadText(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseReassignScopePayload(op: ReplicationOp): ReassignScopePayload {
	if (op.op_type !== REASSIGN_SCOPE_OP_TYPE) throw new Error("reassign_payload_invalid");
	const payload = parsePayload(op.payload_json);
	const operationId = requiredPayloadText(payload?.operation_id);
	const memoryId = requiredPayloadText(payload?.memory_id);
	const oldScopeId = requiredPayloadText(payload?.old_scope_id);
	const newScopeId = requiredPayloadText(payload?.new_scope_id);
	const side = payload?.side;
	const revision = payload?.revision;
	if (
		!operationId ||
		!memoryId ||
		memoryId !== op.entity_id ||
		!oldScopeId ||
		!newScopeId ||
		oldScopeId === newScopeId ||
		(side !== "old" && side !== "new") ||
		!Number.isSafeInteger(revision) ||
		Number(revision) <= 0 ||
		Number(revision) !== op.clock_rev ||
		cleanText(op.scope_id) !== (side === "old" ? oldScopeId : newScopeId) ||
		(side === "new" && cleanText(payload?.scope_id) !== newScopeId)
	) {
		throw new Error("reassign_payload_invalid");
	}
	return {
		operation_id: operationId,
		memory_id: memoryId,
		old_scope_id: oldScopeId,
		new_scope_id: newScopeId,
		revision: Number(revision),
		side,
	};
}

export function parseAccessCleanupPayload(op: ReplicationOp): AccessCleanupPayload {
	const payload = parsePayload(op.payload_json);
	return {
		cleanup_scope_id: cleanText(payload?.cleanup_scope_id ?? payload?.scope_id),
		reason: cleanText(payload?.reason),
		target_peer_device_id: cleanText(payload?.target_peer_device_id),
		placement_id: namedPlacementId(payload),
	};
}

/**
 * The op that tells this peer a memory left the local default scope. A peer in
 * the destination scope gets the move itself. Any other peer gets a cleanup
 * notice addressed to it, under its own op id, that removes its copy without
 * naming the destination. The sender of such a move always created the memory,
 * so the peer accepts the notice by the same rule. It names the placement the
 * move ended, which the old side records. Other moves are unchanged.
 */
function outboundOldSideMove(
	db: Database,
	op: ReplicationOp,
	peerDeviceId: string | null,
	options: { applyScopeFilter: boolean },
): ReplicationOp {
	const peerId = cleanText(peerDeviceId);
	if (!options.applyScopeFilter || !peerId) return op;
	const move = parseReassignScopePayload(op);
	if (move.side !== "old" || move.old_scope_id !== DEFAULT_SYNC_SCOPE_ID) return op;
	const destination = getPeerCachedScopeAuthorization(db, {
		deviceId: peerId,
		scopeId: move.new_scope_id,
	});
	if (destination.authorized && destination.scope?.authority_type !== "local") return op;
	return {
		...op,
		op_id: `${op.op_id}:cleanup:${peerId}`,
		op_type: ACCESS_CLEANUP_OP_TYPE,
		payload_json: toJson({
			cleanup_scope_id: DEFAULT_SYNC_SCOPE_ID,
			reason: "scope_reassignment",
			target_peer_device_id: peerId,
			...placementField(namedPlacementId(parsePayload(op.payload_json))),
		}),
	};
}

/**
 * Whether an untargeted cleanup may go to this peer. It names the memory and the
 * scope it left, so a cleanup for a Space goes only to a device with a membership
 * record in that Space, which every device that could have received it there has.
 * A cleanup for the local default scope still goes to every peer: nothing records
 * which devices received a local default memory, the peer's Project filters may
 * have changed since, and the default-scope delete never syncs, so this notice is
 * the only way an old copy is removed. It names no Space.
 * A cleanup addressed to one peer is that peer's own notice and is not limited.
 */
function untargetedCleanupReachesPriorRecipient(
	db: Database,
	op: ReplicationOp,
	peerDeviceId: string | null,
): boolean {
	const cleanup = parseAccessCleanupPayload(op);
	if (cleanup.target_peer_device_id !== null) return true;
	const peerId = cleanText(peerDeviceId);
	if (!peerId || !cleanup.cleanup_scope_id) return false;
	if (cleanup.cleanup_scope_id === DEFAULT_SYNC_SCOPE_ID) return true;
	return (
		db
			.prepare("SELECT 1 FROM scope_memberships WHERE scope_id = ? AND device_id = ? LIMIT 1")
			.get(cleanup.cleanup_scope_id, peerId) !== undefined
	);
}

function accessCleanupSendable(
	db: Database,
	op: ReplicationOp,
	peerDeviceId: string | null,
	options: { applyScopeFilter: boolean },
): boolean {
	if (!accessCleanupTargetsPeer(op, peerDeviceId)) return false;
	return !options.applyScopeFilter || untargetedCleanupReachesPriorRecipient(db, op, peerDeviceId);
}

export function accessCleanupTargetsPeer(op: ReplicationOp, peerDeviceId: string | null): boolean {
	const cleanup = parseAccessCleanupPayload(op);
	if (!cleanup.cleanup_scope_id) return false;
	return (
		cleanup.target_peer_device_id === null ||
		cleanup.target_peer_device_id === cleanText(peerDeviceId)
	);
}

function resolveReplicatedTextUpdate(
	nextValue: string | null | undefined,
	currentValue: string | null,
): string {
	if (nextValue == null) return currentValue ?? "";
	return nextValue;
}

function asNumberOrNull(value: unknown): number | null {
	if (value == null) return null;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

function asStringOrNull(value: unknown): string | null {
	if (value == null) return null;
	return String(value);
}

export function parseMemoryPayload(
	op: Pick<ReplicationOp, "op_id" | "payload_json">,
	errors: string[],
): MemoryPayload | null {
	if (!op.payload_json) return null;
	let raw: Record<string, unknown>;
	try {
		raw = fromJsonStrict(op.payload_json);
	} catch (err) {
		errors.push(
			`op ${op.op_id}: skipped — payload_json is not a valid object: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
	const metadataRaw = raw.metadata_json;
	const metadata_json =
		metadataRaw && typeof metadataRaw === "object" && !Array.isArray(metadataRaw)
			? { ...(metadataRaw as Record<string, unknown>) }
			: {};
	return {
		session_id: asNumberOrNull(raw.session_id),
		kind: asStringOrNull(raw.kind),
		title: asStringOrNull(raw.title),
		subtitle: asStringOrNull(raw.subtitle),
		body_text: asStringOrNull(raw.body_text),
		confidence: asNumberOrNull(raw.confidence),
		tags_text: asStringOrNull(raw.tags_text),
		active: asNumberOrNull(raw.active),
		created_at: asStringOrNull(raw.created_at),
		updated_at: asStringOrNull(raw.updated_at),
		metadata_json,
		actor_id: asStringOrNull(raw.actor_id),
		actor_display_name: asStringOrNull(raw.actor_display_name),
		visibility: asStringOrNull(raw.visibility),
		workspace_id: asStringOrNull(raw.workspace_id),
		workspace_kind: asStringOrNull(raw.workspace_kind),
		origin_device_id: asStringOrNull(raw.origin_device_id),
		origin_source: asStringOrNull(raw.origin_source),
		trust_state: asStringOrNull(raw.trust_state),
		narrative: asStringOrNull(raw.narrative),
		facts: raw.facts ?? null,
		concepts: raw.concepts ?? null,
		files_read: raw.files_read ?? null,
		files_modified: raw.files_modified ?? null,
		user_prompt_id: asNumberOrNull(raw.user_prompt_id),
		prompt_number: asNumberOrNull(raw.prompt_number),
		deleted_at: asStringOrNull(raw.deleted_at),
		scope_id: asStringOrNull(raw.scope_id),
		has_deleted_at: Object.hasOwn(raw, "deleted_at"),
		rev: asNumberOrNull(raw.rev) ?? 0,
		import_key: asStringOrNull(raw.import_key),
		project: asStringOrNull(raw.project),
	};
}

function normalizeCursor(value: string | null | undefined): string | null {
	const trimmed = String(value ?? "").trim();
	return trimmed.length > 0 ? trimmed : null;
}

function normalizeSyncStateScopeId(scopeId: string | null | undefined): string {
	const trimmed = String(scopeId ?? "").trim();
	return trimmed.length > 0 ? trimmed : DEFAULT_SYNC_SCOPE_ID;
}

function shouldReturnScopeId(scopeId: string | null | undefined): boolean {
	return scopeId !== undefined;
}

function resetBoundaryFromRow(
	row: {
		generation: number | null;
		snapshot_id: string | null;
		baseline_cursor: string | null;
		retained_floor_cursor: string | null;
	},
	scopeId: string,
	includeScopeId: boolean,
): SyncResetBoundary {
	const boundary: SyncResetBoundary = {
		generation: Number(row.generation ?? 1),
		snapshot_id: String(row.snapshot_id),
		baseline_cursor: normalizeCursor(row.baseline_cursor),
		retained_floor_cursor: normalizeCursor(row.retained_floor_cursor),
	};
	if (includeScopeId) boundary.scope_id = scopeId;
	return boundary;
}

function parseSnapshotPageToken(
	token: string | null | undefined,
): { importKey: string; id: number } | null {
	const raw = normalizeCursor(token);
	if (!raw) return null;
	const idx = raw.lastIndexOf("|");
	if (idx <= 0) return null;
	const importKey = raw.slice(0, idx);
	const id = Number(raw.slice(idx + 1));
	if (!importKey || !Number.isFinite(id)) return null;
	return { importKey, id };
}

function makeSnapshotPageToken(importKey: string, id: number): string {
	return `${importKey}|${id}`;
}

function ensureSyncResetStateTable(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sync_reset_state (
			id INTEGER PRIMARY KEY,
			generation INTEGER NOT NULL,
			snapshot_id TEXT NOT NULL,
			baseline_cursor TEXT,
			retained_floor_cursor TEXT,
			updated_at TEXT NOT NULL
		)
	`);
	db.exec(`
		CREATE TABLE IF NOT EXISTS sync_reset_state_v2 (
			scope_id TEXT PRIMARY KEY NOT NULL,
			generation INTEGER NOT NULL,
			snapshot_id TEXT NOT NULL,
			baseline_cursor TEXT,
			retained_floor_cursor TEXT,
			updated_at TEXT NOT NULL
		)
	`);
}

function seedDefaultSyncResetStateFromLegacy(db: Database): void {
	db.exec(`
		INSERT OR IGNORE INTO sync_reset_state_v2
			(scope_id, generation, snapshot_id, baseline_cursor, retained_floor_cursor, updated_at)
		SELECT '${DEFAULT_SYNC_SCOPE_ID}', generation, snapshot_id, baseline_cursor, retained_floor_cursor, updated_at
		FROM sync_reset_state
		WHERE id = 1
	`);
}

function mirrorDefaultSyncResetStateToLegacy(
	db: Database,
	boundary: SyncResetBoundary,
	updatedAt: string,
): void {
	const d = drizzle(db);
	d.insert(schema.syncResetState)
		.values({
			id: 1,
			generation: boundary.generation,
			snapshot_id: boundary.snapshot_id,
			baseline_cursor: boundary.baseline_cursor,
			retained_floor_cursor: boundary.retained_floor_cursor,
			updated_at: updatedAt,
		})
		.onConflictDoUpdate({
			target: schema.syncResetState.id,
			set: {
				generation: boundary.generation,
				snapshot_id: boundary.snapshot_id,
				baseline_cursor: boundary.baseline_cursor,
				retained_floor_cursor: boundary.retained_floor_cursor,
				updated_at: updatedAt,
			},
		})
		.run();
}

export function getSyncResetState(db: Database, scopeId?: string | null): SyncResetBoundary {
	ensureSyncResetStateTable(db);
	const effectiveScopeId = normalizeSyncStateScopeId(scopeId);
	const includeScopeId = shouldReturnScopeId(scopeId);
	const d = drizzle(db);
	const readExisting = () =>
		d
			.select()
			.from(schema.syncResetStateV2)
			.where(eq(schema.syncResetStateV2.scope_id, effectiveScopeId))
			.get();
	let existing = readExisting();
	// Seed only when the row is missing: an INSERT takes the write lock even when it
	// inserts nothing, and status reads call this on every request.
	if (!existing && effectiveScopeId === DEFAULT_SYNC_SCOPE_ID) {
		asExchangeWrite(db, () => seedDefaultSyncResetStateFromLegacy(db));
		existing = readExisting();
	}
	if (existing) {
		return resetBoundaryFromRow(existing, effectiveScopeId, includeScopeId);
	}

	const now = new Date().toISOString();
	const created = {
		scope_id: effectiveScopeId,
		generation: 1,
		snapshot_id: randomUUID(),
		baseline_cursor: null,
		retained_floor_cursor: null,
		updated_at: now,
	};
	asExchangeWrite(db, () => d.insert(schema.syncResetStateV2).values(created).run());
	const boundary = resetBoundaryFromRow(created, effectiveScopeId, includeScopeId);
	if (effectiveScopeId === DEFAULT_SYNC_SCOPE_ID) {
		mirrorDefaultSyncResetStateToLegacy(db, boundary, now);
	}
	return boundary;
}

export function setSyncResetState(
	db: Database,
	updates: Partial<SyncResetBoundary> & { generation?: number },
	scopeId?: string | null,
): SyncResetBoundary {
	const requestedScopeId = scopeId !== undefined ? scopeId : updates.scope_id;
	const effectiveScopeId = normalizeSyncStateScopeId(requestedScopeId);
	const includeScopeId = scopeId !== undefined || updates.scope_id !== undefined;
	const current = getSyncResetState(db, includeScopeId ? effectiveScopeId : undefined);
	const now = new Date().toISOString();
	const next: SyncResetBoundary = {
		generation: updates.generation ?? current.generation,
		snapshot_id: updates.snapshot_id ?? current.snapshot_id,
		baseline_cursor:
			updates.baseline_cursor === undefined
				? current.baseline_cursor
				: normalizeCursor(updates.baseline_cursor),
		retained_floor_cursor:
			updates.retained_floor_cursor === undefined
				? current.retained_floor_cursor
				: normalizeCursor(updates.retained_floor_cursor),
	};
	if (includeScopeId) next.scope_id = effectiveScopeId;
	const d = drizzle(db);
	asExchangeWrite(db, () =>
		d
			.insert(schema.syncResetStateV2)
			.values({
				scope_id: effectiveScopeId,
				generation: next.generation,
				snapshot_id: next.snapshot_id,
				baseline_cursor: next.baseline_cursor,
				retained_floor_cursor: next.retained_floor_cursor,
				updated_at: now,
			})
			.onConflictDoUpdate({
				target: schema.syncResetStateV2.scope_id,
				set: {
					generation: next.generation,
					snapshot_id: next.snapshot_id,
					baseline_cursor: next.baseline_cursor,
					retained_floor_cursor: next.retained_floor_cursor,
					updated_at: now,
				},
			})
			.run(),
	);
	if (effectiveScopeId === DEFAULT_SYNC_SCOPE_ID) {
		mirrorDefaultSyncResetStateToLegacy(db, next, now);
	}
	return next;
}

function resetRequired(
	boundary: SyncResetBoundary,
	reason: SyncResetRequired["reason"],
): LoadReplicationOpsForPeerResult {
	return {
		reset_required: true,
		reset: {
			reset_required: true,
			reason,
			...boundary,
		},
	};
}

/**
 * Metadata for an applied foreign revision. When it replaces an existing row's
 * metadata, pass that row so it keeps its import marker.
 */
function foreignRevisionMetadata(
	db: Database,
	op: ReplicationOp,
	metadata: Record<string, unknown> | string | null,
	replaced?: { metadata_json: string | null },
): Record<string, unknown> {
	recordForeignMemoryRevision(db, op.entity_id, "replication");
	const object = typeof metadata === "string" || metadata === null ? fromJson(metadata) : metadata;
	return keepImportMarker(
		{ ...object, clock_device_id: op.clock_device_id },
		replaced?.metadata_json,
	);
}

// Op chunking

/**
 * Split replication ops into batches that fit within a byte-size limit.
 *
 * Each batch is serialized as `{"ops": [...]}` and must not exceed maxBytes
 * when UTF-8 encoded. Throws if a single op exceeds the limit.
 */
export function chunkOpsBySize(ops: ReplicationOp[], maxBytes: number): ReplicationOp[][] {
	const encoder = new TextEncoder();
	// Overhead: {"ops":[]} = 9 bytes, comma between elements = 1 byte
	const WRAPPER_OVERHEAD = 9;
	const COMMA_OVERHEAD = 1;

	const batches: ReplicationOp[][] = [];
	let current: ReplicationOp[] = [];
	let currentBytes = WRAPPER_OVERHEAD;

	for (const op of ops) {
		const opBytes = encoder.encode(JSON.stringify(withoutStatement(op))).byteLength;
		const addedBytes = current.length === 0 ? opBytes : opBytes + COMMA_OVERHEAD;

		if (currentBytes + addedBytes <= maxBytes) {
			current.push(op);
			currentBytes += addedBytes;
			continue;
		}
		if (current.length === 0) {
			throw new Error("single op exceeds size limit");
		}
		batches.push(current);
		current = [op];
		currentBytes = WRAPPER_OVERHEAD + opBytes;
		if (currentBytes > maxBytes) {
			throw new Error("single op exceeds size limit");
		}
	}
	if (current.length > 0) {
		batches.push(current);
	}
	return batches;
}

// Cursor read/write

function ensureReplicationCursorTables(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS replication_cursors (
			peer_device_id TEXT PRIMARY KEY,
			last_applied_cursor TEXT,
			last_acked_cursor TEXT,
			updated_at TEXT NOT NULL
		)
	`);
	db.exec(`
		CREATE TABLE IF NOT EXISTS replication_cursors_v2 (
			peer_device_id TEXT NOT NULL,
			scope_id TEXT NOT NULL,
			last_applied_cursor TEXT,
			last_acked_cursor TEXT,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (peer_device_id, scope_id)
		);
		CREATE INDEX IF NOT EXISTS idx_replication_cursors_v2_scope
			ON replication_cursors_v2(scope_id)
	`);
}

function seedDefaultReplicationCursorFromLegacy(db: Database): void {
	// Every read of the position comes here, so it writes only when a row is missing.
	const missing = db
		.prepare(`SELECT EXISTS (SELECT 1 FROM replication_cursors AS legacy WHERE NOT EXISTS
			(SELECT 1 FROM replication_cursors_v2 AS v2
				WHERE v2.peer_device_id = legacy.peer_device_id AND v2.scope_id = ?))`)
		.pluck()
		.get(DEFAULT_SYNC_SCOPE_ID);
	if (!missing) return;
	asExchangeWrite(db, () =>
		db.exec(`
			INSERT OR IGNORE INTO replication_cursors_v2
				(peer_device_id, scope_id, last_applied_cursor, last_acked_cursor, updated_at)
			SELECT peer_device_id, '${DEFAULT_SYNC_SCOPE_ID}', last_applied_cursor, last_acked_cursor, updated_at
			FROM replication_cursors
		`),
	);
}

/*
 * A sync pass writes its position after network I/O, and the peer can be removed
 * meanwhile. Each write therefore requires the pairing in the same statement, so a
 * pass that outlives its pairing cannot put sync progress back.
 */
interface ReplicationCursorWrite {
	lastApplied?: string | null;
	lastAcked?: string | null;
	/**
	 * The pairing instance the pass started under. When set, the write also requires it, so a
	 * late write cannot reach a pairing that was deleted and created again.
	 */
	pairingInstanceId?: string | null;
	/** The answers about devices that a reading pass started with. When set, the write requires them. */
	deviceAnswers?: DeviceAnswers;
}

function mirrorDefaultReplicationCursorToLegacy(
	db: Database,
	peerDeviceId: string,
	options: ReplicationCursorWrite,
	updatedAt: string,
): void {
	const pairing = pairingStillExists(peerDeviceId, options.pairingInstanceId);
	db.prepare(
		`INSERT INTO replication_cursors
			(peer_device_id, last_applied_cursor, last_acked_cursor, updated_at)
		 SELECT ?, ?, ?, ? WHERE ${pairing.sql}
		 ON CONFLICT(peer_device_id) DO UPDATE SET
			last_applied_cursor = COALESCE(excluded.last_applied_cursor, last_applied_cursor),
			last_acked_cursor = COALESCE(excluded.last_acked_cursor, last_acked_cursor),
			updated_at = excluded.updated_at`,
	).run(
		peerDeviceId,
		options.lastApplied ?? null,
		options.lastAcked ?? null,
		updatedAt,
		...pairing.params,
	);
}

/**
 * Read the replication cursor for a peer device.
 *
 * Returns `[lastApplied, lastAcked]` — both null when no cursor exists.
 */
export function getReplicationCursor(
	db: Database,
	peerDeviceId: string,
	scopeId?: string | null,
): [lastApplied: string | null, lastAcked: string | null] {
	ensureReplicationCursorTables(db);
	const effectiveScopeId = normalizeSyncStateScopeId(scopeId);
	if (effectiveScopeId === DEFAULT_SYNC_SCOPE_ID) {
		seedDefaultReplicationCursorFromLegacy(db);
	}
	const d = drizzle(db);
	const row = d
		.select({
			last_applied_cursor: schema.replicationCursorsV2.last_applied_cursor,
			last_acked_cursor: schema.replicationCursorsV2.last_acked_cursor,
		})
		.from(schema.replicationCursorsV2)
		.where(
			and(
				eq(schema.replicationCursorsV2.peer_device_id, peerDeviceId),
				eq(schema.replicationCursorsV2.scope_id, effectiveScopeId),
			),
		)
		.get();

	if (!row) return [null, null];
	return [row.last_applied_cursor, row.last_acked_cursor];
}

/**
 * Insert or update the replication cursor for a paired peer device. Writes
 * nothing when the peer has no pairing, which is not an error for the caller.
 *
 * Uses COALESCE on update so callers can set only one of the two cursors
 * without clobbering the other.
 */
export function setReplicationCursor(
	db: Database,
	peerDeviceId: string,
	options: ReplicationCursorWrite = {},
	scopeId?: string | null,
): void {
	ensureReplicationCursorTables(db);
	const now = new Date().toISOString();
	const effectiveScopeId = normalizeSyncStateScopeId(scopeId);
	if (effectiveScopeId === DEFAULT_SYNC_SCOPE_ID) {
		seedDefaultReplicationCursorFromLegacy(db);
	}
	const pairing = pairingStillExists(peerDeviceId, options.pairingInstanceId);
	const answers = sameDeviceAnswers(options.deviceAnswers);
	// One statement: no gap between the checks and the write, and no race
	// between concurrent sync workers. COALESCE keeps the cursor a caller left unset.
	asExchangeWrite(db, () =>
		db
			.prepare(
				`INSERT INTO replication_cursors_v2
					(peer_device_id, scope_id, last_applied_cursor, last_acked_cursor, updated_at)
				 SELECT ?, ?, ?, ?, ? WHERE ${pairing.sql} AND ${answers.sql}
				 ON CONFLICT(peer_device_id, scope_id) DO UPDATE SET
					last_applied_cursor = COALESCE(excluded.last_applied_cursor, last_applied_cursor),
					last_acked_cursor = COALESCE(excluded.last_acked_cursor, last_acked_cursor),
					updated_at = excluded.updated_at`,
			)
			.run(
				peerDeviceId,
				effectiveScopeId,
				options.lastApplied ?? null,
				options.lastAcked ?? null,
				now,
				...pairing.params,
				...answers.params,
			),
	);
	if (effectiveScopeId === DEFAULT_SYNC_SCOPE_ID) {
		mirrorDefaultReplicationCursorToLegacy(db, peerDeviceId, options, now);
	}
}

/**
 * Clears the inbound and acknowledged positions for one scope. With `pairingInstanceId` it
 * clears them only in the pairing the caller started under, so a reset that arrives late,
 * after Unpair and a new pairing, cannot erase the new pairing's progress.
 */
export function clearReplicationCursorLastApplied(
	db: Database,
	peerDeviceId: string,
	scopeId?: string | null,
	pairingInstanceId?: string | null,
): void {
	ensureReplicationCursorTables(db);
	const effectiveScopeId = normalizeSyncStateScopeId(scopeId);
	// The default stream also carries the removal notices, which the exchange reads apart.
	const stream =
		effectiveScopeId === DEFAULT_SYNC_SCOPE_ID ? "notices" : spaceStream(effectiveScopeId);
	// A reset that arrives after a new pairing leaves the new pairing's positions.
	const pairing = pairingInstanceId
		? pairingStillExists(peerDeviceId, pairingInstanceId)
		: { sql: "1", params: [] };
	asExchangeWrite(db, () => {
		// A partly merged snapshot resumes only while its sync position stands.
		clearSnapshotResume(db, peerDeviceId, effectiveScopeId);
		db.prepare(
			`UPDATE replication_cursors_v2
			 SET last_applied_cursor = NULL, last_acked_cursor = NULL, updated_at = ?
			 WHERE peer_device_id = ? AND scope_id = ? AND ${pairing.sql}`,
		).run(new Date().toISOString(), peerDeviceId, effectiveScopeId, ...pairing.params);
		const applies = db
			.prepare(`SELECT ${pairing.sql}`)
			.pluck()
			.get(...pairing.params);
		if (applies) forgetExchangePositions(db, { peerDeviceId, stream });
	});
}

// Payload extraction

/**
 * Extract replication ops from a parsed JSON payload.
 *
 * Returns an empty array if the payload is not an object or lacks an `ops` array.
 */
/** Required fields for a valid replication op. */
const REQUIRED_OP_FIELDS = [
	"op_id",
	"entity_type",
	"entity_id",
	"op_type",
	"clock_rev",
	"clock_updated_at",
	"clock_device_id",
	"device_id",
	"created_at",
] as const;

/**
 * Extract and validate replication ops from a parsed JSON payload.
 *
 * Returns an empty array if the payload is not an object or lacks an `ops` array.
 * Silently filters out ops missing required fields to prevent garbage data
 * from entering the replication pipeline.
 */
export function extractReplicationOps(payload: unknown): ReplicationOp[] {
	if (typeof payload !== "object" || payload === null) return [];
	const obj = payload as Record<string, unknown>;
	const ops = obj.ops;
	if (!Array.isArray(ops)) return [];

	return ops.filter((op): op is ReplicationOp => {
		if (typeof op !== "object" || op === null) return false;
		const record = op as Record<string, unknown>;
		return REQUIRED_OP_FIELDS.every(
			(field) => record[field] !== undefined && record[field] !== null,
		);
	});
}

// Clock comparison

/**
 * Build a clock tuple from individual fields.
 *
 * Clock tuples enable lexicographic comparison for last-writer-wins
 * conflict resolution: higher rev wins, tiebreak on updated_at, then device_id.
 */
export function clockTuple(
	rev: number,
	updatedAt: string,
	deviceId: string,
): [number, string, string] {
	return [rev, updatedAt, deviceId];
}

/**
 * Return true if `candidate` clock is strictly newer than `existing`.
 *
 * Comparison order: rev (higher wins) → updated_at → device_id (compareVersions).
 */
export function isNewerClock(
	candidate: [number, string, string],
	existing: [number, string, string],
): boolean {
	return compareVersions(candidate, existing) > 0;
}

// Record a replication op

/**
 * The content an op carries for a memory row: the whole row as it is, with its
 * session's Project and the scope it is sent in. Recording an op and sending one
 * both build it here, so an op on the wire always shows the row as it is then.
 */
function opPayloadFromRow(
	row: MemoryItemRow,
	sessionProject: string | null,
	scopeId: string | null,
): Record<string, unknown> {
	// Parse JSON-string columns so they round-trip as objects, not double-encoded strings
	const parseSqliteJson = (val: string | null | undefined): unknown => {
		if (typeof val !== "string") return val ?? null;
		try {
			return JSON.parse(val);
		} catch {
			return val;
		}
	};
	return {
		project: sessionProject,
		session_id: row.session_id,
		kind: row.kind,
		title: row.title,
		subtitle: row.subtitle,
		body_text: row.body_text,
		confidence: row.confidence,
		tags_text: row.tags_text,
		active: row.active,
		created_at: row.created_at,
		updated_at: row.updated_at,
		metadata_json: parseSqliteJson(row.metadata_json),
		actor_id: row.actor_id,
		actor_display_name: row.actor_display_name,
		visibility: row.visibility,
		workspace_id: row.workspace_id,
		workspace_kind: row.workspace_kind,
		origin_device_id: row.origin_device_id,
		origin_source: row.origin_source,
		trust_state: row.trust_state,
		facts: parseSqliteJson(row.facts),
		narrative: row.narrative,
		concepts: parseSqliteJson(row.concepts),
		files_read: parseSqliteJson(row.files_read),
		files_modified: parseSqliteJson(row.files_modified),
		user_prompt_id: row.user_prompt_id,
		prompt_number: row.prompt_number,
		deleted_at: row.deleted_at,
		scope_id: scopeId,
	};
}

/**
 * Generate and INSERT a single replication op for a memory item.
 *
 * Reads the memory item's clock fields (rev, updated_at, metadata_json)
 * from the DB, builds the op row, and inserts into `replication_ops`.
 * Returns the generated op_id (UUID).
 *
 * Uses Drizzle's typed select so all memory_items columns are captured
 * automatically — no hand-maintained column list to go out of sync.
 */
export function recordReplicationOp(
	db: Database,
	opts: Parameters<typeof insertReplicationOp>[1],
): string {
	return withOwnOpWriteLock(db, () => {
		const opId = insertReplicationOp(db, opts);
		recordOpCopy(db, opId, opts.memoryId);
		return opId;
	});
}

/** Inserts the op row; recordReplicationOp also records the copy it was built from. */
function insertReplicationOp(
	db: Database,
	opts: {
		memoryId: number;
		opType: "upsert" | "delete";
		deviceId: string;
		payload?: Record<string, unknown>;
		scopeId?: string | null;
		clockRev?: number;
		clockUpdatedAt?: string;
		clockDeviceId?: string;
		createdAt?: string;
		opId?: string;
	},
): string {
	const d = drizzle(db);
	const opId = opts.opId ?? randomUUID();
	// Real time, for the memory's clock. The op's place in the stream is stamped at insert.
	const now = opts.createdAt ?? new Date().toISOString();

	// Read the full memory row — typed via Drizzle schema
	const row = d
		.select()
		.from(schema.memoryItems)
		.where(eq(schema.memoryItems.id, opts.memoryId))
		.get();

	const rev = opts.clockRev ?? Number(row?.rev ?? 0);
	const updatedAt = opts.clockUpdatedAt ?? row?.updated_at ?? now;
	const entityId = row?.import_key ?? String(opts.memoryId);
	const metadata = fromJson(row?.metadata_json);
	// Backfill missing memory scope before emitting an op so storage, op row,
	// and payload all carry the same authoritative local scope.
	const scopeId =
		opts.scopeId !== undefined ? opts.scopeId : row ? ensureMemoryScopeId(db, opts.memoryId) : null;
	const clockDeviceId =
		typeof opts.clockDeviceId === "string" && opts.clockDeviceId.trim().length > 0
			? opts.clockDeviceId.trim()
			: typeof metadata.clock_device_id === "string" && metadata.clock_device_id.trim().length > 0
				? metadata.clock_device_id
				: opts.deviceId;

	// Resolve session project so peers can reconstruct the project association.
	const sessionProject = row?.session_id
		? (d
				.select({ project: schema.sessions.project })
				.from(schema.sessions)
				.where(eq(schema.sessions.id, row.session_id))
				.get()?.project ?? null)
		: null;

	// Build payload from the memory row so peers can reconstruct the full item.
	// Explicit payload override wins except for authoritative scope_id on upserts.
	let payloadJson: string | null;
	if (opts.payload) {
		payloadJson = toJson(
			row && opts.opType === "upsert" ? { ...opts.payload, scope_id: scopeId } : opts.payload,
		);
	} else if (row && opts.opType === "upsert") {
		payloadJson = toJson(opPayloadFromRow(row, sessionProject, scopeId));
	} else {
		payloadJson = null;
	}

	writeReplicationRow(db, d, {
		op_id: opId,
		entity_type: "memory_item",
		entity_id: entityId,
		op_type: opts.opType,
		payload_json: payloadJson,
		clock_rev: rev,
		clock_updated_at: updatedAt,
		clock_device_id: clockDeviceId,
		device_id: opts.deviceId,
		created_at: nextOwnOpStamp(db, opts.deviceId, now),
		scope_id: scopeId,
	});
	return opId;
}

function writeReplicationRow(
	db: Database,
	orm: ReturnType<typeof drizzle>,
	row: typeof schema.replicationOps.$inferInsert,
): void {
	accountCaptureWrite(db, orm.insert(schema.replicationOps).values(row).run());
}

function deterministicReassignOpId(
	operationId: string,
	memoryId: string,
	oldScopeId: string,
	newScopeId: string,
	side: "old" | "new",
): string {
	return `reassign_${createHash("sha256")
		.update(JSON.stringify([operationId, memoryId, oldScopeId, newScopeId, side]))
		.digest("hex")}`;
}

function reassignmentEntityId(existing: MemoryItemRow): string {
	return existing.import_key ?? String(existing.id);
}

function writeUnretiredReassignment(
	db: Database,
	entityId: string,
	scopeId: string,
	write: () => void,
): void {
	db.transaction(() => {
		assertMemoryScopeNotRetired(db, entityId, scopeId);
		write();
	}).immediate();
}

/** A reassigned memory's metadata: the new clock and scope, and the reassignment that moved it. */
function reassignedMetadata(
	metadataJson: string | null,
	input: {
		deviceId: string;
		operationId: string;
		oldScopeId: string;
		newScopeId: string;
		revision: number;
	},
): Record<string, unknown> {
	const metadata = fromJson(metadataJson);
	Object.assign(metadata, { clock_device_id: input.deviceId, scope_id: input.newScopeId });
	metadata.last_scope_reassignment = {
		operation_id: input.operationId,
		old_scope_id: input.oldScopeId,
		new_scope_id: input.newScopeId,
		revision: input.revision,
	};
	return metadata;
}

export interface RecordScopeReassignmentInput {
	operationId: string;
	memoryId: number;
	oldScopeId: string;
	newScopeId: string;
	deviceId: string;
	createdAt?: string;
	/** Named attachments keep the same Project field as their source upserts. */
	projectFromSession?: boolean;
	/** Validate and record this proof with the reassignment revision. */
	legacySourceReceipt?: LegacySourceReceiptProof;
	/**
	 * Record `deviceId` as the origin of a memory this device wrote before it had
	 * a sync identity, in the same write. See `claimLocalOrigin`.
	 */
	claimLocalOrigin?: boolean;
}

function stampReassignmentReceipt(
	db: Database,
	metadata: Record<string, unknown>,
	entityId: string,
	{
		oldScopeId,
		newScopeId,
		deviceId,
	}: Pick<RecordScopeReassignmentInput, "oldScopeId" | "newScopeId" | "deviceId">,
	proof: LegacySourceReceiptProof | undefined,
) {
	if (!proof) return;
	requireLegacySourceReceipt(db, {
		sourceScopeId: oldScopeId,
		destinationScopeId: newScopeId,
		entityId,
		authenticatedAuthor: deviceId,
		proof,
	});
	metadata[LEGACY_SOURCE_RECEIPT_FIELD] = proof;
}

/** The two sides of this device's move, as its log holds them. */
function ownMoveSides(
	deviceId: string,
	move: [operationId: string, memoryId: string, oldScopeId: string, newScopeId: string],
) {
	const change = (side: "old" | "new") => ({
		op_id: deterministicReassignOpId(...move, side),
		device_id: deviceId,
		entity_id: move[1],
		op_type: REASSIGN_SCOPE_OP_TYPE,
	});
	return { oldSide: change("old"), newSide: change("new") };
}

/** The IDs of this move in the log, and its revision. Null when it isn't there yet. */
function loggedReassignment(
	db: Database,
	sides: ReturnType<typeof ownMoveSides>,
): { oldOpId: string; newOpId: string; revision: number } | null {
	const oldSide = loggedRevision(db, sides.oldSide);
	const newSide = loggedRevision(db, sides.newSide);
	if (!oldSide && !newSide) return null;
	if (!oldSide || !newSide || oldSide.revision !== newSide.revision)
		throw new Error("reassign_replay_conflict");
	return { oldOpId: oldSide.id, newOpId: newSide.id, revision: Number(oldSide.revision) };
}

/** Files a reassigned copy in its new Space. Returns the ID of the placement that ends, if any. */
function moveReassignedCopy(
	db: Database,
	{ memoryId, deviceId, claimLocalOrigin: claims }: RecordScopeReassignmentInput,
	{
		scope_id,
		rev,
		updated_at,
		metadata_json,
	}: { scope_id: string; rev: number; updated_at: string; metadata_json: string },
): string | null {
	return withNewPlacement(db, { memoryId, deviceId }, () => {
		if (claims) claimLocalOrigin(db, memoryId, deviceId);
		drizzle(db)
			.update(schema.memoryItems)
			.set({ scope_id, rev, updated_at, metadata_json })
			.where(eq(schema.memoryItems.id, memoryId))
			.run();
	});
}

export function recordScopeReassignment(
	db: Database,
	opts: RecordScopeReassignmentInput,
): { revision: number; oldOpId: string; newOpId: string } {
	const operationId = requiredPayloadText(opts.operationId);
	const oldScopeId = requiredPayloadText(opts.oldScopeId);
	const newScopeId = requiredPayloadText(opts.newScopeId);
	const deviceId = requiredPayloadText(opts.deviceId);
	if (
		!operationId ||
		!oldScopeId ||
		!newScopeId ||
		oldScopeId === newScopeId ||
		!deviceId ||
		!Number.isSafeInteger(opts.memoryId) ||
		opts.memoryId <= 0
	) {
		throw new Error("reassign_input_invalid");
	}
	const d = drizzle(db);
	const existing = d
		.select()
		.from(schema.memoryItems)
		.where(eq(schema.memoryItems.id, opts.memoryId))
		.get();
	if (!existing) throw new Error("reassign_memory_not_found");
	const memoryId = reassignmentEntityId(existing);
	const sides = ownMoveSides(deviceId, [operationId, memoryId, oldScopeId, newScopeId]);
	const logged = loggedReassignment(db, sides);
	if (logged) return logged;
	if ((cleanText(existing.scope_id) ?? DEFAULT_SYNC_SCOPE_ID) !== oldScopeId) {
		throw new Error("reassign_old_scope_mismatch");
	}
	const revision = Number(existing.rev ?? 0) + 1;
	const oldOpId = loggedOpId(db, { ...sides.oldSide, clock_rev: revision }).id;
	const newOpId = loggedOpId(db, { ...sides.newSide, clock_rev: revision }).id;
	const createdAt = opts.createdAt ?? new Date().toISOString();
	const reassignment = { deviceId, operationId, oldScopeId, newScopeId, revision };
	const common = {
		operation_id: operationId,
		memory_id: memoryId,
		old_scope_id: oldScopeId,
		new_scope_id: newScopeId,
		revision,
	};
	const write = db.transaction(() => {
		const metadata = reassignedMetadata(existing.metadata_json, reassignment);
		stampReassignmentReceipt(db, metadata, memoryId, reassignment, opts.legacySourceReceipt);
		const ended = moveReassignedCopy(
			db,
			{ ...opts, deviceId },
			{
				scope_id: newScopeId,
				rev: revision,
				updated_at: createdAt,
				metadata_json: toJson(metadata),
			},
		);
		const updated = d
			.select()
			.from(schema.memoryItems)
			.where(eq(schema.memoryItems.id, opts.memoryId))
			.get();
		if (!updated) throw new Error("reassign_memory_not_found");
		const insert = db.prepare(`INSERT INTO replication_ops(
			op_id, entity_type, entity_id, op_type, payload_json, clock_rev,
			clock_updated_at, clock_device_id, device_id, created_at, scope_id
		) VALUES (?, 'memory_item', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
		const newSide = {
			...buildPayloadFromMemoryRow(updated),
			project: recordedReassignmentProject(db, updated, opts.projectFromSession),
			...common,
			side: "new",
			scope_id: newScopeId,
		};
		for (const [opId, payload, scopeId] of [
			[oldOpId, { ...common, side: "old", ...placementField(ended) }, oldScopeId],
			[newOpId, newSide, newScopeId],
		] as const) {
			insert.run(
				opId,
				memoryId,
				REASSIGN_SCOPE_OP_TYPE,
				toJson(payload),
				revision,
				createdAt,
				deviceId,
				deviceId,
				nextOwnOpStamp(db, deviceId, createdAt),
				scopeId,
			);
			recordOpCopy(db, opId, opts.memoryId);
		}
	});
	writeUnretiredReassignment(db, memoryId, newScopeId, write);
	return { revision, oldOpId, newOpId };
}

function reassignmentWireProject(
	memoryProject: string | null,
	sessionProject: string | null,
	fromSession?: boolean,
) {
	return fromSession ? sessionProject : (cleanText(memoryProject) ?? sessionProject);
}

function recordedReassignmentProject(
	db: Database,
	memory: Pick<MemoryItemRow, "project" | "session_id">,
	fromSession?: boolean,
) {
	const sessionProject = memory.session_id
		? (db
				.prepare<[number], string | null>("SELECT project FROM sessions WHERE id = ?")
				.pluck()
				.get(memory.session_id) ?? null)
		: null;
	return reassignmentWireProject(
		memory.project,
		fromSession ? sessionProject : cleanText(sessionProject),
		fromSession,
	);
}

/**
 * Gives one of this device's ops a fresh place at the end of its stream, for a scope it was
 * just placed in. An op moved into a scope's stream keeps its old position there, which a peer
 * that already read past it never returns to. The copy has the op's content, scope and conflict
 * clock under a new ID and stamp, and names the stored copy the op names, so it moves as the op
 * would. A peer that has the op skips the copy by its clock. Ops from other devices are never
 * served by this one, and legacy `local` ops, which name no device, are left as they are.
 * Returns the copy's op ID, or null when nothing was written.
 */
export function reissueOwnOpInScope(
	db: Database,
	opId: string,
	localDeviceId: string,
	now = new Date().toISOString(),
): string | null {
	const op = db.prepare("SELECT * FROM replication_ops WHERE op_id = ?").get(opId) as
		| ReplicationOp
		| undefined;
	if (!op || !localDeviceId) return null;
	if (op.device_id !== localDeviceId || op.clock_device_id !== localDeviceId) return null;
	return withOwnOpWriteLock(db, () => {
		const { id: reissuedId, logged } = loggedOpId(db, { ...op, op_id: `rescoped:${op.op_id}` });
		if (logged) return null;
		db.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type,
				payload_json, clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
			reissuedId,
			op.entity_type,
			op.entity_id,
			op.op_type,
			op.payload_json,
			op.clock_rev,
			op.clock_updated_at,
			op.clock_device_id,
			op.device_id,
			nextOwnOpStamp(db, localDeviceId, now),
			op.scope_id,
		);
		if (tableExists(db, "replication_op_copies"))
			db.prepare(`INSERT OR IGNORE INTO replication_op_copies(op_id, copy_id)
				SELECT ?, copy_id FROM replication_op_copies WHERE op_id = ?`).run(reissuedId, op.op_id);
		return reissuedId;
	});
}

export function recordAccessCleanupOp(
	db: Database,
	opts: {
		importKey: string;
		deviceId: string;
		cleanupScopeId: string;
		clockRev: number;
		clockUpdatedAt: string;
		clockDeviceId?: string;
		createdAt?: string;
		targetPeerDeviceId?: string | null;
		reason?: string | null;
		placementId?: string | null;
		opId?: string;
	},
): string {
	const d = drizzle(db);
	const opId = opts.opId ?? randomUUID();
	const now = opts.createdAt ?? new Date().toISOString();
	const payload = {
		cleanup_scope_id: opts.cleanupScopeId,
		reason: cleanText(opts.reason) ?? "scope_access_cleanup",
		...(cleanText(opts.targetPeerDeviceId)
			? { target_peer_device_id: cleanText(opts.targetPeerDeviceId) }
			: {}),
		...placementField(opts.placementId ?? null),
	};
	withOwnOpWriteLock(db, () =>
		d
			.insert(schema.replicationOps)
			.values({
				op_id: opId,
				entity_type: "memory_item",
				entity_id: opts.importKey,
				op_type: ACCESS_CLEANUP_OP_TYPE,
				payload_json: toJson(payload),
				clock_rev: opts.clockRev,
				clock_updated_at: opts.clockUpdatedAt,
				clock_device_id: opts.clockDeviceId ?? opts.deviceId,
				device_id: opts.deviceId,
				created_at: nextOwnOpStamp(db, opts.deviceId, now),
				scope_id: DEFAULT_SYNC_SCOPE_ID,
			})
			.run(),
	);
	return opId;
}

// Load replication ops with cursor pagination

/** Parse a `created_at|op_id` cursor into its two components. */
function parseCursor(cursor: string): [createdAt: string, opId: string] | null {
	const idx = cursor.indexOf("|");
	if (idx < 0) return null;
	return [cursor.slice(0, idx), cursor.slice(idx + 1)];
}

/** Build a `created_at|op_id` cursor string. */
function computeCursor(createdAt: string, opId: string): string {
	return `${createdAt}|${opId}`;
}

/**
 * Load replication ops created after `cursor`, ordered by (created_at, op_id).
 *
 * Returns `[ops, nextCursor]` where nextCursor is the cursor for the last
 * returned row (or null if no rows matched). The cursor format is
 * `created_at|op_id`.
 */
export function loadReplicationOpsSince(
	db: Database,
	cursor: string | null,
	limit = 100,
	deviceId?: string,
	scopeId?: string | null,
): [ReplicationOp[], string | null] {
	const d = drizzle(db);
	const t = schema.replicationOps;
	const conditions = [];
	const scopeFilterRequested = scopeId !== undefined;
	const effectiveScopeId = normalizeSyncStateScopeId(scopeId);

	if (cursor) {
		const parsed = parseCursor(cursor);
		if (parsed) {
			const [createdAt, opId] = parsed;
			// A row comparison lets the index start at the position. Written as two conditions,
			// SQLite reads the log from its start to get there.
			conditions.push(sql`(${t.created_at}, ${t.op_id}) > (${createdAt}, ${opId})`);
		}
	}

	if (deviceId) {
		conditions.push(
			or(and(eq(t.device_id, deviceId), eq(t.clock_device_id, deviceId)), eq(t.device_id, "local")),
		);
	}

	if (scopeFilterRequested) {
		conditions.push(
			effectiveScopeId === DEFAULT_SYNC_SCOPE_ID
				? or(isNull(t.scope_id), eq(t.scope_id, DEFAULT_SYNC_SCOPE_ID))
				: eq(t.scope_id, effectiveScopeId),
		);
	}

	const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

	const rows = d
		.select()
		.from(t)
		.where(whereClause)
		.orderBy(t.created_at, t.op_id)
		.limit(limit)
		.all();

	const ops: ReplicationOp[] = rows.map((r) => ({
		op_id: r.op_id,
		entity_type: r.entity_type,
		entity_id: r.entity_id,
		op_type: r.op_type,
		payload_json: r.payload_json,
		clock_rev: r.clock_rev,
		clock_updated_at: r.clock_updated_at,
		clock_device_id: r.clock_device_id,
		device_id: r.device_id,
		created_at: r.created_at,
		scope_id: r.scope_id,
	}));

	let nextCursor: string | null = null;
	if (rows.length > 0) {
		const last = rows.at(-1);
		if (last) {
			nextCursor = computeCursor(last.created_at, last.op_id);
		}
	}

	return [ops, nextCursor];
}

/**
 * Trims a pull page to the byte cap. The next page starts after the last op
 * returned, so ops filtered out after it are scanned and filtered again.
 */
function opsPageWithinBytes(
	ops: ReplicationOp[],
	nextCursor: string | null,
	maxBytes = SYNC_PAGE_MAX_BYTES,
): { ops: ReplicationOp[]; nextCursor: string | null } {
	const kept = entriesWithinBytes(ops, maxBytes);
	const last = ops[kept - 1];
	if (kept === ops.length || !last) return { ops, nextCursor };
	return { ops: ops.slice(0, kept), nextCursor: computeCursor(last.created_at, last.op_id) };
}

export function loadReplicationOpsForPeer(
	db: Database,
	options: LoadReplicationOpsForPeerOptions,
): LoadReplicationOpsForPeerResult {
	const scopeFilterRequested = options.scopeId !== undefined;
	const effectiveScopeId = normalizeSyncStateScopeId(options.scopeId);
	const boundary = getSyncResetState(db, scopeFilterRequested ? options.scopeId : undefined);
	const since = normalizeCursor(options.since);
	const requestedGeneration = options.generation ?? null;
	const requestedSnapshotId = normalizeCursor(options.snapshotId);
	const requestedBaselineCursor = normalizeCursor(options.baselineCursor);
	const hasAnyBoundaryField =
		requestedGeneration != null || requestedSnapshotId != null || requestedBaselineCursor != null;

	if (requestedGeneration != null && requestedGeneration !== boundary.generation) {
		return resetRequired(boundary, "generation_mismatch");
	}

	const hasCompleteBoundary =
		requestedGeneration != null &&
		requestedSnapshotId != null &&
		requestedBaselineCursor === boundary.baseline_cursor;

	if (!hasAnyBoundaryField || !hasCompleteBoundary) {
		return resetRequired(boundary, "boundary_mismatch");
	}

	if (
		requestedSnapshotId !== boundary.snapshot_id ||
		requestedBaselineCursor !== boundary.baseline_cursor
	) {
		return resetRequired(boundary, "boundary_mismatch");
	}

	if (
		since != null &&
		boundary.retained_floor_cursor != null &&
		since < boundary.retained_floor_cursor
	) {
		return resetRequired(boundary, "stale_cursor");
	}

	const [ops, nextCursor] = loadReplicationOpsSince(
		db,
		since,
		options.limit,
		// `/v1/ops` is an author stream, not a Space relay. Even when a
		// scoped request filters by `scope_id`, this keeps returned ops authored
		// by the serving device (plus legacy `local` rows) so receivers can keep
		// rejecting batches whose device_id / clock_device_id do not match the
		// authenticated peer.
		options.deviceId,
		effectiveScopeId,
	);
	const peerBoundaryOps = ops.filter((op) => {
		if (op.entity_type !== "memory_item") return true;
		if (retirementBlocksMemoryOp(db, op)) return false;
		if (op.op_type === ACCESS_CLEANUP_OP_TYPE || op.op_type === REASSIGN_SCOPE_OP_TYPE) {
			return true;
		}
		const scopeId = cleanText(op.scope_id);
		// Sync without a coordinator filters these default-scope ops itself, after this load.
		if (options.coordinatorFreeLane) return scopeId === DEFAULT_SYNC_SCOPE_ID;
		return Boolean(scopeId && scopeId !== DEFAULT_SYNC_SCOPE_ID);
	});
	const page = opsPageWithinBytes(peerBoundaryOps, nextCursor, options.maxBytes);
	return { reset_required: false, boundary, ...page };
}

function snapshotClockDeviceId(payload: MemoryPayload, row: MemoryItemRow): string {
	const metadata = payload.metadata_json;
	if (typeof metadata?.clock_device_id === "string" && metadata.clock_device_id.trim())
		return metadata.clock_device_id.trim();
	return String(row.origin_device_id ?? "local");
}

function unretiredSnapshotPayload(
	db: Database,
	row: MemoryItemRow,
	sourceDeviceId?: string,
): MemoryPayload | null {
	if (sourceDeviceId && memorySourceNamespace(row.import_key ?? "") !== sourceDeviceId) return null;
	const payload = buildPayloadFromMemoryRow(row);
	if (
		!retirementAllowsSnapshot(
			db,
			String(row.import_key ?? ""),
			payload as unknown as Record<string, unknown>,
			cleanText(row.scope_id),
		)
	)
		return null;
	return payload;
}

type SnapshotRow = { memory: MemoryItemRow; sessionProject: string | null };

const snapshotRowMemory = (row: SnapshotRow): MemoryItemRow => row.memory;

/** A snapshot upsert names the session project, so receivers file it under the right Project. */
function snapshotUpsertPayload(
	db: Database,
	payload: MemoryPayload,
	row: SnapshotRow,
): Record<string, unknown> {
	return { ...payload, project: row.sessionProject ?? null, ...sentPlacement(db, row.memory) };
}

/**
 * A deleted memory's snapshot item names it, its scope, its origin and when it
 * was deleted, and none of its content. The item's clock fields carry its revision.
 */
function snapshotDeletionPayload(
	db: Database,
	payload: MemoryPayload,
	options: {
		importKey: string;
		clock: readonly [number, string, string];
		projectMoveEvidence?: boolean;
	},
): Record<string, unknown> {
	const base = {
		scope_id: payload.scope_id,
		origin_device_id: payload.origin_device_id,
		active: 0,
		deleted_at: payload.deleted_at,
		has_deleted_at: payload.deleted_at != null,
	};
	if (!options.projectMoveEvidence) return base;
	const evidence = projectMoveDeletionEvidence(db, {
		source: "row",
		key: options.importKey,
		scopeId: payload.scope_id,
		origin: payload.origin_device_id,
		metadata: payload.metadata_json,
		clock: options.clock,
	});
	return {
		...base,
		inactive_kind: evidence.kind,
		...(evidence.kind === "retracted" && evidence.marker
			? { metadata_json: { last_scope_reassignment: evidence.marker } }
			: {}),
	};
}

/**
 * Whether a snapshot leaves this copy out for the peer. A row left out for its Project's record is
 * reported to the caller.
 */
function isSnapshotCopyRefused(
	db: Database,
	copy: StoredMemoryCopy,
	{ peerDeviceId, onProjectPassed }: LoadMemorySnapshotPageForPeerOptions,
	{
		duplicated,
		projectSpaces,
	}: { duplicated: ReadonlySet<string>; projectSpaces: ProjectSpaceRules | null },
): boolean {
	const refusal = storedCopyRefusal(db, copy, peerDeviceId ?? null, duplicated, projectSpaces);
	if (!refusal) return false;
	// One that only waits for its first record is passed here too: no later page brings it.
	if (refusal.projectMoveHeld || refusal.passedProject !== undefined) {
		const project = projectOutsideSpace(db, projectSpaces, copy);
		if (project !== null) onProjectPassed?.(project);
	}
	return true;
}

/** The snapshot item for one memory row, or null when the peer may not receive it. */
function snapshotItemForPeer(
	db: Database,
	row: SnapshotRow,
	importKey: string,
	options: LoadMemorySnapshotPageForPeerOptions,
	duplicated: ReadonlySet<string>,
	projectSpaces: ProjectSpaceRules | null = null,
): SyncMemorySnapshotItem | null {
	if (options.sharedOnly && storedMemoryReach(row.memory, row.memory.scope_id ?? "").private)
		return null;
	const payload = unretiredSnapshotPayload(db, row.memory, options.sourceDeviceId);
	if (!payload) return null;
	const deleted = sentAsDeletion(row.memory);
	const copy = {
		memoryId: row.memory.id,
		version: row.memory,
		payload: payload as unknown as Record<string, unknown>,
		memoryProject: row.memory.project,
		project: row.sessionProject,
		scopeId: cleanText(row.memory.scope_id),
		deleted,
	};
	if (isSnapshotCopyRefused(db, copy, options, { duplicated, projectSpaces })) return null;
	if (snapshotCopyCutoffRefuses(db, copy.scopeId, row.memory.id, importKey, options)) return null;
	const clock = [
		Number(row.memory.rev ?? 0),
		String(row.memory.updated_at ?? row.memory.created_at ?? new Date().toISOString()),
		snapshotClockDeviceId(payload, row.memory),
	] as const;
	const item: SyncMemorySnapshotItem = {
		entity_id: importKey,
		op_type: deleted ? "delete" : "upsert",
		payload_json: toJson(
			deleted
				? snapshotDeletionPayload(db, payload, {
						importKey,
						clock,
						projectMoveEvidence: options.projectMoveEvidence,
					})
				: snapshotUpsertPayload(db, payload, row),
		),
		clock_rev: clock[0],
		clock_updated_at: clock[1],
		clock_device_id: clock[2],
	};
	return deleted ? item : signedEntry(db, item, row.memory, copy.scopeId, options.keysDir);
}

function snapshotCopyCutoffRefuses(
	db: Database,
	scopeId: string | null,
	memoryId: number,
	importKey: string,
	{
		legacySourceCutoff: cutoff,
		localDeviceId,
		sourceDeviceId,
	}: LoadMemorySnapshotPageForPeerOptions,
): boolean {
	if (!scopeId || !cutoff?.scopeIds.has(scopeId)) return false;
	const reason = legacySourceSendRefusal(db, {
		sourceScopeId: scopeId,
		localDeviceId: localDeviceId ?? sourceDeviceId,
		copy: { memoryId, importKey },
	});
	if (!reason) return false;
	cutoff.onRefusal?.(scopeId, reason);
	return true;
}

export interface CoordinatorFreeSnapshotPageOptions {
	localDeviceId: string;
	peerDeviceId: string;
	pageToken?: string | null;
	limit?: number;
	maxBytes?: number;
	/** Largest single item the transport can carry. A larger one throws SyncEntryTooLargeError. */
	maxEntryBytes?: number;
	/** Rows one page may read. A page that reaches it ends there, short or not, with a token. */
	maxScannedRows?: number;
	/** Where this device's signing key is, for statements about the versions it wrote. */
	keysDir?: string;
}

const COORDINATOR_FREE_SNAPSHOT_SCAN_ROWS = 2000;

const COORDINATOR_FREE_SNAPSHOT_ROWS = `SELECT memory.*, session.project AS session_project
	FROM memory_items AS memory JOIN sessions AS session ON session.id = memory.session_id
	WHERE memory.scope_id = ? AND memory.origin_device_id = ? AND memory.visibility = 'shared'
	AND memory.import_key IS NOT NULL`;

function coordinatorFreeSnapshotRows(
	db: Database,
	localDeviceId: string,
	where: { after: { importKey: string; id: number } | null; limit: number } | { keys: string[] },
): SnapshotRow[] {
	const params: unknown[] = [DEFAULT_SYNC_SCOPE_ID, localDeviceId];
	let sql = COORDINATOR_FREE_SNAPSHOT_ROWS;
	if ("keys" in where) {
		sql += ` AND memory.import_key IN (${where.keys.map(() => "?").join(", ")})`;
		params.push(...where.keys);
	} else if (where.after) {
		sql += " AND (memory.import_key > ? OR (memory.import_key = ? AND memory.id > ?))";
		params.push(where.after.importKey, where.after.importKey, where.after.id);
	}
	sql += " ORDER BY memory.import_key, memory.id";
	if (!("keys" in where)) {
		sql += " LIMIT ?";
		params.push(where.limit);
	}
	const rows = db.prepare(sql).all(...params) as Array<
		MemoryItemRow & { session_project: string | null }
	>;
	return rows.map(({ session_project, ...memory }) => ({
		memory: memory as MemoryItemRow,
		sessionProject: cleanText(session_project),
	}));
}

/**
 * The snapshot item for one of this device's rows, under every rule a lane op follows: the
 * peer may read the copy by its visibility and Project, the copy is this device's own, says
 * `shared` and is the only row for its key, and its clock names this device. A live copy goes
 * as its full current body, a forgotten one as a deletion without content.
 */
function coordinatorFreeSnapshotItem(
	db: Database,
	row: SnapshotRow,
	options: CoordinatorFreeSnapshotPageOptions,
	duplicated: ReadonlySet<string>,
): SyncMemorySnapshotItem | null {
	const importKey = String(row.memory.import_key ?? "").trim();
	if (!importKey) return null;
	if (coordinatorFreeRowRefusal(db, options.localDeviceId, row.memory)) return null;
	const item = snapshotItemForPeer(db, row, importKey, options, duplicated);
	return item?.clock_device_id === options.localDeviceId ? item : null;
}

/**
 * One page of this device's current state for sync without a coordinator, in import-key order.
 * Each call reads the store as it is then. An item too large for the transport throws, so the
 * caller keeps its page token.
 */
function snapshotTokenAfter(row: { importKey: string; id: number } | null): string | null {
	return row ? makeSnapshotPageToken(row.importKey, row.id) : null;
}

export function loadCoordinatorFreeSnapshotPage(
	db: Database,
	options: CoordinatorFreeSnapshotPageOptions,
): { items: SyncMemorySnapshotItem[]; nextPageToken: string | null } {
	const page: SnapshotPageFill = {
		items: [],
		bytes: 0,
		limit: Math.max(1, Math.min(options.limit ?? 200, 1000)),
		maxBytes: options.maxBytes ?? SYNC_PAGE_MAX_BYTES,
		after: parseSnapshotPageToken(options.pageToken),
	};
	const maxScanned = Math.max(1, options.maxScannedRows ?? COORDINATOR_FREE_SNAPSHOT_SCAN_ROWS);
	let scanned = 0;
	for (;;) {
		const batch = Math.min(page.limit, maxScanned - scanned);
		const rows = coordinatorFreeSnapshotRows(db, options.localDeviceId, {
			after: page.after,
			limit: batch,
		});
		const full = fillSnapshotPage(db, rows, options, page);
		scanned += rows.length;
		const more = rows.length === batch;
		// A page ends when it is full, when the rows run out, or when it has read its share of
		// rows, so a store whose rows are mostly filtered out still answers each request quickly.
		if (full || (more && scanned >= maxScanned))
			return { items: page.items, nextPageToken: snapshotTokenAfter(page.after) };
		if (!more) return { items: page.items, nextPageToken: null };
	}
}

interface SnapshotPageFill {
	items: SyncMemorySnapshotItem[];
	bytes: number;
	limit: number;
	maxBytes: number;
	/** The last row this page covers, where the next page starts after. */
	after: { importKey: string; id: number } | null;
}

/**
 * Adds the rows' items to the page in order. True when the page is full, which it is before an
 * item that would not fit, so that item starts the next page and is sized there on its own.
 */
function fillSnapshotPage(
	db: Database,
	rows: SnapshotRow[],
	options: CoordinatorFreeSnapshotPageOptions,
	page: SnapshotPageFill,
): boolean {
	const duplicated = duplicatedCopyKeys(db, rows.map(snapshotRowMemory));
	for (const row of rows) {
		const item = coordinatorFreeSnapshotItem(db, row, options, duplicated);
		if (item) {
			if (page.items.length >= page.limit) return true;
			const size = snapshotItemBytes(item, item.entity_id, options.maxEntryBytes);
			if (page.items.length > 0 && page.bytes + size > page.maxBytes) return true;
			page.items.push(item);
			page.bytes += size;
		}
		page.after = { importKey: String(row.memory.import_key), id: Number(row.memory.id) };
	}
	return false;
}

/** The current snapshot items for these keys, decided again right before a push request. */
export function coordinatorFreeSnapshotItemsForKeys(
	db: Database,
	keys: string[],
	options: Omit<CoordinatorFreeSnapshotPageOptions, "pageToken" | "limit" | "maxBytes">,
): SyncMemorySnapshotItem[] {
	if (keys.length === 0) return [];
	const rows = coordinatorFreeSnapshotRows(db, options.localDeviceId, { keys });
	const duplicated = duplicatedCopyKeys(db, rows.map(snapshotRowMemory));
	return rows.flatMap((row) => coordinatorFreeSnapshotItem(db, row, options, duplicated) ?? []);
}

/**
 * `prepareReply` for a page of a first read for a pair. Call it before the page is read. The page
 * goes out whole or not at all, because its reader goes on after it and never asks for a memory
 * that was cut out.
 */
export function prepareSnapshotReply(
	db: Database,
	options: Parameters<typeof coordinatorFreeSnapshotItemsForKeys>[2],
) {
	const changed = watchSending(db, options.peerDeviceId);
	let items: readonly SyncMemorySnapshotItem[] = [];
	const allStillGo = () => {
		const keys = items.map((item) => item.entity_id);
		const rebuilt = coordinatorFreeSnapshotItemsForKeys(db, keys, options);
		const now = new Set(rebuilt.map((item) => JSON.stringify(item)));
		return items.every((item) => now.has(JSON.stringify(item)));
	};
	return {
		carries: (page: readonly SyncMemorySnapshotItem[]) => {
			items = page;
		},
		revision: (): ReplyRevision => (!changed() || allStillGo() ? null : "hold"),
		withoutContent: (): ReplyRevision => "hold",
	};
}

export function loadMemorySnapshotPageForPeer(
	db: Database,
	options: LoadMemorySnapshotPageForPeerOptions,
): LoadMemorySnapshotPageForPeerResult {
	const effectiveScopeId = normalizeSyncStateScopeId(options.scopeId);
	const cutoff = durableLegacyCutoff(db, options.legacySourceCutoff);
	if (!db.inTransaction && cutoff?.scopeIds.size)
		return db.transaction(() => loadMemorySnapshotPageForPeer(db, options))();
	return readMemorySnapshotPage(db, { ...options, legacySourceCutoff: cutoff }, effectiveScopeId);
}

function durableLegacyCutoff(db: Database, configured?: LegacySourceCutoffSelection) {
	const scopeIds = legacySourceTransportScopes(db, configured?.scopeIds);
	return scopeIds?.size ? { ...configured, scopeIds } : undefined;
}

function readMemorySnapshotPage(
	db: Database,
	options: LoadMemorySnapshotPageForPeerOptions,
	effectiveScopeId: string,
): LoadMemorySnapshotPageForPeerResult {
	const cutoff = options.legacySourceCutoff;
	// An empty final page would incorrectly finish bootstrap for a held source.
	if (cutoff?.scopeIds.has(effectiveScopeId))
		requireLegacySourceAdmission(db, effectiveScopeId, cutoff.admission);
	const boundary = getSyncResetState(db, options.scopeId);
	if (!canReadSnapshotBoundary(db, options, effectiveScopeId, boundary))
		return { boundary, items: [], nextPageToken: null, hasMore: false };

	// Cap raised to 5000 to support elevated bootstrap page sizes (default 2000).
	const limit = Math.max(1, Math.min(options.limit ?? 200, 5000));
	const receipts = scopedSnapshotReceiptWindow(db, options, effectiveScopeId);
	const page: ScopedSnapshotFill = {
		items: [],
		bytes: 0,
		after: parseSnapshotPageToken(receipts ? receipts.cursor : options.pageToken),
		token: null,
		limit,
		maxBytes: options.maxBytes ?? SYNC_PAGE_MAX_BYTES,
		receipts,
		projectSpaces: snapshotProjectSpaces(db, effectiveScopeId),
	};
	const rowsAfter = scopedSnapshotRowsReader(db, effectiveScopeId);
	// Scan at least a page's worth of rows to limit keyset round trips.
	const scanBatchSize = Math.max(limit, Math.min(limit * 3, 10000));
	for (let scanned = 0; ; scanned += scanBatchSize) {
		if (isScanSpent(scanned, page, options))
			return finishScopedSnapshotPage(boundary, page, rowsAfter(page.after, 1).length > 0);
		const rows = rowsAfter(page.after, scanBatchSize);
		const filled = fillScopedSnapshotBatch(db, rows, options, page);
		if (filled === "more") return finishScopedSnapshotPage(boundary, page, true);
		if (filled === "count")
			return finishScopedSnapshotPage(boundary, page, rowsAfter(page.after, 1).length > 0);
		if (rows.length < scanBatchSize) return finishScopedSnapshotPage(boundary, page, false);
	}
}

/** Without a token to go on from, the page isn't ended: it would read as the last one. */
function isScanSpent(
	scanned: number,
	page: ScopedSnapshotFill,
	{ maxScanRows }: LoadMemorySnapshotPageForPeerOptions,
): boolean {
	return maxScanRows !== undefined && scanned >= maxScanRows && page.token !== null;
}

/** Reads a scope's snapshot rows in (import_key, id) order. Exported for its query-plan test. */
export function scopedSnapshotRowsReader(db: Database, effectiveScopeId: string) {
	const d = drizzle(db);
	return (token: ReturnType<typeof parseSnapshotPageToken>, batchLimit: number) =>
		d
			.select({
				memory: schema.memoryItems,
				sessionProject: schema.sessions.project,
			})
			.from(schema.memoryItems)
			.innerJoin(schema.sessions, eq(schema.sessions.id, schema.memoryItems.session_id))
			.where(
				and(
					isNotNull(schema.memoryItems.import_key),
					effectiveScopeId === DEFAULT_SYNC_SCOPE_ID
						? sql`0 = 1`
						: eq(schema.memoryItems.scope_id, effectiveScopeId),
					token
						? or(
								gt(schema.memoryItems.import_key, token.importKey),
								and(
									eq(schema.memoryItems.import_key, token.importKey),
									gt(schema.memoryItems.id, token.id),
								),
							)
						: undefined,
				),
			)
			.orderBy(schema.memoryItems.import_key, schema.memoryItems.id)
			.limit(batchLimit)
			.all();
}

interface ScopedSnapshotFill {
	items: SyncMemorySnapshotItem[];
	bytes: number;
	after: ReturnType<typeof parseSnapshotPageToken>;
	token: string | null;
	limit: number;
	maxBytes: number;
	receipts: ReturnType<typeof scopedSnapshotReceiptWindow>;
	projectSpaces: ProjectSpaceRules | null;
}

/**
 * The Project records a snapshot of this Space is filtered by. A snapshot replaces what the peer
 * holds, so without confirmed records it pauses instead of leaving out what it cannot vouch for.
 * It also pauses while the Space's content waits for another reason.
 */
function snapshotProjectSpaces(db: Database, scopeId: string): ProjectSpaceRules | null {
	const config = readCoordinatorSyncConfig();
	const rules = loadProjectSpaceRules(db, config);
	const waits = loadSpaceHolds(db, config)(scopeId) !== null;
	if (waits || (followsProjectRecords(rules, scopeId) && !rules.confirmed))
		throw new TransferPausedError(scopeId);
	return rules;
}

/** Copies in this batch that a Space snapshot leaves out whatever the peer. */
interface ScopedSnapshotWithheld {
	/** Keys with more than one copy in one scope (`storedCopyWithheld`). */
	duplicated: ReadonlySet<string>;
	/** Ids of copies a newer copy elsewhere records moving out of their Space. */
	movedOut: ReadonlySet<number>;
}

function scopedSnapshotWithheld(db: Database, rows: SnapshotRow[]): ScopedSnapshotWithheld {
	const memories = rows.map(snapshotRowMemory);
	return {
		duplicated: duplicatedCopyKeys(db, memories),
		movedOut: copiesMovedOutOfScope(db, memories),
	};
}

/** The row's page item with its receipt pin, or null when the row stays out of the page. */
function scopedSnapshotCandidate(
	db: Database,
	row: SnapshotRow,
	importKey: string,
	options: LoadMemorySnapshotPageForPeerOptions,
	page: ScopedSnapshotFill,
	withheld: ScopedSnapshotWithheld,
) {
	if (withheld.movedOut.has(row.memory.id) || !isFromWantedAuthor(row, options)) return null;
	const raw = snapshotItemForPeer(
		db,
		row,
		importKey,
		options,
		withheld.duplicated,
		page.projectSpaces,
	);
	if (!raw) return null;
	return page.receipts ? page.receipts.prepare(raw) : { item: raw, pin: undefined };
}

function isFromWantedAuthor(
	row: SnapshotRow,
	{ authors, localDeviceId }: LoadMemorySnapshotPageForPeerOptions,
): boolean {
	if (!authors) return true;
	return (row.memory.origin_device_id === localDeviceId) === (authors === "local");
}

function fillScopedSnapshotBatch(
	db: Database,
	rows: SnapshotRow[],
	options: LoadMemorySnapshotPageForPeerOptions,
	page: ScopedSnapshotFill,
): "count" | "more" | undefined {
	const withheld = scopedSnapshotWithheld(db, rows);
	for (const [index, row] of rows.entries()) {
		const importKey = String(row.memory.import_key ?? "").trim();
		if (!importKey) continue;
		const candidate = scopedSnapshotCandidate(db, row, importKey, options, page, withheld);
		if (candidate) {
			const size = snapshotItemBytes(candidate.item, importKey, options.maxEntryBytes);
			// This row goes on the next page, so advance neither the cursor nor receipt pins.
			if (page.items.length && page.bytes + size > page.maxBytes) return "more";
			page.items.push(candidate.item);
			page.receipts?.record(candidate.pin);
			page.bytes += size;
		}
		page.after = { importKey, id: Number(row.memory.id) };
		page.token = makeSnapshotPageToken(importKey, page.after.id);
		if (page.items.length >= page.limit) return index < rows.length - 1 ? "more" : "count";
	}
}

function finishScopedSnapshotPage(
	boundary: SyncResetBoundary,
	page: ScopedSnapshotFill,
	hasMore: boolean,
): LoadMemorySnapshotPageForPeerResult {
	const continuation = hasMore ? page.token : null;
	return {
		boundary,
		items: page.items,
		nextPageToken: page.receipts ? page.receipts.continuation(continuation) : continuation,
		hasMore: continuation !== null,
	};
}

function scopedSnapshotReceiptWindow(
	db: Database,
	options: LoadMemorySnapshotPageForPeerOptions,
	scopeId: string,
) {
	if (!options.legacySourceCutoff?.scopeIds.size || scopeId === DEFAULT_SYNC_SCOPE_ID) return;
	return openSnapshotReceiptWindow(db, {
		scopeId,
		author: options.localDeviceId ?? options.sourceDeviceId ?? "",
		token: options.pageToken,
	});
}

function canReadSnapshotBoundary(
	db: Database,
	options: LoadMemorySnapshotPageForPeerOptions,
	effectiveScopeId: string,
	boundary: SyncResetBoundary,
): boolean {
	if (options.scopeId !== undefined && isLocalScope(db, effectiveScopeId)) return false;
	assertSnapshotPageBoundary(options, boundary);
	return (
		options.scopeId === undefined ||
		!snapshotScopeBlocked(db, effectiveScopeId, cleanText(options.peerDeviceId))
	);
}

function isLocalScope(db: Database, scopeId: string): boolean {
	const scope = db
		.prepare<[string], { authority_type: string | null }>(
			"SELECT authority_type FROM replication_scopes WHERE scope_id = ? LIMIT 1",
		)
		.get(scopeId);
	return scope?.authority_type === "local";
}

/**
 * Whether a snapshot of this Space gives the peer nothing at all for now. A caller that would read
 * an empty page as the end of the snapshot asks this first.
 */
export function isSnapshotWithheld(db: Database, scopeId: string, peerDeviceId: string): boolean {
	return isLocalScope(db, scopeId) || snapshotScopeBlocked(db, scopeId, peerDeviceId);
}

function assertSnapshotPageBoundary(
	options: LoadMemorySnapshotPageForPeerOptions,
	boundary: ReturnType<typeof getSyncResetState>,
): void {
	if (options.generation !== boundary.generation) throw new Error("generation_mismatch");
	if (
		normalizeCursor(options.snapshotId) !== boundary.snapshot_id ||
		normalizeCursor(options.baselineCursor) !== boundary.baseline_cursor
	)
		throw new Error("boundary_mismatch");
}

export function hasUnsyncedSharedMemoryChanges(db: Database, limit = 25): SyncDirtyLocalState {
	// Single SQL query replacing the old O(N×M) JS loop that loaded every
	// memory item then queried replication_ops per-row.  This uses NOT EXISTS
	// to find shared memories whose current rev lacks a matching replication op,
	// which is exactly the "dirty" condition the old loop was checking.
	//
	// Visibility matching follows syncVisibilityAllowed semantics:
	//  - explicit 'shared', 'shared:default', 'shared:legacy' → sync-eligible
	//  - NULL/empty visibility with non-private content → sync-eligible (legacy default)
	//  - explicit 'private' or 'personal:*' → not sync-eligible
	//
	// A copy removed from this device only never gets an op, so it isn't waiting for one.
	const stmt = db.prepare(`
		SELECT count(*) as n FROM (
			SELECT 1 FROM memory_items m
			WHERE m.import_key IS NOT NULL
			  AND COALESCE(m.visibility, '') NOT LIKE 'private%'
			  AND COALESCE(m.visibility, '') NOT LIKE 'personal%'
			  AND NOT EXISTS (
				SELECT 1 FROM replication_ops r
				WHERE r.entity_type = 'memory_item'
				  AND r.entity_id = m.import_key
				  AND r.op_type = CASE WHEN m.deleted_at IS NOT NULL OR m.active = 0 THEN 'delete' ELSE 'upsert' END
				  AND r.clock_rev = COALESCE(m.rev, 0)
			  )
			  AND NOT ${removedHereSql(db, "m")}
			LIMIT ?
		)
	`);
	const row = stmt.get(limit) as { n: number } | undefined;
	const count = Number(row?.n ?? 0);
	return { dirty: count > 0, count };
}

/**
 * After ops were pruned: move the scope's retained floor, and have the backfill check every
 * memory again, because a memory whose current op was pruned needs a new one.
 *
 * The floor only moves forward. An op received after a prune can sort before the floor, and
 * pruning it later must not move the floor back below ops already pruned: a peer between the
 * two positions would then not be told it missed them, and this device would stamp its next op
 * after the lower floor (replication-op-stamp.ts). Call inside the prune's transaction.
 */
function recordPrunedFloor(db: Database, floorCursor: string, scopeId: string): void {
	const current = getSyncResetState(db, scopeId).retained_floor_cursor;
	if (current == null || floorCursor > current)
		setSyncResetState(db, { retained_floor_cursor: floorCursor }, scopeId);
	requestReplicationBackfillRecheck(db);
}

/**
 * Deletes a scope's ops up to and including (createdAt, opId) in stream order, and moves its
 * floor there in the same transaction. Returns how many ops it deleted.
 */
function deleteScopeOpsThrough(
	db: Database,
	scopeId: string,
	createdAt: string,
	opId: string,
): number {
	const scopeMatch =
		scopeId === DEFAULT_SYNC_SCOPE_ID ? "(scope_id IS NULL OR scope_id = ?)" : "scope_id = ?";
	return db
		.transaction(() => {
			const result = db
				.prepare(`DELETE FROM replication_ops WHERE ${scopeMatch}
					AND (created_at < ? OR (created_at = ? AND op_id <= ?))`)
				.run(scopeId, createdAt, createdAt, opId);
			const changes = result.changes ?? 0;
			if (changes > 0) recordPrunedFloor(db, computeCursor(createdAt, opId), scopeId);
			return changes;
		})
		.immediate();
}

export function pruneReplicationOps(
	db: Database,
	options?: {
		maxAgeDays?: number;
		maxSizeBytes?: number;
		maxDeleteOps?: number;
		maxRuntimeMs?: number;
		scopeId?: string | null;
	},
): ReplicationOpsPruneResult {
	const maxAgeDays = Math.max(1, Math.floor(options?.maxAgeDays ?? 30));
	const maxSizeBytes = Math.max(1, Math.floor(options?.maxSizeBytes ?? 512 * 1024 * 1024));
	const maxDeleteOps = Math.max(1, Math.floor(options?.maxDeleteOps ?? Number.MAX_SAFE_INTEGER));
	const maxRuntimeMs = Math.max(1, Math.floor(options?.maxRuntimeMs ?? Number.MAX_SAFE_INTEGER));
	const scopeId = normalizeSyncStateScopeId(options?.scopeId);
	const d = drizzle(db);
	const cutoff = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000).toISOString();
	const startedAt = Date.now();
	let deleted = 0;
	const deleteThroughCursor = (createdAt: string, opId: string): number =>
		deleteScopeOpsThrough(db, scopeId, createdAt, opId);
	const estimatedBytesBefore = estimateReplicationOpsScopeBytes(db, scopeId);
	if (estimatedBytesBefore == null) {
		throw new Error("replication_ops_size_unavailable");
	}
	let stoppedByBudget = false;
	const budgetExceeded = () => deleted >= maxDeleteOps || Date.now() - startedAt >= maxRuntimeMs;

	while (true) {
		if (budgetExceeded()) {
			stoppedByBudget = true;
			break;
		}
		const remainingDeleteBudget = Math.max(1, maxDeleteOps - deleted);
		const ageBatchSize = Math.max(1, Math.min(remainingDeleteBudget, 10_000));
		const ageCandidates = d
			.select({
				op_id: schema.replicationOps.op_id,
				created_at: schema.replicationOps.created_at,
			})
			.from(schema.replicationOps)
			.where(
				and(
					sql`${schema.replicationOps.created_at} < ${cutoff}`,
					scopeId === DEFAULT_SYNC_SCOPE_ID
						? or(
								isNull(schema.replicationOps.scope_id),
								eq(schema.replicationOps.scope_id, scopeId),
							)
						: eq(schema.replicationOps.scope_id, scopeId),
				),
			)
			.orderBy(schema.replicationOps.created_at, schema.replicationOps.op_id)
			.limit(ageBatchSize)
			.all();
		if (ageCandidates.length === 0) break;
		const boundary = ageCandidates[ageCandidates.length - 1];
		if (!boundary) break;
		deleted += deleteThroughCursor(String(boundary.created_at), String(boundary.op_id));
		if (budgetExceeded()) {
			stoppedByBudget = true;
			break;
		}
		if (ageCandidates.length < ageBatchSize) break;
	}

	let estimatedSizeBytes = estimatedBytesBefore;
	while (estimatedSizeBytes > maxSizeBytes) {
		if (budgetExceeded()) {
			stoppedByBudget = true;
			break;
		}
		const remainingDeleteBudget = Math.max(1, maxDeleteOps - deleted);
		const sizeBatchSize = Math.max(1, Math.min(remainingDeleteBudget, 10_000));
		const oldestChunk = d
			.select({
				op_id: schema.replicationOps.op_id,
				created_at: schema.replicationOps.created_at,
			})
			.from(schema.replicationOps)
			.where(
				scopeId === DEFAULT_SYNC_SCOPE_ID
					? or(isNull(schema.replicationOps.scope_id), eq(schema.replicationOps.scope_id, scopeId))
					: eq(schema.replicationOps.scope_id, scopeId),
			)
			.orderBy(schema.replicationOps.created_at, schema.replicationOps.op_id)
			.limit(sizeBatchSize)
			.all();
		const boundary = oldestChunk[oldestChunk.length - 1];
		if (!boundary) break;
		deleted += deleteThroughCursor(String(boundary.created_at), String(boundary.op_id));
		const nextEstimatedSize = estimateReplicationOpsScopeBytes(db, scopeId);
		if (nextEstimatedSize == null) {
			throw new Error("replication_ops_size_unavailable");
		}
		estimatedSizeBytes = nextEstimatedSize;
	}

	// The stored floor, which never moves back below an earlier prune.
	const retainedFloorCursor = getSyncResetState(db, scopeId).retained_floor_cursor;
	return {
		deleted,
		retained_floor_cursor: retainedFloorCursor,
		estimated_bytes_before: estimatedBytesBefore,
		estimated_bytes_after: estimatedSizeBytes,
		stopped_by_budget: stoppedByBudget,
	};
}

export interface ReplicationOpsPruneLoopResult {
	totalDeleted: number;
	passes: number;
	lastFloor: string | null;
	afterBytes: number;
	stoppedByBudget: boolean;
}

export function pruneReplicationOpsUntilCaughtUp(
	db: Database,
	options: {
		maxAgeDays: number;
		maxSizeBytes: number;
		maxDeleteOps: number;
		maxRuntimeMs: number;
		scopeId?: string | null;
		maxPasses?: number;
		signal?: AbortSignal;
		onPass?: (pass: {
			passNumber: number;
			deleted: number;
			afterBytes: number;
			stoppedByBudget: boolean;
		}) => void;
	},
): ReplicationOpsPruneLoopResult {
	const maxPasses = Math.max(1, Math.floor(options.maxPasses ?? 25));
	let totalDeleted = 0;
	let passes = 0;
	let lastFloor: string | null = null;
	let afterBytes = estimateReplicationOpsStorageBytes(db) ?? 0;
	let stoppedByBudget = false;

	while (true) {
		if (options.signal?.aborted || passes >= maxPasses) {
			stoppedByBudget = true;
			break;
		}
		const result = pruneReplicationOps(db, options);
		passes += 1;
		totalDeleted += result.deleted;
		lastFloor = result.retained_floor_cursor;
		afterBytes = result.estimated_bytes_after ?? estimateReplicationOpsStorageBytes(db) ?? 0;
		stoppedByBudget = result.stopped_by_budget ?? false;
		options.onPass?.({
			passNumber: passes,
			deleted: result.deleted,
			afterBytes,
			stoppedByBudget,
		});
		if (result.deleted === 0 || !result.stopped_by_budget) break;
	}

	return {
		totalDeleted,
		passes,
		lastFloor,
		afterBytes,
		stoppedByBudget,
	};
}

export function bulkPruneReplicationOpsByAgeCutoff(
	db: Database,
	maxAgeDays: number,
	maxDeleteOps = Number.MAX_SAFE_INTEGER,
	scopeIdInput?: string | null,
): ReplicationOpsPruneResult {
	const d = drizzle(db);
	const scopeId = normalizeSyncStateScopeId(scopeIdInput);
	const cutoff = new Date(
		Date.now() - Math.max(1, Math.floor(maxAgeDays)) * 24 * 60 * 60 * 1000,
	).toISOString();
	const estimatedBytesBefore = estimateReplicationOpsScopeBytes(db, scopeId);
	if (estimatedBytesBefore == null) {
		throw new Error("replication_ops_size_unavailable");
	}
	const oldestEligible = d
		.select({ op_id: schema.replicationOps.op_id, created_at: schema.replicationOps.created_at })
		.from(schema.replicationOps)
		.where(
			and(
				sql`${schema.replicationOps.created_at} < ${cutoff}`,
				scopeId === DEFAULT_SYNC_SCOPE_ID
					? or(isNull(schema.replicationOps.scope_id), eq(schema.replicationOps.scope_id, scopeId))
					: eq(schema.replicationOps.scope_id, scopeId),
			),
		)
		.orderBy(schema.replicationOps.created_at, schema.replicationOps.op_id)
		.limit(Math.max(1, maxDeleteOps))
		.all();
	const boundary = oldestEligible[oldestEligible.length - 1];
	if (!boundary) {
		const currentBoundary = getSyncResetState(db, scopeId);
		return {
			deleted: 0,
			retained_floor_cursor: currentBoundary.retained_floor_cursor,
			estimated_bytes_before: estimatedBytesBefore,
			estimated_bytes_after: estimatedBytesBefore,
			stopped_by_budget: false,
		};
	}
	const deleted = deleteScopeOpsThrough(
		db,
		scopeId,
		String(boundary.created_at),
		String(boundary.op_id),
	);
	const retainedFloorCursor = getSyncResetState(db, scopeId).retained_floor_cursor;
	const estimatedBytesAfter = estimateReplicationOpsScopeBytes(db, scopeId);
	if (estimatedBytesAfter == null) {
		throw new Error("replication_ops_size_unavailable");
	}
	return {
		deleted,
		retained_floor_cursor: retainedFloorCursor,
		estimated_bytes_before: estimatedBytesBefore,
		estimated_bytes_after: estimatedBytesAfter,
		stopped_by_budget: false,
	};
}

/** Counts entries before `cutoff`. A device that hasn't read one yet can keep a memory it names. */
function countOwnRemovalsBefore(
	db: Database,
	cutoff: string,
): ReplicationOpsAgePrunePlan["own_removals"] {
	const rows = db
		.prepare<[string, string, string, string], { op_type: string; total: number }>(
			`SELECT op_type, COUNT(*) AS total FROM replication_ops
			 WHERE created_at < ? AND device_id IN (SELECT device_id FROM sync_device)
			 AND (op_type IN ('delete', ?) OR (op_type = ?
			  AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.side') END = ?))
			 GROUP BY op_type`,
		)
		.all(cutoff, ACCESS_CLEANUP_OP_TYPE, REASSIGN_SCOPE_OP_TYPE, "old");
	const totals = new Map(rows.map((row) => [row.op_type, row.total]));
	return {
		deletions: totals.get("delete") ?? 0,
		access_cleanups: totals.get(ACCESS_CLEANUP_OP_TYPE) ?? 0,
		moves: totals.get(REASSIGN_SCOPE_OP_TYPE) ?? 0,
	};
}

export function planReplicationOpsAgePrune(
	db: Database,
	maxAgeDays: number,
	batchOps: number,
): ReplicationOpsAgePrunePlan {
	const d = drizzle(db);
	const cutoff = new Date(
		Date.now() - Math.max(1, Math.floor(maxAgeDays)) * 24 * 60 * 60 * 1000,
	).toISOString();
	const countRow = d
		.select({ total: sql<number>`COUNT(*)` })
		.from(schema.replicationOps)
		.where(sql`${schema.replicationOps.created_at} < ${cutoff}`)
		.get();
	const totalCountRow = d
		.select({ total: sql<number>`COUNT(*)` })
		.from(schema.replicationOps)
		.get();
	const boundary = d
		.select({ op_id: schema.replicationOps.op_id, created_at: schema.replicationOps.created_at })
		.from(schema.replicationOps)
		.where(sql`${schema.replicationOps.created_at} < ${cutoff}`)
		.orderBy(desc(schema.replicationOps.created_at), desc(schema.replicationOps.op_id))
		.limit(1)
		.get();
	const candidateOps = Number(countRow?.total ?? 0);
	const totalOps = Number(totalCountRow?.total ?? 0);
	const estimatedTotalBytes = estimateReplicationOpsStorageBytes(db) ?? 0;
	const estimatedCandidateBytes =
		totalOps > 0 ? Math.round((estimatedTotalBytes * candidateOps) / totalOps) : 0;
	return {
		candidate_ops: candidateOps,
		estimated_candidate_bytes: Math.max(0, estimatedCandidateBytes),
		cutoff_cursor: boundary
			? computeCursor(String(boundary.created_at), String(boundary.op_id))
			: null,
		estimated_batches: candidateOps > 0 ? Math.ceil(candidateOps / Math.max(1, batchOps)) : 0,
		own_removals: countOwnRemovalsBefore(db, cutoff),
	};
}

function estimateReplicationOpsStorageBytes(db: Database): number | null {
	try {
		const row = db
			.prepare(
				`SELECT COALESCE(SUM(pgsize), 0) AS total_bytes
				 FROM dbstat
				 WHERE name IN (SELECT name FROM sqlite_schema WHERE tbl_name =
				    COALESCE((SELECT tbl_name FROM sqlite_schema WHERE name='idx_replication_ops_created'),'replication_ops'))`,
			)
			.get() as { total_bytes?: number | string | null } | undefined;
		const total = Number(row?.total_bytes ?? 0);
		return Number.isFinite(total) && total >= 0 ? total : null;
	} catch {
		return null;
	}
}

export function estimateReplicationOpsScopeBytes(db: Database, scopeId: string): number | null {
	const estimateSql = `SELECT COALESCE(SUM(
		LENGTH(COALESCE(op_id, '')) +
		LENGTH(COALESCE(entity_type, '')) +
		LENGTH(COALESCE(entity_id, '')) +
		LENGTH(COALESCE(op_type, '')) +
		LENGTH(COALESCE(payload_json, '')) +
		LENGTH(COALESCE(clock_updated_at, '')) +
		LENGTH(COALESCE(clock_device_id, '')) +
		LENGTH(COALESCE(device_id, '')) +
		LENGTH(COALESCE(created_at, '')) +
		LENGTH(COALESCE(scope_id, '')) +
		96
	), 0) AS total_bytes
	FROM replication_ops
	WHERE ${scopeId === DEFAULT_SYNC_SCOPE_ID ? "scope_id IS NULL OR scope_id = ?" : "scope_id = ?"}`;
	try {
		const row = db.prepare(estimateSql).get(scopeId) as
			| { total_bytes?: number | string | null }
			| undefined;
		const total = Number(row?.total_bytes ?? 0);
		return Number.isFinite(total) && total >= 0 ? total : null;
	} catch {
		return null;
	}
}

function cleanList(values: unknown): string[] {
	if (!Array.isArray(values)) return [];
	const out: string[] = [];
	for (const raw of values) {
		const value = String(raw ?? "").trim();
		if (value) out.push(value);
	}
	return out;
}

function parseStringList(value: unknown): string[] {
	if (Array.isArray(value)) return cleanList(value);
	if (typeof value === "string") {
		return value
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean);
	}
	return [];
}

function parseJsonList(valuesJson: string | null | undefined): string[] {
	if (!valuesJson) return [];
	try {
		return cleanList(JSON.parse(valuesJson));
	} catch {
		return [];
	}
}

/**
 * The Project filters in effect for one pairing: its own lists, or its retained
 * lists while removed, otherwise the shared lists from configuration.
 * With no device ID, return the shared lists.
 */
export function effectiveSyncProjectFilters(
	db: Database,
	peerDeviceId: string | null,
	config = readCodememConfigFile(),
): { include: string[]; exclude: string[] } {
	const d = drizzle(db);
	const includeOverride = process.env.CODEMEM_SYNC_PROJECTS_INCLUDE;
	const excludeOverride = process.env.CODEMEM_SYNC_PROJECTS_EXCLUDE;
	const globalInclude =
		includeOverride !== undefined
			? parseStringList(includeOverride)
			: parseStringList(config.sync_projects_include);
	const globalExclude =
		excludeOverride !== undefined
			? parseStringList(excludeOverride)
			: parseStringList(config.sync_projects_exclude);
	if (!peerDeviceId) return { include: globalInclude, exclude: globalExclude };

	const paired = d
		.select({
			projects_include_json: schema.syncPeers.projects_include_json,
			projects_exclude_json: schema.syncPeers.projects_exclude_json,
		})
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.peer_device_id, peerDeviceId))
		.limit(1)
		.get();
	const row = paired ?? readRetainedPeerProjectFilters(db, peerDeviceId);
	if (!row) return { include: globalInclude, exclude: globalExclude };

	const hasOverride = row.projects_include_json != null || row.projects_exclude_json != null;
	if (!hasOverride) {
		return { include: globalInclude, exclude: globalExclude };
	}

	return {
		include: parseJsonList(row.projects_include_json),
		exclude: parseJsonList(row.projects_exclude_json),
	};
}

export function syncProjectAllowed(
	db: Database,
	project: string | null,
	peerDeviceId: string | null,
): boolean {
	const { include, exclude } = effectiveSyncProjectFilters(db, peerDeviceId);
	return syncProjectAllowedByFilters(project, { include, exclude });
}

export function syncProjectAllowedByFilters(
	projectValue: string | null,
	filters: { include: string[]; exclude: string[] },
): boolean {
	const value = String(projectValue ?? "").trim();
	const valueBase = projectBasename(value);
	for (const blocked of filters.exclude) {
		if (blocked === value || blocked === valueBase) return false;
	}
	if (filters.include.length === 0) return true;
	for (const allowed of filters.include) {
		if (allowed === value || allowed === valueBase) return true;
	}
	return false;
}

/**
 * Whether a pairing's Project filter lets a stored memory's content out. The session's Project
 * decides. When the session names none, the memory's own Project must be allowed as well, so
 * excluding a Project also holds back the memories that only name it themselves.
 */
export function syncCopyContentAllowed(
	db: Database,
	projects: CopyProjects,
	peerDeviceId: string | null,
): boolean {
	return syncCopyAllowedByFilters(projects, effectiveSyncProjectFilters(db, peerDeviceId));
}

/** The rule of `syncCopyContentAllowed` for filters the caller has already read. */
export function syncCopyAllowedByFilters(
	{ memory_project, session_project }: CopyProjects,
	filters: { include: string[]; exclude: string[] },
): boolean {
	if (!syncProjectAllowedByFilters(session_project, filters)) return false;
	if (cleanText(session_project)) return true;
	return syncProjectAllowedByFilters(memory_project, filters);
}

function cleanText(value: unknown): string | null {
	const trimmed = typeof value === "string" ? value.trim() : "";
	return trimmed.length > 0 ? trimmed : null;
}

export interface PersonalScopeGrantStatus {
	scope_id: string | null;
	authorized: boolean;
	state: string;
}

export function personalScopeGrantStatusForPeer(
	db: Database,
	input: { peerDeviceId: string | null; actorId: string | null },
): PersonalScopeGrantStatus {
	const peerDeviceId = cleanText(input.peerDeviceId);
	const actorId = cleanText(input.actorId);
	if (!peerDeviceId || !actorId) {
		return { scope_id: null, authorized: false, state: "missing_peer_or_actor" };
	}
	const scopeId = `personal:${actorId}`;
	const auth = getPeerCachedScopeAuthorization(db, { deviceId: peerDeviceId, scopeId });
	return { scope_id: scopeId, authorized: auth.authorized, state: auth.state };
}

/** The actor a store's memories carry before it adopts a device identity. */
const FALLBACK_LOCAL_ACTOR_ID = "local:local";

/** Reads a field of a payload, and the same field of its metadata when the payload leaves it blank. */
function payloadFields(payload: Record<string, unknown> | null) {
	const metadata =
		payload?.metadata_json &&
		typeof payload.metadata_json === "object" &&
		!Array.isArray(payload.metadata_json)
			? (payload.metadata_json as Record<string, unknown>)
			: {};
	// Each field is cleaned before metadata stands in for it, so a blank top-level value can't
	// hide the metadata's.
	const top = (key: string) => cleanText(payload?.[key]);
	const meta = (key: string) => cleanText(metadata[key]);
	return { top, meta, metadata, field: (key: string) => top(key) ?? meta(key) };
}

const personalWorkspace = (id: string | null) => (id?.startsWith("personal:") ? id : null);

/** Whether a memory's own visibility or workspace says that it is for its author only. */
function hasPersonalSignal(payload: Record<string, unknown> | null): boolean {
	const { field } = payloadFields(payload);
	const visibility = field("visibility")?.toLowerCase();
	return (
		visibility === "private" ||
		visibility === "personal" ||
		field("workspace_kind")?.toLowerCase() === "personal" ||
		Boolean(personalWorkspace(field("workspace_id")))
	);
}

function personalScopeAuthorizationRequirement(
	op: Pick<ReplicationOp, "scope_id">,
	payload: Record<string, unknown> | null,
): { required: boolean; scopeId: string | null } {
	const { top, meta } = payloadFields(payload);
	const opScopeId = cleanText(op.scope_id);
	const payloadScopeId = cleanText(payload?.scope_id);
	const personalSignal = hasPersonalSignal(payload);
	const actorScope = (id: string | null) => (id && personalSignal ? `personal:${id}` : null);
	const topIdentifiers = [personalWorkspace(top("workspace_id")), actorScope(top("actor_id"))];
	const metaIdentifiers = [personalWorkspace(meta("workspace_id")), actorScope(meta("actor_id"))];
	// Identity setup moves a memory's own fields from the fallback actor to its author and leaves
	// the metadata as captured. Every store starts with that same actor, so once the fields name
	// an author, the fallback in the metadata names nobody else.
	const fallbackScopeId = `personal:${FALLBACK_LOCAL_ACTOR_ID}`;
	const namesAuthor = topIdentifiers.some((id) => id !== null && id !== fallbackScopeId);
	const currentMetaIdentifiers = namesAuthor
		? metaIdentifiers.filter((id) => id !== fallbackScopeId)
		: metaIdentifiers;
	// A personal memory names its Space in each of these. Any that disagree leave no Space that
	// may carry it.
	const personalIdentifiers = personalSignal ? [...topIdentifiers, ...currentMetaIdentifiers] : [];
	const candidates = [opScopeId, payloadScopeId, ...personalIdentifiers].filter(
		(candidate): candidate is string => Boolean(candidate?.startsWith("personal:")),
	);
	const scopeId = candidates[0] ?? null;
	if (!scopeId) return { required: personalSignal, scopeId: null };
	if (candidates.some((candidate) => candidate !== scopeId)) {
		return { required: true, scopeId: null };
	}
	return { required: true, scopeId };
}

/**
 * Whether a memory is private, and the personal Space it belongs to (null when no single
 * one applies). A shared memory in a personal Space counts here too, because it goes only to peers
 * with a grant for that Space. The content of any other private memory goes to no peer
 * (`contentStaysHere`), and a grant only lets its deletion through.
 */
export function memoryPersonalScopeRequirement(
	op: Pick<ReplicationOp, "scope_id">,
	payload: Record<string, unknown> | null,
): { private: boolean; scopeId: string | null } {
	const requirement = personalScopeAuthorizationRequirement(op, payload);
	return {
		private: requirement.required || !syncVisibilityAllowed(payload),
		scopeId: requirement.scopeId,
	};
}

/**
 * Whether an incoming payload is private and arrives through a Space other than its author's
 * personal Space. Outgoing ops never carry such a memory, so a peer that sends one is refused,
 * as the managed snapshot receiver refuses it. A content-free op carries nothing to judge.
 */
export function privatePayloadOutsidePersonalScope(
	scopeId: string | null,
	payload: Record<string, unknown> | null,
): boolean {
	if (!payload) return false;
	const requirement = memoryPersonalScopeRequirement({ scope_id: scopeId }, payload);
	return requirement.private && requirement.scopeId !== scopeId;
}

/**
 * Whether a memory's content stays on this device, whatever Spaces other devices are in. It may
 * go out when nothing in it says private, neither its own fields nor its metadata: its visibility
 * is `shared`, or missing as in memories from before visibilities, and its workspace isn't a
 * personal one. A visibility nobody knows counts as private. In a personal Space a memory has to
 * say `shared`.
 */
function contentStaysHere(
	op: Pick<ReplicationOp, "scope_id">,
	payload: Record<string, unknown>,
): boolean {
	const { field, metadata } = payloadFields(payload);
	const saysPrivate = (fields: Record<string, unknown>) =>
		hasPersonalSignal(fields) || !syncVisibilityAllowed(fields);
	if (saysPrivate(payload) || saysPrivate(metadata)) return true;
	if (!personalScopeAuthorizationRequirement(op, payload).required) return false;
	return field("visibility")?.toLowerCase() !== "shared";
}

/** The columns of a stored memory that decide which devices it reaches. */
export interface MemoryReachColumns {
	visibility: string | null;
	workspace_id: string | null;
	workspace_kind: string | null;
	actor_id: string | null;
	metadata_json: string | null;
}

/**
 * A stored memory's metadata as sync payloads carry it: the object, or {} when the text
 * is not one. Silent, because the caller reads every memory this device wrote.
 */
function storedMetadataObject(text: string | null): Record<string, unknown> {
	if (!text) return {};
	try {
		const parsed: unknown = JSON.parse(text);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as Record<string, unknown>;
	} catch {
		return {};
	}
}

/**
 * How outgoing ops treat a stored memory filed in `scopeId`: whether it is private, and
 * whether the Space's members receive it. No Space carries a private memory to another
 * device. The check before a Project changes Space counts memories with this.
 */
export function storedMemoryReach(
	row: MemoryReachColumns,
	scopeId: string,
): { private: boolean; reachesMembers: boolean } {
	const payload = {
		scope_id: scopeId,
		visibility: row.visibility,
		workspace_id: row.workspace_id,
		workspace_kind: row.workspace_kind,
		actor_id: row.actor_id,
		metadata_json: storedMetadataObject(row.metadata_json),
	};
	const scope = { scope_id: scopeId };
	const stays = contentStaysHere(scope, payload);
	return {
		private: stays || memoryPersonalScopeRequirement(scope, payload).private,
		reachesMembers: !stays,
	};
}

export function replicationOpRequiresPersonalScopeAuthorization(
	op: Pick<ReplicationOp, "scope_id">,
	payload: Record<string, unknown> | null,
): boolean {
	return personalScopeAuthorizationRequirement(op, payload).required;
}

export function peerCanSyncPrivateOpByPersonalScopeGrant(
	db: Database,
	op: Pick<ReplicationOp, "scope_id">,
	payload: Record<string, unknown> | null,
	peerDeviceId: string | null,
): boolean {
	const { scopeId } = personalScopeAuthorizationRequirement(op, payload);
	if (!scopeId) return false;
	const actorId = scopeId.slice("personal:".length);
	return personalScopeGrantStatusForPeer(db, { peerDeviceId, actorId }).authorized;
}

function parsePayload(payloadJson: string | null): Record<string, unknown> | null {
	if (!payloadJson?.trim()) return null;
	try {
		const parsed = JSON.parse(payloadJson) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

export interface FilterReplicationSkipped {
	reason: "scope_filter" | "visibility_filter" | "project_filter";
	op_id: string;
	created_at: string;
	entity_type: string;
	entity_id: string;
	skipped_count: number;
	project?: string | null;
	scope_id?: string | null;
	visibility?: string | null;
}

export interface FilterReplicationOpsForSyncOptions {
	localDeviceId?: string | null;
	applyScopeFilter?: boolean;
	supportsReassignScope?: boolean;
	onProjectMoveHeld?: (op: ReplicationOp, cursorBefore: string | null) => void;
	/**
	 * A change that is passed over because the records don't put its Project in the Space. The name is
	 * for this device only.
	 */
	onProjectPassed?: (op: ReplicationOp, project: string) => void;
	/** Internal opt-in. Passing no selection preserves the ordinary outbound decision. */
	legacySourceCutoff?: LegacySourceCutoffSelection;
	/** Serve local-default to sync without a coordinator, under its rules, and nothing else. */
	coordinatorFree?: CoordinatorFreeOutboundRules;
	/** Where this device's signing key is, for statements about the versions it wrote. */
	keysDir?: string;
}

/**
 * What sync without a coordinator adds to the outbound decision. Local-default goes to no
 * peer otherwise. With these rules it goes to this peer only as this device's own memory
 * upserts and deletions, each for a copy that this device created, that says `shared` in its
 * visibility, and that is the only stored row for its key, on top of every rule a scope's ops
 * follow. A copy that was imported or recovered sends no content. A deletion goes without
 * content, and only while its copy is deleted.
 */
export interface CoordinatorFreeOutboundRules {
	/** Whether the peer is still eligible, checked for each window and each request. */
	peerEligible: () => boolean;
}

/** The lane's state for one window: null when the window is not for the lane. */
type CoordinatorFreeWindow = { open: boolean } | null;

/** Whether the lane may carry this op at all: this device's own upsert or deletion in local-default. */
function coordinatorFreeOpAllowed(op: ReplicationOp, page: OutboundPage | null): boolean {
	const self = cleanText(page?.localDeviceId);
	return (
		page?.coordinatorFree?.open === true &&
		self != null &&
		op.entity_type === "memory_item" &&
		(op.op_type === "upsert" || op.op_type === "delete") &&
		op.device_id === self &&
		op.clock_device_id === self &&
		cleanText(op.scope_id) === DEFAULT_SYNC_SCOPE_ID
	);
}

/** A window skips retired memory and checks selected source scopes before any op can exit early. */
function outboundWindowRefusal(
	db: Database,
	page: OutboundPage | null,
	op: ReplicationOp,
	cutoff: LegacySourceCutoffSelection | undefined,
): OutboundRefusal | null {
	if (retirementBlocksMemoryOp(db, op) || coordinatorFreeRefusesOp(page, op))
		return { reason: "scope_filter", scope_id: cleanText(op.scope_id) };
	return page ? legacyOpRefusal(db, page, op, cutoff) : null;
}

/** Local-default goes only to sync without a coordinator. */
function defaultStreamWithheld(scopeId: string, page: OutboundPage | null): boolean {
	return scopeId === DEFAULT_SYNC_SCOPE_ID && !page?.coordinatorFree;
}

/** An op a lane window may not carry. Windows for other peers refuse nothing here. */
function coordinatorFreeRefusesOp(page: OutboundPage | null, op: ReplicationOp): boolean {
	return page?.coordinatorFree != null && !coordinatorFreeOpAllowed(op, page);
}

/**
 * Why the lane may not carry a stored copy: it must be this device's own, say `shared` in
 * its visibility, and be the only row stored for its key, in any scope.
 */
function coordinatorFreeCopyRefusal(
	db: Database,
	page: OutboundPage,
	row: MemoryItemRow,
): OutboundRefusal | null {
	if (!page.coordinatorFree) return null;
	return coordinatorFreeRowRefusal(db, page.localDeviceId, row);
}

/** The lane's copy rules for one stored row, shared by op windows and snapshot pages. */
function coordinatorFreeRowRefusal(
	db: Database,
	localDeviceId: string | null,
	row: MemoryItemRow,
): OutboundRefusal | null {
	const scopeRefusal: OutboundRefusal = { reason: "scope_filter", scope_id: row.scope_id };
	if (!localDeviceId || row.origin_device_id !== localDeviceId) return scopeRefusal;
	if (row.visibility !== "shared")
		return { reason: "visibility_filter", visibility: row.visibility };
	// An imported or recovered copy isn't sent as this device's own. Its deletion still is.
	if (!sentAsDeletion(row) && importedOrRecoveredCopy(row)) return scopeRefusal;
	const copies = db
		.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(row.import_key);
	return copies === 1 ? null : scopeRefusal;
}

/**
 * Why the lane may not carry a deletion: the copy it names by key must pass the lane's copy
 * rules, be deleted now, and be readable by the peer by its visibility and Project.
 */
function coordinatorFreeDeleteRefusal(
	db: Database,
	page: OutboundPage,
	op: ReplicationOp,
	peerDeviceId: string | null,
): OutboundRefusal | null {
	const row = db
		.prepare("SELECT * FROM memory_items WHERE import_key = ? LIMIT 1")
		.get(op.entity_id) as MemoryItemRow | undefined;
	const scopeRefusal: OutboundRefusal = {
		reason: "scope_filter",
		scope_id: cleanText(op.scope_id),
	};
	if (!row || (row.active !== 0 && !row.deleted_at)) return scopeRefusal;
	return (
		coordinatorFreeCopyRefusal(db, page, row) ??
		existingDeleteRejection(db, op, peerDeviceId, { applyScopeFilter: true })
	);
}

interface ExistingMemoryFilterContext {
	memoryId: number;
	version: ReadVersion;
	payload: Record<string, unknown>;
	project: string | null;
	scopeId: string | null;
}

function addSkipped(
	state: { count: number; first: FilterReplicationSkipped | null },
	op: ReplicationOp,
	skipped: Pick<FilterReplicationSkipped, "reason"> &
		Partial<Omit<FilterReplicationSkipped, "reason" | "skipped_count">>,
): void {
	state.count += 1;
	if (!state.first) {
		state.first = {
			...skipped,
			op_id: op.op_id,
			created_at: op.created_at,
			entity_type: op.entity_type,
			entity_id: op.entity_id,
			skipped_count: 0,
		};
	}
}

function metadataRecord(payload: Record<string, unknown> | null): Record<string, unknown> {
	const metadata = payload?.metadata_json;
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
	return metadata as Record<string, unknown>;
}

function payloadScopeId(payload: Record<string, unknown> | null): string | null {
	const metadata = metadataRecord(payload);
	return cleanText(payload?.scope_id ?? metadata.scope_id);
}

function payloadContradictsOutboundScope(
	op: Pick<ReplicationOp, "scope_id">,
	payload: Record<string, unknown> | null,
): boolean {
	const opScopeId = cleanText(op.scope_id);
	const explicitPayloadScopeId = payloadScopeId(payload);
	if (explicitPayloadScopeId && explicitPayloadScopeId !== opScopeId) return true;
	if (!opScopeId) return explicitPayloadScopeId != null;

	const personalRequirement = personalScopeAuthorizationRequirement(op, payload);
	return Boolean(
		personalRequirement.required &&
			personalRequirement.scopeId &&
			personalRequirement.scopeId !== opScopeId,
	);
}

/** A copy of a memory this device stores, as sync judges who may read it. */
interface StoredMemoryCopy {
	memoryId: number;
	version: ReadVersion;
	payload: Record<string, unknown>;
	memoryProject: string | null;
	/** Its session's Project, which the peer's filters check first (`syncCopyContentAllowed`). */
	project: string | null;
	scopeId: string | null;
	/** From `sentAsDeletion`: the copy goes out without its content. */
	deleted: boolean;
}

/**
 * Whether a stored memory goes out as a deletion, which names it and carries none of its content.
 * Any other row goes out whole, so the privacy check must follow this same answer.
 */
function sentAsDeletion(row: Pick<MemoryItemRow, "active" | "deleted_at">): boolean {
	return Boolean(row.deleted_at) || row.active === 0;
}

/** `passedProject` never goes to a peer. */
type OutboundRefusal = { projectMoveHeld?: boolean; passedProject?: string } & Pick<
	FilterReplicationSkipped,
	"reason"
> &
	Partial<Omit<FilterReplicationSkipped, "reason" | "skipped_count">>;

/**
 * Why the peer may not read a stored copy now, by the copy's current visibility,
 * personal scope and Project, or null when it may. Snapshot pages and op content
 * use this one check.
 *
 * A private copy's content goes to no peer, whatever Spaces the peer is in. Its deletion
 * carries no content, and goes only to a peer with a grant for the author's personal Space.
 */
function storedCopyRefusal(
	db: Database,
	copy: StoredMemoryCopy,
	peerDeviceId: string | null,
	duplicated: ReadonlySet<string>,
	projectSpaces: ProjectSpaceRules | null,
): OutboundRefusal | null {
	const scope = { scope_id: copy.scopeId };
	const sent = keptPerson(db, copy.memoryId, copy.version);
	if (storedCopyWithheld(copy, duplicated) || arrivedWithFallbackActor(sent))
		return { reason: "scope_filter", scope_id: copy.scopeId };
	const contentRefused = (payload: Record<string, unknown>) =>
		contentStaysHere(scope, payload) || privatePayloadOutsidePersonalScope(copy.scopeId, payload);
	const refused = refusedForStoredOrSent(
		copy.payload,
		sent,
		(payload) =>
			(!copy.deleted && contentRefused(payload)) ||
			(memoryPersonalScopeRequirement(scope, payload).private &&
				!peerCanSyncPrivateOpByPersonalScopeGrant(db, scope, payload, peerDeviceId)),
	);
	if (refused) {
		const visibility = copy.payload.visibility;
		return {
			reason: "visibility_filter",
			visibility: typeof visibility === "string" ? visibility : null,
		};
	}
	const projects = { memory_project: copy.memoryProject, session_project: copy.project };
	// A deletion carries no content, so it goes by its session's name and reaches older copies.
	const readable = copy.deleted
		? syncProjectAllowed(db, copy.project, peerDeviceId)
		: syncCopyContentAllowed(db, projects, peerDeviceId);
	// A peer can be shown this refusal, so it never gives the memory's own Project name.
	if (!readable) return { reason: "project_filter", project: copy.project };
	return projectSpaceCopyRefusal(db, copy, projectSpaces);
}

/**
 * With a coordinator, a copy's content goes out in a Space only where its Project's record puts
 * it (ADR 0009 Decision 4). Unconfirmed records hold the op for a later pass instead of skipping
 * it. So does a Project with no record yet, because skipping would lose a change queued before the
 * upgrade that needs records: the record that later admits it writes no new op for a copy already
 * in its Space. A deletion carries no content and goes as before.
 */
function projectSpaceCopyRefusal(
	db: Database,
	copy: StoredMemoryCopy,
	projectSpaces: ProjectSpaceRules | null,
): OutboundRefusal | null {
	if (copy.payload.deleted_at || Number(copy.payload.active ?? 1) === 0) return null;
	const refusal = copySendRefusal(db, projectSpaces, copy);
	if (!refusal) return null;
	const projectMoveHeld =
		refusal === "unconfirmed" || copyAwaitsFirstRecord(db, projectSpaces, copy);
	const passed = projectMoveHeld ? null : projectOutsideSpace(db, projectSpaces, copy);
	return {
		reason: "scope_filter",
		scope_id: copy.scopeId,
		projectMoveHeld,
		...(passed === null ? {} : { passedProject: passed }),
	};
}

function recordOutboundRefusal(
	skipped: Parameters<typeof addSkipped>[0],
	op: ReplicationOp,
	{ projectMoveHeld, passedProject, ...refusal }: OutboundRefusal,
	cursor: string | null,
	options: FilterReplicationOpsForSyncOptions,
): void {
	if (projectMoveHeld) options.onProjectMoveHeld?.(op, cursor);
	if (passedProject !== undefined) options.onProjectPassed?.(op, passedProject);
	addSkipped(skipped, op, refusal);
}

/**
 * Whether a stored copy is held back from every peer until it is repaired or
 * settled:
 *
 * - Another copy shares its import key in its scope. Which one a peer should
 *   hold is unclear, so none is served while more than one is stored.
 * - It still carries the fallback actor this store used before it adopted a
 *   device identity, whatever its origin says. It is served once adoption moves
 *   it to the canonical actor.
 * - The memory and its session name different Projects (`copyProjectsConflict`).
 *   Its deletion carries no content and goes as before.
 */
function storedCopyWithheld(copy: StoredMemoryCopy, duplicated: ReadonlySet<string>): boolean {
	if (copy.payload.actor_id === FALLBACK_LOCAL_ACTOR_ID) return true;
	const projects = { memory_project: copy.memoryProject, session_project: copy.project };
	if (!copy.deleted && copyProjectsConflict(projects)) return true;
	const importKey = cleanText(copy.payload.import_key as string | null);
	return importKey != null && duplicated.has(copyScopeKey(importKey, copy.scopeId));
}

/** The same for a received copy that arrived with that actor, or that may have. */
function arrivedWithFallbackActor(sent: KeptPerson): boolean {
	return sent === "lost" || sent?.actorId === FALLBACK_LOCAL_ACTOR_ID;
}

/**
 * Whether a rule for private memories refuses a copy, either as it is stored or with the person it
 * arrived with. When that person is lost, no rule for a private copy can pass.
 */
function refusedForStoredOrSent(
	payload: Record<string, unknown>,
	sent: KeptPerson,
	refuses: (payload: Record<string, unknown>) => boolean,
): boolean {
	if (refuses(payload)) return true;
	if (sent === "lost") return memoryPersonalScopeRequirement({ scope_id: null }, payload).private;
	return sent !== null && refuses(withSentPerson(payload, sent));
}

/** Whether a stored copy is private and the peer may not know of it. */
function privateCopyRefused(
	db: Database,
	op: ReplicationOp,
	{ memoryId, version, payload: stored }: ExistingMemoryFilterContext,
	peerDeviceId: string | null,
): boolean {
	return refusedForStoredOrSent(
		stored,
		keptPerson(db, memoryId, version),
		(payload) =>
			(replicationOpRequiresPersonalScopeAuthorization(op, payload) ||
				!syncVisibilityAllowed(payload)) &&
			!peerCanSyncPrivateOpByPersonalScopeGrant(db, op, payload, peerDeviceId),
	);
}

/** Whether the op carries a memory's content, as against a tombstone, cleanup or move retraction. */
export function opCarriesMemoryContent(
	op: ReplicationOp,
	payload: Record<string, unknown> | null,
): boolean {
	if (op.entity_type !== "memory_item" || payload == null) return false;
	if (op.op_type === ACCESS_CLEANUP_OP_TYPE) return false;
	return op.op_type !== REASSIGN_SCOPE_OP_TYPE || payload.side !== "old";
}

/** The op as it may go to the peer now, or why it may not. */
type OutboundDecision = { op: ReplicationOp; refusal?: undefined } | { refusal: OutboundRefusal };

/** The stored copy an op was recorded for, with its session's Project. */
interface CurrentCopy {
	row: MemoryItemRow;
	sessionProject: string | null;
}

/**
 * The copy an op is for, when the op belongs to the copy's current revision.
 *
 * An op this device recorded names the stored copy it was built from
 * (memory-copy-provenance.ts), and only that copy can carry it: the row with
 * that copy identity, still in the op's scope and at the op's revision. An op
 * that names no copy, recorded before copies had identities, carries nothing.
 * The copy's current content still reaches peers through an op recorded for it
 * since, and through snapshot pages.
 */
function currentCopyForOp(page: OutboundPage, op: ReplicationOp): CurrentCopy | null {
	const copy = page.copies.get(op.op_id);
	if (!copy || !cleanText(op.scope_id)) return null;
	const { row } = copy;
	const current =
		row.import_key === cleanText(op.entity_id) &&
		row.scope_id === cleanText(op.scope_id) &&
		Number(row.rev ?? 0) === Number(op.clock_rev ?? 0);
	return current ? copy : null;
}

function legacyOpRefusal(
	db: Database,
	page: OutboundPage,
	op: ReplicationOp,
	cutoff: LegacySourceCutoffSelection | undefined,
): OutboundRefusal | null {
	if (!cutoff?.scopeIds.size) return null;
	const opScope = cleanText(op.scope_id);
	// A cleanup can name its affected scope in the payload instead of the envelope.
	const cleanupScope =
		op.op_type === ACCESS_CLEANUP_OP_TYPE ? parseAccessCleanupPayload(op).cleanup_scope_id : null;
	for (const scopeId of new Set([opScope, cleanupScope])) {
		if (!scopeId || !cutoff.scopeIds.has(scopeId)) continue;
		const admission = cutoff.postAdmissions?.get(scopeId) ?? cutoff.admission;
		if (!hasCurrentLegacyAdmission(db, scopeId, admission))
			return { reason: "scope_filter", scope_id: scopeId, projectMoveHeld: true };
		const row = currentCopyForOp(page, op)?.row;
		const reason = legacySourceSendRefusal(db, {
			sourceScopeId: scopeId,
			localDeviceId: page.localDeviceId,
			copy: row?.scope_id === scopeId ? { memoryId: row.id, importKey: op.entity_id } : undefined,
		});
		if (!reason) continue;
		cutoff.onRefusal?.(scopeId, reason);
		return {
			reason: "scope_filter",
			scope_id: scopeId,
			projectMoveHeld:
				// Whatever the reason, it ends with the pin, so nothing in the Space is passed over.
				page.holds(scopeId) === "unfinished_move" ||
				reason === "source_paused" ||
				reason === "source_state_unavailable" ||
				reason === "participant_author_unclassified",
		};
	}
	return null;
}

/**
 * What outbound decisions on one window of ops read from the store, loaded once
 * for the window: the stored copy each op names, and which of those copies share
 * an import key with another copy in their scope. Lookups per op would grow with
 * the store; these grow with the window.
 */
interface OutboundPage {
	/** The window's ops as they go out: deletions without a payload. */
	ops: ReplicationOp[];
	copies: Map<string, CurrentCopy>;
	duplicated: Set<string>;
	localDeviceId: string | null;
	coordinatorFree: CoordinatorFreeWindow;
	/** Scope authorization, read once per device and scope for the page. */
	authorize: PeerScopeAuthorizationLookup;
	/** The Project records and their confirmation, with a coordinator, read once for the page. */
	projectSpaces: ProjectSpaceRules | null;
	/** Why the content of a Space waits here. */
	holds: SpaceHolds;
}

/**
 * One authorization answer per device and scope for a page. Filtering a page reads
 * authorization for every op, and one read can take hundreds of milliseconds on a
 * large store, while nothing that decides it changes during the filter.
 */
function pageAuthorizationLookup(db: Database): PeerScopeAuthorizationLookup {
	const answers = new Map<string, ReturnType<typeof getPeerCachedScopeAuthorization>>();
	return (input) => {
		const key = `${input.deviceId}\u0000${input.scopeId}`;
		let answer = answers.get(key);
		if (!answer) {
			answer = getPeerCachedScopeAuthorization(db, input);
			answers.set(key, answer);
		}
		return answer;
	};
}

function outboundPage(
	db: Database,
	listed: ReplicationOp[],
	options: Pick<FilterReplicationOpsForSyncOptions, "localDeviceId" | "coordinatorFree">,
): OutboundPage {
	const ops = listed.map(asOutboundTombstone);
	const copies = storedCopiesForOps(db, ops);
	const memories = [...copies.values()].map((copy) => copy.row);
	const lane = options.coordinatorFree;
	const config = readCoordinatorSyncConfig();
	return {
		ops,
		copies,
		duplicated: duplicatedCopyKeys(db, memories),
		localDeviceId: options.localDeviceId ?? null,
		coordinatorFree: lane ? { open: lane.peerEligible() } : null,
		authorize: pageAuthorizationLookup(db),
		projectSpaces: loadProjectSpaceRules(db, config),
		holds: loadSpaceHolds(db, config),
	};
}

/** The stored copy each memory op names, by op ID, in one query per 500 ops. */
function storedCopiesForOps(db: Database, ops: ReplicationOp[]): Map<string, CurrentCopy> {
	const copies = new Map<string, CurrentCopy>();
	if (!tableExists(db, "replication_op_copies")) return copies;
	const opIds = ops.filter((op) => op.entity_type === "memory_item").map((op) => op.op_id);
	for (const chunk of chunkCopyLookups(opIds)) {
		const rows = db
			.prepare(
				`SELECT op_copy.op_id AS page_op_id, memory.*, session.project AS session_project
				 FROM replication_op_copies AS op_copy
				 JOIN memory_copy_identities AS copy ON copy.copy_id = op_copy.copy_id
				 JOIN memory_items AS memory ON memory.id = copy.memory_id
				 LEFT JOIN sessions AS session ON session.id = memory.session_id
				 WHERE op_copy.op_id IN (${chunk.map(() => "?").join(", ")})`,
			)
			.all(...chunk) as Array<
			MemoryItemRow & { page_op_id: string; session_project: string | null }
		>;
		for (const { page_op_id, session_project, ...row } of rows)
			copies.set(page_op_id, { row, sessionProject: cleanText(session_project) });
	}
	return copies;
}

/**
 * The content to send for an op, built from its copy as stored now, the same way
 * it was built when the op was recorded. A move's new side also names the move.
 */
function currentOpPayload(
	op: ReplicationOp,
	stored: Record<string, unknown>,
	copy: CurrentCopy,
): Record<string, unknown> {
	const scopeId = cleanText(op.scope_id);
	if (op.op_type !== REASSIGN_SCOPE_OP_TYPE)
		return opPayloadFromRow(copy.row, copy.sessionProject, scopeId);
	return {
		...buildPayloadFromMemoryRow(copy.row),
		project: reassignmentWireProject(
			copy.row.project,
			copy.sessionProject,
			metadataRecord(stored)[LEGACY_SOURCE_RECEIPT_FIELD] !== undefined,
		),
		operation_id: stored.operation_id,
		memory_id: stored.memory_id,
		old_scope_id: stored.old_scope_id,
		new_scope_id: stored.new_scope_id,
		revision: stored.revision,
		side: "new",
		scope_id: scopeId,
	};
}

/**
 * Whether the peer may receive this op now, and the op as it goes out. Both
 * devices must be authorized in the op's scope.
 *
 * An op's stored payload is never sent. An op that carries content goes out only
 * when it belongs to its copy's current revision, the peer may read that copy by
 * its current visibility, personal scope and Project, and the copy is not
 * deleted. Its content is then built from the copy as stored at that moment.
 * Older content ops send nothing: the current revision's op carries the memory,
 * and receivers order it after the older ones by its clock. Every write of a
 * replicated field takes a new revision with its own op (memory-revision-writes.ts),
 * so the current op exists for every copy this device writes.
 */
function outboundDecision(
	db: Database,
	op: ReplicationOp,
	payload: Record<string, unknown> | null,
	peerDeviceId: string | null,
	page: OutboundPage,
): OutboundDecision {
	const scopeRefusal: OutboundRefusal = {
		reason: "scope_filter",
		scope_id: cleanText(op.scope_id),
	};
	const scopeChecks = {
		coordinatorFree: coordinatorFreeOpAllowed(op, page),
		authorize: page.authorize,
	};
	if (!outboundScopeAllowed(db, op, payload, peerDeviceId, page.localDeviceId, scopeChecks))
		return { refusal: scopeRefusal };
	if (page.coordinatorFree && op.op_type === "delete") {
		const refusal = coordinatorFreeDeleteRefusal(db, page, op, peerDeviceId);
		return refusal ? { refusal } : { op };
	}
	if (!payload || !opCarriesMemoryContent(op, payload)) return { op };
	const copy = currentCopyForOp(page, op);
	if (!copy || sentAsDeletion(copy.row)) return { refusal: scopeRefusal };
	const readable = {
		memoryId: copy.row.id,
		version: copy.row,
		payload: buildPayloadFromMemoryRow(copy.row) as unknown as Record<string, unknown>,
		memoryProject: copy.row.project,
		project: copy.sessionProject,
		scopeId: cleanText(copy.row.scope_id),
		deleted: false,
	};
	const refusal =
		storedCopyRefusal(db, readable, peerDeviceId, page.duplicated, page.projectSpaces) ??
		coordinatorFreeCopyRefusal(db, page, copy.row);
	if (refusal) return { refusal };
	if (page.holds(readable.scopeId)) return { refusal: { ...scopeRefusal, projectMoveHeld: true } };
	const content = { ...currentOpPayload(op, payload, copy), ...sentPlacement(db, copy.row) };
	return { op: { ...op, payload_json: toJson(content) } };
}

/**
 * The entry with this device's statement about it, when the entry is the version that the device
 * wrote and its row still holds: the same revision, time and writer. The writer an entry names can
 * come from another device, so only a copy created here and changed by no other device is signed.
 */
function signedEntry<T extends SyncMemorySnapshotItem>(
	db: Database,
	entry: T,
	row: MemoryItemRow,
	scopeId: string | null,
	keysDir: string | undefined,
): T {
	const held =
		Number(row.rev ?? 0) === entry.clock_rev &&
		row.updated_at === entry.clock_updated_at &&
		clockDeviceIdFromMetadataJson(row.metadata_json) === entry.clock_device_id;
	const content = parsePayload(entry.payload_json);
	if (!held || !scopeId || !content || !writtenOnlyHere(db, row.id)) return entry;
	const version = {
		entityId: entry.entity_id,
		rev: entry.clock_rev,
		updatedAt: entry.clock_updated_at,
		writer: entry.clock_device_id,
		scopeId,
	};
	return withStatement(entry, ownWriterStatement(db, keysDir, version, content));
}

/** An upsert, or the new side of a move, with the writer's statement about the content it carries. */
function signedOp(
	db: Database,
	page: OutboundPage,
	decided: ReplicationOp,
	keysDir: string | undefined,
): ReplicationOp {
	if (!opCarriesMemoryContent(decided, parsePayload(decided.payload_json))) return decided;
	// Content is rebuilt on every call, so a statement about an earlier build never stays on it.
	const { author_statement: _earlier, ...op } = decided;
	const row = currentCopyForOp(page, op)?.row;
	const upsert = op.op_type === "upsert" || op.op_type === REASSIGN_SCOPE_OP_TYPE;
	if (!row || !upsert || !op.payload_json) return op;
	const item = { ...op, op_type: "upsert" as const, payload_json: op.payload_json };
	return { ...signedEntry(db, item, row, cleanText(op.scope_id), keysDir), op_type: op.op_type };
}

/** The placement a copy goes out with. Only the memory's creator names one. */
function sentPlacement(db: Database, copy: Pick<MemoryItemRow, "id" | "import_key">) {
	const id = storedPlacementId(db, copy.id);
	if (!id || !allAreCreator(db, copy.import_key ?? "", [localReplicationDeviceId(db)])) return {};
	return placementField(id);
}

function outboundReceiptDecision(
	db: Database,
	decision: OutboundDecision,
	localDeviceId: string | null,
	options: { cutoff?: LegacySourceCutoffSelection; admitted?: Record<string, unknown> | null },
): OutboundDecision {
	if (decision.refusal || !options.cutoff?.scopeIds.size || !localDeviceId) return decision;
	const { op } = decision;
	if (memorySourceNamespace(op.entity_id) !== localDeviceId) return decision;
	const scopeId = cleanText(op.scope_id);
	const payload = parsePayload(op.payload_json);
	if (!scopeId || !payload) return decision;
	try {
		const updated = outboundReceiptPayload(db, op, {
			payload,
			scopeId,
			author: localDeviceId,
			admitted: options.admitted,
		});
		return updated ? { op: { ...op, payload_json: toJson(updated) } } : decision;
	} catch (error) {
		if (!(error instanceof TransferPausedError)) throw error;
		options.cutoff.onRefusal?.(scopeId, "source_receipt_unavailable");
		return { refusal: { reason: "scope_filter", scope_id: scopeId, projectMoveHeld: true } };
	}
}

function outboundReceiptPayload(
	db: Database,
	op: ReplicationOp,
	{
		payload,
		scopeId,
		author,
		admitted,
	}: {
		payload: Record<string, unknown>;
		scopeId: string;
		author: string;
		admitted?: Record<string, unknown> | null;
	},
) {
	const metadata = metadataRecord(payload);
	const pinned = metadataRecord(admitted ?? null)[LEGACY_SOURCE_RECEIPT_FIELD];
	if (metadata[LEGACY_SOURCE_RECEIPT_FIELD] === undefined && pinned === undefined) return null;
	const receipt = outboundReceiptForMove(db, op, payload, scopeId, author);
	if (!receipt) {
		if (outboundReceiptForMove(db, op, admitted ?? null, scopeId, author))
			throw new TransferPausedError(scopeId);
		const { [LEGACY_SOURCE_RECEIPT_FIELD]: _ignored, ...rest } = metadata;
		return { ...payload, metadata_json: rest };
	}
	const refreshed = refreshOutboundLegacySourceReceipt(db, receipt);
	if (!receiptStillAdmitted(refreshed, pinned, admitted)) throw new TransferPausedError(scopeId);
	return { ...payload, metadata_json: { ...metadata, [LEGACY_SOURCE_RECEIPT_FIELD]: refreshed } };
}

function outboundReceiptForMove(
	db: Database,
	op: ReplicationOp,
	payload: Record<string, unknown> | null,
	boundary: string,
	author: string,
) {
	const proof = metadataRecord(payload)[LEGACY_SOURCE_RECEIPT_FIELD];
	if (!payload || proof === undefined) return null;
	const receipt = resolveOutboundLegacySourceReceipt(db, boundary, author, proof);
	return receipt && isAuthoredMoveInto(op, payload, receipt.source, boundary) ? receipt : null;
}

function receiptStillAdmitted(
	current: ReturnType<typeof refreshOutboundLegacySourceReceipt>,
	pinned: unknown,
	admitted: Record<string, unknown> | null | undefined,
): boolean {
	if (admitted === undefined) return true;
	if (!pinned || typeof pinned !== "object") return false;
	return Object.entries(current).every(
		([key, value]) => (pinned as Record<string, unknown>)[key] === value,
	);
}

/**
 * The ops of an outbound batch as they may go to the peer now, decided and built
 * immediately before the batch is serialized. A push spans network waits and
 * split retries, and a memory can move, turn private or change meanwhile. Ops
 * that carry no content keep their ordinary window checks, but must still
 * pass a selected legacy-source cutoff.
 */
export function opsStillSendableToPeer(
	db: Database,
	ops: ReplicationOp[],
	peerDeviceId: string,
	localDeviceId: string | null,
	options: Pick<
		FilterReplicationOpsForSyncOptions,
		"coordinatorFree" | "onProjectMoveHeld" | "legacySourceCutoff" | "keysDir"
	> = {},
): ReplicationOp[] {
	const cutoff = durableLegacyCutoff(db, options.legacySourceCutoff);
	const read = () =>
		readOpsStillSendableToPeer(db, ops, peerDeviceId, localDeviceId, {
			...options,
			legacySourceCutoff: cutoff,
		});
	return cutoff?.scopeIds.size ? db.transaction(read)() : read();
}

function readOpsStillSendableToPeer(
	db: Database,
	ops: ReplicationOp[],
	peerDeviceId: string,
	localDeviceId: string | null,
	options: Pick<
		FilterReplicationOpsForSyncOptions,
		"coordinatorFree" | "onProjectMoveHeld" | "legacySourceCutoff" | "keysDir"
	>,
): ReplicationOp[] {
	const input = { ...options, localDeviceId, applyScopeFilter: true };
	const page = outboundPage(db, ops, input);
	const context: SendContext = { page, peerDeviceId, options: input, stage: "send" };
	return ops.flatMap((op) => {
		const decision = decideSend(db, op, context);
		if (decision.refusal?.projectMoveHeld) options.onProjectMoveHeld?.(op, null);
		return decision.refusal ? [] : [signedOp(db, page, decision.op, options.keysDir)];
	});
}

/** What one page or request of outgoing changes is decided with. */
interface SendContext {
	/** Null for changes the peer sent, which take none of the checks for sending. */
	page: OutboundPage | null;
	peerDeviceId: string | null;
	options: FilterReplicationOpsForSyncOptions & { applyScopeFilter: boolean };
	/** `pick` chooses what goes on a page. `send` decides again right before the page goes out. */
	stage: "pick" | "send";
}

/**
 * Whether the peer may receive this change now, and the change as it goes out. Every path that
 * sends changes asks here, both when it picks a change and right before it sends it. Content takes
 * every check both times. A removal takes them once, when it is picked: an access that ends in
 * between must not keep the peer's copy alive.
 */
function decideSend(db: Database, op: ReplicationOp, context: SendContext): OutboundDecision {
	const { page, peerDeviceId, options, stage } = context;
	const payload = op.entity_type === "memory_item" ? parsePayload(op.payload_json) : null;
	const content = opCarriesMemoryContent(op, payload);
	if (page && stage === "send" && !content) return pickedRemovalDecision(db, op, page, context);
	const refusal = outboundWindowRefusal(db, page, op, options.legacySourceCutoff);
	if (refusal) return { refusal };
	if (op.entity_type !== "memory_item") return { op };
	const scopeRefusal: OutboundRefusal = {
		reason: "scope_filter",
		scope_id: cleanText(op.scope_id),
	};
	if (op.op_type === ACCESS_CLEANUP_OP_TYPE) {
		if (accessCleanupSendable(db, op, peerDeviceId, options)) return { op };
		const cleanupScope = cleanText(payload?.cleanup_scope_id ?? op.scope_id);
		return { refusal: { ...scopeRefusal, scope_id: cleanupScope } };
	}
	if (op.op_type === REASSIGN_SCOPE_OP_TYPE) {
		if (stage === "pick" && options.supportsReassignScope !== true)
			return { refusal: scopeRefusal };
		const checks = reassignOutboundChecks(options.applyScopeFilter, options, page);
		const move = reassignOutboundDecision(db, op, payload, peerDeviceId, checks);
		if (move === "skip") return { refusal: scopeRefusal };
		if (move === "send") return { op: outboundOldSideMove(db, op, peerDeviceId, options) };
	}
	const scopeId = cleanText(op.scope_id);
	if (!scopeId || defaultStreamWithheld(scopeId, page)) return { refusal: scopeRefusal };
	const decision = page ? currentDecision(db, op, payload, page, context) : { op };
	if (decision.refusal) return decision;
	const refused =
		op.op_type === "delete" && payload == null
			? contentFreeDeleteRefusal(db, op, peerDeviceId, options)
			: opPayloadRefusal(db, op, payload, peerDeviceId);
	return refused ? { refusal: refused } : decision;
}

/** A removal that was picked, right before it goes out: only a selected source can still hold it. */
function pickedRemovalDecision(
	db: Database,
	op: ReplicationOp,
	page: OutboundPage,
	{ peerDeviceId, options }: SendContext,
): OutboundDecision {
	const refusal = legacyOpRefusal(db, page, op, options.legacySourceCutoff);
	if (refusal) return { refusal };
	// A lane batch carries only lane ops, and none once the peer is no longer eligible.
	if (coordinatorFreeRefusesOp(page, op))
		return { refusal: { reason: "scope_filter", scope_id: cleanText(op.scope_id) } };
	// A lane deletion is decided again too: its copy must still be deleted and readable.
	return page.coordinatorFree ? outboundDecision(db, op, null, peerDeviceId, page) : { op };
}

/** The change rebuilt from its copy as stored now, with a selected source's receipt. */
function currentDecision(
	db: Database,
	op: ReplicationOp,
	payload: Record<string, unknown> | null,
	page: OutboundPage,
	{ peerDeviceId, options, stage }: SendContext,
): OutboundDecision {
	const decision = outboundDecision(db, op, payload, peerDeviceId, page);
	return outboundReceiptDecision(db, decision, page.localDeviceId, {
		cutoff: options.legacySourceCutoff,
		// What the peer was offered when the change was picked.
		admitted: stage === "send" ? payload : undefined,
	});
}

/** The changes in a reply that is ready but not sent, with what they were decided for. */
interface PreparedChanges {
	ops: readonly ReplicationOp[];
	options: Pick<FilterReplicationOpsForSyncOptions, "coordinatorFree" | "legacySourceCutoff">;
}

/**
 * What changes in a prepared reply before it goes out: nothing, the fields to replace in its body,
 * or `hold` when nothing in it may go out.
 */
export type ReplyRevision =
	| null
	| "hold"
	| { ops: ReplicationOp[]; next_cursor: null; scan_cursor: undefined };

/** Decides again, right before prepared changes go out, which of them the peer may still have. */
export interface PreparedReply {
	/** Names the changes once they are known. A reply without any goes out as it is. */
	carries(changes: PreparedChanges): void;
	revision(): ReplyRevision;
	/** The revision once the peer may have no content any more. */
	withoutContent(): ReplyRevision;
}

/**
 * Call it before the changes are read. A reply can wait for its connection while a memory turns
 * private, changes Project or is forgotten here or in another process. The decisions run again
 * only when something they read may have changed, because they can take as long as the page
 * itself. A removal is never taken out, because the next read may no longer pick it.
 *
 * A snapshot page is never cut. Its reader goes on after the page and never asks for a memory that
 * was taken out of it. For a pair, `prepareSnapshotReply` sends such a page whole or not at all.
 */
export function prepareReply(
	db: Database,
	{ peerDeviceId, localDeviceId }: { peerDeviceId: string; localDeviceId: string },
): PreparedReply {
	const before = sendingState(db, peerDeviceId);
	let changes: PreparedChanges = { ops: [], options: {} };
	let content: ReplicationOp[] = [];
	const refusedNow = db.transaction(() => {
		const legacySourceCutoff = durableLegacyCutoff(db, changes.options.legacySourceCutoff);
		const scope = { legacySourceCutoff, localDeviceId, applyScopeFilter: true };
		const options = { ...changes.options, ...scope };
		const page = outboundPage(db, content, options);
		const context: SendContext = { page, peerDeviceId, options, stage: "send" };
		return content.filter((op) => decideSend(db, op, context).refusal);
	});
	const withoutContent = () => withoutOps(changes.ops, content);
	return {
		withoutContent,
		carries: (prepared) => {
			changes = prepared;
			content = prepared.ops.filter((op) =>
				opCarriesMemoryContent(op, parsePayload(op.payload_json)),
			);
		},
		revision: () => {
			try {
				if (content.length === 0 || sendingState(db, peerDeviceId) === before) return null;
				return withoutOps(changes.ops, refusedNow());
			} catch {
				// Without an answer no memory goes out, but the removals must not wait for one.
				return withoutContent();
			}
		},
	};
}

/** Tells whether anything a sending decision reads may have changed since this call. */
export function watchSending(db: Database, peerDeviceId: string): () => boolean {
	const before = sendingState(db, peerDeviceId);
	return () => sendingState(db, peerDeviceId) !== before;
}

/** Differs once anything a sending decision reads may have changed, in this process or another. */
function sendingState(db: Database, peerDeviceId: string): string {
	const config = readCoordinatorSyncConfig();
	return JSON.stringify([
		db.pragma("data_version", { simple: true }),
		db.prepare("SELECT total_changes()").pluck().get(),
		effectiveSyncProjectFilters(db, peerDeviceId),
		loadProjectSpaceRules(db, config)?.confirmed ?? null,
		coordinatorGap(config),
		// Another coordinator or group has other records, which can be confirmed as well.
		[config.syncCoordinatorUrl, config.syncCoordinatorGroups],
	]);
}

/**
 * The page without these changes. The peer applies the others and keeps its position, so its next
 * read decides about the whole page anew.
 */
function withoutOps(ops: readonly ReplicationOp[], refused: ReplicationOp[]): ReplyRevision {
	if (refused.length === 0) return null;
	const kept = ops.filter((op) => !refused.includes(op));
	return kept.length === 0 ? "hold" : { ops: kept, next_cursor: null, scan_cursor: undefined };
}

function existingMemoryFilterContext(
	db: Database,
	importKey: string,
): ExistingMemoryFilterContext | null {
	const key = cleanText(importKey);
	if (!key) return null;
	const row = db
		.prepare(
			`SELECT
				m.id,
				m.actor_id,
				m.metadata_json,
				m.scope_id,
				m.visibility,
				m.workspace_id,
				m.workspace_kind,
				m.rev,
				m.updated_at,
				s.project
			 FROM memory_items m
			 LEFT JOIN sessions s ON s.id = m.session_id
			 WHERE m.import_key = ?
			 LIMIT 1`,
		)
		.get(key) as
		| {
				id: number;
				actor_id: string | null;
				metadata_json: string | null;
				project: string | null;
				scope_id: string | null;
				visibility: string | null;
				workspace_id: string | null;
				workspace_kind: string | null;
				rev: number;
				updated_at: string;
		  }
		| undefined;
	if (!row) return null;
	return {
		memoryId: row.id,
		version: row,
		payload: {
			actor_id: row.actor_id,
			metadata_json: fromJson(row.metadata_json),
			visibility: row.visibility,
			workspace_id: row.workspace_id,
			workspace_kind: row.workspace_kind,
		},
		project: cleanText(row.project),
		scopeId: cleanText(row.scope_id),
	};
}

function outboundScopeAllowed(
	db: Database,
	op: ReplicationOp,
	payload: Record<string, unknown> | null,
	peerDeviceId: string | null,
	localDeviceId: string | null,
	{
		coordinatorFree = false,
		authorize = (input) => getPeerCachedScopeAuthorization(db, input),
	}: { coordinatorFree?: boolean; authorize?: PeerScopeAuthorizationLookup } = {},
): boolean {
	if (payloadContradictsOutboundScope(op, payload)) return false;
	const scopeId = cleanText(op.scope_id);
	if (!scopeId) return true;
	// Only sync without a coordinator carries local-default, under its own rules.
	if (scopeId === DEFAULT_SYNC_SCOPE_ID) return coordinatorFree;
	if (isProjectScopeWithdrawn(db, scopeId)) return false;
	const peerId = cleanText(peerDeviceId);
	if (!peerId) return false;
	const peerAuth = authorize({ deviceId: peerId, scopeId });
	if (!peerAuth.authorized || peerAuth.scope?.authority_type === "local") return false;
	const localId = cleanText(localDeviceId);
	if (!localId) return true;
	const localAuth = authorize({ deviceId: localId, scopeId });
	return localAuth.authorized && localAuth.scope?.authority_type !== "local";
}

/**
 * Whether this device recorded a local-default cleanup it can't show it may
 * send.
 *
 * A recipient accepts this device's cleanup of a memory only when its own copy
 * names this device as origin. This device sends one only when its current copy
 * of the memory names it too. Otherwise, for example a memory `memory import`
 * brought in without an author, one shared before shares recorded the owner as
 * origin, or one this device no longer has, the cleanup is skipped like any
 * other filtered operation, so cursors still move past it. Withholding never
 * changes a recipient's copy; those copies stay as they are. Operations other
 * than this device's own local-default cleanups are unchanged.
 */
function cannotVouchForDefaultCleanup(
	db: Database,
	op: ReplicationOp,
	reassignment: ReassignScopePayload,
	localDeviceId: string | null | undefined,
): boolean {
	const self = cleanText(localDeviceId);
	if (!self || reassignment.side !== "old") return false;
	if (reassignment.old_scope_id !== DEFAULT_SYNC_SCOPE_ID) return false;
	if (cleanText(op.device_id) !== self || cleanText(op.clock_device_id) !== self) return false;
	const row = db
		.prepare("SELECT origin_device_id FROM memory_items WHERE import_key = ?")
		.get(op.entity_id) as { origin_device_id: string | null } | undefined;
	return cleanText(row?.origin_device_id) !== self;
}

/**
 * Whether a memory left the local default scope for another Space that never leaves this device.
 * No peer can be in that Space, so each would get a cleanup notice that deletes its copy, though
 * nobody withdrew it.
 */
function movedFromDefaultIntoReserved(move: ReassignScopePayload): boolean {
	return (
		move.side === "old" &&
		move.old_scope_id === DEFAULT_SYNC_SCOPE_ID &&
		isReservedSpaceId(move.new_scope_id)
	);
}

function legacyDefaultReassignAllowed(
	db: Database,
	op: ReplicationOp,
	peerDeviceId: string | null,
): boolean {
	const existing = existingMemoryFilterContext(db, op.entity_id);
	if (!existing || privateCopyRefused(db, op, existing, peerDeviceId)) return false;
	return syncProjectAllowed(db, existing.project, peerDeviceId);
}

interface DeleteRefusalOptions {
	applyScopeFilter: boolean;
	/** The peer sent it. Its deletion of a memory it created passes the Project filter. */
	received?: boolean;
}

/**
 * Filter replication ops for peer sync scopes.
 *
 * Returns ops that pass project/visibility rules, a cursor for the last
 * processed op (including skipped ops), and skipped metadata when filtering
 * removed one or more ops.
 */
/** Why a deletion without a payload may not go to the peer, or null when it may. */
function contentFreeDeleteRefusal(
	db: Database,
	op: ReplicationOp,
	peerDeviceId: string | null,
	options: DeleteRefusalOptions,
): Parameters<typeof addSkipped>[2] | null {
	const rejection = existingDeleteRejection(db, op, peerDeviceId, options);
	if (rejection) return rejection;
	if (
		replicationOpRequiresPersonalScopeAuthorization(op, null) &&
		!peerCanSyncPrivateOpByPersonalScopeGrant(db, op, null, peerDeviceId)
	)
		return { reason: "visibility_filter" };
	return null;
}

function existingDeleteRejection(
	db: Database,
	op: ReplicationOp,
	peerDeviceId: string | null,
	options: DeleteRefusalOptions,
): Parameters<typeof addSkipped>[2] | null {
	const existing = existingMemoryFilterContext(db, op.entity_id);
	if (!existing) return null;
	if (options.applyScopeFilter && existing.scopeId && existing.scopeId !== cleanText(op.scope_id)) {
		return { reason: "scope_filter", scope_id: cleanText(op.scope_id) };
	}
	if (privateCopyRefused(db, op, existing, peerDeviceId)) {
		return {
			reason: "visibility_filter",
			visibility:
				typeof existing.payload.visibility === "string"
					? String(existing.payload.visibility)
					: null,
		};
	}
	if (options.received && createdByPeer(db, op.entity_id, peerDeviceId)) return null;
	if (!syncProjectAllowed(db, existing.project, peerDeviceId))
		return { reason: "project_filter", project: existing.project };
	return null;
}

/**
 * Whether the peer provably created the memory. A stored copy's origin is no proof, since sync can
 * change it. This evidence can't change, so the answer still holds when the deletion is applied.
 */
function createdByPeer(db: Database, importKey: string, peerDeviceId: string | null): boolean {
	const peer = cleanText(peerDeviceId);
	return peer !== null && verifiedMemoryCreator(db, importKey) === peer;
}

/**
 * How the outbound filter treats a reassign_scope op: skip it, send it as is
 * (old side), or check it like any other op (new side). An op that can't be
 * parsed or checked is skipped.
 */
function reassignOutboundDecision(
	db: Database,
	op: ReplicationOp,
	payload: Record<string, unknown> | null,
	peerDeviceId: string | null,
	options: {
		applyScopeFilter: boolean;
		localDeviceId: string | null | undefined;
		/** The page's authorization lookup, so each scope is read once per page. */
		authorize?: PeerScopeAuthorizationLookup;
	},
): "skip" | "send" | "check" {
	try {
		const reassignment = parseReassignScopePayload(op);
		if (cannotVouchForDefaultCleanup(db, op, reassignment, options.localDeviceId)) return "skip";
		if (movedFromDefaultIntoReserved(reassignment)) return "skip";
		if (options.applyScopeFilter) {
			const allowed =
				reassignment.side === "old" && reassignment.old_scope_id === DEFAULT_SYNC_SCOPE_ID
					? legacyDefaultReassignAllowed(db, op, peerDeviceId)
					: outboundScopeAllowed(db, op, payload, peerDeviceId, options.localDeviceId ?? null, {
							authorize: options.authorize,
						});
			if (!allowed) return "skip";
		}
		return reassignment.side === "old" ? "send" : "check";
	} catch {
		return "skip";
	}
}

/**
 * A delete op as it goes to a peer: without a payload. Apply never reads a
 * deletion's payload, and replication backfill records deletions with the full
 * row, which a peer must not receive once the memory is deleted. Without its
 * payload, the op takes the same checks as every other deletion.
 */
function asOutboundTombstone(op: ReplicationOp): ReplicationOp {
	if (op.entity_type !== "memory_item" || op.op_type !== "delete" || op.payload_json == null)
		return op;
	return { ...op, payload_json: null };
}

/** What a page's reassignment ops are checked with, including the page's authorization lookup. */
function reassignOutboundChecks(
	applyScopeFilter: boolean,
	options: FilterReplicationOpsForSyncOptions,
	page: OutboundPage | null,
) {
	return { applyScopeFilter, localDeviceId: options.localDeviceId, authorize: page?.authorize };
}

export function filterReplicationOpsForSyncWithStatus(
	db: Database,
	ops: ReplicationOp[],
	peerDeviceId: string | null,
	input: FilterReplicationOpsForSyncOptions = {},
): [ReplicationOp[], string | null, FilterReplicationSkipped | null] {
	const { applyScopeFilter, options } = effectiveOutboundFilterOptions(db, input);
	if (!db.inTransaction && options.legacySourceCutoff?.scopeIds.size)
		return db.transaction(() =>
			filterReplicationOpsForSyncWithStatus(db, ops, peerDeviceId, input),
		)();
	const allowed: ReplicationOp[] = [];
	let nextCursor: string | null = null;
	const skipped = { count: 0, first: null as FilterReplicationSkipped | null };
	// Outbound ops are decided with their window's copies; inbound validation skips the scope filter.
	const page = applyScopeFilter ? outboundPage(db, ops, options) : null;
	const context: SendContext = { page, peerDeviceId, options, stage: "pick" };
	for (const op of page?.ops ?? ops) {
		const decision = decideSend(db, op, context);
		if (decision.refusal) recordOutboundRefusal(skipped, op, decision.refusal, nextCursor, options);
		else allowed.push(page ? signedOp(db, page, decision.op, options.keysDir) : decision.op);
		nextCursor = computeCursor(op.created_at, op.op_id);
	}

	if (skipped.first) {
		skipped.first.skipped_count = skipped.count;
	}

	return [allowed, nextCursor, skipped.first];
}

/** Who sent the ops of a push, and what that device's version understands. */
export interface ReceivedOpsSender {
	peerDeviceId: string;
	localDeviceId: string | null;
	supportsReassignScope?: boolean;
}

/**
 * Leaves out what this device doesn't take from the peer: ops that its Project filter for the
 * pairing or the peer's private access refuses, and ops that name no Space. Which Space an op may
 * write to is decided when it's applied. Only a push asks here today. A pull and a snapshot take
 * what the sender's filter let through, until peers use the single exchange.
 */
export function filterReceivedOps(
	db: Database,
	ops: ReplicationOp[],
	sender: ReceivedOpsSender,
): { allowed: ReplicationOp[]; skipped: FilterReplicationSkipped | null } {
	const skipped = { count: 0, first: null as FilterReplicationSkipped | null };
	const allowed = ops.filter((op) => {
		const refusal = receivedOpRefusal(db, op, sender);
		if (refusal) addSkipped(skipped, op, refusal);
		return !refusal;
	});
	if (skipped.first) skipped.first.skipped_count = skipped.count;
	return { allowed, skipped: skipped.first };
}

function receivedOpRefusal(
	db: Database,
	op: ReplicationOp,
	sender: ReceivedOpsSender,
): OutboundRefusal | null {
	const scopeId = cleanText(op.scope_id);
	const scopeRefusal: OutboundRefusal = { reason: "scope_filter", scope_id: scopeId };
	if (retirementBlocksMemoryOp(db, op)) return scopeRefusal;
	if (op.entity_type !== "memory_item") return null;
	const payload = parsePayload(op.payload_json);
	// A notice for another device says nothing about this device's copy, as on a pull.
	if (op.op_type === ACCESS_CLEANUP_OP_TYPE)
		return accessCleanupTargetsPeer(op, sender.localDeviceId)
			? null
			: { ...scopeRefusal, scope_id: cleanText(payload?.cleanup_scope_id ?? op.scope_id) };
	const move = receivedMoveDecision(db, op, payload, sender);
	if (move === "take") return null;
	if (move === "skip" || !scopeId || scopeId === DEFAULT_SYNC_SCOPE_ID) return scopeRefusal;
	return op.op_type === "delete" && payload == null
		? contentFreeDeleteRefusal(db, op, sender.peerDeviceId, {
				applyScopeFilter: false,
				received: true,
			})
		: opPayloadRefusal(db, op, payload, sender.peerDeviceId);
}

/** Takes a move's old side as it is, and checks its new side like any other op. */
function receivedMoveDecision(
	db: Database,
	op: ReplicationOp,
	payload: Record<string, unknown> | null,
	{ peerDeviceId, localDeviceId, supportsReassignScope }: ReceivedOpsSender,
): "skip" | "take" | "check" {
	if (op.op_type !== REASSIGN_SCOPE_OP_TYPE) return "check";
	if (!supportsReassignScope) return "skip";
	const checks = { applyScopeFilter: false, localDeviceId };
	const move = reassignOutboundDecision(db, op, payload, peerDeviceId, checks);
	return move === "send" ? "take" : move;
}

function effectiveOutboundFilterOptions(db: Database, input: FilterReplicationOpsForSyncOptions) {
	const applyScopeFilter = input.applyScopeFilter !== false;
	const legacySourceCutoff = applyScopeFilter
		? durableLegacyCutoff(db, input.legacySourceCutoff)
		: undefined;
	return { applyScopeFilter, options: { ...input, applyScopeFilter, legacySourceCutoff } };
}

function opPayloadRefusal(
	db: Database,
	op: ReplicationOp,
	payload: Record<string, unknown> | null,
	peerDeviceId: string | null,
): OutboundRefusal | null {
	if (
		(replicationOpRequiresPersonalScopeAuthorization(op, payload) ||
			!syncVisibilityAllowed(payload)) &&
		!peerCanSyncPrivateOpByPersonalScopeGrant(db, op, payload, peerDeviceId)
	)
		return {
			reason: "visibility_filter",
			visibility: typeof payload?.visibility === "string" ? String(payload.visibility) : null,
		};
	const project = typeof payload?.project === "string" ? cleanText(payload.project) : null;
	return syncProjectAllowed(db, project, peerDeviceId)
		? null
		: { reason: "project_filter", project };
}

export function filterReplicationOpsForSync(
	db: Database,
	ops: ReplicationOp[],
	peerDeviceId: string | null,
	options: FilterReplicationOpsForSyncOptions = {},
): [ReplicationOp[], string | null] {
	const [allowed, nextCursor] = filterReplicationOpsForSyncWithStatus(
		db,
		ops,
		peerDeviceId,
		options,
	);
	return [allowed, nextCursor];
}

// Apply inbound replication ops

function skipOwnOrRetiredMemoryOp(db: Database, op: ReplicationOp, localDeviceId: string): boolean {
	if (op.device_id === localDeviceId) return true;
	return retirementBlocksMemoryOp(db, op);
}

function retirementPayloadContradictsScope(
	op: ReplicationOp,
	scopeId: string,
	payload: Record<string, unknown> | null,
): boolean {
	const scopes = [payload?.scope_id, metadataRecord(payload).scope_id];
	if (op.op_type === ACCESS_CLEANUP_OP_TYPE) {
		const cleanupScope = cleanText(payload?.cleanup_scope_id ?? payload?.scope_id);
		if (!cleanupScope) return true;
		if (scopeId !== DEFAULT_SYNC_SCOPE_ID && scopeId !== cleanupScope) return true;
		return scopes.some((value) => value != null && cleanText(value) !== cleanupScope);
	}
	return scopes.some((value) => value != null && cleanText(value) !== scopeId);
}

/** History makes missing/contradictory scope unsafe even without optional membership validation. */
function retirementBlocksMemoryOp(db: Database, op: ReplicationOp): boolean {
	if (op.entity_type !== "memory_item" || !hasMemoryScopeRetirement(db, op.entity_id)) return false;
	const scopeId = cleanText(op.scope_id);
	if (!scopeId || isMemoryScopeRetired(db, op.entity_id, scopeId)) return true;
	const payload = parsePayload(op.payload_json);
	if (op.payload_json != null && !payload) return true;
	if (retirementPayloadContradictsScope(op, scopeId, payload)) return true;
	if (op.op_type === ACCESS_CLEANUP_OP_TYPE) {
		return isMemoryScopeRetired(db, op.entity_id, parseAccessCleanupPayload(op).cleanup_scope_id);
	}
	if (op.op_type !== REASSIGN_SCOPE_OP_TYPE) return false;
	try {
		const reassignment = parseReassignScopePayload(op);
		return isMemoryScopeRetired(db, op.entity_id, reassignment.new_scope_id);
	} catch {
		return true;
	}
}

export interface ApplyResult {
	applied: number;
	skipped: number;
	rejected: number;
	conflicts: number;
	errors: string[];
	rejections: InboundScopeRejection[];
	vectorWork: ReplicationVectorWork;
	/** Changes refused because nothing shows that their author sent them. Left out when none was. */
	refused?: number;
}

export interface ReplicationVectorWork {
	upsertMemoryIds: number[];
	deleteMemoryIds: number[];
}

export type StalePeerReceivedRowReason =
	| "authorization_unknown"
	| "missing_import_key"
	| "missing_origin_device"
	| "missing_scope"
	| "unverified_local_creation";

export interface StalePeerReceivedRowDiagnostic {
	memory_id: number;
	import_key: string | null;
	origin_device_id: string | null;
	scope_id: string | null;
	reason: StalePeerReceivedRowReason;
}

export interface ReconcileStalePeerReceivedRowsResult {
	checked: number;
	deleted: number;
	deleted_memory_ids: number[];
	retained: number;
	ambiguous: StalePeerReceivedRowDiagnostic[];
}

export interface ReconcileStalePeerReceivedRowsOptions extends LocalCreationContext {
	localDeviceId: string;
	keysDir?: string;
	maxRows?: number | null;
	peerDeviceId?: string | null;
	/**
	 * With a peer: read only its rows in scopes cleanup can delete from. The deletions are
	 * the same; `checked`, `retained` and `ambiguous` then leave out its authorized scopes
	 * and the copies kept for the legacy review. A copy there without an import key is reported.
	 */
	onlyDeletableScopes?: boolean;
	/** These scopes have their own write admission and must be handled separately. */
	excludedScopeIds?: ReadonlySet<string>;
}

export type DiagnoseStalePeerReceivedRowsResult = Omit<
	ReconcileStalePeerReceivedRowsResult,
	"deleted" | "deleted_memory_ids"
> & {
	would_delete: number;
	would_delete_memory_ids: number[];
};

type StalePeerCandidateAuthState = ReturnType<typeof getCachedScopeAuthorization>["state"];

function stalePeerCandidateIsDeletable(state: StalePeerCandidateAuthState): boolean {
	return state === "revoked" || state === "scope_inactive" || state === "stale_epoch";
}

function stalePeerCandidateDiagnostic(input: {
	importKey: string | null;
	memoryId: number;
	originDeviceId: string | null;
	reason: StalePeerReceivedRowReason;
	scopeId: string | null;
}): StalePeerReceivedRowDiagnostic {
	return {
		memory_id: input.memoryId,
		import_key: input.importKey,
		origin_device_id: input.originDeviceId,
		scope_id: input.scopeId,
		reason: input.reason,
	};
}

export function reconcileStalePeerReceivedRows(
	db: Database,
	options: ReconcileStalePeerReceivedRowsOptions,
): ReconcileStalePeerReceivedRowsResult {
	// Loading the key can wait for the keychain, so it never happens while other writers wait.
	// A key that is missing or no longer fits the identity keeps a memory recorded here.
	let key: string | undefined;
	const loadExpectedPublicKey = () => {
		key = loadCleanupPublicKey(db, options);
		return key;
	};
	const found = reconcileStalePeerReceivedRowsInternal(
		db,
		{ ...options, loadExpectedPublicKey },
		false,
	);
	if (found.deleted === 0) return found;
	// Decide again under the write lock. Access or the rows can change until this process has it,
	// and SQLite refuses a delete at once when another process has written since the first read.
	const known = { ...options, loadExpectedPublicKey: () => key };
	return db.transaction(() => reconcileStalePeerReceivedRowsInternal(db, known, true)).immediate();
}

export function diagnoseStalePeerReceivedRows(
	db: Database,
	options: ReconcileStalePeerReceivedRowsOptions,
): DiagnoseStalePeerReceivedRowsResult {
	const result = reconcileStalePeerReceivedRowsInternal(db, options, false);
	return {
		checked: result.checked,
		would_delete: result.deleted,
		would_delete_memory_ids: result.deleted_memory_ids,
		retained: result.retained,
		ambiguous: result.ambiguous,
	};
}

function clearRefsBeforeMemoryDeletion(db: Database, memoryId: number): void {
	snapshotSessionExportKeysForMemoryIds(db, [memoryId]);
	clearMemoryRefs(db, memoryId);
}

interface StalePeerReceivedRow extends LegacyReviewRow {
	id: number;
	import_key: string | null;
	origin_device_id: string | null;
}

const STALE_PEER_ROW_COLUMNS =
	"id, import_key, origin_device_id, scope_id, visibility, workspace_kind, workspace_id";

function stalePeerReceivedRows(
	db: Database,
	peerDeviceId: string | null,
	maxRows: number,
): StalePeerReceivedRow[] {
	if (peerDeviceId === null) {
		return db
			.prepare(
				`SELECT ${STALE_PEER_ROW_COLUMNS} FROM memory_items WHERE active = 1 ORDER BY id LIMIT ?`,
			)
			.all(maxRows) as StalePeerReceivedRow[];
	}
	// A plain equality, so the (origin_device_id, active) index finds the peer's rows.
	return db
		.prepare(`SELECT ${STALE_PEER_ROW_COLUMNS} FROM memory_items
		WHERE origin_device_id = ? AND active = 1 ORDER BY id LIMIT ?`)
		.all(peerDeviceId, maxRows) as StalePeerReceivedRow[];
}

/**
 * The scope that decides whether cleanup may delete a row. A copy without a scope that waits for
 * the legacy review is decided as if the scope backfill had already filed it there, so it makes
 * no difference which of the two reaches the copy first.
 */
function cleanupScopeId(row: StalePeerReceivedRow): string {
	if (belongsInLegacyReview(row)) return LEGACY_SHARED_REVIEW_SCOPE_ID;
	return cleanText(row.scope_id) ?? DEFAULT_SYNC_SCOPE_ID;
}

interface CleanupAuthorization extends CachedScopeAuthorizationResult {
	/** The scope is refused, but only because this device's person was removed from a Team. */
	onlyTeamRemovalRefuses: boolean;
}

/**
 * This device's access to a scope, exactly as admission decides it, and whether a Team removal is
 * the only rule that refuses it. Ask about the scope, not about each copy in it.
 */
function cleanupAuthorization(
	db: Database,
	input: { deviceId: string; scopeId: string },
): CleanupAuthorization {
	const access = getCachedScopeAuthorization(db, input);
	const onlyTeamRemovalRefuses =
		access.state === "policy_denied" && !isRefusedApartFromTeamRemoval(db, input);
	return { ...access, onlyTeamRemovalRefuses };
}

/**
 * Whether cleanup keeps a received copy because it is still shared and only waits in the legacy
 * review. The review is a list on this device, so having no membership in it doesn't show that
 * access was withdrawn. Neither does a Team removal alone, because a Team's Project in the list
 * doesn't show that the Team shared any copy there. A recorded membership, any other refusal of
 * this device, or a review scope that is inactive or managed elsewhere still decides. Keeping a
 * copy grants no access to anyone.
 */
function isKeptForLegacyReview(
	row: StalePeerReceivedRow,
	{ membership, scope, state, onlyTeamRemovalRefuses }: CleanupAuthorization,
): boolean {
	if (membership || (state !== "not_authorized" && !onlyTeamRemovalRefuses)) return false;
	if (scope && (scope.status !== "active" || scope.authority_type !== "local")) return false;
	// Without its scope the rule goes by visibility, which tells a private copy from a shared one.
	return belongsInLegacyReview(row) && belongsInLegacyReview({ ...row, scope_id: null });
}

/**
 * Leaves out copies kept for the legacy review, so they don't use up a pass's row limit. One
 * without an import key goes through, because cleanup reports it instead of counting it as kept.
 */
function withoutLegacyReviewCopies(
	db: Database,
	localDeviceId: string,
	rows: StalePeerReceivedRow[],
): StalePeerReceivedRow[] {
	const review = cleanupAuthorization(db, {
		deviceId: localDeviceId,
		scopeId: LEGACY_SHARED_REVIEW_SCOPE_ID,
	});
	return rows.filter((row) => !cleanText(row.import_key) || !isKeptForLegacyReview(row, review));
}

/** A scope whose received rows cleanup can delete: none, the default, or one not authorized. */
function scopeMayHoldStaleRows(db: Database, localDeviceId: string, scopeId: string | null) {
	const scope = cleanText(scopeId);
	if (!scope || scope === DEFAULT_SYNC_SCOPE_ID) return true;
	return !getCachedScopeAuthorization(db, { deviceId: localDeviceId, scopeId: scope }).authorized;
}

/**
 * One peer's rows outside the scopes this device is authorized for. Cleanup retains or
 * diagnoses every row in an authorized scope and deletes none of them, so a caller that
 * only acts on deletions can skip those rows. The scope list comes from the
 * (origin_device_id, active, scope_id) index alone, so a peer with nothing to clean up
 * costs one short index range however many rows it sent.
 */
function stalePeerRowsOutsideAuthorizedScopes(
	db: Database,
	context: { localDeviceId: string; peerDeviceId: string },
	maxRows: number,
): StalePeerReceivedRow[] {
	const scopes = db
		.prepare("SELECT DISTINCT scope_id FROM memory_items WHERE origin_device_id = ? AND active = 1")
		.pluck()
		.all(context.peerDeviceId) as Array<string | null>;
	const inScope = db.prepare(`SELECT ${STALE_PEER_ROW_COLUMNS} FROM memory_items
		WHERE origin_device_id = ? AND active = 1 AND scope_id IS ? ORDER BY id`);
	const outside = scopes
		.filter((scopeId) => scopeMayHoldStaleRows(db, context.localDeviceId, scopeId))
		.flatMap((scopeId) => inScope.all(context.peerDeviceId, scopeId) as StalePeerReceivedRow[])
		.sort((left, right) => left.id - right.id);
	const rows = withoutLegacyReviewCopies(db, context.localDeviceId, outside);
	return maxRows < 0 ? rows : rows.slice(0, maxRows);
}

/**
 * The scope whose access decides whether cleanup keeps a removed copy, which is the review for an
 * unsorted one. A copy that cleanup reports before it checks access keeps its missing scope.
 */
function removedCopyScopeId(db: Database, row: StalePeerReceivedRow): string | null {
	const importKey = cleanText(row.import_key);
	const origin = cleanText(row.origin_device_id);
	if (cleanText(row.scope_id) || !importKey || !origin || origin === "local") return row.scope_id;
	return hasRecordedLocalCreation(db, importKey) ? row.scope_id : cleanupScopeId(row);
}

/**
 * Copies removed from this device only that cleanup has to delete or report. They are inactive,
 * so the queries for active rows miss them, but losing access has to delete them too. The ones
 * cleanup would keep are left out, so they never use up a pass's row limit.
 */
function staleRowsRemovedHere(
	db: Database,
	{ localDeviceId, peerDeviceId }: { localDeviceId: string; peerDeviceId: string | null },
): StalePeerReceivedRow[] {
	const removed = db
		.prepare(`SELECT ${STALE_PEER_ROW_COLUMNS} FROM memory_items
			WHERE id IN (${removedHereIdsSql(db)}) AND ${removedHereSql(db, "memory_items")}`)
		.all() as StalePeerReceivedRow[];
	const rows = removed.filter((row) => !peerDeviceId || row.origin_device_id === peerDeviceId);
	// Usually none, and then a pass needs no authorization check for them.
	if (rows.length === 0) return [];
	const copies = rows.map((row) => ({ row, scopeId: removedCopyScopeId(db, row) }));
	const scopes = [...new Set(copies.map(({ scopeId }) => scopeId))];
	const stale = new Set(scopes.filter((scope) => scopeMayHoldStaleRows(db, localDeviceId, scope)));
	return withoutLegacyReviewCopies(
		db,
		localDeviceId,
		copies.filter(({ scopeId }) => stale.has(scopeId)).map(({ row }) => row),
	);
}

function legacyLocalRetentionScope(db: Database, scopeId: string | null): boolean {
	const scope = cleanText(scopeId);
	if (!scope || scope === DEFAULT_SYNC_SCOPE_ID || scope === LEGACY_SHARED_REVIEW_SCOPE_ID)
		return true;
	return (
		db
			.prepare(`SELECT 1 FROM replication_scopes WHERE scope_id = ?
		AND authority_type IN ('local', 'manual', 'invite')`)
			.get(scope) !== undefined
	);
}

/** Whether this exact row arrived from its origin device over sync without a coordinator. */
export function isCoordinatorFreeReplica(
	db: Database,
	memoryId: number,
	originDeviceId: string | null,
): boolean {
	if (!originDeviceId) return false;
	// The table appears with the first row accepted this way.
	const table = db
		.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'coordinator_free_replicas'",
		)
		.get();
	if (!table) return false;
	const query = `SELECT 1 FROM coordinator_free_replicas r
		JOIN memory_items m ON m.id = r.memory_id AND m.import_key = r.import_key
		WHERE r.memory_id = ? AND r.peer_device_id = ?`;
	return db.prepare(query).get(memoryId, originDeviceId) !== undefined;
}

function isLocalDefault(scopeId: string | null): boolean {
	const scope = cleanText(scopeId);
	return !scope || scope === DEFAULT_SYNC_SCOPE_ID;
}

function retainOrDiagnoseLocalRow(
	db: Database,
	row: StalePeerReceivedRow,
	localDeviceId: string,
	creationSources: readonly string[],
	result: ReconcileStalePeerReceivedRowsResult,
): boolean {
	// A row its origin device sent over sync without a coordinator was delivered on purpose.
	if (isLocalDefault(row.scope_id) && isCoordinatorFreeReplica(db, row.id, row.origin_device_id)) {
		result.retained += 1;
		return true;
	}
	const importKey = cleanText(row.import_key);
	const origin = cleanText(row.origin_device_id);
	const recorded = importKey !== null && hasRecordedLocalCreation(db, importKey);
	if (importKey && hasMatchingLocalCreation(db, importKey, creationSources)) {
		result.retained += 1;
		return true;
	}
	// Legacy labels retain old rows, but cannot override an unmatched creation record.
	if (!recorded && origin === localDeviceId && legacyLocalRetentionScope(db, row.scope_id)) {
		result.retained += 1;
		return true;
	}
	if (!recorded && origin !== localDeviceId && origin !== "local") return false;
	// Preserve uncertain originals; this diagnostic grants no read or write permission.
	result.ambiguous.push(
		stalePeerCandidateDiagnostic({
			memoryId: Number(row.id),
			importKey,
			originDeviceId: origin,
			scopeId: cleanText(row.scope_id),
			reason: "unverified_local_creation",
		}),
	);
	return true;
}

function stalePeerCandidateRows(
	db: Database,
	options: ReconcileStalePeerReceivedRowsOptions,
	context: { localDeviceId: string; peerDeviceId: string | null; maxRows: number },
): StalePeerReceivedRow[] {
	const { localDeviceId, peerDeviceId, maxRows } = context;
	const active =
		options.onlyDeletableScopes && peerDeviceId
			? stalePeerRowsOutsideAuthorizedScopes(db, { localDeviceId, peerDeviceId }, maxRows)
			: stalePeerReceivedRows(db, peerDeviceId, maxRows);
	const candidates = [...active, ...staleRowsRemovedHere(db, context)].sort(
		(left, right) => left.id - right.id,
	);
	const rows = maxRows < 0 ? candidates : candidates.slice(0, maxRows);
	const excluded = legacySourceTransportScopes(db, options.excludedScopeIds);
	if (!excluded?.size) return rows;
	return rows.filter((row) => !excluded.has(cleanText(row.scope_id) ?? DEFAULT_SYNC_SCOPE_ID));
}

/**
 * Forgets how far this device has read these Spaces from every peer, because it has just deleted
 * copies there. Any of them can have delivered a copy, and the author can have left the Space when
 * this device gets it back. A pass that is already running then saves no position either.
 */
function forgetReadPositions(db: Database, scopeIds: ReadonlySet<string>): void {
	if (scopeIds.size === 0) return;
	ensureReplicationCursorTables(db);
	const clearCursors = db.prepare(
		`UPDATE replication_cursors_v2
		 SET last_applied_cursor = NULL, last_acked_cursor = NULL, updated_at = ? WHERE scope_id = ?`,
	);
	// The exchange's positions are forgotten with them, so this isn't news to it.
	asExchangeWrite(db, () => {
		countDeletedCopies(db);
		for (const scopeId of scopeIds) {
			clearScopeSnapshotResume(db, scopeId);
			clearCursors.run(new Date().toISOString(), scopeId);
			deleteScopeSyncChannelProgress(db, scopeId);
			forgetExchangePositions(db, { stream: spaceStream(scopeId) });
		}
	});
}

function reconcileStalePeerReceivedRowsInternal(
	db: Database,
	options: ReconcileStalePeerReceivedRowsOptions,
	deleteRows: boolean,
): ReconcileStalePeerReceivedRowsResult {
	const localDeviceId = cleanText(options.localDeviceId);
	if (!localDeviceId) throw new Error("localDeviceId must be a non-empty string");
	const peerDeviceId = cleanText(options.peerDeviceId);
	const maxRows =
		typeof options.maxRows === "number" && Number.isFinite(options.maxRows)
			? Math.max(0, Math.trunc(options.maxRows))
			: -1;
	const rows = stalePeerCandidateRows(db, options, { localDeviceId, peerDeviceId, maxRows });
	const result: ReconcileStalePeerReceivedRowsResult = {
		checked: rows.length,
		deleted: 0,
		deleted_memory_ids: [],
		retained: 0,
		ambiguous: [],
	};
	const deleteMemory = deleteRows ? db.prepare("DELETE FROM memory_items WHERE id = ?") : null;
	const deletedFrom = new Set<string>();
	const deleteCandidate = (memoryId: number, scopeId?: string): void => {
		if (deleteRows) {
			clearRefsBeforeMemoryDeletion(db, memoryId);
			deleteMemory?.run(memoryId);
			if (scopeId) deletedFrom.add(scopeId);
		}
		result.deleted += 1;
		result.deleted_memory_ids.push(memoryId);
	};
	const creationSources = cleanupCreationSourceIds(db, localDeviceId, options);
	db.transaction(() => {
		// Authorization decisions must not survive this synchronous cleanup transaction.
		const authorizationByScope = new Map<string, CleanupAuthorization>();
		for (const row of rows) {
			const memoryId = Number(row.id);
			const importKey = cleanText(row.import_key);
			const originDeviceId = cleanText(row.origin_device_id);
			const scopeId = cleanupScopeId(row);
			if (retainOrDiagnoseLocalRow(db, row, localDeviceId, creationSources, result)) continue;
			if (!originDeviceId) {
				result.ambiguous.push(
					stalePeerCandidateDiagnostic({
						importKey,
						memoryId,
						originDeviceId,
						reason: "missing_origin_device",
						scopeId: cleanText(row.scope_id),
					}),
				);
				continue;
			}
			if (scopeId === DEFAULT_SYNC_SCOPE_ID) {
				deleteCandidate(memoryId);
				continue;
			}
			if (!importKey) {
				result.ambiguous.push(
					stalePeerCandidateDiagnostic({
						importKey,
						memoryId,
						originDeviceId,
						reason: "missing_import_key",
						scopeId: cleanText(row.scope_id),
					}),
				);
				continue;
			}
			let auth = authorizationByScope.get(scopeId);
			if (!auth) {
				auth = cleanupAuthorization(db, { deviceId: localDeviceId, scopeId });
				authorizationByScope.set(scopeId, auth);
			}
			if (auth.authorized || isKeptForLegacyReview(row, auth)) {
				result.retained += 1;
				continue;
			}
			if (!auth.scope) {
				result.ambiguous.push(
					stalePeerCandidateDiagnostic({
						importKey,
						memoryId,
						originDeviceId,
						reason: "authorization_unknown",
						scopeId: cleanText(row.scope_id),
					}),
				);
				continue;
			}
			if (auth.membership && !stalePeerCandidateIsDeletable(auth.state)) {
				result.ambiguous.push(
					stalePeerCandidateDiagnostic({
						importKey,
						memoryId,
						originDeviceId,
						reason: "authorization_unknown",
						scopeId: cleanText(row.scope_id),
					}),
				);
				continue;
			}
			deleteCandidate(memoryId, scopeId);
		}
		forgetReadPositions(db, deletedFrom);
	})();
	return result;
}

export type InboundScopeRejectionReason =
	| "missing_scope"
	| "sender_not_member"
	| "receiver_not_member"
	| "stale_epoch"
	| "scope_mismatch"
	/** A snapshot item whose revision, time or writer can't order it against other versions. */
	| "unreadable_version";

export interface InboundScopeRejection {
	op_id: string;
	entity_type: string;
	entity_id: string;
	scope_id: string | null;
	peer_device_id: string | null;
	reason: InboundScopeRejectionReason;
}

export interface InboundScopeValidationOptions {
	peerDeviceId?: string | null;
	enabled?: boolean;
	/**
	 * The peer's pinned fingerprint when the exchange was admitted. The batch
	 * writes nothing if the pairing has gone or pins another key since.
	 */
	pinnedFingerprint?: string;
}

export interface ApplyReplicationOpsOptions extends LocalCreationContext {
	/** Authenticated transport peer, for durable applied-mutation accounting. */
	activityPeerDeviceId?: string;
	/**
	 * The copy that a cleanup notice without a matching placement means (exchange-notices.ts).
	 * Without it, the first copy with the memory's key is taken.
	 */
	cleanupCopyId?: number;
	/**
	 * Called for a change that is skipped because its copy or its author is unclear, or because a
	 * copy is in a Space that the sender can't write.
	 */
	onUnapplied?: (reason: UnappliedReason, op: ReplicationOp) => void;
	/** Keep incoming requests from resolving failures owned by local cursor retries. */
	activitySource?: SyncTransferObservationSource;
	activityOptions?: {
		preserveError?: boolean;
		scopeId?: string;
		pairingInstanceId?: string | null;
		pinnedFingerprint?: string | null;
	};
	inboundScopeValidation?: InboundScopeValidationOptions | null;
	/** The Space the request was for, kept with a change that could not be applied. */
	unappliedStream?: string | null;
	/** The pairing the exchange started under. It's kept with such a change. */
	admittedPairing?: string | null;
	/** The key the peer used, for a caller that names none in `inboundScopeValidation`. */
	admittedFingerprint?: string;
	/** How many changes `takeOutRefusedChanges` took out before. */
	refusedEarlier?: number;
	/** How a refused change arrived, where the list tells that apart from a regular exchange. */
	refusedPath?: "paired" | "paired_snapshot";
	/** A permitted snapshot must refuse a locally routed move before recording the op. */
	requiredInboundWriteScope?: string;
	keysDir?: string;
	/** Explicit cutover context supplied by the authenticated caller. */
	legacySourceInbound?: LegacySourceInboundWindow;
}

export interface LegacySourceInboundWindow {
	scopeIds: ReadonlySet<string>;
	/** A scoped request must be checked even when it delivers no ops. */
	scopeId?: string | null;
	admission?: LegacySourceAdmission;
	/** The original authenticated window, including rows removed by visibility filters. */
	originalOps?: readonly ReplicationOp[];
	/** A mixed pull already holds its cursor on any rejection and must report that rejection. */
	preserveScopeRejection?: boolean;
}

function cleanupCreationSourceIds(
	db: Database,
	deviceId: string,
	options: ReconcileStalePeerReceivedRowsOptions,
): string[] {
	return localCreationSourceIds(db, deviceId, {
		...options,
		loadExpectedPublicKey: () => loadCleanupPublicKey(db, options),
	});
}

function loadCleanupPublicKey(
	db: Database,
	options: ReconcileStalePeerReceivedRowsOptions,
): string | undefined {
	if (options.loadExpectedPublicKey) return options.loadExpectedPublicKey();
	const keysDir = options.keysDir ?? process.env.CODEMEM_KEYS_DIR?.trim();
	const deviceId = options.localDeviceId.trim();
	return loadRuntimeSigningPublicKey(db, { deviceId, keysDir }) ?? undefined;
}

type CachedScopeAuthorizationResult = ReturnType<typeof getCachedScopeAuthorization>;

function inboundScopeRejection(
	op: ReplicationOp,
	reason: InboundScopeRejectionReason,
	peerDeviceId: string | null,
	scopeId: string | null,
): InboundScopeRejection {
	return {
		op_id: op.op_id,
		entity_type: op.entity_type,
		entity_id: op.entity_id,
		scope_id: scopeId,
		peer_device_id: peerDeviceId,
		reason,
	};
}

function normalizeInboundScopeId(value: unknown): string | null {
	return cleanText(value);
}

function metadataObject(payload: Record<string, unknown> | null): Record<string, unknown> {
	const metadata = payload?.metadata_json;
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
	return metadata as Record<string, unknown>;
}

function payloadContradictsInboundScope(
	opScopeId: string,
	payload: Record<string, unknown> | null,
): boolean {
	const metadata = metadataObject(payload);
	const payloadScopeId = cleanText(payload?.scope_id ?? metadata.scope_id);
	if (payloadScopeId && payloadScopeId !== opScopeId) return true;
	if (privatePayloadOutsidePersonalScope(opScopeId, payload)) return true;

	const workspaceId = cleanText(payload?.workspace_id ?? metadata.workspace_id);
	if (workspaceId?.startsWith("personal:") && workspaceId !== opScopeId) return true;

	const workspaceKind = cleanText(
		payload?.workspace_kind ?? metadata.workspace_kind,
	)?.toLowerCase();
	const actorId = cleanText(payload?.actor_id ?? metadata.actor_id);
	if (workspaceKind === "personal" && actorId && `personal:${actorId}` !== opScopeId) {
		return true;
	}

	return false;
}

function authorizationFailureReason(
	auth: CachedScopeAuthorizationResult,
	notMemberReason: "sender_not_member" | "receiver_not_member",
): InboundScopeRejectionReason | null {
	if (auth.scope?.authority_type === "local") return "missing_scope";
	if (auth.authorized) return null;
	if (
		!auth.scope ||
		auth.state === "revoked" ||
		auth.state === "stale_epoch" ||
		auth.state === "scope_unknown" ||
		auth.state === "scope_inactive"
	) {
		return "stale_epoch";
	}
	return notMemberReason;
}

type LocalDefaultOldSideReassignmentValidation =
	| { ok: true; reassignment: ReassignScopePayload }
	| { ok: false; reason: "scope_mismatch" | "sender_not_member" };

function validateLocalDefaultOldSideReassignment(
	db: Database,
	op: ReplicationOp,
	senderDeviceId: string | null,
): LocalDefaultOldSideReassignmentValidation {
	let reassignment: ReassignScopePayload;
	try {
		reassignment = parseReassignScopePayload(op);
	} catch {
		return { ok: false, reason: "scope_mismatch" };
	}
	if (reassignment.side !== "old" || reassignment.old_scope_id !== DEFAULT_SYNC_SCOPE_ID) {
		return { ok: false, reason: "scope_mismatch" };
	}
	if (
		!senderDeviceId ||
		cleanText(op.device_id) !== senderDeviceId ||
		cleanText(op.clock_device_id) !== senderDeviceId
	) {
		return { ok: false, reason: "sender_not_member" };
	}
	const existing = db
		.prepare("SELECT origin_device_id FROM memory_items WHERE import_key = ?")
		.get(op.entity_id) as { origin_device_id: string | null } | undefined;
	if (existing && cleanText(existing.origin_device_id) !== senderDeviceId) {
		return { ok: false, reason: "sender_not_member" };
	}
	return { ok: true, reassignment };
}

type PeerScopeAuthorizationLookup = (input: {
	deviceId: string;
	scopeId: string;
}) => ReturnType<typeof getPeerCachedScopeAuthorization>;

function validateInboundScopeOp(
	db: Database,
	op: ReplicationOp,
	localDeviceId: string,
	options: InboundScopeValidationOptions,
	authorize: PeerScopeAuthorizationLookup,
): InboundScopeRejection | null {
	const peerDeviceId = cleanText(options.peerDeviceId) ?? cleanText(op.device_id);
	if (op.op_type === ACCESS_CLEANUP_OP_TYPE) {
		const senderDeviceId = peerDeviceId ?? cleanText(op.clock_device_id);
		if (
			!senderDeviceId ||
			cleanText(op.device_id) !== senderDeviceId ||
			cleanText(op.clock_device_id) !== senderDeviceId
		) {
			return inboundScopeRejection(op, "sender_not_member", peerDeviceId, null);
		}
		return null;
	}
	const senderDeviceId = peerDeviceId ?? cleanText(op.clock_device_id);
	const receiverDeviceId = cleanText(localDeviceId);
	const opScopeId = normalizeInboundScopeId(op.scope_id);

	if (!opScopeId) return inboundScopeRejection(op, "missing_scope", peerDeviceId, null);
	const payload = parsePayload(op.payload_json);
	if (payloadContradictsInboundScope(opScopeId, payload)) {
		return inboundScopeRejection(op, "scope_mismatch", peerDeviceId, opScopeId);
	}

	if (
		!senderDeviceId ||
		cleanText(op.device_id) !== senderDeviceId ||
		cleanText(op.clock_device_id) !== senderDeviceId
	) {
		return inboundScopeRejection(op, "sender_not_member", peerDeviceId, opScopeId);
	}
	let authorizationScopeId = opScopeId;
	let requireReceiverMembership = true;
	let allowLocalAuthorityRetraction = false;
	if (opScopeId === DEFAULT_SYNC_SCOPE_ID) {
		const validation = validateLocalDefaultOldSideReassignment(db, op, senderDeviceId);
		if (!validation.ok) {
			return inboundScopeRejection(op, validation.reason, peerDeviceId, opScopeId);
		}
		authorizationScopeId = validation.reassignment.new_scope_id;
		allowLocalAuthorityRetraction = true;
		// This side only retracts sender-origin data previously delivered through
		// local-default. Prior recipients intentionally are not members of the new
		// boundary, and the apply path cannot create a new-scope row for them.
		requireReceiverMembership = false;
	}

	const senderAuth = authorize({ deviceId: senderDeviceId, scopeId: authorizationScopeId });
	// A validated old-side op only retracts a sender-owned local-default row;
	// it cannot create data in the destination scope. Permit that removal when
	// the receiver cannot know the sender's new device-local scope.
	const senderFailure =
		allowLocalAuthorityRetraction &&
		(senderAuth.authorized || (senderAuth.state === "not_authorized" && !senderAuth.scope))
			? null
			: authorizationFailureReason(senderAuth, "sender_not_member");
	if (senderFailure) return inboundScopeRejection(op, senderFailure, peerDeviceId, opScopeId);

	if (requireReceiverMembership) {
		if (!receiverDeviceId) {
			return inboundScopeRejection(op, "receiver_not_member", peerDeviceId, opScopeId);
		}
		const receiverAuth = authorize({ deviceId: receiverDeviceId, scopeId: authorizationScopeId });
		const receiverFailure = authorizationFailureReason(receiverAuth, "receiver_not_member");
		if (receiverFailure) return inboundScopeRejection(op, receiverFailure, peerDeviceId, opScopeId);
	}

	return null;
}

function validateInboundScopeBatch(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	options: InboundScopeValidationOptions,
): InboundScopeRejection[] {
	const rejections: InboundScopeRejection[] = [];
	const expectedPeerDeviceId = cleanText(options.peerDeviceId);
	// Validation only reads, so a device's authorization for a scope holds for the whole batch.
	// One check can take hundreds of milliseconds on a large store.
	const answers = new Map<string, ReturnType<typeof getPeerCachedScopeAuthorization>>();
	const authorize: PeerScopeAuthorizationLookup = (input) => {
		const key = `${input.deviceId}\u0000${input.scopeId}`;
		let answer = answers.get(key);
		if (!answer) {
			answer = getPeerCachedScopeAuthorization(db, input);
			answers.set(key, answer);
		}
		return answer;
	};
	for (const op of ops) {
		if (!expectedPeerDeviceId && op.device_id === localDeviceId) continue;
		const rejection = validateInboundScopeOp(db, op, localDeviceId, options, authorize);
		if (rejection) rejections.push(rejection);
	}
	return rejections;
}

/** Whether a named Space never syncs, or is unknown here while membership goes unchecked. */
function refusesInboundScope(
	db: Database,
	scopeId: string,
	{ enabled }: InboundScopeValidationOptions,
): boolean {
	if (isLocalOnlyScope(db, scopeId)) return true;
	if (enabled !== false) return false;
	return !db.prepare("SELECT 1 FROM replication_scopes WHERE scope_id = ?").get(scopeId);
}

function validateInboundLocalOnlyBatch(
	db: Database,
	ops: ReplicationOp[],
	options: InboundScopeValidationOptions,
): InboundScopeRejection[] {
	const peerDeviceId = cleanText(options.peerDeviceId);
	const rejections: InboundScopeRejection[] = [];
	for (const op of ops) {
		if (op.entity_type !== "memory_item" || op.op_type === ACCESS_CLEANUP_OP_TYPE) continue;
		const scopeId = normalizeInboundScopeId(op.scope_id);
		if (!scopeId) {
			rejections.push(inboundScopeRejection(op, "missing_scope", peerDeviceId, null));
			continue;
		}
		if (scopeId !== DEFAULT_SYNC_SCOPE_ID) {
			if (refusesInboundScope(db, scopeId, options))
				rejections.push(inboundScopeRejection(op, "missing_scope", peerDeviceId, scopeId));
			continue;
		}
		if (op.op_type === REASSIGN_SCOPE_OP_TYPE) {
			const validation = validateLocalDefaultOldSideReassignment(
				db,
				op,
				peerDeviceId ?? cleanText(op.clock_device_id),
			);
			if (validation.ok) continue;
			if (validation.reason === "sender_not_member") {
				rejections.push(inboundScopeRejection(op, validation.reason, peerDeviceId, scopeId));
				continue;
			}
		}
		rejections.push(inboundScopeRejection(op, "scope_mismatch", peerDeviceId, scopeId));
	}
	return rejections;
}

/**
 * A peer without scoped sync skips Space membership checks, but never sends a private memory
 * outside its author's personal Space either, so its batch is refused for one.
 */
function privateOutsidePersonalRejections(
	ops: ReplicationOp[],
	options: InboundScopeValidationOptions,
): InboundScopeRejection[] {
	const peerDeviceId = cleanText(options.peerDeviceId);
	return ops
		.filter((op) => op.entity_type === "memory_item" && op.op_type !== ACCESS_CLEANUP_OP_TYPE)
		.filter((op) => {
			const scopeId = normalizeInboundScopeId(op.scope_id);
			return privatePayloadOutsidePersonalScope(scopeId, parsePayload(op.payload_json));
		})
		.map((op) =>
			inboundScopeRejection(
				op,
				"scope_mismatch",
				peerDeviceId,
				normalizeInboundScopeId(op.scope_id),
			),
		);
}

function ensureSyncScopeRejectionLogTable(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sync_scope_rejections (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			peer_device_id TEXT,
			op_id TEXT NOT NULL,
			entity_type TEXT NOT NULL,
			entity_id TEXT NOT NULL,
			scope_id TEXT,
			reason TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_sync_scope_rejections_peer_created
			ON sync_scope_rejections(peer_device_id, created_at);
		CREATE INDEX IF NOT EXISTS idx_sync_scope_rejections_scope_created
			ON sync_scope_rejections(scope_id, created_at);
	`);
}

export function recordInboundScopeRejections(
	db: Database,
	rejections: InboundScopeRejection[],
): void {
	if (rejections.length === 0) return;
	ensureSyncScopeRejectionLogTable(db);
	const now = new Date().toISOString();
	const insert = db.prepare(
		`INSERT INTO sync_scope_rejections(
			peer_device_id, op_id, entity_type, entity_id, scope_id, reason, created_at
		 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
	);
	db.transaction(() => {
		for (const rejection of rejections) {
			insert.run(
				rejection.peer_device_id,
				rejection.op_id,
				rejection.entity_type,
				rejection.entity_id,
				rejection.scope_id,
				rejection.reason,
				now,
			);
		}
	})();
}

export function emptyApplyResult(): ApplyResult {
	return {
		applied: 0,
		skipped: 0,
		rejected: 0,
		conflicts: 0,
		errors: [],
		rejections: [],
		vectorWork: { upsertMemoryIds: [], deleteMemoryIds: [] },
	};
}

export function rejectInboundScopeFailures(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	options: InboundScopeValidationOptions,
): ApplyResult | null {
	const rejections = inboundScopeRejections(db, ops, localDeviceId, options);
	if (rejections.length === 0) return null;
	return inboundRejectionResult(db, rejections);
}

function inboundScopeRejections(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	options: InboundScopeValidationOptions,
): InboundScopeRejection[] {
	const localOnlyRejections = validateInboundLocalOnlyBatch(db, ops, options);
	if (localOnlyRejections.length > 0) return localOnlyRejections;
	if (options.enabled === false) return privateOutsidePersonalRejections(ops, options);
	return validateInboundScopeBatch(db, ops, localDeviceId, options);
}

function inboundRejectionResult(db: Database, rejections: InboundScopeRejection[]): ApplyResult {
	const result = emptyApplyResult();
	result.rejected = rejections.length;
	result.rejections = rejections;
	result.errors.push(
		...rejections.map((rejection) => `op ${rejection.op_id}: rejected — ${rejection.reason}`),
	);
	try {
		recordInboundScopeRejections(db, rejections);
	} catch (err) {
		result.errors.push(
			`scope rejection log failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	return result;
}

/** Aggregate counts of recorded inbound-scope rejections per peer device. */
export interface InboundScopeRejectionPeerSummary {
	peer_device_id: string | null;
	total: number;
	by_reason: Partial<Record<InboundScopeRejectionReason, number>>;
	last_at: string | null;
}

export interface InboundScopeRejectionSummaryOptions {
	/** ISO timestamp; rejections older than this are ignored. */
	sinceIso?: string;
	/** Optional: only summarize rejections recorded for this peer. */
	peerDeviceId?: string | null;
}

/**
 * Read-only summary of recorded inbound-scope rejections grouped by peer.
 * Pure aggregate over the rejection log — never reads payloads (the log
 * does not store any). Used by the sync API to render reason-code
 * breakdowns without exposing op contents.
 */
export function summarizeInboundScopeRejections(
	db: Database,
	options: InboundScopeRejectionSummaryOptions = {},
): InboundScopeRejectionPeerSummary[] {
	if (!syncScopeRejectionsTableExists(db)) return [];
	const params: unknown[] = [];
	const filters: string[] = [];
	if (options.sinceIso) {
		filters.push(`created_at >= ?`);
		params.push(options.sinceIso);
	}
	if (options.peerDeviceId !== undefined) {
		const id = cleanText(options.peerDeviceId);
		if (id === null) {
			filters.push(`peer_device_id IS NULL`);
		} else {
			filters.push(`peer_device_id = ?`);
			params.push(id);
		}
	}
	const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
	const rows = db
		.prepare(
			`SELECT peer_device_id, reason, COUNT(*) AS count, MAX(created_at) AS last_at
			   FROM sync_scope_rejections
			   ${where}
			  GROUP BY peer_device_id, reason`,
		)
		.all(...params) as Array<{
		peer_device_id: string | null;
		reason: string;
		count: number;
		last_at: string | null;
	}>;

	const summaries = new Map<string, InboundScopeRejectionPeerSummary>();
	for (const row of rows) {
		const key = row.peer_device_id ?? "";
		let entry = summaries.get(key);
		if (!entry) {
			entry = {
				peer_device_id: row.peer_device_id ?? null,
				total: 0,
				by_reason: {},
				last_at: null,
			};
			summaries.set(key, entry);
		}
		const reason = row.reason as InboundScopeRejectionReason;
		const count = Number(row.count ?? 0);
		entry.by_reason[reason] = (entry.by_reason[reason] ?? 0) + count;
		entry.total += count;
		if (row.last_at && (!entry.last_at || row.last_at > entry.last_at)) {
			entry.last_at = row.last_at;
		}
	}
	return Array.from(summaries.values());
}

export interface InboundScopeRejectionRecord extends InboundScopeRejection {
	id: number;
	created_at: string;
}

export interface ListInboundScopeRejectionsOptions {
	peerDeviceId?: string | null;
	sinceIso?: string;
	limit?: number;
}

/**
 * List recently recorded inbound-scope rejections (newest first). Each row
 * is metadata only — op id, entity ref, scope id, reason, timestamp — and
 * never includes op payloads (the log does not store them).
 */
export function listInboundScopeRejections(
	db: Database,
	options: ListInboundScopeRejectionsOptions = {},
): InboundScopeRejectionRecord[] {
	if (!syncScopeRejectionsTableExists(db)) return [];
	const params: unknown[] = [];
	const filters: string[] = [];
	if (options.sinceIso) {
		filters.push(`created_at >= ?`);
		params.push(options.sinceIso);
	}
	if (options.peerDeviceId !== undefined) {
		const id = cleanText(options.peerDeviceId);
		if (id === null) {
			filters.push(`peer_device_id IS NULL`);
		} else {
			filters.push(`peer_device_id = ?`);
			params.push(id);
		}
	}
	const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
	const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
	const rows = db
		.prepare(
			`SELECT id, peer_device_id, op_id, entity_type, entity_id, scope_id, reason, created_at
			   FROM sync_scope_rejections
			   ${where}
			  ORDER BY created_at DESC, id DESC
			  LIMIT ?`,
		)
		.all(...params, limit) as Array<{
		id: number;
		peer_device_id: string | null;
		op_id: string;
		entity_type: string;
		entity_id: string;
		scope_id: string | null;
		reason: string;
		created_at: string;
	}>;
	return rows.map((row) => ({
		id: Number(row.id),
		peer_device_id: row.peer_device_id ?? null,
		op_id: row.op_id,
		entity_type: row.entity_type,
		entity_id: row.entity_id,
		scope_id: row.scope_id ?? null,
		reason: row.reason as InboundScopeRejectionReason,
		created_at: row.created_at,
	}));
}

function syncScopeRejectionsTableExists(db: Database): boolean {
	const row = db
		.prepare(
			`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_scope_rejections' LIMIT 1`,
		)
		.get();
	return Boolean(row);
}

const LEGACY_IMPORT_KEY_OLD_RE = /^legacy:memory_item:(.+)$/;

/** The columns the legacy import key migration reads from one memory row. */
export interface LegacyImportKeyRow {
	id: number;
	import_key: string | null;
	metadata_json: string | null;
}

/**
 * What the migration did with one row. `blocked` means the device-scoped key the row
 * would get already belongs to another memory, so the row keeps its legacy key.
 */
export type LegacyImportKeyOutcome = "unchanged" | "migrated" | "blocked";

/** The local device ID that legacy rows without a recorded origin are attributed to. */
export function localReplicationDeviceId(db: Database): string {
	const deviceRow = drizzle(db)
		.select({ device_id: schema.syncDevice.device_id })
		.from(schema.syncDevice)
		.limit(1)
		.get();
	return String(deviceRow?.device_id ?? "").trim();
}

function canonicalLegacyImportKey(row: LegacyImportKeyRow, localDeviceId: string): string {
	const memoryId = Number(row.id);
	const current = String(row.import_key ?? "").trim();
	if (!current) return `legacy:${localDeviceId}:memory_item:${memoryId}`;
	const match = current.match(LEGACY_IMPORT_KEY_OLD_RE);
	if (!match) return "";
	const metadata = fromJson(row.metadata_json);
	const clockDeviceId =
		typeof metadata.clock_device_id === "string" ? metadata.clock_device_id.trim() : "";
	const origin = clockDeviceId && clockDeviceId !== "local" ? clockDeviceId : localDeviceId;
	return origin ? `legacy:${origin}:memory_item:${match[1] ?? ""}` : "";
}

/** Rewrite one row's legacy import key into its device-scoped form. */
export function migrateLegacyImportKeyForRow(
	db: Database,
	row: LegacyImportKeyRow,
	localDeviceId: string,
): LegacyImportKeyOutcome {
	const memoryId = Number(row.id);
	const current = String(row.import_key ?? "").trim();
	const canonical = canonicalLegacyImportKey(row, localDeviceId);
	if (!canonical || canonical === current) return "unchanged";

	const existing = drizzle(db)
		.select({ id: schema.memoryItems.id })
		.from(schema.memoryItems)
		.where(eq(schema.memoryItems.import_key, canonical))
		.limit(1)
		.get();
	if (existing && Number(existing.id) !== memoryId) return "blocked";

	assignMemoryImportKey(db, memoryId, canonical);
	return "migrated";
}

/**
 * Rewrite legacy import keys into globally unique, device-scoped keys.
 *
 * Older databases may contain keys like `legacy:memory_item:<id>`, which can
 * collide across peers. This rewrites them to
 * `legacy:<device_id>:memory_item:<id>`.
 */
export function migrateLegacyImportKeys(db: Database, limit = 2000): number {
	const d = drizzle(db);
	const localDeviceId = localReplicationDeviceId(db);
	if (!localDeviceId) return 0;

	const rows = d
		.select({
			id: schema.memoryItems.id,
			import_key: schema.memoryItems.import_key,
			metadata_json: schema.memoryItems.metadata_json,
		})
		.from(schema.memoryItems)
		.where(
			or(
				isNull(schema.memoryItems.import_key),
				sql`TRIM(${schema.memoryItems.import_key}) = ''`,
				like(schema.memoryItems.import_key, "legacy:memory_item:%"),
			),
		)
		.orderBy(schema.memoryItems.id)
		.limit(limit)
		.all();

	let updated = 0;
	for (const row of rows) {
		if (migrateLegacyImportKeyForRow(db, row, localDeviceId) === "migrated") updated++;
	}
	return updated;
}

function assignMemoryImportKey(db: Database, memoryId: number, importKey: string): void {
	db.transaction(() => {
		snapshotSessionExportKeysForMemoryIds(db, [memoryId]);
		db.prepare("UPDATE memory_items SET import_key = ? WHERE id = ?").run(importKey, memoryId);
	}).immediate();
}

/** The device a backfilled op is attributed to: the row's recorded clock device, else this one. */
function backfillOriginDeviceId(row: MemoryItemRow, localDeviceId: string): string {
	const metadata =
		typeof row.metadata_json === "string"
			? fromJson(row.metadata_json)
			: fromJsonNullableLike(row.metadata_json);
	const clockDeviceId =
		typeof metadata.clock_device_id === "string" ? metadata.clock_device_id.trim() : "";
	return clockDeviceId && clockDeviceId !== "local" ? clockDeviceId : localDeviceId;
}

/** The row's import key, assigning a device-scoped one when it has none. */
function backfillImportKey(db: Database, row: MemoryItemRow, originDeviceId: string): string {
	const importKey = String(row.import_key ?? "").trim();
	if (importKey || !originDeviceId) return importKey;
	const assigned = `legacy:${originDeviceId}:memory_item:${Number(row.id)}`;
	assignMemoryImportKey(db, Number(row.id), assigned);
	return assigned;
}

/**
 * Write the replication op one memory row lacks for its current revision. Returns false when
 * the row cannot get one: it has no ID or origin device, or the op already exists.
 */
export function insertBackfillReplicationOp(
	db: Database,
	row: MemoryItemRow,
	localDeviceId: string,
	now: string,
): boolean {
	const d = drizzle(db);
	const rowId = Number(row.id ?? 0);
	if (!rowId) return false;

	const originDeviceId = backfillOriginDeviceId(row, localDeviceId);
	const importKey = backfillImportKey(db, row, originDeviceId);
	if (!importKey) return false;

	const rev = Number(row.rev ?? 0);
	const deletedAt = String(row.deleted_at ?? "").trim();
	const opType = deletedAt || Number(row.active ?? 1) === 0 ? "delete" : "upsert";
	if (!originDeviceId) return false;
	const { id: opId, logged } = loggedOpId(db, {
		op_id: `backfill:memory_item:${importKey}:${rev}:${opType}`,
		device_id: originDeviceId,
		entity_id: importKey,
		op_type: opType,
		clock_rev: rev,
	});
	if (logged) return false;
	const scopeId = ensureBackfilledOpScopeId(db, rowId);
	const payload = buildPayloadFromMemoryRow({ ...row, scope_id: scopeId });

	withOwnOpWriteLock(db, () => {
		d.insert(schema.replicationOps)
			.values({
				op_id: opId,
				entity_type: "memory_item",
				entity_id: importKey,
				op_type: opType,
				payload_json: toJson(payload),
				clock_rev: rev,
				clock_updated_at: String(row.updated_at ?? now),
				clock_device_id: originDeviceId,
				device_id: originDeviceId,
				created_at: nextOwnOpStamp(db, originDeviceId, now),
				scope_id: scopeId,
			})
			.onConflictDoNothing()
			.run();
		recordOpCopy(db, opId, rowId);
	});
	return true;
}

/**
 * Generate replication ops for rows that predate replication.
 *
 * Prioritizes delete/tombstone ops first, then active upserts, and only
 * generates ops when a matching op for the same entity/rev/op_type is missing.
 *
 * This scans every memory on each call. The sync pass and the maintenance worker use
 * the incremental pass in `replication-backfill.ts` instead.
 */
export function backfillReplicationOps(db: Database, limit = 200): number {
	if (limit <= 0) return 0;

	migrateLegacyImportKeys(db, 2000);

	const d = drizzle(db);
	const localDeviceId = localReplicationDeviceId(db);

	const deletedRows = d
		.select()
		.from(schema.memoryItems)
		.where(
			and(
				or(isNotNull(schema.memoryItems.deleted_at), eq(schema.memoryItems.active, 0)),
				sql`NOT EXISTS (
					SELECT 1
					FROM replication_ops ro
					WHERE ro.entity_type = 'memory_item'
					  AND ro.entity_id = ${schema.memoryItems.import_key}
					  AND ro.op_type = 'delete'
					  AND ro.clock_rev = COALESCE(${schema.memoryItems.rev}, 0)
				)`,
				sql.raw(`NOT ${removedHereSql(db, "memory_items")}`),
			),
		)
		.orderBy(schema.memoryItems.updated_at)
		.limit(limit)
		.all();

	const remaining = Math.max(0, limit - deletedRows.length);
	let rows = deletedRows;
	if (remaining > 0) {
		const upsertRows = d
			.select()
			.from(schema.memoryItems)
			.where(
				and(
					isNull(schema.memoryItems.deleted_at),
					eq(schema.memoryItems.active, 1),
					sql`NOT EXISTS (
						SELECT 1
						FROM replication_ops ro
						WHERE ro.entity_type = 'memory_item'
						  AND ro.entity_id = ${schema.memoryItems.import_key}
						  AND ro.op_type = 'upsert'
						  AND ro.clock_rev = COALESCE(${schema.memoryItems.rev}, 0)
					)`,
				),
			)
			.orderBy(schema.memoryItems.updated_at)
			.limit(remaining)
			.all();
		rows = [...rows, ...upsertRows];
	}

	const now = new Date().toISOString();
	let inserted = 0;
	for (const row of rows) {
		if (insertBackfillReplicationOp(db, row, localDeviceId, now)) inserted++;
	}
	return inserted;
}

function fromJsonNullableLike(value: unknown): Record<string, unknown> {
	if (typeof value === "string") return fromJson(value);
	if (value && typeof value === "object") return value as Record<string, unknown>;
	return {};
}

function buildPayloadFromMemoryRow(row: MemoryItemRow): MemoryPayload {
	const parseSqliteJson = (val: unknown): unknown => {
		if (typeof val !== "string") return val ?? null;
		try {
			return JSON.parse(val);
		} catch {
			return val;
		}
	};
	const metadataParsed = parseSqliteJson(row.metadata_json);
	const metadataJson =
		metadataParsed && typeof metadataParsed === "object" && !Array.isArray(metadataParsed)
			? (metadataParsed as Record<string, unknown>)
			: {};

	return {
		session_id: row.session_id ?? null,
		kind: row.kind ?? null,
		title: row.title ?? null,
		subtitle: row.subtitle ?? null,
		body_text: row.body_text ?? null,
		confidence: row.confidence ?? null,
		tags_text: row.tags_text ?? null,
		active: row.active ?? null,
		created_at: row.created_at ?? null,
		updated_at: row.updated_at ?? null,
		metadata_json: metadataJson,
		actor_id: row.actor_id ?? null,
		actor_display_name: row.actor_display_name ?? null,
		visibility: row.visibility ?? null,
		workspace_id: row.workspace_id ?? null,
		workspace_kind: row.workspace_kind ?? null,
		origin_device_id: row.origin_device_id ?? null,
		origin_source: row.origin_source ?? null,
		trust_state: row.trust_state ?? null,
		narrative: row.narrative ?? null,
		facts: parseSqliteJson(row.facts),
		concepts: parseSqliteJson(row.concepts),
		files_read: parseSqliteJson(row.files_read),
		files_modified: parseSqliteJson(row.files_modified),
		user_prompt_id: row.user_prompt_id ?? null,
		prompt_number: row.prompt_number ?? null,
		deleted_at: row.deleted_at ?? null,
		scope_id: row.scope_id ?? null,
		has_deleted_at: row.deleted_at != null,
		rev: row.rev ?? 0,
		import_key: row.import_key ?? null,
		// Denormalized project from memory_items so the outbound payload
		// carries it without a session join. Callers may still override with
		// sessions.project for legacy rows whose memory_items.project is null.
		project: row.project ?? null,
	};
}

/**
 * Apply inbound replication ops from a remote peer.
 *
 * Runs all ops in a single transaction. For each op:
 * - Skips if device_id matches localDeviceId (don't re-apply own ops)
 * - Skips if the same device's op with this op_id is recorded (idempotent)
 * - For upsert: finds existing memory by import_key; if existing has a newer
 *   clock, counts as conflict and skips; otherwise INSERT or UPDATE
 * - For delete: soft-deletes (active=0, deleted_at) by import_key
 * - Records the applied op in replication_ops
 */
/**
 * A scope's snapshot is not served to a peer with a pending deny, or at all when
 * this device withdrew from that Project, its own memories included.
 */
export function snapshotScopeBlocked(
	db: Database,
	scopeId: string,
	peerDeviceId: string | null,
): boolean {
	if (isProjectScopeWithdrawn(db, scopeId)) return true;
	return Boolean(
		peerDeviceId && isScopeDeviceAdmissionRefused(db, { scopeId, deviceId: peerDeviceId }),
	);
}

function opInWithdrawnScope(db: Database, op: ReplicationOp): boolean {
	const scopeId = cleanText(op.scope_id);
	return Boolean(scopeId) && isProjectScopeWithdrawn(db, scopeId as string);
}

/** Drops ops for Projects this device has withdrawn from, for a send that started before the withdrawal. */
export function withoutWithdrawnScopeOps(db: Database, ops: ReplicationOp[]): ReplicationOp[] {
	return ops.filter((op) => !opInWithdrawnScope(db, op));
}

function rejectUnretiredScopeFailures(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	options: InboundScopeValidationOptions,
): ApplyResult | null {
	// Withdrawn and retired ops are skipped later rather than rejected, so the peer
	// keeps syncing everything else.
	const eligible = ops.filter(
		(op) => !retirementBlocksMemoryOp(db, op) && !opInWithdrawnScope(db, op),
	);
	const rejected = rejectInboundScopeFailures(db, eligible, localDeviceId, options);
	if (rejected) rejected.skipped += ops.length - eligible.length;
	return rejected;
}

/**
 * Whether an op would change a memory this device stores more than one copy of.
 * Its clock would be compared against one copy and the others left to diverge,
 * so it applies to none of them until all but one are removed. A cleanup notice
 * still applies, since it only removes copies. Copies the op leaves alone don't
 * count, since it never changes them: protected local copies, copies in a Space the
 * sender may not write, and copies a move retired beside a live one. Neither do
 * copies outside the scope an old-side move leaves, when that scope holds exactly
 * one live copy from the op's author. An edit whose copy is already known has one target.
 */
function opTargetsAmbiguousCopies(
	db: Database,
	op: ReplicationOp,
	{ editedCopyId, kept }: InboundTarget,
): boolean {
	if (editedCopyId !== null) return false;
	if (op.entity_type !== "memory_item" || op.op_type === ACCESS_CLEANUP_OP_TYPE) return false;
	const copies = Number(
		db.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = ?").pluck().get(op.entity_id),
	);
	if (copies <= 1) return false;
	if (oldSideMoveCopyId(db, op, kept) !== null) return false;
	return copies - kept.length > 1;
}

/** The copies of a memory an inbound op leaves alone. A local apply has no sender. */
function untouchedCopyIds(
	db: Database,
	op: ReplicationOp,
	options: CheckedApplyOptions,
	localDeviceId: string,
): number[] {
	const sender = inboundSender(options);
	const protectedIds = sender
		? protectedLocalCopyIds(db, op.entity_id, { deviceId: sender, localDeviceId })
		: [];
	const kept = [...new Set([...protectedIds, ...unwritableCopyIds(db, op, options)])];
	const untouched = [...kept, ...moveRetiredCopyIds(db, op, kept)];
	if (op.entity_type !== "memory_item" || op.op_type !== "upsert") return untouched;
	const { skipsLeftBehind = false } = options;
	const candidates = copyIdsExcept(db, op.entity_id, untouched);
	return [...untouched, ...rowsNotMeant(db, arrivingVersion(op), candidates, { skipsLeftBehind })];
}

function copyIdsExcept(db: Database, key: string, kept: readonly number[]): Set<number> {
	const ids = db.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck().all(key);
	return new Set((ids as number[]).filter((id) => !kept.includes(id)));
}

/**
 * Older copies of a memory in the op's own Space, when the op's text can replace all of them, and
 * the one that takes it. The author check already compared the sender with the origin of each. A copy
 * that the person set aside stays as it is.
 */
function olderCopiesToReplace(
	db: Database,
	op: ReplicationOp,
	kept: readonly number[],
): { newest: number; others: number[] } | null {
	if (op.entity_type !== "memory_item" || op.op_type !== "upsert") return null;
	const copies = copyIdsExcept(db, op.entity_id, kept);
	if (copies.size < 2 || !parseMemoryPayload(op, []) || lacksText(parsePayload(op.payload_json)))
		return null;
	const setAside = setAsideCopyIds(db, op.entity_id);
	const newest = newestOfOlderCopies(db, arrivingVersion(op), copies, setAside);
	if (newest === null) return null;
	return { newest, others: [...copies].filter((id) => id !== newest && !setAside.includes(id)) };
}

const arrivingVersion = (op: ReplicationOp): ArrivingVersion => ({
	key: op.entity_id,
	scopeId: cleanText(op.scope_id),
	origin: parsePayload(op.payload_json)?.origin_device_id,
	clock: opClock(op),
});

/** The copies an inbound op leaves alone because they sit where its sender left (below). */
function unwritableCopyIds(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
): number[] {
	const stale = inboundStaleCopies(db, op, options);
	return stale?.proven ? stale.ids : [];
}

/**
 * Why an inbound op is skipped, when the receiver holds copies of its memory in Spaces the
 * sender may not write and the memory's key doesn't prove the sender wrote it. Changing or
 * filing beside those copies isn't safe, but refusing the batch would stop the Space syncing,
 * so only this op is left out and the refusal is logged.
 */
function unprovenStaleCopyRefusal(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
): InboundScopeRejection | null {
	const stale = inboundStaleCopies(db, op, options);
	if (!stale || stale.proven || stale.scopes.size === 0) return null;
	return inboundScopeRejection(
		op,
		"sender_not_member",
		stale.senderId,
		[...stale.scopes][0] ?? null,
	);
}

/** Whether an arrival is refused over such a copy. */
export const isRefusedOverStaleCopy = (
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
): boolean => unprovenStaleCopyRefusal(db, op, options) !== null;

/** The op's stale copies outside the validated sender's Spaces, or null without one. */
function inboundStaleCopies(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
): (StaleCopies & { senderId: string }) | null {
	const validation = options.inboundScopeValidation;
	if (!validation) return null;
	const senderId = cleanText(validation.peerDeviceId) ?? cleanText(op.device_id);
	if (!senderId) return null;
	// Without an admitted key the sender check refuses the whole batch before the apply.
	const binding = admittedSenderKey(db, senderId, validation.pinnedFingerprint);
	if (!binding) return null;
	return {
		...copiesOutsideSenderSpaces(db, op, { deviceId: senderId, binding }, validation),
		senderId,
	};
}

interface StaleCopies {
	ids: number[];
	scopes: Set<string>;
	/** Whether the memory's key names the sender as its author. */
	proven: boolean;
}

/**
 * Copies of a memory in Spaces the sender may no longer write, such as one it moved the memory
 * out of before this device saw the move. They don't refuse the sender's batch, so one stale
 * copy can't stop a Space from syncing. When the memory's key names the sender as its author,
 * the op leaves them alone and applies in its own Space. Otherwise the op is skipped
 * (unprovenStaleCopyRefusal). A copy's stored origin doesn't count as proof, because a peer
 * serving a snapshot chooses it. A Space the sender retired the memory from is left out,
 * since the sender may still move that copy. Only an update or delete qualifies: a move must
 * still be proven in every Space its copies sit in.
 */
function copiesOutsideSenderSpaces(
	db: Database,
	op: Pick<ReplicationOp, "entity_id" | "op_type" | "scope_id">,
	sender: { deviceId: string; binding: PinnedKeyBinding },
	batch: InboundScopeValidationOptions,
): StaleCopies {
	const proven = memorySourceNamespace(op.entity_id) === sender.deviceId;
	if (op.op_type !== "upsert" && op.op_type !== "delete")
		return { ids: [], scopes: new Set(), proven };
	const opScope = cleanText(op.scope_id) ?? DEFAULT_SYNC_SCOPE_ID;
	const rows = (
		db
			.prepare("SELECT id, scope_id FROM memory_items WHERE import_key = ?")
			.all(op.entity_id) as Array<{
			id: number;
			scope_id: string | null;
		}>
	)
		.map((row) => ({ id: row.id, scopeId: cleanText(row.scope_id) ?? DEFAULT_SYNC_SCOPE_ID }))
		.filter((row) => row.scopeId !== opScope);
	const unwritable = senderCannotWriteScope(db, sender, batch);
	const scopes = new Set(
		[...new Set(rows.map((row) => row.scopeId))].filter(
			(scopeId) =>
				!scopeRetiredBySender(db, op.entity_id, scopeId, sender.deviceId) && unwritable(scopeId),
		),
	);
	return {
		ids: rows.filter((row) => scopes.has(row.scopeId)).map((row) => row.id),
		scopes,
		proven,
	};
}

/**
 * The copies of a memory that an update in this Space from this sender would be left out for. Null
 * when the sender isn't paired as it was admitted.
 */
export function copiesSenderMayNotWrite(
	db: Database,
	{ key, scopeId }: { key: string; scopeId: string },
	validation: InboundScopeValidationOptions,
): ReadonlySet<number> | null {
	const deviceId = cleanText(validation.peerDeviceId);
	const binding = deviceId && admittedSenderKey(db, deviceId, validation.pinnedFingerprint);
	if (!deviceId || !binding) return null;
	const change = { entity_id: key, op_type: "upsert" as const, scope_id: scopeId };
	return new Set(copiesOutsideSenderSpaces(db, change, { deviceId, binding }, validation).ids);
}

/** Each batch's answers to which Spaces a sender may not write, keyed by its validation options. */
const unwritableScopeAnswers = new WeakMap<InboundScopeValidationOptions, Map<string, boolean>>();

/**
 * A predicate for the Spaces `sender` may not write here. One answer per sender and Space holds
 * for the whole batch, shared by its checks and its apply: each answer runs the full
 * authorization check, and a batch can hold thousands of ops with copies in the same Space.
 */
function senderCannotWriteScope(
	db: Database,
	sender: { deviceId: string; binding: PinnedKeyBinding },
	batch: InboundScopeValidationOptions,
): (scopeId: string) => boolean {
	const answers = unwritableScopeAnswers.get(batch) ?? new Map<string, boolean>();
	unwritableScopeAnswers.set(batch, answers);
	return (scopeId) => {
		const key = `${sender.deviceId}\u0000${scopeId}`;
		if (!answers.has(key))
			answers.set(key, inboundSenderScopeFailure(db, scopeId, sender) !== null);
		return answers.get(key) === true;
	};
}

type StoredCopy = {
	id: number;
	scope_id: string | null;
	active: number | null;
	deleted_at: string | null;
	rev: number | null;
	metadata_json: string | null;
};

/**
 * Copies an old-side move retired while another copy of the memory lives on. They record that
 * the memory left their scope, so later ops go to the live copy. When no copy lives on, a move's
 * new side still files the copy its own old side retired, if that was the memory's latest move,
 * and the earlier retired copies stay out of its way. A retired copy that is the only one stays
 * a target for every op, as before.
 */
function moveRetiredCopyIds(db: Database, op: ReplicationOp, kept: readonly number[]): number[] {
	const candidates = (
		db
			.prepare(
				"SELECT id, scope_id, active, deleted_at, rev, metadata_json FROM memory_items WHERE import_key = ?",
			)
			.all(op.entity_id) as StoredCopy[]
	).filter((row) => !kept.includes(row.id));
	const retired = candidates.filter((row) => retiredByOldSideMove(row, op.entity_id));
	if (retired.length < candidates.length) return retired.map((row) => row.id);
	const source = newSideSourceCopy(op, retired);
	if (source) return retired.filter((row) => row !== source).map((row) => row.id);
	// The move's own version can also arrive as an ordinary text in the Space it moved to.
	const arrived = op.op_type === "upsert" && retired.some((row) => row.rev === op.clock_rev);
	return arrived && movedIntoItsSpace(db, arrivingVersion(op)) ? retired.map(({ id }) => id) : [];
}

/**
 * The copies that a text by the memory's author leaves alone while a person can choose between
 * others: those in Spaces that the author can't write, and those that an earlier move retired.
 */
export function copiesLeftAloneByAuthor(
	db: Database,
	{ key, scopeId }: { key: string; scopeId: string },
	validation: InboundScopeValidationOptions,
): ReadonlySet<number> {
	const outside = copiesSenderMayNotWrite(db, { key, scopeId }, validation);
	const copies = db
		.prepare(
			"SELECT id, scope_id, active, deleted_at, rev, metadata_json FROM memory_items WHERE import_key = ?",
		)
		.all(key) as StoredCopy[];
	const leftAlone = copies.filter((row) => outside?.has(row.id) || retiredByOldSideMove(row, key));
	return new Set(leftAlone.map(({ id }) => id));
}

/**
 * The retired copy a new-side op files: the one its own old side retired, in the scope the move
 * leaves, named by the same operation and revision. Null when there is none, or when another
 * copy was retired at the same or a later revision, since the memory has moved on since.
 */
function newSideSourceCopy(op: ReplicationOp, retired: readonly StoredCopy[]): StoredCopy | null {
	const move = op.entity_type === "memory_item" ? projectReassignment(op) : null;
	if (move?.side !== "new") return null;
	const source = retired.find((row) => {
		const marker = fromJson(row.metadata_json).last_scope_reassignment as Record<string, unknown>;
		return (
			row.scope_id === move.old_scope_id &&
			marker.new_scope_id === move.new_scope_id &&
			marker.operation_id === move.operation_id &&
			marker.revision === move.revision
		);
	});
	if (!source) return null;
	const latest = retired.every((row) => row === source || (row.rev ?? 0) < (source.rev ?? 0));
	return latest ? source : null;
}

/**
 * What the old-side apply leaves on the copy it retires: inactive and deleted, at the move's
 * revision, with the move out of the copy's own scope as `last_scope_reassignment`.
 */
function retiredByOldSideMove(row: StoredCopy, importKey: string): boolean {
	if (row.active !== 0 || row.deleted_at === null || !row.scope_id) return false;
	const marker = fromJson(row.metadata_json).last_scope_reassignment;
	if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
	const move = marker as Record<string, unknown>;
	return (
		move.side === "old" &&
		move.memory_id === importKey &&
		move.old_scope_id === row.scope_id &&
		typeof move.new_scope_id === "string" &&
		move.new_scope_id !== row.scope_id &&
		move.revision === row.rev
	);
}

/**
 * The copy an old-side move retires: the only copy in the scope the move leaves, when it is
 * live, the op's author wrote it, and the sender may change it. The op names that scope, so a
 * copy of the same memory in another scope, such as the one a snapshot of the destination
 * filed, leaves its target clear. Null for any other op, and when that scope holds no copy,
 * more than one, only a deleted one, or one another device wrote. The local default scope keeps
 * the ordinary lookup, since its copies can lack a scope.
 */
function oldSideMoveCopyId(
	db: Database,
	op: ReplicationOp,
	kept: readonly number[],
): number | null {
	const move = op.entity_type === "memory_item" ? projectReassignment(op) : null;
	if (move?.side !== "old" || move.old_scope_id === DEFAULT_SYNC_SCOPE_ID) return null;
	const rows = (
		db
			.prepare(
				`SELECT id, active, deleted_at, origin_device_id FROM memory_items
				WHERE import_key = ? AND scope_id = ?`,
			)
			.all(op.entity_id, move.old_scope_id) as Array<{
			id: number;
			active: number | null;
			deleted_at: string | null;
			origin_device_id: string | null;
		}>
	).filter((row) => !kept.includes(row.id));
	const [only, ...others] = rows;
	if (!only || others.length > 0 || only.active !== 1 || only.deleted_at !== null) return null;
	return cleanText(only.origin_device_id) === cleanText(op.clock_device_id) ? only.id : null;
}

/** The copy an old-side move changes: the one it names by scope, or the usual lookup. */
function oldSideCopyPredicate(db: Database, op: ReplicationOp, target: InboundTarget) {
	const named = target.move ? null : oldSideMoveCopyId(db, op, target.kept);
	return named === null ? inboundCopyPredicate(op, target) : eq(schema.memoryItems.id, named);
}

/** A stored copy as an edit's target, or as the review copy kept beside it. */
interface EditedMemoryCopy extends StalePeerReceivedRow, CopyActivity {
	actor_id: string | null;
	metadata_json: string | null;
}

/**
 * The Space copy an author's edit changes when this device also keeps the memory's copy from
 * before Spaces in its legacy review. That review is a list on this device, so the author's edit
 * can only mean the copy in the Space it names. Without this, neither copy would get the edit,
 * and the pull that delivered it would never offer it again.
 *
 * Every condition has to hold: these are the memory's only two copies, the Space copy is live and
 * shared, cleanup would keep the review copy, and the paired sender wrote all three versions.
 * Null leaves the op to the usual rules. So does a delete, or a move into the Space.
 */
function editedSpaceCopyId(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
	reviewAccess: () => CleanupAuthorization,
): number | null {
	if (op.entity_type !== "memory_item" || op.op_type !== "upsert") return null;
	const scopeId = cleanText(op.scope_id);
	if (!scopeId || isLocalOnlyScope(db, scopeId)) return null;
	const copies = db
		.prepare(
			`SELECT ${STALE_PEER_ROW_COLUMNS}, active, deleted_at, actor_id, metadata_json
			FROM memory_items WHERE import_key = ?`,
		)
		.all(op.entity_id) as EditedMemoryCopy[];
	if (copies.length !== 2) return null;
	const inSpace = copies.find((copy) => cleanText(copy.scope_id) === scopeId);
	const inReview = copies.find(
		(copy) => cleanText(copy.scope_id) === LEGACY_SHARED_REVIEW_SCOPE_ID,
	);
	const payload = parsePayload(op.payload_json);
	if (!inSpace || !inReview || !payload || !editsLiveCopy(op, payload, inSpace)) return null;
	const author = provenInboundAuthor(db, op, options);
	if (!author || !agreeOnWriter(author, [payload, inSpace, inReview])) return null;
	if (!keepsStoredPerson(payload.actor_id, inSpace)) return null;
	const held = isLiveCopy(inReview) || copyRemovedHere(db, inReview.id);
	return held && isKeptForLegacyReview(inReview, reviewAccess()) ? inSpace.id : null;
}

/**
 * The copies that a deletion removes when several are stored: the only one in the deletion's Space.
 * Copies elsewhere stay, whatever they are, because the deletion doesn't name their Spaces.
 *
 * The memory's author, or a confirmed device of the same person, has to have written and sent it.
 * Two copies in the Space leave it to the usual rules, because someone who forgets one of two
 * copies sends the same deletion. Once the person picked the copy to use here, it removes all of
 * them that it is newer than. A private copy is left to the usual rules, and so is one that a move
 * retired, which has to keep showing that the memory left.
 */
function copiesInDeletedSpace(
	db: Database,
	op: ReplicationOp,
	options: CheckedApplyOptions,
): number[] {
	if (op.entity_type !== "memory_item" || op.op_type !== "delete") return [];
	const scopeId = cleanText(op.scope_id);
	if (!scopeId || isLocalOnlyScope(db, scopeId)) return [];
	if (!deletesInPlace(op, parsePayload(op.payload_json), scopeId)) return [];
	const inSpace = db
		.prepare(
			`SELECT id, scope_id, visibility, metadata_json, active, deleted_at, rev, updated_at
			FROM memory_items WHERE import_key = ? AND scope_id = ? ORDER BY id`,
		)
		.all(op.entity_id, scopeId) as DeletableCopy[];
	const present = inSpace.filter((copy) => !retiredByOldSideMove(copy, op.entity_id));
	if (inSpace.length > 1 && !isPickedAmong(db, op.entity_id, present)) return [];
	const copies = present.filter(storedSyncVisibilityAllowed);
	if (copies.length === 0) return [];
	const writer = provenWriter(op, options);
	if (!writer || !senderMayWriteNow(db, writer, scopeId, options)) return [];
	const older = copies.filter((copy) => acceptsReplicatedDelete(op, copy));
	// Without an older one, the first copy shows that the deletion came too late.
	return (older.length > 0 ? older : copies.slice(0, 1)).map(({ id }) => id);
}

type DeletableCopy = StoredCopy & { visibility: string | null; updated_at: string | null };

/** Whether the person made a choice, and at most one of these copies wasn't set aside. */
function isPickedAmong(db: Database, key: string, copies: ReadonlyArray<{ id: number }>): boolean {
	const setAside = setAsideCopyIds(db, key);
	return setAside.length > 0 && copies.filter(({ id }) => !setAside.includes(id)).length <= 1;
}

/**
 * The live copy that an author's edit changes once the person picked the copy to use here: that one,
 * when it is in the edit's Space, or else the only one there. Then it's a copy that was set aside,
 * and stays so.
 *
 * Every condition has to hold: the paired sender wrote the memory, this copy and the edit, and may
 * write to the Space now. The edit keeps the copy live, shared, and in its Space and Project. Null
 * leaves the op to the usual rules, where every copy counts. So does a move.
 */
function pickedCopyId(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
	kept: readonly number[],
): number | null {
	if (op.entity_type !== "memory_item" || op.op_type !== "upsert") return null;
	const scopeId = cleanText(op.scope_id);
	if (!scopeId || isLocalOnlyScope(db, scopeId)) return null;
	if (!isCopyPicked(db, op.entity_id, kept)) return null;
	const setAside = setAsideCopyIds(db, op.entity_id);
	const stored = db
		.prepare(
			`SELECT ${STALE_PEER_ROW_COLUMNS}, active, deleted_at, actor_id, metadata_json
			FROM memory_items WHERE import_key = ? AND scope_id = ?`,
		)
		.all(op.entity_id, scopeId) as EditedMemoryCopy[];
	const inSpace = stored.filter(({ id }) => !kept.includes(id));
	const [only, second] = inSpace;
	const copy = inSpace.find(({ id }) => !setAside.includes(id)) ?? (second ? undefined : only);
	const payload = parsePayload(op.payload_json);
	if (!copy || !payload || !editsInPlace(db, op, payload, copy)) return null;
	// A cleanup notice names one placement, and with two copies of it would remove neither.
	const placementId = namedPlacementId(payload);
	const holdsIt = ({ id }: EditedMemoryCopy) => storedPlacementId(db, id) === placementId;
	if (placementId && stored.some((other) => other !== copy && holdsIt(other))) return null;
	const author = provenInboundAuthor(db, op, options);
	if (!author || !agreeOnWriter(author, [payload, copy])) return null;
	return senderMayWriteNow(db, author, scopeId, options) ? copy.id : null;
}

/** The device that wrote and sent the op, if the author check proved whose memory it is. */
function provenWriter(op: ReplicationOp, options: CheckedApplyOptions): string | null {
	const evidence = options.authorCheck?.evidenceOf(op);
	// Provisional evidence names no creator.
	if (!evidence?.creatorDeviceId) return null;
	const sender = evidence.voucherDeviceId;
	return op.device_id === sender && op.clock_device_id === sender ? sender : null;
}

/**
 * The live copy an author's edit changes when the memory's only other copy here is in another
 * Space and was forgotten on this device. The edit names the live copy's Space, so it can't mean
 * the forgotten one. Without this, neither copy would get it.
 *
 * Every condition has to hold: these are the memory's only two copies, both shared and written by
 * the paired sender, who may write to the Space now. A deletion recorded here names the other copy.
 * One hidden in any other way, such as by a received deletion, doesn't count. The edit keeps the
 * live copy live, shared, and in its Space and Project. Null leaves the op to the usual rules.
 */
function liveCopyBesideForgottenId(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
	localDeviceId: string,
): number | null {
	if (op.entity_type !== "memory_item" || op.op_type !== "upsert") return null;
	const scopeId = cleanText(op.scope_id);
	if (!scopeId || isLocalOnlyScope(db, scopeId)) return null;
	const pair = liveAndOtherCopy(db, op.entity_id, scopeId);
	if (!pair) return null;
	const { live, other } = pair;
	const payload = parsePayload(op.payload_json);
	if (!payload || !editsInPlace(db, op, payload, live)) return null;
	const author = provenInboundAuthor(db, op, options);
	if (!author || !agreeOnWriter(author, [payload, live, other])) return null;
	if (!wasForgottenHere(db, other, live.id, localDeviceId)) return null;
	return senderMayWriteNow(db, author, scopeId, options) ? live.id : null;
}

/** A memory's only two copies, both shared: a live one in this Space, and one in another. */
function liveAndOtherCopy(
	db: Database,
	importKey: string,
	scopeId: string,
): { live: ForgottenMemoryCopy; other: ForgottenMemoryCopy } | null {
	const copies = db
		.prepare(
			`SELECT ${STALE_PEER_ROW_COLUMNS}, active, deleted_at, actor_id, metadata_json, rev, updated_at
			FROM memory_items WHERE import_key = ?`,
		)
		.all(importKey) as ForgottenMemoryCopy[];
	const live = copies.find((copy) => copy.scope_id === scopeId);
	const other = copies.find((copy) => copy !== live);
	if (copies.length !== 2 || !live || !other) return null;
	if (!cleanText(other.scope_id) || other.scope_id === scopeId) return null;
	if (!isLiveCopy(live) || ![live, other].every(storedSyncVisibilityAllowed)) return null;
	return { live, other };
}

type ForgottenMemoryCopy = EditedMemoryCopy & Parameters<typeof isDeletedCopy>[1];

/** Whether an update edits this live, shared copy where it is: same placement, workspace and Project. */
function editsInPlace(
	db: Database,
	op: ReplicationOp,
	payload: Record<string, unknown>,
	copy: EditedMemoryCopy,
): boolean {
	if (!editsLiveCopy(op, payload, copy) || !keepsStoredPerson(payload.actor_id, copy)) return false;
	const sameWorkspace = (["workspace_id", "workspace_kind"] as const).every(
		(field) => payload[field] == null || payload[field] === copy[field],
	);
	const placementId = storedPlacementId(db, copy.id);
	if (!sameWorkspace || (placementId && namedPlacementId(payload) !== placementId)) return false;
	return payload.project == null || payload.project === storedMemoryProject(db, copy.id);
}

function deletesInPlace(
	op: ReplicationOp,
	payload: Record<string, unknown> | null,
	scopeId: string,
): boolean {
	if (op.op_type !== "delete" || NOT_A_DELETION.test(op.op_id)) return false;
	if (op.payload_json != null && !payload) return false;
	return !payloadContradictsInboundScope(scopeId, payload);
}

/** Whether this device forgot this exact copy, and nothing stored here says otherwise. */
function wasForgottenHere(
	db: Database,
	copy: ForgottenMemoryCopy,
	liveCopyId: number,
	localDeviceId: string,
): boolean {
	if (copyRemovedHere(db, copy.id) || !copyForgottenHere(db, copy, localDeviceId)) return false;
	try {
		return isDeletedCopy(db, copy, localDeviceId, [copy.id, liveCopyId]);
	} catch (error) {
		if (error instanceof ForgetMemoryMovedError || error instanceof ForgetHistoryUncertainError)
			return false;
		throw error;
	}
}

/** Asked here too, because a push is checked before the apply and names no batch validation. */
function senderMayWriteNow(
	db: Database,
	deviceId: string,
	scopeId: string,
	options: ApplyReplicationOpsOptions,
): boolean {
	const validation = options.inboundScopeValidation;
	const binding = admittedSenderKey(db, deviceId, validation?.pinnedFingerprint);
	if (!binding) return false;
	const sender = { deviceId, binding };
	if (validation) return !senderCannotWriteScope(db, sender, validation)(scopeId);
	return inboundSenderScopeFailure(db, scopeId, sender) === null;
}

function isLiveCopy({ active, deleted_at }: CopyActivity): boolean {
	return active === 1 && deleted_at === null;
}

/** Whether an update changes this live, shared copy where it is, and keeps it live and shared. */
function editsLiveCopy(
	op: ReplicationOp,
	payload: Record<string, unknown>,
	copy: EditedMemoryCopy,
): boolean {
	if (!isLiveCopy(copy) || !storedSyncVisibilityAllowed(copy)) return false;
	// Read as the apply stores it: "0" is a zero, and an update that names none keeps the copy's.
	const active = asNumberOrNull(payload.active) ?? copy.active;
	if (active !== 1 || payload.deleted_at != null || !syncVisibilityAllowed(payload)) return false;
	if (payloadContradictsInboundScope(cleanText(copy.scope_id) ?? "", payload)) return false;
	return !recordsNewMove(op, metadataRecord(payload), fromJson(copy.metadata_json));
}

/**
 * Whether an update brings the memory into its Space instead of editing it there. A refile
 * arrives as a plain update too, so only its metadata tells: it records a move that the stored
 * copy doesn't, or one made at the update's own clock. A move that both already record is history.
 */
function recordsNewMove(
	op: ReplicationOp,
	incoming: Record<string, unknown>,
	stored: Record<string, unknown>,
): boolean {
	return MOVE_RECORDS.some((key) => {
		const move = (incoming[key] ?? {}) as Record<string, unknown>;
		if (!isDeepStrictEqual(move, stored[key] ?? {})) return true;
		const movedAt = move.updated_at ?? move.reassigned_at;
		return movedAt === op.clock_updated_at || move.revision === op.clock_rev;
	});
}

/**
 * The op's sender, when it is paired with the key this device pinned and everything that names
 * the memory's author names it: both device IDs of the op, the memory's key, and the verified
 * creator. Null otherwise, and for a key from before keys named their author.
 */
function provenInboundAuthor(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
): string | null {
	const sender = inboundSender(options);
	const pinned = options.inboundScopeValidation?.pinnedFingerprint;
	if (!sender || !admittedSenderKey(db, sender, pinned)) return null;
	const authors = [
		op.device_id,
		op.clock_device_id,
		memorySourceNamespace(op.entity_id),
		verifiedMemoryCreator(db, op.entity_id),
	];
	return authors.every((author) => author === sender) ? sender : null;
}

/**
 * Whether every version names the author's device as its origin, and none names another person
 * than the rest. A version can name no person: an update then keeps the stored one.
 */
function agreeOnWriter(
	author: string,
	versions: ReadonlyArray<{ origin_device_id?: unknown; actor_id?: unknown }>,
): boolean {
	const people = new Set(versions.map((version) => cleanText(version.actor_id)));
	people.delete(null);
	return people.size <= 1 && versions.every((version) => version.origin_device_id === author);
}

/**
 * Whether an update leaves the stored copy's person as it is. The apply writes any ID an update
 * names as text, so a blank, padded or numeric one would replace that person. An update that names
 * nobody keeps the copy's person, and a copy that names nobody can take a valid ID.
 */
function keepsStoredPerson(named: unknown, copy: EditedMemoryCopy): boolean {
	if (named == null) return true;
	if (named !== cleanText(named)) return false;
	return cleanText(copy.actor_id) === null || copy.actor_id === named;
}

/** One batch's answer to who may read the legacy review, keyed by the batch's own query handle. */
const reviewAccessByBatch = new WeakMap<object, CleanupAuthorization>();

/** This device's access to the legacy review. Asked once per batch, because it can be slow. */
function batchReviewAccess(db: Database, batch: object, deviceId: string): CleanupAuthorization {
	const known = reviewAccessByBatch.get(batch);
	if (known) return known;
	const access = cleanupAuthorization(db, { deviceId, scopeId: LEGACY_SHARED_REVIEW_SCOPE_ID });
	reviewAccessByBatch.set(batch, access);
	return access;
}

/** The peer an inbound op comes from, or null for a local apply. */
function inboundSender(options: ApplyReplicationOpsOptions): string | null {
	return cleanText(options.inboundScopeValidation?.peerDeviceId ?? options.activityPeerDeviceId);
}

const opWasRecorded = (db: Database, op: ReplicationOp): boolean => loggedOpId(db, op).logged;

function reasonToLeaveOut(
	db: Database,
	op: ReplicationOp,
	localDeviceId: string,
	options: CheckedApplyOptions,
	target: InboundTarget,
): UnappliedReason | null {
	const { move, kept } = target;
	if (opCreatesContent(op) && !readVersionClock(op)) return "unreadable";
	const unclear = !move && opTargetsAmbiguousCopies(db, op, target);
	const version = !move && op.op_type === "upsert" ? arrivingVersion(op) : null;
	if (!unclear && !(version && maybeDeletedBesideOlder(db, version, kept))) return null;
	// No choice between the copies would store a text that a recorded deletion stops.
	if (version && deletionRecorded(db, version)) return null;
	return unclearCopyReason(db, op, options, { reason: "two_copies", localDeviceId });
}

function skipOwnRetiredOrAppliedOp(
	db: Database,
	op: ReplicationOp,
	localDeviceId: string,
	options: CheckedApplyOptions,
	target: InboundTarget,
): boolean {
	const { move, editedCopyId } = target;
	if (skipOwnOrRetiredMemoryOp(db, op, localDeviceId)) return true;
	// Not recorded as applied, so a re-pull after the withdrawal ends applies it.
	if (opInWithdrawnScope(db, op)) return true;
	if (move?.action === "none" && move.copyId === null && !move.discardCopyIds?.length) {
		if (move.withoutText) noteUnapplied(db, op, options, "without_text");
		else if (move.unclear)
			noteUnapplied(
				db,
				op,
				options,
				unclearCopyReason(db, op, options, { reason: move.unclear, localDeviceId }),
			);
		else endSkippedEntry(db, op, options);
		return true;
	}
	// Not recorded either: a version that nothing orders, or whose copy is unclear until repaired.
	const reason = reasonToLeaveOut(db, op, localDeviceId, options, target);
	if (reason) {
		noteUnapplied(db, op, options, reason);
		return true;
	}
	// The move planner already compared author evidence across the authorized
	// pair. The ordinary single-scope check is keyed to the op's writer.
	if (!move && opCreatesContent(op) && decidedAgainstOp(db, op, target)) return true;
	const applied = opWasRecorded(db, op);
	// Inside the op's savepoint, so a delete that then fails to apply records nothing.
	if (!applied && op.op_type === "delete")
		recordAuthorizedTombstone(db, op, { options, move, editedCopyId, localDeviceId });
	return applied;
}

/**
 * Why a change without a clear copy is listed. It says whether picking a copy would end the wait.
 *
 * The sender sees from the read position whether its text waits. So that is decided without the
 * copies in Spaces that this device lost, and doesn't show that there are any. Such a copy still
 * counts for the text itself, which then isn't applied after the choice either.
 */
function unclearCopyReason(
	db: Database,
	op: ReplicationOp,
	options: CheckedApplyOptions,
	{ reason, localDeviceId }: { reason: UnclearReason; localDeviceId: string },
): UnappliedReason {
	const lost = op.op_type === "upsert" ? lostCopyIds(db, op.entity_id, localDeviceId) : [];
	if (lost.length > 0) {
		const decide = () => reasonWithoutTarget(db, op, options, localDeviceId);
		const alone = decideWithoutCopies(db, lost, decide);
		return alone && unappliedOutcome(alone) === "waits" ? alone : "copies_not_settled";
	}
	const devices = [inboundSender(options), op.device_id, op.clock_device_id];
	const untouched = untouchedCopyIds(db, op, options, localDeviceId);
	return reasonForUnclearCopy(db, reason, op, { devices, localDeviceId, untouched });
}

type UnclearReason = Parameters<typeof reasonForUnclearCopy>[1];

/** The reason to leave out a text as the copies are stored now, or null when one is clearly meant. */
function reasonWithoutTarget(
	db: Database,
	op: ReplicationOp,
	options: CheckedApplyOptions,
	localDeviceId: string,
): UnappliedReason | null {
	const plan = inboundApplyMovePlan(db, op, options);
	if (!plan) {
		const target = targetWithoutMove(db, options, op, options, localDeviceId);
		return reasonToLeaveOut(db, op, localDeviceId, options, target);
	}
	if (!plan.unclear || plan.withoutText) return null;
	return unclearCopyReason(db, op, options, { reason: plan.unclear, localDeviceId });
}

/** What a text does here: it goes to one stored copy or a new one, or it changes nothing. */
export type TextPlacement =
	| { kind: "refused" | "decided" | "add" }
	| { kind: "left_out"; reason: UnappliedReason }
	| { kind: "update"; copyId: number; replacedIds: readonly number[] };

/** Finds the copy that a snapshot's text is for, with the rules that a change follows. */
export function placeArrivingText(
	db: Database,
	op: ReplicationOp,
	source: ApplyReplicationOpsOptions,
	localDeviceId: string,
): TextPlacement {
	const options = { ...source, skipsLeftBehind: true };
	const refusal = unprovenStaleCopyRefusal(db, op, options);
	if (refusal) {
		recordInboundScopeRejections(db, [refusal]);
		return { kind: "refused" };
	}
	const target = targetWithoutMove(db, options, op, options, localDeviceId);
	const reason = reasonToLeaveOut(db, op, localDeviceId, options, target);
	if (reason) return { kind: "left_out", reason };
	if (decidedAgainstOp(db, op, target)) return { kind: "decided" };
	const [found] = copyIdsExcept(db, op.entity_id, target.kept);
	const copyId = target.editedCopyId ?? found;
	if (copyId === undefined) return { kind: "add" };
	return { kind: "update", copyId, replacedIds: target.replacedIds };
}

/**
 * The copy that a deletion in a snapshot is for, when its Space holds no shared text of the memory.
 * What a change leaves alone stays here too. A copy in another Space is removed only when
 * `namesDeletion` is set and the sender may write there.
 */
export function placeArrivingDeletion(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
	{
		localDeviceId,
		namesDeletion,
		shared,
	}: { localDeviceId: string; namesDeletion: boolean; shared: readonly number[] },
): DeletedCopy {
	const sender = inboundSender(options);
	const mayDeleteIn = (scopeId: string | null) =>
		namesDeletion &&
		scopeId !== null &&
		sender !== null &&
		!isLocalOnlyScope(db, scopeId) &&
		senderMayWriteNow(db, sender, scopeId, options);
	const kept = untouchedCopyIds(db, op, options, localDeviceId);
	return copyForDeletion(db, arrivingVersion(op), { kept, shared, mayDeleteIn });
}

/** Whether a recorded deletion or the user's own change to the memory goes against the op's text. */
function decidedAgainstOp(
	db: Database,
	op: ReplicationOp,
	{ editedCopyId, kept }: InboundTarget,
): boolean {
	if (op.op_type !== "upsert") return newerTombstoneSuppresses(db, op);
	const hasCopy = editedCopyId !== null || copyIdsExcept(db, op.entity_id, kept).size > 0;
	return decidedAgainst(db, arrivingVersion(op), { hasCopy });
}

/**
 * A change's content. When it can't be read, the change can never be applied. Then it is listed, and
 * recorded as well, so that it is read only once and the position moves on past it.
 */
function readablePayload(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
	errors: string[],
): MemoryPayload | null {
	const payload = parseMemoryPayload(op, errors);
	if (payload) return payload;
	noteUnapplied(db, op, options, "unreadable");
	insertReplicationOpRow(drizzle(db), op);
	return null;
}

function noteUnapplied(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
	reason: UnappliedReason,
	unnamedStream = "",
): void {
	const source = {
		peerDeviceId: inboundSender(options),
		admittedPairing: options.admittedPairing,
		stream: options.unappliedStream ?? options.legacySourceInbound?.scopeId ?? unnamedStream,
		path: options.activitySource === "inbound" ? ("push" as const) : ("pull" as const),
	};
	noteUnappliedOp(db, source, op, reason);
	options.onUnapplied?.(reason, op);
}

function projectMoveOpPlan(
	db: Database,
	op: ReplicationOp,
	senderId: string | null,
	receipt?: LegacySourceReceiptPair,
): MoveArrivalPlan | null {
	const scopeId = cleanText(op.scope_id);
	if (
		op.entity_type !== "memory_item" ||
		!scopeId ||
		!MEMORY_WRITE_OP_TYPES.has(op.op_type) ||
		op.op_type === ACCESS_CLEANUP_OP_TYPE
	)
		return null;
	const plan =
		op.op_type === "delete"
			? decideProjectMoveDelete(db, {
					key: op.entity_id,
					scopeId,
					clock: [op.clock_rev, op.clock_updated_at, op.clock_device_id],
					sender: moveDeleteSender(db, op, senderId),
					opId: op.op_id,
				})
			: planProjectContentOp(db, op, scopeId, receipt);
	return plan?.action === "ordinary" ? null : plan;
}

function planProjectContentOp(
	db: Database,
	op: ReplicationOp,
	scopeId: string,
	receipt?: LegacySourceReceiptPair,
): MoveArrivalPlan | null {
	const reassignment = projectReassignment(op);
	if (op.op_type === REASSIGN_SCOPE_OP_TYPE && !reassignment) return null;
	const arrival = contentMoveArrival(op, scopeId, reassignment);
	return decideProjectMoveArrival(db, arrival, receipt ? [receipt] : undefined);
}

/** What the move planner reads from the op itself. It throws when a field can't be read. */
function contentMoveArrival(
	op: ReplicationOp,
	scopeId: string,
	reassignment: ReassignScopePayload | null,
): MoveArrival {
	const payload = parsePayload(op.payload_json);
	const retracts = reassignment?.side === "old";
	return {
		key: op.entity_id,
		scopeId,
		origin: retracts ? cleanText(op.device_id) : claimedOrigin(payload),
		shared: syncVisibilityAllowed(payload),
		clock: [op.clock_rev, op.clock_updated_at, op.clock_device_id],
		state: retracts ? "retracted" : opPayloadState(payload),
		kind: reassignment ? "reassignment" : "upsert",
		reassignmentSource: reassignment?.old_scope_id,
		reassignmentBoundary: reassignment?.new_scope_id,
		lacksText: lacksText(payload),
	};
}

/** The origin that an arriving memory's payload names, or null. */
export const claimedMemoryOrigin = (payloadJson: unknown): string | null =>
	typeof payloadJson === "string" ? claimedOrigin(parsePayload(payloadJson)) : null;

const claimedOrigin = (payload: Record<string, unknown> | null): string | null =>
	typeof payload?.origin_device_id === "string" ? payload.origin_device_id : null;

function projectReassignment(op: ReplicationOp): ReassignScopePayload | null {
	if (op.op_type !== REASSIGN_SCOPE_OP_TYPE) return null;
	try {
		return parseReassignScopePayload(op);
	} catch {
		// The ordinary apply path reports invalid wire fields.
		return null;
	}
}

function opPayloadState(payload: Record<string, unknown> | null) {
	return !payload || payload.active === 0 || payload.deleted_at != null ? "inactive" : "live";
}

function moveDeleteSender(db: Database, op: ReplicationOp, deviceId: string | null) {
	if (
		!deviceId ||
		cleanText(op.device_id) !== deviceId ||
		cleanText(op.clock_device_id) !== deviceId
	)
		return null;
	const binding = admittedSenderKey(db, deviceId, undefined);
	return binding ? { deviceId, binding } : null;
}

function inboundMoveSender(options: ApplyReplicationOpsOptions): string | null {
	return cleanText(options.inboundScopeValidation?.peerDeviceId ?? options.activityPeerDeviceId);
}

function inboundMemoryMetadata(
	db: Database,
	op: ReplicationOp,
	payload: MemoryPayload,
	move: MoveArrivalPlan | null,
	replaced?: { metadata_json: string | null },
): Record<string, unknown> {
	const metadata = foreignRevisionMetadata(db, op, payload.metadata_json, replaced);
	delete metadata.project_move_delete_clock;
	delete metadata.project_move_retraction_clock;
	return move ? stampMoveMetadata(metadata, cleanText(op.scope_id), move.scopeId) : metadata;
}

/** The stored copy an inbound op changes. */
function inboundCopyPredicate(op: ReplicationOp, { move, kept, editedCopyId }: InboundTarget) {
	if (move) return move.copyId === null ? sql`0 = 1` : eq(schema.memoryItems.id, move.copyId);
	if (editedCopyId !== null) return eq(schema.memoryItems.id, editedCopyId);
	const byKey = eq(schema.memoryItems.import_key, op.entity_id);
	return kept.length ? and(byKey, notInArray(schema.memoryItems.id, [...kept])) : byKey;
}

/** An arrival goes to the Space it names, or where a boundary move's plan files it. */
function inboundWriteScope(move: MoveArrivalPlan | null, op: ReplicationOp): string | null {
	return move ? move.scopeId : cleanText(op.scope_id);
}

function storedMemoryProject(db: Database, memoryId: number): unknown {
	return db
		.prepare(
			`SELECT COALESCE(m.project, s.project) FROM memory_items m
			LEFT JOIN sessions s ON s.id = m.session_id WHERE m.id = ?`,
		)
		.pluck()
		.get(memoryId);
}

/**
 * An older sender can omit the Project name. The stored copy then keeps naming it. Only a copy
 * the sender may change counts, so a protected local copy's Project never shapes the outcome.
 * An edit whose copy is already known takes that copy's Project.
 */
function storedArrivalProject(
	db: Database,
	op: ReplicationOp,
	{ kept, editedCopyId }: InboundTarget,
): unknown {
	if (editedCopyId !== null) return storedMemoryProject(db, editedCopyId);
	const stored = (
		db
			.prepare("SELECT id FROM memory_items WHERE import_key = ? ORDER BY id")
			.pluck()
			.all(op.entity_id) as number[]
	).find((id) => !kept.includes(id));
	return stored === undefined ? null : storedMemoryProject(db, stored);
}

/** One batch's Project records, keyed by the batch's own query handle. */
const arrivalRulesByBatch = new WeakMap<object, ProjectSpaceRules | null>();

/**
 * With a coordinator, this device refuses a memory arriving in a Space that its own record for the
 * Project doesn't name, or with no record (ADR 0009 Decision 5). The sender confirmed its records
 * this pass, so the first refusal fails the op, holding the cursor, until this device's records
 * are confirmed after it. Then the op is skipped unrecorded and the cursor moves past it.
 * Unconfirmed records fail the op too.
 */
function projectSpaceArrivalRefused(
	db: Database,
	batch: object,
	op: ReplicationOp,
	target: InboundTarget,
): boolean {
	if (!opCreatesContent(op)) return false;
	let loaded = arrivalRulesByBatch.get(batch);
	if (loaded === undefined) {
		loaded = loadProjectSpaceRules(db);
		arrivalRulesByBatch.set(batch, loaded);
	}
	const rules = loaded;
	if (!rules) return false;
	const decision = decideReceive(rules, {
		content: true,
		scopeId: target.move?.scopeId ?? cleanText(op.scope_id),
		project: parsePayload(op.payload_json)?.project,
		storedProject: () => storedArrivalProject(db, op, target),
		recordsReadSinceArrival: () => arrivalRefusalSettled(db, rules, op.op_id),
	});
	if (decision === "records_unconfirmed") {
		// A failed refresh left them unconfirmed, so the sender's retry asks for another.
		requestProjectSpaceRefresh(db);
		throw new Error(PROJECT_SPACE_UNCONFIRMED_ERROR);
	}
	if (decision === "records_outdated") throw new Error(PROJECT_SPACE_RECHECK_ERROR);
	return decision === "refuse";
}

function moveAppliesIncoming(move: MoveArrivalPlan | null): boolean {
	return move?.action === "apply" || move?.action === "both";
}

/** The record check runs first, so a retained move plan can't move a copy or acknowledge the op. */
function refuseOrKeepInboundMove(
	db: Database,
	d: ReturnType<typeof drizzle>,
	op: ReplicationOp,
	target: InboundTarget,
	{
		options,
		queueVectorDelete,
	}: { options: CheckedApplyOptions; queueVectorDelete: (memoryId: number) => void },
): boolean {
	if (projectSpaceArrivalRefused(db, d, op, target)) return true;
	if (!keepInboundMove(db, d, op, target.move, queueVectorDelete)) return false;
	endSkippedEntry(db, op, options);
	return true;
}

/** The copies that a move removes, without those that this device keeps to itself. */
export function moveDiscards(
	db: Database,
	key: string,
	move: MoveArrivalPlan | null,
	sender: { deviceId: string; localDeviceId: string } | null,
): number[] {
	const ids = move?.discardCopyIds ?? [];
	if (ids.length === 0 || !sender) return ids;
	const kept = protectedLocalCopyIds(db, key, sender);
	return ids.filter((id) => !kept.includes(id));
}

function keepInboundMove(
	db: Database,
	d: ReturnType<typeof drizzle>,
	op: ReplicationOp,
	move: MoveArrivalPlan | null,
	queueVectorDelete: (memoryId: number) => void,
) {
	for (const id of move?.discardCopyIds ?? []) {
		deleteMoveCopy(db, id);
		queueVectorDelete(id);
	}
	if (move?.action !== "move" && move?.action !== "none") return false;
	keepMoveCopy(db, move);
	insertReplicationOpRow(d, op);
	return true;
}

/**
 * Whether an incremental op can create a memory's row, which is what a tombstone
 * stops: an upsert, or the new side of a scope move.
 */
function opCreatesContent(op: ReplicationOp): boolean {
	if (op.entity_type !== "memory_item") return false;
	if (op.op_type === "upsert") return true;
	return op.op_type === REASSIGN_SCOPE_OP_TYPE && parsePayload(op.payload_json)?.side === "new";
}

/** What a tombstone is matched and ordered by: key, scope, author and clock. */
interface TombstoneMatch {
	entity_id: string;
	scope_id?: string | null;
	clock_rev: number;
	clock_updated_at: string;
	clock_device_id: string;
}

/**
 * Whether an authorized delete this device recorded for the same import key and
 * scope, from the same author, is at least as new as this upsert
 * (memory-tombstones.ts). Clocks compare as they do against a stored row: only a
 * newer version applies. Incremental apply asks this before an upsert or a move's
 * new side. Snapshot items go by snapshot-recorded-deletion.ts, because their
 * authorship is what the serving peer says it is.
 */
export function newerTombstoneSuppresses(db: Database, upsert: TombstoneMatch): boolean {
	const scopeId = cleanText(upsert.scope_id);
	const author = cleanText(upsert.clock_device_id);
	if (!scopeId || !author) return false;
	const tombstone = retainedMemoryTombstoneClock(db, upsert.entity_id, scopeId, author);
	if (!tombstone) return false;
	const live = clockTuple(upsert.clock_rev, upsert.clock_updated_at, upsert.clock_device_id);
	const deleted = clockTuple(...tombstone);
	return !isNewerClock(live, deleted);
}

interface CopyActivity {
	active: number | null;
	deleted_at: string | null;
}

/**
 * Whether the author left the held copy active, for a write of theirs that is about to replace
 * that. A removal from this device only isn't the author's deletion. Kept through the write, it
 * would go out as one, with the time this person removed the copy. So its record ends here, and
 * from this write on the copy is like any other.
 */
export function takeActivityLeftByAuthor(
	db: Database,
	held: CopyActivity & { id: number },
): CopyActivity {
	const inactive = held.active === 0 || held.deleted_at !== null;
	if (!inactive || !copyRemovedHere(db, held.id)) return held;
	endCopyRemovedHere(db, held.id);
	return { active: 1, deleted_at: null };
}

function nextReplicatedActivity(
	payload: MemoryPayload,
	{ active, deleted_at }: CopyActivity,
	move: MoveArrivalPlan | null,
) {
	if (move?.restoreLive) return { nextActive: 1, nextDeletedAt: null };
	return {
		nextActive: payload.active != null ? Number(payload.active) : Number(active ?? 1),
		nextDeletedAt: payload.has_deleted_at ? payload.deleted_at : deleted_at,
	};
}

function moveNamesCopySpace(
	{ old_scope_id, new_scope_id }: ReassignScopePayload,
	held: { scope_id: string | null },
): boolean {
	const scopeId = cleanText(held.scope_id) ?? DEFAULT_SYNC_SCOPE_ID;
	return scopeId === old_scope_id || scopeId === new_scope_id;
}

/**
 * Whether a move is left out and listed, because the stored copy is in a Space it doesn't name and
 * doesn't show where the memory is now. Nothing is stored in the new Space and the copy stays as it
 * is. An error would hold the read position, and with it everything the peer sends later.
 *
 * - The move is newer. This device wasn't sent, or hasn't read, the move that took the memory out
 *   of the copy's Space. The copy may still be live, or an earlier move left it as a removed one. A
 *   copy that was deleted or forgotten can look the same and must stay gone.
 * - The move is older than a version that another device wrote. When the move's own writer wrote
 *   that version, they moved the memory back, and the move is only out of date.
 */
function listsUnplacedMove(op: ReplicationOp, held: HeldVersion): boolean {
	return (
		isNewerThanHeld(op, held) ||
		clockDeviceIdFromMetadataJson(held.metadata_json) !== op.clock_device_id
	);
}

/** Settles an upsert that doesn't change the stored copy, and says how to count it. */
function refuseReplicatedUpsert(
	db: Database,
	op: ReplicationOp,
	held: HeldVersion,
	{
		reassignment,
		move,
		options,
	}: {
		reassignment: ReassignScopePayload | null;
		move: MoveArrivalPlan | null;
		options: CheckedApplyOptions;
	},
): "skipped" | "conflicts" | null {
	const unplaced = reassignment !== null && !moveNamesCopySpace(reassignment, held);
	if (unplaced && listsUnplacedMove(op, held)) {
		// Not recorded as applied, like every change on that list.
		noteUnapplied(db, op, options, "unclear_move");
		return "skipped";
	}
	// A stale move is only a conflict, wherever the copy is now.
	if (!unplaced && acceptsReplicatedUpsert(op, held, reassignment, move)) return null;
	// Still record the op so we don't re-process it
	insertReplicationOpRow(drizzle(db), op);
	endSkippedEntry(db, op, options);
	return "conflicts";
}

interface HeldVersion {
	scope_id: string | null;
	rev: number | null;
	updated_at: string | null;
	metadata_json: string | null;
}

const heldClock = (held: HeldVersion) =>
	clockTuple(
		held.rev ?? 0,
		held.updated_at ?? "",
		clockDeviceIdFromMetadataJson(held.metadata_json),
	);

const opClock = (op: ReplicationOp) =>
	clockTuple(op.clock_rev, op.clock_updated_at, op.clock_device_id);

function isNewerThanHeld(op: ReplicationOp, held: HeldVersion): boolean {
	return isNewerClock(opClock(op), heldClock(held));
}

/** For a move, the held copy is in a Space it names (`moveNamesCopySpace`). */
function acceptsReplicatedUpsert(
	op: ReplicationOp,
	held: HeldVersion,
	reassignment: ReassignScopePayload | null,
	move: MoveArrivalPlan | null,
): boolean {
	if (moveAppliesIncoming(move) || isNewerThanHeld(op, held)) return true;
	const stored = heldClock(held);
	return (
		reassignment?.side === "new" &&
		(cleanText(held.scope_id) ?? DEFAULT_SYNC_SCOPE_ID) === reassignment.old_scope_id &&
		opClock(op).every((field, index) => field === stored[index])
	);
}

/** Clock-compare: only delete if the incoming op is newer. */
function acceptsReplicatedDelete(
	op: ReplicationOp,
	held: { rev: number | null; updated_at: string | null; metadata_json: string | null },
): boolean {
	const stored = clockTuple(
		// Match the upsert path's `rev ?? 0` so Lamport tie-breaks are
		// symmetric when an existing row has a NULL rev.
		held.rev ?? 0,
		held.updated_at ?? "",
		clockDeviceIdFromMetadataJson(held.metadata_json),
	);
	return isNewerClock(clockTuple(op.clock_rev, op.clock_updated_at, op.clock_device_id), stored);
}

function inboundDeleteMetadata(
	db: Database,
	op: ReplicationOp,
	metadataJson: string | null,
	move: MoveArrivalPlan | null,
) {
	const metadata = foreignRevisionMetadata(db, op, metadataJson);
	if (moveAppliesIncoming(move)) {
		const evidence = projectMoveDeletionEvidence(db, {
			source: "incremental",
			opId: op.op_id,
			clock: [op.clock_rev, op.clock_updated_at, op.clock_device_id],
		});
		if (evidence.kind === "deleted") markProjectMoveDeletion(metadata, evidence.clock);
	}
	return metadata;
}

/**
 * Records an accepted incremental delete as a tombstone when its sender is the
 * origin it claims. Ops are an author stream, never forwarded, so the
 * authenticated sender of a batch is the author of each op it carries. The delete
 * must name a scope, and when this device stores the memory, its author must have
 * created that copy (verifiedMemoryCreator, or the stored origin for older rows):
 * that tombstone is verified. One for a memory never stored here is not, and
 * counts toward its sender's cap. A delete older than the stored row is recorded
 * too: its author deleted the memory at that clock, so no upsert of theirs at or
 * before it is current.
 */
/**
 * The first stored copy of a memory that a sender may change. With only protected local copies,
 * the sender's copy is absent here, so its delete is still remembered.
 */
function firstChangeableCopy(
	db: Database,
	importKey: string,
	sender: { deviceId: string; localDeviceId: string },
): { origin_device_id: string | null } | undefined {
	const kept = protectedLocalCopyIds(db, importKey, sender);
	const rows = db
		.prepare("SELECT id, origin_device_id FROM memory_items WHERE import_key = ? ORDER BY id")
		.all(importKey) as Array<{ id: number; origin_device_id: string | null }>;
	return rows.find((row) => !kept.includes(row.id));
}

function recordAuthorizedTombstone(
	db: Database,
	op: ReplicationOp,
	{
		options,
		move,
		editedCopyId,
		localDeviceId,
	}: {
		options: ApplyReplicationOpsOptions;
		move: MoveArrivalPlan | null;
		editedCopyId: number | null;
		localDeviceId: string;
	},
): void {
	if (op.entity_type !== "memory_item") return;
	const author = cleanText(op.clock_device_id);
	const scopeId = cleanText(op.scope_id);
	if (!author || !scopeId || cleanText(op.device_id) !== author) return;
	const sender = cleanText(
		options.inboundScopeValidation?.peerDeviceId ?? options.activityPeerDeviceId,
	);
	if (sender !== author) return;
	const known = move ? move.copyId : editedCopyId;
	const stored =
		move || known !== null
			? (db.prepare("SELECT origin_device_id FROM memory_items WHERE id = ?").get(known) as
					| { origin_device_id: string | null }
					| undefined)
			: firstChangeableCopy(db, op.entity_id, { deviceId: author, localDeviceId });
	const creator =
		stored && (verifiedMemoryCreator(db, op.entity_id) ?? cleanText(stored.origin_device_id));
	if (stored && creator !== author) return;
	const evidence = projectMoveDeletionEvidence(db, {
		source: "incremental",
		opId: op.op_id,
		clock: [op.clock_rev, op.clock_updated_at, op.clock_device_id],
	});
	if (evidence.kind === "deleted")
		retainPersonMoveDelete(db, {
			key: op.entity_id,
			scopeId,
			author,
			clock: evidence.clock,
			verified: Boolean(stored),
		});
	else if (!move) writeTombstone(db, { ...op, scope_id: scopeId }, author, Boolean(stored));
}

/**
 * Records that this device forgot a memory it created (memoryWrittenHere), so an
 * older incremental upsert naming this device as author cannot bring it back once
 * the row is gone. A forget of another device's memory records nothing.
 */
export function recordForgottenMemoryTombstone(
	db: Database,
	memoryId: number,
	localDeviceId: string,
): void {
	if (!memoryWrittenHere(db, memoryId, localDeviceId)) return;
	const row = db
		.prepare("SELECT import_key, scope_id, rev, updated_at FROM memory_items WHERE id = ?")
		.get(memoryId) as
		| { import_key: string | null; scope_id: string | null; rev: number | null; updated_at: string }
		| undefined;
	const importKey = cleanText(row?.import_key);
	const scopeId = cleanText(row?.scope_id);
	if (!row || !importKey || !scopeId) return;
	retainPersonMoveDelete(db, {
		key: importKey,
		scopeId,
		author: localDeviceId,
		clock: [Number(row.rev ?? 0), row.updated_at, localDeviceId],
		verified: true,
	});
}

function writeTombstone(
	db: Database,
	tombstone: TombstoneMatch & { scope_id: string },
	author: string,
	verified: boolean,
): void {
	if (!tableExists(db, "memory_tombstones")) return;
	const replaceClock = !newerTombstoneSuppresses(db, tombstone);
	if (!replaceClock && !verified) return;
	storeTombstone(
		db,
		{
			import_key: tombstone.entity_id,
			scope_id: tombstone.scope_id,
			author_device_id: author,
			clock_rev: tombstone.clock_rev,
			clock_updated_at: tombstone.clock_updated_at,
			clock_device_id: tombstone.clock_device_id,
			verified,
		},
		{ replaceClock },
	);
}

function recordAppliedOp(
	db: Database,
	op: ReplicationOp,
	options: CheckedApplyOptions,
	move: MoveArrivalPlan | null,
): void {
	insertReplicationOpRow(drizzle(db), op);
	const scopeId = inboundWriteScope(move, op);
	if (op.op_type === "delete") {
		endSkippedEntry(db, op, options);
		endDeleted(db, { peerDeviceId: inboundSender(options), scopeId: cleanText(op.scope_id) }, op);
	} else endArrivedMove(db, { peerDeviceId: inboundSender(options), scopeId }, op);
}

/** Ends the entries of a change that the author check let through and that is here already. */
function endSkippedEntry(db: Database, op: ReplicationOp, options: CheckedApplyOptions): void {
	if (!options.authorCheck?.evidenceOf(op)) return;
	endAlreadyHere(db, { peerDeviceId: inboundSender(options), scopeId: cleanText(op.scope_id) }, op);
}

function rollbackReplicationOp(
	db: Database,
	result: ApplyResult,
	vectorWork: Map<number, "upsert" | "delete">,
): void {
	db.exec("ROLLBACK TO codemem_replication_op");
	result.applied = 0;
	result.skipped = 0;
	result.conflicts = 0;
	vectorWork.clear();
}

function finishReplicationOp(
	db: Database,
	result: ApplyResult,
	effects: {
		batchResult: ApplyResult;
		opVectorWork: Map<number, "upsert" | "delete">;
		upsertMemoryIds: Set<number>;
		deleteMemoryIds: Set<number>;
		activityPeer?: string;
	},
	opId: string,
): void {
	recordAppliedReceipt(db, effects.activityPeer, result.applied, opId);
	db.exec("RELEASE codemem_replication_op");
	effects.batchResult.applied += result.applied;
	effects.batchResult.skipped += result.skipped;
	effects.batchResult.conflicts += result.conflicts;
	effects.batchResult.errors.push(...result.errors);
	for (const [memoryId, operation] of effects.opVectorWork) {
		if (operation === "upsert") {
			effects.deleteMemoryIds.delete(memoryId);
			effects.upsertMemoryIds.add(memoryId);
		} else {
			effects.upsertMemoryIds.delete(memoryId);
			effects.deleteMemoryIds.add(memoryId);
		}
	}
}

function recordAppliedReceipt(
	db: Database,
	peer: string | undefined,
	applied: number,
	opId: string,
): void {
	if (peer && applied > 0) recordSyncTransferReceipts(db, peer, "receive", [opId]);
}

/**
 * Keeps the placement that the creator's own version names for the copy it was stored in, or none
 * when it names none. A version from anyone else leaves the copy's placement as it is.
 */
function settleInboundPlacement(
	db: Database,
	op: ReplicationOp,
	memoryId: number,
	{ options, move }: { options: ApplyReplicationOpsOptions; move: MoveArrivalPlan | null },
): void {
	// The op names a stay in its own Space, and a boundary move can file the copy in another.
	if (inboundWriteScope(move, op) !== cleanText(op.scope_id)) return;
	const writers = [inboundSender(options), op.device_id, op.clock_device_id];
	if (allAreCreator(db, op.entity_id, writers))
		storePlacementId(db, memoryId, namedPlacementId(parsePayload(op.payload_json)));
}

/**
 * Stores what a copy keeps beside its row: its placement, its file and concept refs, and who vouched
 * for its text.
 */
function settleInboundCopy(
	db: Database,
	op: ReplicationOp,
	stored: {
		memoryId: number;
		payload: MemoryPayload;
		options: CheckedApplyOptions;
		move: MoveArrivalPlan | null;
		/** Set when the op updated a copy that was here. */
		update?: { coversCopy: boolean; sentActorId: unknown };
	},
): void {
	const { memoryId, payload, options, update } = stored;
	indexReceivedCopy(db, memoryId, payload);
	settleInboundPlacement(db, op, memoryId, stored);
	const evidence = options.authorCheck?.evidenceOf(op);
	if (evidence) {
		const actorId = update ? update.sentActorId : payload.actor_id;
		recordSentPerson(db, memoryId, { actorId, metadata: payload.metadata_json });
		recordReceivedEvidence(db, memoryId, evidence, update);
	}
	keepWriterStatement(db, memoryId, op, {
		senderDeviceId: inboundMoveSender(options),
		scopeId: cleanText(op.scope_id),
	});
}

/** The copy's content as this device would send it on, or null when the row isn't this version. */
function storedVersionContent(
	db: Database,
	memoryId: number,
	version: WrittenVersion,
): Record<string, unknown> | null {
	const found = db
		.prepare(
			`SELECT memory.*, session.project AS session_project FROM memory_items AS memory
			 JOIN sessions AS session ON session.id = memory.session_id WHERE memory.id = ?`,
		)
		.get(memoryId) as (MemoryItemRow & { session_project: string | null }) | undefined;
	if (!found) return null;
	const { session_project: sessionProject, ...row } = found;
	const same =
		row.import_key === version.entityId &&
		row.scope_id === version.scopeId &&
		Number(row.rev ?? 0) === version.rev &&
		row.updated_at === version.updatedAt &&
		clockDeviceIdFromMetadataJson(row.metadata_json) === version.writer;
	if (!same || sentAsDeletion(row as MemoryItemRow)) return null;
	const content = buildPayloadFromMemoryRow(row as MemoryItemRow);
	return { ...content, project: cleanText(sessionProject) };
}

/**
 * Keeps an arriving statement beside the copy it came with: only the sender's own, about the version
 * now stored, under the sender's current pin, and only while the stored copy gives the same digest,
 * so that this device could pass it on. Anything else stores nothing and changes nothing else.
 */
export function keepWriterStatement(
	db: Database,
	memoryId: number,
	arrived: Pick<
		ReplicationOp,
		| "entity_id"
		| "clock_rev"
		| "clock_updated_at"
		| "clock_device_id"
		| "payload_json"
		| "author_statement"
	>,
	{ senderDeviceId, scopeId }: { senderDeviceId: string | null; scopeId: string | null },
): void {
	if (!arrived.author_statement || !scopeId || senderDeviceId !== arrived.clock_device_id) return;
	const pin = pinnedKey(db, arrived.clock_device_id);
	const wire = parsePayload(arrived.payload_json);
	if (!pin || !wire) return;
	const version = {
		entityId: arrived.entity_id,
		rev: arrived.clock_rev,
		updatedAt: arrived.clock_updated_at,
		writer: arrived.clock_device_id,
		scopeId,
	};
	const expected = { version, content: wire, publicKey: pin.publicKey };
	const statement = verifyWriterStatement(arrived.author_statement, expected);
	const stored = statement ? storedVersionContent(db, memoryId, version) : null;
	if (!statement || !stored) return;
	if (writerContentDigest(stored, version) !== writerContentDigest(wire, version)) return;
	storeWriterStatement(db, memoryCopyId(db, memoryId), statement);
}

/** The one copy that the creator's own notice names by its placement, or null. */
function copyNamedByCreator(
	db: Database,
	op: ReplicationOp,
	{ cleanup_scope_id: scopeId, placement_id: placementId }: AccessCleanupPayload,
	sender: string | null,
): number | null {
	if (!scopeId || !placementId) return null;
	if (!allAreCreator(db, op.entity_id, [sender, op.device_id, op.clock_device_id])) return null;
	return copyWithPlacementId(db, { importKey: op.entity_id, scopeId, placementId });
}

function applyAccessCleanupForLocalDevice(
	db: Database,
	d: ReturnType<typeof drizzle>,
	op: ReplicationOp,
	context: {
		localDeviceId: string;
		options: ApplyReplicationOpsOptions;
		queueVectorDelete: (memoryId: number) => void;
	},
): boolean {
	const cleanup = parseAccessCleanupPayload(op);
	// A notice for another device says nothing about this device's copy, whoever sent it here.
	if (!accessCleanupTargetsPeer(op, context.localDeviceId)) return false;
	const named = copyNamedByCreator(db, op, cleanup, inboundSender(context.options));
	const copyId = named ?? context.options.cleanupCopyId ?? null;
	const existing = d
		.select({
			id: schema.memoryItems.id,
			origin_device_id: schema.memoryItems.origin_device_id,
			scope_id: schema.memoryItems.scope_id,
		})
		.from(schema.memoryItems)
		.where(
			copyId === null
				? eq(schema.memoryItems.import_key, op.entity_id)
				: eq(schema.memoryItems.id, copyId),
		)
		.limit(1)
		.get();
	if (!existing) return true;
	// A copy with a placement ID stays unless the notice names that placement.
	if (named === null && storedPlacementId(db, existing.id)) return false;
	if (hasRecordedLocalCreation(db, op.entity_id)) return false;
	const sourceDeviceId = cleanText(op.clock_device_id) ?? cleanText(op.device_id);
	// The creator by immutable evidence; the stored origin only for historical ids that name none.
	const creatorDeviceId =
		verifiedMemoryCreator(db, op.entity_id) ?? cleanText(existing.origin_device_id);
	if (!sourceDeviceId || !creatorDeviceId || creatorDeviceId !== sourceDeviceId) return false;
	// Local-looking labels preserve ambiguous data, never prove authorship.
	if (creatorDeviceId === context.localDeviceId || creatorDeviceId === "local") return false;
	if (cleanText(existing.scope_id) !== cleanup.cleanup_scope_id) return false;
	recordDeletionBeforeRemoval(db, Number(existing.id));
	clearRefsBeforeMemoryDeletion(db, Number(existing.id));
	d.delete(schema.memoryItems).where(eq(schema.memoryItems.id, existing.id)).run();
	context.queueVectorDelete(Number(existing.id));
	return true;
}

export function applyReplicationOps(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	scanner?: SecretScanner,
	options: ApplyReplicationOpsOptions = {},
): ApplyResult {
	const validation = options.inboundScopeValidation;
	// Authorization answers hold for one apply. A caller can pass the same options again later.
	if (validation) unwritableScopeAnswers.delete(validation);
	try {
		return rememberingSchemaLookups(db, () =>
			recordingUnapplied(db, () =>
				applyReplicationOpsOnce(db, ops, localDeviceId, scanner, options),
			),
		);
	} finally {
		if (validation) unwritableScopeAnswers.delete(validation);
	}
}

function applyReplicationOpsOnce(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	scanner: SecretScanner | undefined,
	options: ApplyReplicationOpsOptions,
): ApplyResult {
	const scopeIds = legacySourceTransportScopes(db, options.legacySourceInbound?.scopeIds);
	if (!scopeIds?.size)
		return applyReplicationOpsWithActivity(db, ops, localDeviceId, scanner, options);
	// The caller can write scoped progress in an outer immediate transaction. A refusal
	// must escape before the cursor, content, and receive accounting can commit.
	return db
		.transaction(() => {
			const window = { ...options.legacySourceInbound, scopeIds };
			({ ops, options } = withAuthorCheck(db, ops, localDeviceId, {
				...options,
				legacySourceInbound: window,
			}));
			requireLegacyInboundWindow(db, ops, options);
			const result = applyReplicationOpsWithActivity(db, ops, localDeviceId, scanner, options);
			// No op applied in a rejected batch. Preserve cutoff refusals against the unchanged rows.
			if (result.rejected > 0 && !window.preserveScopeRejection) {
				for (const op of ops) requireLegacyInboundStoredScopes(db, op, options);
			}
			return result;
		})
		.immediate();
}

function applyReplicationOpsWithActivity(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	scanner: SecretScanner | undefined,
	options: CheckedApplyOptions,
): ApplyResult {
	const peer = options.activityPeerDeviceId;
	if (!peer) {
		// No transaction is open here, so nothing could be decided about the authors.
		const unchecked = MEMORY_AUTHOR_CHECK_ENABLED ? { ...options, senderChanged: true } : options;
		return applyReplicationOpsInternal(db, ops, localDeviceId, scanner, unchecked);
	}
	ensureSyncTransferActivitySchema(db);
	try {
		const apply = db.transaction(() => {
			const checked = withAuthorCheck(db, ops, localDeviceId, options);
			const result = applyReplicationOpsInternal(db, checked.ops, localDeviceId, scanner, {
				...checked.options,
				activityPeerDeviceId: peer,
			});
			const refused = (options.refusedEarlier ?? 0) + (checked.options.authorCheck?.refused ?? 0);
			if (refused) result.refused = refused;
			let errorCode: "scope_rejected" | "apply_failed" | undefined;
			if (result.rejected > 0) errorCode = "scope_rejected";
			else if (result.errors.length > 0) errorCode = "apply_failed";
			recordSyncTransferObservation(db, peer, "receive", {
				scopeId: "",
				pairingInstanceId: options.admittedPairing,
				...options.activityOptions,
				errorCode,
				source: options.activitySource,
			});
			return result;
		});
		// Applying reads before it writes. Without the lock from the start, SQLite refuses the
		// write at once when another process has written in between, and the pull fails.
		return apply.immediate();
	} catch (error) {
		recordSyncTransferFailure(db, peer, "receive", {
			error,
			errorCode: "apply_failed",
			source: options.activitySource,
		});
		throw error;
	}
}

/** The options of one apply, with what the check of the batch's authors decided. */
type CheckedApplyOptions = ApplyReplicationOpsOptions & {
	authorCheck?: CheckedBatch;
	/** The sender isn't the device the exchange started with, so nothing of the batch applies. */
	senderChanged?: boolean;
	/**
	 * Set for a snapshot's text. An inactive copy in another Space with exactly the arriving version
	 * then doesn't hold it back, also when nothing proves that a move left it there.
	 */
	skipsLeftBehind?: boolean;
};

/**
 * Takes the changes nobody vouches for out of a batch. It must be the first step inside the
 * transaction that applies the batch. A batch that was checked already stays as it is.
 */
function withAuthorCheck(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	options: CheckedApplyOptions,
): { ops: ReplicationOp[]; options: CheckedApplyOptions } {
	if (!MEMORY_AUTHOR_CHECK_ENABLED || options.authorCheck || options.senderChanged)
		return { ops, options };
	const window = options.legacySourceInbound;
	const batch = { ops, originalOps: window?.originalOps };
	const authorCheck = checkArrivingChanges(db, batch, {
		localDeviceId,
		sender: arrivingSender(options),
		rules: authorCheckRules(db, localDeviceId, options),
	});
	if (!authorCheck) return { ops, options: { ...options, senderChanged: true } };
	const legacySourceInbound = window && { ...window, originalOps: authorCheck.originalOps };
	return { ops: authorCheck.ops, options: { ...options, legacySourceInbound, authorCheck } };
}

const arrivingSender = (options: ApplyReplicationOpsOptions) => ({
	deviceId: inboundSender(options),
	fingerprint: options.inboundScopeValidation?.pinnedFingerprint ?? options.admittedFingerprint,
	pairingInstanceId: options.admittedPairing,
});

/**
 * The same check for a caller that looks at the changes itself before it applies them. Call it
 * in the transaction that also applies what is left, with the options for the apply, and hand
 * the number of refused changes on. The apply decides again about what is left.
 *
 * When the sender changed, everything is left, and the apply rejects it. `skips` names the
 * changes that the caller itself would skip.
 */
export function takeOutRefusedChanges<Batch extends ArrivingBatch>(
	db: Database,
	batch: Batch,
	localDeviceId: string,
	options: ApplyReplicationOpsOptions,
	skips: (op: ReplicationOp) => boolean = () => false,
): Batch & { refusedEarlier: number } {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return { ...batch, refusedEarlier: 0 };
	const rules = authorCheckRules(db, localDeviceId, options);
	const checked = checkArrivingChanges(db, batch, {
		localDeviceId,
		sender: arrivingSender(options),
		rules: { ...rules, skips: (op) => skips(op) || rules.skips(op) },
	});
	if (!checked) return { ...batch, refusedEarlier: 0 };
	const { ops, originalOps, refused } = checked;
	return { ...batch, ops, originalOps, refusedEarlier: refused };
}

function authorCheckRules(
	db: Database,
	localDeviceId: string,
	options: ApplyReplicationOpsOptions,
): SyncRules {
	return {
		effect: arrivingEffect,
		claimedOrigin: (op) => claimedMemoryOrigin(op.payload_json),
		skips: (op) =>
			skipOwnOrRetiredMemoryOp(db, op, localDeviceId) ||
			opInWithdrawnScope(db, op) ||
			opWasRecorded(db, op),
		movesCopy: (op) => projectMoveOpPlan(db, op, inboundMoveSender(options))?.action === "move",
		onlyOwnMemories: options.refusedPath !== undefined,
		list(op, reason) {
			if (reason !== "unreadable" && repeatsHeldMemory(db, op, localDeviceId)) return;
			const listed = reason === "unreadable" ? reason : "author_not_checked";
			const space = knownSpace(db, op.scope_id);
			const { refusedPath: path } = options;
			if (!path) return noteUnapplied(db, listableOp(op), options, listed, space);
			const source = {
				peerDeviceId: inboundSender(options),
				admittedPairing: options.admittedPairing,
				stream: space,
				path,
			};
			// A snapshot item gets another ID each time it's sent.
			if (path === "paired_snapshot") noteUnappliedSnapshotItem(db, source, op, listed);
			else noteUnappliedOp(db, source, listableOp(op), listed);
		},
	};
}

/** What the op's own fields say it does, read the way the apply and the move planner read them. */
function arrivingEffect(op: ReplicationOp): ArrivingEffect {
	if (op.entity_type !== "memory_item" || !MEMORY_WRITE_OP_TYPES.has(op.op_type)) return "other";
	if (op.op_type === "upsert") return "text";
	if (op.op_type !== REASSIGN_SCOPE_OP_TYPE) return "removal";
	try {
		const reassignment = parseReassignScopePayload(op);
		if (reassignment.side === "new") return "text";
		contentMoveArrival(op, reassignment.old_scope_id, reassignment);
		return "removal";
	} catch {
		return null;
	}
}

/** What identifies a refused change, with the fields as they arrived. */
type RefusedVersion = Pick<ReplicationOp, "op_type" | "entity_id" | "scope_id" | "payload_json"> & {
	clock_rev: unknown;
	clock_updated_at: unknown;
	clock_device_id: unknown;
	op_id?: string;
};

/**
 * Whether a refused change only repeats the one copy that is stored in its Space, so that nothing
 * is missing here. It decides what is listed, never what is applied. An upsert repeats the copy when
 * it says the same under any version. For the version that is held, either may also lack what devices
 * fill in or leave out themselves. An earlier version by the same writer counts too, because sync
 * would drop it whoever sent it. A deletion has its own rule, in repeatsDeletion. False when a
 * field that is compared can't be read.
 */
export function repeatsHeldMemory(
	db: Database,
	op: RefusedVersion,
	localDeviceId: string | undefined,
): boolean {
	if (op.op_type === "delete") return repeatsDeletion(db, op);
	if (op.op_type !== "upsert") return false;
	const [held, second] = db
		.prepare("SELECT * FROM memory_items WHERE import_key = ? LIMIT 2")
		.all(op.entity_id) as MemoryItemRow[];
	if (!held || second || cleanText(op.scope_id) !== cleanText(held.scope_id)) return false;
	// Accepting it would give the copy this placement. A change that names none is still a repeat,
	// because only the creator's own version names one.
	const placement = namedPlacementId(parsePayload(op.payload_json));
	if (placement && placement !== storedPlacementId(db, held.id)) return false;
	const here = buildPayloadFromMemoryRow(held);
	const sameVersion = isVersionOf(op, here, held);
	// Names that were stored without a check can be wrong, so a change that corrects them differs.
	const said = receivedEvidence(db, held.id) ? withoutNamesOrVersion : withoutVersion;
	try {
		const sent = parseMemoryPayload({ ...op, op_id: "" }, []);
		if (!sent) return false;
		// A sender fills in the Project of the memory's session, which can have none. Storing such a
		// change keeps the Project of the copy, so only a Project that is sent can differ.
		const stored = cleanText(sent.project) ? here : { ...here, project: sent.project };
		if (isDeepStrictEqual(said(sent), said(stored))) return true;
		if (!sameVersion) return isEarlierThanHeld(db, op, { held, here, localDeviceId });
		const [one, other] = [withNamesOf(sent, stored), withNamesOf(stored, sent)];
		return isDeepStrictEqual(said(withTags(one)), said(withTags(other)));
	} catch {
		return false;
	}
}

/**
 * Whether a refused deletion leaves nothing to do: every copy in its Space is deleted here, and it
 * is the version of one of them or a person's deletion that is at least as new is recorded. The
 * old side of a move isn't a deletion, so only the very version of a copy counts for it. It never
 * throws, because a snapshot asks it before it applies its rows.
 */
function repeatsDeletion(db: Database, op: RefusedVersion): boolean {
	try {
		const scopeId = cleanText(op.scope_id);
		const copies = deletedCopiesIn(db, op.entity_id, scopeId);
		if (!copies) return false;
		const placement = namedPlacementId(parsePayload(op.payload_json));
		if (placement && copies.some(({ id }) => placement !== storedPlacementId(db, id))) {
			return false;
		}
		const isCopy = ({ rev, updatedAt, writer }: (typeof copies)[number]) =>
			op.clock_rev === rev && op.clock_updated_at === updatedAt && op.clock_device_id === writer;
		if (copies.some(isCopy)) return true;
		const clock = readVersionClock(op);
		// A snapshot row can carry any extra field.
		const op_id = typeof op.op_id === "string" ? op.op_id : undefined;
		if (!scopeId || !clock || isMoveOldSide({ ...op, op_id } as UnappliedItem)) return false;
		return recordedDeletionCovers(
			db,
			{ key: op.entity_id, scopeId },
			(recorded) => isLaterVersion(recorded, clock) || compareVersions(recorded, clock) === 0,
		);
	} catch {
		return false;
	}
}

const isVersionOf = (op: RefusedVersion, here: MemoryPayload, held: MemoryItemRow): boolean =>
	op.clock_rev === here.rev &&
	op.clock_updated_at === here.updated_at &&
	op.clock_device_id === snapshotClockDeviceId(here, held);

/**
 * Whether a refused version is an earlier one of the live copy here, by the same writer. Something
 * must vouch for that copy: evidence, or that this device created it and wrote this version.
 */
function isEarlierThanHeld(
	db: Database,
	op: RefusedVersion,
	stored: { held: MemoryItemRow; here: MemoryPayload; localDeviceId: string | undefined },
): boolean {
	const { held, here, localDeviceId } = stored;
	const writer = snapshotClockDeviceId(here, held);
	if (held.active !== 1 || held.deleted_at !== null || op.clock_device_id !== writer) return false;
	const { clock_rev: rev } = op;
	if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0) return false;
	if (rev >= here.rev) return false;
	if (typeof op.clock_updated_at !== "string" || !fixedTime(op.clock_updated_at)) return false;
	if (receivedEvidence(db, held.id)) return true;
	return writer === localDeviceId && memoryWrittenHere(db, held.id, localDeviceId);
}

/** With the tags that a device derives when a memory comes without any. */
const withTags = (payload: MemoryPayload): MemoryPayload => ({
	...payload,
	tags_text: receivedTagsText(payload),
});

/** A version without the names that the other one doesn't carry. */
function withNamesOf(version: MemoryPayload, other: MemoryPayload): MemoryPayload {
	const metadata = other.metadata_json;
	const carriesNames = !isDeepStrictEqual(withoutNames(metadata), metadata);
	return {
		...version,
		actor_id: other.actor_id === null ? null : version.actor_id,
		actor_display_name: other.actor_display_name === null ? null : version.actor_display_name,
		metadata_json: carriesNames ? version.metadata_json : withoutNames(version.metadata_json),
	};
}

/** Leaves out the version, and what each device keeps for itself. */
function withoutVersion(payload: MemoryPayload) {
	const { rev, updated_at, session_id, import_key, has_deleted_at, metadata_json, ...rest } =
		payload;
	const { clock_device_id, ...metadata } = metadata_json ?? {};
	return { ...rest, metadata };
}

/** Leaves out the names too, for a copy that has the ones this device checked. */
function withoutNamesOrVersion(payload: MemoryPayload) {
	const { actor_id, actor_display_name, origin_device_id, metadata, ...said } =
		withoutVersion(payload);
	return { ...said, metadata: withoutNames(metadata) };
}

/**
 * The op with text in the fields that name it, so that one with unreadable fields is listed too. A
 * list or an object can be nested too deep to write out, so only its type is kept.
 */
function listableOp(op: ReplicationOp): ReplicationOp {
	const text = (value: unknown) =>
		value !== null && typeof value === "object" ? "[object]" : String(value ?? "");
	return {
		...op,
		op_id: text(op.op_id),
		entity_id: text(op.entity_id),
		clock_updated_at: text(op.clock_updated_at),
		clock_device_id: text(op.clock_device_id),
		payload_json: text(op.payload_json),
	};
}

function requireLegacyInboundWindow(
	db: Database,
	ops: ReplicationOp[],
	options: ApplyReplicationOpsOptions,
) {
	const window = options.legacySourceInbound;
	if (!window?.scopeIds.size) return;
	const bound = window.scopeId ?? window.admission?.sourceScopeId;
	if (bound && window.scopeIds.has(bound))
		requireLegacySourceAdmission(db, bound, window.admission);
	const writes = new Set(ops);
	for (const op of new Set([...(window.originalOps ?? []), ...ops])) {
		requireDeclaredLegacyInboundScope(db, legacyInboundDestination(op), window);
		// Filtered ops never reach the write loop, but they still belong to the cursor window.
		if (!writes.has(op)) requireLegacyInboundStoredScopes(db, op, options);
	}
}

function legacyInboundDestination(op: ReplicationOp): string | null {
	if (op.op_type === ACCESS_CLEANUP_OP_TYPE) return parseAccessCleanupPayload(op).cleanup_scope_id;
	return cleanText(op.scope_id);
}

function requireDeclaredLegacyInboundScope(
	db: Database,
	destination: string | null,
	window: LegacySourceInboundWindow,
): void {
	if (!destination || !window.scopeIds.has(destination)) return;
	const bound = window.scopeId ?? window.admission?.sourceScopeId;
	if (bound && bound !== destination) throw new TransferPausedError(destination);
	requireLegacySourceAdmission(db, destination, window.admission);
}

function requireLegacyInboundStoredScopes(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
): MoveArrivalPlan | undefined {
	const window = options.legacySourceInbound;
	// Cleanup uses only its explicitly declared target, which the window already checked.
	if (!window?.scopeIds.size || op.op_type === ACCESS_CLEANUP_OP_TYPE) return;
	const author =
		options.inboundScopeValidation?.peerDeviceId ?? options.activityPeerDeviceId ?? op.device_id;
	const destination = legacyInboundDestination(op);
	const touched = scopesWrittenByInboundOp(db, op, author, { includeAllStoredScopes: true });
	const [scopeId, extra] = touched.filter((id) => window.scopeIds.has(id));
	if (!scopeId) return;
	if (extra) throw new TransferPausedError(scopeId);
	if (destination !== scopeId)
		return requireInboundReceiptPlan(db, op, options, { sourceScopeId: scopeId, destination });
}

function requireInboundReceiptPlan(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
	{ sourceScopeId, destination }: { sourceScopeId: string; destination: string | null },
): MoveArrivalPlan {
	const requested = options.legacySourceInbound?.scopeId;
	const author = cleanText(options.inboundScopeValidation?.peerDeviceId);
	if (
		!destination ||
		(requested && requested !== destination) ||
		!author ||
		op.device_id !== author ||
		op.clock_device_id !== author
	)
		throw new TransferPausedError(sourceScopeId);
	const payload = parsePayload(op.payload_json);
	if (
		payload?.origin_device_id !== author ||
		!isAuthoredMoveInto(op, payload, sourceScopeId, destination)
	)
		throw new TransferPausedError(sourceScopeId);
	const receipt = requireLegacySourceReceipt(db, {
		sourceScopeId,
		destinationScopeId: destination,
		entityId: op.entity_id,
		authenticatedAuthor: author,
		proof: metadataRecord(payload)[LEGACY_SOURCE_RECEIPT_FIELD],
	});
	requireLegacyReceiptScopeAuthorization(db, author, receipt, {
		pinnedFingerprint: options.inboundScopeValidation?.pinnedFingerprint,
	});
	const plan = projectMoveOpPlan(db, op, author, receipt);
	if (!plan) throw new TransferPausedError(sourceScopeId);
	return plan;
}

function isAuthoredMoveInto(
	op: ReplicationOp,
	payload: Record<string, unknown>,
	source: string,
	destination: string,
): boolean {
	if (op.entity_type !== "memory_item" || op.scope_id !== destination) return false;
	if (op.op_type === REASSIGN_SCOPE_OP_TYPE) {
		const move = projectReassignment(op);
		return (
			move?.side === "new" && move.old_scope_id === source && move.new_scope_id === destination
		);
	}
	if (op.op_type !== "upsert" || payloadScopeId(payload) !== destination) return false;
	return matchesScopeReassignment(
		metadataRecord(payload).last_scope_reassignment,
		source,
		destination,
	);
}

export function requireLegacyReceiptScopeAuthorization(
	db: Database,
	author: string,
	{ source, boundary }: LegacySourceReceiptPair,
	{ pinnedFingerprint }: { pinnedFingerprint?: string } = {},
) {
	if (isLocalOnlyScope(db, source) || isLocalOnlyScope(db, boundary))
		throw new TransferPausedError(source);
	const binding = admittedSenderKey(db, author, pinnedFingerprint);
	if (!binding) throw new TransferPausedError(source);
	const sender = { deviceId: author, binding };
	if (
		inboundSenderScopeFailure(db, source, sender) ||
		inboundSenderScopeFailure(db, boundary, sender)
	)
		throw new TransferPausedError(source);
}

/**
 * The batch's ops in order, each with its legacy receipt plan. An op `unprovenStaleCopyRefusal`
 * refuses is left out, counted as skipped in `batch` and logged, and the rest still apply.
 */
function* legacyInboundWriteOps(
	db: Database,
	ops: ReplicationOp[],
	options: CheckedApplyOptions,
	batch: ApplyResult,
) {
	for (const op of ops) {
		if (options.authorCheck?.takesOut(op)) continue;
		// Earlier ops can change which copies this one would write.
		const receiptPlan = requireLegacyInboundStoredScopes(db, op, options);
		const refusal = unprovenStaleCopyRefusal(db, op, options);
		if (!refusal) {
			yield { op, receiptPlan };
			continue;
		}
		recordInboundScopeRejections(db, [refusal]);
		// Reported for a caller that keeps a list of what it passed. It isn't listed here.
		options.onUnapplied?.("copy_in_unshared_space", op);
		batch.skipped++;
	}
}

/** What an inbound op changes. Every step that applies the op asks this, so they all agree. */
interface InboundTarget {
	/** The move the op makes, if any. A move names its own copy. */
	move: MoveArrivalPlan | null;
	/**
	 * The copies an op from a peer must leave alone: protected local-only copies and copies in a
	 * Space the peer may not write. A local apply has no sender.
	 */
	kept: readonly number[];
	/**
	 * The one copy the op changes beside others: next to a copy kept in the legacy review
	 * (editedSpaceCopyId) or a forgotten one (liveCopyBesideForgottenId), the one that the person
	 * picked (pickedCopyId), the one in the Space of the author's deletion (copiesInDeletedSpace), or
	 * the newest of several older ones.
	 */
	editedCopyId: number | null;
	/** The other older copies. They are deleted only when the text is written. */
	replacedIds: readonly number[];
	/** Further copies in that Space that the deletion removes too. */
	alsoDeletedIds?: readonly number[];
}

function inboundApplyTarget(
	db: Database,
	batch: object,
	op: ReplicationOp,
	options: CheckedApplyOptions,
	localDeviceId: string,
	receiptPlan?: MoveArrivalPlan,
): InboundTarget {
	const plan = inboundApplyMovePlan(db, op, options, receiptPlan);
	const target = plan
		? targetOfMove(db, op, options, { plan, localDeviceId })
		: targetWithoutMove(db, batch, op, options, localDeviceId);
	requireInboundWriteScope(op, target.move, options.requiredInboundWriteScope);
	return target;
}

function targetOfMove(
	db: Database,
	op: ReplicationOp,
	options: CheckedApplyOptions,
	{ plan, localDeviceId }: { plan: MoveArrivalPlan; localDeviceId: string },
): InboundTarget {
	const picked =
		plan.unclear === "several_copies" && targetOfDeletion(db, op, options, localDeviceId);
	if (picked) return picked;
	const deviceId = inboundSender(options);
	const sender = deviceId ? { deviceId, localDeviceId } : null;
	const discardCopyIds = moveDiscards(db, op.entity_id, plan, sender);
	const move = { ...plan, discardCopyIds };
	return { move, kept: [], editedCopyId: null, replacedIds: [] };
}

function targetWithoutMove(
	db: Database,
	batch: object,
	op: ReplicationOp,
	options: CheckedApplyOptions,
	localDeviceId: string,
): InboundTarget {
	const reviewAccess = () => batchReviewAccess(db, batch, localDeviceId);
	const kept = untouchedCopyIds(db, op, options, localDeviceId);
	const [deletedCopyId = null, ...alsoDeletedIds] = copiesInDeletedSpace(db, op, options);
	const editedCopyId =
		editedSpaceCopyId(db, op, options, reviewAccess) ??
		liveCopyBesideForgottenId(db, op, options, localDeviceId) ??
		pickedCopyId(db, op, options, kept) ??
		deletedCopyId;
	const older = editedCopyId === null ? olderCopiesToReplace(db, op, kept) : null;
	return {
		move: null,
		kept,
		editedCopyId: editedCopyId ?? older?.newest ?? null,
		replacedIds: older?.others ?? [],
		alsoDeletedIds,
	};
}

/**
 * Whether a deletion would leave the copies here as they are if it arrived as a change now, because
 * it is unclear which one it is for. It writes nothing. Call it in a transaction.
 */
export function deletionLeavesCopies(
	db: Database,
	op: ReplicationOp,
	source: ApplyReplicationOpsOptions,
	localDeviceId: string,
): boolean {
	const author = authorDecisions(db, { localDeviceId, sender: arrivingSender(source) })?.({
		entityId: op.entity_id,
		claimedOriginDeviceId: claimedMemoryOrigin(op.payload_json),
	});
	const evidence = author?.accepted ? author : null;
	const authorCheck = { ops: [op], refused: 0, takesOut: () => false, evidenceOf: () => evidence };
	const options = { ...source, authorCheck };
	if (unprovenStaleCopyRefusal(db, op, options)) return true;
	const target = inboundApplyTarget(db, options, op, options, localDeviceId);
	return target.move ? Boolean(target.move.unclear) : opTargetsAmbiguousCopies(db, op, target);
}

/**
 * The copies of a deletion that a recorded Project move leaves out because several could be meant,
 * once the person picked the one to use here.
 */
function targetOfDeletion(
	db: Database,
	op: ReplicationOp,
	options: CheckedApplyOptions,
	localDeviceId: string,
): InboundTarget | null {
	const kept = untouchedCopyIds(db, op, options, localDeviceId);
	if (!isCopyPicked(db, op.entity_id, kept)) return null;
	const [editedCopyId, ...alsoDeletedIds] = copiesInDeletedSpace(db, op, options);
	if (editedCopyId === undefined) return null;
	return { move: null, kept, editedCopyId, replacedIds: [], alsoDeletedIds };
}

/** The copy that a snapshot's text is for because the person picked the one to use, if there is one. */
export function pickedCopyForText(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
	localDeviceId: string,
): number | null {
	return pickedCopyId(db, op, options, untouchedCopyIds(db, op, options, localDeviceId));
}

function inboundApplyMovePlan(
	db: Database,
	op: ReplicationOp,
	options: ApplyReplicationOpsOptions,
	receiptPlan?: MoveArrivalPlan,
) {
	return receiptPlan ?? projectMoveOpPlan(db, op, inboundMoveSender(options));
}

/** The payload of a memory about to be stored as a new row. An edit of a known copy never adds one. */
function newCopyPayload(
	db: Database,
	op: ReplicationOp,
	{ target, options }: { target: InboundTarget; options: ApplyReplicationOpsOptions },
	errors: string[],
): MemoryPayload | null {
	if (target.editedCopyId !== null) throw new Error("edited_copy_missing");
	return readablePayload(db, op, options, errors);
}

/** What a newer version writes to a stored copy, or null when it is left out and listed. */
function updatePayload(
	db: Database,
	op: ReplicationOp,
	{
		target,
		options,
		opVectorWork,
	}: {
		target: InboundTarget;
		options: ApplyReplicationOpsOptions;
		opVectorWork: Map<number, "upsert" | "delete">;
	},
	errors: string[],
): MemoryPayload | null {
	const payload = readablePayload(db, op, options, errors);
	if (!payload) return null;
	if (lacksText(parsePayload(op.payload_json))) {
		noteUnapplied(db, op, options, "without_text");
		return null;
	}
	// Nothing refuses the text from here on, so the older copies beside it can go.
	deleteStoredCopies(db, target.replacedIds);
	for (const id of target.replacedIds) opVectorWork.set(id, "delete");
	return payload;
}

function requireInboundWriteScope(
	op: ReplicationOp,
	move: MoveArrivalPlan | null,
	scopeId: string | undefined,
) {
	if (scopeId === undefined) return;
	const destination = inboundWriteScope(move, op);
	if (op.scope_id !== scopeId || destination !== scopeId) throw new TransferPausedError(scopeId);
}

function applyReplicationOpsInternal(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	scanner: SecretScanner | undefined,
	options: CheckedApplyOptions,
): ApplyResult {
	const d = drizzle(db);
	// Peer-shipped content goes through the same redaction policy as
	// locally-authored writes. Callers that maintain their own scanner
	// (typically a MemoryStore instance) should pass it so workspace-level
	// rule overrides apply uniformly. Otherwise fall back to defaults.
	const activeScanner = scanner ?? new SecretScanner();
	const result: ApplyResult = emptyApplyResult();
	const rejected = rejectedInboundBatch(db, ops, localDeviceId, options);
	if (rejected) return rejected;
	const upsertMemoryIds = new Set<number>();
	const deleteMemoryIds = new Set<number>();
	const opVectorWork = new Map<number, "upsert" | "delete">();
	const queueVectorUpsert = (memoryId: number): void => {
		if (!Number.isInteger(memoryId) || memoryId <= 0) return;
		opVectorWork.set(memoryId, "upsert");
	};
	const queueVectorDelete = (memoryId: number): void => {
		if (!Number.isInteger(memoryId) || memoryId <= 0) return;
		opVectorWork.set(memoryId, "delete");
	};
	const applyAccessCleanupOp = (op: ReplicationOp): boolean =>
		applyAccessCleanupForLocalDevice(db, d, op, { localDeviceId, options, queueVectorDelete });

	const effects = {
		batchResult: result,
		opVectorWork,
		upsertMemoryIds,
		deleteMemoryIds,
		activityPeer: options.activityPeerDeviceId,
	};
	const applyAll = db.transaction(() => {
		for (const { op, receiptPlan } of legacyInboundWriteOps(db, ops, options, result)) {
			const result = emptyApplyResult();
			opVectorWork.clear();
			// Per-op failures must roll back content, provenance, refs, and op acknowledgement together.
			db.exec("SAVEPOINT codemem_replication_op");
			try {
				const target = inboundApplyTarget(db, d, op, options, localDeviceId, receiptPlan);
				const { move } = target;
				if (
					skipOwnRetiredOrAppliedOp(db, op, localDeviceId, options, target) ||
					refuseOrKeepInboundMove(db, d, op, target, { options, queueVectorDelete })
				) {
					result.skipped++;
					continue;
				}

				const reassignment =
					op.op_type === REASSIGN_SCOPE_OP_TYPE ? parseReassignScopePayload(op) : null;
				if (reassignment?.side === "old") {
					const current = d
						.select({
							id: schema.memoryItems.id,
							origin_device_id: schema.memoryItems.origin_device_id,
							rev: schema.memoryItems.rev,
							updated_at: schema.memoryItems.updated_at,
							metadata_json: schema.memoryItems.metadata_json,
							scope_id: schema.memoryItems.scope_id,
							active: schema.memoryItems.active,
							deleted_at: schema.memoryItems.deleted_at,
						})
						.from(schema.memoryItems)
						.where(oldSideCopyPredicate(db, op, target))
						.get();
					if (
						!current ||
						(cleanText(current.scope_id) ?? DEFAULT_SYNC_SCOPE_ID) !== reassignment.old_scope_id
					) {
						insertReplicationOpRow(d, op);
						result.skipped++;
						continue;
					}
					if (reassignment.old_scope_id === DEFAULT_SYNC_SCOPE_ID) {
						const senderDeviceId = cleanText(op.clock_device_id);
						const originDeviceId = cleanText(current.origin_device_id);
						if (
							!senderDeviceId ||
							cleanText(op.device_id) !== senderDeviceId ||
							!originDeviceId ||
							originDeviceId !== senderDeviceId ||
							originDeviceId === localDeviceId
						) {
							throw new Error("reassign_origin_mismatch");
						}
					}
					const currentClock = clockTuple(
						current.rev ?? 0,
						current.updated_at ?? "",
						clockDeviceIdFromMetadataJson(current.metadata_json),
					);
					const incomingClock = clockTuple(op.clock_rev, op.clock_updated_at, op.clock_device_id);
					if (!isNewerClock(incomingClock, currentClock)) {
						insertReplicationOpRow(d, op);
						result.conflicts++;
						continue;
					}
					const metadata = foreignRevisionMetadata(db, op, current.metadata_json);
					metadata.last_scope_reassignment = reassignment;
					takeActivityLeftByAuthor(db, current);
					d.update(schema.memoryItems)
						.set({
							active: 0,
							deleted_at: op.clock_updated_at,
							rev: op.clock_rev,
							updated_at: op.clock_updated_at,
							metadata_json: toJson(metadata),
						})
						.where(eq(schema.memoryItems.id, current.id))
						.run();
					queueVectorDelete(Number(current.id));
					insertReplicationOpRow(d, op);
					result.applied++;
					continue;
				}

				if (op.op_type === ACCESS_CLEANUP_OP_TYPE) {
					const cleaned = applyAccessCleanupOp(op);
					insertReplicationOpRow(d, op);
					if (cleaned) result.applied++;
					else result.skipped++;
					continue;
				}

				if (op.op_type === "upsert" || reassignment?.side === "new") {
					const memRow = d
						.select({
							id: schema.memoryItems.id,
							rev: schema.memoryItems.rev,
							updated_at: schema.memoryItems.updated_at,
							title: schema.memoryItems.title,
							body_text: schema.memoryItems.body_text,
							active: schema.memoryItems.active,
							deleted_at: schema.memoryItems.deleted_at,
							metadata_json: schema.memoryItems.metadata_json,
							scope_id: schema.memoryItems.scope_id,
						})
						.from(schema.memoryItems)
						.where(inboundCopyPredicate(op, target))
						.get();

					if (memRow) {
						const refused = refuseReplicatedUpsert(db, op, memRow, { reassignment, move, options });
						if (refused) {
							result[refused]++;
							continue;
						}

						// Update existing row from payload — skip if malformed
						const payload = updatePayload(db, op, { target, options, opVectorWork }, result.errors);
						if (!payload) {
							result.skipped++;
							continue;
						}
						redactMemoryFields(payload, activeScanner);
						const metaObj = inboundMemoryMetadata(db, op, payload, move, memRow);
						const evidence = options.authorCheck?.evidenceOf(op);
						const update = updateOfCopy(db, Number(memRow.id), payload, evidence);
						const nextTitle = resolveReplicatedTextUpdate(payload.title, memRow.title);
						const nextBodyText = resolveReplicatedTextUpdate(payload.body_text, memRow.body_text);
						const contentChanged =
							nextTitle !== (memRow.title ?? "") || nextBodyText !== (memRow.body_text ?? "");
						const wasInactive = Number(memRow.active ?? 1) === 0 || memRow.deleted_at != null;
						const held = takeActivityLeftByAuthor(db, memRow);
						const { nextActive, nextDeletedAt } = nextReplicatedActivity(payload, held, move);
						const becomesActive = nextActive !== 0 && nextDeletedAt == null;
						// Keep `active` consistent with the tombstone: when the row stays
						// (or becomes) tombstoned, force active=0 so a field-omitting
						// upsert that carries active=1 cannot resurrect a deleted memory
						// (read paths filter on active=1).
						const writtenActive = nextDeletedAt != null ? 0 : nextActive;
						// Base the vector decision on the FINAL persisted state, not the
						// raw payload: a row that stays (or becomes) tombstoned — active=0
						// or deleted_at set — must have its embeddings removed, not
						// re-upserted (the vector queue lets an upsert cancel a pending
						// delete, which would leave a deleted memory searchable).
						const shouldDeleteVectors = nextDeletedAt != null || writtenActive === 0;
						const shouldQueueVectorUpsert =
							!shouldDeleteVectors && (contentChanged || (wasInactive && becomesActive));

						releaseCollidingDedupKey(db, Number(memRow.id), payload, writtenActive);
						d.update(schema.memoryItems)
							.set({
								rev: op.clock_rev,
								...updatedCopyColumns(payload, op.clock_updated_at, {
									active: writtenActive,
									deletedAt: nextDeletedAt,
									scopeId: inboundWriteScope(move, op),
								}),
								...storedAuthor(db, op, options.authorCheck?.evidenceOf(op), metaObj),
							})
							// Only the row whose clock was compared: another copy under the same
							// import key may hold a newer revision.
							.where(eq(schema.memoryItems.id, memRow.id))
							.run();
						settleInboundCopy(db, op, { memoryId: memRow.id, payload, options, move, update });
						if (shouldDeleteVectors) queueVectorDelete(Number(memRow.id));
						else if (shouldQueueVectorUpsert) queueVectorUpsert(Number(memRow.id));
					} else {
						// Insert new memory item — skip if malformed
						const payload = newCopyPayload(db, op, { target, options }, result.errors);
						if (!payload) {
							result.skipped++;
							continue;
						}
						redactMemoryFields(payload, activeScanner);
						const replicatedProject =
							typeof payload.project === "string" && payload.project.trim()
								? payload.project.trim()
								: null;
						const sessionId = replicationSession(db, d, op, payload, replicatedProject);
						const metaObj = inboundMemoryMetadata(db, op, payload, move);
						const insertedRows = d
							.insert(schema.memoryItems)
							.values({
								session_id: sessionId,
								...newCopyColumns(payload, op, {
									active: payload.active != null ? Number(payload.active) : 1,
									deletedAt: payload.deleted_at,
									scopeId: inboundWriteScope(move, op),
								}),
								...storedAuthor(db, op, options.authorCheck?.evidenceOf(op), metaObj),
							})
							.returning({ id: schema.memoryItems.id })
							.all();
						const insertedId = Number(insertedRows[0]?.id ?? 0);
						settleInboundCopy(db, op, { memoryId: insertedId, payload, options, move });
						if (payload.deleted_at != null || Number(payload.active ?? 1) === 0) {
							queueVectorDelete(insertedId);
						} else {
							queueVectorUpsert(insertedId);
						}
					}
				} else if (op.op_type === "delete") {
					const existingForDelete = d
						.select({
							id: schema.memoryItems.id,
							rev: schema.memoryItems.rev,
							updated_at: schema.memoryItems.updated_at,
							metadata_json: schema.memoryItems.metadata_json,
							active: schema.memoryItems.active,
							deleted_at: schema.memoryItems.deleted_at,
						})
						.from(schema.memoryItems)
						.where(inboundCopyPredicate(op, target))
						.limit(1)
						.get();

					if (existingForDelete) {
						if (!acceptsReplicatedDelete(op, existingForDelete)) {
							result.conflicts++;
							insertReplicationOpRow(d, op);
							continue;
						}
						deleteReplicatedCopy(db, d, { op, move, copy: existingForDelete });
						queueVectorDelete(Number(existingForDelete.id));
						deleteFurtherCopies(db, d, op, target).forEach(queueVectorDelete);
					} else {
						// import_key not found: record the delete as a tombstone for
						// future resolution, but it mutated nothing — count it as
						// skipped rather than applied.
						recordAppliedOp(db, op, options, move);
						result.skipped++;
						continue;
					}
				} else {
					// An op type this version cannot apply. Recording its id would mark the id
					// applied, so a peer that knew a future op's id could suppress that op here.
					result.skipped++;
					continue;
				}

				recordAppliedOp(db, op, options, move);
				result.applied++;
			} catch (err) {
				rollbackReplicationOp(db, result, opVectorWork);
				result.errors.push(`op ${op.op_id}: ${err instanceof Error ? err.message : String(err)}`);
			} finally {
				finishReplicationOp(db, result, effects, op.op_id);
			}
		}
	});

	return completeAppliedReplicationOps(applyAll, result, upsertMemoryIds, deleteMemoryIds);
}

/** Deletes the other copies that a deletion removes, and gives their row IDs. */
function deleteFurtherCopies(
	db: Database,
	d: ReturnType<typeof drizzle>,
	op: ReplicationOp,
	{ move, alsoDeletedIds = [] }: InboundTarget,
): number[] {
	const copies = d
		.select()
		.from(schema.memoryItems)
		.where(inArray(schema.memoryItems.id, [...alsoDeletedIds]))
		.all();
	for (const copy of copies) deleteReplicatedCopy(db, d, { op, move, copy });
	return copies.map(({ id }) => id);
}

/** Marks a stored copy deleted at the op's revision. */
function deleteReplicatedCopy(
	db: Database,
	d: ReturnType<typeof drizzle>,
	{
		op,
		move,
		copy,
	}: {
		op: ReplicationOp;
		move: MoveArrivalPlan | null;
		copy: Pick<
			MemoryItemRow,
			"id" | "active" | "deleted_at" | "rev" | "updated_at" | "metadata_json"
		>;
	},
): void {
	const { deleted_at } = takeActivityLeftByAuthor(db, copy);
	const metadata = inboundDeleteMetadata(db, op, copy.metadata_json, move);
	d.update(schema.memoryItems)
		.set({
			active: 0,
			deleted_at: deleted_at ?? (op.clock_updated_at || new Date().toISOString()),
			rev: op.clock_rev,
			updated_at: op.clock_updated_at,
			metadata_json: toJson(metadata),
			scope_id: sql`COALESCE(${inboundWriteScope(move, op)}, ${schema.memoryItems.scope_id})`,
		})
		.where(eq(schema.memoryItems.id, copy.id))
		.run();
}

function completeAppliedReplicationOps(
	applyAll: { immediate: () => void },
	result: ApplyResult,
	upsertMemoryIds: Set<number>,
	deleteMemoryIds: Set<number>,
): ApplyResult {
	applyAll.immediate();
	result.vectorWork = {
		upsertMemoryIds: [...upsertMemoryIds],
		deleteMemoryIds: [...deleteMemoryIds],
	};
	return result;
}

function rejectedInboundBatch(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	options: CheckedApplyOptions,
): ApplyResult | null {
	const validation = options.inboundScopeValidation;
	// These hold for every apply, whatever capability or validation mode was negotiated.
	const sender = cleanText(validation?.peerDeviceId ?? options.activityPeerDeviceId);
	if (options.senderChanged) {
		const refusals = ops.map((op) => inboundScopeRejection(op, "sender_not_member", sender, null));
		const result = inboundRejectionResult(db, refusals);
		// Without a change to reject, the sender would take the result for a success.
		if (ops.length === 0) result.errors.push("rejected — sender_not_member");
		return result;
	}
	const structural = [
		...unsupportedEntityRejections(ops, sender),
		...(sender ? localOnlyRowRejections(db, ops, localDeviceId, sender) : []),
	];
	if (structural.length > 0) return inboundRejectionResult(db, structural);
	if (!validation) return null;
	const rejected = rejectUnretiredScopeFailures(db, ops, localDeviceId, validation);
	if (rejected) return rejected;
	const senderRejections = inboundSenderRejections(db, ops, localDeviceId, validation);
	if (senderRejections.length > 0) return inboundRejectionResult(db, senderRejections);
	return null;
}

/** Op types the apply dispatches on, all of which write memory rows. */
const MEMORY_WRITE_OP_TYPES = new Set([
	"upsert",
	"delete",
	REASSIGN_SCOPE_OP_TYPE,
	ACCESS_CLEANUP_OP_TYPE,
]);

/**
 * The apply handles these op types only for memory rows, and would treat any
 * other entity as one. Such an op is refused before dispatch. Other op types
 * are skipped without a write.
 */
function unsupportedEntityRejections(
	ops: ReplicationOp[],
	sender: string | null,
): InboundScopeRejection[] {
	return ops
		.filter((op) => MEMORY_WRITE_OP_TYPES.has(op.op_type) && op.entity_type !== "memory_item")
		.map((op) => inboundScopeRejection(op, "scope_mismatch", sender, null));
}

/** A reserved Space stays local even where a coordinator's Space replaced the record of it. */
function isLocalOnlyScope(db: Database, scopeId: string | null): boolean {
	const scope = cleanText(scopeId);
	if (!scope || isReservedSpaceId(scope)) return true;
	const row = db
		.prepare("SELECT authority_type FROM replication_scopes WHERE scope_id = ?")
		.get(scope) as { authority_type: string | null } | undefined;
	return row?.authority_type === "local";
}

/**
 * A local-only row is a replica the sender originated: this device recorded no
 * creation of it, and its stored origin names the sender, not this device or
 * the literal local label. Cleanup notices apply the same test.
 */
function senderOriginatedReplica(
	db: Database,
	importKey: string,
	origin: string | null,
	sender: { deviceId: string; localDeviceId: string },
): boolean {
	const stored = cleanText(origin);
	if (!stored || stored !== sender.deviceId) return false;
	if (stored === sender.localDeviceId || stored === "local") return false;
	return !hasRecordedLocalCreation(db, importKey);
}

/**
 * Rows in the local default scope or a local scope never sync. A peer may change such a row
 * only when it is the peer's own replica, as in moving a memory it shared before scopes existed.
 * A row this device created is never changed. These are the copies of a memory a sender's op
 * must leave alone.
 */
function protectedLocalCopyIds(
	db: Database,
	importKey: string,
	sender: { deviceId: string; localDeviceId: string },
): number[] {
	const rows = db
		.prepare("SELECT id, scope_id, origin_device_id FROM memory_items WHERE import_key = ?")
		.all(importKey) as Array<{
		id: number;
		scope_id: string | null;
		origin_device_id: string | null;
	}>;
	return rows
		.filter(
			(row) =>
				isLocalOnlyScope(db, row.scope_id) &&
				!senderOriginatedReplica(db, importKey, row.origin_device_id, sender),
		)
		.map((row) => row.id);
}

/**
 * An update or delete matches rows by import key, and the apply skips the protected copies, so
 * those ops change only the other copies. A move targets one copy, so a move whose copy is
 * protected is refused instead.
 */
function localOnlyRowRejections(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	sender: string,
): InboundScopeRejection[] {
	const rejections: InboundScopeRejection[] = [];
	for (const op of ops) {
		if (!MEMORY_WRITE_OP_TYPES.has(op.op_type) || op.op_type === ACCESS_CLEANUP_OP_TYPE) continue;
		// The apply skips these without a write.
		if (op.device_id === localDeviceId || opWasRecorded(db, op)) continue;
		if (retirementBlocksMemoryOp(db, op) || opInWithdrawnScope(db, op)) continue;
		const move = projectMoveOpPlan(db, op, sender);
		if (move?.copyId == null) continue;
		const protectedIds = protectedLocalCopyIds(db, op.entity_id, {
			deviceId: sender,
			localDeviceId,
		});
		// The rejection names only the op's own scope, so it never reveals where the row is stored.
		if (protectedIds.includes(move.copyId))
			rejections.push(
				inboundScopeRejection(op, "sender_not_member", sender, cleanText(op.scope_id)),
			);
	}
	return rejections;
}

/**
 * Every scope whose rows an inbound op changes: its own, and the scope of every
 * row here with the same import key, since an update
 * or delete matches rows by import key alone. A scope the sender, as the
 * memory's verified source, retired the memory from is left out: its copy may
 * still be moved to where the source now writes it. A cleanup notice follows
 * its own origin rule instead.
 */
/**
 * The scopes whose rows an inbound op from `senderId` would change, which the sender must be
 * proven in: the op's own scope and every scope holding a stored copy of its memory that the
 * sender has not already retired. The pull path and the push route both use this.
 * The opt-in legacy fence includes all stored copies until cross-source receipts are checked.
 */
export function scopesWrittenByInboundOp(
	db: Database,
	op: ReplicationOp,
	senderId: string,
	{
		includeAllStoredScopes = false,
		skipStoredScope,
	}: {
		includeAllStoredScopes?: boolean;
		/** A stored copy's Space the apply leaves alone, such as one the sender may not write. */
		skipStoredScope?: (scopeId: string) => boolean;
	} = {},
): string[] {
	if (op.op_type === ACCESS_CLEANUP_OP_TYPE) return [];
	// A move's op scope is its new scope on the new side and its old scope on the old side.
	// The other scope counts only through a copy stored there, below: a device in the
	// destination may not know the older scope, and the old side writes nothing new.
	const scopes = new Set([cleanText(op.scope_id) ?? ""]);
	const move = projectMoveOpPlan(db, op, senderId);
	if (move) {
		scopes.add(move.scopeId);
		if (move.copyScopeId !== null) scopes.add(move.copyScopeId);
		if (!includeAllStoredScopes) return [...scopes];
	}
	const existing = db
		.prepare("SELECT DISTINCT scope_id FROM memory_items WHERE import_key = ?")
		.pluck()
		.all(op.entity_id) as Array<string | null>;
	for (const scopeId of existing) {
		const stored = cleanText(scopeId) ?? DEFAULT_SYNC_SCOPE_ID;
		if (scopes.has(stored) || skipStoredScope?.(stored)) continue;
		if (includeAllStoredScopes || !scopeRetiredBySender(db, op.entity_id, stored, senderId))
			scopes.add(stored);
	}
	return [...scopes];
}

function scopeRetiredBySender(
	db: Database,
	entityId: string,
	scopeId: string,
	senderId: string,
): boolean {
	if (!hasMemoryScopeRetirement(db, entityId)) return false;
	return Boolean(
		db
			.prepare(`SELECT 1 FROM memory_scope_retirements
			 WHERE entity_id = ? AND retired_scope_id = ? AND source_device_id = ?`)
			.get(entityId, scopeId, senderId),
	);
}

/**
 * Why the sender may not change rows in this scope, or null. The sender needs
 * effective authorization with a retained proof for its pinned key, as the
 * serving routes require of a pushing peer. The local default and local
 * scopes have their own checks above, and this device's checks are unchanged.
 */
function inboundSenderScopeFailure(
	db: Database,
	scopeId: string,
	sender: { deviceId: string; binding: PinnedKeyBinding },
): InboundScopeRejectionReason | null {
	if (scopeId === DEFAULT_SYNC_SCOPE_ID) return null;
	if (!scopeId) return "missing_scope";
	const { deviceId, binding: key } = sender;
	// The apply skips an op in a Space this device left before it writes anything.
	const denials = refusals(spaceDecision(db, { deviceId, scopeId, key }), ["left_here"]);
	const [denial] = denials;
	if (!denial || denial === "kept_local") return null;
	if (denials.includes("unknown_authority")) return "missing_scope";
	const outdated = ["revoked", "older_epoch", "space_inactive"].includes(denial);
	return outdated || denials.includes("space_unknown") ? "stale_epoch" : "sender_not_member";
}

/**
 * What binds the sender's proofs to its pin, or null when the pairing has gone,
 * changed since admission, or holds neither a key nor a fingerprint.
 */
function admittedSenderKey(
	db: Database,
	deviceId: string,
	pinnedFingerprint: string | undefined,
): PinnedKeyBinding | null {
	const pin = db
		.prepare("SELECT pinned_fingerprint, public_key FROM sync_peers WHERE peer_device_id = ?")
		.get(deviceId) as { pinned_fingerprint: string | null; public_key: string | null } | undefined;
	if (!pin) return null;
	if (pinnedFingerprint !== undefined && pin.pinned_fingerprint !== pinnedFingerprint) return null;
	return pinnedKeyBinding(pin);
}

/**
 * Applies to every inbound batch from a peer, whatever capability or
 * validation mode the exchange negotiated: the sender must still be paired
 * as admitted and be authorized for every scope each op would change.
 */
function inboundSenderRejections(
	db: Database,
	ops: ReplicationOp[],
	localDeviceId: string,
	options: InboundScopeValidationOptions,
): InboundScopeRejection[] {
	const expectedPeer = cleanText(options.peerDeviceId);
	const rejections: InboundScopeRejection[] = [];
	// This pass only reads, so one sender's answer for one scope holds for the whole batch.
	// A full check can take hundreds of milliseconds on a large store, and a batch can hold
	// thousands of ops for the same scope.
	const answers = new Map<string, InboundScopeRejectionReason | null>();
	const scopeFailure = (
		scopeId: string,
		sender: { deviceId: string; binding: PinnedKeyBinding },
	) => {
		const cacheKey = `${sender.deviceId}\u0000${scopeId}`;
		if (!answers.has(cacheKey))
			answers.set(cacheKey, inboundSenderScopeFailure(db, scopeId, sender));
		return answers.get(cacheKey) ?? null;
	};
	for (const op of ops) {
		if (!expectedPeer && op.device_id === localDeviceId) continue;
		if (retirementBlocksMemoryOp(db, op) || opInWithdrawnScope(db, op)) continue;
		const senderId = expectedPeer ?? cleanText(op.device_id) ?? "";
		const key = admittedSenderKey(db, senderId, options.pinnedFingerprint);
		const failure = key
			? opSenderFailure(db, op, { deviceId: senderId, binding: key }, { options, scopeFailure })
			: { scopeId: null, reason: "sender_not_member" as const };
		if (failure?.reason)
			rejections.push(inboundScopeRejection(op, failure.reason, senderId, failure.scopeId));
	}
	return rejections;
}

/**
 * The first Space an op would change that its sender may not write, with the reason. The apply
 * leaves copies in Spaces the sender may no longer write alone, or skips the op
 * (copiesOutsideSenderSpaces), so those don't refuse the batch.
 */
function opSenderFailure(
	db: Database,
	op: ReplicationOp,
	sender: { deviceId: string; binding: PinnedKeyBinding },
	batch: {
		options: InboundScopeValidationOptions;
		scopeFailure: (
			scopeId: string,
			sender: { deviceId: string; binding: PinnedKeyBinding },
		) => InboundScopeRejectionReason | null;
	},
): { scopeId: string; reason: InboundScopeRejectionReason | null } | undefined {
	const left = copiesOutsideSenderSpaces(db, op, sender, batch.options).scopes;
	return scopesWrittenByInboundOp(db, op, sender.deviceId, {
		skipStoredScope: (scopeId) => left.has(scopeId),
	})
		.map((scopeId) => ({ scopeId, reason: batch.scopeFailure(scopeId, sender) }))
		.find((check) => check.reason !== null);
}

/** Apply authenticated inbound operations using the caller's scanner and scope policy. */
export function applyPeerReplicationOps(
	store: { db: Database; scanner: SecretScanner },
	ops: ReplicationOp[],
	localDeviceId: string,
	options: ApplyReplicationOpsOptions & { peerDeviceId: string },
): ApplyResult {
	return applyReplicationOps(store.db, ops, localDeviceId, store.scanner, {
		...options,
		activityPeerDeviceId: options.peerDeviceId,
		activitySource: "inbound",
	});
}

/** A deletion keeps only its own fields, because a peer can send it with the memory's text. */
function loggedPayload(op: ReplicationOp): string | null {
	const payload = op.op_type === "delete" ? parsePayload(op.payload_json) : null;
	return payload ? toJson(deletionFields(payload)) : op.payload_json;
}

/** Logs a received op, unless it is logged already. */
function insertReplicationOpRow(d: ReturnType<typeof drizzle>, op: ReplicationOp): void {
	const { id, logged } = loggedOpId(d.$client, op);
	if (logged) return;
	d.insert(schema.replicationOps)
		.values({
			op_id: id,
			entity_type: op.entity_type,
			entity_id: op.entity_id,
			op_type: op.op_type,
			payload_json: loggedPayload(op),
			clock_rev: op.clock_rev,
			clock_updated_at: op.clock_updated_at,
			clock_device_id: op.clock_device_id,
			device_id: op.device_id,
			created_at: op.created_at,
			scope_id: op.scope_id ?? null,
		})
		.onConflictDoNothing()
		.run();
}

/**
 * Clears a received row's dedup key when the update about to apply would make it active
 * beside another active row of its session with the same kind, visibility, workspace and
 * key, which the same-session dedup index forbids. Received memories share a session, and
 * the dedup job keys inactive rows without that check, so a revival or a changed kind could
 * otherwise fail on every retry and hold the inbound cursor. The dedup job keys the row
 * again later.
 */
export function releaseCollidingDedupKey(
	db: Database,
	memoryId: number,
	payload: { kind?: unknown; visibility?: unknown; workspace_id?: unknown },
	writtenActive: number,
): void {
	if (writtenActive !== 1) return;
	const value = (field: unknown) => (typeof field === "string" ? field : null);
	db.prepare(
		`UPDATE memory_items SET dedup_key = NULL
		 WHERE id = ? AND dedup_key IS NOT NULL AND EXISTS (
		   SELECT 1 FROM memory_items AS other
		   WHERE other.id <> memory_items.id AND other.active = 1
		     AND other.session_id = memory_items.session_id
		     AND other.kind = COALESCE(?, memory_items.kind)
		     AND other.visibility = COALESCE(?, memory_items.visibility)
		     AND other.workspace_id = COALESCE(?, memory_items.workspace_id)
		     AND other.dedup_key = memory_items.dedup_key)`,
	).run(memoryId, value(payload.kind), value(payload.visibility), value(payload.workspace_id));
}

/**
 * Names the session a received memory was written in: the authoring device, its session
 * there, and the memory's Project. Null when the payload names no session.
 */
function replicationOriginSession(
	op: ReplicationOp,
	payload: { session_id?: unknown },
	project: string | null,
): string | null {
	const deviceId = cleanText(op.device_id);
	const sessionId = payload.session_id;
	if (!deviceId || (typeof sessionId !== "number" && typeof sessionId !== "string")) return null;
	if (String(sessionId).trim() === "") return null;
	return `${deviceId}:${String(sessionId).trim()}:${project ?? ""}`;
}

/**
 * The session to file a received memory under. Memories from the same session on
 * the authoring device share one local session, as snapshot bootstrap shares one per
 * Project. A memory whose payload names no session gets a session of its own.
 */
function replicationSession(
	db: Database,
	d: ReturnType<typeof drizzle>,
	op: ReplicationOp,
	payload: { session_id?: unknown },
	project: string | null,
): number {
	const createdAt = op.clock_updated_at;
	const originSession = replicationOriginSession(op, payload, project);
	if (originSession) {
		const existing = db
			.prepare(
				// The Project must still match: a session moved to another Project stops collecting.
				`SELECT id FROM sessions WHERE tool_version = 'sync_replication'
				 AND json_valid(metadata_json)
				 AND json_extract(metadata_json, '$.origin_session') = ?
				 AND COALESCE(project, '') = ? LIMIT 1`,
			)
			.pluck()
			.get(originSession, project ?? "") as number | undefined;
		if (existing != null) return existing;
	}
	// Create a new session for replicated data, preserving the source project.
	const now = createdAt || new Date().toISOString();
	const rows = d
		.insert(schema.sessions)
		.values({
			started_at: now,
			project: project ?? null,
			user: "sync",
			tool_version: "sync_replication",
			metadata_json: toJson(
				originSession ? { source: "sync", origin_session: originSession } : { source: "sync" },
			),
		})
		.returning({ id: schema.sessions.id })
		.all();
	const id = rows[0]?.id;
	if (id == null) throw new Error("session insert returned no id");
	return id;
}
