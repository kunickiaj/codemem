import {
	coordinatorPreviewSpaceAudienceAction,
	coordinatorReadSpaceAudienceAction,
	type SpaceAccessTarget,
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

const endedIn = ({ members }: SpaceAudienceView) =>
	new Set(members.flatMap(({ deviceId, status }) => (status === "revoked" ? [deviceId] : [])));

/** Whether the change adds a device whose access to the Space has ended. */
export function addsLostDevice(view: SpaceAudienceView, { addDeviceIds }: SpaceAccessChange) {
	const ended = endedIn(view);
	return addDeviceIds.some((deviceId) => ended.has(deviceId));
}

const idsOf = (devices: readonly ReturningDevice[]) => devices.map(({ deviceId }) => deviceId);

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
	const listed = new Set(
		view.entries.flatMap((entry) => (entry.kind === "device" ? [entry.deviceId] : [])),
	);
	const maybeAdmitted = new Set(
		change.addDeviceIds.filter((id) => ended.has(id) && !listed.has(id) && !covered.has(id)),
	);
	let planned = planWithout(maybeAdmitted);
	let preview = await ask(planned, []);
	const admitted = new Set(idsOf(preview.canReturn).filter((id) => maybeAdmitted.has(id)));
	if (admitted.size < maybeAdmitted.size) {
		planned = planWithout(admitted);
		preview = await ask(planned, []);
	}

	const wanted = new Set([...change.addDeviceIds, ...covered]);
	for (const deviceId of change.removeDeviceIds) wanted.delete(deviceId);
	const returningDeviceIds = idsOf(preview.canReturn).filter((id) => wanted.has(id));
	if (returningDeviceIds.length > 0) preview = await ask(planned, returningDeviceIds);
	return { planned: { ...planned, edit: { ...planned.edit, returningDeviceIds } }, preview };
}

export interface SpaceReturnCandidates {
	/** The Space's list admits these, but their access has ended. */
	readonly canReturn: readonly ReturningDevice[];
	/** Enrolled devices that lost the Space, and that its list doesn't admit now. */
	readonly notAdmitted: readonly string[];
}

/** Who lost the Space and is still enrolled. Saves nothing. */
export async function readSpaceReturns(
	target: AccessAdminTarget,
	space: SpaceAccessTarget,
): Promise<SpaceReturnCandidates> {
	const view = await coordinatorReadSpaceAudienceAction(target, space);
	const { groupId, scopeId, revision, entries } = view;
	const { canReturn } = await coordinatorPreviewSpaceAudienceAction(target, {
		...{ groupId, scopeId, revision, entries },
		returningDeviceIds: [],
	});
	const ended = endedIn(view);
	const admitted = new Set(idsOf(canReturn));
	const notAdmitted = view.devices
		.map(({ deviceId }) => deviceId)
		.filter((deviceId) => ended.has(deviceId) && !admitted.has(deviceId))
		.sort();
	return { canReturn, notAdmitted };
}
