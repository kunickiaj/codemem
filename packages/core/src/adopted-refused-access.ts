/**
 * In an adopted group this device no longer ends access by itself. What its records refuse or
 * removed on purpose, and the coordinator still allows, is listed here for an admin to end. So is
 * the direct access that the devices of removed people still have. That part comes from the
 * coordinator, so every admin device lists the same.
 *
 * It's worked out when asked and nothing is stored or changed. This device only keeps the members
 * of Spaces it belongs to, so the member lists come from the coordinator.
 */

import { unsentRemovalTimes } from "./adopted-unsent-removals.js";
import { coordinatorReadSpaceAudienceAction } from "./coordinator-access-edit-client.js";
import {
	coordinatorListDevicesAction,
	coordinatorListScopeMembershipsAction,
	coordinatorListScopesAction,
	readGroupAccessForInvitations,
} from "./coordinator-actions.js";
import { adoptedCoordinatorGroupIds } from "./coordinator-adopted-groups.js";
import type { CoordinatorSyncConfig } from "./coordinator-runtime.js";
import { isCurrentScopeMember } from "./coordinator-scope-authorization.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import type {
	CoordinatorEnrollment,
	CoordinatorScope,
	CoordinatorScopeMembership,
} from "./coordinator-store-contract.js";
import { coordinatorListTeamMemberRemovalsAction } from "./coordinator-team-member-removal-client.js";
import type { Database } from "./db.js";
import { coordinatorReadKeptAccessAction, spaceDeviceKey } from "./kept-access-client.js";
import { devicesOfRemovedPeople, type RemovedPersonsDevice } from "./removed-people-devices.js";
import { scopeDeviceRefusals } from "./scope-device-admission.js";
import type { ScopeRefusalReason } from "./scope-refusal.js";
import {
	type AccessEnding,
	type AccessSource,
	endingText,
	howToEndSharedAccess,
	isPlain,
	NO_COMMAND,
	printable,
	readAccessSources,
} from "./space-access-sources.js";
import { buildBaseUrl } from "./sync-http-client.js";

/**
 * The refusals and removals that an admin chose, as they follow "still has access". The other
 * refusals can pass by themselves or never gave access.
 */
const DELIBERATE = {
	ending_unfinished:
		"although its access was taken away on this device and the coordinator never confirmed it",
	excluded: "although it's excluded in a Team's device review",
	left_out_by_recovery: "although a Team recovery excluded it",
	left_out_by_setup: "although a Team's setup excluded it",
	person_removed: "after its person was removed from a Team",
	removed_from_project:
		"although it was taken off the Project on this device (check first that no admin gave it back since)",
} satisfies Partial<Record<ScopeRefusalReason | "removed_from_project", string>>;

export type RefusedAccessReason = keyof typeof DELIBERATE;

export interface RefusedAccess extends AccessEnding {
	readonly groupId: string;
	readonly scopeId: string;
	readonly spaceLabel: string;
	readonly deviceId: string;
	readonly deviceName: string;
	readonly reason: RefusedAccessReason;
}

export interface RefusedAccessCheck {
	readonly entries: readonly RefusedAccess[];
	/** Groups that the coordinator couldn't be asked about, or not about everything. */
	readonly uncheckedGroups: readonly string[];
}

export const refusedAccessReasonText = (reason: RefusedAccessReason): string => DELIBERATE[reason];

const SOURCE_UNKNOWN =
	"No command is shown, because this device couldn't tell which Team or person gives the access.";
const LIST_UNREAD =
	"No command is shown, because this device couldn't read who has access to the Space.";

interface Admin {
	readonly remoteUrl: string;
	readonly adminSecret: string;
}

function deliberateReason(
	db: Database,
	input: { scopeId: string; deviceId: string },
): RefusedAccessReason | null {
	for (const { reason } of scopeDeviceRefusals(db, input)) {
		if (reason in DELIBERATE) return reason as RefusedAccessReason;
	}
	return null;
}

interface GroupDevices {
	/** The names of the coordinator's devices that are on. A device that is off has no access. */
	readonly on: ReadonlyMap<string, string | null>;
	readonly enrolled: readonly CoordinatorEnrollment[];
	readonly ofRemovedPeople: ReadonlyMap<string, RemovedPersonsDevice>;
}

async function readDevices(db: Database, admin: Admin, groupId: string): Promise<GroupDevices> {
	const enrolled = await coordinatorListDevicesAction({ ...admin, groupId, includeDisabled: true });
	const removals = await coordinatorListTeamMemberRemovalsAction({ ...admin, groupId });
	const on = enrolled.filter((device) => device.enabled === 1);
	return {
		on: new Map(on.map((device) => [device.device_id, device.display_name])),
		enrolled,
		ofRemovedPeople: devicesOfRemovedPeople(db, enrolled, removals),
	};
}

async function refusedInSpace(
	db: Database,
	admin: Admin,
	space: CoordinatorScope,
	{ on, ofRemovedPeople }: GroupDevices,
) {
	const { scope_id: scopeId, group_id: groupId } = space;
	const members = await coordinatorListScopeMembershipsAction({
		...admin,
		requireList: true,
		groupId: String(groupId),
		scopeId,
	});
	const removed = unsentRemovalTimes(db, scopeId);
	// A membership given after the removal was saved is another admin's later choice.
	const removedSince = (member: CoordinatorScopeMembership) =>
		member.updated_at <= (removed.get(member.device_id) ?? "");
	return members.flatMap((member) => {
		// Without the time, access from before a removal can't be told from access given again.
		const isDated = Number.isFinite(Date.parse(member.updated_at));
		if (member.scope_id !== scopeId || !isDated)
			throw new Error("coordinator_member_list_malformed");
		// Only a membership that the coordinator itself counts gives access.
		if (!isCurrentScopeMember(space, member) || !on.has(member.device_id)) return [];
		const { device_id: deviceId, updated_at: givenAt } = member;
		const reason =
			deliberateReason(db, { scopeId, deviceId }) ??
			(removedSince(member) ? ("removed_from_project" as const) : null);
		const isLeft = givenAt <= (ofRemovedPeople.get(deviceId)?.removedAt ?? "");
		return reason || isLeft ? [{ deviceId, reason, isLeft }] : [];
	});
}

interface SpaceList {
	/** The devices with their own entry. */
	readonly own: ReadonlySet<string>;
	/** What else admits each device. Null when a Team's list couldn't be read. */
	readonly shared: ReadonlyMap<string, AccessSource> | null;
}

/** The coordinator, for requests that this device signs. */
function signedTarget(db: Database, { remoteUrl, adminSecret }: Admin): AccessAdminTarget {
	const deviceId = String(db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get());
	const keysDir = process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
	const device = { deviceId, dbPath: db.name, ...(keysDir ? { keysDir } : {}) };
	return { remoteUrl: buildBaseUrl(remoteUrl), adminSecret, device };
}

/**
 * The entries that an admin kept after the person's latest removal, by Space and device, with the
 * person. Nothing is kept unless the coordinator's whole answer can be read.
 */
async function readKept(
	db: Database,
	admin: Admin,
	groupId: string,
): Promise<ReadonlyMap<string, string>> {
	try {
		const { entries } = await coordinatorReadKeptAccessAction(signedTarget(db, admin), groupId);
		return new Map(
			entries.flatMap((entry) =>
				entry.keptFor === null ? [] : [[spaceDeviceKey(entry), entry.keptFor]],
			),
		);
	} catch {
		return new Map();
	}
}

/** Whom the Space lists. Null when this device can't read it. */
async function readSpaceList(
	db: Database,
	admin: Admin,
	space: { groupId: string; scopeId: string },
	enrolled: readonly CoordinatorEnrollment[],
): Promise<SpaceList | null> {
	try {
		const target = signedTarget(db, admin);
		const { entries } = await coordinatorReadSpaceAudienceAction(target, space);
		const own = entries.flatMap((entry) => (entry.kind === "device" ? [entry.deviceId] : []));
		const from = { groupId: space.groupId, entries };
		const shared = await readAccessSources(target, from, enrolled).catch(() => null);
		return { own: new Set(own), shared };
	} catch {
		return null;
	}
}

/**
 * `domain access --remove-device` ends only a device's own entry, so it's offered only when no
 * Team or person admits the device too. It shows who loses access and asks before it saves.
 */
function howToEnd(
	db: Database,
	where: { groupId: string; scopeId: string; deviceId: string },
	list: SpaceList | null,
): AccessEnding {
	const { groupId, scopeId, deviceId } = where;
	const hasOwnEntry = list?.own.has(deviceId) ?? false;
	const source = list?.shared?.get(deviceId);
	if (source) return howToEndSharedAccess(db, where, source, { hasOwnEntry });
	if (!isPlain(groupId, scopeId, deviceId)) return { command: null, instead: NO_COMMAND };
	const show = `codemem coordinator domain access ${groupId} ${scopeId}`;
	if (hasOwnEntry && list?.shared)
		return { command: `${show} --remove-device ${deviceId}`, instead: null };
	const why = list ? SOURCE_UNKNOWN : LIST_UNREAD;
	return { command: null, instead: `${why} To see who has access: ${show}` };
}

interface GroupCheck {
	readonly entries: readonly RefusedAccess[];
	/** False when an entry may be access through a person or a Team, which isn't left over. */
	readonly isCertain: boolean;
}

interface SpaceFindings {
	readonly scopeId: string;
	readonly spaceLabel: string;
	readonly listed: Awaited<ReturnType<typeof refusedInSpace>>;
	readonly list: SpaceList | null;
}

const hasOwnLeft = ({ listed, list }: SpaceFindings) =>
	listed.some(({ deviceId, isLeft }) => isLeft && list?.own.has(deviceId));

async function checkGroup(db: Database, admin: Admin, groupId: string): Promise<GroupCheck> {
	const devices = await readDevices(db, admin, groupId);
	const paired = db.prepare("SELECT name FROM sync_peers WHERE peer_device_id = ?").pluck();
	const nameOf = (deviceId: string) =>
		printable(String(paired.get(deviceId) || devices.on.get(deviceId) || deviceId));
	const found: SpaceFindings[] = [];
	for (const space of await coordinatorListScopesAction({ ...admin, groupId, requireList: true })) {
		const { scope_id: scopeId, label } = space;
		const listed = await refusedInSpace(db, admin, space, devices);
		if (listed.length === 0) continue;
		const list = await readSpaceList(db, admin, { groupId, scopeId }, devices.enrolled);
		found.push({ scopeId, spaceLabel: printable(label), listed, list });
	}
	// Read after the removals and the memberships, so the coordinator's answer covers them.
	const kept = found.some(hasOwnLeft) ? await readKept(db, admin, groupId) : null;
	const entries: RefusedAccess[] = [];
	for (const { scopeId, spaceLabel, listed, list } of found) {
		const where = { groupId, scopeId };
		// Access through a person or a Team isn't left over. An unread list can't rule it out.
		const isOwn = (deviceId: string) => list?.own.has(deviceId) ?? true;
		const isKept = (deviceId: string) => {
			const person = devices.ofRemovedPeople.get(deviceId)?.identityId;
			return !!list && !!person && kept?.get(spaceDeviceKey({ scopeId, deviceId })) === person;
		};
		for (const { deviceId, isLeft, reason: refused } of listed) {
			const reason = isLeft && isOwn(deviceId) && !isKept(deviceId) ? "person_removed" : refused;
			if (!reason) continue;
			const deviceName = nameOf(deviceId);
			const how = howToEnd(db, { ...where, deviceId }, list);
			entries.push({ ...where, spaceLabel, deviceId, deviceName, reason, ...how });
		}
	}
	const isCertain = !found.some(({ listed, list }) => !list && listed.some(({ isLeft }) => isLeft));
	return { entries, isCertain };
}

/**
 * Asks about each configured group that this device doesn't know as adopted, and remembers an
 * adoption. A device without Teams or shared Projects learns of it only here. Returns the groups
 * whose state couldn't be read.
 */
async function learnAdoptions(
	db: Database,
	{ remoteUrl: coordinatorUrl, adminSecret }: Admin,
	groupIds: readonly string[],
): Promise<string[]> {
	const unread: string[] = [];
	for (const groupId of new Set(groupIds)) {
		const group = { coordinatorUrl, adminSecret, groupId };
		const state = await readGroupAccessForInvitations(db, group).catch(() => null);
		if (!state) unread.push(groupId);
	}
	return unread;
}

/**
 * Lists the access that was left after a removal or exclusion in the adopted groups. A device
 * without the admin secret can't end access, and asks the coordinator nothing. The answer names the
 * adopted groups that it asked about, because another process can record one in the meantime.
 */
export async function checkAdoptedRefusedAccess(
	db: Database,
	config: Pick<CoordinatorSyncConfig, "syncCoordinatorUrl" | "syncCoordinatorAdminSecret"> &
		Partial<Pick<CoordinatorSyncConfig, "syncCoordinatorGroups">>,
): Promise<RefusedAccessCheck & { adoptedGroups: readonly string[] }> {
	const remoteUrl = config.syncCoordinatorUrl?.trim();
	const adminSecret = config.syncCoordinatorAdminSecret?.trim();
	const entries: RefusedAccess[] = [];
	if (!remoteUrl || !adminSecret) return { entries, uncheckedGroups: [], adoptedGroups: [] };
	const admin = { remoteUrl, adminSecret };
	const uncheckedGroups = await learnAdoptions(db, admin, config.syncCoordinatorGroups ?? []);
	const adoptedGroups = adoptedCoordinatorGroupIds(db, remoteUrl);
	for (const groupId of adoptedGroups) {
		try {
			const found = await checkGroup(db, admin, groupId);
			entries.push(...found.entries);
			if (!found.isCertain) uncheckedGroups.push(groupId);
		} catch {
			uncheckedGroups.push(groupId);
		}
	}
	return { entries, uncheckedGroups, adoptedGroups };
}

/** One line that says who still has access where, why, and how to end it. */
export function refusedAccessLine(entry: RefusedAccess): string {
	const why = refusedAccessReasonText(entry.reason);
	return `${entry.deviceName} still has access to "${entry.spaceLabel}" ${why}. ${endingText(entry)}`;
}
