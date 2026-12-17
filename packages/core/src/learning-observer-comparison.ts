import { createComparisonMaintenance } from "./learning-comparison-maintenance.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import {
	preflightComparison,
	type Subscription,
	subscriptionModels,
} from "./learning-subscription.js";
import { normalizeObserverRuntime, type ObserverConfig } from "./observer-client.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Observer = Pick<ObserverConfig, "observerRuntime" | "claudeCommand" | "codexCommand">;
type Schedule = Parameters<typeof createComparisonMaintenance>[1];
type Runtime = Pick<Schedule, "signal" | "clock" | "onError"> & {
	observer: () => Observer;
	emptyDirectory: string;
	/** Trusted supervisor permission for synthetic history, separate from capture permission. */
	permission?: {
		store: PackDeliveryStore;
		repository: string;
		preferenceVersion: number;
		since: string;
		cli: Subscription["cli"];
		signal: AbortSignal;
	};
};

function matches(observer: Observer, cli: Subscription["cli"]) {
	if (normalizeObserverRuntime(observer.observerRuntime) !== `${cli}_sidecar`) return false;
	// A custom command may select a different account or transport. Never replace it silently.
	const command = cli === "claude" ? observer.claudeCommand : observer.codexCommand;
	return !command?.length || (command.length === 1 && command[0] === cli);
}

/** Internal only. Ordinary observer startup never supplies a learning grant. */
export function createObserverComparisonMaintenance(store: PackDeliveryStore, runtime: Runtime) {
	const { permission, observer, emptyDirectory, signal, clock, onError } = runtime;
	if (!permission || permission.store !== store || !isComparisonPilotStore(store)) return;
	const { cli, repository, preferenceVersion, since, signal: grant } = permission;
	if (cli !== "claude" && cli !== "codex") return;
	const current = () => !signal.aborted && !grant.aborted && matches(observer(), cli);
	if (!current()) return;
	return createComparisonMaintenance(store, {
		repository,
		preferenceVersion,
		since,
		signal,
		grant,
		clock,
		onError,
		provider: cli,
		requestedModel: subscriptionModels[cli],
		policyVersion: "observation-v1-high",
		compare: {
			current,
			prepare: (active) => preflightComparison({ cli, emptyDirectory }, active),
		},
	});
}
