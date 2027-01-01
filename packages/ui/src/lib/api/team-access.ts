/* Viewer calls for which devices a Team includes, in a group whose Spaces the coordinator
 * manages. A refusal carries the server's own sentence, which the dialog shows as it is. */

import type { Follow } from "./admin-work";
import {
	type DeviceLabel,
	isReturning,
	post,
	REVIEW_DEADLINE_MS,
	type ReturningDevice,
	request,
	SAVE_DEADLINE_MS,
	SpaceAccessError,
} from "./space-access";

export interface ManagedDevice extends DeviceLabel {
	deviceId: string;
	person: string;
	enabled: boolean;
	state: "included" | "excluded" | "not_reviewed";
}

export interface PersonToAdd extends DeviceLabel {
	identityId: string;
	/**
	 * `not_signed_in`: no device of theirs has an ownership record, so they can't be added yet.
	 */
	state: "can_add" | "not_signed_in" | "removed";
}

export interface JoiningDevice extends DeviceLabel {
	deviceId: string;
	enabled: boolean;
	/** `waiting` gets nothing from a Team that takes reviewed devices until it is chosen. */
	state: "included" | "chosen" | "waiting" | "left_out" | "no_owner";
}

export interface ManagedTeam {
	takesReviewedOnly: boolean;
	devices: ManagedDevice[];
	people: PersonToAdd[];
	/** Enrolled devices that nobody is recorded as owning, so no Team can include them. */
	withoutOwner: DeviceLabel[];
	/** Only in this device's copy: when the coordinator was asked. A copy can't be changed. */
	readAt?: string;
}

export interface TeamChoice {
	deviceId: string;
	decision: "included" | "excluded";
}

export interface TeamSpaceChange {
	spaceId: string;
	name: string;
	/** Without those that are added back. */
	gains: DeviceLabel[];
	returning: ReturningDevice[];
	loses: DeviceLabel[];
	staysRemoved: DeviceLabel[];
	refusedHere: DeviceLabel[];
	projects: string[] | null;
}

export interface TeamOwnEntry {
	spaceId: string;
	spaceName: string;
	deviceId: string;
	device: DeviceLabel;
	otherOwners: string[];
	suggested: boolean;
	access: "loses" | "keeps" | "depends";
	alsoGains: DeviceLabel[];
	alsoLoses: DeviceLabel[];
	projects: string[] | null;
}

export interface TeamAccessPreview {
	digest: string;
	nothingToSave: boolean;
	changesTeam: boolean;
	person: { name: string; devices: JoiningDevice[] } | null;
	spaces: TeamSpaceChange[];
	onThisDevice: { device: DeviceLabel; space: string; now: "shared" | "refused" }[];
	ownEntries: TeamOwnEntry[];
	ownEntriesUnread: DeviceLabel[];
	missingReviews: { deviceId: string; device: DeviceLabel; space: string }[];
	refusedHere: DeviceLabel[];
	checkedHere: boolean;
	warnings: string[];
	needsUpgradeConfirmation: boolean;
}

export interface TeamAccessCommit {
	choices: TeamChoice[];
	addIdentityId?: string;
	digest: string;
	takeOut: { spaceId: string; deviceId: string }[];
	adminDevicesUpgraded: boolean;
}

export interface TeamAccessSaved {
	/** False when only direct access was to be removed, and it may still be there. */
	saved: boolean;
	ownEntriesDone: boolean;
	/** The chosen entries that are, or may be, still there. `problem` is a code. */
	ownEntriesLeft: { spaceId: string; deviceId: string; problem: string | null }[];
	ownEntriesUnread: DeviceLabel[];
}

const teamPath = (teamId: string) => `/api/sync/team-access/${encodeURIComponent(teamId)}`;

/** Null when the coordinator doesn't manage this Team's group, or this device can't ask. */
export async function loadManagedTeam(
	teamId: string,
	follow?: Follow,
): Promise<ManagedTeam | null> {
	const failure = "Couldn't load this Team's devices.";
	const body = await request<Partial<ManagedTeam> & { managed?: unknown }>(
		teamPath(teamId),
		failure,
		{},
		{ deadlineMs: REVIEW_DEADLINE_MS, follow },
	);
	if (body.managed === false) return null;
	if (body.managed !== true || !Array.isArray(body.devices)) throw new SpaceAccessError(failure);
	return body as ManagedTeam;
}

/** The Team as this device read it last. The server asks nobody. Null without a copy. */
export async function loadManagedTeamCopy(teamId: string): Promise<ManagedTeam | null> {
	const failure = "Couldn't load this Team's devices.";
	const { team } = await request<{ team?: ManagedTeam | null }>(
		`${teamPath(teamId)}/copy`,
		failure,
		{},
		{ deadlineMs: REVIEW_DEADLINE_MS },
	);
	return team?.readAt && Array.isArray(team.devices) ? team : null;
}

export async function previewTeamAccess(
	teamId: string,
	choices: TeamChoice[],
	addIdentityId?: string,
	follow?: Follow,
) {
	const failure = "Couldn't review the change. Nothing was saved.";
	const body = await request<Partial<TeamAccessPreview>>(
		`${teamPath(teamId)}/preview`,
		failure,
		post({ choices, addIdentityId }),
		{ deadlineMs: REVIEW_DEADLINE_MS, follow },
	);
	const isComplete = (spaces: unknown) =>
		Array.isArray(spaces) && spaces.every((space) => isReturning(space?.returning));
	if (typeof body.digest !== "string" || !isComplete(body.spaces))
		throw new SpaceAccessError(failure);
	return body as TeamAccessPreview;
}

export async function commitTeamAccess(teamId: string, change: TeamAccessCommit, follow?: Follow) {
	const failure = "Couldn't confirm the change. Reload the page to see who has access now.";
	const body = await request<Partial<TeamAccessSaved>>(
		`${teamPath(teamId)}/commit`,
		failure,
		post(change),
		{ deadlineMs: SAVE_DEADLINE_MS, follow },
	);
	// A success that isn't the server's own, such as a proxy's page, says nothing about the save.
	if (typeof body.saved !== "boolean") throw new SpaceAccessError(failure);
	return body as TeamAccessSaved;
}
