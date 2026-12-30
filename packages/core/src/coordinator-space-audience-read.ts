import type {
	AudienceSnapshot,
	CoordinatorAudienceEntry,
} from "./coordinator-audience-derivation.js";
import { isAudienceId } from "./coordinator-audience-derivation.js";
import {
	ACCOUNT_HISTORY_PRESENT_SQL,
	type AudienceEvidence,
	type ChangedAccount,
	type IdSource,
	planAudienceEvidence,
} from "./coordinator-audience-evidence.js";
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
import {
	AUDIENCE_ACTOR_TYPE,
	changesOf,
	type SpaceMembershipChanges,
} from "./coordinator-space-membership-write.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import {
	teamMembershipGroupHistoryTrusted,
	teamMembershipHistoryInstalled,
} from "./coordinator-team-membership-history-read.js";
import { compareCodepoints } from "./recipient-policy-identifiers.js";

/** What one edit may touch. Ending access another way has no limit. */
export const AUDIENCE_LIMITS = {
	entries: 1_000,
	teams: 50,
	devices: 500,
	changes: 2_000,
	/** How many Spaces one Team edit may change. */
	spaces: 500,
	/** What one Team roster may hold. */
	people: 500,
	choices: 500,
	/** D1 refuses a bound value over 2 MB. Local D1 doesn't, so tests can't show it. */
	valueBytes: 1_500_000,
} as const;

export type AudienceReadBackend = Required<Pick<AuthLinkBackend, "first" | "readBatch">>;
interface StoredEntry {
	kind: CoordinatorAudienceEntry["kind"];
	subjectId: string;
	keyFingerprint: string | null;
	ownershipBindingId: string | null;
}
interface SpaceHeader {
	readonly scopeId: string;
	readonly coordinatorId: string;
	readonly groupId: string;
	readonly revision: number;
	/** 0 for an archived Space, whose memberships give no access. */
	readonly active: number;
}
type Rows = {
	storage: { audiences: number; markers: number; accountHistory: number }[];
	access: { state: string; coordinatorId: string }[];
	headers: SpaceHeader[];
	entries: (StoredEntry & { scopeId: string })[];
	denials: { scopeId: string; deviceId: string; stored: number }[];
	additions: { any: number }[];
	history: { trusted: number }[];
	[extra: `extra${number}`]: unknown[];
	[evidence: `evidence${number}`]: unknown[];
};

export const accessRead = (groupId: string): AuthRead => ({
	sql: `SELECT json_object('state', state, 'coordinatorId', coordinator_id,
	  'planDigest', plan_digest) AS row
	 FROM main.coordinator_group_access WHERE group_id = ? ORDER BY row`,
	values: [groupId],
});
export const storageRead = (options: StorageLayoutOptions): AuthRead => ({
	sql: `SELECT json_object(
		  'audiences', (${options.checkTemp ? SQLITE_SPACE_AUDIENCE_PRESENT_SQL : SPACE_AUDIENCE_PRESENT_SQL}),
		  'markers', (${options.checkTemp ? SQLITE_MANAGED_SCOPE_STORAGE_PRESENT_SQL : MANAGED_SCOPE_STORAGE_PRESENT_SQL}),
		  'accountHistory', ${ACCOUNT_HISTORY_PRESENT_SQL}
		 ) AS row`,
	values: [],
});
const groupReads = (groupId: string, options: StorageLayoutOptions) => ({
	storage: storageRead(options),
	access: accessRead(groupId),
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

export const spaceReads = ({ sql: ids, values }: IdSource) => ({
	headers: {
		sql: `SELECT json_object('scopeId', m.scope_id, 'coordinatorId', m.coordinator_id,
		  'groupId', m.group_id, 'revision', m.revision, 'active', EXISTS (
		   SELECT 1 FROM main.coordinator_scopes s WHERE s.scope_id = m.scope_id AND s.status = 'active'
		  )) AS row
		 FROM main.coordinator_managed_scopes m WHERE m.scope_id IN (${ids}) ORDER BY row`,
		values,
	},
	entries: {
		sql: `SELECT json_object('scopeId', scope_id, 'kind', kind, 'subjectId', subject_id,
		  'keyFingerprint', key_fingerprint, 'ownershipBindingId', ownership_binding_id) AS row
		 FROM main.coordinator_space_audience_entries WHERE scope_id IN (${ids}) ORDER BY row`,
		values,
	},
	denials: {
		// A veto kept from an earlier Team recovery refuses the device for this Space, as the
		// check for a transfer does.
		sql: `SELECT json_object('scopeId', scope_id, 'deviceId', device_id, 'stored', stored) AS row
		 FROM (
		  SELECT scope_id, device_id, 1 AS stored FROM main.coordinator_space_device_denials
		   WHERE scope_id IN (${ids})
		  UNION SELECT scope_id, device_id, 0 FROM main.coordinator_preserved_scope_vetoes
		   WHERE scope_id IN (${ids})
		 ) ORDER BY row`,
		values: [...values, ...values],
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

export const entryKey = (entry: CoordinatorAudienceEntry) => {
	const { kind, subjectId } = entryRow(entry);
	return `${kind}:${subjectId}`;
};
export const sortedEntries = (entries: readonly CoordinatorAudienceEntry[]) =>
	entries
		.map((entry) => storedEntry(entryRow(entry)))
		.sort((a, b) => compareCodepoints(entryKey(a), entryKey(b)));

export const isStorableId = (value: unknown) => isAudienceId(value) && value.length <= 256;

export interface SpaceEvidence {
	readonly scopeId: string;
	readonly revision: number;
	readonly entries: readonly CoordinatorAudienceEntry[];
	/** The devices with a stored denial for this Space, enrolled or not. */
	readonly deniedDeviceIds: readonly string[];
	/** Counts the devices only this Space denies as refused. */
	readonly snapshot: AudienceSnapshot;
}

type ReadProblem = "group_not_adopted" | "audience_unavailable" | "audience_too_large";

export interface AudienceReading {
	readonly coordinatorId: string;
	/** Every managed Space that was asked for, in any group and any state. */
	readonly headers: readonly SpaceHeader[];
	/** Null when the Space's evidence is missing or malformed. */
	space(header: SpaceHeader): SpaceEvidence | null;
	readonly evidence: AudienceEvidence;
	/** Whether an edit in this group has added a device before. */
	readonly hasAdded: boolean;
	/** The rows of each extra read, in order. */
	readonly extras: readonly unknown[][];
	/** A write runs these first in its own batch, so that all of the above still holds. */
	readonly guards: readonly AuthLinkStatement[];
	/** How long the batch that read the evidence took. */
	readonly batchMs: number;
}

export interface AudienceReadTarget {
	readonly groupId: string;
	readonly spaces: IdSource;
	/** Null reads no Team. */
	readonly teams: IdSource | null;
	/** Read and pinned with the rest. */
	readonly extras?: readonly AuthRead[];
	/** Set when the answer only says how things stand, so no edit, grant or turn-on follows. */
	readonly viewOnly?: boolean;
}

/**
 * Those of the devices that an event leaves to an admin's edit, because of their person's account.
 * A device is listed for its enrollment and for its ownership record, which can name two people.
 */
export function changedAccounts(
	{ evidence }: Pick<AudienceReading, "evidence">,
	deviceIds: readonly string[],
): ChangedAccount[] {
	const listed = new Set(deviceIds);
	return evidence.changedAccounts
		.filter(({ deviceId }) => listed.has(deviceId))
		.sort(
			(a, b) =>
				compareCodepoints(a.deviceId, b.deviceId) || compareCodepoints(a.identityId, b.identityId),
		);
}

/**
 * Whom each of the devices belongs to. A digest covers it for the devices that lose access, so that
 * the admin takes them from the people that the preview showed.
 */
export function ownersOf(
	{ evidence }: Pick<AudienceReading, "evidence">,
	deviceIds: readonly string[],
): (string | null)[][] {
	const enrolled = new Map(evidence.enrollments.map((row) => [row.deviceId, row]));
	const others = new Map(evidence.unenrolledOwners.map((row) => [row.deviceId, row.identityId]));
	return deviceIds.map((deviceId) => {
		const row = enrolled.get(deviceId);
		return row
			? [deviceId, row.identityId, row.ownerIdentityId, row.ownershipBindingId]
			: [deviceId, null, others.get(deviceId) ?? null, null];
	});
}

/**
 * Which key and which owner each of the devices has. A digest covers it for the devices that get
 * access, so that none gets in with another key or owner than it had in the preview.
 */
export function keysAndOwnersOf(
	{ evidence }: Pick<AudienceReading, "evidence">,
	deviceIds: readonly string[],
): (string | null)[][] {
	const listed = new Set(deviceIds);
	return evidence.enrollments
		.filter(({ deviceId }) => listed.has(deviceId))
		.map((row) => [
			row.deviceId,
			row.keyFingerprint,
			row.identityId,
			row.ownerIdentityId,
			row.ownershipBindingId,
		]);
}

/** The coordinator of an adopted group. */
function groupCoordinator({ access }: Pick<Rows, "access">): string | null {
	const [group] = access;
	return group?.state === "adopted" ? group.coordinatorId : null;
}

export const named = <Name extends "extra" | "evidence">(name: Name, reads: readonly AuthRead[]) =>
	reads.map((read, index) => [`${name}${index}` as const, read] as const);

/**
 * Measures what each read would return, because D1 can't collect more than 2 MB into one value.
 * Reading a list that is larger fails without saying why.
 */
export async function fitsInValues(
	backend: AudienceReadBackend,
	reads: readonly AuthRead[],
): Promise<boolean> {
	const sizes = await backend.readBatch<{ bytes: number }>(
		reads.map(({ sql, values }) => ({
			sql: `SELECT coalesce(sum(length(CAST(row AS BLOB)) + 1), 0) AS bytes FROM (${sql})`,
			values,
		})),
	);
	return sizes.every(([size]) => size !== undefined && size.bytes <= AUDIENCE_LIMITS.valueBytes);
}

/** Whether one edit may change this much, and D1 can bind what the write needs. */
export function withinLimits(
	{ guards }: AudienceReading,
	spaces: readonly SpaceMembershipChanges[],
): boolean {
	const changes = spaces.reduce((sum, { gains, loses }) => sum + gains.length + loses.length, 0);
	return (
		changes <= AUDIENCE_LIMITS.changes &&
		canBind([changesOf(spaces)]) &&
		guards.every(({ values }) => canBind(values))
	);
}

/** Whether D1 can bind each of these values. */
export function canBind(values: AuthLinkStatement["values"]): boolean {
	const encoder = new TextEncoder();
	return values.every(
		(value) => encoder.encode(String(value)).length <= AUDIENCE_LIMITS.valueBytes,
	);
}

function readingFrom(rows: Rows, evidence: AudienceEvidence) {
	return (header: SpaceHeader): SpaceEvidence | null => {
		const { scopeId, revision, groupId, coordinatorId } = header;
		const snapshot = evidence.spaces.get(scopeId);
		if (snapshot?.groupId !== groupId || snapshot.coordinatorId !== coordinatorId) return null;
		const ofSpace = (row: { scopeId: string }) => row.scopeId === scopeId;
		const denials = rows.denials.filter(ofSpace);
		const denied = denials.map(({ deviceId }) => deviceId);
		return {
			scopeId,
			revision,
			entries: sortedEntries(rows.entries.filter(ofSpace).map(storedEntry)),
			deniedDeviceIds: denials.filter(({ stored }) => stored === 1).map(({ deviceId }) => deviceId),
			snapshot: { ...snapshot, refusedDeviceIds: [...snapshot.refusedDeviceIds, ...denied] },
		};
	};
}

/** For a result that is only shown, which needs no history. */
const NOTHING_TO_TRUST: AuthRead = { sql: "SELECT json_object('trusted', 1) AS row", values: [] };
const historyRead = (groupId: string, { checkTemp }: StorageLayoutOptions): AuthRead => ({
	sql: `SELECT json_object('trusted', ${teamMembershipGroupHistoryTrusted(checkTemp === true)}) AS row`,
	values: [groupId, groupId],
});

/**
 * Reads everything an edit is worked out from, for any number of Spaces. The result comes from
 * one batch. The reads before it find the coordinator and the sizes.
 *
 * Unless the caller only shows the result, the group's removal history has to be trusted, and the
 * guards keep it that way until the write.
 */
export async function readAudiences(
	backend: AudienceReadBackend,
	{ groupId, spaces, teams, extras = [], viewOnly = false }: AudienceReadTarget,
	options: StorageLayoutOptions,
): Promise<AudienceReading | ReadProblem> {
	const markers = options.checkTemp
		? SQLITE_MANAGED_SCOPE_STORAGE_PRESENT_SQL
		: MANAGED_SCOPE_STORAGE_PRESENT_SQL;
	const layout = await backend.first<{ storage: string }>(groupAccessStorage(options));
	const installed = teamMembershipHistoryInstalled(options.checkTemp === true);
	const marked = await backend.first<{ present: number; accountHistory: number; history: number }>({
		sql: `SELECT (${markers}) AS present, ${ACCOUNT_HISTORY_PRESENT_SQL} AS accountHistory,
		 (${installed}) AS history`,
		values: [],
	});
	if (layout?.storage !== "present" || marked?.present !== 1) return "audience_unavailable";

	const first = await readSnapshot<Pick<Rows, "access">>(backend, { access: accessRead(groupId) });
	const coordinatorId = groupCoordinator(first.rows);
	if (coordinatorId === null) return "group_not_adopted";
	// The read of the history below names its table, which may be missing.
	if (!viewOnly && marked.history !== 1) return "audience_unavailable";

	const accountHistory = marked.accountHistory === 1;
	const evidence = planAudienceEvidence({ groupId, coordinatorId, spaces, teams, accountHistory });
	const evidenceReads = named("evidence", evidence.reads);
	const extraReads = named("extra", extras);
	const reads = {
		...groupReads(groupId, options),
		...spaceReads(spaces),
		history: viewOnly ? NOTHING_TO_TRUST : historyRead(groupId, options),
		...Object.fromEntries([...evidenceReads, ...extraReads]),
	};
	if (!(await fitsInValues(backend, Object.values(reads)))) return "audience_too_large";
	const started = Date.now();
	const { rows, guards } = await readSnapshot<Rows>(backend, reads);
	const batchMs = Date.now() - started;
	const [storage] = rows.storage;
	if (storage?.audiences !== 1 || storage.markers !== 1) return "audience_unavailable";
	// An upgrade can add the table after the first look. The write checks this row again too.
	if ((storage.accountHistory === 1) !== accountHistory) return "audience_unavailable";
	if (rows.history[0]?.trusted !== 1) return "audience_unavailable";
	const decoded = evidence.decode(evidenceReads.map(([name]) => rows[name]));
	if (!decoded || groupCoordinator(rows) !== coordinatorId) return "audience_unavailable";
	if (decoded.enrollments.length > AUDIENCE_LIMITS.devices) return "audience_too_large";
	return {
		coordinatorId,
		headers: rows.headers,
		space: readingFrom(rows, decoded),
		evidence: decoded,
		hasAdded: rows.additions[0]?.any === 1,
		extras: extraReads.map(([name]) => rows[name] ?? []),
		guards: Object.values(guards),
		batchMs,
	};
}
