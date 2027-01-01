import { type Database, fromJson } from "./db.js";
import { failureDecision, takenFromPeer } from "./exchange-apply.js";
import { countExchangeFailure, forgetPassedFailures } from "./exchange-failures.js";
import {
	ExchangePositionRefusedError,
	type ExchangeReading,
	isReadAgain,
} from "./exchange-positions.js";
import { copiesStateWhenSkipped, passesListedDeletion } from "./exchange-skipped.js";
import { saveRowsPage } from "./exchange-start-reading.js";
import { hasExchangeWaiting } from "./exchange-waiting.js";
import { projectMoveDeletionEvidence } from "./project-move-deletion-evidence.js";
import { rereadProjectSpaces } from "./project-space-sync-refresh.js";
import type { SecretScanner } from "./secret-scanner.js";
import {
	type BootstrapApplicationOptions,
	type BootstrapResult,
	isReadableItem,
	mergeBootstrapSnapshot,
	SnapshotRecordsOutdatedError,
} from "./sync-bootstrap.js";
import type { ReplicationOp, SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";
import { noteUnappliedSnapshotItem, recordingUnappliedWithin } from "./unapplied-changes.js";

/*
 * Stores a page of the rows that a peer sent for a start over, together with where the next page
 * starts. The rows are merged: a copy that the peer doesn't send stays. What may be stored is
 * decided by the same code as today's snapshot, after this device's own filter for the peer. A row
 * that keeps failing is listed and passed, as a change is. Nothing outside tests calls this yet.
 */

export interface RowsPageToApply {
	reading: ExchangeReading;
	localDeviceId: string;
	step: { others: boolean; mark: string };
	/** The peer's `snapshot_page` answer. */
	answer: { items: SyncMemorySnapshotItem[]; next: string | null; mark?: string };
	/** As for a snapshot fetched from this peer in this Space. */
	options: Pick<
		BootstrapApplicationOptions,
		"authorCheck" | "legacySourceInbound" | "recordsReadSinceArrival"
	>;
	scanner?: SecretScanner;
	/** Whether the page came over a direct connection, which also brings rows of other devices. */
	direct: boolean;
	/** Whether this device may still store content of the Space. Asked where it is stored. */
	admit?: () => boolean;
}

export interface AppliedRowsPage {
	/** What saving the next page needs. */
	reading: ExchangeReading;
	applied: number;
	/** Why the page is asked for again, or null when the next one is due. */
	stopped: string | null;
}

/** The merge reads the Space from this. The rest only names a refused snapshot. */
const boundaryOf = ({ stream }: ExchangeReading, mark: string): SyncResetRequired => ({
	reset_required: true,
	reason: "stale_cursor",
	scope_id: stream.slice("space:".length),
	generation: 0,
	snapshot_id: mark,
	baseline_cursor: null,
	retained_floor_cursor: null,
});

const spaceOf = ({ stream }: ExchangeReading) => stream.slice("space:".length);

/** The row as a change, which is what this device's filter and the failure counts read. */
const asChange = (scopeId: string, item: SyncMemorySnapshotItem): ReplicationOp => ({
	...item,
	op_id: `snapshot:${item.entity_id}:${item.clock_rev}:${item.clock_device_id}`,
	entity_type: "memory_item",
	scope_id: scopeId,
	device_id: item.clock_device_id,
	created_at: item.clock_updated_at,
});

/** What a row that takes a memory away is: a deletion, or the old side of a move. */
function inactiveEvidence(db: Database, scopeId: string, item: SyncMemorySnapshotItem) {
	if (item.op_type !== "delete" || !isReadableItem(item)) return null;
	const payload = fromJson(item.payload_json) as {
		metadata_json?: Record<string, unknown>;
		inactive_kind?: unknown;
	};
	return projectMoveDeletionEvidence(db, {
		source: "snapshot",
		key: item.entity_id,
		scopeId,
		origin: null,
		clock: [item.clock_rev, item.clock_updated_at, item.clock_device_id],
		metadata: payload.metadata_json ?? {},
		wireKind: payload.inactive_kind,
	});
}

/** Whether the row is the old side of a move, which a change page takes without asking the filter. */
function isMoveOldSide(db: Database, scopeId: string, item: SyncMemorySnapshotItem): boolean {
	const evidence = inactiveEvidence(db, scopeId, item);
	// As for a change, only a move out of this Space counts.
	return evidence?.kind === "retracted" && evidence.marker?.old_scope_id === scopeId;
}

/**
 * The rows that this device's own filter takes, asked as for a change of a page. A row that it
 * refuses is passed: it isn't stored, listed or counted, and a copy stored here stays as it is.
 * A row that can't be read can't be asked about. The merge lists it and stores nothing for it.
 */
function receivable(
	db: Database,
	input: RowsPageToApply,
	items: SyncMemorySnapshotItem[],
): SyncMemorySnapshotItem[] {
	const scopeId = spaceOf(input.reading);
	const unasked = new Set(
		items.filter((item) => !isReadableItem(item) || isMoveOldSide(db, scopeId, item)),
	);
	const rows = new Map(
		items.map((item) => {
			const change = asChange(scopeId, item);
			// A deletion row carries less than a memory, so it is asked as a change writes it: with no
			// content, which takes the Project of the copy stored here.
			const asked = item.op_type === "delete" ? { ...change, payload_json: null } : change;
			return [asked, item];
		}),
	);
	const asked = [...rows].filter(([, item]) => !unasked.has(item)).map(([change]) => change);
	const taken = new Set(takenFromPeer(db, input, asked).map((op) => rows.get(op)));
	return items.filter((item) => unasked.has(item) || taken.has(item));
}

/** The rows that are left to merge, and what to merge them with. */
interface Merging {
	db: Database;
	input: RowsPageToApply;
	merge: (items: SyncMemorySnapshotItem[]) => BootstrapResult;
}

/** Whether the error is the row's own, so that it counts towards leaving the row out. */
function isRowFailure(error: unknown): boolean {
	if (error instanceof ExchangePositionRefusedError) return false;
	const decision = failureDecision(error instanceof Error ? error.message : String(error));
	return decision !== "device_failed" && decision.waits === "apply_failed";
}

/** True when the row failed often enough to be listed and passed. */
function givenUp({ db, input: { reading } }: Merging, item: SyncMemorySnapshotItem): boolean {
	const stream = spaceOf(reading);
	if (!countExchangeFailure(db, reading, asChange(stream, item), Date.now())) return false;
	const source = { peerDeviceId: reading.peerDeviceId, stream, path: "snapshot" as const };
	noteUnappliedSnapshotItem(db, source, item, "failed_repeatedly");
	return true;
}

/** Merges the rows one by one, so that one that fails doesn't keep the others from being stored. */
function mergeSingly(merging: Merging, items: SyncMemorySnapshotItem[]): BootstrapResult {
	const total: BootstrapResult = { ok: true, applied: 0, deleted: 0 };
	for (const item of items) {
		try {
			const result = merging.merge([item]);
			if (!result.ok) return { ...result, applied: total.applied };
			total.applied += result.applied;
		} catch (error) {
			if (!isRowFailure(error)) throw error;
			if (givenUp(merging, item)) continue;
			total.ok = false;
			total.error = "apply_failed";
		}
	}
	return total;
}

function mergeRows(merging: Merging, items: SyncMemorySnapshotItem[]): BootstrapResult {
	try {
		return merging.merge(items);
	} catch (error) {
		if (!isRowFailure(error)) throw error;
		return mergeSingly(merging, items);
	}
}

/** Who sent the rows, as for a change from the same pairing. No key matches an empty one. */
const senderOf = ({ reading, options }: RowsPageToApply) => ({
	peerDeviceId: reading.peerDeviceId,
	pinnedFingerprint: options.authorCheck?.sender?.fingerprint ?? "",
});

/** Whether the row can be stored only as the peer's own memory. One that can't be read never is. */
const staysThePeers = (peerDeviceId: string, item: SyncMemorySnapshotItem): boolean =>
	!isReadableItem(item) ||
	(fromJson(item.payload_json) as { origin_device_id?: unknown }).origin_device_id === peerDeviceId;

/**
 * Refuses, before any of it is applied, a page with a row that its connection may not bring. Rows of
 * other devices come only over a direct connection, whatever the peer calls the page.
 */
function checked(input: RowsPageToApply): RowsPageToApply {
	const { direct, answer, reading } = input;
	if (!direct && !answer.items.every((item) => staysThePeers(reading.peerDeviceId, item)))
		throw new Error("exchange_rows_page_invalid");
	return input;
}

export function applyRowsPage(db: Database, input: RowsPageToApply): AppliedRowsPage {
	const { reading, step, answer, options, scanner, localDeviceId } = checked(input);
	const { peerDeviceId, stream } = reading;
	const { next, mark } = answer;
	const from = { reading, sender: senderOf(input) };
	let applied = 0;
	let stopped: string | null = null;
	const merge = () => {
		if (input.admit && !input.admit()) throw new ExchangePositionRefusedError();
		const readAgain = isReadAgain(db, reading, step);
		const unheld = answer.items.filter((item) => {
			// A removal that waits for a person was read before this row, so the row would undo it.
			if (hasExchangeWaiting(db, { peerDeviceId, stream, memoryKey: item.entity_id })) return false;
			if (!readAgain) return true;
			const says = inactiveEvidence(db, spaceOf(reading), item)?.kind;
			// The old side of a move is no deletion, so it is always taken.
			if (!says || says === "retracted") return true;
			const change = asChange(spaceOf(reading), item);
			return !passesListedDeletion(db, from, { item, says, change, localDeviceId });
		});
		const items = receivable(db, input, unheld);
		const boundary = boundaryOf(reading, step.mark);
		const settings = {
			...options,
			cursorPolicy: "preserve" as const,
			rereadsBlockedDeletions: true,
			vectorCatchUp: next === null ? ("full" as const) : ("defer" as const),
		};
		const mergeInto = (rows: SyncMemorySnapshotItem[]) =>
			mergeBootstrapSnapshot(db, peerDeviceId, rows, boundary, scanner, settings);
		const result = mergeRows({ db, input, merge: mergeInto }, items);
		applied = result.applied;
		if (!result.ok) stopped = result.error ?? "snapshot_not_applied";
		// The page is passed, so none of its rows is asked for again.
		else {
			const passed = answer.items.map((item) => asChange(spaceOf(reading), item));
			forgetPassedFailures(db, reading, passed);
		}
		return result.ok;
	};
	const saved = saveRowsPage(db, reading, { step, next, mark }, () =>
		recordingUnappliedWithin(db, merge, {
			isWaiting: () => false,
			copiesState: copiesStateWhenSkipped(db, from),
		}),
	);
	return { reading: saved, applied, stopped };
}

const isRow = (value: unknown): value is SyncMemorySnapshotItem =>
	!!value &&
	typeof value === "object" &&
	typeof (value as { entity_id?: unknown }).entity_id === "string" &&
	(value as { entity_id: string }).entity_id !== "";

/** The rows of a page as a peer sends them, or null when it isn't one. */
export function readRowsPage(fields: Record<string, unknown>): RowsPageToApply["answer"] | null {
	const { items, next, mark } = fields;
	const isPlace = (value: unknown): value is string => typeof value === "string" && value !== "";
	if (!Array.isArray(items) || !items.every(isRow)) return null;
	if (!(next === null || isPlace(next)) || !(mark === undefined || isPlace(mark))) return null;
	return { items, next, mark };
}

/**
 * Stores the rows. When this device's Project records refuse one, they are read again and the rows
 * are asked once more. `mayRead` is asked first, because a peer decides how often that happens.
 */
export async function applyRowsPageWithCurrentRecords(
	db: Database,
	input: RowsPageToApply,
	{ keysDir, mayRead = () => true }: { keysDir?: string; mayRead?: () => boolean },
): Promise<AppliedRowsPage> {
	try {
		return applyRowsPage(db, input);
	} catch (error) {
		if (!(error instanceof SnapshotRecordsOutdatedError) || !mayRead()) throw error;
		const recordsReadSinceArrival = await rereadProjectSpaces(db, { keysDir });
		if (!recordsReadSinceArrival) throw error;
		const options = { ...input.options, recordsReadSinceArrival };
		return applyRowsPage(db, { ...input, options });
	}
}
