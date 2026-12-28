/* Viewer calls for who has access to a Space in a group whose Spaces the coordinator manages.
 * A refusal carries the server's own sentence, which the dialog shows as it is. */

import { readJsonPayload } from "./internal";

const PATH = "/api/sync/space-access";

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
	/** Devices whose key changed, whose old entry is to be removed. */
	removeOldEntries: string[];
}

export type SpaceAccessCommit = SpaceAccessEdit & {
	digest: string;
	projectsDigest: string;
	adminDevicesUpgraded: boolean;
};

export class SpaceAccessError extends Error {
	constructor(
		message: string,
		/** The filed Projects that a refusal is about. */
		readonly projects?: readonly string[],
	) {
		super(message);
	}
}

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

export async function request<T>(url: string, failure: string, init?: RequestInit): Promise<T> {
	let response: Response;
	try {
		response = await fetch(url, init);
	} catch {
		throw new SpaceAccessError(failure);
	}
	const { payload } = await readJsonPayload<T & { detail?: unknown; projects?: unknown }>(response);
	if (response.ok) return payload;
	const { detail, projects } = payload;
	throw new SpaceAccessError(
		typeof detail === "string" ? detail : failure,
		isTexts(projects) ? (projects as string[]) : undefined,
	);
}

export const post = (body: object): RequestInit => ({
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

/** Reviews a change at this address, which is a Space's or a new Project's. */
export async function previewAccessAt(url: string, edit: SpaceAccessEdit) {
	const failure = "Couldn't review the change. Nothing was saved.";
	const body = await request<Partial<SpaceAccessPreview>>(url, failure, post(edit));
	if (!isPreview(body)) throw new SpaceAccessError(failure);
	return body;
}

export async function commitAccessAt(url: string, change: SpaceAccessCommit) {
	const failure = "Couldn't confirm the change. Reload the page to see who has access now.";
	const saved = await request<{ revision?: unknown }>(url, failure, post(change));
	// A success that isn't the server's own, such as a proxy's page, says nothing about the save.
	if (saved.revision !== change.revision + 1) throw new SpaceAccessError(failure);
}

export const previewSpaceAccess = (space: ManagedSpace, edit: SpaceAccessEdit) =>
	previewAccessAt(`${spacePath(space)}/preview`, edit);

export const commitSpaceAccess = (space: ManagedSpace, change: SpaceAccessCommit) =>
	commitAccessAt(`${spacePath(space)}/commit`, change);
