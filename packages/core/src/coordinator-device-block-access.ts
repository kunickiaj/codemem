import { NAMING_JOINS, namesDevice, REMOVAL_RECORDED } from "./coordinator-audience-entry-sql.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	type ReceiptRange,
	revocationStatements,
	revocationsAppliedSql,
} from "./coordinator-space-membership-write.js";

/**
 * What blocking a device ends in the groups that manage their Spaces on the coordinator: every
 * active membership, in an active Space, of the blocked device ID and of each device enrolled in
 * the group with the blocked key.
 *
 * No entry can keep such a membership, so nothing is weighed here. The reasons only say which
 * entries still named the device. The access never comes back, because nothing lifts a block.
 */

export interface BlockedDevice {
	readonly deviceId: string;
	readonly publicKey: string;
	/** Null when the key has no canonical ID. Only the device ID is blocked then. */
	readonly keyId: string | null;
	/**
	 * The public key of every enrollment with this key ID, as JSON: `[public key, whether the ID
	 * belongs to it]`. SQL can't check that. The write fails when it finds a key that isn't listed.
	 */
	readonly checkedKeys: string;
	/** Selects a row while what the request says about the device still holds. */
	readonly evidence: AuthLinkStatement;
}

export interface BlockAccessWrite {
	readonly commitId: string;
	readonly actorId: string | null;
	readonly now: string;
}

/** The actor type of a membership that a block ended. */
export const DEVICE_BLOCK_ACTOR_TYPE = "device_block";
const EVENT = "device_blocked";

const CHECKED = `SELECT 1 FROM json_each(?) o WHERE json_extract(o.value, '$[0]') = k.public_key`;

/** Found through the stored blocks, so a request that recorded none ends nothing. */
const blockedMemberships = ({ evidence, ...device }: BlockedDevice): AuthLinkStatement => ({
	sql: `SELECT m.scope_id, m.device_id, m.rowid AS membership, q.group_row,
	  json_group_array(json_array(x.kind, x.subject_id, 'device_refused'))
	   FILTER (WHERE ${namesDevice(REMOVAL_RECORDED)}) AS reasons
	 FROM (SELECT g.rowid AS group_row, g.group_id, g.coordinator_id, r.subject_value AS device_id
	   FROM main.coordinator_group_access g JOIN main.coordinator_device_revocations r
	    ON r.subject_kind = 'device_id' AND r.subject_value = ? WHERE g.state = 'adopted'
	  UNION SELECT g.rowid, g.group_id, g.coordinator_id, k.device_id
	   FROM main.coordinator_group_access g JOIN main.coordinator_device_revocations r
	    ON r.subject_kind = 'ed25519_key' AND r.subject_value = ?
	   JOIN main.enrolled_devices k ON k.group_id = g.group_id
	    AND (k.public_key = ? OR (k.key_id = r.subject_value
	     AND EXISTS (${CHECKED} AND json_extract(o.value, '$[1]') = 1))) WHERE g.state = 'adopted') q
	 CROSS JOIN main.coordinator_scope_memberships m
	  ON m.device_id = q.device_id AND m.status = 'active'
	 CROSS JOIN main.coordinator_scopes s ON s.scope_id = m.scope_id AND s.group_id = q.group_id
	  AND s.coordinator_id = q.coordinator_id AND s.status = 'active'
	  AND s.authority_type = 'coordinator'
	 LEFT JOIN main.coordinator_space_audience_entries x ON x.scope_id = m.scope_id
	 ${NAMING_JOINS}
	 WHERE EXISTS (${evidence.sql}) GROUP BY m.scope_id, m.device_id`,
	values: [
		...[device.deviceId, device.keyId, device.publicKey, device.checkedKeys],
		...evidence.values,
	],
});

/** One commit for each group, because a commit belongs to one. */
const COMMIT_ID = "? || ':' || l.group_row";

function receiptStatement(
	device: BlockedDevice,
	{ commitId, now }: BlockAccessWrite,
): AuthLinkStatement {
	const lost = blockedMemberships(device);
	return {
		sql: `INSERT INTO main.coordinator_scope_membership_effect_receipts(
		  effect_id, action, request_json, outcome_applied, scope_id, device_id, role, status,
		  membership_epoch, coordinator_id, group_id, manifest_issuer_device_id, manifest_hash,
		  signed_manifest_json, updated_at, created_at)
		 SELECT 'device-block:' || ${COMMIT_ID} || ':' || l.membership, 'revoke',
		  json_object('commitId', ${COMMIT_ID}, 'blockedDeviceId', ?, 'reasons', json(l.reasons)),
		  1, m.scope_id, m.device_id, m.role, 'revoked',
		  min(m.membership_epoch + 1, ${Number.MAX_SAFE_INTEGER}), m.coordinator_id, m.group_id,
		  m.manifest_issuer_device_id, m.manifest_hash, m.signed_manifest_json, ?, ?
		 FROM (${lost.sql}) l JOIN main.coordinator_scope_memberships m
		  ON m.scope_id = l.scope_id AND m.device_id = l.device_id`,
		values: [commitId, commitId, device.deviceId, now, now, ...lost.values],
	};
}

const commitStatement = (
	{ deviceId }: BlockedDevice,
	now: string,
	own: ReceiptRange,
): AuthLinkStatement => ({
	sql: `INSERT INTO main.coordinator_access_commits
	 (commit_id, group_id, kind, subject_id, event, created_at)
	 SELECT DISTINCT json_extract(r.request_json, '$.commitId'), s.group_id, 'event', ?, '${EVENT}', ?
	 FROM main.coordinator_scope_membership_effect_receipts r
	 JOIN main.coordinator_scopes s ON s.scope_id = r.scope_id WHERE ${own.sql}`,
	values: [deviceId, now, ...own.values],
});

/** Whether receipt `r` still says that this block ended the access. Nothing else is permanent. */
const RECEIPT_KEPT = `(json_extract(r.request_json, '$.blockedDeviceId') IS ?
  AND json_type(r.request_json, '$.reasons') IS 'array'
  AND NOT EXISTS (SELECT 1 FROM json_each(r.request_json, '$.reasons') o
   WHERE json_extract(o.value, '$[2]') IS NOT 'device_refused')
  AND EXISTS (SELECT 1 FROM main.coordinator_access_commits c
   WHERE c.commit_id = json_extract(r.request_json, '$.commitId') AND c.event = '${EVENT}'
    AND instr(r.effect_id, 'device-block:' || c.commit_id || ':') = 1))`;

/** Raises when a row is missing or was changed, and the batch then rolls back. */
function completeStatement(device: BlockedDevice, own: ReceiptRange): AuthLinkStatement {
	const lost = blockedMemberships(device);
	return {
		sql: `SELECT CASE WHEN NOT EXISTS (${lost.sql})
		  AND NOT EXISTS (SELECT 1 FROM main.coordinator_scope_membership_effect_receipts r
		   WHERE ${own.sql} AND NOT (${revocationsAppliedSql} AND ${RECEIPT_KEPT}))
		  AND NOT EXISTS (SELECT 1 FROM main.enrolled_devices k
		   WHERE k.key_id = ? AND NOT EXISTS (${CHECKED}))
		 THEN 1 ELSE json_extract('{}', 'device_revocation_incomplete') END AS complete`,
		values: [
			...[...lost.values, ...own.values],
			...[device.deviceId, device.keyId, device.checkedKeys],
		],
	};
}

/** Raises when a group was adopted after the check that found none. */
export const NO_GROUP_ADOPTED: AuthLinkStatement = {
	sql: `SELECT CASE WHEN EXISTS (
	  SELECT 1 FROM main.coordinator_group_access WHERE state = 'adopted')
	 THEN json_extract('{}', 'device_revocation_incomplete') ELSE 1 END AS complete`,
	values: [],
};

/**
 * Put these after the statements that record the block, in the same transaction or batch. They
 * change nothing in a group that isn't adopted.
 */
export function endBlockedAccess(device: BlockedDevice, write: BlockAccessWrite) {
	const own: ReceiptRange = {
		sql: "r.effect_id >= ? AND r.effect_id < ?",
		values: [`device-block:${write.commitId}:`, `device-block:${write.commitId};`],
	};
	return {
		writes: [
			receiptStatement(device, write),
			commitStatement(device, write.now, own),
			...revocationStatements(own, { type: DEVICE_BLOCK_ACTOR_TYPE, id: write.actorId }),
		],
		complete: completeStatement(device, own),
	};
}
