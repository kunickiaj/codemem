import {
	type AudienceDerivation,
	type AudienceEnrollment,
	type AudienceProblem,
	type AudienceSnapshot,
	type CoordinatorAudienceEntry,
	type DerivedMembers,
	deriveSpaceMembers,
} from "./coordinator-audience-derivation.js";
import { idList } from "./coordinator-audience-evidence.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	AUDIENCE_LIMITS,
	type AudienceReadBackend,
	type AudienceReading,
	entryKey,
	entryRow,
	isStorableId,
	readAudiences,
	type SpaceEvidence,
	sortedEntries,
	withinLimits,
} from "./coordinator-space-audience-read.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

export interface SpaceTarget {
	readonly groupId: string;
	readonly scopeId: string;
}

export interface AudienceEdit extends SpaceTarget {
	/** The revision the edit is based on. */
	readonly revision: number;
	/** The whole new audience. */
	readonly entries: readonly CoordinatorAudienceEntry[];
}

export type AudienceRefusal = {
	readonly kind: "refused";
	readonly reason:
		| "audience_invalid"
		| "audience_unavailable"
		| "group_not_adopted"
		| "space_not_found"
		| "audience_revision_conflict"
		| "audience_too_large"
		| "audience_evidence_incomplete";
	/** For incomplete evidence: what is wrong, and with which device, person or Team. */
	readonly problem?: AudienceProblem;
	readonly subjectId?: string | null;
};

export interface SpaceAudience extends SpaceTarget {
	readonly kind: "audience";
	readonly coordinatorId: string;
	readonly revision: number;
	readonly entries: readonly CoordinatorAudienceEntry[];
	readonly members: AudienceSnapshot["members"];
	/** The group's devices, with the key and ownership record that a new entry has to name. */
	readonly devices: readonly Pick<
		AudienceEnrollment,
		"deviceId" | "enabled" | "keyFingerprint" | "ownershipBindingId"
	>[];
}

export interface AudiencePlan extends SpaceTarget, Omit<DerivedMembers, "kind"> {
	readonly kind: "plan";
	readonly coordinatorId: string;
	readonly revision: number;
	readonly entries: readonly CoordinatorAudienceEntry[];
	/** Devices with their own entry that get no access: removed, blocked, refused or turned off. */
	readonly withoutAccess: readonly string[];
	/**
	 * This would be the first edit in the group to add a device. An admin device older than 0.53
	 * could revoke the addition, and a revoked membership can't be granted again.
	 */
	readonly needsUpgradeConfirmation: boolean;
	/** How long the batch that read the evidence took. A commit reads the same again. */
	readonly batchMs: number;
	/** Names exactly this plan. */
	readonly digest: string;
}

/** The plan, and what a write needs to check that nothing it was worked out from has changed. */
export interface PinnedAudiencePlan {
	readonly plan: AudiencePlan;
	readonly enrollments: readonly AudienceEnrollment[];
	/** Removed from the group or blocked, without the devices only this Space denies. */
	readonly refusedInGroup: readonly string[];
	readonly guards: readonly AuthLinkStatement[];
}

const refuse = (
	reason: AudienceRefusal["reason"],
	detail: Pick<AudienceRefusal, "problem" | "subjectId"> = {},
): AudienceRefusal => ({ kind: "refused", reason, ...detail });

function validEntry(entry: CoordinatorAudienceEntry): boolean {
	const { kind, subjectId, keyFingerprint, ownershipBindingId } = entryRow(entry);
	if (!isStorableId(subjectId)) return false;
	if (kind !== "device") return true;
	return (
		/^[a-f0-9]{64}$/u.test(keyFingerprint ?? "") &&
		(ownershipBindingId === null || isStorableId(ownershipBindingId))
	);
}

function editRefusal({ revision, entries }: AudienceEdit): AudienceRefusal | null {
	const teams = entries.filter(({ kind }) => kind === "team").length;
	if (entries.length > AUDIENCE_LIMITS.entries || teams > AUDIENCE_LIMITS.teams)
		return refuse("audience_too_large");
	const valid = Number.isSafeInteger(revision) && revision >= 1 && entries.every(validEntry);
	const unique = valid && new Set(entries.map(entryKey)).size === entries.length;
	return unique ? null : refuse("audience_invalid");
}

type OneSpace = AudienceReading & { readonly found: SpaceEvidence };

async function readSpace(
	backend: AudienceReadBackend,
	{ groupId, scopeId }: SpaceTarget,
	teamIds: readonly string[],
	options: StorageLayoutOptions,
): Promise<OneSpace | AudienceRefusal> {
	if (![groupId, scopeId].every(isStorableId)) return refuse("audience_invalid");
	const target = {
		groupId,
		spaces: idList([scopeId]),
		teams: teamIds.length > 0 ? idList(teamIds) : null,
	};
	const reading = await readAudiences(backend, target, options);
	if (typeof reading === "string") return refuse(reading);
	const [header] = reading.headers;
	if (header?.groupId !== groupId) return refuse("space_not_found");
	const found = reading.space(header);
	return found ? { ...reading, found } : refuse("audience_unavailable");
}

/** The Space's audience and members, and the devices an edit can name. */
export async function readSpaceAudience(
	backend: AudienceReadBackend,
	target: SpaceTarget,
	options: StorageLayoutOptions = {},
): Promise<SpaceAudience | AudienceRefusal> {
	const { groupId, scopeId } = target;
	const space = await readSpace(backend, { groupId, scopeId }, [], options);
	if ("kind" in space) return space;
	const { snapshot, revision, entries } = space.found;
	return {
		kind: "audience",
		groupId,
		scopeId,
		coordinatorId: snapshot.coordinatorId,
		revision,
		entries,
		members: snapshot.members,
		devices: snapshot.enrollments.map((row) => ({
			deviceId: row.deviceId,
			enabled: row.enabled,
			keyFingerprint: row.keyFingerprint,
			ownershipBindingId: row.ownershipBindingId,
		})),
	};
}

/**
 * A new or changed device entry has to name the ownership record the device has now, or none
 * when it has none. The derivation accepts an older entry without one, so it can't tell.
 */
function changedPin(space: SpaceEvidence, entries: readonly CoordinatorAudienceEntry[]) {
	const stored = new Set(space.entries.map((entry) => JSON.stringify(entry)));
	const enrolled = new Map(space.snapshot.enrollments.map((row) => [row.deviceId, row]));
	return entries.find((entry) => {
		if (entry.kind !== "device" || stored.has(JSON.stringify(entry))) return false;
		const row = enrolled.get(entry.deviceId);
		return row !== undefined && row.ownershipBindingId !== entry.ownershipBindingId;
	});
}

async function planDigest(plan: Omit<AudiencePlan, "digest" | "batchMs">): Promise<string> {
	const { groupId, scopeId, coordinatorId, revision, entries } = plan;
	const { gains, loses, unchanged, staysRemoved, withoutAccess } = plan;
	const text = JSON.stringify([
		"space-audience-plan-v1",
		[groupId, scopeId, coordinatorId, revision],
		entries.map((entry) => Object.values(entryRow(entry))),
		[gains, loses, unchanged, staysRemoved, withoutAccess],
	]);
	const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Works out what an edit would change. It writes nothing and authorizes nothing: a write has to
 * run the guards in its own batch.
 */
export async function planSpaceAudience(
	backend: AudienceReadBackend,
	input: AudienceEdit,
	options: StorageLayoutOptions = {},
): Promise<PinnedAudiencePlan | AudienceRefusal> {
	const invalid = editRefusal(input);
	if (invalid) return invalid;
	const { groupId, scopeId, revision } = input;
	const entries = sortedEntries(input.entries);
	const teamIds = entries.flatMap((entry) => (entry.kind === "team" ? [entry.teamId] : []));
	const space = await readSpace(backend, { groupId, scopeId }, teamIds, options);
	if ("kind" in space) return space;
	if (space.found.revision !== revision) return refuse("audience_revision_conflict");

	const lists: AudienceDerivation = await deriveSpaceMembers(space.found.snapshot, entries);
	if (lists.kind === "unavailable")
		return refuse("audience_evidence_incomplete", {
			problem: lists.problem,
			subjectId: lists.subjectId,
		});
	const changed = changedPin(space.found, entries);
	if (changed?.kind === "device")
		return refuse("audience_evidence_incomplete", {
			problem: "device_changed",
			subjectId: changed.deviceId,
		});
	if (!withinLimits(space, [{ scopeId, ...lists }])) return refuse("audience_too_large");

	const { gains, loses, unchanged, staysRemoved } = lists;
	const listed = new Set([...gains, ...unchanged, ...staysRemoved]);
	const plan = {
		kind: "plan" as const,
		groupId,
		scopeId,
		coordinatorId: space.coordinatorId,
		revision,
		entries,
		gains,
		loses,
		unchanged,
		staysRemoved,
		withoutAccess: entries.flatMap((entry) =>
			entry.kind === "device" && !listed.has(entry.deviceId) ? [entry.deviceId] : [],
		),
		needsUpgradeConfirmation: gains.length > 0 && !space.hasAdded,
	};
	return {
		plan: { ...plan, batchMs: space.batchMs, digest: await planDigest(plan) },
		enrollments: space.evidence.enrollments,
		refusedInGroup: space.evidence.refusedDeviceIds,
		guards: space.guards,
	};
}
