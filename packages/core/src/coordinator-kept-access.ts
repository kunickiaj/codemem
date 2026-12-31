import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { requireReadBatch } from "./coordinator-auth-read-set.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { KEPT_ACCESS, KEPT_ACCESS_PRESENT_SQL } from "./coordinator-kept-access-schema.js";
import { KEY_REFUSED_SQL } from "./coordinator-key-refusal.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import {
	teamMembershipGroupHistoryTrusted,
	teamMembershipHistoryInstalled,
} from "./coordinator-team-membership-history-read.js";

/**
 * Remembers that an admin kept the own entry of a removed person's device, so that no admin device
 * lists it as access that was left. It gives, extends and protects no access.
 *
 * A row counts while all of this holds:
 * - no Team removal of the person in the group is newer than the one it was kept after
 * - the device has the same entry, with the same key and ownership record
 * - its membership is the same one, which `membership_epoch` tells
 * - every save of the Space since has carried the row along, which `audience_revision` tells. An
 *   entry can be taken out and added again while a Team keeps the membership. A coordinator from
 *   before migration 0071 that saves the Space leaves the revision behind.
 */

/** A device's own entry in a Space, with the membership it has now. */
export interface DirectEntry {
	readonly scopeId: string;
	readonly deviceId: string;
	readonly keyFingerprint: string;
	readonly ownershipBindingId: string | null;
	readonly membershipEpoch: number;
	/** The Space's revision. Every save raises it, also one that replaces this entry. */
	readonly audienceRevision: number;
}

export interface KeptAccessView {
	/** The number of each person's newest removal from a Team of the group. */
	readonly removals: readonly { readonly identityId: string; readonly number: number }[];
	/** `keptFor` is the person for whom an admin kept the entry, while that still counts. */
	readonly entries: readonly (DirectEntry & { readonly keptFor: string | null })[];
}

export interface KeepAccessRequest {
	readonly groupId: string;
	readonly identityId: string;
	/** The number of the person's newest removal when the admin reviewed. 0 when there was none. */
	readonly reviewedRemoval: number;
	/** The `removal_seq` that the admin's own removal returned. */
	readonly removalSeq: number;
	/** The entries as the admin reviewed them. */
	readonly entries: readonly DirectEntry[];
	readonly signedBy: { readonly deviceId: string; readonly publicKey: string };
}

type Refused = { readonly kind: "refused"; readonly reason: "kept_access_unavailable" };
export type KeepAccessResult =
	| {
			readonly kind: "kept";
			/** The requested entries that count as kept now. The others are listed as before. */
			readonly stored: readonly Pick<DirectEntry, "scopeId" | "deviceId">[];
	  }
	| Refused;

export interface KeptAccessOperations {
	read(groupId: string): Promise<({ readonly kind: "view" } & KeptAccessView) | Refused>;
	keep(request: KeepAccessRequest): Promise<KeepAccessResult>;
	/**
	 * Waits for a change that can end access, and then deletes the rows whose entry or membership is
	 * gone. The answer waits at most 2 seconds for the delete and doesn't depend on it, because such
	 * a row doesn't count any more, even after the device gets access again.
	 */
	forgetAfter<T>(change: Promise<T>): Promise<T>;
}

const UNAVAILABLE: Refused = { kind: "refused", reason: "kept_access_unavailable" };
const CLEANUP_LIMIT_MS = 2_000;
const TABLE = `main.${KEPT_ACCESS}`;
const EVENTS = "main.coordinator_team_membership_events";

const presentSql = ({ checkTemp }: StorageLayoutOptions) =>
	`(${KEPT_ACCESS_PRESENT_SQL}) = 1${
		checkTemp
			? ` AND NOT EXISTS (SELECT 1 FROM temp.sqlite_schema WHERE lower(tbl_name) = '${KEPT_ACCESS}')`
			: ""
	}`;

const SOURCE_FIELDS = ["group_id", "coordinator_id", "manifest_issuer_device_id", "manifest_hash"];

/** The own entries `x` whose device is on and has access now (`isCurrentScopeMember`), in group `a`. */
const DIRECT_ENTRIES = `main.coordinator_group_access a
 JOIN main.coordinator_scopes s ON s.group_id = a.group_id AND s.coordinator_id = a.coordinator_id
  AND s.status = 'active' AND s.authority_type = 'coordinator'
 JOIN main.coordinator_managed_scopes g ON g.scope_id = s.scope_id
 JOIN main.coordinator_space_audience_entries x ON x.scope_id = s.scope_id AND x.kind = 'device'
 JOIN main.enrolled_devices e ON e.group_id = a.group_id AND e.device_id = x.subject_id
  AND e.fingerprint = x.key_fingerprint AND e.enabled = 1
 JOIN main.coordinator_scope_memberships m ON m.scope_id = s.scope_id AND m.device_id = x.subject_id
  AND m.status = 'active' AND m.membership_epoch >= s.membership_epoch
  AND ${SOURCE_FIELDS.map((field) => `(m.${field} IS NULL OR m.${field} = s.${field})`).join(" AND ")}`;

/** Whether row `k` counts for entry `x`. */
const COUNTS = `k.scope_id = x.scope_id AND k.device_id = x.subject_id AND k.group_id = a.group_id
 AND k.key_fingerprint = x.key_fingerprint AND k.ownership_binding_id IS x.ownership_binding_id
 AND k.membership_epoch = m.membership_epoch AND k.audience_revision = g.revision
 AND k.removal_number = (SELECT max(v.seq) FROM ${EVENTS} v
  WHERE v.group_id = k.group_id AND v.identity_id = k.identity_id AND v.kind = 'removed')`;

const VIEW_SQL = `SELECT x.scope_id AS scopeId, x.subject_id AS deviceId,
  x.key_fingerprint AS keyFingerprint, x.ownership_binding_id AS ownershipBindingId,
  m.membership_epoch AS membershipEpoch, g.revision AS audienceRevision, k.identity_id AS keptFor
 FROM ${DIRECT_ENTRIES} LEFT JOIN ${TABLE} k ON ${COUNTS}
 WHERE a.group_id = ? AND a.state = 'adopted' ORDER BY x.scope_id, x.subject_id`;

const REMOVALS_SQL = `SELECT identity_id AS identityId, max(seq) AS number FROM ${EVENTS}
 WHERE group_id = ? AND kind = 'removed' GROUP BY identity_id ORDER BY identity_id`;

/**
 * The signing device is still enrolled with this key, on, and not refused in the group. A block by
 * key is matched through the stored key ID, so a device without the correct one is refused.
 */
const SIGNER_CURRENT = `EXISTS (SELECT 1 FROM main.enrolled_devices e
  WHERE e.group_id = ? AND e.device_id = ? AND e.public_key = ? AND e.key_id = ?
   AND e.enabled = 1
   AND NOT EXISTS (SELECT 1 FROM main.coordinator_device_revocations
    WHERE subject_kind = 'device_id' AND subject_value = e.device_id)
   AND NOT ${KEY_REFUSED_SQL})`;

/**
 * Stores the reviewed entries that are still the same. The admin's own removal is known by the
 * number that it returned. When any other removal is newer than the review, nothing is stored.
 */
function keepStatement(
	request: KeepAccessRequest & { readonly signerKeyId: string },
	now: string,
	options: StorageLayoutOptions,
): AuthLinkStatement {
	const { groupId, identityId, reviewedRemoval, removalSeq, entries, signedBy } = request;
	const person = [groupId, identityId];
	const reviewed = entries.map((entry) => [
		...[entry.scopeId, entry.deviceId, entry.keyFingerprint],
		...[entry.ownershipBindingId, entry.membershipEpoch, entry.audienceRevision],
	]);
	return {
		sql: `INSERT INTO ${TABLE} (scope_id, device_id, group_id, identity_id, removal_number,
		  key_fingerprint, ownership_binding_id, membership_epoch, audience_revision,
		  kept_by_device_id, kept_at)
		 SELECT x.scope_id, x.subject_id, a.group_id, ?, (SELECT max(seq) FROM ${EVENTS}
		   WHERE group_id = ? AND identity_id = ? AND kind = 'removed'), x.key_fingerprint,
		  x.ownership_binding_id, m.membership_epoch, g.revision, ?, ?
		 FROM ${DIRECT_ENTRIES}
		 JOIN json_each(?) i ON json_extract(i.value, '$[0]') = x.scope_id
		  AND json_extract(i.value, '$[1]') = x.subject_id
		  AND json_extract(i.value, '$[2]') = x.key_fingerprint
		  AND json_extract(i.value, '$[3]') IS x.ownership_binding_id
		  AND json_extract(i.value, '$[4]') = m.membership_epoch
		  AND json_extract(i.value, '$[5]') = g.revision
		 WHERE a.group_id = ? AND a.state = 'adopted' AND ${SIGNER_CURRENT}
		  AND EXISTS (SELECT 1 FROM ${EVENTS}
		   WHERE group_id = ? AND identity_id = ? AND kind = 'removed' AND removal_seq = ?)
		  AND NOT EXISTS (SELECT 1 FROM ${EVENTS} WHERE group_id = ? AND identity_id = ?
		   AND kind = 'removed' AND seq > ? AND removal_seq IS NOT ?)
		  AND ${presentSql(options)}
		  AND ${teamMembershipGroupHistoryTrusted(options.checkTemp === true)}
		 ON CONFLICT (scope_id, device_id) DO UPDATE SET group_id = excluded.group_id,
		  identity_id = excluded.identity_id, removal_number = excluded.removal_number,
		  key_fingerprint = excluded.key_fingerprint,
		  ownership_binding_id = excluded.ownership_binding_id,
		  membership_epoch = excluded.membership_epoch,
		  audience_revision = excluded.audience_revision,
		  kept_by_device_id = excluded.kept_by_device_id, kept_at = excluded.kept_at`,
		values: [
			...[identityId, ...person, signedBy.deviceId, now, JSON.stringify(reviewed)],
			...[groupId, groupId, signedBy.deviceId, signedBy.publicKey, request.signerKeyId],
			...[...person, removalSeq, ...person, reviewedRemoval, removalSeq],
			...[groupId, groupId],
		],
	};
}

/** Every row whose entry or membership isn't the one that was kept. */
const FORGET_ENDED: AuthLinkStatement = {
	sql: `DELETE FROM ${TABLE} AS k WHERE NOT EXISTS (
	  SELECT 1 FROM main.coordinator_space_audience_entries x
	  JOIN main.coordinator_scope_memberships m ON m.scope_id = x.scope_id
	   AND m.device_id = x.subject_id AND m.status = 'active'
	  WHERE x.scope_id = k.scope_id AND x.kind = 'device' AND x.subject_id = k.device_id
	   AND x.key_fingerprint = k.key_fingerprint
	   AND x.ownership_binding_id IS k.ownership_binding_id
	   AND m.membership_epoch = k.membership_epoch)`,
	values: [],
};

/** Waits for work that never rejects, but only until the limit. The work goes on after that. */
async function waitAtMost(limitMs: number, work: Promise<void>): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const limit = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, limitMs);
	});
	await Promise.race([work, limit]);
	clearTimeout(timer);
}

type Reader = Pick<AuthLinkBackend, "first">;

/** Whether the table is as migrated. A failed read counts as no, so it can't stop the caller. */
async function isPresent(backend: Reader, options: StorageLayoutOptions): Promise<boolean> {
	try {
		const sql = `SELECT (${presentSql(options)}) AS present`;
		return (await backend.first<{ present: number }>({ sql, values: [] }))?.present === 1;
	} catch {
		return false;
	}
}

/**
 * After a save of a Space: deletes the rows whose entry the save took out, and moves the others on to
 * the revision that it stored. That happens only while the Space is still at that revision, because
 * a later save could have replaced an entry. The save is done by then, so a failure here can't undo
 * it. The rows then stop counting.
 */
export async function carryKeptAccess(
	backend: Pick<AuthLinkBackend, "first" | "batch">,
	{ scopeId, from, to }: { readonly scopeId: string; readonly from: number; readonly to: number },
	options: StorageLayoutOptions,
): Promise<void> {
	try {
		if (!(await isPresent(backend, options))) return;
		await backend.batch([
			FORGET_ENDED,
			{
				sql: `UPDATE ${TABLE} SET audience_revision = ? WHERE scope_id = ? AND audience_revision = ?
				 AND EXISTS (SELECT 1 FROM main.coordinator_managed_scopes
				  WHERE scope_id = ? AND revision = ?)`,
				values: [to, scopeId, from, scopeId, to],
			},
		]);
	} catch {
		// Every entry of the Space is then listed until an admin keeps it again.
	}
}

export function keptAccessOperations(
	backend: Pick<AuthLinkBackend, "first" | "readBatch" | "batch">,
	options: StorageLayoutOptions = {},
	clock: () => number = Date.now,
): KeptAccessOperations {
	const checkTemp = options.checkTemp === true;
	const { readBatch } = requireReadBatch(backend);
	/** The history is read only where its tables exist. SQLite can't prepare the check otherwise. */
	const usable = async (groupId: string): Promise<boolean> => {
		if (!(await isPresent(backend, options))) return false;
		const installed = await backend.first<{ installed: number }>({
			sql: `SELECT (${teamMembershipHistoryInstalled(checkTemp)}) AS installed`,
			values: [],
		});
		if (installed?.installed !== 1) return false;
		const trusted = await backend.first<{ trusted: number }>({
			sql: `SELECT (${teamMembershipGroupHistoryTrusted(checkTemp)}) AS trusted`,
			values: [groupId, groupId],
		});
		return trusted?.trusted === 1;
	};
	const read: KeptAccessOperations["read"] = async (groupId) => {
		if (!(await usable(groupId))) return UNAVAILABLE;
		const [removals, entries] = await readBatch<unknown>([
			{ sql: REMOVALS_SQL, values: [groupId] },
			{ sql: VIEW_SQL, values: [groupId] },
		]);
		return { kind: "view", removals, entries } as { kind: "view" } & KeptAccessView;
	};
	const forgetEnded = async (): Promise<void> => {
		try {
			if (await isPresent(backend, options)) await backend.batch([FORGET_ENDED]);
		} catch {
			// The next change of access tries to delete the rows again.
		}
	};
	return {
		read,
		keep: async (request) => {
			const { groupId, identityId, entries } = request;
			if (!(await usable(groupId))) return UNAVAILABLE;
			const signerKeyId = await ed25519KeyIdForRevocation(request.signedBy.publicKey);
			if (signerKeyId === null) return { kind: "kept", stored: [] };
			const signed = { ...request, signerKeyId };
			await backend.batch([keepStatement(signed, new Date(clock()).toISOString(), options)]);
			const now = await read(groupId);
			if (now.kind === "refused") return now;
			const isKept = ({ scopeId, deviceId, membershipEpoch }: DirectEntry) =>
				now.entries.some(
					(entry) =>
						entry.scopeId === scopeId &&
						entry.deviceId === deviceId &&
						entry.membershipEpoch === membershipEpoch &&
						entry.keptFor === identityId,
				);
			const stored = entries.filter(isKept).map(({ scopeId, deviceId }) => ({ scopeId, deviceId }));
			return { kind: "kept", stored };
		},
		forgetAfter: async (change) => {
			const answer = await change;
			await waitAtMost(CLEANUP_LIMIT_MS, forgetEnded());
			return answer;
		},
	};
}
