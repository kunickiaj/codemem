import { isSpaceOfAdoptedGroup } from "./coordinator-adopted-groups.js";
import type { Database } from "./db.js";
import {
	isFilesystemRootProjectIdentity,
	isMigratableLegacyTeamProjectIdentity,
} from "./legacy-team-project-policy.js";
import { deriveRecipientPolicyEffectiveDevicesFromDatabase } from "./recipient-policy-reconciliation.js";
import { readScopeCoordinatorGroup } from "./scope-membership-evidence.js";
import { projectsHeldInScope } from "./scope-project-mappings.js";
import { hasRefusal, type ScopeRefusal, type ScopeRefusalReason } from "./scope-refusal.js";
import { readTeamDeviceEligibility } from "./team-device-eligibility-read.js";
import { outrightRefusalReason } from "./team-device-outright-refusal.js";
import { isRemovedByTeamGroup } from "./team-member-removal-lookup.js";
import { isTeamRecoveryExcluded } from "./team-recovery-exclusions.js";
import { isTeamRecoveryHeld } from "./team-recovery-holds.js";
import { teamRecoverySkippedProjectIdentities } from "./team-recovery-skipped-projects.js";

/**
 * Scope admission for devices tied to a reviewed Team setup, decided from the
 * current state on every check instead of rows written at quarantine.
 *
 * A device is refused a scope when all of these hold now:
 * - the scope holds a Project of a reviewed setup Team: a setup target, a
 *   current mapping of any provenance (an exact one, or a pattern-only one that
 *   matches the Project), or stored memories of that Project, found the way
 *   Team member removal admission finds them: by the memory's own Project, or
 *   by the repository its session recorded;
 * - the device is tied to that Team: bound to a Team member in any binding
 *   state, reviewed in the Team's setup, or left out of the Team by a Team
 *   recovery. This device is never refused;
 * - the Team is quarantined (inactive, needing setup) or held by a recovery
 *   that is not verified yet, or it is active and the device is not eligible
 *   for it now.
 *
 * On an active Team, a device with no `included` decision, or one a Team
 * recovery left out, is refused outright. A recovery exclusion ties the device
 * to the Team on its own, so rebinding the device to someone outside the Team
 * does not end it. An `included` decision alone does not admit a device
 * either: its person must still be an active member with an active identity,
 * and its binding must be active at the decided version. A device that fails
 * that is refused unless current policy gives it every Team Project the scope
 * holds some other way, such as a direct share.
 *
 * An eligible device has the Team's Projects through the Team, so it is
 * checked only for a Project the Team no longer shares: one whose Team
 * recipient is still revoked as quarantine left it, and every Project the
 * Team's last recovery skipped, whoever revoked its recipient. The scope still
 * holds that Project's memories, so current policy has to give the device the
 * Project, through the Team once it shares the Project again or some other way.
 *
 * In a Space of the Team's own group, once that group is adopted, the
 * coordinator's member list decides about the devices of a person removed from
 * the Team. An `included` device that only the recorded removal makes
 * ineligible is checked there only for a Project whose Team recipient is
 * revoked, whoever revoked it.
 *
 * A setup draft can still carry an identity that setup never shares as a
 * Project: a workspace placeholder such as `shared:default`, or a filesystem
 * root. Such an identity is not a Team Project here either, because a mapping
 * or memory that names it says nothing about the Team's Projects.
 *
 * Devices with no tie to the Team keep their access, and a Team device keeps
 * scopes that hold none of the Team's Projects. Nothing is stored, so the Team
 * leaving quarantine (a reviewed activation, or Team recovery) is the only
 * lift, and a membership cached after quarantine cannot grant a Team device.
 */

// Reviewed setup Teams in a state where admission applies, with their setup candidate.
const SETUP_TEAMS_SQL = `SELECT team.team_id, team.status,
	(SELECT draft.candidate_id FROM legacy_team_setup_drafts AS draft
	 WHERE draft.completed_team_id = team.team_id LIMIT 1) AS candidate_id
	FROM policy_teams AS team
	WHERE team.provenance = 'reviewed_team_candidate'
	  AND team.device_eligibility_mode = 'reviewed_allowlist'
	  AND (team.status = 'active' OR (team.status = 'inactive' AND team.migration_state = 'needs_setup'))`;

const TEAM_DEVICE_SQL = `SELECT 1 WHERE EXISTS (
	SELECT 1 FROM identity_devices AS device
	JOIN policy_team_memberships AS member ON member.identity_id = device.identity_id
	WHERE device.device_id = ? AND member.team_id = ?
) OR EXISTS (
	SELECT 1 FROM legacy_team_setup_draft_devices AS reviewed
	JOIN legacy_team_setup_drafts AS draft ON draft.attempt_id = reviewed.attempt_id
	WHERE reviewed.device_id = ? AND draft.candidate_id = ?
)`;

const INCLUDED_SQL = `SELECT 1 FROM policy_team_device_decisions
	WHERE team_id = ? AND device_id = ? AND decision = 'included'`;

/** The device has another person since its inclusion, and that person is a member too. */
const INCLUDED_BEFORE_REASSIGNMENT_SQL = `SELECT 1 FROM policy_team_device_decisions AS choice
	JOIN identity_devices AS device ON device.device_id = choice.device_id
	 AND device.status = 'active' AND device.assignment_version <> choice.assignment_version
	JOIN policy_team_memberships AS member ON member.identity_id = device.identity_id
	 AND member.team_id = choice.team_id AND member.status IN ('active', 'reviewed_active')
	WHERE choice.team_id = ? AND choice.device_id = ? AND choice.decision = 'included'`;

/**
 * The person a device with a decision is for, while its binding is the one that was decided and
 * no membership of the person is left that a removal would have revoked.
 */
const INCLUDED_PERSON_SQL = `SELECT device.identity_id FROM policy_team_device_decisions AS choice
	JOIN identity_devices AS device ON device.device_id = choice.device_id
	 AND device.status = 'active' AND device.assignment_version = choice.assignment_version
	JOIN actors AS person ON person.actor_id = device.identity_id
	 AND person.status = 'active' AND person.merged_into_actor_id IS NULL
	WHERE choice.team_id = ? AND choice.device_id = ?
	  AND NOT EXISTS (SELECT 1 FROM policy_team_memberships AS member
	    WHERE member.team_id = choice.team_id AND member.identity_id = device.identity_id
	      AND member.status <> 'revoked')`;

// The Team's Projects, from its setup and its recipients, each as the identity
// recipient policy knows it by and one identity its memories may carry. A
// recipient counts while active, or revoked by quarantine, which keeps the setup
// provenance and marks it as needing setup. A Project someone removed from the
// Team does not.
const TEAM_PROJECTS_SQL = `SELECT canonical_project_identity AS identity,
	canonical_project_identity AS alias FROM project_recipients
	WHERE recipient_kind = 'team' AND recipient_id = ? AND (
	  status = 'active'
	  OR (status = 'revoked' AND provenance = 'reviewed_team_setup' AND migration_state = 'needs_setup')
	)
	UNION
	SELECT project.resolved_project_identity, project.resolved_project_identity
	FROM legacy_team_setup_draft_projects AS project
	JOIN legacy_team_setup_drafts AS draft ON draft.attempt_id = project.attempt_id
	WHERE draft.candidate_id = ? AND project.resolved_project_identity IS NOT NULL
	UNION
	SELECT COALESCE(project.resolved_project_identity, project.source_project_identity),
	project.source_project_identity
	FROM legacy_team_setup_draft_projects AS project
	JOIN legacy_team_setup_drafts AS draft ON draft.attempt_id = project.attempt_id
	WHERE draft.candidate_id = ?`;

// Projects whose Team recipient is still as quarantine left it. On an active Team
// that means whatever made the Team active again did not share them again.
const UNSHARED_PROJECTS_SQL = `SELECT canonical_project_identity FROM project_recipients
	WHERE recipient_kind = 'team' AND recipient_id = ? AND status = 'revoked'
	  AND provenance = 'reviewed_team_setup' AND migration_state = 'needs_setup'`;

const REVOKED_PROJECTS_SQL = `SELECT canonical_project_identity FROM project_recipients
	WHERE recipient_kind = 'team' AND recipient_id = ? AND status = 'revoked'`;

// Whether a setup put the Project, by its resolved or source identity, in the scope.
const SETUP_TARGET_PROJECT_SQL = `SELECT 1 FROM legacy_team_setup_draft_projects AS project
	JOIN legacy_team_setup_drafts AS draft ON draft.attempt_id = project.attempt_id
	WHERE draft.candidate_id = ? AND project.target_scope_id = ?
	  AND (project.resolved_project_identity = ? OR project.source_project_identity = ?) LIMIT 1`;

interface SetupTeam {
	team_id: string;
	status: string;
	candidate_id: string | null;
}

function hasRow(db: Database, sql: string, ...values: unknown[]): boolean {
	return db.prepare(sql).get(...values) !== undefined;
}

function localDeviceId(db: Database): string | null {
	const id = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	return typeof id === "string" ? id : null;
}

function isTeamDevice(db: Database, team: SetupTeam, deviceId: string): boolean {
	return hasRow(db, TEAM_DEVICE_SQL, deviceId, team.team_id, deviceId, team.candidate_id ?? "");
}

interface TeamProject {
	/** The identity recipient policy knows the Project by. */
	identity: string;
	/** Every identity its memories may carry: that one, and each source identity a setup resolved to it. */
	aliases: string[];
}

/**
 * Whether the identity can name a Team Project, rather than a workspace
 * placeholder or a filesystem root. A `peer-received:` identity always counts:
 * setup admits one only with local inventory, but admission must not lose a
 * shared Project when that inventory later changes or is absent here.
 */
function isProjectIdentity(identity: string): boolean {
	return (
		(identity.trim().startsWith("peer-received:") ||
			isMigratableLegacyTeamProjectIdentity(identity)) &&
		!isFilesystemRootProjectIdentity(identity)
	);
}

function teamProjects(db: Database, team: SetupTeam): TeamProject[] {
	const candidate = team.candidate_id ?? "";
	const rows = db.prepare(TEAM_PROJECTS_SQL).all(team.team_id, candidate, candidate) as Array<{
		identity: string;
		alias: string;
	}>;
	// A placeholder source resolved to a real Project keeps the Project through
	// the row that names the resolved identity alone, so the setup target still
	// counts. Memories filed under the placeholder do not.
	const projectRows = rows.filter(
		(row) => isProjectIdentity(row.identity) && isProjectIdentity(row.alias),
	);
	const aliases = new Map<string, string[]>();
	for (const row of projectRows)
		aliases.set(row.identity, [...(aliases.get(row.identity) ?? []), row.alias]);
	return [...aliases].map(([identity, names]) => ({ identity, aliases: names }));
}

/** Whether the scope holds the Project: as a setup target, by a mapping, or as stored memories. */
function scopeHoldsProject(
	db: Database,
	team: SetupTeam,
	scopeId: string,
	project: TeamProject,
	held: (projectId: string) => boolean,
): boolean {
	const candidate = team.candidate_id ?? "";
	const target = project.aliases.some((alias) =>
		hasRow(db, SETUP_TARGET_PROJECT_SQL, candidate, scopeId, alias, alias),
	);
	return target || project.aliases.some(held);
}

function scopeHoldsTeamProject(db: Database, team: SetupTeam, scopeId: string): boolean {
	const projects = teamProjects(db, team);
	if (projects.length === 0) return false;
	const held = projectsHeldInScope(db, scopeId);
	return projects.some((project) => scopeHoldsProject(db, team, scopeId, project, held));
}

/** Whether current policy gives the device the Project by any path. */
function policyAuthorizes(db: Database, projectIdentity: string, deviceId: string): boolean {
	const derivation = deriveRecipientPolicyEffectiveDevicesFromDatabase(db, projectIdentity);
	if (derivation.status === "blocked") return false;
	return derivation.devices.some((device) => device.deviceId === deviceId);
}

/** Projects the Team does not share now: left revoked by quarantine, or skipped by its last recovery. */
function unsharedProjectIdentities(db: Database, teamId: string): Set<string> {
	return new Set([
		...(db.prepare(UNSHARED_PROJECTS_SQL).pluck().all(teamId) as string[]),
		...teamRecoverySkippedProjectIdentities(db, teamId),
	]);
}

/**
 * Whether only a recorded removal from this Team ends the included device's eligibility, in a
 * Space where the coordinator's member list decides about that.
 */
function isLeftToCoordinator(
	db: Database,
	{ teamId, scopeId, deviceId }: { teamId: string; scopeId: string; deviceId: string },
): boolean {
	if (!isSpaceOfAdoptedGroup(db, scopeId)) return false;
	const { coordinatorId, groupId } = readScopeCoordinatorGroup(db, scopeId);
	const identityId = db.prepare(INCLUDED_PERSON_SQL).pluck().get(teamId, deviceId);
	if (!coordinatorId || !groupId || typeof identityId !== "string") return false;
	return isRemovedByTeamGroup(db, { teamId, identityId }, { coordinatorId, groupId });
}

/** Projects whose sharing with the Team was ended, by anyone, whether the setup knew them or not. */
function endedProjects(db: Database, team: SetupTeam): TeamProject[] {
	const ended = db.prepare(REVOKED_PROJECTS_SQL).pluck().all(team.team_id) as string[];
	const known = new Map(teamProjects(db, team).map((project) => [project.identity, project]));
	return ended
		.filter(isProjectIdentity)
		.map((identity) => known.get(identity) ?? { identity, aliases: [identity] });
}

/**
 * The Projects that an included device needs another path to. An eligible device needs one only
 * to a Project the Team no longer shares. So does one that only a removal left to the coordinator
 * makes ineligible. A device whose person or binding no longer makes it a Team device for any
 * other reason needs one to every Team Project.
 */
function projectsToCheck(
	db: Database,
	team: SetupTeam,
	input: { scopeId: string; deviceId: string },
): TeamProject[] {
	const eligibility = readTeamDeviceEligibility(db, team.team_id);
	if (eligibility?.status !== "eligible") return teamProjects(db, team);
	if (eligibility.eligibleDeviceIds.includes(input.deviceId)) {
		const unshared = unsharedProjectIdentities(db, team.team_id);
		if (unshared.size === 0) return [];
		return teamProjects(db, team).filter((project) => unshared.has(project.identity));
	}
	const leftToCoordinator = isLeftToCoordinator(db, { teamId: team.team_id, ...input });
	return leftToCoordinator ? endedProjects(db, team) : teamProjects(db, team);
}

/**
 * Why an active Team refuses the scope to one of its devices, or null. The cheap
 * rows are read first: most devices are eligible, on a Team that shares every
 * one of its Projects, and never reach the Projects.
 */
function activeTeamRefusal(
	db: Database,
	team: SetupTeam,
	input: { scopeId: string; deviceId: string; leftOut: boolean },
): ScopeRefusalReason | null {
	const { scopeId, deviceId } = input;
	if (input.leftOut || !hasRow(db, INCLUDED_SQL, team.team_id, deviceId)) {
		if (!scopeHoldsTeamProject(db, team, scopeId)) return null;
		return outrightRefusalReason(db, { teamId: team.team_id, deviceId });
	}
	const projects = projectsToCheck(db, team, { scopeId, deviceId });
	if (projects.length === 0) return null;
	const held = projectsHeldInScope(db, scopeId);
	const lacksAccess = projects
		.filter((project) => scopeHoldsProject(db, team, scopeId, project, held))
		.some((project) => !policyAuthorizes(db, project.identity, deviceId));
	if (!lacksAccess) return null;
	const outdated = hasRow(db, INCLUDED_BEFORE_REASSIGNMENT_SQL, team.team_id, deviceId);
	return outdated ? "not_reviewed" : "no_other_access";
}

// Answers are reused until any connection commits or this one writes, so a sync
// pass that checks the same scope for every op reads the tables once. Inside a
// transaction nothing is cached or reused: total_changes() keeps counting writes
// a rollback undoes, so an answer made there could outlive the rolled-back state.
const answerCache = new WeakMap<Database, { version: string; answers: Map<string, boolean> }>();

function storeVersion(db: Database): string {
	// A read-only statement: reads on read-only connections must not call db.pragma.
	const dataVersion = db.prepare("PRAGMA data_version").pluck().get();
	const changes = db.prepare("SELECT total_changes()").pluck().get();
	return `${dataVersion}:${changes}`;
}

/** Whether a reviewed setup Team's state refuses this scope to this device now. */
export function teamSetupRefusesScope(
	db: Database,
	input: { scopeId: string; deviceId: string },
): boolean {
	if (db.inTransaction) return hasRefusal(teamSetupRefusals(db, input));
	const version = storeVersion(db);
	let cached = answerCache.get(db);
	if (!cached || cached.version !== version) {
		cached = { version, answers: new Map() };
		answerCache.set(db, cached);
	}
	const key = `${input.scopeId}\u0000${input.deviceId}`;
	const known = cached.answers.get(key);
	if (known !== undefined) return known;
	const answer = hasRefusal(teamSetupRefusals(db, input));
	cached.answers.set(key, answer);
	return answer;
}

function setupTeams(db: Database): SetupTeam[] {
	try {
		return db.prepare(SETUP_TEAMS_SQL).all() as SetupTeam[];
	} catch (error) {
		// A store without recipient policy tables has no Teams to enforce.
		if (error instanceof Error && /no such table/u.test(error.message)) return [];
		throw error;
	}
}

/** Why the Team refuses the device the scope, or null when it doesn't. */
function setupTeamRefusal(
	db: Database,
	team: SetupTeam,
	input: { scopeId: string; deviceId: string },
): ScopeRefusalReason | null {
	// A device a recovery left out stays tied to the Team whoever it is bound to now.
	const leftOut = isTeamRecoveryExcluded(db, team.team_id, input.deviceId);
	if (!leftOut && !isTeamDevice(db, team, input.deviceId)) return null;
	// A Team whose recovery is not verified yet serves its devices nothing, as if quarantined.
	if (team.status !== "active" || isTeamRecoveryHeld(db, team.team_id))
		return scopeHoldsTeamProject(db, team, input.scopeId) ? "team_held" : null;
	return activeTeamRefusal(db, team, { ...input, leftOut });
}

/** Each reviewed setup Team that refuses the device the scope now, with the reason. */
export function* teamSetupRefusals(
	db: Database,
	input: { scopeId: string; deviceId: string },
): Generator<ScopeRefusal> {
	const teams = setupTeams(db);
	if (teams.length === 0 || input.deviceId === localDeviceId(db)) return;
	for (const team of teams) {
		const reason = setupTeamRefusal(db, team, input);
		if (reason) yield { reason, teamId: team.team_id };
	}
}
