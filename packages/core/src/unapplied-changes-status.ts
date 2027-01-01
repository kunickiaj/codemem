/*
 * The one view of the record of changes that were not applied, for every output. It checks
 * what this device may see each time it is read: everything about Spaces that are hidden now
 * is one number, which no device's entry reflects. Nothing that applies, refuses or sends a
 * change may import this.
 */

import { createHash } from "node:crypto";
import { type Database, tableExists } from "./db.js";
import { listedChangeToken, type UnappliedReason } from "./unapplied-changes.js";

export interface UnappliedSpaceCount {
	/** Null when the change named no Space and its copies are in more than one. */
	space_id: string | null;
	label: string | null;
	/** Changes not yet marked as seen. */
	open: number;
	seen: number;
	/** When the first of these changes was seen. */
	since: string;
}

export interface UnappliedDevice {
	peer_device_id: string;
	name: string;
	/** `incomplete` until every change is marked as seen. It never goes back to synced. */
	state: "incomplete" | "seen";
	/** Changes listed in Spaces this device can see now. */
	open: number;
	seen: number;
	/** There were more changes than are listed, and that isn't marked as seen. */
	more: boolean;
	spaces: UnappliedSpaceCount[];
	/** Shown where the device would otherwise read as synced. */
	label: string;
	message: string;
}

export interface UnappliedEntry {
	/** Names the entry for dismissing it. It says nothing about the entries that aren't listed. */
	id: string;
	peer_device_id: string;
	name: string;
	earlier_pairing: boolean;
	space_id: string | null;
	space_label: string | null;
	kind: string;
	reason: UnappliedReason;
	first_seen_at: string;
	last_seen_at: string;
	dismissed_at: string | null;
	/** From a normal read of a stored copy, when the caller can read one. */
	title: string | null;
}

export interface UnappliedReport {
	/** Devices as they are paired now. */
	devices: UnappliedDevice[];
	/** Changes received under a pairing that has ended. They don't count against the current one. */
	earlier: UnappliedDevice[];
	entries: UnappliedEntry[];
	/** Changes in all the Spaces this device can't see now, together. */
	hidden: { count: number; more: boolean };
	/** More devices had changes than the record keeps. */
	more: boolean;
}

export interface UnappliedReadOptions {
	/**
	 * The Spaces this device may see now. It's asked inside the transaction that reads the
	 * record, so that access that ends can't be read around.
	 */
	visibleScopeIds: () => readonly string[];
	/** The title of one stored copy, or null when this device may not read it. */
	titleOf?: (memoryId: number) => string | null;
}

interface Row {
	id: number;
	peer_device_id: string;
	pairing_instance: string;
	stream: string;
	change_token: string;
	kind: string;
	reason: UnappliedReason;
	copy_ids: string;
	first_seen_at: string;
	last_seen_at: string;
	dismissed_at: string | null;
}

interface Peer {
	name: string | null;
	pairing: string;
	pairedAt: number;
}

/** What one device's changes add up to, before it is worded. */
interface Tally {
	peer: string;
	spaces: Map<string, UnappliedSpaceCount>;
	/** What isn't marked as seen, apart for deletions, so that none reads like a missing change. */
	changes: Open;
	deletions: Open;
	open: number;
	seen: number;
	more: boolean;
	seenMore: boolean;
}

interface Open {
	count: number;
	reasons: Set<UnappliedReason>;
	/** Each of them has a copy that is still in use here. */
	allInUse: boolean;
}

interface Tallies {
	current: Map<string, Tally>;
	earlier: Map<string, Tally>;
}

interface Readable {
	peers: Map<string, Peer>;
	/** The Space of each stored copy the rows name. */
	copies: Map<number, string>;
	/** Which of them are in use. */
	inUse: ReadonlySet<number>;
	labels: Map<string, string>;
	visible: ReadonlySet<string>;
}

export function readUnappliedChanges(
	db: Database,
	{ visibleScopeIds, titleOf }: UnappliedReadOptions,
): UnappliedReport {
	return db.transaction(() => {
		const rows = readRows(db);
		// Only rows need access resolved, and resolving it can read this device's key.
		const context = readContext(db, rows, rows.length > 0 ? visibleScopeIds() : []);
		const tallies: Tallies = { current: new Map(), earlier: new Map() };
		const { entries, named, hidden } = addRows(tallies, rows, {
			context,
			titleOf,
			waits: waitingAmong(db, context),
		});
		const marks = addMarks(db, { tallies, rows, named, context });
		const { current, earlier } = tallies;
		return {
			devices: [...current.values()].map((tally) => describe(tally, context)),
			earlier: [...earlier.values()].map((tally) => describe(tally, context)),
			entries,
			hidden: { count: hidden, more: marks.unnamed || (hidden > 0 && marks.unlisted) },
			more: marks.store,
		};
	})();
}

/**
 * Whether a listed change is also one that the exchange still tries again, such as a removal that
 * waits for a choice while its Space is read from the start. It is then shown as waiting, and
 * counts only there.
 */
function waitingAmong(db: Database, { peers }: Readable): (row: Row) => boolean {
	if (!tableExists(db, "exchange_waiting")) return () => false;
	const waiting = db.prepare("SELECT peer_device_id, op_id FROM exchange_waiting").raw();
	const changes = new Set(
		(waiting.all() as [string, string][]).map(
			([peer, opId]) => `${peer}\0${listedChangeToken(opId)}`,
		),
	);
	return (row) =>
		peers.get(row.peer_device_id)?.pairing === row.pairing_instance &&
		changes.has(`${row.peer_device_id}\0${row.change_token}`);
}

/** For each open change left out for one of these reasons, its device and the copies it is about. */
export function readCopiesOfOpenChanges(
	db: Database,
	{
		visibleScopeIds,
		reasons,
	}: Pick<UnappliedReadOptions, "visibleScopeIds"> & { reasons: readonly UnappliedReason[] },
): Array<{ peer: string; ids: number[] }> {
	const rows = readRows(db).filter((row) => !row.dismissed_at && reasons.includes(row.reason));
	if (rows.length === 0) return [];
	const context = readContext(db, rows, visibleScopeIds());
	return rows
		.filter((row) => context.peers.get(row.peer_device_id)?.pairing === row.pairing_instance)
		.filter((row) => placeOf(row, context) !== null)
		.map((row) => ({ peer: row.peer_device_id, ids: storedIds(row.copy_ids) }));
}

/**
 * Adds each device's "more changes" warning to it. A device whose changes are all in hidden
 * Spaces isn't named by its warning either, which then counts with the hidden ones.
 */
function addMarks(
	db: Database,
	{
		tallies,
		rows,
		named,
		context,
	}: { tallies: Tallies; rows: Row[]; named: ReadonlySet<string>; context: Readable },
) {
	const recorded = new Set(rows.map((row) => row.peer_device_id));
	const { peers, store } = readMarks(db);
	let unnamed = false;
	for (const mark of peers) {
		if (recorded.has(mark.peer) && !named.has(mark.peer)) unnamed ||= !mark.seen;
		else addMark(tallies, mark, context);
	}
	return { store, unnamed, unlisted: store || peers.some((mark) => !mark.seen) };
}

/** Counts the rows, and names the devices with a row that may be shown, also one that waits. */
function addRows(
	tallies: Tallies,
	rows: readonly Row[],
	{
		context,
		titleOf,
		waits,
	}: {
		context: Readable;
		titleOf: UnappliedReadOptions["titleOf"];
		waits: (row: Row) => boolean;
	},
): { entries: UnappliedEntry[]; named: Set<string>; hidden: number } {
	const entries: UnappliedEntry[] = [];
	const named = new Set<string>();
	let hidden = 0;
	for (const row of rows) {
		const place = placeOf(row, context);
		if (place) named.add(row.peer_device_id);
		if (waits(row)) continue;
		if (place) entries.push(addRow(tallies, row, { place, context, titleOf }));
		else if (!row.dismissed_at) hidden += 1;
	}
	return { entries, named, hidden };
}

/** Counts one row that may be listed for its device, and returns what may be said about it. */
function addRow(
	{ current, earlier }: Tallies,
	row: Row,
	{
		place,
		context,
		titleOf,
	}: {
		place: { spaceId: string | null };
		context: Readable;
		titleOf: UnappliedReadOptions["titleOf"];
	},
): UnappliedEntry {
	const earlierPairing = context.peers.get(row.peer_device_id)?.pairing !== row.pairing_instance;
	const tally = tallyFor(earlierPairing ? earlier : current, row.peer_device_id);
	const space = place.spaceId === null ? null : spaceName(context, place.spaceId);
	count(tally, row, { spaceId: place.spaceId, label: space }, context);
	return entryFor(row, context, { earlierPairing, spaceId: place.spaceId, space, titleOf });
}

/** A mark set before the current pairing was made belongs to an earlier one. */
function addMark(
	{ current, earlier }: Tallies,
	{ peer, seen, since }: { peer: string; seen: boolean; since: string },
	{ peers }: Readable,
): void {
	const pairedAt = peers.get(peer)?.pairedAt;
	const now = pairedAt !== undefined && !(Date.parse(since) < pairedAt);
	const tally = tallyFor(now ? current : earlier, peer);
	if (seen) tally.seenMore = true;
	else tally.more = true;
}

/**
 * Whether sync as a whole is incomplete: a device as paired now, the hidden total or the record
 * itself has changes not marked as seen.
 */
export function isIncomplete({
	devices,
	hidden,
	more,
}: Pick<UnappliedReport, "devices" | "hidden" | "more">): boolean {
	const inHidden = hidden.count > 0 || hidden.more;
	return more || inHidden || devices.some((device) => device.state === "incomplete");
}

/** The report in words, the same in every output that prints text. */
export function unappliedLines({
	devices,
	earlier,
	hidden,
	more,
}: Omit<UnappliedReport, "entries">): string[] {
	const lines = [
		...devices.flatMap((device) => deviceLines(device.message, device)),
		...earlier.flatMap((device) =>
			deviceLines(`From an earlier pairing: ${device.message}`, device),
		),
	];
	if (hidden.count === 0 && hidden.more)
		lines.push(`More changes were not applied and are not listed. ${staysAway(false)}`);
	if (hidden.count > 0) {
		const changes = hidden.count === 1 ? "1 change was" : `${hidden.count} changes were`;
		const extra = hidden.more ? "At least " : "";
		const where = "in Spaces not available on this device";
		lines.push(`${extra}${changes} not applied ${where}. ${staysAway(hidden.count === 1)}`);
	}
	if (more) lines.push("More devices had changes that were not applied than the record keeps.");
	return lines;
}

function deviceLines(message: string, { spaces }: UnappliedDevice): string[] {
	return [message, ...spaces.map(spaceLine)];
}

/** Changes marked as seen still count, because `since` is the first of all of them. */
function spaceLine({ label, open, seen, since }: UnappliedSpaceCount): string {
	const listed = open + seen;
	const changes = listed === 1 ? "1 change" : `${listed} changes`;
	const marked = open === 0 ? ", marked as seen" : `, ${seen} marked as seen`;
	return `  ${label ?? "More than one Space"}: ${changes} since ${since}${seen ? marked : ""}`;
}

/** Marks one listed change as seen. False when the list has no such change. */
export function dismissUnappliedChange(
	db: Database,
	id: string,
	options: UnappliedReadOptions,
): boolean {
	return db
		.transaction(() => {
			const listed = readUnappliedChanges(db, options).entries.some((entry) => entry.id === id);
			const matching = readRows(db).filter((each) => entryId(each) === id);
			const [row] = matching;
			// Two rows under one handle can't be told apart, so neither is marked.
			if (!listed || !row || matching.length > 1) return false;
			db.prepare(
				"UPDATE unapplied_changes SET dismissed_at = COALESCE(dismissed_at, ?) WHERE id = ?",
			).run(new Date().toISOString(), row.id);
			return true;
		})
		.immediate();
}

const readRows = (db: Database) =>
	db.prepare("SELECT * FROM unapplied_changes ORDER BY id").all() as Row[];

/** Row numbers would show where hidden rows fall between listed ones. */
function entryId(row: Row): string {
	const identity = [row.peer_device_id, row.pairing_instance, row.stream, row.change_token];
	return createHash("sha256")
		.update(`codemem:unapplied:entry\0${JSON.stringify(identity)}`)
		.digest("hex")
		.slice(0, 12);
}

/**
 * Marks the "more changes, not listed" warning of one listed device as seen, or without a device
 * the one for the whole store. False when no such warning is listed.
 */
export function dismissUnlistedChanges(
	db: Database,
	peerDeviceId: string,
	options: UnappliedReadOptions,
): boolean {
	return db
		.transaction(() => {
			const { devices, earlier } = readUnappliedChanges(db, options);
			const listed = [...devices, ...earlier].some(
				(device) => device.more && device.peer_device_id === peerDeviceId,
			);
			if (peerDeviceId !== "" && !listed) return false;
			const marked = db
				.prepare(`UPDATE unapplied_change_marks SET dismissed_at = ?
					WHERE peer_device_id = ? AND since IS NOT NULL AND dismissed_at IS NULL`)
				.run(new Date().toISOString(), peerDeviceId);
			return marked.changes > 0;
		})
		.immediate();
}

/** The names of the Spaces, for those that have one. */
export function readSpaceLabels(db: Database): Map<string, string> {
	const rows = db.prepare("SELECT scope_id, label FROM replication_scopes").raw();
	return new Map((rows.all() as [string, string | null][]).filter(hasLabel));
}

const hasLabel = (row: [string, string | null]): row is [string, string] => Boolean(row[1]);

function readContext(db: Database, rows: Row[], visibleScopeIds: readonly string[]): Readable {
	const peers = db
		.prepare("SELECT peer_device_id, name, pairing_instance_id, created_at FROM sync_peers")
		.all() as Array<{
		peer_device_id: string;
		name: string | null;
		pairing_instance_id: string | null;
		created_at: string;
	}>;
	const copyIds = [...new Set(rows.flatMap((row) => storedIds(row.copy_ids)))];
	const copies = db
		.prepare(`SELECT id, scope_id, COALESCE(active, 1) = 1 AND deleted_at IS NULL AS inUse
			FROM memory_items WHERE id IN (SELECT value FROM json_each(?))`)
		.all(JSON.stringify(copyIds)) as Array<{ id: number; scope_id: string | null; inUse: 0 | 1 }>;
	return {
		peers: new Map(
			peers.map((peer) => [
				peer.peer_device_id,
				{
					name: peer.name,
					pairing: peer.pairing_instance_id ?? "",
					pairedAt: Date.parse(peer.created_at),
				},
			]),
		),
		copies: new Map(copies.map((copy) => [copy.id, copy.scope_id ?? ""])),
		inUse: new Set(copies.flatMap(({ id, inUse }) => (inUse ? [id] : []))),
		labels: readSpaceLabels(db),
		visible: new Set(visibleScopeIds),
	};
}

function storedIds(json: string): number[] {
	const parsed: unknown = JSON.parse(json);
	return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "number") : [];
}

/**
 * The Space a change is shown under, or null when it involves a Space that is hidden now, or
 * may: every copy recorded for it must still be stored.
 */
function placeOf(row: Row, { copies, visible }: Readable): { spaceId: string | null } | null {
	const ids = storedIds(row.copy_ids);
	// A copy that is gone may have been the only one recorded from a Space that is hidden now.
	if (ids.some((id) => !copies.has(id))) return null;
	const spaces = new Set(ids.flatMap((id) => (copies.has(id) ? [copies.get(id) as string] : [])));
	if ([...spaces].some((space) => !visible.has(space))) return null;
	if (row.stream) return visible.has(row.stream) ? { spaceId: row.stream } : null;
	if (spaces.size === 0) return null;
	return { spaceId: spaces.size === 1 ? ([...spaces][0] as string) : null };
}

/** Text that others chose, without characters that could rewrite a terminal. */
export const printable = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, "");

const spaceName = ({ labels }: Readable, spaceId: string) =>
	printable(labels.get(spaceId) ?? spaceId);

function tallyFor(tallies: Map<string, Tally>, peer: string): Tally {
	const known = tallies.get(peer);
	if (known) return known;
	const tally: Tally = {
		peer,
		spaces: new Map(),
		changes: { count: 0, reasons: new Set(), allInUse: true },
		deletions: { count: 0, reasons: new Set(), allInUse: true },
		open: 0,
		seen: 0,
		more: false,
		seenMore: false,
	};
	tallies.set(peer, tally);
	return tally;
}

function count(
	tally: Tally,
	row: Row,
	{ spaceId, label }: { spaceId: string | null; label: string | null },
	{ inUse }: Readable,
): void {
	const key = JSON.stringify(spaceId);
	const space = tally.spaces.get(key) ?? {
		space_id: spaceId,
		label,
		open: 0,
		seen: 0,
		since: row.first_seen_at,
	};
	if (row.first_seen_at < space.since) space.since = row.first_seen_at;
	tally.spaces.set(key, space);
	if (row.dismissed_at) {
		space.seen += 1;
		tally.seen += 1;
		return;
	}
	space.open += 1;
	tally.open += 1;
	const copies = storedIds(row.copy_ids);
	const open = row.kind === "deletion" ? tally.deletions : tally.changes;
	open.count += 1;
	open.reasons.add(wordedReason(row.reason, copies.length));
	open.allInUse &&= copies.some((id) => inUse.has(id));
}

/** Up to 0.55, a change that could mean several copies was also listed as an unclear move. */
function wordedReason(reason: UnappliedReason, copies: number): UnappliedReason {
	if (reason === "several_copies" || reason === "copies_not_settled") return "two_copies";
	return reason === "unclear_move" && copies > 1 ? "two_copies" : reason;
}

function entryFor(
	row: Row,
	context: Readable,
	{
		earlierPairing,
		spaceId,
		space,
		titleOf,
	}: {
		earlierPairing: boolean;
		spaceId: string | null;
		space: string | null;
		titleOf: UnappliedReadOptions["titleOf"];
	},
): UnappliedEntry {
	let title: string | null = null;
	for (const id of storedIds(row.copy_ids)) {
		title = titleOf?.(id) ?? null;
		if (title !== null) break;
	}
	return {
		id: entryId(row),
		peer_device_id: row.peer_device_id,
		name: deviceName(context, row.peer_device_id),
		earlier_pairing: earlierPairing,
		space_id: spaceId,
		space_label: space,
		kind: row.kind,
		reason: row.reason,
		first_seen_at: row.first_seen_at,
		last_seen_at: row.last_seen_at,
		dismissed_at: row.dismissed_at,
		title: title === null ? null : printable(title),
	};
}

const deviceName = ({ peers }: Readable, peer: string) => printable(peers.get(peer)?.name || peer);

function readMarks(db: Database): {
	peers: Array<{ peer: string; seen: boolean; since: string }>;
	store: boolean;
} {
	const marks = db
		.prepare(
			"SELECT peer_device_id, since, dismissed_at FROM unapplied_change_marks WHERE since IS NOT NULL",
		)
		.all() as Array<{ peer_device_id: string; since: string; dismissed_at: string | null }>;
	return {
		peers: marks
			.filter((mark) => mark.peer_device_id !== "")
			.map((mark) => ({
				peer: mark.peer_device_id,
				since: mark.since,
				seen: mark.dismissed_at !== null,
			})),
		store: marks.some((mark) => mark.peer_device_id === "" && mark.dismissed_at === null),
	};
}

function describe(tally: Tally, context: Readable): UnappliedDevice {
	const name = deviceName(context, tally.peer);
	const incomplete = tally.open > 0 || tally.more;
	return {
		peer_device_id: tally.peer,
		name,
		state: incomplete ? "incomplete" : "seen",
		open: tally.open,
		seen: tally.seen,
		more: tally.more,
		spaces: [...tally.spaces.values()],
		label: incomplete ? "Incomplete" : `Last sync worked, ${neverApplied(tally)}`,
		message: incomplete ? waitingMessage(tally, name) : seenMessage(tally, name),
	};
}

/** Says nothing will bring these changes, because nothing in this release does. */
function waitingMessage(tally: Tally, name: string): string {
	const { open, more, changes, deletions } = tally;
	if (open === 0)
		return `Some changes from ${name} were not applied, and are not listed. ${staysAway(false)}`;
	const parts = [];
	if (changes.count > 0) {
		const one = changes.count === 1 && !more;
		parts.push(`${notApplied(changes, "change", { name, more })}, ${why(changes, one, name)}`);
	}
	if (deletions.count > 0) {
		const atLeast = more && changes.count === 0;
		const one = deletions.count === 1 && !atLeast;
		const what = notApplied(deletions, "deletion", { name, more: atLeast });
		parts.push(`${what}, ${whyNotDeleted(deletions, one)}`);
	}
	return parts.join(" ");
}

function notApplied(
	{ count }: Open,
	what: "change" | "deletion",
	{ name, more }: { name: string; more: boolean },
): string {
	const counted =
		count === 1 ? `1 ${what} from ${name} was` : `${count} ${what}s from ${name} were`;
	return `${more ? "At least " : ""}${counted} not applied`;
}

/** Says that the memory is still here, because the change itself says that it is gone. */
function whyNotDeleted({ reasons, allInUse }: Open, one: boolean): string {
	const cause = `${causeOf(reasons, one)}.`;
	if (!allInUse) return cause;
	return `${cause} ${one ? "The memory is" : "The memories are"} still on this device.`;
}

/** Whether the next version of the memory by its writer can still arrive. */
const NEXT_CAN_ARRIVE: readonly UnappliedReason[] = ["without_text", "author_not_checked"];

function why({ reasons }: Open, one: boolean, name: string): string {
	const cause = `${causeOf(reasons, one)}.`;
	const [reason, other] = [...reasons];
	if (other || !reason || NEXT_CAN_ARRIVE.includes(reason)) return cause;
	if (reason === "unclear_move") return `${cause} ${goesThrough(one, name)}`;
	// A person can choose a copy. That can settle it, but doesn't always.
	return `${cause} ${reason === "two_copies" ? `${notByItself(one)}.` : staysAway(one)}`;
}

function causeOf(reasons: ReadonlySet<UnappliedReason>, one: boolean): string {
	const [reason, other] = [...reasons];
	if (other) return "for more than one reason";
	const [they, them, were] = one ? ["it", "it", "it was"] : ["they", "them", "they were"];
	if (reason === "without_text") return `because ${they} arrived without a title or text`;
	if (reason === "author_not_checked")
		return `because this device could not check who wrote ${them}`;
	if (reason === "unreadable") return `because this device could not read ${them}`;
	if (reason === "failed_repeatedly") return `because this device could not apply ${them}`;
	if (reason === "copy_in_unshared_space")
		return `because ${they} would change a copy in a Space that you don't share with that device`;
	if (reason === "two_copies") return "because this device has two copies of the same memory";
	return `because this device can't tell which stored copy ${were} for`;
}

const goesThrough = (one: boolean, name: string) =>
	one
		? `It goes through once ${name} sends a newer version.`
		: `They go through once ${name} sends newer versions.`;

const notByItself = (one: boolean) =>
	one ? "It will not arrive by itself" : "They will not arrive by themselves";

const staysAway = (one: boolean) => `${notByItself(one)}, and this version cannot fix that yet.`;

/** Numbered only while every change seen is listed. */
function neverApplied({ seen, seenMore }: Tally, from = ""): string {
	if (seen === 0 || seenMore) return `some changes${from} were never applied`;
	if (seen === 1) return `1 change${from} was never applied`;
	return `${seen} changes${from} were never applied`;
}

function seenMessage(tally: Tally, name: string): string {
	const sentence = neverApplied(tally, ` from ${name}`);
	return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}
