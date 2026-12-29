import { createHash } from "node:crypto";
import type { Database } from "./db.js";
import { wakeRecipientPoliciesForProjectIdentities } from "./device-identity-binding.js";
import { TEAM_DEVICE_REVIEW_PROVENANCE } from "./recipient-policy-identifiers.js";
import { readTeamDeviceEligibility } from "./team-device-eligibility-read.js";
import { isLeftOutBySetup } from "./team-device-outright-refusal.js";
import { isTeamMemberRemoved, teamCoordinatorLinkConflicts } from "./team-member-removal-lookup.js";
import { isTeamRecoveryExcluded } from "./team-recovery-exclusions.js";
import { isTeamRecoveryHeld } from "./team-recovery-holds.js";

/*
 * Reviewing which of a Team member's devices receive the Team's Projects, after
 * the Team is set up.
 *
 * A Team set up from an older coordinator group admits only the devices someone
 * reviewed (`reviewed_allowlist`). Setup records those decisions, and moving a
 * device to another person record clears them "until the Team is reviewed
 * again". This is that review: an admin device includes or excludes one device
 * of an active member.
 *
 * A decision is bound to the device's current binding version, so it lapses
 * when the device moves to another person, as setup decisions do. A device that
 * a Team recovery left out stays out. A device the Team's setup reviewed and left
 * out is not included here either, because Team recovery would then refuse it. A
 * Team that is quarantined or held by an unverified recovery is not reviewed
 * here; recovery decides its devices.
 */

export { TEAM_DEVICE_REVIEW_PROVENANCE };

export type TeamDeviceReviewDecision = "included" | "excluded";

export type TeamDeviceReviewRejection =
	| "team_not_found"
	| "team_not_reviewable"
	| "device_not_found"
	| "device_assignment_changed"
	| "device_left_out_by_recovery"
	| "device_excluded_by_setup";

export interface TeamReviewDevice {
	deviceId: string;
	displayName: string | null;
	identityId: string;
	identityDisplayName: string | null;
	/** The binding version a decision must name. */
	assignmentVersion: number;
	/** The decision on record for the current binding, or null when there is none. */
	decision: "included" | "excluded" | "unresolved" | null;
	/** Whether the device receives the Team's Projects now. */
	eligible: boolean;
	/** A Team recovery left this device out for good. */
	leftOutByRecovery: boolean;
}

export type TeamDeviceReviewListing =
	| { state: "listed"; teamId: string; devices: TeamReviewDevice[] }
	| { state: "rejected"; error: TeamDeviceReviewRejection };

export type TeamDeviceReviewResult =
	| { state: "saved"; changed: boolean; device: TeamReviewDevice }
	| { state: "rejected"; error: TeamDeviceReviewRejection };

interface MemberDeviceRow {
	device_id: string;
	display_name: string | null;
	identity_id: string;
	identity_display_name: string | null;
	assignment_version: number;
}

// Active devices of the Team's active reviewed members whose person record is active.
const MEMBER_DEVICES_SQL = `SELECT device.device_id, device.display_name, device.identity_id,
	actor.display_name AS identity_display_name, device.assignment_version
	FROM identity_devices AS device
	JOIN policy_team_memberships AS member
	  ON member.identity_id = device.identity_id AND member.team_id = ?
	  AND member.status = 'reviewed_active'
	JOIN actors AS actor ON actor.actor_id = device.identity_id
	  AND actor.status = 'active' AND actor.merged_into_actor_id IS NULL
	WHERE device.status = 'active'
	ORDER BY lower(COALESCE(device.display_name, device.device_id)), device.device_id`;

/** Member devices, leaving out anyone removed from the Team. */
function memberDevices(db: Database, teamId: string): MemberDeviceRow[] {
	return (db.prepare(MEMBER_DEVICES_SQL).all(teamId) as MemberDeviceRow[]).filter(
		(row) => !isTeamMemberRemoved(db, teamId, row.identity_id),
	);
}

function reviewableTeam(db: Database, teamId: string): TeamDeviceReviewRejection | null {
	const team = db
		.prepare("SELECT status, device_eligibility_mode FROM policy_teams WHERE team_id = ?")
		.get(teamId) as { status: string; device_eligibility_mode: string } | undefined;
	if (!team) return "team_not_found";
	if (team.status !== "active" || team.device_eligibility_mode !== "reviewed_allowlist")
		return "team_not_reviewable";
	if (isTeamRecoveryHeld(db, teamId)) return "team_not_reviewable";
	// No removal applies to a Team whose coordinator group is a conflict, so its devices wait too.
	if (teamCoordinatorLinkConflicts(db).includes(teamId)) return "team_not_reviewable";
	return null;
}

function decisionFor(
	db: Database,
	teamId: string,
	row: MemberDeviceRow,
): TeamReviewDevice["decision"] {
	const decision = db
		.prepare(
			`SELECT decision FROM policy_team_device_decisions
			 WHERE team_id = ? AND device_id = ? AND assignment_version = ?`,
		)
		.pluck()
		.get(teamId, row.device_id, row.assignment_version);
	if (decision === "included" || decision === "excluded" || decision === "unresolved")
		return decision;
	return null;
}

function reviewDevices(db: Database, teamId: string): TeamReviewDevice[] {
	const eligibility = readTeamDeviceEligibility(db, teamId);
	const eligible = new Set(eligibility?.status === "eligible" ? eligibility.eligibleDeviceIds : []);
	const rows = memberDevices(db, teamId);
	return rows.map((row) => ({
		deviceId: row.device_id,
		displayName: row.display_name,
		identityId: row.identity_id,
		identityDisplayName: row.identity_display_name,
		assignmentVersion: row.assignment_version,
		decision: decisionFor(db, teamId, row),
		eligible: eligible.has(row.device_id),
		leftOutByRecovery: isTeamRecoveryExcluded(db, teamId, row.device_id),
	}));
}

/** The member devices of a reviewed Team, with their decisions and current access. */
export function listTeamReviewDevices(db: Database, teamId: string): TeamDeviceReviewListing {
	const refusal = reviewableTeam(db, teamId);
	if (refusal) return { state: "rejected", error: refusal };
	return { state: "listed", teamId, devices: reviewDevices(db, teamId) };
}

function teamProjectIdentities(db: Database, teamId: string): string[] {
	return db
		.prepare(
			`SELECT DISTINCT canonical_project_identity FROM project_recipients
			 WHERE recipient_kind = 'team' AND recipient_id = ? AND status = 'active'`,
		)
		.pluck()
		.all(teamId) as string[];
}

function writeDecision(
	db: Database,
	input: { teamId: string; deviceId: string; decision: TeamDeviceReviewDecision },
	assignmentVersion: number,
	now: string,
): void {
	const revision = createHash("sha256")
		.update(
			JSON.stringify([
				"team-device-review-v1",
				input.teamId,
				input.deviceId,
				input.decision,
				assignmentVersion,
			]),
		)
		.digest("hex");
	db.prepare(
		`INSERT INTO policy_team_device_decisions(
		 team_id, device_id, decision, assignment_version, provenance, revision, created_at, updated_at
		 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(team_id, device_id) DO UPDATE SET
		 decision = excluded.decision, assignment_version = excluded.assignment_version,
		 provenance = excluded.provenance, revision = excluded.revision,
		 updated_at = excluded.updated_at`,
	).run(
		input.teamId,
		input.deviceId,
		input.decision,
		assignmentVersion,
		TEAM_DEVICE_REVIEW_PROVENANCE,
		revision,
		now,
		now,
	);
}

const EXCLUDED_SQL = `SELECT 1 FROM policy_team_device_decisions
	WHERE team_id = ? AND device_id = ? AND decision = 'excluded'`;

const TAKES_ALL_SQL = `SELECT 1 FROM policy_teams
	WHERE team_id = ? AND status = 'active' AND device_eligibility_mode = 'person_all_devices'`;

/** Whether the Team takes all devices of its people, apart from excluded ones. */
export const takesAllDevices = (db: Database, teamId: string): boolean =>
	db.prepare(TAKES_ALL_SQL).get(teamId) !== undefined;

/** Whether this device's records give the other one to this person. */
export const isDeviceOf = (db: Database, deviceId: string, identityId: string | null): boolean =>
	db
		.prepare(
			"SELECT 1 FROM identity_devices WHERE device_id = ? AND identity_id = ? AND status = 'active'",
		)
		.get(deviceId, identityId) !== undefined;

/**
 * Excludes a device from a Team that takes all devices, or ends the exclusion. There is no
 * inclusion to record in such a Team. Call it inside a transaction.
 */
export function setExcludedFromAllDevices(
	db: Database,
	input: { teamId: string; deviceId: string; decision: TeamDeviceReviewDecision },
): void {
	const { teamId, deviceId, decision } = input;
	const isExcluded = db.prepare(EXCLUDED_SQL).get(teamId, deviceId) !== undefined;
	if (isExcluded === (decision === "excluded")) return;
	const now = new Date().toISOString();
	// The exclusion holds whoever has the device, so it isn't for one binding version.
	if (decision === "excluded") writeDecision(db, input, 0, now);
	else
		db.prepare("DELETE FROM policy_team_device_decisions WHERE team_id = ? AND device_id = ?").run(
			teamId,
			deviceId,
		);
	wakeRecipientPoliciesForProjectIdentities(db, teamProjectIdentities(db, teamId), now);
}

/**
 * Includes or excludes one member device of a reviewed Team. `assignmentVersion`
 * is the version the reviewer saw; a device bound again since is refused.
 */
export function commitTeamDeviceDecision(
	db: Database,
	input: {
		teamId: string;
		deviceId: string;
		decision: TeamDeviceReviewDecision;
		assignmentVersion: number;
		now?: string;
	},
): TeamDeviceReviewResult {
	const now = input.now ?? new Date().toISOString();
	return db
		.transaction((): TeamDeviceReviewResult => {
			const refusal = reviewableTeam(db, input.teamId);
			if (refusal) return { state: "rejected", error: refusal };
			const row = memberDevices(db, input.teamId).find(
				(candidate) => candidate.device_id === input.deviceId,
			);
			if (!row) return { state: "rejected", error: "device_not_found" };
			if (row.assignment_version !== input.assignmentVersion)
				return { state: "rejected", error: "device_assignment_changed" };
			if (isTeamRecoveryExcluded(db, input.teamId, input.deviceId))
				return { state: "rejected", error: "device_left_out_by_recovery" };
			if (input.decision === "included" && isLeftOutBySetup(db, input.teamId, input.deviceId))
				return { state: "rejected", error: "device_excluded_by_setup" };
			const changed = decisionFor(db, input.teamId, row) !== input.decision;
			if (changed) {
				writeDecision(db, input, row.assignment_version, now);
				wakeRecipientPoliciesForProjectIdentities(db, teamProjectIdentities(db, input.teamId), now);
			}
			const device = reviewDevices(db, input.teamId).find(
				(candidate) => candidate.deviceId === input.deviceId,
			);
			if (!device) return { state: "rejected", error: "device_not_found" };
			return { state: "saved", changed, device };
		})
		.immediate();
}
