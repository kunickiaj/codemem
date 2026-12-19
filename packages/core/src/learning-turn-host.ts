import { gitIdentity } from "./learning-checkout-discovery.js";
import { beginSuppliedTurn } from "./learning-supplied-turn.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import type { RetrievalLedgerWriteOutcome } from "./retrieval-ledger.js";

type Attempt = Parameters<typeof beginSuppliedTurn>[2];
type Bind = NonNullable<ReturnType<typeof beginSuppliedTurn>>;
type Receipt = NonNullable<ReturnType<Bind>>;
type Projection = Parameters<Receipt["released"]>[0];
type Pending = { receipt?: Receipt; finish: Receipt["finish"]; expires: number };

function recentTurns() {
	const pending = new Map<string, Pending>();
	function current(id: string) {
		const item = pending.get(id);
		if (item && item.expires > performance.now()) return item;
		pending.delete(id);
	}
	function remember(id: string, finish: Receipt["finish"], receipt?: Receipt) {
		if (pending.size >= 64) return;
		const expires = performance.now() + 60_000;
		pending.set(id, { finish, receipt, expires });
		setTimeout(() => {
			if (pending.get(id)?.expires === expires) pending.delete(id);
		}, 60_000).unref();
	}
	return { pending, current, remember };
}

function trainingEnabled(store: PackDeliveryStore) {
	return (
		store.db.prepare("SELECT enabled FROM local_training_preference WHERE id=1").pluck().get() === 1
	);
}

/** One local Viewer lifetime. Only the launch checkout selects the repository. */
export function createTurnHost(store: PackDeliveryStore, root: string, signal: AbortSignal) {
	const { pending, current, remember } = recentTurns();
	let repository: string | undefined;
	let generation = 0;
	function reset() {
		generation++;
		repository = undefined;
		pending.clear();
	}
	signal.addEventListener("abort", reset, { once: true });
	async function refresh() {
		reset();
		if (signal.aborted || !store.hasCurrentIdentity()) return;
		if (!trainingEnabled(store)) return;
		const version = generation;
		const identity = await gitIdentity(root, signal);
		if (identity && version === generation && !signal.aborted) repository = identity;
	}
	function prepare(owner: PackDeliveryStore, input: Attempt) {
		if (!repository || owner !== store || input.location !== root) return;
		const bind = beginSuppliedTurn(store, repository, input);
		if (!bind) return;
		const version = generation;
		const id = input.attemptId;
		return (result: RetrievalLedgerWriteOutcome, artifacts: Parameters<Bind>[1]) => {
			if (version !== generation) return;
			const receipt = bind(result, artifacts);
			if (!receipt || !result.ok) return;
			// Empty retrievals are terminal. The ledger never receives a delivery update.
			if (result.value.attempt.retrievalStatus === "no_results") return void receipt.finish(null);
			remember(id, receipt.finish, receipt);
		};
	}
	function retry(owner: PackDeliveryStore, original: string, input: Omit<Attempt, "location">) {
		if (!repository || owner !== store) return;
		const bind = current(original)?.receipt?.prepareRetry({ ...input, location: root });
		if (!bind) return;
		const id = input.attemptId;
		const version = generation;
		return (outcome: RetrievalLedgerWriteOutcome) => {
			if (version !== generation) return;
			const finish = bind(outcome);
			if (finish) remember(id, finish);
		};
	}
	function released(id: string, projection: Projection) {
		current(id)?.receipt?.released(projection);
	}
	function delivery(owner: PackDeliveryStore, id: string, digest: string | null) {
		if (owner !== store) return;
		const item = current(id);
		if (!item) return;
		if (!item.receipt) pending.delete(id);
		item.finish(digest);
	}
	function enabled(owner: PackDeliveryStore) {
		return owner === store && !!repository && trainingEnabled(store);
	}
	return { reset, refresh, prepare, retry, released, delivery, enabled };
}
export type TurnHost = ReturnType<typeof createTurnHost>;
