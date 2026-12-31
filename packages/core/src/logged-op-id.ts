import type { Database } from "./db.js";
import type { ReplicationOp } from "./types.js";

/** Sorts after every character that can follow in an ID. */
const LAST = "\u{10FFFF}";

/** What tells a change from another one of the same device. A revision isn't always known yet. */
type Change = Pick<ReplicationOp, "op_id" | "device_id" | "entity_id" | "op_type"> & {
	clock_rev?: number;
};

/**
 * The ID a change has in this device's log, and whether it is there. An ID alone doesn't say which
 * change it stands for, because another device can have used it for a change of its own. A logged
 * change is the same one when it is by the same device, for the same memory, and of the same type and
 * revision. Otherwise the later change is logged under the ID followed by `~` and its device,
 * repeated while that is taken too. It is found there also once the first change is pruned.
 *
 * A device logs its own changes by the same rule and sends them under the ID they are logged under.
 * So the same change can come from one device under both IDs, and it counts once.
 */
export function loggedOpId(db: Database, change: Change): { id: string; logged: boolean } {
	const { op_id: opId, device_id: deviceId } = change;
	const suffix = `~${deviceId}`;
	const extended = `${opId}${suffix}`;
	const candidates = db
		.prepare(`SELECT op_id, device_id, entity_id, op_type, clock_rev FROM replication_ops
			WHERE op_id = ? OR (op_id >= ? AND op_id < ?)`)
		.all(opId, extended, `${extended}${LAST}`) as Required<Change>[];
	const taken = new Map(candidates.map((logged) => [logged.op_id, logged]));
	for (const [id, logged] of taken) {
		const repeats = (id.length - opId.length) / suffix.length;
		if (id === opId + suffix.repeat(repeats) && isSameChange(logged, change))
			return { id, logged: true };
	}
	let id = opId;
	while (taken.has(id)) id += suffix;
	return { id, logged: false };
}

function isSameChange(logged: Required<Change>, change: Change): boolean {
	return (
		logged.device_id === change.device_id &&
		logged.entity_id === change.entity_id &&
		logged.op_type === change.op_type &&
		(change.clock_rev === undefined || logged.clock_rev === change.clock_rev)
	);
}
