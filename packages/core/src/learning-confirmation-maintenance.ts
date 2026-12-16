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

function holdOwner(store: PackDeliveryStore) {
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
				} catch (error) {
					if (error instanceof SemanticIdentityChangedError) controller.abort();
					throw error;
				}
			},
		},
	};
}

/** The only host seam. No provider, replay, or comparison configuration is accepted. */
export function createLearningConfirmationMaintenance(
	store: PackDeliveryStore,
	options: LearningConfirmationMaintenanceOptions | undefined,
	runtime: { signal?: AbortSignal; clock?: LearningMaintenanceClock; onError?: () => void } = {},
) {
	if (options?.enabled !== true || runtime.signal?.aborted) return;
	const repositoryIdentity = options.repositoryIdentity;
	if (
		typeof repositoryIdentity !== "string" ||
		!repositoryIdentity ||
		repositoryIdentity.trim() !== repositoryIdentity
	)
		return;
	const owner = holdOwner(store);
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
