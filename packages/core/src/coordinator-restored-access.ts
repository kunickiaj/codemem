import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { isSnapshotChanged, snapshotGuard } from "./coordinator-auth-read-set.js";
import {
	assertGroupAccessOpen,
	groupAccessState,
	groupAccessStorage,
	groupAccessUnavailable,
	groupAccessVerdict,
} from "./coordinator-group-access-gate.js";
import { CoordinatorMembershipError } from "./coordinator-membership-effects.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

/*
 * Some changes add no membership but make a stored one count again: enrolling a device, turning
 * it on, changing its key, turning a Space active, and unarchiving a group. A frozen or adopted
 * group refuses them while such a membership exists. It doesn't revoke the membership instead,
 * because a revoked membership can't be granted again.
 *
 * Each query below selects the groups in which the change would do that, so a change that
 * restores nothing is never refused.
 */

/** The device keeps counting when it is already on with this key. */
export function groupsRestoringDevice(device: {
	groupIds: readonly string[];
	deviceId: string;
	publicKey: string;
}): AuthLinkStatement {
	return {
		sql: `SELECT g.value FROM json_each(?) g
		 WHERE EXISTS (SELECT 1 FROM main.coordinator_scope_memberships m
		  JOIN main.coordinator_scopes s ON s.scope_id = m.scope_id
		  WHERE s.group_id = g.value AND m.device_id = ? AND m.status = 'active')
		 AND NOT EXISTS (SELECT 1 FROM main.enrolled_devices e
		  WHERE e.group_id = g.value AND e.device_id = ? AND e.public_key = ? AND e.enabled = 1)`,
		values: [JSON.stringify(device.groupIds), device.deviceId, device.deviceId, device.publicKey],
	};
}

export function groupsRestoringSpace(scopeId: string): AuthLinkStatement {
	return {
		sql: `SELECT s.group_id FROM main.coordinator_scopes s
		 WHERE s.scope_id = ? AND EXISTS (SELECT 1 FROM main.coordinator_scope_memberships m
		  WHERE m.scope_id = s.scope_id AND m.status = 'active')`,
		values: [scopeId],
	};
}

export function groupsRestoringGroup(groupId: string): AuthLinkStatement {
	return {
		sql: `SELECT s.group_id FROM main.coordinator_scopes s
		 JOIN main.coordinator_scope_memberships m ON m.scope_id = s.scope_id
		 WHERE s.group_id = ? AND m.status = 'active'`,
		values: [groupId],
	};
}

/**
 * The state that decides about the change: `open` when it restores nothing. Damaged access
 * tables therefore stop only a change that would restore access.
 */
export function restoredAccessVerdict(
	layout: unknown,
	restored: AuthLinkStatement,
	options: StorageLayoutOptions = {},
): AuthLinkStatement {
	const state =
		layout === "invalid"
			? { sql: "SELECT 'invalid'", values: [] }
			: groupAccessVerdict(layout, restored, options);
	return {
		sql: `SELECT CASE WHEN NOT EXISTS (${restored.sql}) THEN 'open' ELSE (${state.sql}) END AS verdict`,
		values: [...restored.values, ...state.values],
	};
}

export interface RestoredAccessGuard {
	/** Goes first in the batch that makes the change, and fails it unless the check still holds. */
	guard: AuthLinkStatement;
	/** Call when that batch failed: names the refusal if the check no longer holds. */
	explain(error: unknown): Promise<void>;
}

/** Refuses the change now if it would restore access, and guards its batch against a race. */
export async function guardRestoredAccess(
	backend: Pick<AuthLinkBackend, "first">,
	restored: AuthLinkStatement,
): Promise<RestoredAccessGuard> {
	const read = async <T>(statement: AuthLinkStatement) => {
		try {
			return await backend.first<T>(statement);
		} catch {
			throw groupAccessUnavailable();
		}
	};
	const check = async () => {
		const layout = await read<{ storage: string }>(groupAccessStorage());
		const verdict = restoredAccessVerdict(layout?.storage, restored);
		const row = await read<{ verdict: string }>(verdict);
		assertGroupAccessOpen(groupAccessState(row?.verdict));
		return verdict;
	};
	const { sql, values } = await check();
	return {
		guard: snapshotGuard({ sql: `(${sql}) = 'open'`, values }),
		explain: async (error) => {
			if (isSnapshotChanged(error)) await check();
		},
	};
}

/**
 * The guard for a sign-in flow, or null when the change is refused. These flows answer a device
 * with one of their own fixed refusals, which released devices understand.
 */
export async function restoredAccessGuardOrNull(
	backend: Pick<AuthLinkBackend, "first">,
	restored: AuthLinkStatement,
): Promise<AuthLinkStatement | null> {
	try {
		return (await guardRestoredAccess(backend, restored)).guard;
	} catch (error) {
		if (error instanceof CoordinatorMembershipError) return null;
		throw error;
	}
}
