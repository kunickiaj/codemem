import type { Database } from "./db.js";
import { normalizedCoordinatorId } from "./sync-http-client.js";
import { teamCoordinatorLinkState } from "./team-member-removal-lookup.js";
import {
	readEffectiveTeamDeviceDecisions,
	teamRecoveryExcludedDeviceIds,
} from "./team-recovery-exclusions.js";

type MoveSource = { scope_id: string; group_id: string; coordinator_id: string; kind: string };
type MoveTeam = { team_id: string; display_name: string };

export function projectMoveTeamLinks(db: Database, source: MoveSource, projectTeamIds: string[]) {
	const targeted = db
		.prepare(`SELECT DISTINCT team.team_id, team.display_name FROM policy_teams AS team
		 JOIN legacy_team_setup_drafts AS draft ON draft.completed_team_id = team.team_id
		 JOIN legacy_team_setup_draft_projects AS project ON project.attempt_id = draft.attempt_id
		 WHERE project.target_scope_id = ? AND draft.state = 'completed'`)
		.all(source.scope_id) as MoveTeam[];
	const coordinator = normalizedCoordinatorId(source.coordinator_id);
	const location = (teamId: string) => {
		const link = teamCoordinatorLinkState(db, teamId);
		if (link.state !== "linked" || coordinator === null) return "unknown";
		return link.groupId === source.group_id &&
			normalizedCoordinatorId(link.coordinatorId) === coordinator
			? "source"
			: "other";
	};
	const matchesGroup = (team: MoveTeam) => location(team.team_id) === "source";
	const targets = targeted.map(({ team_id }) => team_id);
	const projectTeamsInAnotherGroup = projectTeamIds.filter((id) => location(id) === "other");
	const teamInAnotherGroup =
		projectTeamsInAnotherGroup.length > 0 || targets.some((id) => location(id) === "other");
	if (targeted.length)
		return {
			teams: targeted.filter(matchesGroup),
			targets,
			explicit: true,
			teamInAnotherGroup,
			projectTeamsInAnotherGroup,
		};
	const available =
		source.kind === "team" || source.kind === "team_default"
			? (db
					.prepare("SELECT team_id, display_name FROM policy_teams ORDER BY team_id")
					.all() as MoveTeam[])
			: [];
	const teams = available.filter(matchesGroup);
	return {
		teams,
		targets: teams.map(({ team_id }) => team_id),
		explicit: false,
		teamInAnotherGroup,
		projectTeamsInAnotherGroup,
	};
}

export function projectMoveTeamExclusions(db: Database, teams: string[]): Set<string> {
	if (!teams.length) return new Set();
	return new Set([
		...teams.flatMap((id) => [...teamRecoveryExcludedDeviceIds(db, id)]),
		...readEffectiveTeamDeviceDecisions(db)
			.filter(({ team_id, decision }) => decision === "excluded" && teams.includes(team_id))
			.map(({ device_id }) => device_id),
	]);
}
