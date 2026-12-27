import { type Database, fromJson } from "./db.js";
import { copyRemovedHere } from "./memory-copy-provenance.js";
import { compareMoveClock, type MoveClock } from "./project-move-arrival-plan.js";
import { receivedEvidence } from "./received-memory-evidence.js";
import { confirmedPerson } from "./stored-memory-author.js";

/*
 * What the user already decided about a memory on this device. When a Space is read again, a version
 * that isn't newer must not undo it.
 */

/** Where a memory's metadata keeps its last move to another Space, for each way it can move. */
export const MOVE_RECORDS = [
	"last_project_space_refile",
	"last_project_scope_mapping",
	"last_scope_reassignment",
];

interface StoredCopy {
	id: number;
	visibility: string | null;
	rev: number | null;
	updated_at: string | null;
	metadata_json: string | null;
}

/**
 * Whether the user already decided about a version without a shared copy in its Space. The memory is
 * private here, or was moved and last changed on this device, and the version isn't newer than that
 * copy. Another device can still hold the version from before. Added beside the copy, it would show
 * or share again what the user took back.
 *
 * It can also be somebody else's edit that is older than the user's change. That one is left out
 * too, because nothing that is kept after old changes are pruned tells the two apart.
 */
export function olderThanPrivateOrMovedCopy(
	db: Database,
	{ key, clock }: { key: string; clock: MoveClock },
): boolean {
	const copies = db
		.prepare(`SELECT id, visibility, rev, updated_at, metadata_json
			FROM memory_items WHERE import_key = ?`)
		.all(key) as StoredCopy[];
	if (copies.length === 0) return false;
	const localDevice = localDeviceId(db);
	return copies.some((copy) => {
		const metadata = fromJson(copy.metadata_json);
		const writer = String(metadata.clock_device_id ?? "");
		const changedHereAfterMove =
			writer === localDevice && MOVE_RECORDS.some((record) => metadata[record]);
		if (copy.visibility !== "private" && !changedHereAfterMove) return false;
		if (compareMoveClock(clock, [copy.rev ?? 0, copy.updated_at ?? "", writer]) > 0) return false;
		return !arrivedFromSomebodyElse(db, copy.id);
	});
}

/**
 * How the user hid a stored copy that isn't live, or null when something else did or nothing tells.
 *
 * - "removed": taken off this device only. The copy keeps the version that it had.
 * - "forgotten": deleted here, as a new version. A cleanup clears the deletion time, and the caller
 *   already ruled out a copy that a move left behind.
 */
export function hiddenByUser(
	db: Database,
	copy: { id: number; deleted_at: string | null; writer: string },
): "removed" | "forgotten" | null {
	if (copyRemovedHere(db, copy.id)) return "removed";
	const deletedHere = copy.deleted_at !== null && copy.writer === localDeviceId(db);
	return deletedHere && copy.writer ? "forgotten" : null;
}

function localDeviceId(db: Database): string {
	const id = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	return typeof id === "string" ? id.trim() : "";
}

/**
 * Whether this version of the copy came from a device that isn't confirmed as the user's own. What it
 * says about its writer, a move or its visibility is then no decision of the user. A change made
 * here ends the evidence of an arrival. A copy that arrived without the author check has none, so
 * it counts by what it says.
 */
function arrivedFromSomebodyElse(db: Database, memoryId: number): boolean {
	const arrival = receivedEvidence(db, memoryId);
	return arrival !== null && !confirmedPerson(db, arrival)?.self;
}
