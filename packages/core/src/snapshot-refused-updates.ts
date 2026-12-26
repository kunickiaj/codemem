import type { Database } from "./db.js";
import { recordInboundScopeRejections } from "./sync-replication.js";
import type { SyncMemorySnapshotItem } from "./types.js";

/** Keys are a peer's text, and one page can hold thousands of items. */
const MAX_KEY_LENGTH = 200;
const MAX_NAMED_PER_PEER = 200;

/**
 * Names updates that were left out because their version can't be read, where the Viewer counts
 * refused changes for each device. Each memory is named once, with the latest time, and only the
 * newest names of a device are kept, so a peer that repeats such a page adds nothing.
 */
export function recordRefusedUpdates(
	db: Database,
	sender: { peerDeviceId: string; scopeId: string | null },
	items: ReadonlySet<SyncMemorySnapshotItem>,
): void {
	if (items.size === 0) return;
	const { peerDeviceId, scopeId } = sender;
	const keys = [
		...new Set(Array.from(items, ({ entity_id: key }) => key.slice(0, MAX_KEY_LENGTH))),
	];
	const named = keys.slice(0, MAX_NAMED_PER_PEER);
	recordInboundScopeRejections(
		db,
		named.map((key) => ({
			op_id: "snapshot",
			entity_type: "memory_item",
			entity_id: key,
			scope_id: scopeId,
			peer_device_id: peerDeviceId,
			reason: "unreadable_version" as const,
		})),
	);
	const mine = "peer_device_id = ? AND reason = 'unreadable_version'";
	db.prepare(`DELETE FROM sync_scope_rejections WHERE ${mine} AND id NOT IN (
		SELECT MAX(id) AS newest FROM sync_scope_rejections WHERE ${mine}
		GROUP BY scope_id, entity_id ORDER BY newest DESC LIMIT ?)`).run(
		peerDeviceId,
		peerDeviceId,
		MAX_NAMED_PER_PEER,
	);
	process.stderr.write(
		`[codemem] sync: left out ${keys.length} snapshot update(s) from ${peerDeviceId} with an unreadable version\n`,
	);
}
