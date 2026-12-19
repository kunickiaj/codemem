import type {
	CoordinatorScope,
	CoordinatorUpdateScopeInput,
} from "./coordinator-store-contract.js";
import { normalizeCoordinatorUpdateScopeInput } from "./coordinator-store-input-rules.js";

type NextScope = ReturnType<typeof normalizeCoordinatorUpdateScopeInput>;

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
