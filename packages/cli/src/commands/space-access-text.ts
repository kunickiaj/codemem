/** The words for who has access to a Space, and for what a change to it does. */
import type {
	AccessReview,
	RefusedHere,
	SharedTeam,
	SpaceAccessReview,
	SpaceAudienceView,
} from "@codemem/core";
import {
	type AccessNames,
	nameWithId,
	plain,
	quotedProject,
	shownAddress,
} from "./access-names.js";
import { returningLines, WHOLE_SPACE } from "./returning-device-text.js";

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

export const section = (title: string, lines: readonly string[]) =>
	lines.length > 0 ? [title, ...lines.map((line) => `  ${line}`)] : [];

const teamText = (names: AccessNames, teamId: string | null) =>
	teamId ? ` (Team ${nameWithId(names.teams, teamId)})` : "";

export const reviewLines = (reviews: SpaceAccessReview["needsReview"], names: AccessNames) =>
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

function losesLines({ preview, needsReview }: SpaceAccessReview, names: AccessNames): string[] {
	// Those that need a review have a list of their own.
	const blocked = new Set(needsReview.map(({ deviceId }) => deviceId));
	const loses = preview.loses.filter((deviceId) => !blocked.has(deviceId));
	return loses.map((deviceId) => {
		const found = preview.lostAccess.filter((loss) => loss.deviceId === deviceId);
		const reasons = new Set(found.map(({ reason }) => LOST[reason]));
		const why = reasons.size > 0 ? `: ${[...reasons].join(", ")}` : "";
		return `${nameWithId(names.devices, deviceId)}${why}`;
	});
}

/** The Projects that a device with access receives, or nothing when they weren't listed. */
export function projectLines({ projects }: Pick<SpaceAccessReview, "projects">): string[] {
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
	"A person's new device usually gets access when they sign in on it. If it's missing, share the Space with the person again.";
export const KEEP_WITH_ADD_DEVICE =
	"To keep a device that would lose access, name it with --add-device in the same command.";

/** Who can get access through each Team that the change adds, now and later. */
export const teamLines = (
	{ addedTeams }: Pick<SpaceAccessReview, "addedTeams">,
	names: AccessNames,
) =>
	addedTeams.flatMap(({ teamId, deviceMode, identityIds }) => {
		const people = identityIds.map((id) => nameWithId(names.people, id));
		return section(`People in Team ${nameWithId(names.teams, teamId)}:`, [
			...(people.length > 0 ? people : ["nobody"]),
			LATER_DEVICES[deviceMode],
		]);
	});

/** The devices that keep their own entries next to a new Team or person. */
export const keptOwnLines = ({ keptOwnEntries }: SpaceAccessReview, names: AccessNames): string[] =>
	section(
		"Keeps direct access, so removing a person from a Team doesn't end its access:",
		keptOwnEntries.map(({ deviceId, hasOwnershipRecord }) => {
			const name = nameWithId(names.devices, deviceId);
			return hasOwnershipRecord ? name : `${name}: sign-in required for Team or person access`;
		}),
	);

/** How the devices' own entries change next to a new Team or person. */
const ownEntryLines = (review: SpaceAccessReview, names: AccessNames): string[] => [
	...section(
		"Direct access is removed, because the new Team or person covers the device:",
		review.replacedDeviceIds.map((id) => nameWithId(names.devices, id)),
	),
	...keptOwnLines(review, names),
];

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

const STAYS_OUT =
	"Lost this Space before, and stays without access unless you name it with --add-device:";

/** Whose access a change to one Space gives or ends. `staysOut` is about those it leaves out. */
export function accessLines(
	review: SpaceAccessReview,
	names: AccessNames,
	staysOut = STAYS_OUT,
): string[] {
	const { preview, refusedHere } = review;
	const devices = (ids: readonly string[]) => ids.map((id) => nameWithId(names.devices, id));
	const returning = new Set(preview.returning.map(({ deviceId }) => deviceId));
	return [
		...section("Gets access:", devices(preview.gains.filter((id) => !returning.has(id)))),
		...section("Gets access again:", returningLines(preview.returning, names)),
		...(returning.size > 0 ? [WHOLE_SPACE] : []),
		...section("Loses access:", losesLines(review, names)),
		...section(staysOut, devices(preview.staysRemoved)),
		...section(
			"Is listed, but gets no access, because it is turned off, removed, blocked, or refused by a Team:",
			devices(preview.withoutAccess),
		),
		...section("Can never get access again:", devices(preview.deniedForGood)),
		...section("This device refuses to give access to:", refusedHereLines(refusedHere, names)),
	];
}

const invitationCount = (count: number) =>
	count === 1 ? "1 pending email invitation" : `${count} pending email invitations`;

const MAY_BE_OTHERS =
	"Someone being removed has no device with access, so some of these may be for other people. Send those again.";
const MAY_HAVE_BEEN_OTHERS =
	"Someone removed had no device with access, so some of these may have been for other people. Send those again.";

const MAY_BE_UNFAMILIAR =
	"Someone removed had no device with access, so some of these may be for other people.";

const UNCHECKED_INVITATIONS =
	"The coordinator couldn't check email invitations. Pending ones to this Space may stay open.";

export const INVITATIONS_UNCHECKED =
	"Nothing was saved. The coordinator couldn't check email invitations, and it has to before it removes a person who has no device with access. Run the command again. If this keeps happening, update the coordinator.";

type Invitations = NonNullable<SpaceAccessReview["preview"]["invitations"]>;

/** The addresses of the cancelled invitations, each once, and how many couldn't be listed. */
function addressLines({ cancelled, addresses }: Extract<Invitations, { checked: true }>) {
	if (!addresses) return [];
	const listed = [...new Set(addresses)].map((address) => `  ${shownAddress(address)}`);
	const unlisted = cancelled - addresses.length;
	if (unlisted === 0) return listed;
	const which = unlisted === 1 ? "address of 1" : `addresses of ${unlisted}`;
	return [...listed, `codemem couldn't list the ${which} of them.`];
}

/** The review's list is all that a lost answer leaves, and the save may have cancelled newer ones. */
const LATE = "Invitations created after your review may have been cancelled too.";
const ONLY_LATE = "Invitations created after your review may have been cancelled.";

/** After a save whose answer was lost: what the review listed may have been cancelled. */
export function unansweredInvitationLines(
	invitations: SpaceAccessReview["preview"]["invitations"],
): string[] {
	if (!invitations) return [];
	if (!invitations.checked) return [UNCHECKED_INVITATIONS, LATE];
	const { cancelled, addresses, mayBeOthers } = invitations;
	if (cancelled === 0) return [ONLY_LATE];
	const one = cancelled === 1;
	const which = addresses
		? `${one ? "The invitation" : "Invitations"} to this Space for ${one ? "this address" : "these addresses"}`
		: `${invitationCount(cancelled)} to this Space`;
	return [
		`${which} may have been cancelled. Send ${one ? "it" : "them"} again if needed.`,
		...addressLines(invitations),
		...(mayBeOthers ? [MAY_BE_UNFAMILIAR] : []),
		LATE,
	];
}

/** What a save did, or would do, to the pending email invitations to the Space. */
export function invitationLines(
	invitations: SpaceAccessReview["preview"]["invitations"],
	{ saved = false }: { readonly saved?: boolean } = {},
): string[] {
	if (!invitations) return [];
	// The coordinator refuses this save, which is said instead of asking whether to save.
	if (!invitations.checked) return invitations.mayBeOthers ? [] : [UNCHECKED_INVITATIONS];
	if (invitations.cancelled === 0) return [];
	const count = invitationCount(invitations.cancelled);
	const cancels = saved ? `Cancelled ${count}` : `Saving cancels ${count}`;
	const others = saved ? MAY_HAVE_BEEN_OTHERS : MAY_BE_OTHERS;
	return [
		`${cancels} to this Space.`,
		...addressLines(invitations),
		...(invitations.mayBeOthers ? [others] : []),
	];
}

/** What a change to one Space does. */
export function spaceReviewText(review: SpaceAccessReview, names: AccessNames): string {
	const needsReview = section(
		"Would lose access only because nobody has reviewed it in its Team, so nothing can be saved:",
		reviewLines(review.needsReview, names),
	);
	const changes = [...accessLines(review, names), ...needsReview];
	return [
		...(changes.length > 0 ? changes : ["No access changes."]),
		...invitationLines(review.preview.invitations),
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
