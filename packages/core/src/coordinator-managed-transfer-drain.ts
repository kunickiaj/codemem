import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	captureManagedAuthorityChecks,
	type ManagedAuthorityReadOptions,
} from "./coordinator-managed-authority-compare.js";
import { MANAGED_TRANSFER_DRAIN_PRESENT_SQL } from "./coordinator-managed-transfer-drain-schema.js";
import {
	managedTransferWindowRecord,
	windowReadiness,
} from "./coordinator-managed-transfer-window.js";
import {
	isManagedRevision,
	type ManagedTransferContext,
	type ManagedTransferPermissionRequest,
	type ManagedTransferScope,
	validManagedTransferContext,
	validManagedTransferPermitCommand,
} from "./managed-transfer-permission-contract.js";

type Run = AuthLinkBackend["run"];
export type ManagedTransferDrainBackend = Pick<AuthLinkBackend, "readBatch" | "run">;
type Revision = ManagedTransferScope & { readonly authorityRevision: number };
export type ManagedTransferPermit = {
	readonly permitId: string;
	readonly requester: ManagedTransferPermissionRequest["requester"];
	readonly context: ManagedTransferContext;
};

/** Dispatch only after the signed handler authenticates the requesting role. */
export async function applyManagedTransferPermit(
	backend: ManagedTransferDrainBackend,
	request: ManagedTransferPermissionRequest,
	options: ManagedAuthorityReadOptions = {},
): Promise<boolean> {
	const { permit, requester } = request;
	if (!permit || !validManagedTransferPermitCommand(permit)) return false;
	const exact = { permitId: permit.permitId, requester, context: request };
	if (permit.action === "acquire") return acquireManagedTransferPermit(backend, exact, options);
	return completeManagedTransferPermit(backend.run, exact, options);
}

function validPermit(permit: ManagedTransferPermit): boolean {
	return (
		/^[a-f0-9]{32}$/u.test(permit.permitId) &&
		(permit.requester === "sender" || permit.requester === "receiver") &&
		validManagedTransferContext(permit.context)
	);
}

const revisionValues = (scope: Revision) => [
	scope.scopeId,
	scope.coordinatorId,
	scope.groupId,
	scope.authorityRevision,
];

function drainReady(options: ManagedAuthorityReadOptions): string {
	const present = `(${MANAGED_TRANSFER_DRAIN_PRESENT_SQL})=1`;
	if (!options.checkTemporaryTriggers) return present;
	return `(${present} AND NOT EXISTS (
	 SELECT 1 FROM temp.sqlite_schema WHERE type='trigger'
	 AND tbl_name IN ('coordinator_managed_transfer_drains','coordinator_managed_transfer_permits')
	))`;
}

/** The caller must authenticate the role before requesting admission. */
export async function acquireManagedTransferPermit(
	backend: ManagedTransferDrainBackend,
	permit: ManagedTransferPermit,
	options: ManagedAuthorityReadOptions = {},
): Promise<boolean> {
	if (!validPermit(permit)) return false;
	const { permitId, requester } = permit;
	const context = structuredClone(permit.context);
	const { digest, json } = managedTransferWindowRecord(context);
	const checks = await captureManagedAuthorityChecks(backend.readBatch, context, options);
	if (!checks) return false;
	return (
		(await backend.run({
			sql: `INSERT INTO main.coordinator_managed_transfer_permits
			(permit_id, scope_id, revision, context_digest, requester)
		 SELECT ?, m.scope_id, m.revision, w.context_digest, ?
		 FROM main.coordinator_managed_scopes m
		 JOIN main.coordinator_scopes s USING (scope_id, coordinator_id, group_id)
		 JOIN main.coordinator_managed_transfer_windows w USING (scope_id, coordinator_id, group_id)
		 WHERE m.scope_id = ? AND m.coordinator_id = ? AND m.group_id = ? AND m.revision = ?
		  AND s.membership_epoch = ? AND s.status = 'active'
		  AND w.context_digest = ? AND w.context_json = ? AND w.decision = 'allow'
		  AND ${checks.map(({ sql }) => sql).join("\n AND ")}
		  AND (${windowReadiness(options)})=1
		  AND ${drainReady(options)}
		  AND NOT EXISTS (SELECT 1 FROM main.coordinator_managed_transfer_drains d
		                  WHERE d.scope_id = m.scope_id AND d.revision = m.revision)
		 ON CONFLICT(permit_id) DO NOTHING`,
			values: [
				permitId,
				requester,
				...revisionValues(context),
				context.membershipEpoch,
				digest,
				json,
				...checks.flatMap(({ values }) => values),
			],
		})) === 1
	);
}

/** Complete only after the authenticated holder can no longer release bytes or commit a write. */
export async function completeManagedTransferPermit(
	run: Run,
	permit: ManagedTransferPermit,
	options: ManagedAuthorityReadOptions = {},
): Promise<boolean> {
	if (!validPermit(permit)) return false;
	const { context, permitId, requester } = permit;
	return (
		(await run({
			sql: `UPDATE main.coordinator_managed_transfer_permits SET completed=1
		 WHERE permit_id=? AND requester=? AND scope_id=? AND revision=?
		  AND context_digest=? AND completed=0 AND ${drainReady(options)}`,
			values: [
				permitId,
				requester,
				context.scopeId,
				context.authorityRevision,
				managedTransferWindowRecord(context).digest,
			],
		})) === 1
	);
}

/** Close admission at the exact current revision. Safe to retry. */
export async function startManagedTransferDrain(
	run: Run,
	scope: Revision,
	options: ManagedAuthorityReadOptions = {},
): Promise<boolean> {
	if (!isManagedRevision(scope.authorityRevision)) return false;
	return (
		(await run({
			sql: `INSERT INTO main.coordinator_managed_transfer_drains (scope_id, revision)
		 SELECT scope_id, revision FROM main.coordinator_managed_scopes
		 WHERE scope_id=? AND coordinator_id=? AND group_id=? AND revision=? AND ${drainReady(options)}
		 ON CONFLICT (scope_id, revision) DO UPDATE SET revision=excluded.revision`,
			values: revisionValues(scope),
		})) === 1
	);
}

/** In the same transaction, apply the policy only if this update changes exactly one row. */
export function drainedManagedRevisionUpdate(
	scope: Revision,
	options: ManagedAuthorityReadOptions = {},
): AuthLinkStatement | null {
	if (
		!isManagedRevision(scope.authorityRevision) ||
		!isManagedRevision(scope.authorityRevision + 1)
	)
		return null;
	return {
		sql: `UPDATE main.coordinator_managed_scopes AS m SET revision=revision+1
		 WHERE scope_id=? AND coordinator_id=? AND group_id=? AND revision=?
		  AND ${drainReady(options)}
		  AND EXISTS (SELECT 1 FROM main.coordinator_managed_transfer_drains d
		              WHERE d.scope_id=m.scope_id AND d.revision=m.revision)
		  AND NOT EXISTS (SELECT 1 FROM main.coordinator_managed_transfer_permits p
		                  WHERE p.scope_id=m.scope_id AND p.revision=m.revision AND p.completed=0)`,
		values: revisionValues(scope),
	};
}
