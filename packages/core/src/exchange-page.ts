import { createHash } from "node:crypto";
import { type Database, fromJson } from "./db.js";
import { notePassedProjects } from "./exchange-passed.js";
import { spaceStream } from "./exchange-positions.js";
import {
	acceptsOlderPosition,
	checkSpacePosition,
	type PositionBinding,
	sealPosition,
} from "./exchange-sealed-position.js";
import {
	CHANNEL_MAX_ENTRY_BYTES,
	entriesWithinLimit,
	replyStatementsThatFit,
	syncEntryBytes,
} from "./sync-entry-size.js";
import {
	effectiveSyncProjectFilters,
	filterReplicationOpsForSyncWithStatus,
	loadReplicationOpsSince,
	opCarriesMemoryContent,
} from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";

/*
 * The next page of one Space's log for one reader. The log holds this device's own changes in the
 * Space. What may go out is decided by the same code as today's pull. Nothing outside tests calls
 * this yet.
 */

export const SPACE_PAGE_LIMIT = 500;
export const SPACE_PAGE_BYTES = 768 * 1024;
/** The most log entries that one request looks through. */
export const SPACE_SCAN_LIMIT = 20_000;
/** After this long a page ends with what it has, so that a slow device still answers. */
export const SPACE_PAGE_MS = 200;
/** A reader that stops applying inside a page goes on from the last of these places. */
export const SPACE_SEAL_EVERY = 10;
/** Log entries read and decided at a time. A page gets past at least this many, or all there are. */
const WINDOW = 100;

export interface SpaceReadFrom {
	/** `older` is where an earlier release stopped reading this log. */
	kind: "position" | "look_ahead" | "older";
	value: string;
}

export interface SpacePageRequest {
	scopeId: string;
	writer: PositionBinding["writer"];
	reader: PositionBinding["reader"];
	/** Null when the reader has nothing to go on from. */
	from: SpaceReadFrom | null;
	/** The reader looks ahead for removals only, past a change that waits on its side. */
	removalsOnly?: boolean;
	keysDir?: string;
	/** A clock in milliseconds, for the time limit. */
	now?: () => number;
}

export interface PagePosition {
	/** How many of the page's changes come before this place. */
	after: number;
	/** A `look_ahead` place lies behind a change that waits. The reader's position stays. */
	kind: "position" | "look_ahead";
	value: string;
}

export interface SpacePageContent {
	ops: ReplicationOp[];
	positions: PagePosition[];
	more: boolean;
	heldBack: boolean;
}

export type SpacePage =
	| { answer: "bad_position" }
	| { answer: "start_over"; reason: "no_position" | "pruned" | "restored" | "filter_changed" }
	| ({ answer: "page" } & SpacePageContent);

export const carriesContent = (op: ReplicationOp): boolean =>
	opCarriesMemoryContent(op, op.payload_json == null ? null : fromJson(op.payload_json));

/** The filter that decides what this reader gets. A position holds it, so a change starts over. */
export function exchangeFilterHash(db: Database, peerDeviceId: string): string {
	const { include, exclude } = effectiveSyncProjectFilters(db, peerDeviceId);
	const filter = JSON.stringify([[...include].sort(), [...exclude].sort()]);
	return createHash("sha256").update(filter).digest("hex");
}

interface Start {
	place: string;
	/** Only removals are wanted, from behind a change that waits. */
	lookAhead: boolean;
}

function readStart(
	db: Database,
	{ scopeId, writer, reader, from }: SpacePageRequest,
	filterHash: string,
): Start | Exclude<SpacePage, { answer: "page" }> {
	const unusable = { answer: "start_over", reason: "no_position" } as const;
	if (!from) return unusable;
	if (from.kind === "older")
		return acceptsOlderPosition(db, scopeId, from.value)
			? { place: from.value, lookAhead: false }
			: unusable;
	const binding = { scopeId, writer, reader, filterHash, purpose: from.kind };
	const checked = checkSpacePosition(db, binding, from.value);
	if (checked.answer !== "good") return checked;
	return { place: checked.place, lookAhead: from.kind === "look_ahead" };
}

interface Building extends SpacePageContent {
	lookAhead: boolean;
	/** The last log entry that the page covers. */
	place: string;
	sealedPlace: string | null;
	bytes: number;
	scanned: number;
	full: boolean;
	/** Whether the last entry that was covered went into the page. */
	sent: boolean;
	/** Projects of covered entries that the records don't put in the Space. */
	passed: Set<string>;
}

type Seal = (purpose: PagePosition["kind"], place: string) => string;

/** Adds the place that the page has reached, unless it is there already. */
function markPlace(page: Building, seal: Seal): void {
	if (page.sealedPlace === page.place) return;
	const kind = page.lookAhead || page.heldBack ? "look_ahead" : "position";
	page.positions.push({ after: page.ops.length, kind, value: seal(kind, page.place) });
	page.sealedPlace = page.place;
}

/** False when the page has no room for the change, which then starts the next page. */
function addChange(page: Building, change: ReplicationOp): boolean {
	const [op = change] = replyStatementsThatFit([change]);
	const bytes = Buffer.byteLength(JSON.stringify(op));
	if (page.ops.length >= SPACE_PAGE_LIMIT) return false;
	if (page.ops.length > 0 && page.bytes + bytes > SPACE_PAGE_BYTES) return false;
	// No reply can carry it. The page ends in front of it, and the next one names it.
	if (syncEntryBytes(op) > CHANNEL_MAX_ENTRY_BYTES && page.scanned > 0) return false;
	entriesWithinLimit("op", [op], (entry) => entry.op_id, CHANNEL_MAX_ENTRY_BYTES);
	page.ops.push(op);
	page.bytes += bytes;
	return true;
}

/** Decides a stretch of the log as today's pull does, and adds it to the page. */
function addWindow(
	db: Database,
	request: SpacePageRequest,
	page: Building,
	{ entries, seal }: { entries: ReplicationOp[]; seal: Seal },
): void {
	const held = new Set<string>();
	const passed = new Map<string, string>();
	const [allowed] = filterReplicationOpsForSyncWithStatus(db, entries, request.reader.deviceId, {
		localDeviceId: request.writer.deviceId,
		supportsReassignScope: true,
		keysDir: request.keysDir,
		onProjectMoveHeld: (op) => held.add(op.op_id),
		onProjectPassed: (op, project) => passed.set(op.op_id, project),
	});
	const sendable = new Map(allowed.map((op) => [op.op_id, op]));
	for (const entry of entries) {
		if (held.has(entry.op_id)) holdPosition(page, seal);
		if (!addEntry(page, entry, sendable.get(entry.op_id))) return;
		const project = passed.get(entry.op_id);
		if (project !== undefined) page.passed.add(project);
		if (page.sent && page.ops.length % SPACE_SEAL_EVERY === 0) markPlace(page, seal);
	}
}

/** The reader's position may go right up to a change that waits, and no further. */
function holdPosition(page: Building, seal: Seal): void {
	if (page.heldBack) return;
	if (!page.lookAhead) markPlace(page, seal);
	page.heldBack = true;
}

/** Covers one log entry, with its change if it has one to send. False when the page is full. */
function addEntry(
	page: Building,
	entry: ReplicationOp,
	change: ReplicationOp | undefined,
): boolean {
	page.sent = !!change && !(page.lookAhead && carriesContent(change));
	if (change && page.sent && !addChange(page, change)) {
		page.full = true;
		return false;
	}
	page.place = `${entry.created_at}|${entry.op_id}`;
	page.scanned++;
	return true;
}

export function nextSpacePage(db: Database, request: SpacePageRequest): SpacePage {
	const { scopeId, writer, reader, now = () => performance.now() } = request;
	const filterHash = exchangeFilterHash(db, reader.deviceId);
	const start = readStart(db, request, filterHash);
	if ("answer" in start) return start;
	const stream = spaceStream(scopeId);
	const seal: Seal = (purpose, place) =>
		sealPosition(db, { purpose, stream, writer, reader }, { place, filterHash });
	const logAfter = (place: string, limit: number) =>
		loadReplicationOpsSince(db, place || null, limit, writer.deviceId, scopeId)[0];
	const page: Building = {
		place: start.place,
		lookAhead: start.lookAhead || request.removalsOnly === true,
		ops: [],
		positions: [],
		more: false,
		heldBack: false,
		sealedPlace: null,
		bytes: 0,
		scanned: 0,
		full: false,
		sent: false,
		passed: new Set(),
	};
	const deadline = now() + SPACE_PAGE_MS;
	let entries: ReplicationOp[];
	do {
		entries = logAfter(page.place, Math.min(WINDOW, SPACE_SCAN_LIMIT - page.scanned));
		addWindow(db, request, page, { entries, seal });
	} while (entries.length && !page.full && page.scanned < SPACE_SCAN_LIMIT && now() < deadline);
	markPlace(page, seal);
	// Before a position past them goes out. When this fails, none does.
	notePassedProjects(db, scopeId, page.passed);
	const { ops, positions, heldBack } = page;
	const more = page.full || logAfter(page.place, 1).length > 0;
	return { answer: "page", ops, positions, more, heldBack };
}
