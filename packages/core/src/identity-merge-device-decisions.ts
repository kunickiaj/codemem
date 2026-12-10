import type { Database } from "./db.js";

/**
 * Clears a device's Team decisions after a merge moved it to another person, and
 * returns how many it cleared. A decision to include the device was made for the
 * assignment the merge just replaced, so it no longer counts and is removed. A
 * decision to exclude the device applies to the device whoever it belongs to, so it
 * stays. Without it, a Team that takes all of a member's devices would start
 * sending to a device its owner had excluded.
 */
export function clearMovedDeviceTeamDecisions(db: Database, deviceId: string): number {
	return db
		.prepare(
			"DELETE FROM policy_team_device_decisions WHERE device_id = ? AND decision <> 'excluded'",
		)
		.run(deviceId).changes;
}
