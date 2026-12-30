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
import { section } from "./space-access-text.js";

function candidatesText({ canReturn, notAdmitted }: SpaceReturnCandidates, names: AccessNames) {
	const lines = [
		...section("Lost this Space, and is still on its list:", returningLines(canReturn, names)),
		...section(
			"Lost this Space, and its list doesn't give access now:",
			notAdmitted.map((deviceId) => nameWithId(names.devices, deviceId)),
		),
	];
	return lines.length > 0 ? lines.join("\n") : "No enrolled device has lost this Space.";
}

async function showCandidates(context: SpaceAccessContext, request: SpaceRequest<Options>) {
	const { groupId, scopeId, options } = request;
	const found = await readSpaceReturns(context.target, request);
	if (options.json) {
		const devices = found.canReturn.map(returningJson);
		const shown = { group_id: groupId, scope_id: scopeId, saved: false, devices };
		return console.log(JSON.stringify({ ...shown, not_admitted: found.notAdmitted }, null, 2));
	}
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
