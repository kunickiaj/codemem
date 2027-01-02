import { isEmbeddingDisabled } from "./database-runtime-primitives.js";
import type { Database } from "./db.js";
import {
	getMaintenanceJob,
	type MaintenanceJobSnapshot,
	type StartMaintenanceJobInput,
	startMaintenanceJob,
	updateMaintenanceJob,
} from "./maintenance-jobs.js";
import { markVectorScanNeeded } from "./vector-scan-mark.js";

export const VECTOR_MODEL_MIGRATION_JOB = "vector_model_migration";
export const SYNC_INCREMENTAL_TRIGGER = "sync_incremental";

export class VectorMigrationJobGenerationError extends RangeError {}

export interface VectorBackfillWork {
	upsertMemoryIds: readonly number[];
	deleteMemoryIds: readonly number[];
}

export type VectorBackfillQueueMetadata = {
	target_model?: string | null;
	requested_model?: string | null;
	requested_revision?: string | null;
	removed_stale_rows?: number;
	cleanup_pending?: boolean;
	trigger?: string | null;
	pending_upsert_memory_ids?: number[];
	pending_delete_memory_ids?: number[];
	queue_revision?: number;
	job_generation?: number;
	/** Local repair may drain queued IDs without resuming a cancelled migration. */
	local_repair_preserves_migration_state?: boolean;
};

/** Replacement identity is allocated with the write, including inside an outer transaction. */
export function startVectorMigrationJob(
	db: Database,
	input: Omit<StartMaintenanceJobInput, "kind">,
): MaintenanceJobSnapshot {
	return db
		.transaction(() => {
			const existingJob = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
			const storedGeneration = existingJob?.metadata?.job_generation;
			const generation = storedGeneration === undefined ? 0 : storedGeneration;
			if (
				typeof generation !== "number" ||
				!Number.isSafeInteger(generation) ||
				generation < 0 ||
				generation === Number.MAX_SAFE_INTEGER
			) {
				throw new VectorMigrationJobGenerationError(
					"Vector migration job generation is invalid or exhausted",
				);
			}
			return startMaintenanceJob(db, {
				...input,
				kind: VECTOR_MODEL_MIGRATION_JOB,
				metadata: { ...input.metadata, job_generation: generation + 1 },
			});
		})
		.immediate();
}

function uniquePositiveIds(memoryIds: readonly number[]): number[] {
	return [
		...new Set(memoryIds.filter((memoryId) => Number.isInteger(memoryId) && memoryId > 0)),
	].sort((a, b) => a - b);
}

export function metadataMemoryIds(value: unknown): number[] {
	if (!Array.isArray(value)) return [];
	return uniquePositiveIds(value.filter((item): item is number => typeof item === "number"));
}

export function mergeQueuedSyncMemoryIds(
	metadata: VectorBackfillQueueMetadata,
	work: VectorBackfillWork,
): Pick<VectorBackfillQueueMetadata, "pending_upsert_memory_ids" | "pending_delete_memory_ids"> {
	const pendingUpsertMemoryIds = new Set(metadataMemoryIds(metadata.pending_upsert_memory_ids));
	const pendingDeleteMemoryIds = new Set(metadataMemoryIds(metadata.pending_delete_memory_ids));

	for (const memoryId of uniquePositiveIds(work.deleteMemoryIds)) {
		pendingUpsertMemoryIds.delete(memoryId);
		pendingDeleteMemoryIds.add(memoryId);
	}
	for (const memoryId of uniquePositiveIds(work.upsertMemoryIds)) {
		pendingDeleteMemoryIds.delete(memoryId);
		pendingUpsertMemoryIds.add(memoryId);
	}

	return {
		pending_upsert_memory_ids: [...pendingUpsertMemoryIds],
		pending_delete_memory_ids: [...pendingDeleteMemoryIds],
	};
}

type UnfinishedJob = MaintenanceJobSnapshot & { status: "pending" | "running" | "failed" };

function isUnfinished(job: MaintenanceJobSnapshot | null): job is UnfinishedJob {
	return job !== null && job.status !== "completed" && job.status !== "cancelled";
}

function retainedQueueMetadata(
	job: MaintenanceJobSnapshot | null,
	options: { resumeMigration?: boolean },
): VectorBackfillQueueMetadata {
	const metadata = (job?.metadata ?? {}) as VectorBackfillQueueMetadata;
	if (job?.status === "cancelled" && !options.resumeMigration) {
		return metadata;
	}
	if (isUnfinished(job)) return metadata;
	const cleanupMetadata: VectorBackfillQueueMetadata = metadata.cleanup_pending
		? {
				cleanup_pending: true,
				target_model: metadata.target_model,
				requested_model: metadata.requested_model,
				requested_revision: metadata.requested_revision,
				removed_stale_rows: metadata.removed_stale_rows,
				queue_revision: metadata.queue_revision,
			}
		: {};
	if (job?.status === "cancelled" && metadata.local_repair_preserves_migration_state) {
		// Explicit sync starts fresh, but repair IDs accumulated during cancellation must survive.
		return {
			...cleanupMetadata,
			pending_upsert_memory_ids: metadata.pending_upsert_memory_ids,
			pending_delete_memory_ids: metadata.pending_delete_memory_ids,
			queue_revision: metadata.queue_revision,
		};
	}
	return cleanupMetadata;
}

/** Whether there is nothing to queue, or only a scan to ask for. */
function handledWithoutQueue(db: Database, work: VectorBackfillWork): boolean {
	const queuedWork = mergeQueuedSyncMemoryIds({}, work);
	if (
		(queuedWork.pending_upsert_memory_ids?.length ?? 0) === 0 &&
		(queuedWork.pending_delete_memory_ids?.length ?? 0) === 0
	) {
		return true;
	}
	// With embeddings off nothing would work through a queue, so it would only grow.
	if (!isEmbeddingDisabled()) return false;
	markVectorScanNeeded(db, work);
	return true;
}

/** Persist intent on this connection; nested calls commit only with the outer transaction. */
export function queueVectorBackfill(
	db: Database,
	work: VectorBackfillWork,
	options: {
		resumeMigration?: boolean;
		/** What the job says it is doing, when more specific than the default. */
		message?: string;
	} = {},
): void {
	if (handledWithoutQueue(db, work)) return;

	db.transaction(() => {
		const existingJob = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
		const existingMetadata = retainedQueueMetadata(existingJob, options);
		const metadata: VectorBackfillQueueMetadata = {
			...existingMetadata,
			...mergeQueuedSyncMemoryIds(existingMetadata, work),
			queue_revision: Number(existingMetadata.queue_revision ?? 0) + 1,
		};
		if (
			!options.resumeMigration &&
			(existingJob?.status === "failed" || existingJob?.status === "cancelled")
		) {
			updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
				metadata: {
					...metadata,
					local_repair_preserves_migration_state: existingJob.status === "cancelled" || undefined,
				},
			});
			return;
		}
		// A job without a trigger is a scan of every memory. It keeps none, because the worker ends a
		// job with this trigger once its queue is empty and every memory has some vector.
		metadata.trigger ??= isUnfinished(existingJob) ? undefined : SYNC_INCREMENTAL_TRIGGER;
		metadata.local_repair_preserves_migration_state = undefined;
		// Every new or changed memory records its vector work here, so this wording
		// must not suggest the whole index is being rebuilt.
		const message =
			options.message ??
			(options.resumeMigration
				? "Queued vector catch-up for incremental sync data"
				: "Queued vectors for new or changed memories");
		const pendingWorkCount =
			metadataMemoryIds(metadata.pending_upsert_memory_ids).length +
			metadataMemoryIds(metadata.pending_delete_memory_ids).length;

		if (!isUnfinished(existingJob)) {
			startVectorMigrationJob(db, {
				title: "Indexing memories",
				status: "pending",
				message,
				progressTotal: null,
				metadata,
			});
			return;
		}

		updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
			status: "pending",
			message,
			progressCurrent:
				existingJob.status === "failed"
					? 0
					: Math.min(existingJob.progress.current, pendingWorkCount),
			progressTotal: existingJob.progress.total,
			metadata,
		});
	}).immediate();
}
