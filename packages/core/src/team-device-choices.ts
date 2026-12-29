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
	type OwnEntries,
	type OwnEntriesResult,
	type OwnEntryDecision,
	readOwnEntries,
	takeOutOwnEntries,
} from "./own-space-entries.js";
import {
	type AccessReview,
	type RefusedHere,
	readLocalCheck,
	refusedHere,
} from "./space-access-edit.js";
import { commitUndoableTeamDeviceDecision, listTeamReviewDevices } from "./team-device-review.js";

/*
 * Which of a Team's devices are included, in an adopted group. Two records say so. The
 * coordinator's roster decides who gets access: a save writes the whole roster at the reviewed
 * revision, with the people, the device mode and every other choice as read. This device's review
 * of the Team decides whom this device refuses, so an include writes it first and takes it back
 * when the roster isn't saved. An exclude writes the roster first. A device also keeps the access
 * of its own entries, which an exclude can take out.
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

/** A record of this device's own review of the Team that the save writes. */
export interface LocalTeamReview extends TeamDeviceChoice {
	readonly assignmentVersion: number;
}

export interface ExcludedOwnEntries {
	readonly identityId: string;
	readonly deviceIds: readonly string[];
	readonly entries: OwnEntries;
}

export interface TeamChoiceReview {
	readonly team: TeamAccessTarget;
	/** Null when the coordinator's roster already has the choices. */
	readonly roster: {
		readonly edit: TeamRosterEditInput;
		readonly preview: TeamRosterPreview;
		/** The choices that the save adds or replaces, with whom and what each one is for. */
		readonly changes: readonly (TeamDeviceChoice & {
			readonly identityId: string;
			readonly keyFingerprint: string;
		})[];
		/** For each Space: the newly included devices and all who gain access. */
		readonly checked: readonly {
			readonly scopeId: string;
			readonly deviceIds: readonly string[];
		}[];
	} | null;
	readonly localReviews: readonly LocalTeamReview[];
	/** Nothing is saved while this names a device. */
	readonly refusedHere: readonly (RefusedHere & { readonly scopeId: string })[];
	readonly localCheck: AccessReview["localCheck"];
	/** The entries that devices being left out have of their own, which keep their access. */
	readonly ownEntries: readonly ExcludedOwnEntries[];
}

export type TeamChoiceProblem =
	| "team_without_roster"
	| "device_changed"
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

/**
 * As the coordinator reads the choices: an exclusion holds whatever the device's key and owner
 * are now, and an inclusion only for the key and owner it was made for.
 */
function stateOf(device: Owned, contents: TeamRosterContents): TeamDevice["state"] {
	const choice = contents.deviceChoices.find((row) => row.deviceId === device.deviceId);
	if (choice?.decision === "excluded") return "excluded";
	const isAboutNow =
		choice?.ownershipBindingId === device.ownershipBindingId &&
		choice?.keyFingerprint === device.keyFingerprint;
	if (isAboutNow) return "included";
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

/** The choices for devices of the Team, each named once. */
function chosenDevices(
	view: TeamRosterAccessView,
	choices: readonly TeamDeviceChoice[],
): { listed: TeamDevice; device: Owned; decision: TeamDeviceDecision }[] {
	const { devices } = teamDevices(view);
	const seen = new Set<string>();
	return choices.map(({ deviceId, decision }) => {
		if (seen.has(deviceId)) throw new TeamChoiceError("device_chosen_twice", deviceId);
		seen.add(deviceId);
		const listed = devices.find((row) => row.deviceId === deviceId);
		const device = view.devices.filter(isOwned).find((row) => row.deviceId === deviceId);
		if (!listed || !device) throw new TeamChoiceError("device_not_in_team", deviceId);
		return { listed, device, decision };
	});
}

/** The roster with the choices that say something new, each for the present key and owner. */
function rosterEdit(
	view: TeamRosterAccessView,
	chosen: ReturnType<typeof chosenDevices>,
): {
	edit: TeamRosterEditInput;
	changes: NonNullable<TeamChoiceReview["roster"]>["changes"];
} | null {
	const contents = requireRoster(view);
	const changing = chosen.filter(({ listed, decision }) => listed.state !== decision);
	if (changing.length === 0) return null;
	const changed = changing.map(
		({ device: { deviceId, ownershipBindingId, keyFingerprint }, decision }) => ({
			deviceId,
			ownershipBindingId,
			keyFingerprint,
			decision,
		}),
	);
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
		changes: changing.map(({ device: { deviceId, identityId, keyFingerprint }, decision }) => ({
			deviceId,
			identityId,
			keyFingerprint,
			decision,
		})),
	};
}

/** The records that this device's own review of the Team doesn't have yet. */
function missingReviews(
	db: Database,
	teamId: string,
	choices: readonly TeamDeviceChoice[],
): LocalTeamReview[] {
	// A Team that this device doesn't have, or that takes all devices, has no review to write.
	const listing = listTeamReviewDevices(db, teamId);
	if (listing.state !== "listed") return [];
	return choices.flatMap(({ deviceId, decision }) => {
		const device = listing.devices.find((row) => row.deviceId === deviceId);
		if (!device || device.leftOutByRecovery || device.decision === decision) return [];
		return [{ deviceId, decision, assignmentVersion: device.assignmentVersion }];
	});
}

/** Writes the reviews and returns how to take them back. */
function writeReviews(db: Database, teamId: string, reviews: readonly LocalTeamReview[]) {
	const undos: (() => void)[] = [];
	const undo = () => {
		for (const each of [...undos].reverse()) each();
	};
	for (const review of reviews) {
		const written = commitUndoableTeamDeviceDecision(db, { teamId, ...review });
		undos.push(written.undo);
		if (
			written.result.state === "rejected" &&
			written.result.error === "device_assignment_changed"
		) {
			undo();
			throw new TeamChoiceError("device_changed", review.deviceId);
		}
	}
	return undo;
}

const includes = (reviews: readonly LocalTeamReview[]) =>
	reviews.filter(({ decision }) => decision === "included");

const refusalsIn = (
	db: Database,
	checked: NonNullable<TeamChoiceReview["roster"]>["checked"],
	{ groupId }: TeamAccessTarget,
) =>
	checked.flatMap(({ scopeId, deviceIds }) =>
		refusedHere(db, { groupId, scopeId }, deviceIds).map((refused) => ({ ...refused, scopeId })),
	);

class DryRun extends Error {}

/** What this device would refuse once it has recorded the includes. Writes nothing. */
function refusalsAfterReview(
	db: Database,
	{ team, localReviews }: Pick<TeamChoiceReview, "team" | "localReviews">,
	checked: NonNullable<TeamChoiceReview["roster"]>["checked"],
): TeamChoiceReview["refusedHere"] {
	let refused: TeamChoiceReview["refusedHere"] = [];
	const dryRun = db.transaction(() => {
		writeReviews(db, team.teamId, includes(localReviews));
		refused = refusalsIn(db, checked, team);
		throw new DryRun();
	});
	try {
		dryRun.immediate();
	} catch (error) {
		if (!(error instanceof DryRun)) throw error;
	}
	return refused;
}

async function previewRoster(
	target: AccessAdminTarget,
	{ edit, changes }: NonNullable<ReturnType<typeof rosterEdit>>,
): Promise<NonNullable<TeamChoiceReview["roster"]>> {
	const included = changes.flatMap((row) => (row.decision === "included" ? [row.deviceId] : []));
	const preview = await coordinatorPreviewTeamRosterAction(target, edit);
	const checked = preview.scopes.map(({ scopeId, gains }) => ({
		scopeId,
		deviceIds: [...new Set([...included, ...gains])].sort(),
	}));
	return { edit, preview, changes, checked };
}

async function excludedEntries(
	context: TeamChoiceContext,
	team: TeamAccessTarget,
	excluded: readonly TeamDevice[],
): Promise<ExcludedOwnEntries[]> {
	const found: ExcludedOwnEntries[] = [];
	for (const identityId of new Set(excluded.map((device) => device.identityId))) {
		const deviceIds = excluded
			.filter((device) => device.identityId === identityId)
			.map(({ deviceId }) => deviceId);
		const entries = await readOwnEntries(context, { ...team, identityId, deviceIds });
		if (entries.spaces.length > 0) found.push({ identityId, deviceIds, entries });
	}
	return found;
}

/**
 * Works out what the choices would do, and which devices this device refuses. Saves nothing.
 * There is nothing to save when `roster` is null and `localReviews` and `ownEntries` are empty.
 */
export async function reviewTeamDeviceChoices(
	context: TeamChoiceContext,
	{ groupId, teamId }: TeamAccessTarget,
	choices: readonly TeamDeviceChoice[],
): Promise<TeamChoiceReview> {
	const { target, db } = context;
	const team = { groupId, teamId };
	const view = await coordinatorReadTeamRosterAction(target, team);
	const chosen = chosenDevices(view, choices);
	const changed = rosterEdit(view, chosen);
	const roster = changed && (await previewRoster(target, changed));
	const localReviews = missingReviews(db, teamId, choices);
	const excluded = chosen.filter(({ decision }) => decision === "excluded");
	return {
		team,
		roster,
		localReviews,
		refusedHere: roster ? refusalsAfterReview(db, { team, localReviews }, roster.checked) : [],
		localCheck: readLocalCheck(db),
		ownEntries: await excludedEntries(
			context,
			team,
			excluded.map(({ listed }) => listed),
		),
	};
}

export type TeamChoiceOutcome =
	| { readonly state: "saved" }
	/** The coordinator didn't answer, so the choices may or may not be saved. */
	| { readonly state: "unknown"; readonly error: Error };

async function commitRoster(
	target: AccessAdminTarget,
	{ edit, preview }: NonNullable<TeamChoiceReview["roster"]>,
	adminDevicesUpgraded: boolean,
): Promise<TeamChoiceOutcome> {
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

/**
 * Saves what the admin reviewed, without the own entries. It throws when nothing was saved:
 * this device refuses a device, a confirmation is missing, or the coordinator says so.
 */
export async function saveTeamDeviceChoices(
	{ target, db }: TeamChoiceContext,
	{ team, roster, localReviews }: TeamChoiceReview,
	{ adminDevicesUpgraded }: { readonly adminDevicesUpgraded: boolean },
): Promise<TeamChoiceOutcome> {
	if (roster?.preview.needsUpgradeConfirmation && !adminDevicesUpgraded)
		throw new TeamChoiceError("upgrade_confirmation_required");
	const undo = writeReviews(db, team.teamId, includes(localReviews));
	let outcome: TeamChoiceOutcome = { state: "saved" };
	try {
		if (roster) {
			// This device's records can have changed since the review.
			const [refused] = refusalsIn(db, roster.checked, team);
			if (refused) throw new TeamChoiceError("device_refused_here", refused.deviceId);
			outcome = await commitRoster(target, roster, adminDevicesUpgraded);
		}
	} catch (error) {
		undo();
		throw error;
	}
	// An exclusion is recorded here only once the coordinator has it.
	if (outcome.state === "saved")
		writeReviews(
			db,
			team.teamId,
			localReviews.filter(({ decision }) => decision === "excluded"),
		);
	return outcome;
}

/**
 * Takes the excluded devices out of the Spaces where they have entries of their own, as the admin
 * decided. Call it after the save. Null when there are none.
 */
export async function takeOutExcludedEntries(
	context: TeamChoiceContext,
	{ team, ownEntries }: TeamChoiceReview,
	decisions: readonly OwnEntryDecision[],
): Promise<OwnEntriesResult | null> {
	const results: OwnEntriesResult[] = [];
	for (const { identityId, deviceIds, entries } of ownEntries) {
		// The admin saw that these devices lose access. After the roster save, that shows as a loss.
		const spaces = entries.spaces.map((space) => ({
			...space,
			loses: [...new Set([...space.loses, ...space.devices.map(({ deviceId }) => deviceId)])],
		}));
		const result = await takeOutOwnEntries(context, {
			...team,
			identityId,
			deviceIds,
			reviewed: { ...entries, spaces },
			decisions: decisions.filter(({ deviceId }) => deviceIds.includes(deviceId)),
		});
		results.push(result);
	}
	if (results.length === 0) return null;
	return {
		complete: results.every(({ complete }) => complete),
		checked: results.every(({ checked }) => checked),
		kept: results.flatMap(({ kept }) => kept),
		remaining: results.flatMap(({ remaining }) => remaining),
	};
}
