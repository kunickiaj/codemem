import type { Database } from "./db.js";
import type { ReplicationOp } from "./types.js";

/** Sorts after every character that can follow in an ID. */
const LAST = "\u{10FFFF}";

/**
 * The ID a change has in this device's log, and whether it is there. Another device can have used
 * the same ID for a change of its own, so a logged ID only stands for a change by the device it was
 * logged for. The later change is then logged under the ID followed by `~` and its device, repeated
 * while that is taken too. It is found under that ID also once the change that had the ID is pruned.
 * A device logs its own changes by the same rule and sends them under the ID they are logged under.
 * So the same change can come from one device under both IDs, and it counts once.
 */
export function loggedOpId(
	db: Database,
	{ op_id: opId, device_id: deviceId }: Pick<ReplicationOp, "op_id" | "device_id">,
): { id: string; logged: boolean } {
	const suffix = `~${deviceId}`;
	const extended = `${opId}${suffix}`;
	const taken = new Map(
		db
			.prepare<[string, string, string], [string, string]>(
				"SELECT op_id, device_id FROM replication_ops WHERE op_id = ? OR (op_id >= ? AND op_id < ?)",
			)
			.raw()
			.all(opId, extended, `${extended}${LAST}`),
	);
	for (const [id, loggedFor] of taken) {
		const repeats = (id.length - opId.length) / suffix.length;
		if (loggedFor === deviceId && id === opId + suffix.repeat(repeats)) return { id, logged: true };
	}
	let id = opId;
	while (taken.has(id)) id += suffix;
	return { id, logged: false };
}
