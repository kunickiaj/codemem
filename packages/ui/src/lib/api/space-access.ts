/* Viewer calls for who has access to a Space in a group whose Spaces the coordinator manages.
 * A refusal carries the server's own sentence, which the dialog shows as it is. */

import { DEFAULT_READ_DEADLINE_MS, waitForAbort } from "../read-request";
import { type Follow, followWork } from "./admin-work";
import { readJsonPayload } from "./internal";

const PATH = "/api/sync/space-access";
export const REVIEW_DEADLINE_MS = 45_000;
/** Longer than the server's own waits for the coordinator during a save, so that it can answer. */
export const SAVE_DEADLINE_MS = 90_000;

export interface ManagedSpace {
	groupId: string;
	spaceId: string;
	name: string;
}

/** A device as it is shown. The name is what it was enrolled with, and two can share it. */
export interface DeviceLabel {
	name: string;
	/** Part of its ID, which no other one in the list has. */
	shortId: string;
}

export interface IdentifiedDevice extends DeviceLabel {
	deviceId: string;
}

export interface SpaceAccessDevice extends IdentifiedDevice {
	thisDevice: boolean;
	enabled: boolean;
	selected: boolean;
	/** It got access with a key that it has since replaced. */
	keyChanged: boolean;
	/** It got access under an ownership record that has since changed. */
	ownershipChanged: boolean;
	hasAccess: boolean;
	/** It had access before, and gets it again only when an admin adds it back. */
	lostAccess: boolean;
	/** The next change would end its access, because nobody has reviewed it in its Team. */
	needsReview: boolean;
}

/** A Team or a person that the Space can be shared with. */
export interface TeamChoice extends DeviceLabel {
	teamId: string;
	selected: boolean;
}

export interface PersonChoice extends DeviceLabel {
	identityId: string;
	selected: boolean;
}

/** A Team that a change adds. */
export interface AddedTeam extends DeviceLabel {
	people: DeviceLabel[];
	/** A new device of these people waits until an admin includes it in the Team. */
	takesReviewedOnly: boolean;
}

/** A device that lost a Space and that a change adds back, with what is on record about it. */
export interface ReturningDevice extends DeviceLabel {
	person: DeviceLabel | null;
	endedAt: string;
	reasons: Array<{ text: string; team: DeviceLabel | null }>;
	/** Its latest removal from the group. */
	removal: { removedAt: string; liftedAt: string | null } | null;
	/** The person stays out of these Teams. */
	teamRemovals: Array<{ team: DeviceLabel; person: DeviceLabel; removedAt: string }>;
	keyFingerprint: string;
	/** The key it had access with, or null when that isn't on record. */
	earlierKeyFingerprint: string | null;
}

export interface SpaceAccess {
	revision: number;
	/** What the devices' keys were when this was read, sent back with a change. */
	inventory: string;
	devices: SpaceAccessDevice[];
	teams: TeamChoice[];
	people: PersonChoice[];
}

/** The pending email invitations to the Space that a save cancels. */
export type SpaceSaveInvitations =
	/**
	 * `mayBeOthers`: some may have been meant for other people than the one taken out. `addresses`
	 * has fewer than `cancelled`, or is left out, when the coordinator doesn't tell them all.
	 */
	| { checked: true; cancelled: number; mayBeOthers: boolean; addresses?: string[] }
	/** With `mayBeOthers`, the change can't be saved while they can't be checked. */
	| { checked: false; mayBeOthers: boolean };

export interface SpaceAccessPreview {
	/** Null when the change takes nobody out. Left out by a server that doesn't say. */
	invitations?: SpaceSaveInvitations | null;
	revision: number;
	digest: string;
	/** Without those that are added back. */
	gains: DeviceLabel[];
	returning: ReturningDevice[];
	loses: DeviceLabel[];
	deniedForGood: DeviceLabel[];
	withoutAccess: DeviceLabel[];
	/** Lost access earlier, and this change doesn't add them back. */
	staysRemoved: DeviceLabel[];
	/** This device refuses to give these access, so nothing can be saved with them. */
	refusedHere: DeviceLabel[];
	/** No longer listed on their own, because a new Team or person covers them. */
	coveredNow: IdentifiedDevice[];
	/** Covered as well, and chosen to keep their direct access. */
	keptDirect: IdentifiedDevice[];
	/** The others that are listed on their own next to a new Team or person. */
	stillOnTheirOwn: DeviceLabel[];
	/** The same, and no Team or person can cover them yet. */
	withoutOwnershipRecord: DeviceLabel[];
	addedTeams: AddedTeam[];
	/** Would lose access only for a missing review in this Team, so nothing can be saved. */
	needsReview: Array<IdentifiedDevice & { team: DeviceLabel & { teamId: string } }>;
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
	/** Chosen devices that are listed already and lost access. */
	addBack: string[];
	/** Devices to take out that have an outdated entry, or none and need a review in their Team. */
	removeOldEntries: string[];
	/** Chosen devices whose direct access stays next to a new Team or person that covers them. */
	keepDirect: string[];
	teamIds: string[];
	identityIds: string[];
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
		/** The server's refusal code, when it sent one. */
		readonly code?: string,
	) {
		super(message);
	}

	/** Whether the server said that it saved nothing. Anything else may have been saved. */
	get isRefusal(): boolean {
		const { code } = this;
		return code !== undefined && !/_(unconfirmed|unavailable)$/.test(code);
	}
}

const isText = (value: unknown) => typeof value === "string";
const isTexts = (value: unknown) => Array.isArray(value) && value.every(isText);
const isLabels = (value: unknown) =>
	Array.isArray(value) &&
	value.every((item: DeviceLabel | null) => isText(item?.name) && isText(item?.shortId));

const isAddedTeams = (value: unknown) =>
	isLabels(value) &&
	(value as AddedTeam[]).every(
		(team) => isLabels(team.people) && typeof team.takesReviewedOnly === "boolean",
	);
export const isReturning = (value: unknown): value is ReturningDevice[] =>
	isLabels(value) &&
	(value as ReturningDevice[]).every(
		(device) =>
			isText(device.endedAt) &&
			isText(device.keyFingerprint) &&
			(device.earlierKeyFingerprint === null || isText(device.earlierKeyFingerprint)) &&
			(device.person === null || isLabels([device.person])) &&
			Array.isArray(device.reasons) &&
			Array.isArray(device.teamRemovals),
	);
const isDevices = (value: unknown) =>
	isLabels(value) && (value as IdentifiedDevice[]).every(({ deviceId }) => isText(deviceId));
const isMissingReviews = (value: unknown) =>
	isLabels(value) &&
	(value as SpaceAccessPreview["needsReview"]).every(
		({ deviceId, team }) => isText(deviceId) && isLabels([team]) && isText(team.teamId),
	);

const isInvitations = (value: unknown): value is SpaceSaveInvitations | null | undefined => {
	if (value === undefined || value === null) return true;
	const { checked, cancelled, mayBeOthers, addresses } = value as Record<string, unknown>;
	if (typeof mayBeOthers !== "boolean") return false;
	if (checked === false) return true;
	if (checked !== true || typeof cancelled !== "number") return false;
	return addresses === undefined || (isTexts(addresses) && (addresses as []).length <= cancelled);
};

function isPreview(value: Partial<SpaceAccessPreview>): value is SpaceAccessPreview {
	return (
		typeof value.digest === "string" &&
		typeof value.revision === "number" &&
		typeof value.projectsDigest === "string" &&
		(value.projects === null || isTexts(value.projects)) &&
		isTexts(value.warnings) &&
		isAddedTeams(value.addedTeams) &&
		isReturning(value.returning) &&
		isInvitations(value.invitations) &&
		isMissingReviews(value.needsReview) &&
		[
			value.gains,
			value.loses,
			value.deniedForGood,
			value.withoutAccess,
			value.staysRemoved,
			value.refusedHere,
			value.stillOnTheirOwn,
			value.withoutOwnershipRecord,
		].every(isLabels) &&
		[value.coveredNow, value.keptDirect].every(isDevices)
	);
}

interface RequestOptions {
	/** For the answer and the reading of its body, until the server says how far it is. */
	deadlineMs?: number;
	follow?: Follow;
}

const answerFrom = <T>(
	url: string,
	init: RequestInit,
	{ deadlineMs = DEFAULT_READ_DEADLINE_MS, follow = {} }: RequestOptions,
) =>
	followWork(
		async ({ headers, signal }) => {
			const sent = { ...init, headers: { ...init.headers, ...headers }, signal };
			const response = await waitForAbort(fetch(url, sent), signal);
			const { payload } = await waitForAbort(readJsonPayload<T>(response), signal);
			return { response, payload };
		},
		follow,
		deadlineMs,
	);

export async function request<T>(
	url: string,
	failure: string,
	init: RequestInit = {},
	options: RequestOptions = {},
): Promise<T> {
	type Answer = T & { detail?: unknown; projects?: unknown; error?: unknown };
	const answer = await answerFrom<Answer>(url, init, options).catch(() => {
		throw new SpaceAccessError(failure);
	});
	const { response, payload } = answer;
	if (response.ok) return payload;
	const { detail, projects, error } = payload;
	throw new SpaceAccessError(
		typeof detail === "string" ? detail : failure,
		isTexts(projects) ? (projects as string[]) : undefined,
		typeof error === "string" ? error : undefined,
	);
}

export const post = (body: object): RequestInit => ({
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify(body),
});

const spacePath = ({ groupId, spaceId }: ManagedSpace) =>
	`${PATH}/${encodeURIComponent(groupId)}/${encodeURIComponent(spaceId)}`;

/** Empty on a device that can't change access. */
export async function loadManagedSpaces(signal?: AbortSignal): Promise<ManagedSpace[]> {
	const body = await request<{ spaces?: unknown }>(PATH, "", {}, { follow: { signal } });
	return Array.isArray(body.spaces) ? (body.spaces as ManagedSpace[]) : [];
}

export async function loadSpaceAccess(space: ManagedSpace, follow?: Follow) {
	const failure = "Couldn't load who has access to this Space.";
	const body = await request<Partial<SpaceAccess>>(spacePath(space), failure, {}, { follow });
	const lists = [body.devices, body.teams, body.people];
	const complete = typeof body.inventory === "string" && lists.every(Array.isArray);
	if (typeof body.revision !== "number" || !complete) throw new SpaceAccessError(failure);
	return body as SpaceAccess;
}

/** Reviews a change at this address, which is a Space's or a new Project's. */
export async function previewAccessAt(url: string, edit: SpaceAccessEdit, follow?: Follow) {
	const failure = "Couldn't review the change. Nothing was saved.";
	type Answer = Partial<SpaceAccessPreview>;
	const body = await request<Answer>(url, failure, post(edit), {
		deadlineMs: REVIEW_DEADLINE_MS,
		follow,
	});
	if (!isPreview(body)) throw new SpaceAccessError(failure);
	return body;
}

/**
 * The save is in the Space, but its answer was lost, so nothing says what it did to email
 * invitations.
 */
export const NO_ANSWER = "no_answer";

/** Answers what the save did to email invitations, when the server says. */
export async function commitAccessAt(url: string, change: SpaceAccessCommit, follow?: Follow) {
	const failure = "Couldn't confirm the change. Reload the page to see who has access now.";
	type Saved = { revision?: unknown; invitations?: unknown; withoutAnswer?: unknown };
	const saved = await request<Saved>(url, failure, post(change), {
		deadlineMs: SAVE_DEADLINE_MS,
		follow,
	});
	// A success that isn't the server's own, such as a proxy's page, says nothing about the save.
	if (saved.revision !== change.revision + 1) throw new SpaceAccessError(failure);
	if (saved.withoutAnswer === true) return NO_ANSWER;
	return isInvitations(saved.invitations) ? saved.invitations : undefined;
}

export const previewSpaceAccess = (space: ManagedSpace, edit: SpaceAccessEdit, follow?: Follow) =>
	previewAccessAt(`${spacePath(space)}/preview`, edit, follow);

export const commitSpaceAccess = (
	space: ManagedSpace,
	change: SpaceAccessCommit,
	follow?: Follow,
) => commitAccessAt(`${spacePath(space)}/commit`, change, follow);
