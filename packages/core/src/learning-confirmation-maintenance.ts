import { beginLearningAccess } from "./learning-access.js";
import { learningConfirmationAdapter } from "./learning-confirmation.js";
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

async function processProject(
	store: PackDeliveryStore,
	{ repository, owner, version }: Project,
	signal: AbortSignal,
	clock: LearningMaintenanceClock,
) {
	if (typeof repository !== "string" || !repository.trim()) return;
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
	function report(error: unknown) {
		if (!signal.aborted && !(error instanceof SemanticIdentityChangedError)) runtime.onError?.();
	}
	async function pass() {
		if (signal.aborted || store.db.inTransaction || !store.hasCurrentIdentity()) return;
		// An identity transition retires this pass, not the supervisor.
		const owner = holdOwner(store);
		if (!owner) return;
		owner.guard.assertCurrent();
		for (const project of enabledProjects(store)) {
			if (signal.aborted || store.db.inTransaction) return;
			owner.guard.assertCurrent();
			await processProject(store, project, signal, clock).catch(report);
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
