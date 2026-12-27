/** The configured coordinator groups whose last refresh failed, for `sync doctor`. */
import { type CoordinatorSyncConfig, coordinatorEnabled } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import type { RefusedGroup } from "./refused-groups.js";
import { tableExists } from "./schema-lookups.js";
import { authorityId } from "./scope-membership-cache.js";

export interface StaleGroup {
	group_id: string;
	/** When the group's member list was last accepted, or null when it never was. */
	last_success_at: string | null;
	/** The stored reason. It can name devices, Spaces or an address. */
	error: string;
}

/**
 * The groups that kept their old member list because the last refresh failed. A group that
 * refuses this device is left to `refusedGroups`, which says more about it.
 */
export function staleGroups(
	db: Database,
	config: CoordinatorSyncConfig,
	refused: readonly RefusedGroup[],
): StaleGroup[] {
	if (!coordinatorEnabled(config) || !tableExists(db, "scope_membership_cache_state")) return [];
	const configured = new Set(config.syncCoordinatorGroups.map((group) => group.trim()));
	const named = new Set(
		refused.filter((group) => group.in_settings).map((group) => group.group_id),
	);
	// Rows of another coordinator, or of a group this device left, say nothing about today.
	const rows = db
		.prepare(`SELECT group_id, last_success_at, last_error AS error
			FROM scope_membership_cache_state
			WHERE coordinator_id = ? AND TRIM(COALESCE(last_error, '')) <> '' ORDER BY group_id`)
		.all(authorityId(config.syncCoordinatorUrl)) as StaleGroup[];
	return rows.filter((row) => configured.has(row.group_id) && !named.has(row.group_id));
}
