/**
 * An admin device's copy of each Team's roster in an adopted group: the people, the removals, the
 * device choices, and the Spaces that name the Team. The coordinator decides all of them. Every
 * read goes through here, so the copy and this device's own Team records follow without an admin.
 *
 * The copy is a file beside the database. This device's records take the people and the choices of
 * the roster. They never lose a row here: a removal has its own record.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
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
	listTeamReviewDevices,
	type TeamReviewDevice,
} from "./team-device-review.js";
import { recordTeamMember } from "./team-member-record.js";
import {
	teamCoordinatorLinkState,
	teamMemberRemovalLinkKey,
} from "./team-member-removal-lookup.js";
import { type TeamDevice, type TeamDeviceDecision, teamDevices } from "./team-roster-devices.js";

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

function isCopy(value: unknown): value is TeamRosterCopy {
	const { view, readAt } = (value ?? {}) as Partial<TeamRosterCopy>;
	if (typeof readAt !== "string" || !Number.isFinite(Date.parse(readAt))) return false;
	const { contents } = view ?? {};
	const lists = [view?.removedIdentityIds, view?.scopeIds, view?.devices];
	if (contents) lists.push(contents.memberIdentityIds, contents.deviceChoices as never);
	return (
		contents !== undefined &&
		typeof view?.teamId === "string" &&
		typeof view.groupId === "string" &&
		Number.isSafeInteger(view.revision) &&
		lists.every(Array.isArray)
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

const RECORDED_SINCE_SQL = `SELECT device_id FROM policy_team_device_decisions
	WHERE team_id = ? AND updated_at > ? AND updated_at <= ?`;

/**
 * Brings this device's Team records up to the roster. It adds each person whom this device knows
 * and hasn't recorded as removed, and takes over the device choices. A Team that this device
 * doesn't have, or that a recovery holds, is left as it is. A choice that was recorded after the
 * coordinator was asked stays, because the answer can be older.
 */
function recordRoster(db: Database, { view, readAt }: TeamRosterCopy): void {
	const { contents, teamId } = view;
	if (!contents) return;
	const removed = new Set(view.removedIdentityIds);
	for (const identityId of contents.memberIdentityIds)
		if (!removed.has(identityId)) recordTeamMember(db, teamId, identityId);
	const listing = listTeamReviewDevices(db, teamId);
	if (listing.state !== "listed") return;
	const { devices } = teamDevices(view, contents);
	const now = new Date().toISOString();
	const since = new Set(db.prepare(RECORDED_SINCE_SQL).pluck().all(teamId, readAt, now));
	for (const device of listing.devices) {
		if (since.has(device.deviceId)) continue;
		const decision = choiceFor(device, contents, devices);
		if (!decision || decision === device.decision) continue;
		const { deviceId, assignmentVersion } = device;
		commitTeamDeviceDecision(db, { teamId, deviceId, decision, assignmentVersion });
	}
}

/** The answer with the removals that were read before, which can't be undone. */
function withKeptRemovals(answer: TeamRosterCopy, kept: TeamRosterCopy | undefined) {
	if (!kept) return answer;
	const removed = [...answer.view.removedIdentityIds, ...kept.view.removedIdentityIds];
	return { ...answer, view: { ...answer.view, removedIdentityIds: [...new Set(removed)].sort() } };
}

/**
 * Keeps an answer about a Team. When a newer one is kept already, only its removals count. The
 * transaction also keeps another process from replacing the file in between.
 */
export function keepTeamRoster({ db, target }: TeamRosterContext, answer: TeamRosterCopy): void {
	const keep = db.transaction(() => {
		const copies = readTeamRosterCopies(db, target.remoteUrl);
		const isThis = isSameTeam(answer.view);
		const kept = copies.find(isThis);
		const isOld = kept !== undefined && isOutdated(answer, kept, new Date().toISOString());
		const copy = isOld ? withKeptRemovals(kept, answer) : withKeptRemovals(answer, kept);
		if (!isOfAnotherGroup(db, target.remoteUrl, answer.view)) recordRoster(db, copy);
		const path = storedPath(db);
		if (!path) return;
		const stored = {
			coordinator: coordinatorOf(target.remoteUrl),
			deviceId: target.device.deviceId,
			teams: [...copies.filter((each) => !isThis(each)), copy],
		};
		try {
			writeCopies(path, stored);
		} catch {
			// The records above don't depend on the file. The next read writes it again.
		}
	});
	keep.immediate();
}

/** Asks the coordinator for the Team's roster and keeps the answer. Throws when it can't ask. */
export async function readTeamRoster(
	context: TeamRosterContext,
	team: TeamAccessTarget,
): Promise<TeamRosterAccessView> {
	const readAt = new Date().toISOString();
	const view = await coordinatorReadTeamRosterAction(context.target, team);
	try {
		keepTeamRoster(context, { view, readAt });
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
	for (const teamId of new Set(teamIds))
		await readTeamRoster(context, { groupId, teamId }).catch(() => null);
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

/** The Teams of the adopted groups whose copy is missing or old. */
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
		.filter(isDue);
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
			await readTeamRoster(context, team).catch((error: unknown) => {
				if (stopsTurn(error)) throw error;
			});
		}
	} catch {
		// The next turn tries again.
	}
}
