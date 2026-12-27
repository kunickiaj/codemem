import type { Database } from "./db.js";
import {
	type DeviceIdentityInventoryInput,
	type DeviceIdentityInventoryItemV1,
	listDeviceIdentityInventory,
} from "./device-identity-inventory.js";
import { invalidateIncludedTeamDecisions } from "./identity-device-assignment.js";
import {
	isActiveUnmergedActor,
	isActiveUnmergedLocalActor,
} from "./recipient-policy-actor-eligibility.js";
import {
	canonicalRecipientPolicyJson,
	legacyRecipientPolicyDigest,
} from "./recipient-policy-identifiers.js";
import {
	canonicalRepositoryProjectIdentity,
	repositoryIdentitiesByWorkspace,
} from "./repository-mapping-aliases.js";
import { takeBackConfirmedPerson } from "./sent-memory-person.js";

export const DEVICE_IDENTITY_BINDING_VERSION = 1 as const;
const BINDING_LIMIT = 100;

export interface DeviceIdentityBindingSelectionV1 {
	deviceId: string;
	targetIdentityId: string;
	confirmed: boolean;
	allowRebind?: boolean;
}

export interface DeviceIdentityBindingPreviewRequestV1 {
	bindings: DeviceIdentityBindingSelectionV1[];
}

export interface DeviceIdentityBindingCommitRequestV1
	extends DeviceIdentityBindingPreviewRequestV1 {
	reviewedInventoryDigest: string;
}

export type DeviceIdentityBindingActionV1 = "bind" | "rebind" | "unchanged";
export type DeviceIdentityBindingStatusV1 =
	| "ready"
	| "applied"
	| "invalid"
	| "not_found"
	| "stale"
	| "conflict";

export interface DeviceIdentityBindingOutcomeV1 {
	deviceId: string;
	displayName: string;
	targetIdentityId: string;
	previousIdentityId: string | null;
	action: DeviceIdentityBindingActionV1;
	isLocal: boolean;
}

export interface DeviceIdentityBindingPreviewV1 {
	version: typeof DEVICE_IDENTITY_BINDING_VERSION;
	status: Exclude<DeviceIdentityBindingStatusV1, "applied" | "stale">;
	reviewedInventoryDigest: string;
	errorCode: string | null;
	outcomes: DeviceIdentityBindingOutcomeV1[];
	writeCount: number;
}

export interface DeviceIdentityBindingCommitV1 {
	version: typeof DEVICE_IDENTITY_BINDING_VERSION;
	status: Exclude<DeviceIdentityBindingStatusV1, "ready">;
	reviewedInventoryDigest: string;
	errorCode: string | null;
	outcomes: DeviceIdentityBindingOutcomeV1[];
	writeCount: number;
	idempotent: boolean;
}

export interface DeviceIdentityBindingContext {
	localActorId: string;
	localDeviceId: string;
	now?: () => string;
}

interface StoredBindingCommit {
	request_json: string;
	outcomes_json: string;
	write_count: number;
}

interface StoredBinding {
	identity_id: string;
	status: string;
	assignment_version: number;
}

class BindingWriteBoundaryError extends Error {
	constructor(
		readonly status: "stale" | "conflict",
		readonly errorCode: string,
	) {
		super(errorCode);
	}
}

const canonicalJson = canonicalRecipientPolicyJson;
const digest = legacyRecipientPolicyDigest;

function normalizedRequest(request: DeviceIdentityBindingPreviewRequestV1): string {
	return canonicalJson({
		bindings: request.bindings.map((binding) => ({
			deviceId: binding.deviceId,
			targetIdentityId: binding.targetIdentityId,
			confirmed: binding.confirmed,
			allowRebind: binding.allowRebind === true,
		})),
	});
}

function failure(
	status: "invalid" | "not_found" | "conflict",
	errorCode: string,
): DeviceIdentityBindingPreviewV1 {
	return {
		version: DEVICE_IDENTITY_BINDING_VERSION,
		status,
		reviewedInventoryDigest: "",
		errorCode,
		outcomes: [],
		writeCount: 0,
	};
}

function validSelection(value: DeviceIdentityBindingSelectionV1): boolean {
	return (
		typeof value?.deviceId === "string" &&
		value.deviceId.trim() === value.deviceId &&
		value.deviceId.length > 0 &&
		typeof value.targetIdentityId === "string" &&
		value.targetIdentityId.trim() === value.targetIdentityId &&
		value.targetIdentityId.length > 0 &&
		value.confirmed === true &&
		(value.allowRebind === undefined || typeof value.allowRebind === "boolean")
	);
}

function outcome(
	item: DeviceIdentityInventoryItemV1,
	selection: DeviceIdentityBindingSelectionV1,
	deviceId: string,
): DeviceIdentityBindingOutcomeV1 | DeviceIdentityBindingPreviewV1 {
	if (item.state === "service") return failure("conflict", "device_service_role");
	if (item.state === "retired") return failure("conflict", "device_retired");
	if (item.state === "pairing_required") return failure("conflict", "device_pairing_required");
	if (item.state === "conflicted") return failure("conflict", "device_evidence_conflict");
	if (item.state === "configured" && item.identityId !== selection.targetIdentityId) {
		if (selection.allowRebind !== true) {
			return failure("conflict", "device_rebind_confirmation_required");
		}
		return {
			deviceId,
			displayName: item.displayName,
			targetIdentityId: selection.targetIdentityId,
			previousIdentityId: item.identityId,
			action: "rebind",
			isLocal: item.isLocal,
		};
	}
	return {
		deviceId,
		displayName: item.displayName,
		targetIdentityId: selection.targetIdentityId,
		previousIdentityId: item.identityId,
		action: item.state === "configured" ? "unchanged" : "bind",
		isLocal: item.isLocal,
	};
}

function reviewedItemEvidence(item: DeviceIdentityInventoryItemV1): Record<string, unknown> {
	return {
		deviceId: item.deviceId,
		evidenceDeviceIds: item.evidenceDeviceIds,
		state: item.state,
		identityId: item.identityId,
		validatedFingerprint: item.validatedFingerprint,
		isLocal: item.isLocal,
		sources: item.sources,
		conflictCodes: item.conflictCodes,
	};
}

/**
 * The bindings that device removal ended, among the devices under review. The
 * inventory leaves an ended binding out, so a device that was bound, removed,
 * and paired again looks exactly as it did before its first bind. Without this
 * evidence the new confirmation would digest to the first commit and be read as
 * a stale retry of it. The end time makes a confirmation after each removal a
 * commit of its own.
 */
function endedBindingEvidence(
	db: Database,
	selectedItems: DeviceIdentityInventoryItemV1[],
): Array<{ deviceId: string; status: string; endedAt: string }> {
	const ended = db.prepare(
		"SELECT status, updated_at FROM identity_devices WHERE device_id = ? AND status = 'removed'",
	);
	const deviceIds = [...new Set(selectedItems.flatMap((item) => item.evidenceDeviceIds))];
	return deviceIds.toSorted().flatMap((deviceId) => {
		const row = ended.get(deviceId) as { status: string; updated_at: string } | undefined;
		return row ? [{ deviceId, status: row.status, endedAt: row.updated_at }] : [];
	});
}

function reviewedDigest(
	db: Database,
	reviewed: {
		selectedItems: DeviceIdentityInventoryItemV1[];
		inventory: ReturnType<typeof listDeviceIdentityInventory>;
		request: DeviceIdentityBindingPreviewRequestV1;
	},
): string {
	const endedBindings = endedBindingEvidence(db, reviewed.selectedItems);
	return digest("device-identity-binding-preview-v1", {
		selectedItems: reviewed.selectedItems.map(reviewedItemEvidence),
		coordinatorAvailability: reviewed.inventory.coordinatorEvidence.availability,
		inventoryTruncated: reviewed.inventory.truncated,
		request: JSON.parse(normalizedRequest(reviewed.request)),
		// Present only when a binding ended, so every other digest is what it was before.
		...(endedBindings.length > 0 ? { endedBindings } : {}),
	});
}

export function previewDeviceIdentityBindings(
	db: Database,
	inventoryInput: DeviceIdentityInventoryInput,
	request: DeviceIdentityBindingPreviewRequestV1,
): DeviceIdentityBindingPreviewV1 {
	if (
		!request ||
		!Array.isArray(request.bindings) ||
		request.bindings.length === 0 ||
		request.bindings.length > BINDING_LIMIT ||
		request.bindings.some((binding) => !validSelection(binding))
	) {
		return failure("invalid", "binding_request_invalid");
	}
	const deviceIds = request.bindings.map((binding) => binding.deviceId);
	if (new Set(deviceIds).size !== deviceIds.length) {
		return failure("invalid", "duplicate_device_id");
	}
	const inventory = listDeviceIdentityInventory(db, inventoryInput);
	if (inventory.truncated) return failure("conflict", "device_inventory_truncated");
	const inventoryByDeviceId = new Map(inventory.items.map((item) => [item.deviceId, item]));
	const selectedItems: DeviceIdentityInventoryItemV1[] = [];
	for (const selection of request.bindings) {
		const item = inventoryByDeviceId.get(selection.deviceId);
		if (!item) return failure("not_found", "device_not_found");
		selectedItems.push(item);
	}
	if (inventory.coordinatorEvidence.availability !== "available") {
		const localOnlyWithoutCoordinator =
			inventory.coordinatorEvidence.safeErrorCode === "coordinator_not_configured" &&
			selectedItems.every((item) => item.isLocal);
		if (!localOnlyWithoutCoordinator) {
			return failure("conflict", "device_inventory_incomplete");
		}
	}
	const outcomes: DeviceIdentityBindingOutcomeV1[] = [];
	for (const [index, selection] of request.bindings.entries()) {
		if (!isActiveUnmergedActor(db, selection.targetIdentityId)) {
			return failure("not_found", "target_identity_unavailable");
		}
		const item = selectedItems[index];
		if (!item) return failure("not_found", "device_not_found");
		let authoritativeDeviceId = item.deviceId;
		if (item.state === "configured") {
			const activeBindingDeviceIds = item.evidenceDeviceIds.filter(
				(deviceId) => currentBinding(db, deviceId)?.status === "active",
			);
			if (activeBindingDeviceIds.length !== 1) {
				return failure("conflict", "device_evidence_conflict");
			}
			authoritativeDeviceId = activeBindingDeviceIds[0] ?? item.deviceId;
		}
		const planned = outcome(item, selection, authoritativeDeviceId);
		if ("status" in planned) return planned;
		outcomes.push(planned);
	}
	const reviewedInventoryDigest = reviewedDigest(db, { selectedItems, inventory, request });
	return {
		version: DEVICE_IDENTITY_BINDING_VERSION,
		status: "ready",
		reviewedInventoryDigest,
		errorCode: null,
		outcomes,
		writeCount: outcomes.filter((item) => item.action !== "unchanged").length,
	};
}

function currentBinding(db: Database, deviceId: string): StoredBinding | undefined {
	return db
		.prepare(
			`SELECT identity_id, status, assignment_version FROM identity_devices
			 WHERE device_id = ?`,
		)
		.get(deviceId) as StoredBinding | undefined;
}

function exactRetry(
	db: Database,
	inventoryInput: DeviceIdentityInventoryInput,
	commitDigest: string,
	requestJson: string,
	request: DeviceIdentityBindingCommitRequestV1,
): DeviceIdentityBindingCommitV1 | null {
	const stored = db
		.prepare(
			`SELECT request_json, outcomes_json, write_count
			 FROM device_identity_binding_commits WHERE commit_digest = ?`,
		)
		.get(commitDigest) as StoredBindingCommit | undefined;
	if (!stored) return null;
	if (stored.request_json !== requestJson) {
		return {
			...failure("conflict", "binding_commit_conflict"),
			status: "conflict",
			reviewedInventoryDigest: request.reviewedInventoryDigest,
			idempotent: false,
		};
	}
	const outcomes = JSON.parse(stored.outcomes_json) as DeviceIdentityBindingOutcomeV1[];
	const stillApplied = outcomes.every((item) => {
		const binding = currentBinding(db, item.deviceId);
		return (
			binding?.status === "active" &&
			binding.identity_id === item.targetIdentityId &&
			isActiveUnmergedActor(db, item.targetIdentityId)
		);
	});
	if (!stillApplied) {
		return {
			version: DEVICE_IDENTITY_BINDING_VERSION,
			status: "stale",
			reviewedInventoryDigest: request.reviewedInventoryDigest,
			errorCode: "binding_retry_stale",
			outcomes: [],
			writeCount: 0,
			idempotent: false,
		};
	}
	const revalidated = previewDeviceIdentityBindings(db, inventoryInput, request);
	if (
		revalidated.status === "invalid" ||
		revalidated.status === "not_found" ||
		revalidated.status === "conflict"
	) {
		return {
			...revalidated,
			status: revalidated.status,
			reviewedInventoryDigest: request.reviewedInventoryDigest,
			idempotent: false,
		};
	}
	if (revalidated.outcomes.some((item) => item.action !== "unchanged")) {
		return {
			version: DEVICE_IDENTITY_BINDING_VERSION,
			status: "stale",
			reviewedInventoryDigest: request.reviewedInventoryDigest,
			errorCode: "binding_retry_stale",
			outcomes: [],
			writeCount: 0,
			idempotent: false,
		};
	}
	return {
		version: DEVICE_IDENTITY_BINDING_VERSION,
		status: "applied",
		reviewedInventoryDigest: request.reviewedInventoryDigest,
		errorCode: null,
		outcomes,
		writeCount: 0,
		idempotent: true,
	};
}

interface BindingRowValues {
	revision: string;
	commitDigest: string;
	idempotencyKey: string;
	now: string;
}

export interface EndedBindingReactivation {
	deviceId: string;
	targetIdentityId: string;
	displayName: string;
	provenance: string;
	revision: string;
	migrationState: string;
	sourceFingerprint: string | null;
	idempotencyKey: string;
	now: string;
}

/**
 * The one write that makes a binding that device removal ended active again.
 * Its callers are an explicit bind in Devices, a coordinator enrollment the
 * current snapshot lists, and an invitation the device just accepted. The row
 * is reused, so per-Team decisions for the same Identity still apply. A
 * different Identity raises `assignment_version` through the table's trigger
 * and returns reviewed-Team inclusions to unresolved, as any reassignment does.
 * Returns null when the device has no ended binding.
 */
export function reactivateEndedBindingInTransaction(
	db: Database,
	input: EndedBindingReactivation,
): { assignmentVersion: number; previousIdentityId: string } | null {
	if (!db.inTransaction) throw new Error("binding_reactivation_transaction_required");
	const ended = currentBinding(db, input.deviceId);
	if (ended?.status !== "removed") return null;
	db.prepare(
		`UPDATE identity_devices SET identity_id = ?, display_name = ?, status = 'active',
		 provenance = ?, revision = ?, migration_state = ?, source_fingerprint = ?,
		 idempotency_key = ?, updated_at = ?
		 WHERE device_id = ? AND status = 'removed'`,
	).run(
		input.targetIdentityId,
		input.displayName,
		input.provenance,
		input.revision,
		input.migrationState,
		input.sourceFingerprint,
		input.idempotencyKey,
		input.now,
		input.deviceId,
	);
	if (ended.identity_id !== input.targetIdentityId) {
		invalidateIncludedTeamDecisions(db, input.deviceId, input.now);
	}
	const assignmentVersion = currentBinding(db, input.deviceId)?.assignment_version ?? 0;
	wakeRecipientPoliciesForIdentities(db, [ended.identity_id, input.targetIdentityId], input.now);
	return { assignmentVersion, previousIdentityId: ended.identity_id };
}

/** Binds a device that has no binding, or only one that device removal ended. */
function bindDevice(
	db: Database,
	outcome: DeviceIdentityBindingOutcomeV1,
	before: StoredBinding | undefined,
	row: BindingRowValues,
): void {
	if (before && before.status !== "removed") {
		throw new BindingWriteBoundaryError("conflict", "binding_write_conflict");
	}
	if (before) {
		const reactivated = reactivateEndedBindingInTransaction(db, {
			deviceId: outcome.deviceId,
			targetIdentityId: outcome.targetIdentityId,
			displayName: outcome.displayName,
			provenance: "user_confirmed_identity_setup",
			revision: row.revision,
			migrationState: "user_managed",
			sourceFingerprint: row.commitDigest,
			idempotencyKey: row.idempotencyKey,
			now: row.now,
		});
		if (!reactivated) throw new BindingWriteBoundaryError("stale", "binding_write_stale");
		return;
	}
	db.prepare(
		`INSERT INTO identity_devices(
		 device_id, identity_id, display_name, status, provenance, revision, migration_state,
		 source_fingerprint, idempotency_key, created_at, updated_at
		 ) VALUES (?, ?, ?, 'active', 'user_confirmed_identity_setup', ?, 'user_managed', ?, ?, ?, ?)`,
	).run(
		outcome.deviceId,
		outcome.targetIdentityId,
		outcome.displayName,
		row.revision,
		row.commitDigest,
		row.idempotencyKey,
		row.now,
		row.now,
	);
}

function writeBinding(
	db: Database,
	context: DeviceIdentityBindingContext,
	commitDigest: string,
	outcome: DeviceIdentityBindingOutcomeV1,
	now: string,
): void {
	const before = currentBinding(db, outcome.deviceId);
	if (
		outcome.action === "rebind" &&
		(before?.status !== "active" || before.identity_id !== outcome.previousIdentityId)
	) {
		throw new BindingWriteBoundaryError("stale", "binding_rebind_stale");
	}
	if (
		outcome.action === "unchanged" &&
		(before?.status !== "active" || before.identity_id !== outcome.targetIdentityId)
	) {
		throw new BindingWriteBoundaryError("stale", "binding_unchanged_stale");
	}
	const revision = digest("device-identity-binding-revision-v1", [commitDigest, outcome.deviceId]);
	const idempotencyKey = digest("device-identity-binding-row-v1", [commitDigest, outcome.deviceId]);
	if (outcome.action === "rebind") {
		const updated = db
			.prepare(
				`UPDATE identity_devices SET identity_id = ?, status = 'active',
			 provenance = 'user_confirmed_identity_setup', revision = ?, migration_state = 'user_managed',
			 source_fingerprint = ?, idempotency_key = ?, updated_at = ?
			 WHERE device_id = ? AND identity_id = ? AND status = 'active'`,
			)
			.run(
				outcome.targetIdentityId,
				revision,
				commitDigest,
				idempotencyKey,
				now,
				outcome.deviceId,
				outcome.previousIdentityId,
			);
		if (updated.changes !== 1) {
			throw new BindingWriteBoundaryError("stale", "binding_rebind_stale");
		}
	} else if (outcome.action === "bind") {
		bindDevice(db, outcome, before, { revision, commitDigest, idempotencyKey, now });
	}
	const after = currentBinding(db, outcome.deviceId);
	if (after?.status !== "active" || after.identity_id !== outcome.targetIdentityId) {
		throw new BindingWriteBoundaryError("stale", "binding_write_stale");
	}
	db.prepare(
		`INSERT INTO device_identity_binding_audit(
		 event_id, commit_digest, device_id, previous_identity_id, target_identity_id,
		 action, previous_assignment_version, resulting_assignment_version,
		 decided_by_identity_id, decided_by_device_id, created_at
		 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		digest("device-identity-binding-event-v1", [commitDigest, outcome.deviceId]),
		commitDigest,
		outcome.deviceId,
		before?.identity_id ?? null,
		outcome.targetIdentityId,
		outcome.action,
		before?.assignment_version ?? null,
		after.assignment_version,
		context.localActorId,
		context.localDeviceId,
		now,
	);
	takeBackConfirmedPerson(db, { deviceId: outcome.deviceId, identityId: outcome.targetIdentityId });
}

export function wakeRecipientPoliciesForIdentities(
	db: Database,
	identityIds: Iterable<string>,
	now: string,
): void {
	const projects = db.prepare(
		`SELECT DISTINCT recipient.canonical_project_identity
		  FROM project_recipients recipient
		  WHERE recipient.status = 'active'
		   AND (
		    (recipient.recipient_kind = 'identity' AND recipient.recipient_id = ?)
		    OR (recipient.recipient_kind = 'team' AND recipient.recipient_id IN (
		     SELECT membership.team_id
		     FROM policy_team_memberships membership
		     JOIN policy_teams team ON team.team_id = membership.team_id
		     WHERE membership.identity_id = ? AND team.status = 'active'
		      AND (
		       (team.device_eligibility_mode = 'person_all_devices' AND membership.status = 'active')
		       OR (team.device_eligibility_mode = 'reviewed_allowlist'
		        AND membership.status = 'reviewed_active')
		      )
		    ))
		   )`,
	);
	const projectIdentities = new Set<string>();
	for (const identityId of new Set(identityIds)) {
		for (const projectId of projects.pluck().all(identityId, identityId) as string[]) {
			projectIdentities.add(projectId);
		}
	}
	wakeRecipientPoliciesForProjectIdentities(db, projectIdentities, now);
}

export function wakeRecipientPoliciesForProjectIdentities(
	db: Database,
	projectIdentities: Iterable<string>,
	_now: string,
): void {
	const requested = [...projectIdentities];
	if (requested.length === 0) return;
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db);
	const targets = new Set(
		requested.map((identity) => canonicalRepositoryProjectIdentity(repositoryIdentities, identity)),
	);
	const authorityIds = db
		.prepare("SELECT canonical_project_identity FROM recipient_policy_authority_states")
		.pluck()
		.all() as string[];
	const wake = db.prepare(
		`UPDATE recipient_policy_authority_states
		 SET last_attempt_at = NULL, wake_epoch = wake_epoch + 1
		 WHERE canonical_project_identity = ?`,
	);
	for (const authorityId of authorityIds) {
		const canonical = canonicalRepositoryProjectIdentity(repositoryIdentities, authorityId);
		if (targets.has(canonical)) wake.run(authorityId);
	}
}

function wakePoliciesForBindingChanges(
	db: Database,
	outcomes: DeviceIdentityBindingOutcomeV1[],
	now: string,
): void {
	const changedIdentities = new Set<string>();
	for (const outcome of outcomes) {
		if (outcome.action === "unchanged") continue;
		if (outcome.previousIdentityId) changedIdentities.add(outcome.previousIdentityId);
		changedIdentities.add(outcome.targetIdentityId);
	}
	wakeRecipientPoliciesForIdentities(db, changedIdentities, now);
}

function commitInTransaction(
	db: Database,
	context: DeviceIdentityBindingContext,
	inventoryInput: DeviceIdentityInventoryInput,
	request: DeviceIdentityBindingCommitRequestV1,
): DeviceIdentityBindingCommitV1 {
	if (typeof request.reviewedInventoryDigest !== "string" || !request.reviewedInventoryDigest) {
		return {
			...failure("invalid", "reviewed_inventory_digest_required"),
			status: "invalid",
			idempotent: false,
		};
	}
	const requestJson = normalizedRequest(request);
	const commitDigest = digest("device-identity-binding-commit-v1", {
		request: JSON.parse(requestJson),
		reviewedInventoryDigest: request.reviewedInventoryDigest,
	});
	const retry = exactRetry(db, inventoryInput, commitDigest, requestJson, request);
	if (retry) return retry;
	const preview = previewDeviceIdentityBindings(db, inventoryInput, request);
	if (preview.status !== "ready") {
		return { ...preview, status: preview.status, idempotent: false };
	}
	if (preview.reviewedInventoryDigest !== request.reviewedInventoryDigest) {
		return {
			...preview,
			status: "stale",
			errorCode: "binding_evidence_stale",
			writeCount: 0,
			idempotent: false,
		};
	}
	if (!isActiveUnmergedLocalActor(db, context.localActorId)) {
		return {
			...preview,
			status: "invalid",
			errorCode: "deciding_identity_unavailable",
			writeCount: 0,
			idempotent: false,
		};
	}
	const now = (context.now ?? (() => new Date().toISOString()))();
	db.prepare(
		`INSERT INTO device_identity_binding_commits(
		 commit_digest, reviewed_inventory_digest, request_json, outcomes_json, write_count,
		 decided_by_identity_id, decided_by_device_id, created_at
		 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		commitDigest,
		request.reviewedInventoryDigest,
		requestJson,
		canonicalJson(preview.outcomes),
		preview.writeCount,
		context.localActorId,
		context.localDeviceId,
		now,
	);
	for (const item of preview.outcomes) writeBinding(db, context, commitDigest, item, now);
	wakePoliciesForBindingChanges(db, preview.outcomes, now);
	return {
		...preview,
		status: "applied",
		idempotent: false,
	};
}

export function commitDeviceIdentityBindings(
	db: Database,
	context: DeviceIdentityBindingContext,
	inventoryInput: DeviceIdentityInventoryInput,
	request: DeviceIdentityBindingCommitRequestV1,
): DeviceIdentityBindingCommitV1 {
	try {
		return db
			.transaction(() => commitInTransaction(db, context, inventoryInput, request))
			.immediate();
	} catch (error) {
		if (error instanceof BindingWriteBoundaryError) {
			return {
				version: DEVICE_IDENTITY_BINDING_VERSION,
				status: error.status,
				reviewedInventoryDigest: request.reviewedInventoryDigest ?? "",
				errorCode: error.errorCode,
				outcomes: [],
				writeCount: 0,
				idempotent: false,
			};
		}
		const code =
			error && typeof error === "object" && "code" in error
				? String((error as { code?: unknown }).code ?? "")
				: "";
		if (code.startsWith("SQLITE_CONSTRAINT")) {
			return {
				...failure("conflict", "binding_commit_conflict"),
				status: "conflict",
				reviewedInventoryDigest: request.reviewedInventoryDigest ?? "",
				idempotent: false,
			};
		}
		throw error;
	}
}
