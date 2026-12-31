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
	// SQLite compares by the types of the columns, so a field that a peer sent as another type equals
	// what was stored for it.
	const taken = new Map(
		db
			.prepare<unknown[], [id: string, isSameChange: number]>(`SELECT op_id,
				device_id = ? AND entity_id = ? AND op_type = ? AND clock_rev = COALESCE(?, clock_rev)
				FROM replication_ops WHERE op_id = ? OR (op_id >= ? AND op_id < ?)`)
			.raw()
			.all(
				deviceId,
				change.entity_id,
				change.op_type,
				change.clock_rev ?? null,
				opId,
				extended,
				`${extended}${LAST}`,
			),
	);
	for (const [id, isSameChange] of taken) {
		const repeats = (id.length - opId.length) / suffix.length;
		if (isSameChange && id === opId + suffix.repeat(repeats)) return { id, logged: true };
	}
	let id = opId;
	while (taken.has(id)) id += suffix;
	return { id, logged: false };
}

/** The ID a device gave a change, without what `loggedOpId` adds when the ID is taken. */
export function sentOpId(opId: string, deviceId: string): string {
	const suffix = `~${deviceId}`;
	let id = opId;
	while (id.length > suffix.length && id.endsWith(suffix)) id = id.slice(0, -suffix.length);
	return id;
}
