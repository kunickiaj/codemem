/*
 * Records the changes from a paired device that this device did not apply because it could not
 * tell which stored copy they were for.
 *
 * This is a diagnostic. It changes nothing about sync, so none of these functions throws. A
 * decision site only notes a change in memory. The rows are written in their own transaction
 * after the outermost sync transaction has ended. A crash before that loses them, and so does
 * another writer holding the database at that moment.
 */

import { createHash } from "node:crypto";
import { type Database, withoutBusyWait } from "./db.js";
import { loggedOpId } from "./logged-op-id.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import { receivedEvidence } from "./received-memory-evidence.js";

export type UnappliedPath = "pull" | "push" | "snapshot" | "paired" | "paired_snapshot";
export type UnappliedReason =
	| "two_copies"
	/** The same for a memory whose Project moved. Its next version there can still arrive. */
	| "several_copies"
	/** Several copies could be meant, and picking one doesn't settle it (unapplied-outcome.ts). */
	| "copies_not_settled"
	/** A move between two other Spaces than that of the stored copy. */
	| "unclear_move"
	| "unclear_placement"
	/** Nothing showed that the device that wrote the memory sent the change. */
	| "author_not_checked"
	/** The change's own fields couldn't be read. */
	| "unreadable"
	/** It would change a copy in a Space that this device doesn't share with the sender. */
	| "copy_in_unshared_space"
	/** Applying it failed again and again. */
	| "failed_repeatedly"
	/** It came without its title or text, for a memory whose Project moved to another Space. */
	| "without_text";
type UnappliedKind = "content" | "deletion" | "move_old" | "move_new" | "batch" | "snapshot";

/** Who sent the change and how it arrived, from the local pairing and request. */
export interface UnappliedSource {
	peerDeviceId: string | null;
	/** The Space the request was for, or empty when it named none. */
	stream: string;
	path: UnappliedPath;
	/** The pairing the request started under. Without it, the current one is read. */
	admittedPairing?: string | null;
}

/** The parts of a replication op or snapshot item that identify a change. */
export interface UnappliedItem {
	op_id?: string;
	entity_id: string;
	op_type: string;
	clock_rev: number;
	clock_updated_at: string;
	clock_device_id: string;
	payload_json?: string | null;
}

interface Observation {
	peer: string;
	instance: string;
	stream: string;
	path: UnappliedPath;
	change: string;
	/** What 0.53.0 stored for the same change instead. */
	earlierChange?: string;
	key: string | null;
	writer: string | null;
	kind: UnappliedKind;
	reason: UnappliedReason;
	version: number | null;
	changedAt: string | null;
	copyIds: number[];
	/** Which version it is, as `versionToken` names it. */
	versionToken?: string | null;
	/** The state of the copies, for a change that the exchange may ask for again. */
	copiesState?: string | null;
}

interface Frame {
	/** Dropped when the work that noted them throws, because sync tries that work again. */
	pending: Observation[];
	/** Refusals that are final even when the caller then throws to report them. */
	refused: Observation[];
	/**
	 * Peers with more changes than one pass keeps, with the pairing they were noted under.
	 * Dropped or kept like the list they overflow.
	 */
	overflowed: { pending: Map<string, string>; refused: Map<string, string> };
	/** A change that can't be noted throws, instead of being warned about. */
	strict?: boolean;
	copiesState?: CopiesState;
}

type CopiesState = (change: { key: string; reason: UnappliedReason }) => string | null;

const MAX_PER_PASS = 1_000;
const MAX_ROWS_PER_PEER = 1_000;
const MAX_ROWS = 10_000;
const MAX_PEER_MARKS = 10_000;
const MAX_COPIES = 20;
const STORE_MARK = "";

const frames = new WeakMap<Database, Frame>();

/**
 * Runs sync work and then stores what it noted. Calls nest: only the outermost one writes, so a
 * caller that wraps an apply in its own transaction wraps that transaction in this too.
 */
export function recordingUnapplied<T>(db: Database, work: () => T): T {
	const outer = frames.get(db);
	const frame = outer ?? emptyFrame();
	const pending = [...frame.pending];
	const overflowed = new Map(frame.overflowed.pending);
	frames.set(db, frame);
	try {
		return work();
	} catch (error) {
		frame.pending = pending;
		frame.overflowed.pending = overflowed;
		throw error;
	} finally {
		if (!outer) {
			frames.delete(db);
			store(db, frame);
		}
	}
}

/**
 * For a caller that moves a read position past what it lists. Runs `work` and stores what it noted
 * in the caller's transaction, so the position is never saved without the list. It throws when a
 * change can't be noted or stored. A full list is no such failure: the peer is then marked as having
 * more that isn't listed. A change noted for a reason that `isWaiting` names isn't listed, because
 * the caller keeps it as one that waits. What `copiesState` gives is stored with each change.
 */
export function recordingUnappliedWithin<T>(
	db: Database,
	work: () => T,
	{
		isWaiting,
		copiesState,
	}: { isWaiting: (reason: UnappliedReason) => boolean; copiesState?: CopiesState },
): T {
	if (!db.inTransaction) throw new Error("unapplied_transaction_required");
	const outer = frames.get(db);
	const frame: Frame = { ...emptyFrame(), strict: true, copiesState };
	frames.set(db, frame);
	try {
		const result = work();
		const pending = frame.pending.filter(({ reason }) => !isWaiting(reason));
		storeFrame(db, { ...frame, pending });
		return result;
	} finally {
		if (outer) frames.set(db, outer);
		else frames.delete(db);
	}
}

const emptyFrame = (): Frame => ({
	pending: [],
	refused: [],
	overflowed: { pending: new Map(), refused: new Map() },
});

/** Notes an incremental op that was skipped because its target is unclear. */
export function noteUnappliedOp(
	db: Database,
	source: UnappliedSource,
	op: UnappliedItem & { op_id: string; device_id: string },
	reason: UnappliedReason,
): void {
	note(db, source, "pending", () => {
		// A replay of a change that was applied before lost nothing.
		if (loggedOpId(db, op).logged) return null;
		const fields = itemFields(db, op, reason);
		const change = listedChangeToken(op.op_id);
		if (reason !== "author_not_checked") return { ...fields, change };
		return { ...fields, change: refusedVersion(op), earlierChange: change };
	});
}

/** Notes a snapshot item that was refused, or whose move was skipped as unclear. */
export function noteUnappliedSnapshotItem(
	db: Database,
	source: UnappliedSource,
	item: UnappliedItem,
	reason: UnappliedReason,
): void {
	note(db, source, "pending", () => snapshotItemFields(db, item, reason));
}

function snapshotItemFields(
	db: Database,
	item: UnappliedItem,
	reason: UnappliedReason,
): ObservedFields {
	return {
		...itemFields(db, item, reason),
		change:
			reason === "author_not_checked"
				? refusedVersion(item)
				: token("change", JSON.stringify(changeParts(item))),
	};
}

/**
 * The open entries that say another copy is left over from this peer's deletion of the memory: held
 * back, or applied here and not there. `current` is false for an entry of an earlier pairing, which
 * no longer makes the Space be read again.
 */
export function listedDeletions(
	db: Database,
	{ peerDeviceId, stream }: Pick<UnappliedSource, "peerDeviceId" | "stream">,
	entityId: string,
): Array<{ reason: UnappliedReason; current: boolean }> {
	if (!peerDeviceId) return [];
	const rows = db
		.prepare(`SELECT reason, pairing_instance = ? AS current FROM unapplied_changes
			WHERE peer_device_id = ? AND stream = ? AND key_token = ? AND kind = 'deletion'
				AND reason IN ('copy_in_unshared_space', 'copies_not_settled') AND dismissed_at IS NULL`)
		.all(
			currentPairing(db, peerDeviceId) ?? "",
			peerDeviceId,
			stream,
			memoryToken(entityId),
		) as Array<{ reason: UnappliedReason; current: number }>;
	return rows.map(({ reason, current }) => ({ reason, current: current === 1 }));
}

/**
 * What happens to items that a full list has no room for. Either the caller refuses them all, or it
 * goes on and the peer is marked as having more that isn't listed, in the same transaction.
 */
export type WhenListIsFull = "refuse" | "mark";

/**
 * Lists snapshot items in the caller's transaction, before it moves the read position past them.
 * False when one of them can't be listed. Then none is, and the position must stay.
 */
export function listUnappliedSnapshotItems(
	db: Database,
	{ peerDeviceId, stream, path }: UnappliedSource,
	items: readonly UnappliedItem[],
	reason: UnappliedReason,
	whenFull: WhenListIsFull = "refuse",
): boolean {
	if (!peerDeviceId || !db.inTransaction) return false;
	const instance = currentPairing(db, peerDeviceId) ?? "";
	const now = new Date().toISOString();
	const list = db.transaction(() => {
		for (const item of items) {
			const fields = snapshotItemFields(db, item, reason);
			const row = { ...fields, peer: peerDeviceId, instance, stream, path };
			if (!storeRow(db, row, now) && whenFull === "refuse") throw new ListFull();
		}
	});
	try {
		list();
		return true;
	} catch (error) {
		if (!(error instanceof ListFull)) warn(error);
		return false;
	}
}

class ListFull extends Error {}

/** The kinds of change that a live copy in the same Space settles. A move out or a deletion isn't. */
const ARRIVES: readonly UnappliedKind[] = ["move_new", "content"];
const ENDS_ON_ARRIVAL: readonly UnappliedReason[] = [
	"two_copies",
	"several_copies",
	"copies_not_settled",
	"unclear_move",
	"unclear_placement",
	"author_not_checked",
	"unreadable",
	"without_text",
	"failed_repeatedly",
	// It arrives after the other copy is gone and the Space is read again.
	"copy_in_unshared_space",
];

/**
 * Ends the entry of a change that was refused, had no text or whose copy was unclear, once a change
 * from the same peer has made the memory live in that Space, at that version or a later revision.
 * `scopeId` is the Space the change was written to. Call it last in the transaction that applied the
 * change, so the entry is back when that transaction fails. An entry from a request that named no
 * Space stays, and so does one marked as seen.
 *
 * Entries that other peers left when they passed on this version, or an earlier one by the same
 * writer, end too. An earlier one ends only when the stored copy is that writer's. The list keeps no
 * text, so that includes a peer that sent other text as such a version. That text stays refused.
 */
export function endArrivedMove(db: Database, arrival: Arrival, item: UnappliedItem): void {
	endSettled(db, arrival, item, "=");
}

/**
 * The same for a change that was allowed but skipped, because the memory is live in that Space at
 * that version or a later one already, and for an allowed deletion, once no live copy is left
 * there. A change that is refused or listed again must not get here.
 */
export function endAlreadyHere(db: Database, arrival: Arrival, item: UnappliedItem): void {
	endSettled(db, arrival, item, ">=");
}

/** What was refused stays listed after a deletion, because it was never about a stored copy. */
const REFUSED: readonly UnappliedReason[] = ["author_not_checked", "unreadable"];

/**
 * Ends the entries of versions that this device couldn't place, once a deletion by the memory's
 * author has been applied and no live copy is left in that Space. Nothing is missing there any
 * more. Only for entries of the device that sent the deletion, and for versions that aren't newer.
 * An ID that names no author counts when the same device wrote the version and the deletion. Call it
 * last in the transaction that applied the deletion.
 */
export function endDeleted(db: Database, arrival: Arrival, deletion: UnappliedItem): void {
	const { peerDeviceId, scopeId } = arrival;
	const { entity_id: key, clock_device_id: author } = deletion;
	if (!scopeId || peerDeviceId !== author) return;
	try {
		if ((verifiedMemoryCreator(db, key) ?? author) !== author) return;
		if (hasLiveCopy(db, scopeId, deletion)) return;
		endEntries(
			db,
			key,
			(noted) =>
				noted.peer === peerDeviceId &&
				noted.stream === scopeId &&
				noted.kind !== "move_old" &&
				noted.writer === token("writer", author) &&
				!REFUSED.includes(noted.reason) &&
				sameOrOlder(noted, deletion),
		);
	} catch (error) {
		warn(error);
	}
}

interface Arrival {
	peerDeviceId: string | null;
	scopeId: string | null;
}

function endSettled(
	db: Database,
	{ peerDeviceId, scopeId }: Arrival,
	item: UnappliedItem,
	stored: "=" | ">=",
): void {
	if (!peerDeviceId || !scopeId) return;
	try {
		const deletion = item.op_type === "delete";
		if (deletion ? hasLiveCopy(db, scopeId, item) : !isLive(db, scopeId, item, stored)) return;
		endEntries(db, item.entity_id, (noted) => {
			if (noted.stream !== scopeId || !ENDS_ON_ARRIVAL.includes(noted.reason)) return false;
			if (deletion) return noted.kind === "deletion" && sameVersion(noted, item);
			if (!ARRIVES.includes(noted.kind)) return false;
			if (noted.peer === peerDeviceId) return sameOrOlder(noted, item);
			if (noted.reason !== "author_not_checked") return false;
			return sameVersion(noted, item) || (isEarlier(noted, item) && holdsWritersCopy(db, item));
		});
	} catch (error) {
		warn(error);
	}
}

/** Ends the open entries of a memory that are settled, stored or only noted so far. */
function endEntries(db: Database, entityId: string, settled: (noted: Listed) => boolean): void {
	const key = token("key", entityId);
	const listed = db
		.prepare(`SELECT id, peer_device_id AS peer, stream, kind, reason, version,
			changed_at AS changedAt, writer_token AS writer
			FROM unapplied_changes WHERE key_token = ? AND dismissed_at IS NULL`)
		.all(key) as Array<Listed & { id: number }>;
	const end = db.prepare("DELETE FROM unapplied_changes WHERE id = ?");
	for (const entry of listed) if (settled(entry)) end.run(entry.id);
	const frame = frames.get(db);
	if (frame) frame.pending = frame.pending.filter((noted) => noted.key !== key || !settled(noted));
}

/**
 * Where the changes came from that are listed because a person has to pick a copy of this memory,
 * from devices that are still paired as they were. Entries marked as seen count too.
 */
export function listedForCopyChoice(
	db: Database,
	entityId: string,
): Array<{ peerDeviceId: string; stream: string }> {
	return db
		.prepare(`SELECT DISTINCT peer_device_id AS peerDeviceId, stream FROM unapplied_changes
			JOIN sync_peers USING (peer_device_id)
			WHERE key_token = ? AND reason IN ('two_copies', 'several_copies')
				AND pairing_instance = COALESCE(pairing_instance_id, '')
			ORDER BY peer_device_id, stream`)
		.all(token("key", entityId)) as Array<{ peerDeviceId: string; stream: string }>;
}

type Listed = Pick<
	Observation,
	"peer" | "stream" | "kind" | "reason" | "version" | "changedAt" | "writer"
>;

function isLive(db: Database, scopeId: string, item: UnappliedItem, stored: "=" | ">="): boolean {
	const live = db.prepare(`SELECT 1 FROM memory_items WHERE import_key = ? AND scope_id = ?
		AND (rev, updated_at) ${stored} (?, ?) AND active = 1 AND deleted_at IS NULL`);
	return live.get(item.entity_id, scopeId, item.clock_rev, item.clock_updated_at) !== undefined;
}

const hasLiveCopy = (db: Database, scopeId: string, { entity_id }: UnappliedItem): boolean =>
	db
		.prepare(`SELECT 1 FROM memory_items WHERE import_key = ? AND scope_id = ? AND active = 1
			AND deleted_at IS NULL`)
		.get(entity_id, scopeId) !== undefined;

/** Whether the noted change is this very version, or has an older revision. */
function sameOrOlder(noted: Listed, item: UnappliedItem): boolean {
	if (noted.version === null) return false;
	return noted.version < item.clock_rev || sameVersion(noted, item);
}

/** Whether the noted change is an earlier revision by the same writer, with a time that can be read. */
function isEarlier({ version, changedAt, writer }: Listed, item: UnappliedItem): boolean {
	if (version === null || changedAt === null) return false;
	return version < item.clock_rev && writer === token("writer", item.clock_device_id);
}

/** Whether the one copy stored here has evidence and is by the writer of this change. */
function holdsWritersCopy(db: Database, item: UnappliedItem): boolean {
	const [held, second] = db
		.prepare(`SELECT id, COALESCE(NULLIF(TRIM(CASE WHEN json_valid(metadata_json)
				THEN json_extract(metadata_json, '$.clock_device_id') END), ''), origin_device_id) AS writer
			FROM memory_items WHERE import_key = ? LIMIT 2`)
		.all(item.entity_id) as Array<{ id: number; writer: string | null }>;
	if (!held || second || held.writer !== item.clock_device_id) return false;
	return receivedEvidence(db, held.id) !== null;
}

function sameVersion({ version, changedAt, writer }: Listed, item: UnappliedItem): boolean {
	return (
		version === item.clock_rev &&
		changedAt !== null &&
		changedAt === fixedTime(item.clock_updated_at) &&
		writer === token("writer", item.clock_device_id)
	);
}

/** Notes a snapshot that was refused as a whole. Each page of one snapshot is the same unit. */
export function noteRefusedSnapshot(
	db: Database,
	source: UnappliedSource,
	snapshot: { generation: number; snapshot_id: string },
	unclearKey: string,
): void {
	note(db, source, "refused", () =>
		unitFields(db, "snapshot", "unclear_placement", {
			unit: [source.stream, snapshot.generation, snapshot.snapshot_id],
			keys: [unclearKey],
		}),
	);
}

/** Notes a batch that was refused as a whole, identified by the changes that had two targets. */
export function noteRefusedBatch(
	db: Database,
	source: UnappliedSource,
	ambiguous: readonly UnappliedItem[],
	snapshotId: string | null,
): void {
	if (ambiguous.length === 0) return;
	const changes = () => ambiguous.map((item) => JSON.stringify(changeParts(item))).sort();
	note(db, source, "refused", () =>
		unitFields(db, "batch", "two_copies", {
			unit: [source.path, snapshotId, ...changes()],
			keys: ambiguous.map((item) => item.entity_id),
		}),
	);
}

type ObservedFields = Omit<Observation, "peer" | "instance" | "stream" | "path">;

function note(
	db: Database,
	{ peerDeviceId, stream, path, admittedPairing }: UnappliedSource,
	list: "pending" | "refused",
	read: () => ObservedFields | null,
): void {
	const frame = frames.get(db);
	if (!frame || !peerDeviceId) return;
	const pairing = () =>
		(admittedPairing === undefined ? currentPairing(db, peerDeviceId) : admittedPairing) ?? "";
	try {
		if (frame[list].length >= MAX_PER_PASS) {
			const overflowed = frame.overflowed[list];
			if (!overflowed.has(peerDeviceId)) overflowed.set(peerDeviceId, pairing());
			return;
		}
		const fields = read();
		if (!fields) return;
		frame[list].push({
			...fields,
			peer: peerDeviceId,
			instance: pairing(),
			stream,
			path,
		});
	} catch (error) {
		if (frame.strict) throw error;
		warn(error);
	}
}

function currentPairing(db: Database, peerDeviceId: string): string | null {
	const id = db
		.prepare("SELECT pairing_instance_id FROM sync_peers WHERE peer_device_id = ?")
		.pluck()
		.get(peerDeviceId);
	return typeof id === "string" ? id : null;
}

function itemFields(
	db: Database,
	item: UnappliedItem,
	reason: UnappliedReason,
): Omit<ObservedFields, "change"> {
	return {
		reason,
		copiesState: frames.get(db)?.copiesState?.({ key: item.entity_id, reason }),
		key: memoryToken(item.entity_id),
		writer: token("writer", item.clock_device_id),
		versionToken: listedVersion(item),
		kind: itemKind(item),
		version: Number.isSafeInteger(item.clock_rev) && item.clock_rev >= 0 ? item.clock_rev : null,
		changedAt: fixedTime(item.clock_updated_at),
		copyIds: copyIds(db, [item.entity_id]),
	};
}

function unitFields(
	db: Database,
	kind: "batch" | "snapshot",
	reason: UnappliedReason,
	{ unit, keys }: { unit: readonly unknown[]; keys: readonly string[] },
): ObservedFields {
	return {
		change: token(kind, JSON.stringify(unit)),
		key: null,
		writer: null,
		kind,
		reason,
		version: null,
		changedAt: null,
		copyIds: copyIds(db, keys),
	};
}

const changeParts = (item: UnappliedItem) => [
	item.entity_id,
	item.op_type,
	item.clock_rev,
	item.clock_updated_at,
	item.clock_device_id,
];

/** Identifies a refused version of a memory, the same for a change, a move in and a snapshot item. */
function refusedVersion(item: UnappliedItem): string {
	const kind = itemKind(item);
	let { op_type } = item;
	if (ARRIVES.includes(kind)) op_type = "upsert";
	if (kind === "deletion") op_type = "delete";
	return token("change", JSON.stringify(changeParts({ ...item, op_type })));
}

function itemKind({ op_type, payload_json }: UnappliedItem): UnappliedKind {
	if (op_type === "delete") return "deletion";
	const payload = storedPayload(payload_json);
	if (op_type === "reassign_scope") return payload.side === "old" ? "move_old" : "move_new";
	return payload.deleted_at == null ? "content" : "deletion";
}

function storedPayload(text: string | null | undefined): {
	side?: unknown;
	deleted_at?: unknown;
	inactive_kind?: unknown;
} {
	try {
		const parsed: unknown = JSON.parse(text ?? "null");
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

/** How the list names the device that wrote a version. */
export const writerToken = (deviceId: string): string => token("writer", deviceId);

/** How a listed change is found by its ID, except one whose author wasn't checked. */
export const listedChangeToken = (opId: string): string => token("change", opId);

/** How the list names a memory. */
export const memoryToken = (key: string): string => token("key", key);

/**
 * How the list names a version, by the text that it was written with. Two spellings of one time are
 * different versions, as they are when versions are compared.
 */
export const versionToken = (item: UnappliedItem): string =>
	token("version", JSON.stringify([item.clock_rev, item.clock_updated_at, item.clock_device_id]));

/** The same for a removal that doesn't show that its memory was deleted. */
export const unprovenVersionToken = (item: UnappliedItem): string =>
	token("unproven version", versionToken(item));

/** Deletes that a move sent, or that repeat a hidden row without showing what hid it. */
export const NOT_A_DELETION = /^(~scope-reassign:|(rescoped:)?backfill:)/;

/** Listed in place of the version when what was left out only says that the memory moved away. */
export const MOVE_OLD_SIDE = "move_old_side";

/**
 * Whether a removal is the old side of a move. A change shows it by its ID, as early releases wrote
 * it, and what its payload says doesn't count. A row has no ID and says it itself.
 */
export const isMoveOldSide = ({ op_type, op_id, payload_json }: UnappliedItem): boolean =>
	op_type === "delete" &&
	(op_id === undefined
		? storedPayload(payload_json).inactive_kind === "retracted"
		: op_id.startsWith("~scope-reassign:"));

function listedVersion(item: UnappliedItem): string {
	if (isMoveOldSide(item)) return MOVE_OLD_SIDE;
	const { op_type, op_id, payload_json } = item;
	const shows =
		op_id === undefined
			? storedPayload(payload_json).inactive_kind === "deleted"
			: !NOT_A_DELETION.test(op_id);
	return op_type !== "delete" || shows ? versionToken(item) : unprovenVersionToken(item);
}

/** A fixed-size stand-in for a value a peer chose, different for each kind of value. */
function token(field: string, value: string): string {
	return createHash("sha256").update(`codemem:unapplied:${field}\0${value}`).digest("hex");
}

/** The time in the one 24-character form, or null when it can't be written that way. */
export function fixedTime(value: string): string | null {
	const time = Date.parse(value);
	if (!Number.isFinite(time)) return null;
	const text = new Date(time).toISOString();
	return text.length === 24 ? text : null;
}

/**
 * Stored copies of these memories: one in every Space that holds any, so a reader can tell
 * whether one of those Spaces is hidden, and otherwise the oldest up to the limit. Memory
 * numbers are never used twice, so a number keeps naming the same stored copy.
 */
function copyIds(db: Database, keys: readonly string[]): number[] {
	const copies = db
		.prepare(`SELECT id, ROW_NUMBER() OVER (PARTITION BY scope_id ORDER BY id) AS nth
			FROM memory_items WHERE import_key IN (SELECT value FROM json_each(?))
			ORDER BY nth > 1, id`)
		.all(JSON.stringify(keys)) as Array<{ id: number; nth: number }>;
	const spaces = copies.filter((copy) => copy.nth === 1).length;
	return copies
		.slice(0, Math.max(MAX_COPIES, spaces))
		.map((copy) => copy.id)
		.sort((one, other) => one - other);
}

function storeFrame(db: Database, { pending, refused, overflowed }: Frame): void {
	const now = new Date().toISOString();
	// A full list doesn't hold a read position back, so the result of `storeRow` isn't used. It marks
	// the peer as having more that isn't listed, in the caller's transaction, so a person sees that
	// something is missing. Holding the position would let a full list stop all later content from one
	// peer, or from every peer, until someone cleared it. A change that no choice can settle must not
	// hold up what comes after it.
	for (const observation of [...refused, ...pending]) storeRow(db, observation, now);
	const unlisted = new Map([...overflowed.refused, ...overflowed.pending]);
	for (const [peer, instance] of unlisted) markPeer(db, { peer, instance }, now);
}

function store(db: Database, frame: Frame): void {
	const { pending, refused, overflowed } = frame;
	const noted = pending.length + refused.length;
	if (noted + overflowed.pending.size + overflowed.refused.size === 0) return;
	// An outer transaction that did not wrap itself could still roll back what was noted.
	if (db.inTransaction) {
		warn({ code: "open_transaction" });
		return;
	}
	const write = db.transaction(() => storeFrame(db, frame));
	try {
		// Waiting for another writer would delay the sync reply or pass that is still to come.
		withoutBusyWait(db, () => write.immediate());
	} catch (error) {
		warn(error);
	}
}

/** The reasons that the copies stored here are to blame for. */
export const ABOUT_COPIES: readonly UnappliedReason[] = [
	"copy_in_unshared_space",
	"two_copies",
	"several_copies",
	"copies_not_settled",
	"unclear_move",
	"unclear_placement",
];

/**
 * Whether the list has room for one more entry of this device. Entries marked as seen don't count,
 * and in a full list one of them makes way where one can. Where none can, the list holds twice its
 * limits at most.
 */
function makeRoom(db: Database, peer: string): boolean {
	const open = (where: string, ...values: string[]) =>
		countEntries(db, `${where} AND dismissed_at IS NULL`, ...values);
	const ofPeer = "WHERE peer_device_id = ?";
	if (open(ofPeer, peer) >= MAX_ROWS_PER_PEER) return false;
	if (open("WHERE 1") >= MAX_ROWS) return false;
	return keepsWithin(db, MAX_ROWS_PER_PEER, ofPeer, peer) && keepsWithin(db, MAX_ROWS, "WHERE 1");
}

const countEntries = (db: Database, where: string, ...values: string[]) =>
	db
		.prepare(`SELECT COUNT(*) FROM unapplied_changes ${where}`)
		.pluck()
		.get(...values) as number;

/**
 * Removes a seen entry from a full list. One that says something about copies stays, because sync
 * reads it to decide what to read again and which deletion rows to pass. So does the last seen entry
 * of a device, pairing, stream and set of copy Spaces: nothing else ever ends it, so the device still
 * says that changes were never applied, to everyone who could read that before. Of the others, the
 * one offered longest ago goes.
 */
function keepsWithin(db: Database, limit: number, where: string, ...values: string[]): boolean {
	const stored = countEntries(db, where, ...values);
	if (stored < limit) return true;
	// A copy that is gone counts as a Space of its own, as NULL.
	const removed = db
		.prepare(`DELETE FROM unapplied_changes WHERE id = (
			WITH seen AS (
				SELECT id, reason, last_seen_at, peer_device_id, pairing_instance, stream,
					(SELECT json_group_array(space) FROM (
						SELECT DISTINCT CASE WHEN memory.id IS NOT NULL
							THEN COALESCE(memory.scope_id, '') END AS space
						FROM json_each(entry.copy_ids) AS copy
						LEFT JOIN memory_items AS memory ON memory.id = copy.value
						ORDER BY space)) AS spaces
				FROM unapplied_changes AS entry ${where} AND dismissed_at IS NOT NULL
			), grouped AS (
				SELECT id, reason, last_seen_at, COUNT(*) OVER (
					PARTITION BY peer_device_id, pairing_instance, stream, spaces) AS alike
				FROM seen
			)
			SELECT id FROM grouped
			WHERE alike > 1 AND reason NOT IN (SELECT value FROM json_each(?))
			ORDER BY last_seen_at, id LIMIT 1)`)
		.run(...values, JSON.stringify(ABOUT_COPIES));
	return removed.changes > 0 || stored < 2 * limit;
}

/**
 * False when the list has no room, which it then says. A change that is listed again gets what its
 * copies are to blame for now. Another reason doesn't take the place of that one, because the copies
 * can still be unclear. Today's sync gives no state of the copies.
 */
function storeRow(db: Database, seen: Observation, now: string): boolean {
	const identity = [seen.peer, seen.instance, seen.stream, seen.change];
	const copyIds = JSON.stringify(seen.copyIds);
	const known = db
		.prepare(`UPDATE unapplied_changes SET last_seen_at = ?, copy_ids = ?,
				reason = COALESCE(?, reason),
				copies_state = COALESCE(?, copies_state),
				version_token = COALESCE(?, version_token)
			WHERE peer_device_id = ? AND pairing_instance = ? AND stream = ?
				AND change_token IN (?, ?)`)
		.run(
			now,
			copyIds,
			ABOUT_COPIES.includes(seen.reason) ? seen.reason : null,
			seen.copiesState ?? null,
			seen.versionToken ?? null,
			...identity,
			seen.earlierChange ?? seen.change,
		);
	if (known.changes > 0 || joinsListedRefusal(db, seen, now)) return true;
	if (!makeRoom(db, seen.peer)) {
		markPeer(db, seen, now);
		return false;
	}
	db.prepare(`INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream,
			change_token, key_token, writer_token, kind, reason, path, version, changed_at, copy_ids,
			copies_state, version_token, first_seen_at, last_seen_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
		...identity,
		seen.key,
		seen.writer,
		seen.kind,
		seen.reason,
		seen.path,
		seen.version,
		seen.changedAt,
		copyIds,
		seen.copiesState ?? null,
		seen.versionToken ?? null,
		now,
		now,
	);
	return true;
}

/**
 * Lists a refused memory once for each device that offers it and each writer, however it arrives. A
 * later version takes the place of an open entry and gets an ID of its own. An entry marked as seen
 * stays as it is, so a later version is news. False when the change needs an entry of its own, as
 * one does that has the revision of a listed one and another time. The very same version never gets
 * here.
 */
function joinsListedRefusal(db: Database, seen: Observation, now: string): boolean {
	const { version, changedAt } = seen;
	if (seen.reason !== "author_not_checked" || version === null || changedAt === null) return false;
	const kinds = ARRIVES.includes(seen.kind) ? ARRIVES : [seen.kind];
	const listed = db
		.prepare(`SELECT id, version, dismissed_at AS dismissedAt
			FROM unapplied_changes WHERE peer_device_id = ? AND pairing_instance = ? AND stream = ?
				AND key_token = ? AND writer_token = ? AND reason = 'author_not_checked'
				AND kind IN (SELECT value FROM json_each(?))
				AND version IS NOT NULL AND changed_at IS NOT NULL
			ORDER BY version DESC, id`)
		.all(
			seen.peer,
			seen.instance,
			seen.stream,
			seen.key,
			seen.writer,
			JSON.stringify(kinds),
		) as Array<{ id: number; version: number; dismissedAt: string | null }>;
	const covering = listed[0];
	if (covering && covering.version > version) {
		db.prepare(`UPDATE unapplied_changes SET last_seen_at = ?
			WHERE id = ? AND dismissed_at IS NULL`).run(now, covering.id);
		return true;
	}
	if (listed.some((entry) => entry.version === version)) return false;
	const open = listed.find((entry) => entry.dismissedAt === null);
	if (!open) return false;
	db.prepare(`UPDATE unapplied_changes SET change_token = ?, version = ?, changed_at = ?, kind = ?, path = ?,
		copy_ids = ?, last_seen_at = ? WHERE id = ?`).run(
		seen.change,
		version,
		changedAt,
		seen.kind,
		seen.path,
		JSON.stringify(seen.copyIds),
		now,
		open.id,
	);
	return true;
}

/**
 * Says there are more changes than are listed. Written only when that is news. A mark names no
 * pairing, so none is written for a pairing that ended after the change was noted.
 */
function markPeer(
	db: Database,
	{ peer, instance }: { peer: string; instance: string },
	now: string,
): void {
	if ((currentPairing(db, peer) ?? "") !== instance) return;
	const mark = db
		.prepare("SELECT dismissed_at FROM unapplied_change_marks WHERE peer_device_id = ?")
		.get(peer);
	if (!mark) {
		const marks = db
			.prepare("SELECT COUNT(*) FROM unapplied_change_marks WHERE peer_device_id <> ''")
			.pluck()
			.get() as number;
		if (marks >= MAX_PEER_MARKS) {
			writeMark(db, STORE_MARK, now);
			return;
		}
	}
	writeMark(db, peer, now);
}

function writeMark(db: Database, peer: string, now: string): void {
	db.prepare(`INSERT INTO unapplied_change_marks (peer_device_id, since) VALUES (?, ?)
		ON CONFLICT (peer_device_id) DO UPDATE SET since = excluded.since, dismissed_at = NULL
		WHERE since IS NULL OR dismissed_at IS NOT NULL
			-- Set under a pairing that has ended, so this one is news.
			OR julianday(since) < (SELECT julianday(created_at) FROM sync_peers
				WHERE peer_device_id = excluded.peer_device_id)`).run(peer, now);
}

/** Only the SQLite code: a message can quote stored values. */
function warn(error: unknown): void {
	const code = (error as { code?: unknown } | null)?.code;
	console.warn(
		`[codemem] could not record a change that was not applied (${typeof code === "string" ? code : "error"})`,
	);
}
