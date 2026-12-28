import type { Database } from "./db.js";
import { hasRefusal, type ScopeRefusal } from "./scope-refusal.js";
import { teamProjectsHeldInScope } from "./team-member-removal-admission.js";
import { teamCoordinatorLinkConflicts } from "./team-member-removal-lookup.js";

/*
 * Sync admission for a Team whose coordinator group is a conflict: its groups
 * disagree, or nothing here names one and its coordinator reports Team
 * invitations from more than one group. This machine cannot tell which group's
 * removals apply to such a Team, so it serves no one access through the Team:
 * a device bound to a person who is or was a Team member is refused every
 * scope that holds one of the Team's Projects. This device, and every device of
 * this device's own person, keep their access.
 *
 * The decision reads current state on every request. It lifts once the Team's
 * group is resolved, for example when an admin binds the Team on the
 * coordinator and the next enrollment check records that binding.
 */

const LOCAL_DEVICE_SQL = "SELECT device_id FROM sync_device LIMIT 1";

// The device is bound to the same person as this device.
const SAME_PERSON_SQL = `SELECT 1 FROM identity_devices AS device
	JOIN identity_devices AS local ON local.identity_id = device.identity_id
	WHERE device.device_id = ? AND device.status = 'active'
	  AND local.device_id = ? AND local.status = 'active' LIMIT 1`;

// The device is bound to a person who is, or was, a member of the Team, in
// any membership state: a revoked member's cached access must not return.
const TEAM_MEMBER_DEVICE_SQL = `SELECT 1 FROM identity_devices AS device
	JOIN policy_team_memberships AS member ON member.identity_id = device.identity_id
	WHERE device.device_id = ? AND member.team_id = ? LIMIT 1`;

function conflictedTeams(db: Database): string[] {
	try {
		return teamCoordinatorLinkConflicts(db);
	} catch (error) {
		// A store without recipient policy tables has no Teams to enforce.
		if (error instanceof Error && /no such table/u.test(error.message)) return [];
		throw error;
	}
}

/** Whether a Team with a conflicting coordinator group refuses this scope to this device now. */
export function teamGroupConflictRefusesScope(
	db: Database,
	input: { scopeId: string; deviceId: string },
): boolean {
	return hasRefusal(teamGroupConflictRefusals(db, input));
}

/** Each Team with a conflicting coordinator group that refuses the device the scope. */
export function* teamGroupConflictRefusals(
	db: Database,
	input: { scopeId: string; deviceId: string },
): Generator<ScopeRefusal> {
	const teams = conflictedTeams(db);
	if (teams.length === 0) return;
	const local = db.prepare(LOCAL_DEVICE_SQL).pluck().get();
	if (typeof local === "string") {
		if (input.deviceId === local) return;
		if (db.prepare(SAME_PERSON_SQL).get(input.deviceId, local)) return;
	}
	const members = teams.filter((teamId) =>
		Boolean(db.prepare(TEAM_MEMBER_DEVICE_SQL).get(input.deviceId, teamId)),
	);
	if (members.length === 0) return;
	const heldProjects = teamProjectsHeldInScope(db, input.scopeId);
	for (const teamId of members)
		if (heldProjects(teamId).length > 0) yield { reason: "team_in_conflict", teamId };
}
