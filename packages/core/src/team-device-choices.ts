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
	readSpaceMemberships,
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
import { lacksTeamMember, recordTeamMember } from "./team-member-record.js";
import { isTeamMemberRemoved } from "./team-member-removal-lookup.js";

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
	/** The person that the save adds to the Team, and records here. */
	readonly addedIdentityId: string | null;
	/** Whether this device's own Team still has to get the person. */
	readonly recordsMember: boolean;
	/** The added person's enrolled devices, from the same read as the rest of the review. */
	readonly addedDevices: readonly (RosterDevice & { readonly isLeftOut: boolean })[];
	/** The added person's devices that a reviewed Team gives nothing until they are included. */
	readonly waitingDeviceIds: readonly string[];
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
	| "person_removed"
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

function teamDevices(view: TeamRosterAccessView, added: string | null = null): TeamDevices {
	const contents = requireRoster(view);
	// The roster keeps a removed person's ID and says separately that they were removed.
	const members = new Set(contents.memberIdentityIds);
	for (const removed of view.removedIdentityIds) members.delete(removed);
	if (added) members.add(added);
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
	added: string | null,
): { listed: TeamDevice; device: Owned; decision: TeamDeviceDecision }[] {
	const { devices } = teamDevices(view, added);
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
	added: string | null,
): {
	edit: TeamRosterEditInput;
	changes: NonNullable<TeamChoiceReview["roster"]>["changes"];
} | null {
	const contents = requireRoster(view);
	const changing = chosen.filter(({ listed, decision }) => listed.state !== decision);
	const isJoining = added !== null && !contents.memberIdentityIds.includes(added);
	if (changing.length === 0 && !isJoining) return null;
	const memberIdentityIds = isJoining
		? [...contents.memberIdentityIds, added]
		: contents.memberIdentityIds;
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
			contents: { ...contents, memberIdentityIds, deviceChoices: [...kept, ...changed] },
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

/** What a save records on this device. */
interface LocalWrite {
	readonly member: string | null;
	readonly reviews: readonly LocalTeamReview[];
}

/** Writes them together and returns the devices whose review wasn't accepted. */
function writeLocal(db: Database, teamId: string, { member, reviews }: LocalWrite) {
	const write = db.transaction(() => {
		const unknown = member && !recordTeamMember(db, teamId, member) ? [member] : [];
		return [
			...unknown,
			...reviews.flatMap((review) => {
				const result = commitTeamDeviceDecision(db, { teamId, ...review });
				return result.state === "rejected" ? [review.deviceId] : [];
			}),
		];
	});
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

/** Reads what would hold once the records are written, and writes nothing. */
function asReviewed<T>(db: Database, teamId: string, local: LocalWrite, read: () => T): T {
	let found: { value: T } | null = null;
	const dryRun = db.transaction(() => {
		writeLocal(db, teamId, local);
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

type Membership = Awaited<ReturnType<typeof readSpaceMemberships>>[number];

/**
 * The reviewed devices' Spaces where this device's own answer would change. `memberships` adds
 * what the coordinator has and this device's cache may not have yet.
 */
function localSharingChanges(
	db: Database,
	teamId: string,
	local: LocalWrite,
	memberships: readonly Membership[],
): LocalSharingChange[] {
	const ofMember = db
		.prepare("SELECT device_id FROM identity_devices WHERE identity_id = ?")
		.pluck()
		.all(local.member) as string[];
	const deviceIds = new Set([...local.reviews.map(({ deviceId }) => deviceId), ...ofMember]);
	const spaces = [...deviceIds].flatMap((deviceId) => {
		const cached = db.prepare(SPACES_OF_SQL).pluck().all(deviceId) as string[];
		const current = memberships.filter((each) => each.deviceId === deviceId);
		const scopeIds = new Set([...cached, ...current.map(({ scopeId }) => scopeId)]);
		return [...scopeIds].sort().map((scopeId) => ({ deviceId, scopeId }));
	});
	const refused = () => spaces.map((space) => hasRefusal(scopeDeviceRefusals(db, space)));
	const before = refused();
	const after = asReviewed(db, teamId, local, refused);
	return spaces.flatMap((space, index) => {
		if (before[index] === after[index]) return [];
		return [{ ...space, now: after[index] ? ("refused" as const) : ("shared" as const) }];
	});
}

/** The coordinator's memberships as they are now, when there is something to record here. */
const membershipsFor = async (
	context: TeamChoiceContext,
	groupId: string,
	{ member, reviews }: LocalWrite,
) => (member || reviews.length > 0 ? readSpaceMemberships(context, groupId) : []);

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

/** The records that this device doesn't have yet, for a new member also. */
function missingLocal(
	db: Database,
	teamId: string,
	member: string | null,
	choices: readonly TeamDeviceChoice[],
): LocalWrite {
	const joining = member !== null && lacksTeamMember(db, teamId, member) ? member : null;
	const reviews = asReviewed(db, teamId, { member: joining, reviews: [] }, () =>
		missingReviews(db, teamId, choices),
	);
	return { member: joining, reviews };
}

/** The person's enrolled devices, with or without an ownership record. */
function devicesOfAdded(
	view: TeamRosterAccessView,
	added: string | null,
): TeamChoiceReview["addedDevices"] {
	if (added === null) return [];
	const leftOut = new Set(
		requireRoster(view)
			.deviceChoices.filter(({ decision }) => decision === "excluded")
			.map(({ deviceId }) => deviceId),
	);
	return view.devices
		.filter((device) => device.identityId === added)
		.sort((a, b) => a.deviceId.localeCompare(b.deviceId))
		.map((device) => ({ ...device, isLeftOut: leftOut.has(device.deviceId) }));
}

/** What the person's devices wait for, in a Team that takes reviewed devices only. */
function waitingDevices(
	view: TeamRosterAccessView,
	added: string | null,
	choices: readonly TeamDeviceChoice[],
): string[] {
	if (added === null) return [];
	const chosen = new Set(choices.map(({ deviceId }) => deviceId));
	return teamDevices(view, added)
		.devices.filter(
			(device) =>
				device.identityId === added &&
				device.state === "not_reviewed" &&
				!chosen.has(device.deviceId),
		)
		.map(({ deviceId }) => deviceId);
}

export interface TeamChoiceOptions {
	/** A person to add to the Team in the same save. */
	readonly addIdentityId?: string;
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

/**
 * Losses that an include would avoid, which aren't saved: the coordinator's for a missing review,
 * and this device's own for a device that the admin isn't leaving out.
 */
function lossesForMissingReview(
	roster: TeamChoiceReview["roster"],
	localChanges: readonly LocalSharingChange[],
	choices: readonly TeamDeviceChoice[],
): TeamChoiceReview["missingReviews"] {
	const excluded = new Set(
		choices.filter(({ decision }) => decision === "excluded").map(({ deviceId }) => deviceId),
	);
	const onCoordinator = (roster?.preview.scopes ?? []).flatMap(({ scopeId, lostAccess }) =>
		lostAccess
			.filter(({ reason }) => reason === "device_not_reviewed")
			.map(({ deviceId }) => ({ scopeId, deviceId })),
	);
	const here = localChanges
		.filter(({ now, deviceId }) => now === "refused" && !excluded.has(deviceId))
		.map(({ scopeId, deviceId }) => ({ scopeId, deviceId }));
	const found = new Map(
		[...onCoordinator, ...here].map((loss) => [JSON.stringify(loss), loss] as const),
	);
	return [...found.values()];
}

/**
 * Works out what the choices would do, and which devices this device refuses. Saves nothing.
 * There is nothing to save when `roster` is null, `recordsMember` is false, and `localReviews`
 * and `ownEntries` are empty.
 */
export async function reviewTeamDeviceChoices(
	context: TeamChoiceContext,
	{ groupId, teamId }: TeamAccessTarget,
	choices: readonly TeamDeviceChoice[],
	{ addIdentityId }: TeamChoiceOptions = {},
): Promise<TeamChoiceReview> {
	const { target, db } = context;
	const team = { groupId, teamId };
	const view = await coordinatorReadTeamRosterAction(target, team);
	const added = addIdentityId ?? null;
	if (
		added !== null &&
		(view.removedIdentityIds.includes(added) || isTeamMemberRemoved(db, teamId, added))
	)
		throw new TeamChoiceError("person_removed");
	const chosen = chosenDevices(view, choices, added);
	const changed = rosterEdit(view, chosen, added);
	const roster = changed && (await previewRoster(target, changed));
	const local = missingLocal(db, teamId, added, choices);
	const excluded = chosen.filter(({ decision }) => decision === "excluded");
	const memberships = await membershipsFor(context, groupId, local);
	const localChanges = localSharingChanges(db, teamId, local, memberships);
	return {
		team,
		roster,
		localReviews: local.reviews,
		addedIdentityId: added,
		recordsMember: local.member !== null,
		addedDevices: devicesOfAdded(view, added),
		waitingDeviceIds: waitingDevices(view, added, choices),
		missingReviews: lossesForMissingReview(roster, localChanges, choices),
		localChanges,
		refusedHere: roster
			? asReviewed(db, teamId, local, () => refusalsIn(db, roster.checked, team))
			: [],
		localCheck: readLocalCheck(db),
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

/** The coordinator already has all of it, and the save only brings this device up to date. */
export const writesOnlyHere = ({
	roster,
	ownEntries,
	localReviews,
	recordsMember,
}: TeamChoiceReview): boolean =>
	roster === null && ownEntries.length === 0 && (localReviews.length > 0 || recordsMember);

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

const memberToRecord = ({ addedIdentityId, recordsMember }: TeamChoiceReview) =>
	recordsMember ? addedIdentityId : null;

/** The records that the coordinator's roster still agrees with. */
async function confirmedReviews(
	target: AccessAdminTarget,
	team: TeamAccessTarget,
	review: TeamChoiceReview,
): Promise<LocalWrite> {
	const view = await coordinatorReadTeamRosterAction(target, team);
	const { devices } = teamDevices(view);
	const member = memberToRecord(review);
	const isOnRoster =
		member !== null &&
		requireRoster(view).memberIdentityIds.includes(member) &&
		!view.removedIdentityIds.includes(member);
	return {
		member: isOnRoster ? member : null,
		reviews: review.localReviews.filter(
			({ deviceId, decision }) =>
				devices.find((device) => device.deviceId === deviceId)?.state === decision,
		),
	};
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
	local: LocalWrite,
	memberships: readonly Membership[],
): string[] {
	const { teamId } = review.team;
	const write = db.transaction(() => {
		const recorded = asReviewed(db, teamId, { member: local.member, reviews: [] }, () =>
			listTeamReviewDevices(db, teamId),
		);
		const devices = recorded.state === "listed" ? recorded.devices : [];
		const isUnchanged = ({ deviceId, before }: LocalTeamReview) =>
			devices.find((device) => device.deviceId === deviceId)?.decision === before;
		if (!local.reviews.every(isUnchanged)) throw new Unreviewed();
		const shown = shownChanges(review);
		const changes = localSharingChanges(db, teamId, local, memberships);
		const isShown = ({ deviceId, scopeId, now }: LocalSharingChange) =>
			shown.has(JSON.stringify([deviceId, scopeId, now]));
		if (!changes.every(isShown)) throw new Unreviewed();
		return writeLocal(db, teamId, local);
	});
	return write.immediate();
}

/**
 * Records the saved choices here and returns the devices whose choice it couldn't record. It
 * reads the roster first, because another save can have replaced a choice meanwhile.
 */
async function record(context: TeamChoiceContext, review: TeamChoiceReview): Promise<string[]> {
	const { team, localReviews } = review;
	const member = memberToRecord(review);
	if (localReviews.length === 0 && !member) return [];
	const all = [...(member ? [member] : []), ...localReviews.map(({ deviceId }) => deviceId)];
	try {
		const confirmed = await confirmedReviews(context.target, team, review);
		const kept = [confirmed.member, ...confirmed.reviews.map(({ deviceId }) => deviceId)];
		const replaced = all.filter((id) => !kept.includes(id));
		// Access can have changed since the review.
		const memberships = await membershipsFor(context, team.groupId, confirmed);
		return [...replaced, ...writeShownReviews(context.db, review, confirmed, memberships)];
	} catch {
		// The coordinator already has the choice, so this is reported and not thrown.
		return all;
	}
}

/** Throws when this device's records, which can have changed since the review, stop the save. */
function requireAllowedHere(
	db: Database,
	{ team, addedIdentityId, localReviews }: TeamChoiceReview,
	{ local, memberships }: { local: LocalWrite; memberships: readonly Membership[] },
	{ checked }: NonNullable<TeamChoiceReview["roster"]>,
): void {
	if (addedIdentityId !== null && isTeamMemberRemoved(db, team.teamId, addedIdentityId))
		throw new TeamChoiceError("person_removed");
	const changes = localSharingChanges(db, team.teamId, local, memberships);
	const [cutOff] = lossesForMissingReview(null, changes, localReviews);
	if (cutOff) throw new TeamChoiceError("missing_review", cutOff.deviceId);
	const [refused] = asReviewed(db, team.teamId, local, () => refusalsIn(db, checked, team));
	if (refused) throw new TeamChoiceError("device_refused_here", refused.deviceId);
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
	const local = { member: memberToRecord(review), reviews: localReviews };
	if (roster?.preview.needsUpgradeConfirmation && !adminDevicesUpgraded)
		throw new TeamChoiceError("upgrade_confirmation_required");
	const [missing] = review.missingReviews;
	if (missing) throw new TeamChoiceError("missing_review", missing.deviceId);
	if (roster) {
		const memberships = await membershipsFor(context, team.groupId, local);
		requireAllowedHere(db, review, { local, memberships }, roster);
		const outcome = await commitRoster(target, roster, adminDevicesUpgraded);
		if (outcome.state === "unknown") return outcome;
	} else {
		// With no roster change, the record rests on what the coordinator says now.
		const confirmed = await confirmedReviews(target, team, review);
		const changed = localReviews.find((each) => !confirmed.reviews.includes(each));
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
