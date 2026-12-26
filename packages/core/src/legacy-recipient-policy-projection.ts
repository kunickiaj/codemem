import type { Database } from "./db.js";
import type { CheckedReadContext } from "./filters.js";
import {
	isFilesystemRootProjectIdentity,
	normalizeLegacyProjectMappingIdentity,
} from "./legacy-project-identity.js";
import { recordedRepositoryIdentitiesBySession } from "./project.js";
import { preferredActiveUnmergedLocalActorId } from "./recipient-policy-actor-eligibility.js";
import {
	RECIPIENT_POLICY_CONTRACT_VERSION,
	type RecipientPolicyContractVersion,
	type RecipientPolicyProjectRecipientV1,
	type RecipientPolicyProjectV1,
} from "./recipient-policy-contract.js";
import {
	compareCodepoints,
	legacyTeamCandidateId,
	recipientPolicyDigest,
} from "./recipient-policy-identifiers.js";
import {
	canonicalRepositoryProjectIdentity,
	repositoryIdentitiesByWorkspace,
	repositoryIdentityForWorkspace,
	withRepositoryMappingAliases,
} from "./repository-mapping-aliases.js";
import {
	canonicalWorkspaceIdentity,
	LOCAL_DEFAULT_SCOPE_ID,
	type WorkspaceIdentitySource,
} from "./scope-resolution.js";
import { shownSessionSql } from "./session-reads.js";
import { shareProjectSetDigest } from "./share-operation.js";
import { readShownRepositoryIdentitySnapshot } from "./shown-repository-identities.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import { matchesWildcard } from "./wildcard-match.js";

export { normalizeLegacyProjectMappingIdentity } from "./legacy-project-identity.js";

export type LegacyRecipientPolicyConfidenceV1 = "high" | "medium" | "low";

export type LegacyRecipientPolicyProvenanceV1 =
	| "active_scope_membership"
	| "coordinator_group_enrollment"
	| "exact_project_invite"
	| "exact_project_mapping"
	| "local_identity"
	| "personal_scope"
	| "peer_identity_assignment";

export interface LegacyRecipientPolicyIdentityCandidateV1 {
	version: RecipientPolicyContractVersion;
	identityId: string;
	displayName: string;
	status: "active" | "pending" | "merged";
	mergedIntoIdentityId: string | null;
	isLocal: boolean;
	suggestedKind: "personal" | null;
	confidence: LegacyRecipientPolicyConfidenceV1;
	provenance: LegacyRecipientPolicyProvenanceV1[];
}

export interface LegacyRecipientPolicyTeamCandidateV1 {
	version: RecipientPolicyContractVersion;
	teamCandidateId: string;
	displayName: string;
	confidence: LegacyRecipientPolicyConfidenceV1;
	provenance: LegacyRecipientPolicyProvenanceV1[];
}

export interface LegacyRecipientPolicyEffectiveDeviceV1 {
	version: RecipientPolicyContractVersion;
	deviceId: string;
	displayName: string;
	identityId: string | null;
	assignment: "assigned" | "unassigned";
	access: "current_effective";
	provenance: "active_scope_membership" | "local_runtime";
}

export type LegacyRecipientPolicyEnforcementStateV1 =
	| "managed_exact_project"
	| "legacy_shared"
	| "local_only"
	| "ambiguous";

export interface LegacyRecipientPolicyEnforcementV1 {
	version: RecipientPolicyContractVersion;
	authority: "legacy_scope";
	parity: "unknown";
	cutoverState: "legacy";
	state: LegacyRecipientPolicyEnforcementStateV1;
	currentDeviceIds: string[];
	safeErrorCode: string | null;
}

export type LegacyRecipientPolicyConditionCodeV1 =
	| "suggest_local_identity"
	| "suggest_team_candidate"
	| "unassigned_effective_device"
	| "ambiguous_multi_project_scope"
	| "wildcard_scope_mapping"
	| "noncanonical_project_identity"
	| "ambiguous_scope_mapping"
	| "inactive_scope_boundary";

export interface LegacyRecipientPolicyConditionV1 {
	version: RecipientPolicyContractVersion;
	code: LegacyRecipientPolicyConditionCodeV1;
	kind: "actionable" | "diagnostic";
	message: string;
	scopeKinds?: string[];
}

export interface LegacyRecipientPolicyProjectionV1 {
	version: RecipientPolicyContractVersion;
	project: RecipientPolicyProjectV1;
	/** Legacy evidence is never promoted to canonical recipient intent. */
	intent: RecipientPolicyProjectRecipientV1[];
	identityCandidates: LegacyRecipientPolicyIdentityCandidateV1[];
	teamCandidates: LegacyRecipientPolicyTeamCandidateV1[];
	effectiveDevices: LegacyRecipientPolicyEffectiveDeviceV1[];
	enforcement: LegacyRecipientPolicyEnforcementV1;
	conditions: LegacyRecipientPolicyConditionV1[];
}

export interface LegacyProjectSnapshot {
	canonicalIdentity: string;
	displayName: string;
	identitySource: WorkspaceIdentitySource;
	scopeIds: string[];
}

export interface LegacyMappingSnapshot {
	id?: number;
	workspaceIdentity: string | null;
	projectPattern: string;
	scopeId: string;
	priority?: number;
	updatedAt?: string | null;
}

export interface LegacyScopeSnapshot {
	scopeId: string;
	label: string;
	kind: string;
	authorityType: string;
	coordinatorId: string | null;
	groupId: string | null;
}

export interface LegacyMembershipSnapshot {
	scopeId: string;
	deviceId: string;
}

export interface LegacyIdentitySnapshot {
	identityId: string;
	displayName: string;
	isLocal: boolean;
	status: string;
	mergedIntoIdentityId: string | null;
}

export interface LegacyDeviceSnapshot {
	deviceId: string;
	displayName: string;
	identityId: string | null;
}

export interface LegacyShareOperationSnapshot {
	canonicalProjectIdentity: string;
	displayName: string;
	identityId: string;
	coordinatorGroupId: string;
	state: string;
}

export interface LegacyRecipientPolicySnapshot {
	projects: LegacyProjectSnapshot[];
	mappings: LegacyMappingSnapshot[];
	scopes: LegacyScopeSnapshot[];
	memberships: LegacyMembershipSnapshot[];
	identities: LegacyIdentitySnapshot[];
	devices: LegacyDeviceSnapshot[];
	shareOperations: LegacyShareOperationSnapshot[];
}

export interface ListLegacyRecipientPolicyProjectionsOptions {
	localActorId: string;
	localDeviceId: string;
	/** Leaves out sessions with a memory that this reader may not read. */
	readContext?: CheckedReadContext;
}

type LocalIdentityOptions = Pick<
	ListLegacyRecipientPolicyProjectionsOptions,
	"localActorId" | "localDeviceId"
>;

/** Internal setup evidence; never use this to infer public recipient intent. */
export interface LegacyTeamProjectEvidence {
	project: RecipientPolicyProjectV1;
	teamCandidateIds: string[];
	teamCandidateScopes: Array<{
		teamCandidateId: string;
		targetScopeId?: string | null;
	}>;
	sourceFingerprint: string;
	deterministicProjectIdentity: string | null;
}

const LEGACY_UMBRELLA_SCOPE_KINDS = new Set([
	"user",
	"personal",
	"team",
	"team_default",
	"org",
	"client",
]);

export function isLegacyUmbrellaScopeKind(kind: string): boolean {
	return LEGACY_UMBRELLA_SCOPE_KINDS.has(kind);
}

function clean(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function hasWildcard(value: string): boolean {
	return /[*?]/u.test(value);
}

const normalizedIdentity = normalizeLegacyProjectMappingIdentity;

function wildcardMatches(identity: string, pattern: string): boolean {
	const normalizedPattern = normalizedIdentity(pattern);
	if (normalizedPattern === "*") return true;
	if (!hasWildcard(normalizedPattern) || !/[\\/:]/u.test(normalizedPattern)) return false;
	return matchesWildcard(identity, normalizedPattern, { unicode: true });
}

function mappingUpdatedAt(mapping: LegacyMappingSnapshot): number {
	if (!mapping.updatedAt) return 0;
	const time = Date.parse(mapping.updatedAt);
	return Number.isFinite(time) ? time : 0;
}

function bestMapping(
	mappings: LegacyMappingSnapshot[],
	specificity: (mapping: LegacyMappingSnapshot) => number,
): LegacyMappingSnapshot | null {
	return (
		mappings.toSorted(
			(left, right) =>
				(right.priority ?? 0) - (left.priority ?? 0) ||
				specificity(right) - specificity(left) ||
				mappingUpdatedAt(right) - mappingUpdatedAt(left) ||
				(right.id ?? 0) - (left.id ?? 0) ||
				// The selected mapping is hashed into source fingerprints, so the
				// tie-break must be locale-independent.
				compareCodepoints(left.scopeId, right.scopeId),
		)[0] ?? null
	);
}

function loadProjectScopeMappings(db: Database): LegacyMappingSnapshot[] {
	const rows = db
		.prepare(
			`SELECT id, workspace_identity, project_pattern, scope_id, priority, source, updated_at
			 FROM project_scope_mappings
			 ORDER BY priority DESC, updated_at DESC, id DESC`,
		)
		.all() as Array<{
		id: number;
		workspace_identity: string | null;
		project_pattern: string;
		scope_id: string;
		priority: number;
		source: string;
		updated_at: string | null;
	}>;
	return withRepositoryMappingAliases(db, rows).map((record) => {
		return {
			id: Number(record.id ?? 0),
			workspaceIdentity: clean(record.workspace_identity),
			projectPattern: String(record.project_pattern ?? ""),
			scopeId: String(record.scope_id ?? ""),
			priority: Number(record.priority ?? 0),
			updatedAt: clean(record.updated_at),
		};
	});
}

/**
 * The authoritative mapping for a Project identity, using the exact selection
 * rule projection applies (exact workspace match first, then priority,
 * specificity, recency). Readiness checks must validate the SELECTED mapping:
 * a shadowed setup-created row still exists after a higher-priority mapping
 * redirects the Project to another scope, so mere existence is not evidence
 * that the completion still governs enforcement.
 */
export function selectedProjectScopeMapping(
	db: Database,
	canonicalProjectIdentity: string,
): { scopeId: string; projectPattern: string; workspaceIdentity: string | null } | null {
	return (
		selectedProjectScopeMappings(db, [canonicalProjectIdentity]).get(canonicalProjectIdentity) ??
		null
	);
}

/** Resolve several Projects against one immutable mapping snapshot. */
export function selectedProjectScopeMappings(
	db: Database,
	canonicalProjectIdentities: readonly string[],
): Map<string, { scopeId: string; projectPattern: string; workspaceIdentity: string | null }> {
	const identities = [...new Set(canonicalProjectIdentities)];
	if (identities.length === 0) return new Map();
	const mappings = loadProjectScopeMappings(db);
	return new Map(
		identities.flatMap((canonicalProjectIdentity) => {
			const selected = selectedMapping(mappings, {
				canonicalIdentity: canonicalProjectIdentity,
				displayName: canonicalProjectIdentity,
				identitySource: "workspace_id",
				scopeIds: [],
			});
			return selected
				? [
						[
							canonicalProjectIdentity,
							{
								scopeId: selected.scopeId,
								projectPattern: selected.projectPattern,
								workspaceIdentity: selected.workspaceIdentity ?? null,
							},
						] as const,
					]
				: [];
		}),
	);
}

function selectedMapping(
	mappings: LegacyMappingSnapshot[],
	project: LegacyProjectSnapshot,
): LegacyMappingSnapshot | null {
	const exact = bestMapping(
		mappings.filter(
			(mapping) =>
				mapping.workspaceIdentity != null &&
				normalizedIdentity(mapping.workspaceIdentity) === project.canonicalIdentity,
		),
		() => project.canonicalIdentity.length,
	);
	if (exact) return exact;
	return bestMapping(
		mappings.filter(
			(mapping) =>
				mapping.workspaceIdentity == null &&
				(normalizedIdentity(mapping.projectPattern) === project.canonicalIdentity ||
					wildcardMatches(project.canonicalIdentity, mapping.projectPattern)),
		),
		(mapping) => mapping.projectPattern.replace(/[*?]/gu, "").length,
	);
}

/** Stable mapping facts for fingerprints: excludes row ids and timestamps. */
function stableMappingEvidence(mapping: LegacyMappingSnapshot | null): {
	workspaceIdentity: string | null;
	projectPattern: string;
	scopeId: string;
	priority: number | null;
} | null {
	return mapping
		? {
				workspaceIdentity: mapping.workspaceIdentity,
				projectPattern: mapping.projectPattern,
				scopeId: mapping.scopeId,
				priority: mapping.priority ?? null,
			}
		: null;
}

function isExactMapping(mapping: LegacyMappingSnapshot, project: LegacyProjectSnapshot): boolean {
	if (
		mapping.workspaceIdentity != null &&
		normalizedIdentity(mapping.workspaceIdentity) === project.canonicalIdentity
	) {
		return true;
	}
	return (
		!hasWildcard(mapping.projectPattern) &&
		normalizedIdentity(mapping.projectPattern) === project.canonicalIdentity
	);
}

function identityStatus(value: string): "active" | "pending" | "merged" {
	if (value === "pending" || value === "merged") return value;
	return "active";
}

/**
 * Codepoint ordering, never `localeCompare`: these arrays (scope ids, device
 * ids, provenance) flow into `sourceFingerprint` digests, so identical
 * evidence must hash identically across locales and ICU versions.
 */
function uniqueSorted(values: Iterable<string>): string[] {
	return [...new Set(values)].toSorted(compareCodepoints);
}

function condition(
	code: LegacyRecipientPolicyConditionCodeV1,
	kind: LegacyRecipientPolicyConditionV1["kind"],
	message: string,
	scopeKinds?: string[],
): LegacyRecipientPolicyConditionV1 {
	return {
		version: RECIPIENT_POLICY_CONTRACT_VERSION,
		code,
		kind,
		message,
		...(scopeKinds?.length ? { scopeKinds } : {}),
	};
}

function blockingConditions(input: {
	ambiguousScopeMapping: boolean;
	inactiveScopeBoundary: boolean;
	multiProjectScopeKinds: string[];
	noncanonicalProjectIdentity: boolean;
	wildcardMapping: boolean;
}): LegacyRecipientPolicyConditionV1[] {
	return [
		input.noncanonicalProjectIdentity
			? condition(
					"noncanonical_project_identity",
					"diagnostic",
					"This Project has no stable canonical identity, so no recipient is inferred.",
				)
			: null,
		input.multiProjectScopeKinds.length > 0
			? condition(
					"ambiguous_multi_project_scope",
					"diagnostic",
					"Current enforcement contains multiple canonical Projects, so recipients remain unresolved.",
					input.multiProjectScopeKinds,
				)
			: null,
		input.wildcardMapping
			? condition(
					"wildcard_scope_mapping",
					"diagnostic",
					"A wildcard mapping can cover multiple Projects, so recipients remain unresolved.",
				)
			: null,
		input.ambiguousScopeMapping
			? condition(
					"ambiguous_scope_mapping",
					"diagnostic",
					"Multiple enforcement boundaries apply to this Project, so recipients remain unresolved.",
				)
			: null,
		input.inactiveScopeBoundary
			? condition(
					"inactive_scope_boundary",
					"diagnostic",
					"The recorded enforcement boundary is not active, so current access cannot be projected safely.",
				)
			: null,
	].filter((item): item is LegacyRecipientPolicyConditionV1 => item != null);
}

function relevantScopeIds(
	project: LegacyProjectSnapshot,
	mappings: LegacyMappingSnapshot[],
): string[] {
	const mapping = selectedMapping(mappings, project);
	return uniqueSorted([...project.scopeIds, ...(mapping ? [mapping.scopeId] : [])]);
}

function scopeProjectIndex(snapshot: LegacyRecipientPolicySnapshot): Map<string, Set<string>> {
	const index = new Map<string, Set<string>>();
	const add = (scopeId: string, projectId: string) => {
		const projects = index.get(scopeId) ?? new Set<string>();
		projects.add(projectId);
		index.set(scopeId, projects);
	};
	for (const project of snapshot.projects) {
		for (const scopeId of project.scopeIds) add(scopeId, project.canonicalIdentity);
		const mapping = selectedMapping(snapshot.mappings, project);
		if (mapping) add(mapping.scopeId, project.canonicalIdentity);
	}
	return index;
}

function effectiveDevices(
	scopeIds: string[],
	snapshot: LegacyRecipientPolicySnapshot,
	options: ListLegacyRecipientPolicyProjectionsOptions,
): LegacyRecipientPolicyEffectiveDeviceV1[] {
	const membershipDevices = snapshot.memberships
		.filter((membership) => scopeIds.includes(membership.scopeId))
		.map((membership) => membership.deviceId);
	const includeLocal =
		scopeIds.length === 0 ||
		scopeIds.includes(LOCAL_DEFAULT_SCOPE_ID) ||
		snapshot.scopes.some(
			(scope) => scope.authorityType === "local" && scopeIds.includes(scope.scopeId),
		);
	const deviceIds = uniqueSorted([
		...membershipDevices,
		...(includeLocal ? [options.localDeviceId] : []),
	]);
	const devices = new Map(snapshot.devices.map((device) => [device.deviceId, device]));
	const identities = new Map(
		snapshot.identities.map((identity) => [identity.identityId, identity]),
	);
	return deviceIds.map((deviceId) => {
		const device = devices.get(deviceId);
		const assignedIdentityId =
			deviceId === options.localDeviceId ? options.localActorId : (device?.identityId ?? null);
		const assignedIdentity = assignedIdentityId ? identities.get(assignedIdentityId) : null;
		const mergedIdentity =
			assignedIdentity?.status === "merged" && assignedIdentity.mergedIntoIdentityId
				? identities.get(assignedIdentity.mergedIntoIdentityId)
				: null;
		const identityId =
			assignedIdentity?.status === "active" || assignedIdentity?.status === "pending"
				? assignedIdentity.identityId
				: mergedIdentity?.status === "active"
					? mergedIdentity.identityId
					: null;
		return {
			version: RECIPIENT_POLICY_CONTRACT_VERSION,
			deviceId,
			displayName:
				device?.displayName ||
				(deviceId === options.localDeviceId ? "This device" : "Unassigned device"),
			identityId,
			assignment: identityId ? "assigned" : "unassigned",
			access: "current_effective",
			provenance: deviceId === options.localDeviceId ? "local_runtime" : "active_scope_membership",
		};
	});
}

function identityCandidates(
	devices: LegacyRecipientPolicyEffectiveDeviceV1[],
	shareOperations: LegacyShareOperationSnapshot[],
	snapshot: LegacyRecipientPolicySnapshot,
	options: ListLegacyRecipientPolicyProjectionsOptions,
	personalSuggestion: boolean,
): LegacyRecipientPolicyIdentityCandidateV1[] {
	const identities = new Map(
		snapshot.identities.map((identity) => [identity.identityId, identity]),
	);
	const resolveIdentityId = (identityId: string): string | null => {
		const identity = identities.get(identityId);
		if (identity?.status === "active" || identity?.status === "pending") return identityId;
		if (identity?.status !== "merged" || !identity.mergedIntoIdentityId) return null;
		return identities.get(identity.mergedIntoIdentityId)?.status === "active"
			? identity.mergedIntoIdentityId
			: null;
	};
	const operationIdentityIds = new Set(
		shareOperations
			.map((operation) => resolveIdentityId(operation.identityId))
			.filter((identityId): identityId is string => identityId != null),
	);
	const identityIds = new Set(
		devices.flatMap((device) => (device.identityId ? [device.identityId] : [])),
	);
	for (const identityId of operationIdentityIds) identityIds.add(identityId);
	if (personalSuggestion && identities.has(options.localActorId))
		identityIds.add(options.localActorId);
	return [...identityIds]
		.flatMap((identityId): LegacyRecipientPolicyIdentityCandidateV1[] => {
			const identity = identities.get(identityId);
			if (!identity) return [];
			const isLocal = identityId === options.localActorId || identity.isLocal;
			const hasInviteEvidence = operationIdentityIds.has(identityId);
			const hasAssignedDevice = devices.some((device) => device.identityId === identityId);
			const hasActiveInvite = shareOperations.some(
				(operation) => operation.identityId === identityId && operation.state === "active",
			);
			const provenance = uniqueSorted([
				...(isLocal ? (["local_identity"] as const) : []),
				...(hasAssignedDevice ? (["peer_identity_assignment"] as const) : []),
				...(hasInviteEvidence ? (["exact_project_invite"] as const) : []),
				...(personalSuggestion && isLocal ? (["personal_scope"] as const) : []),
			]) as LegacyRecipientPolicyProvenanceV1[];
			return [
				{
					version: RECIPIENT_POLICY_CONTRACT_VERSION,
					identityId,
					displayName: identity.displayName,
					status: identityStatus(identity.status),
					mergedIntoIdentityId: identity.mergedIntoIdentityId,
					isLocal,
					suggestedKind: personalSuggestion && isLocal ? "personal" : null,
					confidence: hasActiveInvite || hasAssignedDevice ? "high" : "medium",
					provenance,
				} satisfies LegacyRecipientPolicyIdentityCandidateV1,
			];
		})
		.toSorted(
			(left, right) =>
				left.displayName.localeCompare(right.displayName) ||
				left.identityId.localeCompare(right.identityId),
		);
}

function teamCandidates(
	scopes: LegacyScopeSnapshot[],
	shareOperations: LegacyShareOperationSnapshot[],
	allScopes: LegacyScopeSnapshot[] = scopes,
): LegacyRecipientPolicyTeamCandidateV1[] {
	const byId = new Map<string, LegacyRecipientPolicyTeamCandidateV1>();
	for (const scope of scopes) {
		if (scope.authorityType !== "coordinator" || !scope.coordinatorId || !scope.groupId) continue;
		const teamCandidateId = legacyTeamCandidateId(scope.coordinatorId, scope.groupId);
		const teamLikeLabel = ["team", "team_default", "org", "client"].includes(scope.kind)
			? scope.label
			: "Legacy Team candidate";
		const current = byId.get(teamCandidateId);
		if (!current || current.displayName === "Legacy Team candidate") {
			byId.set(teamCandidateId, {
				version: RECIPIENT_POLICY_CONTRACT_VERSION,
				teamCandidateId,
				displayName: teamLikeLabel,
				confidence: "medium",
				provenance: ["coordinator_group_enrollment"],
			});
		}
	}
	for (const operation of shareOperations) {
		// Resolve the operation's group against every known coordinator scope:
		// an invite-only Project has no relevant replication scope, but its
		// candidate must still match the configured group's real coordinator.
		// Group IDs are coordinator-scoped, so an ambiguous global match (two
		// coordinators sharing a group ID) derives no candidate rather than
		// guessing; a fabricated coordinator ID never matches configured groups.
		// Only coordinator-authority scopes are coordinator evidence: a local
		// scope that happens to carry coordinator/group columns must neither
		// resolve the candidate nor suppress a legitimate global match.
		const relevantCoordinatorIds = new Set(
			scopes
				.filter(
					(scope) =>
						scope.authorityType === "coordinator" &&
						scope.groupId === operation.coordinatorGroupId &&
						scope.coordinatorId,
				)
				.map((scope) => scope.coordinatorId as string),
		);
		const globalCoordinatorIds = new Set(
			allScopes
				.filter(
					(scope) =>
						scope.authorityType === "coordinator" &&
						scope.groupId === operation.coordinatorGroupId &&
						scope.coordinatorId,
				)
				.map((scope) => scope.coordinatorId as string),
		);
		const coordinatorId =
			relevantCoordinatorIds.size === 1
				? [...relevantCoordinatorIds][0]
				: relevantCoordinatorIds.size === 0 && globalCoordinatorIds.size === 1
					? [...globalCoordinatorIds][0]
					: null;
		if (!coordinatorId) continue;
		const teamCandidateId = legacyTeamCandidateId(coordinatorId, operation.coordinatorGroupId);
		const current = byId.get(teamCandidateId);
		byId.set(teamCandidateId, {
			version: RECIPIENT_POLICY_CONTRACT_VERSION,
			teamCandidateId,
			displayName: current?.displayName ?? "Legacy Team candidate",
			confidence: "medium",
			provenance: uniqueSorted([
				...(current?.provenance ?? []),
				"coordinator_group_enrollment",
				"exact_project_invite",
			]) as LegacyRecipientPolicyProvenanceV1[],
		});
	}
	return [...byId.values()].toSorted(
		(left, right) =>
			left.displayName.localeCompare(right.displayName) ||
			left.teamCandidateId.localeCompare(right.teamCandidateId),
	);
}

export function projectLegacyRecipientPolicyProjections(
	snapshot: LegacyRecipientPolicySnapshot,
	options: ListLegacyRecipientPolicyProjectionsOptions,
): LegacyRecipientPolicyProjectionV1[] {
	const scopes = new Map(snapshot.scopes.map((scope) => [scope.scopeId, scope]));
	const projects = snapshot.projects.filter(
		(project) =>
			project.canonicalIdentity !== "" &&
			!isFilesystemRootProjectIdentity(project.canonicalIdentity),
	);
	const projectsByScope = scopeProjectIndex({ ...snapshot, projects });
	return projects
		.map((project): LegacyRecipientPolicyProjectionV1 => {
			const projectShareOperations = snapshot.shareOperations.filter(
				(operation) => operation.canonicalProjectIdentity === project.canonicalIdentity,
			);
			const selectedProjectMapping = selectedMapping(snapshot.mappings, project);
			const scopeIds = relevantScopeIds(project, snapshot.mappings);
			const relevantScopes = scopeIds.flatMap((scopeId) => {
				const scope = scopes.get(scopeId);
				return scope ? [scope] : [];
			});
			const exactMappings =
				selectedProjectMapping && isExactMapping(selectedProjectMapping, project)
					? [selectedProjectMapping]
					: [];
			const wildcardMapping = Boolean(
				selectedProjectMapping &&
					!isExactMapping(selectedProjectMapping, project) &&
					hasWildcard(selectedProjectMapping.projectPattern),
			);
			const inactiveScopeBoundary = scopeIds.some(
				(scopeId) => scopeId !== LOCAL_DEFAULT_SCOPE_ID && !scopes.has(scopeId),
			);
			const multiProjectScopes = relevantScopes.filter(
				(scope) =>
					scope.scopeId !== LOCAL_DEFAULT_SCOPE_ID &&
					(projectsByScope.get(scope.scopeId)?.size ?? 0) > 1,
			);
			const multiProjectScope = multiProjectScopes.length > 0;
			const multiProjectScopeKinds = uniqueSorted(multiProjectScopes.map((scope) => scope.kind));
			const managedScopes = relevantScopes.filter((scope) => scope.kind === "managed_project");
			const mappedScopeIds = uniqueSorted(exactMappings.map((mapping) => mapping.scopeId));
			const multipleScopeBoundaries =
				uniqueSorted(scopeIds.filter((scopeId) => scopeId !== LOCAL_DEFAULT_SCOPE_ID)).length > 1;
			const managedExact =
				project.identitySource !== "unmapped" &&
				exactMappings.length === 1 &&
				mappedScopeIds.length === 1 &&
				managedScopes.length === 1 &&
				managedScopes[0]?.scopeId === mappedScopeIds[0] &&
				(projectsByScope.get(mappedScopeIds[0] ?? "")?.size ?? 0) === 1 &&
				!wildcardMapping &&
				!multiProjectScope &&
				scopeIds.every((scopeId) => scopeId === mappedScopeIds[0]);
			const personalSuggestion =
				project.identitySource !== "unmapped" &&
				!multiProjectScope &&
				!wildcardMapping &&
				!multipleScopeBoundaries &&
				!inactiveScopeBoundary &&
				(scopeIds.length === 0 ||
					scopeIds.every((scopeId) => {
						if (scopeId === LOCAL_DEFAULT_SCOPE_ID) return true;
						return scopes.get(scopeId)?.kind === "personal";
					}));
			const clearTeamEvidence =
				!managedExact &&
				!multiProjectScope &&
				!wildcardMapping &&
				!multipleScopeBoundaries &&
				!inactiveScopeBoundary &&
				relevantScopes.some(
					(scope) =>
						scope.authorityType === "coordinator" &&
						Boolean(scope.groupId && scope.coordinatorId) &&
						["team", "team_default", "org", "client"].includes(scope.kind) &&
						(projectsByScope.get(scope.scopeId)?.size ?? 0) === 1,
				);
			const activeEffectiveScopeIds = uniqueSorted([
				...relevantScopes.map((scope) => scope.scopeId),
				...(scopeIds.includes(LOCAL_DEFAULT_SCOPE_ID) ? [LOCAL_DEFAULT_SCOPE_ID] : []),
			]);
			const devices = effectiveDevices(activeEffectiveScopeIds, snapshot, options);
			const unassigned = devices.filter((device) => device.assignment === "unassigned");
			const diagnostics = blockingConditions({
				ambiguousScopeMapping:
					!managedExact && (exactMappings.length > 1 || multipleScopeBoundaries),
				inactiveScopeBoundary,
				multiProjectScopeKinds,
				noncanonicalProjectIdentity: project.identitySource === "unmapped",
				wildcardMapping,
			});
			const conditions: LegacyRecipientPolicyConditionV1[] = [...diagnostics];
			if (personalSuggestion) {
				conditions.push(
					condition(
						"suggest_local_identity",
						"actionable",
						"Consider keeping this Project with the local Personal Identity.",
					),
				);
			}
			if (clearTeamEvidence) {
				conditions.push(
					condition(
						"suggest_team_candidate",
						"actionable",
						"Coordinator enrollment is a non-authoritative Team candidate; confirm recipients before creating policy.",
					),
				);
			}
			if (unassigned.length > 0) {
				conditions.push(
					condition(
						"unassigned_effective_device",
						"actionable",
						"A device with current effective access is not assigned to an Identity.",
					),
				);
			}
			const blockingDiagnostic = diagnostics[0] ?? null;
			const state: LegacyRecipientPolicyEnforcementStateV1 = managedExact
				? "managed_exact_project"
				: blockingDiagnostic
					? "ambiguous"
					: personalSuggestion
						? "local_only"
						: "legacy_shared";
			const safeErrorCode = state === "ambiguous" ? (blockingDiagnostic?.code ?? null) : null;
			return {
				version: RECIPIENT_POLICY_CONTRACT_VERSION,
				project: {
					version: RECIPIENT_POLICY_CONTRACT_VERSION,
					canonicalIdentity: project.canonicalIdentity,
					displayName: project.displayName,
				},
				intent: [],
				identityCandidates:
					state === "ambiguous"
						? []
						: identityCandidates(
								devices,
								projectShareOperations,
								snapshot,
								options,
								personalSuggestion,
							),
				// The review/migration surface derives candidates from relevant
				// scopes only. Invite-only associations (resolved via the global
				// scope list) surface exclusively through guided-setup evidence so
				// the legacy migration path can never materialize a pre-identity
				// Team for them without the guided review.
				teamCandidates:
					state === "ambiguous" ? [] : teamCandidates(relevantScopes, projectShareOperations),
				effectiveDevices: devices,
				enforcement: {
					version: RECIPIENT_POLICY_CONTRACT_VERSION,
					authority: "legacy_scope",
					parity: "unknown",
					cutoverState: "legacy",
					state,
					currentDeviceIds: devices.map((device) => device.deviceId),
					safeErrorCode,
				},
				// Enforcement is hashed into source fingerprints; keep the order
				// locale-independent.
				conditions: conditions.toSorted((left, right) => compareCodepoints(left.code, right.code)),
			};
		})
		.toSorted(
			(left, right) =>
				left.project.displayName.localeCompare(right.project.displayName) ||
				left.project.canonicalIdentity.localeCompare(right.project.canonicalIdentity),
		);
}

interface LegacyProjectRow {
	cwd: string | null;
	project: string | null;
	git_remote: string | null;
	git_branch: string | null;
	repository_identity: string | null;
	memory_id: number | null;
	workspace_id: string | null;
	scope_id: string | null;
}

function canonicalLegacyMappingIdentity(
	workspaceIdentity: string,
	repositoryIdentities: ReadonlyMap<string, string>,
): string {
	const normalized = normalizedIdentity(workspaceIdentity);
	return repositoryIdentities.get(normalized) ?? normalized;
}

function appendLegacyMappingProject(
	projects: Map<string, LegacyProjectSnapshot>,
	mapping: LegacyMappingSnapshot,
	repositoryIdentities: ReadonlyMap<string, string>,
): void {
	if (!mapping.workspaceIdentity) return;
	const canonicalIdentity = canonicalLegacyMappingIdentity(
		mapping.workspaceIdentity,
		repositoryIdentities,
	);
	if (projects.has(canonicalIdentity)) return;
	projects.set(canonicalIdentity, {
		canonicalIdentity,
		displayName: clean(mapping.projectPattern) ?? canonicalIdentity,
		identitySource: canonicalIdentity.startsWith("unmapped:") ? "unmapped" : "workspace_id",
		scopeIds: [],
	});
}

function canonicalShareProject(
	repositoryIdentities: ReadonlyMap<string, string>,
	identity: string,
): string {
	return canonicalRepositoryProjectIdentity(repositoryIdentities, identity);
}

function legacyProjectContext(
	db: Database,
	readContext: CheckedReadContext | undefined,
): {
	projectRows: LegacyProjectRow[];
	mappings: ReturnType<typeof loadProjectScopeMappings>;
	repositoryIdentities: ReadonlyMap<string, string>;
	repositoryIdentityForRow: (row: LegacyProjectRow) => string | null;
} {
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db, {
		repositoryIdentitySnapshot: readShownRepositoryIdentitySnapshot(db, readContext),
	});
	return {
		projectRows: loadLegacyProjectRows(db, readContext),
		mappings: loadProjectScopeMappings(db),
		repositoryIdentities,
		repositoryIdentityForRow: (row) =>
			repositoryIdentityForWorkspace(repositoryIdentities, {
				cwd: row.cwd,
				gitRemote: row.git_remote,
				repositoryIdentity: row.repository_identity,
			}),
	};
}

// Recorded repository identities are looked up per session, not selected per
// memory row: the session metadata is large and few sessions record one.
function loadLegacyProjectRows(
	db: Database,
	readContext: CheckedReadContext | undefined,
): LegacyProjectRow[] {
	const shown = shownSessionSql(readContext);
	const sessionRows = db
		.prepare(
			`SELECT s.id AS session_id, s.cwd, s.project, s.git_remote, s.git_branch,
				mi.id AS memory_id, mi.workspace_id, mi.scope_id
			 FROM sessions s
			 LEFT JOIN memory_items mi ON mi.session_id = s.id
				AND mi.active = 1 AND mi.deleted_at IS NULL
			 WHERE (COALESCE(TRIM(s.git_remote), TRIM(s.cwd), TRIM(s.project), TRIM(mi.workspace_id), '') <> '')
			   AND (s.cwd IS NULL OR substr(s.cwd, 1, length(?)) <> ?)
			   AND COALESCE(s.tool_version, '') <> 'sync_replication'
			   AND ${shown.sql}
			 ORDER BY s.id, mi.id`,
		)
		.all(SYNC_BOOTSTRAP_CWD_PREFIX, SYNC_BOOTSTRAP_CWD_PREFIX, ...shown.params) as Array<
		Omit<LegacyProjectRow, "repository_identity"> & { session_id: number }
	>;
	const sessionIdentities = recordedRepositoryIdentitiesBySession(db);
	return sessionRows.map((row) => ({
		...row,
		repository_identity: sessionIdentities.get(row.session_id) ?? null,
	}));
}

function loadSnapshot(
	db: Database,
	options: ListLegacyRecipientPolicyProjectionsOptions,
): LegacyRecipientPolicySnapshot {
	const context = legacyProjectContext(db, options.readContext);
	const { projectRows, mappings, repositoryIdentities, repositoryIdentityForRow } = context;
	// Guided setup materializes an explicit Project resolution as a mapping
	// whose pattern is the original `unmapped:` identity and whose workspace
	// identity is the reviewed target. Session rows still canonicalize to the
	// original identity, so without collapsing the resolution here the source
	// and target would both surface as candidate Projects and every completed
	// setup would look permanently drifted. The collapse honors the SAME
	// priority/specificity selection as scope routing: the resolution applies
	// only when the authoritative mapping for the source identity is the
	// resolution row itself — a higher-priority wildcard or scope-routing
	// mapping selecting another boundary must not be bypassed by a
	// lower-priority resolution.
	const explicitResolutionFor = (identityValue: string): string | undefined => {
		// Mirrors `selectedMapping` precedence exactly: an exact workspace
		// mapping routing the source identity ITSELF takes unconditional
		// precedence over every pattern-based row, so its presence means the
		// source is authoritatively its own boundary and no collapse applies.
		const exactForSource = mappings.some(
			(mapping) =>
				mapping.workspaceIdentity != null &&
				normalizedIdentity(mapping.workspaceIdentity) === identityValue,
		);
		if (exactForSource) return undefined;
		const authoritative = bestMapping(
			mappings.filter(
				(mapping) =>
					normalizedIdentity(mapping.projectPattern) === identityValue ||
					wildcardMatches(identityValue, mapping.projectPattern),
			),
			(mapping) => mapping.projectPattern.replace(/[*?]/gu, "").length,
		);
		if (!authoritative?.workspaceIdentity) return undefined;
		const resolved = normalizedIdentity(authoritative.workspaceIdentity);
		if (resolved === identityValue || resolved.startsWith("unmapped:")) return undefined;
		return resolved;
	};
	const projects = new Map<string, LegacyProjectSnapshot>();
	for (const row of projectRows) {
		const identity = canonicalWorkspaceIdentity({
			cwd: row.cwd,
			project: row.project,
			gitRemote: row.git_remote,
			gitBranch: row.git_branch,
			repositoryIdentity: repositoryIdentityForRow(row),
			workspaceId: row.workspace_id,
		});
		const resolvedIdentity =
			identity.source === "unmapped" ? explicitResolutionFor(identity.value) : undefined;
		const canonicalIdentity = resolvedIdentity ?? identity.value;
		const existing = projects.get(canonicalIdentity);
		const scopeId = row.memory_id == null ? null : (clean(row.scope_id) ?? LOCAL_DEFAULT_SCOPE_ID);
		if (existing) {
			if (scopeId) existing.scopeIds = uniqueSorted([...existing.scopeIds, scopeId]);
			continue;
		}
		projects.set(canonicalIdentity, {
			canonicalIdentity,
			displayName: clean(identity.displayProject) ?? canonicalIdentity,
			identitySource: resolvedIdentity ? "workspace_id" : identity.source,
			scopeIds: scopeId ? [scopeId] : [],
		});
	}
	for (const mapping of mappings) {
		appendLegacyMappingProject(projects, mapping, repositoryIdentities);
	}
	const scopes = db
		.prepare(
			`SELECT scope_id, label, kind, authority_type, coordinator_id, group_id
			 FROM replication_scopes
			 WHERE status = 'active'
			 ORDER BY scope_id`,
		)
		.all()
		.map((row) => {
			const record = row as Record<string, unknown>;
			return {
				scopeId: String(record.scope_id ?? ""),
				label: String(record.label ?? ""),
				kind: String(record.kind ?? ""),
				authorityType: String(record.authority_type ?? ""),
				coordinatorId: clean(record.coordinator_id),
				groupId: clean(record.group_id),
			};
		});
	const memberships = db
		.prepare(
			`SELECT sm.scope_id, sm.device_id
			 FROM scope_memberships sm
			 JOIN replication_scopes rs ON rs.scope_id = sm.scope_id
			 WHERE sm.status = 'active'
			   AND rs.status = 'active'
			   AND sm.membership_epoch >= rs.membership_epoch
			 ORDER BY sm.scope_id, sm.device_id`,
		)
		.all()
		.map((row) => {
			const record = row as Record<string, unknown>;
			return { scopeId: String(record.scope_id ?? ""), deviceId: String(record.device_id ?? "") };
		});
	const identities = db
		.prepare(
			`SELECT actor_id, display_name, is_local, status, merged_into_actor_id
			 FROM actors
			 WHERE status <> 'deactivated'
			 ORDER BY display_name, actor_id`,
		)
		.all()
		.map((row) => {
			const record = row as Record<string, unknown>;
			return {
				identityId: String(record.actor_id ?? ""),
				displayName: String(record.display_name ?? ""),
				isLocal: Number(record.is_local ?? 0) === 1,
				status: String(record.status ?? "active"),
				mergedIntoIdentityId: clean(record.merged_into_actor_id),
			};
		});
	const peerDevices = db
		.prepare(
			`SELECT peer_device_id, name, actor_id
			 FROM sync_peers
			 ORDER BY peer_device_id`,
		)
		.all()
		.map((row) => {
			const record = row as Record<string, unknown>;
			return {
				deviceId: String(record.peer_device_id ?? ""),
				displayName: clean(record.name) ?? "Unnamed device",
				identityId: clean(record.actor_id),
			};
		});
	const shareOperationRows = db
		.prepare(
			`SELECT o.operation_id, o.reviewed_project_set_digest,
				p.canonical_project_identity, p.display_name, p.identity_source,
				p.existing_memory_count,
				o.recipient_actor_id AS identity_id,
				o.coordinator_group_id, o.state
			 FROM share_operations o
			 JOIN share_operation_projects p ON p.operation_id = o.operation_id
			 WHERE o.inviter_actor_id = ?
			   AND o.state IN ('accepted', 'provisioning', 'initial_sync', 'active', 'needs_attention')
			   AND o.recipient_actor_id IS NOT NULL
			   AND TRIM(o.recipient_actor_id) <> ''
			   AND o.recipient_device_id IS NOT NULL
			   AND TRIM(o.recipient_device_id) <> ''
			   AND o.acceptance_consumed_at IS NOT NULL
			   AND TRIM(o.acceptance_consumed_at) <> ''
			 ORDER BY o.created_at, o.operation_id, p.ordinal`,
		)
		.all(options.localActorId)
		.map((row) => {
			const record = row as Record<string, unknown>;
			return {
				operationId: String(record.operation_id ?? ""),
				reviewedProjectSetDigest: String(record.reviewed_project_set_digest ?? ""),
				canonicalProjectIdentity: normalizedIdentity(
					String(record.canonical_project_identity ?? ""),
				),
				displayName: String(record.display_name ?? ""),
				identitySource: String(record.identity_source ?? ""),
				existingMemoryCount: Number(record.existing_memory_count ?? 0),
				identityId: String(record.identity_id ?? ""),
				coordinatorGroupId: String(record.coordinator_group_id ?? ""),
				state: String(record.state ?? ""),
			};
		});
	const rowsByOperation = new Map<string, typeof shareOperationRows>();
	for (const row of shareOperationRows) {
		const rows = rowsByOperation.get(row.operationId) ?? [];
		rows.push(row);
		rowsByOperation.set(row.operationId, rows);
	}
	const shareOperations = [...rowsByOperation.values()].flatMap(
		(rows): LegacyShareOperationSnapshot[] => {
			const reviewedProjectSetDigest = rows[0]?.reviewedProjectSetDigest;
			const projects = rows.map((row) => ({
				canonicalIdentity: row.canonicalProjectIdentity,
				displayName: row.displayName,
				identitySource: row.identitySource,
				existingMemoryCount: row.existingMemoryCount,
			}));
			if (
				!reviewedProjectSetDigest ||
				shareProjectSetDigest(projects) !== reviewedProjectSetDigest
			) {
				return [];
			}
			return rows
				.map((row) => ({
					// Share operations recorded the identity before any explicit
					// resolution existed; collapse it through the same
					// authoritative mapping selection as session-derived rows so
					// the source and its reviewed target never surface as two
					// Projects for one candidate. The digest check above runs on
					// the ORIGINAL identities because that is what was reviewed
					// at share time.
					canonicalProjectIdentity: row.canonicalProjectIdentity.startsWith("unmapped:")
						? (explicitResolutionFor(row.canonicalProjectIdentity) ?? row.canonicalProjectIdentity)
						: canonicalShareProject(repositoryIdentities, row.canonicalProjectIdentity),
					displayName: row.displayName,
					identityId: row.identityId,
					coordinatorGroupId: row.coordinatorGroupId,
					state: row.state,
				}))
				.filter(
					(operation) =>
						operation.canonicalProjectIdentity &&
						operation.identityId &&
						operation.coordinatorGroupId,
				);
		},
	);
	for (const operation of shareOperations) {
		if (projects.has(operation.canonicalProjectIdentity)) continue;
		projects.set(operation.canonicalProjectIdentity, {
			canonicalIdentity: operation.canonicalProjectIdentity,
			displayName: clean(operation.displayName) ?? operation.canonicalProjectIdentity,
			identitySource: operation.canonicalProjectIdentity.startsWith("unmapped:")
				? "unmapped"
				: "workspace_id",
			scopeIds: [],
		});
	}
	return {
		projects: [...projects.values()],
		mappings,
		scopes,
		memberships,
		identities,
		devices: [
			...peerDevices,
			{
				deviceId: options.localDeviceId,
				displayName: "This device",
				identityId: options.localActorId,
			},
		],
		shareOperations,
	};
}

export function resolveLegacyRecipientPolicyLocalIdentity(
	db: Database,
	options: LocalIdentityOptions,
): LocalIdentityOptions {
	const storedDeviceId = clean(
		db
			.prepare("SELECT device_id FROM sync_device ORDER BY created_at, device_id LIMIT 1")
			.pluck()
			.get(),
	);
	const localDeviceId = storedDeviceId ?? options.localDeviceId;
	const storedActorId = preferredActiveUnmergedLocalActorId(
		db,
		options.localActorId,
		`local:${localDeviceId}`,
	);
	return {
		localActorId: storedActorId ?? options.localActorId,
		localDeviceId,
	};
}

export function listLegacyRecipientPolicyProjections(
	db: Database,
	options: ListLegacyRecipientPolicyProjectionsOptions,
): LegacyRecipientPolicyProjectionV1[] {
	const localActorId = options.localActorId.trim();
	const localDeviceId = options.localDeviceId.trim();
	if (!localActorId || !localDeviceId) throw new Error("legacy_projection_local_identity_required");
	const normalizedOptions = resolveLegacyRecipientPolicyLocalIdentity(db, {
		localActorId,
		localDeviceId,
	});
	return projectLegacyRecipientPolicyProjections(
		loadSnapshot(db, { ...normalizedOptions, readContext: options.readContext }),
		normalizedOptions,
	);
}

/**
 * Returns coordinator-backed Project associations for setup inventory without
 * promoting ambiguous legacy evidence into public recipient candidates.
 */
export function listLegacyTeamProjectEvidence(
	db: Database,
	options: ListLegacyRecipientPolicyProjectionsOptions,
): LegacyTeamProjectEvidence[] {
	const localActorId = options.localActorId.trim();
	const localDeviceId = options.localDeviceId.trim();
	if (!localActorId || !localDeviceId) throw new Error("legacy_projection_local_identity_required");
	const normalizedOptions = resolveLegacyRecipientPolicyLocalIdentity(db, {
		localActorId,
		localDeviceId,
	});
	const snapshot = loadSnapshot(db, normalizedOptions);
	const projections = projectLegacyRecipientPolicyProjections(snapshot, normalizedOptions);
	const projects = new Map(
		snapshot.projects.map((project) => [project.canonicalIdentity, project]),
	);
	const scopes = new Map(snapshot.scopes.map((scope) => [scope.scopeId, scope]));

	return projections.map((projection) => {
		const project = projects.get(projection.project.canonicalIdentity);
		if (!project) throw new Error("legacy_projection_project_evidence_missing");
		const scopeIds = relevantScopeIds(project, snapshot.mappings);
		const relevantScopes = scopeIds.flatMap((scopeId) => {
			const scope = scopes.get(scopeId);
			return scope ? [scope] : [];
		});
		const projectShareOperations = snapshot.shareOperations.filter(
			(operation) => operation.canonicalProjectIdentity === project.canonicalIdentity,
		);
		const candidates = teamCandidates(relevantScopes, projectShareOperations, snapshot.scopes);
		const teamCandidateScopes = candidates.map((candidate) => {
			const matchingScopeIds = uniqueSorted(
				relevantScopes
					.filter(
						(scope) =>
							scope.authorityType === "coordinator" &&
							scope.coordinatorId != null &&
							scope.groupId != null &&
							legacyTeamCandidateId(scope.coordinatorId, scope.groupId) ===
								candidate.teamCandidateId,
					)
					.map((scope) => scope.scopeId),
			);
			return {
				teamCandidateId: candidate.teamCandidateId,
				// A Project can authorize one reviewed boundary only. Missing evidence
				// remains absent so draft creation can apply its sole-group-scope
				// fallback; contradictory evidence stays explicit and fails closed.
				targetScopeId:
					matchingScopeIds.length === 1
						? (matchingScopeIds[0] ?? null)
						: matchingScopeIds.length > 1
							? null
							: undefined,
			};
		});
		return {
			project: projection.project,
			teamCandidateIds: candidates.map((candidate) => candidate.teamCandidateId),
			teamCandidateScopes,
			// Hash only stable identifiers and enforcement facts. Display labels
			// and row timestamps refresh independently and are not security
			// evidence, so they must not invalidate open setup drafts.
			sourceFingerprint: recipientPolicyDigest("legacy-team-project-source-v2", {
				project: {
					canonicalIdentity: project.canonicalIdentity,
					identitySource: project.identitySource,
					scopeIds,
				},
				mapping: stableMappingEvidence(selectedMapping(snapshot.mappings, project)),
				scopes: relevantScopes.map((scope) => ({
					scopeId: scope.scopeId,
					kind: scope.kind,
					authorityType: scope.authorityType,
					coordinatorId: scope.coordinatorId,
					groupId: scope.groupId,
				})),
				shareOperations: projectShareOperations.map((operation) => ({
					canonicalProjectIdentity: operation.canonicalProjectIdentity,
					identityId: operation.identityId,
					coordinatorGroupId: operation.coordinatorGroupId,
					state: operation.state,
				})),
				teamCandidateScopes: teamCandidateScopes.map((scope) => ({
					...scope,
					targetScopeId: scope.targetScopeId ?? null,
				})),
				enforcement: projection.enforcement,
			}),
			deterministicProjectIdentity:
				project.identitySource === "unmapped" ? null : project.canonicalIdentity,
		};
	});
}
