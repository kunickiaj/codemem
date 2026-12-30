/** The words for the preview of an adoption. */
import type { AdoptionPreviewAnswer } from "@codemem/core";

type Stop = AdoptionPreviewAnswer["stops"][number];
type Space = AdoptionPreviewAnswer["spaces"][number];
type Team = AdoptionPreviewAnswer["teams"][number];

/** Display names by ID. An ID without one is shown as it is. */
export interface AdoptionNames {
	readonly devices: ReadonlyMap<string, string>;
	readonly spaces: ReadonlyMap<string, string>;
	readonly teams: ReadonlyMap<string, string>;
	readonly people: ReadonlyMap<string, string>;
	/** The coordinator ID that each Space has now. */
	readonly spaceCoordinators: ReadonlyMap<string, string | null>;
}

export const plain = (value: string) =>
	value.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ").trim() || "(no name)";

/** The name, with the ID when another one has the same name. */
export function nameOf(names: ReadonlyMap<string, string>, id = ""): string {
	const name = names.get(id);
	if (!name) return plain(id);
	const shared = [...names.values()].filter((other) => other === name).length > 1;
	return shared ? `${plain(name)} (${plain(id)})` : plain(name);
}
const quoted = (names: ReadonlyMap<string, string>, id?: string) => `"${nameOf(names, id)}"`;

const listed = (names: ReadonlyMap<string, string>, ids: readonly string[]) =>
	ids.map((id) => nameOf(names, id)).join(", ");

const UNDECIDED: Record<string, (team: string) => string> = {
	not_reviewed: (team) =>
		`nobody has reviewed it in ${team}. Include or exclude it in the Team's device review`,
	ending_unfinished: () =>
		"an admin took it away and the coordinator hasn't confirmed that yet. Let the admin device sync, then try again",
	team_held: (team) => `${team} is on hold. Finish its recovery or setup first`,
	team_in_conflict: (team) => `${team} is connected to more than one group`,
};

const teamsText = (names: AdoptionNames, teamIds: readonly string[] = []) =>
	teamIds.length === 0
		? "its Team"
		: `Team ${teamIds.map((id) => quoted(names.teams, id)).join(", Team ")}`;

function undecidedText(stop: Stop, names: AdoptionNames): string {
	const { reason = "" } = stop;
	const why = Object.hasOwn(UNDECIDED, reason)
		? UNDECIDED[reason]?.(teamsText(names, stop.teamIds))
		: `of a reason that this version doesn't know (${plain(reason)})`;
	return `${nameOf(names.devices, stop.deviceId)} still has access to ${quoted(names.spaces, stop.scopeId)}, but ${why}.`;
}

/** Why `team connect` refuses a Team that isn't connected to a group. */
export type ConnectRefusal = "several_groups" | "this_group" | { readonly otherGroupId: string };

interface StopContext {
	readonly names: AdoptionNames;
	readonly preview: AdoptionPreviewAnswer;
	/** By Team ID. A Team without one gets the connect command. */
	readonly refusals: ReadonlyMap<string, ConnectRefusal>;
}

const STOPS: Record<string, (stop: Stop, context: StopContext) => string> = {
	coordinator_without_id: () =>
		"The coordinator has no ID in its configuration. Set the URL that the devices use as its ID, then restart it.",
	no_export: () => "No admin device's refusals were sent.",
	space_without_coordinator: ({ scopeId = "" }, { names, preview }) =>
		`${quoted(names.spaces, scopeId)} has no coordinator ID. Run: codemem coordinator domain fill-coordinator-id ${shellWord(preview.groupId)} ${shellWord(scopeId)}`,
	space_of_other_coordinator: ({ scopeId = "" }, { names }) =>
		`${quoted(names.spaces, scopeId)} has the ID of another coordinator: ${plain(names.spaceCoordinators.get(scopeId) ?? "unknown")}.`,
	exported_for_other_coordinator: (stop, { names, preview }) =>
		`${nameOf(names.devices, stop.exportedByDeviceId)} reaches the coordinator at ${plain(stop.coordinatorId ?? "")}, but the coordinator's ID is ${plain(preview.coordinatorId ?? "")}. Correct the ID, or sync_coordinator_url on that device.`,
	spaces_not_checked: ({ exportedByDeviceId, scopeIds = [], count = 0 }, { names }) => {
		const others = count - scopeIds.length;
		const more = others > 0 ? ` and ${others} more` : "";
		const spaces = scopeIds.map((id) => quoted(names.spaces, id)).join(", ");
		return `The file of ${nameOf(names.devices, exportedByDeviceId)} doesn't cover ${spaces}${more}. Export it again on that device.`;
	},
	access_undecided: (stop, { names }) => undecidedText(stop, names),
	device_key_unverified: (stop, { names }) =>
		`${nameOf(names.devices, stop.deviceId)} has access to ${quoted(names.spaces, stop.scopeId)}, but its stored key details don't match its key. Enroll the device again.`,
	team_held: ({ teamId }, { names }) =>
		`Team ${quoted(names.teams, teamId)} is on hold until its recovery is verified.`,
	team_quarantined: ({ teamId }, { names }) =>
		`Team ${quoted(names.teams, teamId)} has to be set up again.`,
	team_in_conflict: ({ teamId }, { names }) =>
		`Team ${quoted(names.teams, teamId)} is connected to more than one group.`,
	team_not_bound: ({ teamId = "" }, context) =>
		`Team ${quoted(context.names.teams, teamId)} refuses devices permanently, but the coordinator doesn't have it in this group. ${connectAdvice(teamId, context, "Run:")}`,
	too_large: (stop) =>
		`The group has ${stop.count ?? "too many"} ${plain(stop.what ?? "records")}. An adoption can handle ${stop.limit ?? "fewer"}.`,
};

/** An ID as one word of a command. Shells differ in how they escape a quote, so one is left out. */
function shellWord(id: string): string {
	if (/^[\w./:@][\w./:@-]*$/u.test(id)) return id;
	return /^-|['\\]/u.test(id) || plain(id) !== id ? "<ID>" : `'${id}'`;
}

const connectCommand = (teamId: string, groupId: string) =>
	`codemem coordinator team connect ${shellWord(teamId)} ${shellWord(groupId)}`;

const REFUSED = "`codemem coordinator team connect` refuses this Team, because";

const REFUSALS: Record<
	Extract<ConnectRefusal, string>,
	(teamId: string, groupId: string) => string
> = {
	several_groups: (teamId, groupId) =>
		`${REFUSED} more than one group has invited people to it. Revoking invitations doesn't change that. Only the coordinator's admin route can connect it (POST /v1/admin/team-group-bindings with team_id ${shellWord(teamId)} and group_id ${shellWord(groupId)}). Connecting can't be undone and can give invited people access. Then revoke the other groups' invitations. See "Team group bindings" in docs/cloudflare-coordinator-deployment.md.`,
	this_group: (teamId, groupId) =>
		`${REFUSED} this group has already invited people to it. A new invitation connects it, which can give invited people access. Start with: codemem coordinator invitation create --team ${shellWord(teamId)} --group ${shellWord(groupId)} --review`,
};

function refusalText(refusal: ConnectRefusal, teamId: string, groupId: string): string {
	if (typeof refusal === "string") return REFUSALS[refusal](teamId, groupId);
	return `${REFUSED} it is connected to the group ${shellWord(refusal.otherGroupId)}. That can't be changed, so it can't be connected to this group.`;
}

/** The connect command after `lead`, or what to do when that command refuses the Team. */
function connectAdvice(teamId: string, { preview, refusals }: StopContext, lead: string): string {
	const refusal = refusals.get(teamId);
	if (refusal) return refusalText(refusal, teamId, preview.groupId);
	return `${lead} ${connectCommand(teamId, preview.groupId)}`;
}

/** How a Team gets a roster. A Team with a stop has to be settled first. */
function connectHint({ teamId, withoutRoster }: Team, context: StopContext): string[] {
	if (withoutRoster !== "not_bound" || context.preview.stops.some((stop) => stop.teamId === teamId))
		return [];
	return [`  ${connectAdvice(teamId, context, "To connect it first, run:")}`];
}

const stopText = (stop: Stop, context: StopContext) =>
	(Object.hasOwn(STOPS, stop.kind) ? STOPS[stop.kind]?.(stop, context) : undefined) ??
	`Something that this version doesn't know (${plain(stop.kind)}). Update codemem on this device.`;

/** With one wrong ID in the coordinator's configuration, every Space seems to be foreign. */
function wrongIdHint({ names, preview }: StopContext): string[] {
	const foreign = preview.stops.filter(({ kind }) => kind === "space_of_other_coordinator");
	const ids = new Set(foreign.map(({ scopeId = "" }) => names.spaceCoordinators.get(scopeId)));
	if (foreign.length === 0 || foreign.length < preview.spaces.length || ids.size !== 1) return [];
	return [
		`Every Space has the same other ID, so the coordinator's own ID (${plain(preview.coordinatorId ?? "")}) is probably wrong.`,
	];
}

function stopLines(context: StopContext): string[] {
	const { stops } = context.preview;
	if (stops.length === 0) return ["Nothing stops the adoption."];
	const count = stops.length === 1 ? "One thing stops" : `${stops.length} things stop`;
	const fills = stops.some(({ kind }) => kind === "space_without_coordinator");
	return [
		`${count} the adoption:`,
		...stops.map((stop) => `  - ${stopText(stop, context)}`),
		...wrongIdHint(context).map((hint) => `  ${hint}`),
		...(fills
			? [
					"  A filled-in ID can be taken out again only before the adoption, and only when every device has synced once on 0.47 or newer.",
				]
			: []),
	];
}

const ENDINGS: Record<string, string> = {
	refused_by_coordinator: "removed, blocked or denied on the coordinator",
	not_enrolled: "no longer enrolled",
	membership_out_of_date: "its access is out of date and gives it nothing now either",
	left_out_by_recovery: "excluded when the Team was recovered",
	left_out_by_setup: "excluded when the Team was set up",
	excluded: "excluded by an admin",
	person_removed: "its person was removed from the Team",
	no_other_access: "its Team doesn't give it this Space",
};

function spaceLines(space: Space, names: AdoptionNames): string[] {
	const keeps = space.entries.map((entry) => ("deviceId" in entry ? entry.deviceId : ""));
	const lines = [
		`Space ${quoted(names.spaces, space.scopeId)}`,
		`  Keeps access: ${listed(names.devices, keeps) || "no device"}`,
	];
	if (space.endings.length > 0) lines.push("  Loses access permanently:");
	for (const { deviceId, reason, teamIds } of space.endings) {
		const why = Object.hasOwn(ENDINGS, reason) ? ENDINGS[reason] : plain(reason);
		const by = teamIds.length > 0 ? ` (${teamsText(names, teamIds)})` : "";
		lines.push(`    ${nameOf(names.devices, deviceId)}: ${why}${by}`);
	}
	if (space.deniedForGood.length > 0)
		lines.push(`  Can never get access: ${listed(names.devices, space.deniedForGood)}`);
	if (space.waitingForReview.length > 0)
		lines.push(
			`  Without access, waiting for a review: ${listed(names.devices, space.waitingForReview)}`,
		);
	return lines;
}

const WITHOUT_ROSTER: Record<string, string> = {
	no_records: "no admin device has records of it",
	not_active: "it isn't active",
	not_bound: "the coordinator doesn't have it in this group",
};
const LEFT_OFF: Record<string, string> = {
	no_ownership_record: "the coordinator has no ownership record for them",
	removal_not_recorded:
		"removed on an admin device, but not on the coordinator. `group adopt` asks to record that first",
};

const DEVICE_MODES = {
	person_all_devices: "every device of these people, unless an admin excluded it",
	reviewed_allowlist: "only those that an admin includes",
};

function rosterLines(contents: NonNullable<Team["contents"]>, names: AdoptionNames): string[] {
	const { deviceMode, memberIdentityIds, deviceChoices } = contents;
	const chosen = (decision: string) =>
		deviceChoices.filter((choice) => choice.decision === decision).map(({ deviceId }) => deviceId);
	const [included, excluded] = [chosen("included"), chosen("excluded")];
	const lines = [
		`  On its roster: ${listed(names.people, memberIdentityIds) || "nobody"}`,
		`  Its devices: ${DEVICE_MODES[deviceMode]}`,
	];
	if (included.length > 0) lines.push(`  Included by an admin: ${listed(names.devices, included)}`);
	if (excluded.length > 0) lines.push(`  Excluded by an admin: ${listed(names.devices, excluded)}`);
	return lines;
}

function teamLines(team: Team, names: AdoptionNames): string[] {
	const lines = [`Team ${quoted(names.teams, team.teamId)}`];
	if (team.contents) lines.push(...rosterLines(team.contents, names));
	else {
		const why = team.withoutRoster ?? "";
		lines.push(`  Gets no roster: ${WITHOUT_ROSTER[why] ?? plain(why)}`);
	}
	for (const { identityId, reason } of team.peopleLeftOff)
		lines.push(
			`  Not on its roster yet: ${nameOf(names.people, identityId)}, ${LEFT_OFF[reason] ?? plain(reason)}`,
		);
	if (team.reviewsLeftOff.length > 0)
		lines.push(
			`  Reviews that can't be stored yet: ${listed(names.devices, team.reviewsLeftOff)}. The coordinator can't tie these devices to a person`,
		);
	if (team.deniedForGood.length > 0)
		lines.push(`  Refuses permanently: ${listed(names.devices, team.deniedForGood)}`);
	return lines;
}

/** Devices that keep access and that a person's removal wouldn't find on the coordinator. */
function withoutOwner({ spaces }: AdoptionPreviewAnswer): string[] {
	const entries = spaces.flatMap((space) => space.entries);
	return [
		...new Set(
			entries.flatMap((entry) =>
				entry.kind === "device" && entry.ownershipBindingId === null ? [entry.deviceId] : [],
			),
		),
	];
}

/** Each block of lines is about one thing. */
export function adoptionPreviewText(
	preview: AdoptionPreviewAnswer,
	names: AdoptionNames,
	refusals: ReadonlyMap<string, ConnectRefusal> = new Map(),
): string {
	const context = { preview, names, refusals };
	const unowned = withoutOwner(preview);
	const notes = [
		...(unowned.length > 0
			? [
					`Without an ownership record on the coordinator: ${listed(names.devices, unowned)}. They keep their access.`,
				]
			: []),
		...(preview.archivedSpaces > 0
			? [`Archived Spaces, which can't be restored after the adoption: ${preview.archivedSpaces}`]
			: []),
	];
	return [
		stopLines(context),
		...preview.spaces.map((space) => spaceLines(space, names)),
		...preview.teams.map((team) => [...teamLines(team, names), ...connectHint(team, context)]),
		notes,
	]
		.filter((lines) => lines.length > 0)
		.map((lines) => lines.join("\n"))
		.join("\n\n");
}
