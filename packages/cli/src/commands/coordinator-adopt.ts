import * as p from "@clack/prompts";
import {
	CoordinatorAccessEditError,
	connect,
	coordinatorCommitGroupAdoptionAction,
	coordinatorPreviewGroupAdoptionAction,
	isRequestLimit,
	OLD_ADMIN_DEVICE_NOTICE,
	RemoteCoordinatorRequestError,
	rememberAdoptedCoordinatorGroup,
	resolveDbPath,
} from "@codemem/core";
import { Command } from "commander";
import { isDatabaseBusyError } from "../database-busy.js";
import { resolveDbOpt } from "../shared-options.js";
import {
	missingRemovals,
	missingRemovalsText,
	recordMissingRemovals,
} from "./coordinator-adopt-removals.js";
import { removedPeoplesAccess, unconfirmedAccessText } from "./coordinator-adopt-removed-people.js";
import { ExportError, runAgain } from "./coordinator-export-refusals.js";
import {
	type AdoptionOptions,
	addAdoptionOptions,
	adoptionError,
	adoptionRequest,
	NotChecked,
	oldAdminDevicesAreRefused,
	printPreview,
	reportAdoptionError,
	requestPreview,
} from "./coordinator-preview-adoption.js";
import { REQUEST_LIMIT } from "./waiting-work.js";

const note = (message: string) => p.log.info(message, { output: process.stderr });

async function confirmed(message: string): Promise<boolean> {
	const answer = await p.confirm({ message, initialValue: false, output: process.stderr });
	return !p.isCancel(answer) && answer === true;
}

type Request = Awaited<ReturnType<typeof adoptionRequest>>;
type Previewed = Awaited<ReturnType<typeof requestPreview>>;

/** After a request without a clear answer. Another admin device can have adopted the group too. */
async function isAdoptedAs(digest: string, { target, groupId, exports }: Request) {
	try {
		await coordinatorPreviewGroupAdoptionAction(target, { groupId, exports });
		return false;
	} catch (error) {
		return error instanceof CoordinatorAccessEditError && error.planDigest === digest;
	}
}

/** Why an admin device that isn't updated is no reason to stop. Null when it still is one. */
type AdminDevices = "coordinator_refuses_old" | "admin_confirmed_updated" | null;

async function settleAdminDevices(request: Request): Promise<AdminDevices> {
	if (await oldAdminDevicesAreRefused(request)) {
		note(OLD_ADMIN_DEVICE_NOTICE);
		return "coordinator_refuses_old";
	}
	const updated = await confirmed(
		"Does every device with the coordinator's admin secret run 0.55 or newer?",
	);
	return updated ? "admin_confirmed_updated" : null;
}

/** Whether these are still the devices of removed people that the admin has seen. */
async function hasSameRemovedPeople(
	request: Request,
	{ preview, ofRemovedPeople }: Pick<Shown, "preview" | "ofRemovedPeople">,
	options: AdoptionOptions,
): Promise<boolean> {
	const now = await removedPeoplesAccess({ ...request, preview }, options);
	return JSON.stringify(now) === JSON.stringify(ofRemovedPeople);
}

/**
 * Reads this device's records and the files again, so that the coordinator refuses when one of
 * them has changed since the preview.
 */
async function commit(
	group: string,
	options: AdoptionOptions,
	shown: Shown & { adminDevices: AdminDevices },
): Promise<void> {
	const {
		target: previewed,
		preview: { digest },
		adminDevices,
	} = shown;
	const request = await adoptionRequest(group, options);
	const { groupId, target, exports } = request;
	if (target.remoteUrl !== previewed.remoteUrl)
		throw new ExportError(
			"coordinator_changed",
			"This device was set to another coordinator since the preview. The group isn't adopted. Run it again.",
		);
	if (adminDevices === "coordinator_refuses_old" && !(await oldAdminDevicesAreRefused(request)))
		throw new ExportError(
			"admin_devices_not_confirmed",
			"The coordinator no longer says that it stops admin devices that aren't updated. The group isn't adopted. Run it again.",
		);
	if (!(await hasSameRemovedPeople(request, shown, options)))
		throw new CoordinatorAccessEditError(409, "adoption_plan_changed", { mayHaveApplied: false });
	try {
		await coordinatorCommitGroupAdoptionAction(target, { groupId, exports, digest });
	} catch (error) {
		const lost = error instanceof CoordinatorAccessEditError && error.mayHaveApplied;
		if (!lost || adoptionError(error).code === "coordinator_outdated") throw error;
		if (await isAdoptedAs(digest, request)) return;
		throw new ExportError(
			"outcome_unknown",
			"The coordinator didn't confirm that it saved this adoption. Run preview-adoption to see whether the group is adopted.",
		);
	}
}

/** Shows the preview, and fails while something has to be settled first. */
async function show(previewed: Previewed, options: AdoptionOptions) {
	const { names, ofRemovedPeople } = await printPreview(previewed, options);
	if (previewed.preview.stops.length > 0)
		throw new CoordinatorAccessEditError(409, "adoption_stopped", { mayHaveApplied: false });
	if (ofRemovedPeople instanceof NotChecked)
		throw new ExportError(
			"removed_people_not_checked",
			`The coordinator couldn't say which devices belong to removed people. The group isn't adopted. ${runAgain(ofRemovedPeople.error)}`,
		);
	return { ...previewed, names, ofRemovedPeople };
}
type Shown = Awaited<ReturnType<typeof show>>;

/** What this run has saved so far. */
interface Progress {
	hasRecordedRemovals: boolean;
}

const REMOVALS_STAY = "The removals that you confirmed stay on the coordinator.";
const cancelledText = ({ hasRecordedRemovals }: Progress) =>
	hasRecordedRemovals ? `The group isn't adopted. ${REMOVALS_STAY}` : "Nothing was changed.";

/** Refusals after which it is certain that this run didn't adopt the group. */
const NOT_ADOPTED = new Set([
	"adoption_stopped",
	"adoption_plan_changed",
	"coordinator_changed",
	"admin_devices_not_confirmed",
	"removed_people_not_checked",
]);

/** Follows the reason why the adoption failed. */
function noteWhatWasSaved(error: unknown, { hasRecordedRemovals }: Progress): void {
	const { code } = adoptionError(error);
	// This one says itself that only some of them may be on record.
	if (code === "removals_not_recorded") return;
	if (hasRecordedRemovals) note(REMOVALS_STAY);
	else if (NOT_ADOPTED.has(code)) note("Nothing was saved.");
}

/** The preview to adopt, once every removal is on record. Null when the admin says no. */
async function settleRemovals(
	group: string,
	options: AdoptionOptions,
	shown: Shown,
	progress: Progress,
): Promise<Shown | null> {
	const removals = await missingRemovals(shown);
	if (removals.length === 0) return shown;
	note(missingRemovalsText(removals, shown.names));
	const agreed = await confirmed(
		"Record these removals on the coordinator? This can't be undone. The group is adopted only after another question.",
	);
	if (!agreed) return null;
	await recordMissingRemovals(shown, removals);
	progress.hasRecordedRemovals = true;
	const next = await show(await requestPreview(group, options), options);
	return settleRemovals(group, options, next, progress);
}

/** The questions whose answers the preview needs. Says why it stops, and returns null then. */
async function settle(
	group: string,
	options: AdoptionOptions,
	shown: Shown,
	progress: Progress,
): Promise<(Shown & { adminDevices: AdminDevices }) | null> {
	const stop = (message: string) => {
		note(message);
		return null;
	};
	const adminDevices = await settleAdminDevices(shown);
	if (!adminDevices)
		return stop(
			"Nothing was changed. Update those devices first, because an older one could end access that you give later.",
		);
	const hasEveryFile = await confirmed(
		"Have you added the file of every other device with the coordinator's admin secret, or is this the only one?",
	);
	if (!hasEveryFile)
		return stop(
			"Nothing was changed. Run export-refusals on those devices first, because what only they refuse would get access.",
		);
	const settled = await settleRemovals(group, options, shown, progress);
	if (!settled) return stop(cancelledText(progress));
	if (settled.ofRemovedPeople.length > 0) {
		const agreed = await confirmed("Give these devices of removed people access?");
		if (!agreed)
			return stop(
				`${cancelledText(progress)} To end a device's access first, run: codemem coordinator domain revoke <group> <Space ID> <device ID> --effect-id <new ID>`,
			);
	}
	return { ...settled, adminDevices };
}

/** Why the check after the save failed, with when to check again. */
function whyNotChecked(error: unknown): string {
	if (isRequestLimit(error)) return `${REQUEST_LIMIT} Wait about a minute, then run`;
	if (isDatabaseBusyError(error)) return "Another codemem process keeps the database busy. Run";
	if (!(error instanceof RemoteCoordinatorRequestError))
		return "The coordinator couldn't be reached, or this device's database couldn't be used. Run";
	if (error.status === 401 || error.status === 403)
		return "The coordinator refused the admin secret. Check it, then run";
	return `The coordinator answered with an error (${error.status}). Run`;
}

/**
 * What an admin still has to do about people who were removed since the last check. Null when there
 * is nothing. The check and the save are two steps, so this one follows the save.
 */
async function leftToDo(shown: Shown, options: AdoptionOptions): Promise<string | null> {
	const { groupId, target, names } = shown;
	try {
		rememberAdoption({ coordinatorUrl: target.remoteUrl, groupId }, options);
		const confirmed = new Set(shown.ofRemovedPeople.map(({ deviceId }) => deviceId));
		const now = await removedPeoplesAccess(shown, options);
		const unconfirmed = now.filter(({ deviceId }) => !confirmed.has(deviceId));
		if (unconfirmed.length === 0) return null;
		return unconfirmedAccessText(groupId, unconfirmed, names, options);
	} catch (error) {
		const same = options.db || options.dbPath || options.config;
		const how = same ? " with the same --db-path and --config options" : "";
		return `Couldn't check whether somebody was removed from a Team while the group was adopted. ${whyNotChecked(error)} \`codemem sync doctor\`${how}. It lists the devices of removed people that still have access.`;
	}
}

/** `sync doctor` checks only the groups that this device has seen as adopted. */
function rememberAdoption(
	group: Parameters<typeof rememberAdoptedCoordinatorGroup>[1],
	options: AdoptionOptions,
): void {
	const db = connect(resolveDbPath(resolveDbOpt(options)));
	try {
		rememberAdoptedCoordinatorGroup(db, group);
	} finally {
		db.close();
	}
}

async function reportAdopted(shown: Shown, options: AdoptionOptions): Promise<void> {
	const adopted =
		"The coordinator now manages access. Devices get the change the next time they sync.";
	const problem = await leftToDo(shown, options);
	if (!problem) return p.log.success(adopted, { output: process.stderr });
	note(adopted);
	p.log.warn(problem, { output: process.stderr });
	process.exitCode = 1;
}

async function adopt(group: string, options: AdoptionOptions): Promise<void> {
	const progress: Progress = { hasRecordedRemovals: false };
	try {
		const first = await requestPreview(group, options);
		if (options.json)
			return console.log(JSON.stringify({ ...first.preview.answer, adopted: false }, null, 2));
		const shown = await show(first, options);
		// The preview goes to stdout. The admin has to see it to answer the questions.
		if (![process.stdin, process.stdout, process.stderr].every(({ isTTY }) => isTTY))
			return note(
				"This was a preview. Nothing was changed. Run it in a terminal to adopt the group.",
			);
		const settled = await settle(group, options, shown, progress);
		if (!settled) return;
		if (!(await confirmed("Adopt this group? This can't be undone.")))
			return note(cancelledText(progress));
		await commit(group, options, settled);
		await reportAdopted(settled, options);
	} catch (error) {
		reportAdoptionError(error, options);
		if (!options.json) noteWhatWasSaved(error, progress);
	}
}

export function buildCoordinatorAdoptCommand(): Command {
	const command = new Command("adopt").description(
		"Let the coordinator manage access, after a preview",
	);
	return addAdoptionOptions(command).action(adopt);
}
