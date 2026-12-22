import { createHash } from "node:crypto";
import { gitIdentity } from "./learning-checkout-discovery.js";
import { beginSuppliedTurn } from "./learning-supplied-turn.js";
import type { TrainingMode } from "./learning-training-sample.js";
import { beginTurnFeedback } from "./learning-turn-feedback.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import type { RetrievalLedgerWriteOutcome } from "./retrieval-ledger.js";

type Attempt = Parameters<typeof beginSuppliedTurn>[2];
type Bind = NonNullable<ReturnType<typeof beginSuppliedTurn>>;
type Receipt = NonNullable<ReturnType<Bind>>;
type Projection = Parameters<Receipt["released"]>[0];
type Pending = { receipt?: Receipt; finish: Receipt["finish"]; expires: number };
type Turn = { sessionId: string; messageId: string };
type Change = Parameters<ReturnType<typeof beginTurnFeedback>["rate"]>[1];
export type TrainingOperation =
	| Parameters<ReturnType<typeof beginTurnFeedback>["history"]>[0]
	| { kind: "trainingPreferences" }
	| { kind: "setTraining"; binding: string; enabled: boolean; mode?: TrainingMode }
	| ({ kind: "listTurn"; sampleBinding?: string } & Turn)
	| ({ kind: "rateTurn" } & Turn & Change);

function trainingPreference(
	store: PackDeliveryStore,
	operation: Extract<TrainingOperation, { kind: "trainingPreferences" | "setTraining" }>,
	refresh: () => Promise<void>,
) {
	// One preference for the whole store, including before checkout discovery.
	const api = beginTurnFeedback(store, "local-training");
	if (operation.kind === "trainingPreferences") return api.preferences();
	const before = api.preferences();
	const next = api.preferences(operation);
	if (next && next.version !== before?.version) void refresh().catch(() => undefined);
	return next;
}

function turnReview(
	store: PackDeliveryStore,
	root: string,
	signal: AbortSignal,
	repository: () => string | undefined,
	refresh: () => Promise<void>,
) {
	return (owner: PackDeliveryStore, operation: TrainingOperation) => {
		if (owner !== store || signal.aborted) return null;
		if (operation.kind === "trainingPreferences" || operation.kind === "setTraining") {
			return trainingPreference(store, operation, refresh);
		}
		if (!("sessionId" in operation))
			return beginTurnFeedback(store, "local-training").history(operation);
		const identity = repository();
		if (!identity) return null;
		const api = beginTurnFeedback(store, identity);
		const turn = { location: root, sessionId: operation.sessionId, messageId: operation.messageId };
		if (operation.kind === "rateTurn") return api.rate(turn, operation) ? { saved: true } : null;
		const result = api.review(turn, operation.sampleBinding);
		const targets = result.targets.map(
			({ target, version, attemptId, excerpt, claim, rating, empty }) => ({
				target,
				version,
				attemptId,
				excerpt,
				...(empty && { empty }),
				replacement: !!claim?.replacement,
				rating,
			}),
		);
		return { targets, suggested: result.suggested };
	};
}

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

/** The host owns the location. A nested session keeps its own turn key. */
export function createTurnHost(
	store: PackDeliveryStore,
	root: string,
	signal: AbortSignal,
	gitRoot = root,
) {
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
		const identity = await gitIdentity(gitRoot, signal);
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
	function delivery(owner: PackDeliveryStore, id: string, ...sent: Parameters<Receipt["finish"]>) {
		if (owner !== store) return;
		const item = current(id);
		if (!item) return;
		if (!item.receipt) pending.delete(id);
		item.finish(...sent);
	}
	function enabled(owner: PackDeliveryStore) {
		return owner === store && !!repository && trainingEnabled(store);
	}
	const review = turnReview(store, root, signal, () => repository, refresh);
	const checkoutDigest = createHash("sha256").update(root).digest("hex");
	return { reset, refresh, prepare, retry, released, delivery, enabled, review, checkoutDigest };
}
export type TurnHost = ReturnType<typeof createTurnHost>;
