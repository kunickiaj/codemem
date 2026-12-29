import * as p from "@clack/prompts";
import {
	reviewSpaceGiveBack,
	type SpaceAccessContext,
	type SpaceGiveBackReview,
	saveSpaceGiveBack,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import { addConfigOption, addDbOption, addJsonOption } from "../shared-options.js";
import { type AccessNames, nameWithId, plain, readAccessNames } from "./access-names.js";
import {
	askYesNo,
	confirmed,
	note,
	runSpaceCommand,
	type SpaceRequest,
} from "./coordinator-domain-access.js";
import { ExportError } from "./coordinator-export-refusals.js";
import { giveBackText, LOCAL_CHECK } from "./space-access-text.js";

const say = { output: process.stderr };

function reviewJson({ preview, localCheck, refusedHere }: SpaceGiveBackReview) {
	return {
		group_id: preview.groupId,
		scope_id: preview.scopeId,
		saved: false,
		devices: preview.devices.map((device) => ({
			device_id: device.deviceId,
			identity_id: device.identityId,
			key_fingerprint: device.keyFingerprint,
			reasons: device.reasons.map(({ teamId, reason }) => ({ team_id: teamId, problem: reason })),
		})),
		not_returnable: preview.notReturnable.map(({ deviceId, problem, teamIds }) => ({
			device_id: deviceId,
			problem,
			team_ids: teamIds,
		})),
		projects: preview.projects.map(({ projectName, revision }) => ({
			project_name: projectName,
			revision,
		})),
		refused_here: refusedHere.map(({ deviceId, refusals }) => ({
			device_id: deviceId,
			refusals: refusals.map(({ reason, teamId }) => ({ reason, team_id: teamId })),
		})),
		local_check: localCheck,
		warnings: preview.warnings,
	};
}

/** Asks about each device by itself. Cancelling one question gives back nothing at all. */
async function confirmDevices(deviceIds: readonly string[], names: AccessNames) {
	const chosen: string[] = [];
	for (const deviceId of deviceIds) {
		const name = nameWithId(names.devices, deviceId);
		const answer = await askYesNo(`Give the Space back to ${name}?`);
		if (answer === null) return [];
		if (answer) chosen.push(deviceId);
	}
	return chosen;
}

async function save(
	context: SpaceAccessContext,
	review: SpaceGiveBackReview,
	deviceIds: readonly string[],
): Promise<void> {
	const outcome = await saveSpaceGiveBack(context, review, {
		deviceIds,
		adminDevicesUpgraded: true,
	});
	if (outcome.state === "not_saved") throw outcome.error;
	if (outcome.state === "unknown")
		throw new ExportError(
			"outcome_unknown",
			"The coordinator didn't answer, so this may or may not be saved. Run codemem coordinator domain access to see who has access.",
		);
	p.log.success("Saved. Devices get the change the next time they sync.", say);
}

async function giveBack(context: SpaceAccessContext, request: SpaceRequest): Promise<void> {
	const { groupId, options } = request;
	const review = await reviewSpaceGiveBack(context, request);
	if (options.json) return console.log(JSON.stringify(reviewJson(review), null, 2));
	const names = await readAccessNames(groupId, options);
	console.log(giveBackText(review, names));
	const refused = new Set(review.refusedHere.map(({ deviceId }) => deviceId));
	const offered = review.preview.devices
		.map(({ deviceId }) => deviceId)
		.filter((deviceId) => !refused.has(deviceId));
	if (offered.length === 0) return;
	for (const { message } of review.preview.warnings) p.log.warn(plain(message), say);
	const unchecked = LOCAL_CHECK[review.localCheck];
	if (unchecked) p.log.warn(unchecked, say);
	// The preview goes to stdout. The admin has to see it to answer the questions.
	if (![process.stdin, process.stdout, process.stderr].every(({ isTTY }) => isTTY))
		return note("This was a preview. Nothing was saved. Run it in a terminal to give access back.");
	if (
		!(await confirmed("Does every device with the coordinator's admin secret run 0.55 or newer?"))
	)
		return note(
			"Nothing was saved. Update those devices first, because an older one could permanently end the access again.",
		);
	const chosen = await confirmDevices(offered, names);
	if (chosen.length === 0) return note("Nothing was saved.");
	await save(context, review, chosen);
}

export function buildCoordinatorDomainGiveBackCommand(): Command {
	const command = new Command("give-back")
		.configureHelp(helpStyle)
		.description("Give a Space back to devices that lost it only because a Team excluded them")
		.argument("<group>", "group ID")
		.argument("<scope-id>", "Sharing domain ID")
		.option("--keys-dir <path>", "signing-key directory");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action(runSpaceCommand(giveBack));
}
