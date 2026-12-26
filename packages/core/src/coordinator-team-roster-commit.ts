import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { requireReadBatch, writeGuarded } from "./coordinator-auth-read-set.js";
import {
	type CommitRefusal,
	editor,
	type ReviewedEdit,
	reviewRefusal,
} from "./coordinator-space-audience-commit.js";
import { membershipStatements } from "./coordinator-space-membership-write.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import {
	planTeamRoster,
	readTeamRoster,
	type TeamRosterEdit,
	type TeamRosterPlan,
	type TeamRosterRefusal,
	type TeamRosterView,
	type TeamTarget,
} from "./coordinator-team-roster-plan.js";

export interface TeamRosterCommit extends TeamRosterEdit, ReviewedEdit {}

export type TeamRosterCommitRefusal = TeamRosterRefusal | CommitRefusal;

export interface CommittedTeamRoster extends Omit<TeamRosterPlan, "kind"> {
	readonly kind: "committed";
	readonly commitId: string;
}

interface Write {
	readonly plan: TeamRosterPlan;
	readonly commitId: string;
	readonly signedBy: string;
	readonly now: string;
}

function rosterStatements({ plan, commitId, signedBy, now }: Write): AuthLinkStatement[] {
	const { groupId, teamId, revision, digest } = plan;
	const { deviceMode, memberIdentityIds, deviceChoices } = plan.contents;
	const people = JSON.stringify(memberIdentityIds);
	const choices = JSON.stringify(deviceChoices.map((choice) => Object.values(choice)));
	return [
		{
			sql: `INSERT INTO main.coordinator_access_commits
			 (commit_id, group_id, kind, subject_id, revision, plan_digest, signed_by_device_id, created_at)
			 VALUES (?, ?, 'team_edit', ?, ?, ?, ?, ?)`,
			values: [commitId, groupId, teamId, revision, digest, signedBy, now],
		},
		{
			// An edit keeps who gave the Team its first roster, and when.
			sql: `INSERT INTO main.coordinator_teams
			 (team_id, revision, device_mode, adopted_by_device_id, adopted_at) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (team_id) DO UPDATE
			  SET revision = excluded.revision, device_mode = excluded.device_mode`,
			values: [teamId, revision, deviceMode, signedBy, now],
		},
		{ sql: "DELETE FROM main.coordinator_team_members WHERE team_id = ?", values: [teamId] },
		{
			sql: "DELETE FROM main.coordinator_team_device_choices WHERE team_id = ?",
			values: [teamId],
		},
		{
			sql: `INSERT INTO main.coordinator_team_members (team_id, identity_id)
			 SELECT ?, value FROM json_each(?)`,
			values: [teamId, people],
		},
		{
			sql: `INSERT INTO main.coordinator_team_device_choices
			 (team_id, device_id, ownership_binding_id, key_fingerprint, decision)
			 SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'),
			  json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?)`,
			values: [teamId, choices],
		},
		storedRosterStatement({ teamId, revision, deviceMode, people, choices }),
	];
}

/** Aborts the batch unless the stored roster is the reviewed one. */
function storedRosterStatement(roster: {
	readonly teamId: string;
	readonly revision: number;
	readonly deviceMode: string;
	readonly people: string;
	readonly choices: string;
}): AuthLinkStatement {
	const { teamId, revision, deviceMode, people, choices } = roster;
	return {
		sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM main.coordinator_teams
		  WHERE team_id = ? AND revision = ? AND device_mode = ?)
		 AND json_array_length(?) = (SELECT count(*) FROM main.coordinator_team_members
		  WHERE team_id = ?)
		 AND json_array_length(?) = (SELECT count(*) FROM main.coordinator_team_device_choices
		  WHERE team_id = ?)
		 AND NOT EXISTS (SELECT value FROM json_each(?)
		  EXCEPT SELECT identity_id FROM main.coordinator_team_members WHERE team_id = ?)
		 AND NOT EXISTS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
		   json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?)
		  EXCEPT SELECT device_id, ownership_binding_id, key_fingerprint, decision
		   FROM main.coordinator_team_device_choices WHERE team_id = ?)
		 THEN 1 ELSE json_extract('{}', 'team_roster_commit_incomplete') END AS complete`,
		values: [
			...[teamId, revision, deviceMode],
			...[people, teamId, choices, teamId],
			...[people, teamId, choices, teamId],
		],
	};
}

type Backend = Required<Pick<AuthLinkBackend, "first" | "readBatch" | "batch">>;

/**
 * Replaces a Team's roster and brings the memberships of every Space that names the Team in line,
 * in one transaction or batch. It works the plan out again, and writes only the plan the admin
 * reviewed.
 */
export async function commitTeamRoster(
	backend: Backend,
	input: TeamRosterCommit,
	options: StorageLayoutOptions = {},
): Promise<CommittedTeamRoster | TeamRosterCommitRefusal> {
	const planned = await planTeamRoster(backend, input, options);
	if ("kind" in planned) return planned;
	const refusal = await reviewRefusal(planned, input);
	if (refusal) return refusal;

	const plan = { ...planned.plan, revision: planned.plan.revision + 1 };
	const write: Write = {
		plan,
		commitId: globalThis.crypto.randomUUID(),
		signedBy: input.signedBy.deviceId,
		now: new Date().toISOString(),
	};
	const written = await writeGuarded(backend, planned.guards, [
		...rosterStatements(write),
		...membershipStatements({ ...write, actor: editor(write), spaces: plan.spaces }),
	]);
	if (written !== "committed") return { kind: "refused", reason: "audience_plan_changed" };
	return { ...plan, kind: "committed", commitId: write.commitId };
}

/** What a store offers the Team roster routes. */
export interface TeamRosterEditOperations {
	read(target: TeamTarget): Promise<TeamRosterView | TeamRosterRefusal>;
	/** Writes nothing. */
	preview(edit: TeamRosterEdit): Promise<TeamRosterPlan | TeamRosterRefusal>;
	commit(request: TeamRosterCommit): Promise<CommittedTeamRoster | TeamRosterCommitRefusal>;
}

export function teamRosterEditOperations(
	backend: AuthLinkBackend,
	options: StorageLayoutOptions = {},
): TeamRosterEditOperations {
	const atomic: Backend = { ...backend, readBatch: requireReadBatch(backend).readBatch };
	return {
		read: (target) => readTeamRoster(atomic, target, options),
		preview: async (edit) => {
			const planned = await planTeamRoster(atomic, edit, options);
			return "plan" in planned ? planned.plan : planned;
		},
		commit: (request) => commitTeamRoster(atomic, request, options),
	};
}
