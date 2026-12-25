/**
 * The Project record refresh a sync pass runs first (ADR 0009): apply the record changes already
 * read, refresh the records, and apply what the refresh brought.
 */
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import {
	projectSpaceCacheConfirmedAt,
	refreshConfiguredProjectSpaceCache,
} from "./project-space-cache.js";
import { applyProjectSpaceRefiles } from "./project-space-refile.js";
import { applyProjectSpaceRemovals, takeProjectSpaceRefreshRequest } from "./project-space-send.js";
import { authorityId } from "./scope-membership-cache.js";

/** Drops other authors' copies a Project's record moved away, then refiles this device's own. */
function applyRecordChanges(db: Database, config: CoordinatorSyncConfig): void {
	applyProjectSpaceRemovals(db, config);
	applyProjectSpaceRefiles(db, config);
}

/**
 * Refreshes the records and applies any removal and refile notices. A sync pass calls this first,
 * so what it sends in a coordinator Space was confirmed during the pass. Notices also apply before
 * the refresh, while the last one's records are confirmed, so an unreachable coordinator delays
 * none.
 */
export async function refreshProjectSpacesForSync(
	db: Database,
	options: { keysDir?: string | null; dbPath?: string; config?: CoordinatorSyncConfig } = {},
): Promise<void> {
	const config = options.config ?? readCoordinatorSyncConfig();
	if (!coordinatorEnabled(config)) return;
	applyRecordChanges(db, config);
	await refreshConfiguredProjectSpaceCache(db, config, {
		keysDir: options.keysDir,
		dbPath: options.dbPath,
	});
	applyRecordChanges(db, config);
}

/**
 * Refreshes the records when an arrival was held since the last such refresh, so the sender's
 * retry is decided by records confirmed after the refusal. A failed refresh is recorded in the
 * cache state and leaves the arrival held.
 */
export async function refreshRequestedProjectSpaces(
	db: Database,
	options: { keysDir?: string | null; dbPath?: string } = {},
): Promise<void> {
	if (!takeProjectSpaceRefreshRequest(db)) return;
	await refreshProjectSpacesForSync(db, options);
}

/**
 * Reads the records again in the middle of a pass and drops other authors' copies that a change
 * moved away. This device's own memories wait for the next pass, because a snapshot being applied
 * could replace the rows of a Space one had just moved into.
 *
 * Returns null when a group couldn't be read. Otherwise returns a check, to be called where the
 * records are used, of whether they are still the ones read here. A slower read that another
 * process started earlier can store older records over them.
 */
export async function rereadProjectSpaces(
	db: Database,
	options: { keysDir?: string | null; dbPath?: string } = {},
): Promise<(() => boolean) | null> {
	const config = readCoordinatorSyncConfig();
	const coordinatorId = authorityId(config.syncCoordinatorUrl);
	const groups = await refreshConfiguredProjectSpaceCache(db, config, options);
	applyProjectSpaceRemovals(db, config);
	const reads: Array<{ groupId: string; readAt: string }> = [];
	for (const [groupId, result] of groups) {
		if (result.status !== "refreshed") return null;
		reads.push({ groupId, readAt: result.readAt });
	}
	return () =>
		reads.every(
			({ groupId, readAt }) =>
				projectSpaceCacheConfirmedAt(db, { coordinatorId, groupId }) === readAt,
		);
}
