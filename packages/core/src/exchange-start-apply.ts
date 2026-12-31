import type { Database } from "./db.js";
import type { ExchangeReading } from "./exchange-positions.js";
import { saveRowsPage } from "./exchange-start-reading.js";
import { hasExchangeWaiting } from "./exchange-waiting.js";
import type { SecretScanner } from "./secret-scanner.js";
import { type BootstrapApplicationOptions, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import type { SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";
import { recordingUnappliedWithin } from "./unapplied-changes.js";

/*
 * Stores a page of the rows that a peer sent for a start over, together with where the next page
 * starts. The rows are merged: a copy that the peer doesn't send stays. What may be stored is
 * decided by the same code as today's snapshot. Nothing outside tests calls this yet.
 */

export interface RowsPageToApply {
	reading: ExchangeReading;
	step: { others: boolean; mark: string };
	/** The peer's `snapshot_page` answer. */
	answer: { items: SyncMemorySnapshotItem[]; next: string | null; mark?: string };
	/** As for a snapshot fetched from this peer in this Space. */
	options: Pick<
		BootstrapApplicationOptions,
		"authorCheck" | "legacySourceInbound" | "recordsReadSinceArrival"
	>;
	scanner?: SecretScanner;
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

export function applyRowsPage(db: Database, input: RowsPageToApply): AppliedRowsPage {
	const { reading, step, answer, options, scanner } = input;
	const { peerDeviceId, stream } = reading;
	const { next, mark } = answer;
	let applied = 0;
	let stopped: string | null = null;
	const merge = () => {
		// A removal that waits for a person was read before this row, so the row would undo it.
		const items = answer.items.filter(
			({ entity_id }) => !hasExchangeWaiting(db, { peerDeviceId, stream, memoryKey: entity_id }),
		);
		const result = mergeBootstrapSnapshot(
			db,
			peerDeviceId,
			items,
			boundaryOf(reading, step.mark),
			scanner,
			{ ...options, cursorPolicy: "preserve", vectorCatchUp: next === null ? "full" : "defer" },
		);
		applied = result.applied;
		if (!result.ok) stopped = result.error ?? "snapshot_not_applied";
		return result.ok;
	};
	const saved = saveRowsPage(db, reading, { step, next, mark }, () =>
		recordingUnappliedWithin(db, merge, { isWaiting: () => false }),
	);
	return { reading: saved, applied, stopped };
}
