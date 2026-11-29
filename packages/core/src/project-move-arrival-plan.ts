import { hasUnattributedOrigin } from "./local-origin-claim.js";

export type MoveClock = readonly [number, string, string];
export type MoveState = "live" | "deleted" | "retracted" | "inactive";
export type MoveKind = "upsert" | "delete" | "reassignment";

export interface MoveVersion {
	scopeId: string;
	origin: string | null;
	shared: boolean;
	state: MoveState;
	clock: MoveClock;
}

export interface HeldMoveVersion extends MoveVersion {
	id: number;
	deleteAuthorized?: boolean;
}

export interface MoveFacts {
	incoming: MoveVersion & {
		kind: MoveKind;
		reassignmentSource?: string;
		reassignmentBoundary?: string;
	};
	held: readonly HeldMoveVersion[];
	pairs: readonly { source: string; boundary: string; canUseBoundary: boolean }[];
	/** Key-level creation evidence can veto a cross-scope match. */
	verifiedOrigin?: string | null;
	/** Incremental deletes use the authenticated writer's ownership instead of its origin. */
	authorizeDelete?: boolean;
	/** Both copies are already stored while recording the move. */
	cleanup?: boolean;
}

export type MoveOutcome =
	| { action: "ordinary"; reason: "unattributed" | "no-move" | "ambiguous" }
	| {
			action: "apply" | "move" | "both" | "none";
			scopeId: string;
			copy?: HeldMoveVersion;
	  };

function compareClock(incoming: MoveClock, held: MoveClock): number {
	if (incoming[0] !== held[0]) return incoming[0] > held[0] ? 1 : -1;
	if (incoming[1] !== held[1]) return incoming[1] > held[1] ? 1 : -1;
	if (incoming[2] === held[2]) return 0;
	return incoming[2] > held[2] ? 1 : -1;
}

function incomingWins(incoming: MoveFacts["incoming"], held: HeldMoveVersion): boolean {
	if (incoming.state === "retracted") return false;
	const order = compareClock(incoming.clock, held.clock);
	if (incoming.state === "live" && held.state !== "live")
		return held.state !== "deleted" || order >= 0;
	if (held.state === "live" && incoming.state !== "live")
		return incoming.state === "deleted" && order > 0;
	return (
		order > 0 ||
		(order === 0 &&
			incoming.kind === "reassignment" &&
			incoming.state === "live" &&
			incoming.reassignmentSource === held.scopeId)
	);
}

function outcomeForCopy(
	incoming: MoveFacts["incoming"],
	copy: HeldMoveVersion,
	boundary: string,
	deleteInPlace = false,
): MoveOutcome {
	if (incomingWins(incoming, copy)) {
		const scopeId = deleteInPlace ? copy.scopeId : boundary;
		return { action: scopeId === copy.scopeId ? "apply" : "both", scopeId, copy };
	}
	const scopeId = deleteInPlace && copy.state !== "live" ? copy.scopeId : boundary;
	return { action: copy.scopeId === scopeId ? "none" : "move", scopeId, copy };
}

function boundaryFor(
	facts: MoveFacts,
	matches: readonly HeldMoveVersion[],
): MoveFacts["pairs"][number] | undefined {
	const { incoming } = facts;
	const eligible = facts.pairs.filter(
		({ boundary, canUseBoundary }) =>
			canUseBoundary &&
			(incoming.scopeId === boundary ||
				(incoming.state === "retracted" && incoming.reassignmentBoundary === boundary) ||
				matches.some((copy) => copy.scopeId === boundary)),
	);
	return eligible.length === 1 ? eligible[0] : undefined;
}

function matchedOutcome(facts: MoveFacts, matches: readonly HeldMoveVersion[]): MoveOutcome | null {
	const pair = boundaryFor(facts, matches);
	if (!pair) return null;
	const [copy, second] = matches.filter(
		({ scopeId }) => scopeId === pair.source || scopeId === pair.boundary,
	);
	if (!copy?.shared || second) return null;
	return outcomeForCopy(facts.incoming, copy, pair.boundary, facts.authorizeDelete);
}

/** Reconcile one arrival. The caller supplies the scopes and authorization it already verified. */
export function planProjectMove(facts: MoveFacts): MoveOutcome {
	const { incoming, held } = facts;
	const { scopeId } = incoming;
	if (facts.pairs.length === 0) return { action: "ordinary", reason: "no-move" };
	if (
		hasUnattributedOrigin(incoming.origin) ||
		held.some((copy) => hasUnattributedOrigin(copy.origin))
	)
		return { action: "ordinary", reason: "unattributed" };
	const unmatched = {
		action: facts.cleanup || incoming.state === "retracted" ? "none" : "apply",
		scopeId,
	} as const;
	if (!incoming.shared) return unmatched;

	if (facts.authorizeDelete) return planOwnedDelete(facts);
	const copies = held.filter((copy) => copy.origin === incoming.origin);
	if (!facts.verifiedOrigin || facts.verifiedOrigin === incoming.origin) {
		const outcome = matchedOutcome(facts, copies);
		if (outcome) return outcome;
	}
	if (facts.cleanup) return unmatched;
	const [copy, second] = copies.filter((row) => row.scopeId === scopeId && row.shared);
	if (second) return { action: "ordinary", reason: "ambiguous" };
	return copy ? outcomeForCopy(incoming, copy, scopeId) : unmatched;
}

function planOwnedDelete(facts: MoveFacts): MoveOutcome {
	const { incoming, held } = facts;
	const copies = held.filter((copy) => copy.shared && copy.deleteAuthorized);
	const [copy, second] = copies;
	if (second) return { action: "ordinary", reason: "ambiguous" };
	if (!copy)
		return {
			action: held.length || incoming.state === "retracted" ? "none" : "apply",
			scopeId: incoming.scopeId,
		};
	return matchedOutcome(facts, copies) ?? outcomeForCopy(incoming, copy, copy.scopeId);
}
