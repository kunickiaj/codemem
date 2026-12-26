import * as api from "../lib/api";
import type { PairedDeviceLoss } from "../lib/api/sync";
import { openSyncConfirmDialog } from "./sync/sync-dialogs";

type ImportArguments = Parameters<typeof api.importCoordinatorInvite>;

const memories = (count: number) => (count === 1 ? "1 memory" : `${count} memories`);

function pairedDeviceLine(device: PairedDeviceLoss): string {
	const name = device.name ?? device.device_id;
	if (device.projects.length === 0) return `${name}: no memories yet`;
	const projects = device.projects
		.map((entry) => `${entry.project ?? "No Project"}: ${entry.memories}`)
		.join(", ");
	return `${name}: ${memories(device.memories)} (${projects})`;
}

export function coordinatorJoinConfirmation(
	detail: string,
	pairedDevices: PairedDeviceLoss[] = [],
) {
	const pairedLoss =
		pairedDevices.length > 0
			? " After joining, these memories stay on this device and don't sync to these paired devices:"
			: "";
	return {
		title: "Join this coordinator?",
		description: `${detail} This can't be undone.${pairedLoss}`,
		details: pairedDevices.map(pairedDeviceLine),
		confirmLabel: "Join coordinator",
		cancelLabel: "Cancel",
		autoFocusAction: "cancel",
		tone: "danger",
	} as const;
}

/** Accepts an invitation, asking first when joining turns off syncing without a coordinator. */
export async function acceptCoordinatorInvite(
	invite: ImportArguments[0],
	identity: ImportArguments[1],
	inviteKind: ImportArguments[2],
	confirm: typeof openSyncConfirmDialog = openSyncConfirmDialog,
): Promise<Awaited<ReturnType<typeof api.importCoordinatorInvite>>> {
	try {
		return await api.importCoordinatorInvite(invite, identity, inviteKind);
	} catch (error) {
		if (!(error instanceof api.CoordinatorJoinConfirmationRequiredError)) throw error;
		const request = coordinatorJoinConfirmation(error.message, error.pairedDevices);
		if ((await confirm(request)) !== true) throw new Error("Invitation not accepted.");
		return api.importCoordinatorInvite(invite, identity, inviteKind, {
			confirmCoordinatorJoin: true,
		});
	}
}

/**
 * Saves settings, asking first when a coordinator setting would stop paired devices from
 * receiving memories from this device. Resolves null when the user cancels, with nothing saved.
 */
export async function saveConfigWithJoinConfirmation(
	changes: Record<string, unknown>,
	confirm: typeof openSyncConfirmDialog = openSyncConfirmDialog,
): Promise<unknown | null> {
	try {
		return await api.saveConfig(changes);
	} catch (error) {
		if (!(error instanceof api.CoordinatorJoinConfirmationRequiredError)) throw error;
		const request = coordinatorJoinConfirmation(error.message, error.pairedDevices);
		if ((await confirm(request)) !== true) return null;
		return api.saveConfig(changes, { confirmCoordinatorJoin: true });
	}
}
