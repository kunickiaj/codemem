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
	decisionsMatch,
	type OwnEntries,
	type OwnEntriesResult,
	type OwnEntryDecision,
	readPersonAccess,
	takeOutOwnEntries,
} from "./own-space-entries.js";
import { scopeDeviceRefusals } from "./scope-device-admission.js";
import { hasRefusal } from "./scope-refusal.js";
import {
	type AccessReview,
	type RefusedHere,
	readLocalCheck,
	refusedHere,
} from "./space-access-edit.js";
import {
	commitTeamDeviceDecision,
	listTeamReviewDevices,
	type TeamReviewDevice,
} from "./team-device-review.js";

/*
 * Which of a Team's devices are included, in an adopted group. Two records say so. The
 * coordinator's roster decides who gets access: a save writes the whole roster at the reviewed
 * revision, with the people, the device mode and every other choice as read. This device's review
 * of the Team decides whom this device refuses. It is written only once the coordinator has the
 * choice, because an include there alone already lets this device share with the device. What this
 * device would refuse afterwards is worked out in a transaction that is rolled back. A device also
 * keeps the access of its own entries, which an exclude can take out.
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
	/** What this device recorded when the admin reviewed. */
	readonly before: TeamReviewDevice["decision"];
}

export interface LocalSharingChange {
	readonly deviceId: string;
	readonly scopeId: string;
	readonly now: "shared" | "refused";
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
			readonly ownershipBindingId: string;
		})[];
		/** For each Space: the newly included devices and all who gain access. */
		readonly checked: readonly {
			readonly scopeId: string;
			readonly deviceIds: readonly string[];
		}[];
	} | null;
	readonly localReviews: readonly LocalTeamReview[];
	/** Where this device starts or stops sharing with a chosen device because of its own record. */
	readonly localChanges: readonly LocalSharingChange[];
	/**
	 * Devices being left out whose own entries couldn't be previewed against the saved roster.
	 * The save leaves the entries. Reviewing the same choice after it finds them.
	 */
	readonly ownEntriesUnread: readonly string[];
	/** Devices that would lose access only because the Team hasn't reviewed them. Nothing is saved. */
	readonly missingReviews: readonly { readonly scopeId: string; readonly deviceId: string }[];
	/** Nothing is saved while this names a device. */
	readonly refusedHere: readonly (RefusedHere & { readonly scopeId: string })[];
	readonly localCheck: AccessReview["localCheck"];
	/** The entries that devices being left out have of their own, which keep their access. */
	readonly ownEntries: readonly ExcludedOwnEntries[];
}

export type TeamChoiceProblem =
	| "team_without_roster"
	| "device_changed"
	| "missing_review"
	| "decisions_mismatch"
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
 * are now, and an inclusion only for the key and owner it was made for. An inclusion for another
 * key or owner stops the coordinator from saving the Team's Spaces until it is reviewed again.
 */
function stateOf(device: Owned, contents: TeamRosterContents): TeamDevice["state"] {
	const choice = contents.deviceChoices.find((row) => row.deviceId === device.deviceId);
	if (choice?.decision === "excluded") return "excluded";
	if (choice) {
		const isAboutNow =
			choice.ownershipBindingId === device.ownershipBindingId &&
			choice.keyFingerprint === device.keyFingerprint;
		return isAboutNow ? "included" : "not_reviewed";
	}
	return contents.deviceMode === "person_all_devices" ? "included" : "not_reviewed";
}

function teamDevices(view: TeamRosterAccessView): TeamDevices {
	const contents = requireRoster(view);
	// The roster keeps a removed person's ID and says separately that they were removed.
	const members = new Set(contents.memberIdentityIds);
	for (const removed of view.removedIdentityIds) members.delete(removed);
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
		changes: changing.map(({ device, decision }) => ({
			deviceId: device.deviceId,
			identityId: device.identityId,
			keyFingerprint: device.keyFingerprint,
			ownershipBindingId: device.ownershipBindingId,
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
		const { assignmentVersion, decision: before } = device;
		return [{ deviceId, decision, assignmentVersion, before }];
	});
}

/** Writes the reviews together and returns the devices whose review wasn't accepted. */
function writeReviews(db: Database, teamId: string, reviews: readonly LocalTeamReview[]) {
	const write = db.transaction(() =>
		reviews.flatMap((review) => {
			const result = commitTeamDeviceDecision(db, { teamId, ...review });
			return result.state === "rejected" ? [review.deviceId] : [];
		}),
	);
	return write.immediate();
}

const refusalsIn = (
	db: Database,
	checked: NonNullable<TeamChoiceReview["roster"]>["checked"],
	{ groupId }: TeamAccessTarget,
) =>
	checked.flatMap(({ scopeId, deviceIds }) =>
		refusedHere(db, { groupId, scopeId }, deviceIds).map((refused) => ({ ...refused, scopeId })),
	);

class DryRun extends Error {}

/** Reads what would hold once the reviews are written, and writes nothing. */
function asReviewed<T>(
	db: Database,
	teamId: string,
	reviews: readonly LocalTeamReview[],
	read: () => T,
): T {
	let found: { value: T } | null = null;
	const dryRun = db.transaction(() => {
		writeReviews(db, teamId, reviews);
		found = { value: read() };
		throw new DryRun();
	});
	try {
		dryRun.immediate();
	} catch (error) {
		if (!(error instanceof DryRun)) throw error;
	}
	if (!found) throw new Error("team_choice_dry_run_failed");
	return (found as { value: T }).value;
}

const SPACES_OF_SQL = `SELECT scope_id FROM scope_memberships
	WHERE device_id = ? AND status = 'active' ORDER BY scope_id`;

/** The reviewed devices' Spaces on this device where its own answer would change. */
function localSharingChanges(
	db: Database,
	teamId: string,
	reviews: readonly LocalTeamReview[],
): LocalSharingChange[] {
	const spaces = reviews.flatMap(({ deviceId }) =>
		(db.prepare(SPACES_OF_SQL).pluck().all(deviceId) as string[]).map((scopeId) => ({
			deviceId,
			scopeId,
		})),
	);
	const refused = () => spaces.map((space) => hasRefusal(scopeDeviceRefusals(db, space)));
	const before = refused();
	const after = asReviewed(db, teamId, reviews, refused);
	return spaces.flatMap((space, index) => {
		if (before[index] === after[index]) return [];
		return [{ ...space, now: after[index] ? ("refused" as const) : ("shared" as const) }];
	});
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
		const { entries } = await readPersonAccess(context, { ...team, identityId, deviceIds });
		if (entries.spaces.length > 0) found.push({ identityId, deviceIds, entries });
	}
	return found;
}

/** Whether the Team includes the device for another key or owner than it has now. */
const hasOutdatedInclusion = (contents: TeamRosterContents, device: Owned) =>
	contents.deviceChoices.some(
		(choice) =>
			choice.deviceId === device.deviceId &&
			choice.decision === "included" &&
			(choice.ownershipBindingId !== device.ownershipBindingId ||
				choice.keyFingerprint !== device.keyFingerprint),
	);

/**
 * The own entries of the excluded devices. A Team with an outdated inclusion can't be previewed
 * until the exclusion that replaces it is saved, and the entries are then read the next time.
 * `replaced` names the devices whose outdated inclusion this save replaces: only that unblocks.
 */
async function ownEntriesOf(
	context: TeamChoiceContext,
	team: TeamAccessTarget,
	excluded: readonly TeamDevice[],
	replaced: ReadonlySet<string>,
): Promise<Pick<TeamChoiceReview, "ownEntries" | "ownEntriesUnread">> {
	try {
		return {
			ownEntries: await excludedEntries(context, team, excluded),
			ownEntriesUnread: [],
		};
	} catch (error) {
		const isUnpreviewable =
			error instanceof CoordinatorAccessEditError &&
			error.problem === "team_choice_changed" &&
			replaced.has(error.subjectId ?? "");
		if (!isUnpreviewable) throw error;
		return { ownEntries: [], ownEntriesUnread: excluded.map(({ deviceId }) => deviceId) };
	}
}

/** Losses that an include would avoid. An edit that only a missing review causes isn't saved. */
const lossesForMissingReview = (roster: TeamChoiceReview["roster"]) =>
	(roster?.preview.scopes ?? []).flatMap(({ scopeId, lostAccess }) =>
		lostAccess
			.filter(({ reason }) => reason === "device_not_reviewed")
			.map(({ deviceId }) => ({ scopeId, deviceId })),
	);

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
		localChanges: localSharingChanges(db, teamId, localReviews),
		refusedHere: roster
			? asReviewed(db, teamId, localReviews, () => refusalsIn(db, roster.checked, team))
			: [],
		localCheck: readLocalCheck(db),
		missingReviews: lossesForMissingReview(roster),
		...(await ownEntriesOf(
			context,
			team,
			excluded.map(({ listed }) => listed),
			new Set(
				excluded
					.filter(({ device }) => hasOutdatedInclusion(requireRoster(view), device))
					.map(({ device }) => device.deviceId),
			),
		)),
	};
}

export type TeamChoiceOutcome =
	/** `unrecorded`: the coordinator has these devices' choices and this device couldn't record them. */
	| { readonly state: "saved"; readonly unrecorded: readonly string[] }
	/** The coordinator didn't answer, so the choices may or may not be saved. */
	| { readonly state: "unknown"; readonly error: Error };

async function commitRoster(
	target: AccessAdminTarget,
	{ edit, preview }: NonNullable<TeamChoiceReview["roster"]>,
	adminDevicesUpgraded: boolean,
): Promise<{ state: "saved" } | { state: "unknown"; error: Error }> {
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

/** The reviews that the coordinator's roster still agrees with. */
async function confirmedReviews(
	target: AccessAdminTarget,
	team: TeamAccessTarget,
	reviews: readonly LocalTeamReview[],
): Promise<LocalTeamReview[]> {
	const { devices } = teamDevices(await coordinatorReadTeamRosterAction(target, team));
	return reviews.filter(
		({ deviceId, decision }) =>
			devices.find((device) => device.deviceId === deviceId)?.state === decision,
	);
}

class Unreviewed extends Error {}

/** The changes that the preview showed, and those of the Spaces that the roster change names. */
function shownChanges({ localChanges, roster }: TeamChoiceReview): ReadonlySet<string> {
	const scopes = roster?.preview.scopes ?? [];
	return new Set(
		[
			...localChanges,
			...scopes.flatMap(({ scopeId, gains, loses }) => [
				...gains.map((deviceId) => ({ deviceId, scopeId, now: "shared" })),
				...loses.map((deviceId) => ({ deviceId, scopeId, now: "refused" })),
			]),
		].map(({ deviceId, scopeId, now }) => JSON.stringify([deviceId, scopeId, now])),
	);
}

/**
 * Writes the reviews in one transaction, unless this device's record has changed since the admin
 * reviewed, or sharing would now change somewhere that the preview didn't show.
 */
function writeShownReviews(
	db: Database,
	review: TeamChoiceReview,
	reviews: readonly LocalTeamReview[],
): string[] {
	const { teamId } = review.team;
	const write = db.transaction(() => {
		const listing = listTeamReviewDevices(db, teamId);
		const recorded = listing.state === "listed" ? listing.devices : [];
		const isUnchanged = ({ deviceId, before }: LocalTeamReview) =>
			recorded.find((device) => device.deviceId === deviceId)?.decision === before;
		if (!reviews.every(isUnchanged)) throw new Unreviewed();
		const shown = shownChanges(review);
		const changes = localSharingChanges(db, teamId, reviews);
		const isShown = ({ deviceId, scopeId, now }: LocalSharingChange) =>
			shown.has(JSON.stringify([deviceId, scopeId, now]));
		if (!changes.every(isShown)) throw new Unreviewed();
		return writeReviews(db, teamId, reviews);
	});
	return write.immediate();
}

/**
 * Records the saved choices here and returns the devices whose choice it couldn't record. It
 * reads the roster first, because another save can have replaced a choice meanwhile.
 */
async function record(context: TeamChoiceContext, review: TeamChoiceReview): Promise<string[]> {
	const { team, localReviews } = review;
	if (localReviews.length === 0) return [];
	const all = localReviews.map(({ deviceId }) => deviceId);
	try {
		const confirmed = await confirmedReviews(context.target, team, localReviews);
		const replaced = all.filter((id) => !confirmed.some(({ deviceId }) => deviceId === id));
		return [...replaced, ...writeShownReviews(context.db, review, confirmed)];
	} catch {
		// The coordinator already has the choice, so this is reported and not thrown.
		return all;
	}
}

/**
 * Saves what the admin reviewed, without the own entries. It throws when nothing was saved:
 * this device refuses a device, a confirmation is missing, or the coordinator says so.
 */
export async function saveTeamDeviceChoices(
	context: TeamChoiceContext,
	review: TeamChoiceReview,
	{ adminDevicesUpgraded }: { readonly adminDevicesUpgraded: boolean },
): Promise<TeamChoiceOutcome> {
	const { target, db } = context;
	const { team, roster, localReviews } = review;
	if (roster?.preview.needsUpgradeConfirmation && !adminDevicesUpgraded)
		throw new TeamChoiceError("upgrade_confirmation_required");
	const [missing] = review.missingReviews;
	if (missing) throw new TeamChoiceError("missing_review", missing.deviceId);
	if (roster) {
		// This device's records can have changed since the review.
		const [refused] = asReviewed(db, team.teamId, localReviews, () =>
			refusalsIn(db, roster.checked, team),
		);
		if (refused) throw new TeamChoiceError("device_refused_here", refused.deviceId);
		const outcome = await commitRoster(target, roster, adminDevicesUpgraded);
		if (outcome.state === "unknown") return outcome;
	} else {
		// With no roster change, the record rests on what the coordinator says now.
		const confirmed = await confirmedReviews(target, team, localReviews);
		const changed = localReviews.find((each) => !confirmed.includes(each));
		if (changed) throw new TeamChoiceError("device_changed", changed.deviceId);
	}
	return { state: "saved", unrecorded: await record(context, review) };
}

/**
 * What can be given back now and can't be after the Space's access is edited: what already could,
 * and what the roster change takes reversibly.
 */
export function endsForGood(
	space: OwnEntries["spaces"][number],
	roster: TeamChoiceReview["roster"],
): string[] {
	const change = roster?.preview.scopes.find(({ scopeId }) => scopeId === space.scopeId);
	const reversible = change?.lostAccess.filter(({ permanent }) => !permanent) ?? [];
	const removed = new Set(space.devices.map(({ deviceId }) => deviceId));
	return [...new Set([...space.becomesPermanent, ...reversible.map(({ deviceId }) => deviceId)])]
		.filter((deviceId) => !removed.has(deviceId))
		.sort();
}

/**
 * Takes the excluded devices out of the Spaces where they have entries of their own, as the admin
 * decided. Call it after the save. Null when there are none.
 */
export async function takeOutExcludedEntries(
	context: TeamChoiceContext,
	{ team, roster, ownEntries }: TeamChoiceReview,
	decisions: readonly OwnEntryDecision[],
): Promise<OwnEntriesResult | null> {
	const all = ownEntries.flatMap(({ entries }) => entries.spaces);
	if (!decisionsMatch({ spaces: all }, decisions)) throw new TeamChoiceError("decisions_mismatch");
	const results: OwnEntriesResult[] = [];
	for (const { identityId, deviceIds, entries } of ownEntries) {
		// The admin saw that these devices lose access. After the roster save, that shows as a loss.
		const spaces = entries.spaces.map((space) => ({
			...space,
			loses: [...new Set([...space.loses, ...space.devices.map(({ deviceId }) => deviceId)])],
			// The admin also approved it for the devices that are taken out.
			becomesPermanent: [
				...endsForGood(space, roster),
				...space.devices.map(({ deviceId }) => deviceId),
			],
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
