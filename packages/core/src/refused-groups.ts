/** The coordinator groups that refuse this device as a whole, for `status` and `sync doctor`. */
import { type CoordinatorSyncConfig, coordinatorEnabled } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import type { LocalReader } from "./local-read-context.js";
import { canonicalKeyId } from "./retired-device-aliases.js";
import { tableExists } from "./schema-lookups.js";
import { authorityId } from "./scope-membership-cache.js";

export interface RefusedGroup {
	group_id: string;
	reason: string;
	/** Whether this device's settings still name the group, so that its Project records count. */
	in_settings: boolean;
}

/** The groups that refuse this device with its current key, also when no memory is hidden. */
export function refusedGroups(
	db: Database,
	{ deviceId, publicKey }: LocalReader,
	config: CoordinatorSyncConfig,
): RefusedGroup[] {
	const keyId = canonicalKeyId(publicKey);
	if (!keyId || !tableExists(db, "space_read_denials")) return [];
	const rows = db
		.prepare(`SELECT coordinator_id, group_id, reason FROM space_read_denials
			WHERE device_id = ? AND key_id = ? AND scope_id = '' ORDER BY coordinator_id, group_id`)
		.all(deviceId, keyId) as Array<{ coordinator_id: string; group_id: string; reason: string }>;
	const coordinatorId = coordinatorEnabled(config) ? authorityId(config.syncCoordinatorUrl) : null;
	const groups = new Set(config.syncCoordinatorGroups.map((group) => group.trim()));
	// The coordinator's address stays out, because people share this output.
	return rows.map(({ coordinator_id, group_id, reason }) => ({
		group_id,
		reason,
		in_settings: coordinator_id === coordinatorId && groups.has(group_id),
	}));
}
