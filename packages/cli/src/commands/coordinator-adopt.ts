import * as p from "@clack/prompts";
import {
	CoordinatorAccessEditError,
	coordinatorCommitGroupAdoptionAction,
	coordinatorPreviewGroupAdoptionAction,
	OLD_ADMIN_DEVICE_NOTICE,
} from "@codemem/core";
import { Command } from "commander";
import {
	missingRemovals,
	missingRemovalsText,
	recordMissingRemovals,
} from "./coordinator-adopt-removals.js";
import { ExportError } from "./coordinator-export-refusals.js";
import {
	type AdoptionOptions,
	addAdoptionOptions,
	adoptionError,
	adoptionRequest,
	oldAdminDevicesAreRefused,
	printPreview,
	reportAdoptionError,
	requestPreview,
} from "./coordinator-preview-adoption.js";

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

/**
 * Reads this device's records and the files again, so that the coordinator refuses when one of
 * them has changed since the preview.
 */
async function commit(
	group: string,
	options: AdoptionOptions,
	{
		target: previewed,
		preview: { digest },
		adminDevices,
	}: Previewed & { adminDevices: AdminDevices },
): Promise<void> {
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
	const names = await printPreview(previewed, options);
	if (previewed.preview.stops.length > 0)
		throw new CoordinatorAccessEditError(409, "adoption_stopped", { mayHaveApplied: false });
	return { ...previewed, names };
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
		const adminDevices = await settleAdminDevices(shown);
		if (!adminDevices)
			return note(
				"Nothing was changed. Update those devices first, because an older one could end access that you give later.",
			);
		const settled = await settleRemovals(group, options, shown, progress);
		if (!settled) return note(cancelledText(progress));
		if (!(await confirmed("Adopt this group? This can't be undone.")))
			return note(cancelledText(progress));
		await commit(group, options, { ...settled, adminDevices });
		p.log.success(
			"The coordinator now manages who is in this group's Spaces. Devices get the change the next time they sync.",
			{ output: process.stderr },
		);
	} catch (error) {
		reportAdoptionError(error, options);
		if (!options.json) noteWhatWasSaved(error, progress);
	}
}

export function buildCoordinatorAdoptCommand(): Command {
	const command = new Command("adopt").description(
		"Let the coordinator manage who is in a group's Spaces, after a preview",
	);
	return addAdoptionOptions(command).action(adopt);
}
