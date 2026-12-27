import { randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import {
	type AttestationOptions,
	attestCoordinatorFree,
	readCoordinatorFreeStatus,
} from "./coordinator-free-attestation.js";
import { deviceHasCoordinatorHistory } from "./coordinator-history.js";
import {
	type CoordinatorSyncConfig,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import { evidenceOfWholeCopy } from "./memory-author-check.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { pairAccepted } from "./pair-acceptance.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { recordReceivedEvidence } from "./received-memory-evidence.js";
import { redactMemoryFields, SecretScanner } from "./secret-scanner.js";
import { recordSentPerson } from "./sent-memory-person.js";
import { type AuthorColumns, checkedAuthor } from "./stored-memory-author.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	type ApplyReplicationOpsOptions,
	type ApplyResult,
	applyReplicationOps,
	type CoordinatorFreeOutboundRules,
	DEFAULT_SYNC_SCOPE_ID,
	filterReplicationOpsForSyncWithStatus,
	getSyncResetState,
	keepWriterStatement,
	opsStillSendableToPeer,
	replicationOpRequiresPersonalScopeAuthorization,
	syncProjectAllowed,
	syncVisibilityAllowed,
	takeOutRefusedChanges,
} from "./sync-replication.js";
import { recordSyncTransferReceipts } from "./sync-transfer-activity.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";
import { noteRefusedBatch, recordingUnapplied } from "./unapplied-changes.js";
import { queueVectorBackfillForIncrementalSync } from "./vector-migration.js";

/*
 * Sync without a coordinator between devices paired with `sync pair`. It carries only memories
 * this device created that are shared and in the local-default scope, and only over a channel
 * that authenticated the peer's pinned key. Each side decides from its own state alone. The
 * other side's consent only saves sending what it would refuse.
 */

/** Names the lane in channel requests and status. */
export const COORDINATOR_FREE_LANE = "coordinator_free_v1";

/**
 * Sent by each side inside the authenticated channel to say its own person accepted this
 * pairing. A device that predates the confirmation neither sends nor reads it. It can only
 * withhold: each side still requires its own acceptance.
 */
export const COORDINATOR_FREE_PAIR_ACCEPTED_FIELD = "pair_accepted";
/** The pull and push cursors' key in replication_cursors_v2, apart from the default stream. */
export const COORDINATOR_FREE_CURSOR_SCOPE = "coordinator-free-lane";
export const COORDINATOR_FREE_RECOVERY_UNAVAILABLE = "coordinator_free_recovery_unavailable";
/** Names the current-state snapshot in lane status. Both devices must offer it to use it. */
export const COORDINATOR_FREE_SNAPSHOT = "coordinator_free_snapshot_v1";

import {
	hasSnapshotReceipt,
	keepRecentSnapshotReceipts,
	recordSnapshotReceipt,
} from "./coordinator-free-snapshot-state.js";

export {
	type CoordinatorFreeSnapshotDirection,
	type CoordinatorFreeSnapshotState,
	readCoordinatorFreeSnapshot,
	saveCoordinatorFreeSnapshot,
} from "./coordinator-free-snapshot-state.js";

/**
 * Where a snapshot of this device's current state leaves off: its newest op, or the retained
 * floor when every op was pruned, so ops continue from a position the device still serves.
 */
export function latestLocalOpCursor(db: Database, localDeviceId: string): string | null {
	const cursor = db
		.prepare(`SELECT created_at || '|' || op_id FROM replication_ops WHERE device_id = ?
			ORDER BY created_at DESC, op_id DESC LIMIT 1`)
		.pluck()
		.get(localDeviceId);
	if (typeof cursor === "string") return cursor;
	return getSyncResetState(db).retained_floor_cursor;
}

/**
 * Where the ops continue once a snapshot of this device's state completes: the start of the
 * millisecond of its newest op. An op ID is random, so an op committed after the snapshot was
 * read can share that millisecond and still sort before the newest op. Ops already covered by
 * the snapshot are sent again and skipped by the peer as ones it already has. The cursor never
 * moves before the retained floor, which the peer couldn't continue from.
 */
export function snapshotResumeCursor(db: Database, localDeviceId: string): string | null {
	const latest = latestLocalOpCursor(db, localDeviceId);
	const separator = latest?.indexOf("|") ?? -1;
	if (latest == null || separator < 0) return latest;
	const bucket = latest.slice(0, separator + 1);
	const floor = getSyncResetState(db).retained_floor_cursor;
	return floor != null && floor > bucket ? floor : bucket;
}

export type CoordinatorFreeIneligibility =
	| "channel_not_authenticated"
	| "coordinator_configured"
	| "store_not_standalone"
	| "peer_not_explicitly_paired"
	| "peer_has_coordinator_history"
	| "peer_not_accepted";

export type CoordinatorFreeEligibility =
	| { eligible: true }
	| { eligible: false; reason: CoordinatorFreeIneligibility };

interface PeerRow {
	pinned_fingerprint: string | null;
	public_key: string | null;
	explicit_pairing_fingerprint: string | null;
	discovered_via_coordinator_id: string | null;
	discovered_via_group_id: string | null;
	pending_bootstrap_grant_id: string | null;
	trust_provenance: string | null;
}

/** A peer paired with `sync pair` whose pinned key no coordinator vouched for. */
export function explicitlyPaired(db: Database, peerDeviceId: string): boolean {
	const peer = db
		.prepare(`SELECT pinned_fingerprint, public_key, explicit_pairing_fingerprint,
			discovered_via_coordinator_id, discovered_via_group_id, pending_bootstrap_grant_id,
			trust_provenance FROM sync_peers WHERE peer_device_id = ?`)
		.get(peerDeviceId) as PeerRow | undefined;
	if (!peer?.pinned_fingerprint || !peer.public_key) return false;
	if (fingerprintPublicKey(peer.public_key) !== peer.pinned_fingerprint) return false;
	if (peer.explicit_pairing_fingerprint !== peer.pinned_fingerprint) return false;
	return (
		peer.discovered_via_coordinator_id === null &&
		peer.discovered_via_group_id === null &&
		peer.pending_bootstrap_grant_id === null &&
		peer.trust_provenance === null
	);
}

/** A configured coordinator closes the coordinator-free lane. */
export function coordinatorConfigured(config: CoordinatorSyncConfig): boolean {
	return (
		config.syncCoordinatorUrl.trim() !== "" ||
		config.syncCoordinatorGroup.trim() !== "" ||
		config.syncCoordinatorGroups.some((group) => group.trim() !== "")
	);
}

/**
 * Whether this device may exchange memories with the peer without a coordinator. A store that
 * was never attested is attested here when nothing rules it out.
 */
export function coordinatorFreeEligibility(
	db: Database,
	input: {
		peerDeviceId: string;
		channelAuthenticated: boolean;
		keysDir?: string;
		config?: CoordinatorSyncConfig;
	},
): CoordinatorFreeEligibility {
	if (!input.channelAuthenticated) return { eligible: false, reason: "channel_not_authenticated" };
	if (coordinatorConfigured(input.config ?? readCoordinatorSyncConfig()))
		return { eligible: false, reason: "coordinator_configured" };
	const options = { keysDir: input.keysDir };
	let status = readCoordinatorFreeStatus(db, options);
	if (status === "unattested") status = attestCoordinatorFree(db, options);
	if (status !== "standalone") return { eligible: false, reason: "store_not_standalone" };
	if (!explicitlyPaired(db, input.peerDeviceId))
		return { eligible: false, reason: "peer_not_explicitly_paired" };
	if (deviceHasCoordinatorHistory(db, input.peerDeviceId))
		return { eligible: false, reason: "peer_has_coordinator_history" };
	if (!pairAccepted(db, input.peerDeviceId))
		return { eligible: false, reason: "peer_not_accepted" };
	return { eligible: true };
}

/** The pairing an exchange was authorized under, and whether its work writes. */
export interface AcceptedPairing {
	peerDeviceId: string;
	/** Fingerprint of the key the channel authenticated. */
	fingerprint: string;
	/** Read before the exchange's first check, so a pairing made again since doesn't match. */
	instanceId: string | null;
	access: "read" | "write";
}

export class PairingChangedError extends Error {
	constructor() {
		super("coordinator_free_pairing_changed");
	}
}

function pairingStillHolds(db: Database, pairing: AcceptedPairing): boolean {
	const { peerDeviceId, fingerprint, instanceId } = pairing;
	if (instanceId === null || readPairingInstanceId(db, peerDeviceId) !== instanceId) return false;
	const pinned = db
		.prepare("SELECT pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?")
		.pluck()
		.get(peerDeviceId);
	return (
		pinned === fingerprint &&
		explicitlyPaired(db, peerDeviceId) &&
		!deviceHasCoordinatorHistory(db, peerDeviceId) &&
		pairAccepted(db, peerDeviceId)
	);
}

/**
 * Runs `work` in one transaction with a check that the pairing still holds. Another process can
 * change the pairing after an exchange's first check, so nothing is served, applied or marked
 * as sent outside this.
 */
export function withAcceptedPairing<T>(db: Database, pairing: AcceptedPairing, work: () => T): T {
	const run = db.transaction((): T => {
		if (!pairingStillHolds(db, pairing)) throw new PairingChangedError();
		return work();
	});
	// A refusal inside is recorded once this transaction has ended.
	return recordingUnapplied(db, () => (pairing.access === "write" ? run.immediate() : run()));
}

/** Sync without a coordinator still runs for this store: no coordinator, and never managed. */
export function coordinatorFreeOpen(
	db: Database,
	input: { config?: CoordinatorSyncConfig; attestation?: AttestationOptions } = {},
): boolean {
	if (coordinatorConfigured(input.config ?? readCoordinatorSyncConfig())) return false;
	const status = readCoordinatorFreeStatus(db, input.attestation);
	// A store with no identity yet, or never attested, is attested on its first such sync.
	return status === "standalone" || status === "unattested" || status === "no_device_identity";
}

/** Pairings that would sync without a coordinator once their person accepts them here. */
export function pairingsAwaitingAcceptance(
	db: Database,
	input: { config?: CoordinatorSyncConfig; keysDir?: string } = {},
): Array<{ peer_device_id: string; name: string | null }> {
	const attestation = { keysDir: input.keysDir };
	if (!coordinatorFreeOpen(db, { config: input.config, attestation })) return [];
	const rows = db
		.prepare("SELECT peer_device_id, name FROM sync_peers ORDER BY name, peer_device_id")
		.all() as Array<{ peer_device_id: string; name: string | null }>;
	return rows.filter(
		({ peer_device_id: peer }) =>
			explicitlyPaired(db, peer) &&
			!deviceHasCoordinatorHistory(db, peer) &&
			!pairAccepted(db, peer),
	);
}

function parsePayload(op: ReplicationOp): Record<string, unknown> | null {
	try {
		const value = JSON.parse(op.payload_json ?? "null") as unknown;
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

interface StoredRow {
	id: number;
	active: number | null;
	deleted_at: string | null;
	scope_id: string | null;
	visibility: string | null;
	origin_device_id: string | null;
}

function storedRows(db: Database, importKey: string): StoredRow[] {
	return db
		.prepare(`SELECT id, active, deleted_at, scope_id, visibility, origin_device_id FROM memory_items
			WHERE import_key = ?`)
		.all(importKey) as StoredRow[];
}

/** A row the lane may carry or change: shared, in local-default, created by `origin`. */
function laneRow(row: StoredRow, origin: string): boolean {
	return (
		row.scope_id === DEFAULT_SYNC_SCOPE_ID &&
		row.visibility === "shared" &&
		row.origin_device_id === origin
	);
}

/** An op that names its origin device as its sender and sits in local-default. */
function fromOriginInLocalDefault(op: ReplicationOp, origin: string): boolean {
	return (
		op.entity_type === "memory_item" &&
		op.device_id === origin &&
		op.clock_device_id === origin &&
		op.scope_id === DEFAULT_SYNC_SCOPE_ID
	);
}

/**
 * A delete from `origin` in local-default, without a payload, as the shared outbound decision
 * sends every deletion. The row it targets must be one `origin` created, which the caller checks.
 */
function laneTombstone(op: ReplicationOp, origin: string): boolean {
	return op.op_type === "delete" && fromOriginInLocalDefault(op, origin) && op.payload_json == null;
}

/** An op the lane may carry from `origin`: a shared upsert or a content-free tombstone. */
function laneOp(op: ReplicationOp, origin: string): boolean {
	return laneUpsert(op, origin) || laneTombstone(op, origin);
}

/** An op that carries a shared local-default memory created by `origin`, as it claims to. */
function laneUpsert(op: ReplicationOp, origin: string): boolean {
	if (op.op_type !== "upsert" || !fromOriginInLocalDefault(op, origin)) return false;
	const payload = parsePayload(op);
	if (!payload || payload.origin_device_id !== origin) return false;
	if (payload.scope_id != null && payload.scope_id !== DEFAULT_SYNC_SCOPE_ID) return false;
	if (!canonicalSharedUpsert(payload) || !fullReplacement(payload)) return false;
	return (
		syncVisibilityAllowed(payload) && !replicationOpRequiresPersonalScopeAuthorization(op, payload)
	);
}

/**
 * A payload that says it is shared in the canonical field, with no fallback to metadata or
 * workspace, and that carries no tombstone. Deletes travel only as content-free tombstones,
 * so an upsert may not hide or delete a memory.
 */
function canonicalSharedUpsert(payload: Record<string, unknown>): boolean {
	if (payload.visibility !== "shared") return false;
	const metadata = payload.metadata_json;
	const metadataVisibility =
		metadata && typeof metadata === "object"
			? (metadata as { visibility?: unknown }).visibility
			: null;
	if (metadataVisibility != null && metadataVisibility !== "shared") return false;
	if (payload.deleted_at != null) return false;
	return payload.active == null || payload.active === 1;
}

/**
 * Every field a memory's body is built from, as the shared outbound decision sends it. Apply
 * keeps a stored field the payload leaves out or sends as null, so an update without them would
 * keep content this device already held and still count as written.
 */
const FULL_UPSERT_FIELDS = [
	"kind",
	"title",
	"subtitle",
	"body_text",
	"narrative",
	"facts",
	"concepts",
	"files_read",
	"files_modified",
	"tags_text",
	"active",
	"deleted_at",
	"visibility",
	"workspace_id",
	"workspace_kind",
	"actor_id",
	"metadata_json",
	"created_at",
	"updated_at",
	"confidence",
	"actor_display_name",
	"origin_source",
	"trust_state",
	"project",
] as const;

/** An upsert that replaces the whole memory: every body field named, and the text present. */
function fullReplacement(payload: Record<string, unknown>): boolean {
	if (!FULL_UPSERT_FIELDS.every((field) => Object.hasOwn(payload, field))) return false;
	return ["kind", "title", "body_text"].every((field) => typeof payload[field] === "string");
}

function projectOf(op: ReplicationOp): string | null {
	const project = parsePayload(op)?.project;
	return typeof project === "string" && project.trim() ? project.trim() : null;
}

export interface CoordinatorFreeOutboundContext {
	localDeviceId: string;
	peerDeviceId: string;
	keysDir?: string;
}

/** The lane's rules as inputs to the shared outbound decision, for one peer. */
export function coordinatorFreeOutboundRules(
	db: Database,
	context: CoordinatorFreeOutboundContext,
): CoordinatorFreeOutboundRules {
	return {
		peerEligible: () =>
			coordinatorFreeEligibility(db, {
				peerDeviceId: context.peerDeviceId,
				channelAuthenticated: true,
				keysDir: context.keysDir,
			}).eligible,
	};
}

/**
 * The ops this device may send the peer, as the shared outbound decision builds them, and the
 * cursor after the window. Content comes from the stored copy each op names, as it is now.
 * Deletes wait for content-free tombstones.
 */
export function coordinatorFreeOutboundOps(
	db: Database,
	ops: ReplicationOp[],
	context: CoordinatorFreeOutboundContext,
): { allowed: ReplicationOp[]; nextCursor: string | null } {
	const [allowed, nextCursor] = filterReplicationOpsForSyncWithStatus(
		db,
		ops,
		context.peerDeviceId,
		{
			localDeviceId: context.localDeviceId,
			keysDir: context.keysDir,
			coordinatorFree: coordinatorFreeOutboundRules(db, context),
		},
	);
	return { allowed, nextCursor };
}

/** The ops of a lane batch that may still go, decided and built right before a request. */
export function coordinatorFreeSendableNow(
	db: Database,
	ops: ReplicationOp[],
	context: CoordinatorFreeOutboundContext,
): ReplicationOp[] {
	return opsStillSendableToPeer(db, ops, context.peerDeviceId, context.localDeviceId, {
		keysDir: context.keysDir,
		coordinatorFree: coordinatorFreeOutboundRules(db, context),
	});
}

export type CoordinatorFreeRejectionReason =
	| "op_not_allowed"
	| "ambiguous_target"
	| "target_not_owned_by_sender";

export interface CoordinatorFreeRejection {
	op_id: string;
	reason: CoordinatorFreeRejectionReason;
}

/**
 * Why each op from the peer may not be applied. Only the peer's own shared local-default
 * memories and content-free tombstones for them may arrive, and an op may change only a stored
 * row the peer created in that state.
 * An import key that matches more than one row here is refused rather than applied to all.
 */
export function coordinatorFreeInboundRejections(
	db: Database,
	ops: ReplicationOp[],
	sender: string,
): CoordinatorFreeRejection[] {
	const rejections: CoordinatorFreeRejection[] = [];
	for (const op of ops) {
		if (!laneOp(op, sender)) {
			rejections.push({ op_id: op.op_id, reason: "op_not_allowed" });
			continue;
		}
		const rows = storedRows(db, op.entity_id);
		if (rows.length > 1) rejections.push({ op_id: op.op_id, reason: "ambiguous_target" });
		else if (rows[0] && !laneRow(rows[0], sender))
			rejections.push({ op_id: op.op_id, reason: "target_not_owned_by_sender" });
	}
	return rejections;
}

export interface CoordinatorFreeApplyResult {
	applied: number;
	skipped: number;
	rejections: CoordinatorFreeRejection[];
	result: ApplyResult | null;
}

/**
 * Applies a batch from the peer, or nothing when any op is refused. Ops for Projects this
 * device holds back from the peer are skipped. The checks, the writes and each accepted row's
 * record of which peer and key it came from share one write transaction, so another process
 * can't add a row between the target check and the write, and the stale-row cleanup keeps
 * exactly the recorded rows.
 */
export function applyCoordinatorFreeOps(
	db: Database,
	ops: ReplicationOp[],
	context: {
		localDeviceId: string;
		peerDeviceId: string;
		peerFingerprint: string;
		pairingInstanceId?: string | null;
		scanner?: SecretScanner;
	},
): CoordinatorFreeApplyResult {
	return applyInboundBatch(db, ops, context);
}

function applyInboundBatch(
	db: Database,
	ops: ReplicationOp[],
	context: ApplyContext,
): CoordinatorFreeApplyResult {
	return recordingUnapplied(db, () => {
		const { checked, ...outcome } = applyInboundTransaction(db, ops, context);
		noteAmbiguousBatch(db, checked, outcome.rejections, context);
		return outcome;
	});
}

/** A batch refused because a change had two possible targets is recorded once, as a whole. */
function noteAmbiguousBatch(
	db: Database,
	ops: ReplicationOp[],
	rejections: CoordinatorFreeRejection[],
	{ peerDeviceId, snapshotId }: ApplyContext,
): void {
	const ambiguous = new Set(
		rejections.filter(({ reason }) => reason === "ambiguous_target").map(({ op_id }) => op_id),
	);
	const path = snapshotId == null ? "paired" : "paired_snapshot";
	noteRefusedBatch(
		db,
		{ peerDeviceId, stream: DEFAULT_SYNC_SCOPE_ID, path },
		ops.filter((op) => ambiguous.has(op.op_id)),
		snapshotId == null ? null : String(snapshotId),
	);
}

function applyInboundTransaction(
	db: Database,
	ops: ReplicationOp[],
	context: ApplyContext,
): CoordinatorFreeApplyResult & { checked: ReplicationOp[] } {
	return db
		.transaction(() => {
			const checked = withoutRefused(db, ops, context);
			const rejections = coordinatorFreeInboundRejections(db, checked, context.peerDeviceId);
			if (rejections.length > 0)
				return { applied: 0, skipped: 0, rejections, result: null, checked };
			const { result, written } = applyEach(db, checked, context);
			recordProvenance(db, written, context);
			// Embeddings follow the rows written, in the same transaction as the writes.
			queueVectorBackfillForIncrementalSync(db, result.vectorWork);
			const { applied, skipped } = result;
			return { applied, skipped, rejections: [], result, checked };
		})
		.immediate();
}

/** The ops left once those that nobody vouches for are taken out. One of another form holds all. */
function withoutRefused(
	db: Database,
	ops: ReplicationOp[],
	context: ApplyContext,
): ReplicationOp[] {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return ops;
	if (!ops.every((op) => laneOp(op, context.peerDeviceId))) return ops;
	const skips = (op: ReplicationOp) => skipsOp(db, op, context);
	return takeOutRefusedChanges(db, { ops }, context.localDeviceId, applyOptions(context), skips)
		.ops;
}

const laneSender = (context: ApplyContext) => ({
	deviceId: context.peerDeviceId,
	fingerprint: context.peerFingerprint,
	pairingInstanceId: context.pairingInstanceId,
});

/**
 * The authenticated sender is the author apply checks tombstones against, and records a snapshot
 * deletion for, as it does for the sender's ops.
 */
const applyOptions = (context: ApplyContext): ApplyReplicationOpsOptions => ({
	activityPeerDeviceId: context.peerDeviceId,
	admittedFingerprint: context.peerFingerprint,
	admittedPairing: context.pairingInstanceId,
	refusedPath: context.snapshotId == null ? "paired" : "paired_snapshot",
});

/**
 * Applies a page of the peer's snapshot. Each item becomes the op its author, the device the
 * channel authenticated, would send, under a one-off ID. Items already applied from this
 * snapshot in this pairing are skipped by their receipt: sender, snapshot, key and revision.
 * Every rule an op from the peer follows applies, all or nothing for the page.
 */
export function applyCoordinatorFreeSnapshot(
	db: Database,
	items: unknown[],
	context: {
		localDeviceId: string;
		peerDeviceId: string;
		peerFingerprint: string;
		pairingInstanceId?: string | null;
		snapshotId: string;
		scanner?: SecretScanner;
	},
): CoordinatorFreeApplyResult {
	if (!items.every(wellFormedSnapshotItem)) throw new SnapshotItemError();
	const ops = items.map((item) => snapshotItemOp(item, context.peerDeviceId));
	return applyInboundBatch(db, ops, context);
}

/** A page that holds an item that isn't a well-formed snapshot item. Nothing is applied. */
export class SnapshotItemError extends Error {
	constructor() {
		super("coordinator_free_snapshot_malformed");
	}
}

function wellFormedSnapshotItem(item: unknown): item is SyncMemorySnapshotItem {
	const record = (item ?? {}) as Record<string, unknown>;
	if (typeof record.entity_id !== "string" || !record.entity_id) return false;
	if (!Number.isInteger(record.clock_rev)) return false;
	if (typeof record.clock_updated_at !== "string" || typeof record.clock_device_id !== "string")
		return false;
	if (record.op_type === "delete") return true;
	return record.op_type === "upsert" && typeof record.payload_json === "string";
}

/** A snapshot item as an op from its sender, with a one-off ID and no content for a deletion. */
function snapshotItemOp(item: SyncMemorySnapshotItem, sender: string): ReplicationOp {
	return {
		op_id: `coordinator-free-snapshot:${randomUUID()}`,
		entity_type: "memory_item",
		entity_id: item.entity_id,
		op_type: item.op_type,
		payload_json: item.op_type === "delete" ? null : item.payload_json,
		clock_rev: item.clock_rev,
		clock_updated_at: item.clock_updated_at,
		clock_device_id: item.clock_device_id,
		device_id: sender,
		created_at: item.clock_updated_at,
		scope_id: DEFAULT_SYNC_SCOPE_ID,
		author_statement: item.author_statement,
	};
}

/** A memory this device forgot stays forgotten until deletes are carried both ways. */
function forgottenHere(db: Database, importKey: string): boolean {
	return storedRows(db, importKey).some((row) => row.active === 0 || row.deleted_at != null);
}

/**
 * Whether to apply this op, read right before it is applied, after the batch's earlier ops: ops
 * for Projects this device holds back from the peer are skipped, and so is an upsert for a memory
 * forgotten here, including by an earlier op in the same batch. An upsert names its Project. A
 * tombstone carries nothing and always reaches a copy held here, so a memory its author deleted
 * doesn't stay because this device excluded its Project since. The batch check already made sure
 * that the copy is the sender's own.
 */
function wantedNow(db: Database, op: ReplicationOp, peerDeviceId: string): boolean {
	if (op.op_type === "delete" && storedRows(db, op.entity_id).length > 0) return true;
	if (!syncProjectAllowed(db, projectOf(op), peerDeviceId)) return false;
	return op.op_type !== "upsert" || !forgottenHere(db, op.entity_id);
}

interface ApplyContext {
	localDeviceId: string;
	peerDeviceId: string;
	peerFingerprint: string;
	/** The pairing the exchange started under. */
	pairingInstanceId?: string | null;
	scanner?: SecretScanner;
	/** Set for a snapshot page from the peer, whose items are tracked by receipt, not op ID. */
	snapshotId?: string;
}

interface ApplyTotals {
	result: ApplyResult;
	written: number[];
}

/**
 * Applies the ops one at a time, so each op's own result shows whether it wrote its row. An op
 * that loses on clock, repeats an applied op or can't be parsed writes nothing and names no row.
 */
function applyEach(db: Database, ops: ReplicationOp[], context: ApplyContext): ApplyTotals {
	const totals: ApplyTotals = {
		result: {
			applied: 0,
			skipped: 0,
			rejected: 0,
			conflicts: 0,
			errors: [],
			rejections: [],
			vectorWork: { upsertMemoryIds: [], deleteMemoryIds: [] },
		},
		written: [],
	};
	if (context.snapshotId != null)
		keepRecentSnapshotReceipts(db, context.peerDeviceId, context.snapshotId);
	for (const op of ops) applyOne(db, op, context, totals);
	return totals;
}

function snapshotReceipt(op: ReplicationOp, context: ApplyContext) {
	return {
		peerDeviceId: context.peerDeviceId,
		snapshotId: String(context.snapshotId),
		importKey: op.entity_id,
		clockRev: op.clock_rev,
	};
}

/**
 * A snapshot item is applied under a one-off op ID that nothing else can hold. Its op row and
 * the transfer receipt apply wrote under that ID are removed again, so snapshot items never
 * enter the op-ID namespace. An applied item is counted as a snapshot item received, as
 * bootstrap counts one, and gets its snapshot receipt. Only an item that changed a row here is
 * known to be applied.
 */
function forgetSnapshotItemOp(
	db: Database,
	op: ReplicationOp,
	context: ApplyContext,
	outcome: { applied: boolean },
): void {
	db.prepare("DELETE FROM replication_ops WHERE op_id = ?").run(op.op_id);
	db.prepare(`DELETE FROM sync_transfer_receipts WHERE peer_device_id = ? AND direction = 'receive'
		AND kind = 'operation' AND transfer_id = ?`).run(context.peerDeviceId, op.op_id);
	if (!outcome.applied) return;
	recordSnapshotReceipt(db, snapshotReceipt(op, context));
	recordSyncTransferReceipts(
		db,
		context.peerDeviceId,
		"receive",
		[coordinatorFreeSnapshotTransferId(op)],
		{ kind: "snapshot" },
	);
}

/**
 * How a snapshot item is counted in transfer activity, sent or received, in the form bootstrap
 * uses: the same item counts once however often it is sent.
 */
export function coordinatorFreeSnapshotTransferId(
	item: Pick<
		ReplicationOp,
		"entity_id" | "op_type" | "clock_rev" | "clock_updated_at" | "clock_device_id"
	>,
): string {
	return JSON.stringify([
		DEFAULT_SYNC_SCOPE_ID,
		item.entity_id,
		item.op_type,
		item.clock_rev,
		item.clock_updated_at,
		item.clock_device_id,
	]);
}

function skipsOp(db: Database, op: ReplicationOp, context: ApplyContext): boolean {
	const received =
		context.snapshotId != null && hasSnapshotReceipt(db, snapshotReceipt(op, context));
	return received || !wantedNow(db, op, context.peerDeviceId);
}

function applyOne(db: Database, op: ReplicationOp, context: ApplyContext, totals: ApplyTotals) {
	const total = totals.result;
	const snapshot = context.snapshotId != null;
	if (skipsOp(db, op, context)) {
		total.skipped += 1;
		return;
	}
	const { localDeviceId, scanner } = context;
	const result = applyReplicationOps(db, [op], localDeviceId, scanner, applyOptions(context));
	if (snapshot) forgetSnapshotItemOp(db, op, context, { applied: result.applied > 0 });
	if (result.rejected > 0 || result.errors.length > 0) throw new LaneApplyError(result);
	total.applied += result.applied;
	total.skipped += result.skipped;
	total.conflicts += result.conflicts;
	total.vectorWork.upsertMemoryIds.push(...result.vectorWork.upsertMemoryIds);
	total.vectorWork.deleteMemoryIds.push(...result.vectorWork.deleteMemoryIds);
	if (result.applied === 0) return;
	const id = db
		.prepare(
			"SELECT id FROM memory_items WHERE import_key = ? AND origin_device_id = ? AND scope_id = ?",
		)
		.pluck()
		.get(op.entity_id, context.peerDeviceId, DEFAULT_SYNC_SCOPE_ID);
	if (typeof id !== "number") return;
	if (op.op_type === "upsert") {
		const evidence = evidenceOfWholeCopy(db, op.entity_id, {
			localDeviceId,
			sender: laneSender(context),
		});
		const author = checkedAuthor(db, op.entity_id, evidence);
		const sent = replaceRetainedFields(db, id, op, { author, scanner: context.scanner });
		if (evidence) {
			recordSentPerson(db, id, sent);
			recordReceivedEvidence(db, id, evidence);
		}
		// Again, now that the fields apply had kept from the earlier version are gone.
		keepWriterStatement(db, id, op, {
			senderDeviceId: context.peerDeviceId,
			scopeId: DEFAULT_SYNC_SCOPE_ID,
		});
	}
	totals.written.push(id);
}

/**
 * Sets the fields that apply keeps from the stored row when an update leaves them empty, so a
 * lane upsert replaces the whole memory and its row can't keep content the peer didn't send.
 * They are scanned for secrets as apply scans them.
 */
function replaceRetainedFields(
	db: Database,
	memoryId: number,
	op: ReplicationOp,
	{
		author,
		scanner = new SecretScanner(),
	}: { author: Partial<AuthorColumns>; scanner?: SecretScanner },
): { actorId: unknown; metadata: unknown } {
	const sent = redactMemoryFields({ ...(parsePayload(op) ?? {}) }, scanner).target as Record<
		string,
		unknown
	>;
	const text = (value: unknown) => (typeof value === "string" ? value : null);
	const { actor_id, actor_display_name } = { ...sent, ...author };
	db.prepare(
		`UPDATE memory_items SET confidence = ?, tags_text = ?, actor_id = ?, actor_display_name = ?,
		 workspace_id = ?, workspace_kind = ?, origin_source = ?, trust_state = ?, project = ?
		 WHERE id = ?`,
	).run(
		typeof sent.confidence === "number" ? sent.confidence : null,
		text(sent.tags_text)?.trim() ?? "",
		text(actor_id),
		text(actor_display_name),
		text(sent.workspace_id),
		text(sent.workspace_kind),
		text(sent.origin_source),
		text(sent.trust_state),
		text(sent.project)?.trim() || null,
		memoryId,
	);
	return { actorId: sent.actor_id, metadata: sent.metadata_json };
}

/** Rolls the batch back; the caller holds its cursor. */
export class LaneApplyError extends Error {
	constructor(readonly result: ApplyResult) {
		super("coordinator_free_apply_failed");
	}
}

/**
 * Rows that arrived from their origin device over sync without a coordinator. The trigger drops
 * a record with its row, so a later row that reuses the ID never inherits it.
 */
const REPLICAS_SQL = `
CREATE TABLE IF NOT EXISTS coordinator_free_replicas (
	memory_id INTEGER PRIMARY KEY,
	import_key TEXT NOT NULL,
	peer_device_id TEXT NOT NULL,
	peer_fingerprint TEXT NOT NULL,
	accepted_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS coordinator_free_replicas_follow_row
AFTER DELETE ON memory_items
BEGIN DELETE FROM coordinator_free_replicas WHERE memory_id = OLD.id; END;
`;

/** Records the rows this batch wrote, by row ID, and no others. */
function recordProvenance(
	db: Database,
	memoryIds: number[],
	context: { peerDeviceId: string; peerFingerprint: string },
): void {
	db.exec(REPLICAS_SQL);
	const insert = db.prepare(`INSERT INTO coordinator_free_replicas(memory_id, import_key,
		peer_device_id, peer_fingerprint, accepted_at)
		SELECT id, import_key, ?, ?, ? FROM memory_items WHERE id = ?
		ON CONFLICT(memory_id) DO UPDATE SET peer_fingerprint = excluded.peer_fingerprint,
			accepted_at = excluded.accepted_at`);
	const now = new Date().toISOString();
	for (const id of memoryIds) insert.run(context.peerDeviceId, context.peerFingerprint, now, id);
}
