/** The words for which devices a Team includes, and for what a change to that does. */
import type { TeamChoiceReview, TeamDevice, TeamDevices } from "@codemem/core";
import { type AccessNames, nameWithId, quotedProject } from "./access-names.js";
import { refusedHereLines } from "./space-access-text.js";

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

type Space = TeamChoiceReview["preview"]["scopes"][number];

/** Lost only because of a Team, which an admin can still undo. */
const canReturn = ({ lostAccess }: Space, deviceId: string) => {
	const losses = lostAccess.filter((loss) => loss.deviceId === deviceId);
	return losses.length > 0 && losses.every(({ permanent }) => !permanent);
};

function spaceLines(review: TeamChoiceReview, space: Space, names: AccessNames): string[] {
	const { preview, refusedHere } = review;
	const devices = (ids: readonly string[]) => ids.map((id) => nameWithId(names.devices, id));
	const projects = preview.projects?.find(({ scopeId }) => scopeId === space.scopeId)?.projects;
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

export function teamReviewText(review: TeamChoiceReview, names: AccessNames): string {
	const { scopes } = review.preview;
	if (scopes.length === 0) return "No Space names this Team, so nobody gets or loses access.";
	return scopes.flatMap((space) => spaceLines(review, space, names)).join("\n");
}
