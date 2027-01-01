/** The words for removing a person from a Team. */
import type {
	EmailInvitations,
	EndedTeamAccess,
	OwnEntriesResult,
	SpaceDevice,
	TeamAccess,
	TeamMemberRemovalPreview,
} from "@codemem/core";
import { plain, quotedProject } from "./access-names.js";

type Names = ReadonlyMap<string, string>;
type OwnSpace = NonNullable<TeamMemberRemovalPreview["ownEntries"]>["spaces"][number];

export const withId = (name: string, id: string) =>
	name === id ? plain(id) : `${plain(name)} (${plain(id)})`;

export const spaceName = ({ label, scopeId }: { label: string; scopeId: string }) =>
	withId(label, scopeId);

export const personName = ({ displayName }: { displayName: string }) => plain(displayName);

export const deviceNames = (
	devices: readonly { readonly displayName: string; readonly deviceId: string }[],
) => devices.map(({ displayName, deviceId }) => withId(displayName, deviceId)).join(", ");

const block = (title: string, lines: readonly string[]) =>
	lines.length > 0 ? [[title, ...lines.map((line) => `  ${line}`)].join("\n")] : [];

const ownerNames = ({ otherOwners }: OwnSpace["devices"][number]) =>
	otherOwners.map(({ displayName, identityId }) => withId(displayName, identityId)).join(", ");

/** The question about a device that may not be the person's, or null. */
export function disputedQuestion(
	device: OwnSpace["devices"][number],
	space: OwnSpace,
): string | null {
	if (device.otherOwners.length === 0) return null;
	return `${deviceNames([device])} is also recorded as a device of ${ownerNames(device)}. Remove its direct access to ${spaceName(space)} anyway?`;
}

export const PROJECTS_UNCHECKED =
	"This coordinator is older, so the Projects in these Spaces weren't checked. Update it to add that check.";

/** What the devices receive in a Space, or nothing when its Projects weren't listed. */
export function projectLines({ projects, ...space }: OwnSpace): string[] {
	if (projects === null) return [];
	if (projects.length === 0) return [`${spaceName(space)}: no Projects`];
	return [`${spaceName(space)}:`, ...projects.map((project) => `  ${quotedProject(project)}`)];
}

/** Others who get or lose access when the person's devices are taken out. */
export function othersLines({
	label,
	scopeId,
	devices,
	gains,
	loses,
	refusedHere,
}: OwnSpace): string[] {
	const theirs = new Set(devices.map(({ deviceId }) => deviceId));
	const others = loses.filter((deviceId) => !theirs.has(deviceId));
	const space = spaceName({ label, scopeId });
	return [
		...(others.length > 0 ? [`${others.map(plain).join(", ")} also loses access to ${space}`] : []),
		...(gains.length > 0 ? [`${gains.map(plain).join(", ")} gets access to ${space}`] : []),
		...(refusedHere.length > 0
			? [
					`This device refuses to give ${refusedHere.map(plain).join(", ")} access, so ${space} can't be saved`,
				]
			: []),
	];
}

/** Why another entry of the Space doesn't keep a device's access. */
const LOST: Record<string, string> = {
	device_refused: "it is removed, blocked or denied",
	device_excluded: "a Team excludes it",
	device_not_reviewed: "a Team hasn't reviewed it",
	device_changed: "its key or owner has changed since it was added",
	device_key_unverified: "its stored key doesn't match",
	device_not_enrolled: "it is no longer enrolled",
	ownership_unverified: "it has no matching ownership record",
	team_choice_changed: "its key or owner has changed since a Team reviewed it",
	team_unavailable: "a Team in the Space can't be read",
};
const whyLost = (problems: readonly string[]) =>
	problems.map((problem) => LOST[problem] ?? plain(problem)).join(", ");

/** What the coordinator ends by itself when it records the removal. */
function teamAccessBlocks({ spaces, lost, ended, ...access }: TeamAccess): string[] {
	const inSpaces = (kind: "ends" | "throughOthers") =>
		spaces
			.filter((space) => space[kind].length > 0)
			.map((space) => `${spaceName(space)}: ${deviceNames(space[kind])}`);
	// A device that may keep access isn't one of the certain losses.
	const more = ended - lost.length - spaces.flatMap(({ ends }) => ends).length;
	return [
		...block("Loses access, because only the Team gives it:", inSpaces("ends")),
		...block(
			"Loses access, even if you keep its direct access. To keep one, fix this first:",
			lost.map((loss) => `${deviceNames([loss])} in ${spaceName(loss)}: ${whyLost(loss.problems)}`),
		),
		...block(
			access.otherTeamsKeep
				? "Keeps access, because another Team gives it:"
				: "May keep access, because the Space is shared with another Team:",
			inSpaces("throughOthers"),
		),
		...(more > 0
			? [
					`Access also ends in ${more} more ${more === 1 ? "case" : "cases"}. The coordinator doesn't say which. A device that may keep access can be one of them.`,
				]
			: []),
		...block(
			"Is also shared with them directly, and stays so. To end it, use domain access --remove-person:",
			access.sharedDirectly.map(spaceName),
		),
	];
}

const emailInvitations = (count: number) =>
	`${count} email ${count === 1 ? "invitation" : "invitations"}`;
const toSpaces = (count: number) =>
	`${emailInvitations(count)} to ${count === 1 ? "a Space" : "Spaces"}`;

type EmailInvitationCounts = Extract<EmailInvitations, { checked: true }>;

/** Nothing when the coordinator found none. */
function countedInvitations(
	{ cancelled, spacesOpen }: EmailInvitationCounts,
	person: string,
): string[] {
	const open =
		spacesOpen > 0 ? [`${toSpaces(spacesOpen)} ${spacesOpen === 1 ? "stays" : "stay"} open.`] : [];
	if (cancelled > 0) {
		// Only an older coordinator leaves Space invitations open.
		const others = spacesOpen > 0 ? "other Teams" : "Spaces and other Teams";
		return [
			`${emailInvitations(cancelled)} for ${person} will be cancelled, including any to ${others}.`,
			...open,
		];
	}
	return spacesOpen > 0 ? [`No email invitations for ${person} will be cancelled.`, ...open] : [];
}

/** What the removal does with invitations that name the person by email, if there is anything to say. */
function emailInvitationsBlock(preview: TeamMemberRemovalPreview): string[] {
	const { emailInvitations: invitations, canInviteByEmail } = preview;
	const person = personName(preview);
	if (!invitations) return [];
	if (!invitations.checked)
		return [
			`The coordinator couldn't check email invitations for ${person}. Pending ones may stay open.`,
		];
	const lines = [
		...countedInvitations(invitations, person),
		...(canInviteByEmail
			? [`An invitation to an address that isn't connected to ${person}'s account stays open.`]
			: []),
	];
	return lines.length > 0 ? [lines.join("\n")] : [];
}

/** The numbers after the removal, which can differ from the preview. Null when there were none. */
export function emailInvitationsDone({
	cancelled,
	spacesOpen,
}: EmailInvitationCounts): string | null {
	if (cancelled === 0 && spacesOpen === 0) return null;
	const open =
		spacesOpen > 0
			? `\n${toSpaces(spacesOpen)} ${spacesOpen === 1 ? "is" : "are"} still open.`
			: "";
	return `Email invitations cancelled: ${cancelled}${open}`;
}

export const emailInvitationsUnchecked = (person: string) =>
	`The coordinator couldn't check email invitations for ${person}. Pending ones may still be open. Run this command again to check them.`;

function removalTitle(preview: TeamMemberRemovalPreview): string {
	const { alreadyRemoved, ownEntries, teamAccess } = preview;
	const person = personName(preview);
	const team = plain(preview.teamName);
	if (!alreadyRemoved) return `Remove ${person} from ${team}`;
	const hasAccess =
		ownEntries?.spaces.length || teamAccess?.ended || teamAccess?.sharedDirectly.length;
	if (hasAccess)
		return `${person} is already removed from ${team}, but some Spaces are still shared with them or their devices.`;
	const has = preview.emailInvitations?.checked === false ? "may still have" : "still has";
	return `${person} is already removed from ${team}, but ${has} pending email invitations.`;
}

export function removalPreviewText(preview: TeamMemberRemovalPreview): string {
	const { ownEntries, pendingInvitations, devices } = preview;
	const spaces = ownEntries?.spaces ?? [];
	return [
		removalTitle(preview),
		...block(
			"Their devices:",
			devices.map(({ displayName, deviceId }) => withId(displayName, deviceId)),
		),
		...(preview.teamAccess ? teamAccessBlocks(preview.teamAccess) : []),
		...block(
			"Has access to Spaces with this Team's Projects:",
			spaces
				.filter((space) => space.holdsTeamProjects)
				.map((space) => `${spaceName(space)}: ${deviceNames(space.devices)}`),
		),
		...block(
			"Has access to other Spaces:",
			spaces
				.filter((space) => !space.holdsTeamProjects)
				.map((space) => `${spaceName(space)}: ${deviceNames(space.devices)}`),
		),
		...block("Projects in these Spaces:", spaces.flatMap(projectLines)),
		...block("Also changes:", spaces.flatMap(othersLines)),
		...block(
			"Devices with no known owner. If one is theirs, remove it with domain access:",
			(ownEntries?.withoutOwner ?? []).map(
				({ displayName, deviceId, scopeIds }) =>
					`${withId(displayName, deviceId)} in ${scopeIds.map(plain).join(", ")}`,
			),
		),
		...block(
			"Archived Spaces can't be checked. Check who has access before you use one again:",
			(ownEntries?.archivedSpaces ?? []).map(spaceName),
		),
		...emailInvitationsBlock(preview),
		...block(
			"Invitation links to this Team that nobody has used yet. Revoke any that they could use to rejoin:",
			pendingInvitations.map(({ inviteId, expiresAt }) => `${plain(inviteId)}, until ${expiresAt}`),
		),
	].join("\n\n");
}

const PROBLEMS: Record<string, string> = {
	audience_plan_changed: "the change would now do more than you were shown",
	audience_revision_conflict: "somebody else changed the Space",
	audience_projects_changed: "the Projects in the Space changed. Review them again",
	codemem_update_required: "update codemem on this device",
	coordinator_unavailable: "the coordinator didn't answer",
	rate_limited: "the coordinator took no more requests. Wait about a minute",
	outcome_unknown: "the coordinator didn't answer",
	device_owner_changed:
		"a device in this Space may have a new owner. Run the command again to see it",
	device_refused_here: "this device refuses another device that would get access",
	device_needs_review:
		"another device in the Space would lose access, because nobody has reviewed it in its Team",
};

const entryLine = ({ scopeId, deviceId }: SpaceDevice, spaces: Names) =>
	`  ${plain(deviceId)} in ${withId(spaces.get(scopeId) ?? scopeId, scopeId)}`;

export const keptText = ({ kept }: OwnEntriesResult, spaces: Names) =>
	["Direct access kept, as you chose:", ...kept.map((entry) => entryLine(entry, spaces))].join(
		"\n",
	);

export const stillListedText = (entries: readonly SpaceDevice[], spaces: Names) =>
	[
		"The coordinator couldn't save that you kept this access, so codemem sync doctor still lists it:",
		...entries.map((entry) => entryLine(entry, spaces)),
	].join("\n");

const CHECK_ACCESS = "Check each Space with: codemem coordinator domain access";

/** What the removal ended through the Team, and which devices lost access although they were kept. */
export function teamAccessText(
	ended: EndedTeamAccess | null,
	kept: readonly SpaceDevice[],
	spaces: Names,
): string {
	if (!ended) return `The coordinator didn't say which access the removal ended. ${CHECK_ACCESS}`;
	const lost = ended.lost.filter((loss) =>
		kept.some((entry) => entry.scopeId === loss.scopeId && entry.deviceId === loss.deviceId),
	);
	return [
		`Access that ended through the Team: ${ended.ended}`,
		...(lost.length > 0 ? ["Lost access, although you kept its direct access:"] : []),
		...lost.map((loss) => `${entryLine(loss, spaces)}: ${whyLost(loss.problems)}`),
		...(ended.isTruncated ? [`There may be more. ${CHECK_ACCESS}`] : []),
	].join("\n");
}

function counted(entries: readonly SpaceDevice[], key: keyof SpaceDevice, noun: string) {
	const total = new Set(entries.map((entry) => entry[key])).size;
	return `${total} ${noun}${total === 1 ? "" : "s"}`;
}

/** What an incomplete removal left open. */
export function incompleteText(result: OwnEntriesResult | null, spaces: Names): string {
	if (!result) return "their devices' own access to Spaces wasn't checked.";
	const lines = result.remaining.map((entry) => {
		const why = entry.problem ? `: ${PROBLEMS[entry.problem] ?? plain(entry.problem)}` : "";
		return `${entryLine(entry, spaces)}${why}`;
	});
	const title = result.checked
		? `${counted(result.remaining, "deviceId", "device")} may still have access in ${counted(result.remaining, "scopeId", "Space")}:`
		: "these devices may still have access:";
	const left = [title, ...lines].join("\n");
	const unchecked = "the Spaces couldn't be read again to check that no access is left.";
	if (lines.length === 0) return unchecked;
	return result.checked ? left : `${unchecked} At least ${left}`;
}
