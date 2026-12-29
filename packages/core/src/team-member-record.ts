import type { Database } from "./db.js";
import { wakeRecipientPoliciesForProjectIdentities } from "./device-identity-binding.js";
import { recipientPolicyDigest } from "./recipient-policy-identifiers.js";
import { isTeamMemberRemoved } from "./team-member-removal-lookup.js";

/*
 * This device's record that a person is in a Team. It is written once the coordinator has the
 * person on the Team's roster. A Team that this device doesn't have gets no record.
 */

const TEAM_SQL = `SELECT device_eligibility_mode AS mode FROM policy_teams
	WHERE team_id = ? AND status = 'active'`;

const ACTIVE_SQL = `SELECT 1 FROM policy_team_memberships
	WHERE team_id = ? AND identity_id = ? AND status IN ('active', 'reviewed_active')`;

/** Whether this device has the Team and not yet the person in it. */
export function lacksTeamMember(db: Database, teamId: string, identityId: string): boolean {
	if (!db.prepare(TEAM_SQL).get(teamId)) return false;
	return !db.prepare(ACTIVE_SQL).get(teamId, identityId);
}

const sharedProjects = (db: Database, teamId: string): string[] =>
	db
		.prepare(
			`SELECT DISTINCT canonical_project_identity FROM project_recipients
			 WHERE recipient_kind = 'team' AND recipient_id = ? AND status = 'active'`,
		)
		.pluck()
		.all(teamId) as string[];

const PERSON_SQL = `SELECT 1 FROM actors
	WHERE actor_id = ? AND status = 'active' AND merged_into_actor_id IS NULL`;

/**
 * Records the person as a member. Call it inside a transaction. Returns false, and writes
 * nothing, for a person this device doesn't know or has recorded as removed from the Team: a
 * member without a record of their own stops the Team for everybody on this device.
 */
export function recordTeamMember(db: Database, teamId: string, identityId: string): boolean {
	if (!lacksTeamMember(db, teamId, identityId)) return true;
	if (isTeamMemberRemoved(db, teamId, identityId)) return false;
	if (!db.prepare(PERSON_SQL).get(identityId)) return false;
	const { mode } = db.prepare(TEAM_SQL).get(teamId) as { mode: string };
	const isReviewed = mode === "reviewed_allowlist";
	const status = isReviewed ? "reviewed_active" : "active";
	const membership = { teamId, identityId };
	const now = new Date().toISOString();
	db.prepare(
		`INSERT INTO policy_team_memberships(
		 team_id, identity_id, role, status, provenance, revision, migration_state,
		 source_fingerprint, idempotency_key, created_at, updated_at
		 ) VALUES (?, ?, 'member', ?, 'admin_roster', ?, 'user_managed', NULL, ?, ?, ?)
		 ON CONFLICT(team_id, identity_id) DO UPDATE SET
		 status = excluded.status, revision = excluded.revision, updated_at = excluded.updated_at`,
	).run(
		teamId,
		identityId,
		status,
		recipientPolicyDigest("team-member-roster-revision-v1", { ...membership, now }),
		recipientPolicyDigest("team-member-roster-idempotency-v1", membership),
		now,
		now,
	);
	// A reviewed Team's setup no longer describes its members.
	if (isReviewed)
		db.prepare(
			"UPDATE policy_teams SET source_fingerprint = NULL, updated_at = ? WHERE team_id = ?",
		).run(now, teamId);
	wakeRecipientPoliciesForProjectIdentities(db, sharedProjects(db, teamId), now);
	return true;
}
