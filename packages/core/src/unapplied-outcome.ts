import { isCopyPicked } from "./copies-set-aside.js";
import type { Database } from "./db.js";
import { allAreCreator } from "./memory-placement.js";
import { endedAccessCheck } from "./scope-visibility.js";
import { storedSyncVisibilityAllowed } from "./sync-visibility.js";
import type { UnappliedItem, UnappliedReason } from "./unapplied-changes.js";

/**
 * What the exchange does with a change that this device can't apply.
 *
 * - "waits": the read position stays in front of it until a person picks a copy.
 * - "left_out": it is listed, and what comes after it is applied.
 */
export type UnappliedOutcome = "waits" | "left_out";

/** A change waits only if picking a copy ends the wait. Waiting wouldn't get any other one applied. */
const OUTCOMES: Record<UnappliedReason, UnappliedOutcome> = {
	two_copies: "waits",
	several_copies: "waits",
	copies_not_settled: "left_out",
	unclear_move: "left_out",
	unclear_placement: "left_out",
	author_not_checked: "left_out",
	unreadable: "left_out",
	without_text: "left_out",
	// Only the exchange lists these two.
	copy_in_unshared_space: "left_out",
	failed_repeatedly: "left_out",
};

export const unappliedOutcome = (reason: UnappliedReason): UnappliedOutcome => OUTCOMES[reason];

/** Changes that keep a memory in its Space. A copy that a person picks can take only these. */
const KEEPS_IN_PLACE: readonly string[] = ["upsert", "delete"];

type UnclearChange = Pick<UnappliedItem, "entity_id" | "op_type"> & { scope_id: string | null };

interface UnclearContext {
	/** The devices that wrote and sent the change. */
	devices: readonly (string | null)[];
	localDeviceId: string;
	/** Copies that the change leaves alone. */
	untouched?: readonly number[];
}

/**
 * The reason to list for a change without a clear copy. When several could be meant, picking one
 * settles an edit or a deletion by the memory's proven author. It changes only a shared copy in its
 * own Space, so there has to be one. Once a copy is picked, nothing more can settle the change.
 * Neither can a person who can't pick a copy that it would go to (`canBePicked`).
 */
export function reasonForUnclearCopy(
	db: Database,
	reason: "two_copies" | "several_copies" | "unclear_move",
	change: UnclearChange,
	{ devices, localDeviceId, untouched = [] }: UnclearContext,
): UnappliedReason {
	if (reason === "unclear_move") return reason;
	const settles =
		KEEPS_IN_PLACE.includes(change.op_type) &&
		allAreCreator(db, change.entity_id, devices) &&
		hasSharedCopy(db, change) &&
		!isCopyPicked(db, change.entity_id, untouched) &&
		canBePicked(db, change, localDeviceId);
	return settles ? reason : "copies_not_settled";
}

function hasSharedCopy(
	db: Database,
	{ entity_id: key, scope_id: scopeId }: { entity_id: string; scope_id: string | null },
): boolean {
	const copies = db
		.prepare(`SELECT visibility, metadata_json FROM memory_items
			WHERE import_key = ? AND scope_id = ?`)
		.all(key, scopeId) as Array<{ visibility: string | null; metadata_json: string | null }>;
	return copies.some(storedSyncVisibilityAllowed);
}

interface StoredCopy {
	scope_id: string | null;
	visibility: string | null;
	metadata_json: string | null;
}

/**
 * Whether a person can pick a copy so that the change is applied. A forgotten copy can't be picked.
 * Neither can one in a Space that this device can't read any more. For a text, its caller leaves out
 * such copies before it asks (`lost-copies.ts`).
 */
function canBePicked(
	db: Database,
	{ entity_id: key, op_type: type, scope_id: scopeId }: UnclearChange,
	localDeviceId: string,
): boolean {
	const inUse = db
		.prepare(`SELECT scope_id, visibility, metadata_json FROM memory_items
			WHERE import_key = ? AND COALESCE(active, 1) = 1 AND deleted_at IS NULL`)
		.all(key) as StoredCopy[];
	if (type !== "delete")
		return inUse.filter((copy) => copy.scope_id === scopeId).some(storedSyncVisibilityAllowed);
	// A deletion changes only copies in its own Space, and none of the others stand in its way.
	const ended = endedAccessCheck(db, localDeviceId);
	return inUse.some((copy) => !ended(copy.scope_id));
}
