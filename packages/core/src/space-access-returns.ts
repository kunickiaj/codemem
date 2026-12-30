import {
	coordinatorPreviewSpaceAudienceAction,
	type SpaceAudiencePreview,
	type SpaceAudienceView,
} from "./coordinator-access-edit-client.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import type { ReturningDevice } from "./coordinator-space-returns.js";
import {
	type PlannedEntries,
	planEntries,
	type SpaceAccessChange,
} from "./space-access-entries.js";

/*
 * Adding a device back to a Space that it lost. The coordinator gives access again only to the
 * devices that a save names. This names those that the admin's change is about.
 */

export const endedIn = ({ members }: SpaceAudienceView) =>
	new Set(members.flatMap(({ deviceId, status }) => (status === "revoked" ? [deviceId] : [])));

/**
 * Devices whose own entry is for a key or an ownership record that they no longer have. An entry
 * without an ownership record stays good when the device gets one. The coordinator accepts no list
 * that keeps an outdated entry.
 */
export function outdatedEntries({ entries, devices }: SpaceAudienceView): ReadonlySet<string> {
	const now = new Map(devices.map((device) => [device.deviceId, device]));
	return new Set(
		entries.flatMap((entry) => {
			const device = entry.kind === "device" ? now.get(entry.deviceId) : undefined;
			if (entry.kind !== "device" || !device) return [];
			const isSame =
				entry.keyFingerprint === device.keyFingerprint &&
				[null, device.ownershipBindingId].includes(entry.ownershipBindingId);
			return isSame ? [] : [entry.deviceId];
		}),
	);
}

/** Whether the change adds a device whose access to the Space has ended. */
export function addsLostDevice(view: SpaceAudienceView, { addDeviceIds }: SpaceAccessChange) {
	const ended = endedIn(view);
	return addDeviceIds.some((deviceId) => ended.has(deviceId));
}

export const idsOf = (devices: readonly ReturningDevice[]) =>
	devices.map(({ deviceId }) => deviceId);

/**
 * Plans the change and previews it with every device that it adds back: those that it names, and
 * those that an added Team or person covers. A device that the list admits anyway gets no entry of
 * its own.
 */
export async function previewWithReturns(
	target: AccessAdminTarget,
	view: SpaceAudienceView,
	change: SpaceAccessChange,
	covered: ReadonlySet<string>,
): Promise<{ readonly planned: PlannedEntries; readonly preview: SpaceAudiencePreview }> {
	const planWithout = (left: ReadonlySet<string>) => {
		const addDeviceIds = change.addDeviceIds.filter((deviceId) => !left.has(deviceId));
		const replaced = change.keepOwnEntries ? new Set<string>() : covered;
		return planEntries(view, { ...change, addDeviceIds }, replaced);
	};
	const ask = ({ edit }: PlannedEntries, returningDeviceIds: readonly string[]) =>
		coordinatorPreviewSpaceAudienceAction(target, { ...edit, returningDeviceIds });

	const ended = endedIn(view);
	const outdated = outdatedEntries(view);
	const maybeAdmitted = new Set(
		change.addDeviceIds.filter((id) => ended.has(id) && !outdated.has(id) && !covered.has(id)),
	);
	let planned = planWithout(maybeAdmitted);
	let preview = await ask(planned, []);
	const admitted = new Set(idsOf(preview.canReturn).filter((id) => maybeAdmitted.has(id)));
	if (admitted.size < maybeAdmitted.size) {
		planned = planWithout(admitted);
		preview = await ask(planned, []);
	}

	// Naming the listed Teams and people again adds nobody back by itself.
	const added = change.keepOwnEntries ? [] : covered;
	const wanted = new Set([...change.addDeviceIds, ...added]);
	for (const deviceId of change.removeDeviceIds) wanted.delete(deviceId);
	const returningDeviceIds = idsOf(preview.canReturn).filter((id) => wanted.has(id));
	if (returningDeviceIds.length > 0) preview = await ask(planned, returningDeviceIds);
	return { planned: { ...planned, edit: { ...planned.edit, returningDeviceIds } }, preview };
}
