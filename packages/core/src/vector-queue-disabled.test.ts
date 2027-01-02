import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as embeddings from "./embeddings.js";
import { getMaintenanceJob, startMaintenanceJob } from "./maintenance-jobs.js";
import { pendingVectorFreshness } from "./semantic-query.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";
import { queueVectorBackfill } from "./vector-backfill-queue.js";
import { ensureVectorIndexReady } from "./vector-index-upgrade.js";
import {
	MAX_QUEUED_MEMORIES,
	queueVectorBackfillForIncrementalSync,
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

function store(ids: number[], body = "Body"): void {
	const now = new Date().toISOString();
	const insert = db.prepare(
		`INSERT INTO memory_items(id, session_id, kind, title, body_text, confidence,
		 tags_text, active, created_at, updated_at, metadata_json, rev, visibility)
		 VALUES (?, ?, 'feature', ?, ?, 0.5, '', 1, ?, ?, '{}', 1, 'shared')
		 ON CONFLICT(id) DO UPDATE SET body_text = excluded.body_text`,
	);
	for (const id of ids) insert.run(id, sessionId, `Memory ${id}`, `${body} ${id}`, now, now);
}

/** Writes memories and asks for their vectors, as a local write does. */
function write(ids: number[], body?: string): void {
	store(ids, body);
	queueVectorBackfill(db, { upsertMemoryIds: ids, deleteMemoryIds: [] });
}

const many = (from: number) =>
	Array.from({ length: MAX_QUEUED_MEMORIES + 1 }, (_, index) => from + index);

const metadata = () => getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)?.metadata ?? {};

/** The layout that a store with vectors has: they can be looked up by memory without vec0. */
function indexVectors(): void {
	ensureVectorIndexReady(db, { configuredModel: "test-model" });
}

async function settle(): Promise<void> {
	for (let pass = 0; pass < 40; pass++) await runVectorMigrationPass(db, { batchSize: 500 });
}

function vectorHashes(where = "", ...params: string[]): Map<number, string> {
	const rows = db
		.prepare(`SELECT memory_id, content_hash FROM memory_vectors WHERE 1 ${where}`)
		.all(...params) as Array<{ memory_id: number; content_hash: string }>;
	return new Map(rows.map((row) => [Number(row.memory_id), row.content_hash]));
}

/** The vectors that search can still match. */
function searchable(): Map<number, string> {
	const freshness = pendingVectorFreshness(db);
	return vectorHashes(freshness.sql, ...freshness.params);
}

async function indexed(ids: number[]): Promise<Map<number, string>> {
	write(ids);
	await settle();
	indexVectors();
	return vectorHashes();
}

describe("a vector queue that nothing works through", () => {
	it("keeps every ID up to the limit, and repairs a redacted memory afterwards", async () => {
		const before = await indexed([1, 2]);

		embeddingsOff(true);
		write([1], "Redacted");
		write([3]);

		expect(metadata().pending_upsert_memory_ids).toEqual([1, 3]);
		expect(metadata().scan_needed).toBeUndefined();
		embeddingsOff(false);
		expect(searchable().has(1)).toBe(false);
		await settle();
		expect([...vectorHashes().keys()].sort()).toEqual([1, 2, 3]);
		expect(searchable().get(1)).not.toBe(before.get(1));
	});

	it("past the limit keeps the memories with vectors and the deletions, then scans", async () => {
		const before = await indexed([1, 2]);

		embeddingsOff(true);
		write([1], "Redacted");
		db.prepare("UPDATE memory_items SET active = 0 WHERE id = 2").run();
		queueVectorBackfill(db, { upsertMemoryIds: [], deleteMemoryIds: [2] });
		write(many(10));

		expect(metadata()).toMatchObject({
			pending_upsert_memory_ids: [1],
			pending_delete_memory_ids: [2],
			scan_needed: true,
		});
		embeddingsOff(false);
		expect(searchable().has(1)).toBe(false);
		await settle();
		expect(vectorHashes().size).toBe(MAX_QUEUED_MEMORIES + 2);
		expect(vectorHashes().has(2)).toBe(false);
		expect(searchable().get(1)).not.toBe(before.get(1));
		expect(metadata().scan_needed).toBeUndefined();
	});

	it("keeps every ID of a cancelled migration past the limit, and leaves it cancelled", async () => {
		await indexed([1]);
		startMaintenanceJob(db, { kind: VECTOR_MODEL_MIGRATION_JOB, title: "Re-indexing" });
		db.prepare("UPDATE maintenance_jobs SET status = 'cancelled'").run();
		embeddingsOff(true);

		write(many(10));

		expect(getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)?.status).toBe("cancelled");
		expect(metadata().pending_upsert_memory_ids).toHaveLength(MAX_QUEUED_MEMORIES + 1);
		expect(metadata().scan_needed).toBeUndefined();
	});

	it("keeps asking for the scan when a queue pass under way finishes", async () => {
		await indexed([1]);
		store([1], "Edited");
		queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: [1], deleteMemoryIds: [] });
		vi.mocked(embeddings.embedTexts).mockImplementationOnce(async (texts) => {
			embeddingsOff(true);
			write(many(10));
			embeddingsOff(false);
			return texts.map(() => new Float32Array(384));
		});

		await runVectorMigrationPass(db);

		expect(metadata().scan_needed).toBe(true);
	});
});

describe("a long vector queue and a worker beside it", () => {
	it("counts deletions toward the limit", async () => {
		await indexed([1]);
		embeddingsOff(true);
		write(many(10).slice(1));

		queueVectorBackfill(db, { upsertMemoryIds: [], deleteMemoryIds: [1] });

		expect(metadata()).toMatchObject({
			pending_upsert_memory_ids: [],
			pending_delete_memory_ids: [1],
			scan_needed: true,
		});
	});

	it("keeps what was queued while a worker failed to get its embedding client", async () => {
		await indexed([1]);
		store([2]);
		queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: [2], deleteMemoryIds: [] });
		vi.mocked(embeddings.getEmbeddingClient).mockImplementationOnce(async () => {
			embeddingsOff(true);
			write([1], "Redacted");
			write(many(10));
			embeddingsOff(false);
			return null;
		});

		await runVectorMigrationPass(db);

		expect(metadata().pending_upsert_memory_ids).toEqual([1]);
		expect(metadata().scan_needed).toBe(true);
		expect(searchable().has(1)).toBe(false);
	});
});
