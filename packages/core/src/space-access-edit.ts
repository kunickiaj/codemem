import { countSharingRecords } from "./adoption-refusal-export.js";
import {
	type AccessDevice,
	coordinatorCommitSpaceAudienceAction,
	coordinatorCommitSpaceAudienceWithProjectsAction,
	coordinatorPreviewSpaceAudienceAction,
	coordinatorReadSpaceAudienceAction,
	type SpaceAccessTarget,
	type SpaceAudienceEditInput,
	type SpaceAudiencePreview,
	type SpaceAudienceView,
} from "./coordinator-access-edit-client.js";
import type { CoordinatorAudienceEntry } from "./coordinator-audience-derivation.js";
import type { FiledProject } from "./coordinator-filed-projects.js";
import {
	type AccessAdminTarget,
	CoordinatorAccessEditError,
} from "./coordinator-signed-admin-request.js";
import type { Database } from "./db.js";
import { scopeDeviceRefusals } from "./scope-device-admission.js";
import type { ScopeRefusal } from "./scope-refusal.js";

/*
 * The one way for an admin device to change which devices have their own entry in a Space of an
 * adopted group. The coordinator can't see what this device refuses, so this device applies its
 * own rule before it saves. No option skips that.
 */

export interface SpaceAccessContext {
	readonly target: AccessAdminTarget;
	/** This device's database, which holds what it refuses. */
	readonly db: Database;
}

export interface SpaceAccessChange extends SpaceAccessTarget {
	readonly addDeviceIds: readonly string[];
	/** Taking a device out of a Space is permanent. */
	readonly removeDeviceIds: readonly string[];
}

export interface RefusedHere {
	readonly deviceId: string;
	readonly refusals: readonly ScopeRefusal[];
}

export interface SpaceAccessReview {
	readonly edit: SpaceAudienceEditInput;
	readonly preview: SpaceAudiencePreview;
	/**
	 * The Project records filed in the Space, which the save checks. Null from a coordinator that
	 * doesn't list them: the save then checks no Projects.
	 */
	readonly projects: readonly FiledProject[] | null;
	/** The devices that this device's rule looks at: each new entry, and all who gain access. */
	readonly checkedDeviceIds: readonly string[];
	/** Nothing is saved while this names a device. */
	readonly refusedHere: readonly RefusedHere[];
}

export interface AccessReview {
	/** `no_records`: this device has no sharing records, so its rule can't refuse anybody. */
	readonly localCheck: "checked" | "no_records";
	readonly spaces: readonly SpaceAccessReview[];
}

export type SpaceSaveOutcome = { readonly scopeId: string } & (
	| { readonly state: "saved" }
	| { readonly state: "not_saved"; readonly error: Error }
	/** The coordinator didn't answer, and it couldn't be asked again. */
	| { readonly state: "unknown"; readonly error: Error }
	/** An earlier Space wasn't saved. */
	| { readonly state: "not_started" }
);

export type SpaceAccessProblem =
	| "nothing_to_change"
	| "device_added_and_removed"
	| "device_not_enrolled"
	/** The device can still have access through a person or a Team. */
	| "device_without_entry"
	| "device_refused_here"
	| "upgrade_confirmation_required";

export class SpaceAccessChangeError extends Error {
	constructor(
		readonly code: SpaceAccessProblem,
		readonly scopeId: string,
		readonly deviceId?: string,
	) {
		super(code);
		this.name = "SpaceAccessChangeError";
	}
}

type DeviceEntry = Extract<CoordinatorAudienceEntry, { kind: "device" }>;

const isEntryOf = (deviceId: string) => (entry: CoordinatorAudienceEntry) =>
	entry.kind === "device" && entry.deviceId === deviceId;

const entryFor = ({ deviceId, keyFingerprint, ownershipBindingId }: AccessDevice): DeviceEntry => ({
	kind: "device",
	deviceId,
	keyFingerprint,
	ownershipBindingId,
});

const isSameEntry = (a: DeviceEntry, b: CoordinatorAudienceEntry | undefined) =>
	b?.kind === "device" &&
	a.deviceId === b.deviceId &&
	a.keyFingerprint === b.keyFingerprint &&
	a.ownershipBindingId === b.ownershipBindingId;

function requireEntries(view: SpaceAudienceView, change: SpaceAccessChange): void {
	const { scopeId, addDeviceIds, removeDeviceIds } = change;
	for (const deviceId of removeDeviceIds) {
		if (addDeviceIds.includes(deviceId))
			throw new SpaceAccessChangeError("device_added_and_removed", scopeId, deviceId);
		if (!view.entries.some(isEntryOf(deviceId)))
			throw new SpaceAccessChangeError("device_without_entry", scopeId, deviceId);
	}
}

/** The entries that are new, or that name another key or owner than the stored one. */
function newEntries(view: SpaceAudienceView, change: SpaceAccessChange): DeviceEntry[] {
	return [...new Set(change.addDeviceIds)].flatMap((deviceId) => {
		const device = view.devices.find((row) => row.deviceId === deviceId);
		if (!device) throw new SpaceAccessChangeError("device_not_enrolled", change.scopeId, deviceId);
		const entry = entryFor(device);
		return isSameEntry(entry, view.entries.find(isEntryOf(deviceId))) ? [] : [entry];
	});
}

function editFrom(view: SpaceAudienceView, change: SpaceAccessChange) {
	requireEntries(view, change);
	const added = newEntries(view, change);
	if (added.length === 0 && change.removeDeviceIds.length === 0)
		throw new SpaceAccessChangeError("nothing_to_change", change.scopeId);
	const replaced = new Set([...added.map(({ deviceId }) => deviceId), ...change.removeDeviceIds]);
	const kept = view.entries.filter(
		(entry) => entry.kind !== "device" || !replaced.has(entry.deviceId),
	);
	const { groupId, scopeId, revision } = view;
	return { added, edit: { groupId, scopeId, revision, entries: [...kept, ...added] } };
}

/** Which of these devices this device's own rule keeps out of the Space. */
export function refusedHere(
	db: Database,
	{ scopeId }: SpaceAccessTarget,
	deviceIds: readonly string[],
): RefusedHere[] {
	return deviceIds.flatMap((deviceId) => {
		const refusals = [...scopeDeviceRefusals(db, { scopeId, deviceId })];
		return refusals.length > 0 ? [{ deviceId, refusals }] : [];
	});
}

async function reviewSpace(
	{ target, db }: SpaceAccessContext,
	change: SpaceAccessChange,
): Promise<SpaceAccessReview> {
	const view = await coordinatorReadSpaceAudienceAction(target, change);
	const { added, edit } = editFrom(view, change);
	const preview = await coordinatorPreviewSpaceAudienceAction(target, edit);
	const named = added.map(({ deviceId }) => deviceId);
	const checkedDeviceIds = [...new Set([...named, ...preview.gains])].sort();
	return {
		edit,
		preview,
		projects: preview.projects,
		checkedDeviceIds,
		refusedHere: refusedHere(db, edit, checkedDeviceIds),
	};
}

export function readLocalCheck(db: Database): AccessReview["localCheck"] {
	const records = Object.values(countSharingRecords(db));
	return records.some((count) => count > 0) ? "checked" : "no_records";
}

/** Works out what the changes would do, and which devices this device refuses. Saves nothing. */
export async function reviewSpaceAccess(
	context: SpaceAccessContext,
	changes: readonly SpaceAccessChange[],
): Promise<AccessReview> {
	const spaces: SpaceAccessReview[] = [];
	for (const change of changes) spaces.push(await reviewSpace(context, change));
	return { localCheck: readLocalCheck(context.db), spaces };
}

/** This device's records can have changed since the review, so the rule runs again. */
function requireAdmitted(db: Database, { edit, checkedDeviceIds }: SpaceAccessReview): void {
	const [refused] = refusedHere(db, edit, checkedDeviceIds);
	if (refused)
		throw new SpaceAccessChangeError("device_refused_here", edit.scopeId, refused.deviceId);
}

const entryKeys = (entries: readonly CoordinatorAudienceEntry[]) =>
	entries
		.map((entry) => {
			if (entry.kind === "identity") return JSON.stringify([entry.kind, entry.identityId]);
			if (entry.kind === "team") return JSON.stringify([entry.kind, entry.teamId]);
			return JSON.stringify([
				entry.kind,
				entry.deviceId,
				entry.keyFingerprint,
				entry.ownershipBindingId,
			]);
		})
		.sort()
		.join();

/** Whether exactly the devices that the preview named have access. */
function hasReviewedAccess({ members }: SpaceAudienceView, preview: SpaceAudiencePreview): boolean {
	const active = members.filter(({ status }) => status === "active");
	const activeIds = new Set(active.map(({ deviceId }) => deviceId));
	const reviewed = new Set([...preview.gains, ...preview.unchanged]);
	return (
		activeIds.size === reviewed.size &&
		// An active membership that is out of date gives no access.
		active.every(({ deviceId, current }) => current && reviewed.has(deviceId))
	);
}

/** Both lists are sorted by name, as the coordinator answers them. */
export const isSameProjects = (now: readonly FiledProject[] | null, reviewed: typeof now) =>
	JSON.stringify(now) === JSON.stringify(reviewed);

/**
 * Whether the reviewed Projects are still the ones filed in the Space. A coordinator refuses a
 * save when they aren't, so a lost answer may have hidden that refusal.
 */
async function hasReviewedProjects(
	target: AccessAdminTarget,
	{ edit, projects }: SpaceAccessReview,
	{ revision }: SpaceAudienceView,
): Promise<boolean> {
	if (projects === null) return true;
	// Only a preview lists them. One for the entries that are stored now changes nothing.
	const now = await coordinatorPreviewSpaceAudienceAction(target, { ...edit, revision });
	return isSameProjects(now.projects, projects);
}

/**
 * Asks whether a save without an answer took effect. `saved` then means that the Space is as the
 * admin reviewed it. Another admin can have saved the same change.
 */
async function outcomeWithoutAnswer(
	target: AccessAdminTarget,
	review: SpaceAccessReview,
	error: Error,
): Promise<SpaceSaveOutcome> {
	const { edit, preview } = review;
	const { scopeId } = edit;
	try {
		const view = await coordinatorReadSpaceAudienceAction(target, edit);
		// At the old revision, the request can still be on its way. At a later one, it can have been
		// saved before somebody else's edit.
		if (view.revision !== edit.revision + 1) return { scopeId, state: "unknown", error };
		if (entryKeys(view.entries) !== entryKeys(edit.entries))
			return { scopeId, state: "not_saved", error };
		if (!hasReviewedAccess(view, preview)) return { scopeId, state: "unknown", error };
		if (!(await hasReviewedProjects(target, review, view)))
			return { scopeId, state: "unknown", error };
		return { scopeId, state: "saved" };
	} catch {
		return { scopeId, state: "unknown", error };
	}
}

/** Sends the save that checks the reviewed Projects, when the coordinator listed them. */
function commitReviewed(
	target: AccessAdminTarget,
	{ edit, preview, projects }: SpaceAccessReview,
	confirmation: { readonly adminDevicesUpgraded: boolean },
) {
	const input = { ...edit, ...confirmation, digest: preview.digest };
	// An older coordinator has only the save without the check.
	if (projects === null) return coordinatorCommitSpaceAudienceAction(target, input);
	const reviewed = { ...input, reviewedProjects: projects };
	return coordinatorCommitSpaceAudienceWithProjectsAction(target, reviewed);
}

async function saveSpace(
	{ target, db }: SpaceAccessContext,
	review: SpaceAccessReview,
	{
		confirmation,
		answerRequired,
	}: {
		confirmation: { readonly adminDevicesUpgraded: boolean };
		answerRequired: boolean;
	},
): Promise<SpaceSaveOutcome> {
	const { scopeId } = review.edit;
	try {
		requireAdmitted(db, review);
		await commitReviewed(target, review, confirmation);
		return { scopeId, state: "saved" };
	} catch (cause) {
		const error = cause instanceof Error ? cause : new Error("save_failed");
		if (error instanceof CoordinatorAccessEditError && error.mayHaveApplied) {
			if (answerRequired) return { scopeId, state: "unknown", error };
			return outcomeWithoutAnswer(target, review, error);
		}
		return { scopeId, state: "not_saved", error };
	}
}

/**
 * Saves what the admin reviewed, one Space after another, and stops at the first one that isn't
 * saved. It throws before it saves anything when this device refuses a device in any of the
 * Spaces, or when a confirmation is missing. With `answerRequired`, a save that got no answer
 * stays `unknown`: reading the Space can't tell this save from another admin's identical one.
 */
export async function saveSpaceAccess(
	context: SpaceAccessContext,
	{ spaces }: AccessReview,
	confirmation: { readonly adminDevicesUpgraded: boolean },
	{ answerRequired = false }: { readonly answerRequired?: boolean } = {},
): Promise<readonly SpaceSaveOutcome[]> {
	for (const review of spaces) {
		requireAdmitted(context.db, review);
		if (review.preview.needsUpgradeConfirmation && !confirmation.adminDevicesUpgraded)
			throw new SpaceAccessChangeError("upgrade_confirmation_required", review.edit.scopeId);
	}
	const outcomes: SpaceSaveOutcome[] = [];
	for (const review of spaces) {
		const { scopeId } = review.edit;
		const isStopped = outcomes.some(({ state }) => state !== "saved");
		outcomes.push(
			isStopped
				? { scopeId, state: "not_started" }
				: await saveSpace(context, review, { confirmation, answerRequired }),
		);
	}
	return outcomes;
}
