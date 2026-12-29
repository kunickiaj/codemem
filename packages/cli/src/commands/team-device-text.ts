/** The words for which devices a Team includes, and for what a change to that does. */
import {
	type ExcludedOwnEntries,
	endsForGood,
	type TeamChoiceReview,
	type TeamDevice,
	type TeamDevices,
} from "@codemem/core";
import { type AccessNames, nameWithId, plain, quotedProject } from "./access-names.js";
import { refusedHereLines } from "./space-access-text.js";
import { deviceNames, othersLines, projectLines, spaceName } from "./team-removal-text.js";

const STATE: Record<TeamDevice["state"], string> = {
	included: "included",
	excluded: "left out",
	not_reviewed: "not reviewed, so the Team gives it nothing",
};

const section = (title: string, lines: readonly string[]) =>
	lines.length > 0 ? [title, ...lines.map((line) => `  ${line}`)] : [];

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
			"No ownership record, so no Team can include these. Their owners have to sign in on them:",
			withoutOwner.map((id) => nameWithId(names.devices, id)),
		),
	].join("\n");
}

type Roster = NonNullable<TeamChoiceReview["roster"]>;
type Space = Roster["preview"]["scopes"][number];

/** Lost only because of a Team, which an admin can still undo. */
const canReturn = ({ lostAccess }: Space, deviceId: string) => {
	const losses = lostAccess.filter((loss) => loss.deviceId === deviceId);
	return losses.length > 0 && losses.every(({ permanent }) => !permanent);
};

function spaceLines(
	{ roster, refusedHere }: TeamChoiceReview,
	space: Space,
	names: AccessNames,
): string[] {
	const devices = (ids: readonly string[]) => ids.map((id) => nameWithId(names.devices, id));
	const projects = roster?.preview.projects?.find(
		({ scopeId }) => scopeId === space.scopeId,
	)?.projects;
	const changes = [
		...section("Gets access:", devices(space.gains)),
		...section(
			"Loses access for good:",
			devices(space.loses.filter((id) => !canReturn(space, id))),
		),
		...section(
			"Loses access. An admin can undo that with codemem coordinator domain give-back, until the Space's access is edited again:",
			devices(space.loses.filter((id) => canReturn(space, id))),
		),
		...section(
			"Doesn't get access back, because it lost access to this Space before. See codemem coordinator domain give-back:",
			devices(space.staysRemoved),
		),
		...section(
			"This device refuses:",
			refusedHereLines(
				refusedHere.filter(({ scopeId }) => scopeId === space.scopeId),
				names,
			),
		),
	];
	return [
		`Space ${space.scopeId}`,
		...(changes.length > 0 ? changes : ["Nobody gets or loses access."]),
		...section("Projects filed in this Space:", (projects ?? []).map(quotedProject)),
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
			? ["No Space names this Team, so the choice itself gives and ends no access."]
			: scopes.flatMap((space) => spaceLines(review, space, names))),
	];
}

function permanentLines({ entries }: ExcludedOwnEntries, { roster }: TeamChoiceReview) {
	return entries.spaces.flatMap((space) => {
		const ids = endsForGood(space, roster);
		if (ids.length === 0) return [];
		return `Taking them out of ${spaceName(space)} also ends for good what an admin could give back to ${ids.map(plain).join(", ")}`;
	});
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
					`Add ${nameWithId(names.people, addedIdentityId)} to the Team. They can leave it only through a recorded removal, and a removed person can't be added again.`,
				]
			: []),
		...section(
			"Waiting, and given nothing by the Team until you include them:",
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
			"Their own entries couldn't be previewed. Saving leaves them in place, so these keep that access until you run the same command again:",
			review.ownEntriesUnread.map((deviceId) => nameWithId(names.devices, deviceId)),
		),
		...section(
			"This device records in its own review of the Team:",
			review.localReviews.map(
				({ deviceId, decision }) => `${nameWithId(names.devices, deviceId)}: ${STATE[decision]}`,
			),
		),
		...section(
			"Keeps access through an entry of its own, unless you take it out:",
			review.ownEntries.flatMap((own) => [...ownLines(own), ...permanentLines(own, review)]),
		),
		...section(
			"On this device:",
			review.localChanges.map(
				({ deviceId, scopeId, now }) =>
					`${now === "shared" ? "Starts" : "Stops"} sharing Space ${plain(scopeId)} with ${nameWithId(names.devices, deviceId)}`,
			),
		),
	].join("\n");
}
