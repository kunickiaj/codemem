import {
	createLearningConfirmationMaintenance,
	createProjectLearningMaintenance,
	DEDUP_KEY_BACKFILL_JOB,
	DedupKeyBackfillRunner,
	FactIndexBackfillRunner,
	getMaintenanceJob,
	hasPendingDedupKeyBackfill,
	hasPendingRefBackfill,
	hasPendingScopeBackfill,
	hasPendingSessionContextBackfill,
	hasPendingSummaryDedupBackfill,
	isEmbeddingDisabled,
	type LearningConfirmationMaintenanceOptions,
	LedgerRetentionRunner,
	type MemoryStore,
	MemoryStore as MemoryStoreCtor,
	REF_BACKFILL_JOB,
	RefBackfillRunner,
	RemovalNoticeRunner,
	ReplicationBackfillRunner,
	readCodememConfigFile,
	readCodememConfigFileAtPath,
	readCoordinatorSyncConfig,
	resolveDbPath,
	SCOPE_BACKFILL_JOB,
	ScopeBackfillRunner,
	SESSION_CONTEXT_BACKFILL_JOB,
	SessionContextBackfillRunner,
	SessionRepositoryIdentityRunner,
	SUMMARY_DEDUP_BACKFILL_JOB,
	SummaryDedupBackfillRunner,
	SyncAttemptRetentionRunner,
	SyncRetentionRunner,
	VectorModelMigrationRunner,
} from "@codemem/core";
import { checkpointWalWithoutBlocking } from "./wal-checkpoint.js";

export interface MaintenanceWorkerLogger {
	step(message: string): void;
	warn(message: string): void;
	error(message: string): void;
}

type ProjectLearningOptions = NonNullable<Parameters<typeof createProjectLearningMaintenance>[1]>;

export interface MaintenanceWorkerRuntimeOptions {
	dbPath?: string | null;
	configPath?: string | null;
	signal?: AbortSignal;
	logger?: MaintenanceWorkerLogger;
	/** Internal injection only. No command, config or environment setting supplies this. */
	learningConfirmation?: LearningConfirmationMaintenanceOptions;
	/** Only a supervised host supplies these. Ordinary startup prepares reviews alone. */
	learningExtraction?: ProjectLearningOptions["extract"];
	/** Runs only for a supervised extraction that records a proposal. */
	onLearningReconciliation?: ProjectLearningOptions["onReconciliation"];
}

export type ManagedMaintenanceRunner = {
	start(): void;
	stop(): Promise<void>;
};

export type BackfillJobPlan = {
	name: string;
	kind: string;
	isPending: (db: MemoryStore["db"]) => boolean;
	createRunner: () => ManagedMaintenanceRunner;
};

const defaultLogger: MaintenanceWorkerLogger = {
	step: (message) => console.error(message),
	warn: (message) => console.error(`Warning: ${message}`),
	error: (message) => console.error(`Error: ${message}`),
};

function readWorkerSyncConfig(configPath?: string | null) {
	const config = configPath ? readCodememConfigFileAtPath(configPath) : readCodememConfigFile();
	return readCoordinatorSyncConfig(config);
}

// Pending predicates can scan large tables (seconds on slow disks), so
// re-check them rarely while the job row already reports progress.
const PENDING_RECHECK_INTERVAL_MS = 30_000;
const BACKFILL_POLL_INTERVAL_MS = 1000;

/**
 * Decide when the active backfill is done. A backfill can complete while its
 * predicate still reports work (for example rows it skipped), so a terminal
 * row written during this run ends it; rows finished before the run started
 * do not count.
 */
function createBackfillCompletionTracker(store: MemoryStore) {
	let startedAt = "";
	let lastPendingCheckAt = 0;
	return {
		begin(plan: BackfillJobPlan): BackfillJobPlan {
			startedAt = new Date().toISOString();
			lastPendingCheckAt = Date.now();
			return plan;
		},
		finished(plan: BackfillJobPlan, job: ReturnType<typeof getMaintenanceJob>): boolean {
			if (job && (job.status === "completed" || job.status === "cancelled")) {
				if ((job.finished_at ?? job.updated_at) >= startedAt) return true;
			}
			if (Date.now() - lastPendingCheckAt < PENDING_RECHECK_INTERVAL_MS) return false;
			lastPendingCheckAt = Date.now();
			return !plan.isPending(store.db);
		},
	};
}

export function createSequentialBackfillCoordinator(
	store: MemoryStore,
	jobPlans: BackfillJobPlan[],
	options: { signal?: AbortSignal; logger: MaintenanceWorkerLogger },
): ManagedMaintenanceRunner {
	const completion = createBackfillCompletionTracker(store);
	let activeRunner: ManagedMaintenanceRunner | null = null;
	let activePlan: BackfillJobPlan | null = null;
	let activePollTimer: ReturnType<typeof setTimeout> | null = null;
	let nextJobIndex = 0;
	let startedAny = false;
	let stopped = false;

	const clearPollTimer = () => {
		if (!activePollTimer) return;
		clearTimeout(activePollTimer);
		activePollTimer = null;
	};

	const schedulePoll = (fn: () => void) => {
		clearPollTimer();
		activePollTimer = setTimeout(fn, BACKFILL_POLL_INTERVAL_MS);
		if (typeof activePollTimer === "object" && "unref" in activePollTimer) {
			activePollTimer.unref();
		}
	};

	const startNextJob = () => {
		clearPollTimer();
		if (stopped || options.signal?.aborted) return;
		while (nextJobIndex < jobPlans.length) {
			const plan = jobPlans[nextJobIndex++];
			if (!plan) continue;
			if (!plan.isPending(store.db)) continue;
			activePlan = completion.begin(plan);
			activeRunner = plan.createRunner();
			startedAny = true;
			options.logger.step(`${plan.name} backfill started`);
			activeRunner.start();
			schedulePoll(waitForCurrentJob);
			return;
		}
		if (startedAny) options.logger.step("All backfill jobs complete");
	};

	const waitForCurrentJob = () => {
		if (stopped || options.signal?.aborted || !activePlan || !activeRunner) return;
		const job = getMaintenanceJob(store.db, activePlan.kind);
		if (job?.status === "failed") {
			const failedPlan = activePlan;
			const failedRunner = activeRunner;
			activePlan = null;
			activeRunner = null;
			void failedRunner.stop().finally(() => {
				if (!stopped && !options.signal?.aborted) {
					options.logger.warn(
						`${failedPlan.name} backfill failed and will be retried on a later startup`,
					);
					startNextJob();
				}
			});
			return;
		}
		if (completion.finished(activePlan, job)) {
			const finishedPlan = activePlan;
			const finishedRunner = activeRunner;
			activePlan = null;
			activeRunner = null;
			void finishedRunner.stop().finally(() => {
				if (!stopped && !options.signal?.aborted) {
					options.logger.step(`${finishedPlan.name} backfill complete`);
					startNextJob();
				}
			});
			return;
		}
		schedulePoll(waitForCurrentJob);
	};

	return {
		start: () => {
			// startNextJob evaluates each pending predicate once; they can take
			// seconds on slow disks, so avoid a separate counting pass first.
			startNextJob();
		},
		stop: async () => {
			stopped = true;
			clearPollTimer();
			const runner = activeRunner;
			activeRunner = null;
			activePlan = null;
			if (runner) await runner.stop();
		},
	};
}

function createVectorMigrationRunner(
	dbPath: string,
	signal: AbortSignal | undefined,
): ManagedMaintenanceRunner {
	return new VectorModelMigrationRunner({
		dbPath,
		signal,
		// This worker cannot receive the viewer process's in-memory wake signal,
		// so work queued just after an idle tick waits up to one idle interval
		// before being noticed. Once a tick sees running/pending work it stays on
		// the normal interval; only genuinely idle polling slows. This trades
		// bounded latency for not hammering a quiet DB every 5 seconds.
		batchSize: 10,
		idleIntervalMs: 60_000,
		// Small batches keep each vector write transaction short, and metadata
		// reads inside those transactions use the indexed table. While work
		// remains, a tick keeps embedding batches for up to 5 seconds, then
		// rests for the 5-second interval so slow hosts keep CPU for the viewer.
		tickBudgetMs: 5_000,
	});
}

function startWalCheckpointTimer(
	store: MemoryStore,
	logger: MaintenanceWorkerLogger,
): ReturnType<typeof setInterval> {
	const timer = setInterval(
		() => {
			try {
				checkpointWalWithoutBlocking(store.db, logger);
			} catch (error) {
				logger.warn(
					`WAL checkpoint failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		},
		5 * 60 * 1000,
	);
	timer.unref();
	return timer;
}

function createRetentionRunners(
	dbPath: string,
	syncConfig: { syncRetentionEnabled: boolean },
	logger: MaintenanceWorkerLogger,
	signal?: AbortSignal,
): ManagedMaintenanceRunner[] {
	const runners: ManagedMaintenanceRunner[] = [];
	if (syncConfig.syncRetentionEnabled) runners.push(new SyncRetentionRunner({ dbPath, signal }));
	// Retrieval attempts and outcome evidence carry their own retention dates, and sync attempt
	// history is local diagnostics, so both are trimmed whatever the sync settings are.
	runners.push(new LedgerRetentionRunner({ dbPath, signal, logger }));
	runners.push(new SyncAttemptRetentionRunner({ dbPath, signal, logger }));
	// Session repository identities, so folder-to-repository reads use an index instead of
	// parsing every session's metadata. Built here, never when a database is opened.
	runners.push(new SessionRepositoryIdentityRunner({ dbPath, signal, logger }));
	// Import keys and replication ops for rows written without them. The sync pass only
	// spends a few milliseconds on this per tick; the first full check of a store runs here.
	runners.push(new ReplicationBackfillRunner({ dbPath, signal, logger }));
	runners.push(new FactIndexBackfillRunner({ dbPath, signal, logger }));
	// Cleanup notices that were applied before their removals were recorded.
	runners.push(new RemovalNoticeRunner({ dbPath, signal, logger }));
	return runners;
}

export function startMaintenanceWorkerRuntime(
	options: MaintenanceWorkerRuntimeOptions = {},
): ManagedMaintenanceRunner {
	const logger = options.logger ?? defaultLogger;
	const dbPath = resolveDbPath(options.dbPath ?? undefined);
	const store = new MemoryStoreCtor(dbPath);
	const syncConfig = readWorkerSyncConfig(options.configPath);
	const runners: ManagedMaintenanceRunner[] = [];

	if (!isEmbeddingDisabled()) {
		runners.push(createVectorMigrationRunner(dbPath, options.signal));
	}

	runners.push(
		createSequentialBackfillCoordinator(
			store,
			[
				{
					name: "Sharing-domain",
					kind: SCOPE_BACKFILL_JOB,
					isPending: hasPendingScopeBackfill,
					createRunner: () => new ScopeBackfillRunner({ dbPath, signal: options.signal }),
				},
				{
					name: "Dedup-key",
					kind: DEDUP_KEY_BACKFILL_JOB,
					isPending: hasPendingDedupKeyBackfill,
					createRunner: () => new DedupKeyBackfillRunner({ dbPath, signal: options.signal }),
				},
				{
					name: "Session-context",
					kind: SESSION_CONTEXT_BACKFILL_JOB,
					isPending: hasPendingSessionContextBackfill,
					createRunner: () => new SessionContextBackfillRunner({ dbPath, signal: options.signal }),
				},
				{
					name: "Ref",
					kind: REF_BACKFILL_JOB,
					isPending: hasPendingRefBackfill,
					createRunner: () => new RefBackfillRunner({ dbPath, signal: options.signal }),
				},
				{
					name: "Session-summary dedup",
					kind: SUMMARY_DEDUP_BACKFILL_JOB,
					isPending: (db) => hasPendingSummaryDedupBackfill(db, store.deviceId),
					createRunner: () =>
						new SummaryDedupBackfillRunner({
							dbPath,
							deviceId: store.deviceId,
							signal: options.signal,
						}),
				},
			],
			{ signal: options.signal, logger },
		),
	);

	runners.push(...createRetentionRunners(dbPath, syncConfig, logger, options.signal));
	try {
		runners.push(...createLearningRunners(store, options, logger));
	} catch (error) {
		store.close();
		throw error;
	}
	return superviseMaintenance(store, runners, startWalCheckpointTimer(store, logger), logger);
}

function createLearningRunners(
	store: MemoryStore,
	options: MaintenanceWorkerRuntimeOptions,
	logger: MaintenanceWorkerLogger,
): ManagedMaintenanceRunner[] {
	const runtime = {
		signal: options.signal,
		onError: () => logger.warn("Local learning maintenance could not complete a pass"),
	};
	if (options.learningConfirmation) {
		const runner = createLearningConfirmationMaintenance(
			store,
			options.learningConfirmation,
			runtime,
		);
		return runner ? [runner] : [];
	}
	if (!options.learningExtraction)
		return [
			createProjectLearningMaintenance(store, {
				...runtime,
				subscriptionComparisons: true,
				launchDirectory: process.cwd(),
			}),
		];
	const reviews = createProjectLearningMaintenance(store, runtime);
	// Extraction replaces receipt processing in core, so it needs a separate runner.
	const extraction = createProjectLearningMaintenance(store, {
		...runtime,
		extract: options.learningExtraction,
		onReconciliation: options.onLearningReconciliation,
	});
	return [reviews, extraction];
}

function superviseMaintenance(
	store: MemoryStore,
	runners: readonly ManagedMaintenanceRunner[],
	walCheckpointTimer: ReturnType<typeof setInterval>,
	logger: MaintenanceWorkerLogger,
): ManagedMaintenanceRunner {
	for (const runner of runners) runner.start();
	logger.step("Maintenance worker started");

	return {
		start: () => {
			for (const runner of runners) runner.start();
		},
		stop: async () => {
			clearInterval(walCheckpointTimer);
			for (const runner of [...runners].reverse()) {
				await runner.stop();
			}
			store.close();
		},
	};
}
