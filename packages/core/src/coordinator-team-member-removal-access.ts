import {
	type AudienceEnrollment,
	type AudienceProblem,
	keyCheck,
	type RefusalReason,
} from "./coordinator-audience-derivation.js";
import {
	NAMING_JOINS,
	namesDevice,
	PERSON,
	REMOVAL_RECORDED,
} from "./coordinator-audience-entry-sql.js";
import type { DeviceRemovalBackend, RemovalStatement } from "./coordinator-device-removal.js";
import { KEY_REFUSED_SQL } from "./coordinator-key-refusal.js";
import {
	type ReceiptRange,
	revocationStatements,
	revocationsAppliedSql,
} from "./coordinator-space-membership-write.js";
import { compareCodepoints } from "./recipient-policy-identifiers.js";

/**
 * What a removal from a Team ends in a group that manages its Spaces on the coordinator: the
 * memberships of the person's devices in every active Space that names the Team, unless another
 * entry of the Space still admits the device.
 *
 * The rules are those of `deriveSpaceMembers`, in SQL, so that they run in the transaction or D1
 * batch that records the removal, whatever the number of Spaces. They differ in one way. Evidence
 * that is out of date stops an edit, but it must not stop a removal. The entry it belongs to
 * counts for nothing then, and the answer names it.
 *
 * A Team that takes reviewed devices only also refuses the unreviewed devices of the people on its
 * roster. An edit that brings that about ends the memberships itself. One can still be active when
 * the device got its person or its ownership record after the last edit.
 */

export interface RemovedMember {
	readonly groupId: string;
	readonly teamId: string;
	readonly identityId: string;
}

/** Why a device loses its access although another entry of the Space names it. */
export interface LostAccess {
	readonly scope_id: string;
	readonly device_id: string;
	readonly entry_kind: "device" | "identity" | "team";
	readonly entry_id: string;
	/** What is out of date about the entry, or why the device is refused (see `AccessLoss`). */
	readonly problem: AudienceProblem | RefusalReason;
	/** This device ID never gets the Space back, whatever is repaired or reviewed later. */
	readonly permanent: true;
}

export interface RemovalPreview {
	readonly access: RemovalAccess;
	/** Names everything that the removal would end and why, also beyond what `access` lists. */
	readonly digest: string;
}

export interface RemovalAccess {
	/** How many memberships the removal ends, or has ended. */
	readonly ended: number;
	/** The first reasons by Space and device. Each device named here loses its membership. */
	readonly lost_access: readonly LostAccess[];
	/** Whether there are more reasons than `lost_access` lists. */
	readonly truncated: boolean;
}

/** The invitations that name the removed person by email. */
export type RemovalInvitations =
	| {
			readonly checked: true;
			/** How many the removal cancels, or has just cancelled. */
			readonly cancelled: number;
			/** How many of the person's invitations to a Space stay open. */
			readonly spaces_open: number;
	  }
	/** Their storage is missing or altered, or couldn't be read. None was cancelled. */
	| { readonly checked: false };

export const INVITATIONS_NOT_CHECKED: RemovalInvitations = { checked: false };

/** The actor type of a membership that a removal from a Team ended. */
export const TEAM_MEMBER_REMOVAL_ACTOR_TYPE = "team_member_removal";
export const REMOVAL_ACCESS_LIST_SIZE = 1000;
const EVENT = "team_member_removed";

const OWNED = `(e.identity_id IS b.identity_id AND b.coordinator_id = s.coordinator_id
  AND e.key_id IS b.key_id)`;
const KEY_UNVERIFIED = `EXISTS (SELECT 1 FROM json_each(q.unverified) k
  WHERE json_extract(k.value, '$[0]') = e.device_id AND json_extract(k.value, '$[1]') = e.public_key
   AND json_extract(k.value, '$[2]') = e.fingerprint AND json_extract(k.value, '$[3]') IS e.key_id)`;
const CHOICE_CHANGED = `(c.decision = 'included'
  AND (c.ownership_binding_id IS NOT b.binding_id OR c.key_fingerprint IS NOT e.fingerprint))`;

/** Whether member `p` is recorded as removed from the entry's Team, or is being removed now. */
const MEMBER_REMOVED = `(${REMOVAL_RECORDED}
  OR (x.subject_id = q.team_id AND q.identity_id = p.identity_id))`;

/** Refused by ID, by key or for this Space, whatever the audience says. */
const DEVICE_REFUSED = `(EXISTS (SELECT 1 FROM main.coordinator_device_removals r
   WHERE r.group_id = q.group_id AND r.device_id = m.device_id AND r.lifted_at IS NULL)
  OR EXISTS (SELECT 1 FROM main.coordinator_device_revocations r
   WHERE r.subject_kind = 'device_id' AND r.subject_value = m.device_id)
  OR EXISTS (SELECT 1 FROM main.coordinator_space_device_denials r
   WHERE r.scope_id = m.scope_id AND r.device_id = m.device_id)
  OR EXISTS (SELECT 1 FROM main.coordinator_preserved_scope_vetoes r
   WHERE r.scope_id = m.scope_id AND r.device_id = m.device_id)
  OR (e.device_id IS NOT NULL AND ${KEY_REFUSED_SQL}))`;

/** 'valid', what is out of date, or null when the entry doesn't name the device. */
const ROUTE = `CASE WHEN NOT coalesce(${namesDevice(MEMBER_REMOVED)}, 0) THEN NULL
  WHEN e.device_id IS NULL THEN 'device_not_enrolled'
  WHEN x.kind = 'device' AND (x.key_fingerprint IS NOT e.fingerprint
   OR (x.ownership_binding_id IS NOT NULL AND x.ownership_binding_id IS NOT b.binding_id))
   THEN 'device_changed'
  WHEN x.kind <> 'device' AND NOT coalesce(${OWNED}, 0) THEN 'ownership_unverified'
  WHEN ${KEY_UNVERIFIED} THEN 'device_key_unverified'
  WHEN ${CHOICE_CHANGED} THEN 'team_choice_changed'
  ELSE 'valid' END`;

/** A `RefusalReason` when the Team keeps the device out, what leaves that open, or null. */
const VETO = `CASE WHEN x.kind <> 'team' THEN NULL
  WHEN EXISTS (SELECT 1 FROM main.coordinator_team_recovery_denials n
   WHERE n.group_id = q.group_id AND n.team_id = x.subject_id AND n.device_id = m.device_id)
   THEN 'device_refused'
  WHEN c.decision = 'excluded' THEN 'device_excluded'
  WHEN t.team_id IS NULL THEN 'team_unavailable'
  WHEN t.device_mode <> 'reviewed_allowlist' THEN NULL
  WHEN ${CHOICE_CHANGED} THEN 'team_choice_changed'
  WHEN c.device_id IS NULL AND EXISTS (SELECT 1
    FROM main.coordinator_team_members p WHERE p.team_id = t.team_id AND p.identity_id IN ${PERSON})
   THEN CASE WHEN ${OWNED} THEN 'device_not_reviewed' ELSE 'ownership_unverified' END END`;

/** One row for each active membership of the person in a Space that names the Team, and each entry. */
const ENTRIES_SQL = `SELECT m.scope_id, m.device_id, m.rowid AS membership, x.kind, x.subject_id,
  ${DEVICE_REFUSED} AS refused, ${ROUTE} AS route, ${VETO} AS veto
 FROM (SELECT ? AS group_id, ? AS team_id, ? AS identity_id, ? AS unverified) q
 JOIN main.coordinator_group_access g ON g.group_id = q.group_id AND g.state = 'adopted'
 CROSS JOIN (SELECT device_id FROM main.enrolled_devices WHERE group_id = ? AND identity_id = ?
  UNION SELECT device_id FROM main.coordinator_device_ownership_bindings WHERE identity_id = ?) d
 CROSS JOIN main.coordinator_scope_memberships m ON m.device_id = d.device_id AND m.status = 'active'
 CROSS JOIN main.coordinator_scopes s ON s.scope_id = m.scope_id AND s.group_id = q.group_id
  AND s.coordinator_id = g.coordinator_id AND s.status = 'active' AND s.authority_type = 'coordinator'
 CROSS JOIN main.coordinator_space_audience_entries x ON x.scope_id = m.scope_id
 ${NAMING_JOINS}
 LEFT JOIN main.coordinator_team_device_choices c ON c.team_id = t.team_id AND c.device_id = m.device_id
 WHERE EXISTS (SELECT 1 FROM main.coordinator_space_audience_entries n
  WHERE n.scope_id = m.scope_id AND n.kind = 'team' AND n.subject_id = q.team_id)`;

const PROBLEM = "coalesce(nullif(route, 'valid'), veto)";

/**
 * The memberships that end. When another entry names the device, `reasons` says why that entry
 * doesn't keep it.
 */
const LOST_SQL = `SELECT scope_id, device_id, membership,
  CASE WHEN count(route) = 0 THEN '[]'
   WHEN max(refused) OR max(veto = 'device_refused')
    THEN json_group_array(json_array(kind, subject_id, 'device_refused'))
     FILTER (WHERE route IS NOT NULL)
   WHEN max(veto = 'device_excluded')
    THEN json_group_array(json_array(kind, subject_id, veto)) FILTER (WHERE veto = 'device_excluded')
   WHEN max(veto = 'device_not_reviewed')
    THEN json_group_array(json_array(kind, subject_id, veto))
     FILTER (WHERE veto = 'device_not_reviewed')
   ELSE json_group_array(json_array(kind, subject_id, ${PROBLEM}))
    FILTER (WHERE ${PROBLEM} IS NOT NULL) END AS reasons
 FROM (${ENTRIES_SQL}) GROUP BY scope_id, device_id
 HAVING max(refused) OR count(veto) > 0 OR count(*) FILTER (WHERE route = 'valid') = 0`;

const lostValues = ({ groupId, teamId, identityId }: RemovedMember, unverified: string) => [
	...[groupId, teamId, identityId, unverified],
	...[groupId, identityId, identityId],
];

const read = (sql: string, values: RemovalStatement["values"]): RemovalStatement => ({
	sql,
	values,
	read: true,
});

function resultRows<T>(result: unknown): T[] {
	const rows = (result as { results?: unknown } | null)?.results;
	if (!Array.isArray(rows)) throw new Error("team_member_removal_incomplete");
	return rows as T[];
}

/** The count, and the entries of `source`, which has the columns of `LOST_SQL`. */
function accessReads(source: string, values: RemovalStatement["values"]): RemovalStatement[] {
	return [
		read(`SELECT count(*) AS ended FROM (${source})`, values),
		read(
			`SELECT l.scope_id, l.device_id, json_extract(o.value, '$[0]') AS entry_kind,
			  json_extract(o.value, '$[1]') AS entry_id, json_extract(o.value, '$[2]') AS problem
			 FROM (${source}) l JOIN json_each(l.reasons) o
			 ORDER BY 1, 2, 3, 4 LIMIT ${REMOVAL_ACCESS_LIST_SIZE + 1}`,
			values,
		),
	];
}

function decodeAccess([counts, entries]: readonly unknown[]): RemovalAccess {
	const ended = resultRows<{ ended: unknown }>(counts)[0]?.ended;
	if (typeof ended !== "number") throw new Error("team_member_removal_incomplete");
	const listed = resultRows<Omit<LostAccess, "permanent">>(entries);
	return {
		ended,
		lost_access: listed
			.slice(0, REMOVAL_ACCESS_LIST_SIZE)
			.map((reason) => ({ ...reason, permanent: true })),
		truncated: listed.length > REMOVAL_ACCESS_LIST_SIZE,
	};
}

/**
 * The person's enrollments whose stored fingerprint or key ID doesn't belong to their public key,
 * as JSON. SQL can't check that. Naming the bad ones means that an enrollment that changes before
 * the write counts as good, and no access ends because of the timing.
 */
export async function unverifiedKeys(
	backend: Pick<DeviceRemovalBackend, "all">,
	{ groupId, identityId }: RemovedMember,
): Promise<string> {
	const enrollments = resultRows<AudienceEnrollment>(
		await backend.all(
			read(
				`SELECT e.device_id AS deviceId, e.public_key AS publicKey,
				  e.fingerprint AS keyFingerprint, e.key_id AS keyId
				 FROM main.enrolled_devices e
				 LEFT JOIN main.coordinator_device_ownership_bindings b ON b.device_id = e.device_id
				 WHERE e.group_id = ? AND ? IN (e.identity_id, b.identity_id)`,
				[groupId, identityId],
			),
		),
	);
	const hasKey = keyCheck();
	const checked = await Promise.all(
		enrollments.map(async (row) => ({ row, good: await hasKey(row) })),
	);
	return JSON.stringify(
		checked
			.filter(({ good }) => !good)
			.map(({ row }) => [row.deviceId, row.publicKey, row.keyFingerprint, row.keyId]),
	);
}

const groupState = (groupId: string) =>
	read("SELECT state FROM main.coordinator_group_access WHERE group_id = ?", [groupId]);
const isAdopted = (result: unknown) =>
	resultRows<{ state: string }>(result)[0]?.state === "adopted";

/** D1 refuses a bound value above 2 MB. */
const MAX_VALUE_BYTES = 1_900_000;
const CHANGED = "team_member_removal_changed";

/** Every membership that ends with each of its reasons, or once with null when it has none. */
const EFFECTS_SQL = `SELECT json_array(l.scope_id, l.device_id, json(o.value)) AS effect
 FROM (${LOST_SQL}) l LEFT JOIN json_each(l.reasons) o`;

const decodeEffects = (result: unknown) =>
	resultRows<{ effect: string }>(result)
		.map(({ effect }) => effect)
		.sort(compareCodepoints);

async function effectsDigest(
	{ groupId, teamId, identityId }: RemovedMember,
	effects: readonly string[],
): Promise<string> {
	const text = JSON.stringify(["team-member-removal-v1", [groupId, teamId, identityId], effects]);
	const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** What the removal would end, or null when the group isn't adopted. */
export async function previewRemovalAccess(
	backend: DeviceRemovalBackend,
	member: RemovedMember,
): Promise<RemovalPreview | null> {
	const values = lostValues(member, await unverifiedKeys(backend, member));
	const [state, effects, ...lists] = await backend.batch([
		groupState(member.groupId),
		read(EFFECTS_SQL, values),
		...accessReads(LOST_SQL, values),
	]);
	if (!isAdopted(state)) return null;
	const digest = await effectsDigest(member, decodeEffects(effects));
	return { access: decodeAccess(lists), digest };
}

/** The effects as JSON lists, each small enough to bind. */
function effectLists(effects: readonly string[]): string[] {
	const encoder = new TextEncoder();
	const lists: string[][] = [];
	let size = Number.POSITIVE_INFINITY;
	for (const effect of effects) {
		const text = JSON.stringify(effect);
		const bytes = encoder.encode(text).length + 1;
		if (size + bytes > MAX_VALUE_BYTES) {
			lists.push([]);
			size = 1;
		}
		lists.at(-1)?.push(text);
		size += bytes;
	}
	return lists.map((texts) => `[${texts.join(",")}]`);
}

/**
 * Checks that the removal still ends what the admin reviewed. Put the statement that this returns
 * before the writes in their transaction or batch: it raises when that has changed by then. No two
 * effects are equal, so the same number of them, all known, means the same effects.
 */
export async function reviewedEffectsGuard(
	backend: Pick<DeviceRemovalBackend, "all">,
	member: RemovedMember,
	{ digest, unverified }: { readonly digest: string; readonly unverified: string },
): Promise<RemovalStatement> {
	const values = lostValues(member, unverified);
	const effects = decodeEffects(await backend.all(read(EFFECTS_SQL, values)));
	if ((await effectsDigest(member, effects)) !== digest) throw new Error(CHANGED);
	const known = effectLists(effects);
	const unknown = ["1", ...known.map(() => "effect NOT IN (SELECT value FROM json_each(?))")];
	return read(
		`SELECT CASE WHEN count(*) = ? AND count(*) FILTER (WHERE ${unknown.join(" AND ")}) = 0
		 THEN 1 ELSE json_extract('{}', '${CHANGED}') END AS reviewed FROM (${EFFECTS_SQL})`,
		[effects.length, ...known, ...values],
	);
}

export const isRemovalChanged = (error: unknown) =>
	error instanceof Error && error.message.includes(CHANGED);

export interface RemovalAccessWrite {
	readonly commitId: string;
	readonly actorId: string | null;
	readonly now: string;
	readonly unverified: string;
}

const effectPrefix = (commitId: string) => `team-removal:${commitId}:`;

function receiptStatement(member: RemovedMember, write: RemovalAccessWrite): RemovalStatement {
	const { commitId, now, unverified } = write;
	return {
		sql: `INSERT INTO main.coordinator_scope_membership_effect_receipts(
		  effect_id, action, request_json, outcome_applied, scope_id, device_id, role, status,
		  membership_epoch, coordinator_id, group_id, manifest_issuer_device_id, manifest_hash,
		  signed_manifest_json, updated_at, created_at)
		 SELECT ? || l.membership, 'revoke', json_object('commitId', ?, 'teamId', ?,
		   'identityId', ?, 'reasons', json(l.reasons)), 1, m.scope_id, m.device_id, m.role,
		  'revoked', min(m.membership_epoch + 1, ${Number.MAX_SAFE_INTEGER}), m.coordinator_id,
		  m.group_id, m.manifest_issuer_device_id, m.manifest_hash, m.signed_manifest_json, ?, ?
		 FROM (${LOST_SQL}) l JOIN main.coordinator_scope_memberships m
		  ON m.scope_id = l.scope_id AND m.device_id = l.device_id`,
		values: [
			...[effectPrefix(commitId), commitId, member.teamId, member.identityId, now, now],
			...lostValues(member, unverified),
		],
	};
}

/** Written only when the removal ended something, so a repeated request adds no row. */
function commitStatement(
	{ groupId, identityId }: RemovedMember,
	{ commitId, now }: RemovalAccessWrite,
	own: ReceiptRange,
): RemovalStatement {
	return {
		sql: `INSERT INTO main.coordinator_access_commits
		 (commit_id, group_id, kind, subject_id, event, created_at)
		 SELECT ?, ?, 'event', ?, '${EVENT}', ? WHERE EXISTS (
		  SELECT 1 FROM main.coordinator_scope_membership_effect_receipts r WHERE ${own.sql})`,
		values: [commitId, groupId, identityId, now, ...own.values],
	};
}

/** Raises when a row that should have been written is missing. The whole removal then rolls back. */
const completeStatement = (
	member: RemovedMember,
	unverified: string,
	own: ReceiptRange,
): RemovalStatement =>
	read(
		`SELECT CASE WHEN NOT EXISTS (${LOST_SQL})
		  AND NOT EXISTS (SELECT 1 FROM main.coordinator_scope_membership_effect_receipts r
		   WHERE ${own.sql} AND NOT ${revocationsAppliedSql})
		 THEN 1 ELSE json_extract('{}', 'team_member_removal_incomplete') END AS complete`,
		[...lostValues(member, unverified), ...own.values],
	);

/** Every membership that this person's removal from the Team ended, in this request or before. */
const ENDED_SQL = `SELECT r.scope_id, r.device_id, json_extract(r.request_json, '$.reasons') AS reasons
 FROM main.coordinator_access_commits c
 JOIN main.coordinator_scope_membership_effect_receipts r
  ON r.effect_id >= 'team-removal:' || c.commit_id || ':'
  AND r.effect_id < 'team-removal:' || c.commit_id || ';'
 WHERE c.group_id = ? AND c.kind = 'event' AND c.event = '${EVENT}' AND c.subject_id = ?
  AND json_extract(r.request_json, '$.teamId') = ?`;

/**
 * Put these after the statement that records the removal, in the same transaction or batch. They
 * change nothing in a group that isn't adopted. `decode` takes their results.
 */
export function endRemovalAccess(member: RemovedMember, write: RemovalAccessWrite) {
	const prefix = effectPrefix(write.commitId);
	const own: ReceiptRange = {
		sql: "r.effect_id >= ? AND r.effect_id < ?",
		values: [prefix, `${prefix.slice(0, -1)};`],
	};
	const actor = { type: TEAM_MEMBER_REMOVAL_ACTOR_TYPE, id: write.actorId };
	const statements: RemovalStatement[] = [
		receiptStatement(member, write),
		commitStatement(member, write, own),
		...revocationStatements(own, actor),
		completeStatement(member, write.unverified, own),
		groupState(member.groupId),
		...accessReads(ENDED_SQL, [member.groupId, member.identityId, member.teamId]),
	];
	const decode = (results: readonly unknown[]): RemovalAccess | null => {
		if (results.length !== statements.length) throw new Error("team_member_removal_incomplete");
		const [state, ...lists] = results.slice(-3);
		return isAdopted(state) ? decodeAccess(lists) : null;
	};
	return { statements, decode };
}
