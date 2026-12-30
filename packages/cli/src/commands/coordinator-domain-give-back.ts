import {
	readSpaceReturns,
	type SpaceAccessContext,
	type SpaceReturnCandidates,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import { addConfigOption, addDbOption, addJsonOption } from "../shared-options.js";
import { type AccessNames, nameWithId, readAccessNames } from "./access-names.js";
import {
	changeAccess,
	note,
	type Options,
	runSpaceCommand,
	type SpaceRequest,
} from "./coordinator-domain-access.js";
import { returningJson, returningLines } from "./returning-device-text.js";
import { refusedHereLines, section } from "./space-access-text.js";

function candidatesText(found: SpaceReturnCandidates, names: AccessNames) {
	const { canReturn, notAdmitted } = found;
	const lines = [
		...section("Lost this Space, and is still on its list:", returningLines(canReturn, names)),
		...section(
			"Lost this Space, and its list doesn't give access now:",
			notAdmitted.map((deviceId) => nameWithId(names.devices, deviceId)),
		),
		...section(
			"This device refuses to give access to:",
			refusedHereLines(found.refusedHere, names),
		),
	];
	return lines.length > 0 ? lines.join("\n") : "No enrolled device has lost this Space.";
}

/** Scripts read the fields that this command had before it could add any device back. */
const candidatesJson = (
	{ groupId, scopeId }: SpaceRequest<Options>,
	{ canReturn, notAdmitted, projects, warnings, ...local }: SpaceReturnCandidates,
) => ({
	group_id: groupId,
	scope_id: scopeId,
	saved: false,
	devices: canReturn.map(returningJson),
	// The devices that the list admitted and that still couldn't return. Now every one of them can.
	not_returnable: [],
	not_admitted: notAdmitted,
	projects: projects?.map(({ projectName, revision }) => ({ project_name: projectName, revision })),
	refused_here: local.refusedHere.map(({ deviceId, refusals }) => ({
		device_id: deviceId,
		refusals: refusals.map(({ reason, teamId }) => ({ reason, team_id: teamId })),
	})),
	local_check: local.localCheck,
	warnings,
});

async function showCandidates(context: SpaceAccessContext, request: SpaceRequest<Options>) {
	const { groupId, options } = request;
	const found = await readSpaceReturns(context, request);
	if (options.json) return console.log(JSON.stringify(candidatesJson(request, found), null, 2));
	console.log(candidatesText(found, await readAccessNames(groupId, options)));
	if (found.canReturn.length + found.notAdmitted.length > 0)
		note("To add one back, run the command again with its device ID.");
}

/** With devices, it is another name for `domain access --add-device`. */
export function buildCoordinatorDomainGiveBackCommand(): Command {
	const command = new Command("give-back")
		.configureHelp(helpStyle)
		.description("Show devices that lost a Space, or add them back")
		.argument("<group>", "group ID")
		.argument("<scope-id>", "Sharing domain ID")
		.argument("[device...]", "device IDs to add back")
		.option("--keys-dir <path>", "signing-key directory");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action((group: string, space: string, addDevice: string[], options: Options) => {
		const run = addDevice.length > 0 ? changeAccess : showCandidates;
		return runSpaceCommand<Options>(run)(group, space, { ...options, addDevice });
	});
}
