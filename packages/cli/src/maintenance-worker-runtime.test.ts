import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect,
	createLearningConfirmationMaintenance,
	createProjectLearningMaintenance,
	type Database,
	getMaintenanceJob,
	LedgerRetentionRunner,
	MemoryStore,
	reviewLearning,
	SyncAttemptRetentionRunner,
	startMaintenanceJob,
	updateMaintenanceJob,
	VECTOR_MODEL_MIGRATION_JOB,
	VectorModelMigrationRunner,
} from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createSequentialBackfillCoordinator,
	type MaintenanceWorkerLogger,
	startMaintenanceWorkerRuntime,
} from "./maintenance-worker-runtime.js";

vi.mock("@codemem/core", async (importOriginal) => {
	const core = await importOriginal<typeof import("@codemem/core")>();
	return {
		...core,
		createLearningConfirmationMaintenance: vi.fn(core.createLearningConfirmationMaintenance),
		createProjectLearningMaintenance: vi.fn(core.createProjectLearningMaintenance),
	};
});

const repositoryIdentity = "fixture/review";

function localMemory(store: MemoryStore, excerpt: string, repository = repositoryIdentity) {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at,metadata_json) VALUES(?,?)")
		.run(new Date().toISOString(), JSON.stringify({ codemem_repository_identity: repository }));
	return store.remember(
		Number(session.lastInsertRowid),
		"decision",
		`Fixture ${session.lastInsertRowid}`,
		excerpt,
		0.9,
		[],
		{ actor_id: store.actorId, visibility: "private" },
		{ replicate: false },
	);
}

function confirmFixture(store: MemoryStore, excerpt: string) {
	const memoryId = localMemory(store, excerpt);
	const draft = {
		memoryId,
		sourceKind: "explicit_request" as const,
		excerpt,
		conditions: { taskKey: "test", tool: "runner", toolVersion: "2" },
		validUntil: null,
	};
	const preview = reviewLearning(store, {
		repositoryIdentity,
		operation: { kind: "previewSource", ...draft },
	});
	if (!preview || !("requestKey" in preview)) throw new Error("Missing confirmation preview");
	const { memoryRev, validFrom, requestKey, previewToken } = preview;
	if (!validFrom || !requestKey || !previewToken) throw new Error("Incomplete preview");
	expect(
		reviewLearning(store, {
			repositoryIdentity,
			operation: {
				kind: "confirmSource",
				...draft,
				memoryRev,
				validFrom,
				requestKey,
				previewToken,
			},
		}),
	).toMatchObject({ confirmed: true });
	return memoryId;
}

function grantStandingFixture(store: MemoryStore, memoryId: number) {
	const preview = reviewLearning(store, {
		repositoryIdentity,
		operation: { kind: "previewStanding", memoryId },
	});
	if (!preview || !("previewToken" in preview) || !preview.previewToken)
		throw new Error("Missing standing preview");
	expect(
		reviewLearning(store, {
			repositoryIdentity,
			operation: {
				kind: "confirmStanding",
				memoryId,
				action: "standing_project",
				previewToken: preview.previewToken,
			},
		}),
	).toBeTruthy();
}

function setAdaptive(store: MemoryStore, enabled: boolean) {
	const prefs = reviewLearning(store, { operation: { kind: "preferences" } });
	if (!prefs || !("ownerBinding" in prefs)) throw new Error("Missing preferences");
	expect(
		reviewLearning(store, {
			operation: { kind: "setAdaptive", enabled, binding: prefs.adaptive.binding },
		}),
	).toMatchObject({ adaptive: { enabled } });
}

function setupLearningRuntimeTests() {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.mocked(createLearningConfirmationMaintenance).mockClear();
		vi.mocked(createProjectLearningMaintenance).mockClear();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});
}

describe("maintenance worker learning", () => {
	setupLearningRuntimeTests();

	it("discovers new local observations without confirmation or provider dispatch", async () => {
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		using directory = mkdtempDisposableSync(join(tmpdir(), "learning-discovery-"));
		const logger = { step: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const runtime = startMaintenanceWorkerRuntime({
			dbPath: join(directory.path, "store.sqlite"),
			logger,
		});
		try {
			const store = vi.mocked(createProjectLearningMaintenance).mock.calls[0]?.[0];
			if (!(store instanceof MemoryStore)) throw new Error("Missing maintenance store");
			expect(vi.mocked(createProjectLearningMaintenance).mock.calls[0]?.[1]).toMatchObject({
				subscriptionComparisons: true,
				launchDirectory: process.cwd(),
			});
			const pending = () =>
				store.db
					.prepare("SELECT memory_id FROM local_learning_pending ORDER BY memory_id")
					.pluck()
					.all();
			localMemory(store, "Before opt-in.");
			await vi.advanceTimersByTimeAsync(1000);
			expect(pending()).toEqual([]);
			setAdaptive(store, true);
			localMemory(store, "Unknown project.", "");
			const id = localMemory(store, "Use the new wrapper.");
			await vi.advanceTimersByTimeAsync(3000);
			expect(pending()).toEqual([id]);
			expect(store.db.prepare("SELECT * FROM project_learning_comparisons").all()).toEqual([]);
			setAdaptive(store, false);
			expect(pending()).toEqual([]);
			localMemory(store, "While disabled.");
			setAdaptive(store, true);
			const next = localMemory(store, "Use another wrapper.");
			await vi.advanceTimersByTimeAsync(2000);
			expect(pending()).toEqual([next]);
			store.db.prepare("UPDATE memory_items SET active=0 WHERE id=?").run(next);
			expect(pending()).toEqual([]);
			expect(logger.warn).not.toHaveBeenCalledWith(
				"Local learning maintenance could not complete a pass",
			);
		} finally {
			await runtime.stop();
		}
	});

	it("prepares Viewer confirmations only while opted in, regardless of environment", async () => {
		vi.stubEnv("CODEMEM_LEARNING_ENABLED", "true");
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		const logger = { step: vi.fn(), warn: vi.fn(), error: vi.fn() };
		using directory = mkdtempDisposableSync(join(tmpdir(), "learning-runtime-"));
		const runtime = startMaintenanceWorkerRuntime({
			dbPath: join(directory.path, "store.sqlite"),
			logger,
		});
		const store = vi.mocked(createProjectLearningMaintenance).mock.calls[0]?.[0];
		try {
			expect(createProjectLearningMaintenance).toHaveBeenCalledOnce();
			expect(
				vi.mocked(createProjectLearningMaintenance).mock.calls[0]?.[1]?.extract,
			).toBeUndefined();
			expect(createLearningConfirmationMaintenance).not.toHaveBeenCalled();
			if (!(store instanceof MemoryStore)) throw new Error("Missing maintenance store");
			const list = () => reviewLearning(store, { repositoryIdentity, operation: { kind: "list" } });
			const excerpt = "Use the local wrapper.";
			confirmFixture(store, excerpt);
			await vi.advanceTimersByTimeAsync(1000);
			expect(list()).toMatchObject({ items: [] });
			setAdaptive(store, true);
			await vi.advanceTimersByTimeAsync(1000);
			expect(list()).toMatchObject({ items: [{ status: "pending", title: excerpt }] });
			setAdaptive(store, false);
			confirmFixture(store, "Use a separate output directory.");
			await vi.advanceTimersByTimeAsync(2000);
			expect(list()).toMatchObject({ items: [{ status: "pending", title: excerpt }] });
			expect(logger.warn).not.toHaveBeenCalledWith(
				"Local learning maintenance could not complete a pass",
			);
		} finally {
			await runtime.stop();
		}
		expect(store?.db.open).toBe(false);
	});
});

describe("maintenance worker learning integration", () => {
	setupLearningRuntimeTests();

	it("prepares a second review while supervised extraction is still pending", async () => {
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		using directory = mkdtempDisposableSync(join(tmpdir(), "learning-concurrent-"));
		const response = Promise.withResolvers<string>();
		const extract = vi.fn(() => response.promise);
		const runtime = startMaintenanceWorkerRuntime({
			dbPath: join(directory.path, "store.sqlite"),
			learningExtraction: extract,
			logger: { step: vi.fn(), warn: vi.fn(), error: vi.fn() },
		});
		try {
			const store = vi.mocked(createProjectLearningMaintenance).mock.calls[0]?.[0];
			if (!(store instanceof MemoryStore)) throw new Error("Missing maintenance store");
			setAdaptive(store, true);
			grantStandingFixture(store, confirmFixture(store, "Use the local wrapper."));
			await vi.advanceTimersByTimeAsync(1000);
			expect(extract).toHaveBeenCalledOnce();
			expect(store.db.inTransaction).toBe(false);
			const title = "Use a separate output directory.";
			confirmFixture(store, title);
			await vi.advanceTimersByTimeAsync(1000);
			const list = reviewLearning(store, { repositoryIdentity, operation: { kind: "list" } });
			expect(list).toMatchObject({
				items: expect.arrayContaining([expect.objectContaining({ title, status: "pending" })]),
			});
			expect(extract).toHaveBeenCalledOnce();
		} finally {
			response.resolve('{"lesson":null}');
			await runtime.stop();
		}
	});
});

describe("maintenance worker learning injection", () => {
	setupLearningRuntimeTests();

	it("runs supervised extraction separately and stops both runners before closing the store", async () => {
		const factory = vi.mocked(createProjectLearningMaintenance);
		const extract = vi.fn(async () => "");
		const onReconciliation = vi.fn();
		const signal = new AbortController().signal;
		const events: string[] = [];
		for (const name of ["reviews", "extraction"]) {
			factory.mockImplementationOnce((store) => ({
				start: () => events.push(`start ${name}`),
				async stop() {
					expect(store.db.open).toBe(true);
					events.push(`stop ${name}`);
				},
			}));
		}
		using directory = mkdtempDisposableSync(join(tmpdir(), "learning-supervised-"));
		const runtime = startMaintenanceWorkerRuntime({
			dbPath: join(directory.path, "store.sqlite"),
			signal,
			learningExtraction: extract,
			onLearningReconciliation: onReconciliation,
		});
		await runtime.stop();
		const store = factory.mock.calls[0]?.[0];
		expect(events).toEqual([
			"start reviews",
			"start extraction",
			"stop extraction",
			"stop reviews",
		]);
		expect(factory.mock.calls[0]?.[1]).toEqual({ signal, onError: expect.any(Function) });
		expect(factory).toHaveBeenNthCalledWith(2, store, {
			signal,
			extract,
			onReconciliation,
			onError: expect.any(Function),
		});
		expect(store?.db.open).toBe(false);
	});

	it("closes the store without leaving a timer when learning setup fails", () => {
		const factory = vi.mocked(createLearningConfirmationMaintenance);
		const before = vi.getTimerCount();
		const failure = new Error("setup failed");
		factory.mockImplementationOnce(() => {
			throw failure;
		});
		expect(() =>
			startMaintenanceWorkerRuntime({
				dbPath: ":memory:",
				learningConfirmation: { enabled: true, repositoryIdentity: "synthetic/repo" },
			}),
		).toThrow(failure);
		expect.soft(factory.mock.calls[0]?.[0].db.open).toBe(false);
		expect(vi.getTimerCount()).toBe(before);
	});

	it("starts the explicitly injected learning runner and stops it before closing the store", async () => {
		const start = vi.fn();
		const stop = vi.fn();
		const factory = vi.mocked(createLearningConfirmationMaintenance);
		factory.mockImplementationOnce((store) => ({
			start,
			stop: async () => {
				expect(store.db.open).toBe(true);
				stop();
			},
			tick: async () => undefined,
		}));
		const signal = new AbortController().signal;
		const learningConfirmation = { enabled: true, repositoryIdentity: "synthetic/repo" } as const;
		const logger = { step: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const runtime = startMaintenanceWorkerRuntime({
			dbPath: ":memory:",
			logger,
			signal,
			learningConfirmation,
			learningExtraction: vi.fn(async () => ""),
			onLearningReconciliation: vi.fn(),
		});
		expect(factory).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ db: expect.anything() }),
			learningConfirmation,
			expect.objectContaining({ signal }),
		);
		expect(start).toHaveBeenCalledTimes(1);
		expect(createProjectLearningMaintenance).not.toHaveBeenCalled();
		await runtime.stop();
		expect(stop).toHaveBeenCalledTimes(1);
	});
});

describe("maintenance worker runtime", () => {
	let db: Database;

	beforeEach(() => {
		vi.useFakeTimers();
		db = connect(":memory:");
	});

	afterEach(() => {
		db.close();
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it("stops a failed active backfill even when its pending predicate remains true", async () => {
		const logger: MaintenanceWorkerLogger = {
			step: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
		};
		const runner = {
			start: vi.fn(() => {
				updateMaintenanceJob(db, "test_backfill", { status: "failed" });
			}),
			stop: vi.fn(async () => {}),
		};
		startMaintenanceJob(db, {
			kind: "test_backfill",
			title: "Test backfill",
			status: "running",
		});

		const coordinator = createSequentialBackfillCoordinator(
			{ db } as never,
			[
				{
					name: "Test",
					kind: "test_backfill",
					isPending: () => true,
					createRunner: () => runner,
				},
			],
			{ logger },
		);

		coordinator.start();
		await vi.advanceTimersByTimeAsync(1000);

		expect(runner.start).toHaveBeenCalledTimes(1);
		expect(runner.stop).toHaveBeenCalledTimes(1);
		expect(logger.warn).toHaveBeenCalledWith(
			"Test backfill failed and will be retried on a later startup",
		);
	});

	it("constructs vector migration with bounded batches and the default idle cadence", async () => {
		// Arrange
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "0");
		let vectorRunner: VectorModelMigrationRunner | null = null;
		const logger: MaintenanceWorkerLogger = {
			step: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
		};
		vi.spyOn(VectorModelMigrationRunner.prototype, "start").mockImplementation(function (
			this: VectorModelMigrationRunner,
		) {
			vectorRunner = this;
		});

		// Act
		const runtime = startMaintenanceWorkerRuntime({ dbPath: ":memory:", logger });
		await runtime.stop();

		// Assert
		const configuredBatchSize = (vectorRunner as unknown as { batchSize: number } | null)
			?.batchSize;
		const configuredIdleInterval = (vectorRunner as unknown as { idleIntervalMs: number } | null)
			?.idleIntervalMs;
		const configuredTickBudget = (vectorRunner as unknown as { tickBudgetMs: number } | null)
			?.tickBudgetMs;
		expect(configuredBatchSize).toBe(10);
		expect(configuredIdleInterval).toBeGreaterThanOrEqual(60_000);
		// Several short batches per tick, each with its own write transaction.
		expect(configuredTickBudget).toBe(5_000);
	});

	it("starts and stops retrieval ledger retention whatever the sync settings are", async () => {
		// Arrange
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		const started: LedgerRetentionRunner[] = [];
		const start = vi.spyOn(LedgerRetentionRunner.prototype, "start").mockImplementation(function (
			this: LedgerRetentionRunner,
		) {
			started.push(this);
		});
		const stop = vi.spyOn(LedgerRetentionRunner.prototype, "stop").mockResolvedValue();
		const logger: MaintenanceWorkerLogger = { step: vi.fn(), warn: vi.fn(), error: vi.fn() };

		// Act
		const runtime = startMaintenanceWorkerRuntime({ dbPath: ":memory:", logger });
		await runtime.stop();

		// Assert: one runner, logging through the worker's logger.
		expect(start).toHaveBeenCalledTimes(1);
		expect(stop).toHaveBeenCalledTimes(1);
		expect((started[0] as unknown as { logger: MaintenanceWorkerLogger }).logger).toBe(logger);
	});

	it("starts and stops sync attempt retention whatever the sync settings are", async () => {
		// Arrange
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		const started: SyncAttemptRetentionRunner[] = [];
		const start = vi
			.spyOn(SyncAttemptRetentionRunner.prototype, "start")
			.mockImplementation(function (this: SyncAttemptRetentionRunner) {
				started.push(this);
			});
		const stop = vi.spyOn(SyncAttemptRetentionRunner.prototype, "stop").mockResolvedValue();
		const logger: MaintenanceWorkerLogger = { step: vi.fn(), warn: vi.fn(), error: vi.fn() };

		// Act
		const runtime = startMaintenanceWorkerRuntime({ dbPath: ":memory:", logger });
		await runtime.stop();

		// Assert
		expect(start).toHaveBeenCalledTimes(1);
		expect(stop).toHaveBeenCalledTimes(1);
		expect((started[0] as unknown as { logger: MaintenanceWorkerLogger }).logger).toBe(logger);
	});
});

describe("maintenance worker backfill completion", () => {
	let db: Database;

	beforeEach(() => {
		vi.useFakeTimers();
		db = connect(":memory:");
	});

	afterEach(() => {
		db.close();
		vi.useRealTimers();
	});

	it("advances after the backfill completes even when its pending predicate stays true", async () => {
		const logger: MaintenanceWorkerLogger = { step: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const runner = {
			start: vi.fn(() => {
				startMaintenanceJob(db, { kind: "test_backfill", title: "Test", status: "running" });
				// Completes with skipped rows, so the predicate keeps reporting work.
				updateMaintenanceJob(db, "test_backfill", { status: "completed" });
			}),
			stop: vi.fn(async () => {}),
		};
		const isPending = vi.fn(() => true);
		const next = { start: vi.fn(), stop: vi.fn(async () => {}) };
		const coordinator = createSequentialBackfillCoordinator(
			{ db } as never,
			[
				{ name: "Test", kind: "test_backfill", isPending, createRunner: () => runner },
				{ name: "Next", kind: "next_backfill", isPending: () => true, createRunner: () => next },
			],
			{ logger },
		);

		coordinator.start();
		await vi.advanceTimersByTimeAsync(1000);
		const checksAfterCompletion = isPending.mock.calls.length;
		await vi.advanceTimersByTimeAsync(60_000);

		expect(runner.stop).toHaveBeenCalledTimes(1);
		expect(next.start).toHaveBeenCalledTimes(1);
		expect(logger.step).toHaveBeenCalledWith("Test backfill complete");
		expect(isPending.mock.calls.length).toBe(checksAfterCompletion);
		await coordinator.stop();
	});

	it("evaluates each pending predicate once at startup when nothing is pending", async () => {
		const logger: MaintenanceWorkerLogger = { step: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const predicates = [vi.fn(() => false), vi.fn(() => false)];
		const coordinator = createSequentialBackfillCoordinator(
			{ db } as never,
			predicates.map((isPending, index) => ({
				name: `Plan ${index}`,
				kind: `plan_${index}`,
				isPending,
				createRunner: () => ({ start: vi.fn(), stop: vi.fn(async () => {}) }),
			})),
			{ logger },
		);

		coordinator.start();
		await vi.advanceTimersByTimeAsync(5_000);

		for (const isPending of predicates) expect(isPending).toHaveBeenCalledTimes(1);
		expect(logger.step).not.toHaveBeenCalled();
		await coordinator.stop();
	});

	it("does not treat a completed row from an earlier run as this run finishing", async () => {
		const logger: MaintenanceWorkerLogger = { step: vi.fn(), warn: vi.fn(), error: vi.fn() };
		startMaintenanceJob(db, { kind: "test_backfill", title: "Test", status: "running" });
		updateMaintenanceJob(db, "test_backfill", { status: "completed" });
		db.prepare("UPDATE maintenance_jobs SET updated_at = ?, finished_at = ? WHERE kind = ?").run(
			"2026-01-01T00:00:00.000Z",
			"2026-01-01T00:00:00.000Z",
			"test_backfill",
		);
		const runner = { start: vi.fn(), stop: vi.fn(async () => {}) };
		const coordinator = createSequentialBackfillCoordinator(
			{ db } as never,
			[{ name: "Test", kind: "test_backfill", isPending: () => true, createRunner: () => runner }],
			{ logger },
		);

		coordinator.start();
		await vi.advanceTimersByTimeAsync(5_000);

		expect(runner.stop).not.toHaveBeenCalled();
		await coordinator.stop();
	});
});

describe("queued vector work", () => {
	it("sets queued vector work aside when embeddings are off", async () => {
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "0");
		using directory = mkdtempDisposableSync(join(tmpdir(), "vector-queue-"));
		const dbPath = join(directory.path, "store.sqlite");
		const seed = new MemoryStore(dbPath);
		startMaintenanceJob(seed.db, {
			kind: VECTOR_MODEL_MIGRATION_JOB,
			title: "Re-indexing memories",
			status: "pending",
			metadata: { pending_upsert_memory_ids: [1] },
		});
		seed.close();
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		const logger: MaintenanceWorkerLogger = { step: vi.fn(), warn: vi.fn(), error: vi.fn() };

		const runtime = startMaintenanceWorkerRuntime({ dbPath, logger });
		await runtime.stop();

		const check = new MemoryStore(dbPath);
		expect(getMaintenanceJob(check.db, VECTOR_MODEL_MIGRATION_JOB)?.status).toBe("completed");
		check.close();
	});
});
