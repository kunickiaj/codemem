import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { requireReadBatch, writeGuarded } from "./coordinator-auth-read-set.js";
import {
	AUDIENCE_ACTOR_TYPE,
	type AudienceEdit,
	type AudiencePlan,
	type AudienceRefusal,
	entryRow,
	type PinnedAudiencePlan,
	planSpaceAudience,
	readSpaceAudience,
	type SpaceAudience,
	type SpaceTarget,
} from "./coordinator-space-audience-plan.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import { matchesEnrollmentKeyEvidence } from "./coordinator-team-roster-choice-evidence.js";

export interface AudienceCommit extends AudienceEdit {
	/** The digest of the plan the admin reviewed. */
	readonly digest: string;
	/** The admin's word that every admin device runs 0.53 or newer. */
	readonly adminDevicesUpgraded: boolean;
	/** The device that signed the request, with the key that was checked. */
	readonly signedBy: { readonly deviceId: string; readonly publicKey: string };
}

export type AudienceCommitRefusal =
	| AudienceRefusal
	| {
			readonly kind: "refused";
			readonly reason:
				| "audience_plan_changed"
				| "upgrade_confirmation_required"
				| "signer_not_current";
	  };

export interface CommittedAudience extends Omit<AudiencePlan, "kind"> {
	readonly kind: "committed";
	readonly commitId: string;
}

const MAX_EPOCH = Number.MAX_SAFE_INTEGER;

const refuse = (
	reason: Exclude<AudienceCommitRefusal["reason"], AudienceRefusal["reason"]>,
): AudienceCommitRefusal => ({ kind: "refused", reason });

/**
 * The guards pin the enrollments, so a signer that is current here still is when it is written.
 * A block by key is matched through the stored key ID, so a device without a correct one is
 * refused.
 */
async function signerIsCurrent(
	{ snapshot, refusedInGroup }: PinnedAudiencePlan,
	{ deviceId, publicKey }: AudienceCommit["signedBy"],
): Promise<boolean> {
	const row = snapshot.enrollments.find((candidate) => candidate.deviceId === deviceId);
	return (
		row?.enabled === 1 &&
		row.keyRefused === 0 &&
		row.publicKey === publicKey &&
		!refusedInGroup.includes(deviceId) &&
		(await matchesEnrollmentKeyEvidence(row, row.keyFingerprint))
	);
}

interface Write {
	readonly plan: AudiencePlan;
	readonly commitId: string;
	readonly signedBy: string;
	readonly now: string;
	/** `[device ID, action]`, as JSON. The position names the change's receipt. */
	readonly changes: string;
	/** `[kind, subject ID, key fingerprint, ownership record ID]`, as JSON. */
	readonly entries: string;
}

const OWN_RECEIPTS = "r.effect_id >= ? AND r.effect_id < ?";
const effectPrefix = (commitId: string) => `audience:${commitId}:`;
/** `;` follows `:`, so this holds every effect ID of the commit and no other. */
const ownReceipts = (commitId: string) => [effectPrefix(commitId), `audience:${commitId};`];

function audienceStatements(write: Write): AuthLinkStatement[] {
	const { plan, commitId, signedBy, now, entries } = write;
	return [
		{
			sql: `INSERT INTO main.coordinator_access_commits
			 (commit_id, group_id, kind, subject_id, revision, plan_digest, signed_by_device_id, created_at)
			 VALUES (?, ?, 'audience_edit', ?, ?, ?, ?, ?)`,
			values: [commitId, plan.groupId, plan.scopeId, plan.revision, plan.digest, signedBy, now],
		},
		{
			sql: "UPDATE main.coordinator_managed_scopes SET revision = ? WHERE scope_id = ?",
			values: [plan.revision, plan.scopeId],
		},
		{
			sql: "DELETE FROM main.coordinator_space_audience_entries WHERE scope_id = ?",
			values: [plan.scopeId],
		},
		{
			sql: `INSERT INTO main.coordinator_space_audience_entries
			 (scope_id, kind, subject_id, key_fingerprint, ownership_binding_id)
			 SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'),
			  json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?)`,
			values: [plan.scopeId, entries],
		},
	];
}

/**
 * A grant copies the Space's values and a revocation keeps the membership's own. The insert has
 * no conflict clause, so it can't bring back a membership that was revoked.
 */
function membershipStatements(write: Write): AuthLinkStatement[] {
	const { plan, commitId, signedBy, now, changes } = write;
	const receiptValues = [effectPrefix(commitId), commitId, now, now, changes, plan.scopeId];
	const receipts = (sql: string) => `INSERT INTO main.coordinator_scope_membership_effect_receipts(
	 effect_id, action, request_json, outcome_applied, scope_id, device_id, role, status,
	 membership_epoch, coordinator_id, group_id, manifest_issuer_device_id, manifest_hash,
	 signed_manifest_json, updated_at, created_at) ${sql}`;
	return [
		{
			sql: receipts(`SELECT ? || c.key, 'grant', json_object('commitId', ?), 1, s.scope_id,
			 json_extract(c.value, '$[0]'), 'member', 'active', s.membership_epoch, s.coordinator_id,
			 s.group_id, s.manifest_issuer_device_id, s.manifest_hash, NULL, ?, ?
			 FROM json_each(?) c JOIN main.coordinator_scopes s ON s.scope_id = ?
			 WHERE json_extract(c.value, '$[1]') = 'grant'`),
			values: receiptValues,
		},
		{
			sql: receipts(`SELECT ? || c.key, 'revoke', json_object('commitId', ?), 1, m.scope_id,
			 m.device_id, m.role, 'revoked', min(m.membership_epoch + 1, ${MAX_EPOCH}),
			 m.coordinator_id, m.group_id, m.manifest_issuer_device_id, m.manifest_hash,
			 m.signed_manifest_json, ?, ?
			 FROM json_each(?) c JOIN main.coordinator_scope_memberships m
			  ON m.scope_id = ? AND m.device_id = json_extract(c.value, '$[0]')
			 WHERE json_extract(c.value, '$[1]') = 'revoke'`),
			values: receiptValues,
		},
		{
			sql: `INSERT INTO main.coordinator_scope_membership_audit_log(
			 effect_id, action, scope_id, device_id, role, status, membership_epoch, previous_role,
			 previous_status, previous_membership_epoch, coordinator_id, group_id, actor_type, actor_id,
			 manifest_hash, created_at)
			 SELECT r.effect_id, r.action, r.scope_id, r.device_id, r.role, r.status, r.membership_epoch,
			  m.role, m.status, m.membership_epoch, r.coordinator_id, r.group_id, '${AUDIENCE_ACTOR_TYPE}', ?,
			  r.manifest_hash, r.created_at
			 FROM main.coordinator_scope_membership_effect_receipts r
			 LEFT JOIN main.coordinator_scope_memberships m
			  ON m.scope_id = r.scope_id AND m.device_id = r.device_id
			 WHERE ${OWN_RECEIPTS}`,
			values: [signedBy, ...ownReceipts(commitId)],
		},
		{
			sql: `UPDATE main.coordinator_scope_memberships AS m
			 SET status = 'revoked', membership_epoch = r.membership_epoch, updated_at = r.updated_at
			 FROM main.coordinator_scope_membership_effect_receipts r
			 WHERE ${OWN_RECEIPTS} AND r.action = 'revoke'
			  AND m.scope_id = r.scope_id AND m.device_id = r.device_id`,
			values: ownReceipts(commitId),
		},
		{
			sql: `INSERT INTO main.coordinator_scope_memberships(
			 scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id,
			 manifest_issuer_device_id, manifest_hash, signed_manifest_json, updated_at)
			 SELECT r.scope_id, r.device_id, r.role, r.status, r.membership_epoch, r.coordinator_id,
			  r.group_id, r.manifest_issuer_device_id, r.manifest_hash, r.signed_manifest_json,
			  r.updated_at
			 FROM main.coordinator_scope_membership_effect_receipts r
			 WHERE ${OWN_RECEIPTS} AND r.action = 'grant'`,
			values: ownReceipts(commitId),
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

/**
 * Compares what is stored with the plan. It raises when a row was left out, names another device
 * or holds other values, for example because a trigger skipped or changed it without an error.
 * The whole edit then rolls back. The audience tables need no such check: the guards refuse them
 * when they have any other trigger.
 */
function completeStatement({ plan, commitId, changes }: Write): AuthLinkStatement {
	return {
		sql: `SELECT CASE WHEN (SELECT count(*) FROM json_each(?) c
		 JOIN main.coordinator_scope_membership_effect_receipts r ON r.effect_id = ? || c.key
		  AND r.scope_id = ? AND r.device_id = json_extract(c.value, '$[0]')
		  AND r.action = json_extract(c.value, '$[1]')
		  AND r.status = CASE r.action WHEN 'grant' THEN 'active' ELSE 'revoked' END
		 JOIN main.coordinator_scope_membership_audit_log a ON a.effect_id = r.effect_id
		  AND a.scope_id = r.scope_id AND a.device_id = r.device_id AND a.action = r.action
		 JOIN main.coordinator_scope_memberships m ON m.scope_id = r.scope_id
		  AND m.device_id = r.device_id AND ${WRITTEN_COLUMNS}) = json_array_length(?)
		 AND (SELECT count(*) FROM main.coordinator_scope_memberships
		  WHERE scope_id = ? AND status = 'active') = ?
		 THEN 1 ELSE json_extract('{}', 'space_audience_commit_incomplete') END AS complete`,
		values: [
			changes,
			effectPrefix(commitId),
			plan.scopeId,
			changes,
			plan.scopeId,
			plan.gains.length + plan.unchanged.length,
		],
	};
}

const changesOf = ({ gains, loses }: AudiencePlan) =>
	JSON.stringify([
		...loses.map((deviceId) => [deviceId, "revoke"]),
		...gains.map((deviceId) => [deviceId, "grant"]),
	]);

type Backend = Required<Pick<AuthLinkBackend, "first" | "readBatch" | "batch">>;

/**
 * Replaces a Space's audience and brings its memberships in line, in one transaction or batch.
 * It works the plan out again, and writes only the plan the admin reviewed.
 */
export async function commitSpaceAudience(
	backend: Backend,
	input: AudienceCommit,
	options: StorageLayoutOptions = {},
): Promise<CommittedAudience | AudienceCommitRefusal> {
	const planned = await planSpaceAudience(backend, input, options);
	if ("kind" in planned) return planned;
	const { plan: reviewed, guards } = planned;
	if (!(await signerIsCurrent(planned, input.signedBy))) return refuse("signer_not_current");
	if (reviewed.digest !== input.digest) return refuse("audience_plan_changed");
	if (reviewed.needsUpgradeConfirmation && input.adminDevicesUpgraded !== true)
		return refuse("upgrade_confirmation_required");

	const plan = { ...reviewed, revision: reviewed.revision + 1 };
	const commitId = globalThis.crypto.randomUUID();
	const write: Write = {
		plan,
		commitId,
		signedBy: input.signedBy.deviceId,
		now: new Date().toISOString(),
		changes: changesOf(plan),
		entries: JSON.stringify(plan.entries.map((entry) => Object.values(entryRow(entry)))),
	};
	const written = await writeGuarded(backend, guards, [
		...audienceStatements(write),
		...membershipStatements(write),
		completeStatement(write),
	]);
	if (written !== "committed") return refuse("audience_plan_changed");
	return { ...plan, kind: "committed", commitId };
}

/** What a store offers the audience routes. */
export interface SpaceAudienceOperations {
	read(target: SpaceTarget): Promise<SpaceAudience | AudienceRefusal>;
	/** Writes nothing. */
	preview(edit: AudienceEdit): Promise<AudiencePlan | AudienceRefusal>;
	commit(request: AudienceCommit): Promise<CommittedAudience | AudienceCommitRefusal>;
}

export function spaceAudienceOperations(
	backend: AuthLinkBackend,
	options: StorageLayoutOptions = {},
): SpaceAudienceOperations {
	const atomic: Backend = { ...backend, readBatch: requireReadBatch(backend).readBatch };
	return {
		read: (target) => readSpaceAudience(atomic, target, options),
		preview: async (edit) => {
			const planned = await planSpaceAudience(atomic, edit, options);
			return "plan" in planned ? planned.plan : planned;
		},
		commit: (request) => commitSpaceAudience(atomic, request, options),
	};
}
