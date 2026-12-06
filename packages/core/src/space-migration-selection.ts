import type {
	CoordinatorSyncConfig,
	TestNamedAttachmentSelection,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { tableExists } from "./schema-lookups.js";
import { normalizedCoordinatorId } from "./sync-http-client.js";

/**
 * The older Spaces this device belongs to, so it can take part when the admin moves them into
 * Projects. Only an HTTPS coordinator with one group qualifies. A new Space joins at restart.
 */
export function readSpaceMigrationSelection(
	db: Database,
	config: Pick<
		CoordinatorSyncConfig,
		"syncSpaceMigrationEnabled" | "syncCoordinatorUrl" | "syncCoordinatorGroups"
	>,
): TestNamedAttachmentSelection | undefined {
	if (!config.syncSpaceMigrationEnabled) return;
	const [groupId, extra] = config.syncCoordinatorGroups ?? [];
	const coordinatorId = normalizedCoordinatorId(config.syncCoordinatorUrl ?? "");
	if (!groupId || extra || !coordinatorId) return;
	if (!config.syncCoordinatorUrl.startsWith("https://")) return;
	if (!tableExists(db, "replication_scopes") || !tableExists(db, "scope_memberships")) return;
	const deviceId = db
		.prepare<[], string>("SELECT device_id FROM sync_device LIMIT 1")
		.pluck()
		.get();
	if (!deviceId) return;
	const spaces = db
		.prepare<[string, string], { scope_id: string; coordinator_id: string | null }>(
			`SELECT s.scope_id, s.coordinator_id FROM replication_scopes s
			JOIN scope_memberships m ON m.scope_id = s.scope_id
			WHERE m.device_id = ? AND m.status = 'active' AND s.group_id = ?
				AND s.authority_type = 'coordinator' AND s.status = 'active'
				AND s.kind NOT IN ('managed_project', 'personal')
				AND s.scope_id NOT IN ('local-default', 'legacy-shared-review')
				AND s.scope_id NOT LIKE 'personal:%' AND s.scope_id NOT LIKE 'managed-project:%'
			ORDER BY s.scope_id`,
		)
		.all(deviceId, groupId)
		.filter((space) => normalizedCoordinatorId(space.coordinator_id ?? "") === coordinatorId)
		.map(({ scope_id }) => scope_id);
	if (!spaces.length) return;
	return {
		groupId,
		coordinatorUrl: config.syncCoordinatorUrl,
		sourceScopeIds: new Set(spaces),
		spaceMigration: true,
	};
}

let participating: TestNamedAttachmentSelection | undefined;

/** Records the Space migration selection this process's sync runs with, or clears it. */
export function markSpaceMigrationParticipation(selection?: TestNamedAttachmentSelection): void {
	participating = selection?.spaceMigration ? selection : undefined;
}

/**
 * Whether this process's running sync takes part in moving every older Space the device is in.
 * Sync records its selection when it starts with one. A Space this device joined later, or a
 * setting turned on without a restart, isn't covered until sync restarts with it, so the device
 * can't acknowledge that move yet.
 */
export function spaceMigrationActive(
	db: Database,
	config: Parameters<typeof readSpaceMigrationSelection>[1],
): boolean {
	const selection = readSpaceMigrationSelection(db, config);
	if (!selection || participating?.groupId !== selection.groupId) return false;
	const running = participating.sourceScopeIds;
	return [...selection.sourceScopeIds].every((scopeId) => running.has(scopeId));
}
