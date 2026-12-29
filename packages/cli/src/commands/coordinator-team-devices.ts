import * as p from "@clack/prompts";
import {
	CoordinatorAccessEditError,
	connectReadOnly,
	readTeamDevices,
	resolveDbPath,
	reviewTeamDeviceChoices,
	saveTeamDeviceChoices,
	type TeamChoiceContext,
	TeamChoiceError,
	type TeamChoiceReview,
	type TeamDevices,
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
import { type AccessNames, plain, readAccessNames } from "./access-names.js";
import { confirmed, note, type SpaceOptions, signingDevice } from "./coordinator-domain-access.js";
import { asExportError, coordinatorTarget, ExportError } from "./coordinator-export-refusals.js";
import { LOCAL_CHECK } from "./space-access-text.js";
import { teamDevicesText, teamReviewText } from "./team-device-text.js";

interface Options extends SpaceOptions {
	include?: string[];
	exclude?: string[];
}

const say = { output: process.stderr };
const AGAIN = "Nothing was saved. Run the command again to see the current state.";

const COORDINATOR_ERRORS: Record<string, string> = {
	group_not_adopted: "The coordinator doesn't manage who is in this group's Spaces yet.",
	team_not_found: "This group has no Team with this ID.",
	roster_revision_conflict: `Somebody else changed this Team. ${AGAIN}`,
	audience_plan_changed: `Something changed since the preview. ${AGAIN}`,
	audience_projects_changed: `The Projects filed in the Team's Spaces changed since the preview. ${AGAIN}`,
	audience_too_large: "The change is too large for the coordinator. Nothing was saved.",
	codemem_update_required:
		"Nothing was saved. Update codemem on this device, then run the command again.",
	upgrade_confirmation_required: `The coordinator needs a confirmation that every admin device is updated. ${AGAIN}`,
	invalid_admin_secret: "The coordinator refused the admin secret.",
};

const CHOICE_ERRORS: Record<TeamChoiceError["code"], (device: string) => string> = {
	team_without_roster: () =>
		"The coordinator has no list of people for this Team. Connect the Team with: codemem coordinator team connect",
	nothing_to_change: () => "This changes nothing. The devices are already as you asked.",
	device_chosen_twice: (device) => `You named ${device} twice.`,
	device_not_in_team: (device) =>
		`${device} isn't an enrolled device of a person in this Team with an ownership record.`,
	device_refused_here: (device) =>
		`This device's own sharing records refuse ${device}. Nothing was saved.`,
	upgrade_confirmation_required: () => "Nothing was saved. Update every admin device first.",
};

function choiceError(error: unknown): ExportError {
	if (error instanceof TeamChoiceError) {
		const exitCode = error.code === "device_refused_here" ? 1 : 2;
		const message = CHOICE_ERRORS[error.code];
		return new ExportError(error.code, message(plain(error.deviceId ?? "")), exitCode);
	}
	if (!(error instanceof CoordinatorAccessEditError)) return asExportError(error);
	return new ExportError(
		error.code,
		COORDINATOR_ERRORS[error.code] ?? "The coordinator couldn't be reached, or it couldn't answer.",
	);
}

const listJson = (team: { groupId: string; teamId: string }, listed: TeamDevices) => ({
	group_id: team.groupId,
	team_id: team.teamId,
	revision: listed.revision,
	device_mode: listed.deviceMode,
	devices: listed.devices.map((device) => ({
		device_id: device.deviceId,
		identity_id: device.identityId,
		enabled: device.enabled,
		state: device.state,
	})),
	without_owner: listed.withoutOwner,
});

const reviewJson = ({ edit, preview, refusedHere, localCheck }: TeamChoiceReview) => ({
	group_id: edit.groupId,
	team_id: edit.teamId,
	saved: false,
	spaces: preview.scopes.map((space) => ({
		scope_id: space.scopeId,
		gains: space.gains,
		loses: space.loses,
		lost_access: space.lostAccess.map((loss) => ({
			device_id: loss.deviceId,
			reason: loss.reason,
			permanent: loss.permanent,
		})),
		stays_removed: space.staysRemoved,
		projects:
			preview.projects
				?.find(({ scopeId }) => scopeId === space.scopeId)
				?.projects.map((project) => project.projectName) ?? null,
	})),
	refused_here: refusedHere.map(({ deviceId, scopeId, refusals }) => ({
		device_id: deviceId,
		scope_id: scopeId,
		refusals: refusals.map(({ reason, teamId }) => ({ reason, team_id: teamId })),
	})),
	local_check: localCheck,
	warnings: preview.warnings,
});

async function save(context: TeamChoiceContext, review: TeamChoiceReview): Promise<void> {
	const { needsUpgradeConfirmation: needsUpgrade } = review.preview;
	if (
		needsUpgrade &&
		!(await confirmed("Does every device with the coordinator's admin secret run 0.55 or newer?"))
	)
		return note(
			"Nothing was saved. Update those devices first, because an older one could undo it.",
		);
	if (!(await confirmed("Save this change?"))) return note("Nothing was saved.");
	const outcome = await saveTeamDeviceChoices(context, review, {
		adminDevicesUpgraded: needsUpgrade,
	});
	if (outcome.state === "unknown")
		throw new ExportError(
			"outcome_unknown",
			"The coordinator didn't answer, so this may or may not be saved. Run the command again without a change to see the Team's devices.",
		);
	p.log.success("Saved. Devices get the change the next time they sync.", say);
}

interface Request {
	readonly team: { readonly groupId: string; readonly teamId: string };
	readonly options: Options;
	readonly names: () => Promise<AccessNames>;
}

async function showOrChange(context: TeamChoiceContext, { team, options, names }: Request) {
	const choices = [
		...(options.include ?? []).map((deviceId) => ({ deviceId, decision: "included" as const })),
		...(options.exclude ?? []).map((deviceId) => ({ deviceId, decision: "excluded" as const })),
	];
	if (choices.length === 0) {
		const listed = await readTeamDevices(context, team);
		if (options.json) return console.log(JSON.stringify(listJson(team, listed), null, 2));
		return console.log(teamDevicesText(listed, await names()));
	}
	const review = await reviewTeamDeviceChoices(context, team, choices);
	if (options.json) return console.log(JSON.stringify(reviewJson(review), null, 2));
	console.log(teamReviewText(review, await names()));
	for (const { message } of review.preview.warnings) p.log.warn(plain(message), say);
	const unchecked = LOCAL_CHECK[review.localCheck];
	if (unchecked) p.log.warn(unchecked, say);
	const [refused] = review.refusedHere;
	if (refused) throw new TeamChoiceError("device_refused_here", refused.deviceId);
	if (!process.stdin.isTTY || !process.stderr.isTTY)
		return note("This was a preview. Nothing was saved. Run it in a terminal to save the change.");
	await save(context, review);
}

async function devices(group: string, team: string, options: Options): Promise<void> {
	try {
		const ids = { groupId: group.trim(), teamId: team.trim() };
		if (!ids.groupId || !ids.teamId)
			throw new ExportError("usage_error", "Enter a group ID and a Team ID.", 2);
		const target = coordinatorTarget(options);
		const db = connectReadOnly(resolveDbPath(resolveDbOpt(options)));
		try {
			const context = { target: { ...target, device: signingDevice(db, options) }, db };
			const names = () => readAccessNames(ids.groupId, options);
			await showOrChange(context, { team: ids, options, names });
		} finally {
			db.close();
		}
	} catch (error) {
		const { code, message, exitCode } = choiceError(error);
		if (options.json) return emitJsonError(code, message, exitCode);
		p.log.error(message, say);
		process.exitCode = exitCode;
	}
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function buildCoordinatorTeamDevicesCommand(): Command {
	const command = new Command("devices")
		.configureHelp(helpStyle)
		.description("Show or change which devices a Team includes, in a group that is adopted")
		.argument("<group>", "group ID")
		.argument("<team>", "Team ID")
		.option("--include <device>", "device ID to include", collect)
		.option("--exclude <device>", "device ID to leave out", collect)
		.option("--keys-dir <path>", "signing-key directory");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action(devices);
}
