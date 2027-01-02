/*
 * Records a removal that arrives as a cleanup notice, so that text of the memory in that Space that
 * isn't newer stays out afterwards, as after a deletion (snapshot-recorded-deletion.ts). It removes
 * no copy, and nothing of it is sent.
 *
 * The log holds this device's own notices and those it took from the device that wrote them. One that
 * waits, or that another device passed on, isn't logged. One that removed nothing is, so each is
 * checked again here. A notice and its record are written in one transaction. The maintenance worker
 * does the same for notices that were applied before this was there, or by an earlier release.
 */
import { setTimeout as sleep } from "node:timers/promises";
import {
	ACCESS_CLEANUP_OP_TYPE,
	accessCleanupTargetsPeer,
	parseAccessCleanupPayload,
} from "./access-cleanup-notice.js";
import type { Database } from "./db.js";
import { localAuthorSourceIds } from "./memory-copy-provenance.js";
import { verifiedMemoryCreator } from "./memory-creation-provenance.js";
import {
	PeriodicRetentionRunner,
	type PeriodicRetentionRunnerOptions,
	type RetentionPassBudget,
	type RetentionPassOutcome,
	startRetentionBudget,
} from "./periodic-retention.js";
import { isShownInSpace, recordDeletionWithoutRow } from "./project-move-deletion-evidence.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./reserved-space-ids.js";
import type { ReplicationOp } from "./types.js";

/** Filed apart from a sender's other records, so that neither kind can push out the other. */
const FILED_UNDER = "notice:";
const BATCH_NOTICES = 100;
const BATCH_PAUSE_MS = 25;

/** The Space whose text the notice keeps out, or null when it keeps out none. */
function removedFrom(db: Database, notice: ReplicationOp, localDeviceId: string): string | null {
	const sender = notice.device_id;
	if (localAuthorSourceIds(db, localDeviceId).includes(sender)) return null;
	if (notice.clock_device_id !== sender) return null;
	if (verifiedMemoryCreator(db, notice.entity_id) !== sender) return null;
	if (!accessCleanupTargetsPeer(notice, localDeviceId)) return null;
	const { cleanup_scope_id: scopeId } = parseAccessCleanupPayload(notice);
	// No other device passes on what is filed in Local only.
	if (!scopeId || scopeId === LOCAL_DEFAULT_SCOPE_ID) return null;
	// The memory was shared there again, or the notice meant another copy.
	return isShownInSpace(db, notice.entity_id, scopeId) ? null : scopeId;
}

/** Call it in a transaction, for a notice that was applied and is in the log. */
export function recordRemovalNotice(
	db: Database,
	{ opId, localDeviceId }: { opId: string; localDeviceId: string },
): void {
	const notice = db
		.prepare("SELECT * FROM replication_ops WHERE op_id = ? AND op_type = ?")
		.get(opId, ACCESS_CLEANUP_OP_TYPE) as ReplicationOp | undefined;
	const scopeId = notice ? removedFrom(db, notice, localDeviceId) : null;
	if (notice && scopeId)
		recordDeletionWithoutRow(db, {
			key: notice.entity_id,
			scopeId,
			clock: [notice.clock_rev, notice.clock_updated_at, notice.clock_device_id],
			sender: `${FILED_UNDER}${notice.device_id}`,
		});
	db.prepare("DELETE FROM removal_notices_to_record WHERE op_id = ?").run(opId);
}

/** The oldest listed notices. Returns how many there were. */
export function recordEarlierNoticesBatch(db: Database, batch = BATCH_NOTICES): number {
	return db
		.transaction(() => {
			const opIds = db
				.prepare("SELECT op_id FROM removal_notices_to_record ORDER BY rowid LIMIT ?")
				.pluck()
				.all(batch) as string[];
			if (opIds.length === 0) return 0;
			const localDeviceId = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
			for (const opId of opIds)
				recordRemovalNotice(db, { opId, localDeviceId: String(localDeviceId ?? "") });
			return opIds.length;
		})
		.immediate();
}

export async function runRemovalNoticePass(
	db: Database,
	options: RetentionPassBudget = {},
): Promise<{ checked: number; complete: boolean }> {
	const budget = startRetentionBudget(options);
	let checked = 0;
	while (!budget.outOfBudget()) {
		const added = recordEarlierNoticesBatch(db);
		if (added === 0) return { checked, complete: true };
		checked += added;
		await sleep(BATCH_PAUSE_MS);
	}
	return { checked, complete: false };
}

/** Runs in the maintenance worker. Once the list is empty, each pass reads one empty table. */
export class RemovalNoticeRunner extends PeriodicRetentionRunner {
	protected readonly label = "Recording of earlier removals";

	constructor(options: PeriodicRetentionRunnerOptions = {}) {
		super({ initialDelayMs: 5_000, backlogIntervalMs: 1_000, ...options });
	}

	protected async runPass(db: Database): Promise<RetentionPassOutcome> {
		const { checked, complete } = await runRemovalNoticePass(db, { signal: this.signal });
		return { purged: checked, complete, summary: `Checked ${checked} earlier cleanup notices` };
	}
}
