import * as p from "@clack/prompts";
import {
	CoordinatorAccessEditError,
	coordinatorCommitGroupAdoptionAction,
	coordinatorPreviewGroupAdoptionAction,
	OLD_ADMIN_DEVICE_NOTICE,
} from "@codemem/core";
import { Command } from "commander";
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
	}: Awaited<ReturnType<typeof requestPreview>> & { adminDevices: AdminDevices },
): Promise<void> {
	const request = await adoptionRequest(group, options);
	const { groupId, target, exports } = request;
	if (target.remoteUrl !== previewed.remoteUrl)
		throw new ExportError(
			"coordinator_changed",
			"This device was set to another coordinator since the preview. Nothing was saved. Run it again.",
		);
	if (adminDevices === "coordinator_refuses_old" && !(await oldAdminDevicesAreRefused(request)))
		throw new ExportError(
			"admin_devices_not_confirmed",
			"The coordinator no longer says that it stops admin devices that aren't updated. Nothing was saved. Run it again.",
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

async function adopt(group: string, options: AdoptionOptions): Promise<void> {
	try {
		const answered = await requestPreview(group, options);
		const { answer, stops } = answered.preview;
		if (options.json) return console.log(JSON.stringify({ ...answer, adopted: false }, null, 2));
		await printPreview(answered, options);
		if (stops.length > 0)
			throw new CoordinatorAccessEditError(409, "adoption_stopped", { mayHaveApplied: false });
		// The preview goes to stdout. The admin has to see it to answer the questions.
		if (![process.stdin, process.stdout, process.stderr].every(({ isTTY }) => isTTY))
			return note(
				"This was a preview. Nothing was changed. Run it in a terminal to adopt the group.",
			);
		const adminDevices = await settleAdminDevices(answered);
		if (!adminDevices)
			return note(
				"Nothing was changed. Update those devices first, because an older one could end access that you give later.",
			);
		if (!(await confirmed("Adopt this group? This can't be undone.")))
			return note("Nothing was changed.");
		await commit(group, options, { ...answered, adminDevices });
		p.log.success(
			"The coordinator now manages who is in this group's Spaces. Devices get the change the next time they sync.",
			{ output: process.stderr },
		);
	} catch (error) {
		reportAdoptionError(error, options);
	}
}

export function buildCoordinatorAdoptCommand(): Command {
	const command = new Command("adopt").description(
		"Let the coordinator manage who is in a group's Spaces, after a preview",
	);
	return addAdoptionOptions(command).action(adopt);
}
