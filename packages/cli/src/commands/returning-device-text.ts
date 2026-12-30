/** The words for a device that lost a Space and that an admin can add back. */
import type { ReturningDevice } from "@codemem/core";
import { type AccessNames, nameWithId, plain } from "./access-names.js";

/** Why the access ended. An edit and an adoption store their own words. */
const REASONS: Record<string, string> = {
	device_refused: "it was removed, blocked or denied",
	device_excluded: "a Team excluded it",
	device_not_reviewed: "a Team hadn't reviewed it",
	refused_by_coordinator: "it was removed, blocked or denied",
	not_enrolled: "it wasn't enrolled any more",
	membership_out_of_date: "its access was out of date",
	left_out_by_recovery: "it was excluded when its Team was recovered",
	left_out_by_setup: "it was excluded when its Team was set up",
	excluded: "it was excluded in its Team",
	person_removed: "its person was removed from its Team",
	no_other_access: "its Team didn't give it this Space",
};

/** What ended the access, when no reason is on record. */
const RECORDED_AS: Record<string, string> = {
	space_audience: "an admin changed who has access",
	admin: "an admin ended its access directly",
	device_removal: "it was removed from the group",
	device_block: "it was blocked",
	team_member_removal: "its person was removed from a Team",
	group_adoption: "the coordinator started to manage access",
};

const known = (words: Record<string, string>, key: string) =>
	Object.hasOwn(words, key) ? words[key] : undefined;

function when(time: string): string {
	const date = new Date(time);
	if (Number.isNaN(date.getTime())) return plain(time);
	return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function whyLost({ reasons, recordedAs }: ReturningDevice, names: AccessNames): string {
	const stored = reasons.map(({ entryKind, entryId, reason }) => {
		const team = entryKind === "team" && entryId ? ` (${nameWithId(names.teams, entryId)})` : "";
		return `${known(REASONS, reason) ?? plain(reason)}${team}`;
	});
	if (stored.length > 0) return [...new Set(stored)].join(", ");
	return (recordedAs && known(RECORDED_AS, recordedAs)) || "no reason recorded";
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
