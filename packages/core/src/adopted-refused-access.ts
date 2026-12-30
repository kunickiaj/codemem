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
import type { CoordinatorScope, CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import { coordinatorListTeamMemberRemovalsAction } from "./coordinator-team-member-removal-client.js";
import type { Database } from "./db.js";
import { devicesOfRemovedPeople, type RemovedPersonsDevice } from "./removed-people-devices.js";
import { scopeDeviceRefusals } from "./scope-device-admission.js";
import type { ScopeRefusalReason } from "./scope-refusal.js";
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

export interface RefusedAccess {
	readonly groupId: string;
	readonly scopeId: string;
	readonly spaceLabel: string;
	readonly deviceId: string;
	readonly deviceName: string;
	readonly reason: RefusedAccessReason;
	/** Ends the access that was listed. Null when no one command does, and `instead` says why. */
	readonly command: string | null;
	readonly instead: string | null;
}

export interface RefusedAccessCheck {
	readonly entries: readonly RefusedAccess[];
	/** Groups that the coordinator couldn't be asked about, or not about everything. */
	readonly uncheckedGroups: readonly string[];
}

export const refusedAccessReasonText = (reason: RefusedAccessReason): string => DELIBERATE[reason];

/** Names come from other devices and reach a terminal. */
const printable = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ");

/** A value that every shell passes on as it is, and no command reads as an option. */
const PLAIN = /^\w[\w.:@/+=-]*$/u;

const NO_COMMAND =
	"No command is shown, because one of its IDs holds characters that a shell could read differently.";
const THROUGH_OTHERS =
	"No single command ends this: the device has access through a person or a Team.";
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
	readonly ofRemovedPeople: ReadonlyMap<string, RemovedPersonsDevice>;
}

async function readDevices(db: Database, admin: Admin, groupId: string): Promise<GroupDevices> {
	const enrolled = await coordinatorListDevicesAction({ ...admin, groupId, includeDisabled: true });
	const removals = await coordinatorListTeamMemberRemovalsAction({ ...admin, groupId });
	const on = enrolled.filter((device) => device.enabled === 1);
	return {
		on: new Map(on.map((device) => [device.device_id, device.display_name])),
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

/** The devices with their own entry in the Space. Null when this device can't read the list. */
async function ownEntries(
	db: Database,
	{ remoteUrl, adminSecret }: Admin,
	space: { groupId: string; scopeId: string },
): Promise<ReadonlySet<string> | null> {
	try {
		const deviceId = String(db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get());
		const keysDir = process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
		const device = { deviceId, dbPath: db.name, ...(keysDir ? { keysDir } : {}) };
		const target = { remoteUrl: buildBaseUrl(remoteUrl), adminSecret, device };
		const { entries } = await coordinatorReadSpaceAudienceAction(target, space);
		return new Set(entries.flatMap((entry) => (entry.kind === "device" ? [entry.deviceId] : [])));
	} catch {
		return null;
	}
}

/**
 * `domain access --remove-device` shows who loses access and asks before it saves. It ends only a
 * device's own entry, so no command is offered for access through a person or a Team.
 */
function howToEnd(
	{ groupId, scopeId }: { groupId: string; scopeId: string },
	deviceId: string,
	own: ReadonlySet<string> | null,
): Pick<RefusedAccess, "command" | "instead"> {
	if (![groupId, scopeId, deviceId].every((value) => PLAIN.test(value)))
		return { command: null, instead: NO_COMMAND };
	const show = `codemem coordinator domain access ${groupId} ${scopeId}`;
	if (own?.has(deviceId)) return { command: `${show} --remove-device ${deviceId}`, instead: null };
	const why = own ? THROUGH_OTHERS : LIST_UNREAD;
	return { command: null, instead: `${why} To see who has access: ${show}` };
}

interface GroupCheck {
	readonly entries: readonly RefusedAccess[];
	/** False when an entry may be access through a person or a Team, which isn't left over. */
	readonly isCertain: boolean;
}

async function checkGroup(db: Database, admin: Admin, groupId: string): Promise<GroupCheck> {
	const devices = await readDevices(db, admin, groupId);
	const paired = db.prepare("SELECT name FROM sync_peers WHERE peer_device_id = ?").pluck();
	const nameOf = (deviceId: string) =>
		printable(String(paired.get(deviceId) || devices.on.get(deviceId) || deviceId));
	const entries: RefusedAccess[] = [];
	let isCertain = true;
	for (const space of await coordinatorListScopesAction({ ...admin, groupId, requireList: true })) {
		const { scope_id: scopeId, label } = space;
		const listed = await refusedInSpace(db, admin, space, devices);
		if (listed.length === 0) continue;
		const where = { groupId, scopeId };
		const own = await ownEntries(db, admin, where);
		// Access through a person or a Team isn't left over. An unread list can't rule it out.
		const isOwn = (deviceId: string) => own?.has(deviceId) ?? true;
		if (!own && listed.some(({ isLeft }) => isLeft)) isCertain = false;
		const spaceLabel = printable(label);
		for (const { deviceId, isLeft, reason: refused } of listed) {
			const reason = isLeft && isOwn(deviceId) ? "person_removed" : refused;
			if (!reason) continue;
			const deviceName = nameOf(deviceId);
			const how = howToEnd(where, deviceId, own);
			entries.push({ ...where, spaceLabel, deviceId, deviceName, reason, ...how });
		}
	}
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
	const how = entry.command ? `To end the access: ${entry.command}` : entry.instead;
	return `${entry.deviceName} still has access to "${entry.spaceLabel}" ${why}. ${how}`;
}
