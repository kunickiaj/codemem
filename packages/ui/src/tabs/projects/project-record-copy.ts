/** The approved Projects tab copy for coordinator records (ADR 0009 slices 4 and 5). */
import type {
	KeptLocalProject,
	ProjectRecordPreview,
	SplitReviewItem,
} from "../../lib/api/project-records";

export type ChangeKind = "move" | "add" | "stop";

export const memoryCount = (count: number | null) => {
	if (count === null) return "not counted";
	return count === 1 ? "1 memory" : `${count} memories`;
};

const nameOf = (device: { device_id: string; name: string | null }) =>
	device.name ?? device.device_id;

export const KEPT_LOCAL_TITLE = "New memories stay on this device";

const projectOverride = (project: string) =>
	`set CODEMEM_PROJECT to “${project}” where you work on it.`;

function chooseSpaceStep(item: KeptLocalProject, canChoose: boolean): string {
	const choose = canChoose ? "Choose its Space" : "An admin chooses its Space";
	if (item.remote) return `${choose} and ${canChoose ? "approve" : "approves"} ${item.remote}.`;
	return canChoose ? `${choose} to share them.` : `${choose}.`;
}

function firstRecordStep(item: KeptLocalProject, canChoose: boolean): string {
	const step = chooseSpaceStep(item, canChoose);
	if (item.name_source !== "folder") return step;
	return `${step} Its name comes from a folder, so also ${projectOverride(item.project_name)}`;
}

/** What to do so a kept-local Project's new memories are shared again. */
export function keptLocalStep(item: KeptLocalProject, canChoose: boolean): string {
	switch (item.reason) {
		case "no_record":
			return firstRecordStep(item, canChoose);
		case "remote_not_approved":
			return `${canChoose ? "Choose Space to approve" : "An admin approves"} ${item.remote ?? "this checkout's remote"}.`;
		case "folder_name":
			return `To share them, ${projectOverride(item.project_name)}`;
		case "no_access":
			return "An admin gives this device access to its Space.";
		case "groups_disagree":
			return "An admin files it in one Space in every group.";
	}
}

/**
 * The row's step, given the listed record. The report only knows the record this device had cached,
 * so a newer one may already cover part of the reason.
 */
export function keptLocalRowStep(
	item: KeptLocalProject,
	record: { approved_remotes: string[] } | null,
	canChoose: boolean,
): string {
	const settledByRecord = item.reason === "no_record" || item.reason === "remote_not_approved";
	if (!record || !settledByRecord) return keptLocalStep(item, canChoose);
	if (item.remote && !record.approved_remotes.includes(item.remote))
		return keptLocalStep({ ...item, reason: "remote_not_approved" }, canChoose);
	if (item.name_source === "folder")
		return keptLocalStep({ ...item, reason: "folder_name" }, canChoose);
	return "This device applies the change at its next sync.";
}

/** Health's line for the kept-local Projects. */
export function keptLocalSummary(items: readonly KeptLocalProject[]): string {
	const [first, second] = items;
	if (!first) return "";
	if (!second)
		return `New memories of ${first.project_name} stay on this device. ${keptLocalStep(first, false)}`;
	const more = items.length > 2 ? ` +${items.length - 2} more` : "";
	return `New memories of ${items.length} Projects stay on this device: ${first.project_name}, ${second.project_name}${more}.`;
}

export function changeKind(preview: ProjectRecordPreview): ChangeKind {
	if (preview.proposed.scope_id === null) return "stop";
	return preview.current ? "move" : "add";
}

export function previewTitle(kind: ChangeKind, project: string, space: string): string {
	if (kind === "stop") return `Stop sharing ${project}?`;
	return kind === "move" ? `Move ${project} to ${space}?` : `Add ${project} to ${space}?`;
}

export function confirmLabel(kind: ChangeKind, project: string): string {
	if (kind === "stop") return `Stop sharing ${project}`;
	return kind === "move" ? `Move ${project}` : `Add ${project}`;
}

export function appliedMessage(kind: ChangeKind, project: string, space: string): string {
	if (kind === "stop") return `${project} is no longer shared`;
	return kind === "move" ? `${project} moved to ${space}` : `${project} added to ${space}`;
}

export const SPLIT_PROJECTS_HEADING = "Split Projects";

/** Shown in the Space column for a shared Project that no coordinator record names. */
export const NO_SPACE_CHOSEN = "No Space chosen";

/** Why the listed Projects stopped syncing, or null when every one of them has a Space. */
export function pausedSharingNote(paused: number, admin: boolean): string | null {
	if (paused === 0) return null;
	const projects = paused === 1 ? "1 Project has" : `${paused} Projects have`;
	const next = admin ? "Choose a Space to resume." : "A coordinator admin can choose one.";
	return `Sharing is paused. ${projects} no Space chosen, so memories don't sync. ${next}`;
}

export const unknownRemoteRow = (memories: number) => `Unknown remote · ${memoryCount(memories)}`;

/** The summary over a Split Projects item's remotes, with its memories that have none. */
export function remoteDetailsSummary(unknownRemoteMemories: number): string {
	if (unknownRemoteMemories === 0) return "Remote details";
	return `Remote details · ${memoryCount(unknownRemoteMemories)} without a Git remote`;
}

/** What the Split Projects list leaves out, or null when it counts every memory. */
export const notCountedNote = (unreadable: number) =>
	unreadable > 0 ? `Not counted: ${memoryCount(unreadable)} this device can't read` : null;

/** A Split Projects item's Spaces, remotes and suggestion, as the row lists them. */
export function splitItemLines(item: SplitReviewItem, label: (scopeId: string) => string) {
	const suggested = item.suggested_scope_id;
	return {
		spaces: item.spaces.map((space) => `${label(space.scope_id)} · ${memoryCount(space.memories)}`),
		remotes: item.remotes.map((entry) =>
			entry.remote === null
				? unknownRemoteRow(entry.memories)
				: `${entry.remote} · ${memoryCount(entry.memories)}`,
		),
		suggestion: suggested ? `Suggested Space: ${label(suggested)}` : null,
	};
}

export const unchangedMessage = (project: string, space: string) =>
	`${project} is already in ${space}`;

export const CONFLICT_MESSAGE = (project: string) =>
	`${project} changed since the preview. Preview again.`;

export const accessChangedMessage = (project: string) =>
	`Access to ${project} changed since the preview. Preview again.`;

export const unverifiedMessage = (project: string) =>
	`Can't confirm who would receive ${project}. Preview again for details.`;

export const unconfirmedMessage = (project: string) =>
	`Couldn't confirm whether the change to ${project} was saved. Check the Space column.`;

export const COORDINATOR_OUTDATED_MESSAGE =
	"Update the coordinator before changing a Project's Space.";

export const UPDATE_REQUIRED_MESSAGE =
	"Update codemem before changing a Project's Space. The coordinator manages access.";

export const UNREACHABLE_MESSAGE = "Can't reach the coordinator. Try again.";

/** The note beside the Space column when a member can't change Spaces. */
export const MEMBER_SPACE_NOTE = "Only a coordinator admin can change a Project's Space.";

/** The note beside the Space column when the Spaces shown are a cached copy. */
export const STALE_SPACE_NOTE = "Can't reach the coordinator. Reload to update Spaces.";

export const spaceGoneMessage = (space: string) =>
	`${space} no longer exists. Choose another Space.`;

export function olderClientMessage(preview: ProjectRecordPreview): string {
	return `Waiting for ${[...new Set(preview.older_clients.map(nameOf))].join(", ")} to update`;
}

/** Shown when the coordinator waits for a device that the preview can't name. */
export const UNNAMED_OLDER_CLIENT_MESSAGE =
	"The coordinator is waiting for a device to update or leave the Space.";

export interface PreviewSection {
	heading: string;
	rows: string[];
}

function deviceRows(preview: ProjectRecordPreview, access: "gains" | "loses"): string[] {
	return preview.devices
		.filter((device) => device.access === access)
		.map((device) => `${nameOf(device)} · ${memoryCount(device.memories)}`);
}

const accessText = (access: "gains" | "loses") =>
	access === "gains" ? "gains access" : "loses access";

function teamRows(preview: ProjectRecordPreview): string[] {
	return preview.teams.map((team) => {
		const changes = [
			...team.gains.map((person) => `${person} ${accessText("gains")}`),
			...team.loses.map((person) => `${person} ${accessText("loses")}`),
		];
		return `${team.name} · ${changes.join(", ")}`;
	});
}

function authorRow(author: ProjectRecordPreview["authors"][number]): string {
	const row = `${nameOf(author)} · ${memoryCount(author.memories)}`;
	return author.status === "online" ? row : `${row} · ${author.status}`;
}

/** The preview's sections in order. Sections without entries are left out. */
export function previewSections(preview: ProjectRecordPreview): PreviewSection[] {
	const uncounted = preview.uncounted_devices.map(nameOf).join(", ");
	return [
		{ heading: "Start receiving", rows: deviceRows(preview, "gains") },
		{ heading: "Stop receiving", rows: deviceRows(preview, "loses") },
		{
			heading: "People",
			rows: preview.people.map((person) => `${person.identity_id} · ${accessText(person.access)}`),
		},
		{ heading: "Teams", rows: teamRows(preview) },
		{ heading: "Memories moving", rows: preview.authors.map(authorRow) },
		{ heading: "Not counted", rows: uncounted ? [uncounted] : [] },
	].filter((section) => section.rows.length > 0);
}

/** Warnings about older clients and counts this device could not make. */
export function previewWarnings(
	preview: ProjectRecordPreview,
	label: (scopeId: string | null) => string,
): string[] {
	const older = preview.older_clients.map(
		(device) => `Waiting for update: ${nameOf(device)} (${label(device.scope_id)})`,
	);
	return [
		...older,
		...unverifiedWarnings(preview),
		...(preview.access_unchecked ? [ACCESS_UNCHECKED] : []),
		...preview.unknown.flatMap((reason) => incompleteWarning(preview, reason, label)),
	];
}

const ACCESS_UNCHECKED =
	"This coordinator is older. It checks which devices have access when it saves, but not other access changes to these Spaces. Update the coordinator to add that check.";

/** Why the change can't be applied when the coordinator does not say who would receive it. */
function unverifiedWarnings(preview: ProjectRecordPreview): string[] {
	if (preview.recipients_verified) return [];
	const unlisted = preview.unknown
		.map(splitReason)
		.filter(([kind]) => kind === "device_not_listed")
		.map(([, deviceId]) => `Unknown device: ${deviceId}`);
	return [`Can't confirm who would receive ${preview.project_name}`, ...unlisted];
}

/**
 * The warning for one reason the counts are incomplete, or none for a reason shown elsewhere.
 * `old_space_not_counted` names the record's current Space. The others name their Space.
 */
function incompleteWarning(
	preview: ProjectRecordPreview,
	reason: string,
	label: (scopeId: string | null) => string,
): string[] {
	if (reason === "old_space_not_counted")
		return [`Counts incomplete: this device isn't in ${label(preview.current?.scope_id ?? null)}`];
	const [kind, scopeId] = splitReason(reason);
	if (kind === "space_not_counted")
		return [`Counts incomplete: this device isn't in ${label(scopeId)}`];
	if (kind === "memberships_unreadable") return [`Counts incomplete: can't read ${label(scopeId)}`];
	return [];
}

/** `kind:<scope>` as its kind and Space. A Space id may itself contain colons. */
function splitReason(reason: string): [string, string] {
	const at = reason.indexOf(":");
	return at < 0 ? [reason, ""] : [reason.slice(0, at), reason.slice(at + 1)];
}

/** Whether a typed remote looks like a Git remote URL. The server checks it again. */
export function looksLikeGitRemote(value: string): boolean {
	const remote = value.trim();
	if (/^(https?|ssh|git):\/\/[^/\s]+\/\S+$/iu.test(remote)) return true;
	return /^(?:[^/@:\s]+@)?[^/:\s]+:(?!\/)\S+$/u.test(remote);
}
