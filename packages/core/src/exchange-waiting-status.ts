/*
 * The one view of the changes that wait in the exchange, for every output. Like the record of
 * changes that were not applied, it checks what this device may see each time it is read. Nothing
 * that applies, refuses or sends a change may import this.
 */

import { setAsideAmong } from "./copies-set-aside.js";
import type { Database } from "./db.js";
import { SHARED_COPY_SQL } from "./exchange-notices.js";
import { type ExchangeStream, spaceStream } from "./exchange-positions.js";
import { storedPlacementId } from "./memory-placement.js";
import { endedAccessCheck } from "./scope-visibility.js";
import { ACCESS_CLEANUP_OP_TYPE, copiesLeftAloneByAuthor } from "./sync-replication.js";
import {
	printable,
	readSpaceLabels,
	type UnappliedReadOptions,
} from "./unapplied-changes-status.js";

/** Why changes wait, as far as it matters to a person. "retry" is everything that can pass by itself. */
type Cause = "two_copies" | "retry";

/** Changes of one device in one Space that wait for the same cause. */
export interface WaitingChanges {
	cause: Cause;
	count: number;
	message: string;
	/** Titles of several changes, up to `maxTitles`. The message itself names a single one. */
	titles: string[];
}

export interface WaitingSpace {
	/** Null for removals of copies that are in more than one Space. */
	label: string | null;
	changes: WaitingChanges[];
	/** What else waits in the Space because of these changes. */
	note: string | null;
}

export interface WaitingDevice {
	peer_device_id: string;
	name: string;
	/** Shown where the device would otherwise read as synced. */
	label: string;
	/** Whether a person can end the wait of one of the changes by choosing a copy. */
	needs_choice: boolean;
	count: number;
	spaces: WaitingSpace[];
}

export interface WaitingReport {
	devices: WaitingDevice[];
	/** Changes that involve a Space this device can't see now. No device's entry reflects them. */
	hidden: number;
}

interface AccessOptions extends Pick<UnappliedReadOptions, "visibleScopeIds"> {
	/** This device. Without it, no access counts as ended, so fewer choices are offered. */
	deviceId?: string;
}

export interface WaitingReadOptions extends UnappliedReadOptions, AccessOptions {
	/** How many titles are listed for changes that wait for the same cause. */
	maxTitles?: number;
	/** Whether one of these copies can be chosen. Without it, every choice counts as possible. */
	canChoose?: (copyIds: readonly number[]) => boolean;
}

const DEFAULT_MAX_TITLES = 10;

/** Removals that are still needed and that a device doesn't have yet. */
export interface UndeliveredRemovals {
	peer_device_id: string;
	name: string;
	count: number;
}

/**
 * True while a `removal` is held back: the memory is shared in that Space again, and the notice
 * names no placement. It counts again once that ends, although it never goes (exchange-notices.ts).
 */
const HELD_BACK_SQL = `(EXISTS (SELECT 1 FROM memory_items
		WHERE import_key = removal.memory_key AND scope_id = removal.scope_id AND ${SHARED_COPY_SQL})
	AND NOT EXISTS (SELECT 1 FROM replication_ops AS entry
		WHERE entry.op_id = removal.op_id AND json_extract(
			CASE WHEN json_valid(entry.payload_json) THEN entry.payload_json END, '$.placement_id'
		) IS NOT NULL))`;

export function readUndeliveredRemovals(
	db: Database,
	{ visibleScopeIds }: UnappliedReadOptions,
): UndeliveredRemovals[] {
	return db
		.prepare(`SELECT removal.peer_device_id, COALESCE(NULLIF(peers.name, ''),
				removal.peer_device_id) AS name, COUNT(*) AS count
			FROM withheld_notices AS removal JOIN sync_peers AS peers USING (peer_device_id)
			WHERE removal.scope_id IN (SELECT value FROM json_each(?))
				AND removal.delivered_at IS NULL AND removal.op_id NOT LIKE 'row:%'
				AND NOT ${HELD_BACK_SQL}
			GROUP BY removal.peer_device_id ORDER BY removal.peer_device_id`)
		.all(JSON.stringify([...visibleScopeIds()])) as UndeliveredRemovals[];
}

export const undeliveredRemovalLines = (removals: readonly UndeliveredRemovals[]): string[] =>
	removals.map(({ name, count }) => {
		const what = count === 1 ? "A removal" : `${count} removals`;
		return `${what} couldn't be delivered to ${printable(name)}.`;
	});

/** Memories that no request can carry, so that a device that only answers doesn't have them. */
export interface UnsentMemories {
	peer_device_id: string;
	name: string;
	count: number;
	titles: string[];
}

/** Only while the memory is still shared in that Space as it was when it couldn't be sent. */
export function readUnsentMemories(
	db: Database,
	{ visibleScopeIds }: UnappliedReadOptions,
): UnsentMemories[] {
	const rows = db
		.prepare(`SELECT unsent.peer_device_id AS peer, COALESCE(NULLIF(peers.name, ''),
				unsent.peer_device_id) AS name, (SELECT title FROM memory_items
					WHERE import_key = unsent.memory_key AND scope_id = unsent.scope_id
						AND unsent.op_id = 'row:' || rev || ':' || scope_id || ':' || import_key
						AND ${SHARED_COPY_SQL}) AS title
			FROM withheld_notices AS unsent JOIN sync_peers AS peers USING (peer_device_id)
			WHERE unsent.scope_id IN (SELECT value FROM json_each(?)) AND unsent.op_id LIKE 'row:%'
			ORDER BY unsent.peer_device_id, unsent.memory_key`)
		.all(JSON.stringify([...visibleScopeIds()])) as {
		peer: string;
		name: string;
		title: string | null;
	}[];
	const current = rows.filter((row) => row.title !== null);
	return [...Map.groupBy(current, ({ peer }) => peer)].map(([peer, memories]) => ({
		peer_device_id: peer,
		name: printable((memories[0] as { name: string }).name),
		count: memories.length,
		titles: memories.slice(0, DEFAULT_MAX_TITLES).map(({ title }) => printable(title as string)),
	}));
}

export const unsentMemoryLines = (unsent: readonly UnsentMemories[]): string[] =>
	unsent.flatMap(({ name, count, titles }) => {
		const what = count === 1 ? "A memory is" : `${count} memories are`;
		const them = count === 1 ? "it" : "them";
		const line = `${what} too large to send to ${name}. Shorten ${them} to send ${them}.`;
		return [line, ...titleLines(titles, count)];
	});

interface Row {
	peer: string;
	name: string | null;
	stream: ExchangeStream;
	key: string;
	opType: string;
	reason: string;
}

interface Copy {
	id: number;
	key: string;
	space: string;
	live: 0 | 1;
	placementId: string | null;
	setAside: boolean;
}

interface Placed extends Row {
	spaceId: string | null;
	copies: readonly Copy[];
}

export function readWaitingChanges(db: Database, options: WaitingReadOptions): WaitingReport {
	return db.transaction(() => {
		const { placed, hidden } = readPlaced(db, options);
		if (placed.length === 0) return { devices: [], hidden };
		const labels = readSpaceLabels(db);
		const devices = [...Map.groupBy(placed, ({ peer }) => peer).values()];
		return {
			devices: devices.map((changes) => describeDevice(changes, { labels, options })),
			hidden,
		};
	})();
}

/**
 * For each change that waits for a person's choice, its device and the copies it is about. It isn't
 * cut off, because only the caller can tell which of them a person can still choose between.
 */
export const readCopiesOfWaitingChoices = (
	db: Database,
	options: AccessOptions,
): Array<{ peer: string; ids: number[] }> =>
	readPlaced(db, options)
		.placed.filter(waitsForChoice)
		.map(({ peer, copies }) => ({ peer, ids: copies.map(({ id }) => id) }));

/**
 * The keys of the memories for which a person can't end the wait by choosing a copy now, because this
 * device doesn't know its access to the Space of another one.
 */
export function memoriesWaitingForAccess(db: Database, options: AccessOptions): Set<string> {
	return db.transaction(() => {
		const rows = readRows(db).filter(
			({ stream, reason }) => stream !== "notices" && OVER_COPIES.includes(reason),
		);
		if (rows.length === 0) return new Set<string>();
		const access = readAccess(db, options);
		const copies = Map.groupBy(readCopies(db), ({ key }) => key);
		const waits = rows.filter((row) => waitsForAccess(row, copies.get(row.key) ?? [], access));
		return new Set(waits.map(({ key }) => key));
	})();
}

interface Access {
	visible: ReadonlySet<string>;
	hasEnded: (spaceId: string) => boolean;
	/** The copies that the text leaves alone in any case. */
	leftAlone: (row: Row) => ReadonlySet<number>;
}

const readAccess = (db: Database, { visibleScopeIds, deviceId = "" }: AccessOptions): Access => ({
	visible: new Set(visibleScopeIds()),
	hasEnded: endedAccessCheck(db, deviceId),
	leftAlone: ({ peer, stream, key }) => {
		const scopeId = stream.slice(spaceStream("").length);
		return copiesLeftAloneByAuthor(db, { key, scopeId }, { peerDeviceId: peer });
	},
});

function readPlaced(db: Database, options: AccessOptions): { placed: Placed[]; hidden: number } {
	const rows = readRows(db);
	if (rows.length === 0) return { placed: [], hidden: 0 };
	const access = readAccess(db, options);
	const copies = Map.groupBy(readCopies(db), ({ key }) => key);
	const placed = rows.flatMap((row) => place(row, copies.get(row.key) ?? [], access));
	return { placed, hidden: rows.length - placed.length };
}

/**
 * Whether a copy in a Space with unknown access still counts for a text, whichever one a person
 * chooses. A deletion changes only copies in its own Space, so none of the others count for it.
 */
function waitsForAccess(
	row: Row,
	copies: readonly Copy[],
	{ visible, hasEnded, leftAlone }: Access,
): boolean {
	if (row.opType === "delete") return false;
	const unknown = copies.filter(
		({ space, setAside }) => !setAside && !visible.has(space) && !hasEnded(space),
	);
	if (unknown.length === 0) return false;
	const untouched = leftAlone(row);
	return unknown.some(({ id }) => !untouched.has(id));
}

/** Picking a copy doesn't end the wait of a notice, which is a removal outside the Spaces. */
const waitsForChoice = (change: Placed): boolean =>
	change.stream !== "notices" && causeOf(change) === "two_copies";

/** Without a pairing, nothing reads the change again, so it doesn't wait. */
const readRows = (db: Database) =>
	db
		.prepare(`SELECT waiting.peer_device_id AS peer, peers.name, stream, memory_key AS key,
				op_type AS opType, reason
			FROM exchange_waiting AS waiting JOIN sync_peers AS peers USING (peer_device_id)
			ORDER BY peer, stream, key`)
		.all() as Row[];

/** Keys have no index of their own, so this reads the memories once for all the rows. */
const readCopies = (db: Database): Copy[] => {
	const copies = db
		.prepare(`SELECT id, import_key AS key, COALESCE(scope_id, '') AS space,
				COALESCE(active, 1) AS live
			FROM memory_items WHERE import_key IN (SELECT memory_key FROM exchange_waiting)
			ORDER BY id`)
		.all() as Omit<Copy, "placementId">[];
	const setAside = setAsideAmong(
		db,
		copies.map(({ id }) => id),
	);
	return copies.map((copy) => ({
		...copy,
		placementId: storedPlacementId(db, copy.id),
		setAside: setAside.has(copy.id),
	}));
};

/**
 * Empty when the change involves a Space that is hidden now, or when nothing shows its Space. When
 * a choice between the other copies can end the wait, the change is shown as if those were all.
 */
function place(row: Row, all: readonly Copy[], access: Access): Placed[] {
	const { visible } = access;
	const seen = all.filter(({ space }) => visible.has(space));
	const canChoose =
		row.stream !== "notices" && seen.length > 1 && !waitsForAccess(row, all, access);
	const copies = canChoose ? seen : all;
	const spaces = [...new Set(copies.map(({ space }) => space))];
	if (spaces.some((space) => !visible.has(space))) return [];
	if (row.stream === "notices") {
		const [only = null, second] = spaces;
		return only === null ? [] : [{ ...row, copies, spaceId: second === undefined ? only : null }];
	}
	const spaceId = row.stream.slice(spaceStream("").length);
	return visible.has(spaceId) ? [{ ...row, copies, spaceId }] : [];
}

interface Context {
	labels: ReadonlyMap<string, string>;
	options: WaitingReadOptions;
}

function needsChoice(changes: readonly Placed[], { canChoose }: WaitingReadOptions): boolean {
	return changes.some(
		(change) => waitsForChoice(change) && (canChoose?.(change.copies.map(({ id }) => id)) ?? true),
	);
}

function describeDevice(changes: readonly Placed[], context: Context): WaitingDevice {
	const [{ peer, name }] = changes as [Placed, ...Placed[]];
	const from = printable(name || peer);
	const spaces = [
		...Map.groupBy(changes, ({ stream, spaceId }) => `${stream}\0${spaceId}`).values(),
	];
	const needs_choice = needsChoice(changes, context.options);
	return {
		peer_device_id: peer,
		name: from,
		label: needs_choice ? "Waiting for your choice" : "Incomplete",
		needs_choice,
		count: changes.length,
		spaces: spaces.map((inSpace) => describeSpace(inSpace, from, context)),
	};
}

function describeSpace(changes: readonly Placed[], from: string, context: Context): WaitingSpace {
	const [{ spaceId, stream }] = changes as [Placed, ...Placed[]];
	const label = spaceId === null ? null : printable(context.labels.get(spaceId) || spaceId);
	const place = label === null ? "" : ` in ${label}`;
	const alike = [
		...Map.groupBy(changes, (change) => `${causeOf(change)} ${accessEnded(change)}`).values(),
	];
	// Notices are read apart from the Spaces, so one that waits holds up nothing.
	return {
		label,
		changes: alike.map((same) => describeAlike(same, { from, place, context })),
		note: stream === "notices" ? null : heldUp(changes, `${from}${place}`),
	};
}

function heldUp(changes: readonly Placed[], source: string): string {
	const deletions = changes.some(({ opType }) => opType === "delete")
		? "Other deletions"
		: "Deletions";
	return `Newer updates from ${source} are waiting too. ${deletions} still arrive.`;
}

/** The reason as it holds now: without the copies it was about, the next try can go through. */
function causeOf(change: Placed): Cause {
	return OVER_COPIES.includes(change.reason) && couldMeanSeveral(change) ? "two_copies" : "retry";
}

/** A notice also waits over copies when picking one wouldn't settle it, because it holds up nothing. */
const OVER_COPIES: readonly string[] = ["two_copies", "copies_not_settled"];

/** Otherwise the notice is the old side of a move out of Local only. */
const accessEnded = ({ opType }: Placed): boolean => opType === ACCESS_CLEANUP_OP_TYPE;

/** A removal is for a copy without a placement in one Space. The row doesn't say in which one. */
function couldMeanSeveral({ opType, copies }: Placed): boolean {
	// Once a person picked a copy, the next try can go through.
	if (opType !== ACCESS_CLEANUP_OP_TYPE)
		return copies.filter(({ setAside }) => !setAside).length > 1;
	const spaces = copies.filter(({ placementId }) => placementId === null).map(({ space }) => space);
	return new Set(spaces).size < spaces.length;
}

/** Describes changes that wait for the same cause, and that are all or none an end of access. */
function describeAlike(
	changes: readonly Placed[],
	{ from, place, context }: { from: string; place: string; context: Context },
): WaitingChanges {
	const [first, second] = changes as [Placed, ...Placed[]];
	const cause = causeOf(first);
	const why = whyWaiting(cause, { one: !second, ended: accessEnded(first) });
	const { titleOf, maxTitles = DEFAULT_MAX_TITLES } = context.options;
	if (!second) {
		const what = whatWaits(first, titleFor(first, titleOf));
		const message = `${what} from ${from} is waiting${why}`;
		return { cause, count: 1, message, titles: [] };
	}
	const titles = changes.slice(0, maxTitles).flatMap((change) => titleFor(change, titleOf) ?? []);
	const message = `${changes.length} changes from ${from}${place} are waiting${why}`;
	return { cause, count: changes.length, message, titles };
}

/**
 * Without its second sentence, a removal reads like an update that is missing. No control settles it:
 * Forget is for a person's own memories, goes to other devices too, and leaves the copy stored.
 */
function whyWaiting(cause: Cause, { one, ended }: { one: boolean; ended: boolean }): string {
	const [each, them] = one ? ["this memory", "the memory"] : ["each memory", "the memories"];
	const access = `This device should no longer have ${them}, because access to ${one ? "it" : "them"} ended.`;
	const gone = ended ? ` ${access}` : "";
	if (cause === "two_copies") return `, because this device has two copies of ${each}.${gone}`;
	return `.${gone} This device tries again on each sync.`;
}

function whatWaits({ opType, stream }: Row, title: string | null): string {
	const memory = title === null ? "a memory" : `"${title}"`;
	if (opType === "delete") return `The deletion of ${memory}`;
	if (stream === "notices") return `The removal of ${memory}`;
	return `An update to ${memory}`;
}

/** From a copy in use only, so that the title of a forgotten one isn't shown again. */
function titleFor({ copies }: Placed, titleOf: WaitingReadOptions["titleOf"]): string | null {
	for (const { id, live } of copies) {
		const title = live ? titleOf?.(id) : null;
		if (title) return printable(title);
	}
	return null;
}

/** The report in words, the same in every output that prints text. */
export function waitingLines({ devices, hidden }: WaitingReport): string[] {
	const lines = devices.flatMap(({ spaces }) => spaces.flatMap(spaceLines));
	return hidden > 0 ? [...lines, hiddenLine(hidden)] : lines;
}

const spaceLines = ({ changes, note }: WaitingSpace): string[] => [
	...changes.flatMap(({ message, titles, count }) => [message, ...titleLines(titles, count)]),
	...(note ? [note] : []),
];

function titleLines(titles: readonly string[], count: number): string[] {
	if (titles.length === 0) return [];
	const more = count - titles.length;
	return [...titles, ...(more > 0 ? [`and ${more} more`] : [])].map((title) => `  ${title}`);
}

const hiddenLine = (hidden: number) =>
	hidden === 1
		? "1 change is waiting in a Space not available on this device."
		: `${hidden} changes are waiting in Spaces not available on this device.`;

export const isWaiting = ({ devices, hidden }: WaitingReport) => devices.length > 0 || hidden > 0;
