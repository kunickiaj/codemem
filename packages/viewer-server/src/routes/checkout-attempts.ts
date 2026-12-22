import {
	type AutomaticContext,
	beginCheckoutComparison,
	type CheckoutComparison,
	type MemoryStore,
	type PackArtifacts,
	type RetrievalLedgerWriteOutcome,
} from "@codemem/core";

type Turn = { facts?: unknown; sampled?: number; claimed?: boolean; attemptId?: string };
type Request = { attemptId: string; sessionID: string; cwd: string; context: AutomaticContext };
type Finish = (
	result: RetrievalLedgerWriteOutcome,
	artifacts: PackArtifacts,
) => void | Promise<void>;
export type ComparisonObserver = (comparison: CheckoutComparison) => void | Promise<void>;
/** Reports a match at ledger insertion only. Later use requires a fresh evidence check. */
export type BindingObserver = (binding: {
	sessionID: string;
	attemptId: string;
}) => void | Promise<void>;

async function notify<T>(observer: (value: T) => void | Promise<void>, value: T) {
	try {
		await observer(value);
	} catch {
		// An optional observer cannot undo the ledger write or interrupt delivery.
	}
}

function comparisonFor(
	store: MemoryStore,
	request: Request,
	facts: unknown,
	observer?: ComparisonObserver,
) {
	if (!observer || !facts || typeof facts !== "object") return;
	if (!("repositoryIdentity" in facts) || !("version" in facts)) return;
	const { repositoryIdentity, version } = facts;
	if (typeof repositoryIdentity !== "string" || typeof version !== "string") return;
	const compare = beginCheckoutComparison(store, request.context, request.attemptId, "shadow");
	return (artifacts: PackArtifacts, current: () => boolean) => {
		const result = compare(artifacts, { repositoryIdentity, version }, current);
		if (result) void notify(observer, result);
	};
}

function matchesInsert(result: RetrievalLedgerWriteOutcome, sessionID: string, attemptId: string) {
	if (!result.ok || !result.value.inserted) return false;
	// Verify the persisted identity independently of the incoming request.
	const { attempt } = result.value;
	return attempt.attemptId === attemptId && attempt.sourceSessionId === sessionID;
}

export type CheckoutSnapshot = () =>
	| ((store: MemoryStore, request: Request) => Finish | undefined)
	| undefined;

// A verified inbox opens one turn. A retry may observe the original attempt,
// but must never supply a new first sample for another retrieval.
export function checkoutAttempts(
	owner: MemoryStore,
	location: { directory: string; root: string },
	read: (sessionID: string) => unknown,
	onBound?: BindingObserver,
	onComparison?: ComparisonObserver,
) {
	const turns = new Map<string, Turn>();
	let generation = 0;
	function prepare(sessionID: string) {
		turns.delete(sessionID);
		if (turns.size >= 16) return;
		const turn: Turn = {};
		turns.set(sessionID, turn);
		return () => turns.get(sessionID) === turn && turns.delete(sessionID);
	}
	function sample(sessionID: string, facts: unknown) {
		const turn = turns.get(sessionID);
		if (!turn) return;
		if (turn.sampled === undefined) {
			turn.sampled = ++generation;
			turn.facts = facts;
			return;
		}
		turns.delete(sessionID);
		if (facts && facts === turn.facts) return turn.attemptId;
	}
	const snapshot: CheckoutSnapshot = () => {
		const cutoff = generation;
		return (store, request) => {
			const { attemptId, sessionID, cwd } = request;
			if (store !== owner || (cwd !== location.root && cwd !== location.directory)) return;
			const turn = turns.get(sessionID);
			if (!turn || turn.claimed || !turn.facts || !turn.sampled || turn.sampled > cutoff) return;
			turn.claimed = true;
			const current = () => turns.get(sessionID) === turn && read(sessionID) === turn.facts;
			if (!current()) return;
			const compare = comparisonFor(store, request, turn.facts, onComparison);
			return (result, artifacts) => {
				if (turn.attemptId || !matchesInsert(result, sessionID, attemptId)) return;
				if (!current()) return;
				turn.attemptId = attemptId;
				if (onBound) void notify(onBound, { sessionID, attemptId });
				compare?.(artifacts, current);
			};
		};
	};
	return {
		prepare,
		sample,
		snapshot,
		invalidate: (id: string) => turns.delete(id),
		clear: () => turns.clear(),
	};
}
