import type { AccessLoss } from "./coordinator-audience-derivation.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { usableDeviceIdSql } from "./coordinator-scope-authorization.js";

/**
 * The actor type of a membership change that an audience or Team edit made. A grant that has it
 * shows that an admin confirmed that every admin device runs 0.55 or newer.
 */
export const AUDIENCE_ACTOR_TYPE = "space_audience";

/** An ended membership that becomes active again. */
export interface MembershipReturn {
	readonly deviceId: string;
	/** The number (epoch) of the ended membership. The write needs to find exactly this one. */
	readonly endedEpoch: number;
	/** The number of the active one. */
	readonly epoch: number;
}

/** What a commit changes in one Space. */
export interface SpaceMembershipChanges {
	readonly scopeId: string;
	readonly gains: readonly string[];
	readonly loses: readonly string[];
	/** Why, for each device in `loses` that an entry still names. Stored with the change. */
	readonly lostAccess: readonly AccessLoss[];
	readonly unchanged: readonly string[];
	/** Those of the gains whose membership had ended. Only an admin's save names any. */
	readonly returns?: readonly MembershipReturn[];
}

export interface MembershipWrite {
	/** Names the commit row that this write belongs to. */
	readonly commitId: string;
	/** Who or what the audit rows name. */
	readonly actor: { readonly type: string; readonly id: string };
	readonly now: string;
	readonly spaces: readonly SpaceMembershipChanges[];
}

const MAX_EPOCH = Number.MAX_SAFE_INTEGER;
const OWN_RECEIPTS = "r.effect_id >= ? AND r.effect_id < ?";
const effectPrefix = (commitId: string) => `audience:${commitId}:`;
/** `;` follows `:`, so this holds every effect ID of the commit and no other. */
const ownReceipts = (commitId: string) => [effectPrefix(commitId), `audience:${commitId};`];

/** Selects the receipts `r` of one write, by effect ID. */
export interface ReceiptRange {
	readonly sql: string;
	readonly values: string[];
}

interface Actor {
	readonly type: string;
	readonly id: string | null;
}

/** Writes an audit row for each of these receipts. It has to run before the memberships change. */
export const auditStatement = (own: ReceiptRange, actor: Actor): AuthLinkStatement => ({
	sql: `INSERT INTO main.coordinator_scope_membership_audit_log(
			 effect_id, action, scope_id, device_id, role, status, membership_epoch, previous_role,
			 previous_status, previous_membership_epoch, coordinator_id, group_id, actor_type, actor_id,
			 manifest_hash, created_at)
			 SELECT r.effect_id, r.action, r.scope_id, r.device_id, r.role, r.status, r.membership_epoch,
			  m.role, m.status, m.membership_epoch, r.coordinator_id, r.group_id, ?, ?,
			  r.manifest_hash, r.created_at
			 FROM main.coordinator_scope_membership_effect_receipts r
			 LEFT JOIN main.coordinator_scope_memberships m
			  ON m.scope_id = r.scope_id AND m.device_id = r.device_id
			 WHERE ${own.sql}`,
	values: [actor.type, actor.id, ...own.values],
});

/**
 * Writes the audit rows, and ends the memberships that a receipt says end. The receipts hold the
 * values that a membership has afterwards.
 */
export function revocationStatements(own: ReceiptRange, actor: Actor): AuthLinkStatement[] {
	return [
		auditStatement(own, actor),
		{
			sql: `UPDATE main.coordinator_scope_memberships AS m
			 SET status = 'revoked', membership_epoch = r.membership_epoch, updated_at = r.updated_at
			 FROM main.coordinator_scope_membership_effect_receipts r
			 WHERE ${own.sql} AND r.action = 'revoke'
			  AND m.scope_id = r.scope_id AND m.device_id = r.device_id`,
			values: [...own.values],
		},
	];
}

/** The Space's audience revision, for a row that names the Space. */
const audienceRevisionSql = (row: "m" | "r") =>
	`(SELECT g.revision FROM main.coordinator_managed_scopes g WHERE g.scope_id = ${row}.scope_id)`;

/**
 * The stored request of a revocation, for change `c`. Bind the commit ID. An audience edit has
 * already stored its new revision in this batch, and a Team edit doesn't change it, so both get
 * the revision that is left after the commit.
 */
const endingRequestSql = (row: "m" | "r") => `json_object('commitId', ?,
 'reasons', json(json_extract(c.value, '$[3]')), 'audienceRevision', ${audienceRevisionSql(row)})`;

/**
 * Makes the ended memberships active that the save names. `effectIds` are the receipts of these
 * changes. Whoever adds a device in another way uses the insert, which can't do this.
 */
const returnStatement = (effectIds: string): AuthLinkStatement => ({
	sql: `UPDATE main.coordinator_scope_memberships AS m
	 SET role = r.role, status = r.status, membership_epoch = r.membership_epoch,
	  coordinator_id = r.coordinator_id, group_id = r.group_id,
	  manifest_issuer_device_id = r.manifest_issuer_device_id, manifest_hash = r.manifest_hash,
	  signed_manifest_json = r.signed_manifest_json, updated_at = r.updated_at
	 FROM main.coordinator_scope_membership_effect_receipts r
	 WHERE r.effect_id IN (SELECT value FROM json_each(?)) AND r.action = 'grant'
	  AND m.scope_id = r.scope_id AND m.device_id = r.device_id AND m.status = 'revoked'
	  AND m.membership_epoch < r.membership_epoch`,
	values: [effectIds],
});

/** The receipts of the changes that make an ended membership active. */
function returnReceipts({ commitId }: MembershipWrite, changes: string): string {
	const rows: unknown[][] = JSON.parse(changes);
	return JSON.stringify(
		rows.flatMap((change, index) => (change[5] ? [`${effectPrefix(commitId)}${index}`] : [])),
	);
}

/**
 * A grant copies the Space's values and a revocation keeps the membership's own. The insert has
 * no conflict clause, so it can't bring back a membership that was revoked.
 */
function changeStatements(write: MembershipWrite, changes: string): AuthLinkStatement[] {
	const { commitId, actor, now } = write;
	const returns = returnReceipts(write, changes);
	const receiptValues = [effectPrefix(commitId), commitId, now, now, changes];
	const receipts = (sql: string) => `INSERT INTO main.coordinator_scope_membership_effect_receipts(
	 effect_id, action, request_json, outcome_applied, scope_id, device_id, role, status,
	 membership_epoch, coordinator_id, group_id, manifest_issuer_device_id, manifest_hash,
	 signed_manifest_json, updated_at, created_at) ${sql}`;
	return [
		{
			sql: receipts(`SELECT ? || c.key, 'grant', json_object('commitId', ?), 1, s.scope_id,
			 json_extract(c.value, '$[1]'), 'member', 'active',
			 coalesce(json_extract(c.value, '$[5]'), s.membership_epoch), s.coordinator_id,
			 s.group_id, s.manifest_issuer_device_id, s.manifest_hash, NULL, ?, ?
			 FROM json_each(?) c JOIN main.coordinator_scopes s
			  ON s.scope_id = json_extract(c.value, '$[0]')
			 WHERE json_extract(c.value, '$[2]') = 'grant' AND (json_extract(c.value, '$[5]') IS NULL
			  OR EXISTS (SELECT 1 FROM main.coordinator_scope_memberships m WHERE m.scope_id = s.scope_id
			   AND m.device_id = json_extract(c.value, '$[1]') AND m.status = 'revoked'
			   AND m.membership_epoch = json_extract(c.value, '$[4]')))`),
			values: receiptValues,
		},
		{
			sql: receipts(`SELECT ? || c.key, 'revoke', ${endingRequestSql("m")}, 1, m.scope_id,
			 m.device_id, m.role, 'revoked', min(m.membership_epoch + 1, ${MAX_EPOCH}),
			 m.coordinator_id, m.group_id, m.manifest_issuer_device_id, m.manifest_hash,
			 m.signed_manifest_json, ?, ?
			 FROM json_each(?) c JOIN main.coordinator_scope_memberships m
			  ON m.scope_id = json_extract(c.value, '$[0]')
			  AND m.device_id = json_extract(c.value, '$[1]')
			 WHERE json_extract(c.value, '$[2]') = 'revoke'`),
			values: receiptValues,
		},
		...revocationStatements({ sql: OWN_RECEIPTS, values: ownReceipts(commitId) }, actor),
		returnStatement(returns),
		{
			sql: `INSERT INTO main.coordinator_scope_memberships(
			 scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id,
			 manifest_issuer_device_id, manifest_hash, signed_manifest_json, updated_at)
			 SELECT r.scope_id, r.device_id, r.role, r.status, r.membership_epoch, r.coordinator_id,
			  r.group_id, r.manifest_issuer_device_id, r.manifest_hash, r.signed_manifest_json,
			  r.updated_at
			 FROM main.coordinator_scope_membership_effect_receipts r
			 WHERE ${OWN_RECEIPTS} AND r.action = 'grant'
			  AND r.effect_id NOT IN (SELECT value FROM json_each(?))`,
			values: [...ownReceipts(commitId), returns],
		},
	];
}

const WRITTEN_COLUMNS = [
	"role",
	"status",
	"membership_epoch",
	"coordinator_id",
	"group_id",
	"manifest_issuer_device_id",
	"manifest_hash",
	"signed_manifest_json",
	"updated_at",
]
	.map((column) => `m.${column} IS r.${column}`)
	.join(" AND ");

/** Whether receipt `r` has its audit row, and the membership has the receipt's values. */
export const revocationsAppliedSql = `EXISTS (
  SELECT 1 FROM main.coordinator_scope_membership_audit_log a
  JOIN main.coordinator_scope_memberships m ON m.scope_id = r.scope_id AND m.device_id = r.device_id
  WHERE a.effect_id = r.effect_id AND a.scope_id = r.scope_id AND a.device_id = r.device_id
   AND a.action = r.action AND ${WRITTEN_COLUMNS})`;

/**
 * Compares what is stored with the plan. It raises when a row was left out, names another device
 * or holds other values, for example because a trigger skipped or changed it without an error.
 * The whole edit then rolls back. The audience tables need no such check: the guards refuse them
 * when they have any other trigger.
 */
function completeStatement(
	{ commitId, spaces }: MembershipWrite,
	changes: string,
): AuthLinkStatement {
	const active = JSON.stringify(
		spaces.map(({ scopeId, gains, unchanged }) => [scopeId, gains.length + unchanged.length]),
	);
	return {
		sql: `SELECT CASE WHEN (SELECT count(*) FROM json_each(?) c
		 JOIN main.coordinator_scope_membership_effect_receipts r ON r.effect_id = ? || c.key
		  AND r.scope_id = json_extract(c.value, '$[0]')
		  AND r.device_id = json_extract(c.value, '$[1]')
		  AND r.action = json_extract(c.value, '$[2]')
		  AND r.status = CASE r.action WHEN 'grant' THEN 'active' ELSE 'revoked' END
		  AND r.membership_epoch = coalesce(json_extract(c.value, '$[5]'), r.membership_epoch)
		  AND r.request_json = CASE r.action WHEN 'grant' THEN json_object('commitId', ?)
		   ELSE ${endingRequestSql("r")} END
		  AND (r.action = 'grant' OR ${audienceRevisionSql("r")} IS NOT NULL)
		 JOIN main.coordinator_scope_membership_audit_log a ON a.effect_id = r.effect_id
		  AND a.scope_id = r.scope_id AND a.device_id = r.device_id AND a.action = r.action
		  AND a.status = r.status AND a.membership_epoch = r.membership_epoch
		  AND a.previous_membership_epoch IS
		   coalesce(json_extract(c.value, '$[4]'), a.previous_membership_epoch)
		 JOIN main.coordinator_scope_memberships m ON m.scope_id = r.scope_id
		  AND m.device_id = r.device_id AND ${WRITTEN_COLUMNS}) = json_array_length(?)
		 AND NOT EXISTS (SELECT 1 FROM json_each(?) s
		  WHERE json_extract(s.value, '$[1]') <> (SELECT count(*)
		   FROM main.coordinator_scope_memberships
		   WHERE scope_id = json_extract(s.value, '$[0]') AND status = 'active'
		    AND ${usableDeviceIdSql("device_id")}))
		 THEN 1 ELSE json_extract('{}', 'space_audience_commit_incomplete') END AS complete`,
		values: [changes, effectPrefix(commitId), commitId, commitId, changes, active],
	};
}

/** As `[entry kind, entry ID, reason]`, the form in which a Team member removal stores them too. */
const reasonsFor = (losses: readonly AccessLoss[], deviceId: string) =>
	losses
		.filter((loss) => loss.deviceId === deviceId)
		.map(({ entryKind, entryId, reason }) => [entryKind, entryId, reason]);

function grantOf({ scopeId, returns = [] }: SpaceMembershipChanges) {
	const returning = new Map(returns.map((row) => [row.deviceId, row]));
	return (deviceId: string) => {
		const row = returning.get(deviceId);
		const grant = [scopeId, deviceId, "grant"];
		return row ? [...grant, null, row.endedEpoch, row.epoch] : grant;
	};
}

/**
 * `[Space ID, device ID, action]`, as JSON. A revocation has its reasons next, and the grant of an
 * ended membership has null, the ended number and the new one. The position names the receipt.
 */
export const changesOf = (spaces: MembershipWrite["spaces"]) =>
	JSON.stringify(
		spaces.flatMap((space) => [
			...space.loses.map((deviceId) => [
				...[space.scopeId, deviceId, "revoke"],
				reasonsFor(space.lostAccess, deviceId),
			]),
			...space.gains.map(grantOf(space)),
		]),
	);

/**
 * Writes the receipts, audit rows and memberships of one commit, and checks what was stored.
 * Put them last in the batch, behind the guards of the plan.
 */
export function membershipStatements(write: MembershipWrite): AuthLinkStatement[] {
	const changes = changesOf(write.spaces);
	return [...changeStatements(write, changes), completeStatement(write, changes)];
}
