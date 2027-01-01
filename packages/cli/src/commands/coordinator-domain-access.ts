import * as p from "@clack/prompts";
import {
	type AccessReview,
	CoordinatorAccessEditError,
	connectReadOnly,
	coordinatorReadSpaceAudienceAction,
	expandUserPath,
	isRequestLimit,
	resolveDbPath,
	reviewSpaceAccess,
	type SpaceAccessChange,
	SpaceAccessChangeError,
	type SpaceAccessContext,
	type SpaceAccessReview,
	type SpaceAudienceView,
	saveSpaceAccess,
	shownCoordinatorUrl,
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
import {
	asExportError,
	coordinatorTarget,
	ExportError,
	type Options as ExportOptions,
} from "./coordinator-export-refusals.js";
import { returningJson } from "./returning-device-text.js";
import {
	INVITATIONS_UNCHECKED,
	invitationLines,
	KEEP_WITH_ADD_DEVICE,
	keptAccessLines,
	LOCAL_CHECK,
	NEW_DEVICE_OF_PERSON,
	spaceAccessText,
	spaceReviewText,
	unansweredInvitationLines,
} from "./space-access-text.js";
import { waitingWork } from "./waiting-work.js";

export interface SpaceOptions extends ExportOptions {
	keysDir?: string;
}

export interface Options extends SpaceOptions {
	addDevice?: string[];
	removeDevice?: string[];
	addTeam?: string[];
	removeTeam?: string[];
	addPerson?: string[];
	removePerson?: string[];
}

const PREVIEW_AGAIN = "Nothing was saved. Run the command again to see the current state.";

export const COORDINATOR_OUTDATED =
	"Nothing was saved. This coordinator can't add devices back yet. Update the coordinator, then run the command again.";
export const CLOCK_WRONG =
	"Nothing was saved. The coordinator's clock is wrong. Correct it, then run the command again.";

const COORDINATOR_ERRORS: Record<string, string> = {
	group_not_adopted:
		"The coordinator doesn't manage access yet. Use domain grant and domain revoke.",
	group_not_found: "The coordinator doesn't have this group.",
	group_archived: "This group is archived.",
	space_not_found: "The group has no active Space with this ID.",
	audience_revision_conflict: `Somebody else changed this Space. ${PREVIEW_AGAIN}`,
	audience_plan_changed: `Something changed since the preview. ${PREVIEW_AGAIN}`,
	device_not_returnable: `One of these devices can't have the Space back any more. ${PREVIEW_AGAIN}`,
	coordinator_outdated: COORDINATOR_OUTDATED,
	coordinator_clock_wrong: CLOCK_WRONG,
	audience_too_large: "The change is too large for the coordinator. Nothing was saved.",
	audience_unavailable: "The coordinator can't read this Space. Check its migrations.",
	audience_projects_changed: `The Projects in this Space changed since the preview. ${PREVIEW_AGAIN}`,
	codemem_update_required:
		"Nothing was saved. Update codemem on this device, then run the command again.",
	upgrade_confirmation_required: `The coordinator needs a confirmation that every admin device is updated. ${PREVIEW_AGAIN}`,
	audience_invitations_unchecked: INVITATIONS_UNCHECKED,
	unknown_device: "This device isn't enrolled in the group, so it can't sign the request.",
	device_disabled: "This device is turned off in the group, so it can't sign the request.",
	invalid_admin_secret: "The coordinator refused the admin secret.",
	coordinator_response_invalid:
		"The coordinator's answer can't be read. Update codemem on this device.",
};

const CHANGE_ERRORS: Record<SpaceAccessChangeError["code"], (subject: string) => string> = {
	nothing_to_change: () => "No changes. The Space is already as you asked.",
	added_and_removed: (subject) => `You asked to both add and remove ${subject}.`,
	team_not_listed: (team) => `This Space isn't shared with Team ${team}.`,
	person_not_listed: (person) =>
		`This Space isn't shared with ${person} directly. If their devices have access, that comes from a Team or from direct access.`,
	device_not_enrolled: (device) =>
		`${device} isn't enrolled in this group. Check the ID with: codemem coordinator device list`,
	device_without_entry: (device) =>
		`${device} has no direct access listed for this Space. If it has access, that comes from a person or a Team.`,
	device_kept_out: (device) =>
		`${device} is on this Space's list, but it's turned off, removed, blocked, or refused by a Team or for good. Nothing was saved.`,
	device_refused_here: (device) =>
		`This device's own sharing records refuse ${device}. Nothing was saved.`,
	device_needs_review: (device) =>
		`${device} would lose access only because nobody has reviewed it in its Team. Nothing was saved. Include it in the Team, or remove it with --remove-device ${device}.`,
	coordinator_outdated: (team) =>
		`This coordinator can't check yet that Team ${team} stays as you reviewed it until the change is saved. Nothing was saved. Update the coordinator, then run the command again.`,
	team_changed: (team) => `Somebody changed Team ${team} since the preview. ${PREVIEW_AGAIN}`,
	upgrade_confirmation_required: () => "Nothing was saved. Update every admin device first.",
};

/** Records on the coordinator that don't allow a change, by its problem code. */
const EVIDENCE_ERRORS: Record<string, (subject: string) => string> = {
	ownership_unverified: (device) =>
		`${device} is enrolled for a person whom this change covers, but the coordinator has no matching ownership record for it. Its owner has to sign in with Google in the Viewer on that device.`,
	identity_unknown: (person) =>
		`No device of ${person} has an ownership record on the coordinator, so the Space can't be shared with this person.`,
	team_unavailable: (team) =>
		`The coordinator has no usable roster for Team ${team} in this group.`,
	device_changed: (device) =>
		`The Space lists ${device} with another key or owner than it has now. Renew its direct access or take it out first, with --add-device or --remove-device of: codemem coordinator domain access`,
	team_choice_changed: (device) =>
		`${device} has another key or owner than when it was reviewed in its Team. Review it there again.`,
};

export function evidenceText({ problem, subjectId }: CoordinatorAccessEditError): string {
	const subject = plain(subjectId ?? "");
	const known = problem && Object.hasOwn(EVIDENCE_ERRORS, problem) && EVIDENCE_ERRORS[problem];
	if (known && subjectId) return known(subject);
	return `The coordinator's records don't allow this change: ${problem ?? "incomplete"}${subjectId ? ` for ${subject}` : ""}.`;
}

/** The change was right, but something else keeps it from being saved. */
const BLOCKED: ReadonlySet<string> = new Set([
	"device_refused_here",
	"device_needs_review",
	"team_changed",
	"coordinator_outdated",
	"device_kept_out",
]);

export function accessError(error: unknown): ExportError {
	if (error instanceof SpaceAccessChangeError) {
		const exitCode = BLOCKED.has(error.code) ? 1 : 2;
		return new ExportError(
			error.code,
			CHANGE_ERRORS[error.code](plain(error.subjectId ?? "")),
			exitCode,
		);
	}
	if (isRequestLimit(error) || !(error instanceof CoordinatorAccessEditError))
		return asExportError(error);
	const { code, status } = error;
	if (code === "audience_evidence_incomplete")
		return new ExportError(code, `${evidenceText(error)} Nothing was saved.`);
	if (status === 404 && code === "coordinator_unavailable")
		return new ExportError(
			"coordinator_outdated",
			"This coordinator can't manage who is in a Space yet. Update it.",
		);
	return new ExportError(
		code,
		COORDINATOR_ERRORS[code] ?? "The coordinator couldn't be reached, or it couldn't answer.",
	);
}

export function signingDevice(db: SpaceAccessContext["db"], options: SpaceOptions) {
	const deviceId = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	if (typeof deviceId !== "string") throw new Error("refusal_export_no_device");
	const keysDir = options.keysDir ?? (process.env.CODEMEM_KEYS_DIR?.trim() || undefined);
	return {
		deviceId,
		dbPath: resolveDbPath(resolveDbOpt(options)),
		...(keysDir ? { keysDir: expandUserPath(keysDir) } : {}),
	};
}

function viewJson(view: SpaceAudienceView) {
	const members = view.members.filter(({ status, current }) => status === "active" && current);
	return {
		group_id: view.groupId,
		scope_id: view.scopeId,
		revision: view.revision,
		devices_with_access: members.map(({ deviceId }) => deviceId),
		device_ids: view.entries.flatMap((e) => (e.kind === "device" ? [e.deviceId] : [])),
		identity_ids: view.entries.flatMap((e) => (e.kind === "identity" ? [e.identityId] : [])),
		team_ids: view.entries.flatMap((e) => (e.kind === "team" ? [e.teamId] : [])),
		needs_review: view.needsReview?.map(({ deviceId, teamId }) => ({
			device_id: deviceId,
			team_id: teamId,
		})),
	};
}

export function reviewJson(
	{ edit, preview, projects, refusedHere, ...review }: SpaceAccessReview,
	{ localCheck }: AccessReview,
): Record<string, unknown> {
	return {
		group_id: edit.groupId,
		scope_id: edit.scopeId,
		saved: false,
		gains: preview.gains,
		returning: preview.returning.map(returningJson),
		can_return: preview.canReturn.map(returningJson),
		loses: preview.loses,
		stays_removed: preview.staysRemoved,
		without_access: preview.withoutAccess,
		denied_for_good: preview.deniedForGood,
		projects:
			projects?.map(({ projectName, revision }) => ({ project_name: projectName, revision })) ??
			null,
		refused_here: refusedHere.map(({ deviceId, refusals }) => ({
			device_id: deviceId,
			refusals: refusals.map(({ reason, teamId }) => ({ reason, team_id: teamId })),
		})),
		replaced_device_ids: review.replacedDeviceIds,
		kept_own_entries: review.keptOwnEntries.map(({ deviceId, hasOwnershipRecord }) => ({
			device_id: deviceId,
			has_ownership_record: hasOwnershipRecord,
		})),
		added_teams: review.addedTeams.map(({ teamId, deviceMode, identityIds }) => ({
			team_id: teamId,
			device_mode: deviceMode,
			identity_ids: identityIds,
		})),
		needs_review: review.needsReview.map(({ deviceId, teamId }) => ({
			device_id: deviceId,
			team_id: teamId,
		})),
		local_check: localCheck,
		needs_upgrade_confirmation: preview.needsUpgradeConfirmation,
		warnings: preview.warnings,
		invitations: preview.invitations
			? {
					checked: preview.invitations.checked,
					...(preview.invitations.checked && {
						cancelled: preview.invitations.cancelled,
						addresses: preview.invitations.addresses,
					}),
					may_be_others: preview.invitations.mayBeOthers,
				}
			: null,
	};
}

export const note = (message: string) => p.log.info(message, { output: process.stderr });

/** The answer to a question, or null when the admin cancelled it. */
export async function askYesNo(message: string): Promise<boolean | null> {
	const answer = await p.confirm({ message, initialValue: false, output: process.stderr });
	return p.isCancel(answer) ? null : answer === true;
}

export const confirmed = async (message: string) => (await askYesNo(message)) === true;

/** The Space was read again after such an error, and it holds somebody else's change. */
const isNoAnswer = (error: Error) =>
	error instanceof CoordinatorAccessEditError && error.mayHaveApplied;

async function save(context: SpaceAccessContext, reviewed: AccessReview): Promise<void> {
	const needsUpgrade = reviewed.spaces.some(({ preview }) => preview.needsUpgradeConfirmation);
	if (
		needsUpgrade &&
		!(await confirmed("Does every device with the coordinator's admin secret run 0.55 or newer?"))
	)
		return note(
			"Nothing was saved. Update those devices first, because an older one could undo it.",
		);
	if (!(await confirmed("Save this change?"))) return note("Nothing was saved.");
	const [outcome] = await saveSpaceAccess(context, reviewed, {
		adminDevicesUpgraded: needsUpgrade,
	});
	if (outcome?.state === "saved") {
		// A lost answer doesn't say what was cancelled, so say what the review listed.
		const lines = outcome.withoutAnswer
			? unansweredInvitationLines(reviewed.spaces[0]?.preview.invitations)
			: invitationLines(outcome.invitations, { saved: true });
		return p.log.success(
			["Saved. Devices get the change the next time they sync.", ...lines].join("\n"),
			{ output: process.stderr },
		);
	}
	if (outcome?.state === "not_saved") {
		if (isNoAnswer(outcome.error))
			throw new ExportError(
				"audience_revision_conflict",
				COORDINATOR_ERRORS.audience_revision_conflict ?? "",
			);
		throw outcome.error;
	}
	throw new ExportError(
		"outcome_unknown",
		"The coordinator didn't answer, so this may or may not be saved. Run the command again without a change to see who has access.",
	);
}

function showReview(review: SpaceAccessReview, { localCheck }: AccessReview, names: AccessNames) {
	console.log(spaceReviewText(review, names));
	for (const { message } of review.preview.warnings)
		p.log.warn(plain(message), { output: process.stderr });
	const unchecked = LOCAL_CHECK[localCheck];
	if (unchecked) p.log.warn(unchecked, { output: process.stderr });
}

export interface SpaceRequest<Kind extends SpaceOptions = SpaceOptions> {
	readonly groupId: string;
	readonly scopeId: string;
	readonly options: Kind;
}

async function showAccess(
	context: SpaceAccessContext,
	request: SpaceRequest<Options>,
): Promise<void> {
	const view = await coordinatorReadSpaceAudienceAction(context.target, request);
	if (request.options.json) return console.log(JSON.stringify(viewJson(view), null, 2));
	console.log(
		spaceAccessText(
			view,
			await readAccessNames(request.groupId, request.options, context.target.work),
		),
	);
}

const changeOf = ({ groupId, scopeId, options }: SpaceRequest<Options>): SpaceAccessChange => ({
	groupId,
	scopeId,
	addDeviceIds: options.addDevice ?? [],
	removeDeviceIds: options.removeDevice ?? [],
	addTeamIds: options.addTeam ?? [],
	removeTeamIds: options.removeTeam ?? [],
	addIdentityIds: options.addPerson ?? [],
	removeIdentityIds: options.removePerson ?? [],
});

/** Says what a person's entry does later, and how to keep a device when an entry goes. */
function adviceFor({ options }: SpaceRequest<Options>, { preview }: SpaceAccessReview): string[] {
	const takesOut = options.removeTeam ?? options.removePerson;
	return [
		...(options.addPerson ? [NEW_DEVICE_OF_PERSON] : []),
		...(takesOut && preview.loses.length > 0 ? [KEEP_WITH_ADD_DEVICE] : []),
	];
}

/** Throws while something keeps the change from being saved. */
function requireSavable({ edit, preview, refusedHere, needsReview }: SpaceAccessReview): void {
	const [refused] = refusedHere;
	if (refused)
		throw new SpaceAccessChangeError("device_refused_here", edit.scopeId, refused.deviceId);
	const [unreviewed] = needsReview;
	if (unreviewed)
		throw new SpaceAccessChangeError("device_needs_review", edit.scopeId, unreviewed.deviceId);
	// Nothing else would record that a person was taken out, so the coordinator refuses the save.
	const { invitations } = preview;
	if (invitations?.checked === false && invitations.mayBeOthers)
		throw new ExportError("audience_invitations_unchecked", INVITATIONS_UNCHECKED, 1);
}

export async function changeAccess(
	context: SpaceAccessContext,
	request: SpaceRequest<Options>,
): Promise<void> {
	const { groupId, options } = request;
	const reviewed = await reviewSpaceAccess(context, [changeOf(request)], { addsBack: true });
	const [review] = reviewed.spaces;
	if (!review) return;
	if (options.json) return console.log(JSON.stringify(reviewJson(review, reviewed), null, 2));
	const names = await readAccessNames(groupId, options, context.target.work);
	console.log(`Coordinator: ${shownCoordinatorUrl(context.target.remoteUrl)}`);
	showReview(review, reviewed, names);
	for (const line of keptAccessLines(review, options.removeDevice ?? [], names)) console.log(line);
	for (const advice of adviceFor(request, review)) note(advice);
	requireSavable(review);
	// The preview goes to stdout. The admin has to see it to confirm the change.
	if (![process.stdin, process.stdout, process.stderr].every(({ isTTY }) => isTTY))
		return note("This was a preview. Nothing was saved. Run it in a terminal to save the change.");
	await save(context, reviewed);
}

/** Runs a command about one Space as this device, and reports what went wrong. */
export const runSpaceCommand =
	<Kind extends SpaceOptions>(
		run: (context: SpaceAccessContext, request: SpaceRequest<Kind>) => Promise<void>,
	) =>
	async (group: string, space: string, options: Kind): Promise<void> => {
		try {
			const request = { groupId: group.trim(), scopeId: space.trim(), options };
			if (!request.groupId || !request.scopeId)
				throw new ExportError("usage_error", "Enter a group ID and a Space ID.", 2);
			const target = { ...coordinatorTarget(options), work: waitingWork() };
			const db = connectReadOnly(resolveDbPath(resolveDbOpt(options)));
			try {
				await run({ target: { ...target, device: signingDevice(db, options) }, db }, request);
			} finally {
				db.close();
			}
		} catch (error) {
			const { code, message, exitCode } = accessError(error);
			if (options.json) return emitJsonError(code, message, exitCode);
			p.log.error(message, { output: process.stderr });
			process.exitCode = exitCode;
		}
	};

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function buildCoordinatorDomainAccessCommand(): Command {
	const command = new Command("access")
		.configureHelp(helpStyle)
		.description("Show or change who has access to a Space")
		.argument("<group>", "group ID")
		.argument("<scope-id>", "Sharing domain ID")
		.option("--add-device <device>", "device ID to give access, can be repeated", collect)
		.option("--remove-device <device>", "device ID to take out, can be repeated", collect)
		.option("--add-team <team>", "Team ID to share the Space with", collect)
		.option("--remove-team <team>", "Team ID to stop sharing with", collect)
		.option("--add-person <person>", "person ID to share the Space with", collect)
		.option("--remove-person <person>", "person ID to stop sharing with", collect)
		.option("--keys-dir <path>", "signing-key directory");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action(
		runSpaceCommand<Options>((context, request) => {
			const { groupId: _group, scopeId: _space, ...lists } = changeOf(request);
			const isChange = Object.values(lists).some((ids) => Array.isArray(ids) && ids.length > 0);
			return isChange ? changeAccess(context, request) : showAccess(context, request);
		}),
	);
}
