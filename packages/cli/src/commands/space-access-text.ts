/** The words for who has access to a Space, and for what a change to it does. */
import type {
	AccessReview,
	RefusedHere,
	SharedTeam,
	SpaceAccessReview,
	SpaceAudienceView,
	SpaceGiveBackReview,
} from "@codemem/core";
import { type AccessNames, nameWithId, plain, quotedProject } from "./access-names.js";

type Refusal = RefusedHere["refusals"][number];
type Loss = SpaceAccessReview["preview"]["lostAccess"][number];

const REFUSED_HERE: Record<Refusal["reason"], string> = {
	ending_unfinished:
		"its access was taken away here, and the coordinator hasn't confirmed that yet. Let this device sync, then try again",
	team_held: "its Team is on hold. Finish the Team's recovery or setup first",
	team_in_conflict: "its Team is connected to more than one group",
	left_out_by_recovery: "it was excluded when its Team was recovered",
	left_out_by_setup: "it was excluded when its Team was set up",
	excluded: "it is excluded in its Team's device review",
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

const reviewLines = (reviews: SpaceAccessReview["needsReview"], names: AccessNames) =>
	reviews.map(
		({ deviceId, teamId }) => `${nameWithId(names.devices, deviceId)}${teamText(names, teamId)}`,
	);

export function refusedHereLines(refused: readonly RefusedHere[], names: AccessNames): string[] {
	return refused.flatMap(({ deviceId, refusals }) =>
		refusals.map(
			({ reason, teamId }) =>
				`${nameWithId(names.devices, deviceId)}: ${REFUSED_HERE[reason]}${teamText(names, teamId)}`,
		),
	);
}

/** Without a loss on the list, no entry names the device any more, and the loss is permanent. */
const canReturn = (losses: readonly Loss[]) =>
	losses.length > 0 && losses.every(({ permanent }) => !permanent);

function losesLines(review: SpaceAccessReview, names: AccessNames, returning: boolean): string[] {
	// Those that need a review have a list of their own.
	const blocked = new Set(review.needsReview.map(({ deviceId }) => deviceId));
	const loses = review.preview.loses.filter((deviceId) => !blocked.has(deviceId));
	return loses.flatMap((deviceId) => {
		const found = review.preview.lostAccess.filter((loss) => loss.deviceId === deviceId);
		if (canReturn(found) !== returning) return [];
		const reasons = found.map(({ reason }) => LOST[reason]);
		const why = reasons.length > 0 ? `: ${[...new Set(reasons)].join(", ")}` : "";
		return `${nameWithId(names.devices, deviceId)}${why}`;
	});
}

export const PROJECTS_UNCHECKED =
	"This coordinator is older, so the Projects in this Space weren't checked. Update it to add that check.";

/** The Projects that a device with access receives, or nothing when they weren't listed. */
function projectLines({ projects }: Pick<SpaceAccessReview, "projects">): string[] {
	if (projects === null) return [];
	if (projects.length === 0) return ["No Projects in this Space."];
	return section("Projects in this Space:", projects.map(quotedProject));
}

const LATER_DEVICES: Record<SharedTeam["deviceMode"], string> = {
	person_all_devices: "New devices of these people get access when they sign in on them.",
	reviewed_allowlist:
		"New devices of these people get access once an admin includes them in the Team.",
};

export const NEW_DEVICE_OF_PERSON =
	"A person's new device gets access only when an admin shares the Space with the person again.";
export const KEEP_WITH_ADD_DEVICE =
	"To keep a device that would lose access, name it with --add-device in the same command.";

/** Who can get access through each Team that the change adds, now and later. */
const teamLines = ({ addedTeams }: SpaceAccessReview, names: AccessNames) =>
	addedTeams.flatMap(({ teamId, deviceMode, identityIds }) => {
		const people = identityIds.map((id) => nameWithId(names.people, id));
		return section(`People in Team ${nameWithId(names.teams, teamId)}:`, [
			...(people.length > 0 ? people : ["nobody"]),
			LATER_DEVICES[deviceMode],
		]);
	});

/** How the devices' own entries change next to a new Team or person. */
function ownEntryLines(review: SpaceAccessReview, names: AccessNames): string[] {
	const { replacedDeviceIds, keptOwnEntries } = review;
	return [
		...section(
			"Direct access is removed, because the new Team or person covers the device:",
			replacedDeviceIds.map((id) => nameWithId(names.devices, id)),
		),
		...section(
			"Keeps direct access, so removing a person from a Team doesn't end its access:",
			keptOwnEntries.map(({ deviceId, hasOwnershipRecord }) => {
				const name = nameWithId(names.devices, deviceId);
				return hasOwnershipRecord ? name : `${name}: sign-in required for Team or person access`;
			}),
		),
	];
}

/** Why taking out these devices' own entries ends no access, and what does. */
export function keptAccessLines(
	{ edit, preview }: SpaceAccessReview,
	removeDeviceIds: readonly string[],
	names: AccessNames,
): string[] {
	const staying = removeDeviceIds.filter((deviceId) => !preview.loses.includes(deviceId));
	const [kept, without] = [true, false].map((hasAccess) =>
		staying
			.filter((deviceId) => preview.unchanged.includes(deviceId) === hasAccess)
			.map((deviceId) => nameWithId(names.devices, deviceId)),
	) as [string[], string[]];
	const shared = edit.entries.flatMap((entry) => {
		if (entry.kind === "device") return [];
		if (entry.kind === "team") return `Team ${nameWithId(names.teams, entry.teamId)}`;
		return `person ${nameWithId(names.people, entry.identityId)}`;
	});
	return [
		...section("Has no access now, so only its direct access entry is removed:", without),
		...section("Keeps access, because the Space is also shared with a Team or its owner:", kept),
		...(kept.length > 0
			? [
					...section("The Space is shared with:", shared),
					"To end access through a Team, run: codemem coordinator team exclude <team> <device>",
					"To end access through its owner, add: --remove-person <person>",
				]
			: []),
	];
}

/** What a change to one Space does. */
export function spaceReviewText(review: SpaceAccessReview, names: AccessNames): string {
	const { preview, refusedHere } = review;
	const devices = (ids: readonly string[]) => ids.map((id) => nameWithId(names.devices, id));
	const lines = [
		...section("Gets access:", devices(preview.gains)),
		...section("Loses access permanently:", losesLines(review, names, false)),
		...section(
			"Loses access because of a Team. An admin can undo that and give the Space back:",
			losesLines(review, names, true),
		),
		...section(
			"Doesn't get access again, because it lost access to this Space before:",
			devices(preview.staysRemoved),
		),
		...section(
			"Is listed, but gets no access, because it is turned off, removed, blocked, or refused by a Team:",
			devices(preview.withoutAccess),
		),
		...section("Can never get access again:", devices(preview.deniedForGood)),
		...section(
			"Lost access before, and can't get this Space back after this change:",
			devices(preview.becomesPermanent.map(({ deviceId }) => deviceId)),
		),
		...section("This device refuses to give access to:", refusedHereLines(refusedHere, names)),
	];
	const needsReview = section(
		"Would lose access only because nobody has reviewed it in its Team, so nothing can be saved:",
		reviewLines(review.needsReview, names),
	);
	const changes = [...lines, ...needsReview];
	return [
		...(changes.length > 0 ? changes : ["No access changes."]),
		...ownEntryLines(review, names),
		...teamLines(review, names),
		...projectLines(review),
	].join("\n");
}

export const LOCAL_CHECK: Record<AccessReview["localCheck"], string | null> = {
	checked: null,
	no_records:
		"This device has no sharing records, so it couldn't check whether a device was excluded before.",
};

/** Every problem that only a newer coordinator knows gets the last text. */
const NOT_RETURNABLE: Record<string, string> = {
	audience_changed: "the Space's access was edited after this device lost it",
	person_removed: "its person was removed from a Team of the Space",
	device_removed_before: "the device or its key was removed from the group before",
	space_source_changed: "the Space belongs to another group or coordinator now",
	ended_for_good: "its access was ended permanently",
};

function notReturnableLines({ preview }: SpaceGiveBackReview, names: AccessNames): string[] {
	return preview.notReturnable.map(({ deviceId, problem, teamIds }) => {
		const teams = teamIds.map((teamId) => nameWithId(names.teams, teamId)).join(", ");
		const why =
			problem === "not_included"
				? `include it by name in ${teams} first`
				: (NOT_RETURNABLE[problem] ?? plain(problem));
		return `${nameWithId(names.devices, deviceId)}: ${why}`;
	});
}

/** Who can get a Space back. */
export function giveBackText(review: SpaceGiveBackReview, names: AccessNames): string {
	const { devices } = review.preview;
	const returning = devices.map(({ deviceId, identityId, keyFingerprint, reasons }) => {
		const person = identityId ? `, ${nameWithId(names.people, identityId)}` : "";
		const teams = reasons.map(
			({ teamId, reason }) =>
				`${reason === "device_excluded" ? "excluded" : "not reviewed"} in ${nameWithId(names.teams, teamId)}, included now`,
		);
		const about = [...teams, `key ${plain(keyFingerprint)}`].join(", ");
		return `${nameWithId(names.devices, deviceId)}${person}: ${about}`;
	});
	const lines = [
		...section("Can get this Space back:", returning),
		...section("Can't get this Space back:", notReturnableLines(review, names)),
		...section(
			"This device refuses to give access to:",
			refusedHereLines(review.refusedHere, names),
		),
	];
	if (lines.length === 0) return "No device can get this Space back.";
	return [...lines, ...(devices.length > 0 ? projectLines(review.preview) : [])].join("\n");
}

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
	return [
		...section("Has access:", hasAccess.size > 0 ? devices(hasAccess) : ["no device"]),
		...section("Is listed, but has no access:", devices(waiting)),
		...section("Shared with people:", people),
		...section("Shared with Teams:", teams),
		...section(
			"Has to be reviewed in its Team, or removed, before this Space can be changed:",
			reviewLines(view.needsReview ?? [], names),
		),
		...(view.needsReviewProblem
			? [
					`The coordinator can't work out the next change: ${plain(view.needsReviewProblem.problem)}.`,
				]
			: []),
	].join("\n");
}
