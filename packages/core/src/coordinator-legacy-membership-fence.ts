import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { groupAccessStorage, groupAccessVerdict } from "./coordinator-group-access-gate.js";
import {
	MANAGED_SCOPE_MIGRATION_NAME,
	MANAGED_SCOPE_STORAGE_PRESENT_SQL,
} from "./coordinator-managed-scope-schema.js";
import { CoordinatorMembershipError } from "./coordinator-membership-effects.js";
import {
	type GuardedStorage,
	type StorageLayoutOptions,
	storageLayoutSql,
	storageVerdict,
} from "./coordinator-storage-layout.js";

const TABLES = [
	"coordinator_managed_scopes",
	"coordinator_team_recovery_denials",
	"coordinator_preserved_scope_vetoes",
];
const names = `(${TABLES.map((name) => `'${name}'`).join(", ")})`;

const STORAGE: GuardedStorage = {
	migration: MANAGED_SCOPE_MIGRATION_NAME,
	present: `(${MANAGED_SCOPE_STORAGE_PRESENT_SQL}) = 1 AND NOT EXISTS (
	  SELECT 1 FROM main.sqlite_schema
	  WHERE (type = 'trigger' AND (lower(name) IN ${names} OR lower(tbl_name) IN ${names}))
	   OR (type != 'table' AND lower(name) IN ${names}))`,
	objects: TABLES,
	tables: TABLES,
};

/** The layout of the managed Space tables and of the group access tables. */
export function legacyMembershipFenceStorage(
	options: StorageLayoutOptions = {},
): AuthLinkStatement {
	return {
		sql: `SELECT (${storageLayoutSql(STORAGE, options)}) || ' ' ||
		 (${groupAccessStorage(options).sql}) AS storage`,
		values: [],
	};
}

/**
 * `legacy` while the Space can still be granted directly. A managed Space can't, and neither
 * can any Space of a frozen or adopted group, whether it has a marker or not.
 */
export function legacyMembershipFenceVerdict(
	storage: unknown,
	scopeId: string | null,
	options: StorageLayoutOptions = {},
): AuthLinkStatement {
	const [managed, access] = typeof storage === "string" ? storage.split(" ") : [];
	const scopeGroup = {
		sql: "SELECT group_id FROM main.coordinator_scopes WHERE scope_id = ?",
		values: [scopeId],
	};
	const marker = storageVerdict(
		STORAGE,
		managed,
		{ whenAbsent: "legacy", whenPresent: markerVerdict(scopeId) },
		options,
	);
	if (!marker) throw legacyMembershipFenceUnavailable();
	const group = groupAccessVerdict(access, scopeGroup, options);
	return {
		sql: `SELECT CASE WHEN marker != 'legacy' THEN marker ELSE
		 CASE access WHEN 'open' THEN 'legacy' WHEN 'adopted' THEN 'managed' ELSE access END
		 END AS verdict
		 FROM (SELECT (${marker.sql}) AS marker, (${group.sql}) AS access)`,
		values: [...marker.values, ...group.values],
	};
}

function markerVerdict(scopeId: string | null): AuthLinkStatement {
	return {
		sql: `COALESCE((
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
		 ), 'legacy')`,
		values: [scopeId],
	};
}

export function legacyMembershipFenceUnavailable(): CoordinatorMembershipError {
	return new CoordinatorMembershipError("scope_membership_authority_unavailable");
}

export function assertLegacyMembershipFence(verdict: unknown): void {
	if (verdict === "legacy") return;
	if (verdict === "managed") throw new CoordinatorMembershipError("scope_membership_managed");
	if (verdict === "frozen") throw new CoordinatorMembershipError("group_access_frozen");
	throw legacyMembershipFenceUnavailable();
}
