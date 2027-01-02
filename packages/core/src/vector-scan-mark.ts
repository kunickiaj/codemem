/*
 * What a process with embeddings turned off records instead of queuing vector work: that a complete
 * scan is needed, and the memories whose vectors are now wrong. The setting is each process's own, so
 * another process can be embedding the same store. The record is a completed job, because a pending
 * one would be shown as waiting for something that nothing does.
 */

import type { Database } from "./db.js";
import { LIVE_MEMORY_CLAUSES } from "./filters.js";
import { getMaintenanceJob } from "./maintenance-jobs.js";
import { tableExists } from "./schema-lookups.js";
import { resolveVectorLayout } from "./vector-layout.js";
import { hasIndexedVectorMetadata, readVectorMetadataRows } from "./vector-metadata-rows.js";

export const VECTOR_SCAN_NEEDED_JOB = "vector_scan_needed";

export interface VectorScanMark {
	upsertMemoryIds: number[];
	deleteMemoryIds: number[];
}

/**
 * Those of the memories that may have vectors, which search must not use for a newer text. Without
 * the indexed table that is all of them: vec0 is slow to read, and not loaded while embeddings are off.
 */
export function mayHaveVectors(db: Database, memoryIds: readonly number[]): number[] {
	if (!hasIndexedVectorMetadata(db)) return [...memoryIds];
	const rows = readVectorMetadataRows(db, { memoryIds: [...memoryIds] }, "vector-queue-overflow");
	const found = new Set(Array.from(rows, ({ memory_id }) => Number(memory_id)));
	return memoryIds.filter((id) => found.has(id));
}

/** Whether nothing was ever embedded. The row list of vec0 is a plain table. */
function hasNoStoredVectors(db: Database): boolean {
	try {
		const layout = resolveVectorLayout(db);
		if (layout.kind === "absent") return true;
		return db.prepare(`SELECT 1 FROM ${layout.rowidsName} LIMIT 1`).get() === undefined;
	} catch {
		// A layout that can't be read may hold vectors.
		return false;
	}
}

export function readVectorScanMark(db: Database): VectorScanMark | null {
	if (!tableExists(db, "maintenance_jobs")) return null;
	// Read directly: search uses this on a read-only connection.
	const row = db
		.prepare("SELECT metadata_json FROM maintenance_jobs WHERE kind = ?")
		.get(VECTOR_SCAN_NEEDED_JOB) as { metadata_json: string | null } | undefined;
	if (!row) return null;
	const metadata = JSON.parse(row.metadata_json ?? "{}") as Record<string, unknown>;
	const ids = (value: unknown) => (Array.isArray(value) ? (value as number[]) : []);
	return {
		upsertMemoryIds: ids(metadata.upsert_memory_ids),
		deleteMemoryIds: ids(metadata.delete_memory_ids),
	};
}

/** Call in the transaction that wrote the content. It writes only when there is something new. */
export function markVectorScanNeeded(
	db: Database,
	work: { upsertMemoryIds: readonly number[]; deleteMemoryIds: readonly number[] },
): void {
	db.transaction(() => {
		// Creates the table where an older store lacks it.
		getMaintenanceJob(db, VECTOR_SCAN_NEEDED_JOB);
		const mark = readVectorScanMark(db);
		const upserts = new Set(mark?.upsertMemoryIds);
		const deletes = new Set(mark?.deleteMemoryIds);
		const before = upserts.size + deletes.size;
		const withVectors = (ids: readonly number[]) =>
			ids.length === 0 || hasNoStoredVectors(db) ? [] : mayHaveVectors(db, ids);
		for (const id of withVectors(work.deleteMemoryIds)) {
			upserts.delete(id);
			deletes.add(id);
		}
		for (const id of withVectors(work.upsertMemoryIds)) {
			deletes.delete(id);
			upserts.add(id);
		}
		const metadata = { upsert_memory_ids: [...upserts], delete_memory_ids: [...deletes] };
		const changed =
			upserts.size + deletes.size !== before ||
			work.deleteMemoryIds.some((id) => mark?.upsertMemoryIds.includes(id)) ||
			work.upsertMemoryIds.some((id) => mark?.deleteMemoryIds.includes(id));
		if (mark && !changed) return;
		db.prepare(`INSERT INTO maintenance_jobs(kind, title, status, metadata_json, updated_at)
			VALUES (?, 'Vector scan needed', 'completed', ?, ?)
			ON CONFLICT(kind) DO UPDATE SET metadata_json = excluded.metadata_json,
				updated_at = excluded.updated_at`).run(
			VECTOR_SCAN_NEEDED_JOB,
			JSON.stringify(metadata),
			new Date().toISOString(),
		);
	})();
}

/**
 * The mark and a queue can hold opposite work for one memory, and neither says which is newer. The
 * stored memory does.
 */
export function vectorWorkByCurrentState(
	db: Database,
	memoryIds: readonly number[],
): VectorScanMark {
	const active = new Set(
		db
			.prepare(
				`SELECT id FROM memory_items WHERE ${LIVE_MEMORY_CLAUSES.join(" AND ")}
				AND id IN (SELECT value FROM json_each(?))`,
			)
			.pluck()
			.all(JSON.stringify(memoryIds)) as number[],
	);
	return {
		upsertMemoryIds: memoryIds.filter((id) => active.has(id)),
		deleteMemoryIds: memoryIds.filter((id) => !active.has(id)),
	};
}

/** Keeps the request for a scan, after its memories were queued. */
export function forgetMarkedMemories(db: Database): void {
	db.prepare("UPDATE maintenance_jobs SET metadata_json = NULL WHERE kind = ?").run(
		VECTOR_SCAN_NEEDED_JOB,
	);
}

export function clearVectorScanMark(db: Database): void {
	db.prepare("DELETE FROM maintenance_jobs WHERE kind = ?").run(VECTOR_SCAN_NEEDED_JOB);
}
