import * as p from "@clack/prompts";
import {
	type AccessReview,
	CoordinatorAccessEditError,
	connectReadOnly,
	coordinatorReadSpaceAudienceAction,
	expandUserPath,
	resolveDbPath,
	reviewSpaceAccess,
	SpaceAccessChangeError,
	type SpaceAccessContext,
	type SpaceAccessReview,
	type SpaceAudienceView,
	saveSpaceAccess,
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
import {
	LOCAL_CHECK,
	PROJECTS_UNCHECKED,
	spaceAccessText,
	spaceReviewText,
} from "./space-access-text.js";

export interface SpaceOptions extends ExportOptions {
	keysDir?: string;
}

interface Options extends SpaceOptions {
	addDevice?: string[];
	removeDevice?: string[];
}

const PREVIEW_AGAIN = "Nothing was saved. Run the command again to see the current state.";

const COORDINATOR_ERRORS: Record<string, string> = {
	group_not_adopted:
		"The coordinator doesn't manage who is in this group's Spaces yet. Use domain grant and domain revoke.",
	group_not_found: "The coordinator doesn't have this group.",
	group_archived: "This group is archived.",
	space_not_found: "The group has no active Space with this ID.",
	audience_revision_conflict: `Somebody else changed this Space. ${PREVIEW_AGAIN}`,
	audience_plan_changed: `Something changed since the preview. ${PREVIEW_AGAIN}`,
	device_not_returnable: `One of these devices can't have the Space back any more. ${PREVIEW_AGAIN}`,
	audience_too_large: "The change is too large for the coordinator. Nothing was saved.",
	audience_unavailable: "The coordinator can't read this Space. Check its migrations.",
	audience_projects_changed: `The Projects filed in this Space changed since the preview. ${PREVIEW_AGAIN}`,
	codemem_update_required:
		"Nothing was saved. Update codemem on this device, then run the command again.",
	upgrade_confirmation_required: `The coordinator needs a confirmation that every admin device is updated. ${PREVIEW_AGAIN}`,
	unknown_device: "This device isn't enrolled in the group, so it can't sign the request.",
	device_disabled: "This device is turned off in the group, so it can't sign the request.",
	invalid_admin_secret: "The coordinator refused the admin secret.",
	coordinator_response_invalid:
		"The coordinator's answer can't be read. Update codemem on this device.",
};

const CHANGE_ERRORS: Record<SpaceAccessChangeError["code"], (device: string) => string> = {
	nothing_to_change: () => "This changes nothing. The devices are already as you asked.",
	device_added_and_removed: (device) => `You asked to both add and remove ${device}.`,
	device_not_enrolled: (device) =>
		`${device} isn't enrolled in this group. Check the ID with: codemem coordinator device list`,
	device_without_entry: (device) =>
		`${device} isn't listed for this Space on its own. If it has access, that comes from a person or a Team.`,
	device_refused_here: (device) =>
		`This device's own sharing records refuse ${device}. Nothing was saved.`,
	upgrade_confirmation_required: () => "Nothing was saved. Update every admin device first.",
};

function accessError(error: unknown): ExportError {
	if (error instanceof SpaceAccessChangeError) {
		const exitCode = error.code === "device_refused_here" ? 1 : 2;
		return new ExportError(
			error.code,
			CHANGE_ERRORS[error.code](plain(error.deviceId ?? "")),
			exitCode,
		);
	}
	if (!(error instanceof CoordinatorAccessEditError)) return asExportError(error);
	const { code, status, problem, subjectId } = error;
	if (code === "audience_evidence_incomplete")
		return new ExportError(
			code,
			`The coordinator's records don't allow this change: ${problem ?? "incomplete"}${subjectId ? ` for ${plain(subjectId)}` : ""}. Nothing was saved.`,
		);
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

function reviewJson(
	{ edit, preview, projects, refusedHere }: SpaceAccessReview,
	{ localCheck }: AccessReview,
) {
	return {
		group_id: edit.groupId,
		scope_id: edit.scopeId,
		saved: false,
		gains: preview.gains,
		loses: preview.loses,
		stays_removed: preview.staysRemoved,
		without_access: preview.withoutAccess,
		denied_for_good: preview.deniedForGood,
		projects:
			projects?.map(({ projectName, revision }) => ({ project_name: projectName, revision })) ??
			null,
		becomes_permanent: preview.becomesPermanent.map(({ deviceId, reasons }) => ({
			device_id: deviceId,
			reasons: reasons.map(({ teamId, reason }) => ({ team_id: teamId, problem: reason })),
		})),
		refused_here: refusedHere.map(({ deviceId, refusals }) => ({
			device_id: deviceId,
			refusals: refusals.map(({ reason, teamId }) => ({ reason, team_id: teamId })),
		})),
		local_check: localCheck,
		needs_upgrade_confirmation: preview.needsUpgradeConfirmation,
		warnings: preview.warnings,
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
	if (outcome?.state === "saved")
		return p.log.success("Saved. Devices get the change the next time they sync.", {
			output: process.stderr,
		});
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
	if (review.projects === null) p.log.warn(PROJECTS_UNCHECKED, { output: process.stderr });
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
	console.log(spaceAccessText(view, await readAccessNames(request.groupId, request.options)));
}

async function changeAccess(
	context: SpaceAccessContext,
	request: SpaceRequest<Options>,
): Promise<void> {
	const { groupId, scopeId, options } = request;
	const { addDevice: addDeviceIds = [], removeDevice: removeDeviceIds = [] } = options;
	const reviewed = await reviewSpaceAccess(context, [
		{ groupId, scopeId, addDeviceIds, removeDeviceIds },
	]);
	const [review] = reviewed.spaces;
	if (!review) return;
	if (options.json) return console.log(JSON.stringify(reviewJson(review, reviewed), null, 2));
	showReview(review, reviewed, await readAccessNames(groupId, options));
	const [refused] = review.refusedHere;
	if (refused) throw new SpaceAccessChangeError("device_refused_here", scopeId, refused.deviceId);
	if (!process.stdin.isTTY || !process.stderr.isTTY)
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
			const target = coordinatorTarget(options);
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
		.description("Show or change who has access in a group the coordinator manages")
		.argument("<group>", "group ID")
		.argument("<scope-id>", "Sharing domain ID")
		.option("--add-device <device>", "device ID to give access, can be repeated", collect)
		.option("--remove-device <device>", "device ID to take out for good", collect)
		.option("--keys-dir <path>", "signing-key directory");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action(
		runSpaceCommand<Options>((context, request) => {
			const { addDevice, removeDevice } = request.options;
			const isChange = (addDevice ?? removeDevice) !== undefined;
			return isChange ? changeAccess(context, request) : showAccess(context, request);
		}),
	);
}
