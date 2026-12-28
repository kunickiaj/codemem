/** The words for who has access to a Space, and for what a change to it does. */
import type {
	AccessReview,
	RefusedHere,
	SpaceAccessReview,
	SpaceAudienceView,
} from "@codemem/core";
import { type AccessNames, nameWithId, plain, quotedProject } from "./access-names.js";

type Refusal = RefusedHere["refusals"][number];
type Loss = SpaceAccessReview["preview"]["lostAccess"][number];

const REFUSED_HERE: Record<Refusal["reason"], string> = {
	ending_unfinished:
		"its access was taken away here, and the coordinator hasn't confirmed that yet. Let this device sync, then try again",
	team_held: "its Team is on hold. Finish the Team's recovery or setup first",
	team_in_conflict: "its Team is connected to more than one group",
	left_out_by_recovery: "it was left out when its Team was recovered",
	left_out_by_setup: "it was left out when its Team was set up",
	excluded: "it is left out in its Team's device review",
	not_reviewed: "nobody has reviewed it in its Team",
	person_removed: "its person was removed from its Team",
	no_other_access: "its Team doesn't give it this Space",
};

const LOST: Record<Loss["reason"], string> = {
	device_refused: "it is removed, blocked or denied",
	device_excluded: "a Team excludes it",
	device_not_reviewed: "a Team hasn't reviewed it",
};

const section = (title: string, lines: readonly string[]) =>
	lines.length > 0 ? [title, ...lines.map((line) => `  ${line}`)] : [];

const teamText = (names: AccessNames, teamId: string | null) =>
	teamId ? ` (Team ${nameWithId(names.teams, teamId)})` : "";

export function refusedHereLines(refused: readonly RefusedHere[], names: AccessNames): string[] {
	return refused.flatMap(({ deviceId, refusals }) =>
		refusals.map(
			({ reason, teamId }) =>
				`${nameWithId(names.devices, deviceId)}: ${REFUSED_HERE[reason]}${teamText(names, teamId)}`,
		),
	);
}

function losesLines({ preview }: SpaceAccessReview, names: AccessNames): string[] {
	return preview.loses.map((deviceId) => {
		const reasons = preview.lostAccess
			.filter((loss) => loss.deviceId === deviceId)
			.map(({ reason }) => LOST[reason]);
		const why = reasons.length > 0 ? `: ${[...new Set(reasons)].join(", ")}` : "";
		return `${nameWithId(names.devices, deviceId)}${why}`;
	});
}

export const PROJECTS_UNCHECKED =
	"This coordinator is older, so the Projects filed in this Space weren't checked. Update it to add that check.";

/** The Projects that a device with access receives, or nothing when they weren't listed. */
function projectLines({ projects }: SpaceAccessReview): string[] {
	if (projects === null) return [];
	if (projects.length === 0) return ["No Projects are filed in this Space."];
	return section("Projects filed in this Space:", projects.map(quotedProject));
}

/** What a change to one Space does. */
export function spaceReviewText(review: SpaceAccessReview, names: AccessNames): string {
	const { preview, refusedHere } = review;
	const devices = (ids: readonly string[]) => ids.map((id) => nameWithId(names.devices, id));
	const lines = [
		...section("Gets access:", devices(preview.gains)),
		...section("Loses access for good:", losesLines(review, names)),
		...section(
			"Doesn't get access again, because it lost access to this Space before:",
			devices(preview.staysRemoved),
		),
		...section(
			"Is listed, but gets no access, because it is turned off, removed, blocked, or refused by a Team:",
			devices(preview.withoutAccess),
		),
		...section("Can never get access again:", devices(preview.deniedForGood)),
		...section("This device refuses:", refusedHereLines(refusedHere, names)),
	];
	const changes = lines.length > 0 ? lines : ["Nobody gets or loses access."];
	return [...changes, ...projectLines(review)].join("\n");
}

export const LOCAL_CHECK: Record<AccessReview["localCheck"], string | null> = {
	checked: null,
	no_records:
		"This device has no sharing records, so it couldn't check whether a device was left out before.",
};

/** Who has access to a Space now. */
export function spaceAccessText(view: SpaceAudienceView, names: AccessNames): string {
	const active = view.members.filter(({ status, current }) => status === "active" && current);
	const hasAccess = new Set(active.map(({ deviceId }) => deviceId));
	const waiting = view.entries.flatMap((entry) =>
		entry.kind === "device" && !hasAccess.has(entry.deviceId) ? [entry.deviceId] : [],
	);
	const devices = (ids: Iterable<string>) => [...ids].map((id) => nameWithId(names.devices, id));
	const people = view.entries.flatMap((entry) =>
		entry.kind === "identity" ? [nameWithId(names.people, entry.identityId)] : [],
	);
	const teams = view.entries.flatMap((entry) =>
		entry.kind === "team" ? [nameWithId(names.teams, entry.teamId)] : [],
	);
	const reviews = (view.needsReview ?? []).map(
		({ deviceId, teamId }) => `${nameWithId(names.devices, deviceId)}${teamText(names, teamId)}`,
	);
	return [
		...section("Has access:", hasAccess.size > 0 ? devices(hasAccess) : ["no device"]),
		...section("Is listed, but has no access:", devices(waiting)),
		...section("Shared with people:", people),
		...section("Shared with Teams:", teams),
		...section("Loses access at the next change unless it is reviewed in its Team:", reviews),
		...(view.needsReviewProblem
			? [
					`The coordinator can't work out the next change: ${plain(view.needsReviewProblem.problem)}.`,
				]
			: []),
	].join("\n");
}
