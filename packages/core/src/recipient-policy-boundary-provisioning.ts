import type { Database } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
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

export type RecipientPolicyBoundaryDependencies = Pick<
	ShareProvisioningDependencies,
	"createOrGetBoundary" | "grantMembership" | "supportsReassignScope" | "refreshAuthorization"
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
 * Why giving this Project a recipient could never take effect here, or null when it can. A
 * Project that already has a managed boundary, or still lives in an older shared scope that the
 * Project migration moves, is never refused.
 */
export function recipientPolicyBoundaryRefusal(
	db: Database,
	input: { canonicalProjectIdentity: string; groupId: string },
): string | null {
	const projectId = canonicalProject(db, input.canonicalProjectIdentity);
	const blocked = createRecipientPolicyBoundaryInspector(db)(projectId);
	if (blocked === null || blocked === RECIPIENT_POLICY_SHARED_SCOPE_CODE) return null;
	const refusal = managedBoundaryRefusal(db, {
		canonicalIdentity: projectId,
		boundaryId: managedProjectScopeId(input.groupId, projectId),
	});
	if (refusal === "project_mapping_conflict") return RECIPIENT_POLICY_PROJECT_MAPPING_CONFLICT;
	// Only a Project that still needs a new boundary is refused for its identity: one that
	// already maps to its boundary waits for this device to cache that scope.
	if (
		refusal === "project_identity_local" &&
		blocked === "recipient_policy_exact_mapping_required"
	) {
		return RECIPIENT_POLICY_PROJECT_IDENTITY_LOCAL;
	}
	return null;
}

/** Binds this device and the Project to the owner's Identity, as a direct share does. */
function bindOwner(db: Database, deps: RecipientPolicyBoundaryDependencies, projectId: string) {
	try {
		db.transaction(() =>
			bindProjectOwnerInTransaction(db, {
				identityId: deps.ownerIdentityId,
				deviceId: deps.initiatingDeviceId,
				deviceDisplayName: inviterDeviceDisplayName(db, deps.initiatingDeviceId),
				projectIds: [projectId],
				now: new Date().toISOString(),
			}),
		).immediate();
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
	input: { canonicalProjectIdentity: string; runStep: ManagedBoundaryStepRunner },
	deps: RecipientPolicyBoundaryDependencies,
): Promise<void> {
	return serializeRecipientPolicyPublicationMutation(db, async () => {
		const { groupId, initiatingDeviceId } = deps;
		const refusal = recipientPolicyBoundaryRefusal(db, { ...input, groupId });
		if (refusal) throw new Error(refusal);
		const { project, requiredCapabilityDeviceIds } = planRecipientPolicyBoundary(db, {
			canonicalIdentity: input.canonicalProjectIdentity,
			groupId,
			initiatingDeviceId,
		});
		await assertReassignCapability(deps, requiredCapabilityDeviceIds);
		bindOwner(db, deps, project.canonicalIdentity);
		const operationId = `recipient-policy-boundary:${project.boundaryId}`;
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
		};
		await provisionManagedBoundary(
			db,
			{ project, groupId, operationId, initiatingDeviceId, stepIdentity: "project" },
			{ createOrGetBoundary: deps.createOrGetBoundary, grantMembers },
			input.runStep,
		);
	});
}
