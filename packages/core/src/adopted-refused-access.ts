/**
 * In an adopted group this device no longer ends access by itself. What its records refuse or
 * removed on purpose, and the coordinator still allows, is listed here for an admin to end.
 *
 * It's worked out when asked and nothing is stored or changed. This device only keeps the members
 * of Spaces it belongs to, so the member lists come from the coordinator.
 */

import { unsentRemovalTimes } from "./adopted-unsent-removals.js";
import {
	coordinatorListDevicesAction,
	coordinatorListScopeMembershipsAction,
	coordinatorListScopesAction,
} from "./coordinator-actions.js";
import { adoptedCoordinatorGroupIds } from "./coordinator-adopted-groups.js";
import type { CoordinatorSyncConfig } from "./coordinator-runtime.js";
import { isCurrentScopeMember } from "./coordinator-scope-authorization.js";
import type { CoordinatorScope, CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import type { Database } from "./db.js";
import { scopeDeviceRefusals } from "./scope-device-admission.js";
import type { ScopeRefusalReason } from "./scope-refusal.js";

/**
 * The refusals and removals that an admin chose. The other refusals can pass by themselves or
 * never gave access.
 */
const DELIBERATE = {
	ending_unfinished:
		"its access was taken away on this device and the coordinator never confirmed it",
	excluded: "it's excluded in a Team's device review",
	left_out_by_recovery: "a Team recovery left it out",
	left_out_by_setup: "a Team's setup left it out",
	person_removed: "its person was removed from a Team",
	removed_from_project:
		"it was taken off the Project on this device (check first that no admin gave it back since)",
} satisfies Partial<Record<ScopeRefusalReason | "removed_from_project", string>>;

export type RefusedAccessReason = keyof typeof DELIBERATE;

export interface RefusedAccess {
	readonly groupId: string;
	readonly scopeId: string;
	readonly spaceLabel: string;
	readonly deviceId: string;
	readonly deviceName: string;
	readonly reason: RefusedAccessReason;
	/** Ends the access that was listed. Null when an ID isn't plain enough to paste into a shell. */
	readonly command: string | null;
}

export interface RefusedAccessCheck {
	readonly entries: readonly RefusedAccess[];
	/** Adopted groups that the coordinator couldn't be asked about. */
	readonly uncheckedGroups: readonly string[];
}

export const refusedAccessReasonText = (reason: RefusedAccessReason): string => DELIBERATE[reason];

/** Names come from other devices and reach a terminal. */
const printable = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ");

/** A value that every shell passes on as it is, and no command reads as an option. */
const PLAIN = /^\w[\w.:@/+=-]*$/u;

/** Shows who loses access and asks before it saves. Null when an ID isn't safe to paste. */
function removeCommand(groupId: string, scopeId: string, deviceId: string): string | null {
	if (![groupId, scopeId, deviceId].every((value) => PLAIN.test(value))) return null;
	return `codemem coordinator domain access ${groupId} ${scopeId} --remove-device ${deviceId}`;
}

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

/** The coordinator's devices of a group that are on. A device that is off has no access. */
async function devicesThatAreOn(admin: Admin, groupId: string) {
	const enrolled = await coordinatorListDevicesAction({ ...admin, groupId, includeDisabled: true });
	const on = enrolled.filter((device) => device.enabled === 1);
	return new Map(on.map((device) => [device.device_id, device.display_name]));
}

async function refusedInSpace(
	db: Database,
	admin: Admin,
	space: CoordinatorScope,
	isOn: (deviceId: string) => boolean,
) {
	const { scope_id: scopeId, group_id: groupId } = space;
	const members = await coordinatorListScopeMembershipsAction({
		...admin,
		groupId: String(groupId),
		scopeId,
	});
	const removed = unsentRemovalTimes(db, scopeId);
	// A membership given after the removal was saved is another admin's later choice.
	const removedSince = (member: CoordinatorScopeMembership) =>
		member.updated_at <= (removed.get(member.device_id) ?? "");
	return members.flatMap((member) => {
		if (member.scope_id !== scopeId) throw new Error("coordinator_member_list_malformed");
		// Only a membership that the coordinator itself counts gives access.
		if (!isCurrentScopeMember(space, member) || !isOn(member.device_id)) return [];
		const reason =
			deliberateReason(db, { scopeId, deviceId: member.device_id }) ??
			(removedSince(member) ? ("removed_from_project" as const) : null);
		return reason ? [{ deviceId: member.device_id, reason }] : [];
	});
}

async function checkGroup(db: Database, admin: Admin, groupId: string): Promise<RefusedAccess[]> {
	const on = await devicesThatAreOn(admin, groupId);
	const paired = db.prepare("SELECT name FROM sync_peers WHERE peer_device_id = ?").pluck();
	const nameOf = (deviceId: string) =>
		printable(String(paired.get(deviceId) || on.get(deviceId) || deviceId));
	const found: RefusedAccess[] = [];
	for (const space of await coordinatorListScopesAction({ ...admin, groupId })) {
		const { scope_id: scopeId, label } = space;
		const listed = await refusedInSpace(db, admin, space, (deviceId) => on.has(deviceId));
		for (const { deviceId, reason } of listed) {
			const deviceName = nameOf(deviceId);
			const command = removeCommand(groupId, scopeId, deviceId);
			const spaceLabel = printable(label);
			found.push({ groupId, scopeId, spaceLabel, deviceId, deviceName, reason, command });
		}
	}
	return found;
}

/**
 * Lists the access that this device refuses on purpose in the groups it has seen as adopted. A
 * device that can't end access, or has seen no adopted group, asks the coordinator nothing.
 */
export async function checkAdoptedRefusedAccess(
	db: Database,
	config: Pick<CoordinatorSyncConfig, "syncCoordinatorUrl" | "syncCoordinatorAdminSecret">,
): Promise<RefusedAccessCheck> {
	const remoteUrl = config.syncCoordinatorUrl?.trim();
	const adminSecret = config.syncCoordinatorAdminSecret?.trim();
	const entries: RefusedAccess[] = [];
	const uncheckedGroups: string[] = [];
	if (!remoteUrl || !adminSecret) return { entries, uncheckedGroups };
	for (const groupId of adoptedCoordinatorGroupIds(db, remoteUrl)) {
		try {
			entries.push(...(await checkGroup(db, { remoteUrl, adminSecret }, groupId)));
		} catch {
			uncheckedGroups.push(groupId);
		}
	}
	return { entries, uncheckedGroups };
}

/** What to do about an entry that has no command. */
export const NO_COMMAND =
	"No command is shown, because one of its IDs holds characters that a shell could read differently.";

/** One line that says who still has access where, why, and how to end it. */
export function refusedAccessLine(entry: RefusedAccess): string {
	const why = refusedAccessReasonText(entry.reason);
	const how = entry.command ? `To end the access: ${entry.command}` : NO_COMMAND;
	return `${entry.deviceName} still has access to "${entry.spaceLabel}" although ${why}. ${how}`;
}
