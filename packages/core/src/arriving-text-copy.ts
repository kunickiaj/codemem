/**
 * Which stored copies a text that arrives from a peer is for, and what already decided against it. A
 * change and a snapshot item both ask here, so that the answer is the same whichever way it arrives.
 */
import type { Database } from "./db.js";
import { fromJson } from "./db.js";
import { blankPlaceholderSql } from "./memory-author-schema.js";
import { clockDeviceIdFromMetadataJson } from "./memory-clock.js";
import { copyRemovedHere } from "./memory-copy-provenance.js";
import { storedPlacementId } from "./memory-placement.js";
import { olderThanPrivateOrMovedCopy } from "./own-copy-change.js";
import { projectMoveDeletionEvidence } from "./project-move-deletion-evidence.js";
import { deletedBeforeVersion } from "./snapshot-recorded-deletion.js";
import { compareVersions, type VersionClock } from "./version-clock.js";

/** A text that arrives, as it would be stored in a Space. */
export interface ArrivingVersion {
	key: string;
	scopeId: string | null;
	origin: unknown;
	clock: VersionClock;
}

interface CopyRow {
	id: number;
	active: number | null;
	scope_id: string | null;
	origin_device_id: string | null;
	rev: number | null;
	updated_at: string | null;
	metadata_json: string | null;
	blank: number;
}

function copyRows(db: Database, key: string, { inactive = false } = {}): CopyRow[] {
	return db
		.prepare<[string], CopyRow>(`SELECT id, active, scope_id, origin_device_id, rev, updated_at,
				metadata_json, ${blankPlaceholderSql("memory")} AS blank
			FROM memory_items AS memory WHERE import_key = ? ${inactive ? "AND active = 0" : ""} ORDER BY id`)
		.all(key);
}

const clockOf = (row: CopyRow): VersionClock => [
	row.rev ?? 0,
	row.updated_at ?? "",
	clockDeviceIdFromMetadataJson(row.metadata_json),
];

/** Whether the memory was deleted or only left the row's Space, or "inactive" if nothing tells. */
function whyInactive(db: Database, key: string, row: CopyRow) {
	return projectMoveDeletionEvidence(db, {
		source: "row",
		key,
		scopeId: row.scope_id,
		origin: row.origin_device_id,
		clock: clockOf(row),
		metadata: fromJson(row.metadata_json),
	}).kind;
}

/**
 * Whether the row is what the arriving version left behind in another Space. A deletion has a
 * version of its own, so an inactive row with exactly this version isn't one.
 */
function leftBehind(db: Database, version: ArrivingVersion, row: CopyRow): boolean {
	if (row.active !== 0 || row.scope_id === version.scopeId) return false;
	if (compareVersions(version.clock, clockOf(row)) !== 0) return false;
	return !copyRemovedHere(db, row.id) && whyInactive(db, version.key, row) !== "deleted";
}

const isOlder = (row: CopyRow, { clock }: ArrivingVersion): boolean =>
	compareVersions(clock, clockOf(row)) > 0;

/**
 * The rows in `candidates` that can't be the copy the version is for: those without text beside
 * another row, which only keep a deletion, and with `skipsLeftBehind` those it left behind in
 * another Space. No row without text is set aside when one row is older than the version and another
 * may be a deletion of it, because then it isn't clear whether the version should be stored.
 */
export function rowsNotMeant(
	db: Database,
	version: ArrivingVersion,
	candidates: ReadonlySet<number>,
	{ skipsLeftBehind }: { skipsLeftBehind: boolean },
): number[] {
	// One row or none leaves nothing to compare, and every change that arrives comes through here.
	if (candidates.size === 0 || (candidates.size === 1 && !skipsLeftBehind)) return [];
	const all = copyRows(db, version.key).filter(({ id }) => candidates.has(id));
	const left = all.filter((row) => leftBehind(db, version, row));
	const skipped = skipsLeftBehind ? left : [];
	const rows = all.filter((row) => !skipped.includes(row));
	const blank = rows.filter((row) => row.blank === 1);
	const target = blank.find((row) => row.scope_id === version.scopeId) ?? blank[0];
	const beside = blank.length < rows.length ? blank : blank.filter((row) => row !== target);
	const unsure = () => left.length > skipped.length || maybeDeleted(db, version);
	if (beside.length > 0 && rows.some((row) => isOlder(row, version)) && unsure())
		return skipped.map(({ id }) => id);
	return [...skipped, ...beside].map(({ id }) => id);
}

/** The rows without text that the version isn't newer than. */
const blankRowsNotOlder = (db: Database, version: ArrivingVersion): CopyRow[] =>
	copyRows(db, version.key, { inactive: true }).filter(
		(row) => row.blank === 1 && compareVersions(version.clock, clockOf(row)) <= 0,
	);

/** Whether a deletion of this version, or of a newer one, is recorded. */
export function deletionRecorded(
	db: Database,
	version: ArrivingVersion,
	blank = blankRowsNotOlder(db, version),
): boolean {
	const { key, scopeId, origin, clock } = version;
	const writer = clock[2];
	const recorded = { key, origin, clock, writer, alsoDeletedBy: [writer] };
	if (scopeId && deletedBeforeVersion(db, { ...recorded, scopeId })) return true;
	return blank.some((row) => whyInactive(db, key, row) === "deleted");
}

/**
 * Whether a row without text may keep a deletion of the version. Some senders don't say if it was a
 * deletion or a move. A row in another Space with exactly this version isn't one, because a deletion
 * has a version of its own.
 */
function maybeDeleted(
	db: Database,
	version: ArrivingVersion,
	blank = blankRowsNotOlder(db, version),
): boolean {
	return blank.some((row) => {
		if (whyInactive(db, version.key, row) !== "inactive") return false;
		return row.scope_id === version.scopeId || compareVersions(version.clock, clockOf(row)) < 0;
	});
}

/** Whether the version would replace a copy that isn't in `kept`, but may have been deleted. */
export function maybeDeletedBesideOlder(
	db: Database,
	version: ArrivingVersion,
	kept: readonly number[],
): boolean {
	if (!maybeDeleted(db, version)) return false;
	return copyRows(db, version.key).some((row) => !kept.includes(row.id) && isOlder(row, version));
}

/**
 * Whether something decided here already goes against the version: a deletion that was recorded, or,
 * when no copy is there for it, what the user did to the copy that is kept from it.
 */
export function decidedAgainst(
	db: Database,
	version: ArrivingVersion,
	{ hasCopy }: { hasCopy: boolean },
): boolean {
	const blank = blankRowsNotOlder(db, version);
	if (deletionRecorded(db, version, blank) || maybeDeleted(db, version, blank)) return true;
	return !hasCopy && olderThanPrivateOrMovedCopy(db, version);
}

/**
 * The newest of several older copies in the version's Space, which it replaces together. One that the
 * person uses comes before one that was set aside, and a live one before a deleted one. Null when a
 * copy is in another Space, isn't older, or has a placement: then it isn't clear which one is meant.
 */
export function newestOfOlderCopies(
	db: Database,
	{ key, scopeId, clock }: ArrivingVersion,
	copies: ReadonlySet<number>,
	setAside: readonly number[],
): number | null {
	const rows = copyRows(db, key).filter(({ id }) => copies.has(id));
	const replaceable = rows.every(
		(row) =>
			row.scope_id === scopeId &&
			compareVersions(clock, clockOf(row)) > 0 &&
			storedPlacementId(db, row.id) === null,
	);
	if (!replaceable) return null;
	// A change that doesn't say whether it is deleted leaves that as it is stored.
	const used = rows.filter(({ id }) => !setAside.includes(id));
	const usable = used.length > 0 ? used : rows;
	const live = usable.filter((row) => row.active !== 0);
	const [newest] = (live.length > 0 ? live : usable).sort((left, right) =>
		compareVersions(clockOf(right), clockOf(left)),
	);
	return newest?.id ?? null;
}
