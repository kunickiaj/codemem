import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import type {
	CoordinatorScope,
	CoordinatorUpdateScopeInput,
} from "./coordinator-store-contract.js";
import {
	type normalizeCoordinatorCreateScopeInput,
	normalizeCoordinatorUpdateScopeInput,
} from "./coordinator-store-input-rules.js";

type NextScope = ReturnType<typeof normalizeCoordinatorUpdateScopeInput>;
type NewScope = ReturnType<typeof normalizeCoordinatorCreateScopeInput>;

/** Whether the update changes a field a membership must match to stay current. */
function bindingChanged(next: NextScope, old: CoordinatorScope): boolean {
	return (
		next.groupId !== old.group_id ||
		next.coordinatorId !== old.coordinator_id ||
		next.manifestIssuerDeviceId !== old.manifest_issuer_device_id ||
		next.manifestHash !== old.manifest_hash
	);
}

/**
 * The groups that must allow direct changes for this update, or null when it only changes the
 * label or status. In a frozen or adopted group, everything else about a Space stays as it is.
 */
function groupsToCheck(next: NextScope, old: CoordinatorScope) {
	const unchanged =
		!bindingChanged(next, old) &&
		next.membershipEpoch === old.membership_epoch &&
		next.authorityType === old.authority_type &&
		next.kind === old.kind;
	return unchanged ? null : [old.group_id, next.groupId];
}

/**
 * A new Space of an adopted group belongs to that group's coordinator and starts with an empty
 * audience: a revision, and no entries.
 */
export function spaceForAdoptedGroup(scope: NewScope, coordinatorId: unknown): NewScope {
	if (typeof coordinatorId !== "string") throw new Error("scope_create_conflict");
	if ((scope.coordinatorId ?? coordinatorId) !== coordinatorId)
		throw new Error(
			"coordinatorId must be the coordinator of a group whose access the coordinator manages.",
		);
	if (scope.authorityType !== "coordinator")
		throw new Error(
			"authorityType must be coordinator in a group whose access the coordinator manages.",
		);
	return { ...scope, coordinatorId };
}

export function emptyAudienceInsert(scope: NewScope): AuthLinkStatement {
	return {
		sql: `INSERT INTO main.coordinator_managed_scopes (scope_id, coordinator_id, group_id, revision)
		 VALUES (?, ?, ?, 1)`,
		values: [scope.scopeId, scope.coordinatorId, scope.groupId],
	};
}

/** True once the Space has its first audience revision, and no entries. */
export function emptyAudienceWrittenSql(scope: NewScope): AuthLinkStatement {
	return {
		sql: `EXISTS (SELECT 1 FROM main.coordinator_managed_scopes
		 WHERE (scope_id, coordinator_id, group_id, revision) = (?, ?, ?, 1))
		 AND NOT EXISTS (SELECT 1 FROM main.coordinator_space_audience_entries WHERE scope_id = ?)`,
		values: [scope.scopeId, scope.coordinatorId, scope.groupId, scope.scopeId],
	};
}

/** False when memberships were left behind under this Space ID, which would admit devices. */
export function noMembershipsSql(scopeId: string): AuthLinkStatement {
	return {
		sql: "NOT EXISTS (SELECT 1 FROM main.coordinator_scope_memberships WHERE scope_id = ?)",
		values: [scopeId],
	};
}

/**
 * The membership epoch the update writes. A binding change moves it past every membership's
 * epoch in the same statement, so each existing row, including one whose binding fields are
 * empty and so match any value, stops being current until it is granted again, and the grant
 * takes the Space's new binding.
 */
function membershipEpochSql(next: NextScope, old: CoordinatorScope) {
	if (!bindingChanged(next, old)) return { sql: "?", values: [next.membershipEpoch] };
	return {
		sql: `MAX(?, ?, (SELECT COALESCE(MAX(membership_epoch), -1) + 1
			FROM coordinator_scope_memberships WHERE scope_id = ?))`,
		values: [next.membershipEpoch, old.membership_epoch + 1, old.scope_id],
	};
}

/** Pin the row used to normalize omitted fields so concurrent changes are not overwritten. */
export function scopePolicyUpdate(
	opts: CoordinatorUpdateScopeInput,
	old: CoordinatorScope,
	now: string,
) {
	const next = normalizeCoordinatorUpdateScopeInput(opts, old);
	const previous = [
		old.kind,
		old.authority_type,
		old.coordinator_id,
		old.group_id,
		old.manifest_issuer_device_id,
		old.membership_epoch,
		old.manifest_hash,
		old.status,
	];
	const epoch = membershipEpochSql(next, old);
	const columns =
		"kind,authority_type,coordinator_id,group_id,manifest_issuer_device_id,membership_epoch,manifest_hash,status";
	return {
		groupsToCheck: groupsToCheck(next, old),
		/** The Space's stored memberships count again after this update. */
		activates: next.status === "active" && old.status !== "active",
		sql: `UPDATE coordinator_scopes SET (label,${columns},updated_at)=(?,?,?,?,?,?,${epoch.sql},?,?,?)
WHERE scope_id=? AND (label,${columns}) IS (?,?,?,?,?,?,?,?,?)`,
		values: [
			next.label,
			next.kind,
			next.authorityType,
			next.coordinatorId,
			next.groupId,
			next.manifestIssuerDeviceId,
			...epoch.values,
			next.manifestHash,
			next.status,
			now,
			next.scopeId,
			old.label,
			...previous,
		],
	};
}
