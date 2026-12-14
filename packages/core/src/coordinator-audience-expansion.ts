import type { TeamRosterContents } from "./coordinator-team-roster.js";
import { matchesEnrollmentKeyEvidence } from "./coordinator-team-roster-choice-evidence.js";
import { compareCodepoints, isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

type Choice = TeamRosterContents["deviceChoices"][number];
export type AudiencePin = Readonly<Omit<Choice, "decision">>;

export type CoordinatorAudienceEntry =
	| ({ readonly kind: "device" } & AudiencePin)
	| { readonly kind: "identity"; readonly identityId: string }
	| {
			readonly kind: "device_group";
			readonly ownerIdentityId: string;
			readonly deviceGroupId: string;
	  }
	| { readonly kind: "team"; readonly teamId: string };

export interface AudienceBoundary {
	readonly scopeId: string;
	readonly groupId: string;
	readonly coordinatorId: string;
}

export interface AudienceEnrollment {
	readonly deviceId: string;
	readonly identityId: string | null;
	readonly enabled: number;
	readonly keyId: string | null;
	readonly publicKey: string;
	readonly keyFingerprint: string;
	readonly ownerIdentityId: string | null;
	readonly ownerCoordinatorId: string | null;
	readonly ownerKeyId: string | null;
	readonly ownershipBindingId: string | null;
	readonly deviceRevoked: number;
	readonly keyRevoked: number;
	readonly removed: number;
}

export interface AudienceDeviceGroup {
	readonly ownerIdentityId: string;
	readonly deviceGroupId: string;
	readonly pins: readonly AudiencePin[];
}

export type AudienceRecovery =
	| { readonly kind: "held" }
	| { readonly kind: "verified"; readonly deniedDeviceIds: readonly string[] };

export interface AudienceTeam extends TeamRosterContents {
	readonly revision: number;
	readonly teamId: string;
	readonly removedIdentityIds: readonly string[];
	readonly recovery: AudienceRecovery | null;
}

/**
 * Internal evidence, never request input. All collections come from the same
 * read of this boundary, including any group and recovery evidence. Include
 * only groups whose full owner-scoped pins were read. Omit Teams without an
 * adopted roster or qualified removal read. A missing recovery is not clear.
 */
export interface AudienceSnapshot extends AudienceBoundary {
	readonly enrollments: readonly AudienceEnrollment[];
	readonly ledgerIdentityIds: readonly string[];
	readonly deviceGroups: readonly AudienceDeviceGroup[];
	readonly teams: readonly AudienceTeam[];
}

type Expansion = { kind: "complete"; deviceIds: string[] } | { kind: "unavailable" };
type Check = "current" | "inactive" | "unavailable";
type Inventory = ReadonlyMap<string, AudienceEnrollment>;
const UNAVAILABLE = { kind: "unavailable" } as const;

export function isAudienceId(value: unknown): value is string {
	return isStrictRecipientPolicyId(value) && value.isWellFormed();
}

function validPin(pin: AudiencePin): boolean {
	return (
		isAudienceId(pin.deviceId) &&
		isAudienceId(pin.ownershipBindingId) &&
		typeof pin.keyFingerprint === "string" &&
		/^[a-f0-9]{64}$/u.test(pin.keyFingerprint)
	);
}

function isFlag(value: number): boolean {
	return value === 0 || value === 1;
}

async function checkEnrollment(
	row: AudienceEnrollment,
	coordinatorId: string,
	groupPlacement?: { ownerIdentityId: string; pin: AudiencePin },
): Promise<Check> {
	const { enabled, deviceRevoked, keyRevoked, removed } = row;
	if (![enabled, deviceRevoked, keyRevoked, removed].every(isFlag)) return "unavailable";
	const disabledOrRevoked = enabled === 0 || deviceRevoked === 1;
	// Inactivity alone does not resolve a stored group placement.
	if (!groupPlacement && disabledOrRevoked) return "inactive";
	if (
		groupPlacement &&
		(groupPlacement.ownerIdentityId !== row.ownerIdentityId || !samePins(groupPlacement.pin, row))
	)
		return "unavailable";
	// An enabled enrollment alongside its unlifted removal does not show a final state.
	if (removed === 1 && !disabledOrRevoked) return "unavailable";
	if (
		!isAudienceId(row.ownershipBindingId) ||
		!isAudienceId(row.identityId) ||
		row.identityId !== row.ownerIdentityId ||
		row.ownerCoordinatorId !== coordinatorId ||
		row.keyId !== row.ownerKeyId ||
		!(await matchesEnrollmentKeyEvidence(row, row.keyFingerprint))
	)
		return "unavailable";
	return disabledOrRevoked || keyRevoked === 1 ? "inactive" : "current";
}

function samePins(pin: AudiencePin, row: AudienceEnrollment): boolean {
	return (
		pin.ownershipBindingId === row.ownershipBindingId && pin.keyFingerprint === row.keyFingerprint
	);
}

async function expandPins(
	pins: readonly AudiencePin[],
	inventory: Inventory,
	coordinatorId: string,
	ownerIdentityId?: string,
): Promise<string[] | null> {
	const devices: string[] = [];
	for (const pin of pins) {
		if (!validPin(pin)) return null;
		const row = inventory.get(pin.deviceId);
		if (!row) return null;
		const groupPlacement = ownerIdentityId === undefined ? undefined : { ownerIdentityId, pin };
		const status = await checkEnrollment(row, coordinatorId, groupPlacement);
		if (status === "inactive") continue;
		if (status !== "current") return null;
		if (!groupPlacement && !samePins(pin, row)) return null;
		devices.push(row.deviceId);
	}
	return devices;
}

async function expandIdentities(
	identities: ReadonlySet<string>,
	inventory: Inventory,
	coordinatorId: string,
	team?: {
		readonly denied: ReadonlySet<string>;
		allows: (row: AudienceEnrollment) => boolean | null;
	},
): Promise<string[] | null> {
	const devices: string[] = [];
	// Match both columns so a disagreement cannot masquerade as a missing device.
	const candidates = [...inventory.values()].filter(
		(row) =>
			(identities.has(row.identityId ?? "") || identities.has(row.ownerIdentityId ?? "")) &&
			!team?.denied.has(row.deviceId),
	);
	for (const row of candidates) {
		const status = await checkEnrollment(row, coordinatorId);
		if (status === "inactive") continue;
		if (status !== "current") return null;
		const accepted = team ? team.allows(row) : true;
		if (accepted === null) return null;
		if (accepted) devices.push(row.deviceId);
	}
	return devices;
}

function teamChoice(
	mode: TeamRosterContents["deviceMode"],
	choice: Choice | undefined,
	row: AudienceEnrollment,
): boolean | null {
	const includesByDefault = mode === "person_all_devices";
	if (!choice) return includesByDefault;
	// A stale exclusion is ambiguous. Never treat it as either current or lifted.
	if (!samePins(choice, row)) return null;
	return choice.decision === "included";
}

async function expandTeam(
	team: AudienceTeam,
	inventory: Inventory,
	coordinatorId: string,
): Promise<string[] | null> {
	const { revision, recovery, deviceMode, memberIdentityIds, removedIdentityIds, deviceChoices } =
		team;
	if (!Number.isSafeInteger(revision) || revision < 1) return null;
	if (recovery?.kind === "held") return [];
	if (
		recovery?.kind !== "verified" ||
		!Array.isArray(recovery.deniedDeviceIds) ||
		!recovery.deniedDeviceIds.every(isAudienceId)
	)
		return null;
	if (deviceMode !== "person_all_devices" && deviceMode !== "reviewed_allowlist") return null;
	if (!memberIdentityIds.every(isAudienceId) || !removedIdentityIds.every(isAudienceId))
		return null;
	const choices = new Map(deviceChoices.map((choice) => [choice.deviceId, choice]));
	if (choices.size !== deviceChoices.length || !deviceChoices.every(validChoice)) return null;
	const removed = new Set(removedIdentityIds);
	const active = new Set(memberIdentityIds.filter((id) => !removed.has(id)));
	const denied = new Set(recovery.deniedDeviceIds);
	// An inclusion whose enrollment disappeared could be a removal or a rejoin
	// in progress. A final removal without an enrollment needs its own evidence.
	if (
		active.size > 0 &&
		!deviceChoices.every(
			(choice) =>
				choice.decision === "excluded" ||
				inventory.has(choice.deviceId) ||
				denied.has(choice.deviceId),
		)
	)
		return null;
	return expandIdentities(active, inventory, coordinatorId, {
		denied,
		allows: (row) => teamChoice(deviceMode, choices.get(row.deviceId), row),
	});
}

function validChoice(choice: Choice): boolean {
	return validPin(choice) && (choice.decision === "included" || choice.decision === "excluded");
}

async function expandEntry(
	entry: CoordinatorAudienceEntry,
	snapshot: AudienceSnapshot,
	inventory: Inventory,
): Promise<string[] | null> {
	const { coordinatorId } = snapshot;
	switch (entry.kind) {
		case "device":
			return expandPins([entry], inventory, coordinatorId);
		case "identity":
			if (!isAudienceId(entry.identityId) || !snapshot.ledgerIdentityIds.includes(entry.identityId))
				return null;
			return expandIdentities(new Set([entry.identityId]), inventory, coordinatorId);
		case "device_group": {
			if (![entry.ownerIdentityId, entry.deviceGroupId].every(isAudienceId)) return null;
			const groups = snapshot.deviceGroups.filter(
				(group) =>
					group.ownerIdentityId === entry.ownerIdentityId &&
					group.deviceGroupId === entry.deviceGroupId,
			);
			const [group] = groups;
			if (!group || groups.length !== 1) return null;
			return expandPins(group.pins, inventory, coordinatorId, group.ownerIdentityId);
		}
		case "team": {
			if (!isAudienceId(entry.teamId)) return null;
			const teams = snapshot.teams.filter((team) => team.teamId === entry.teamId);
			const [team] = teams;
			if (!team || teams.length !== 1) return null;
			return expandTeam(team, inventory, coordinatorId);
		}
		default:
			return null;
	}
}

/** A point-in-time target set. Applying it later requires rechecking all evidence atomically. */
export async function expandCoordinatorAudience(
	snapshot: AudienceSnapshot | null,
	audience: readonly CoordinatorAudienceEntry[],
): Promise<Expansion> {
	if (
		!snapshot ||
		![snapshot.scopeId, snapshot.groupId, snapshot.coordinatorId].every(isAudienceId)
	)
		return UNAVAILABLE;
	const inventory = new Map(snapshot.enrollments.map((row) => [row.deviceId, row]));
	if (inventory.size !== snapshot.enrollments.length || ![...inventory.keys()].every(isAudienceId))
		return UNAVAILABLE;
	const devices = new Set<string>();
	for (const entry of audience) {
		const expansion = await expandEntry(entry, snapshot, inventory);
		if (expansion === null) return UNAVAILABLE;
		for (const id of expansion) devices.add(id);
	}
	return { kind: "complete", deviceIds: [...devices].sort(compareCodepoints) };
}
