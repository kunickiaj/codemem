/*
 * A Space that is read from its start queues vectors for what its pages changed, and a scan of every
 * memory passes over the ones whose vectors are complete.
 */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSqliteVec } from "./db.js";
import * as embeddings from "./embeddings.js";
import { getMaintenanceJob, updateMaintenanceJob } from "./maintenance-jobs.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";
import { startVectorMigrationJob } from "./vector-backfill-queue.js";
import { createEmptyVectorLayout } from "./vector-layout.js";
import {
	MAX_QUEUED_MEMORIES,
	queueVectorBackfillForIncrementalSync,
	queueVectorBackfillForReadPage,
	queueVectorBackfillForSyncBootstrap,
	runVectorMigrationPass,
	VECTOR_MODEL_MIGRATION_JOB,
} from "./vector-migration.js";
import { ensureVectorWriteModel, prepareVectorWrites } from "./vector-writes.js";

vi.mock("./embeddings.js", async () => ({
	...(await vi.importActual<typeof import("./embeddings.js")>("./embeddings.js")),
	getEmbeddingClient: vi.fn(),
	embedTexts: vi.fn(),
	resolveEmbeddingClientVectorIdentityLabel: vi.fn(() => "test-model"),
	tryResolveEmbeddingVectorIdentityLabel: vi.fn(() => "test-model"),
}));

const embed = vi.mocked(embeddings.embedTexts);
const VECTOR = new Float32Array(384).fill(0.05);
const MANY = 600;

let db: Database.Database;
let session: number;

const job = () => getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB);
const text = (id: number) => `Title ${id}\nBody ${id}`;
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
const pass = () => runVectorMigrationPass(db, { batchSize: 10 });
const embeddedTexts = () => embed.mock.calls.flatMap(([texts]) => texts);

function addMemories(ids: number[]): void {
	const insert = db.prepare(`INSERT INTO memory_items(id, session_id, kind, title, body_text,
			confidence, tags_text, active, created_at, updated_at, metadata_json, rev, visibility)
		VALUES (?, ?, 'feature', ?, ?, 0.5, '', 1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z',
			'{}', 1, 'shared')`);
	db.transaction(() => {
		for (const id of ids) insert.run(id, session, `Title ${id}`, `Body ${id}`);
	})();
}

function addVectors(ids: number[], model = "test-model", embedded?: string): void {
	const rows = ids.map((memoryId) => ({
		memoryId,
		chunkIndex: 0,
		contentHash: embeddings.hashText(embedded ?? text(memoryId)),
		vector: VECTOR,
	}));
	db.transaction(() => {
		ensureVectorWriteModel(db, model);
		prepareVectorWrites(db)({ insert: { model, rows, expectedCount: rows.length } });
	}).immediate();
}

const readPage = (work: Partial<Parameters<typeof queueVectorBackfillForReadPage>[1]>) =>
	queueVectorBackfillForReadPage(db, {
		addedMemoryIds: [],
		changedMemoryIds: [],
		deleteMemoryIds: [],
		...work,
	});

async function passesUntilCompleted(): Promise<number> {
	for (let passes = 1; passes <= 20; passes++) {
		await pass();
		if (job()?.status === "completed") return passes;
	}
	throw new Error("the scan didn't end");
}

/** The reads of vector rows from vec0 inside a transaction. On a large store they take seconds. */
const lockedReads: string[] = [];
const statements: string[] = [];

beforeEach(() => {
	vi.clearAllMocks();
	db = new Database(":memory:", {
		verbose: (sql) => {
			statements.push(String(sql));
			const readsVec0 = /^\s*SELECT\b[\s\S]*\bFROM memory_vectors(_v1)?\b/.test(String(sql));
			if (readsVec0 && db.inTransaction) lockedReads.push(String(sql));
		},
	});
	loadSqliteVec(db);
	initTestSchema(db);
	db.exec("DROP TABLE IF EXISTS memory_vectors");
	createEmptyVectorLayout(db);
	session = insertTestSession(db);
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
	embed.mockImplementation(async (texts) => texts.map(() => VECTOR));
});

afterEach(() => {
	db.close();
});

/** A scan after a model change that got as far as the memory at `position`. */
function startModelScan(position = 40): void {
	startVectorMigrationJob(db, {
		title: "Re-indexing memories",
		status: "running",
		metadata: { source_model: "old-model", target_model: "test-model", last_cursor_id: position },
	});
}

describe("a page of a Space read from its start", () => {
	it("leaves the job as it is when it changed nothing", () => {
		startModelScan();
		const before = job();

		readPage({});

		expect(job()).toEqual(before);
	});

	it("queues what it added, changed and deleted, and a running scan keeps its position", () => {
		startModelScan();

		readPage({ addedMemoryIds: [50, 51], changedMemoryIds: [3], deleteMemoryIds: [7] });

		expect(job()?.metadata).toMatchObject({
			pending_upsert_memory_ids: [3, 50, 51],
			pending_delete_memory_ids: [7],
			source_model: "old-model",
			last_cursor_id: 40,
			job_generation: 1,
		});
	});

	it.each([
		["a few", [3]],
		["as many as may wait", range(1_000, MAX_QUEUED_MEMORIES)],
	])("keeps a cancelled scan and the memories that wait in it: %s", (_, waiting) => {
		startModelScan();
		queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: waiting, deleteMemoryIds: [] });
		updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, { status: "cancelled" });

		readPage({ addedMemoryIds: [50] });

		expect(job()).toMatchObject({
			status: "cancelled",
			metadata: { last_cursor_id: 40, pending_upsert_memory_ids: [...waiting, 50] },
		});
	});

	it.each([
		["at its first step", { last_cursor_id: 0 }],
		["in the middle", { last_cursor_id: 1 }],
		["that an earlier version labelled", { last_cursor_id: 1, trigger: "sync_incremental" }],
		["labelled at its first step", { last_cursor_id: 0, trigger: "sync_incremental" }],
	])("leaves an unfinished scan to check every other memory %s", async (_, position) => {
		addMemories([1, 2, 3, 4]);
		addVectors([1, 3]);
		addVectors([2], "test-model", "an older text");
		startVectorMigrationJob(db, {
			title: "Re-indexing memories",
			status: "running",
			metadata: { target_model: "test-model", embeddable_total: 3, ...position },
		});

		readPage({ addedMemoryIds: [4] });
		await passesUntilCompleted();

		expect(embeddedTexts()).toEqual([4, 2].map(text));
	});
});

describe("a page at the limit of waiting memories", () => {
	it("queues up to the limit one by one", () => {
		readPage({ addedMemoryIds: range(1, MAX_QUEUED_MEMORIES) });

		expect(job()?.metadata).toMatchObject({ trigger: "sync_incremental" });
		expect(job()?.metadata?.pending_upsert_memory_ids).toHaveLength(MAX_QUEUED_MEMORIES);
	});

	it("starts one scan beyond the limit, which later pages don't start again", () => {
		readPage({ addedMemoryIds: range(1, MAX_QUEUED_MEMORIES), deleteMemoryIds: [9_999] });

		readPage({ addedMemoryIds: [MAX_QUEUED_MEMORIES + 1] });

		expect(job()?.metadata).toMatchObject({
			trigger: "sync_bootstrap",
			last_cursor_id: 0,
			pending_upsert_memory_ids: [],
			pending_delete_memory_ids: [9_999],
		});
		const generation = job()?.metadata?.job_generation;
		for (const page of [1, 2, 3])
			readPage({ addedMemoryIds: range(page * 10_000, MAX_QUEUED_MEMORIES) });
		expect(job()?.metadata).toMatchObject({ job_generation: generation, last_cursor_id: 0 });
		expect(job()?.metadata?.pending_upsert_memory_ids).toHaveLength(MAX_QUEUED_MEMORIES);
	});

	it("keeps a changed memory queued when a scan starts, because its older vectors are still there", () => {
		addMemories([1, 2]);
		addVectors([2]);
		queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: [1, 2], deleteMemoryIds: [] });

		readPage({ addedMemoryIds: range(3, MAX_QUEUED_MEMORIES) });

		expect(job()?.metadata).toMatchObject({
			trigger: "sync_bootstrap",
			pending_upsert_memory_ids: [2],
		});
	});

	it("doesn't start a scan again that hasn't passed any memory yet", () => {
		startModelScan(0);

		readPage({ addedMemoryIds: range(1, MAX_QUEUED_MEMORIES + 1) });

		expect(job()?.metadata).toMatchObject({ source_model: "old-model", job_generation: 1 });
		expect(job()?.metadata?.pending_upsert_memory_ids).toBeUndefined();
	});

	it("starts a scan without the vector extension, and keeps the waiting memories queued", () => {
		const legacy = new Database(":memory:");
		loadSqliteVec(legacy);
		initTestSchema(legacy);
		const withoutExtension = new Database(legacy.serialize());
		legacy.close();
		db.close();
		db = withoutExtension;
		expect(() => db.prepare("SELECT memory_id FROM memory_vectors")).toThrow("no such module");
		readPage({ addedMemoryIds: range(1, MAX_QUEUED_MEMORIES) });

		readPage({ addedMemoryIds: [MAX_QUEUED_MEMORIES + 1] });

		expect(job()?.metadata).toMatchObject({ trigger: "sync_bootstrap", last_cursor_id: 0 });
		expect(job()?.metadata?.pending_upsert_memory_ids).toEqual(range(1, MAX_QUEUED_MEMORIES + 1));
	});

	it("looks up the vectors of waiting memories by index", () => {
		addMemories([1]);
		addVectors([1]);
		readPage({ addedMemoryIds: range(1, MAX_QUEUED_MEMORIES) });
		statements.length = 0;

		readPage({ addedMemoryIds: [MAX_QUEUED_MEMORIES + 1] });

		const lookups = statements.filter((sql) => /memory_id IN \(SELECT value/.test(sql));
		expect(lookups).not.toEqual([]);
		for (const sql of lookups) {
			const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>;
			expect(plan.map(({ detail }) => detail).join()).not.toContain("SCAN validated_vector_rows");
		}
	});

	it("leaves only memories that the running scan still reaches to it", () => {
		startModelScan();
		const waiting = range(1_000, MAX_QUEUED_MEMORIES);
		queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: waiting, deleteMemoryIds: [] });

		readPage({ addedMemoryIds: [39, 41], changedMemoryIds: [90] });

		expect(job()?.metadata).toMatchObject({ last_cursor_id: 40, job_generation: 1 });
		expect(job()?.metadata?.pending_upsert_memory_ids).toEqual([...waiting, 39, 90]);
	});

	it("starts no scan for a deletion while too many memories wait", () => {
		const waiting = range(1, MAX_QUEUED_MEMORIES + 1);
		queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: waiting, deleteMemoryIds: [] });

		readPage({ deleteMemoryIds: [9_999] });

		expect(job()?.metadata).toMatchObject({
			trigger: "sync_incremental",
			pending_upsert_memory_ids: waiting,
			pending_delete_memory_ids: [9_999],
		});
	});
});

describe("a scan of every memory", () => {
	it("ends within a few passes when all vectors are complete, and embeds nothing", async () => {
		addMemories(range(1, MANY));
		addVectors(range(1, MANY));
		queueVectorBackfillForSyncBootstrap(db);

		expect(await passesUntilCompleted()).toBe(3);

		expect(embed).not.toHaveBeenCalled();
	});

	it("goes on at the position where an earlier version left it", async () => {
		addMemories(range(1, MANY));
		addVectors(range(101, MANY - 100));
		queueVectorBackfillForSyncBootstrap(db);
		updateMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB, {
			status: "running",
			metadata: { ...job()?.metadata, target_model: "test-model", last_cursor_id: 95 },
		});

		await pass();

		expect(embeddedTexts()).toEqual(range(96, 5).map(text));
	});

	it("embeds only the memories without complete vectors, and every one of them", async () => {
		addMemories(range(1, MANY));
		const missing = [1, ...range(300, 25), MANY];
		addVectors(range(1, MANY).filter((id) => !missing.includes(id)));
		queueVectorBackfillForSyncBootstrap(db);

		await passesUntilCompleted();

		expect(embeddedTexts()).toEqual(missing.map(text));
	});

	it("embeds nothing in a step that finds only complete vectors", async () => {
		addMemories(range(1, MANY));
		addVectors(range(1, MANY - 1));
		queueVectorBackfillForSyncBootstrap(db);

		await pass();
		expect(embed).not.toHaveBeenCalled();
		await passesUntilCompleted();

		expect(embeddedTexts()).toEqual([text(MANY)]);
	});

	it("gives vectors to a memory that arrives while the last ones are embedded", async () => {
		addMemories([1, 2]);
		queueVectorBackfillForSyncBootstrap(db);
		embed.mockImplementationOnce(async (texts) => {
			addMemories([3]);
			return texts.map(() => VECTOR);
		});

		await passesUntilCompleted();

		expect(embeddedTexts()).toEqual([1, 2, 3].map(text));
	});

	it("reads no vector rows from vec0 while it holds the write lock", async () => {
		addMemories(range(1, 20));
		addVectors(range(1, 19));
		queueVectorBackfillForSyncBootstrap(db);
		lockedReads.length = 0;

		await passesUntilCompleted();

		expect(lockedReads).toEqual([]);
	});
});

describe("the end of queued work", () => {
	it("reads no vector rows from vec0 while it holds the write lock", async () => {
		addMemories([1, 2]);
		addVectors([1]);
		queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: [2], deleteMemoryIds: [] });

		lockedReads.length = 0;

		await pass();

		expect(lockedReads).toEqual([]);
		expect(job()?.status).toBe("completed");
	});

	it("isn't the end of the job while another model's vectors are stored", async () => {
		addMemories([1, 2]);
		addVectors([1], "old-model");
		queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: [2], deleteMemoryIds: [] });

		await passesUntilCompleted();

		expect(embeddedTexts()).toEqual([2, 1].map(text));
		const models = db.prepare("SELECT DISTINCT model FROM memory_vectors").pluck().all();
		expect(models).toEqual(["test-model"]);
	});
});
