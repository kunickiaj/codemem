/*
 * This device's own rule for admin actions that make stored access to a Space count again: turning a
 * device on, approving a join request, enrolling a device, making a Space or a group active, and an
 * admin's direct grant. The
 * coordinator can't see what this device refuses, so the action asks here before it writes. No
 * option skips that.
 */
import { countSharingRecords } from "./adoption-refusal-export.js";
import type { CoordinatorScope, CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import type { Database } from "./db.js";
import { scopeDeviceRefusals } from "./scope-device-admission.js";
import type { ScopeDevice, ScopeRefusal, ScopeRefusalReason } from "./scope-refusal.js";

export interface RefusedHere {
	readonly deviceId: string;
	readonly refusals: readonly ScopeRefusal[];
}

/** Which of these devices this device's own rule keeps out of the Space. */
export function refusedHere(
	db: Database,
	{ scopeId, inAdoptedGroup }: Omit<ScopeDevice, "deviceId"> & { readonly groupId?: string },
	deviceIds: readonly string[],
): RefusedHere[] {
	return deviceIds.flatMap((deviceId) => {
		const refusals = [...scopeDeviceRefusals(db, { scopeId, deviceId, inAdoptedGroup })];
		return refusals.length > 0 ? [{ deviceId, refusals }] : [];
	});
}

/** What the check reads from the coordinator. Each read fails rather than answer in part. */
interface MemberReads {
	readonly spaces: readonly CoordinatorScope[];
	readonly deviceId?: string;
	readonly inAdoptedGroup: boolean;
}

export interface RestoredAccessReaders {
	/** The CLI option that sends a command to this coordinator. */
	readonly cliOption: string;
	/**
	 * Whether the group is adopted, where the coordinator's member list decides about removed people.
	 * Asked once the Space list is accepted.
	 */
	readonly isAdopted: () => Promise<boolean>;
	/** Every Space of the group, inactive ones included. */
	readonly listSpaces: () => Promise<readonly CoordinatorScope[]>;
	readonly listMembers: (scopeId: string) => Promise<readonly CoordinatorScopeMembership[]>;
}

export interface RestoredAccess {
	readonly groupId: string;
	/** The Spaces whose stored memberships the action makes count. */
	readonly restores: (space: CoordinatorScope) => boolean;
	/** The one device that gets access back. Every member when it isn't named. */
	readonly deviceId?: string;
}

export interface RefusedRestoredAccess extends RefusedHere {
	readonly scopeId: string;
	readonly spaceLabel: string;
}

/** Why each rule refuses, and what clears it apart from removing the access. */
const WHY: Record<ScopeRefusalReason, string> = {
	ending_unfinished:
		"Its access was taken away here, and the coordinator hasn't confirmed that yet. Let this device sync",
	team_held: "Its Team is on hold. Finish the Team's recovery or setup",
	team_in_conflict: "Its Team is connected to more than one group. Connect the Team to one group",
	left_out_by_recovery: "It was excluded when its Team was recovered",
	left_out_by_setup: "It was excluded when its Team was set up",
	excluded: "It is excluded in its Team's device review. Include it there",
	not_reviewed: "Nobody has reviewed it in its Team. Include it there",
	person_removed:
		"Its person was removed from its Team. Share the Space's Projects with that person directly",
	no_other_access:
		"Its Team doesn't give it this Space. Share the Space's Projects with its person or Team",
};

/** These have no other way out. */
const REMOVAL_ONLY: ReadonlySet<ScopeRefusalReason> = new Set([
	"left_out_by_recovery",
	"left_out_by_setup",
]);

function refusalLine({ deviceId, scopeId, spaceLabel, refusals }: RefusedRestoredAccess): string {
	const reasons = [...new Set(refusals.map(({ reason }) => reason))].map((reason) => {
		const remove = "remove its access to this Space, then try again.";
		return REMOVAL_ONLY.has(reason)
			? `${WHY[reason]}. To continue, ${remove}`
			: `${WHY[reason]}, or ${remove}`;
	});
	return `Device ${deviceId}, Space "${spaceLabel}" (${scopeId}): ${reasons.join(" ")}`;
}

/**
 * The value as one shell word, quoted when a shell would read any of it as syntax. A quote or a
 * backslash goes outside the quotes, because Fish reads a backslash inside them.
 */
export const shellWord = (value: string) =>
	/^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replace(/['\\]/gu, "'\\$&'")}'`;

const removal = (groupId: string, cliOption: string) =>
	`To remove access, run \`codemem coordinator domain revoke ${groupId} <space-id> <device-id> --effect-id <new-id> ${cliOption}\` for each device above. An admin can give it the Space again later if the group is adopted and this device's records allow it: \`codemem coordinator domain access ${groupId} <space-id> --add-device <device-id>\`.`;

export class RestoredAccessRefusedError extends Error {
	readonly code = "device_refused_here";

	constructor(
		readonly refused: readonly RefusedRestoredAccess[],
		message: string,
	) {
		super(message);
		this.name = "RestoredAccessRefusedError";
	}
}

const restoreRefusal = (
	refused: readonly RefusedRestoredAccess[],
	{ groupId, cliOption }: { groupId: string; cliOption: string },
) =>
	["Nothing was saved. This device's sharing records exclude this access.", ""]
		.concat(refused.map(refusalLine), "", removal(groupId, cliOption))
		.join("\n");

/** A grant has no access to remove, so a reason that nothing clears is only stated. */
function grantRefusal({ deviceId, scopeId, spaceLabel, refusals }: RefusedRestoredAccess) {
	const reasons = [...new Set(refusals.map(({ reason }) => reason))].map((reason) =>
		REMOVAL_ONLY.has(reason) ? `${WHY[reason]}.` : `${WHY[reason]}, then try again.`,
	);
	return `Nothing was saved. This device's sharing records keep device ${deviceId} out of Space "${spaceLabel}" (${scopeId}). ${reasons.join(" ")}`;
}

function requireReadable<Row>(rows: readonly Row[], isReadable: (row: Row) => boolean) {
	if (!rows.every(isReadable)) throw new Error("coordinator_response_invalid");
	return rows;
}

const isId = (value: unknown) => typeof value === "string" && value.trim() !== "";

async function readSpaces(readers: RestoredAccessReaders) {
	return requireReadable(
		await readers.listSpaces(),
		(space) => isId(space.scope_id) && typeof space.status === "string",
	);
}

async function membersToCheck(
	readers: RestoredAccessReaders,
	scopeId: string,
	only: string | undefined,
): Promise<string[]> {
	const members = requireReadable(
		await readers.listMembers(scopeId),
		(row) => isId(row.device_id) && typeof row.status === "string",
	);
	const active = members.filter(({ status }) => status === "active");
	return active
		.map(({ device_id: deviceId }) => deviceId)
		.filter((deviceId) => only === undefined || deviceId === only);
}

/**
 * What this device refuses among the members of these Spaces. For one device, only the Spaces that
 * refuse it are read.
 */
async function readAndJudge(
	db: Database,
	readers: RestoredAccessReaders,
	{ spaces, deviceId, inAdoptedGroup }: MemberReads,
): Promise<RefusedRestoredAccess[]> {
	const members = new Map<string, string[]>();
	const mayRefuse = (scopeId: string) =>
		!deviceId || refusedHere(db, { scopeId, inAdoptedGroup }, [deviceId]).length > 0;
	// One snapshot of this device's records says which Spaces still need a read and what it refuses
	// in the others, so that no change can come in between the two.
	const judge = db.transaction(() => ({
		unread: spaces.filter(({ scope_id: id }) => !members.has(id) && mayRefuse(id)),
		refused: spaces.flatMap(({ scope_id: scopeId, label }) =>
			refusedHere(db, { scopeId, inAdoptedGroup }, members.get(scopeId) ?? []).map(
				(entry): RefusedRestoredAccess => ({ ...entry, scopeId, spaceLabel: label }),
			),
		),
	}));
	// Looked for again after the reads: this device can record an exclusion while a read waits.
	for (let pass = judge(); ; pass = judge()) {
		if (pass.unread.length === 0) return pass.refused;
		for (const { scope_id: scopeId } of pass.unread)
			members.set(scopeId, await membersToCheck(readers, scopeId, deviceId));
	}
}

/**
 * Throws `RestoredAccessRefusedError` while this device refuses any of the access that the action
 * would make count again. Call it only when this device has sharing records.
 */
export async function requireRestoredAccessAdmitted(
	db: Database,
	readers: RestoredAccessReaders,
	{ groupId, restores, deviceId }: RestoredAccess,
): Promise<void> {
	const spaces = (await readSpaces(readers)).filter(restores);
	// Asked after the Space list is accepted: a hosted coordinator's adoption is recorded from it.
	const inAdoptedGroup = await readers.isAdopted();
	const refused = await readAndJudge(db, readers, { spaces, deviceId, inAdoptedGroup });
	if (refused.length > 0) {
		const { cliOption } = readers;
		const message = restoreRefusal(refused, { groupId, cliOption });
		throw new RestoredAccessRefusedError(refused, message);
	}
}

/**
 * Throws `RestoredAccessRefusedError` while this device refuses the Space to the device that a
 * direct grant names. Call it only when this device has sharing records.
 */
export async function requireGrantAdmitted(
	db: Database,
	readers: RestoredAccessReaders,
	{ scopeId, deviceId }: { scopeId: string; deviceId: string },
): Promise<void> {
	const space = (await readSpaces(readers)).find((entry) => entry.scope_id === scopeId);
	// A list without the Space can't vouch for it.
	if (!space) throw new Error("scope_not_found");
	// Asked after the Space list is accepted, as above.
	const inAdoptedGroup = await readers.isAdopted();
	const spaceLabel = space.label ?? scopeId;
	const refused = refusedHere(db, { scopeId, inAdoptedGroup }, [deviceId]).map(
		(entry): RefusedRestoredAccess => ({ ...entry, scopeId, spaceLabel }),
	);
	const [first] = refused;
	if (first) throw new RestoredAccessRefusedError(refused, grantRefusal(first));
}

/** Whether this device has anything its rule could refuse by. False without a database. */
export function hasSharingRecords(db: Database | null): db is Database {
	return db !== null && Object.values(countSharingRecords(db)).some((count) => count > 0);
}
