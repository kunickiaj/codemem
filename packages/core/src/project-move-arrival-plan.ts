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
	/** The proven creator sent the arriving deletion, and it is newer. Whatever the copy names, it's theirs. */
	deletedByCreator?: boolean;
	/** The user removed or forgot this copy here (own-copy-change.ts), with a stored deletion or not. */
	hiddenByUser?: boolean;
	/**
	 * The key proves the creator, and the copy names another device: the one that the arrival names,
	 * or a different one. It is never moved, and only an arrival that names the same one updates it
	 * into another Space.
	 */
	namesOther?: "as the arrival" | "differently";
}

type Incoming = MoveFacts["incoming"];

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
	/** The key or a stored record proves the creator, also when the arrival names no origin. */
	creatorProven?: boolean;
	durableDeletion?: { clock: MoveClock; scopes: readonly string[] } | null;
	/** The user made the memory private here, or moved it, and the arrival isn't newer than that. */
	olderThanOwnCopy?: boolean;
	/** Incremental deletes use the authenticated writer's ownership instead of its origin. */
	authorizeDelete?: boolean;
}

export type MoveOutcome =
	| { action: "ordinary"; reason: "unattributed" | "no-move" | "ambiguous" }
	| {
			action: "apply" | "move" | "both" | "none";
			scopeId: string;
			copy?: HeldMoveVersion;
			discardCopyIds?: number[];
			/** Set on a "none" that leaves a newer change out because its copy is unclear. */
			unclear?: UnclearCopy;
	  };

/**
 * Why no stored copy can take a change: several could be meant, or the change is a move between two
 * other Spaces than those of the copies.
 */
export type UnclearCopy = "several_copies" | "unclear_move";

export function compareMoveClock(incoming: MoveClock, held: MoveClock): number {
	if (incoming[0] !== held[0]) return incoming[0] > held[0] ? 1 : -1;
	if (incoming[1] !== held[1]) return incoming[1] > held[1] ? 1 : -1;
	if (incoming[2] === held[2]) return 0;
	return incoming[2] > held[2] ? 1 : -1;
}

/** Times are compared as text, so only one that starts with date and time can prove a later version. */
const DATE_AND_TIME = /^\d{4}-\d{2}-\d{2}[T ]/;

/**
 * Whether the first is newer, in the order that every stored copy uses. That order compares times as
 * text, so at the same revision the moment itself, which can have any UTC offset, must agree.
 */
export function isNewerMoment(clock: MoveClock, than: MoveClock): boolean {
	if (compareMoveClock(clock, than) <= 0) return false;
	if (clock[0] !== than[0]) return true;
	const later = Date.parse(clock[1]) - Date.parse(than[1]);
	return later === 0 ? clock[2] > than[2] : !(later < 0);
}

/** Whether this is a later version than the deletion. */
export function isLaterVersion(clock: MoveClock | null, deletion: MoveClock): boolean {
	return !!clock && DATE_AND_TIME.test(clock[1]) && isNewerMoment(clock, deletion);
}

function retainedDeleteOutcome(
	facts: MoveFacts,
	copies: readonly HeldMoveVersion[],
): MoveOutcome | null {
	const { incoming, durableDeletion, verifiedOrigin } = facts;
	if (!durableDeletion || !incoming.shared) return null;
	const { clock, scopes } = durableDeletion;
	const inPair = copies.filter((copy) => scopes.includes(copy.scopeId));
	const live = liveCopies(inPair);
	const incomingLive = incoming.state === "live";
	const storedCount = live.length;
	const arrivalIsStale = incomingLive && !isLaterVersion(incoming.clock, clock);
	const deletesStored =
		storedCount > 0 &&
		live.every((copy) => isNewerMoment(clock, copy.clock)) &&
		(!incomingLive || isNewerMoment(clock, incoming.clock));
	if (!arrivalIsStale && !deletesStored) return null;

	const scopeId = incoming.scopeId;
	const ambiguous = repeatsScope(inPair) || (storedCount > 1 && verifiedOrigin !== incoming.origin);
	if (ambiguous) return noCopyOutcome(scopeId, !arrivalIsStale && newerThanAll(incoming, live));
	if (!deletesStored) return keepSurvivingCopy(facts, inPair);
	return {
		action: "none",
		scopeId,
		discardCopyIds: live.map(({ id }) => id),
	};
}

/** An older change has no effect whichever copy it was for, so only a newer one is unclear. */
function newerThanAll(incoming: MoveVersion, copies: readonly HeldMoveVersion[]): boolean {
	return copies.every((copy) => compareMoveClock(incoming.clock, copy.clock) > 0);
}

/** Nothing is stored, because several copies could be meant. */
function noCopyOutcome(scopeId: string, unclear: boolean): MoveOutcome {
	return { action: "none", scopeId, ...(unclear && { unclear: "several_copies" }) };
}

function liveCopies(copies: readonly HeldMoveVersion[]) {
	return copies.filter((copy) => copy.shared && copy.state === "live");
}

function repeatsScope(copies: readonly HeldMoveVersion[]): boolean {
	const occupied = copies.map((copy) => copy.scopeId);
	return new Set(occupied).size !== occupied.length;
}

function keepSurvivingCopy(facts: MoveFacts, copies: readonly HeldMoveVersion[]): MoveOutcome {
	const pair = boundaryFor(facts, copies);
	const [copy, second] = copies;
	if (pair && !second && copy?.shared && copy.state === "live" && copy.scopeId !== pair.boundary)
		return { action: "move", scopeId: pair.boundary, copy };
	return { action: "none", scopeId: facts.incoming.scopeId };
}

function multiCopyDeleteOutcome(
	facts: MoveFacts,
	copies: readonly HeldMoveVersion[],
): MoveOutcome | null {
	const { incoming, verifiedOrigin } = facts;
	if (incoming.state !== "deleted") return null;
	const live = liveCopies(copies);
	if (live.length < 2) return null;
	const { scopeId } = incoming;
	const pair = boundaryFor(facts, live);
	const creators = verifiedOrigin && live.every((copy) => copy.origin === verifiedOrigin);
	const sameMemory =
		(creators || live.every((copy) => copy.deletedByCreator)) &&
		pair &&
		copies.length === 2 &&
		live.some((copy) => copy.scopeId === pair.source) &&
		live.some((copy) => copy.scopeId === pair.boundary);
	const newer = newerThanAll(incoming, live);
	if (!sameMemory || !newer) return noCopyOutcome(scopeId, !sameMemory && newer);
	const copy = facts.authorizeDelete ? live.find((row) => row.scopeId === scopeId) : undefined;
	return {
		action: "apply",
		scopeId,
		copy,
		discardCopyIds: live.filter((row) => row !== copy).map(({ id }) => id),
	};
}

function incomingWins(incoming: MoveFacts["incoming"], held: HeldMoveVersion): boolean {
	if (incoming.state === "retracted") return false;
	const order = compareMoveClock(incoming.clock, held.clock);
	if (incoming.state === "live" && held.state !== "live") {
		if (held.state === "deleted") return order >= 0;
		// A copy that was only removed here has the version that is offered again. The check for
		// unclear moves decides about a move between other Spaces.
		return !held.hiddenByUser || movesElsewhere(incoming, held) || order > 0;
	}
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

/**
 * Whether a copy that the arrival lost to stays in its Space, so that no other Space learns of it.
 * A deletion that loses changes nothing. A removal that isn't known to be one can be part of a
 * move, which is still followed.
 */
function staysAfterLosing({ state }: Incoming, copy: HeldMoveVersion): boolean {
	return state === "deleted" || (!!copy.hiddenByUser && copy.state === "inactive");
}

function outcomeForCopy(facts: MoveFacts, copy: HeldMoveVersion, boundary: string): MoveOutcome {
	const wins = incomingWins(facts.incoming, copy);
	// Its text and Space can be ones that the sender may not change, so the arrival goes beside it.
	// So does one that isn't newer: the copy can't follow it, and may go when its Space is lost.
	const inOtherSpace = !!copy.namesOther && boundary !== copy.scopeId;
	const replaces = wins && copy.namesOther === "as the arrival";
	if (
		inOtherSpace &&
		!replaces &&
		facts.incoming.state === "live" &&
		(wins || copy.state !== "deleted")
	)
		return besideOthers(facts);
	if (wins) {
		const scopeId = facts.authorizeDelete ? copy.scopeId : boundary;
		return { action: scopeId === copy.scopeId ? "apply" : "both", scopeId, copy };
	}
	if (staysAfterLosing(facts.incoming, copy))
		return { action: "none", scopeId: copy.scopeId, copy };
	const scopeId = facts.authorizeDelete && copy.state !== "live" ? copy.scopeId : boundary;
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
	return outcomeForCopy(facts, copy, pair.boundary);
}

function independentOutcome(facts: MoveFacts): MoveOutcome {
	const { scopeId, state } = facts.incoming;
	return { action: state === "retracted" ? "none" : "apply", scopeId };
}

/** Reconcile one arrival. The caller supplies the scopes and authorization it already verified. */
export function planProjectMove(facts: MoveFacts): MoveOutcome {
	const { incoming, held } = facts;
	if (facts.pairs.length === 0) return { action: "ordinary", reason: "no-move" };
	if (
		hasUnattributedOrigin(incoming.origin) ||
		held.some((copy) => hasUnattributedOrigin(copy.origin))
	) {
		const live = liveCopies(held);
		const inScope = live.some((copy) => copy.scopeId === incoming.scopeId);
		if (facts.creatorProven && !inScope && fitsSeveralMoves(facts, live))
			return noCopyOutcome(incoming.scopeId, newerThanAll(incoming, live));
		return addsUnattributedVersion(facts)
			? leaveOut(facts)
			: { action: "ordinary", reason: "unattributed" };
	}
	if (!incoming.shared) return independentOutcome(facts);
	if (facts.authorizeDelete) return planOwnedDelete(facts);
	return planContentArrival(facts);
}

function planContentArrival(facts: MoveFacts): MoveOutcome {
	const { incoming, held, verifiedOrigin } = facts;
	const { scopeId } = incoming;
	const copies = held.filter((copy) => copy.origin === incoming.origin);
	if (!verifiedOrigin || verifiedOrigin === incoming.origin) {
		const outcome =
			retainedDeleteOutcome(facts, copies) ??
			multiCopyDeleteOutcome(facts, copies) ??
			matchedOutcome(facts, copies);
		if (outcome) return outcome;
	}
	const inScope = copies.filter((row) => row.scopeId === scopeId && row.shared);
	const [copy, second] = inScope;
	if (!copy && fitsSeveralMoves(facts, copies))
		return noCopyOutcome(scopeId, newerThanAll(incoming, liveCopies(copies)));
	if (second)
		return incoming.state === "live"
			? { action: "ordinary", reason: "ambiguous" }
			: noCopyOutcome(scopeId, newerThanAll(incoming, inScope));
	if (copy) return outcomeForCopy(facts, copy, scopeId);
	return besideOthers(facts);
}

/** The arrival is stored on its own, unless it would undo what the user did to a copy. */
function besideOthers(facts: MoveFacts): MoveOutcome {
	return undoesOwnChange(facts) ? leaveOut(facts) : independentOutcome(facts);
}

/** Whether live copies in the new Spaces of several moves could each be the one that is meant. */
function fitsSeveralMoves({ incoming, pairs }: MoveFacts, copies: readonly HeldMoveVersion[]) {
	const movedTo = new Set(
		pairs.filter(({ canUseBoundary }) => canUseBoundary).map(({ boundary }) => boundary),
	);
	const holding = new Set(liveCopies(copies).map((copy) => copy.scopeId));
	return incoming.state === "live" && [...movedTo].filter((id) => holding.has(id)).length > 1;
}

/** Whether storing the arrival would undo what the user did to a copy: made it private, moved or hid it. */
function undoesOwnChange({ incoming, held, olderThanOwnCopy }: MoveFacts): boolean {
	if (incoming.state !== "live") return false;
	if (olderThanOwnCopy) return true;
	return held.some(
		(copy) => copy.hiddenByUser && compareMoveClock(incoming.clock, copy.clock) <= 0,
	);
}

/** Nothing is stored. A move that names no copy's Space shows nothing about them, so it's listed. */
function leaveOut({ incoming, held }: MoveFacts): MoveOutcome {
	const unclear =
		incoming.kind === "reassignment" && held.every((copy) => movesElsewhere(incoming, copy));
	return { action: "none", scopeId: incoming.scopeId, ...(unclear && { unclear: "unclear_move" }) };
}

/** Whether the arrival moves the memory between Spaces and doesn't name the copy's. */
function movesElsewhere({ kind, reassignmentSource, scopeId }: Incoming, held: HeldMoveVersion) {
	return kind === "reassignment" && reassignmentSource !== held.scopeId && scopeId !== held.scopeId;
}

/** The same when nothing names the creator. The usual rules decide about a live copy in that Space. */
function addsUnattributedVersion(facts: MoveFacts): boolean {
	const live = facts.held.filter((copy) => copy.state === "live");
	return !live.some((copy) => copy.scopeId === facts.incoming.scopeId) && undoesOwnChange(facts);
}

function planOwnedDelete(facts: MoveFacts): MoveOutcome {
	const { incoming, held } = facts;
	const copies = held.filter((copy) => copy.shared && copy.deleteAuthorized);
	const [copy, second] = copies;
	if (second)
		return multiCopyDeleteOutcome(facts, copies) ?? { action: "ordinary", reason: "ambiguous" };
	if (!copy)
		return {
			action: held.length || incoming.state === "retracted" ? "none" : "apply",
			scopeId: incoming.scopeId,
		};
	return matchedOutcome(facts, copies) ?? outcomeForCopy(facts, copy, copy.scopeId);
}
