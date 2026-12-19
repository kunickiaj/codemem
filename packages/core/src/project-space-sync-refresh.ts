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
import { refreshConfiguredProjectSpaceCache } from "./project-space-cache.js";
import { applyProjectSpaceRefiles } from "./project-space-refile.js";
import { applyProjectSpaceRemovals, takeProjectSpaceRefreshRequest } from "./project-space-send.js";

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
