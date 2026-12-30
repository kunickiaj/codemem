/** The words for a device that lost a Space and that an admin can add back. */
import { type ReturningDevice, spaceLossReasons } from "@codemem/core";
import { type AccessNames, nameWithId, plain } from "./access-names.js";

function when(time: string): string {
	const date = new Date(time);
	if (Number.isNaN(date.getTime())) return plain(time);
	return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function whyLost(device: ReturningDevice, names: AccessNames): string {
	const reasons = spaceLossReasons(device).map(({ text, teamId }) => {
		const team = teamId ? ` (${nameWithId(names.teams, teamId)})` : "";
		return `${plain(text)}${team}`;
	});
	return [...new Set(reasons)].join(", ");
}

function keyText({ keyFingerprint, earlierKeyFingerprint: earlier }: ReturningDevice): string {
	const key = plain(keyFingerprint);
	if (earlier === null) return `Key ${key}. Earlier key unknown`;
	return earlier === keyFingerprint
		? `Key ${key}`
		: `New key ${key}. Earlier key ${plain(earlier)}`;
}

/** Everything on record about one device's loss, with the device on the first line. */
function deviceLines(device: ReturningDevice, names: AccessNames): string[] {
	const { deviceId, removal, teamRemovals } = device;
	const person = device.ownerIdentityId ?? device.identityId;
	const back = removal?.liftedAt ? `, back since ${when(removal.liftedAt)}` : "";
	return [
		`${nameWithId(names.devices, deviceId)}${person ? `, ${nameWithId(names.people, person)}` : ""}`,
		`  Lost this Space ${when(device.endedAt)}: ${whyLost(device, names)}`,
		...(removal ? [`  Removed from the group ${when(removal.removedAt)}${back}`] : []),
		...teamRemovals.map(
			({ teamId, identityId, removedAt }) =>
				`  ${nameWithId(names.people, identityId)} was removed from Team ${nameWithId(names.teams, teamId)} ${when(removedAt)}, and stays out of it`,
		),
		`  ${keyText(device)}`,
	];
}

export const returningLines = (devices: readonly ReturningDevice[], names: AccessNames) =>
	devices.flatMap((device) => deviceLines(device, names));

export const WHOLE_SPACE = "It gets the whole Space, including earlier memories.";

export const returningJson = (device: ReturningDevice) => ({
	device_id: device.deviceId,
	identity_id: device.ownerIdentityId ?? device.identityId,
	key_fingerprint: device.keyFingerprint,
	earlier_key_fingerprint: device.earlierKeyFingerprint,
	ended_at: device.endedAt,
	recorded_as: device.recordedAs,
	reasons: device.reasons.map(({ entryKind, entryId, reason }) => ({
		team_id: entryKind === "team" ? entryId : null,
		problem: reason,
	})),
	removal: device.removal && {
		removed_at: device.removal.removedAt,
		lifted_at: device.removal.liftedAt,
	},
	team_removals: device.teamRemovals.map(({ teamId, identityId, removedAt }) => ({
		team_id: teamId,
		identity_id: identityId,
		removed_at: removedAt,
	})),
});
