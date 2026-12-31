import type { Database } from "./db.js";
import type { ReplicationOp } from "./types.js";

/**
 * The ID a change has in this device's log, and whether it is there. Devices choose their op IDs
 * themselves, so a logged ID only stands for a change by the device it was logged for. When
 * another device's change has the ID, this one is logged under the ID followed by its device.
 */
export function loggedOpId(
	db: Database,
	op: Pick<ReplicationOp, "op_id" | "device_id">,
): { id: string; logged: boolean } {
	const loggedFor = db.prepare("SELECT device_id FROM replication_ops WHERE op_id = ?").pluck();
	let id = op.op_id;
	for (;;) {
		const deviceId = loggedFor.get(id);
		if (deviceId === undefined) return { id, logged: false };
		if (deviceId === op.device_id) return { id, logged: true };
		id = `${id}~${op.device_id}`;
	}
}
