/**
 * Coordinator groups that this device has seen as adopted. The coordinator decides who is in a
 * Space of such a group. A device keeps treating the group that way, also when a later answer says
 * otherwise, such as after the coordinator was restored from a backup.
 */
import type { Database } from "./db.js";
import { readScopeCoordinatorGroup } from "./scope-membership-evidence.js";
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

/** The groups of this coordinator seen as adopted. Empty in a store that isn't upgraded yet. */
export function adoptedCoordinatorGroupIds(db: Database, coordinatorUrl: string): string[] {
	const stored = "SELECT 1 FROM sqlite_schema WHERE name = 'adopted_coordinator_groups'";
	if (!db.prepare(stored).get()) return [];
	const [coordinatorId] = key({ coordinatorUrl, groupId: "" });
	const sql =
		"SELECT group_id FROM adopted_coordinator_groups WHERE coordinator_id = ? ORDER BY group_id";
	return db.prepare(sql).pluck().all(coordinatorId) as string[];
}

/** Whether the Space belongs to a group seen as adopted. False when its group isn't known. */
export function isSpaceOfAdoptedGroup(db: Database, scopeId: string): boolean {
	const { coordinatorId, groupId } = readScopeCoordinatorGroup(db, scopeId);
	if (!coordinatorId || !groupId) return false;
	return adoptedCoordinatorGroupIds(db, coordinatorId).includes(groupId.trim());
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
