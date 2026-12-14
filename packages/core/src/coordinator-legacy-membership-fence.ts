import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	MANAGED_SCOPE_MIGRATION_NAME,
	MANAGED_SCOPE_STORAGE_PRESENT_SQL,
} from "./coordinator-managed-scope-schema.js";
import { CoordinatorMembershipError } from "./coordinator-membership-effects.js";

const managedNames = `('coordinator_managed_scopes', 'coordinator_team_recovery_denials',
 'coordinator_preserved_scope_vetoes')`;

// A colliding view/index/trigger is evidence of broken storage, even if no table exists.
const managedObjects = `lower(name) IN ${managedNames} OR lower(tbl_name) IN ${managedNames}`;

function storageSql(options: { checkTemp?: true }): string {
	const tempCollision = options.checkTemp
		? `WHEN EXISTS (SELECT 1 FROM temp.sqlite_schema WHERE ${managedObjects}) THEN 'invalid'`
		: "";
	return `SELECT CASE ${tempCollision}
	 WHEN (${MANAGED_SCOPE_STORAGE_PRESENT_SQL}) = 1 AND NOT EXISTS (
	  SELECT 1 FROM main.sqlite_schema WHERE ((${managedObjects}) AND type = 'trigger')
	   OR (lower(name) IN ${managedNames} AND type != 'table')
	 ) THEN 'present'
	 WHEN EXISTS (SELECT 1 FROM main.sqlite_schema WHERE ${managedObjects}) THEN 'invalid'
	 WHEN EXISTS (SELECT 1 FROM main.sqlite_schema WHERE lower(name) = 'd1_migrations'
	  AND (type != 'table' OR name != 'd1_migrations')) THEN 'invalid'
	 WHEN EXISTS (SELECT 1 FROM main.sqlite_schema WHERE name = 'd1_migrations') THEN 'ledger'
	 ELSE 'absent' END AS storage`;
}

export function legacyMembershipFenceStorage(
	options: { checkTemp?: true } = {},
): AuthLinkStatement {
	return { sql: storageSql(options), values: [] };
}

// Absent-table queries must not mention the managed table: SQLite resolves table names
// even in untaken CASE branches. The chosen query rechecks the layout before allowing
// legacy access, so a D1 migration between layout discovery and the batch cannot open it.
export function legacyMembershipFenceVerdict(
	storage: unknown,
	scopeId: string | null,
	options: { checkTemp?: true } = {},
): AuthLinkStatement {
	const layout = `(${storageSql(options)})`;
	if (storage === "absent") {
		return {
			sql: `SELECT CASE WHEN ${layout} = 'absent' THEN 'legacy' ELSE 'invalid' END AS verdict`,
			values: [],
		};
	}
	if (storage === "ledger") {
		return {
			sql: `SELECT CASE WHEN ${layout} = 'ledger' AND NOT EXISTS (
			 SELECT 1 FROM main.d1_migrations WHERE name = ?
			) THEN 'legacy' ELSE 'invalid' END AS verdict`,
			values: [MANAGED_SCOPE_MIGRATION_NAME],
		};
	}
	if (storage !== "present") throw legacyMembershipFenceUnavailable();
	return {
		sql: `SELECT CASE
		 WHEN ${layout} != 'present' THEN 'invalid'
		 ELSE COALESCE((
		  SELECT CASE WHEN scope.authority_type = 'coordinator'
		   AND scope.coordinator_id = marker.coordinator_id AND scope.group_id = marker.group_id
		   AND length(trim(marker.coordinator_id)) > 0 AND instr(marker.coordinator_id, char(0)) = 0
		   AND length(trim(marker.group_id)) > 0 AND instr(marker.group_id, char(0)) = 0
		   AND typeof(marker.revision) = 'integer' AND marker.revision BETWEEN 1 AND 9007199254740991
		   AND EXISTS (SELECT 1 FROM main.groups WHERE group_id = marker.group_id)
		  THEN 'managed' ELSE 'invalid' END
		  FROM main.coordinator_managed_scopes marker
		  LEFT JOIN main.coordinator_scopes scope ON scope.scope_id = marker.scope_id
		  WHERE marker.scope_id = ?
		 ), 'legacy') END AS verdict`,
		values: [scopeId],
	};
}

export function legacyMembershipFenceUnavailable(): CoordinatorMembershipError {
	return new CoordinatorMembershipError("scope_membership_authority_unavailable");
}

export function assertLegacyMembershipFence(verdict: unknown): void {
	if (verdict === "legacy") return;
	if (verdict === "managed") throw new CoordinatorMembershipError("scope_membership_managed");
	throw legacyMembershipFenceUnavailable();
}
