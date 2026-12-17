import { beginLearningAccess, type LearningScanPosition } from "./learning-access.js";
import { readLearningCheckpoint } from "./learning-claim-store.js";
import { learningConfirmationAdapter } from "./learning-confirmation.js";
import { findConfirmationCandidate } from "./learning-confirmation-store.js";
import { learningProcessorKey } from "./learning-retry-schema.js";
import {
	createLearningShadowMaintenance,
	type LearningMaintenanceClock,
} from "./learning-shadow-maintenance.js";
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
	if (options?.enabled !== true || runtime.signal?.aborted) return;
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
		processorKey: learningProcessorKey(storeId, "shadow-confirmed-revisions-v1"),
		scopeKey: owner,
	};
	const saved = readLearningCheckpoint(db, key);
	if (!saved?.cursorKey) return true;
	const cursor: {
		after: LearningScanPosition | null;
		retry?: unknown;
		sweepThrough?: LearningScanPosition;
		rescanAt?: number;
	} = JSON.parse(saved.cursorKey);
	if (cursor.retry || cursor.sweepThrough || !cursor.rescanAt || cursor.rescanAt <= now)
		return true;
	if (
		db
			.prepare(`SELECT 1 FROM project_learning_retry_slots
		WHERE processor_key=@processorKey AND scope_key=@scopeKey`)
			.get(key)
	)
		return true;
	return !!findConfirmationCandidate(db, owner, { after: cursor.after });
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

/** Discover opt-ins and confirmations even when the Viewer runs in another process. */
export function createProjectLearningMaintenance(store: PackDeliveryStore, runtime: Runtime = {}) {
	const clock = runtime.clock ?? systemClock;
	const controller = new AbortController();
	const signal = runtime.signal
		? AbortSignal.any([runtime.signal, controller.signal])
		: controller.signal;
	let cancel: (() => void) | undefined;
	let active: Promise<void> | undefined;
	type Failure = { delay: number; retryAt: number };
	let failures = new Map<string, Failure>();
	function report(error: unknown) {
		if (!signal.aborted && !(error instanceof SemanticIdentityChangedError)) runtime.onError?.();
	}
	async function attempt(project: Project, previous: ReadonlyMap<string, Failure>) {
		const key = JSON.stringify([project.owner, project.repository, project.version]);
		const failure = previous.get(key);
		if (failure && failure.retryAt > clock.now()) {
			failures.set(key, failure);
			return;
		}
		try {
			await processProject(store, project, signal, clock);
		} catch (error) {
			if (signal.aborted || error instanceof SemanticIdentityChangedError) return;
			const delay = Math.min((failure?.delay ?? 1000) * 2, 60_000);
			failures.set(key, { delay, retryAt: clock.now() + delay });
			report(error);
		}
	}
	async function pass() {
		if (signal.aborted || store.db.inTransaction || !store.hasCurrentIdentity()) return;
		// An identity transition retires this pass, not the supervisor.
		const owner = holdOwner(store);
		if (!owner) return;
		owner.guard.assertCurrent();
		// Keep only failures that still belong to this opt-in and owner.
		const previous = failures;
		failures = new Map();
		for (const project of enabledProjects(store)) {
			if (signal.aborted || store.db.inTransaction) return;
			owner.guard.assertCurrent();
			await attempt(project, previous);
		}
	}
	function schedule(delay: number) {
		if (signal.aborted || cancel || active) return;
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
		},
	};
}
