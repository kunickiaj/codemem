import type {
	AccessDevice,
	SpaceAccessTarget,
	SpaceAudienceEditInput,
	SpaceAudienceView,
} from "./coordinator-access-edit-client.js";
import type { CoordinatorAudienceEntry } from "./coordinator-audience-derivation.js";

/*
 * Turns what an admin wants into the whole new list of a Space's entries: devices, people and
 * Teams. It asks nobody and saves nothing.
 */

export interface SpaceAccessChange extends SpaceAccessTarget {
	/** With a new Team or person that covers the device, it still keeps an entry of its own. */
	readonly addDeviceIds: readonly string[];
	readonly removeDeviceIds: readonly string[];
	/**
	 * Adding a Team or a person takes out the own entries of the devices it covers, so that
	 * removing somebody from the Team later ends their access. One that is listed already can be
	 * added again, which gives its waiting devices access.
	 */
	readonly addTeamIds?: readonly string[];
	readonly removeTeamIds?: readonly string[];
	readonly addIdentityIds?: readonly string[];
	readonly removeIdentityIds?: readonly string[];
	/**
	 * Every device keeps the entry it has, also next to a Team or person that covers it. For naming
	 * the listed ones again, so that waiting devices get access and nothing else changes. Devices
	 * that lost access stay out.
	 */
	readonly keepOwnEntries?: true;
	/**
	 * These keep the entry they have, also next to a new Team or person that covers them. It gives
	 * no device an entry or access.
	 */
	readonly keepOwnDeviceIds?: readonly string[];
}

export type SpaceAccessProblem =
	| "nothing_to_change"
	/** The same device, Team or person is to be added and taken out. */
	| "added_and_removed"
	| "device_not_enrolled"
	/** The device can still have access through a person or a Team. */
	| "device_without_entry"
	/** The list already names the device or its Team or person, but something keeps it out. */
	| "device_kept_out"
	| "team_not_listed"
	| "person_not_listed"
	| "device_refused_here"
	/** The change would end the device's access only because nobody reviewed it in its Team. */
	| "device_needs_review"
	/** An added Team has other people or takes other devices than the review showed. */
	| "team_changed"
	/** The coordinator is too old to check an added Team's roster in the save. */
	| "coordinator_outdated"
	| "upgrade_confirmation_required";

export class SpaceAccessChangeError extends Error {
	constructor(
		readonly code: SpaceAccessProblem,
		readonly scopeId: string,
		/** The device, Team or person that it is about. */
		readonly subjectId?: string,
	) {
		super(code);
		this.name = "SpaceAccessChangeError";
	}
}

type DeviceEntry = Extract<CoordinatorAudienceEntry, { kind: "device" }>;
/** An entry that admits the devices of one or more people. */
type PeopleEntry = Exclude<CoordinatorAudienceEntry, DeviceEntry>;

export interface PlannedEntries {
	readonly edit: SpaceAudienceEditInput;
	/** Devices that get a new entry, or one for another key or owner than before. */
	readonly newDeviceIds: readonly string[];
	/** Devices whose own entry a new Team or person replaces. */
	readonly replacedDeviceIds: readonly string[];
	/** Covered as well, but `keepOwnDeviceIds` keeps their own entry. */
	readonly keptCoveredDeviceIds: readonly string[];
	/** The stored entries already are the new ones. */
	readonly isUnchanged: boolean;
}

const isDevice = (entry: CoordinatorAudienceEntry): entry is DeviceEntry => entry.kind === "device";
const isEntryOf = (deviceId: string) => (entry: CoordinatorAudienceEntry) =>
	isDevice(entry) && entry.deviceId === deviceId;

const entryFor = ({ deviceId, keyFingerprint, ownershipBindingId }: AccessDevice): DeviceEntry => ({
	kind: "device",
	deviceId,
	keyFingerprint,
	ownershipBindingId,
});

/** One text for each entry, and the same one for the same entry. */
export function entryKey(entry: CoordinatorAudienceEntry): string {
	if (entry.kind === "identity") return JSON.stringify([entry.kind, entry.identityId]);
	if (entry.kind === "team") return JSON.stringify([entry.kind, entry.teamId]);
	const { kind, deviceId, keyFingerprint, ownershipBindingId } = entry;
	return JSON.stringify([kind, deviceId, keyFingerprint, ownershipBindingId]);
}

const peopleEntries = (
	teamIds: readonly string[] = [],
	identityIds: readonly string[] = [],
): PeopleEntry[] => [
	...[...new Set(teamIds)].map((teamId) => ({ kind: "team", teamId }) as const),
	...[...new Set(identityIds)].map((identityId) => ({ kind: "identity", identityId }) as const),
];

/** The Teams and people that the change adds. */
export const addedPeople = ({ addTeamIds, addIdentityIds }: SpaceAccessChange) =>
	peopleEntries(addTeamIds, addIdentityIds);
const removedPeople = ({ removeTeamIds, removeIdentityIds }: SpaceAccessChange) =>
	peopleEntries(removeTeamIds, removeIdentityIds);

/** Devices to take out that have no entry. The change can only name them when it ends their access. */
export const namedWithoutEntry = (
	{ entries }: SpaceAudienceView,
	{ removeDeviceIds }: SpaceAccessChange,
): string[] => removeDeviceIds.filter((deviceId) => !entries.some(isEntryOf(deviceId)));

function requireListed(view: SpaceAudienceView, change: SpaceAccessChange): void {
	const { scopeId, addDeviceIds, removeDeviceIds, keepOwnDeviceIds = [] } = change;
	const problem = (code: SpaceAccessProblem, subjectId: string) =>
		new SpaceAccessChangeError(code, scopeId, subjectId);
	for (const deviceId of removeDeviceIds) {
		if ([...addDeviceIds, ...keepOwnDeviceIds].includes(deviceId))
			throw problem("added_and_removed", deviceId);
	}
	const added = new Set(addedPeople(change).map(entryKey));
	const listed = new Set(view.entries.map(entryKey));
	for (const entry of removedPeople(change)) {
		const [code, id] =
			entry.kind === "team"
				? (["team_not_listed", entry.teamId] as const)
				: (["person_not_listed", entry.identityId] as const);
		if (added.has(entryKey(entry))) throw problem("added_and_removed", id);
		if (!listed.has(entryKey(entry))) throw problem(code, id);
	}
}

/** Devices whose access to the Space has ended. */
export const endedIn = ({ members }: SpaceAudienceView) =>
	new Set(members.flatMap(({ deviceId, status }) => (status === "revoked" ? [deviceId] : [])));

/**
 * Devices whose own entry is for a key or an ownership record that they no longer have. An entry
 * without an ownership record stays good when the device gets one. The coordinator accepts no list
 * that keeps an outdated entry.
 */
export function outdatedEntries({ entries, devices }: SpaceAudienceView): ReadonlySet<string> {
	const now = new Map(devices.map((device) => [device.deviceId, device]));
	return new Set(
		entries.flatMap((entry) => {
			const device = entry.kind === "device" ? now.get(entry.deviceId) : undefined;
			if (entry.kind !== "device" || !device) return [];
			const isSame =
				entry.keyFingerprint === device.keyFingerprint &&
				[null, device.ownershipBindingId].includes(entry.ownershipBindingId);
			return isSame ? [] : [entry.deviceId];
		}),
	);
}

/** The entries that are new, or that name another key or owner than the stored one. */
function newDeviceEntries(view: SpaceAudienceView, change: SpaceAccessChange): DeviceEntry[] {
	const stored = new Set(view.entries.map(entryKey));
	const ended = endedIn(view);
	const outdated = outdatedEntries(view);
	/** Listed, and only without access. Naming it is about that, so its good entry stays as it is. */
	const isOnlyOut = (deviceId: string) =>
		ended.has(deviceId) && !outdated.has(deviceId) && view.entries.some(isEntryOf(deviceId));
	return [...new Set(change.addDeviceIds)].flatMap((deviceId) => {
		const device = view.devices.find((row) => row.deviceId === deviceId);
		if (!device) throw new SpaceAccessChangeError("device_not_enrolled", change.scopeId, deviceId);
		const entry = entryFor(device);
		return stored.has(entryKey(entry)) || isOnlyOut(deviceId) ? [] : [entry];
	});
}

/**
 * The Space's new entries. `covered` are the devices that the added Teams and people admit. Their
 * own entries go, unless the change names the device to add it or to keep its entry.
 */
export function planEntries(
	view: SpaceAudienceView,
	change: SpaceAccessChange,
	covered: ReadonlySet<string>,
): PlannedEntries {
	requireListed(view, change);
	const added = newDeviceEntries(view, change);
	const named = new Set([...change.addDeviceIds, ...(change.keepOwnDeviceIds ?? [])]);
	const taken = new Set([...change.removeDeviceIds, ...added.map(({ deviceId }) => deviceId)]);
	const coveredEntries = view.entries
		.filter(isDevice)
		.map(({ deviceId }) => deviceId)
		.filter((id) => covered.has(id) && !taken.has(id));
	const replacedDeviceIds = coveredEntries.filter((id) => !named.has(id));
	const goneDevices = new Set([...taken, ...replacedDeviceIds]);
	const people = addedPeople(change);
	const gonePeople = new Set([...removedPeople(change), ...people].map(entryKey));
	const kept = view.entries.filter((entry) =>
		isDevice(entry) ? !goneDevices.has(entry.deviceId) : !gonePeople.has(entryKey(entry)),
	);
	const entries = [...kept, ...people, ...added];
	const { groupId, scopeId, revision } = view;
	return {
		edit: { groupId, scopeId, revision, entries },
		newDeviceIds: added.map(({ deviceId }) => deviceId),
		replacedDeviceIds,
		keptCoveredDeviceIds: coveredEntries.filter((id) => change.keepOwnDeviceIds?.includes(id)),
		isUnchanged: hasSameEntries(entries, view.entries),
	};
}

export const hasSameEntries = (
	a: readonly CoordinatorAudienceEntry[],
	b: readonly CoordinatorAudienceEntry[],
) => a.map(entryKey).sort().join() === b.map(entryKey).sort().join();

/** The devices in the edit that have an entry of their own. */
export const ownEntryDevices = ({ entries }: SpaceAudienceEditInput): string[] =>
	entries.filter(isDevice).map(({ deviceId }) => deviceId);
