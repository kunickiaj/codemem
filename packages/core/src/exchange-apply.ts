import type { Database } from "./db.js";
import {
	APPLY_RETRY_MS,
	clearExchangeFailures,
	countExchangeFailure,
	forgetPassedFailures,
	settleExchangeFailures,
} from "./exchange-failures.js";
import { type PagePosition, SPACE_PAGE_LIMIT, type SpacePageContent } from "./exchange-page.js";
import {
	askToGoBack,
	ExchangePositionRefusedError,
	type ExchangeProgress,
	type ExchangeReading,
	goBackToPosition,
	saveExchangeProgress,
} from "./exchange-positions.js";
import { copiesStateWhenSkipped } from "./exchange-skipped.js";
import {
	countExchangeWaiting,
	noteExchangeWaiting,
	readExchangeWaiting,
	settleExchangeWaiting,
} from "./exchange-waiting.js";
import { loggedOpId, sentOpId } from "./logged-op-id.js";
import { isProjectScopeWithdrawn } from "./project-scope-withdrawal.js";
import {
	PROJECT_SPACE_RECHECK_ERROR,
	PROJECT_SPACE_UNCONFIRMED_ERROR,
} from "./project-space-send.js";
import type { SecretScanner } from "./secret-scanner.js";
import {
	ACCESS_CLEANUP_OP_TYPE,
	type ApplyReplicationOpsOptions,
	type ApplyResult,
	applyReplicationOps,
	filterReceivedOps,
	type InboundScopeRejection,
} from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";
import {
	noteUnappliedOp,
	recordingUnappliedWithin,
	type UnappliedReason,
} from "./unapplied-changes.js";
import { unappliedOutcome } from "./unapplied-outcome.js";

/*
 * Applies one page of a Space's changes that a peer sent, and saves how far it got. It is applied in
 * batches, each in one transaction with the position, so that the Viewer is answered in between. A
 * change that can't be stored yet is noted, and the position stays in front of it. What may be
 * stored is decided by the same code as today's pull. Nothing outside tests calls this yet.
 */

/** The page has places to go on from after every so many changes. A batch is a whole number of them. */
const FIRST_BATCH = 20;
const BATCH_STEP = 10;
/**
 * A batch grows while it takes less than this, and shrinks when it takes longer. On slow cores, this
 * keeps the longest wait of a Viewer request under 500 ms, and catching up takes the same time.
 */
export const APPLY_BATCH_MS = 50;
/** Reading ahead returns to the position when an entry wasn't tried for this long. */
export const GO_BACK_AFTER_MS = 24 * 60 * 60_000;

/** A change that waits for a person to pick one of several stored copies. */
const waitsForACopy = (reason: UnappliedReason) => unappliedOutcome(reason) === "waits";
/** The change types an apply stores. It passes any other without storing or logging it. */
const APPLIED_TYPES = new Set<string>(["upsert", "delete", "reassign_scope", "access_cleanup"]);
/** Rejections that no later pass would answer differently, for a copy in another Space. */
const NOT_SHARED = new Set<string>(["sender_not_member", "receiver_not_member"]);
/** Errors that say that this device can't tell yet, not that the change is bad. */
const MISSING_INFORMATION = [
	PROJECT_SPACE_UNCONFIRMED_ERROR,
	PROJECT_SPACE_RECHECK_ERROR,
	"transfer_paused",
];
/** Errors that come from the computer or the database file, whatever the change holds. */
const DEVICE_FAILURE =
	/database is locked|database table is locked|database is busy|database or disk is full|out of memory|disk i\/o error|readonly database|unable to open database|ENOSPC|SQLITE_(BUSY|LOCKED|FULL|NOMEM|IOERR|READONLY|CANTOPEN)/i;

/** How many changes the next batch takes. Keep one per pass. */
export interface ApplyPace {
	batch: number;
}

export const newApplyPace = (): ApplyPace => ({ batch: FIRST_BATCH });

export interface SpacePageToApply {
	/** What `openExchangeStream` gave for the peer's stream of this Space. */
	reading: ExchangeReading;
	page: Pick<SpacePageContent, "ops" | "positions">;
	localDeviceId: string;
	/** As for changes pulled from this peer in this Space. */
	options: ApplyReplicationOpsOptions;
	scanner?: SecretScanner;
	pace: ApplyPace;
	/**
	 * The removals that a start over reads before the rows. The reading then stays in front of one
	 * that waits, because the position goes past it once the rows are in. One that waits for a
	 * person doesn't hold it: it is listed, and its row is left out.
	 */
	startingOver?: boolean;
	/** A clock in milliseconds, for the batch size. */
	now?: () => number;
	/** Asked in every transaction. When it says no, the rest of the page is neither applied nor passed. */
	admit?: () => boolean;
	/** Filled as each batch is stored, for a caller that needs it also when the page ends in an error. */
	vectorWork?: VectorWork;
}

/** The memories whose vectors have to be made, and those whose vectors have to go. */
export interface VectorWork {
	upsertMemoryIds: number[];
	deletedMemoryIds: number[];
}

/** Why a page stopped before its end. Nothing behind that change was stored. */
export type PageStop =
	/** This device no longer takes the page, as when access or the Space's Project ended here. */
	| "refused"
	/** No more changes can be noted as waiting, so reading must not go past this one. */
	| "list_full"
	/** The computer or the database failed. The next pass tries again. */
	| "device_failed";

export interface AppliedSpacePage {
	/** What saving the next page needs. */
	reading: ExchangeReading;
	applied: number;
	upsertMemoryIds: number[];
	deletedMemoryIds: number[];
	stopped: PageStop | null;
}

interface PageRun extends AppliedSpacePage {
	input: SpacePageToApply;
	/** Where the first change is that isn't stored or decided. The position stays in front of it. */
	unsettled: number;
}

interface Batch {
	/** The first change and the one behind the last. */
	from: number;
	to: number;
	/** The places that lie in the batch. */
	places: PagePosition[];
}

/** What one batch did. It counts only once its transaction is stored. */
interface BatchResult {
	reading: ExchangeReading;
	unsettled: number;
	applied: number;
	upsertMemoryIds: number[];
	deletedMemoryIds: number[];
	stopped: PageStop | null;
	/** The change that stopped the page. Nothing behind it was looked at. */
	stoppedAt: number;
}

const spaceOf = ({ stream }: ExchangeReading): string => stream.slice("space:".length);

const waitingKey = ({ peerDeviceId, stream }: ExchangeReading, op: ReplicationOp) => ({
	peerDeviceId,
	stream,
	memoryKey: op.entity_id,
});

/** Refuses a page that no writer of this Space's log builds, before any of it is applied. */
function checkPage({ reading, page: { ops, positions } }: SpacePageToApply): void {
	const { peerDeviceId } = reading;
	// A cleanup notice removes from the Space that its payload names. It has its own request.
	const own = (op: ReplicationOp) =>
		op.op_type !== ACCESS_CLEANUP_OP_TYPE &&
		op.device_id === peerDeviceId &&
		op.clock_device_id === peerDeviceId &&
		op.scope_id === spaceOf(reading);
	let after = 0;
	const inOrder = positions.every((place) => {
		const fits = Number.isSafeInteger(place.after) && place.after >= after;
		after = place.after;
		const known = place.kind === "position" || place.kind === "look_ahead";
		return fits && known && typeof place.value === "string" && place.value !== "";
	});
	// What happened to a change is told by its ID.
	const distinct = new Set(ops.map((op) => op.op_id)).size === ops.length;
	if (
		ops.length > SPACE_PAGE_LIMIT ||
		!ops.every(own) ||
		!distinct ||
		!inOrder ||
		after > ops.length
	)
		throw new Error("exchange_space_page_invalid");
}

const sameChange = ({ peerDeviceId }: ExchangeReading, opId: string, op: ReplicationOp) =>
	sentOpId(opId, peerDeviceId) === sentOpId(op.op_id, peerDeviceId);

/** A change that an earlier one in this stream holds up, or that failed only a moment ago. */
function isHeld(db: Database, reading: ExchangeReading, op: ReplicationOp): boolean {
	const waiting = readExchangeWaiting(db, waitingKey(reading, op));
	// An applied change stays applied. It can't overtake the one that waits.
	if (!waiting || loggedOpId(db, op).logged) return false;
	if (!sameChange(reading, waiting.opId, op)) return true;
	const age = Date.now() - Date.parse(waiting.triedAt);
	// A time ahead of the clock, which was set back since, doesn't hold the change.
	return waiting.reason === "apply_failed" && age >= 0 && age < APPLY_RETRY_MS;
}

/** Splits the changes so that no part names a memory twice. */
function distinctMemories(ops: readonly ReplicationOp[]): ReplicationOp[][] {
	const parts: ReplicationOp[][] = [];
	let part: ReplicationOp[] = [];
	let named = new Set<string>();
	for (const op of ops) {
		if (named.has(op.entity_id)) {
			parts.push(part);
			part = [];
			named = new Set();
		}
		part.push(op);
		named.add(op.entity_id);
	}
	if (part.length) parts.push(part);
	return parts;
}

interface Decision {
	/** Why the change waits, or null when it is stored or decided. */
	waits: string | null;
	/** Set for a decided change that nothing has listed yet. */
	leftOut?: UnappliedReason;
}

/** What happened to one change of an apply. */
function decisionOf(
	db: Database,
	op: ReplicationOp,
	{ errors }: ApplyResult,
	skipped: Map<string, UnappliedReason>,
): Decision | "device_failed" {
	const reason = skipped.get(op.op_id);
	// Stored under one name, which is the one that status knows.
	if (reason && waitsForACopy(reason)) return { waits: "two_copies" };
	// The apply reports this one without listing it. It lists the others that it leaves out.
	if (reason === "copy_in_unshared_space") return { waits: null, leftOut: reason };
	const prefix = `op ${op.op_id}: `;
	const error = errors.find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
	if (error === undefined && !APPLIED_TYPES.has(op.op_type))
		return { waits: null, leftOut: "unreadable" };
	// A change that can never be read is logged with its error, so that it isn't tried again.
	if (error === undefined || loggedOpId(db, op).logged) return { waits: null };
	return failureDecision(error);
}

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export function failureDecision(error: string): Decision | "device_failed" {
	if (DEVICE_FAILURE.test(error)) return "device_failed";
	const missing = MISSING_INFORMATION.some((code) => error.includes(code));
	return { waits: missing ? "missing_information" : "apply_failed" };
}

/** A change that waited is decided, so what was left out behind it has to be read again. */
function endWait(db: Database, reading: ExchangeReading, op: ReplicationOp): void {
	const key = waitingKey(reading, op);
	const waiting = readExchangeWaiting(db, key);
	if (!waiting || !sameChange(reading, waiting.opId, op)) return;
	settleExchangeWaiting(db, key);
	if (countExchangeWaiting(db, reading) > 0) askToGoBack(db, reading);
}

function noteLeftOut(
	db: Database,
	{ reading, options }: SpacePageToApply,
	op: ReplicationOp,
	reason: UnappliedReason,
): void {
	const source = {
		peerDeviceId: reading.peerDeviceId,
		admittedPairing: options.admittedPairing,
		stream: spaceOf(reading),
		path: "pull" as const,
	};
	noteUnappliedOp(db, source, op, reason);
}

/**
 * Notes or ends the wait of one change. A change that failed too often is listed and ends its
 * wait. "full" means that it couldn't be noted.
 */
function record(
	db: Database,
	input: SpacePageToApply,
	op: ReplicationOp,
	{ waits, leftOut }: Decision,
): "settled" | "waits" | "full" {
	const { reading } = input;
	const givenUp = waits === "apply_failed" && countExchangeFailure(db, reading, op, Date.now());
	const listed = givenUp ? "failed_repeatedly" : leftOut;
	if (listed) noteLeftOut(db, input, op, listed);
	if (waits === null || givenUp) {
		// The count of one that is given up stays until the position is past it.
		if (!givenUp) settleExchangeFailures(db, reading, op);
		endWait(db, reading, op);
		return "settled";
	}
	const change = { ...waitingKey(reading, op), opId: op.op_id, opType: op.op_type, reason: waits };
	return noteExchangeWaiting(db, change) === "noted" ? "waits" : "full";
}

/** One batch while it is being applied. */
interface Applying {
	input: SpacePageToApply;
	result: BatchResult;
	indexOf: (op: ReplicationOp) => number;
}

function stop(result: BatchResult, why: PageStop, at: number): void {
	result.stopped = why;
	result.stoppedAt = at;
	result.unsettled = Math.min(result.unsettled, at);
}

/** Whether the reading has to stay in front of a change that waits for this reason. */
const holds = ({ startingOver }: SpacePageToApply, reason: string | undefined): boolean =>
	!(startingOver && reason === "two_copies");

/** Records what happened to one change. False when the page has to stop at it. */
function settle(
	db: Database,
	{ input, result, indexOf }: Applying,
	op: ReplicationOp,
	decision: Decision | "device_failed",
): boolean {
	const recorded = decision === "device_failed" ? decision : record(db, input, op, decision);
	if (recorded === "settled") return true;
	if (recorded === "waits") {
		if (holds(input, (decision as Decision).waits ?? undefined))
			result.unsettled = Math.min(result.unsettled, indexOf(op));
		return true;
	}
	stop(result, recorded === "full" ? "list_full" : recorded, indexOf(op));
	return false;
}

/**
 * A change that would touch a copy in a Space that isn't shared with the sender is left out and
 * listed, and the rest is applied. A rejection that is about the page's own Space stops the page.
 */
function setAsideRejected(
	db: Database,
	applying: Applying,
	ops: ReplicationOp[],
	rejections: InboundScopeRejection[],
): ReplicationOp[] | null {
	const { input } = applying;
	const space = spaceOf(input.reading);
	const elsewhere = rejections.every(({ scope_id }) => scope_id !== null && scope_id !== space);
	if (!elsewhere || !rejections.length) return null;
	const rejected = new Map(rejections.map(({ op_id, reason }) => [op_id, reason]));
	for (const op of ops) {
		const reason = rejected.get(op.op_id);
		if (reason === undefined) continue;
		const decision: Decision = NOT_SHARED.has(reason)
			? { waits: null, leftOut: "copy_in_unshared_space" }
			: { waits: "missing_information" };
		if (!settle(db, applying, op, decision)) break;
	}
	return ops.filter((op) => !rejected.has(op.op_id));
}

/** The receiving rules refused the page, as when access to the Space ended. Counts go with it. */
function refuse(db: Database, { input, result, indexOf }: Applying, op: ReplicationOp): void {
	clearExchangeFailures(db, input.reading);
	stop(result, "refused", indexOf(op));
}

/** Applies changes of different memories and records what waits. Call inside the batch's transaction. */
function applyOpen(db: Database, applying: Applying, open: ReplicationOp[]): void {
	const { input, result } = applying;
	if (!open.length || result.stopped) return;
	const { reading, localDeviceId, scanner, options } = input;
	const skipped = new Map<string, UnappliedReason>();
	const applied = applyReplicationOps(db, open, localDeviceId, scanner, {
		...options,
		unappliedStream: spaceOf(reading),
		onUnapplied: (reason, op) => skipped.set(op.op_id, reason),
	});
	if (applied.rejected > 0) {
		const rest = setAsideRejected(db, applying, open, applied.rejections);
		// A set that doesn't get smaller would be rejected again.
		if (rest && rest.length < open.length) applyOpen(db, applying, rest);
		else refuse(db, applying, open[0] as ReplicationOp);
		return;
	}
	result.applied += applied.applied;
	result.upsertMemoryIds.push(...applied.vectorWork.upsertMemoryIds);
	result.deletedMemoryIds.push(...applied.vectorWork.deleteMemoryIds);
	for (const op of open) {
		if (!settle(db, applying, op, decisionOf(db, op, applied, skipped))) return;
	}
}

/**
 * What this device's own filter takes from the peer, asked as for a push. The changes of a page
 * and the rows of a start over are both asked here.
 */
export function takenFromPeer(
	db: Database,
	{ reading, localDeviceId }: Pick<SpacePageToApply, "reading" | "localDeviceId">,
	ops: ReplicationOp[],
): ReplicationOp[] {
	const sender = { peerDeviceId: reading.peerDeviceId, localDeviceId, supportsReassignScope: true };
	return filterReceivedOps(db, ops, sender).allowed;
}

/**
 * The changes that the filter takes. What it refuses is refused for good, so it is decided and the
 * position passes it.
 */
function receivable(db: Database, applying: Applying, ops: ReplicationOp[]): ReplicationOp[] {
	const allowed = takenFromPeer(db, applying.input, ops);
	const taken = new Set(allowed);
	for (const op of ops) if (!taken.has(op)) settle(db, applying, op, { waits: null });
	return allowed;
}

/** Leaves the changes that are held back, and applies the others. */
function applyPart(db: Database, applying: Applying, ops: ReplicationOp[]): void {
	const { input, result, indexOf } = applying;
	const held = new Set(ops.filter((op) => isHeld(db, input.reading, op)));
	for (const op of held) {
		const reason = readExchangeWaiting(db, waitingKey(input.reading, op))?.reason;
		if (holds(input, reason)) result.unsettled = Math.min(result.unsettled, indexOf(op));
	}
	const open = ops.filter((op) => !held.has(op));
	applyOpen(db, applying, receivable(db, applying, open));
}

/** What the batch's places change. A `position` place counts only in front of an unsettled change. */
function progressOf(
	db: Database,
	{ reading, input }: PageRun,
	{ places }: Batch,
	{ unsettled, stoppedAt }: BatchResult,
): Partial<ExchangeProgress> {
	const reached = places.filter((place) => place.after <= stoppedAt);
	const position = reached.findLast(
		(place) => place.kind === "position" && place.after <= unsettled,
	)?.value;
	const lookAhead = reached.findLast(
		(place) => place.kind === "look_ahead" && (!input.startingOver || place.after <= unsettled),
	)?.value;
	const to: Partial<ExchangeProgress> = {};
	if (position !== undefined) to.position = position;
	if (lookAhead !== undefined) to.lookAhead = lookAhead;
	// With nothing waiting, there is nothing to read ahead of.
	else if (position !== undefined && countExchangeWaiting(db, reading) === 0) to.lookAhead = null;
	return to;
}

const emptyResult = ({ reading, unsettled }: PageRun): BatchResult => ({
	reading,
	unsettled,
	applied: 0,
	upsertMemoryIds: [],
	deletedMemoryIds: [],
	stopped: null,
	stoppedAt: Number.POSITIVE_INFINITY,
});

/**
 * Saves how far the batch got. Saving also checks that this device may still store what the peer
 * sent.
 */
function saveBatch(db: Database, run: PageRun, batch: Batch, result: BatchResult): void {
	const to = progressOf(db, run, batch, result);
	result.reading = saveExchangeProgress(db, run.reading, to);
	const { ops, positions } = run.input.page;
	const saved = positions.find((place) => place.value === to.position);
	if (saved) forgetPassedFailures(db, run.reading, ops.slice(0, saved.after));
}

/**
 * One transaction for a batch: its changes, what waits, what is listed as left out and the
 * position. Nothing of it is stored when the list can't be written. A removal of a start over that
 * waits for a person is listed too, because the position goes past it.
 */
const inBatch = <T>(db: Database, input: SpacePageToApply, work: () => T): T => {
	const isWaiting = input.startingOver ? () => false : waitsForACopy;
	const sender = input.options.inboundScopeValidation;
	const copiesState = sender
		? copiesStateWhenSkipped(db, { reading: input.reading, sender })
		: undefined;
	return db
		.transaction(() => recordingUnappliedWithin(db, work, { isWaiting, copiesState }))
		.immediate();
};

/** Applies one batch and saves how far it got. */
function applyBatch(db: Database, run: PageRun, batch: Batch): BatchResult {
	const { input } = run;
	const { ops } = input.page;
	const changes = ops.slice(batch.from, batch.to);
	const indexOf = (op: ReplicationOp) => batch.from + changes.indexOf(op);
	return inBatch(db, input, () => {
		const result = emptyResult(run);
		// Withdrawn since the page was asked for. Its changes are neither applied nor passed.
		if (isProjectScopeWithdrawn(db, spaceOf(run.reading))) {
			refuse(db, { input, result, indexOf: () => batch.from }, changes[0] as ReplicationOp);
			return result;
		}
		if (input.admit && !input.admit()) {
			stop(result, "refused", batch.from);
			return result;
		}
		for (const part of distinctMemories(changes)) {
			applyPart(db, { input, result, indexOf }, part);
			if (result.stopped) break;
		}
		saveBatch(db, run, batch, result);
		return result;
	});
}

/** Notes a change whose apply threw, so that the changes behind it can still be applied. */
function noteThrown(db: Database, run: PageRun, batch: Batch, error: unknown): BatchResult {
	const op = run.input.page.ops[batch.from] as ReplicationOp;
	const decision = failureDecision(messageOf(error)) as Decision;
	const input = { ...run.input, reading: run.reading };
	return inBatch(db, input, () => {
		const result = emptyResult(run);
		const recorded = record(db, input, op, decision);
		// A change that was given up doesn't hold the position any more.
		if (recorded !== "settled") result.unsettled = Math.min(run.unsettled, batch.from);
		if (recorded === "full") stop(result, "list_full", batch.from);
		saveBatch(db, run, batch, result);
		return result;
	});
}

function take(run: PageRun, result: BatchResult): void {
	run.reading = result.reading;
	run.unsettled = result.unsettled;
	run.applied += result.applied;
	run.upsertMemoryIds.push(...result.upsertMemoryIds);
	run.deletedMemoryIds.push(...result.deletedMemoryIds);
	run.stopped = result.stopped;
}

/** The batch as single changes, each with the places that lie right behind it. */
function singles({ from, to, places }: Batch): Batch[] {
	return Array.from({ length: to - from }, (_, index) => {
		const at = from + index;
		const behind = places.filter(
			(place) => place.after === at + 1 || (index === 0 && place.after <= at),
		);
		return { from: at, to: at + 1, places: behind };
	});
}

/**
 * A batch that throws is applied again change by change, so that everything in front of the change
 * that fails is stored.
 */
function runBatch(db: Database, run: PageRun, batch: Batch): void {
	try {
		take(run, applyBatch(db, run, batch));
		return;
	} catch (error) {
		// The computer's own failures end the page. What was stored before stays.
		if (error instanceof ExchangePositionRefusedError || DEVICE_FAILURE.test(messageOf(error)))
			throw error;
		if (batch.to - batch.from <= 1) {
			if (batch.to === batch.from) throw error;
			take(run, noteThrown(db, run, batch, error));
			return;
		}
	}
	for (const single of singles(batch)) {
		runBatch(db, run, single);
		if (run.stopped) return;
	}
}

/** The next batch of about `size` changes, up to a place where the reader can stop. */
function batchAt(
	{ ops, positions }: SpacePageToApply["page"],
	from: number,
	taken: number,
	size: number,
) {
	const end = positions.find((place) => place.after >= from + size)?.after ?? ops.length;
	const places = positions.slice(taken).filter((place) => place.after <= end);
	return { from, to: end, places };
}

function adjust(pace: ApplyPace, milliseconds: number): void {
	if (milliseconds < APPLY_BATCH_MS)
		pace.batch = Math.min(SPACE_PAGE_LIMIT, pace.batch + BATCH_STEP);
	else pace.batch = Math.max(BATCH_STEP, Math.floor(pace.batch / 2 / BATCH_STEP) * BATCH_STEP);
}

/** Lets requests that wait for this thread be answered. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Applies a page in batches. It throws `ExchangePositionRefusedError` when the pairing changed, the
 * positions were forgotten or another page was saved in between, and `exchange_space_page_invalid`
 * for a page that isn't one, and passes on a failure of the computer or the database. Batches that
 * were stored before stay.
 */
export async function applySpacePage(
	db: Database,
	input: SpacePageToApply,
): Promise<AppliedSpacePage> {
	checkPage(input);
	const { page, pace, now = () => performance.now() } = input;
	const work = input.vectorWork ?? { upsertMemoryIds: [], deletedMemoryIds: [] };
	const run: PageRun = {
		input,
		reading: input.reading,
		unsettled: page.ops.length,
		applied: 0,
		upsertMemoryIds: work.upsertMemoryIds,
		deletedMemoryIds: work.deletedMemoryIds,
		stopped: null,
	};
	let from = 0;
	let taken = 0;
	do {
		const batch = batchAt(page, from, taken, pace.batch);
		const started = now();
		runBatch(db, run, batch);
		adjust(pace, now() - started);
		from = batch.to;
		taken += batch.places.length;
		if (from < page.ops.length && !run.stopped) await nextTurn();
	} while (from < page.ops.length && !run.stopped);
	const { reading, applied, upsertMemoryIds, deletedMemoryIds, stopped } = run;
	return { reading, applied, upsertMemoryIds, deletedMemoryIds, stopped };
}

/**
 * Returns reading ahead to the position, so that everything that waits is tried again in the order
 * of the log. It does when a waiting change was stored since, or an entry wasn't tried for a day.
 * Call it when reading ahead has reached the end of the log. True when it went back.
 */
export function goBackIfDue(
	db: Database,
	{ peerDeviceId, stream }: Pick<ExchangeReading, "peerDeviceId" | "stream">,
	now = Date.now(),
): boolean {
	const due = db
		.prepare(`SELECT 1 FROM exchange_positions
				WHERE peer_device_id = @peerDeviceId AND stream = @stream AND go_back = 1
			UNION ALL SELECT 1 FROM exchange_waiting
				WHERE peer_device_id = @peerDeviceId AND stream = @stream AND tried_at <= @dayAgo`)
		.get({ peerDeviceId, stream, dayAgo: new Date(now - GO_BACK_AFTER_MS).toISOString() });
	if (!due) return false;
	return goBackToPosition(db, { peerDeviceId, stream });
}
