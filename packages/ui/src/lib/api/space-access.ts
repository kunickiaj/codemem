/* Viewer calls for who has access to a Space in a group whose Spaces the coordinator manages.
 * A refusal carries the server's own sentence, which the dialog shows as it is. */

import { createReadDeadline, waitForAbort } from "../read-request";
import { readJsonPayload } from "./internal";

const PATH = "/api/sync/space-access";
const REVIEW_DEADLINE_MS = 45_000;
/** Longer than the server's own waits for the coordinator during a save, so that it can answer. */
const SAVE_DEADLINE_MS = 90_000;

export interface ManagedSpace {
	groupId: string;
	spaceId: string;
	name: string;
}

/** A device as it is shown. The name is what it was enrolled with, and two can share it. */
export interface DeviceLabel {
	name: string;
	/** The start of its ID, which no other device's starts with. */
	shortId: string;
}

export interface SpaceAccessDevice extends DeviceLabel {
	deviceId: string;
	thisDevice: boolean;
	enabled: boolean;
	selected: boolean;
	/** It got access with a key that it has since replaced. */
	keyChanged: boolean;
	/** It got access under an ownership record that has since changed. */
	ownershipChanged: boolean;
	hasAccess: boolean;
}

export interface SpaceAccess {
	revision: number;
	/** What the devices' keys were when this was read, sent back with a change. */
	inventory: string;
	devices: SpaceAccessDevice[];
	/** Entries for a person or a Team, which a change keeps. */
	personAndTeamEntries: number;
}

export interface SpaceAccessPreview {
	revision: number;
	digest: string;
	gains: DeviceLabel[];
	loses: DeviceLabel[];
	deniedForGood: DeviceLabel[];
	withoutAccess: DeviceLabel[];
	/** Removed from the Space earlier, and without access whatever is chosen. */
	staysRemoved: DeviceLabel[];
	/** This device refuses to give these access, so nothing can be saved with them. */
	refusedHere: DeviceLabel[];
	/** False when this device has no sharing records, so it can't refuse anybody. */
	checkedHere: boolean;
	warnings: string[];
	needsUpgradeConfirmation: boolean;
	/** The Projects filed in the Space. Null from a coordinator that doesn't list them. */
	projects: string[] | null;
	/** Stands for that list, sent back with a save. */
	projectsDigest: string;
}

export interface SpaceAccessEdit {
	revision: number;
	inventory: string;
	deviceIds: string[];
	/** Devices with an outdated entry, which is to be removed. */
	removeOldEntries: string[];
}

export class SpaceAccessError extends Error {}

const isText = (value: unknown) => typeof value === "string";
const isTexts = (value: unknown) => Array.isArray(value) && value.every(isText);
const isLabels = (value: unknown) =>
	Array.isArray(value) &&
	value.every((item: DeviceLabel | null) => isText(item?.name) && isText(item?.shortId));

function isPreview(value: Partial<SpaceAccessPreview>): value is SpaceAccessPreview {
	return (
		typeof value.digest === "string" &&
		typeof value.revision === "number" &&
		typeof value.projectsDigest === "string" &&
		(value.projects === null || isTexts(value.projects)) &&
		isTexts(value.warnings) &&
		[
			value.gains,
			value.loses,
			value.deniedForGood,
			value.withoutAccess,
			value.staysRemoved,
			value.refusedHere,
		].every(isLabels)
	);
}

/** `deadlineMs` covers the answer and the reading of its body. */
async function answerFrom<T>(url: string, init: RequestInit = {}, deadlineMs?: number) {
	const deadline = createReadDeadline(deadlineMs, init.signal);
	try {
		const { signal } = deadline;
		const response = await waitForAbort(fetch(url, { ...init, signal }), signal);
		const { payload } = await waitForAbort(readJsonPayload<T>(response), signal);
		return { response, payload };
	} finally {
		deadline.dispose();
	}
}

async function request<T>(
	url: string,
	failure: string,
	init?: RequestInit,
	deadlineMs?: number,
): Promise<T> {
	const answer = await answerFrom<T & { detail?: unknown }>(url, init, deadlineMs).catch(() => {
		throw new SpaceAccessError(failure);
	});
	const { response, payload } = answer;
	if (response.ok) return payload;
	throw new SpaceAccessError(typeof payload.detail === "string" ? payload.detail : failure);
}

const post = (body: object): RequestInit => ({
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify(body),
});

const spacePath = ({ groupId, spaceId }: ManagedSpace) =>
	`${PATH}/${encodeURIComponent(groupId)}/${encodeURIComponent(spaceId)}`;

/** Empty on a device that can't change access, and when the list can't be read. */
export async function loadManagedSpaces(signal?: AbortSignal): Promise<ManagedSpace[]> {
	try {
		const body = await request<{ spaces?: unknown }>(PATH, "", { signal });
		return Array.isArray(body.spaces) ? (body.spaces as ManagedSpace[]) : [];
	} catch {
		return [];
	}
}

export async function loadSpaceAccess(space: ManagedSpace, signal?: AbortSignal) {
	const failure = "Couldn't load who has access to this Space.";
	const body = await request<Partial<SpaceAccess>>(spacePath(space), failure, { signal });
	const complete = typeof body.inventory === "string" && Array.isArray(body.devices);
	if (typeof body.revision !== "number" || !complete) throw new SpaceAccessError(failure);
	return body as SpaceAccess;
}

export async function previewSpaceAccess(space: ManagedSpace, edit: SpaceAccessEdit) {
	const failure = "Couldn't review the change. Nothing was saved.";
	const body = await request<Partial<SpaceAccessPreview>>(
		`${spacePath(space)}/preview`,
		failure,
		post(edit),
		REVIEW_DEADLINE_MS,
	);
	if (!isPreview(body)) throw new SpaceAccessError(failure);
	return body;
}

export async function commitSpaceAccess(
	space: ManagedSpace,
	change: SpaceAccessEdit & {
		digest: string;
		projectsDigest: string;
		adminDevicesUpgraded: boolean;
	},
) {
	const failure = "Couldn't confirm the change. Reload the page to see who has access now.";
	const url = `${spacePath(space)}/commit`;
	const saved = await request<{ revision?: unknown }>(url, failure, post(change), SAVE_DEADLINE_MS);
	// A success that isn't the server's own, such as a proxy's page, says nothing about the save.
	if (saved.revision !== change.revision + 1) throw new SpaceAccessError(failure);
}
