import {
	coordinatorReadSpaceAudienceAction,
	type SpaceAccessTarget,
} from "./coordinator-access-edit-client.js";
import { CoordinatorAccessEditError } from "./coordinator-signed-admin-request.js";
import {
	coordinatorCommitSpaceGiveBackAction,
	coordinatorPreviewSpaceGiveBackAction,
	type SpaceGiveBackPreview,
} from "./coordinator-space-give-back-client.js";
import { type RefusedHere, refusedHere } from "./restored-access-local-check.js";
import {
	type AccessReview,
	isSameProjects,
	readLocalCheck,
	type SpaceAccessContext,
	type SpaceSaveOutcome,
} from "./space-access-edit.js";
import { SpaceAccessChangeError } from "./space-access-entries.js";

export interface SpaceGiveBackReview {
	readonly preview: SpaceGiveBackPreview;
	readonly localCheck: AccessReview["localCheck"];
	/** Devices that could return, and that this device's own rule refuses. */
	readonly refusedHere: readonly RefusedHere[];
}

/** Lists which devices can get the Space back, and which of them this device refuses. */
export async function reviewSpaceGiveBack(
	{ target, db }: SpaceAccessContext,
	space: SpaceAccessTarget,
): Promise<SpaceGiveBackReview> {
	const preview = await coordinatorPreviewSpaceGiveBackAction(target, space);
	const deviceIds = preview.devices.map(({ deviceId }) => deviceId);
	return {
		preview,
		localCheck: readLocalCheck(db),
		refusedHere: refusedHere(db, space, deviceIds),
	};
}

/**
 * Asks whether each device can use the Space now, still enrolled as the admin reviewed it. Only a
 * give-back makes an ended membership active again, so another admin can have done that instead,
 * and with other Projects in the Space than this one reviewed.
 */
async function hasAccessNow(
	{ target }: SpaceAccessContext,
	preview: SpaceGiveBackPreview,
	deviceIds: readonly string[],
): Promise<boolean> {
	try {
		const { members, devices } = await coordinatorReadSpaceAudienceAction(target, preview);
		const { projects } = await coordinatorPreviewSpaceGiveBackAction(target, preview);
		if (!isSameProjects(projects, preview.projects)) return false;
		return deviceIds.every((deviceId) => {
			const reviewed = preview.devices.find((device) => device.deviceId === deviceId);
			const enrolled = devices.find((device) => device.deviceId === deviceId);
			const memberships = members.filter((member) => member.deviceId === deviceId);
			return (
				memberships.length > 0 &&
				memberships.every(({ status, current }) => status === "active" && current) &&
				enrolled?.enabled === true &&
				enrolled.keyFingerprint === reviewed?.keyFingerprint &&
				enrolled.ownershipBindingId === reviewed.ownershipBindingId
			);
		});
	} catch {
		return false;
	}
}

/**
 * Gives the Space back to the devices that the admin confirmed. It throws before it saves anything
 * when this device refuses one of them, because its records can have changed since the review.
 */
export async function saveSpaceGiveBack(
	context: SpaceAccessContext,
	{ preview }: SpaceGiveBackReview,
	confirmation: { readonly deviceIds: readonly string[]; readonly adminDevicesUpgraded: boolean },
): Promise<Exclude<SpaceSaveOutcome, { state: "not_started" }>> {
	const { groupId, scopeId, revision, digest } = preview;
	const { deviceIds } = confirmation;
	const [refused] = refusedHere(context.db, preview, deviceIds);
	if (refused) throw new SpaceAccessChangeError("device_refused_here", scopeId, refused.deviceId);
	try {
		const request = { groupId, scopeId, revision, digest, ...confirmation };
		await coordinatorCommitSpaceGiveBackAction(context.target, request);
		return { scopeId, state: "saved" };
	} catch (cause) {
		const error = cause instanceof Error ? cause : new Error("save_failed");
		if (!(error instanceof CoordinatorAccessEditError && error.mayHaveApplied))
			return { scopeId, state: "not_saved", error };
		if (await hasAccessNow(context, preview, deviceIds)) return { scopeId, state: "saved" };
		return { scopeId, state: "unknown", error };
	}
}
