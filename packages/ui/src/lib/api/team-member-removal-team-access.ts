/* What the coordinator ends by itself when a person is removed from a Team, checked before use. */

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isObject = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);
const listOf = <T>(value: unknown, is: (item: unknown) => item is T): value is T[] =>
	Array.isArray(value) && value.every(is);
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

interface NamedDevice {
	deviceId: string;
	displayName: string;
}

interface NamedSpace {
	scopeId: string;
	label: string;
}

export interface LostThroughTeam {
	scopeId: string;
	deviceId: string;
	/** Codes of why another entry doesn't keep the access. */
	problems: string[];
}

export interface TeamAccess {
	/** How many times a device loses access to a Space. */
	ended: number;
	spaces: Array<NamedSpace & { ends: NamedDevice[]; throughOthers: NamedDevice[] }>;
	/** Every device in `throughOthers` keeps its access. */
	otherTeamsKeep: boolean;
	lost: Array<LostThroughTeam & NamedDevice & NamedSpace>;
	isTruncated: boolean;
	/** Spaces that name the person as well. The removal doesn't change that. */
	sharedDirectly: NamedSpace[];
}

export interface EndedTeamAccess {
	ended: number;
	lost: LostThroughTeam[];
	isTruncated: boolean;
}

/** The invitations that name the person by email. The coordinator gives only numbers. */
export type EmailInvitations =
	| {
			checked: true;
			/** How many the removal cancels, or has just cancelled. */
			cancelled: number;
			/** How many of the person's invitations to a Space stay open. */
			spacesOpen: number;
	  }
	| { checked: false };

export const isEmailInvitations = (value: unknown): value is EmailInvitations =>
	isObject(value) &&
	(value.checked === false ||
		(value.checked === true && isCount(value.cancelled) && isCount(value.spacesOpen)));

const isDevice = (value: unknown): value is NamedDevice =>
	isObject(value) && isText(value.deviceId) && typeof value.displayName === "string";

const isNamedSpace = (value: unknown): value is NamedSpace =>
	isObject(value) && isText(value.scopeId) && typeof value.label === "string";

const isTeamSpace = (value: unknown): value is TeamAccess["spaces"][number] =>
	isNamedSpace(value) &&
	listOf((value as { ends?: unknown }).ends, isDevice) &&
	listOf((value as { throughOthers?: unknown }).throughOthers, isDevice);

const isLoss = (value: unknown): value is LostThroughTeam =>
	isObject(value) &&
	isText(value.scopeId) &&
	isText(value.deviceId) &&
	listOf(value.problems, isText);

const isNamedLoss = (value: unknown): value is TeamAccess["lost"][number] =>
	isLoss(value) && isDevice(value) && isNamedSpace(value);

export function isEndedTeamAccess(value: unknown): value is EndedTeamAccess {
	return (
		isObject(value) &&
		isCount(value.ended) &&
		typeof value.isTruncated === "boolean" &&
		listOf(value.lost, isLoss)
	);
}

export function isTeamAccess(value: unknown): value is TeamAccess {
	if (!isEndedTeamAccess(value)) return false;
	const { lost, otherTeamsKeep, spaces, sharedDirectly } = value as Partial<TeamAccess>;
	return (
		typeof otherTeamsKeep === "boolean" &&
		listOf(lost, isNamedLoss) &&
		listOf(spaces, isTeamSpace) &&
		listOf(sharedDirectly, isNamedSpace)
	);
}
