import type { SpaceAudienceView } from "./coordinator-access-edit-client.js";
import type { CoordinatorEnrollment, CoordinatorScope } from "./coordinator-store-contract.js";
import type { TeamRemovalAccess } from "./coordinator-team-member-removal-admin-client.js";
import { readableName } from "./readable-name.js";

/*
 * What the coordinator ends by itself when a person is removed from a Team in a group whose Spaces
 * it manages. It answers how many memberships end, and which of them another entry can't keep.
 * This names the others, from the audiences.
 */

export interface NamedDevice {
	readonly deviceId: string;
	readonly displayName: string;
}

/** One Space that names the Team, with the person's devices that have access to it. */
export interface TeamSpaceAccess {
	readonly scopeId: string;
	readonly label: string;
	/** Nothing but the Team gives these devices access, so the removal ends it. */
	readonly ends: readonly NamedDevice[];
	/** Another Team is in the Space, and may give these devices access. See `otherTeamsKeep`. */
	readonly throughOthers: readonly NamedDevice[];
}

/** Another entry names the device, but it loses its access anyway, for good. */
export interface LostThroughTeam {
	readonly scopeId: string;
	readonly deviceId: string;
	/** Codes of what is out of date about the entries, or why a Team keeps the device out. */
	readonly problems: readonly string[];
}

export interface TeamAccess {
	/** How many times a device loses access to a Space, as the coordinator counts it. */
	readonly ended: number;
	readonly spaces: readonly TeamSpaceAccess[];
	/** True when the count says that every device in `throughOthers` keeps its access. */
	readonly otherTeamsKeep: boolean;
	readonly lost: readonly (LostThroughTeam & NamedDevice & { readonly label: string })[];
	/** `lost` leaves some out, because the coordinator doesn't list them all. */
	readonly isTruncated: boolean;
	/** Spaces that name the person as well. The removal from the Team doesn't change that. */
	readonly sharedDirectly: readonly { readonly scopeId: string; readonly label: string }[];
}

export interface AudienceOfSpace {
	readonly space: Pick<CoordinatorScope, "scope_id" | "label">;
	readonly view: Pick<SpaceAudienceView, "entries" | "members">;
}

/** The losses with one row for each device in a Space. */
export function lostThroughTeam({ lostAccess }: TeamRemovalAccess): LostThroughTeam[] {
	const rows = new Map<string, LostThroughTeam & { problems: string[] }>();
	for (const { scopeId, deviceId, problem } of lostAccess) {
		const key = JSON.stringify([scopeId, deviceId]);
		const row = rows.get(key) ?? { scopeId, deviceId, problems: [] };
		if (!row.problems.includes(problem)) row.problems.push(problem);
		rows.set(key, row);
	}
	return [...rows.values()];
}

function teamSpace(
	{ space, view }: AudienceOfSpace,
	teamId: string,
	theirs: ReadonlyMap<string, NamedDevice>,
	lost: ReadonlySet<string>,
): TeamSpaceAccess {
	const hasOtherTeam = view.entries.some(
		(entry) => entry.kind === "team" && entry.teamId !== teamId,
	);
	const own = new Set(
		view.entries.flatMap((entry) => (entry.kind === "device" ? [entry.deviceId] : [])),
	);
	const through = view.members
		.filter(({ status }) => status === "active")
		.filter(({ deviceId }) => !own.has(deviceId) && !lost.has(deviceId))
		.flatMap(({ deviceId }) => theirs.get(deviceId) ?? []);
	return {
		scopeId: space.scope_id,
		label: space.label,
		ends: hasOtherTeam ? [] : through,
		throughOthers: hasOtherTeam ? through : [],
	};
}

const named = (row: CoordinatorEnrollment): NamedDevice => ({
	deviceId: row.device_id,
	displayName: readableName(row.display_name) || row.device_id,
});

/** Whether the enrollment or the ownership record names the person. The two can disagree. */
const mayBelongTo = (row: CoordinatorEnrollment, identityId: string) =>
	[row.identity_id, row.ownership_identity_id].includes(identityId);

/**
 * Whether the coordinator has the device as the person's. A record here can have the admin under
 * another ID than the coordinator does, so a removal asks this too.
 */
export const isDeviceOfPerson = (
	enrolled: readonly CoordinatorEnrollment[],
	deviceId: string | null,
	identityId: string,
): boolean => enrolled.some((row) => row.device_id === deviceId && mayBelongTo(row, identityId));

/** What the coordinator says about whose a device is, as the review of a removal needs it. */
export interface DevicesThere {
	/** Recorded as the person's, and not also as somebody else's. */
	readonly theirs: readonly NamedDevice[];
	/** One of its records names somebody else, so it isn't listed as the person's. */
	readonly othersIds: ReadonlySet<string>;
}

export function devicesThere(
	enrolled: readonly CoordinatorEnrollment[],
	identityId: string,
): DevicesThere {
	const isOthers = (row: CoordinatorEnrollment) =>
		[row.identity_id, row.ownership_identity_id].some((id) => id && id !== identityId);
	return {
		theirs: enrolled.filter((row) => mayBelongTo(row, identityId) && !isOthers(row)).map(named),
		othersIds: new Set(enrolled.filter(isOthers).map((row) => row.device_id)),
	};
}

/** Names what the coordinator's answer counts. The coordinator decides, so this saves nothing. */
export function teamAccessOf(
	access: TeamRemovalAccess,
	audiences: readonly AudienceOfSpace[],
	enrolled: readonly CoordinatorEnrollment[],
	{ teamId, identityId }: { readonly teamId: string; readonly identityId: string },
): TeamAccess {
	const lost = lostThroughTeam(access);
	const lostIn = (scopeId: string) =>
		new Set(lost.filter((row) => row.scopeId === scopeId).map(({ deviceId }) => deviceId));
	const devices = new Map(enrolled.map((row) => [row.device_id, named(row)]));
	const labels = new Map(audiences.map(({ space }) => [space.scope_id, space.label]));
	const theirs = new Map(
		enrolled
			.filter((row) => mayBelongTo(row, identityId))
			.map((row) => [row.device_id, named(row)]),
	);
	const namesPerson = ({ view }: AudienceOfSpace) =>
		view.entries.some((entry) => entry.kind === "identity" && entry.identityId === identityId);
	const spaceOf = ({ space }: AudienceOfSpace) => ({ scopeId: space.scope_id, label: space.label });
	// Where the person is named too, only the losses in `lost` happen.
	const spaces = audiences
		.filter(({ view }) =>
			view.entries.some((entry) => entry.kind === "team" && entry.teamId === teamId),
		)
		.filter((audience) => !namesPerson(audience))
		.map((audience) => teamSpace(audience, teamId, theirs, lostIn(audience.space.scope_id)))
		.filter(({ ends, throughOthers }) => ends.length + throughOthers.length > 0);
	const certain = spaces.flatMap(({ ends }) => ends).length + lost.length;
	return {
		ended: access.ended,
		spaces,
		otherTeamsKeep: !access.truncated && access.ended === certain,
		lost: lost.map((row) => ({
			...row,
			displayName: devices.get(row.deviceId)?.displayName ?? row.deviceId,
			label: labels.get(row.scopeId) ?? row.scopeId,
		})),
		isTruncated: access.truncated,
		sharedDirectly: audiences.filter(namesPerson).map(spaceOf),
	};
}
