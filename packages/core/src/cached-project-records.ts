/**
 * The Project records this device cached from the coordinator (ADR 0009), as the Projects tab
 * lists them to a member without the admin secret. The records cover only this device's Spaces.
 */
import { type CoordinatorSyncConfig, coordinatorEnabled } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { readCachedProjectSpaces } from "./project-space-cache.js";
import { loadProjectSpaceRules } from "./project-space-send.js";
import { authorityId } from "./scope-membership-cache.js";

export interface CachedProjectRecord {
	project_name: string;
	scope_id: string;
	approved_remotes: string[];
	revision: number;
}

/** Each cached record the configured groups agree on, by Project name. */
export function listCachedProjectRecords(
	db: Database,
	config: CoordinatorSyncConfig,
): CachedProjectRecord[] {
	const rules = loadProjectSpaceRules(db, config);
	if (!rules || !coordinatorEnabled(config)) return [];
	const coordinatorId = authorityId(config.syncCoordinatorUrl);
	const names = new Set(
		config.syncCoordinatorGroups
			.map((group) => group.trim())
			.filter(Boolean)
			.flatMap((groupId) => [...readCachedProjectSpaces(db, { coordinatorId, groupId }).keys()]),
	);
	return [...names]
		.sort()
		.flatMap((name) => rules.recordFor(name) ?? [])
		.map((record) => ({
			project_name: record.projectName,
			scope_id: record.scopeId,
			approved_remotes: record.approvedRemotes,
			revision: record.revision,
		}));
}
