import type { Database } from "./db.js";
import type { ScopeRefusalReason } from "./scope-refusal.js";
import { isTeamMemberRemoved } from "./team-member-removal-lookup.js";
import { isTeamRecoveryExcluded } from "./team-recovery-exclusions.js";

/*
 * Why a Team that takes reviewed devices only refuses a device whatever other
 * access it has. Kept free of policy writers so sync admission can read it.
 */

/** The devices that the Team's latest completed setup listed and didn't include, with their key. */
export function devicesLeftOutBySetup(
	db: Database,
	teamId: string,
): Array<{ deviceId: string; keyFingerprint: string }> {
	return db
		.prepare(
			`SELECT reviewed.device_id AS deviceId, reviewed.key_fingerprint AS keyFingerprint
			 FROM legacy_team_setup_draft_devices AS reviewed
			 WHERE reviewed.decision <> 'included' AND reviewed.attempt_id = (
			   SELECT draft.attempt_id FROM legacy_team_setup_drafts AS draft
			   WHERE draft.completed_team_id = ? AND draft.state = 'completed'
			   ORDER BY draft.updated_at DESC, draft.attempt_id DESC LIMIT 1)
			 ORDER BY reviewed.device_id`,
		)
		.all(teamId) as Array<{ deviceId: string; keyFingerprint: string }>;
}

/**
 * Whether the Team's latest completed setup reviewed the device and did not include it.
 * Team recovery checks devices against that setup's manifest and refuses a device the
 * setup left out that is included now, so including it here would block recovery.
 */
export function isLeftOutBySetup(db: Database, teamId: string, deviceId: string): boolean {
	return devicesLeftOutBySetup(db, teamId).some((device) => device.deviceId === deviceId);
}

const DECISION_SQL =
	"SELECT decision FROM policy_team_device_decisions WHERE team_id = ? AND device_id = ?";

const MEMBERSHIPS_SQL = `SELECT member.identity_id AS identityId
	FROM identity_devices AS device
	JOIN policy_team_memberships AS member ON member.identity_id = device.identity_id
	WHERE device.device_id = ? AND device.status = 'active' AND member.team_id = ?`;

/** Whether the device belongs to a person removed from the Team, and to no current member. */
function belongsToRemovedMember(db: Database, teamId: string, deviceId: string): boolean {
	const people = db.prepare(MEMBERSHIPS_SQL).all(deviceId, teamId) as Array<{ identityId: string }>;
	return (
		people.length > 0 &&
		people.every(({ identityId }) => isTeamMemberRemoved(db, teamId, identityId))
	);
}

/** Why the Team refuses a device that it doesn't include. What can't be undone comes first. */
export function outrightRefusalReason(
	db: Database,
	{ teamId, deviceId }: { teamId: string; deviceId: string },
): ScopeRefusalReason {
	if (isTeamRecoveryExcluded(db, teamId, deviceId)) return "left_out_by_recovery";
	if (isLeftOutBySetup(db, teamId, deviceId)) return "left_out_by_setup";
	if (db.prepare(DECISION_SQL).pluck().get(teamId, deviceId) === "excluded") return "excluded";
	return belongsToRemovedMember(db, teamId, deviceId) ? "person_removed" : "not_reviewed";
}
