import { createHash } from "node:crypto";
import type { ReplicationOp } from "./types.js";

/** The ID a change is logged under when its own is taken, for a revision that is a whole number. */
export function longerIdOf(change: ReplicationOp): string {
	const { op_id, device_id, entity_id, op_type, clock_rev } = change;
	const identity = JSON.stringify([device_id, entity_id, op_type, `integer ${clock_rev}`]);
	return `${op_id}~${createHash("sha256").update(identity).digest("hex")}`;
}
