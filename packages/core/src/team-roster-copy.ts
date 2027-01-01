/**
 * An admin device's copy of each Team's roster in an adopted group: the people, the removals, the
 * device choices, and the Spaces that name the Team. The coordinator decides all of them. Every
 * read goes through here, so the copy and this device's own Team records follow without an admin.
 *
 * The copy is a file beside the database, for the screens. This device's records take the people
 * and the choices from the answers themselves, and the database says which answer is the newest.
 * The records never lose a row here: a removal has its own record.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { withoutWaiting } from "./admin-work.js";
import {
	coordinatorReadTeamRosterAction,
	type TeamAccessTarget,
	type TeamRosterAccessView,
} from "./coordinator-access-edit-client.js";
import { isAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import {
	type AccessAdminTarget,
	CoordinatorAccessEditError,
} from "./coordinator-signed-admin-request.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import type { Database } from "./db.js";
import { normalizedCoordinatorId } from "./sync-url.js";
import {
	commitTeamDeviceDecision,
	isDeviceOf,
	listTeamReviewDevices,
	setExcludedFromAllDevices,
	type TeamReviewDevice,
	takesAllDevices,
} from "./team-device-review.js";
import { recordTeamMember } from "./team-member-record.js";
import {
	teamCoordinatorLinkState,
	teamMemberRemovalLinkKey,
	teamMemberRemovalsForDevice,
} from "./team-member-removal-lookup.js";
import {
	isOwned,
	type TeamDevice,
	type TeamDeviceDecision,
	teamDevices,
} from "./team-roster-devices.js";
import { type DeviceNames, namesForNewPeople, recordNewPeople } from "./team-roster-people.js";

/** Below the service's usual turn of 2 minutes, so that every such turn asks again. */
const READ_AGAIN_AFTER_MS = 90_000;

/** How long one turn may ask. The service has more to do in it, and the next turn goes on. */
const TURN_MS = 20_000;

export interface TeamRosterContext {
	readonly target: AccessAdminTarget;
	readonly db: Database;
}

export interface TeamRosterCopy {
	readonly view: TeamRosterAccessView;
	/** When the coordinator was asked. */
	readonly readAt: string;
}

interface Stored {
	readonly coordinator: string;
	/** The device that asked. A database moved to another device starts without a copy. */
	readonly deviceId: string;
	readonly teams: readonly TeamRosterCopy[];
}

/** Null for a database that has no file, and so no place beside it. */
const storedPath = (db: Database) => (db.memory ? null : `${resolve(db.name)}.team-rosters.json`);

const coordinatorOf = (url: string) => normalizedCoordinatorId(url) ?? url;

const localDeviceId = (db: Database) =>
	db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();

const isListOf = (
	list: unknown,
	isEntry: (entry: { readonly deviceId?: unknown } | null) => boolean,
) => Array.isArray(list) && list.every(isEntry);

function isCopy(value: unknown): value is TeamRosterCopy {
	const { view, readAt } = (value ?? {}) as Partial<TeamRosterCopy>;
	if (typeof readAt !== "string" || !Number.isFinite(Date.parse(readAt))) return false;
	const { contents } = view ?? {};
	const names = [view?.removedIdentityIds, view?.scopeIds];
	const devices: unknown[] = [view?.devices];
	if (contents) {
		names.push(contents.memberIdentityIds);
		devices.push(contents.deviceChoices);
	}
	return (
		contents !== undefined &&
		typeof view?.teamId === "string" &&
		typeof view.groupId === "string" &&
		Number.isSafeInteger(view.revision) &&
		names.every((list) => isListOf(list, (name) => typeof name === "string")) &&
		devices.every((list) => isListOf(list, (row) => typeof row?.deviceId === "string"))
	);
}

/** The copies for this coordinator and device. Empty when the file is missing or unusable. */
export function readTeamRosterCopies(db: Database, coordinatorUrl: string): TeamRosterCopy[] {
	const path = storedPath(db);
	if (!path) return [];
	try {
		const stored = JSON.parse(readFileSync(path, "utf8")) as Partial<Stored>;
		if (stored.coordinator !== coordinatorOf(coordinatorUrl)) return [];
		if (stored.deviceId !== localDeviceId(db) || !Array.isArray(stored.teams)) return [];
		return stored.teams.filter(isCopy);
	} catch {
		return [];
	}
}

const isSameTeam =
	({ groupId, teamId }: TeamAccessTarget) =>
	({ view }: TeamRosterCopy) =>
		view.groupId === groupId && view.teamId === teamId;

/** What was read last, without asking the coordinator. */
export const readTeamRosterCopy = (
	db: Database,
	coordinatorUrl: string,
	team: TeamAccessTarget,
): TeamRosterCopy | null => readTeamRosterCopies(db, coordinatorUrl).find(isSameTeam(team)) ?? null;

/** Whether the kept copy says more than this answer. A time ahead of the clock isn't trusted. */
function isOutdated({ view, readAt }: TeamRosterCopy, kept: TeamRosterCopy, now: string): boolean {
	if (view.revision !== kept.view.revision) return view.revision < kept.view.revision;
	return kept.readAt > readAt && kept.readAt <= now;
}

function writeCopies(path: string, stored: Stored): void {
	const partial = `${path}.${randomUUID()}.tmp`;
	writeFileSync(partial, JSON.stringify(stored), { mode: 0o600, flag: "wx" });
	renameSync(partial, path);
}

/** What the roster says about a device that this device has with this person. */
function choiceFor(
	{ deviceId, identityId }: TeamReviewDevice,
	contents: TeamRosterContents,
	devices: readonly TeamDevice[],
): TeamDeviceDecision | null {
	const isAbout = (row: { readonly deviceId: string }) => row.deviceId === deviceId;
	if (contents.deviceChoices.find(isAbout)?.decision === "excluded") return "excluded";
	const theirs = devices.find(isAbout);
	// An inclusion is for one person's device, so both sides have to give it to the same person.
	return theirs?.state === "included" && theirs.identityId === identityId ? "included" : null;
}

/** Team records go by the Team's ID alone, so a Team of another group here isn't the same one. */
function isOfAnotherGroup(db: Database, coordinatorUrl: string, team: TeamAccessTarget): boolean {
	const link = teamCoordinatorLinkState(db, team.teamId);
	if (link.state === "none") return false;
	if (link.state === "conflict") return true;
	const here = teamMemberRemovalLinkKey(link.coordinatorId, link.groupId);
	return here !== teamMemberRemovalLinkKey(coordinatorUrl, team.groupId);
}

const FROM_ROSTER = "roster:";

/** The newest roster whose choices this device recorded. Null when it has none. */
const RECORDED_REVISION_SQL = `SELECT MAX(CAST(substr(revision, ${FROM_ROSTER.length + 1}) AS INTEGER))
	FROM policy_team_device_decisions WHERE team_id = ? AND revision GLOB '${FROM_ROSTER}[0-9]*'`;

/** Also marks a choice that didn't change, because the newer roster confirmed it. */
const MARK_RECORDED_SQL = `UPDATE policy_team_device_decisions SET revision = @revision
	WHERE team_id = @teamId AND revision <> @revision`;

/** A Team that takes all devices of its people records only which ones it doesn't take. */
function recordExclusions(
	db: Database,
	view: TeamRosterAccessView,
	contents: TeamRosterContents,
): void {
	const { devices } = teamDevices(view, contents);
	for (const { deviceId, decision } of contents.deviceChoices) {
		const device = devices.find((each) => each.deviceId === deviceId);
		// An inclusion for an earlier key or owner says nothing about the device as it is now.
		const isIncluded = device?.state === "included" && isDeviceOf(db, deviceId, device.identityId);
		if (decision === "included" && !isIncluded) continue;
		setExcludedFromAllDevices(db, { teamId: view.teamId, deviceId, decision });
	}
}

/** False for a Team that this device doesn't have, or that a recovery holds. */
function recordReviews(
	db: Database,
	view: TeamRosterAccessView,
	contents: TeamRosterContents,
): boolean {
	const { teamId } = view;
	const listing = listTeamReviewDevices(db, teamId);
	if (listing.state !== "listed") return false;
	const { devices } = teamDevices(view, contents);
	for (const device of listing.devices) {
		const decision = choiceFor(device, contents, devices);
		if (!decision || decision === device.decision) continue;
		const { deviceId, assignmentVersion } = device;
		commitTeamDeviceDecision(db, { teamId, deviceId, decision, assignmentVersion });
	}
	return true;
}

const DEVICES_OF_SQL = `SELECT device.device_id AS deviceId, choice.decision
	FROM identity_devices AS device
	LEFT JOIN policy_team_device_decisions AS choice
	  ON choice.device_id = device.device_id AND choice.team_id = ?
	WHERE device.identity_id = ? AND device.status = 'active'`;

/**
 * Whether adding the person would let a device through that this device refuses, although the
 * coordinator doesn't say that it is theirs. A member's devices count as this device has them.
 */
export function admitsDisputedDevice(
	db: Database,
	{ teamId, devices }: TeamRosterAccessView,
	identityId: string,
): boolean {
	const agreed = new Set(
		devices.flatMap((each) =>
			isOwned(each) && each.identityId === identityId ? [each.deviceId] : [],
		),
	);
	const isRefusedNow = takesAllDevices(db, teamId)
		? ({ deviceId }: { deviceId: string }) => teamMemberRemovalsForDevice(db, deviceId).length > 0
		: ({ decision }: { decision: string | null }) => decision === "included";
	const theirs = db.prepare(DEVICES_OF_SQL).all(teamId, identityId) as {
		deviceId: string;
		decision: string | null;
	}[];
	return theirs.some((device) => !agreed.has(device.deviceId) && isRefusedNow(device));
}

/**
 * Brings this device's Team records up to the roster. It adds each person who isn't recorded as
 * removed, and takes over the device choices. Someone new here needs a name first, so without the
 * devices' names they wait for the next turn. A roster older than the recorded one changes nothing.
 */
function recordRoster(
	db: Database,
	view: TeamRosterAccessView,
	deviceNames: DeviceNames | null,
): void {
	const { contents, teamId, revision } = view;
	if (!contents) return;
	const recorded = db.prepare(RECORDED_REVISION_SQL).pluck().get(teamId) as number | null;
	if (recorded !== null && revision < recorded) return;
	if (deviceNames) recordNewPeople(db, view, deviceNames);
	const removed = new Set(view.removedIdentityIds);
	for (const identityId of contents.memberIdentityIds)
		if (!removed.has(identityId) && !admitsDisputedDevice(db, view, identityId))
			recordTeamMember(db, teamId, identityId);
	if (takesAllDevices(db, teamId)) recordExclusions(db, view, contents);
	else if (!recordReviews(db, view, contents)) return;
	db.prepare(MARK_RECORDED_SQL).run({ teamId, revision: `${FROM_ROSTER}${revision}` });
}

/** The answer with the removals that were read before, which can't be undone. */
function withKeptRemovals(answer: TeamRosterCopy, kept: TeamRosterCopy | undefined) {
	if (!kept) return answer;
	const removed = [...answer.view.removedIdentityIds, ...kept.view.removedIdentityIds];
	return { ...answer, view: { ...answer.view, removedIdentityIds: [...new Set(removed)].sort() } };
}

/** Keeps an answer for the screens. When a newer one is kept already, only its removals count. */
function keepCopy({ db, target }: TeamRosterContext, answer: TeamRosterCopy): void {
	const path = storedPath(db);
	if (!path) return;
	const copies = readTeamRosterCopies(db, target.remoteUrl);
	const isThis = isSameTeam(answer.view);
	const kept = copies.find(isThis);
	const isOld = kept !== undefined && isOutdated(answer, kept, new Date().toISOString());
	const copy = isOld ? withKeptRemovals(kept, answer) : withKeptRemovals(answer, kept);
	writeCopies(path, {
		coordinator: coordinatorOf(target.remoteUrl),
		deviceId: target.device.deviceId,
		teams: [...copies.filter((each) => !isThis(each)), copy],
	});
}

/**
 * Records an answer about a Team, and then keeps it for the screens. The records work without the
 * file. It only adds the order when no recorded choice is left to say which roster was the newest.
 * The second transaction keeps another process from replacing the file in between.
 */
export function keepTeamRoster(
	context: TeamRosterContext,
	answer: TeamRosterCopy,
	deviceNames: DeviceNames | null = null,
): void {
	const { db, target } = context;
	const record = db.transaction(() => {
		const kept = readTeamRosterCopy(db, target.remoteUrl, answer.view) ?? undefined;
		if (kept && answer.view.revision < kept.view.revision) return;
		const { view } = withKeptRemovals(answer, kept);
		if (!isOfAnotherGroup(db, target.remoteUrl, view)) recordRoster(db, view, deviceNames);
	});
	record.immediate();
	db.transaction(() => keepCopy(context, answer)).immediate();
}

/** Asks the coordinator for the Team's roster and keeps the answer. Throws when it can't ask. */
export async function readTeamRoster(
	context: TeamRosterContext,
	team: TeamAccessTarget,
): Promise<TeamRosterAccessView> {
	const readAt = new Date().toISOString();
	const view = await coordinatorReadTeamRosterAction(context.target, team);
	const deviceNames = await namesForNewPeople(context, view);
	try {
		keepTeamRoster(context, { view, readAt }, deviceNames);
	} catch {
		// The answer is still good when it can't be kept. The next read tries again.
	}
	return view;
}

/** After a save. The save is done whether or not this works, and the service reads again. */
export async function refreshTeamRosters(
	context: TeamRosterContext,
	groupId: string,
	teamIds: Iterable<string>,
): Promise<void> {
	const target = { ...context.target, work: withoutWaiting(context.target.work) };
	for (const teamId of new Set(teamIds))
		await readTeamRoster({ ...context, target }, { groupId, teamId }).catch(() => null);
}

/** The Teams that this device has in the group. */
function teamsOfGroup(db: Database, coordinatorUrl: string, groupId: string): string[] {
	const wanted = teamMemberRemovalLinkKey(coordinatorUrl, groupId);
	const all = db.prepare("SELECT team_id FROM policy_teams ORDER BY team_id").pluck().all();
	return (all as string[]).filter((teamId) => {
		const link = teamCoordinatorLinkState(db, teamId);
		if (link.state !== "linked") return false;
		return teamMemberRemovalLinkKey(link.coordinatorId, link.groupId) === wanted;
	});
}

/** The coordinator doesn't answer, or wants fewer requests, so the other Teams wait too. */
const stopsTurn = (error: unknown) =>
	!(error instanceof CoordinatorAccessEditError) || error.status === 0 || error.status === 429;

/** When this process last asked about a Team, so that a slow one doesn't hold up the same others. */
const lastAsked = new Map<string, number>();

/** The Teams of the adopted groups whose copy is missing or old, the longest waiting first. */
function dueTeams(
	{ db, target }: TeamRosterContext,
	groupIds: readonly string[],
	now: Date,
): TeamAccessTarget[] {
	const coordinatorUrl = target.remoteUrl;
	const isDue = (team: TeamAccessTarget) => {
		const kept = readTeamRosterCopy(db, coordinatorUrl, team);
		const age = kept ? now.getTime() - Date.parse(kept.readAt) : -1;
		return age < 0 || age >= READ_AGAIN_AFTER_MS;
	};
	return groupIds
		.filter((groupId) => isAdoptedCoordinatorGroup(db, { coordinatorUrl, groupId }))
		.flatMap((groupId) =>
			teamsOfGroup(db, coordinatorUrl, groupId).map((teamId) => ({ groupId, teamId })),
		)
		.filter(isDue)
		.toSorted((a, b) => (lastAsked.get(a.teamId) ?? 0) - (lastAsked.get(b.teamId) ?? 0));
}

/** The service's turn: asks again about each Team of the adopted groups. It never throws. */
export async function refreshDueTeamRosters(
	context: TeamRosterContext,
	groupIds: readonly string[],
	now: Date = new Date(),
): Promise<void> {
	const deadline = Date.now() + TURN_MS;
	try {
		for (const team of dueTeams(context, groupIds, now)) {
			if (Date.now() > deadline) return;
			lastAsked.set(team.teamId, Date.now());
			await readTeamRoster(context, team).catch((error: unknown) => {
				if (stopsTurn(error)) throw error;
			});
		}
	} catch {
		// The next turn tries again.
	}
}
