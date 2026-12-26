import type { Database } from "./db.js";
import {
	type ArrivingText,
	type AuthorDecision,
	type AuthorEvidence,
	type ClaimedSender,
	decideMemoryAuthor,
	isAuthenticatedSender,
} from "./memory-author-decision.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";
import { type Refusal, type RefusalReason, recordRefusedChanges } from "./refused-memory-text.js";
import type { ReplicationOp } from "./types.js";

export { MEMORY_AUTHOR_CHECK_ENABLED };

/*
 * Takes changes that nothing vouches for out of an arriving batch, before anything else looks at
 * them. A change with evidence of who wrote the memory passes as it is. Without evidence, a change
 * may only remove something: text is refused, and so is a removal that would file a copy in
 * another Space.
 *
 * A refused change isn't an error. It changes nothing but the record of refusals, and the changes
 * behind it go on.
 */

/** What a change does by its own fields. Null when they can't be read, `other` for no memory. */
export type ArrivingEffect = "text" | "removal" | "other" | null;

/** What sync's own rules say about a change. */
export interface SyncRules {
	effect(op: ReplicationOp): ArrivingEffect;
	claimedOrigin(op: ReplicationOp): string | null;
	/** Whether sync skips the change without a trace, whoever wrote it. */
	skips(op: ReplicationOp): boolean;
	/** Whether the change, given what is stored now, would file a copy in another Space. */
	movesCopy(op: ReplicationOp): boolean;
	/** Whether the sender may only bring memories that it created itself. */
	onlyOwnMemories: boolean;
	/** Lists a refused change for the person. */
	list(op: ReplicationOp, reason: RefusalReason): void;
}

export interface ArrivingBatch {
	ops: ReplicationOp[];
	/** Changes that are checked with the batch. One that isn't in `ops` is never applied. */
	originalOps?: readonly ReplicationOp[];
}

export interface CheckedBatch extends ArrivingBatch {
	/** How many changes were refused so far. */
	readonly refused: number;
	/**
	 * Decides again about a change right before it is applied, because one before it can have
	 * altered the stored copies. True when it is taken out now.
	 */
	takesOut(op: ReplicationOp): boolean;
	/** Who vouches for a change that passed. Null for one that writes no memory. */
	evidenceOf(op: ReplicationOp): AuthorEvidence | null;
}

type Verdict =
	| { action: "pass"; evidence: AuthorEvidence | null }
	| { action: "skip" }
	| { action: "removal" | "refuse"; reason: RefusalReason };

type DecideAuthor = (item: Omit<ArrivingText, "sender">) => AuthorDecision;

/**
 * Checks the sender and returns what decides about its items. Call it in the transaction that applies
 * them. Null when the sender isn't the device it was at the start of the exchange. That says
 * nothing about a single item, so the caller rejects all of them.
 */
export function authorDecisions(
	db: Database,
	{ localDeviceId, sender }: { localDeviceId: string; sender: ClaimedSender },
): DecideAuthor | null {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	if (!isAuthenticatedSender(db, sender)) return null;
	const checked = { ...sender };
	return (item) => {
		const local = { deviceId: localDeviceId, actorId: localActorId(db) };
		return decideMemoryAuthor(db, local, { ...item, sender: checked });
	};
}

/**
 * Decides about every change of a batch, as the first step of the transaction that applies it. Null
 * when the sender isn't the device it was at the start of the exchange, so that the caller rejects
 * the batch.
 */
export function checkArrivingChanges(
	db: Database,
	{ ops, originalOps }: ArrivingBatch,
	context: { localDeviceId: string; sender: ClaimedSender; rules: SyncRules },
): CheckedBatch | null {
	const { sender, rules } = context;
	const decideAuthor = authorDecisions(db, context);
	if (!decideAuthor || !sender.deviceId) return null;
	const peerDeviceId = sender.deviceId;
	const removals = new Map<ReplicationOp, RefusalReason>();
	const takenOut = new Set<ReplicationOp>();
	const evidence = new Map<ReplicationOp, AuthorEvidence | null>();
	let refused = 0;
	const toApply = new Set(ops);
	const refuse = (refusals: Refusal<ReplicationOp>[], options?: { expire: boolean }) => {
		recordRefusedChanges(db, peerDeviceId, refusals, options);
		for (const { change, reason } of refusals) rules.list(change, reason);
		refused += refusals.length;
	};
	const refusals: Refusal<ReplicationOp>[] = [];
	for (const op of new Set([...toApply, ...(originalOps ?? [])])) {
		const verdict = decide(op, decideAuthor, rules);
		if (verdict.action === "pass") {
			evidence.set(op, verdict.evidence);
			continue;
		}
		if (verdict.action === "removal") {
			removals.set(op, verdict.reason);
			continue;
		}
		takenOut.add(op);
		if (verdict.action === "refuse" && toApply.has(op))
			refusals.push({ change: op, reason: verdict.reason });
	}
	refuse(refusals);
	const stays = (op: ReplicationOp) => !takenOut.has(op);
	return {
		ops: ops.filter(stays),
		originalOps: originalOps?.filter(stays),
		get refused() {
			return refused;
		},
		takesOut(op) {
			const reason = removals.get(op);
			const verdict = reason ? decideRemoval(op, reason, rules) : decide(op, decideAuthor, rules);
			// Dropping expired rows for each change of a batch would hold the write lock for long.
			if (verdict.action === "refuse")
				refuse([{ change: op, reason: verdict.reason }], { expire: false });
			evidence.set(op, verdict.action === "pass" ? verdict.evidence : null);
			return verdict.action === "refuse" || verdict.action === "skip";
		},
		evidenceOf: (op) => evidence.get(op) ?? null,
	};
}

/**
 * Who vouches for a memory that a change just wrote, for a caller that then replaces the rest of
 * the copy with what the change says. Call it in the transaction that does both.
 */
export function evidenceOfWholeCopy(
	db: Database,
	entityId: string,
	context: { localDeviceId: string; sender: ClaimedSender },
): AuthorEvidence | null {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return null;
	// The stored copy names its origin by now.
	const author = authorDecisions(db, context)?.({ entityId, claimedOriginDeviceId: null });
	return author?.accepted ? author : null;
}

function decide(op: ReplicationOp, decideAuthor: DecideAuthor, rules: SyncRules): Verdict {
	const effect = rules.effect(op);
	if (effect === "other") return { action: "pass", evidence: null };
	const unreadable: Verdict = { action: "refuse", reason: "unreadable" };
	if (typeof op.entity_id !== "string") return unreadable;
	const decided = decideAuthor({
		entityId: op.entity_id,
		claimedOriginDeviceId: rules.claimedOrigin(op),
	});
	const passedOn = rules.onlyOwnMemories && decided.accepted && decided.kind === "own_device";
	const author = passedOn ? ({ accepted: false, reason: "not_from_creator" } as const) : decided;
	if (author.accepted) return { action: "pass", evidence: author };
	if (author.reason === "pairing_changed") throw new Error("memory_author_sender_changed");
	if (!hasReadableFields(op)) return unreadable;
	if (rules.skips(op)) return { action: "skip" };
	if (effect === null) return unreadable;
	const { reason } = author;
	const refuses = effect === "text" || rules.movesCopy(op);
	return { action: refuses ? "refuse" : "removal", reason };
}

/** Decides again about a change that nothing vouched for and that could only remove something. */
function decideRemoval(op: ReplicationOp, reason: RefusalReason, rules: SyncRules): Verdict {
	if (!rules.movesCopy(op)) return { action: "removal", reason };
	return rules.skips(op) ? { action: "skip" } : { action: "refuse", reason };
}

/** The wire only shows that these fields are there. */
function hasReadableFields(op: ReplicationOp): boolean {
	const texts = [op.op_id, op.device_id, op.clock_updated_at, op.clock_device_id];
	const optional = [op.scope_id ?? "", op.payload_json ?? ""];
	return (
		[...texts, ...optional].every((value) => typeof value === "string") &&
		Number.isFinite(op.clock_rev)
	);
}

/** The Identity this device uses. Null while that is unclear, so that no device counts as its own. */
export function localActorId(db: Database): string | null {
	const [actorId, second] = db
		.prepare(`SELECT actor_id FROM actors WHERE is_local = 1 AND status = 'active'
			AND merged_into_actor_id IS NULL LIMIT 2`)
		.pluck()
		.all() as string[];
	return second === undefined ? (actorId ?? null) : null;
}
