import * as p from "@clack/prompts";
import {
	CoordinatorAccessEditError,
	connect,
	coordinatorReadTeamGroupBindingsAction,
	type OwnEntriesResult,
	type OwnEntryDecision,
	readTeamDevices,
	resolveDbPath,
	reviewTeamDeviceChoices,
	saveTeamDeviceChoices,
	type TeamChoiceContext,
	TeamChoiceError,
	type TeamChoiceReview,
	type TeamDeviceChoice,
	type TeamDevices,
	takeOutExcludedEntries,
	writesOnlyHere,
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
import { deviceNames, disputedQuestion, incompleteText, spaceName } from "./team-removal-text.js";

interface Options extends SpaceOptions {
	include?: string[];
	keepSpace?: string[];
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
	member_removed: "A removed person can't be added again.",
	audience_evidence_incomplete:
		"The coordinator doesn't know enough about this person yet. Their device has to sign in first.",
	invalid_admin_secret: "The coordinator refused the admin secret.",
};

const CHOICE_ERRORS: Record<TeamChoiceError["code"], (device: string) => string> = {
	team_without_roster: () =>
		"The coordinator has no list of people for this Team. Connect the Team with: codemem coordinator team connect",
	person_removed: () => "This person was removed from the Team and can't be added again.",
	missing_review: (device) =>
		`Nothing was saved. ${device} would lose access only because the Team hasn't reviewed it. Include it in the same command (add-person takes --include), or first remove it from the Space with: codemem coordinator domain access --remove-device`,
	decisions_mismatch: () => "The choices don't match what you were shown. Nothing was removed.",
	device_changed: (device) =>
		`${device} has a new owner or key since the preview. Run the command again.`,
	device_chosen_twice: (device) => `You named ${device} twice.`,
	device_not_in_team: (device) =>
		`${device} isn't an enrolled device of a person in this Team with an ownership record.`,
	device_refused_here: (device) =>
		`This device's own sharing records refuse ${device}. Nothing was saved.`,
	upgrade_confirmation_required: () => "Nothing was saved. Update every admin device first.",
};

/** A Team's outdated inclusion stops the coordinator from previewing its Spaces. */
const outdatedInclusion = (device: string) =>
	`Nothing was saved. A Team that a Space is shared with includes ${device} under an old key or owner. Review it first with: codemem coordinator team include or exclude`;

function choiceError(error: unknown): ExportError {
	if (error instanceof TeamChoiceError) {
		const exitCode = error.code === "device_refused_here" ? 1 : 2;
		const message = CHOICE_ERRORS[error.code];
		return new ExportError(error.code, message(plain(error.deviceId ?? "")), exitCode);
	}
	if (!(error instanceof CoordinatorAccessEditError)) return asExportError(error);
	if (error.problem === "team_choice_changed")
		return new ExportError(error.code, outdatedInclusion(plain(error.subjectId ?? "a device")));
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

const spacesJson = ({ roster }: TeamChoiceReview) =>
	(roster?.preview.scopes ?? []).map((space) => ({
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
			roster?.preview.projects
				?.find(({ scopeId }) => scopeId === space.scopeId)
				?.projects.map((project) => project.projectName) ?? null,
	}));

/** Shells read apostrophes and backslashes differently inside quotes, so no command has them. */
const shellWord = (value: string) => {
	if (/^[\w./:@=-]+$/.test(value)) return value;
	return /['\\]/.test(value) ? null : `'${value}'`;
};

/** The command that takes out a left-out device's own entries, or null when it can't be copied. */
function nextCommand(teamId: string, deviceId: string, options: Options): string | null {
	const words = [
		...["codemem", "coordinator", "team", "exclude", teamId, deviceId],
		...[
			["--db-path", resolveDbOpt(options)],
			["--config", options.config],
			["--keys-dir", options.keysDir],
		].flatMap(([flag, value]) => (value ? [flag as string, value] : [])),
	].map(shellWord);
	return words.includes(null) ? null : words.join(" ");
}

/** What still has to happen for devices whose own entries weren't previewed. */
const stillOpen = ({ team, ownEntriesUnread }: TeamChoiceReview, options: Options) =>
	ownEntriesUnread.map((deviceId) => ({
		device_id: deviceId,
		command: nextCommand(team.teamId, deviceId, options),
	}));

const stillOpenMessage = (open: ReturnType<typeof stillOpen>) =>
	open
		.map(({ device_id, command }) => {
			const next = command ? `run: ${command}` : "run the same team exclude command again.";
			return `${plain(device_id)} may still have direct access to Spaces. To remove it, ${next}`;
		})
		.join("\n");

const reviewJson = (review: TeamChoiceReview, options: Options) => ({
	own_entries_unread: stillOpen(review, options),
	missing_reviews: review.missingReviews.map(({ deviceId, scopeId }) => ({
		device_id: deviceId,
		scope_id: scopeId,
	})),
	group_id: review.team.groupId,
	team_id: review.team.teamId,
	saved: false,
	added_identity_id: review.addedIdentityId,
	waiting_device_ids: review.waitingDeviceIds,
	choices: (review.roster?.changes ?? []).map((row) => ({
		device_id: row.deviceId,
		identity_id: row.identityId,
		key_fingerprint: row.keyFingerprint,
		ownership_record_id: row.ownershipBindingId,
		decision: row.decision,
	})),
	spaces: spacesJson(review),
	local_reviews: review.localReviews.map(({ deviceId, decision }) => ({
		device_id: deviceId,
		decision,
	})),
	own_entries: ownSpaces(review).map((space) => ({
		scope_id: space.scopeId,
		device_ids: space.devices.map(({ deviceId }) => deviceId),
		gains: space.gains,
		loses: space.loses,
	})),
	refused_here: review.refusedHere.map(({ deviceId, scopeId, refusals }) => ({
		device_id: deviceId,
		scope_id: scopeId,
		refusals: refusals.map(({ reason, teamId }) => ({ reason, team_id: teamId })),
	})),
	local_changes: review.localChanges.map(({ deviceId, scopeId, now }) => ({
		device_id: deviceId,
		scope_id: scopeId,
		now,
	})),
	local_check: review.localCheck,
	warnings: review.roster?.preview.warnings ?? [],
});

const ownSpaces = ({ ownEntries }: TeamChoiceReview) =>
	ownEntries.flatMap(({ entries }) => entries.spaces);

/**
 * A Space with the Team's Projects is taken along. The admin is asked about every other one, and
 * about each device that may be somebody else's.
 */
async function decide(
	review: TeamChoiceReview,
	keepSpaces: readonly string[],
): Promise<OwnEntryDecision[]> {
	const decisions: OwnEntryDecision[] = [];
	for (const space of ownSpaces(review)) {
		const { scopeId, devices, holdsTeamProjects } = space;
		const isTaken =
			!keepSpaces.includes(scopeId) &&
			(holdsTeamProjects ||
				(await confirmed(
					`${spaceName(space)} has none of this Team's Projects. Remove direct access to it for ${deviceNames(devices)} too?`,
				)));
		for (const device of devices) {
			const question = isTaken ? disputedQuestion(device, space) : null;
			const isOut = isTaken && (question === null || (await confirmed(question)));
			const { deviceId } = device;
			decisions.push({ scopeId, deviceId, decision: isOut ? "take_out" : "keep" });
		}
	}
	return decisions;
}

function reportOwnEntries(result: OwnEntriesResult | null, review: TeamChoiceReview): void {
	if (!result) return;
	const labels = new Map(ownSpaces(review).map((space) => [space.scopeId, space.label]));
	if (result.kept.length > 0) {
		const kept = result.kept.map(
			({ deviceId, scopeId }) => `${plain(deviceId)} in ${plain(scopeId)}`,
		);
		p.log.info(`Kept direct access, as you chose: ${kept.join(", ")}`, say);
	}
	if (!result.complete)
		throw new ExportError(
			"removal_incomplete",
			`The choice is saved, but ${incompleteText(result, labels)}\nRun this command again to finish.`,
		);
}

async function save(
	context: TeamChoiceContext,
	review: TeamChoiceReview,
	{ decisions, options }: { decisions: readonly OwnEntryDecision[]; options: Options },
): Promise<void> {
	const needsUpgrade = review.roster?.preview.needsUpgradeConfirmation ?? false;
	if (
		needsUpgrade &&
		!(await confirmed("Does every device with the coordinator's admin secret run 0.55 or newer?"))
	)
		return note(
			"Nothing was saved. Update those devices first, because an older one could undo it.",
		);
	const takingOut = decisions.some(({ decision }) => decision === "take_out");
	const question = takingOut
		? "Save this change and remove the devices' direct access to those Spaces? Removing direct access is permanent."
		: "Save this change?";
	if (!(await confirmed(question))) return note("Nothing was saved.");
	const outcome = await saveTeamDeviceChoices(context, review, {
		adminDevicesUpgraded: needsUpgrade,
	});
	if (outcome.state === "unknown")
		throw new ExportError(
			"outcome_unknown",
			"The coordinator didn't answer, so this may or may not be saved. Run the same command again.",
		);
	reportOwnEntries(await takeOutExcludedEntries(context, review, decisions), review);
	if (outcome.unrecorded.length > 0)
		throw new ExportError(
			"review_not_recorded",
			`The coordinator has the change, but couldn't update this device's Team list for ${outcome.unrecorded.map(plain).join(", ")}. Run the command again.`,
		);
	const open = stillOpen(review, options);
	if (open.length > 0)
		throw new ExportError(
			"own_entries_remain",
			`The device is excluded from the Team. ${stillOpenMessage(open)}`,
		);
	p.log.success(
		writesOnlyHere(review)
			? "Updated this device's Team list."
			: "Saved. Devices get the change the next time they sync.",
		say,
	);
}

interface Request {
	readonly team: { readonly groupId: string; readonly teamId: string };
	readonly options: Options;
	readonly names: () => Promise<AccessNames>;
}

function requireKnownSpaces(review: TeamChoiceReview, keep: readonly string[]): void {
	const known = new Set(ownSpaces(review).map(({ scopeId }) => scopeId));
	const unknown = keep.find((scopeId) => !known.has(scopeId));
	if (unknown)
		throw new ExportError(
			"usage_error",
			`These devices have no direct access to Space ${plain(unknown)}. Check --keep-space.`,
			2,
		);
}

const hasNothingToSave = (review: TeamChoiceReview) =>
	!review.roster &&
	!review.recordsMember &&
	review.localReviews.length === 0 &&
	review.ownEntries.length === 0;

/** The preview and the questions have to reach the same person. */
const isInTerminal = () => [process.stdin, process.stdout, process.stderr].every((s) => s.isTTY);

async function change(
	context: TeamChoiceContext,
	review: TeamChoiceReview,
	{ options, names }: Request,
): Promise<void> {
	console.log(teamReviewText(review, await names()));
	for (const { message } of review.roster?.preview.warnings ?? []) p.log.warn(plain(message), say);
	const unchecked = LOCAL_CHECK[review.localCheck];
	if (unchecked) p.log.warn(unchecked, say);
	const [missing] = review.missingReviews;
	if (missing) throw new TeamChoiceError("missing_review", missing.deviceId);
	const [refused] = review.refusedHere;
	if (refused) throw new TeamChoiceError("device_refused_here", refused.deviceId);
	requireKnownSpaces(review, options.keepSpace ?? []);
	if (review.ownEntriesUnread.length > 0) process.exitCode = 1;
	if (!isInTerminal())
		return note("This was a preview. Nothing was saved. Run it in a terminal to save the change.");
	const decisions = await decide(review, options.keepSpace ?? []);
	await save(context, review, { decisions, options });
}

async function show(context: TeamChoiceContext, { team, options, names }: Request) {
	const listed = await readTeamDevices(context, team);
	if (options.json) return console.log(JSON.stringify(listJson(team, listed), null, 2));
	console.log(teamDevicesText(listed, await names()));
}

async function choose(
	context: TeamChoiceContext,
	request: Request,
	choices: readonly TeamDeviceChoice[],
	addIdentityId?: string,
) {
	const review = await reviewTeamDeviceChoices(context, request.team, choices, { addIdentityId });
	if (request.options.json) {
		if (review.ownEntriesUnread.length > 0) process.exitCode = 1;
		return console.log(JSON.stringify(reviewJson(review, request.options), null, 2));
	}
	if (hasNothingToSave(review))
		throw new ExportError("nothing_to_change", "No changes. The Team is already as you asked.", 2);
	await change(context, review, request);
}

/** The group that the coordinator connects the Team to. */
async function teamGroup(target: TeamChoiceContext["target"], teamId: string): Promise<string> {
	const { remoteUrl, adminSecret } = target;
	const [binding] = await coordinatorReadTeamGroupBindingsAction({
		remoteUrl,
		adminSecret,
		teamIds: [teamId],
	});
	if (binding?.state === "bound") return binding.group_id;
	throw new ExportError(
		"team_not_connected",
		"The coordinator doesn't connect this Team to a group. Connect it with: codemem coordinator team connect",
		2,
	);
}

async function run(
	team: string,
	options: Options,
	work: (context: TeamChoiceContext, request: Request) => Promise<void>,
): Promise<void> {
	try {
		const teamId = team.trim();
		if (!teamId) throw new ExportError("usage_error", "Enter a Team ID.", 2);
		const coordinator = coordinatorTarget(options);
		const db = connect(resolveDbPath(resolveDbOpt(options)));
		try {
			const target = { ...coordinator, device: signingDevice(db, options) };
			const groupId = await teamGroup(target, teamId);
			const names = () => readAccessNames(groupId, options);
			await work({ target, db }, { team: { groupId, teamId }, options, names });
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

function teamCommand(name: string, description: string): Command {
	const command = new Command(name)
		.configureHelp(helpStyle)
		.description(description)
		.argument("<team>", "Team ID")
		.option("--keys-dir <path>", "signing-key directory");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command;
}

const chooseDevices = (
	team: string,
	options: Options,
	{ deviceIds, decision }: { deviceIds: string[]; decision: TeamDeviceChoice["decision"] },
) =>
	run(team, options, (context, request) => {
		const choices = deviceIds.map((deviceId) => ({ deviceId: deviceId.trim(), decision }));
		return choose(context, request, choices);
	});

const addPersonCommand = () =>
	teamCommand("add-person", "Add a person to a Team in an adopted group")
		.argument("<person>", "person ID")
		.option("--include <device>", "include this device of the person", collect)
		.action((team: string, person: string, options: Options) =>
			run(team, options, (context, request) => {
				const choices = (options.include ?? []).map((deviceId) => ({
					deviceId: deviceId.trim(),
					decision: "included" as const,
				}));
				return choose(context, request, choices, person.trim());
			}),
		);

export const buildCoordinatorTeamDeviceCommands = (): Command[] => [
	addPersonCommand(),
	teamCommand("devices", "Show which devices a Team includes, in an adopted group").action(
		(team: string, options: Options) => run(team, options, show),
	),
	teamCommand("include", "Include devices in a Team")
		.argument("<device...>", "device IDs")
		.action((team: string, deviceIds: string[], options: Options) =>
			chooseDevices(team, options, { deviceIds, decision: "included" }),
		),
	teamCommand("exclude", "Exclude a device from a Team")
		.argument("<device>", "device ID")
		.option("--keep-space <scope-id>", "keep the device's direct access to this Space", collect)
		.action((team: string, deviceId: string, options: Options) =>
			chooseDevices(team, options, { deviceIds: [deviceId], decision: "excluded" }),
		),
];
