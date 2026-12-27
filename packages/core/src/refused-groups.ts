/** The coordinator groups that refuse this device as a whole, for `status` and `sync doctor`. */
import { type CoordinatorSyncConfig, coordinatorEnabled } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { hiddenMemoryReport } from "./hidden-memories.js";
import { type LocalReader, readContextOf } from "./local-read-context.js";
import { canonicalKeyId } from "./retired-device-aliases.js";
import { tableExists } from "./schema-lookups.js";
import { loadCachedScope } from "./scope-membership-cache-read.js";
import { groupsRestoredAfter, hasAnsweredSince } from "./scope-membership-evidence.js";
import { authorityId, canProveAccess } from "./signed-coordinator-get.js";
import { buildBaseUrl } from "./sync-http-client.js";

export interface RefusedGroup {
	group_id: string;
	reason: string;
	/** Whether this device's settings still name the group, so that its Project records count. */
	in_settings: boolean;
	/** Whether the group has answered this device since, but without confirming all its access. */
	answers_again: boolean;
	/**
	 * Spaces of a group with this ID whose memories are still shown, because this device recorded
	 * them under another coordinator address. A refusal covers only Spaces of its own address.
	 */
	still_shown_spaces: string[];
}

/** The groups that refuse this device with its current key, also when no memory is hidden. */
export function refusedGroups(
	db: Database,
	reader: LocalReader,
	config: CoordinatorSyncConfig,
): RefusedGroup[] {
	const { deviceId } = reader;
	const keyId = canonicalKeyId(reader.publicKey);
	if (!keyId || !tableExists(db, "space_read_denials")) return [];
	const rows = db
		.prepare(`SELECT coordinator_id, group_id, reason, denied_at FROM space_read_denials
			WHERE device_id = ? AND key_id = ? AND scope_id = '' ORDER BY coordinator_id, group_id`)
		.all(deviceId, keyId) as Array<{
		coordinator_id: string;
		group_id: string;
		reason: string;
		denied_at: string;
	}>;
	const coordinatorId = coordinatorEnabled(config) ? authorityId(config.syncCoordinatorUrl) : null;
	const groups = new Set(config.syncCoordinatorGroups.map((group) => group.trim()));
	const stillShown = rows.length > 0 ? stillShownSpaces(db, reader) : [];
	// The coordinator's address stays out, because people share this output.
	return rows.map(({ coordinator_id, group_id, reason, denied_at }) => ({
		group_id,
		reason,
		in_settings: coordinator_id === coordinatorId && groups.has(group_id),
		answers_again: hasAnsweredSince(
			db,
			{ coordinatorId: coordinator_id, groupId: group_id },
			denied_at,
		),
		still_shown_spaces: stillShown
			.filter((space) => space.groupId === group_id)
			.map(({ spaceId }) => spaceId),
	}));
}

/** The Spaces that `sync doctor` lists as still shown, with the group of each. */
function stillShownSpaces(db: Database, reader: LocalReader) {
	const ownershipFilterContext = () => readContextOf(db, reader);
	const report = hiddenMemoryReport({ db, deviceId: reader.deviceId, ownershipFilterContext });
	return report.unclear.map(({ space_id }) => ({
		spaceId: space_id,
		groupId: loadCachedScope(db, space_id)?.group_id,
	}));
}

/**
 * The groups whose refusal was lifted after the last sync with a paired device. Until the next one,
 * changes and deletions that others made meanwhile can be missing here.
 */
export function groupsNotSyncedSinceRestored(db: Database): string[] {
	const lastSync = db.prepare("SELECT MAX(last_sync_at) FROM sync_peers").pluck().get();
	return groupsRestoredAfter(db, typeof lastSync === "string" ? lastSync : "");
}

/** Whether the coordinator's address keeps this device from noticing that a group refuses it. */
export function cannotNoticeRefusals(config: CoordinatorSyncConfig): boolean {
	return coordinatorEnabled(config) && !canProveAccess(buildBaseUrl(config.syncCoordinatorUrl));
}
