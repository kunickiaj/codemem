import {
	type AccessDevice,
	coordinatorCommitTeamRosterAction,
	coordinatorCommitTeamRosterWithProjectsAction,
	coordinatorPreviewTeamRosterAction,
	coordinatorReadTeamRosterAction,
	type TeamAccessTarget,
	type TeamRosterAccessView,
	type TeamRosterEditInput,
	type TeamRosterPreview,
} from "./coordinator-access-edit-client.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import { CoordinatorAccessEditError } from "./coordinator-signed-admin-request.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import type { Database } from "./db.js";
import {
	type AccessReview,
	type RefusedHere,
	readLocalCheck,
	refusedHere,
} from "./space-access-edit.js";

/*
 * Which of a Team's devices are included, in an adopted group, on the coordinator's roster. A save
 * writes the whole roster at the reviewed revision, with the people, the device mode and every
 * other choice as read. The coordinator can't see what this device refuses, so this device applies
 * its own rule before it saves, as for a change to one Space.
 */

export interface TeamChoiceContext {
	readonly target: AccessAdminTarget;
	/** This device's database, which holds what it refuses. */
	readonly db: Database;
}

export type TeamDeviceDecision = "included" | "excluded";

export interface TeamDeviceChoice {
	readonly deviceId: string;
	readonly decision: TeamDeviceDecision;
}

export interface TeamDevice {
	readonly deviceId: string;
	readonly identityId: string;
	readonly enabled: boolean;
	/** `not_reviewed` devices of a Team with reviewed devices get nothing through it. */
	readonly state: TeamDeviceDecision | "not_reviewed";
}

export interface TeamDevices {
	readonly revision: number;
	readonly deviceMode: TeamRosterContents["deviceMode"];
	readonly devices: readonly TeamDevice[];
	/** Enrolled devices that nobody is recorded as owning, so no Team can include them. */
	readonly withoutOwner: readonly string[];
}

export interface TeamChoiceReview {
	readonly edit: TeamRosterEditInput;
	readonly preview: TeamRosterPreview;
	/** For each Space: the newly included devices and all who gain access. */
	readonly checked: readonly { readonly scopeId: string; readonly deviceIds: readonly string[] }[];
	/** Nothing is saved while this names a device. */
	readonly refusedHere: readonly (RefusedHere & { readonly scopeId: string })[];
	readonly localCheck: AccessReview["localCheck"];
}

export type TeamChoiceProblem =
	| "team_without_roster"
	| "nothing_to_change"
	| "device_chosen_twice"
	| "device_not_in_team"
	| "device_refused_here"
	| "upgrade_confirmation_required";

export class TeamChoiceError extends Error {
	constructor(
		readonly code: TeamChoiceProblem,
		readonly deviceId?: string,
	) {
		super(code);
		this.name = "TeamChoiceError";
	}
}

type Owned = AccessDevice & { readonly identityId: string; readonly ownershipBindingId: string };
type RosterDevice = TeamRosterAccessView["devices"][number];

const isOwned = (device: RosterDevice): device is Owned =>
	device.identityId !== null && device.ownershipBindingId !== null;

function requireRoster(view: TeamRosterAccessView): TeamRosterContents {
	if (!view.contents) throw new TeamChoiceError("team_without_roster");
	return view.contents;
}

/** A choice made for another key or owner doesn't count. */
function stateOf(device: Owned, contents: TeamRosterContents): TeamDevice["state"] {
	const choice = contents.deviceChoices.find(
		(row) =>
			row.deviceId === device.deviceId &&
			row.ownershipBindingId === device.ownershipBindingId &&
			row.keyFingerprint === device.keyFingerprint,
	);
	if (choice) return choice.decision;
	return contents.deviceMode === "person_all_devices" ? "included" : "not_reviewed";
}

function teamDevices(view: TeamRosterAccessView): TeamDevices {
	const contents = requireRoster(view);
	const members = new Set(contents.memberIdentityIds);
	return {
		revision: view.revision,
		deviceMode: contents.deviceMode,
		devices: view.devices
			.filter(isOwned)
			.filter(({ identityId }) => members.has(identityId))
			.map((device) => ({
				deviceId: device.deviceId,
				identityId: device.identityId,
				enabled: device.enabled,
				state: stateOf(device, contents),
			})),
		withoutOwner: view.devices.filter((device) => !isOwned(device)).map((row) => row.deviceId),
	};
}

export async function readTeamDevices(
	{ target }: TeamChoiceContext,
	team: TeamAccessTarget,
): Promise<TeamDevices> {
	return teamDevices(await coordinatorReadTeamRosterAction(target, team));
}

/** The choices that say something new, each for the device's present key and owner. */
function newChoices(
	view: TeamRosterAccessView,
	choices: readonly TeamDeviceChoice[],
): TeamRosterContents["deviceChoices"][number][] {
	const { devices } = teamDevices(view);
	const seen = new Set<string>();
	return choices.flatMap(({ deviceId, decision }) => {
		if (seen.has(deviceId)) throw new TeamChoiceError("device_chosen_twice", deviceId);
		seen.add(deviceId);
		const listed = devices.find((row) => row.deviceId === deviceId);
		const device = view.devices.filter(isOwned).find((row) => row.deviceId === deviceId);
		if (!listed || !device) throw new TeamChoiceError("device_not_in_team", deviceId);
		if (listed.state === decision) return [];
		const { ownershipBindingId, keyFingerprint } = device;
		return [{ deviceId, ownershipBindingId, keyFingerprint, decision }];
	});
}

function editFrom(
	view: TeamRosterAccessView,
	choices: readonly TeamDeviceChoice[],
): { edit: TeamRosterEditInput; included: string[] } {
	const contents = requireRoster(view);
	const changed = newChoices(view, choices);
	if (changed.length === 0) throw new TeamChoiceError("nothing_to_change");
	const replaced = new Set(changed.map(({ deviceId }) => deviceId));
	const kept = contents.deviceChoices.filter(({ deviceId }) => !replaced.has(deviceId));
	const { groupId, teamId, revision } = view;
	return {
		edit: {
			groupId,
			teamId,
			revision,
			contents: { ...contents, deviceChoices: [...kept, ...changed] },
		},
		included: changed.flatMap((row) => (row.decision === "included" ? [row.deviceId] : [])),
	};
}

const refusalsIn = (db: Database, checked: TeamChoiceReview["checked"], team: TeamAccessTarget) =>
	checked.flatMap(({ scopeId, deviceIds }) =>
		refusedHere(db, { groupId: team.groupId, scopeId }, deviceIds).map((refused) => ({
			...refused,
			scopeId,
		})),
	);

/** Works out what the choices would do, and which devices this device refuses. Saves nothing. */
export async function reviewTeamDeviceChoices(
	{ target, db }: TeamChoiceContext,
	team: TeamAccessTarget,
	choices: readonly TeamDeviceChoice[],
): Promise<TeamChoiceReview> {
	const view = await coordinatorReadTeamRosterAction(target, team);
	const { edit, included } = editFrom(view, choices);
	const preview = await coordinatorPreviewTeamRosterAction(target, edit);
	const checked = preview.scopes.map(({ scopeId, gains }) => ({
		scopeId,
		deviceIds: [...new Set([...included, ...gains])].sort(),
	}));
	return {
		edit,
		preview,
		checked,
		refusedHere: refusalsIn(db, checked, edit),
		localCheck: readLocalCheck(db),
	};
}

export type TeamChoiceOutcome =
	| { readonly state: "saved" }
	/** The coordinator didn't answer, so the choices may or may not be saved. */
	| { readonly state: "unknown"; readonly error: Error };

/**
 * Saves what the admin reviewed. It throws before it saves anything when this device refuses a
 * device, or when a confirmation is missing.
 */
export async function saveTeamDeviceChoices(
	{ target, db }: TeamChoiceContext,
	{ edit, preview, checked }: TeamChoiceReview,
	{ adminDevicesUpgraded }: { readonly adminDevicesUpgraded: boolean },
): Promise<TeamChoiceOutcome> {
	// This device's records can have changed since the review.
	const [refused] = refusalsIn(db, checked, edit);
	if (refused) throw new TeamChoiceError("device_refused_here", refused.deviceId);
	if (preview.needsUpgradeConfirmation && !adminDevicesUpgraded)
		throw new TeamChoiceError("upgrade_confirmation_required");
	const reviewed = { ...edit, digest: preview.digest, adminDevicesUpgraded };
	try {
		if (preview.projects === null) await coordinatorCommitTeamRosterAction(target, reviewed);
		else
			await coordinatorCommitTeamRosterWithProjectsAction(target, {
				...reviewed,
				reviewedProjects: preview.projects,
			});
		return { state: "saved" };
	} catch (error) {
		if (error instanceof CoordinatorAccessEditError && error.mayHaveApplied)
			return { state: "unknown", error };
		throw error;
	}
}
