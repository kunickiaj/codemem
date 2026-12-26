import type { AudienceFixture } from "./coordinator-audience-derivation-test-harness.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";

export type Query = AudienceFixture["query"];

/**
 * A Space, in an adopted group unless `state` says otherwise. It names a Team that has this person
 * and takes every device, and an earlier edit has added a device. Returns the ID of the Space.
 */
export async function teamSpace(
	query: Query,
	group: { groupId: string; coordinatorId: string; identityId: string },
	state: "open" | "frozen" | "adopted" = "adopted",
): Promise<string> {
	const { groupId, coordinatorId, identityId } = group;
	const scopeId = `${groupId}-team-space`;
	const teamId = `${groupId}-event-team`;
	const steps: [sql: string, ...values: string[]][] = [
		[
			`INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, coordinator_id,
			 membership_epoch, created_at, updated_at) VALUES (?, 'Space', 'team', ?, ?, 2, 'then', 'then')`,
			scopeId,
			groupId,
			coordinatorId,
		],
		["INSERT INTO coordinator_managed_scopes VALUES (?, ?, ?, 1)", scopeId, coordinatorId, groupId],
		[
			`INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
			 VALUES (?, ?, 'then', 'admin')`,
			teamId,
			groupId,
		],
		[
			`INSERT INTO coordinator_teams
			 (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
			 VALUES (?, 1, 'person_all_devices', 'admin', '2026-01-01T00:00:00.000Z')`,
			teamId,
		],
		["INSERT INTO coordinator_team_members VALUES (?, ?)", teamId, identityId],
		[
			"INSERT INTO coordinator_space_audience_entries VALUES (?, 'team', ?, NULL, NULL)",
			scopeId,
			teamId,
		],
		[
			`INSERT INTO coordinator_access_commits
			 VALUES (?, ?, 'audience_edit', ?, NULL, 1, ?, 'admin', 'then')`,
			`${scopeId}-first`,
			groupId,
			scopeId,
			"a".repeat(64),
		],
		[
			`INSERT INTO coordinator_scope_membership_audit_log
			 (effect_id, action, scope_id, group_id, actor_type, device_id, status, membership_epoch,
			  created_at)
			 VALUES ('audience:' || ? || ':0', 'grant', ?, ?, 'space_audience', 'admin', 'active', 1,
			  'then')`,
			`${scopeId}-first`,
			scopeId,
			groupId,
		],
	];
	for (const [sql, ...values] of steps) await query(sql, ...values);
	if (state !== "open")
		await closeGroup((sql, ...values) => query(sql, ...values), groupId, state, coordinatorId);
	return scopeId;
}

/** Who is in the Space, and the event that added them. */
export const addedByEvent = (query: Query, scopeId: string) =>
	query(
		`SELECT m.device_id AS deviceId, m.status, c.event FROM coordinator_scope_memberships m
		 LEFT JOIN coordinator_scope_membership_audit_log a
		  ON a.scope_id = m.scope_id AND a.device_id = m.device_id
		 LEFT JOIN coordinator_access_commits c ON a.effect_id LIKE 'audience:' || c.commit_id || ':%'
		 WHERE m.scope_id = ?`,
		scopeId,
	);
