import {
	coordinatorPreviewSpaceAudienceAction,
	coordinatorReadSpaceAudienceAction,
	type SpaceAccessTarget,
	type SpaceAudiencePreview,
} from "./coordinator-access-edit-client.js";
import type { ReturningDevice } from "./coordinator-space-returns.js";
import { type RefusedHere, refusedHere } from "./restored-access-local-check.js";
import { type AccessReview, readLocalCheck, type SpaceAccessContext } from "./space-access-edit.js";
import { endedIn, outdatedEntries } from "./space-access-entries.js";
import { idsOf } from "./space-access-returns.js";

export interface SpaceReturnCandidates
	extends Pick<SpaceAudiencePreview, "projects" | "warnings">,
		Pick<AccessReview, "localCheck"> {
	/** The Space's list admits these, but their access has ended. */
	readonly canReturn: readonly ReturningDevice[];
	/** Enrolled devices that lost the Space, and that its list doesn't admit now. */
	readonly notAdmitted: readonly string[];
	/** Those that can return, but that this device refuses. */
	readonly refusedHere: readonly RefusedHere[];
}

/** Who lost the Space and is still enrolled. Saves nothing. */
export async function readSpaceReturns(
	{ target, db }: SpaceAccessContext,
	space: SpaceAccessTarget,
): Promise<SpaceReturnCandidates> {
	const view = await coordinatorReadSpaceAudienceAction(target, space);
	const { groupId, scopeId, revision } = view;
	const outdated = outdatedEntries(view);
	// A device with a new key isn't admitted by its entry, and the preview takes no such entry.
	const entries = view.entries.filter(
		(entry) => entry.kind !== "device" || !outdated.has(entry.deviceId),
	);
	const { canReturn, projects, warnings } = await coordinatorPreviewSpaceAudienceAction(target, {
		...{ groupId, scopeId, revision, entries },
		returningDeviceIds: [],
	});
	const ended = endedIn(view);
	const admitted = new Set(idsOf(canReturn));
	const notAdmitted = view.devices
		.map(({ deviceId }) => deviceId)
		.filter((deviceId) => ended.has(deviceId) && !admitted.has(deviceId))
		.sort();
	return {
		...{ canReturn, notAdmitted, projects, warnings },
		refusedHere: refusedHere(db, space, [...admitted]),
		localCheck: readLocalCheck(db),
	};
}
