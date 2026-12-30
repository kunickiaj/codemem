/** The words for which devices a Team includes, and for what a change to that does. */
import type { ExcludedOwnEntries, TeamChoiceReview, TeamDevice, TeamDevices } from "@codemem/core";
import { type AccessNames, nameWithId, plain, quotedProject } from "./access-names.js";
import { returningLines, WHOLE_SPACE } from "./returning-device-text.js";
import { refusedHereLines, section } from "./space-access-text.js";
import { deviceNames, othersLines, projectLines, spaceName } from "./team-removal-text.js";

const STATE: Record<TeamDevice["state"], string> = {
	included: "included",
	excluded: "excluded",
	not_reviewed: "not reviewed, no access through this Team",
};

export function teamDevicesText(
	{ devices, withoutOwner }: TeamDevices,
	names: AccessNames,
): string {
	const lines = devices.map(
		({ deviceId, identityId, enabled, state }) =>
			`${nameWithId(names.devices, deviceId)}, of ${nameWithId(names.people, identityId)}: ${STATE[state]}${enabled ? "" : " (turned off)"}`,
	);
	return [
		...(lines.length > 0 ? lines : ["The Team's people have no enrolled devices."]),
		...section(
			"Sign-in required before a Team can include:",
			withoutOwner.map((id) => nameWithId(names.devices, id)),
		),
	].join("\n");
}

type Roster = NonNullable<TeamChoiceReview["roster"]>;
type Space = Roster["preview"]["scopes"][number];

function spaceLines(
	{ roster, refusedHere }: TeamChoiceReview,
	space: Space,
	names: AccessNames,
): string[] {
	const devices = (ids: readonly string[]) => ids.map((id) => nameWithId(names.devices, id));
	const returning = new Set(space.returning.map(({ deviceId }) => deviceId));
	const projects = roster?.preview.projects?.find(
		({ scopeId }) => scopeId === space.scopeId,
	)?.projects;
	const changes = [
		...section("Gets access:", devices(space.gains.filter((id) => !returning.has(id)))),
		...section("Gets access again:", returningLines(space.returning, names)),
		...(returning.size > 0 ? [WHOLE_SPACE] : []),
		...section("Loses access:", devices(space.loses)),
		...section(
			"Lost this Space before, and stays without access. To add it back, use codemem coordinator domain access with --add-device:",
			devices(space.staysRemoved),
		),
		...section(
			"This device refuses to give access to:",
			refusedHereLines(
				refusedHere.filter(({ scopeId }) => scopeId === space.scopeId),
				names,
			),
		),
	];
	return [
		`Space ${space.scopeId}`,
		...(changes.length > 0 ? changes : ["No access changes."]),
		...section("Projects in this Space:", (projects ?? []).map(quotedProject)),
	];
}

/** Each choice with the person and the key it is made for. */
const choiceLines = ({ changes }: Roster, names: AccessNames) =>
	section(
		"Choices to save on the coordinator:",
		changes.map(
			({ deviceId, identityId, keyFingerprint, ownershipBindingId, decision }) =>
				`${nameWithId(names.devices, deviceId)}, of ${nameWithId(names.people, identityId)}: ${STATE[decision]}\n    key ${keyFingerprint}, ownership record ${plain(ownershipBindingId)}`,
		),
	);

function rosterLines(review: TeamChoiceReview, names: AccessNames): string[] {
	if (!review.roster) return ["The coordinator already has these choices."];
	const { scopes } = review.roster.preview;
	return [
		...choiceLines(review.roster, names),
		...(scopes.length === 0
			? ["No access changes, because no Space is shared with this Team."]
			: scopes.flatMap((space) => spaceLines(review, space, names))),
	];
}

const ownLines = ({ entries }: ExcludedOwnEntries) => [
	...entries.spaces.map((space) => `${spaceName(space)}: ${deviceNames(space.devices)}`),
	...entries.spaces.flatMap(projectLines),
	...entries.spaces.flatMap(othersLines),
];

function personLines(review: TeamChoiceReview, names: AccessNames): string[] {
	const { addedIdentityId, waitingDeviceIds } = review;
	const devices = (id: string) => nameWithId(names.devices, id);
	return [
		...(addedIdentityId
			? [
					`Add ${nameWithId(names.people, addedIdentityId)} to the Team. Removing them from the Team later is permanent. You can't add them again.`,
				]
			: []),
		...section(
			"No access through this Team until you include them:",
			waitingDeviceIds.map(devices),
		),
	];
}

function stopLines({ missingReviews }: TeamChoiceReview, names: AccessNames): string[] {
	return section(
		"Would lose access only because the Team hasn't reviewed them, so nothing can be saved:",
		missingReviews.map(
			({ deviceId, scopeId }) =>
				`${nameWithId(names.devices, deviceId)} in Space ${plain(scopeId)}`,
		),
	);
}

export function teamReviewText(review: TeamChoiceReview, names: AccessNames): string {
	return [
		...personLines(review, names),
		...rosterLines(review, names),
		...stopLines(review, names),
		...section(
			"Couldn't preview direct access. Saving doesn't remove it, so these devices keep it until you run the same command again:",
			review.ownEntriesUnread.map((deviceId) => nameWithId(names.devices, deviceId)),
		),
		...section("Keeps direct access, unless you remove it:", review.ownEntries.flatMap(ownLines)),
		...section(
			"On this device:",
			review.localChanges.map(
				({ deviceId, scopeId, now }) =>
					`${now === "shared" ? "Starts" : "Stops"} sharing Space ${plain(scopeId)} with ${nameWithId(names.devices, deviceId)}`,
			),
		),
	].join("\n");
}
