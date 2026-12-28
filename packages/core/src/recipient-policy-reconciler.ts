import { createHash } from "node:crypto";
import { isAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import type { Database } from "./db.js";
import {
	derivePolicyTeamDeviceEligibility,
	isWithdrawnPolicyIdentity,
	type PolicyTeamDeviceEligibilityDevice,
	type PolicyTeamDeviceEligibilityIdentity,
} from "./policy-team-device-eligibility.js";
import {
	getProjectBoundaryMigrationHold,
	PROJECT_MOVE_RECIPIENTS_PENDING,
} from "./project-boundary-migration-hold.js";
import { pausedShareRecipientIds } from "./project-share-pause.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";
import {
	clearRecipientPolicyDenyOverlay,
	deriveRecipientPolicyEffectiveDevicesFromDatabase,
	deterministicRecipientPolicyReconciliationEffectId,
	ensureRecipientPolicyReconciliationStep,
	getRecipientPolicyAuthorityState,
	listPendingRecipientPolicyRefreshSteps,
	listPendingRecipientPolicyRevocationRefreshSteps,
	listRecipientPolicyDenyOverlays,
	ownerRemovedProjectIdentities,
	possibleProjectRecipientIds,
	pruneRecipientPolicyReconciliationSteps,
	pruneSupersededRecipientPolicyCapabilitySteps,
	putRecipientPolicyDenyOverlay,
	recordRecipientPolicyReconciliationStepState,
	recordRecipientPolicyStableParityPass,
	upsertRecipientPolicyAuthorityObservation,
} from "./recipient-policy-reconciliation.js";
import {
	canonicalRepositoryProjectIdentity,
	normalizeRepositoryWorkspaceIdentity,
	repositoryIdentitiesByWorkspace,
} from "./repository-mapping-aliases.js";
import { loadCachedScope } from "./scope-membership-cache-read.js";
import { SCOPE_MEMBERSHIP_REVOCATION_LIMITATION } from "./scope-membership-semantics.js";
import { readEffectiveTeamDeviceDecisions } from "./team-recovery-exclusions.js";
import { readEffectivePolicyTeams } from "./team-recovery-holds.js";

export type RecipientPolicyPeerCapability = "supported" | "unsupported" | "undetermined";

export interface RecipientPolicyCoordinatorSnapshot {
	authoritative: boolean;
	scopeId: string;
	scopeMembershipEpoch?: number;
	fingerprint: string;
	observedAt: string;
	memberships: Array<{
		deviceId: string;
		status: "active" | "revoked";
		membershipEpoch?: number;
	}>;
}

export interface RecipientPolicyCoordinatorEffectReceipt {
	effectId: string;
	scopeId: string;
	deviceId: string;
	status: "active" | "revoked";
}

export interface RecipientPolicyBoundaryEnrollment {
	deviceId: string;
	identityId: string | null;
	publicKey: string;
	fingerprint: string;
	enabled: boolean;
}

export interface RecipientPolicyReconcilerEffects {
	now(): string;
	snapshot(input: {
		canonicalProjectIdentity: string;
		scopeId: string;
	}): Promise<RecipientPolicyCoordinatorSnapshot>;
	listBoundaryEnrollments(input: {
		canonicalProjectIdentity: string;
		scopeId: string;
	}): Promise<RecipientPolicyBoundaryEnrollment[]>;
	probeCapability(input: {
		deviceId: string;
		scopeId: string;
	}): Promise<RecipientPolicyPeerCapability>;
	revoke(input: {
		effectId: string;
		canonicalProjectIdentity: string;
		generation: number;
		scopeId: string;
		deviceId: string;
	}): Promise<RecipientPolicyCoordinatorEffectReceipt>;
	grant(input: {
		effectId: string;
		canonicalProjectIdentity: string;
		generation: number;
		scopeId: string;
		deviceId: string;
		role: "member";
	}): Promise<RecipientPolicyCoordinatorEffectReceipt>;
	refresh(input: { canonicalProjectIdentity: string; scopeId: string }): Promise<void>;
	/**
	 * Whether the coordinator has adopted the group that decides for this Project, now or before.
	 * `scopeId` is null for a Project that has no managed Space yet.
	 */
	groupAdopted?(input: {
		canonicalProjectIdentity: string;
		scopeId: string | null;
	}): Promise<boolean>;
	/**
	 * Gives a Project that a user gave recipients its managed boundary, recording each step
	 * with `runStep`. Only the admin device's effects provide it.
	 */
	provisionBoundary?(input: {
		canonicalProjectIdentity: string;
		runStep: (stepKey: string, effectId: string, work: () => Promise<void> | void) => Promise<void>;
		reconcileMembers(scopeId: string): Promise<{ assertCurrent(): void }>;
	}): Promise<void>;
}

export type RecipientPolicyReconcileStatus =
	| "active"
	| "busy"
	| "needs_attention"
	| "parity_pending"
	| "stale"
	| "waiting";

export interface RecipientPolicyReconcileResult {
	canonicalProjectIdentity: string;
	status: RecipientPolicyReconcileStatus;
	generation: number;
	safeErrorCode: string | null;
	revokedDeviceIds: string[];
	grantedDeviceIds: string[];
	deliveredCopiesMayRemain: true;
	revocationWarning: string;
}

export interface ReconcileRecipientPolicyProjectInput {
	canonicalProjectIdentity: string;
	leaseOwner: string;
	leaseDurationMs?: number;
	/** Once aborted, the pass sends no further grants. */
	signal?: AbortSignal;
}

interface ManagedProjectBoundary {
	scopeId: string;
}

interface Lease {
	acquiredAt: string;
	expiresAt: string;
	wakeEpoch: number;
}

const DEFAULT_LEASE_DURATION_MS = 60_000;
/** The coordinator decides who is in this Project's Space, so the job changes nothing there. */
export const RECIPIENT_POLICY_GROUP_ADOPTED_CODE = "recipient_policy_group_adopted";
const DELIVERED_COPY_WARNING = true as const;
const CONTROL_CHARACTER = /\p{Cc}/u;
const RETRYABLE_ACTIVE_AUTHORITY_ERRORS = new Set([
	PROJECT_MOVE_RECIPIENTS_PENDING,
	RECIPIENT_POLICY_GROUP_ADOPTED_CODE,
	"recipient_policy_capability_undetermined",
	"recipient_policy_parity_incomplete",
	"recipient_policy_snapshot_not_fresh",
]);
const SAFE_RECONCILIATION_ERRORS = new Set([
	PROJECT_MOVE_RECIPIENTS_PENDING,
	RECIPIENT_POLICY_GROUP_ADOPTED_CODE,
	"recipient_policy_active_managed_scope_required",
	"recipient_policy_boundary_assigned_elsewhere",
	"recipient_policy_shared_scope_boundary",
	"recipient_policy_authority_state_missing",
	"recipient_policy_capability_undetermined",
	"recipient_policy_capability_unsupported",
	"recipient_policy_deny_overlay_conflict",
	"recipient_policy_deny_overlay_stale",
	"recipient_policy_effect_failed",
	"recipient_policy_effect_receipt_invalid",
	"recipient_policy_exact_mapping_required",
	"recipient_policy_generation_conflict",
	"recipient_policy_generation_stale",
	"recipient_policy_grant_revoked",
	"recipient_policy_lease_lost",
	"recipient_policy_owner_identity_required",
	"recipient_policy_parity_evidence_conflict",
	"recipient_policy_parity_evidence_invalid",
	"recipient_policy_project_identity_local",
	"recipient_policy_project_mapping_conflict",
	"recipient_policy_reconciliation_step_conflict",
	"recipient_policy_snapshot_invalid",
	"recipient_policy_snapshot_not_fresh",
]);

function validId(value: string): boolean {
	return value.length > 0 && value === value.trim() && !CONTROL_CHARACTER.test(value);
}

function timestamp(value: string, errorCode: string): number {
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) throw new Error(errorCode);
	return parsed;
}

function digest(prefix: string, value: unknown): string {
	return `${prefix}:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

function safeError(error: unknown, fallback: string): string {
	const message = error instanceof Error ? error.message : "";
	return SAFE_RECONCILIATION_ERRORS.has(message) ? message : fallback;
}

function deviceDigest(deviceIds: readonly string[]): string {
	return digest("recipient-policy-current-devices-v1", deviceIds.toSorted());
}

function result(
	projectId: string,
	status: RecipientPolicyReconcileStatus,
	generation: number,
	safeErrorCode: string | null,
	revokedDeviceIds: string[] = [],
	grantedDeviceIds: string[] = [],
): RecipientPolicyReconcileResult {
	return {
		canonicalProjectIdentity: projectId,
		status,
		generation,
		safeErrorCode,
		revokedDeviceIds,
		grantedDeviceIds,
		deliveredCopiesMayRemain: DELIVERED_COPY_WARNING,
		revocationWarning: SCOPE_MEMBERSHIP_REVOCATION_LIMITATION,
	};
}

function acquireLease(
	db: Database,
	input: ReconcileRecipientPolicyProjectInput,
	now: string,
): Lease | null {
	if (!validId(input.canonicalProjectIdentity) || !validId(input.leaseOwner)) {
		throw new Error("recipient_policy_reconciliation_input_invalid");
	}
	const duration = input.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
	if (!Number.isSafeInteger(duration) || duration <= 0) {
		throw new Error("recipient_policy_reconciliation_lease_invalid");
	}
	const expiresAt = new Date(
		timestamp(now, "recipient_policy_reconciliation_time_invalid") + duration,
	).toISOString();
	return db.transaction(() => {
		db.prepare(
			`INSERT OR IGNORE INTO recipient_policy_authority_states(
			 canonical_project_identity, authority_state, generation, state_changed_at, created_at, updated_at
			 ) VALUES (?, 'legacy', 0, ?, ?, ?)`,
		).run(input.canonicalProjectIdentity, now, now, now);
		const state = getRecipientPolicyAuthorityState(db, input.canonicalProjectIdentity);
		if (!state) throw new Error("recipient_policy_authority_state_missing");
		const heldByOther =
			state.leaseOwner !== null &&
			state.leaseOwner !== input.leaseOwner &&
			state.leaseExpiresAt !== null &&
			timestamp(state.leaseExpiresAt, "recipient_policy_reconciliation_lease_invalid") >
				timestamp(now, "recipient_policy_reconciliation_time_invalid");
		if (heldByOther) return null;
		db.prepare(
			`UPDATE recipient_policy_authority_states SET lease_owner = ?, lease_acquired_at = ?,
			 lease_expires_at = ?, updated_at = ? WHERE canonical_project_identity = ?`,
		).run(input.leaseOwner, now, expiresAt, now, input.canonicalProjectIdentity);
		const wakeEpoch = db
			.prepare(
				"SELECT wake_epoch FROM recipient_policy_authority_states WHERE canonical_project_identity = ?",
			)
			.pluck()
			.get(input.canonicalProjectIdentity) as number;
		return { acquiredAt: now, expiresAt, wakeEpoch };
	})();
}

function releaseLease(db: Database, projectId: string, leaseOwner: string, now: string): void {
	db.prepare(
		`UPDATE recipient_policy_authority_states SET lease_owner = NULL, lease_acquired_at = NULL,
		 lease_expires_at = NULL, updated_at = ?
		 WHERE canonical_project_identity = ? AND lease_owner = ?`,
	).run(now, projectId, leaseOwner);
}

function assertLease(db: Database, projectId: string, leaseOwner: string, now: string): void {
	const state = getRecipientPolicyAuthorityState(db, projectId);
	if (
		state?.leaseOwner !== leaseOwner ||
		state.leaseExpiresAt === null ||
		timestamp(state.leaseExpiresAt, "recipient_policy_reconciliation_lease_invalid") <=
			timestamp(now, "recipient_policy_reconciliation_time_invalid")
	) {
		throw new Error("recipient_policy_lease_lost");
	}
}

function scopeMappingsBelongToProject(
	mappings: Array<{ workspace_identity: string | null; project_pattern: string }>,
	repositoryIdentities: ReadonlyMap<string, string>,
	projectId: string,
): boolean {
	return mappings.every((mapping) => {
		if (mapping.workspace_identity == null) return false;
		return (
			canonicalRepositoryProjectIdentity(repositoryIdentities, mapping.workspace_identity) ===
				projectId &&
			canonicalRepositoryProjectIdentity(repositoryIdentities, mapping.project_pattern) ===
				projectId
		);
	});
}

function mappedProjectsForScope(
	mappings: Array<{ workspace_identity: string | null; project_pattern: string }>,
	repositoryIdentities: ReadonlyMap<string, string>,
): Set<string> {
	return new Set(
		mappings.flatMap((mapping) => {
			if (mapping.workspace_identity == null) return [];
			const workspaceProject = canonicalRepositoryProjectIdentity(
				repositoryIdentities,
				mapping.workspace_identity,
			);
			const patternProject = canonicalRepositoryProjectIdentity(
				repositoryIdentities,
				mapping.project_pattern,
			);
			return workspaceProject === patternProject ? [workspaceProject] : [];
		}),
	);
}

/**
 * The safe code for a Project mapped to a shared scope that holds other Projects too. It
 * cannot move to recipient policy until it has a managed scope of its own, and no action in
 * the product creates one today, so it stays in legacy enforcement without needing attention.
 */
export const RECIPIENT_POLICY_SHARED_SCOPE_CODE = "recipient_policy_shared_scope_boundary";

/** What a grant effect throws when the coordinator revoked this device's access to the Space. */
export const RECIPIENT_POLICY_GRANT_REVOKED_CODE = "recipient_policy_grant_revoked";

interface BoundaryInputs {
	repositoryIdentities: ReadonlyMap<string, string>;
	mappings: Array<{ workspace_identity: string | null; project_pattern: string; scope_id: string }>;
}

function readBoundaryInputs(db: Database): BoundaryInputs {
	return {
		repositoryIdentities: repositoryIdentitiesByWorkspace(db),
		mappings: db
			.prepare(
				`SELECT workspace_identity, project_pattern, scope_id
				 FROM project_scope_mappings ORDER BY id`,
			)
			.all() as BoundaryInputs["mappings"],
	};
}

/**
 * Whether the scope is an active coordinator scope, other than a managed boundary, that the
 * mappings give several Projects. A local scope such as the device-local Space is never shared.
 */
function isSharedMultiProjectScope(db: Database, scopeId: string, mappedProjects: Set<string>) {
	if (mappedProjects.size < 2) return false;
	const scope = db
		.prepare(
			`SELECT kind FROM replication_scopes
			 WHERE scope_id = ? AND status = 'active' AND authority_type = 'coordinator'`,
		)
		.get(scopeId) as { kind: string } | undefined;
	return scope !== undefined && scope.kind !== "managed_project";
}

/**
 * Whether mappings that name the Project's workspace send it to one older shared scope.
 * Routing matches a mapping by its workspace alone, so the pattern of such a mapping is only a
 * name, such as the `backstage` a Projects tab mapping stores. Each mapping counts its
 * workspace's Project for the scope the same way.
 */
function isRoutedToSharedScope(
	db: Database,
	{ repositoryIdentities, mappings }: BoundaryInputs,
	projectId: string,
): boolean {
	const routes = mappings.flatMap((mapping) =>
		mapping.workspace_identity == null
			? []
			: [
					{
						scopeId: mapping.scope_id,
						project: canonicalRepositoryProjectIdentity(
							repositoryIdentities,
							mapping.workspace_identity,
						),
					},
				],
	);
	const routedScopeIds = [
		...new Set(routes.filter((route) => route.project === projectId).map((route) => route.scopeId)),
	];
	const scopeId = routedScopeIds[0];
	if (routedScopeIds.length !== 1 || scopeId === undefined) return false;
	const scopeProjects = new Set(
		routes.filter((route) => route.scopeId === scopeId).map((route) => route.project),
	);
	return isSharedMultiProjectScope(db, scopeId, scopeProjects);
}

/** The Project's managed boundary, or the safe code that says why it has none. */
function checkBoundary(
	db: Database,
	inputs: BoundaryInputs,
	projectId: string,
): ManagedProjectBoundary | { blocked: string } {
	const { repositoryIdentities, mappings } = inputs;
	const matchingMappings = mappings.filter(
		(mapping) =>
			mapping.workspace_identity != null &&
			canonicalRepositoryProjectIdentity(repositoryIdentities, mapping.workspace_identity) ===
				projectId &&
			canonicalRepositoryProjectIdentity(repositoryIdentities, mapping.project_pattern) ===
				projectId,
	);
	const matchingScopeIds = [...new Set(matchingMappings.map((mapping) => mapping.scope_id))];
	const mapping = matchingMappings[0];
	if (!mapping && isRoutedToSharedScope(db, inputs, projectId)) {
		return { blocked: RECIPIENT_POLICY_SHARED_SCOPE_CODE };
	}
	if (!mapping || matchingScopeIds.length !== 1 || !validId(mapping.scope_id)) {
		return { blocked: "recipient_policy_exact_mapping_required" };
	}
	const scopes = db
		.prepare(
			`SELECT scope_id, coordinator_id, group_id FROM replication_scopes
			 WHERE scope_id = ? AND kind = 'managed_project' AND authority_type = 'coordinator'
			 AND status = 'active'`,
		)
		.all(mapping.scope_id) as Array<{
		scope_id: string;
		coordinator_id: string | null;
		group_id: string | null;
	}>;
	// Two rows for the same workspace are ambiguous even when they name the same scope. Rows for
	// different workspaces of one repository, such as linked worktrees, are not.
	const workspaces = matchingMappings.map((row) =>
		normalizeRepositoryWorkspaceIdentity(row.workspace_identity),
	);
	if (scopes.length > 0 && new Set(workspaces).size !== workspaces.length) {
		return { blocked: "recipient_policy_exact_mapping_required" };
	}
	const scopeMappings = mappings.filter((candidate) => candidate.scope_id === mapping.scope_id);
	const mappedProjects = mappedProjectsForScope(scopeMappings, repositoryIdentities);
	if (scopes.length === 0 && isSharedMultiProjectScope(db, mapping.scope_id, mappedProjects)) {
		return { blocked: RECIPIENT_POLICY_SHARED_SCOPE_CODE };
	}
	if (
		scopes.length !== 1 ||
		mappedProjects.size !== 1 ||
		!mappedProjects.has(projectId) ||
		!scopeMappingsBelongToProject(scopeMappings, repositoryIdentities, projectId) ||
		!validId(scopes[0]?.coordinator_id ?? "") ||
		!validId(scopes[0]?.group_id ?? "")
	) {
		return { blocked: "recipient_policy_active_managed_scope_required" };
	}
	return { scopeId: scopes[0]?.scope_id ?? "" };
}

function boundary(db: Database, projectId: string): ManagedProjectBoundary {
	const checked = checkBoundary(db, readBoundaryInputs(db), projectId);
	if ("blocked" in checked) throw new Error(checked.blocked);
	return checked;
}

/** Whether a user gave this Project a recipient, which a boundary-less Project needs to get one. */
function hasActiveUserRecipient(db: Database, projectId: string): boolean {
	return Boolean(
		db
			.prepare(
				`SELECT 1 FROM project_recipients WHERE canonical_project_identity = ?
				 AND status = 'active' AND provenance = 'user' LIMIT 1`,
			)
			.get(projectId),
	);
}

const BOUNDARY_MEMBERSHIP_PENDING = "recipient_policy_boundary_membership_pending";

function desiredDevicesUnchanged(
	run: RecipientPolicyReconciliationRun,
	desiredDevicesDigest: string | undefined,
): boolean {
	const current = deriveRecipientPolicyEffectiveDevicesFromDatabase(run.db, run.projectId);
	return current.status === "eligible" && current.desiredDevicesDigest === desiredDevicesDigest;
}

/**
 * Throws when the recipients derive different devices than the ones the pass verified the
 * boundary's members against. Called inside the transaction that moves memories, so a removal
 * committed before that transaction stops the move.
 */
function assertDesiredUnchanged(
	run: RecipientPolicyReconciliationRun,
	verifiedDigest: string | undefined,
): void {
	if (!desiredDevicesUnchanged(run, verifiedDigest)) {
		throw new Error("recipient_policy_generation_stale");
	}
}

/**
 * Gives a Project that a user gave recipients while it had no boundary or mapping at all its
 * boundary, through the steps of generation 0, and returns the reconciliation pass that ran
 * inside it. Provisioning runs that pass once the boundary exists and moves memories only after
 * the pass verified that the boundary's members are exactly the derived devices.
 */
async function reconcileWithProvisionedBoundary(
	run: RecipientPolicyReconciliationRun,
	startedAt: string,
	provision: NonNullable<RecipientPolicyReconcilerEffects["provisionBoundary"]>,
): Promise<RecipientPolicyReconcileResult> {
	const pass: { result?: RecipientPolicyReconcileResult } = {};
	try {
		await provision({
			canonicalProjectIdentity: run.projectId,
			runStep: async (stepKey, effectId, work) => {
				await step(
					run.db,
					{
						projectId: run.projectId,
						generation: 0,
						stepKey: `boundary-provisioning-v1:${stepKey}`,
						payload: { effectId },
						leaseOwner: run.leaseOwner,
						lease: run.lease,
						now: run.effects.now,
					},
					async () => {
						// The group can be adopted while this runs, so each step asks again.
						await assertGroupNotAdopted(run, null);
						await work();
					},
				);
			},
			reconcileMembers: async (scopeId) => {
				const verified: { desiredDevicesDigest?: string } = {};
				pass.result = await reconcileMembership(run, startedAt, { scopeId }, verified);
				const { status } = pass.result;
				if (status !== "active" && status !== "parity_pending") {
					throw new Error(BOUNDARY_MEMBERSHIP_PENDING);
				}
				return {
					// Runs inside each transaction that moves memories.
					assertCurrent: () => {
						assertNotSeenAdopted(run.db, scopeId);
						assertDesiredUnchanged(run, verified.desiredDevicesDigest);
					},
				};
			},
		});
	} catch (error) {
		// The members aren't right yet, or the recipients changed after the pass checked them,
		// so no memory moved. The next pass tries again.
		if (pass.result && error instanceof Error && error.message === BOUNDARY_MEMBERSHIP_PENDING) {
			return pass.result;
		}
		if (error instanceof Error && error.message === "recipient_policy_generation_stale") {
			authority(run, { safeErrorCode: error.message, now: run.effects.now() });
			return result(
				run.projectId,
				"stale",
				run.activeGeneration,
				error.message,
				run.revokedDeviceIds,
				run.grantedDeviceIds,
			);
		}
		throw error;
	}
	boundary(run.db, run.projectId);
	if (!pass.result) throw new Error("recipient_policy_reconciliation_failed");
	return pass.result;
}

/** The Space that the sharing job manages for the Project, or null when it manages none. */
export function recipientPolicyManagedScopeId(db: Database, projectId: string): string | null {
	const checked = checkBoundary(db, readBoundaryInputs(db), projectId);
	return "blocked" in checked ? null : checked.scopeId;
}

/**
 * Returns a function that reports why a Project has no managed boundary, or null when it has
 * one. It reads the mappings once, so a caller can check many Projects cheaply.
 */
export function createRecipientPolicyBoundaryInspector(
	db: Database,
): (canonicalProjectIdentity: string) => string | null {
	const inputs = readBoundaryInputs(db);
	return (projectId) => {
		const checked = checkBoundary(db, inputs, projectId);
		return "blocked" in checked ? checked.blocked : null;
	};
}

function activeSnapshotDevices(
	snapshot: RecipientPolicyCoordinatorSnapshot,
	expectedScopeId: string,
	requestedAt: string,
): string[] {
	if (
		!snapshot.authoritative ||
		snapshot.scopeId !== expectedScopeId ||
		!validId(snapshot.fingerprint) ||
		timestamp(snapshot.observedAt, "recipient_policy_snapshot_invalid") <
			timestamp(requestedAt, "recipient_policy_reconciliation_time_invalid")
	) {
		throw new Error("recipient_policy_snapshot_not_fresh");
	}
	const scopeMembershipEpoch = snapshot.scopeMembershipEpoch ?? 0;
	if (!Number.isSafeInteger(scopeMembershipEpoch) || scopeMembershipEpoch < 0) {
		throw new Error("recipient_policy_snapshot_invalid");
	}
	const seen = new Set<string>();
	for (const membership of snapshot.memberships) {
		const membershipEpoch = membership.membershipEpoch ?? 0;
		if (
			!isStrictRecipientPolicyId(membership.deviceId) ||
			!(["active", "revoked"] as const).includes(membership.status) ||
			!Number.isSafeInteger(membershipEpoch) ||
			membershipEpoch < 0 ||
			seen.has(membership.deviceId)
		) {
			throw new Error("recipient_policy_snapshot_invalid");
		}
		seen.add(membership.deviceId);
	}
	return snapshot.memberships
		.filter(
			(membership) =>
				membership.status === "active" && (membership.membershipEpoch ?? 0) >= scopeMembershipEpoch,
		)
		.map((membership) => membership.deviceId)
		.toSorted();
}

function boundaryEnrollmentIdentities(
	enrollments: RecipientPolicyBoundaryEnrollment[],
): Map<string, RecipientPolicyBoundaryEnrollment> {
	const bindings = new Map<string, RecipientPolicyBoundaryEnrollment>();
	for (const enrollment of enrollments) {
		if (
			!validId(enrollment.deviceId) ||
			typeof enrollment.enabled !== "boolean" ||
			(enrollment.identityId !== null && !validId(enrollment.identityId)) ||
			!validId(enrollment.publicKey) ||
			!validId(enrollment.fingerprint) ||
			bindings.has(enrollment.deviceId)
		) {
			throw new Error("recipient_policy_snapshot_invalid");
		}
		bindings.set(enrollment.deviceId, enrollment);
	}
	return bindings;
}

type EnrollmentRevocationReason = "enrollment_disabled" | "enrollment_identity_conflict";
type EnrollmentRevocationPhase = "steady_state" | "post_grant";

interface EnrollmentRevocation {
	deviceId: string;
	reasonCode: EnrollmentRevocationReason;
}

interface RevocationStep {
	deviceId: string;
	stepKey: string;
}

function enrollmentRevocationReason(
	binding: RecipientPolicyBoundaryEnrollment | undefined,
	desiredIdentityId: string | undefined,
): EnrollmentRevocationReason | null {
	if (!binding) return null;
	if (!binding.enabled) return "enrollment_disabled";
	return desiredIdentityId &&
		binding.identityId !== null &&
		binding.identityId !== desiredIdentityId
		? "enrollment_identity_conflict"
		: null;
}

function isEnrollmentEnabledForIdentityGrant(
	binding: RecipientPolicyBoundaryEnrollment | undefined,
	desiredIdentityId: string | undefined,
): boolean {
	return Boolean(binding?.enabled && desiredIdentityId && binding.identityId === desiredIdentityId);
}

function unreachableEnrollmentRevocationCase(value: never): never {
	throw new Error(`recipient_policy_enrollment_revocation_invalid:${String(value)}`);
}

function enrollmentRevocationStepKey(
	reasonCode: EnrollmentRevocationReason,
	phase: EnrollmentRevocationPhase,
	snapshotStateKey: string,
	deviceId: string,
): string {
	switch (phase) {
		case "steady_state":
			switch (reasonCode) {
				case "enrollment_identity_conflict":
					return `revoke-enrollment-conflict:${snapshotStateKey}:${deviceId}`;
				case "enrollment_disabled":
					return `revoke-enrollment-disabled:${snapshotStateKey}:${deviceId}`;
				default:
					return unreachableEnrollmentRevocationCase(reasonCode);
			}
		case "post_grant":
			switch (reasonCode) {
				case "enrollment_identity_conflict":
					return `revoke-post-grant-enrollment-conflict:${snapshotStateKey}:${deviceId}`;
				case "enrollment_disabled":
					return `revoke-post-grant-enrollment-disabled:${snapshotStateKey}:${deviceId}`;
				default:
					return unreachableEnrollmentRevocationCase(reasonCode);
			}
		default:
			return unreachableEnrollmentRevocationCase(phase);
	}
}

function enrollmentRevocationStep(
	revocation: EnrollmentRevocation,
	phase: EnrollmentRevocationPhase,
	snapshotStateKey: string,
): RevocationStep {
	return {
		deviceId: revocation.deviceId,
		stepKey: enrollmentRevocationStepKey(
			revocation.reasonCode,
			phase,
			snapshotStateKey,
			revocation.deviceId,
		),
	};
}

function revocationRefreshStepKey(input: {
	scopeId: string;
	phase: EnrollmentRevocationPhase;
	snapshotStateKey: string;
	revocationSetKey: string;
}): string {
	const scopeKey = digest("recipient-policy-revocation-refresh-scope-v1", input.scopeId);
	return `refresh-after-revocations-v2:${scopeKey}:${input.phase}:${input.snapshotStateKey}:${input.revocationSetKey}`;
}

function generation(db: Database, projectId: string, desiredDigest: string): number {
	const state = getRecipientPolicyAuthorityState(db, projectId);
	if (!state || state.desiredDevicesDigest === null) return 1;
	return state.desiredDevicesDigest === desiredDigest ? state.generation : state.generation + 1;
}

function authority(
	run: RecipientPolicyReconciliationRun,
	input: {
		state?: "active" | "eligible" | "legacy" | "rolled_back";
		safeErrorCode: string | null;
		now: string;
		completed?: boolean;
	},
): void {
	const current = getRecipientPolicyAuthorityState(run.db, run.projectId);
	const preserveActiveAuthority =
		input.safeErrorCode !== null && RETRYABLE_ACTIVE_AUTHORITY_ERRORS.has(input.safeErrorCode);
	const nextState =
		input.state ??
		(current?.authorityState === "active" && !preserveActiveAuthority ? "rolled_back" : undefined);
	run.db
		.prepare(
			`UPDATE recipient_policy_authority_states SET
		 authority_state = COALESCE(?, authority_state),
		 state_changed_at = CASE WHEN ? IS NULL OR ? = authority_state THEN state_changed_at ELSE ? END,
		 safe_error_code = ?, last_error_at = CASE WHEN ? IS NULL THEN NULL ELSE ? END,
		 last_completed_at = CASE WHEN ? THEN ? ELSE last_completed_at END,
		 attempt_count = attempt_count + 1,
		 last_attempt_at = CASE WHEN wake_epoch = ? THEN ? ELSE NULL END, updated_at = ?
		 WHERE canonical_project_identity = ?`,
		)
		.run(
			nextState ?? null,
			nextState ?? null,
			nextState ?? null,
			input.now,
			input.safeErrorCode,
			input.safeErrorCode,
			input.now,
			input.completed ? 1 : 0,
			input.now,
			run.lease.wakeEpoch,
			input.now,
			input.now,
			run.projectId,
		);
}

function resetParity(db: Database, projectId: string, now: string): void {
	db.prepare(
		`UPDATE recipient_policy_authority_states SET stable_parity_evidence_digest = NULL,
		 stable_parity_passed_at = NULL, updated_at = ? WHERE canonical_project_identity = ?`,
	).run(now, projectId);
}

async function step(
	db: Database,
	input: {
		projectId: string;
		generation: number;
		stepKey: string;
		payload: unknown;
		leaseOwner: string;
		lease: Lease;
		now: () => string;
	},
	work: (effectId: string) => Promise<void>,
): Promise<boolean> {
	const createdAt = input.now();
	assertLease(db, input.projectId, input.leaseOwner, createdAt);
	const persisted = ensureRecipientPolicyReconciliationStep(db, {
		canonicalProjectIdentity: input.projectId,
		generation: input.generation,
		stepKey: input.stepKey,
		payloadDigest: digest("recipient-policy-step-payload-v1", input.payload),
		now: createdAt,
	});
	if (persisted.status === "completed") return false;
	recordRecipientPolicyReconciliationStepState(db, {
		canonicalProjectIdentity: input.projectId,
		generation: input.generation,
		stepKey: input.stepKey,
		effectId: persisted.effectId,
		status: "running",
		attemptCount: persisted.attemptCount + 1,
		startedAt: persisted.startedAt ?? createdAt,
		completedAt: null,
		lastAttemptAt: createdAt,
		safeErrorCode: null,
		errorAt: null,
		leaseOwner: input.leaseOwner,
		leaseAcquiredAt: input.lease.acquiredAt,
		leaseExpiresAt: input.lease.expiresAt,
		updatedAt: createdAt,
	});
	try {
		await work(persisted.effectId);
	} catch (error) {
		const failedAt = input.now();
		const safeErrorCode = safeError(error, "recipient_policy_effect_failed");
		recordRecipientPolicyReconciliationStepState(db, {
			canonicalProjectIdentity: input.projectId,
			generation: input.generation,
			stepKey: input.stepKey,
			effectId: persisted.effectId,
			status: "failed",
			attemptCount: persisted.attemptCount + 1,
			startedAt: persisted.startedAt ?? createdAt,
			completedAt: null,
			lastAttemptAt: failedAt,
			safeErrorCode,
			errorAt: failedAt,
			leaseOwner: input.leaseOwner,
			leaseAcquiredAt: input.lease.acquiredAt,
			leaseExpiresAt: input.lease.expiresAt,
			updatedAt: failedAt,
		});
		throw new Error(safeErrorCode);
	}
	const completedAt = input.now();
	recordRecipientPolicyReconciliationStepState(db, {
		canonicalProjectIdentity: input.projectId,
		generation: input.generation,
		stepKey: input.stepKey,
		effectId: persisted.effectId,
		status: "completed",
		attemptCount: persisted.attemptCount + 1,
		startedAt: persisted.startedAt ?? createdAt,
		completedAt,
		lastAttemptAt: completedAt,
		safeErrorCode: null,
		errorAt: null,
		leaseOwner: input.leaseOwner,
		leaseAcquiredAt: input.lease.acquiredAt,
		leaseExpiresAt: input.lease.expiresAt,
		updatedAt: completedAt,
	});
	return true;
}

function validateReceipt(
	receipt: RecipientPolicyCoordinatorEffectReceipt,
	expected: { effectId: string; scopeId: string; deviceId: string; status: "active" | "revoked" },
): void {
	if (
		receipt.effectId !== expected.effectId ||
		receipt.scopeId !== expected.scopeId ||
		receipt.deviceId !== expected.deviceId ||
		receipt.status !== expected.status
	) {
		throw new Error("recipient_policy_effect_receipt_invalid");
	}
}

async function applyEnrollmentRevocations(
	db: Database,
	input: {
		projectId: string;
		generation: number;
		scopeId: string;
		snapshotStateKey: string;
		phase: EnrollmentRevocationPhase;
		revocations: EnrollmentRevocation[];
		changedDeviceIds: string[];
		leaseOwner: string;
		lease: Lease;
		effects: RecipientPolicyReconcilerEffects;
	},
): Promise<void> {
	if (input.revocations.length === 0) return;
	stageEnrollmentRevocationOverlays(db, input);
	for (const revocation of input.revocations) {
		const revocationStep = enrollmentRevocationStep(
			revocation,
			input.phase,
			input.snapshotStateKey,
		);
		const changed = await step(
			db,
			{
				projectId: input.projectId,
				generation: input.generation,
				stepKey: revocationStep.stepKey,
				payload: { scopeId: input.scopeId, deviceId: revocation.deviceId, status: "revoked" },
				leaseOwner: input.leaseOwner,
				lease: input.lease,
				now: input.effects.now,
			},
			async (effectId) => {
				const receipt = await input.effects.revoke({
					effectId,
					canonicalProjectIdentity: input.projectId,
					generation: input.generation,
					scopeId: input.scopeId,
					deviceId: revocation.deviceId,
				});
				validateReceipt(receipt, {
					effectId,
					scopeId: input.scopeId,
					deviceId: revocation.deviceId,
					status: "revoked",
				});
			},
		);
		if (changed) input.changedDeviceIds.push(revocation.deviceId);
		await refreshAfterRevocations(db, {
			projectId: input.projectId,
			generation: input.generation,
			scopeId: input.scopeId,
			snapshotStateKey: input.snapshotStateKey,
			phase: input.phase,
			revocations: [revocationStep],
			leaseOwner: input.leaseOwner,
			lease: input.lease,
			effects: input.effects,
		});
	}
}

function stageEnrollmentRevocationOverlays(
	db: Database,
	input: {
		projectId: string;
		generation: number;
		scopeId: string;
		revocations: EnrollmentRevocation[];
		leaseOwner: string;
		effects: RecipientPolicyReconcilerEffects;
	},
): void {
	if (input.revocations.length === 0) return;
	db.transaction(() => {
		assertMayChangeRefusals(db, { ...input, now: input.effects.now() });
		resetParity(db, input.projectId, input.effects.now());
		for (const { deviceId, reasonCode } of input.revocations) {
			putRecipientPolicyDenyOverlay(db, {
				canonicalProjectIdentity: input.projectId,
				scopeId: input.scopeId,
				deviceId,
				generation: input.generation,
				reasonCode,
				now: input.effects.now(),
			});
		}
	}).immediate();
}

async function refreshAfterRevocations(
	db: Database,
	input: {
		projectId: string;
		generation: number;
		scopeId: string;
		snapshotStateKey: string;
		phase: EnrollmentRevocationPhase;
		revocations: RevocationStep[];
		leaseOwner: string;
		lease: Lease;
		effects: RecipientPolicyReconcilerEffects;
	},
): Promise<void> {
	const revocationStepKeys = [
		...new Set(input.revocations.map(({ stepKey }) => stepKey)),
	].toSorted();
	if (revocationStepKeys.length === 0) return;
	const revocationSetKey = digest("recipient-policy-revocation-refresh-v2", {
		revocationStepKeys,
	});
	await step(
		db,
		{
			projectId: input.projectId,
			generation: input.generation,
			stepKey: revocationRefreshStepKey({
				scopeId: input.scopeId,
				phase: input.phase,
				snapshotStateKey: input.snapshotStateKey,
				revocationSetKey,
			}),
			payload: { canonicalProjectIdentity: input.projectId },
			leaseOwner: input.leaseOwner,
			lease: input.lease,
			now: input.effects.now,
		},
		async () =>
			input.effects.refresh({
				canonicalProjectIdentity: input.projectId,
				scopeId: input.scopeId,
			}),
	);
}

async function retryPendingRevocationRefreshes(
	db: Database,
	input: {
		projectId: string;
		scopeId: string;
		leaseOwner: string;
		lease: Lease;
		effects: RecipientPolicyReconcilerEffects;
	},
): Promise<boolean> {
	const pending = listPendingRecipientPolicyRevocationRefreshSteps(db, input.projectId);
	for (const refresh of pending) {
		await step(
			db,
			{
				projectId: input.projectId,
				generation: refresh.generation,
				stepKey: refresh.stepKey,
				// The effect refreshes the current boundary, so replay must survive a scope remap.
				payload: { canonicalProjectIdentity: input.projectId },
				leaseOwner: input.leaseOwner,
				lease: input.lease,
				now: input.effects.now,
			},
			async () =>
				input.effects.refresh({
					canonicalProjectIdentity: input.projectId,
					scopeId: input.scopeId,
				}),
		);
	}
	return pending.length > 0;
}

function normalizeIncompleteRefreshStep(
	db: Database,
	input: {
		projectId: string;
		generation: number;
		stepKey: string;
		leaseOwner: string;
		now: string;
	},
): void {
	const payloadDigest = digest("recipient-policy-step-payload-v1", {
		canonicalProjectIdentity: input.projectId,
	});
	const effectId = deterministicRecipientPolicyReconciliationEffectId({
		canonicalProjectIdentity: input.projectId,
		generation: input.generation,
		stepKey: input.stepKey,
		payloadDigest,
	});
	db.transaction(() => {
		assertLease(db, input.projectId, input.leaseOwner, input.now);
		db.prepare(
			`UPDATE recipient_policy_reconciliation_steps
			 SET effect_id = ?, payload_digest = ?
			 WHERE canonical_project_identity = ? AND generation = ? AND step_key = ?
			 AND status IN ('pending', 'running', 'failed')`,
		).run(effectId, payloadDigest, input.projectId, input.generation, input.stepKey);
	}).immediate();
}

async function retryPendingRefreshes(
	db: Database,
	input: {
		projectId: string;
		scopeId: string;
		leaseOwner: string;
		lease: Lease;
		effects: RecipientPolicyReconcilerEffects;
	},
): Promise<boolean> {
	const pending = listPendingRecipientPolicyRefreshSteps(db, input.projectId);
	for (const refresh of pending) {
		const payload = { canonicalProjectIdentity: input.projectId };
		normalizeIncompleteRefreshStep(db, {
			projectId: input.projectId,
			generation: refresh.generation,
			stepKey: refresh.stepKey,
			leaseOwner: input.leaseOwner,
			now: input.effects.now(),
		});
		await step(
			db,
			{
				projectId: input.projectId,
				generation: refresh.generation,
				stepKey: refresh.stepKey,
				payload,
				leaseOwner: input.leaseOwner,
				lease: input.lease,
				now: input.effects.now,
			},
			async () =>
				input.effects.refresh({
					canonicalProjectIdentity: input.projectId,
					scopeId: input.scopeId,
				}),
		);
	}
	return pending.length > 0;
}

async function preflight(
	db: Database,
	input: {
		projectId: string;
		generation: number;
		scopeId: string;
		deviceIds: string[];
		passKey: string;
		leaseOwner: string;
		lease: Lease;
		effects: RecipientPolicyReconcilerEffects;
	},
): Promise<"supported" | RecipientPolicyPeerCapability> {
	const capabilities: RecipientPolicyPeerCapability[] = [];
	for (const deviceId of input.deviceIds) {
		let capability: RecipientPolicyPeerCapability = "undetermined";
		let executed: boolean | undefined;
		try {
			executed = await step(
				db,
				{
					projectId: input.projectId,
					generation: input.generation,
					stepKey: `capability:${input.passKey}:${deviceId}`,
					payload: { deviceId, passKey: input.passKey },
					leaseOwner: input.leaseOwner,
					lease: input.lease,
					now: input.effects.now,
				},
				async () => {
					const observed = await input.effects.probeCapability({
						deviceId,
						scopeId: input.scopeId,
					});
					capability = ["supported", "unsupported", "undetermined"].includes(observed)
						? observed
						: "undetermined";
					if (capability === "unsupported") {
						throw new Error("recipient_policy_capability_unsupported");
					}
					if (capability === "undetermined") {
						throw new Error("recipient_policy_capability_undetermined");
					}
				},
			);
		} catch (error) {
			const safeErrorCode = safeError(error, "recipient_policy_reconciliation_failed");
			if (safeErrorCode === "recipient_policy_capability_unsupported") {
				capability = "unsupported";
			} else if (safeErrorCode === "recipient_policy_capability_undetermined") {
				capability = "undetermined";
			} else {
				throw error;
			}
		}
		if (executed === false) capability = "supported";
		capabilities.push(capability);
	}
	if (capabilities.includes("unsupported")) return "unsupported";
	if (capabilities.includes("undetermined")) return "undetermined";
	return "supported";
}

export function assertLegacyShareGrantAllowed(
	db: Database,
	input: { canonicalProjectIdentity: string; deviceId: string },
): void {
	const canonicalProjectIdentity = canonicalRepositoryProjectIdentity(
		repositoryIdentitiesByWorkspace(db),
		input.canonicalProjectIdentity,
	);
	const canonicalState = getRecipientPolicyAuthorityState(db, canonicalProjectIdentity);
	const policyIdentity = canonicalState ? canonicalProjectIdentity : input.canonicalProjectIdentity;
	const state = canonicalState ?? getRecipientPolicyAuthorityState(db, policyIdentity);
	if (!state || state.authorityState === "legacy") return;
	const desired = deriveRecipientPolicyEffectiveDevicesFromDatabase(db, policyIdentity);
	const desiredDeviceDigest =
		desired.status === "eligible"
			? deviceDigest(desired.devices.map((item) => item.deviceId).toSorted())
			: null;
	if (
		desired.status !== "eligible" ||
		desiredDeviceDigest !== state.desiredDevicesDigest ||
		!desired.devices.some((item) => item.deviceId === input.deviceId)
	) {
		throw new Error("recipient_policy_legacy_grant_blocked");
	}
}

interface RecipientPolicyReconciliationRun {
	db: Database;
	projectId: string;
	leaseOwner: string;
	lease: Lease;
	effects: RecipientPolicyReconcilerEffects;
	signal?: AbortSignal;
	activeGeneration: number;
	revokedDeviceIds: string[];
	grantedDeviceIds: string[];
}

interface PolicyRevocationOutcome {
	policyRevocations: RevocationStep[];
	replayedRevocationRefresh: boolean;
	revocationRefreshError: unknown;
}

async function applyPolicyRevocation(
	run: RecipientPolicyReconciliationRun,
	input: { scopeId: string; snapshotStateKey: string; revocation: RevocationStep },
): Promise<unknown | null> {
	const changed = await step(
		run.db,
		{
			projectId: run.projectId,
			generation: run.activeGeneration,
			stepKey: input.revocation.stepKey,
			payload: { scopeId: input.scopeId, deviceId: input.revocation.deviceId, status: "revoked" },
			leaseOwner: run.leaseOwner,
			lease: run.lease,
			now: run.effects.now,
		},
		async (effectId) => {
			const receipt = await run.effects.revoke({
				effectId,
				canonicalProjectIdentity: run.projectId,
				generation: run.activeGeneration,
				scopeId: input.scopeId,
				deviceId: input.revocation.deviceId,
			});
			validateReceipt(receipt, {
				effectId,
				scopeId: input.scopeId,
				deviceId: input.revocation.deviceId,
				status: "revoked",
			});
		},
	);
	if (changed) run.revokedDeviceIds.push(input.revocation.deviceId);
	try {
		await refreshAfterRevocations(run.db, {
			projectId: run.projectId,
			generation: run.activeGeneration,
			scopeId: input.scopeId,
			snapshotStateKey: input.snapshotStateKey,
			phase: "steady_state",
			revocations: [input.revocation],
			leaseOwner: run.leaseOwner,
			lease: run.lease,
			effects: run.effects,
		});
		return null;
	} catch (error) {
		return error;
	}
}

async function applyPolicyRevocations(
	run: RecipientPolicyReconciliationRun,
	input: {
		scopeId: string;
		snapshotStateKey: string;
		revokeDeviceIds: string[];
	},
): Promise<PolicyRevocationOutcome> {
	const policyRevocations = input.revokeDeviceIds.map((deviceId) => ({
		deviceId,
		stepKey: `revoke:${input.snapshotStateKey}:${deviceId}`,
	}));
	let replayedRevocationRefresh = false;
	let revocationRefreshError: unknown = null;
	for (const revocation of policyRevocations) {
		const refreshError = await applyPolicyRevocation(run, { ...input, revocation });
		replayedRevocationRefresh ||= refreshError === null;
		revocationRefreshError ??= refreshError;
	}
	if (!revocationRefreshError) {
		try {
			replayedRevocationRefresh =
				(await retryPendingRevocationRefreshes(run.db, {
					projectId: run.projectId,
					scopeId: input.scopeId,
					leaseOwner: run.leaseOwner,
					lease: run.lease,
					effects: run.effects,
				})) || replayedRevocationRefresh;
		} catch (error) {
			revocationRefreshError = error;
		}
	}
	return { policyRevocations, replayedRevocationRefresh, revocationRefreshError };
}

interface GrantEffectInput {
	scopeId: string;
	snapshotStateKey: string;
	expectedDeviceIds: string[];
	grantDeviceIds: string[];
	passKey: string;
	desiredIdentityByDeviceId: Map<string, string>;
	desiredDevicesDigest: string;
}

interface GrantOutcome {
	grantedDeviceIds: string[];
	refusedDeviceIds: string[];
	/** Approved devices with access now: those that already had it, then those granted here. */
	memberDeviceIds: string[];
}

async function capabilityFailure(
	run: RecipientPolicyReconciliationRun,
	input: GrantEffectInput,
): Promise<RecipientPolicyReconcileResult | null> {
	const capability = await preflight(run.db, {
		projectId: run.projectId,
		generation: run.activeGeneration,
		scopeId: input.scopeId,
		deviceIds: input.expectedDeviceIds,
		passKey: input.passKey,
		leaseOwner: run.leaseOwner,
		lease: run.lease,
		effects: run.effects,
	});
	if (capability === "supported") return null;
	const safeErrorCode =
		capability === "unsupported"
			? "recipient_policy_capability_unsupported"
			: "recipient_policy_capability_undetermined";
	authority(run, { safeErrorCode, now: run.effects.now() });
	return result(
		run.projectId,
		capability === "unsupported" ? "needs_attention" : "waiting",
		run.activeGeneration,
		safeErrorCode,
		run.revokedDeviceIds,
	);
}

async function staleGrantEnrollment(
	run: RecipientPolicyReconciliationRun,
	input: GrantEffectInput,
): Promise<RecipientPolicyReconcileResult | null> {
	if (input.grantDeviceIds.length === 0) return null;
	const enrollments = boundaryEnrollmentIdentities(
		await run.effects.listBoundaryEnrollments({
			canonicalProjectIdentity: run.projectId,
			scopeId: input.scopeId,
		}),
	);
	const changed = input.grantDeviceIds.some(
		(deviceId) =>
			!isEnrollmentEnabledForIdentityGrant(
				enrollments.get(deviceId),
				input.desiredIdentityByDeviceId.get(deviceId),
			),
	);
	if (!changed) return null;
	resetParity(run.db, run.projectId, run.effects.now());
	authority(run, {
		safeErrorCode: "recipient_policy_generation_stale",
		now: run.effects.now(),
	});
	return result(
		run.projectId,
		"stale",
		run.activeGeneration,
		"recipient_policy_generation_stale",
		run.revokedDeviceIds,
	);
}

async function applyGrantStep(
	run: RecipientPolicyReconciliationRun,
	input: GrantEffectInput,
	deviceId: string,
): Promise<boolean> {
	return step(
		run.db,
		{
			projectId: run.projectId,
			generation: run.activeGeneration,
			stepKey: `grant:${input.snapshotStateKey}:${deviceId}`,
			payload: { scopeId: input.scopeId, deviceId, role: "member" },
			leaseOwner: run.leaseOwner,
			lease: run.lease,
			now: run.effects.now,
		},
		async (effectId) => {
			const receipt = await run.effects.grant({
				effectId,
				canonicalProjectIdentity: run.projectId,
				generation: run.activeGeneration,
				scopeId: input.scopeId,
				deviceId,
				role: "member",
			});
			validateReceipt(receipt, {
				effectId,
				scopeId: input.scopeId,
				deviceId,
				status: "active",
			});
		},
	);
}

function isRevokedGrant(error: unknown): boolean {
	return error instanceof Error && error.message === RECIPIENT_POLICY_GRANT_REVOKED_CODE;
}

/**
 * Grants each device. If a device's access to this Space was revoked, the coordinator
 * refuses it on every pass, so that refusal must not keep the other devices out. Any other
 * failure stops the batch. A recipient can be withdrawn while a refused request is in
 * flight, so after a refusal the batch goes on only while the policy still derives the
 * same devices. A shutdown also ends the batch, because the store can stay open for a while.
 */
async function applyGrantSteps(
	run: RecipientPolicyReconciliationRun,
	input: GrantEffectInput,
): Promise<GrantOutcome> {
	const requested = new Set(input.grantDeviceIds);
	const outcome: GrantOutcome = {
		grantedDeviceIds: [],
		refusedDeviceIds: [],
		memberDeviceIds: input.expectedDeviceIds.filter((deviceId) => !requested.has(deviceId)),
	};
	for (const deviceId of input.grantDeviceIds) {
		if (run.signal?.aborted) break;
		if (
			outcome.refusedDeviceIds.length > 0 &&
			!desiredDevicesUnchanged(run, input.desiredDevicesDigest)
		) {
			break;
		}
		try {
			const changed = await applyGrantStep(run, input, deviceId);
			if (changed) run.grantedDeviceIds.push(deviceId);
			outcome.grantedDeviceIds.push(deviceId);
			outcome.memberDeviceIds.push(deviceId);
		} catch (error) {
			if (!isRevokedGrant(error)) throw error;
			outcome.refusedDeviceIds.push(deviceId);
		}
	}
	return outcome;
}

function stageGrantRefresh(run: RecipientPolicyReconciliationRun, input: GrantEffectInput): void {
	if (input.grantDeviceIds.length === 0) return;
	const stepKey = `refresh:${input.passKey}`;
	normalizeIncompleteRefreshStep(run.db, {
		projectId: run.projectId,
		generation: run.activeGeneration,
		stepKey,
		leaseOwner: run.leaseOwner,
		now: run.effects.now(),
	});
	ensureRecipientPolicyReconciliationStep(run.db, {
		canonicalProjectIdentity: run.projectId,
		generation: run.activeGeneration,
		stepKey,
		payloadDigest: digest("recipient-policy-step-payload-v1", {
			canonicalProjectIdentity: run.projectId,
		}),
		now: run.effects.now(),
	});
}

async function checkCapabilitiesAndApplyGrants(
	run: RecipientPolicyReconciliationRun,
	input: GrantEffectInput,
): Promise<ReconciliationStage<GrantOutcome>> {
	const capabilityOutcome = await capabilityFailure(run, input);
	if (capabilityOutcome) return { kind: "complete", result: capabilityOutcome };
	const staleOutcome = await staleGrantEnrollment(run, input);
	if (staleOutcome) return { kind: "complete", result: staleOutcome };
	stageGrantRefresh(run, input);
	return { kind: "continue", value: await applyGrantSteps(run, input) };
}

async function changedGrantBindings(
	run: RecipientPolicyReconciliationRun,
	input: GrantEffectInput,
): Promise<EnrollmentRevocation[]> {
	if (input.grantDeviceIds.length === 0) return [];
	const enrollments = boundaryEnrollmentIdentities(
		await run.effects.listBoundaryEnrollments({
			canonicalProjectIdentity: run.projectId,
			scopeId: input.scopeId,
		}),
	);
	return input.grantDeviceIds.flatMap((deviceId) => {
		const binding = enrollments.get(deviceId);
		if (
			isEnrollmentEnabledForIdentityGrant(binding, input.desiredIdentityByDeviceId.get(deviceId))
		) {
			return [];
		}
		return [
			{
				deviceId,
				reasonCode:
					enrollmentRevocationReason(binding, input.desiredIdentityByDeviceId.get(deviceId)) ??
					"enrollment_identity_conflict",
			},
		];
	});
}

async function revokeChangedGrantBindings(
	run: RecipientPolicyReconciliationRun,
	input: GrantEffectInput,
	changedBindings: EnrollmentRevocation[],
): Promise<RecipientPolicyReconcileResult> {
	await applyEnrollmentRevocations(run.db, {
		projectId: run.projectId,
		generation: run.activeGeneration,
		scopeId: input.scopeId,
		snapshotStateKey: input.snapshotStateKey,
		phase: "post_grant",
		revocations: changedBindings,
		changedDeviceIds: run.revokedDeviceIds,
		leaseOwner: run.leaseOwner,
		lease: run.lease,
		effects: run.effects,
	});
	return staleGrantResult(run);
}

function staleGrantResult(run: RecipientPolicyReconciliationRun): RecipientPolicyReconcileResult {
	authority(run, {
		safeErrorCode: "recipient_policy_generation_stale",
		now: run.effects.now(),
	});
	return result(
		run.projectId,
		"stale",
		run.activeGeneration,
		"recipient_policy_generation_stale",
		run.revokedDeviceIds,
		run.grantedDeviceIds,
	);
}

interface GrantRefreshInput extends GrantEffectInput {
	refusedDeviceIds: string[];
	memberDeviceIds: string[];
	revocations: RevocationStep[];
	replayedRevocationRefresh: boolean;
}

/** Kept apart by kind, because a person and a Team can have the same id. */
interface PossibleRecipients {
	identityIds: string[];
	teamIds: string[];
}

function possibleRecipients(db: Database, projectId: string): PossibleRecipients {
	return {
		identityIds: possibleProjectRecipientIds(db, projectId, "identity"),
		teamIds: possibleProjectRecipientIds(db, projectId, "team"),
	};
}

type TeamMembership = { teamId: string; identityId: string; status: string };

/**
 * Whether a device has certainly lost the approval it had through this person. Derivation stops
 * at anyone's problem, so this reads only what concerns this person and device. Whatever is
 * unclear about them, or about a Team they are in, counts as still approved.
 */
function approvalEnded(
	db: Database,
	input: {
		deviceId: string;
		identityId: string | undefined;
		recipients: PossibleRecipients;
	},
): boolean {
	const device = db
		.prepare(
			`SELECT identity_id AS identityId, device_id AS deviceId, status,
			 assignment_version AS assignmentVersion
			 FROM identity_devices WHERE device_id = ?`,
		)
		.get(input.deviceId) as PolicyTeamDeviceEligibilityDevice | undefined;
	if (!device || device.identityId !== input.identityId) return true;
	if (device.status === "revoked" || device.status === "removed") return true;
	if (input.recipients.identityIds.includes(device.identityId)) return false;
	const memberships = db
		.prepare(
			`SELECT team_id AS teamId, identity_id AS identityId, status
			 FROM policy_team_memberships WHERE identity_id = ?`,
		)
		.all(device.identityId) as TeamMembership[];
	return !memberships.some(
		(membership) =>
			input.recipients.teamIds.includes(membership.teamId) &&
			teamMayApprove(db, membership, device),
	);
}

/** Applies the Team's rules to one member's device, whatever state the other members are in. */
function teamMayApprove(
	db: Database,
	membership: TeamMembership,
	device: PolicyTeamDeviceEligibilityDevice,
): boolean {
	const { teamId, identityId } = membership;
	const team = readEffectivePolicyTeams(db).find((item) => item.team_id === teamId);
	const eligibility = derivePolicyTeamDeviceEligibility({
		teamId,
		mode: team?.device_eligibility_mode ?? "person_all_devices",
		memberships: [membership],
		identities: db
			.prepare(
				`SELECT actor_id AS identityId, status, merged_into_actor_id AS mergedIntoIdentityId
				 FROM actors WHERE actor_id = ?`,
			)
			.all(identityId) as PolicyTeamDeviceEligibilityIdentity[],
		devices: [device],
		decisions: readEffectiveTeamDeviceDecisions(db)
			.filter((item) => item.team_id === teamId && item.device_id === device.deviceId)
			.map((item) => ({
				deviceId: item.device_id,
				decision: item.decision,
				assignmentVersion: item.assignment_version,
			})),
	});
	return eligibility.status === "blocked" || eligibility.eligibleDeviceIds.length > 0;
}

/**
 * Approval can be withdrawn while this pass waits on the coordinator. The refresh would then
 * let this device send the Project to a device that lost its approval. Before a refresh, this
 * denies every such device and returns true, which leaves the refresh for the next pass to run
 * after it revokes them. While another problem blocks derivation, only the devices whose
 * approval has certainly ended are denied, because the rest may still be approved.
 */
function denyWithdrawnMembers(
	run: RecipientPolicyReconciliationRun,
	input: GrantRefreshInput,
): boolean {
	if (listPendingRecipientPolicyRefreshSteps(run.db, run.projectId).length === 0) return false;
	return run.db
		.transaction(() => {
			assertLease(run.db, run.projectId, run.leaseOwner, run.effects.now());
			const current = deriveRecipientPolicyEffectiveDevicesFromDatabase(run.db, run.projectId);
			const approvedIdentity = new Map(
				current.devices.map((device) => [device.deviceId, device.identityId]),
			);
			const blocked = current.status !== "eligible";
			const recipients = possibleRecipients(run.db, run.projectId);
			const withdrawn = input.memberDeviceIds.filter((deviceId) => {
				const identityId = input.desiredIdentityByDeviceId.get(deviceId);
				return blocked
					? deviceBindingWithdrawn(run.db, deviceId) ||
							approvalEnded(run.db, { deviceId, identityId, recipients })
					: approvedIdentity.get(deviceId) !== identityId;
			});
			stagePolicyRevocations(run, input.scopeId, withdrawn);
			return blocked || withdrawn.length > 0;
		})
		.immediate();
}

async function refreshAfterGrantEffects(
	run: RecipientPolicyReconciliationRun,
	input: GrantRefreshInput,
): Promise<void> {
	const replayedRefresh = await retryPendingRefreshes(run.db, {
		projectId: run.projectId,
		scopeId: input.scopeId,
		leaseOwner: run.leaseOwner,
		lease: run.lease,
		effects: run.effects,
	});
	if (replayedRefresh || input.grantDeviceIds.length === 0) return;
	await step(
		run.db,
		{
			projectId: run.projectId,
			generation: run.activeGeneration,
			stepKey: `refresh:${input.passKey}`,
			payload: { canonicalProjectIdentity: run.projectId },
			leaseOwner: run.leaseOwner,
			lease: run.lease,
			now: run.effects.now,
		},
		async () =>
			run.effects.refresh({
				canonicalProjectIdentity: run.projectId,
				scopeId: input.scopeId,
			}),
	);
}

function isSnapshotNotFresh(error: unknown): boolean {
	return error instanceof Error && error.message === "recipient_policy_snapshot_not_fresh";
}

/**
 * Checks the new grants and refreshes, unless either one has to wait for the next pass. A
 * refusal found in this pass is reported even then: a waiting code would leave an active
 * Project active.
 */
async function revalidateGrantsAndRefresh(
	run: RecipientPolicyReconciliationRun,
	input: GrantRefreshInput,
): Promise<RecipientPolicyReconcileResult | null> {
	const refused = input.refusedDeviceIds.length > 0;
	let changedBindings: EnrollmentRevocation[];
	try {
		changedBindings = await changedGrantBindings(run, input);
	} catch (error) {
		if (!refused || !isSnapshotNotFresh(error)) throw error;
		denyWithdrawnMembers(run, input);
		return revokedGrantResult(run);
	}
	// Before the revocations, because each of them refreshes too.
	const refreshMustWait = denyWithdrawnMembers(run, input);
	if (changedBindings.length > 0) return revokeChangedGrantBindings(run, input, changedBindings);
	if (refreshMustWait) return refused ? revokedGrantResult(run) : staleGrantResult(run);
	await refreshAfterGrantEffects(run, input);
	return refused ? revokedGrantResult(run) : null;
}

/**
 * Ends a pass in which the coordinator refused a revoked device. The parity check would
 * report that device as missing with a code that leaves an active Project active, so this
 * reports the refusal itself.
 */
function revokedGrantResult(run: RecipientPolicyReconciliationRun): RecipientPolicyReconcileResult {
	authority(run, {
		safeErrorCode: RECIPIENT_POLICY_GRANT_REVOKED_CODE,
		now: run.effects.now(),
	});
	return result(
		run.projectId,
		"needs_attention",
		run.activeGeneration,
		RECIPIENT_POLICY_GRANT_REVOKED_CODE,
		run.revokedDeviceIds,
		run.grantedDeviceIds,
	);
}

interface VerifiedParity {
	snapshot: RecipientPolicyCoordinatorSnapshot;
	parity: boolean;
}

function incompleteParityResult(
	run: RecipientPolicyReconciliationRun,
): RecipientPolicyReconcileResult {
	resetParity(run.db, run.projectId, run.effects.now());
	authority(run, {
		safeErrorCode: "recipient_policy_parity_incomplete",
		now: run.effects.now(),
	});
	return result(
		run.projectId,
		"waiting",
		run.activeGeneration,
		"recipient_policy_parity_incomplete",
		run.revokedDeviceIds,
		run.grantedDeviceIds,
	);
}

function activeParityResult(run: RecipientPolicyReconciliationRun): RecipientPolicyReconcileResult {
	authority(run, {
		state: "active",
		safeErrorCode: null,
		now: run.effects.now(),
		completed: true,
	});
	return result(
		run.projectId,
		"active",
		run.activeGeneration,
		null,
		run.revokedDeviceIds,
		run.grantedDeviceIds,
	);
}

async function verifyMembershipParity(
	run: RecipientPolicyReconciliationRun,
	input: {
		scopeId: string;
		expectedDeviceIds: string[];
		expectedDigest: string;
		grantEligibleSet: Set<string>;
	},
): Promise<VerifiedParity> {
	const verificationRequestedAt = run.effects.now();
	const snapshot = await run.effects.snapshot({
		canonicalProjectIdentity: run.projectId,
		scopeId: input.scopeId,
	});
	const verifiedDeviceIds = activeSnapshotDevices(snapshot, input.scopeId, verificationRequestedAt);
	const verifiedSet = new Set(verifiedDeviceIds);
	run.db
		.transaction(() => {
			assertMayChangeRefusals(run.db, {
				projectId: run.projectId,
				scopeId: input.scopeId,
				leaseOwner: run.leaseOwner,
				now: run.effects.now(),
			});
			for (const overlay of listRecipientPolicyDenyOverlays(run.db, run.projectId)) {
				const revokeVerified = !verifiedSet.has(overlay.deviceId);
				const desiredActiveVerified =
					input.grantEligibleSet.has(overlay.deviceId) && verifiedSet.has(overlay.deviceId);
				if (overlay.scopeId === input.scopeId && (revokeVerified || desiredActiveVerified)) {
					clearRecipientPolicyDenyOverlay(run.db, {
						canonicalProjectIdentity: run.projectId,
						scopeId: overlay.scopeId,
						deviceId: overlay.deviceId,
						verifiedGeneration: run.activeGeneration,
					});
				}
			}
		})
		.immediate();
	const deniedDeviceIds = new Set(
		listRecipientPolicyDenyOverlays(run.db, run.projectId)
			.filter((overlay) => overlay.scopeId === input.scopeId)
			.map((overlay) => overlay.deviceId),
	);
	const effectiveVerifiedDeviceIds = verifiedDeviceIds.filter(
		(deviceId) => !deniedDeviceIds.has(deviceId),
	);
	const membershipParity =
		verifiedDeviceIds.length === input.expectedDeviceIds.length &&
		verifiedDeviceIds.every((deviceId, index) => deviceId === input.expectedDeviceIds[index]);
	const parity =
		membershipParity && !input.expectedDeviceIds.some((deviceId) => deniedDeviceIds.has(deviceId));
	upsertRecipientPolicyAuthorityObservation(run.db, {
		canonicalProjectIdentity: run.projectId,
		generation: run.activeGeneration,
		desiredDevicesDigest: input.expectedDigest,
		currentDevicesDigest: parity
			? input.expectedDigest
			: deviceDigest(membershipParity ? effectiveVerifiedDeviceIds : verifiedDeviceIds),
		freshSnapshotFingerprint: snapshot.fingerprint,
		freshSnapshotObservedAt: snapshot.observedAt,
		now: run.effects.now(),
	});
	return { snapshot, parity };
}

function finishParityPass(
	run: RecipientPolicyReconciliationRun,
	input: {
		scopeId: string;
		expectedDeviceIds: string[];
		expectedDigest: string;
		revokeDeviceIds: string[];
		grantDeviceIds: string[];
		verified: VerifiedParity;
	},
): RecipientPolicyReconcileResult {
	if (!input.verified.parity) return incompleteParityResult(run);
	const evidenceDigest = digest("recipient-policy-parity-v1", {
		canonicalProjectIdentity: run.projectId,
		generation: run.activeGeneration,
		scopeId: input.scopeId,
		desiredDevicesDigest: input.expectedDigest,
		deviceIds: input.expectedDeviceIds,
	});
	const state = getRecipientPolicyAuthorityState(run.db, run.projectId);
	const laterUnchangedNoOp =
		input.revokeDeviceIds.length === 0 &&
		input.grantDeviceIds.length === 0 &&
		state?.stableParityEvidenceDigest === evidenceDigest &&
		state.stableParityPassedAt !== null &&
		timestamp(input.verified.snapshot.observedAt, "recipient_policy_snapshot_invalid") >=
			timestamp(state.stableParityPassedAt, "recipient_policy_parity_evidence_invalid");
	if (laterUnchangedNoOp) return activeParityResult(run);
	if (state?.stableParityEvidenceDigest !== evidenceDigest) {
		resetParity(run.db, run.projectId, run.effects.now());
		recordRecipientPolicyStableParityPass(run.db, {
			canonicalProjectIdentity: run.projectId,
			generation: run.activeGeneration,
			evidenceDigest,
			snapshotFingerprint: input.verified.snapshot.fingerprint,
			passedAt: input.verified.snapshot.observedAt,
		});
	}
	authority(run, {
		state: "eligible",
		safeErrorCode: null,
		now: run.effects.now(),
		completed: true,
	});
	return result(
		run.projectId,
		"parity_pending",
		run.activeGeneration,
		null,
		run.revokedDeviceIds,
		run.grantedDeviceIds,
	);
}

type ReconciliationStage<T> =
	| { kind: "continue"; value: T }
	| { kind: "complete"; result: RecipientPolicyReconcileResult };

interface InitialReconciliationState {
	managedBoundary: ManagedProjectBoundary;
	desired: ReturnType<typeof deriveRecipientPolicyEffectiveDevicesFromDatabase>;
	initialSnapshot: RecipientPolicyCoordinatorSnapshot;
	currentDeviceIds: string[];
	policyDesiredSet: Set<string>;
	currentSet: Set<string>;
	revokeDeviceIds: string[];
	snapshotStateKey: string;
	policyRevocations: RevocationStep[];
	replayedRevocationRefresh: boolean;
	revocationRefreshError: unknown;
}

/**
 * A pass that is already running can learn that another one saw the adoption, so each new local
 * refusal checks the record in the transaction that writes it.
 */
function assertNotSeenAdopted(db: Database, scopeId: string): void {
	const { coordinator_id: coordinatorUrl, group_id: groupId } = loadCachedScope(db, scopeId) ?? {};
	if (coordinatorUrl && groupId && isAdoptedCoordinatorGroup(db, { coordinatorUrl, groupId })) {
		throw new Error(RECIPIENT_POLICY_GROUP_ADOPTED_CODE);
	}
}

/**
 * Before a pass adds or lifts a local refusal: it still holds its lease, and this device hasn't
 * seen an adoption. Call it inside the transaction that writes.
 */
function assertMayChangeRefusals(
	db: Database,
	input: { projectId: string; scopeId: string; leaseOwner: string; now: string },
): void {
	assertLease(db, input.projectId, input.leaseOwner, input.now);
	assertNotSeenAdopted(db, input.scopeId);
}

function stagePolicyRevocations(
	run: RecipientPolicyReconciliationRun,
	scopeId: string,
	revokeDeviceIds: string[],
): void {
	run.activeGeneration = Math.max(run.activeGeneration, 1);
	if (revokeDeviceIds.length === 0) return;
	run.db
		.transaction(() => {
			assertMayChangeRefusals(run.db, {
				projectId: run.projectId,
				scopeId,
				leaseOwner: run.leaseOwner,
				now: run.effects.now(),
			});
			resetParity(run.db, run.projectId, run.effects.now());
			for (const deviceId of revokeDeviceIds) {
				putRecipientPolicyDenyOverlay(run.db, {
					canonicalProjectIdentity: run.projectId,
					scopeId,
					deviceId,
					generation: run.activeGeneration,
					reasonCode: "pending_revoke",
					now: run.effects.now(),
				});
			}
		})
		.immediate();
}

/**
 * Whether a device is bound to a deactivated or merged Identity. Such a device
 * never receives a Project, whatever else the policy says, so revoking it is safe
 * even while another problem blocks the rest of the Project's recipients. Devices
 * with no binding, or bound to an Identity that is merely pending or missing, are
 * left for full derivation to decide.
 */
const WITHDRAWN_BINDING_SQL = `SELECT d.device_id, a.status, a.merged_into_actor_id
	FROM identity_devices d JOIN actors a ON a.actor_id = d.identity_id`;

type BindingRow = { device_id: string; status: string; merged_into_actor_id: string | null };

function bindingWithdrawn(row: BindingRow | undefined): boolean {
	return (
		row !== undefined &&
		isWithdrawnPolicyIdentity({
			status: row.status,
			mergedIntoIdentityId: row.merged_into_actor_id,
		})
	);
}

function hasWithdrawnBinding(db: Database): boolean {
	const rows = db.prepare(WITHDRAWN_BINDING_SQL).all() as BindingRow[];
	return rows.some(bindingWithdrawn);
}

function deviceBindingWithdrawn(db: Database, deviceId: string): boolean {
	const row = db.prepare(`${WITHDRAWN_BINDING_SQL} WHERE d.device_id = ?`).get(deviceId) as
		| BindingRow
		| undefined;
	return bindingWithdrawn(row);
}

/**
 * Active bindings and when each was last written. Binding, moving, removing and bringing back a
 * device all set `updated_at`, and renaming it doesn't. A device brought back for the same person
 * keeps its `created_at` and assignment version, so those can't show that it was gone in between.
 */
const ACTIVE_BINDING_SQL = `SELECT device_id AS deviceId, identity_id AS identityId,
	updated_at AS updatedAt FROM identity_devices WHERE status = 'active'`;

type ActiveBinding = { deviceId: string; identityId: string; updatedAt: string };

/** The person each device belongs to. */
type DevicePeople = ReadonlyMap<string, string>;

/**
 * Devices the owner took off this Project by removing their person. The current binding must be
 * older than the removal, because who holds a device now doesn't show whose approval ended. The
 * device must also have no other approval left, and anything unclear counts as one. A device
 * that doesn't qualify is left for full derivation to decide.
 */
function ownerRemovedDevices(db: Database, projectId: string): DevicePeople {
	const removals = ownerRemovedProjectIdentities(db, projectId);
	if (removals.size === 0) return new Map();
	const recipients = possibleRecipients(db, projectId);
	const bindings = db.prepare(ACTIVE_BINDING_SQL).all() as ActiveBinding[];
	return new Map(
		bindings
			.filter(({ deviceId, identityId, updatedAt }) => {
				// An unknown or unreadable time parses to NaN, which never compares as earlier.
				const boundBeforeRemoval =
					Date.parse(updatedAt) < Date.parse(removals.get(identityId) ?? "");
				return boundBeforeRemoval && approvalEnded(db, { deviceId, identityId, recipients });
			})
			.map(({ deviceId, identityId }) => [deviceId, identityId]),
	);
}

/**
 * The devices that the coordinator lists right now as the same person's. It can have moved one
 * to an approved person before this device learned of it, for example when the last enrollment
 * check failed. One listing covers every device, and without a usable one none is confirmed.
 * The blocker is still reported, and a later pass asks again.
 */
async function confirmedByCoordinator(
	run: RecipientPolicyReconciliationRun,
	scopeId: string,
	devices: DevicePeople,
): Promise<DevicePeople> {
	if (devices.size === 0) return devices;
	try {
		const enrollments = boundaryEnrollmentIdentities(
			await run.effects.listBoundaryEnrollments({
				canonicalProjectIdentity: run.projectId,
				scopeId,
			}),
		);
		return new Map(
			[...devices].filter(([deviceId, identityId]) =>
				isEnrollmentEnabledForIdentityGrant(enrollments.get(deviceId), identityId),
			),
		);
	} catch {
		return new Map();
	}
}

interface WithdrawnDeviceInput {
	scopeId: string;
	/** Devices of people the owner removed, each confirmed by the coordinator in this pass. */
	ownerRemovedDevices: DevicePeople;
}

/** Whether the owner's removal still covers the device, for the person the coordinator confirmed. */
function ownerRemovalStands(
	run: RecipientPolicyReconciliationRun,
	confirmed: DevicePeople,
	deviceId: string,
): boolean {
	const identityId = confirmed.get(deviceId);
	return (
		identityId !== undefined &&
		ownerRemovedDevices(run.db, run.projectId).get(deviceId) === identityId
	);
}

/**
 * Stages a deny overlay for a device only if this worker still holds the lease and
 * the device is still withdrawn, all in one transaction, so a binding or recipient
 * change or another worker's takeover can't slip in between.
 */
function denyIfStillWithdrawn(
	run: RecipientPolicyReconciliationRun,
	input: WithdrawnDeviceInput,
	deviceId: string,
): boolean {
	return run.db
		.transaction(() => {
			assertLease(run.db, run.projectId, run.leaseOwner, run.effects.now());
			const withdrawn =
				deviceBindingWithdrawn(run.db, deviceId) ||
				ownerRemovalStands(run, input.ownerRemovedDevices, deviceId);
			if (!withdrawn) return false;
			stagePolicyRevocations(run, input.scopeId, [deviceId]);
			return true;
		})
		.immediate();
}

function isLeaseLost(error: unknown): boolean {
	return error instanceof Error && error.message === "recipient_policy_lease_lost";
}

/**
 * Revokes withdrawn devices one at a time. Policy can change while this pass
 * waits on the coordinator, so each device is checked again immediately before
 * its deny overlay is staged; staging and starting the revoke run without yielding.
 * After a failed revoke, the remaining withdrawn devices are still denied locally,
 * but no further coordinator calls are made in this pass. Losing the lease stops
 * the pass at once.
 */
async function revokeWithdrawnDevices(
	run: RecipientPolicyReconciliationRun,
	input: WithdrawnDeviceInput & { snapshotStateKey: string; candidateDeviceIds: string[] },
): Promise<void> {
	let revokeError: unknown = null;
	let refreshError: unknown = null;
	for (const deviceId of input.candidateDeviceIds) {
		if (!denyIfStillWithdrawn(run, input, deviceId) || revokeError) continue;
		try {
			const error = await applyPolicyRevocation(run, {
				scopeId: input.scopeId,
				snapshotStateKey: input.snapshotStateKey,
				revocation: { deviceId, stepKey: `revoke:${input.snapshotStateKey}:${deviceId}` },
			});
			if (isLeaseLost(error)) throw error;
			refreshError ??= error;
		} catch (error) {
			if (isLeaseLost(error)) throw error;
			revokeError = error;
		}
	}
	if (revokeError) throw revokeError;
	if (refreshError) throw refreshError;
	await retryPendingRevocationRefreshes(run.db, {
		projectId: run.projectId,
		scopeId: input.scopeId,
		leaseOwner: run.leaseOwner,
		lease: run.lease,
		effects: run.effects,
	});
}

/**
 * Full derivation is blocked, so nothing is granted and the blocker is reported.
 * Deactivating or merging a person (ADR 0007 Decision 6), or removing them from the
 * Project, still revokes their devices here instead of waiting for the unrelated
 * blocker to be repaired.
 */
async function blockedDerivationResult(
	run: RecipientPolicyReconciliationRun,
	managedBoundary: ManagedProjectBoundary,
	startedAt: string,
): Promise<RecipientPolicyReconcileResult> {
	authority(run, {
		safeErrorCode: "recipient_policy_desired_state_invalid",
		now: run.effects.now(),
	});
	const ownerRemoved = ownerRemovedDevices(run.db, run.projectId);
	if (ownerRemoved.size > 0 || hasWithdrawnBinding(run.db)) {
		const snapshot = await run.effects.snapshot({
			canonicalProjectIdentity: run.projectId,
			scopeId: managedBoundary.scopeId,
		});
		const candidateDeviceIds = activeSnapshotDevices(snapshot, managedBoundary.scopeId, startedAt);
		const ownerRemovedMembers = new Map(
			[...ownerRemoved].filter(([deviceId]) => candidateDeviceIds.includes(deviceId)),
		);
		await revokeWithdrawnDevices(run, {
			scopeId: managedBoundary.scopeId,
			snapshotStateKey: digest("recipient-policy-snapshot-state-v1", {
				fingerprint: snapshot.fingerprint,
			}),
			candidateDeviceIds,
			ownerRemovedDevices: await confirmedByCoordinator(
				run,
				managedBoundary.scopeId,
				ownerRemovedMembers,
			),
		});
	}
	return result(
		run.projectId,
		"needs_attention",
		run.activeGeneration,
		"recipient_policy_desired_state_invalid",
		run.revokedDeviceIds,
	);
}

async function prepareInitialReconciliation(
	run: RecipientPolicyReconciliationRun,
	startedAt: string,
	managedBoundary: ManagedProjectBoundary,
): Promise<ReconciliationStage<InitialReconciliationState>> {
	pruneRecipientPolicyReconciliationSteps(run.db, {
		canonicalProjectIdentity: run.projectId,
	});
	if (getProjectBoundaryMigrationHold(run.db, managedBoundary.scopeId)?.held)
		throw new Error(PROJECT_MOVE_RECIPIENTS_PENDING);
	const desired = deriveRecipientPolicyEffectiveDevicesFromDatabase(run.db, run.projectId);
	if (desired.status !== "eligible") {
		return {
			kind: "complete",
			result: await blockedDerivationResult(run, managedBoundary, startedAt),
		};
	}
	const initialSnapshot = await run.effects.snapshot({
		canonicalProjectIdentity: run.projectId,
		scopeId: managedBoundary.scopeId,
	});
	const currentDeviceIds = activeSnapshotDevices(
		initialSnapshot,
		managedBoundary.scopeId,
		startedAt,
	);
	const policyDesiredSet = new Set(desired.devices.map((device) => device.deviceId).toSorted());
	const currentSet = new Set(currentDeviceIds);
	const revokeDeviceIds = currentDeviceIds.filter((deviceId) => !policyDesiredSet.has(deviceId));
	stagePolicyRevocations(run, managedBoundary.scopeId, revokeDeviceIds);
	const snapshotStateKey = digest("recipient-policy-snapshot-state-v1", {
		fingerprint: initialSnapshot.fingerprint,
	});
	const revocationOutcome = await applyPolicyRevocations(run, {
		scopeId: managedBoundary.scopeId,
		snapshotStateKey,
		revokeDeviceIds,
	});
	return {
		kind: "continue",
		value: {
			managedBoundary,
			desired,
			initialSnapshot,
			currentDeviceIds,
			policyDesiredSet,
			currentSet,
			revokeDeviceIds,
			snapshotStateKey,
			...revocationOutcome,
		},
	};
}

interface PreparedGrantEffects {
	grantEffectInput: GrantEffectInput;
	expectedDigest: string;
	grantEligibleSet: Set<string>;
	revocations: RevocationStep[];
}

interface EnrollmentReconciliationState {
	enrollmentIdentities: Map<string, RecipientPolicyBoundaryEnrollment>;
	desiredIdentityByDeviceId: Map<string, string>;
	enrollmentRevocations: EnrollmentRevocation[];
	remainingCurrentDeviceIds: string[];
}

function staleDesiredResult(
	run: RecipientPolicyReconciliationRun,
	initial: InitialReconciliationState,
): RecipientPolicyReconcileResult | null {
	if (desiredDevicesUnchanged(run, initial.desired.desiredDevicesDigest)) return null;
	authority(run, {
		safeErrorCode: "recipient_policy_generation_stale",
		now: run.effects.now(),
	});
	return result(
		run.projectId,
		"stale",
		run.activeGeneration,
		"recipient_policy_generation_stale",
		run.revokedDeviceIds,
	);
}

async function reconcileEnrollmentState(
	run: RecipientPolicyReconciliationRun,
	initial: InitialReconciliationState,
): Promise<ReconciliationStage<EnrollmentReconciliationState>> {
	const staleResult = staleDesiredResult(run, initial);
	if (staleResult) return { kind: "complete", result: staleResult };
	const remainingPolicyCurrentDeviceIds = initial.currentDeviceIds.filter(
		(deviceId) => !initial.revokeDeviceIds.includes(deviceId),
	);
	const enrollmentIdentities = boundaryEnrollmentIdentities(
		await run.effects.listBoundaryEnrollments({
			canonicalProjectIdentity: run.projectId,
			scopeId: initial.managedBoundary.scopeId,
		}),
	);
	const desiredIdentityByDeviceId = new Map(
		initial.desired.devices.map((device) => [device.deviceId, device.identityId]),
	);
	const enrollmentRevocations: EnrollmentRevocation[] = remainingPolicyCurrentDeviceIds.flatMap(
		(deviceId) => {
			const reasonCode = enrollmentRevocationReason(
				enrollmentIdentities.get(deviceId),
				desiredIdentityByDeviceId.get(deviceId),
			);
			return reasonCode ? [{ deviceId, reasonCode }] : [];
		},
	);
	const staged = {
		projectId: run.projectId,
		generation: run.activeGeneration,
		scopeId: initial.managedBoundary.scopeId,
		revocations: enrollmentRevocations,
		leaseOwner: run.leaseOwner,
		effects: run.effects,
	};
	if (initial.revocationRefreshError) {
		stageEnrollmentRevocationOverlays(run.db, staged);
		throw initial.revocationRefreshError;
	}
	await applyEnrollmentRevocations(run.db, {
		...staged,
		snapshotStateKey: initial.snapshotStateKey,
		phase: "steady_state",
		changedDeviceIds: run.revokedDeviceIds,
		lease: run.lease,
	});
	const enrollmentRevokedDeviceIds = new Set(enrollmentRevocations.map(({ deviceId }) => deviceId));
	return {
		kind: "continue",
		value: {
			enrollmentIdentities,
			desiredIdentityByDeviceId,
			enrollmentRevocations,
			remainingCurrentDeviceIds: remainingPolicyCurrentDeviceIds.filter(
				(deviceId) => !enrollmentRevokedDeviceIds.has(deviceId),
			),
		},
	};
}

interface GrantDecision {
	grantEligibleSet: Set<string>;
	expectedDeviceIds: string[];
	expectedDigest: string;
	grantDeviceIds: string[];
	passKey: string;
}

function decideGrantEffects(
	initial: InitialReconciliationState,
	enrollment: EnrollmentReconciliationState,
	pausedShareRecipients: ReadonlySet<string>,
): GrantDecision {
	const grantEligibleDeviceIds = initial.desired.devices
		.filter((device) =>
			isEnrollmentEnabledForIdentityGrant(
				enrollment.enrollmentIdentities.get(device.deviceId),
				device.identityId,
			),
		)
		// A device that already has access is left out too: it counts below, as a current member.
		.filter(
			(device) =>
				!pausedShareRecipients.has(device.identityId) ||
				device.sources.some((source) => source.kind === "team_membership"),
		)
		.map((device) => device.deviceId)
		.toSorted();
	const grantEligibleSet = new Set(grantEligibleDeviceIds);
	const expectedDeviceIds = [
		...new Set([
			...enrollment.remainingCurrentDeviceIds.filter((deviceId) =>
				initial.policyDesiredSet.has(deviceId),
			),
			...grantEligibleDeviceIds,
		]),
	].toSorted();
	return {
		grantEligibleSet,
		expectedDeviceIds,
		expectedDigest: deviceDigest(expectedDeviceIds),
		grantDeviceIds: grantEligibleDeviceIds.filter((deviceId) => !initial.currentSet.has(deviceId)),
		passKey: digest("recipient-policy-pass-v1", {
			fingerprint: initial.initialSnapshot.fingerprint,
			observedAt: initial.initialSnapshot.observedAt,
		}),
	};
}

async function prepareGrantEffects(
	run: RecipientPolicyReconciliationRun,
	initial: InitialReconciliationState,
): Promise<ReconciliationStage<PreparedGrantEffects>> {
	const enrollmentStage = await reconcileEnrollmentState(run, initial);
	if (enrollmentStage.kind === "complete") return enrollmentStage;
	const enrollment = enrollmentStage.value;
	const decision = decideGrantEffects(
		initial,
		enrollment,
		pausedShareRecipientIds(run.db, run.projectId),
	);
	fenceGrantPreparation(run, {
		scopeId: initial.managedBoundary.scopeId,
		expectedDigest: decision.expectedDigest,
		passKey: decision.passKey,
		grantEligibleSet: decision.grantEligibleSet,
		currentSet: initial.currentSet,
	});
	const revocations = [
		...initial.policyRevocations,
		...enrollment.enrollmentRevocations.map((revocation) =>
			enrollmentRevocationStep(revocation, "steady_state", initial.snapshotStateKey),
		),
	];
	upsertRecipientPolicyAuthorityObservation(run.db, {
		canonicalProjectIdentity: run.projectId,
		generation: run.activeGeneration,
		desiredDevicesDigest: decision.expectedDigest,
		currentDevicesDigest:
			decision.grantDeviceIds.length === 0
				? decision.expectedDigest
				: deviceDigest(enrollment.remainingCurrentDeviceIds),
		freshSnapshotFingerprint: initial.initialSnapshot.fingerprint,
		freshSnapshotObservedAt: initial.initialSnapshot.observedAt,
		now: run.effects.now(),
	});
	if (decision.grantDeviceIds.length > 0) resetParity(run.db, run.projectId, run.effects.now());
	return {
		kind: "continue",
		value: {
			grantEffectInput: {
				scopeId: initial.managedBoundary.scopeId,
				snapshotStateKey: initial.snapshotStateKey,
				expectedDeviceIds: decision.expectedDeviceIds,
				grantDeviceIds: decision.grantDeviceIds,
				passKey: decision.passKey,
				desiredIdentityByDeviceId: enrollment.desiredIdentityByDeviceId,
				desiredDevicesDigest: initial.desired.desiredDevicesDigest,
			},
			expectedDigest: decision.expectedDigest,
			grantEligibleSet: decision.grantEligibleSet,
			revocations,
		},
	};
}

function fenceGrantPreparation(
	run: RecipientPolicyReconciliationRun,
	input: {
		scopeId: string;
		expectedDigest: string;
		passKey: string;
		grantEligibleSet: Set<string>;
		currentSet: Set<string>;
	},
): void {
	// Fence capability-step pruning and generation-verified deny cleanup together;
	// a replacement worker must not lose its steps or race a stale overlay release.
	run.db
		.transaction(() => {
			assertMayChangeRefusals(run.db, {
				projectId: run.projectId,
				scopeId: input.scopeId,
				leaseOwner: run.leaseOwner,
				now: run.effects.now(),
			});
			run.activeGeneration = generation(run.db, run.projectId, input.expectedDigest);
			pruneSupersededRecipientPolicyCapabilitySteps(run.db, {
				canonicalProjectIdentity: run.projectId,
				activeGeneration: run.activeGeneration,
				activePassKey: input.passKey,
			});
			for (const overlay of listRecipientPolicyDenyOverlays(run.db, run.projectId)) {
				if (
					overlay.scopeId === input.scopeId &&
					input.grantEligibleSet.has(overlay.deviceId) &&
					input.currentSet.has(overlay.deviceId)
				) {
					clearRecipientPolicyDenyOverlay(run.db, {
						canonicalProjectIdentity: run.projectId,
						scopeId: overlay.scopeId,
						deviceId: overlay.deviceId,
						verifiedGeneration: run.activeGeneration,
					});
				}
			}
		})
		.immediate();
}

/** One reconciliation pass of the boundary's members against the derived devices. */
async function reconcileMembership(
	run: RecipientPolicyReconciliationRun,
	startedAt: string,
	managedBoundary: ManagedProjectBoundary,
	observed: { desiredDevicesDigest?: string } = {},
): Promise<RecipientPolicyReconcileResult> {
	const initialStage = await prepareInitialReconciliation(run, startedAt, managedBoundary);
	if (initialStage.kind === "complete") return initialStage.result;
	const initial = initialStage.value;
	if (initial.desired.status === "eligible") {
		observed.desiredDevicesDigest = initial.desired.desiredDevicesDigest;
	}
	const grantStage = await prepareGrantEffects(run, initial);
	if (grantStage.kind === "complete") return grantStage.result;
	const prepared = grantStage.value;
	const grants = await checkCapabilitiesAndApplyGrants(run, prepared.grantEffectInput);
	if (grants.kind === "complete") return grants.result;
	const refreshOutcome = await revalidateGrantsAndRefresh(run, {
		...prepared.grantEffectInput,
		grantDeviceIds: grants.value.grantedDeviceIds,
		refusedDeviceIds: grants.value.refusedDeviceIds,
		memberDeviceIds: grants.value.memberDeviceIds,
		revocations: prepared.revocations,
		replayedRevocationRefresh: initial.replayedRevocationRefresh,
	});
	if (refreshOutcome) return refreshOutcome;
	const verified = await verifyMembershipParity(run, {
		scopeId: initial.managedBoundary.scopeId,
		expectedDeviceIds: prepared.grantEffectInput.expectedDeviceIds,
		expectedDigest: prepared.expectedDigest,
		grantEligibleSet: prepared.grantEligibleSet,
	});
	return finishParityPass(run, {
		scopeId: initial.managedBoundary.scopeId,
		expectedDeviceIds: prepared.grantEffectInput.expectedDeviceIds,
		expectedDigest: prepared.expectedDigest,
		revokeDeviceIds: initial.revokeDeviceIds,
		grantDeviceIds: prepared.grantEffectInput.grantDeviceIds,
		verified,
	});
}

/** Asked before anything else, so an adopted group gets no request and no new local refusal. */
async function assertGroupNotAdopted(
	run: RecipientPolicyReconciliationRun,
	scopeId: string | null,
): Promise<void> {
	if (!run.effects.groupAdopted) return;
	const input = { canonicalProjectIdentity: run.projectId, scopeId };
	const adopted = await run.effects.groupAdopted(input);
	// The read takes time. A pass that lost its lease meanwhile writes no local refusal.
	assertLease(run.db, run.projectId, run.leaseOwner, run.effects.now());
	if (adopted) throw new Error(RECIPIENT_POLICY_GROUP_ADOPTED_CODE);
}

async function executeRecipientPolicyReconciliation(
	run: RecipientPolicyReconciliationRun,
	startedAt: string,
): Promise<RecipientPolicyReconcileResult> {
	try {
		const checked = checkBoundary(run.db, readBoundaryInputs(run.db), run.projectId);
		if (!("blocked" in checked)) {
			await assertGroupNotAdopted(run, checked.scopeId);
			return await reconcileMembership(run, startedAt, checked);
		}
		const provision = run.effects.provisionBoundary;
		if (
			checked.blocked !== "recipient_policy_exact_mapping_required" ||
			!provision ||
			!hasActiveUserRecipient(run.db, run.projectId)
		) {
			throw new Error(checked.blocked);
		}
		await assertGroupNotAdopted(run, null);
		return await reconcileWithProvisionedBoundary(run, startedAt, provision);
	} catch (error) {
		const safeErrorCode = safeError(error, "recipient_policy_reconciliation_failed");
		authority(run, { safeErrorCode, now: run.effects.now() });
		const waiting =
			safeErrorCode === "recipient_policy_snapshot_not_fresh" ||
			safeErrorCode === RECIPIENT_POLICY_SHARED_SCOPE_CODE ||
			safeErrorCode === RECIPIENT_POLICY_GROUP_ADOPTED_CODE ||
			safeErrorCode === PROJECT_MOVE_RECIPIENTS_PENDING;
		return result(
			run.projectId,
			waiting ? "waiting" : "needs_attention",
			run.activeGeneration,
			safeErrorCode,
			run.revokedDeviceIds,
			run.grantedDeviceIds,
		);
	}
}

function migrateRecipientPolicyAliasAuthority(
	db: Database,
	canonicalProjectIdentity: string,
	aliases: string[],
): void {
	const authorityIdentities = [canonicalProjectIdentity, ...aliases];
	const placeholders = authorityIdentities.map(() => "?").join(", ");
	const authoritySource = db
		.prepare(
			`SELECT canonical_project_identity FROM recipient_policy_authority_states
			 WHERE canonical_project_identity IN (${placeholders})
			 ORDER BY generation DESC, updated_at DESC, canonical_project_identity ASC LIMIT 1`,
		)
		.pluck()
		.get(...authorityIdentities) as string | undefined;
	if (!authoritySource || authoritySource === canonicalProjectIdentity) return;
	db.prepare(
		"DELETE FROM recipient_policy_authority_states WHERE canonical_project_identity = ?",
	).run(canonicalProjectIdentity);
	db.prepare(
		`UPDATE recipient_policy_authority_states SET canonical_project_identity = ?
		 WHERE canonical_project_identity = ?`,
	).run(canonicalProjectIdentity, authoritySource);
}

interface AliasStepRow {
	canonical_project_identity: string;
	generation: number;
	step_key: string;
	effect_id: string;
	payload_digest: string;
	status: string;
	attempt_count: number;
	started_at: string | null;
	completed_at: string | null;
	last_attempt_at: string | null;
	safe_error_code: string | null;
	error_at: string | null;
	lease_owner: string | null;
	lease_acquired_at: string | null;
	lease_expires_at: string | null;
	created_at: string;
	updated_at: string;
}

function canonicalAliasStepPayloadDigest(
	step: AliasStepRow,
	canonicalProjectIdentity: string,
): string {
	if (
		!step.step_key.startsWith("refresh:") &&
		!step.step_key.startsWith("refresh-after-revocations-v2:")
	) {
		return step.payload_digest;
	}
	return digest("recipient-policy-step-payload-v1", { canonicalProjectIdentity });
}

function aliasStepEffectId(
	step: AliasStepRow,
	canonicalProjectIdentity: string,
	payloadDigest: string,
): string {
	if (["running", "failed"].includes(step.status)) return step.effect_id;
	return deterministicRecipientPolicyReconciliationEffectId({
		canonicalProjectIdentity,
		generation: step.generation,
		stepKey: step.step_key,
		payloadDigest,
	});
}

function shouldPromoteAliasStep(aliasStep: AliasStepRow, canonicalStep: AliasStepRow): boolean {
	if (aliasStep.status === "completed") return canonicalStep.status !== "completed";
	return ["running", "failed"].includes(aliasStep.status) && canonicalStep.status === "pending";
}

function assertCompatibleUncertainAliasEffects(
	aliasStep: AliasStepRow,
	canonicalStep: AliasStepRow | undefined,
	effectId: string,
): void {
	if (!canonicalStep) return;
	if (
		["running", "failed"].includes(aliasStep.status) &&
		["running", "failed"].includes(canonicalStep.status) &&
		canonicalStep.effect_id !== effectId
	) {
		throw new Error("recipient_policy_reconciliation_step_conflict");
	}
}

function rekeyRecipientPolicyAliasStep(
	db: Database,
	input: {
		alias: string;
		canonicalProjectIdentity: string;
		effectId: string;
		payloadDigest: string;
		step: AliasStepRow;
	},
): void {
	db.prepare(
		`UPDATE recipient_policy_reconciliation_steps
		 SET canonical_project_identity = ?, effect_id = ?, payload_digest = ?
		 WHERE canonical_project_identity = ? AND generation = ? AND step_key = ?`,
	).run(
		input.canonicalProjectIdentity,
		input.effectId,
		input.payloadDigest,
		input.alias,
		input.step.generation,
		input.step.step_key,
	);
}

function promoteCompletedRecipientPolicyAliasStep(
	db: Database,
	canonicalProjectIdentity: string,
	step: AliasStepRow,
	effectId: string,
	payloadDigest: string,
): void {
	db.prepare(
		`UPDATE recipient_policy_reconciliation_steps SET effect_id = ?, payload_digest = ?,
		 status = ?, attempt_count = ?, started_at = ?, completed_at = ?, last_attempt_at = ?,
		 safe_error_code = ?, error_at = ?, lease_owner = ?, lease_acquired_at = ?,
		 lease_expires_at = ?, created_at = MIN(created_at, ?), updated_at = MAX(updated_at, ?)
		 WHERE canonical_project_identity = ? AND generation = ? AND step_key = ?`,
	).run(
		effectId,
		payloadDigest,
		step.status,
		step.attempt_count,
		step.started_at,
		step.completed_at,
		step.last_attempt_at,
		step.safe_error_code,
		step.error_at,
		step.lease_owner,
		step.lease_acquired_at,
		step.lease_expires_at,
		step.created_at,
		step.updated_at,
		canonicalProjectIdentity,
		step.generation,
		step.step_key,
	);
}

function migrateRecipientPolicyAliasSteps(
	db: Database,
	canonicalProjectIdentity: string,
	alias: string,
): void {
	const aliasSteps = db
		.prepare(
			"SELECT * FROM recipient_policy_reconciliation_steps WHERE canonical_project_identity = ?",
		)
		.all(alias) as AliasStepRow[];
	for (const aliasStep of aliasSteps) {
		const payloadDigest = canonicalAliasStepPayloadDigest(aliasStep, canonicalProjectIdentity);
		const canonicalStep = db
			.prepare(
				`SELECT * FROM recipient_policy_reconciliation_steps
				 WHERE canonical_project_identity = ? AND generation = ? AND step_key = ?`,
			)
			.get(canonicalProjectIdentity, aliasStep.generation, aliasStep.step_key) as
			| AliasStepRow
			| undefined;
		if (canonicalStep && canonicalStep.payload_digest !== payloadDigest) {
			throw new Error("recipient_policy_reconciliation_step_conflict");
		}
		const effectId = aliasStepEffectId(aliasStep, canonicalProjectIdentity, payloadDigest);
		assertCompatibleUncertainAliasEffects(aliasStep, canonicalStep, effectId);
		if (!canonicalStep) {
			rekeyRecipientPolicyAliasStep(db, {
				alias,
				canonicalProjectIdentity,
				effectId,
				payloadDigest,
				step: aliasStep,
			});
			continue;
		}
		if (shouldPromoteAliasStep(aliasStep, canonicalStep)) {
			promoteCompletedRecipientPolicyAliasStep(
				db,
				canonicalProjectIdentity,
				aliasStep,
				effectId,
				payloadDigest,
			);
		}
		db.prepare(
			`DELETE FROM recipient_policy_reconciliation_steps
			 WHERE canonical_project_identity = ? AND generation = ? AND step_key = ?`,
		).run(alias, aliasStep.generation, aliasStep.step_key);
	}
}

function hasLiveAuthorityLease(db: Database, projectIdentities: string[], now: string): boolean {
	if (projectIdentities.length === 0) return false;
	const placeholders = projectIdentities.map(() => "?").join(", ");
	const rows = db
		.prepare(
			`SELECT lease_expires_at FROM recipient_policy_authority_states
			 WHERE canonical_project_identity IN (${placeholders})
			 AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL`,
		)
		.all(...projectIdentities) as Array<{ lease_expires_at: string }>;
	const nowTimestamp = timestamp(now, "recipient_policy_reconciliation_time_invalid");
	return rows.some(
		(row) =>
			timestamp(row.lease_expires_at, "recipient_policy_reconciliation_lease_invalid") >
			nowTimestamp,
	);
}

function migrateRecipientPolicyAliasState(
	db: Database,
	canonicalProjectIdentity: string,
	aliases: Iterable<string>,
	now: string,
): boolean {
	const aliasList = [...new Set(aliases)].filter((alias) => alias !== canonicalProjectIdentity);
	if (aliasList.length === 0) return true;
	const migrate = db.transaction(() => {
		if (hasLiveAuthorityLease(db, [canonicalProjectIdentity, ...aliasList], now)) return false;
		migrateRecipientPolicyAliasAuthority(db, canonicalProjectIdentity, aliasList);
		for (const alias of aliasList) {
			db.prepare(
				"DELETE FROM recipient_policy_authority_states WHERE canonical_project_identity = ?",
			).run(alias);
			migrateRecipientPolicyAliasSteps(db, canonicalProjectIdentity, alias);
			db.prepare(
				`INSERT INTO recipient_policy_deny_overlays(
					canonical_project_identity, scope_id, device_id, generation, reason_code,
					created_at, updated_at
				 ) SELECT ?, scope_id, device_id, generation, reason_code, created_at, updated_at
				 FROM recipient_policy_deny_overlays WHERE canonical_project_identity = ?
				 ON CONFLICT(canonical_project_identity, scope_id, device_id) DO UPDATE SET
					generation = MAX(recipient_policy_deny_overlays.generation, excluded.generation),
					reason_code = CASE
						WHEN excluded.generation >= recipient_policy_deny_overlays.generation
						THEN excluded.reason_code ELSE recipient_policy_deny_overlays.reason_code END,
					updated_at = MAX(recipient_policy_deny_overlays.updated_at, excluded.updated_at)`,
			).run(canonicalProjectIdentity, alias);
			db.prepare(
				"DELETE FROM recipient_policy_deny_overlays WHERE canonical_project_identity = ?",
			).run(alias);
		}
		return true;
	});
	return migrate.immediate();
}

export async function reconcileRecipientPolicyProject(
	db: Database,
	input: ReconcileRecipientPolicyProjectInput,
	effects: RecipientPolicyReconcilerEffects,
): Promise<RecipientPolicyReconcileResult> {
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db);
	const projectId = canonicalRepositoryProjectIdentity(
		repositoryIdentities,
		input.canonicalProjectIdentity,
	);
	const aliases = [...repositoryIdentities]
		.filter(([, repository]) => repository === projectId)
		.map(([cwd]) => cwd);
	const canonicalInput = { ...input, canonicalProjectIdentity: projectId };
	const startedAt = effects.now();
	if (!validId(canonicalInput.canonicalProjectIdentity) || !validId(canonicalInput.leaseOwner)) {
		throw new Error("recipient_policy_reconciliation_input_invalid");
	}
	const duration = canonicalInput.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
	if (!Number.isSafeInteger(duration) || duration <= 0) {
		throw new Error("recipient_policy_reconciliation_lease_invalid");
	}
	timestamp(startedAt, "recipient_policy_reconciliation_time_invalid");
	if (aliases.length > 0 && !migrateRecipientPolicyAliasState(db, projectId, aliases, startedAt)) {
		const generation = Math.max(
			0,
			getRecipientPolicyAuthorityState(db, projectId)?.generation ?? 0,
			...aliases.map((alias) => getRecipientPolicyAuthorityState(db, alias)?.generation ?? 0),
		);
		return result(projectId, "busy", generation, "recipient_policy_lease_held");
	}
	const lease = acquireLease(db, canonicalInput, startedAt);
	if (!lease) {
		return result(
			projectId,
			"busy",
			getRecipientPolicyAuthorityState(db, projectId)?.generation ?? 0,
			"recipient_policy_lease_held",
		);
	}
	const run: RecipientPolicyReconciliationRun = {
		db,
		projectId,
		leaseOwner: input.leaseOwner,
		lease,
		effects,
		signal: input.signal,
		activeGeneration: getRecipientPolicyAuthorityState(db, projectId)?.generation ?? 0,
		revokedDeviceIds: [],
		grantedDeviceIds: [],
	};
	try {
		return await executeRecipientPolicyReconciliation(run, startedAt);
	} finally {
		releaseLease(db, projectId, input.leaseOwner, effects.now());
	}
}
