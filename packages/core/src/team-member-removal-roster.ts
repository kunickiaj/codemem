import { askWithin } from "./admin-work.js";
import {
	coordinatorReadTeamRosterAction,
	type TeamAccessTarget,
	type TeamRosterAccessView,
} from "./coordinator-access-edit-client.js";
import { coordinatorListDevicesAction } from "./coordinator-actions.js";
import {
	type AccessAdminTarget,
	CoordinatorAccessEditError,
} from "./coordinator-signed-admin-request.js";
import { isOwned, type RosterDevice } from "./team-roster-devices.js";

/*
 * People to remove from a Team whom this device has no usable record of. Somebody who joined by
 * email signs in with the coordinator, so only its roster is sure to have them.
 */

/** A person as the coordinator has them. The name is their device's, with the start of their ID. */
export interface RosterMember {
	readonly identityId: string;
	readonly displayName: string;
	/** The coordinator has recorded the removal already. */
	readonly isRemoved: boolean;
	/** The device that asks is theirs, whatever ID this device has for its own person. */
	readonly isLocal: boolean;
}

/** Somebody else chose the device's name, so it can't hide characters or fill the page. */
const MAX_NAME_LENGTH = 80;

function readable(name: string | null | undefined): string {
	const shown = (name ?? "")
		.replace(/[\p{Cc}\p{Z}]/gu, " ")
		.replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "")
		.replace(/ +/gu, " ")
		.trim();
	return [...shown].slice(0, MAX_NAME_LENGTH).join("").trim();
}

/** The same for every person, so it says nothing about who it is. */
const COMMON_START = /^(?:identity-invited-|identity-|local:)/u;
const ownPart = (identityId: string) => identityId.replace(COMMON_START, "");

/** The start of the ID that no other person in the list shares. */
function shortId(identityId: string, all: readonly string[]): string {
	const id = ownPart(identityId);
	const others = all.filter((other) => other !== identityId).map(ownPart);
	let length = 8;
	while (length < id.length && others.some((other) => other.startsWith(id.slice(0, length))))
		length += 1;
	return id.slice(0, length);
}

/** A device that is confirmed as the person's names them before others do, and a working one too. */
const byStanding = (a: RosterDevice, b: RosterDevice) =>
	Number(isOwned(b)) - Number(isOwned(a)) ||
	Number(b.enabled) - Number(a.enabled) ||
	a.deviceId.localeCompare(b.deviceId);

async function deviceNames({ remoteUrl, adminSecret, work }: AccessAdminTarget, groupId: string) {
	const enrolled = await askWithin(work, () =>
		coordinatorListDevicesAction({ groupId, remoteUrl, adminSecret, includeDisabled: true }),
	);
	return new Map(enrolled.map((row) => [row.device_id, readable(row.display_name)]));
}

/** Everybody on the roster, and everybody whose removal the coordinator has recorded. */
const everybody = ({ contents, removedIdentityIds }: TeamRosterAccessView) => [
	...new Set([...(contents?.memberIdentityIds ?? []), ...removedIdentityIds]),
];

/** Null for a Team that the coordinator hasn't connected to the group, which has no roster. */
async function readView(target: AccessAdminTarget, team: TeamAccessTarget) {
	try {
		return await coordinatorReadTeamRosterAction(target, team);
	} catch (error) {
		if (error instanceof CoordinatorAccessEditError && error.code === "team_not_found") return null;
		throw error;
	}
}

/**
 * Asks the coordinator for the people of a Team in an adopted group. Null for a Team without a
 * roster. Throws when the coordinator can't be asked, which says nothing about who is in the Team.
 */
export async function readRosterMembers(
	target: AccessAdminTarget,
	team: TeamAccessTarget,
): Promise<RosterMember[] | null> {
	const view = await readView(target, team);
	if (!view?.contents) return null;
	const names = await deviceNames(target, team.groupId);
	const ids = everybody(view);
	const removed = new Set(view.removedIdentityIds);
	return ids.map((identityId) => {
		const theirs = view.devices.filter((device) => device.identityId === identityId);
		const named = theirs.toSorted(byStanding).find(({ deviceId }) => names.get(deviceId));
		const name = (named && names.get(named.deviceId)) || "Unnamed person";
		return {
			identityId,
			displayName: `${name} (${shortId(identityId, ids)})`,
			isRemoved: removed.has(identityId),
			isLocal: theirs.some(({ deviceId }) => deviceId === target.device.deviceId),
		};
	});
}
