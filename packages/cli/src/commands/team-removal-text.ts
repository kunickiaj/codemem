/** The words for removing a person from a Team. */
import type { OwnEntriesResult, SpaceDevice, TeamMemberRemovalPreview } from "@codemem/core";
import { plain, quotedProject } from "./access-names.js";

type Names = ReadonlyMap<string, string>;
type OwnSpace = NonNullable<TeamMemberRemovalPreview["ownEntries"]>["spaces"][number];

export const withId = (name: string, id: string) =>
	name === id ? plain(id) : `${plain(name)} (${plain(id)})`;

export const spaceName = ({ label, scopeId }: { label: string; scopeId: string }) =>
	withId(label, scopeId);

export const personName = ({ displayName }: { displayName: string }) => plain(displayName);

export const deviceNames = (devices: OwnSpace["devices"]) =>
	devices.map(({ displayName, deviceId }) => withId(displayName, deviceId)).join(", ");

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
	return `${deviceNames([device])} is also recorded as a device of ${ownerNames(device)}. Take it out of ${spaceName(space)} anyway?`;
}

export const PROJECTS_UNCHECKED =
	"This coordinator is older, so the Projects filed in these Spaces weren't checked. Update it to add that check.";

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
			? [`This device refuses ${refusedHere.map(plain).join(", ")}, so ${space} can't be saved`]
			: []),
	];
}

export function removalPreviewText(preview: TeamMemberRemovalPreview): string {
	const { ownEntries, pendingInvitations, devices } = preview;
	const spaces = ownEntries?.spaces ?? [];
	const person = plain(preview.displayName);
	return [
		preview.alreadyRemoved
			? `${person} is already removed from ${plain(preview.teamName)}, but still has access to Spaces.`
			: `Remove ${person} from ${plain(preview.teamName)}`,
		...block(
			"Their devices:",
			devices.map(({ displayName, deviceId }) => withId(displayName, deviceId)),
		),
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
		...block("Projects filed in these Spaces:", spaces.flatMap(projectLines)),
		...block("Also changes:", spaces.flatMap(othersLines)),
		...block(
			"Nobody knows who owns these devices. If one is theirs, take it out with domain access:",
			(ownEntries?.withoutOwner ?? []).map(
				({ displayName, deviceId, scopeIds }) =>
					`${withId(displayName, deviceId)} in ${scopeIds.map(plain).join(", ")}`,
			),
		),
		...block(
			"Archived Spaces can't be checked. Check who has access before you use one again:",
			(ownEntries?.archivedSpaces ?? []).map(spaceName),
		),
		...block(
			"Invitations to this Team that nobody has used yet:",
			pendingInvitations.map(({ inviteId, expiresAt }) => `${plain(inviteId)}, until ${expiresAt}`),
		),
	].join("\n\n");
}

const PROBLEMS: Record<string, string> = {
	audience_plan_changed: "the change would now do more than you were shown",
	audience_revision_conflict: "somebody else changed the Space",
	audience_projects_changed: "the Projects filed in the Space changed. Review them again",
	codemem_update_required: "update codemem on this device",
	coordinator_unavailable: "the coordinator didn't answer",
	outcome_unknown: "the coordinator didn't answer",
	device_owner_changed:
		"a device in this Space may have a new owner. Run the command again to see it",
	device_refused_here: "this device refuses another device that would get access",
	device_needs_review:
		"another device in the Space would lose access, because nobody has reviewed it in its Team",
};

const entryLine = ({ scopeId, deviceId }: SpaceDevice, spaces: Names) =>
	`  ${plain(deviceId)} in ${withId(spaces.get(scopeId) ?? scopeId, scopeId)}`;

/** `kept` lists choices. Recording the removal can still have ended such a device's access. */
export const keptText = ({ kept }: OwnEntriesResult, spaces: Names) =>
	[
		"Not taken out, as you chose:",
		...kept.map((entry) => entryLine(entry, spaces)),
		"The removal from the Team can still end their access. Check each Space with: codemem coordinator domain access",
	].join("\n");

/** What an incomplete removal left open. */
export function incompleteText(result: OwnEntriesResult | null, spaces: Names): string {
	if (!result) return "their devices' own access to Spaces wasn't checked.";
	const lines = result.remaining.map((entry) => {
		const why = entry.problem ? `: ${PROBLEMS[entry.problem] ?? plain(entry.problem)}` : "";
		return `${entryLine(entry, spaces)}${why}`;
	});
	const left = ["these devices may still have access:", ...lines].join("\n");
	const unchecked = "the Spaces couldn't be read again to check that no access is left.";
	if (lines.length === 0) return unchecked;
	return result.checked ? left : `${unchecked} At least ${left}`;
}
