import { sendWithin } from "./admin-work.js";
import { countSharingRecords } from "./adoption-refusal-export.js";
import {
	type CheckedTeam,
	coordinatorCommitSpaceAudienceAction,
	coordinatorCommitSpaceAudienceWithProjectsAction,
	coordinatorPreviewSpaceAudienceAction,
	coordinatorReadSpaceAudienceAction,
	coordinatorReadTeamRosterAction,
	type SpaceAudienceEditInput,
	type SpaceAudiencePreview,
	type SpaceAudienceView,
	type SpaceSaveEmailInvitations,
} from "./coordinator-access-edit-client.js";
import type { MissingReview } from "./coordinator-audience-derivation.js";
import type { FiledProject } from "./coordinator-filed-projects.js";
import {
	type AccessAdminTarget,
	CoordinatorAccessEditError,
} from "./coordinator-signed-admin-request.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import type { Database } from "./db.js";
import { type RefusedHere, refusedHere } from "./restored-access-local-check.js";
import {
	addedPeople,
	hasSameEntries,
	namedWithoutEntry,
	ownEntryDevices,
	type PlannedEntries,
	planEntries,
	type SpaceAccessChange,
	SpaceAccessChangeError,
} from "./space-access-entries.js";
import { addsLostDevice, previewWithReturns } from "./space-access-returns.js";
import { refreshTeamRosters } from "./team-roster-copy.js";

/*
 * The one way for an admin device to change which devices, people and Teams have a Space of an
 * adopted group. The coordinator can't see what this device refuses, so this device applies its
 * own rule before it saves. No option skips that.
 */

export interface SpaceAccessContext {
	readonly target: AccessAdminTarget;
	/** This device's database, which holds what it refuses. */
	readonly db: Database;
}

/** Who can get the Space through a Team, now and later. */
export interface SharedTeam {
	readonly teamId: string;
	readonly deviceMode: TeamRosterContents["deviceMode"];
	/** The people on its roster who weren't removed. */
	readonly identityIds: readonly string[];
	/** Removed people who are still on the roster. */
	readonly removedIdentityIds: readonly string[];
	readonly deviceChoices: TeamRosterContents["deviceChoices"];
}

export interface SpaceAccessReview {
	readonly edit: SpaceAudienceEditInput;
	readonly preview: SpaceAudiencePreview;
	/**
	 * The Project records filed in the Space, which the save checks. Null from a coordinator that
	 * doesn't list them: the save then checks no Projects.
	 */
	readonly projects: readonly FiledProject[] | null;
	/** Devices whose own entry a new Team or person replaces. */
	readonly replacedDeviceIds: readonly string[];
	/** Covered as well, but the change says that they keep their own entry. */
	readonly keptCoveredDeviceIds: readonly string[];
	/**
	 * Devices that keep an entry of their own next to a new Team or person. Removing somebody from
	 * the Team doesn't end that access. Empty when the change adds neither.
	 */
	readonly keptOwnEntries: readonly {
		readonly deviceId: string;
		/** Without one, no Team or person can cover the device. */
		readonly hasOwnershipRecord: boolean;
	}[];
	/** The Teams that the Space starts or stops naming. */
	readonly changedTeamIds: readonly string[];
	/** The Teams that the change adds. */
	readonly addedTeams: readonly SharedTeam[];
	/**
	 * Devices that would lose access only because nobody has reviewed them in this Team, and that
	 * the change doesn't take out by name. Nothing is saved while this names a device.
	 */
	readonly needsReview: readonly MissingReview[];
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

export type SpaceSaveOutcome = {
	readonly scopeId: string;
} /** `withoutAnswer`: the Space is as reviewed, but another admin can have saved that. */ /** `invitations`: what the coordinator answered that the save cancelled. */ & (
	| {
			readonly state: "saved";
			readonly withoutAnswer?: true;
			readonly invitations?: SpaceSaveEmailInvitations;
	  }
	| { readonly state: "not_saved"; readonly error: Error }
	/** The coordinator didn't answer and couldn't be asked again, or it answered something else. */
	| { readonly state: "unknown"; readonly error: Error }
	/** An earlier Space wasn't saved. */
	| { readonly state: "not_started" }
);

interface Coverage {
	readonly deviceIds: ReadonlySet<string>;
	/** The added Teams as they were then. */
	readonly teams: readonly SharedTeam[];
}

/**
 * The devices that the added Teams and people admit, as the coordinator works it out for a Space
 * with only them in it. The preview of the real change shows any difference.
 */
async function coveredDevices(
	target: AccessAdminTarget,
	{ groupId, scopeId, revision }: SpaceAudienceView,
	change: SpaceAccessChange,
): Promise<Coverage> {
	const entries = addedPeople(change);
	if (entries.length === 0) return { deviceIds: new Set(), teams: [] };
	const only = await coordinatorPreviewSpaceAudienceAction(target, {
		groupId,
		scopeId,
		revision,
		entries,
	});
	return {
		deviceIds: new Set([...only.gains, ...only.unchanged, ...only.staysRemoved]),
		teams: previewedTeams(only.teams ?? [], change.addTeamIds ?? []),
	};
}

/** In a fixed order, so that two of them can be compared as text. */
function sharedTeam(
	teamId: string,
	{ deviceMode, memberIdentityIds, deviceChoices }: TeamRosterContents,
	removedIdentityIds: readonly string[],
): SharedTeam {
	const removed = new Set(removedIdentityIds);
	const people = [...memberIdentityIds].sort();
	return {
		teamId,
		deviceMode,
		identityIds: people.filter((id) => !removed.has(id)),
		removedIdentityIds: people.filter((id) => removed.has(id)),
		deviceChoices: deviceChoices
			.map(({ deviceId, ownershipBindingId, keyFingerprint, decision }) => ({
				deviceId,
				ownershipBindingId,
				keyFingerprint,
				decision,
			}))
			.sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1)),
	};
}

async function readAddedTeams(
	target: AccessAdminTarget,
	groupId: string,
	teamIds: readonly string[],
): Promise<SharedTeam[]> {
	const teams: SharedTeam[] = [];
	for (const teamId of new Set(teamIds)) {
		const roster = await coordinatorReadTeamRosterAction(target, { groupId, teamId });
		if (roster.contents) teams.push(sharedTeam(teamId, roster.contents, roster.removedIdentityIds));
	}
	return teams;
}

/** From the preview itself, so that the admin sees the people whom its digest covers. */
const previewedTeams = (teams: readonly CheckedTeam[], teamIds: readonly string[]): SharedTeam[] =>
	[...new Set(teamIds)].flatMap((teamId) => {
		const roster = teams.find((team) => team.teamId === teamId)?.roster;
		return roster ? [sharedTeam(teamId, roster, roster.removedIdentityIds)] : [];
	});

function keptOwnEntries(
	{ devices }: SpaceAudienceView,
	edit: SpaceAudienceEditInput,
): SpaceAccessReview["keptOwnEntries"] {
	const records = new Map(devices.map((row) => [row.deviceId, row.ownershipBindingId]));
	return ownEntryDevices(edit).map((deviceId) => ({
		deviceId,
		hasOwnershipRecord: (records.get(deviceId) ?? null) !== null,
	}));
}

const missingReviews = (
	{ lostAccess }: SpaceAudiencePreview,
	{ removeDeviceIds }: SpaceAccessChange,
): MissingReview[] =>
	lostAccess
		.filter(({ reason, deviceId }) => {
			const isNamed = removeDeviceIds.includes(deviceId);
			return reason === "device_not_reviewed" && !isNamed;
		})
		.map(({ deviceId, entryId }) => ({ deviceId, teamId: entryId }));

/** A Team that the Space doesn't list yet, and that the coordinator wouldn't check in the save. */
function uncheckedTeam(
	{ entries }: SpaceAudienceView,
	{ teams }: SpaceAudiencePreview,
	{ addTeamIds = [] }: SpaceAccessChange,
): string | undefined {
	const known = new Set(teams?.map(({ teamId }) => teamId));
	for (const entry of entries) if (entry.kind === "team") known.add(entry.teamId);
	return addTeamIds.find((teamId) => !known.has(teamId));
}

interface ReviewOptions {
	/**
	 * Adds devices back that had lost the Space: those that the change names, and those that an added
	 * Team or person covers. It needs a coordinator that knows returns. Without it, they stay out.
	 */
	readonly addsBack?: boolean;
}

const previewPlan = async (target: AccessAdminTarget, planned: PlannedEntries) => ({
	planned,
	preview: await coordinatorPreviewSpaceAudienceAction(target, planned.edit),
});

async function planAndPreview(
	target: AccessAdminTarget,
	view: SpaceAudienceView,
	change: SpaceAccessChange,
	addsBack: boolean,
) {
	if (!addsBack && change.keepOwnEntries)
		return previewPlan(target, planEntries(view, change, new Set()));
	const { deviceIds, teams } = await coveredDevices(target, view, change);
	const result = addsBack
		? await previewWithReturns(target, view, change, deviceIds)
		: await previewPlan(target, planEntries(view, change, deviceIds));
	// The plan depends on whom the Teams covered. With another roster, it would be another plan.
	const now = previewedTeams(result.preview.teams ?? [], change.addTeamIds ?? []);
	const changed = differentTeam(teams, now) ?? differentTeam(now, teams);
	if (changed) throw new SpaceAccessChangeError("team_changed", change.scopeId, changed.teamId);
	return result;
}

/** The error for a change that would save nothing new. */
function nothingToChange(
	{ scopeId, addDeviceIds }: SpaceAccessChange,
	preview: SpaceAudiencePreview,
	{ addsBack }: ReviewOptions,
): SpaceAccessChangeError {
	const keptOut = addDeviceIds.find((deviceId) => !preview.unchanged.includes(deviceId));
	if (addsBack && keptOut) return new SpaceAccessChangeError("device_kept_out", scopeId, keptOut);
	return new SpaceAccessChangeError("nothing_to_change", scopeId);
}

async function reviewSpace(
	{ target, db }: SpaceAccessContext,
	change: SpaceAccessChange,
	options: ReviewOptions,
): Promise<SpaceAccessReview> {
	const { addsBack = false } = options;
	const view = await coordinatorReadSpaceAudienceAction(target, change);
	const addsPeople = addedPeople(change).length > 0;
	// Finds what is wrong with the change before the coordinator is asked about it.
	const uncovered = planEntries(view, change, new Set());
	const asksNothing = uncovered.isUnchanged && !addsPeople && change.removeDeviceIds.length === 0;
	if (asksNothing && !(addsBack && addsLostDevice(view, change)))
		throw new SpaceAccessChangeError("nothing_to_change", change.scopeId);
	const { planned, preview } = await planAndPreview(target, view, change, addsBack);
	const { edit, isUnchanged, newDeviceIds, replacedDeviceIds, keptCoveredDeviceIds } = planned;
	const unchecked = uncheckedTeam(view, preview, change);
	if (unchecked)
		throw new SpaceAccessChangeError("coordinator_outdated", change.scopeId, unchecked);
	const kept = namedWithoutEntry(view, change).find((id) => !preview.loses.includes(id));
	if (kept) throw new SpaceAccessChangeError("device_without_entry", change.scopeId, kept);
	if (isUnchanged && preview.gains.length === 0 && preview.loses.length === 0)
		throw nothingToChange(change, preview, options);
	const teamIds = change.addTeamIds ?? [];
	const checkedDeviceIds = [...new Set([...newDeviceIds, ...preview.gains])].sort();
	return {
		edit,
		preview,
		projects: preview.projects,
		replacedDeviceIds,
		keptCoveredDeviceIds,
		keptOwnEntries: addsPeople ? keptOwnEntries(view, edit) : [],
		changedTeamIds: [...teamIds, ...(change.removeTeamIds ?? [])],
		addedTeams: preview.teams
			? previewedTeams(preview.teams, teamIds)
			: await readAddedTeams(target, change.groupId, teamIds),
		needsReview: missingReviews(preview, change),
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
	options: ReviewOptions = {},
): Promise<AccessReview> {
	const spaces: SpaceAccessReview[] = [];
	for (const change of changes) spaces.push(await reviewSpace(context, change, options));
	return { localCheck: readLocalCheck(context.db), spaces };
}

/** This device's records can have changed since the review, so the rule runs again. */
function requireAdmitted(db: Database, { edit, checkedDeviceIds }: SpaceAccessReview): void {
	const [refused] = refusedHere(db, edit, checkedDeviceIds);
	if (refused)
		throw new SpaceAccessChangeError("device_refused_here", edit.scopeId, refused.deviceId);
}

/** One of these Teams that isn't the same now. */
function differentTeam(teams: readonly SharedTeam[], now: readonly SharedTeam[]) {
	const same = new Set(now.map((team) => JSON.stringify(team)));
	return teams.find((team) => !same.has(JSON.stringify(team)));
}

/** An added Team that isn't as the admin reviewed it any more. */
async function changedTeam(
	target: AccessAdminTarget,
	{ edit, addedTeams }: SpaceAccessReview,
): Promise<SharedTeam | undefined> {
	const teamIds = addedTeams.map(({ teamId }) => teamId);
	return differentTeam(addedTeams, await readAddedTeams(target, edit.groupId, teamIds));
}

/**
 * Another admin can have changed an added Team since the review. The coordinator refuses the save
 * then too, because its digest covers the rosters. This check can say which Team changed.
 */
async function requireSameTeams(
	target: AccessAdminTarget,
	review: SpaceAccessReview,
): Promise<void> {
	const { edit } = review;
	const changed = await changedTeam(target, review);
	if (changed) throw new SpaceAccessChangeError("team_changed", edit.scopeId, changed.teamId);
}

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
	// Only a preview lists them. One for the entries that are stored now changes nothing. The
	// devices that came back are members now, so it can't name them again.
	const { returningDeviceIds: _returned, ...stored } = edit;
	const now = await coordinatorPreviewSpaceAudienceAction(target, { ...stored, revision });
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
		if (!hasSameEntries(view.entries, edit.entries)) return { scopeId, state: "not_saved", error };
		if (!hasReviewedAccess(view, preview)) return { scopeId, state: "unknown", error };
		if (!(await hasReviewedProjects(target, review, view)))
			return { scopeId, state: "unknown", error };
		// Another admin can have added the same Team with other people on it.
		if (await changedTeam(target, review)) return { scopeId, state: "unknown", error };
		return { scopeId, state: "saved", withoutAnswer: true };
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

interface SaveOptions {
	readonly answerRequired?: boolean;
	/** Runs before each time that a save is sent, and throws to stop it. */
	readonly checkAgain?: () => Promise<void>;
}

async function saveSpace(
	{ target, db }: SpaceAccessContext,
	review: SpaceAccessReview,
	{
		confirmation,
		answerRequired,
		checkAgain,
	}: SaveOptions & { readonly confirmation: { readonly adminDevicesUpgraded: boolean } },
): Promise<SpaceSaveOutcome> {
	const { scopeId } = review.edit;
	try {
		const { invitations } = await sendWithin(target.work, async () => {
			await checkAgain?.();
			await requireSameTeams(target, review);
			requireAdmitted(db, review);
			return commitReviewed(target, review, confirmation);
		});
		// Left out when the save cancelled nothing and had nothing left unchecked.
		const said = invitations && (!invitations.checked || invitations.cancelled > 0);
		return { scopeId, state: "saved", ...(said && { invitations }) };
	} catch (cause) {
		const error = cause instanceof Error ? cause : new Error("save_failed");
		if (error instanceof CoordinatorAccessEditError && error.mayHaveApplied) {
			// Reading the Space can't explain an answer about other returning devices than the named ones.
			const adds = (review.edit.returningDeviceIds ?? []).length > 0;
			if (answerRequired || (adds && error.code === "coordinator_response_invalid"))
				return { scopeId, state: "unknown", error };
			return outcomeWithoutAnswer(target, review, error);
		}
		return { scopeId, state: "not_saved", error };
	}
}

/**
 * Saves what the admin reviewed, one Space after another, and stops at the first one that isn't
 * saved. It throws before it saves anything when, in any of the Spaces, this device refuses a
 * device, a device needs a review, or a confirmation is missing. With `answerRequired`, a save that got no answer
 * stays `unknown`: reading the Space can't tell this save from another admin's identical one.
 */
export async function saveSpaceAccess(
	context: SpaceAccessContext,
	{ spaces }: AccessReview,
	confirmation: { readonly adminDevicesUpgraded: boolean },
	options: SaveOptions = {},
): Promise<readonly SpaceSaveOutcome[]> {
	for (const review of spaces) {
		requireAdmitted(context.db, review);
		const [unreviewed] = review.needsReview;
		if (unreviewed)
			throw new SpaceAccessChangeError(
				"device_needs_review",
				review.edit.scopeId,
				unreviewed.deviceId,
			);
		if (review.preview.needsUpgradeConfirmation && !confirmation.adminDevicesUpgraded)
			throw new SpaceAccessChangeError("upgrade_confirmation_required", review.edit.scopeId);
	}
	const outcomes: SpaceSaveOutcome[] = [];
	for (const review of spaces) {
		const { scopeId } = review.edit;
		const isStopped = outcomes.some(({ state }) => state !== "saved");
		const outcome: SpaceSaveOutcome = isStopped
			? { scopeId, state: "not_started" }
			: await saveSpace(context, review, { ...options, confirmation });
		if (outcome.state === "saved")
			await refreshTeamRosters(context, review.edit.groupId, review.changedTeamIds);
		outcomes.push(outcome);
	}
	return outcomes;
}
