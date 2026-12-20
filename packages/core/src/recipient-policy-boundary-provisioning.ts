import type { Database } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import {
	getProjectBoundaryMigrationHold,
	PROJECT_MOVE_RECIPIENTS_PENDING,
} from "./project-boundary-migration-hold.js";
import { bindProjectOwnerInTransaction } from "./recipient-policy-onboarding.js";
import {
	createRecipientPolicyBoundaryInspector,
	RECIPIENT_POLICY_SHARED_SCOPE_CODE,
} from "./recipient-policy-reconciler.js";
import { serializeRecipientPolicyPublicationMutation } from "./recipient-policy-team-metadata.js";
import {
	canonicalRepositoryProjectIdentity,
	repositoryIdentitiesByWorkspace,
} from "./repository-mapping-aliases.js";
import { inviterDeviceDisplayName } from "./share-operation.js";
import {
	assertGrantedMembership,
	type ManagedBoundaryStepRunner,
	managedBoundaryRefusal,
	planRecipientPolicyBoundary,
	provisionManagedBoundary,
	type ShareProvisioningDependencies,
} from "./share-provisioning.js";

export const RECIPIENT_POLICY_PROJECT_MAPPING_CONFLICT =
	"recipient_policy_project_mapping_conflict";
export const RECIPIENT_POLICY_PROJECT_IDENTITY_LOCAL = "recipient_policy_project_identity_local";
export const RECIPIENT_POLICY_OWNER_IDENTITY_REQUIRED = "recipient_policy_owner_identity_required";
export const RECIPIENT_POLICY_BOUNDARY_ASSIGNED_ELSEWHERE =
	"recipient_policy_boundary_assigned_elsewhere";
export const RECIPIENT_POLICY_GROUP_SELECTION_REQUIRED =
	"recipient_policy_group_selection_required";

export type RecipientPolicyBoundaryDependencies = Pick<
	ShareProvisioningDependencies,
	| "createOrGetBoundary"
	| "grantMembership"
	| "supportsReassignScope"
	| "refreshAuthorization"
	| "recordProjectSpaces"
> & {
	/** The coordinator group this admin device gives Projects to. */
	groupId: string;
	/** This admin device, which becomes the boundary's admin member. */
	initiatingDeviceId: string;
	/** The local Identity of this device's owner. */
	ownerIdentityId: string;
};

function canonicalProject(db: Database, projectId: string): string {
	return canonicalRepositoryProjectIdentity(repositoryIdentitiesByWorkspace(db), projectId);
}

/**
 * Why giving this Project a recipient could never take effect here, or null when it can.
 * `groupIds` are the coordinator groups this device manages; a new boundary needs exactly one.
 * A Project that already has a managed boundary, or still lives in an older shared scope that
 * the Project migration moves, is never refused.
 */
export function recipientPolicyBoundaryRefusal(
	db: Database,
	input: { canonicalProjectIdentity: string; groupIds: readonly string[] },
): string | null {
	const projectId = canonicalProject(db, input.canonicalProjectIdentity);
	const blocked = createRecipientPolicyBoundaryInspector(db)(projectId);
	if (blocked === null || blocked === RECIPIENT_POLICY_SHARED_SCOPE_CODE) return null;
	const refusal = managedBoundaryRefusal(db, {
		canonicalIdentity: projectId,
		boundaryIds: input.groupIds.map((groupId) => managedProjectScopeId(groupId, projectId)),
	});
	if (refusal === "boundary_assigned_elsewhere")
		return RECIPIENT_POLICY_BOUNDARY_ASSIGNED_ELSEWHERE;
	if (refusal === "project_mapping_conflict") return RECIPIENT_POLICY_PROJECT_MAPPING_CONFLICT;
	// Only a Project that still needs a new boundary is refused for its identity or group: one
	// that already maps to its boundary waits for this device to cache that scope.
	if (blocked !== "recipient_policy_exact_mapping_required") return null;
	if (refusal === "project_identity_local") return RECIPIENT_POLICY_PROJECT_IDENTITY_LOCAL;
	return input.groupIds.length === 1 ? null : RECIPIENT_POLICY_GROUP_SELECTION_REQUIRED;
}

/**
 * Binds this device and the Project to the owner's Identity, as a direct share does, and
 * refuses unless this device ends up actively bound to that Identity. A binding that device
 * removal ended stays ended, and without an active binding the Project would have no sender.
 */
function bindOwner(db: Database, deps: RecipientPolicyBoundaryDependencies, projectId: string) {
	const { ownerIdentityId: identityId, initiatingDeviceId: deviceId } = deps;
	try {
		db.transaction(() => {
			bindProjectOwnerInTransaction(db, {
				identityId,
				deviceId,
				deviceDisplayName: inviterDeviceDisplayName(db, deviceId),
				projectIds: [projectId],
				now: new Date().toISOString(),
			});
			const bound = db
				.prepare(
					"SELECT 1 FROM identity_devices WHERE device_id = ? AND identity_id = ? AND status = 'active'",
				)
				.get(deviceId, identityId);
			if (!bound) throw new Error(RECIPIENT_POLICY_OWNER_IDENTITY_REQUIRED);
		}).immediate();
	} catch (error) {
		// The device belongs to another Identity, or the owner was removed from the Project.
		if (error instanceof Error && /_conflict$/u.test(error.message)) {
			throw new Error(RECIPIENT_POLICY_OWNER_IDENTITY_REQUIRED);
		}
		throw error;
	}
}

async function assertReassignCapability(
	deps: RecipientPolicyBoundaryDependencies,
	deviceIds: string[],
): Promise<void> {
	for (const deviceId of deviceIds) {
		const capability = await deps.supportsReassignScope(deviceId);
		if (capability === "unsupported") throw new Error("recipient_policy_capability_unsupported");
		if (capability === "undetermined") throw new Error("recipient_policy_capability_undetermined");
	}
}

/**
 * Gives a Project that gained recipients through recipient policy the managed boundary that
 * Share exact Projects would have created, so reconciliation can grant those recipients. The
 * owner's own Identity becomes a recipient first, as it does when a Project is shared directly,
 * so reconciliation keeps this device and the owner's other devices in the boundary.
 */
export function provisionRecipientPolicyBoundary(
	db: Database,
	input: {
		canonicalProjectIdentity: string;
		runStep: ManagedBoundaryStepRunner;
		/**
		 * Brings the boundary's members to exactly the devices its recipients derive, revoking
		 * any left over, and throws unless they match. No memory moves before it returns. The
		 * returned check throws when the recipients changed since, and runs inside each
		 * transaction that moves memories.
		 */
		reconcileMembers(scopeId: string): Promise<{ assertCurrent(): void }>;
	},
	deps: RecipientPolicyBoundaryDependencies,
): Promise<void> {
	return serializeRecipientPolicyPublicationMutation(db, async () => {
		const { groupId, initiatingDeviceId } = deps;
		const boundaryId = managedProjectScopeId(
			groupId,
			canonicalProject(db, input.canonicalProjectIdentity),
		);
		if (getProjectBoundaryMigrationHold(db, boundaryId)?.held)
			throw new Error(PROJECT_MOVE_RECIPIENTS_PENDING);
		const refusal = recipientPolicyBoundaryRefusal(db, { ...input, groupIds: [groupId] });
		if (refusal) throw new Error(refusal);
		const { project, requiredCapabilityDeviceIds } = planRecipientPolicyBoundary(db, {
			canonicalIdentity: input.canonicalProjectIdentity,
			groupId,
			initiatingDeviceId,
		});
		await assertReassignCapability(deps, requiredCapabilityDeviceIds);
		bindOwner(db, deps, project.canonicalIdentity);
		const operationId = `recipient-policy-boundary:${project.boundaryId}`;
		let reconciled: { assertCurrent(): void } | null = null;
		const grantMembers = async () => {
			const effectId = `space-grant:${project.boundaryId}:${initiatingDeviceId}:1`;
			await input.runStep(`space_grant:${initiatingDeviceId}`, effectId, async () => {
				const membership = await deps.grantMembership({
					effectId,
					groupId,
					scopeId: project.boundaryId,
					deviceId: initiatingDeviceId,
					role: "admin",
				});
				assertGrantedMembership(membership, project.boundaryId, initiatingDeviceId, "admin");
			});
			// The coordinator lists a scope only to its members, so this device caches its new
			// boundary only after the grant. Refreshing before the mapping means a mapped Project
			// always has its boundary cached.
			await input.runStep("authorization_refresh", `refresh:${operationId}`, () =>
				deps.refreshAuthorization(groupId),
			);
			// A reused boundary can still hold a grant from an interrupted share whose recipient
			// was removed since. Reconciliation revokes it before any memory moves.
			reconciled = await input.reconcileMembers(project.boundaryId);
		};
		const beforeMove = () => {
			if (!reconciled) throw new Error("recipient_policy_generation_stale");
			reconciled.assertCurrent();
		};
		await provisionManagedBoundary(
			db,
			{
				project,
				groupId,
				operationId,
				initiatingDeviceId,
				stepIdentity: "project",
			},
			{
				createOrGetBoundary: deps.createOrGetBoundary,
				recordProjectSpaces: deps.recordProjectSpaces,
				grantMembers,
				assertCapable: (deviceIds) => assertReassignCapability(deps, deviceIds),
				beforeMove,
			},
			input.runStep,
		);
	});
}
