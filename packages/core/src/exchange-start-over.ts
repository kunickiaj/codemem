import type { Database } from "./db.js";
import { exchangeFilterHash, SPACE_PAGE_BYTES } from "./exchange-page.js";
import { notePassedProjects } from "./exchange-passed.js";
import { spaceStream } from "./exchange-positions.js";
import {
	checkOthersMark,
	checkSpacePosition,
	openSnapshotCursor,
	type PositionAnswer,
	type PositionBinding,
	readPrunedThrough,
	sealPosition,
	sealSnapshotCursor,
} from "./exchange-sealed-position.js";
import { CHANNEL_MAX_ENTRY_BYTES, replyStatementsThatFit } from "./sync-entry-size.js";
import {
	getSyncResetState,
	isSnapshotWithheld,
	loadMemorySnapshotPageForPeer,
} from "./sync-replication.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { SyncMemorySnapshotItem } from "./types.js";

/*
 * What the writer of a log does for a reader that starts over in a Space. The reader gets a mark at
 * the end of the log, reads the removals that are still in it, then the stored rows in pages, and
 * goes on from the mark. The writer keeps nothing about a start over but how often one was asked
 * for. Nothing outside tests calls this yet.
 */

/** How many times in a day one device may start over in one Space. */
export const STARTS_PER_DAY = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How far a clock may be set back and the starts made before still count. */
const CLOCK_CORRECTION_MS = 5 * 60 * 1000;
export const SNAPSHOT_PAGE_ITEMS = 100;
/** The most rows that one page looks at, so that asking for a page again can't cost more. */
export const SNAPSHOT_SCAN_ROWS = 2_000;

export interface StartOverRequest {
	scopeId: string;
	writer: PositionBinding["writer"];
	reader: PositionBinding["reader"];
	keysDir?: string;
	/** Sources of an older Space setup that this server was told to hold back. */
	legacySourceScopes?: ReadonlySet<string>;
}

/** The starts given to the device in the Space that still count. */
function recentStarts(db: Database, of: string[], now: Date): string[] {
	const stored = db
		.prepare(`SELECT started_at FROM exchange_starts
			WHERE peer_device_id = ? AND stream = ? AND role = 'writer'`)
		.pluck()
		.get(...of) as string | undefined;
	return (JSON.parse(stored ?? "[]") as string[]).filter((time) => {
		const age = now.getTime() - Date.parse(time);
		return age >= -CLOCK_CORRECTION_MS && age < DAY_MS;
	});
}

/** Whether another start leaves one over here, and so also at the peer, which counts the same. */
export const hasStartsToSpare = (
	db: Database,
	{ peerDeviceId, scopeId, now }: { peerDeviceId: string; scopeId: string; now: Date },
): boolean =>
	recentStarts(db, [peerDeviceId, spaceStream(scopeId)], now).length < STARTS_PER_DAY - 1;

/**
 * Counts one start, unless the device used up its starts for the Space. A small correction of the
 * clock forgets no start. A time further ahead than that doesn't count, so a clock that jumped
 * can't keep a device out for much longer than a day. A refusal writes nothing.
 */
function takeStart(
	db: Database,
	{ peerDeviceId, scopeId, now }: { peerDeviceId: string; scopeId: string; now: Date },
): boolean {
	const of = [peerDeviceId, spaceStream(scopeId)];
	return db
		.transaction(() => {
			const recent = recentStarts(db, of, now);
			if (recent.length >= STARTS_PER_DAY) return false;
			db.prepare(`INSERT INTO exchange_starts (peer_device_id, stream, role, started_at)
				VALUES (?, ?, 'writer', ?)
				ON CONFLICT DO UPDATE SET started_at = excluded.started_at`).run(
				...of,
				JSON.stringify([...recent, now.toISOString()]),
			);
			return true;
		})
		.immediate();
}

/** The last entry that this device wrote in the Space's log, or where the log was pruned to. */
function logEnd(db: Database, { scopeId, writer }: StartOverRequest): string {
	const last = db
		.prepare(`SELECT created_at || '|' || op_id FROM replication_ops
			WHERE scope_id = ? AND device_id = ? ORDER BY created_at DESC, op_id DESC LIMIT 1`)
		.pluck()
		.get(scopeId, writer.deviceId) as string | undefined;
	const pruned = readPrunedThrough(db, scopeId);
	return last && last > pruned ? last : pruned;
}

export type StartAnswer =
	| { answer: "later" }
	| {
			answer: "start";
			/** The position to go on from after the pages. */
			mark: string;
			/** Where reading ahead for the removals begins. */
			removals_from: string;
			page: string;
			/** The rows of other devices. Only a direct connection reads them, also later. */
			others_page: string;
	  };

export function startSpaceOver(
	db: Database,
	request: StartOverRequest,
	{ now }: { now: Date },
): StartAnswer {
	const { scopeId, writer, reader } = request;
	const binding = { writer, reader, stream: spaceStream(scopeId) };
	const filterHash = exchangeFilterHash(db, reader.deviceId);
	return db
		.transaction((): StartAnswer => {
			if (!takeStart(db, { peerDeviceId: reader.deviceId, scopeId, now }))
				return { answer: "later" };
			// The first page would add this row, and then look changed to the check before it goes out.
			getSyncResetState(db, scopeId);
			const seal = (purpose: "position" | "look_ahead", place: string) =>
				sealPosition(db, { ...binding, purpose }, { place, filterHash });
			const mark = seal("position", logEnd(db, request));
			const firstPage = (others: boolean) =>
				sealSnapshotCursor(db, binding, { mark, others, cursor: "" });
			return {
				answer: "start",
				mark,
				removals_from: seal("look_ahead", readPrunedThrough(db, scopeId)),
				page: firstPage(false),
				others_page: firstPage(true),
			};
		})
		.immediate();
}

/** The mark sealed again, and the page that was asked for under it. The reader saves both. */
export interface RenewedPage {
	mark?: string;
	page?: string;
}

export type SnapshotAnswer =
	| Exclude<PositionAnswer, { answer: "good" }>
	/** The content of the Space waits. The reader keeps its page and asks again. */
	| ({ answer: "wait" } & RenewedPage)
	| ({
			answer: "snapshot_page";
			items: SyncMemorySnapshotItem[];
			next: string | null;
	  } & RenewedPage);

/** What today's snapshot would give the peer, one page at a time. */
export function nextSnapshotPage(
	db: Database,
	request: StartOverRequest & {
		mark: string;
		page: string;
		others: boolean;
		/** A writer leaves out a memory that it can't send, so its page holds one of any size. */
		anySize?: boolean;
	},
): SnapshotAnswer {
	const { scopeId, writer, reader, mark, others, keysDir, legacySourceScopes } = request;
	const filterHash = exchangeFilterHash(db, reader.deviceId);
	const check = others ? checkOthersMark : checkSpacePosition;
	const checked = check(db, { scopeId, writer, reader, filterHash }, mark);
	if (checked.answer !== "good") return checked;
	const binding = { writer, reader, stream: spaceStream(scopeId) };
	const opened = openSnapshotCursor(db, binding, { sealed: request.page, mark, others });
	if (opened === "foreign") return { answer: "bad_position" };
	if (opened === "lost") return { answer: "start_over", reason: "restored" };
	const { cursor } = opened;
	// From here on, every token goes under the mark as this device would seal it now.
	const current = checked.fresh ?? mark;
	const under = (place: string) =>
		sealSnapshotCursor(db, binding, { mark: current, others, cursor: place });
	const renewed: RenewedPage = checked.fresh ? { mark: current, page: under(cursor) } : {};
	// An empty page would tell the reader that it has everything.
	if (isSnapshotWithheld(db, scopeId, reader.deviceId)) return { answer: "wait", ...renewed };
	const boundary = getSyncResetState(db, scopeId);
	const passed = new Set<string>();
	try {
		const { items, nextPageToken } = loadMemorySnapshotPageForPeer(db, {
			scopeId,
			peerDeviceId: reader.deviceId,
			localDeviceId: writer.deviceId,
			authors: others ? "others" : "local",
			generation: boundary.generation,
			snapshotId: boundary.snapshot_id,
			baselineCursor: boundary.baseline_cursor,
			pageToken: cursor || null,
			limit: SNAPSHOT_PAGE_ITEMS,
			maxBytes: SPACE_PAGE_BYTES,
			maxEntryBytes: request.anySize ? undefined : CHANNEL_MAX_ENTRY_BYTES,
			projectMoveEvidence: true,
			maxScanRows: SNAPSHOT_SCAN_ROWS,
			// A held source can't be admitted here, so the loader pauses it: the answer is `wait`.
			legacySourceCutoff: legacySourceScopes && { scopeIds: legacySourceScopes },
			keysDir,
			onProjectPassed: (project) => passed.add(project),
		});
		// Before the page and its token go out. The mark is past these rows' changes, so only the
		// list brings them once a record names the Space. When this fails, nothing goes.
		notePassedProjects(db, scopeId, passed);
		return {
			answer: "snapshot_page",
			items: replyStatementsThatFit(items, CHANNEL_MAX_ENTRY_BYTES),
			next: nextPageToken ? under(nextPageToken) : null,
			...renewed,
		};
	} catch (error) {
		if (error instanceof TransferPausedError) return { answer: "wait", ...renewed };
		throw error;
	}
}
