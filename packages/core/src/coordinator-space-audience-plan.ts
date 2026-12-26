import {
	type AudienceDerivation,
	type AudienceEnrollment,
	type AudienceProblem,
	type AudienceSnapshot,
	type CoordinatorAudienceEntry,
	type DerivedMembers,
	deriveSpaceMembers,
	isAudienceId,
} from "./coordinator-audience-derivation.js";
import { planAudienceEvidence } from "./coordinator-audience-evidence.js";
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { type AuthRead, readSnapshot } from "./coordinator-auth-read-set.js";
import { groupAccessStorage } from "./coordinator-group-access-gate.js";
import {
	MANAGED_SCOPE_STORAGE_PRESENT_SQL,
	SQLITE_MANAGED_SCOPE_STORAGE_PRESENT_SQL,
} from "./coordinator-managed-scope-schema.js";
import {
	SPACE_AUDIENCE_PRESENT_SQL,
	SQLITE_SPACE_AUDIENCE_PRESENT_SQL,
} from "./coordinator-space-audience-schema.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import { compareCodepoints } from "./recipient-policy-identifiers.js";

/** What one edit may touch. Ending access another way has no limit. */
export const AUDIENCE_LIMITS = {
	entries: 1_000,
	teams: 50,
	devices: 500,
	changes: 2_000,
	/** D1 refuses a bound value over 2 MB. Local D1 doesn't, so tests can't show it. */
	valueBytes: 1_500_000,
} as const;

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
	readonly snapshot: AudienceSnapshot;
	/** Removed from the group or blocked, without the devices only this Space denies. */
	readonly refusedInGroup: readonly string[];
	readonly guards: readonly AuthLinkStatement[];
}

/** The actor type of a membership change that an audience edit made. */
export const AUDIENCE_ACTOR_TYPE = "space_audience";

type Backend = Required<Pick<AuthLinkBackend, "first" | "readBatch">>;
interface StoredEntry {
	kind: CoordinatorAudienceEntry["kind"];
	subjectId: string;
	keyFingerprint: string | null;
	ownershipBindingId: string | null;
}
type Rows = {
	storage: { audiences: number; markers: number }[];
	access: { state: string; coordinatorId: string }[];
	header: { coordinatorId: string; groupId: string; revision: number }[];
	entries: StoredEntry[];
	denials: { deviceId: string }[];
	additions: { any: number }[];
	[evidence: `evidence${number}`]: unknown[];
};

const refuse = (
	reason: AudienceRefusal["reason"],
	detail: Pick<AudienceRefusal, "problem" | "subjectId"> = {},
): AudienceRefusal => ({ kind: "refused", reason, ...detail });

const accessRead = (groupId: string): AuthRead => ({
	sql: `SELECT json_object('state', state, 'coordinatorId', coordinator_id) AS row
	 FROM main.coordinator_group_access WHERE group_id = ? ORDER BY row`,
	values: [groupId],
});
const headerRead = (scopeId: string): AuthRead => ({
	sql: `SELECT json_object('coordinatorId', coordinator_id, 'groupId', group_id,
	  'revision', revision) AS row
	 FROM main.coordinator_managed_scopes WHERE scope_id = ? ORDER BY row`,
	values: [scopeId],
});

const spaceReads = ({ groupId, scopeId }: SpaceTarget, options: StorageLayoutOptions) => ({
	storage: {
		sql: `SELECT json_object(
		  'audiences', (${options.checkTemp ? SQLITE_SPACE_AUDIENCE_PRESENT_SQL : SPACE_AUDIENCE_PRESENT_SQL}),
		  'markers', (${options.checkTemp ? SQLITE_MANAGED_SCOPE_STORAGE_PRESENT_SQL : MANAGED_SCOPE_STORAGE_PRESENT_SQL})
		 ) AS row`,
		values: [],
	},
	access: accessRead(groupId),
	header: headerRead(scopeId),
	entries: {
		sql: `SELECT json_object('kind', kind, 'subjectId', subject_id,
		  'keyFingerprint', key_fingerprint, 'ownershipBindingId', ownership_binding_id) AS row
		 FROM main.coordinator_space_audience_entries WHERE scope_id = ? ORDER BY row`,
		values: [scopeId],
	},
	denials: {
		// A veto kept from an earlier Team recovery refuses the device for this Space, as the
		// check for a transfer does.
		sql: `SELECT json_object('deviceId', device_id) AS row FROM (
		  SELECT device_id FROM main.coordinator_space_device_denials WHERE scope_id = ?
		  UNION SELECT device_id FROM main.coordinator_preserved_scope_vetoes WHERE scope_id = ?
		 ) ORDER BY row`,
		values: [scopeId, scopeId],
	},
	additions: {
		sql: `SELECT json_object('any', EXISTS (
		  SELECT 1 FROM main.coordinator_access_commits c
		  JOIN main.coordinator_scope_membership_audit_log a ON a.action = 'grant'
		   AND a.group_id = c.group_id AND a.actor_type = '${AUDIENCE_ACTOR_TYPE}'
		   AND a.effect_id >= 'audience:' || c.commit_id || ':'
		   AND a.effect_id < 'audience:' || c.commit_id || ';'
		  WHERE c.group_id = ? AND c.kind IN ('audience_edit', 'team_edit'))) AS row`,
		values: [groupId],
	},
});

function storedEntry(row: StoredEntry): CoordinatorAudienceEntry {
	const { kind, subjectId, keyFingerprint, ownershipBindingId } = row;
	if (kind === "identity") return { kind, identityId: subjectId };
	if (kind === "team") return { kind, teamId: subjectId };
	if (kind !== "device" || keyFingerprint === null) throw new Error("audience_read_incomplete");
	return { kind, deviceId: subjectId, keyFingerprint, ownershipBindingId };
}

/** The columns an entry is stored in. */
export function entryRow(entry: CoordinatorAudienceEntry): StoredEntry {
	const none = { keyFingerprint: null, ownershipBindingId: null };
	switch (entry.kind) {
		case "device":
			return {
				kind: "device",
				subjectId: entry.deviceId,
				keyFingerprint: entry.keyFingerprint,
				ownershipBindingId: entry.ownershipBindingId,
			};
		case "identity":
			return { kind: "identity", subjectId: entry.identityId, ...none };
		case "team":
			return { kind: "team", subjectId: entry.teamId, ...none };
	}
}

const entryKey = (entry: CoordinatorAudienceEntry) => {
	const { kind, subjectId } = entryRow(entry);
	return `${kind}:${subjectId}`;
};
const sortedEntries = (entries: readonly CoordinatorAudienceEntry[]) =>
	entries
		.map((entry) => storedEntry(entryRow(entry)))
		.sort((a, b) => compareCodepoints(entryKey(a), entryKey(b)));

const isStorableId = (value: unknown) => isAudienceId(value) && value.length <= 256;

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

interface SpaceEvidence {
	readonly rows: Rows;
	readonly snapshot: AudienceSnapshot;
	readonly refusedInGroup: readonly string[];
	readonly revision: number;
	readonly entries: readonly CoordinatorAudienceEntry[];
	readonly guards: readonly AuthLinkStatement[];
	readonly batchMs: number;
}

/** The coordinator the group and the Space both belong to, or why the Space has no audience. */
function spaceCoordinator(
	rows: Pick<Rows, "access" | "header">,
	groupId: string,
): string | AudienceRefusal {
	const [access] = rows.access;
	const [header] = rows.header;
	if (access?.state !== "adopted") return refuse("group_not_adopted");
	if (!header || header.groupId !== groupId) return refuse("space_not_found");
	if (header.coordinatorId !== access.coordinatorId) return refuse("audience_unavailable");
	return header.coordinatorId;
}

/**
 * Measures what each read would return, because D1 can't collect more than 2 MB into one value.
 * Reading a list that is larger fails without saying why.
 */
async function fitsInValues(backend: Backend, reads: readonly AuthRead[]): Promise<boolean> {
	const sizes = await backend.readBatch<{ bytes: number }>(
		reads.map(({ sql, values }) => ({
			sql: `SELECT coalesce(sum(length(CAST(row AS BLOB)) + 1), 0) AS bytes FROM (${sql})`,
			values,
		})),
	);
	return sizes.every(([size]) => size !== undefined && size.bytes <= AUDIENCE_LIMITS.valueBytes);
}

/** The result comes from one batch. The reads before it find the coordinator and the sizes. */
async function readSpace(
	backend: Backend,
	target: SpaceTarget,
	teamIds: readonly string[],
	options: StorageLayoutOptions,
): Promise<SpaceEvidence | AudienceRefusal> {
	if (![target.groupId, target.scopeId].every(isStorableId)) return refuse("audience_invalid");
	const markers = options.checkTemp
		? SQLITE_MANAGED_SCOPE_STORAGE_PRESENT_SQL
		: MANAGED_SCOPE_STORAGE_PRESENT_SQL;
	const layout = await backend.first<{ storage: string }>(groupAccessStorage(options));
	const marked = await backend.first<{ present: number }>({ sql: markers, values: [] });
	if (layout?.storage !== "present" || marked?.present !== 1) return refuse("audience_unavailable");

	const first = await readSnapshot<Pick<Rows, "access" | "header">>(backend, {
		access: accessRead(target.groupId),
		header: headerRead(target.scopeId),
	});
	const coordinatorId = spaceCoordinator(first.rows, target.groupId);
	if (typeof coordinatorId !== "string") return coordinatorId;

	const evidence = planAudienceEvidence({ ...target, coordinatorId, teamIds });
	const names = evidence.reads.map((_read, index) => `evidence${index}` as const);
	const reads = {
		...spaceReads(target, options),
		...Object.fromEntries(names.map((name, index) => [name, evidence.reads[index] as AuthRead])),
	};
	if (!(await fitsInValues(backend, Object.values(reads)))) return refuse("audience_too_large");
	const started = Date.now();
	const { rows, guards } = await readSnapshot<Rows>(backend, reads);
	const batchMs = Date.now() - started;
	const [storage] = rows.storage;
	if (storage?.audiences !== 1 || storage.markers !== 1) return refuse("audience_unavailable");
	const current = spaceCoordinator(rows, target.groupId);
	if (typeof current !== "string") return current;
	const snapshot = evidence.decode(names.map((name) => rows[name]));
	const [header] = rows.header;
	if (!snapshot || !header) return refuse("audience_unavailable");
	if (snapshot.enrollments.length > AUDIENCE_LIMITS.devices) return refuse("audience_too_large");
	const denied = rows.denials.map(({ deviceId }) => deviceId);
	return {
		rows,
		snapshot: { ...snapshot, refusedDeviceIds: [...snapshot.refusedDeviceIds, ...denied] },
		refusedInGroup: snapshot.refusedDeviceIds,
		revision: header.revision,
		entries: sortedEntries(rows.entries.map(storedEntry)),
		guards: Object.values(guards),
		batchMs,
	};
}

/** The Space's audience and members, and the devices an edit can name. */
export async function readSpaceAudience(
	backend: Backend,
	target: SpaceTarget,
	options: StorageLayoutOptions = {},
): Promise<SpaceAudience | AudienceRefusal> {
	const { groupId, scopeId } = target;
	const space = await readSpace(backend, { groupId, scopeId }, [], options);
	if ("kind" in space) return space;
	const { snapshot, revision, entries } = space;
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

function tooLarge({ guards }: SpaceEvidence, lists: DerivedMembers): boolean {
	const bytes = new TextEncoder();
	return (
		lists.gains.length + lists.loses.length > AUDIENCE_LIMITS.changes ||
		guards.some(({ values }) =>
			values.some((value) => bytes.encode(String(value)).length > AUDIENCE_LIMITS.valueBytes),
		)
	);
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
	backend: Backend,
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
	if (space.revision !== revision) return refuse("audience_revision_conflict");

	const lists: AudienceDerivation = await deriveSpaceMembers(space.snapshot, entries);
	if (lists.kind === "unavailable")
		return refuse("audience_evidence_incomplete", {
			problem: lists.problem,
			subjectId: lists.subjectId,
		});
	const changed = changedPin(space, entries);
	if (changed?.kind === "device")
		return refuse("audience_evidence_incomplete", {
			problem: "device_changed",
			subjectId: changed.deviceId,
		});
	if (tooLarge(space, lists)) return refuse("audience_too_large");

	const { gains, loses, unchanged, staysRemoved } = lists;
	const listed = new Set([...gains, ...unchanged, ...staysRemoved]);
	const plan = {
		kind: "plan" as const,
		groupId,
		scopeId,
		coordinatorId: space.snapshot.coordinatorId,
		revision,
		entries,
		gains,
		loses,
		unchanged,
		staysRemoved,
		withoutAccess: entries.flatMap((entry) =>
			entry.kind === "device" && !listed.has(entry.deviceId) ? [entry.deviceId] : [],
		),
		needsUpgradeConfirmation: gains.length > 0 && space.rows.additions[0]?.any !== 1,
	};
	return {
		plan: { ...plan, batchMs: space.batchMs, digest: await planDigest(plan) },
		snapshot: space.snapshot,
		refusedInGroup: space.refusedInGroup,
		guards: space.guards,
	};
}
