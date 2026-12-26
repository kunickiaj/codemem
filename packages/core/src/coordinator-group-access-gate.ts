import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { CoordinatorMembershipError } from "./coordinator-membership-effects.js";
import {
	SPACE_AUDIENCE_MIGRATION,
	SPACE_AUDIENCE_OBJECTS,
	SPACE_AUDIENCE_PRESENT_SQL,
	SPACE_AUDIENCE_TABLES,
} from "./coordinator-space-audience-schema.js";
import {
	type GuardedStorage,
	type StorageLayoutOptions,
	storageLayoutSql,
	storageVerdict,
} from "./coordinator-storage-layout.js";

/**
 * Whether a group's access can still be changed directly. A group without a row in
 * `coordinator_group_access` is open. In a frozen or adopted group, only an audience can admit
 * a device, so every direct change that could admit one asks this first. A revoke never does.
 */
export type GroupAccessState = "open" | "frozen" | "adopted";

const STORAGE: GuardedStorage = {
	migration: SPACE_AUDIENCE_MIGRATION,
	present: `(${SPACE_AUDIENCE_PRESENT_SQL}) = 1`,
	objects: SPACE_AUDIENCE_OBJECTS.map(({ name }) => name),
	tables: SPACE_AUDIENCE_TABLES,
};

export function groupAccessStorage(options: StorageLayoutOptions = {}): AuthLinkStatement {
	return { sql: storageLayoutSql(STORAGE, options), values: [] };
}

/**
 * The state of the groups that `groupIds` selects. With several groups, any that isn't open
 * decides.
 */
export function groupAccessVerdict(
	layout: unknown,
	groupIds: AuthLinkStatement,
	options: StorageLayoutOptions = {},
): AuthLinkStatement {
	const whenPresent = {
		sql: `COALESCE((SELECT min(state) FROM main.coordinator_group_access
		 WHERE group_id IN (${groupIds.sql})), 'open')`,
		values: groupIds.values,
	};
	const verdict = storageVerdict(STORAGE, layout, { whenAbsent: "open", whenPresent }, options);
	if (!verdict) throw groupAccessUnavailable();
	return verdict;
}

export const listedGroups = (groupIds: readonly (string | null)[]): AuthLinkStatement => ({
	sql: "SELECT value FROM json_each(?)",
	values: [JSON.stringify(groupIds)],
});

const EVERY_GROUP: AuthLinkStatement = {
	sql: "SELECT group_id FROM main.coordinator_group_access",
	values: [],
};

/**
 * Whether this coordinator can manage Spaces at all, and the state of the group, or `adopted` when
 * any group is and none is named. It is for an event that also ends access. Throws
 * when that storage is damaged, or lost after its migration. `guard` stops a batch when that has
 * changed in the meantime.
 */
export async function spaceManagement(
	first: (statement: AuthLinkStatement) => Promise<unknown>,
	layout: string | undefined,
	options: StorageLayoutOptions & { groupId?: string } = {},
): Promise<{ managesSpaces: boolean; state: GroupAccessState; guard: AuthLinkStatement }> {
	const { groupId } = options;
	const groups = groupId === undefined ? EVERY_GROUP : listedGroups([groupId]);
	const verdict = groupAccessVerdict(layout, groups, options);
	const group = (await first(verdict)) as { verdict: string } | undefined;
	const state = groupAccessState(group?.verdict);
	const guard = {
		sql: `SELECT CASE WHEN verdict = 'invalid'
		 THEN json_extract('{}', 'scope_membership_authority_unavailable') ELSE 1 END AS usable
		 FROM (${verdict.sql})`,
		values: verdict.values,
	};
	return { managesSpaces: layout === "present", state, guard };
}

/** The coordinator an adopted group belongs to. It never changes after adoption. */
export function adoptedCoordinator(groupId: string): AuthLinkStatement {
	return {
		sql: `SELECT coordinator_id FROM main.coordinator_group_access
		 WHERE group_id = ? AND state = 'adopted'`,
		values: [groupId],
	};
}

export function groupAccessUnavailable(): CoordinatorMembershipError {
	return new CoordinatorMembershipError("scope_membership_authority_unavailable");
}

export function groupAccessState(verdict: unknown): GroupAccessState {
	if (verdict === "open" || verdict === "frozen" || verdict === "adopted") return verdict;
	throw groupAccessUnavailable();
}

/** The refusal for a direct change, or null while the group is open. */
export function groupAccessRefusal(state: GroupAccessState) {
	if (state === "open") return null;
	return state === "frozen" ? "group_access_frozen" : "scope_membership_managed";
}

export function assertGroupAccessOpen(state: GroupAccessState): void {
	const refusal = groupAccessRefusal(state);
	if (refusal) throw new CoordinatorMembershipError(refusal);
}
