import { askWithin } from "./admin-work.js";
import {
	coordinatorReadSpaceAudienceAction,
	type SpaceAudienceView,
} from "./coordinator-access-edit-client.js";
import {
	coordinatorListDevicesAction,
	coordinatorListScopesAction,
	isRequestLimit,
} from "./coordinator-actions.js";
import type { FiledProject } from "./coordinator-filed-projects.js";
import { CoordinatorAccessEditError } from "./coordinator-signed-admin-request.js";
import type { CoordinatorEnrollment, CoordinatorScope } from "./coordinator-store-contract.js";
import type { Database } from "./db.js";
import { readableName } from "./readable-name.js";
import {
	type AccessReview,
	isSameProjects,
	reviewSpaceAccess,
	type SpaceAccessContext,
	type SpaceSaveOutcome,
	saveSpaceAccess,
} from "./space-access-edit.js";
import { SpaceAccessChangeError } from "./space-access-entries.js";
import { teamProjectsHeldInScope } from "./team-member-removal-admission.js";
import type { AudienceOfSpace } from "./team-removal-access.js";

/*
 * The entries that devices have of their own in the Spaces of an adopted group. Removing a person
 * from a Team, or leaving a device out of it, ends only access that comes from the Team. An
 * adoption gives each device its own entry, so these have to be taken out as well.
 */

export interface SpaceDevice {
	readonly scopeId: string;
	readonly deviceId: string;
}

export interface OwnEntriesInSpace {
	readonly scopeId: string;
	readonly label: string;
	readonly devices: readonly {
		readonly deviceId: string;
		readonly displayName: string;
		/** Other people whom a record names as the owner. Then it may not be this person's device. */
		readonly otherOwners: readonly { readonly identityId: string; readonly displayName: string }[];
	}[];
	/** This device's records put one of the Team's Projects in the Space. */
	readonly holdsTeamProjects: boolean;
	/** Who gets and who loses access when all of these devices are taken out. */
	readonly gains: readonly string[];
	readonly loses: readonly string[];
	/** Devices that would get access and that this device refuses. The Space can't be saved then. */
	readonly refusedHere: readonly string[];
	/** The Project records filed in the Space. Null from a coordinator that doesn't list them. */
	readonly projects: readonly FiledProject[] | null;
	/** The coordinator's digest of this removal's preview, which also covers who owns a device. */
	readonly digest: string | null;
}

export interface OwnEntries {
	readonly spaces: readonly OwnEntriesInSpace[];
	/** Devices with their own entry that neither this device nor the coordinator ties to a person. */
	readonly withoutOwner: readonly {
		readonly deviceId: string;
		readonly displayName: string;
		readonly scopeIds: readonly string[];
	}[];
	/** Nobody can read or change who is in an archived Space. */
	readonly archivedSpaces: readonly { readonly scopeId: string; readonly label: string }[];
}

/** What the admin wants for one device in one Space. */
export interface OwnEntryDecision extends SpaceDevice {
	readonly decision: "take_out" | "keep";
}

export interface OwnEntriesResult {
	/** Every entry is gone, except the ones that the admin kept. Never true without `checked`. */
	readonly complete: boolean;
	/** The Spaces could be read again after the last change. */
	readonly checked: boolean;
	readonly kept: readonly SpaceDevice[];
	/** Entries that are still there, or that may be. `problem` is a code. */
	readonly remaining: readonly (SpaceDevice & { readonly problem: string | null })[];
}

const OWNERS_HERE_SQL = `SELECT device_id, identity_id FROM identity_devices
	UNION SELECT peer_device_id, actor_id FROM sync_peers WHERE actor_id IS NOT NULL`;

type Owners = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Everybody whom a record names as the owner of a device: this device's records, the enrollments
 * and the ownership records. They can disagree, and then the admin has to decide.
 */
function ownersOf(db: Database, enrolled: readonly CoordinatorEnrollment[]): Owners {
	const owners = new Map<string, Set<string>>();
	const add = (deviceId: string, identityId: string | null | undefined) => {
		if (identityId) owners.set(deviceId, (owners.get(deviceId) ?? new Set()).add(identityId));
	};
	for (const [deviceId, identityId] of db.prepare(OWNERS_HERE_SQL).raw().all() as string[][])
		add(deviceId ?? "", identityId);
	for (const row of enrolled) {
		add(row.device_id, row.identity_id);
		add(row.device_id, row.ownership_identity_id);
	}
	return owners;
}

const ownEntries = ({ entries }: SpaceAudienceView) =>
	entries.flatMap((entry) => (entry.kind === "device" ? [entry.deviceId] : []));

interface ReadSpace extends AudienceOfSpace {
	readonly space: CoordinatorScope;
	readonly deviceIds: readonly string[];
}

/** Every active Space of the group with the devices that have their own entry in it. */
async function readActiveSpaces(
	{ target }: SpaceAccessContext,
	groupId: string,
	spaces: readonly CoordinatorScope[],
): Promise<ReadSpace[]> {
	const read: ReadSpace[] = [];
	for (const space of spaces.filter(({ status }) => status === "active")) {
		const view = await coordinatorReadSpaceAudienceAction(target, {
			groupId,
			scopeId: space.scope_id,
		});
		read.push({ space, view, deviceIds: ownEntries(view) });
	}
	return read;
}

/** The group's active Spaces that each device is a member of, as the coordinator has them now. */
export async function readSpaceMemberships(
	context: SpaceAccessContext,
	groupId: string,
): Promise<ReadonlyArray<{ deviceId: string; scopeId: string }>> {
	const spaces = await listSpaces(context, groupId);
	const read = await readActiveSpaces(context, groupId, spaces);
	return read.flatMap(({ space, view }) =>
		view.members.flatMap(({ deviceId, status, current }) =>
			status === "active" && current ? [{ deviceId, scopeId: space.scope_id }] : [],
		),
	);
}

const listEnrolled = ({ target }: SpaceAccessContext, groupId: string) =>
	askWithin(target.work, () =>
		coordinatorListDevicesAction({
			groupId,
			includeDisabled: true,
			remoteUrl: target.remoteUrl,
			adminSecret: target.adminSecret,
		}),
	);

async function listSpaces({ target }: SpaceAccessContext, groupId: string) {
	const spaces = await askWithin(target.work, () =>
		coordinatorListScopesAction({
			groupId,
			remoteUrl: target.remoteUrl,
			adminSecret: target.adminSecret,
			includeInactive: true,
			requireList: true,
		}),
	);
	// A Space without a status would be left out as if it were archived.
	if (spaces.some(({ scope_id, status }) => !scope_id || !status))
		throw new Error("coordinator_response_invalid");
	return spaces;
}

export interface OwnEntriesInput {
	readonly groupId: string;
	readonly teamId: string;
	/** The person whose devices are looked for. */
	readonly identityId: string;
	/** Only these of the person's devices, or all of them. */
	readonly deviceIds?: readonly string[];
}

const isWanted = ({ deviceIds }: OwnEntriesInput, deviceId: string) =>
	deviceIds?.includes(deviceId) ?? true;

/** The person's own entries, and every audience that was read to find them. */
export interface PersonAccess {
	readonly entries: OwnEntries;
	readonly audiences: readonly AudienceOfSpace[];
	readonly enrolled: readonly CoordinatorEnrollment[];
}

/** What the preview of the removal says about one Space. */
const previewed = (review: AccessReview["spaces"][number] | undefined) => ({
	gains: review?.preview.gains ?? [],
	loses: review?.preview.loses ?? [],
	refusedHere: review?.refusedHere.map(({ deviceId }) => deviceId) ?? [],
	projects: review?.projects ?? null,
	digest: review?.preview.digest ?? null,
});

/** Finds the entries of the person's devices, and what taking them out would do. Saves nothing. */
export async function readPersonAccess(
	context: SpaceAccessContext,
	input: OwnEntriesInput,
): Promise<PersonAccess> {
	const { groupId, teamId, identityId } = input;
	const { db } = context;
	const enrolled = await listEnrolled(context, groupId);
	const all = await listSpaces(context, groupId);
	const read = await readActiveSpaces(context, groupId, all);
	const names = new Map(enrolled.map((row) => [row.device_id, readableName(row.display_name)]));
	const named = (deviceId: string) => ({ deviceId, displayName: names.get(deviceId) || deviceId });

	const owners = ownersOf(db, enrolled);
	const personName = db.prepare("SELECT display_name FROM actors WHERE actor_id = ?").pluck();
	const withOwners = (deviceId: string) => ({
		...named(deviceId),
		otherOwners: [...(owners.get(deviceId) ?? [])]
			.filter((owner) => owner !== identityId)
			.sort()
			.map((owner) => ({
				identityId: owner,
				displayName: (personName.get(owner) as string | undefined) ?? owner,
			})),
	});
	const spaces: OwnEntriesInSpace[] = [];
	const theirs = read.flatMap(({ space, deviceIds }) => {
		const removeDeviceIds = deviceIds.filter(
			(id) => owners.get(id)?.has(identityId) && isWanted(input, id),
		);
		return removeDeviceIds.length > 0 ? [{ space, removeDeviceIds }] : [];
	});
	context.target.work?.startStep("checking", theirs.length);
	for (const { space, removeDeviceIds } of theirs) {
		const scopeId = space.scope_id;
		const change = { groupId, scopeId, addDeviceIds: [], removeDeviceIds };
		const [review] = (await reviewSpaceAccess(context, [change])).spaces;
		spaces.push({
			scopeId,
			label: space.label,
			devices: removeDeviceIds.map(withOwners),
			holdsTeamProjects: teamProjectsHeldInScope(db, scopeId)(teamId).length > 0,
			...previewed(review),
		});
		context.target.work?.finishSpace();
	}

	const unowned = new Set(
		read.flatMap(({ deviceIds }) => deviceIds).filter((id) => !owners.has(id)),
	);
	const entries: OwnEntries = {
		spaces,
		withoutOwner: [...unowned].sort().map((deviceId) => ({
			...named(deviceId),
			scopeIds: read
				.filter(({ deviceIds }) => deviceIds.includes(deviceId))
				.map(({ space }) => space.scope_id),
		})),
		archivedSpaces: all
			.filter(({ status }) => status !== "active")
			.map(({ scope_id, label }) => ({ scopeId: scope_id, label })),
	};
	return { entries, audiences: read, enrolled };
}

const isSame = (a: SpaceDevice) => (b: SpaceDevice) =>
	a.scopeId === b.scopeId && a.deviceId === b.deviceId;

/** The admin decides about each entry that the review named, once, and about nothing else. */
export function decisionsMatch(
	{ spaces }: Pick<OwnEntries, "spaces">,
	decisions: readonly OwnEntryDecision[],
): boolean {
	const found = spaces.flatMap(({ scopeId, devices }) =>
		devices.map(({ deviceId }) => ({ scopeId, deviceId })),
	);
	return (
		found.length === decisions.length &&
		found.every((entry) => decisions.filter(isSame(entry)).length === 1)
	);
}

/** A device belongs to somebody else now than when the admin reviewed it. */
class OwnerChangedError extends Error {}

function problemOf(error: unknown): string {
	if (error instanceof CoordinatorAccessEditError || error instanceof SpaceAccessChangeError)
		return error.code;
	if (error instanceof OwnerChangedError) return "device_owner_changed";
	return isRequestLimit(error) ? "rate_limited" : "save_failed";
}

const isWithin = (now: readonly string[], reviewed: readonly string[]) =>
	now.every((deviceId) => reviewed.includes(deviceId));

/** Whether a device is no longer the person's, or is now also recorded as somebody new's. */
function hasOwnerChanged(
	owners: Owners,
	identityId: string,
	{ deviceId, otherOwners }: OwnEntriesInSpace["devices"][number],
): boolean {
	const now = owners.get(deviceId) ?? new Set();
	const reviewed = [identityId, ...otherOwners.map((owner) => owner.identityId)];
	return !now.has(identityId) || !isWithin([...now], reviewed);
}

interface TakeOutInput extends OwnEntriesInput {
	readonly reviewed: OwnEntries;
	readonly decisions: readonly OwnEntryDecision[];
	/** Called for each Space whose save the coordinator confirmed, with the revision before that. */
	readonly onSaved?: (scopeId: string, revision: number) => void;
}

/** Takes the devices out, unless that would now do more than the admin has reviewed. */
async function takeOut(
	context: SpaceAccessContext,
	{ groupId, identityId }: OwnEntriesInput,
	reviewed: OwnEntriesInSpace,
	removeDeviceIds: readonly string[],
	onSaved?: TakeOutInput["onSaved"],
): Promise<string | null> {
	const { scopeId } = reviewed;
	try {
		const change = { groupId, scopeId, addDeviceIds: [], removeDeviceIds };
		const review = await reviewSpaceAccess(context, [change]);
		const [space] = review.spaces;
		// When the admin reviewed it, a Team could still have kept one of these devices in the Space.
		const mayLose = [...reviewed.loses, ...removeDeviceIds];
		if (
			!space ||
			!isWithin(space.preview.gains, reviewed.gains) ||
			!isWithin(space.preview.loses, mayLose)
		)
			return "audience_plan_changed";
		// The save checks the list that was read just now, so it has to be the one the admin saw.
		if (!isSameProjects(space.projects, reviewed.projects)) return "audience_projects_changed";
		const leaving = reviewed.devices.filter(({ deviceId }) => removeDeviceIds.includes(deviceId));
		const checkAgain = async () => {
			const owners = ownersOf(context.db, await listEnrolled(context, groupId));
			if (leaving.some((device) => hasOwnerChanged(owners, identityId, device)))
				throw new OwnerChangedError("device_owner_changed");
		};
		const [outcome] = await saveSpaceAccess(
			context,
			review,
			{ adminDevicesUpgraded: false },
			{ checkAgain },
		);
		if (outcome?.state === "saved" && !outcome.withoutAnswer)
			onSaved?.(scopeId, space.edit.revision);
		return outcome ? problemOfOutcome(outcome) : "save_failed";
	} catch (error) {
		return problemOf(error);
	}
}

function problemOfOutcome(outcome: SpaceSaveOutcome): string | null {
	if (outcome.state === "saved") return null;
	if (outcome.state === "unknown") return "outcome_unknown";
	return outcome.state === "not_saved" ? problemOf(outcome.error) : "save_failed";
}

/**
 * Takes out what the admin decided, and goes on after a Space that can't be saved. Then it reads
 * the Spaces again, because only the coordinator can say that no entry is left.
 */
export async function takeOutOwnEntries(
	context: SpaceAccessContext,
	input: TakeOutInput,
): Promise<OwnEntriesResult> {
	const { reviewed, decisions, onSaved } = input;
	const problems = new Map<string, string | null>();
	const pick = (wanted: OwnEntryDecision["decision"]): SpaceDevice[] =>
		decisions
			.filter(({ decision }) => decision === wanted)
			.map(({ scopeId, deviceId }) => ({ scopeId, deviceId }));
	const chosen = pick("take_out");
	const kept = pick("keep");
	const spaces = reviewed.spaces.filter(({ scopeId }) =>
		chosen.some((entry) => entry.scopeId === scopeId),
	);
	context.target.work?.startStep("removing", spaces.length);
	for (const space of spaces) {
		const ids = chosen.flatMap(({ scopeId, deviceId }) =>
			scopeId === space.scopeId ? [deviceId] : [],
		);
		problems.set(space.scopeId, await takeOut(context, input, space, ids, onSaved));
		context.target.work?.finishSpace();
	}
	const after = await readAgain(context, input, chosen);
	// A save that didn't work counts as left when nobody can read its Space any more.
	const unread = chosen.filter(
		({ scopeId }) => problems.get(scopeId) !== null && !after?.scopeIds.has(scopeId),
	);
	const remaining = [...(after?.entries ?? []), ...unread]
		.filter((entry) => !kept.some(isSame(entry)))
		.map((entry) => ({ ...entry, problem: problems.get(entry.scopeId) ?? null }));
	const checked = after !== null;
	return { complete: checked && remaining.length === 0, checked, kept, remaining };
}

/**
 * The entries of the person and the chosen ones that are there now, and which Spaces were read.
 * Null when one couldn't be read.
 */
async function readAgain(
	context: SpaceAccessContext,
	input: OwnEntriesInput,
	chosen: readonly SpaceDevice[],
): Promise<{ entries: SpaceDevice[]; scopeIds: ReadonlySet<string> } | null> {
	const { groupId, identityId } = input;
	try {
		const owners = ownersOf(context.db, await listEnrolled(context, groupId));
		const read = await readActiveSpaces(context, groupId, await listSpaces(context, groupId));
		const entries = read.flatMap(({ space, deviceIds }) =>
			deviceIds
				.map((deviceId) => ({ scopeId: space.scope_id, deviceId }))
				.filter(
					(entry) =>
						(owners.get(entry.deviceId)?.has(identityId) && isWanted(input, entry.deviceId)) ||
						chosen.some(isSame(entry)),
				),
		);
		return { entries, scopeIds: new Set(read.map(({ space }) => space.scope_id)) };
	} catch {
		return null;
	}
}
