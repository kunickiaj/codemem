/**
 * Coordinator groups that this device has seen as adopted. The coordinator decides who is in a
 * Space of such a group. A device keeps treating the group that way, also when a later answer says
 * otherwise, such as after the coordinator was restored from a backup.
 */
import type { Database } from "./db.js";
import { buildBaseUrl, normalizedCoordinatorId } from "./sync-url.js";

export interface CoordinatorGroupAddress {
	coordinatorUrl: string;
	groupId: string;
}

/** The same coordinator however its address is written. */
const key = ({ coordinatorUrl, groupId }: CoordinatorGroupAddress) => [
	normalizedCoordinatorId(coordinatorUrl) ?? buildBaseUrl(coordinatorUrl),
	groupId.trim(),
];

export function isAdoptedCoordinatorGroup(db: Database, group: CoordinatorGroupAddress): boolean {
	const sql = "SELECT 1 FROM adopted_coordinator_groups WHERE coordinator_id = ? AND group_id = ?";
	return db.prepare(sql).get(...key(group)) !== undefined;
}

export function rememberAdoptedCoordinatorGroup(
	db: Database,
	group: CoordinatorGroupAddress,
): void {
	db.prepare(
		`INSERT OR IGNORE INTO adopted_coordinator_groups (coordinator_id, group_id, seen_at)
		 VALUES (?, ?, ?)`,
	).run(...key(group), new Date().toISOString());
}
