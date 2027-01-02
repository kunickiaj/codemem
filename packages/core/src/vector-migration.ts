import type { Database as SqliteDatabase } from "better-sqlite3";
import { connectForWrite, isEmbeddingDisabled, loadSqliteVec, resolveDbPath } from "./db.js";
import {
	DEFAULT_EMBEDDING_VECTOR_IDENTITY_LABEL,
	type EmbeddingClient,
	getEmbeddingClient,
	resolveEmbeddingClientVectorIdentityLabel,
	tryResolveEmbeddingVectorIdentityLabel,
} from "./embeddings.js";
import {
	completeMaintenanceJob,
	failMaintenanceJob,
	getMaintenanceJob,
	isTransientSqliteBusy,
	type MaintenanceJobSnapshot,
	updateMaintenanceJob,
} from "./maintenance-jobs.js";
import type { ReplicationVectorWork } from "./sync-replication.js";
import {
	mergeQueuedSyncMemoryIds,
	metadataMemoryIds,
	queueVectorBackfill,
	SYNC_INCREMENTAL_TRIGGER,
	startVectorMigrationJob,
	VECTOR_MODEL_MIGRATION_JOB,
	type VectorBackfillQueueMetadata,
	VectorMigrationJobGenerationError,
} from "./vector-backfill-queue.js";
import { readVectorCorpusFence } from "./vector-corpus-epoch.js";
import {
	prepareVectorCutoverValidation,
	type VectorCutoverValidation,
} from "./vector-cutover-validation.js";
import { resolveVectorLayout } from "./vector-layout.js";
import {
	hasIndexedRowOfOtherModel,
	hasIndexedVectorMetadata,
	vectorMetadataTable,
} from "./vector-metadata-rows.js";
import {
	clearVectorScanMark,
	forgetMarkedMemories,
	markVectorScanNeeded,
	mayHaveVectors,
	readVectorScanMark,
	vectorWorkByCurrentState,
} from "./vector-scan-mark.js";
import { prepareVectorWrites } from "./vector-writes.js";
import {
	backfillVectors,
	findActiveMemoriesMissingVectors,
	findMemoryIdsWithCompleteActiveVectorCoverage,
	findMemoryIdsWithCurrentTargetCoverage,
	pruneStaleCurrentModelVectors,
} from "./vectors.js";

export { VECTOR_MODEL_MIGRATION_JOB } from "./vector-backfill-queue.js";

const LEGACY_DEFAULT_EMBEDDING_MODEL = "Xenova/bge-small-en-v1.5";
const SYNC_BOOTSTRAP_TRIGGER = "sync_bootstrap";

/** Memories that a scan looks at in one pass. Those with complete vectors are passed over. */
const SCAN_PAGE_SIZE = 250;

/**
 * The most memories that wait one by one after a Space is read from its start. Their IDs are stored
 * in one JSON value that is written again for every batch, so beyond this a complete scan is cheaper.
 */
export const MAX_QUEUED_MEMORIES = 5_000;

export interface VectorModelMigrationOptions {
	batchSize?: number;
	intervalMs?: number;
	idleIntervalMs?: number;
	/**
	 * Wall-clock budget for one tick. While work remains, the runner keeps
	 * running batches on the same connection until this much time has passed.
	 * Each batch still commits in its own short write transaction. 0 runs one
	 * batch per tick.
	 */
	tickBudgetMs?: number;
	/** How often an idle runner looks for active memories that have no vectors. */
	coverageGapCheckIntervalMs?: number;
	dbPath?: string;
	signal?: AbortSignal;
}

// Runner uses this cadence after a tick that detected no work. A live
// migration or queued sync work switches back to intervalMs automatically.
const IDLE_INTERVAL_MS = 60_000;
/** Memories without vectors are rare and their repair is not urgent. */
const COVERAGE_GAP_CHECK_INTERVAL_MS = 10 * 60_000;
const COVERAGE_GAP_BATCH = 500;

// Another connection held the write lock past busy_timeout. Retry soon with a
// growing delay instead of treating lock contention as an idle database.
const BUSY_RETRY_BASE_MS = 5_000;
const BUSY_RETRY_MAX_MS = 30_000;
// After this many locked ticks in a row (about 4 minutes), tell the UI why
// catch-up is not moving.
const BUSY_TICKS_BEFORE_LOCK_NOTICE = 10;
const LOCK_WAIT_MESSAGE = "Waiting for the database lock";

function busyRetryDelayMs(consecutiveBusyTicks: number): number {
	const exponent = Math.max(0, consecutiveBusyTicks - 1);
	return Math.min(BUSY_RETRY_MAX_MS, BUSY_RETRY_BASE_MS * 2 ** exponent);
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

// Module-level singleton so the queue writers can nudge the runner out of
// its long idle cadence the moment new incremental/bootstrap work lands.
// Assumes one active runner per process (the viewer serve loop), which
// matches the current deployment model.
let activeRunner: VectorModelMigrationRunner | null = null;

type MemoryRow = { id: number; title: string | null; body_text: string | null };

type MigrationMetadata = VectorBackfillQueueMetadata & {
	source_model?: string | null;
	last_cursor_id?: number;
	processed_embeddable?: number;
	embeddable_total?: number;
	uncovered_target_memories?: number;
	stale_scan_exhausted?: boolean;
	stale_scan_exhausted_max_rowid?: number;
	reconciliation_target_coverage_complete?: boolean;
	cutover_retry_count?: number;
};

function deleteVectorsForMemoryIds(db: SqliteDatabase, memoryIds: number[]): void {
	if (memoryIds.length === 0) return;
	const write = prepareVectorWrites(db);
	db.transaction(() => write({ deleteMemoryIds: memoryIds })).immediate();
}

function sameQueuedSyncWork(a: MigrationMetadata, b: MigrationMetadata): boolean {
	return (
		Number(a.queue_revision ?? 0) === Number(b.queue_revision ?? 0) &&
		JSON.stringify(metadataMemoryIds(a.pending_upsert_memory_ids)) ===
			JSON.stringify(metadataMemoryIds(b.pending_upsert_memory_ids)) &&
		JSON.stringify(metadataMemoryIds(a.pending_delete_memory_ids)) ===
			JSON.stringify(metadataMemoryIds(b.pending_delete_memory_ids))
	);
}

function buildDrainedQueuedSyncMetadata(options: {
	metadata: MigrationMetadata;
	pendingUpsertMemoryIds: number[];
	batchUpsertMemoryIds: number[];
	coveredBatchUpsertMemoryIds: Set<number>;
	client: EmbeddingClient;
	targetModel: string;
	prunedRows: number;
}): MigrationMetadata {
	const targetChanged =
		options.metadata.target_model != null && options.metadata.target_model !== options.targetModel;
	const retainedMetadata: MigrationMetadata = targetChanged
		? {
				trigger: options.metadata.trigger,
				pending_delete_memory_ids: options.metadata.pending_delete_memory_ids,
				pending_upsert_memory_ids: options.metadata.pending_upsert_memory_ids,
				job_generation: options.metadata.job_generation,
				source_model: null,
				last_cursor_id: 0,
				processed_embeddable: 0,
			}
		: options.metadata;
	const retainedBatchUpserts = options.batchUpsertMemoryIds.filter(
		(memoryId) => !options.coveredBatchUpsertMemoryIds.has(memoryId),
	);
	return {
		...retainedMetadata,
		target_model: options.targetModel,
		requested_model: options.client.model,
		requested_revision:
			options.client.identity?.requestedRevision ?? options.client.identity?.revision ?? null,
		removed_stale_rows: Number(options.metadata.removed_stale_rows ?? 0) + options.prunedRows,
		pending_delete_memory_ids: [],
		pending_upsert_memory_ids: [
			...retainedBatchUpserts,
			...options.pendingUpsertMemoryIds.slice(options.batchUpsertMemoryIds.length),
		],
	};
}

function pendingQueuedSyncCount(metadata: MigrationMetadata): number {
	return (
		metadataMemoryIds(metadata.pending_delete_memory_ids).length +
		metadataMemoryIds(metadata.pending_upsert_memory_ids).length
	);
}

/**
 * Incremental sync jobs with queued changes drain a batch and return before the
 * migration batch loop, so the pass never reaches cutover validation.
 */
function drainsQueuedSyncBeforeCutover(metadata: MigrationMetadata): boolean {
	return (
		(metadata.trigger ?? SYNC_INCREMENTAL_TRIGGER) === SYNC_INCREMENTAL_TRIGGER &&
		pendingQueuedSyncCount(metadata) > 0
	);
}

function shouldCompleteIncrementalSync(
	db: SqliteDatabase,
	metadata: MigrationMetadata,
	targetModel: string,
): boolean {
	if (pendingQueuedSyncCount(metadata) > 0) return false;
	if (hasSourceModelVectors(db, targetModel)) return false;
	return (
		(metadata.trigger ?? SYNC_INCREMENTAL_TRIGGER) === SYNC_INCREMENTAL_TRIGGER &&
		!metadata.source_model &&
		!metadata.last_cursor_id &&
		metadata.embeddable_total == null
	);
}

function writeQueuedSyncResult(
	db: SqliteDatabase,
	job: NonNullable<ReturnType<typeof getMaintenanceJob>>,
	metadata: MigrationMetadata,
	targetModel: string,
): { completed: boolean; metadata: MigrationMetadata } {
	if (preservesCancelledMigration(job)) {
		const preservedMetadata: MigrationMetadata = {
			...job.metadata,
			pending_upsert_memory_ids: metadata.pending_upsert_memory_ids,
			pending_delete_memory_ids: metadata.pending_delete_memory_ids,
			queue_revision: metadata.queue_revision,
		};
		updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, { metadata: preservedMetadata });
		return { completed: false, metadata: preservedMetadata };
	}
	const remainingWorkCount = pendingQueuedSyncCount(metadata);
	if (shouldCompleteIncrementalSync(db, metadata, targetModel)) {
		completeMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
			message: "Finished vector catch-up for incremental sync data",
			progressCurrent: 0,
			progressTotal: null,
			metadata,
		});
		return { completed: true, metadata };
	}

	updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
		status: remainingWorkCount > 0 ? "running" : job.status,
		message:
			remainingWorkCount > 0
				? `Queued vector catch-up has ${remainingWorkCount} memory change(s) remaining`
				: job.message,
		progressCurrent: 0,
		progressTotal: null,
		metadata,
	});
	return { completed: false, metadata };
}

type QueuedSyncResult = {
	completed: boolean;
	metadata: MigrationMetadata;
	superseded?: boolean;
	job?: MigrationJob;
};

function pruneCoveredRequeues(
	db: SqliteDatabase,
	metadata: MigrationMetadata,
	covered: Set<number>,
	targetModel: string,
): number {
	const memoryIds = metadataMemoryIds(metadata.pending_upsert_memory_ids).filter((id) =>
		covered.has(id),
	);
	return pruneStaleCurrentModelVectors(db, memoryIds, targetModel);
}

function mergeDrainedQueuedSyncMetadata(
	latest: MigrationMetadata,
	drained: MigrationMetadata,
	covered: Set<number>,
): MigrationMetadata {
	const pendingUpserts = metadataMemoryIds(latest.pending_upsert_memory_ids).filter(
		(id) => !covered.has(id),
	);
	return {
		...drained,
		...mergeQueuedSyncMemoryIds(
			{ ...latest, pending_upsert_memory_ids: pendingUpserts },
			{
				upsertMemoryIds: metadataMemoryIds(drained.pending_upsert_memory_ids),
				deleteMemoryIds: metadataMemoryIds(drained.pending_delete_memory_ids),
			},
		),
		queue_revision: latest.queue_revision,
	};
}

function finalizeQueuedSyncVectorWork(
	db: SqliteDatabase,
	options: {
		job: NonNullable<ReturnType<typeof getMaintenanceJob>>;
		metadata: MigrationMetadata;
		pendingUpsertMemoryIds: number[];
		batchUpsertMemoryIds: number[];
		client: EmbeddingClient;
		targetModel: string;
	},
): QueuedSyncResult {
	return (
		withMigrationJobOwner(db, options.job, () => {
			let prunedRows = pruneStaleCurrentModelVectors(
				db,
				options.batchUpsertMemoryIds,
				options.targetModel,
			);
			const latestJob = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
			if (!sameMigrationJob(options.job, latestJob)) {
				return { completed: false, metadata: options.metadata, superseded: true };
			}
			const coveredBatchUpsertMemoryIds = new Set(
				findMemoryIdsWithCompleteActiveVectorCoverage(
					db,
					options.batchUpsertMemoryIds,
					options.targetModel,
				),
			);
			const latestMetadata = (latestJob?.metadata ?? {}) as MigrationMetadata;
			const queuedWorkChanged = !sameQueuedSyncWork(latestMetadata, options.metadata);
			if (queuedWorkChanged) {
				prunedRows += pruneCoveredRequeues(
					db,
					latestMetadata,
					coveredBatchUpsertMemoryIds,
					options.targetModel,
				);
			}
			const drainedMetadata = buildDrainedQueuedSyncMetadata({
				...options,
				coveredBatchUpsertMemoryIds,
				prunedRows,
			});
			let nextMetadata = drainedMetadata;
			if (queuedWorkChanged) {
				nextMetadata = mergeDrainedQueuedSyncMetadata(
					latestMetadata,
					drainedMetadata,
					coveredBatchUpsertMemoryIds,
				);
			}
			const result = writeQueuedSyncResult(
				db,
				latestJob ?? options.job,
				{
					...nextMetadata,
					local_repair_preserves_migration_state:
						latestMetadata.local_repair_preserves_migration_state,
				},
				options.targetModel,
			);
			return { ...result, job: getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB) };
		}) ?? { completed: false, metadata: options.metadata, superseded: true }
	);
}

export function wakeActiveVectorMigrationRunner(): void {
	activeRunner?.wake();
}

export function queueVectorBackfillForIncrementalSync(
	db: SqliteDatabase,
	work: ReplicationVectorWork,
): void {
	const queuedWork = mergeQueuedSyncMemoryIds({}, work);
	if (
		(queuedWork.pending_upsert_memory_ids?.length ?? 0) === 0 &&
		(queuedWork.pending_delete_memory_ids?.length ?? 0) === 0
	) {
		return;
	}

	queueVectorBackfill(db, work, { resumeMigration: true });
	wakeActiveVectorMigrationRunner();
}

/**
 * Starts the scan that a process with embeddings off asked for. A scan under way isn't started
 * again, or steady writes could keep it from ending. It may be past a memory that changed, so the
 * request stays until it is done, and only the memories with wrong vectors are queued at once.
 */
function startMarkedVectorScan(db: SqliteDatabase): void {
	if (isEmbeddingDisabled() || !readVectorScanMark(db)) return;
	db.transaction(() => {
		const mark = readVectorScanMark(db);
		if (!mark) return;
		const underWay = isScanUnderWay(getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB));
		const marked = [...mark.upsertMemoryIds, ...mark.deleteMemoryIds];
		queueVectorBackfill(db, vectorWorkByCurrentState(db, marked), { resumeMigration: true });
		if (underWay) {
			forgetMarkedMemories(db);
			return;
		}
		queueVectorBackfillForSyncBootstrap(db);
		clearVectorScanMark(db);
	}).immediate();
}

/**
 * For a maintenance worker with embeddings off, which runs no vector passes. Work that is still
 * queued would show as pending for as long as the setting is on, so it becomes a request for a scan.
 */
export function retireQueuedVectorWork(db: SqliteDatabase): void {
	if (!isEmbeddingDisabled()) return;
	db.transaction(() => {
		const job = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
		if (!job || job.status === "completed" || job.status === "cancelled") return;
		const metadata = (job.metadata ?? {}) as MigrationMetadata;
		const queued = [
			...metadataMemoryIds(metadata.pending_upsert_memory_ids),
			...metadataMemoryIds(metadata.pending_delete_memory_ids),
		];
		markVectorScanNeeded(db, vectorWorkByCurrentState(db, queued));
		completeMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
			message: "Vectors will be checked when embeddings are turned on",
			metadata: {
				...metadata,
				pending_upsert_memory_ids: [],
				pending_delete_memory_ids: [],
				// A pass that another process has under way may not write over this.
				job_generation: Number(metadata.job_generation ?? 0) + 1,
			},
		});
	}).immediate();
}

async function runQueuedSyncVectorWork(
	db: SqliteDatabase,
	job: NonNullable<ReturnType<typeof getMaintenanceJob>>,
	client: EmbeddingClient,
	targetModel: string,
	batchSize: number,
	signal?: AbortSignal,
): Promise<QueuedSyncResult> {
	const metadata = (job.metadata ?? {}) as MigrationMetadata;
	const pendingDeleteMemoryIds = metadataMemoryIds(metadata.pending_delete_memory_ids);
	const pendingUpsertMemoryIds = metadataMemoryIds(metadata.pending_upsert_memory_ids);
	if (pendingDeleteMemoryIds.length === 0 && pendingUpsertMemoryIds.length === 0) {
		return { completed: false, metadata };
	}

	const ownsWork = withMigrationJobOwner(db, job, () => {
		deleteVectorsForMemoryIds(db, pendingDeleteMemoryIds);
		return true;
	});
	if (!ownsWork) return { completed: false, metadata, superseded: true };
	const batchUpsertMemoryIds = pendingUpsertMemoryIds.slice(0, batchSize);
	if (batchUpsertMemoryIds.length > 0) {
		await backfillVectors(db, { memoryIds: batchUpsertMemoryIds, signal, client });
		// If the abort fired mid-batch, backfillVectors may have only
		// processed a prefix. Skip the prune-and-drop bookkeeping so the
		// unprocessed IDs stay in pending_upsert_memory_ids for the next
		// tick to retry.
		if (signal?.aborted) {
			return { completed: false, metadata };
		}
	}
	return finalizeQueuedSyncVectorWork(db, {
		job,
		metadata,
		pendingUpsertMemoryIds,
		batchUpsertMemoryIds,
		client,
		targetModel,
	});
}

export function queueVectorBackfillForSyncBootstrap(
	db: SqliteDatabase,
	options: {
		embeddableTotal?: number | null;
		/** The memories that stay queued, by default all. The scan gets to the others. */
		queuedMemoryIds?: readonly number[];
	} = {},
): void {
	const embeddableTotal =
		typeof options.embeddableTotal === "number" && options.embeddableTotal >= 0
			? options.embeddableTotal
			: null;
	if (isEmbeddingDisabled()) {
		markVectorScanNeeded(db, {
			upsertMemoryIds: [...(options.queuedMemoryIds ?? [])],
			deleteMemoryIds: [],
		});
		return;
	}
	db.transaction(() => {
		const existingJob = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
		const existingMetadata = (existingJob?.metadata ?? {}) as MigrationMetadata;
		const metadata: MigrationMetadata = {
			last_cursor_id: 0,
			processed_embeddable: 0,
			trigger: SYNC_BOOTSTRAP_TRIGGER,
			pending_upsert_memory_ids: [
				...(options.queuedMemoryIds ??
					metadataMemoryIds(existingMetadata.pending_upsert_memory_ids)),
			],
			pending_delete_memory_ids: metadataMemoryIds(existingMetadata.pending_delete_memory_ids),
			// Bootstrap resets the scan, not the queued work. Retain its revision so
			// later enqueues cannot reuse a revision observed by an in-flight drain.
			queue_revision: existingMetadata.queue_revision,
		};
		if (embeddableTotal != null) {
			metadata.embeddable_total = embeddableTotal;
		}
		startVectorMigrationJob(db, {
			title: "Re-indexing memories",
			status: "pending",
			message: "Queued vector catch-up for synced bootstrap data",
			progressTotal: embeddableTotal,
			metadata,
		});
	}).immediate();
	wakeActiveVectorMigrationRunner();
}

/**
 * Whether the job is a scan of every memory, which a memory added above its position can wait for.
 * Earlier versions gave such a job the trigger of queued changes, but kept its position and total. A plain queue
 * has no total, or one that the scan before it has reached.
 */
function isScanUnderWay(job: MaintenanceJobSnapshot | null): boolean {
	if (!hasInFlightMigrationJob(job)) return false;
	const metadata = (job?.metadata ?? {}) as MigrationMetadata;
	if (metadata.trigger !== SYNC_INCREMENTAL_TRIGGER) return true;
	const { last_cursor_id, processed_embeddable, embeddable_total } = metadata;
	return (last_cursor_id ?? 0) > 0 || (processed_embeddable ?? 0) < (embeddable_total ?? 0);
}

/**
 * Queues the memories that a page of a Space read from its start added, changed or deleted, in the
 * caller's transaction. A page that did none of it leaves the job as it is. Once too many wait, added
 * memories are left to a scan: the one under way keeps its position, and otherwise one is queued. A
 * memory with older vectors stays queued, because search checks those only while it is.
 */
export function queueVectorBackfillForReadPage(
	db: SqliteDatabase,
	work: { addedMemoryIds: readonly number[]; changedMemoryIds: readonly number[] } & Pick<
		ReplicationVectorWork,
		"deleteMemoryIds"
	>,
): void {
	const { addedMemoryIds, changedMemoryIds, deleteMemoryIds } = work;
	if (isEmbeddingDisabled()) {
		const upsertMemoryIds = [...addedMemoryIds, ...changedMemoryIds];
		queueVectorBackfill(db, { upsertMemoryIds, deleteMemoryIds });
		return;
	}
	const job = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
	const metadata = (job?.metadata ?? {}) as MigrationMetadata;
	const waiting = new Set([
		...metadataMemoryIds(metadata.pending_upsert_memory_ids),
		...addedMemoryIds,
		...changedMemoryIds,
	]);
	// Resuming a cancelled job would drop its position and the memories that wait in it.
	const resumeMigration = job?.status !== "cancelled";
	const queue = (upsertMemoryIds: number[]) => {
		queueVectorBackfill(db, { upsertMemoryIds, deleteMemoryIds }, { resumeMigration });
		wakeActiveVectorMigrationRunner();
	};
	if (!resumeMigration || waiting.size <= MAX_QUEUED_MEMORIES) {
		queue([...addedMemoryIds, ...changedMemoryIds]);
		return;
	}
	if (isScanUnderWay(job)) {
		const position = Number(metadata.last_cursor_id ?? 0);
		queue([...addedMemoryIds.filter((id) => id <= position), ...changedMemoryIds]);
		return;
	}
	queue([]);
	if (addedMemoryIds.length + changedMemoryIds.length === 0) return;
	queueVectorBackfillForSyncBootstrap(db, { queuedMemoryIds: mayHaveVectors(db, [...waiting]) });
}

function vectorModels(db: SqliteDatabase): Array<{ model: string; rows: number }> {
	return db
		.prepare(
			`SELECT model, COUNT(*) AS rows FROM ${vectorMetadataTable(db)}
			 GROUP BY model ORDER BY rows DESC, model ASC`,
		)
		.all() as Array<{ model: string; rows: number }>;
}

type SourceModelScanResult = {
	found: boolean;
	/** Last rowid the scan examined, or null when the legacy full-scan path ran. */
	scannedMaxRowId: number | null;
};

function exactVectorRowId(value: bigint): number | null {
	if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER))
		return null;
	return Number(value);
}

function exactVectorRowIdPage(rows: { rowid: bigint }[]): { rowid: number }[] | null {
	const exactRows: { rowid: number }[] = [];
	for (const row of rows) {
		const rowid = exactVectorRowId(row.rowid);
		if (rowid === null) return null;
		exactRows.push({ rowid });
	}
	return exactRows;
}

function scanIndexedVectors(
	db: SqliteDatabase,
	targetModel: string,
	afterRowId: number,
): SourceModelScanResult {
	// Read first, so that a row added in between is above it and is checked the next time.
	const maxRowId = readMaxMemoryVectorRowId(db);
	if (maxRowId === null || hasIndexedRowOfOtherModel(db, { model: targetModel, afterRowId }))
		return { found: true, scannedMaxRowId: null };
	return { found: false, scannedMaxRowId: Math.max(maxRowId, afterRowId) };
}

function scanForSourceModelVectorsAfter(
	db: SqliteDatabase,
	targetModel: string,
	afterRowId: number,
): SourceModelScanResult {
	if (!Number.isSafeInteger(afterRowId)) return { found: true, scannedMaxRowId: null };
	if (hasIndexedVectorMetadata(db)) return scanIndexedVectors(db, targetModel, afterRowId);
	if (!hasMemoryVectorRowidsShadowTable(db)) {
		const found = Boolean(
			db.prepare("SELECT 1 FROM memory_vectors WHERE model != ? LIMIT 1").pluck().get(targetModel),
		);
		return { found, scannedMaxRowId: null };
	}
	const selectRowIds = db
		.prepare(
			`SELECT rowid FROM ${vectorRowidsTable(db)} WHERE rowid > ? ORDER BY rowid ASC LIMIT ? /* vector-source-scan-rowids */`,
		)
		.safeIntegers();
	const selectMetadata = db.prepare(
		"SELECT memory_id, content_hash, model FROM memory_vectors WHERE rowid = ?",
	);
	let cursor = afterRowId;
	while (true) {
		const rows = exactVectorRowIdPage(selectRowIds.all(cursor, 250) as { rowid: bigint }[]);
		// An unsupported ID is unexamined work, not evidence of scan exhaustion.
		if (rows === null) return { found: true, scannedMaxRowId: null };
		if (rows.length === 0) return { found: false, scannedMaxRowId: cursor };
		for (const row of rows) {
			const metadata = selectMetadata.get(row.rowid) as { model: string } | undefined;
			if (metadata && metadata.model !== targetModel) {
				return { found: true, scannedMaxRowId: null };
			}
		}
		cursor = rows.at(-1)?.rowid ?? cursor;
	}
}

function hasSourceModelVectorsAfter(
	db: SqliteDatabase,
	targetModel: string,
	afterRowId: number,
): boolean {
	return scanForSourceModelVectorsAfter(db, targetModel, afterRowId).found;
}

function hasSourceModelVectors(db: SqliteDatabase, targetModel: string): boolean {
	return hasSourceModelVectorsAfter(db, targetModel, 0);
}

function hasMemoryVectorRowidsShadowTable(db: SqliteDatabase): boolean {
	const layout = resolveVectorLayout(db);
	if (layout.kind === "absent") return false;
	const tables = db.prepare("PRAGMA table_list").all() as Array<{ name: string }>;
	return tables.some((table) => table.name === layout.rowidsName);
}

function vectorRowidsTable(
	db: SqliteDatabase,
): "memory_vectors_rowids" | "memory_vectors_v1_rowids" {
	const layout = resolveVectorLayout(db);
	if (layout.kind === "absent") throw new Error("vector_table_required");
	return layout.rowidsName;
}

function readMaxMemoryVectorRowId(db: SqliteDatabase): number | null {
	if (!hasMemoryVectorRowidsShadowTable(db)) return null;
	const row = db
		.prepare(`SELECT MAX(rowid) AS max_rowid FROM ${vectorRowidsTable(db)}`)
		.safeIntegers()
		.get() as { max_rowid: bigint | null } | undefined;
	if (row?.max_rowid == null) return 0;
	return exactVectorRowId(row.max_rowid);
}

function checkCompletedStaleScan(
	db: SqliteDatabase,
	targetModel: string,
	metadata: MigrationMetadata,
): { canReturn: boolean; metadata: MigrationMetadata } {
	if (metadata.cleanup_pending) return { canReturn: false, metadata };
	if (!metadata.stale_scan_exhausted) {
		// Jobs completed before the flag existed have no watermark. One clean
		// compatibility scan is unavoidable, but persist its result so upgraded
		// databases don't repeat it on every idle tick.
		const scan = scanForSourceModelVectorsAfter(db, targetModel, 0);
		if (scan.found) return { canReturn: false, metadata };
		if (scan.scannedMaxRowId == null) return { canReturn: true, metadata };
		const persisted = {
			...metadata,
			stale_scan_exhausted: true,
			stale_scan_exhausted_max_rowid: scan.scannedMaxRowId,
		};
		return { canReturn: true, metadata: persisted };
	}
	const exhaustedMaxRowId = metadata.stale_scan_exhausted_max_rowid;
	const currentMaxRowId = readMaxMemoryVectorRowId(db);
	if (
		typeof exhaustedMaxRowId === "number" &&
		Number.isSafeInteger(exhaustedMaxRowId) &&
		currentMaxRowId != null &&
		currentMaxRowId <= exhaustedMaxRowId
	) {
		return { canReturn: true, metadata };
	}
	if (
		typeof exhaustedMaxRowId === "number" &&
		Number.isSafeInteger(exhaustedMaxRowId) &&
		currentMaxRowId != null &&
		!hasSourceModelVectorsAfter(db, targetModel, exhaustedMaxRowId)
	) {
		const refreshed = { ...metadata, stale_scan_exhausted_max_rowid: currentMaxRowId };
		return { canReturn: true, metadata: refreshed };
	}
	const invalidated = {
		...metadata,
		stale_scan_exhausted: undefined,
		stale_scan_exhausted_max_rowid: undefined,
	};
	return { canReturn: false, metadata: invalidated };
}

function countEmbeddableActiveMemories(db: SqliteDatabase): number {
	const row = db
		.prepare(
			`SELECT COUNT(*) AS c FROM memory_items
			 WHERE active = 1
			   AND TRIM(COALESCE(title, '') || COALESCE(body_text, '')) != ''`,
		)
		.get() as { c?: number } | undefined;
	return Number(row?.c ?? 0);
}

function describeIncompleteTargetMemories(count: number): string {
	return `${count} ${count === 1 ? "memory" : "memories"}`;
}

interface ScanBatch {
	/** Every memory the scan passes, in order of ID. */
	ids: number[];
	/** Those of them whose vectors are missing or incomplete. */
	incompleteIds: number[];
	embeddable: number;
	/** The position after this batch. */
	lastId: number;
	isLast: boolean;
}

/** Passes over memories with complete vectors until `batchSize` others are found. */
function selectNextMigrationBatch(
	db: SqliteDatabase,
	targetModel: string,
	{ last_cursor_id: position }: MigrationMetadata,
	batchSize: number,
): ScanBatch {
	const pageSize = Math.max(SCAN_PAGE_SIZE, batchSize);
	const page = selectActiveMemories(db, position ?? 0, pageSize);
	const pageIds = page.map(({ id }) => id);
	const complete = new Set(findMemoryIdsWithCompleteActiveVectorCoverage(db, pageIds, targetModel));
	const incompleteIds = pageIds.filter((id) => !complete.has(id)).slice(0, batchSize);
	const isFull = incompleteIds.length === batchSize;
	const lastId = (isFull ? incompleteIds : pageIds).at(-1) ?? position ?? 0;
	const rows = page.filter(({ id }) => id <= lastId);
	return {
		ids: rows.map(({ id }) => id),
		incompleteIds,
		embeddable: rows.filter(isEmbeddableMemory).length,
		lastId,
		isLast: !isFull && page.length < pageSize,
	};
}

/** Without any, nothing is embedded: an empty list would mean every memory. */
async function embedIncomplete(
	db: SqliteDatabase,
	{ incompleteIds: memoryIds }: ScanBatch,
	options: { signal?: AbortSignal; client: EmbeddingClient },
): Promise<void> {
	if (memoryIds.length > 0) await backfillVectors(db, { memoryIds, ...options });
}

function selectActiveMemories(db: SqliteDatabase, afterId: number, limit: number): MemoryRow[] {
	return db
		.prepare(
			`SELECT id, title, body_text
			 FROM memory_items
			 WHERE active = 1 AND id > ?
			 ORDER BY id ASC
			 LIMIT ?`,
		)
		.all(afterId, limit) as MemoryRow[];
}

function isEmbeddableMemory(row: MemoryRow): boolean {
	return (
		`${row.title ?? ""}
${row.body_text ?? ""}`.trim().length > 0
	);
}

function nextMigrationMetadata(
	job: ReturnType<typeof getMaintenanceJob>,
	sourceModel: string | null,
	targetModel: string,
	requestedModel: string,
	requestedRevision: string,
	embeddableTotal: number,
	options: {
		restartFromBeginning?: boolean;
		reconciliationTargetCoverageComplete?: boolean;
	} = {},
): MigrationMetadata {
	const metadata = (job?.metadata ?? {}) as MigrationMetadata;
	const pendingUpsertMemoryIds = metadataMemoryIds(metadata.pending_upsert_memory_ids);
	const pendingDeleteMemoryIds = metadataMemoryIds(metadata.pending_delete_memory_ids);
	const pending_upsert_memory_ids =
		pendingUpsertMemoryIds.length > 0 ? pendingUpsertMemoryIds : undefined;
	const pending_delete_memory_ids =
		pendingDeleteMemoryIds.length > 0 ? pendingDeleteMemoryIds : undefined;
	if (metadata.target_model !== targetModel || options.restartFromBeginning) {
		return {
			trigger: metadata.trigger,
			reconciliation_target_coverage_complete:
				options.reconciliationTargetCoverageComplete || undefined,
			pending_upsert_memory_ids,
			pending_delete_memory_ids,
			queue_revision: metadata.queue_revision,
			job_generation: metadata.job_generation,
			source_model: sourceModel,
			target_model: targetModel,
			requested_model: requestedModel,
			requested_revision: requestedRevision,
			last_cursor_id: 0,
			processed_embeddable: 0,
			embeddable_total: embeddableTotal,
		};
	}
	return {
		...metadata,
		pending_upsert_memory_ids,
		pending_delete_memory_ids,
		source_model: sourceModel ?? metadata.source_model ?? null,
		target_model: targetModel,
		requested_model: requestedModel,
		requested_revision: requestedRevision,
		last_cursor_id: Number(metadata.last_cursor_id ?? 0),
		processed_embeddable: Number(metadata.processed_embeddable ?? 0),
		embeddable_total: Number(metadata.embeddable_total ?? embeddableTotal),
		removed_stale_rows: metadata.removed_stale_rows,
	};
}

type StaleDeleteOptions = {
	cleanupOwner?: { job: MigrationJob };
	checkFence?: () => string | null;
};

type CurrentStaleRow = { rowid: number; memoryId: number | null };

function collectCurrentStaleRows(
	db: SqliteDatabase,
	rowIds: number[],
	targetModel: string,
	signal?: AbortSignal,
): { rows: CurrentStaleRow[]; retainedFallback: boolean } {
	const selectCurrent = db
		.prepare("SELECT memory_id, model FROM memory_vectors WHERE rowid = ?")
		.safeIntegers();
	const rows: CurrentStaleRow[] = [];
	if (rowIds.some((rowid) => !Number.isSafeInteger(rowid))) {
		throw new RangeError("Vector metadata IDs exceed the exact numeric range");
	}
	for (const rowid of rowIds) {
		if (signal?.aborted) break;
		const current = selectCurrent.get(rowid) as
			| { memory_id: bigint | null; model: string }
			| undefined;
		if (!current || current.model === targetModel) continue;
		const memoryId = current.memory_id === null ? null : Number(current.memory_id);
		if (memoryId !== null && !Number.isSafeInteger(memoryId)) {
			throw new RangeError("Vector metadata IDs exceed the exact numeric range");
		}
		rows.push({ rowid, memoryId });
	}
	return { rows, retainedFallback: false };
}

function deleteCoveredStaleRows(
	db: SqliteDatabase,
	targetModel: string,
	rows: CurrentStaleRow[],
	signal?: AbortSignal,
): { deleted: number; retainedFallback: boolean } {
	const coverage = findMemoryIdsWithCurrentTargetCoverage(
		db,
		rows.flatMap((row) => (row.memoryId === null ? [] : [row.memoryId])),
		targetModel,
	);
	const rowIds: number[] = [];
	let retainedFallback = false;
	for (const row of rows) {
		if (signal?.aborted) break;
		if (row.memoryId !== null && !coverage.has(row.memoryId)) {
			retainedFallback = true;
			continue;
		}
		rowIds.push(row.rowid);
	}
	const { deleted } = prepareVectorWrites(db)({ deleteRowIds: rowIds, signal });
	return { deleted, retainedFallback };
}

function deleteCheckedStaleRows(
	db: SqliteDatabase,
	targetModel: string,
	rowIds: number[],
	signal?: AbortSignal,
	options: StaleDeleteOptions = {},
): { deleted: number; retainedFallback: boolean } {
	return db
		.transaction(() => {
			if (options.cleanupOwner && !isCurrentCleanupJob(db, targetModel, options.cleanupOwner))
				return { deleted: 0, retainedFallback: false };
			if (options.checkFence?.()) return { deleted: 0, retainedFallback: true };
			const current = collectCurrentStaleRows(db, rowIds, targetModel, signal);
			if (signal?.aborted) return { deleted: 0, retainedFallback: current.retainedFallback };
			const result = deleteCoveredStaleRows(db, targetModel, current.rows, signal);
			return {
				deleted: result.deleted,
				retainedFallback: current.retainedFallback || result.retainedFallback,
			};
		})
		.immediate();
}

function appendStaleRowIds(
	db: SqliteDatabase,
	rows: { rowid: number }[],
	targetModel: string,
	staleRowIds: number[],
): number {
	const selectMetadata = db.prepare(
		"SELECT memory_id, content_hash, model FROM memory_vectors WHERE rowid = ?",
	);
	let cursor = 0;
	for (const row of rows) {
		const metadata = selectMetadata.get(row.rowid) as { model: string } | undefined;
		if (metadata && metadata.model !== targetModel) staleRowIds.push(row.rowid);
		cursor = row.rowid;
		if (staleRowIds.length === 250) break;
	}
	return cursor;
}

function scanStaleModelVectorRows(
	db: SqliteDatabase,
	targetModel: string,
	signal?: AbortSignal,
): {
	rowIds: number[];
	exhausted: boolean;
	scannedMaxRowId: number | null;
} {
	const batchSize = 250;
	if (!hasMemoryVectorRowidsShadowTable(db)) {
		const rawRows = db
			.prepare("SELECT rowid FROM memory_vectors WHERE model != ? ORDER BY rowid ASC LIMIT ?")
			.safeIntegers()
			.all(targetModel, batchSize) as { rowid: bigint }[];
		const rows = exactVectorRowIdPage(rawRows);
		if (rows === null) throw new RangeError("Vector metadata IDs exceed the exact numeric range");
		return {
			rowIds: rows.map((row) => row.rowid),
			exhausted: rows.length < batchSize,
			scannedMaxRowId: null,
		};
	}

	const selectRowIds = db
		.prepare(
			`SELECT rowid FROM ${vectorRowidsTable(db)} WHERE rowid > ? ORDER BY rowid ASC LIMIT ? /* vector-stale-scan-rowids */`,
		)
		.safeIntegers();
	const staleRowIds: number[] = [];
	let afterRowId = 0;
	let exhausted = false;
	while (staleRowIds.length < batchSize && !signal?.aborted) {
		const rows = exactVectorRowIdPage(
			selectRowIds.all(afterRowId, batchSize) as { rowid: bigint }[],
		);
		// Fail through the runner instead of repeatedly rescanning an unsafe page.
		if (rows === null) throw new RangeError("Vector metadata IDs exceed the exact numeric range");
		if (rows.length === 0) {
			exhausted = true;
			break;
		}
		afterRowId = appendStaleRowIds(db, rows, targetModel, staleRowIds);
		const lastRowId = rows.at(-1)?.rowid;
		if (rows.length < batchSize && afterRowId === lastRowId) exhausted = true;
	}
	// The watermark is the last rowid this scan actually examined. Rows inserted
	// above it by a concurrent writer were never inspected and must be re-checked
	// on the next pass, so it must not be read from MAX(rowid) after the fact.
	const scannedMaxRowId = exhausted ? afterRowId : null;
	return { rowIds: staleRowIds, exhausted, scannedMaxRowId };
}

function deleteStaleModelVectors(
	db: SqliteDatabase,
	targetModel: string,
	signal?: AbortSignal,
	options: StaleDeleteOptions = {},
): { deleted: number; exhausted: boolean; scannedMaxRowId: number | null } {
	if (signal?.aborted) return { deleted: 0, exhausted: false, scannedMaxRowId: null };
	const scan = scanStaleModelVectorRows(db, targetModel, signal);
	if (signal?.aborted) return { deleted: 0, exhausted: false, scannedMaxRowId: null };
	// Stop after one bounded batch so the event loop can deliver shutdown before
	// the next migration pass. Deleted rows are the durable cleanup cursor.
	const result = deleteCheckedStaleRows(db, targetModel, scan.rowIds, signal, options);
	return {
		deleted: result.deleted,
		exhausted: scan.exhausted && !result.retainedFallback && !signal?.aborted,
		scannedMaxRowId: scan.scannedMaxRowId,
	};
}

function isCurrentCleanupJob(
	db: SqliteDatabase,
	targetModel: string,
	expectedOwner?: { job: MigrationJob },
): boolean {
	const job = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
	const metadata = (job?.metadata ?? {}) as MigrationMetadata;
	return (
		job?.status === "completed" &&
		metadata.target_model === targetModel &&
		pendingQueuedSyncCount(metadata) === 0 &&
		(expectedOwner === undefined || JSON.stringify(job) === JSON.stringify(expectedOwner.job))
	);
}

function cleanupStaleModels(
	db: SqliteDatabase,
	targetModel: string,
): { removed: number; exhausted: boolean; scannedMaxRowId: number | null } {
	const cleanup = deleteStaleModelVectors(db, targetModel);
	// Also prune obsolete rows within the target model: coverage is a subset
	// check, so a memory can be "covered" while retaining target rows for content
	// that no longer exists (interrupted migration, or an edit/redaction without
	// vector maintenance). Leaving them lets MIN-distance recall surface stale
	// content after the migration reports success.
	// The detached catalog supports pruning under the owner's write transaction
	// without changing temp_store on the source connection.
	const validation = prepareVectorCutoverValidation(db, targetModel);
	try {
		return {
			removed: cleanup.deleted + validation.deleted,
			exhausted: cleanup.exhausted,
			scannedMaxRowId: cleanup.scannedMaxRowId,
		};
	} finally {
		validation.close();
	}
}

type MigrationJob = ReturnType<typeof getMaintenanceJob>;
type MigrationPassOwner = { job: MigrationJob; failureHandled: boolean };

function hasInFlightMigrationJob(job: MigrationJob): boolean {
	return job?.status === "running" || job?.status === "pending" || job?.status === "failed";
}

function isActiveMigrationJob(job: MigrationJob): boolean {
	return job?.status === "running" || job?.status === "pending";
}

function sameMigrationJob(original: MigrationJob, latest: MigrationJob): boolean {
	if (!original || !latest) return original === latest;
	const before = original.metadata ?? {};
	const after = latest.metadata ?? {};
	return (
		(before.job_generation ?? 0) === (after.job_generation ?? 0) &&
		original.started_at === latest.started_at &&
		(original.status === "cancelled") === (latest.status === "cancelled") &&
		before.target_model === after.target_model &&
		before.requested_model === after.requested_model &&
		before.requested_revision === after.requested_revision
	);
}

/** Queue revisions may change within one job without invalidating its owner. */
function withMigrationJobOwner<T>(
	db: SqliteDatabase,
	owner: MigrationJob,
	write: (latest: MigrationJob) => T,
): T | undefined {
	return db
		.transaction(() => {
			const latest = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
			if (!sameMigrationJob(owner, latest)) return undefined;
			return write(latest);
		})
		.immediate();
}

type CutoverProgress = {
	metadata: MigrationMetadata;
	progressCurrent: number;
	progressTotal: number;
};

function sameCutoverJob(
	original: MigrationJob,
	latest: MigrationJob,
	targetModel: string,
): boolean {
	if (
		!original ||
		!latest ||
		!sameMigrationJob(original, latest) ||
		latest.status === "cancelled" ||
		latest.started_at !== original.started_at
	)
		return false;
	const before = (original.metadata ?? {}) as MigrationMetadata;
	const after = (latest.metadata ?? {}) as MigrationMetadata;
	return (
		after.target_model === before.target_model &&
		after.requested_model === before.requested_model &&
		after.requested_revision === before.requested_revision &&
		(after.target_model == null || after.target_model === targetModel)
	);
}

function completeCoveredSyncJob(
	db: SqliteDatabase,
	owner: MigrationJob,
	targetModel: string,
	requestMetadata: MigrationMetadata,
): boolean {
	return (
		withMigrationJobOwner(db, owner, (latest) => {
			const uncovered = db
				.prepare(
					`SELECT COUNT(*) AS c FROM memory_items
			 WHERE active = 1
			   AND id NOT IN (SELECT memory_id FROM ${vectorMetadataTable(db)} WHERE model = ?)`,
				)
				.get(targetModel) as { c?: number } | undefined;
			if (Number(uncovered?.c ?? 0) > 0) return false;
			const indexedTotal = countEmbeddableActiveMemories(db);
			completeMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
				message: "Finished re-indexing memories",
				progressCurrent: indexedTotal,
				progressTotal: indexedTotal,
				metadata: {
					...latest?.metadata,
					...requestMetadata,
					source_model: null,
					target_model: targetModel,
					processed_embeddable: indexedTotal,
					embeddable_total: indexedTotal,
				},
			});
			return true;
		}) !== false
	);
}

function completeEmptySourceMigration(
	db: SqliteDatabase,
	owner: MigrationJob,
	targetModel: string,
	sourceModel: string,
	requestMetadata: MigrationMetadata,
): void {
	withMigrationJobOwner(db, owner, (latest) => {
		if (countEmbeddableActiveMemories(db) > 0) return;
		const cleanup = cleanupStaleModels(db, targetModel);
		const staleScanExhausted = cleanup.exhausted && cleanup.scannedMaxRowId != null;
		const job = startVectorMigrationJob(db, {
			title: "Re-indexing memories",
			message:
				cleanup.removed > 0
					? `Removed ${cleanup.removed} stale vector rows`
					: "No embeddable memories to re-index",
			progressTotal: 0,
			metadata: {
				...requestMetadata,
				...mergeQueuedSyncMemoryIds(latest?.metadata ?? {}, {
					upsertMemoryIds: [],
					deleteMemoryIds: [],
				}),
				queue_revision: latest?.metadata?.queue_revision,
				source_model: sourceModel,
				target_model: targetModel,
				removed_stale_rows: cleanup.removed,
				cleanup_pending: !cleanup.exhausted,
				stale_scan_exhausted: staleScanExhausted || undefined,
				stale_scan_exhausted_max_rowid: staleScanExhausted
					? (cleanup.scannedMaxRowId ?? undefined)
					: undefined,
			},
		});
		completeMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
			progressCurrent: 0,
			progressTotal: 0,
			metadata: job.metadata,
		});
	});
}

function writeCutoverFailure(
	db: SqliteDatabase,
	progress: CutoverProgress,
	uncovered: number,
): void {
	failMaintenanceJob(
		db,
		VECTOR_MODEL_MIGRATION_JOB,
		`Target vector coverage is incomplete for ${describeIncompleteTargetMemories(uncovered)}`,
		{
			message: "Vector re-indexing stopped before cutover; existing valid vectors remain available",
			metadata: {
				...progress.metadata,
				reconciliation_target_coverage_complete: undefined,
				last_cursor_id: 0,
				processed_embeddable: 0,
				cutover_retry_count: 0,
				uncovered_target_memories: uncovered,
			},
		},
	);
}

function writeValidatedCutover(
	db: SqliteDatabase,
	progress: CutoverProgress,
	validation: VectorCutoverValidation,
	shouldStop?: () => boolean,
): MigrationJob {
	const retryReason = validation.retryReason();
	if (retryReason || shouldStop?.()) {
		updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
			...progress,
			status: "running",
			message: retryReason ?? "Cutover paused during shutdown; retrying",
			metadata: {
				...progress.metadata,
				cutover_retry_count: Number(progress.metadata.cutover_retry_count ?? 0) + 1,
			},
		});
		return null;
	}
	if (validation.uncovered > 0) {
		writeCutoverFailure(db, progress, validation.uncovered);
		return null;
	}
	return completeMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
		...progress,
		message: "Finished re-indexing; removing stale vectors",
		metadata: {
			...progress.metadata,
			cleanup_pending: true,
			stale_scan_exhausted: undefined,
			stale_scan_exhausted_max_rowid: undefined,
			cutover_retry_count: 0,
			uncovered_target_memories: undefined,
		},
	});
}

function commitMigrationCutover(
	db: SqliteDatabase,
	options: {
		originalJob: MigrationJob;
		targetModel: string;
		progress: CutoverProgress;
		validation: VectorCutoverValidation;
		shouldStop?: () => boolean;
	},
): (CutoverProgress & { cleanupJob: NonNullable<MigrationJob> }) | null {
	return db
		.transaction(() => {
			const latest = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
			if (!sameCutoverJob(options.originalJob, latest, options.targetModel)) return null;
			const latestMetadata = (latest?.metadata ?? {}) as MigrationMetadata;
			const sameQueue = sameQueuedSyncWork(latestMetadata, options.progress.metadata);
			if (sameQueue && JSON.stringify(latest) !== JSON.stringify(options.originalJob)) return null;
			const progress: CutoverProgress = {
				...options.progress,
				metadata: {
					...(sameQueue ? options.progress.metadata : latestMetadata),
					last_cursor_id: options.progress.metadata.last_cursor_id,
					processed_embeddable: options.progress.progressCurrent,
					embeddable_total: options.progress.progressTotal,
					removed_stale_rows:
						Math.max(
							Number(latestMetadata.removed_stale_rows ?? 0),
							Number(options.progress.metadata.removed_stale_rows ?? 0),
						) + options.validation.deleted,
				},
			};
			if (!sameQueue || pendingQueuedSyncCount(latestMetadata) > 0) {
				updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
					...progress,
					status: "running",
					message: "Draining vector changes queued before cutover",
				});
				return null;
			}
			const cleanupJob = writeValidatedCutover(
				db,
				progress,
				options.validation,
				options.shouldStop,
			);
			return cleanupJob ? { ...progress, cleanupJob } : null;
		})
		.immediate();
}

async function finalizeMigrationCutover(
	db: SqliteDatabase,
	owner: { job: MigrationJob },
	targetModel: string,
	metadata: MigrationMetadata,
	lastCursorId: number,
	processedEmbeddable: number,
	embeddableTotal: number,
	signal?: AbortSignal,
	shouldStop?: () => boolean,
): Promise<void> {
	const originalJob = owner.job;
	const validation = prepareVectorCutoverValidation(db, targetModel, { signal });
	try {
		const committed = commitMigrationCutover(db, {
			originalJob,
			targetModel,
			validation,
			shouldStop,
			progress: {
				metadata: { ...metadata, last_cursor_id: lastCursorId },
				progressCurrent: processedEmbeddable,
				progressTotal: embeddableTotal,
			},
		});
		if (!committed) return;
		owner.job = committed.cleanupJob;
		validation.noteOwnWrites();
		await drainStaleModelVectors(db, targetModel, {
			expectedJob: committed.cleanupJob,
			validation,
			previouslyRemoved: Number(committed.metadata.removed_stale_rows ?? 0),
			prunedTargetRows: 0,
			signal,
			shouldStop,
		});
	} finally {
		validation.close();
	}
}

function detectSourceModel(db: SqliteDatabase, targetModel: string): string | null {
	const rows = vectorModels(db).filter((row) => row.model !== targetModel);
	return rows[0]?.model ?? null;
}

function mergedRemovedRows(
	latestMetadata: MigrationMetadata,
	previouslyRemoved: number,
	newlyRemoved: number,
): number {
	return Math.max(Number(latestMetadata.removed_stale_rows ?? 0), previouslyRemoved) + newlyRemoved;
}

function deferCompletedCleanup(
	db: SqliteDatabase,
	expectedCleanup: { job: MigrationJob; targetModel: string },
	previouslyRemoved: number,
	prunedTargetRows: number,
	message: string,
): void {
	db.transaction(() => {
		if (!isCurrentCleanupJob(db, expectedCleanup.targetModel)) return;
		const latestJob = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
		// The unlocked fence/shutdown check may have raced a replacement job or
		// queued work. Only the exact cleanup job we checked may be deferred.
		if (JSON.stringify(latestJob) !== JSON.stringify(expectedCleanup.job)) return;
		const latestMetadata = (latestJob?.metadata ?? {}) as MigrationMetadata;
		updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
			status: "completed",
			message,
			metadata: {
				...latestMetadata,
				removed_stale_rows: mergedRemovedRows(latestMetadata, previouslyRemoved, prunedTargetRows),
				cleanup_pending: true,
				stale_scan_exhausted: undefined,
				stale_scan_exhausted_max_rowid: undefined,
				reconciliation_target_coverage_complete: undefined,
			},
		});
	}).immediate();
}

function restartMigrationForIncompleteCoverage(
	db: SqliteDatabase,
	previouslyRemoved: number,
	prunedTargetRows: number,
	uncovered: number,
): void {
	db.transaction(() => {
		const latestJob = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
		const latestMetadata = (latestJob?.metadata ?? {}) as MigrationMetadata;
		updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
			status: "pending",
			message: "Target coverage changed before cleanup; rebuilding missing vectors",
			progressCurrent: 0,
			progressTotal: null,
			metadata: {
				...latestMetadata,
				cleanup_pending: false,
				stale_scan_exhausted: undefined,
				stale_scan_exhausted_max_rowid: undefined,
				reconciliation_target_coverage_complete: undefined,
				source_model: null,
				last_cursor_id: 0,
				processed_embeddable: 0,
				embeddable_total: undefined,
				removed_stale_rows: mergedRemovedRows(latestMetadata, previouslyRemoved, prunedTargetRows),
				uncovered_target_memories: uncovered,
			},
		});
	}).immediate();
}

function cleanupResultMessage(options: {
	completed: boolean;
	removed: number;
	retryReason: string | null;
	cleanup: { exhausted: boolean; deleted: number };
}): string {
	if (options.completed)
		return options.removed > 0
			? `Finished re-indexing and removed ${options.removed} stale vector rows`
			: "Finished re-indexing memories";
	if (!options.cleanup.exhausted && options.cleanup.deleted === 0)
		return "Memory changes arrived during cleanup; retrying";
	return options.retryReason ?? "Finished re-indexing; removing stale vectors";
}

function recordResumedCleanupResult(
	db: SqliteDatabase,
	targetModel: string,
	options: {
		expectedJob: MigrationJob;
		cleanup: { deleted: number; exhausted: boolean; scannedMaxRowId: number | null };
		validation: VectorCutoverValidation;
		previouslyRemoved: number;
		prunedTargetRows: number;
	},
): { completed: boolean; job: NonNullable<MigrationJob> } | null {
	return db
		.transaction(() => {
			if (!isCurrentCleanupJob(db, targetModel, { job: options.expectedJob })) return null;
			const latestJob = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
			const latestMetadata = (latestJob?.metadata ?? {}) as MigrationMetadata;
			const newlyRemoved = options.prunedTargetRows + options.cleanup.deleted;
			const removed = mergedRemovedRows(latestMetadata, options.previouslyRemoved, newlyRemoved);
			const retryReason =
				options.validation.corpusRetryReason() ??
				(options.cleanup.exhausted ? options.validation.metadataRetryReason() : null);
			const cleanupCompleted = options.cleanup.exhausted && !retryReason;
			const exhaustedMaxRowId = cleanupCompleted ? options.cleanup.scannedMaxRowId : null;
			const message = cleanupResultMessage({
				completed: cleanupCompleted,
				removed,
				retryReason,
				cleanup: options.cleanup,
			});
			const job = updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
				status: "completed",
				message,
				metadata: {
					...latestMetadata,
					removed_stale_rows: removed,
					cleanup_pending: !cleanupCompleted,
					stale_scan_exhausted: cleanupCompleted || undefined,
					stale_scan_exhausted_max_rowid: exhaustedMaxRowId ?? undefined,
					reconciliation_target_coverage_complete: undefined,
				},
			});
			return job ? { completed: cleanupCompleted, job } : null;
		})
		.immediate();
}

async function yieldToCleanupInterrupts(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
}

function cleanupShouldPause(options: {
	signal?: AbortSignal;
	shouldStop?: () => boolean;
}): boolean {
	if (options.signal?.aborted) return true;
	return options.shouldStop?.() === true;
}

async function drainStaleModelVectors(
	db: SqliteDatabase,
	targetModel: string,
	options: {
		expectedJob: MigrationJob;
		validation: VectorCutoverValidation;
		previouslyRemoved: number;
		prunedTargetRows: number;
		signal?: AbortSignal;
		shouldStop?: () => boolean;
	},
): Promise<boolean> {
	let prunedTargetRows = options.prunedTargetRows;
	let expectedJob = options.expectedJob;
	while (true) {
		const cleanupJob = expectedJob;
		if (!isCurrentCleanupJob(db, targetModel, { job: cleanupJob })) return false;
		const reason = options.validation.corpusRetryReason();
		if (reason) {
			deferCompletedCleanup(
				db,
				{ job: cleanupJob, targetModel },
				options.previouslyRemoved,
				prunedTargetRows,
				"Memory changes arrived during cleanup; retrying",
			);
			return false;
		}
		if (cleanupShouldPause(options)) {
			deferCompletedCleanup(
				db,
				{ job: cleanupJob, targetModel },
				options.previouslyRemoved,
				prunedTargetRows,
				"Cleanup paused during shutdown; retrying",
			);
			return false;
		}
		const cleanup = deleteStaleModelVectors(db, targetModel, options.signal, {
			cleanupOwner: { job: cleanupJob },
			checkFence: options.validation.corpusRetryReason,
		});
		options.validation.noteOwnWrites();
		const recorded = recordResumedCleanupResult(db, targetModel, {
			expectedJob: cleanupJob,
			cleanup,
			validation: options.validation,
			previouslyRemoved: options.previouslyRemoved,
			prunedTargetRows,
		});
		options.validation.noteOwnWrites();
		if (!recorded) return false;
		expectedJob = recorded.job;
		if (recorded.completed) return true;
		if (cleanupShouldPause(options)) return false;
		if (cleanup.deleted === 0) return false;
		prunedTargetRows = 0;
		await yieldToCleanupInterrupts();
	}
}

type CompletedCleanupPassResult = {
	continueMigration: boolean;
	restartFromBeginning: boolean;
	staleScanExhausted: boolean;
	validatedTargetCoverageComplete: boolean;
};

function acceptCompletedCleanupValidation(
	db: SqliteDatabase,
	options: {
		originalJob: MigrationJob;
		targetModel: string;
		validation: VectorCutoverValidation;
		previouslyRemoved: number;
		shouldStop?: () => boolean;
	},
): boolean {
	return db
		.transaction(() => {
			if (!isCurrentCleanupJob(db, options.targetModel, { job: options.originalJob })) return false;
			const reason = options.validation.retryReason();
			if (reason || options.shouldStop?.()) {
				deferCompletedCleanup(
					db,
					{ job: options.originalJob, targetModel: options.targetModel },
					options.previouslyRemoved,
					options.validation.deleted,
					reason ?? "Cleanup paused during shutdown; retrying",
				);
				return false;
			}
			if (options.validation.uncovered > 0) {
				restartMigrationForIncompleteCoverage(
					db,
					options.previouslyRemoved,
					options.validation.deleted,
					options.validation.uncovered,
				);
			}
			return true;
		})
		.immediate();
}

function readCompletedScanFence(db: SqliteDatabase): string {
	return JSON.stringify({
		...readVectorCorpusFence(db),
		dataVersion: Number(db.pragma("data_version", { simple: true })),
		totalChanges: Number(db.prepare("SELECT total_changes()").pluck().get()),
	});
}

function prepareCompletedCleanupOwner(
	db: SqliteDatabase,
	targetModel: string,
	expectedJob: MigrationJob,
) {
	if (!isCurrentCleanupJob(db, targetModel, { job: expectedJob })) return null;
	const metadata = (expectedJob?.metadata ?? {}) as MigrationMetadata;
	const before = readCompletedScanFence(db);
	// Compatibility scans may walk the entire index; do not reserve the writer here.
	const staleScan = checkCompletedStaleScan(db, targetModel, metadata);
	return db
		.transaction(() => {
			if (!isCurrentCleanupJob(db, targetModel, { job: expectedJob })) return null;
			if (readCompletedScanFence(db) !== before) return null;
			if (staleScan.metadata !== metadata) {
				updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, { metadata: staleScan.metadata });
			}
			if (staleScan.canReturn) return null;
			// Keep the checked owner, including any watermark invalidation, across validation.
			return {
				metadata: staleScan.metadata,
				job: getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB),
			};
		})
		.immediate();
}

async function finishCompletedCleanupPass(
	db: SqliteDatabase,
	targetModel: string,
	metadata: MigrationMetadata,
	originalJob: MigrationJob,
	signal?: AbortSignal,
	shouldStop?: () => boolean,
): Promise<CompletedCleanupPassResult> {
	const stop: CompletedCleanupPassResult = {
		continueMigration: false,
		restartFromBeginning: false,
		staleScanExhausted: false,
		validatedTargetCoverageComplete: false,
	};
	if (signal?.aborted) return stop;

	const previouslyRemoved = Number(metadata.removed_stale_rows ?? 0);
	const validation = prepareVectorCutoverValidation(db, targetModel, { signal, phase: "cleanup-" });
	const prunedTargetRows = validation.deleted;
	let accepted: boolean;
	try {
		accepted = acceptCompletedCleanupValidation(db, {
			originalJob,
			targetModel,
			validation,
			previouslyRemoved,
			shouldStop,
		});
		if (!accepted) return stop;
		if (validation.uncovered > 0) {
			return {
				continueMigration: true,
				restartFromBeginning: false,
				staleScanExhausted: false,
				validatedTargetCoverageComplete: false,
			};
		}
		if (!metadata.cleanup_pending) {
			return {
				continueMigration: true,
				restartFromBeginning: true,
				staleScanExhausted: metadata.stale_scan_exhausted === true,
				validatedTargetCoverageComplete: false,
			};
		}

		const cleanupCompleted = await drainStaleModelVectors(db, targetModel, {
			expectedJob: originalJob,
			validation,
			previouslyRemoved,
			prunedTargetRows,
			signal,
			shouldStop,
		});
		if (!cleanupCompleted) return stop;
		return {
			continueMigration: true,
			restartFromBeginning: true,
			staleScanExhausted: true,
			// Cleanup yields between batches. Per-row deletes remain safe, but a
			// whole-corpus proof cannot be carried across those yields.
			validatedTargetCoverageComplete: false,
		};
	} finally {
		validation.close();
	}
}

function resolveMigrationStartMessage(
	sourceModel: string | null,
	targetModel: string,
	targetDisplay: string,
): string {
	const servesCompatibleLegacySource =
		sourceModel === LEGACY_DEFAULT_EMBEDDING_MODEL &&
		targetModel === DEFAULT_EMBEDDING_VECTOR_IDENTITY_LABEL;
	if (servesCompatibleLegacySource) {
		return `Building ${targetDisplay} vectors while semantic search continues on the compatible legacy index`;
	}
	if (sourceModel) {
		return `Building ${targetDisplay} vectors while semantic search uses FTS-only`;
	}
	return `Building ${targetDisplay} vectors`;
}

function preservesCancelledMigration(job: MaintenanceJobSnapshot | null): boolean {
	return (
		job?.status === "cancelled" && job.metadata?.local_repair_preserves_migration_state === true
	);
}

function prepareMigrationJob(db: SqliteDatabase, job: MigrationJob): MigrationJob | undefined {
	if (!job || job.status === "cancelled" || !job.metadata?.local_repair_preserves_migration_state) {
		return job;
	}
	// Failed jobs retry automatically. Only cancelled jobs keep the local-repair-only policy.
	return db
		.transaction(() => {
			const latestJob = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
			if (!sameMigrationJob(job, latestJob)) return undefined;
			return updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
				metadata: { ...latestJob?.metadata, local_repair_preserves_migration_state: undefined },
			});
		})
		.immediate();
}

async function resolveMigrationClient(
	db: SqliteDatabase,
	existingJob: MaintenanceJobSnapshot | null,
): Promise<EmbeddingClient | null> {
	const isInFlightJob = isActiveMigrationJob(existingJob);
	if (isEmbeddingDisabled()) {
		if (isInFlightJob) {
			withMigrationJobOwner(db, existingJob, () =>
				failMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, "Embeddings are disabled", {
					message: "Vector re-indexing is waiting for embeddings to be enabled",
					metadata: {
						...(existingJob?.metadata ?? {}),
						reconciliation_target_coverage_complete: undefined,
					},
				}),
			);
		}
		return null;
	}
	const client = await getEmbeddingClient();
	if (!client) {
		if (isInFlightJob) {
			withMigrationJobOwner(db, existingJob, () =>
				failMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, "Embedding client unavailable", {
					message: "Vector re-indexing is waiting for the embedding client",
					metadata: {
						...(existingJob?.metadata ?? {}),
						reconciliation_target_coverage_complete: undefined,
					},
				}),
			);
		}
		return null;
	}
	return client;
}

async function drainLocalRepairsWithoutResumingCancelledMigration(
	db: SqliteDatabase,
	job: MaintenanceJobSnapshot | null,
	options: { batchSize?: number; signal?: AbortSignal },
): Promise<boolean> {
	if (!job || !preservesCancelledMigration(job)) return false;
	if (pendingQueuedSyncCount(job.metadata ?? {}) === 0) return true;
	const client = await resolveMigrationClient(db, job);
	if (!client) return true;
	await runQueuedSyncVectorWork(
		db,
		job,
		client,
		resolveEmbeddingClientVectorIdentityLabel(client),
		Math.max(1, options.batchSize ?? 50),
		options.signal,
	);
	return true;
}

export async function runVectorMigrationPass(
	db: SqliteDatabase,
	options: { batchSize?: number; signal?: AbortSignal; shouldStop?: () => boolean } = {},
): Promise<void> {
	await runTrackedVectorMigrationPass(db, options, { job: null, failureHandled: false });
}

async function runTrackedVectorMigrationPass(
	db: SqliteDatabase,
	options: { batchSize?: number; signal?: AbortSignal; shouldStop?: () => boolean },
	owner: MigrationPassOwner,
): Promise<void> {
	owner.failureHandled = false;
	try {
		startMarkedVectorScan(db);
		owner.job = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
		const preparedJob = prepareMigrationJob(db, owner.job);
		if (preparedJob === undefined) return;
		owner.job = preparedJob;
		await runOwnedVectorMigrationPass(db, options, owner);
	} catch (error) {
		recordOwnedMigrationFailure(db, error, owner);
		throw error;
	}
}

function recordOwnedMigrationFailure(
	db: SqliteDatabase,
	error: unknown,
	owner: MigrationPassOwner,
): void {
	owner.failureHandled = true;
	// Allocation failures leave the previous job intact, including its error.
	if (error instanceof VectorMigrationJobGenerationError || isTransientSqliteBusy(error)) return;
	try {
		recordFailedMigrationJob(db, error, owner.job);
	} catch (writeError) {
		if (isTransientSqliteBusy(writeError)) {
			console.warn("Vector migration runner failed", error);
			throw writeError;
		}
		console.warn("Vector migration runner could not record its failure", writeError);
	}
}

async function runOwnedVectorMigrationPass(
	db: SqliteDatabase,
	options: { batchSize?: number; signal?: AbortSignal; shouldStop?: () => boolean },
	owner: { job: MigrationJob },
): Promise<void> {
	let existingJob = owner.job;
	if (await drainLocalRepairsWithoutResumingCancelledMigration(db, existingJob, options)) return;
	const client = await resolveMigrationClient(db, existingJob);
	if (!client) return;
	if (!withMigrationJobOwner(db, existingJob, () => true)) return;
	if (existingJob?.status === "cancelled") return;
	const targetModel = resolveEmbeddingClientVectorIdentityLabel(client);
	const requestedModel = client.model;
	const requestedRevision = client.identity?.requestedRevision ?? client.identity?.revision;
	if (!requestedRevision) {
		throw new TypeError("Embedding runtime identity is required to migrate persisted vectors");
	}
	const requestMetadata = {
		requested_model: requestedModel,
		requested_revision: requestedRevision,
	};
	const targetDisplay = client.identity?.revision
		? `${client.model}@${client.identity.revision.slice(0, 12)}`
		: client.model;
	const effectiveBatchSize = Math.max(1, options.batchSize ?? 50);
	const existingMetadata = (existingJob?.metadata ?? {}) as MigrationMetadata;
	const queuedSyncWorkCount =
		metadataMemoryIds(existingMetadata.pending_upsert_memory_ids).length +
		metadataMemoryIds(existingMetadata.pending_delete_memory_ids).length;
	let restartCompletedMigration = false;
	let reconciliationTargetCoverageComplete = false;
	const completedMetadata = existingMetadata;
	if (
		existingJob?.status === "completed" &&
		completedMetadata.target_model === targetModel &&
		queuedSyncWorkCount === 0
	) {
		const cleanupOwner = prepareCompletedCleanupOwner(db, targetModel, existingJob);
		if (!cleanupOwner) return;
		const cleanupResult = await finishCompletedCleanupPass(
			db,
			targetModel,
			cleanupOwner.metadata,
			cleanupOwner.job,
			options.signal,
			options.shouldStop,
		);
		if (
			!cleanupResult.continueMigration ||
			options.signal?.aborted ||
			(cleanupResult.restartFromBeginning &&
				(cleanupResult.staleScanExhausted || !hasSourceModelVectors(db, targetModel)))
		) {
			return;
		}
		restartCompletedMigration = cleanupResult.restartFromBeginning;
		reconciliationTargetCoverageComplete = cleanupResult.validatedTargetCoverageComplete;
		const refreshed = withMigrationJobOwner(db, existingJob, (latest) => latest);
		if (!refreshed) return;
		existingJob = refreshed;
		owner.job = existingJob;
	}
	if (existingJob) {
		const queuedSyncWork = await runQueuedSyncVectorWork(
			db,
			existingJob,
			client,
			targetModel,
			effectiveBatchSize,
			options.signal,
		);
		if (queuedSyncWork.completed || queuedSyncWork.superseded || options.signal?.aborted) {
			return;
		}
		if (drainsQueuedSyncBeforeCutover(queuedSyncWork.metadata)) {
			return;
		}
		owner.job = queuedSyncWork.job ?? existingJob;
		const refreshed = withMigrationJobOwner(db, owner.job, (latest) => latest);
		if (!refreshed) return;
		existingJob = refreshed;
		owner.job = existingJob;
	}
	const sourceModel = detectSourceModel(db, targetModel);
	const hasInFlightJob = hasInFlightMigrationJob(existingJob);
	// An incremental job may finish when its queue drains. Full scans must
	// still visit every memory so backfillVectors can repair partial chunks.
	const existingMeta = (existingJob?.metadata ?? {}) as MigrationMetadata;
	const existingJobTrigger = existingMeta.trigger;
	// Bootstrap is a fresh corpus scan. An old row for each ID does not prove
	// current chunk coverage, especially for edits below the previous cursor.
	const fromSyncTrigger =
		existingJobTrigger === SYNC_INCREMENTAL_TRIGGER && !isScanUnderWay(existingJob);
	const hasKnownIncompleteCoverage = Number(existingMeta.uncovered_target_memories ?? 0) > 0;
	if (!sourceModel && fromSyncTrigger && hasInFlightJob && !hasKnownIncompleteCoverage) {
		if (completeCoveredSyncJob(db, existingJob, targetModel, requestMetadata)) return;
	}
	// Use cached embeddable_total from an in-progress job to avoid a full table scan per tick.
	// Only recompute when starting a fresh migration or when the job is terminal.
	const isResumingJob = isActiveMigrationJob(existingJob);
	const embeddableTotal =
		isResumingJob && existingMeta.target_model === targetModel && existingMeta.embeddable_total
			? Number(existingMeta.embeddable_total)
			: countEmbeddableActiveMemories(db);
	if (embeddableTotal <= 0 && hasInFlightJob && !sourceModel) {
		withMigrationJobOwner(db, existingJob, () =>
			completeMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
				message: "No embeddable memories to re-index",
				progressCurrent: 0,
				progressTotal: 0,
				metadata: {
					...existingMeta,
					...requestMetadata,
					last_cursor_id: 0,
					processed_embeddable: 0,
					embeddable_total: 0,
				},
			}),
		);
		return;
	}
	if (sourceModel && embeddableTotal <= 0) {
		completeEmptySourceMigration(db, existingJob, targetModel, sourceModel, requestMetadata);
		return;
	}

	const job = existingJob;
	let metadata = nextMigrationMetadata(
		job,
		sourceModel,
		targetModel,
		requestedModel,
		requestedRevision,
		embeddableTotal,
		{
			restartFromBeginning: restartCompletedMigration,
			reconciliationTargetCoverageComplete,
		},
	);
	if (!job || job.status === "completed" || job.status === "failed") {
		const started = withMigrationJobOwner(db, job, (latest) =>
			startVectorMigrationJob(db, {
				title: "Re-indexing memories",
				message: resolveMigrationStartMessage(sourceModel, targetModel, targetDisplay),
				progressTotal: embeddableTotal,
				metadata: {
					...metadata,
					...mergeQueuedSyncMemoryIds(latest?.metadata ?? {}, {
						upsertMemoryIds: [],
						deleteMemoryIds: [],
					}),
					queue_revision: latest?.metadata?.queue_revision,
				},
			}),
		);
		if (!started) return;
		owner.job = started;
		metadata = started.metadata as MigrationMetadata;
	}

	const batch = selectNextMigrationBatch(db, targetModel, metadata, effectiveBatchSize);
	const processedEmbeddable = Math.min(
		embeddableTotal,
		(metadata.processed_embeddable ?? 0) + batch.embeddable,
	);

	if (batch.ids.length > 0) {
		await embedIncomplete(db, batch, { signal: options.signal, client });
		// If the signal fired mid-batch, backfillVectors may have processed
		// only a prefix of the batch. Don't advance the cursor or mark the
		// job completed in that case — the next tick after restart needs to
		// re-process this batch from the same cursor to cover any rows the
		// abort skipped. Leave the metadata untouched.
		if (options.signal?.aborted) return;
		const prunedCoveredRows = withMigrationJobOwner(db, owner.job, () =>
			pruneStaleCurrentModelVectors(db, batch.ids, targetModel),
		);
		if (prunedCoveredRows === undefined) return;
		const metadataAfterPrune: MigrationMetadata = {
			...metadata,
			removed_stale_rows: Number(metadata.removed_stale_rows ?? 0) + prunedCoveredRows,
		};
		if (batch.isLast) {
			await finalizeMigrationCutover(
				db,
				owner,
				targetModel,
				metadataAfterPrune,
				batch.lastId,
				processedEmbeddable,
				embeddableTotal,
				options.signal,
				options.shouldStop,
			);
			return;
		}
		db.transaction(() => {
			const latestJob = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
			if (!sameMigrationJob(owner.job, latestJob)) return;
			const latestMetadata = (latestJob?.metadata ?? {}) as MigrationMetadata;
			updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
				status: "running",
				message: `Re-indexed ${processedEmbeddable} of ${embeddableTotal} memories with ${targetDisplay}`,
				progressCurrent: processedEmbeddable,
				progressTotal: embeddableTotal,
				metadata: {
					...(sameQueuedSyncWork(latestMetadata, metadata) ? metadataAfterPrune : latestMetadata),
					removed_stale_rows:
						Number(latestMetadata.removed_stale_rows ?? metadata.removed_stale_rows ?? 0) +
						prunedCoveredRows,
					last_cursor_id: batch.lastId,
					processed_embeddable: processedEmbeddable,
					embeddable_total: embeddableTotal,
				},
			});
		}).immediate();
		return;
	}

	if (metadata.last_cursor_id && metadata.last_cursor_id > 0) {
		await finalizeMigrationCutover(
			db,
			owner,
			targetModel,
			metadata,
			metadata.last_cursor_id,
			embeddableTotal,
			embeddableTotal,
			options.signal,
			options.shouldStop,
		);
	}
}

function recordFailedMigrationJob(db: SqliteDatabase, error: unknown, owner: MigrationJob): void {
	withMigrationJobOwner(db, owner, (job) => {
		if (!job || job.status === "cancelled") return;
		const metadata = job.metadata ?? {};
		failMaintenanceJob(
			db,
			VECTOR_MODEL_MIGRATION_JOB,
			error instanceof Error ? error.message : String(error),
			{ metadata: { ...metadata, reconciliation_target_coverage_complete: undefined } },
		);
	});
}

/**
 * Returns false only when the lock blocked the write, so the caller can try
 * again later. A job that is no longer in flight keeps its own message.
 */
function writeLockWaitNotice(db: SqliteDatabase): boolean {
	try {
		db.transaction(() => {
			const job = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
			if (job?.status !== "running" && job?.status !== "pending") return;
			updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, { message: LOCK_WAIT_MESSAGE });
		}).immediate();
		return true;
	} catch (error) {
		if (isTransientSqliteBusy(error)) return false;
		throw error;
	}
}

export class VectorModelMigrationRunner {
	private readonly dbPath: string;
	private readonly signal?: AbortSignal;
	private readonly batchSize: number;
	private readonly intervalMs: number;
	private readonly idleIntervalMs: number;
	private readonly tickBudgetMs: number;
	private active = false;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private currentRun: Promise<void> | null = null;
	private lastTickWasIdle = false;
	private consecutiveBusyTicks = 0;
	private lockNoticeWritten = false;
	private readonly coverageGapCheckIntervalMs: number;
	private lastCoverageGapCheckAtMs: number | null = null;
	/** Memories this runner already queued for repair; each is tried once per process. */
	private readonly coverageGapQueued = new Set<number>();

	constructor(options: VectorModelMigrationOptions = {}) {
		this.dbPath = resolveDbPath(options.dbPath);
		this.signal = options.signal;
		this.batchSize = Math.max(1, options.batchSize ?? 50);
		this.intervalMs = Math.max(1000, options.intervalMs ?? 5000);
		this.idleIntervalMs = Math.max(1000, options.idleIntervalMs ?? IDLE_INTERVAL_MS);
		this.tickBudgetMs = Math.max(0, options.tickBudgetMs ?? 0);
		this.coverageGapCheckIntervalMs = Math.max(
			0,
			options.coverageGapCheckIntervalMs ?? COVERAGE_GAP_CHECK_INTERVAL_MS,
		);
	}

	start(): void {
		if (this.active) return;
		this.active = true;
		this.lastTickWasIdle = false;
		activeRunner = this;
		this.schedule(100);
	}

	async stop(): Promise<void> {
		this.active = false;
		if (activeRunner === this) activeRunner = null;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.currentRun) await this.currentRun;
	}

	/**
	 * Pulls the runner out of its idle cadence and schedules an immediate
	 * tick. Queue writers (sync bootstrap / incremental replication) call
	 * this through {@link wakeActiveVectorMigrationRunner} so freshly
	 * replicated memories don't sit unembedded for the full idle interval.
	 */
	wake(): void {
		if (!this.active) return;
		this.lastTickWasIdle = false;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
			this.schedule(100);
		}
	}

	private schedule(delayMs: number): void {
		if (!this.active || this.signal?.aborted) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			this.currentRun = this.runOnce()
				.catch((err) => {
					console.error("Vector migration runner tick failed:", err);
				})
				.finally(() => {
					this.currentRun = null;
					this.schedule(this.nextDelayMs());
				});
		}, delayMs);
		if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
	}

	private nextDelayMs(): number {
		if (this.consecutiveBusyTicks > 0) return busyRetryDelayMs(this.consecutiveBusyTicks);
		return this.lastTickWasIdle ? this.idleIntervalMs : this.intervalMs;
	}

	private async runOnce(): Promise<void> {
		if (!this.active || this.signal?.aborted) return;
		let db: SqliteDatabase | null = null;
		let owner: MigrationPassOwner | null = null;
		try {
			db = connectForWrite(this.dbPath);
			owner = { job: getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB), failureHandled: false };
			loadSqliteVec(db);
			this.lastTickWasIdle = await this.runPassesWithinBudget(db, owner);
			if (this.lastTickWasIdle && this.queueCoverageGap(db)) this.lastTickWasIdle = false;
			this.consecutiveBusyTicks = 0;
			this.lockNoticeWritten = false;
		} catch (error) {
			this.handleOwnedTickFailure(db, error, owner);
		} finally {
			db?.close();
		}
	}

	/**
	 * Runs passes on one connection until the job goes idle, the runner stops,
	 * or the tick budget is spent, and returns whether the last pass left the
	 * job idle. Every pass commits its own short write transactions, and
	 * inference runs outside them, so a longer tick does not lengthen any single
	 * write transaction. It does run more of them per minute.
	 */
	private async runPassesWithinBudget(
		db: SqliteDatabase,
		owner: MigrationPassOwner,
	): Promise<boolean> {
		const deadline = Date.now() + this.tickBudgetMs;
		while (true) {
			await runTrackedVectorMigrationPass(
				db,
				{
					batchSize: this.batchSize,
					signal: this.signal,
					shouldStop: () => !this.active,
				},
				owner,
			);
			owner.failureHandled = false;
			owner.job = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
			const idle = this.computeIdle(db);
			if (idle || !this.active || this.signal?.aborted || Date.now() >= deadline) return idle;
			// No transaction is open here. Let shutdown and timers run between batches.
			await yieldToEventLoop();
		}
	}

	/**
	 * Queues vectors for active memories that have none under the current model.
	 * Their queued work can be lost, for example when a sync pass commits memories
	 * and then fails to record their vector work, and nothing else would retry
	 * them once the job completed. Runs only after a completed job for the current
	 * model, so a model migration keeps its own path. Returns whether it queued work.
	 */
	private queueCoverageGap(db: SqliteDatabase): boolean {
		if (isEmbeddingDisabled()) return false;
		const now = Date.now();
		if (
			this.lastCoverageGapCheckAtMs !== null &&
			now - this.lastCoverageGapCheckAtMs < this.coverageGapCheckIntervalMs
		) {
			return false;
		}
		this.lastCoverageGapCheckAtMs = now;
		const job = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
		const meta = (job?.metadata ?? {}) as MigrationMetadata;
		const targetModel = tryResolveEmbeddingVectorIdentityLabel();
		if (job?.status !== "completed" || !targetModel || meta.target_model !== targetModel) {
			return false;
		}
		if (pendingQueuedSyncCount(meta) > 0 || meta.cleanup_pending) return false;
		const memoryIds = findActiveMemoriesMissingVectors(
			db,
			targetModel,
			COVERAGE_GAP_BATCH,
			this.coverageGapQueued,
		);
		if (memoryIds.length === 0) return false;
		try {
			queueVectorBackfill(
				db,
				{ upsertMemoryIds: memoryIds, deleteMemoryIds: [] },
				{
					resumeMigration: true,
					message: `Queued vectors for ${memoryIds.length} memories that had none`,
				},
			);
		} catch (error) {
			// Nothing was queued, for example because another writer held the lock:
			// check again on the next tick instead of after the interval.
			this.lastCoverageGapCheckAtMs = null;
			throw error;
		}
		// Only work that was recorded counts as tried.
		for (const memoryId of memoryIds) this.coverageGapQueued.add(memoryId);
		console.warn(
			`[codemem] vector catch-up queued ${memoryIds.length} memories that had no vectors`,
		);
		return true;
	}

	private handleOwnedTickFailure(
		db: SqliteDatabase | null,
		error: unknown,
		owner: MigrationPassOwner | null,
	): void {
		try {
			if (db && owner && !owner.failureHandled) recordOwnedMigrationFailure(db, error, owner);
		} catch (writeError) {
			this.handleTickFailure(db, writeError);
			return;
		}
		this.handleTickFailure(db, error);
	}

	private handleTickFailure(db: SqliteDatabase | null, error: unknown): void {
		if (isTransientSqliteBusy(error)) {
			this.recordBusyTick(db, error);
			return;
		}
		this.consecutiveBusyTicks = 0;
		this.lockNoticeWritten = false;
		// Treat exceptions as idle — a thrown tick is not going to unthrow
		// at 5s cadence. The failMaintenanceJob record captures the error;
		// the next tick at IDLE_INTERVAL_MS will retry.
		this.lastTickWasIdle = true;
		console.warn("Vector migration runner failed", error);
	}

	/**
	 * Lock contention is transient, so the job keeps its status instead of
	 * showing a failure, and the next tick runs well before the idle interval.
	 */
	private recordBusyTick(db: SqliteDatabase | null, error: unknown): void {
		this.consecutiveBusyTicks += 1;
		const retrySeconds = busyRetryDelayMs(this.consecutiveBusyTicks) / 1000;
		const message = error instanceof Error ? error.message : String(error);
		console.warn(
			`Vector migration runner found the database locked (${message}); retrying in ${retrySeconds}s`,
		);
		this.noteLongLockWait(db);
	}

	/**
	 * Best effort, once per locked streak: the write itself needs the lock, so an
	 * attempt blocked by the lock is retried on the next locked tick.
	 */
	private noteLongLockWait(db: SqliteDatabase | null): void {
		if (!db || this.lockNoticeWritten) return;
		if (this.consecutiveBusyTicks < BUSY_TICKS_BEFORE_LOCK_NOTICE) return;
		try {
			this.lockNoticeWritten = writeLockWaitNotice(db);
		} catch (error) {
			console.warn("Vector migration runner could not record the lock wait", error);
			this.lockNoticeWritten = true;
		}
	}

	private computeIdle(db: SqliteDatabase): boolean {
		// Embeddings disabled → the pass returns immediately with no work
		// possible. Polling fast adds nothing.
		if (isEmbeddingDisabled()) return true;
		const job = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
		if (job) {
			// Local repairs drain without resuming cancelled migrations.
			// Failed jobs retain their existing automatic retry behavior.
			const meta = (job.metadata ?? {}) as MigrationMetadata;
			if (job.status === "running" || job.status === "pending") {
				// A cutover retry slows the runner because each retry re-runs full
				// validation scans. Queued incremental work drains before cutover,
				// so a retry count left over from an earlier attempt must not slow it.
				if (drainsQueuedSyncBeforeCutover(meta)) return false;
				return Number(meta.cutover_retry_count ?? 0) > 0;
			}
			const queued =
				metadataMemoryIds(meta.pending_upsert_memory_ids).length +
				metadataMemoryIds(meta.pending_delete_memory_ids).length;
			if (queued > 0) return false;
			// A completed job with cleanup still owed (bounded stale batch not yet
			// exhausted, or a deferred cleanup pass) is known work, not a quiet
			// database. Keep it on the active cadence so it finishes promptly.
			return !meta.cleanup_pending || preservesCancelledMigration(job);
		}
		// No job row yet. Peek coverage directly to tell whether the first
		// tick on a fresh DB genuinely had nothing to do.
		const targetModel = tryResolveEmbeddingVectorIdentityLabel();
		if (!targetModel) return true;
		try {
			const uncovered = db
				.prepare(
					`SELECT COUNT(*) AS c FROM memory_items
					 WHERE active = 1
					   AND TRIM(COALESCE(title, '') || COALESCE(body_text, '')) != ''
					   AND id NOT IN (SELECT DISTINCT memory_id FROM memory_vectors WHERE model = ?)`,
				)
				.get(targetModel) as { c?: number } | undefined;
			if (Number(uncovered?.c ?? 0) > 0) return false;
			return detectSourceModel(db, targetModel) === null;
		} catch (error) {
			// Don't silently tick fast forever on a query failure; log so it
			// shows up in dogfood logs. Conservatively treat as non-idle so
			// the next tick tries again at full cadence.
			console.warn("Vector migration runner idle peek failed", error);
			return false;
		}
	}
}
