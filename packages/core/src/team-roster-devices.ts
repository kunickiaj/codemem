import type { AccessDevice, TeamRosterAccessView } from "./coordinator-access-edit-client.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";

/* Which devices a Team includes, as the coordinator's answer about its roster says. */

export type TeamDeviceDecision = "included" | "excluded";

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

export type Owned = AccessDevice & {
	readonly identityId: string;
	readonly ownershipBindingId: string;
};
export type RosterDevice = TeamRosterAccessView["devices"][number];

export const isOwned = (device: RosterDevice): device is Owned =>
	device.identityId !== null && device.ownershipBindingId !== null;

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

export function teamDevices(
	view: TeamRosterAccessView,
	contents: TeamRosterContents,
	added: string | null = null,
): TeamDevices {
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
