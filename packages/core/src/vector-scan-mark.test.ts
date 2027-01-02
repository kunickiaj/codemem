import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as embeddings from "./embeddings.js";
import { getMaintenanceJob, listMaintenanceJobs } from "./maintenance-jobs.js";
import { pendingVectorFreshness } from "./semantic-query.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";
import { ensureVectorIndexReady } from "./vector-index-upgrade.js";
import {
	queueVectorBackfillForIncrementalSync,
	queueVectorBackfillForSyncBootstrap,
	retireQueuedVectorWork,
	runVectorMigrationPass,
	VECTOR_MODEL_MIGRATION_JOB,
} from "./vector-migration.js";

vi.mock("./embeddings.js", async () => {
	const actual = await vi.importActual<typeof import("./embeddings.js")>("./embeddings.js");
	return {
		...actual,
		getEmbeddingClient: vi.fn(),
		embedTexts: vi.fn(),
		resolveEmbeddingClientVectorIdentityLabel: vi.fn(() => "test-model"),
		tryResolveEmbeddingVectorIdentityLabel: vi.fn(() => "test-model"),
	};
});

let db: InstanceType<typeof Database>;
let sessionId: number;

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "");
	db = new Database(":memory:");
	initTestSchema(db);
	sessionId = insertTestSession(db);
	vi.mocked(embeddings.getEmbeddingClient).mockResolvedValue({
		model: "test-model",
		dimensions: 384,
		identity: {
			package: "@huggingface/transformers",
			version: "4.2.0",
			model: "test-model",
			revision: "0123456789abcdef0123456789abcdef01234567",
			requestedRevision: "test-revision",
			dtype: "fp32",
			device: "cpu",
			pooling: "mean",
			normalization: "l2",
			dimensions: 384,
		},
		embed: vi.fn(),
	});
	vi.mocked(embeddings.embedTexts).mockImplementation(async (texts) =>
		texts.map(() => new Float32Array(384)),
	);
});

afterEach(() => {
	vi.unstubAllEnvs();
	db.close();
});

function embeddingsOff(off: boolean): void {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", off ? "1" : "");
}

/** Writes memories and asks for their vectors, as sync does. */
function write(ids: number[], body = "Body"): void {
	const now = new Date().toISOString();
	for (const id of ids) {
		db.prepare(
			`INSERT INTO memory_items(id, session_id, kind, title, body_text, confidence,
			 tags_text, active, created_at, updated_at, metadata_json, rev, visibility)
			 VALUES (?, ?, 'feature', ?, ?, 0.5, '', 1, ?, ?, '{}', 1, 'shared')
			 ON CONFLICT(id) DO UPDATE SET body_text = excluded.body_text`,
		).run(id, sessionId, `Memory ${id}`, `${body} ${id}`, now, now);
	}
	queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: ids, deleteMemoryIds: [] });
}

function remove(id: number): void {
	db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?").run(id);
	queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: [], deleteMemoryIds: [id] });
}

/** The layout that a store with vectors has: they can be looked up by memory without vec0. */
function indexVectors(): void {
	ensureVectorIndexReady(db, { configuredModel: "test-model" });
}

async function settle(batchSize = 50): Promise<void> {
	for (let pass = 0; pass < 20; pass++) await runVectorMigrationPass(db, { batchSize });
}

function vectorHashes(): Map<number, string> {
	const rows = db.prepare("SELECT memory_id, content_hash FROM memory_vectors").all() as Array<{
		memory_id: number;
		content_hash: string;
	}>;
	return new Map(rows.map((row) => [Number(row.memory_id), row.content_hash]));
}

function shownAsWaiting(): string[] {
	return listMaintenanceJobs(db)
		.filter((job) => job.status !== "completed" && job.status !== "cancelled")
		.map((job) => job.kind);
}

function storedSize(): number {
	const row = db
		.prepare("SELECT SUM(LENGTH(metadata_json)) AS size FROM maintenance_jobs")
		.get() as { size: number | null };
	return row.size ?? 0;
}

/** The memories whose stored vectors search checks against their current text. */
function checkedBySearch(): unknown[] {
	const freshness = pendingVectorFreshness(db);
	return freshness.params.length === 0 ? [] : (JSON.parse(String(freshness.params[0])) as number[]);
}

describe("vector work while embeddings are off", () => {
	it("stores nothing per change and shows no job as waiting", () => {
		embeddingsOff(true);
		write([1]);
		const size = storedSize();

		write([2, 3, 4, 5]);
		write([2], "Edited");
		queueVectorBackfillForSyncBootstrap(db);

		expect(storedSize()).toBe(size);
		expect(shownAsWaiting()).toEqual([]);
		expect(getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)).toBeNull();
	});

	it("indexes every change once embeddings are on again", async () => {
		write([1, 2, 3]);
		await settle();
		indexVectors();
		const before = vectorHashes();

		embeddingsOff(true);
		write([1], "Edited");
		remove(2);
		write([4]);
		expect(checkedBySearch()).toEqual([1]);

		embeddingsOff(false);
		await settle();

		const after = vectorHashes();
		expect([...after.keys()].sort()).toEqual([1, 3, 4]);
		expect(after.get(1)).not.toBe(before.get(1));
		expect(after.get(3)).toBe(before.get(3));
		expect(checkedBySearch()).toEqual([]);
		expect(shownAsWaiting()).toEqual([]);
	});

	it("reaches a memory that a scan under way had already passed", async () => {
		write([1, 2, 3]);
		await settle();
		db.prepare("DELETE FROM memory_vectors").run();
		queueVectorBackfillForSyncBootstrap(db);
		await runVectorMigrationPass(db, { batchSize: 2 });
		const passed = vectorHashes();
		expect(getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)?.status).toBe("running");

		embeddingsOff(true);
		write([1], "Edited");
		embeddingsOff(false);
		await runVectorMigrationPass(db, { batchSize: 2 });
		// The request waits for the scan under way to finish.
		expect(listMaintenanceJobs(db).map((job) => job.kind)).toContain("vector_scan_needed");
		await settle(2);

		expect(vectorHashes().get(1)).not.toBe(passed.get(1));
		expect(listMaintenanceJobs(db).map((job) => job.kind)).not.toContain("vector_scan_needed");
		expect(shownAsWaiting()).toEqual([]);
	});
});

describe("a queue that was already waiting", () => {
	it("sets a queue that is already waiting aside", async () => {
		write([1]);
		await settle();
		indexVectors();
		write([1], "Edited");
		write([2, 3]);
		expect(shownAsWaiting()).toEqual([VECTOR_MODEL_MIGRATION_JOB]);

		embeddingsOff(true);
		retireQueuedVectorWork(db);

		expect(shownAsWaiting()).toEqual([]);
		expect(checkedBySearch()).toEqual([1]);
		expect(
			getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)?.metadata?.pending_upsert_memory_ids,
		).toEqual([]);

		embeddingsOff(false);
		await settle();
		expect([...vectorHashes().keys()].sort()).toEqual([1, 2, 3]);
	});

	it("queues a memory by what it is now, whichever change came last", async () => {
		write([1, 2]);
		await settle();
		indexVectors();
		embeddingsOff(true);
		remove(1);
		embeddingsOff(false);
		db.prepare("UPDATE memory_items SET active = 1, body_text = 'Back again' WHERE id = 1").run();
		queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: [1], deleteMemoryIds: [] });
		vi.mocked(embeddings.getEmbeddingClient).mockResolvedValueOnce(null);

		await runVectorMigrationPass(db);

		expect(checkedBySearch()).toContain(1);
		expect(
			getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)?.metadata?.pending_delete_memory_ids,
		).not.toContain(1);
	});

	it("removes the vectors of a memory with a deletion time from a set-aside queue", async () => {
		write([1]);
		await settle();
		indexVectors();
		db.prepare("UPDATE memory_items SET deleted_at = updated_at WHERE id = 1").run();
		queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: [], deleteMemoryIds: [1] });

		embeddingsOff(true);
		retireQueuedVectorWork(db);
		embeddingsOff(false);
		vi.mocked(embeddings.getEmbeddingClient).mockResolvedValueOnce(null);
		await runVectorMigrationPass(db);

		expect(
			getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)?.metadata?.pending_delete_memory_ids,
		).toContain(1);
	});

	it("stays set aside when a pass that was under way finishes its step", async () => {
		write([1, 2, 3]);
		vi.mocked(embeddings.embedTexts).mockImplementationOnce(async (texts) => {
			embeddingsOff(true);
			retireQueuedVectorWork(db);
			embeddingsOff(false);
			return texts.map(() => new Float32Array(384));
		});

		await runVectorMigrationPass(db, { batchSize: 1 });

		expect(shownAsWaiting()).toEqual([]);
	});

	it("leaves the queue alone where embeddings are on", () => {
		write([1]);

		retireQueuedVectorWork(db);

		expect(shownAsWaiting()).toEqual([VECTOR_MODEL_MIGRATION_JOB]);
	});
});
