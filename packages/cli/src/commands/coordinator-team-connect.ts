import * as p from "@clack/prompts";
import {
	connectReadOnly,
	coordinatorBindTeamGroupAction,
	coordinatorHasTeamInvitationsAction,
	coordinatorListGroupsAction,
	coordinatorReadTeamGroupBindingsAction,
	RemoteCoordinatorRequestError,
	readTeamRecords,
	resolveDbPath,
	type TeamRecords,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addConfigOption,
	addDbOption,
	addJsonOption,
	emitJsonError,
	resolveDbOpt,
} from "../shared-options.js";
import { nameWithId, plain } from "./access-names.js";
import { coordinatorTarget, ExportError, type Options } from "./coordinator-export-refusals.js";

const say = { output: process.stderr };

const MESSAGES: Record<string, string> = {
	unauthorized: "The coordinator refused the admin secret.",
	rate_limited: "The coordinator gets too many requests. Try again in a minute.",
	group_not_found: "The coordinator doesn't have this group.",
	team_bound_to_other_group: "This Team is connected to another group. That can't be changed.",
	team_group_binding_unavailable:
		"The coordinator can't read which group each Team is in. Check its migrations.",
	team_group_binding_response_invalid:
		"The coordinator's answer can't be read. Update codemem on this device.",
	invalid_input: "This isn't a Team ID or a group ID.",
};

function codeOf(error: unknown): string {
	if (error instanceof RemoteCoordinatorRequestError) return error.code;
	return error instanceof Error ? error.message : "";
}

function connectError(error: unknown): ExportError {
	if (error instanceof ExportError) return error;
	const code = codeOf(error);
	const message = Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined;
	if (message) return new ExportError(code, message, code === "invalid_input" ? 2 : 1);
	if (error instanceof RemoteCoordinatorRequestError && error.status === 404)
		return new ExportError(
			"coordinator_outdated",
			"This coordinator can't connect a Team yet. Update it.",
		);
	return new ExportError(
		"coordinator_unavailable",
		"The coordinator couldn't be reached, or it couldn't answer. Run it again to see whether the Team is connected.",
	);
}

interface Ids {
	readonly teamId: string;
	readonly groupId: string;
}

type Target = ReturnType<typeof coordinatorTarget>;

function readRecords(ids: Ids, { remoteUrl }: Target, options: Options): TeamRecords | null {
	try {
		const db = connectReadOnly(resolveDbPath(resolveDbOpt(options)));
		try {
			return readTeamRecords(db, { ...ids, coordinatorId: remoteUrl });
		} finally {
			db.close();
		}
	} catch {
		throw new ExportError(
			"team_not_read",
			"Could not read this device's Teams. Check the database path.",
		);
	}
}

function readLocalTeam(ids: Ids, target: Target, options: Options): TeamRecords {
	const team = readRecords(ids, target, options);
	if (!team)
		throw new ExportError(
			"team_not_found",
			"This device doesn't have this Team. Check the ID, or run this on an admin device that has the Team.",
		);
	return team;
}

/** A connection is for good, so the device's own records must not contradict it. */
function requireNoOtherGroup({ group }: TeamRecords): void {
	if (group === "other_group")
		throw new ExportError(
			"team_group_mismatch",
			"This device has the Team in another group. Connect it to that group.",
		);
	if (group === "conflict")
		throw new ExportError(
			"team_link_conflict",
			"This device has the Team in more than one group, so this command doesn't connect it.",
		);
}

/** Whether the Team is connected to the group already. Throws when it can't be connected. */
async function isConnected({ teamId, groupId }: Ids, target: Target): Promise<boolean> {
	const [binding] = await coordinatorReadTeamGroupBindingsAction({ ...target, teamIds: [teamId] });
	if (binding?.state === "bound") {
		if (binding.group_id === groupId) return true;
		throw new ExportError(
			"team_bound_to_other_group",
			`This Team is connected to the group ${plain(binding.group_id)}. That can't be changed.`,
		);
	}
	// Devices hold a Team's invitations back until it is connected, so connecting it can give
	// somebody access.
	if (binding?.state !== "unbound")
		throw new ExportError(
			"team_binding_conflict",
			"More than one group has invited people to this Team. Connecting it could give them access, so this command doesn't do it.",
		);
	if (await coordinatorHasTeamInvitationsAction({ ...target, teamId, groupId }))
		throw new ExportError(
			"team_has_invitations",
			"This group has already invited people to this Team. Connecting it could give them access, so this command doesn't do it.",
		);
	return false;
}

async function readGroupName(groupId: string, target: Target): Promise<string> {
	const groups = await coordinatorListGroupsAction({
		...target,
		includeArchived: true,
		requireWellFormed: true,
	});
	const group = groups.find(({ group_id }) => group_id === groupId);
	if (!group) throw new RemoteCoordinatorRequestError(404, "group_not_found");
	if (group.archived_at !== null)
		throw new ExportError("group_archived", "This group is archived. Choose an active group.");
	return group.display_name || groupId;
}

interface Checked {
	readonly target: Target;
	readonly team: TeamRecords;
	/** Null when the Team is connected to the group already. */
	readonly groupName: string | null;
}

/** Reads everything that decides whether the Team can be connected. Throws when it can't. */
async function check(ids: Ids, target: Target, options: Options): Promise<Checked> {
	const team = readLocalTeam(ids, target, options);
	if (await isConnected(ids, target)) return { target, team, groupName: null };
	requireNoOtherGroup(team);
	return { target, team, groupName: await readGroupName(ids.groupId, target) };
}

const count = (value: number, one: string, more: string) => `${value} ${value === 1 ? one : more}`;

function reviewText(ids: Ids, { target, team }: Checked, groupName: string): string {
	const refused = count(team.refusedForGood.length, "device", "devices");
	return [
		`Team:        ${nameWithId(new Map([[ids.teamId, team.displayName]]), ids.teamId)}`,
		`Group:       ${nameWithId(new Map([[ids.groupId, groupName]]), ids.groupId)}`,
		`Coordinator: ${plain(target.remoteUrl)}`,
		`On this device, the Team has ${count(team.people, "person", "people")} and refuses ${refused} permanently.`,
		"",
		"Connecting the Team gives nobody access.",
		"If the group has a record that somebody was removed from the Team, more devices can start to apply it.",
		"A device that has the Team in another group stops sharing through the Team.",
	].join("\n");
}

async function askAndConnect(ids: Ids, reviewed: Checked, options: Options): Promise<void> {
	const { teamId, groupId } = ids;
	const answer = await p.confirm({
		message: `Connect the Team ${plain(teamId)} to the group ${plain(groupId)} on ${plain(reviewed.target.remoteUrl)}? This can't be undone.`,
		initialValue: false,
		output: process.stderr,
	});
	if (answer !== true) return p.log.info("Nothing was changed.", say);
	// The question can stay open for long, and the write is for good.
	const target = coordinatorTarget(options);
	// Before any request, because each one carries the admin secret.
	if (target.remoteUrl !== reviewed.target.remoteUrl)
		throw new ExportError(
			"coordinator_changed",
			"This device now uses another coordinator. Nothing was changed. Run it again.",
		);
	const { groupName } = await check(ids, target, options);
	if (groupName !== null) await coordinatorBindTeamGroupAction({ ...target, ...ids });
	p.log.success(`${plain(reviewed.team.displayName)} is connected to this group.`, say);
}

async function connectTeam(ids: Ids, options: Options): Promise<void> {
	const checked = await check(ids, coordinatorTarget(options), options);
	const { team, groupName } = checked;
	if (options.json) {
		const answer = {
			team_id: ids.teamId,
			group_id: ids.groupId,
			coordinator: checked.target.remoteUrl,
			connected: groupName === null,
			people: team.people,
			refused_for_good: team.refusedForGood,
		};
		return console.log(JSON.stringify(answer, null, 2));
	}
	if (groupName === null)
		return p.log.success(`${plain(team.displayName)} is already connected to this group.`, say);
	console.log(reviewText(ids, checked, groupName));
	// The review goes to stdout. The admin has to see it to answer the question.
	if (![process.stdin, process.stdout, process.stderr].every(({ isTTY }) => isTTY))
		return p.log.info(
			"This was a preview. Nothing was changed. Run it in a terminal to connect the Team.",
			say,
		);
	await askAndConnect(ids, checked, options);
}

async function run(team: string, group: string, options: Options): Promise<void> {
	try {
		const ids = { teamId: team.trim(), groupId: group.trim() };
		if (!ids.teamId || !ids.groupId)
			throw new ExportError("usage_error", "Enter a Team ID and a group ID.", 2);
		await connectTeam(ids, options);
	} catch (error) {
		const { code, message, exitCode } = connectError(error);
		if (options.json) return emitJsonError(code, message, exitCode);
		p.log.error(message, say);
		process.exitCode = exitCode;
	}
}

export function buildCoordinatorTeamConnectCommand(): Command {
	const command = new Command("connect")
		.configureHelp(helpStyle)
		.description("Connect a Team to its coordinator group permanently")
		.argument("<team>", "Team ID")
		.argument("<group>", "group ID");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action(run);
}
