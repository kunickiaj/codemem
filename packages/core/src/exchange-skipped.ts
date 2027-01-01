import { createHash } from "node:crypto";
import { setAsideAmong } from "./copies-set-aside.js";
import type { Database } from "./db.js";
import type { ExchangeReading } from "./exchange-positions.js";
import { allAreCreator } from "./memory-placement.js";
import {
	copiesSenderMayNotWrite,
	deletionLeavesCopies,
	type InboundScopeValidationOptions,
} from "./sync-replication.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";
import {
	ABOUT_COPIES,
	MOVE_OLD_SIDE,
	memoryToken,
	type UnappliedReason,
	unprovenVersionToken,
	versionToken,
} from "./unapplied-changes.js";

/*
 * Changes that a peer's log is past because of the copies that this device stores. Each is listed
 * with the state that the copies had then. Once nothing about them blocks the change any more, the
 * Space is read from that peer again from the start, which brings the change back. An entry gives
 * no permission: what arrives then goes through every check again.
 */

/** The peer's stream, and who may write, as for a change that arrives from it now. */
export interface SkippedFrom {
	reading: Pick<ExchangeReading, "peerDeviceId" | "pairingInstanceId" | "stream">;
	sender: InboundScopeValidationOptions;
}

interface CopiesNow {
	blocked: boolean;
	state: string;
}

const spaceOf = ({ reading }: SkippedFrom) => reading.stream.slice("space:".length);

const stateOf = (copies: readonly unknown[][]) =>
	createHash("sha256").update(JSON.stringify(copies)).digest("hex");

/** Without a stored copy, nothing blocks. */
const NO_COPIES: CopiesNow = { blocked: false, state: stateOf([]) };

/**
 * Whether the stored copies of the memory still block a change that was left out for this reason.
 * For a copy in a Space that isn't shared, the apply itself is asked. For the others, more than one
 * copy blocks. One that was set aside doesn't count for a change by the memory's author, and a
 * forgotten one does, as when a change is applied.
 */
function copiesNow(
	db: Database,
	from: SkippedFrom,
	{ key, reason }: { key: string; reason: UnappliedReason },
): CopiesNow {
	const copies = db
		.prepare("SELECT id, scope_id AS space FROM memory_items WHERE import_key = ? ORDER BY id")
		.all(key) as Array<{ id: number; space: string | null }>;
	const ids = copies.map(({ id }) => id);
	const setAside = setAsideAmong(db, ids);
	const byAuthor = allAreCreator(db, key, [from.reading.peerDeviceId]);
	const unshared = reason === "copy_in_unshared_space";
	const refused = unshared
		? copiesSenderMayNotWrite(db, { key, scopeId: spaceOf(from) }, from.sender)
		: new Set<number>();
	const counts = (id: number) =>
		unshared ? (refused?.has(id) ?? true) : !(byAuthor && setAside.has(id));
	const state = stateOf(copies.map(({ id, space }) => [id, space, setAside.has(id), counts(id)]));
	// Without the pairing that the change came under, nothing can be said.
	if (refused === null) return { blocked: true, state };
	return { blocked: ids.filter(counts).length > (unshared ? 0 : 1), state };
}

/** What is stored with a change when it is left out. */
export const copiesStateWhenSkipped =
	(db: Database, from: SkippedFrom) =>
	(change: { key: string; reason: UnappliedReason }): string | null =>
		ABOUT_COPIES.includes(change.reason) ? copiesNow(db, from, change).state : null;

interface Entry {
	id: number;
	keyToken: string;
	reason: UnappliedReason;
	kind: string;
	versionToken: string | null;
	copyIds: string;
	state: string | null;
}

/** The listed changes of this peer, pairing and Space that are about copies, also those marked as seen. */
const entriesOf = (db: Database, from: SkippedFrom): Entry[] =>
	db
		.prepare(`SELECT id, key_token AS keyToken, reason, kind, version_token AS versionToken, copy_ids AS copyIds,
				copies_state AS state
			FROM unapplied_changes WHERE peer_device_id = ? AND pairing_instance = ? AND stream = ?
				AND key_token IS NOT NULL AND reason IN (SELECT value FROM json_each(?)) ORDER BY id`)
		.all(
			from.reading.peerDeviceId,
			from.reading.pairingInstanceId,
			spaceOf(from),
			JSON.stringify(ABOUT_COPIES),
		) as Entry[];

/** The list keeps only a hash of the memory's ID. Any listed copy that is still stored gives it. */
function entryNow(db: Database, from: SkippedFrom, { keyToken, reason, copyIds }: Entry) {
	const keys = db
		.prepare(`SELECT DISTINCT import_key FROM memory_items
			WHERE id IN (SELECT value FROM json_each(?)) AND import_key IS NOT NULL`)
		.pluck()
		.all(copyIds) as string[];
	const key = keys.find((stored) => memoryToken(stored) === keyToken);
	return key === undefined ? NO_COPIES : copiesNow(db, from, { key, reason });
}

/**
 * Whether a change was left out that nothing blocks any more. The same copies never ask twice: a
 * change that is left out again is listed with the state that they have then.
 */
export const skippedChangeIsFree = (db: Database, from: SkippedFrom): boolean =>
	entriesOf(db, from).some((entry) => {
		const { blocked, state } = entryNow(db, from, entry);
		return !blocked && state !== entry.state;
	});

const saveState = (db: Database, id: number, state: string) =>
	db.prepare("UPDATE unapplied_changes SET copies_state = ? WHERE id = ?").run(state, id);

/** Call in the transaction that saves the start, so that these changes don't ask for another one. */
export function noteReadAgain(db: Database, from: SkippedFrom): void {
	if (!db.inTransaction) throw new Error("exchange_position_transaction_required");
	for (const entry of entriesOf(db, from)) {
		const { blocked, state } = entryNow(db, from, entry);
		if (!blocked) saveState(db, entry.id, state);
	}
}

/** A row that says it deletes its memory, or only that the memory isn't in use at the peer. */
interface DeletionRow {
	item: SyncMemorySnapshotItem;
	says: "deleted" | "inactive";
	/** The row as a change. */
	change: ReplicationOp;
	localDeviceId: string;
}

/** Whether the listed change is this very version. The list says whether it was a proven deletion. */
const isProven = ({ item }: DeletionRow, entry: Entry): boolean =>
	entry.versionToken === versionToken(item);
const isThisVersion = (row: DeletionRow, entry: Entry): boolean =>
	isProven(row, entry) || entry.versionToken === unprovenVersionToken(row.item);

/**
 * Whether the copies would stay if the deletion arrived as a change. The copies can have changed
 * since it was listed, and one that the peer's log no longer has isn't left out and listed again, so
 * the reason in the list doesn't tell.
 */
function leavesCopies(
	db: Database,
	{ reading, sender }: SkippedFrom,
	{ change, localDeviceId }: DeletionRow,
	isDeletion: boolean,
): boolean {
	// This prefix marks a change that doesn't show what hid the memory.
	const op = isDeletion ? change : { ...change, op_id: `backfill:${change.op_id}` };
	const source = { inboundScopeValidation: sender, admittedPairing: reading.pairingInstanceId };
	return deletionLeavesCopies(db, op, source, localDeviceId);
}

/**
 * Whether to pass a row that deletes a memory, because its deletion is listed while its copies are
 * still unclear. As a row, it would remove copies that the same deletion leaves as a change. Once the
 * peer's log is pruned, its row may no longer say that it is a deletion. Then it has to be the very
 * version that is listed. What was listed as the old side of a move is no deletion. Only for a
 * start over that this module asked for. The entry keeps the state that the copies have now.
 */
export function passesListedDeletion(db: Database, from: SkippedFrom, row: DeletionRow): boolean {
	const { says } = row;
	const key = row.item.entity_id;
	const keyToken = memoryToken(key);
	const listed = entriesOf(db, from)
		.filter((entry) => entry.kind === "deletion" && entry.keyToken === keyToken)
		.filter((entry) => entry.versionToken !== MOVE_OLD_SIDE)
		.filter((entry) => says === "deleted" || isThisVersion(row, entry));
	const isDeletion = says === "deleted" || listed.some((entry) => isProven(row, entry));
	if (listed.length === 0 || !leavesCopies(db, from, row, isDeletion)) return false;
	for (const { id, reason } of listed)
		saveState(db, id, copiesNow(db, from, { key, reason }).state);
	return true;
}
