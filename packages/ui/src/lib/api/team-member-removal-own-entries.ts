/* The entries that a removed person's devices have of their own in the Spaces of an adopted
 * group, checked before use. */

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isObject = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);
const listOf = <T>(value: unknown, is: (item: unknown) => item is T): value is T[] =>
	Array.isArray(value) && value.every(is);

export interface SpaceDevice {
	scopeId: string;
	deviceId: string;
}

export interface OwnEntryDevice {
	deviceId: string;
	displayName: string;
	/** Other people whom a record names as the owner. */
	otherOwners: Array<{ identityId: string; displayName: string }>;
}

export interface OwnEntriesInSpace {
	scopeId: string;
	label: string;
	devices: OwnEntryDevice[];
	holdsTeamProjects: boolean;
	/** Devices that get and lose access when all the devices above are taken out. */
	gains: string[];
	loses: string[];
	refusedHere: string[];
	/** The Projects filed in the Space. Null from a coordinator that doesn't list them. */
	projects: Array<{ projectName: string }> | null;
}

export interface OwnEntries {
	spaces: OwnEntriesInSpace[];
	withoutOwner: Array<{ deviceId: string; displayName: string; scopeIds: string[] }>;
	archivedSpaces: Array<{ scopeId: string; label: string }>;
}

export interface OwnEntryDecision extends SpaceDevice {
	decision: "take_out" | "keep";
}

export interface OwnEntriesResult {
	/** False when the Spaces couldn't be read again after the change. */
	checked: boolean;
	kept: SpaceDevice[];
	remaining: Array<SpaceDevice & { problem: string | null }>;
}

const isSpaceDevice = (value: unknown): value is SpaceDevice =>
	isObject(value) && isText(value.scopeId) && isText(value.deviceId);

const isNamed = (value: unknown): value is { deviceId: string; displayName: string } =>
	isObject(value) && isText(value.deviceId) && typeof value.displayName === "string";

const isOwner = (value: unknown): value is OwnEntryDevice["otherOwners"][number] =>
	isObject(value) && isText(value.identityId) && typeof value.displayName === "string";

const isDevice = (value: unknown): value is OwnEntryDevice =>
	isNamed(value) && listOf((value as Partial<OwnEntryDevice>).otherOwners, isOwner);

const isProject = (value: unknown): value is { projectName: string } =>
	isObject(value) && isText(value.projectName);

function isSpace(value: unknown): value is OwnEntriesInSpace {
	if (!isObject(value) || !isText(value.scopeId) || typeof value.label !== "string") return false;
	if (typeof value.holdsTeamProjects !== "boolean") return false;
	if (value.projects !== null && !listOf(value.projects, isProject)) return false;
	const named = [value.gains, value.loses, value.refusedHere].every((ids) => listOf(ids, isText));
	return named && listOf(value.devices, isDevice);
}

const isWithoutOwner = (value: unknown): value is OwnEntries["withoutOwner"][number] =>
	isNamed(value) && listOf((value as { scopeIds?: unknown }).scopeIds, isText);

const isArchived = (value: unknown): value is OwnEntries["archivedSpaces"][number] =>
	isObject(value) && isText(value.scopeId) && typeof value.label === "string";

export function isOwnEntries(value: unknown): value is OwnEntries {
	return (
		isObject(value) &&
		listOf(value.spaces, isSpace) &&
		listOf(value.withoutOwner, isWithoutOwner) &&
		listOf(value.archivedSpaces, isArchived)
	);
}

const isRemaining = (value: unknown): value is OwnEntriesResult["remaining"][number] => {
	if (!isSpaceDevice(value)) return false;
	const { problem } = value as { problem?: unknown };
	return problem === null || typeof problem === "string";
};

export function isOwnEntriesResult(value: unknown): value is OwnEntriesResult {
	return (
		isObject(value) &&
		typeof value.checked === "boolean" &&
		listOf(value.kept, isSpaceDevice) &&
		listOf(value.remaining, isRemaining)
	);
}

export const isSpaceDevices = (value: unknown): value is SpaceDevice[] =>
	listOf(value, isSpaceDevice);
