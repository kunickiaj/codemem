import { REFUSAL_EXPORT_VERSION } from "./adoption-refusal-export-format.js";
import type { Database } from "./db.js";
import { scopeDeviceRefusals } from "./scope-device-admission.js";
import type { ScopeRefusal } from "./scope-refusal.js";
import { devicesLeftOutBySetup } from "./team-device-outright-refusal.js";
import {
	removedTeamMemberIdentityIds,
	teamCoordinatorLinkState,
	teamMemberRemovalLinkKey,
} from "./team-member-removal-lookup.js";
import { teamRecoveryExclusionRows } from "./team-recovery-exclusions.js";
import { isTeamRecoveryHeld } from "./team-recovery-holds.js";

/*
 * What this machine refuses in a coordinator group, and the Teams behind it. Only an admin device
 * knows this, so the preview of an adoption needs it from each of them. It holds no display names.
 */

export interface ExportedRefusal extends ScopeRefusal {
	readonly deviceId: string;
}

export interface ExportedTeam {
	readonly teamId: string;
	/** `held`: a recovery isn't verified yet. `quarantined`: the Team needs its setup again. */
	readonly state: "active" | "held" | "quarantined" | "inactive";
	/** Whether the Team belongs to this group, to none, or to several. Other groups' Teams are left out. */
	readonly group: "this_group" | "none" | "conflict";
	readonly deviceMode: string;
	readonly memberIdentityIds: readonly string[];
	readonly removedIdentityIds: readonly string[];
	/** Decisions that an admin can change. An inclusion counts only for the device's current person. */
	readonly choices: readonly {
		readonly deviceId: string;
		readonly decision: "included" | "excluded";
	}[];
	/** Devices the Team refuses for good. */
	readonly permanentRefusals: readonly {
		readonly deviceId: string;
		readonly keyFingerprint: string;
		readonly reason: "left_out_by_recovery" | "left_out_by_setup";
	}[];
}

export interface RefusalExport {
	readonly version: typeof REFUSAL_EXPORT_VERSION;
	readonly coordinatorId: string;
	readonly groupId: string;
	/** The device this comes from. */
	readonly deviceId: string;
	readonly exportedAt: string;
	/** Every Space that was checked. One that isn't here is unknown, not free of refusals. */
	readonly spaces: readonly {
		readonly scopeId: string;
		readonly refusals: readonly ExportedRefusal[];
	}[];
	readonly teams: readonly ExportedTeam[];
}

export interface RefusalExportInput {
	readonly coordinatorId: string;
	readonly groupId: string;
	/** Every Space the coordinator lists for the group. */
	readonly scopeIds: readonly string[];
	readonly now: string;
}

// Every rule names a device through one of these tables, so no other device can be refused.
const DEVICE_TABLES = [
	"recipient_policy_deny_overlays",
	"identity_devices",
	"legacy_team_setup_draft_devices",
	"policy_team_recovery_exclusions",
];

function devicesThatCanBeRefused(db: Database): string[] {
	const union = DEVICE_TABLES.map((table) => `SELECT device_id FROM ${table}`).join(" UNION ");
	return db.prepare(`${union} ORDER BY device_id`).pluck().all() as string[];
}

interface TeamRow {
	team_id: string;
	status: string;
	migration_state: string;
	device_eligibility_mode: string;
}

function teamState(db: Database, team: TeamRow): ExportedTeam["state"] {
	if (isTeamRecoveryHeld(db, team.team_id)) return "held";
	if (team.status === "active") return "active";
	return team.migration_state === "needs_setup" ? "quarantined" : "inactive";
}

function teamGroup(
	db: Database,
	teamId: string,
	input: Pick<RefusalExportInput, "coordinatorId" | "groupId">,
): ExportedTeam["group"] | "other_group" {
	const link = teamCoordinatorLinkState(db, teamId);
	if (link.state !== "linked") return link.state;
	const key = teamMemberRemovalLinkKey(link.coordinatorId, link.groupId);
	const wanted = teamMemberRemovalLinkKey(input.coordinatorId, input.groupId);
	return key !== null && key === wanted ? "this_group" : "other_group";
}

function permanentRefusals(db: Database, teamId: string): ExportedTeam["permanentRefusals"] {
	const byRecovery = teamRecoveryExclusionRows(db, teamId).map(([deviceId, keyFingerprint]) => ({
		deviceId: String(deviceId),
		keyFingerprint: String(keyFingerprint),
		reason: "left_out_by_recovery" as const,
	}));
	const listed = new Set(byRecovery.map(({ deviceId }) => deviceId));
	// The setup refuses a device only while nothing includes it. See `outrightRefusalReason`.
	const included = db
		.prepare(
			"SELECT 1 FROM policy_team_device_decisions WHERE team_id = ? AND device_id = ? AND decision = 'included'",
		)
		.pluck();
	const bySetup = devicesLeftOutBySetup(db, teamId)
		.filter(({ deviceId }) => !listed.has(deviceId) && !included.get(teamId, deviceId))
		.map((device) => ({ ...device, reason: "left_out_by_setup" as const }));
	return [...byRecovery, ...bySetup];
}

const CHOICES_SQL = `SELECT choice.device_id AS deviceId, choice.decision
	FROM policy_team_device_decisions AS choice
	WHERE choice.team_id = ? AND (choice.decision = 'excluded' OR (choice.decision = 'included'
	 AND EXISTS (SELECT 1 FROM identity_devices AS device
	  WHERE device.device_id = choice.device_id AND device.status = 'active'
	   AND device.assignment_version = choice.assignment_version)))
	ORDER BY choice.device_id`;

const MEMBERS_SQL = `SELECT identity_id FROM policy_team_memberships
	WHERE team_id = ? AND status IN ('active', 'reviewed_active') ORDER BY identity_id`;

function currentMembers(
	db: Database,
	teamId: string,
	removed = removedTeamMemberIdentityIds(db, teamId),
): string[] {
	const members = db.prepare(MEMBERS_SQL).pluck().all(teamId) as string[];
	return members.filter((identityId) => !removed.has(identityId));
}

function exportedTeam(db: Database, team: TeamRow, group: ExportedTeam["group"]): ExportedTeam {
	const teamId = team.team_id;
	const removed = removedTeamMemberIdentityIds(db, teamId);
	const refusals = permanentRefusals(db, teamId);
	const refused = new Set(refusals.map(({ deviceId }) => deviceId));
	const choices = db.prepare(CHOICES_SQL).all(teamId) as Array<ExportedTeam["choices"][number]>;
	return {
		teamId,
		state: teamState(db, team),
		group,
		deviceMode: team.device_eligibility_mode,
		memberIdentityIds: currentMembers(db, teamId, removed),
		removedIdentityIds: [...removed].sort(),
		choices: choices.filter(({ deviceId }) => !refused.has(deviceId)),
		permanentRefusals: refusals,
	};
}

function exportedTeams(db: Database, input: RefusalExportInput): ExportedTeam[] {
	const teams = db
		.prepare(
			`SELECT team_id, status, migration_state, device_eligibility_mode
			 FROM policy_teams ORDER BY team_id`,
		)
		.all() as TeamRow[];
	return teams.flatMap((team) => {
		const group = teamGroup(db, team.team_id, input);
		return group === "other_group" ? [] : [exportedTeam(db, team, group)];
	});
}

export interface TeamRecords {
	readonly displayName: string;
	/** The group that this device has the Team in, compared with the one asked about. */
	readonly group: ReturnType<typeof teamGroup>;
	readonly people: number;
	readonly refusedForGood: readonly string[];
}

/** What this device has recorded about one Team, or null when it doesn't have the Team. */
export function readTeamRecords(
	db: Database,
	input: Pick<RefusalExportInput, "coordinatorId" | "groupId"> & { readonly teamId: string },
): TeamRecords | null {
	const { teamId } = input;
	return db.transaction((): TeamRecords | null => {
		const displayName = db
			.prepare("SELECT display_name FROM policy_teams WHERE team_id = ?")
			.pluck()
			.get(teamId);
		if (typeof displayName !== "string") return null;
		return {
			displayName,
			group: teamGroup(db, teamId, input),
			people: currentMembers(db, teamId).length,
			refusedForGood: permanentRefusals(db, teamId).map(({ deviceId }) => deviceId),
		};
	})();
}

/** How many sharing records this device holds, for every group. */
export interface SharingRecordCounts {
	readonly teams: number;
	readonly projectShares: number;
	readonly unfinishedEndings: number;
}

export function countSharingRecords(db: Database): SharingRecordCounts {
	const rows = (table: string) =>
		db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
	return {
		teams: rows("policy_teams"),
		projectShares: rows("project_recipients"),
		unfinishedEndings: rows("recipient_policy_deny_overlays"),
	};
}

function localDeviceId(db: Database): string {
	const deviceId = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	if (typeof deviceId !== "string") throw new Error("refusal_export_no_device");
	return deviceId;
}

/** Works out the export from one state of the store. Changes nothing. */
export function readRefusalExport(db: Database, input: RefusalExportInput): RefusalExport {
	return db.transaction((): RefusalExport => {
		const devices = devicesThatCanBeRefused(db);
		const spaces = [...new Set(input.scopeIds)].sort().map((scopeId) => ({
			scopeId,
			refusals: devices.flatMap((deviceId) =>
				[...scopeDeviceRefusals(db, { scopeId, deviceId })].map((refusal) => ({
					deviceId,
					...refusal,
				})),
			),
		}));
		return {
			version: REFUSAL_EXPORT_VERSION,
			coordinatorId: input.coordinatorId,
			groupId: input.groupId,
			deviceId: localDeviceId(db),
			exportedAt: input.now,
			spaces,
			teams: exportedTeams(db, input),
		};
	})();
}
