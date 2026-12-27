import { CONNECTION_BIRTH_COLUMNS } from "./coordinator-account-connection-storage.js";
import type { AudienceFixture } from "./coordinator-audience-derivation-test-harness.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";

export type Query = AudienceFixture["query"];

interface Person {
	coordinatorId: string;
	identityId: string;
}

/** Links an account to the person, unless they have one. Every link has its own ID. */
export const linkAccount = (
	query: Query,
	{ coordinatorId, identityId }: Person,
	{ account = "first", link = account }: { account?: string; link?: string } = {},
) =>
	query(
		`INSERT INTO coordinator_auth_account_links (coordinator_id, link_id, issuer, subject,
		 identity_id, attempt_id, auth_config_revision, created_at_ms, authority_kind, device_claim_id)
		 SELECT p.c, p.i || '-link-' || p.n, 'https://accounts.example.test', p.i || '-' || p.a, p.i,
		  p.i || '-attempt-' || p.n, ?, 1, 'device_claim', p.c || p.i || '-claim-' || p.n
		 FROM (SELECT ? AS c, ? AS i, ? AS a, ? AS n) p WHERE NOT EXISTS (
		  SELECT 1 FROM coordinator_auth_account_links l
		  WHERE l.coordinator_id = p.c AND l.identity_id = p.i)`,
		"a".repeat(64),
		coordinatorId,
		identityId,
		account,
		link,
	);

/** Moves the person's link to the history, in the steps of `AccountChangeOperations.unlink`. */
export async function disconnectAccount(query: Query, { coordinatorId, identityId }: Person) {
	const person = [coordinatorId, identityId];
	const [link] = (await query(
		"SELECT link_id FROM coordinator_auth_account_links WHERE coordinator_id = ? AND identity_id = ?",
		...person,
	)) as { link_id: string }[];
	if (!link) throw new Error("The person has no account");
	const end = `${link.link_id}-end`;
	const columns = CONNECTION_BIRTH_COLUMNS.join(", ");
	await query(
		`INSERT INTO coordinator_auth_account_connection_unlinks (coordinator_id, attempt_id,
		 target_link_id, identity_id, issuer, target_subject, group_id, device_id, public_key,
		 fingerprint, auth_config_revision, request_hash, state, created_at_ms)
		 SELECT coordinator_id, ?, link_id, identity_id, issuer, subject, 'group', 'device', 'key',
		  'fingerprint', auth_config_revision, ?, 'committing', created_at_ms
		 FROM coordinator_auth_account_links WHERE coordinator_id = ? AND identity_id = ?`,
		end,
		"b".repeat(64),
		...person,
	);
	await query(
		`INSERT INTO coordinator_auth_account_connection_history (${columns}, original_rowid,
		 ended_at_ms, end_attempt_id, signin_floor)
		 SELECT ${columns}, rowid, created_at_ms, ?, signin_floor
		 FROM coordinator_auth_account_links WHERE coordinator_id = ? AND identity_id = ?`,
		end,
		...person,
	);
	await query(
		"DELETE FROM coordinator_auth_account_links WHERE coordinator_id = ? AND identity_id = ?",
		...person,
	);
	await query(
		`UPDATE coordinator_auth_account_connection_unlinks SET state = 'completed',
		 completed_at_ms = created_at_ms WHERE coordinator_id = ? AND attempt_id = ?`,
		coordinatorId,
		end,
	);
}

/** The person disconnects their account and links this one. `link` names the new link. */
export async function relinkAccount(
	query: Query,
	person: Person,
	next: { account: string; link: string },
) {
	const { coordinatorId, identityId } = person;
	await disconnectAccount(query, person);
	await linkAccount(query, person, next);
	await query(
		`UPDATE coordinator_auth_account_connection_history SET successor_link_id = ?
		 WHERE coordinator_id = ? AND identity_id = ? AND successor_link_id IS NULL`,
		`${identityId}-link-${next.link}`,
		coordinatorId,
		identityId,
	);
}

/** An operator ends the link for good. */
export const revokeAccount = (query: Query, { coordinatorId, identityId }: Person) =>
	query(
		`UPDATE coordinator_auth_account_links SET revoked_at_ms = 2
		 WHERE coordinator_id = ? AND identity_id = ?`,
		coordinatorId,
		identityId,
	);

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

/** The person links another account, and an operator then ends the one they had before for good. */
export async function revokeEarlierAccount(query: Query, person: Person) {
	await disconnectAccount(query, person);
	await linkAccount(query, person, { account: "second" });
	await query(
		`UPDATE coordinator_auth_account_connection_history SET revoked_at_ms = 2
		 WHERE coordinator_id = ? AND identity_id = ?`,
		person.coordinatorId,
		person.identityId,
	);
}
