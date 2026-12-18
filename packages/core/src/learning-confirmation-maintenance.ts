import { beginLearningAccess } from "./learning-access.js";
import { backgroundComparisons } from "./learning-background-comparison.js";
import { readLearningCheckpoint } from "./learning-claim-store.js";
import { learningConfirmationAdapter } from "./learning-confirmation.js";
import { findConfirmationCandidate } from "./learning-confirmation-store.js";
import { discoverLocalObservations } from "./learning-discovery.js";
import { learningExtraction } from "./learning-extraction.js";
import { type LocalConsumer, localWorkSchedule } from "./learning-local-candidates.js";
import { isLearningPilotStore } from "./learning-pilot-store.js";
import { learningProcessorKey } from "./learning-retry-schema.js";
import {
	createLearningShadowMaintenance,
	type LearningMaintenanceClock,
} from "./learning-shadow-maintenance.js";
import {
	CONFIRMATION_PROCESSOR,
	type DiskExtraction,
	idleScanPosition,
	runStandingExtractionPass,
	SubscriptionNotStarted,
} from "./learning-shadow-worker.js";
import { preflightExtraction, type Subscription } from "./learning-subscription.js";
import {
	prepareSupervisedReconciliation,
	type ReconciliationReader,
} from "./learning-synthesis.js";
import {
	beginPackDelivery,
	type PackDeliveryGuard,
	type PackDeliveryStore,
} from "./pack-worker/pack-delivery-proof.js";
import { SemanticIdentityChangedError } from "./semantic/semantic-executor-seam.js";

export interface LearningConfirmationMaintenanceOptions {
	enabled: true;
	/** Exact local repository identity from a trusted caller. */
	repositoryIdentity: string;
}

const systemClock: LearningMaintenanceClock = {
	now: () => Date.now(),
	schedule(delay, job) {
		const timer = setTimeout(() => void job(), delay);
		timer.unref();
		return () => clearTimeout(timer);
	},
};

function holdOwner(store: PackDeliveryStore, permitted?: () => boolean) {
	let initial: PackDeliveryGuard;
	try {
		initial = beginPackDelivery(store);
	} catch (error) {
		if (error instanceof SemanticIdentityChangedError) return;
		throw error;
	}
	const controller = new AbortController();
	return {
		signal: controller.signal,
		guard: {
			assertCurrent() {
				if (controller.signal.aborted) throw new SemanticIdentityChangedError();
				try {
					initial.assertCurrent();
					if (permitted && !permitted()) throw new SemanticIdentityChangedError();
				} catch (error) {
					if (error instanceof SemanticIdentityChangedError) controller.abort();
					throw error;
				}
			},
		},
	};
}

type Runtime = { signal?: AbortSignal; clock?: LearningMaintenanceClock; onError?: () => void };

/** Receipt preparation accepts no provider, replay, or comparison configuration. */
export function createLearningConfirmationMaintenance(
	store: PackDeliveryStore,
	options: LearningConfirmationMaintenanceOptions | undefined,
	runtime: Runtime & { permitted?: () => boolean } = {},
) {
	if (options?.enabled !== true || runtime.signal?.aborted || isLearningPilotStore(store)) return;
	const repositoryIdentity = options.repositoryIdentity;
	if (
		typeof repositoryIdentity !== "string" ||
		!repositoryIdentity ||
		repositoryIdentity.trim() !== repositoryIdentity
	)
		return;
	const owner = holdOwner(store, runtime.permitted);
	if (!owner) return;
	let adapter: ReturnType<typeof learningConfirmationAdapter> | undefined;
	const worker = () => {
		adapter ??= learningConfirmationAdapter(store, repositoryIdentity, owner.guard);
		return adapter.worker;
	};
	return createLearningShadowMaintenance(store, {
		enabled: true,
		repositoryIdentity,
		confirmedReceiptsOnly: true,
		trustedLinks: (revision) => worker().trustedLinks(revision),
		trustedApplicability: (act) => worker().trustedApplicability(act),
		ownerGuard: owner.guard,
		signal: runtime.signal ? AbortSignal.any([runtime.signal, owner.signal]) : owner.signal,
		clock: runtime.clock ?? systemClock,
		onError: runtime.onError,
	});
}

function pilotExtraction(
	store: PackDeliveryStore,
	repository: string,
	events: ReadonlyMap<string, AbortSignal>,
	subscription: Subscription,
) {
	const version = store.db
		.prepare("SELECT version FROM local_adaptive_learning WHERE id=1 AND enabled=1")
		.pluck();
	const initial = version.get();
	if (typeof initial !== "number") return;
	const owner = holdOwner(store, () => version.get() === initial);
	if (!owner) return;
	const access = beginLearningAccess(store, repository);
	const { worker } = learningConfirmationAdapter(store, repository, owner.guard);
	let selected: (() => boolean) | undefined;
	let preflightAfter = 0;
	const extraction = learningExtraction(
		(revision) => {
			selected = undefined;
			const links = worker.trustedLinks(revision);
			const [link] = links;
			if (links.length !== 1 || !link) return [];
			const { eventId } = link;
			const revocation = events.get(eventId);
			if (!revocation || revocation.aborted) return [];
			selected = () => access.readConfirmation(revision)?.link.eventId === eventId;
			return [{ link, intent: "standing_project" }];
		},
		async (request) => {
			const current = selected;
			selected = undefined;
			if (!current || store.db.inTransaction) throw new SubscriptionNotStarted();
			const { signal } = request;
			signal.throwIfAborted();
			if (systemClock.now() < preflightAfter) throw new SubscriptionNotStarted();
			const extract = await preflightExtraction(subscription, signal).catch(() => {
				signal.throwIfAborted();
				// A subscription outage affects the whole pilot, not the event's retry budget.
				preflightAfter = systemClock.now() + 60_000;
				throw new SubscriptionNotStarted();
			});
			signal.throwIfAborted();
			if (store.db.inTransaction || !current()) throw new SemanticIdentityChangedError();
			owner.guard.assertCurrent();
			signal.throwIfAborted();
			return extract(request);
		},
	);
	return { owner, worker, extraction };
}

/** Explicit, private pilot only. Each selected confirmation requires its own preflight. */
export function createSubscriptionLearningPilot(
	store: PackDeliveryStore,
	options: {
		repositoryIdentity: string;
		/** Abort the event's signal to withdraw it. Regrant requires a fresh pilot. */
		standingEvents: ReadonlyMap<string, AbortSignal>;
		subscription: Subscription;
	},
) {
	if (!isLearningPilotStore(store) || !store.db.open || store.db.inTransaction) return;
	const { repositoryIdentity } = options;
	const standingEvents = new Map(options.standingEvents);
	const subscription = { ...options.subscription };
	if (subscription.cli !== "claude" && subscription.cli !== "codex") return;
	if (
		!standingEvents.size ||
		typeof repositoryIdentity !== "string" ||
		!repositoryIdentity ||
		repositoryIdentity !== repositoryIdentity.trim()
	)
		return;
	const pilot = pilotExtraction(store, repositoryIdentity, standingEvents, subscription);
	if (!pilot) return;
	const { owner, worker, extraction } = pilot;
	return createLearningShadowMaintenance(store, {
		enabled: true,
		repositoryIdentity,
		confirmedReceiptsOnly: true,
		trustedLinks: extraction.trustedLinks,
		trustedApplicability: worker.trustedApplicability,
		confirmedExtraction: extraction.provider,
		pilotRevocations: standingEvents,
		ownerGuard: owner.guard,
		signal: owner.signal,
		clock: systemClock,
		batchSize: 1,
		maxRuntimeMs: 60_000,
	});
}

type Project = { repository: string; owner: string; version: number };

function enabledProjects(store: PackDeliveryStore) {
	// Receipts already carry the repository. Avoid persisting a second inventory.
	return store.db
		.prepare<[], Project>(`SELECT DISTINCT
		json_extract(c.scope_json,'$.projectKey') AS repository,c.owner_stamp AS owner,p.version
		FROM local_adaptive_learning p CROSS JOIN project_learning_confirmations c
		WHERE p.id=1 AND p.enabled=1 AND json_valid(c.scope_json)`)
		.all();
}

// This read-only hint never advances the cursor. Let the runner handle restarts,
// retries and periodic sweeps (including new confirmations behind the cursor).
function needsPass(store: PackDeliveryStore, owner: string, now: number) {
	const { db } = store;
	const storeId = db.prepare("SELECT store_id FROM store_identity WHERE id=1").pluck().get();
	if (typeof storeId !== "string") return true;
	const key = {
		processorKey: learningProcessorKey(storeId, CONFIRMATION_PROCESSOR),
		scopeKey: owner,
	};
	const saved = readLearningCheckpoint(db, key);
	const position = idleScanPosition(saved?.cursorKey, now);
	if (!position) return true;
	if (
		db
			.prepare(`SELECT 1 FROM project_learning_retry_slots
		WHERE processor_key=@processorKey AND scope_key=@scopeKey`)
			.get(key)
	)
		return true;
	return !!findConfirmationCandidate(db, owner, position);
}

async function processProject(
	store: PackDeliveryStore,
	{ repository, owner, version }: Project,
	signal: AbortSignal,
	clock: LearningMaintenanceClock,
) {
	if (typeof repository !== "string" || !repository.trim()) return;
	if (!needsPass(store, owner, clock.now())) return;
	const access = beginLearningAccess(store, repository);
	if (!access.useShadowReads((read) => read.ownerStamp === owner)) return;
	const current = store.db.prepare(`SELECT 1 FROM local_adaptive_learning
		WHERE id=1 AND version=? AND enabled=1`);
	// Off/on must retire a pass even when both observations see the switch enabled.
	const permitted = () => !signal.aborted && !!current.get(version);
	if (!permitted()) return;
	const runner = createLearningConfirmationMaintenance(
		store,
		{ enabled: true, repositoryIdentity: repository },
		{ signal, permitted, clock },
	);
	try {
		await runner?.tick();
	} finally {
		await runner?.stop();
	}
}

/** Local consumers run on normal maintenance only, separate from supervised extraction. */
type ProjectRuntime = Runtime &
	LocalConsumer & {
		subscriptionComparisons?: true;
		launchDirectory?: string;
		/** Only an explicit supervised disk host replaces receipt preparation with extraction. */
		extract?: DiskExtraction;
		onReconciliation?: (read: ReconciliationReader) => void;
	};

function diskExtractionSchedule(
	store: PackDeliveryStore,
	clock: LearningMaintenanceClock,
	signal: AbortSignal,
	{ extract, onReconciliation }: ProjectRuntime,
) {
	if (!extract) return;
	const cooldowns = new Map<string, number>();
	let nextProject = 0;
	function nextReadyProject() {
		const now = clock.now();
		for (const [owner, until] of cooldowns) if (until <= now) cooldowns.delete(owner);
		// An owner stamp includes the repository. Rotate only among projects ready to run.
		const ready = enabledProjects(store).filter(
			({ owner, repository }) =>
				typeof repository === "string" && repository.trim() && !cooldowns.has(owner),
		);
		if (!ready.length) return;
		const index = nextProject % ready.length;
		nextProject = (index + 1) % ready.length;
		return ready[index];
	}
	return async () => {
		const project = nextReadyProject();
		if (!project || signal.aborted || store.db.inTransaction) return;
		const coolDown = () => cooldowns.set(project.owner, clock.now() + 60_000);
		const result = await runStandingExtractionPass(store, {
			...project,
			extract,
			signal,
			now: () => clock.now(),
		}).catch((error: unknown) => {
			// A thrown save can leave no checkpoint even after a provider call.
			coolDown();
			throw error;
		});
		// These failures leave no durable retry deadline. Start the delay at completion.
		if (
			result === "save_busy" ||
			result === "preflight_unavailable" ||
			result === "deadline_after_dispatch"
		)
			coolDown();
		if (result === "recorded" && onReconciliation) {
			const read = prepareSupervisedReconciliation(store, project, signal);
			if (read) onReconciliation(read);
		}
	};
}

// An identity transition retires this pass, not the supervisor.
function projectPassOwner(store: PackDeliveryStore, signal: AbortSignal) {
	if (signal.aborted || store.db.inTransaction || !store.hasCurrentIdentity()) return;
	const owner = holdOwner(store);
	owner?.guard.assertCurrent();
	return owner;
}

function acceptsProjectSchedule(
	store: PackDeliveryStore,
	extraction: ReturnType<typeof diskExtractionSchedule>,
) {
	return !isLearningPilotStore(store) && !(extraction && store.db.memory);
}

type Failure = { delay: number; retryAt: number };

function retryAfterFailure(failure: Failure | undefined, now: number) {
	const delay = Math.min((failure?.delay ?? 1000) * 2, 60_000);
	return { delay, retryAt: now + delay };
}

function projectSignal(controller: AbortController, parent?: AbortSignal) {
	return parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
}

function projectAttempts(
	store: PackDeliveryStore,
	signal: AbortSignal,
	clock: LearningMaintenanceClock,
	report: (error: unknown) => void,
) {
	const failures = new Map<string, Failure>();
	async function attempt(project: Project, key: string) {
		const failure = failures.get(key);
		if (failure && failure.retryAt > clock.now()) return;
		try {
			await processProject(store, project, signal, clock);
			failures.delete(key);
		} catch (error) {
			if (signal.aborted || error instanceof SemanticIdentityChangedError) return;
			failures.set(key, retryAfterFailure(failure, clock.now()));
			report(error);
		}
	}
	return { failures, attempt };
}

/** Discover opt-ins and confirmations even when the Viewer runs in another process. */
export function createProjectLearningMaintenance(
	store: PackDeliveryStore,
	runtime: ProjectRuntime = {},
) {
	const clock = runtime.clock ?? systemClock;
	const controller = new AbortController();
	const signal = projectSignal(controller, runtime.signal);
	const extraction = diskExtractionSchedule(store, clock, signal, runtime);
	const select = localWorkSchedule(store, runtime);
	const comparisons =
		runtime.subscriptionComparisons && !runtime.extract && !runtime.localComparison
			? backgroundComparisons(store, signal, () => runtime.onError?.(), runtime.launchDirectory)
			: undefined;
	let cancel: (() => void) | undefined;
	let active: Promise<void> | undefined;
	const { failures, attempt } = projectAttempts(store, signal, clock, report);
	function report(error: unknown) {
		if (!signal.aborted && !(error instanceof SemanticIdentityChangedError)) runtime.onError?.();
	}
	async function pass() {
		const owner = projectPassOwner(store, signal);
		if (!owner) return;
		if (extraction) return extraction();
		// Only a complete pass can distinguish retired projects from unvisited ones.
		const retired = new Set(failures.keys());
		for (const project of enabledProjects(store)) {
			if (signal.aborted || store.db.inTransaction) return;
			owner.guard.assertCurrent();
			const key = JSON.stringify([project.owner, project.repository, project.version]);
			retired.delete(key);
			await attempt(project, key);
		}
		for (const key of retired) failures.delete(key);
		if (!signal.aborted && !store.db.inTransaction) discoverLocalObservations(store, owner.guard);
		comparisons?.tick(owner.guard);
		return select?.(owner.guard, signal);
	}
	function schedule(delay: number) {
		if (signal.aborted || cancel || active || !acceptsProjectSchedule(store, extraction)) return;
		cancel = clock.schedule(delay, async () => {
			cancel = undefined;
			active = pass();
			try {
				await active;
			} catch (error) {
				report(error);
			} finally {
				active = undefined;
				schedule(1000);
			}
		});
	}
	signal.addEventListener("abort", () => cancel?.(), { once: true });
	return {
		start: () => schedule(0),
		async stop() {
			controller.abort();
			await active?.catch(() => undefined);
			await comparisons?.drain();
		},
	};
}
