import { readBoundaryMigrationMode } from "./coordinator-sync-config.js";
import { type Database, tableExists } from "./db.js";
import { normalizedCoordinatorId } from "./sync-http-client.js";

type Authority = { coordinatorId: string; groupId: string };
const byFile = new Map<string, Set<string>>();
const byHandle = new WeakMap<Database, Set<string>>();

const key = ({ coordinatorId, groupId }: Authority) =>
	JSON.stringify([normalizedCoordinatorId(coordinatorId) ?? coordinatorId, groupId]);

function checkedGroups(db: Database): Set<string> {
	const groups = db.memory ? byHandle.get(db) : byFile.get(db.name);
	if (groups) return groups;
	const created = new Set<string>();
	if (db.memory) byHandle.set(db, created);
	else byFile.set(db.name, created);
	return created;
}

/** Called only after the complete log was read and the local adoption transaction committed. */
export function recordProjectMoveStartupRefresh(db: Database, authority: Authority): void {
	checkedGroups(db).add(key(authority));
}

export function projectMoveStartupHold(db: Database) {
	if (readBoundaryMigrationMode() !== "on" || !tableExists(db, "replication_scopes")) return null;
	const deviceId = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	if (typeof deviceId !== "string") return null;
	const checked = checkedGroups(db);
	const older = db
		.prepare(
			`SELECT scope_id, coordinator_id, group_id FROM replication_scopes
		 WHERE authority_type = 'coordinator' AND status = 'active'
		 AND kind NOT IN ('managed_project', 'personal')
		 AND scope_id NOT LIKE 'personal:%' AND scope_id NOT LIKE 'managed-project:%'`,
		)
		.all() as Array<{ scope_id: string; coordinator_id: string | null; group_id: string | null }>;
	const scopeIds = new Set(
		older
			.filter(
				({ coordinator_id, group_id }) =>
					!coordinator_id ||
					!group_id ||
					!checked.has(key({ coordinatorId: coordinator_id, groupId: group_id })),
			)
			.map(({ scope_id }) => scope_id),
	);
	return scopeIds.size ? { deviceId, scopeIds } : null;
}
