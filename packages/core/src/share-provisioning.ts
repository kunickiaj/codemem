import { createHash } from "node:crypto";
import type { CoordinatorScope, CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import { type Database, fromJson } from "./db.js";
import { claimLocalOrigin, hasUnattributedOrigin, isImportedMemory } from "./local-origin-claim.js";
import type { RecordProjectSpacesInput } from "./managed-project-record.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { projectNameFromRemote } from "./project.js";
import { EXACT_PROJECT_SHARES_PAUSED, ProjectSharesPausedError } from "./project-share-policy.js";
import { approvedRemoteForm, memoryFilingCheck } from "./project-space-filing.js";
import { assertLegacyShareGrantAllowed } from "./recipient-policy-reconciler.js";
import { serializeRecipientPolicyPublicationMutation } from "./recipient-policy-team-metadata.js";
import {
	canonicalRepositoryProjectIdentity,
	hasConflictingRepositoryMappings,
	hasRecordedRepositoryWorkspace,
	mappedScopeIdsForRepository,
	normalizeRepositoryWorkspaceIdentity,
	repositoryIdentitiesByWorkspace,
	repositoryIdentityForWorkspace,
	withRepositoryMappingAliasesFromIdentities,
} from "./repository-mapping-aliases.js";
import { belongsInLegacyReview, type LegacyReviewRow } from "./scope-backfill.js";
import {
	canonicalWorkspaceIdentity,
	resolveProjectScope,
	type ScopeMapping,
} from "./scope-resolution.js";
import {
	DEFAULT_SYNC_SCOPE_ID,
	effectiveSyncProjectFilters,
	recordReplicationOp,
	recordScopeReassignment,
	syncProjectAllowed,
	syncProjectAllowedByFilters,
} from "./sync-replication.js";

export interface ManagedProjectPlan {
	canonicalIdentity: string;
	operationIdentity?: string;
	displayName: string;
	boundaryId: string;
	memoryIds: number[];
	localOnlyMemoryIds: number[];
	reassignedMemoryIds: number[];
	memberDeviceIds: string[];
	reassignmentSourceDeviceIds: string[];
	/** The Project names its memories carry. Each gets a coordinator record for the boundary. */
	projectNames: string[];
}

function provisioningStepIdentity(project: ManagedProjectPlan): string {
	return project.operationIdentity ?? project.canonicalIdentity;
}

function assertLegacyShareGrantForProject(
	db: Database,
	project: ManagedProjectPlan,
	deviceId: string,
): void {
	for (const canonicalProjectIdentity of [project.canonicalIdentity, project.operationIdentity]) {
		if (!canonicalProjectIdentity) continue;
		assertLegacyShareGrantAllowed(db, { canonicalProjectIdentity, deviceId });
	}
}

export interface ShareProvisioningPlan {
	operationId: string;
	groupId: string;
	recipientDeviceId: string;
	projects: ManagedProjectPlan[];
	requiredCapabilityDeviceIds: string[];
}

export type ReassignScopeCapability = "supported" | "unsupported" | "undetermined";

export interface ShareProvisioningDependencies {
	beforeStep?(stepKey: string): Promise<void> | void;
	createOrGetBoundary(project: ManagedProjectPlan, groupId: string): Promise<CoordinatorScope>;
	grantMembership(input: {
		effectId: string;
		groupId: string;
		scopeId: string;
		deviceId: string;
		role: "admin" | "member";
	}): Promise<CoordinatorScopeMembership>;
	supportsReassignScope(deviceId: string): Promise<ReassignScopeCapability>;
	refreshAuthorization(groupId: string): Promise<void>;
	/** Records each Project name in the boundary Space with the coordinator (ADR 0009). */
	recordProjectSpaces(input: RecordProjectSpacesInput): Promise<void>;
	runInitialSync(recipientDeviceId: string): Promise<{
		ok: boolean;
		failureCategory?: string;
		perScopeResults?: Array<{ scope_id: string; ok: boolean; error?: string }>;
	}>;
}

interface OperationRow {
	operation_id: string;
	state: string;
	inviter_device_ids_json: string;
	coordinator_group_id: string;
	recipient_device_id: string | null;
}

interface ProjectRow {
	canonical_project_identity: string;
	display_name: string;
}

interface MemoryCandidateRow extends LegacyReviewRow {
	id: number;
	import_key: string | null;
	project: string | null;
	/** The memory's and its session's own names, which a send checks separately. */
	memory_project: string | null;
	session_project: string | null;
	cwd: string | null;
	git_remote: string | null;
	git_branch: string | null;
	origin_device_id: string | null;
	session_user: string | null;
	session_tool_version: string | null;
	session_metadata_json: string | null;
	session_import_key: string | null;
	metadata_json: string | null;
}

function clean(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseStringList(value: string): string[] {
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed)
			? [...new Set(parsed.map(clean).filter((item): item is string => item != null))].toSorted()
			: [];
	} catch {
		return [];
	}
}

/**
 * The filters that sending to this device uses, or null when it isn't paired or a list of its own
 * can't be read, because then nothing shows what it is meant to receive.
 */
function peerFilters(
	db: Database,
	deviceId: string,
): { include: string[]; exclude: string[] } | null {
	const row = db
		.prepare(
			"SELECT projects_include_json, projects_exclude_json FROM sync_peers WHERE peer_device_id = ?",
		)
		.get(deviceId) as Record<string, string | null> | undefined;
	if (!row || !Object.values(row).every(isReadableList)) return null;
	return effectiveSyncProjectFilters(db, deviceId);
}

/** Sync trims the names it reads, so a padded one could allow what the stored list doesn't name. */
const isCleanName = (item: unknown) =>
	typeof item === "string" && item !== "" && item === item.trim();

function isReadableList(raw: string | null): boolean {
	if (raw === null) return true;
	try {
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed) && parsed.every(isCleanName);
	} catch {
		return false;
	}
}

function memoryCandidates(db: Database): MemoryCandidateRow[] {
	return db
		.prepare(`SELECT mi.id, mi.import_key, mi.visibility, mi.scope_id, mi.origin_device_id,
			COALESCE(mi.project, s.project) AS project, mi.project AS memory_project,
			s.project AS session_project, s.cwd, s.git_remote, s.git_branch,
			mi.workspace_id, mi.workspace_kind, s.user AS session_user, s.tool_version AS session_tool_version,
			s.metadata_json AS session_metadata_json, s.import_key AS session_import_key,
			mi.metadata_json
		 FROM memory_items mi
		 JOIN sessions s ON s.id = mi.session_id
		 WHERE mi.active = 1`)
		.all() as MemoryCandidateRow[];
}

function neverReplicationEligible(db: Database, row: MemoryCandidateRow): boolean {
	if (row.import_key) return false;
	return !db
		.prepare(
			"SELECT 1 FROM replication_ops WHERE entity_type = 'memory_item' AND entity_id = ? LIMIT 1",
		)
		.get(String(row.id));
}

function shareableForManagedProject(row: MemoryCandidateRow): boolean {
	const visibility = clean(row.visibility)?.toLowerCase() ?? "";
	return !visibility.startsWith("private") && !visibility.startsWith("personal");
}

/**
 * A memory `memory import` brought in without naming a device as its author.
 * Another device's pre-sync export looks exactly like this device's own
 * pre-sync memories, so these are never shared as this device's: sharing would
 * either record this device as their author or send an origin recipients can't
 * check. They stay where they are on this device.
 */
function isUnattributedImport(row: MemoryCandidateRow): boolean {
	return (
		hasUnattributedOrigin(row.origin_device_id) &&
		isImportedMemory({
			metadataJson: row.metadata_json,
			sessionImportKey: row.session_import_key,
			sessionMetadataJson: row.session_metadata_json,
		})
	);
}

/** A copy that sync stored here. Its session is the one replication creates for received rows. */
function isReceivedCopy(row: MemoryCandidateRow): boolean {
	return (
		clean(row.session_user) === "sync" || clean(row.session_tool_version) === "sync_replication"
	);
}

/**
 * Whether this device wrote the memory, so a share may move it as the owner's. A copy received
 * from a peer never counts, even when it kept a blank origin. Neither does a memory shared before
 * Spaces, which belongs in the legacy review: no record ties it to the device that wrote it. A copy
 * with creation evidence counts. A memory from before copies recorded that evidence counts when its
 * session started here and its origin is this device or names none.
 */
function isInitiatingDeviceMemory(
	db: Database,
	row: MemoryCandidateRow,
	initiatingDeviceId: string,
): boolean {
	if (isUnattributedImport(row) || isReceivedCopy(row) || belongsInLegacyReview(row)) return false;
	if (memoryWrittenHere(db, row.id, initiatingDeviceId)) return true;
	const originDeviceId = clean(row.origin_device_id);
	return originDeviceId === initiatingDeviceId || hasUnattributedOrigin(originDeviceId);
}

function memoryCandidateIdentity(
	row: MemoryCandidateRow,
	repositoryIdentities: ReadonlyMap<string, string>,
): string {
	return canonicalWorkspaceIdentity({
		gitRemote: row.git_remote,
		gitBranch: row.git_branch,
		repositoryIdentity: repositoryIdentityForWorkspace(repositoryIdentities, {
			cwd: row.cwd,
			gitRemote: row.git_remote,
			metadataJson: row.session_metadata_json,
		}),
		cwd: row.cwd,
		project: row.project,
		workspaceId: row.workspace_id,
	}).value;
}

function projectShareCandidates(db: Database, canonicalIdentity: string): MemoryCandidateRow[] {
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db);
	return memoryCandidates(db).filter(
		(row) =>
			shareableForManagedProject(row) &&
			memoryCandidateIdentity(row, repositoryIdentities) === canonicalIdentity,
	);
}

/**
 * Whether the Project's record lets this memory go out once a share moves it (ADR 0009
 * Decision 5). The record approves only the Project's own remote, so a memory whose name came
 * from a folder, or an older one whose session recorded no such remote, would never be sent. A
 * share leaves those memories where they are.
 */
function filesUnderProjectRecord(row: MemoryCandidateRow, canonicalIdentity: string): boolean {
	const approvedRemote = approvedRemoteForm(canonicalIdentity);
	const check = memoryFilingCheck(
		{ approvedRemotes: approvedRemote ? [approvedRemote] : [] },
		{
			project: clean(row.session_project) ?? clean(row.memory_project),
			gitRemote: row.git_remote,
			metadataJson: row.session_metadata_json,
			memoryMetadataJson: row.metadata_json,
		},
	);
	return check === "passes";
}

export function countShareableProjectMemories(
	db: Database,
	input: { canonicalIdentity: string; initiatingDeviceId: string },
): number {
	return projectShareCandidates(db, input.canonicalIdentity).filter(
		(row) =>
			isInitiatingDeviceMemory(db, row, input.initiatingDeviceId) &&
			filesUnderProjectRecord(row, input.canonicalIdentity),
	).length;
}

/** Project memories a share leaves on this device because import didn't record who wrote them. */
export function countUnattributedImportedProjectMemories(
	db: Database,
	input: { canonicalIdentity: string },
): number {
	return projectShareCandidates(db, input.canonicalIdentity).filter(isUnattributedImport).length;
}

function effectiveInviterDevices(
	db: Database,
	input: {
		initiatingDeviceId: string;
		inviterDeviceIds: string[];
		sourceScopeIds: string[];
		projectNames: string[];
	},
): string[] {
	const allowed = new Set([input.initiatingDeviceId]);
	for (const deviceId of input.inviterDeviceIds) {
		if (deviceId === input.initiatingDeviceId) continue;
		const filters = peerFilters(db, deviceId);
		if (!filters || input.projectNames.length === 0) {
			throw new Error("inviter_project_access_ambiguous");
		}
		const membershipsAreExact = input.sourceScopeIds.every((scopeId) =>
			db
				.prepare(`SELECT 1 FROM scope_memberships
				 WHERE scope_id = ? AND device_id = ? AND status = 'active' LIMIT 1`)
				.get(scopeId, deviceId),
		);
		const filtersAllowEveryName = input.projectNames.every((project) =>
			syncProjectAllowedByFilters(project, filters),
		);
		if (!membershipsAreExact || !filtersAllowEveryName) {
			throw new Error("inviter_project_access_ambiguous");
		}
		allowed.add(deviceId);
	}
	return [...allowed].toSorted();
}

function persistedProjectMembers(
	db: Database,
	operationId: string,
	canonicalIdentity: string,
): string[] {
	const prefix = `provisioning_member:${canonicalIdentity}:`;
	return (
		db
			.prepare(`SELECT step_key FROM share_operation_steps
			 WHERE operation_id = ? AND status = 'completed' AND step_key LIKE 'provisioning_member:%'`)
			.all(operationId) as Array<{ step_key: string }>
	)
		.map((row) => row.step_key)
		.filter((stepKey) => stepKey.startsWith(prefix))
		.map((stepKey) => clean(stepKey.slice(prefix.length)))
		.filter((deviceId): deviceId is string => deviceId != null)
		.toSorted();
}

function activeScopeMemberDeviceIds(db: Database, scopeIds: string[]): string[] {
	const members = new Set<string>();
	for (const scopeId of scopeIds) {
		for (const row of db
			.prepare(`SELECT device_id FROM scope_memberships
				WHERE scope_id = ? AND status = 'active'`)
			.all(scopeId) as Array<{ device_id: string }>) {
			const deviceId = clean(row.device_id);
			if (deviceId) members.add(deviceId);
		}
	}
	return [...members].toSorted();
}

function projectAllowedPeerDeviceIds(db: Database, projectValues: Array<string | null>): string[] {
	if (projectValues.length === 0) return [];
	return (
		db.prepare("SELECT peer_device_id FROM sync_peers").all() as Array<{
			peer_device_id: string;
		}>
	)
		.map((row) => clean(row.peer_device_id))
		.filter(
			(deviceId): deviceId is string =>
				deviceId != null &&
				projectValues.some((project) => syncProjectAllowed(db, project, deviceId)),
		)
		.toSorted();
}

interface ProvisioningMappingEvidence {
	repositoryIdentities: ReadonlyMap<string, string>;
	mappings: ScopeMapping[];
	effectiveMappings: ScopeMapping[];
}

function loadProvisioningMappingEvidence(db: Database): ProvisioningMappingEvidence {
	const mappings = db
		.prepare(`SELECT id, workspace_identity, project_pattern, scope_id, priority, source, updated_at
			FROM project_scope_mappings ORDER BY priority DESC, id ASC`)
		.all() as ScopeMapping[];
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db, {
		knownRepositoryIdentities: mappings.flatMap((mapping) => [
			mapping.workspace_identity,
			mapping.project_pattern,
		]),
	});
	return {
		repositoryIdentities,
		mappings,
		effectiveMappings: withRepositoryMappingAliasesFromIdentities(mappings, repositoryIdentities, {
			discoverFilesystem: true,
		}),
	};
}

function assertValidProvisioningProjects(
	projects: ProjectRow[],
	evidence: ProvisioningMappingEvidence,
): void {
	const { repositoryIdentities, mappings } = evidence;
	if (projects.length === 0) throw new Error("operation_intent_invalid");
	if (
		projects.some((project) => {
			const identity = normalizeRepositoryWorkspaceIdentity(project.canonical_project_identity);
			return (
				hasRecordedRepositoryWorkspace(repositoryIdentities, project.canonical_project_identity) &&
				Boolean(identity && !repositoryIdentities.has(identity))
			);
		})
	) {
		throw new Error("operation_intent_invalid");
	}
	const canonicalIdentities = projects.map((project) =>
		canonicalRepositoryProjectIdentity(repositoryIdentities, project.canonical_project_identity),
	);
	if (new Set(canonicalIdentities).size !== canonicalIdentities.length) {
		throw new Error("operation_intent_invalid");
	}
	if (
		canonicalIdentities.some((identity) =>
			hasConflictingRepositoryMappings(mappings, repositoryIdentities, identity),
		)
	) {
		throw new Error("conflicting_repository_mappings");
	}
}

function loadProvisioningContext(
	db: Database,
	input: { operationId: string; initiatingDeviceId: string },
): {
	operation: OperationRow;
	recipientDeviceId: string;
	initiatingDeviceId: string;
	inviterDeviceIds: string[];
} {
	const operation = db
		.prepare(`SELECT operation_id, state, inviter_device_ids_json, coordinator_group_id,
			recipient_device_id FROM share_operations WHERE operation_id = ?`)
		.get(input.operationId) as OperationRow | undefined;
	if (!operation) throw new Error("operation_not_found");
	if (
		![
			"accepted",
			"provisioning",
			"initial_sync",
			"active",
			"needs_attention",
			"waiting_for_device",
		].includes(operation.state)
	) {
		throw new Error("operation_not_accepted");
	}
	const recipientDeviceId = clean(operation.recipient_device_id);
	const initiatingDeviceId = clean(input.initiatingDeviceId);
	if (!recipientDeviceId || !initiatingDeviceId) {
		throw new Error("operation_device_binding_missing");
	}
	const inviterDeviceIds = parseStringList(operation.inviter_device_ids_json);
	if (!inviterDeviceIds.includes(initiatingDeviceId)) {
		throw new Error("initiating_device_not_reviewed");
	}
	return { operation, recipientDeviceId, initiatingDeviceId, inviterDeviceIds };
}

function plannedMemberDeviceIds(
	db: Database,
	input: {
		operationId: string;
		projectIdentity: string;
		initiatingDeviceId: string;
		inviterDeviceIds: string[];
		recipientDeviceId: string;
		sourceScopeIds: string[];
		projectNames: string[];
	},
): string[] {
	const persisted = persistedProjectMembers(db, input.operationId, input.projectIdentity);
	const requiresValidation = persisted.some(
		(deviceId) =>
			stepStatus(db, input.operationId, `space_grant:${input.projectIdentity}:${deviceId}`) !==
			"completed",
	);
	const current =
		persisted.length === 0 || requiresValidation
			? [
					...effectiveInviterDevices(db, {
						initiatingDeviceId: input.initiatingDeviceId,
						inviterDeviceIds: input.inviterDeviceIds,
						sourceScopeIds: input.sourceScopeIds,
						projectNames: input.projectNames,
					}),
					input.recipientDeviceId,
				]
			: persisted;
	if (persisted.some((deviceId) => !current.includes(deviceId))) {
		throw new Error("inviter_project_access_ambiguous");
	}
	const members = persisted.length > 0 ? persisted : current;
	if (!members.includes(input.initiatingDeviceId) || !members.includes(input.recipientDeviceId)) {
		throw new Error("provisioning_membership_plan_invalid");
	}
	if (
		members.some(
			(deviceId) =>
				deviceId !== input.recipientDeviceId && !input.inviterDeviceIds.includes(deviceId),
		)
	) {
		throw new Error("provisioning_membership_plan_invalid");
	}
	return members;
}

function reassignmentSourceDevices(
	db: Database,
	rows: MemoryCandidateRow[],
	boundaryId: string,
): string[] {
	const scopeIds = [
		...new Set(
			rows
				.map((row) => clean(row.scope_id) ?? DEFAULT_SYNC_SCOPE_ID)
				.filter((scopeId) => scopeId !== boundaryId),
		),
	];
	const defaultScopeProjects = rows
		.filter((row) => (clean(row.scope_id) ?? DEFAULT_SYNC_SCOPE_ID) === DEFAULT_SYNC_SCOPE_ID)
		.map((row) => clean(row.project));
	return [
		...new Set([
			...activeScopeMemberDeviceIds(
				db,
				scopeIds.filter((scopeId) => scopeId !== DEFAULT_SYNC_SCOPE_ID),
			),
			...projectAllowedPeerDeviceIds(db, defaultScopeProjects),
		]),
	].toSorted();
}

function ids(rows: MemoryCandidateRow[]): number[] {
	return rows.map((row) => row.id).toSorted((a, b) => a - b);
}

/** This device's shareable memories of one Project, split by whether they ever replicated. */
function selectProjectMemories(
	db: Database,
	input: {
		candidates: MemoryCandidateRow[];
		repositoryIdentities: ReadonlyMap<string, string>;
		canonicalIdentity: string;
		initiatingDeviceId: string;
	},
) {
	const matched = input.candidates.filter(
		(row) =>
			shareableForManagedProject(row) &&
			isInitiatingDeviceMemory(db, row, input.initiatingDeviceId) &&
			memoryCandidateIdentity(row, input.repositoryIdentities) === input.canonicalIdentity &&
			filesUnderProjectRecord(row, input.canonicalIdentity),
	);
	return {
		matched,
		localOnlyRows: matched.filter((row) => neverReplicationEligible(db, row)),
		reassignedRows: matched.filter((row) => !neverReplicationEligible(db, row)),
	};
}

function buildManagedProjectPlan(
	db: Database,
	project: ProjectRow,
	candidates: MemoryCandidateRow[],
	repositoryIdentities: ReadonlyMap<string, string>,
	context: ReturnType<typeof loadProvisioningContext>,
): ManagedProjectPlan {
	const canonicalProjectIdentity = canonicalRepositoryProjectIdentity(
		repositoryIdentities,
		project.canonical_project_identity,
	);
	const { matched, localOnlyRows, reassignedRows } = selectProjectMemories(db, {
		candidates,
		repositoryIdentities,
		canonicalIdentity: canonicalProjectIdentity,
		initiatingDeviceId: context.initiatingDeviceId,
	});
	const sourceScopeIds = [
		...new Set(matched.map((row) => clean(row.scope_id) ?? "local-default")),
	].toSorted();
	const projectNames = [
		...new Set([...remoteProjectName(canonicalProjectIdentity), ...memoryProjectNames(matched)]),
	].toSorted();
	const memberDeviceIds = plannedMemberDeviceIds(db, {
		...context,
		operationId: context.operation.operation_id,
		projectIdentity: project.canonical_project_identity,
		sourceScopeIds,
		projectNames,
	});
	const boundaryId = db
		.prepare(`SELECT effect_id FROM share_operation_steps WHERE operation_id = ? AND step_key = ?`)
		.pluck()
		.get(
			context.operation.operation_id,
			`managed_boundary:${project.canonical_project_identity}`,
		) as string;
	return {
		canonicalIdentity: canonicalProjectIdentity,
		...(canonicalProjectIdentity === project.canonical_project_identity
			? {}
			: { operationIdentity: project.canonical_project_identity }),
		displayName: project.display_name,
		boundaryId,
		memoryIds: ids(matched),
		localOnlyMemoryIds: ids(localOnlyRows),
		reassignedMemoryIds: ids(reassignedRows),
		memberDeviceIds: [...new Set(memberDeviceIds)].toSorted(),
		reassignmentSourceDeviceIds: reassignmentSourceDevices(db, reassignedRows, boundaryId),
		projectNames: recordedProjectNames(canonicalProjectIdentity, matched),
	};
}

/** The name capture gives a checkout of the Project's remote, which every record must carry. */
function remoteProjectName(canonicalIdentity: string): string[] {
	const name = projectNameFromRemote(canonicalIdentity);
	return name ? [name] : [];
}

/**
 * The name capture gives the Project's remote, plus every name the memories carry, their own and
 * their sessions'. A copy goes out in the boundary only when each of its names is recorded there.
 * The remote's name comes from the Project itself, so the record exists even when none of this
 * device's memories can be sent yet, and later memories captured in a checkout file under it.
 */
function recordedProjectNames(
	canonicalIdentity: string,
	rows: readonly MemoryCandidateRow[],
): string[] {
	const names = rows.flatMap((row) => [clean(row.memory_project), clean(row.session_project)]);
	return [
		...new Set([
			...remoteProjectName(canonicalIdentity),
			...names.filter((name): name is string => name != null),
		]),
	].toSorted();
}

function memoryProjectNames(rows: readonly MemoryCandidateRow[]): string[] {
	return [
		...new Set(
			rows.map((row) => clean(row.project)).filter((item): item is string => item != null),
		),
	].toSorted();
}

/** Share's coordinator calls for a boundary, with its own errors for a device that can't move. */
function shareBoundaryEffects(dependencies: ShareProvisioningDependencies) {
	return {
		createOrGetBoundary: dependencies.createOrGetBoundary,
		recordProjectSpaces: dependencies.recordProjectSpaces,
		assertCapable: async (deviceIds: string[]) => {
			for (const deviceId of deviceIds) {
				const capability = await dependencies.supportsReassignScope(deviceId);
				if (capability === "unsupported") throw new Error("reassign_capability_required");
				if (capability === "undetermined") throw new Error("waiting_for_device");
			}
		},
	};
}

export function planShareProvisioning(
	db: Database,
	input: { operationId: string; initiatingDeviceId: string },
): ShareProvisioningPlan {
	const context = loadProvisioningContext(db, input);
	const projects = db
		.prepare(`SELECT canonical_project_identity, display_name FROM share_operation_projects
		 WHERE operation_id = ? ORDER BY ordinal`)
		.all(context.operation.operation_id) as ProjectRow[];
	const evidence = loadProvisioningMappingEvidence(db);
	const repositoryIdentities = evidence.repositoryIdentities;
	assertValidProvisioningProjects(projects, evidence);
	if (
		projects.some((project) =>
			projectIdentityLocal(db, project.canonical_project_identity, repositoryIdentities),
		)
	)
		throw new Error(RECIPIENT_POLICY_PROJECT_IDENTITY_LOCAL);
	const candidates = memoryCandidates(db);
	const plans = projects.map((project) =>
		buildManagedProjectPlan(db, project, candidates, repositoryIdentities, context),
	);
	if (plans.some((project) => !clean(project.boundaryId)))
		throw new Error("managed_boundary_plan_missing");
	for (const project of plans) assertCompatibleEffectiveMapping(project, evidence);
	return {
		operationId: context.operation.operation_id,
		groupId: context.operation.coordinator_group_id,
		recipientDeviceId: context.recipientDeviceId,
		projects: plans,
		requiredCapabilityDeviceIds: [
			...new Set(
				plans
					.filter((project) => project.reassignedMemoryIds.length > 0)
					.flatMap((project) => [
						...project.memberDeviceIds,
						...project.reassignmentSourceDeviceIds,
					]),
			),
		].toSorted(),
	};
}

function persistMembershipPlan(db: Database, plan: ShareProvisioningPlan): void {
	const now = new Date().toISOString();
	db.transaction(() => {
		for (const project of plan.projects) {
			const stepIdentity = provisioningStepIdentity(project);
			for (const deviceId of project.memberDeviceIds) {
				const stepKey = `provisioning_member:${stepIdentity}:${deviceId}`;
				const effectId = `provisioning-member:${plan.operationId}:${stepIdentity}:${deviceId}`;
				db.prepare(`INSERT OR IGNORE INTO share_operation_steps(
					operation_id, step_key, effect_id, status, attempt_count, started_at,
					completed_at, last_attempt_at, updated_at
				) VALUES (?, ?, ?, 'completed', 1, ?, ?, ?, ?)`).run(
					plan.operationId,
					stepKey,
					effectId,
					now,
					now,
					now,
					now,
				);
			}
		}
	})();
}

function ensureStep(
	db: Database,
	operationId: string,
	stepKey: string,
	effectId: string,
	now: string,
): void {
	db.prepare(`INSERT OR IGNORE INTO share_operation_steps(
		operation_id, step_key, effect_id, status, attempt_count, updated_at
	) VALUES (?, ?, ?, 'pending', 0, ?)`).run(operationId, stepKey, effectId, now);
}

function stepStatus(db: Database, operationId: string, stepKey: string): string | null {
	return (
		(db
			.prepare("SELECT status FROM share_operation_steps WHERE operation_id = ? AND step_key = ?")
			.pluck()
			.get(operationId, stepKey) as string | undefined) ?? null
	);
}

function startStep(db: Database, operationId: string, stepKey: string, now: string): void {
	db.prepare(`UPDATE share_operation_steps SET status = 'running', attempt_count = attempt_count + 1,
		started_at = COALESCE(started_at, ?), last_attempt_at = ?, safe_error_code = NULL, updated_at = ?
		WHERE operation_id = ? AND step_key = ?`).run(now, now, now, operationId, stepKey);
}

function finishStep(db: Database, operationId: string, stepKey: string, now: string): void {
	db.prepare(`UPDATE share_operation_steps SET status = 'completed', completed_at = ?,
		last_attempt_at = ?, safe_error_code = NULL, updated_at = ?
		WHERE operation_id = ? AND step_key = ?`).run(now, now, now, operationId, stepKey);
}

function failStep(
	db: Database,
	operationId: string,
	stepKey: string,
	code: string,
	now: string,
): void {
	const failed = db
		.prepare(`UPDATE share_operation_steps SET
			status = CASE WHEN ? = 'waiting_for_device' OR attempt_count >= 3 THEN 'failed' ELSE 'pending' END,
			last_attempt_at = ?, safe_error_code = ?, updated_at = ?
			WHERE operation_id = ? AND step_key = ? RETURNING attempt_count`)
		.get(code, now, code, now, operationId, stepKey) as { attempt_count: number } | undefined;
	const state =
		code === "waiting_for_device"
			? "waiting_for_device"
			: Number(failed?.attempt_count ?? 0) >= 3
				? "needs_attention"
				: null;
	// Never overwrite a concurrent cancellation with a failure state — the
	// superseded operation must stay cancelled even when its in-flight step
	// fails afterwards.
	if (state) {
		db.prepare(
			"UPDATE share_operations SET state = ?, updated_at = ? WHERE operation_id = ? AND state != 'cancelled'",
		).run(state, now, operationId);
	} else {
		db.prepare("UPDATE share_operations SET updated_at = ? WHERE operation_id = ?").run(
			now,
			operationId,
		);
	}
}

function persistedEffectId(
	db: Database,
	operationId: string,
	stepKey: string,
	fallback: string,
): string {
	return (
		clean(
			db
				.prepare(
					"SELECT effect_id FROM share_operation_steps WHERE operation_id = ? AND step_key = ?",
				)
				.pluck()
				.get(operationId, stepKey),
		) ?? fallback
	);
}

function capabilityPreflightEffectId(plan: ShareProvisioningPlan): string {
	const deviceSetDigest = createHash("sha256")
		.update(JSON.stringify(plan.requiredCapabilityDeviceIds))
		.digest("hex");
	return `capability:${plan.operationId}:${deviceSetDigest}`;
}

function reopenStepWhenEffectChanges(
	db: Database,
	operationId: string,
	stepKey: string,
	effectId: string,
): void {
	const now = new Date().toISOString();
	const reopened = db
		.prepare(`UPDATE share_operation_steps SET effect_id = ?, status = 'pending', attempt_count = 0,
		started_at = NULL, completed_at = NULL, last_attempt_at = NULL, safe_error_code = NULL,
		updated_at = ? WHERE operation_id = ? AND step_key = ? AND effect_id <> ?`)
		.run(effectId, now, operationId, stepKey, effectId);
	if (reopened.changes > 0) {
		db.prepare(`UPDATE share_operations SET state = 'accepted', updated_at = ?
			WHERE operation_id = ? AND state = 'needs_attention'`).run(now, operationId);
	}
}

async function runStep(
	db: Database,
	operationId: string,
	stepKey: string,
	effectId: string,
	work: () => Promise<void> | void,
): Promise<void> {
	const now = new Date().toISOString();
	ensureStep(db, operationId, stepKey, effectId, now);
	if (stepStatus(db, operationId, stepKey) === "completed") return;
	startStep(db, operationId, stepKey, now);
	try {
		await work();
		finishStep(db, operationId, stepKey, new Date().toISOString());
	} catch (error) {
		const code =
			clean(error instanceof Error ? error.message : String(error)) ?? "provisioning_failed";
		failStep(db, operationId, stepKey, code, new Date().toISOString());
		throw error;
	}
}

function localReassign(db: Database, memoryIds: number[], scopeId: string, deviceId: string): void {
	const now = new Date().toISOString();
	db.transaction(() => {
		for (const memoryId of memoryIds) {
			const row = db
				.prepare(`SELECT scope_id, visibility, workspace_kind, workspace_id, rev, metadata_json
					FROM memory_items WHERE id = ?`)
				.get(memoryId) as
				| (LegacyReviewRow & { rev: number | null; metadata_json: string | null })
				| undefined;
			if (!row || clean(row.scope_id) === scopeId || belongsInLegacyReview(row)) continue;
			claimLocalOrigin(db, memoryId, deviceId);
			const metadata = fromJson(row.metadata_json);
			metadata.clock_device_id = deviceId;
			db.prepare(`UPDATE memory_items SET scope_id = ?, rev = COALESCE(rev, 0) + 1,
				updated_at = ?, metadata_json = ? WHERE id = ?`).run(
				scopeId,
				now,
				JSON.stringify(metadata),
				memoryId,
			);
			recordReplicationOp(db, { memoryId, opType: "upsert", deviceId, scopeId, createdAt: now });
		}
	})();
}

/**
 * Moves a Project's selected memories into its boundary. Only memories already
 * selected as this device's own reach here, so each move also records this
 * device as the origin of the ones it wrote before it had a sync identity.
 *
 * The selection can be older than the move, because coordinator calls run in
 * between. A memory that came to belong in the legacy review since then stays.
 */
function moveProjectMemories(
	db: Database,
	project: ManagedProjectPlan,
	operationId: string,
	deviceId: string,
): void {
	localReassign(db, project.localOnlyMemoryIds, project.boundaryId, deviceId);
	const storedScope = db.prepare(
		"SELECT scope_id, visibility, workspace_kind, workspace_id FROM memory_items WHERE id = ?",
	);
	for (const memoryId of project.reassignedMemoryIds) {
		const row = storedScope.get(memoryId) as LegacyReviewRow | undefined;
		const oldScopeId = clean(row?.scope_id) ?? "local-default";
		if (oldScopeId === project.boundaryId || (row && belongsInLegacyReview(row))) continue;
		recordScopeReassignment(db, {
			operationId,
			memoryId,
			oldScopeId,
			newScopeId: project.boundaryId,
			deviceId,
			claimLocalOrigin: true,
		});
	}
}

/** Whether the Project's mappings send it to one of `boundaryIds`, nowhere yet, or elsewhere. */
function mappingFit(
	canonicalIdentity: string,
	boundaryIds: ReadonlySet<string>,
	evidence: ProvisioningMappingEvidence,
): "exact" | "none" | "conflict" {
	const repositoryScopes = mappedScopeIdsForRepository(
		evidence.mappings,
		evidence.repositoryIdentities,
		canonicalIdentity,
	);
	if ([...repositoryScopes].some((scopeId) => !boundaryIds.has(scopeId))) return "conflict";
	const resolution = resolveProjectScope({
		repositoryIdentity: canonicalIdentity,
		allowRepositoryCwdFallback: false,
		mappings: evidence.effectiveMappings,
	});
	if (resolution.mapping && !boundaryIds.has(resolution.scopeId)) return "conflict";
	return resolution.reason === "exact_mapping" ? "exact" : "none";
}

function assertCompatibleEffectiveMapping(
	project: Pick<ManagedProjectPlan, "canonicalIdentity" | "boundaryId">,
	evidence: ProvisioningMappingEvidence,
): boolean {
	const fit = mappingFit(project.canonicalIdentity, new Set([project.boundaryId]), evidence);
	if (fit === "conflict") throw new Error("project_mapping_conflict");
	return fit === "exact";
}

/** The Project's own memories that still sit outside its boundary, read again now. */
function withRemainingMemories(
	db: Database,
	project: ManagedProjectPlan,
	initiatingDeviceId: string,
): ManagedProjectPlan {
	const { localOnlyRows, reassignedRows } = selectProjectMemories(db, {
		candidates: memoryCandidates(db).filter(
			(row) => (clean(row.scope_id) ?? DEFAULT_SYNC_SCOPE_ID) !== project.boundaryId,
		),
		repositoryIdentities: loadProvisioningMappingEvidence(db).repositoryIdentities,
		canonicalIdentity: project.canonicalIdentity,
		initiatingDeviceId,
	});
	return {
		...project,
		localOnlyMemoryIds: ids(localOnlyRows),
		reassignedMemoryIds: ids(reassignedRows),
		reassignmentSourceDeviceIds: reassignmentSourceDevices(db, reassignedRows, project.boundaryId),
		projectNames: [
			...new Set([
				...project.projectNames,
				...recordedProjectNames(project.canonicalIdentity, [...localOnlyRows, ...reassignedRows]),
			]),
		].toSorted(),
	};
}

/** The devices that must handle reassignment ops before these memories move, as planning requires. */
function reassignCapabilityDevices(project: ManagedProjectPlan): string[] {
	if (project.reassignedMemoryIds.length === 0) return [];
	return [...new Set([...project.memberDeviceIds, ...project.reassignmentSourceDeviceIds])];
}

function exactMapping(db: Database, project: ManagedProjectPlan): void {
	if (assertCompatibleEffectiveMapping(project, loadProvisioningMappingEvidence(db))) return;
	const now = new Date().toISOString();
	db.prepare(`INSERT INTO project_scope_mappings(
		workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
	) VALUES (?, ?, ?, 1000, 'share_operation', ?, ?)`).run(
		project.canonicalIdentity,
		project.canonicalIdentity,
		project.boundaryId,
		now,
		now,
	);
}

/** Runs `work` once under `stepKey` and records it, so a retry skips a completed step. */
export type ManagedBoundaryStepRunner = (
	stepKey: string,
	effectId: string,
	work: () => Promise<void> | void,
) => Promise<void>;

export function assertGrantedMembership(
	membership: CoordinatorScopeMembership,
	scopeId: string,
	deviceId: string,
	role: "admin" | "member",
): void {
	if (
		membership.scope_id !== scopeId ||
		membership.device_id !== deviceId ||
		membership.role !== role ||
		membership.status !== "active"
	) {
		throw new Error("managed_grant_conflict");
	}
}

/**
 * Gives one Project its managed boundary: creates the coordinator scope, runs `grantMembers`,
 * moves this device's own memories of the Project into the scope, and maps the Project to it.
 * Share exact Projects and recipient-policy provisioning both call this, each with its own
 * step record, so a retry after a crash repeats no completed step.
 */
export async function provisionManagedBoundary(
	db: Database,
	input: {
		project: ManagedProjectPlan;
		groupId: string;
		operationId: string;
		initiatingDeviceId: string;
		stepIdentity: string;
	},
	effects: {
		createOrGetBoundary: ShareProvisioningDependencies["createOrGetBoundary"];
		recordProjectSpaces: ShareProvisioningDependencies["recordProjectSpaces"];
		grantMembers(): Promise<void>;
		/** Throws unless every device can handle reassignment ops, as the caller's preflight does. */
		assertCapable(deviceIds: string[]): Promise<void>;
		/** Throws to stop, inside each transaction that moves memories, before anything moves. */
		beforeMove?(): void;
	},
	runStep: ManagedBoundaryStepRunner,
): Promise<void> {
	const { project, groupId, operationId, stepIdentity } = input;
	await runStep(`managed_boundary:${stepIdentity}`, project.boundaryId, async () => {
		const scope = await effects.createOrGetBoundary(project, groupId);
		if (
			scope.scope_id !== project.boundaryId ||
			scope.group_id !== groupId ||
			scope.kind !== "managed_project" ||
			scope.authority_type !== "coordinator" ||
			scope.status !== "active"
		) {
			throw new Error("managed_boundary_conflict");
		}
	});
	await effects.grantMembers();
	await recordBoundaryProjects(input, effects, runStep);
	await runStep(
		`memory_reassignment:${stepIdentity}`,
		`memory-reassignment:${operationId}:${stepIdentity}`,
		() =>
			db
				.transaction(() => {
					effects.beforeMove?.();
					moveProjectMemories(db, project, operationId, input.initiatingDeviceId);
				})
				.immediate(),
	);
	// A memory written after the move above, or between a crash and this retry, would stay on
	// its old scope once the mapping exists. Moving whatever is left and mapping in one
	// transaction leaves nothing behind.
	await runStep(`project_assignment:${stepIdentity}`, project.boundaryId, () =>
		moveRemainingMemories(db, input, effects),
	);
}

/**
 * Moves the memories left outside the boundary and maps the Project, in one transaction. Devices
 * and Project names those memories bring are checked and recorded first, and the transaction
 * stops if the selection gained another since.
 */
async function moveRemainingMemories(
	db: Database,
	input: {
		project: ManagedProjectPlan;
		groupId: string;
		operationId: string;
		initiatingDeviceId: string;
	},
	effects: {
		recordProjectSpaces: ShareProvisioningDependencies["recordProjectSpaces"];
		assertCapable(deviceIds: string[]): Promise<void>;
		beforeMove?(): void;
	},
): Promise<void> {
	const { project, operationId, initiatingDeviceId } = input;
	// Planning checked these devices and recorded these names, and this device makes the move.
	const validated = new Set([initiatingDeviceId, ...reassignCapabilityDevices(project)]);
	const recorded = new Set(project.projectNames);
	const unchecked = (plan: ManagedProjectPlan) =>
		reassignCapabilityDevices(plan).filter((deviceId) => !validated.has(deviceId));
	const unrecorded = (plan: ManagedProjectPlan) =>
		plan.projectNames.filter((name) => !recorded.has(name));
	const before = withRemainingMemories(db, project, initiatingDeviceId);
	const newlyRequired = unchecked(before);
	await effects.assertCapable(newlyRequired);
	for (const deviceId of newlyRequired) validated.add(deviceId);
	if (unrecorded(before).length > 0) {
		await effects.recordProjectSpaces(projectRecordInput(input, before));
		for (const name of before.projectNames) recorded.add(name);
	}
	db.transaction(() => {
		effects.beforeMove?.();
		const remaining = withRemainingMemories(db, project, initiatingDeviceId);
		if (unchecked(remaining).length > 0) throw new Error("reassign_capability_changed");
		if (unrecorded(remaining).length > 0) throw new Error("project_names_changed");
		moveProjectMemories(db, remaining, operationId, initiatingDeviceId);
		exactMapping(db, project);
	}).immediate();
}

function projectRecordInput(
	input: { groupId: string; operationId: string },
	project: ManagedProjectPlan,
): RecordProjectSpacesInput {
	return {
		groupId: input.groupId,
		scopeId: project.boundaryId,
		projectNames: project.projectNames,
		approvedRemote: approvedRemoteForm(project.canonicalIdentity),
		operationId: input.operationId,
	};
}

/**
 * Records the Project's names for its boundary once its members are granted and before any memory
 * moves, so the moved memories may travel there. A name recorded in another Space stops the step.
 */
function recordBoundaryProjects(
	input: {
		project: ManagedProjectPlan;
		groupId: string;
		operationId: string;
		stepIdentity: string;
	},
	effects: { recordProjectSpaces: ShareProvisioningDependencies["recordProjectSpaces"] },
	runStep: ManagedBoundaryStepRunner,
): Promise<void> {
	const { project, operationId, stepIdentity } = input;
	// The names are part of the step, so a retry whose memories carry another name records again.
	const names = createHash("sha256")
		.update(JSON.stringify(project.projectNames))
		.digest("hex")
		.slice(0, 16);
	return runStep(
		`project_record:${stepIdentity}:${names}`,
		`project-record:${operationId}:${stepIdentity}:${names}`,
		() => effects.recordProjectSpaces(projectRecordInput(input, project)),
	);
}

const GIT_IDENTITY_SOURCES = new Set(["git_remote", "git_remote_branch", "git_repository"]);

/**
 * Whether a repository identity names a network remote: a URL, or `host:path` as Git writes
 * it. A repository without a remote is identified by its local `.git` directory, and a `file:`
 * remote or a local path is only reachable here.
 */
function isNetworkRemote(identity: string): boolean {
	const value = identity.trim();
	if (/^file:/iu.test(value)) return false;
	if (/^[a-z][a-z0-9+.-]+:\/\//iu.test(value)) return true;
	// Git's `[user@]host:path`, where the host may be an SSH alias without a dot. A one-letter
	// host is a Windows drive, and a path with no user, directory or `.git` suffix is more
	// likely a name that contains a colon.
	const scp = value.match(/^(?:([^/@:\s]+)@)?([^/:\s]+):(\S+)$/u);
	if (!scp?.[2] || !scp[3] || scp[2].length === 1) return false;
	return Boolean(scp[1]) || scp[3].includes("/") || scp[3].endsWith(".git");
}

/**
 * Whether a session that started on this device records the Project through a Git remote, so another
 * device can match it. A folder path, a repository with no remote, or a workspace name such as
 * `shared:default` only means something here.
 */
function hasGitRemoteEvidence(
	db: Database,
	canonicalIdentity: string,
	repositoryIdentities: ReadonlyMap<string, string>,
): boolean {
	const sessions = db
		.prepare(`SELECT cwd, project, git_remote, git_branch, metadata_json, import_key FROM sessions
			WHERE COALESCE(TRIM(user), '') <> 'sync'
			AND COALESCE(TRIM(tool_version), '') <> 'sync_replication'`)
		.all() as Array<{
		cwd: string | null;
		project: string | null;
		git_remote: string | null;
		git_branch: string | null;
		metadata_json: string | null;
		import_key: string | null;
	}>;
	return sessions.some((session) => {
		// Only a session that started here counts: `memory import` marks the sessions it adds.
		const imported = isImportedMemory({
			metadataJson: null,
			sessionImportKey: session.import_key,
			sessionMetadataJson: session.metadata_json,
		});
		if (imported) return false;
		const workspace = canonicalWorkspaceIdentity({
			gitRemote: session.git_remote,
			gitBranch: session.git_branch,
			repositoryIdentity: repositoryIdentityForWorkspace(repositoryIdentities, {
				cwd: session.cwd,
				gitRemote: session.git_remote,
				metadataJson: session.metadata_json,
			}),
			cwd: session.cwd,
			project: session.project,
		});
		return (
			workspace.value === canonicalIdentity &&
			GIT_IDENTITY_SOURCES.has(workspace.source) &&
			isNetworkRemote(workspace.value)
		);
	});
}

/** Whether a mapping assigns one of these boundaries to a Project other than this one. */
function boundaryAssignedElsewhere(
	evidence: ProvisioningMappingEvidence,
	canonicalIdentity: string,
	boundaryIds: ReadonlySet<string>,
): boolean {
	return evidence.mappings.some(
		(mapping) =>
			boundaryIds.has(mapping.scope_id) &&
			canonicalRepositoryProjectIdentity(
				evidence.repositoryIdentities,
				mapping.workspace_identity ?? mapping.project_pattern,
			) !== canonicalIdentity,
	);
}

/**
 * Whether two exact mapping rows name the same workspace of this Project. Each row counts,
 * even when both name the same scope. Rows for different workspaces of one repository, such as
 * linked worktrees, are not duplicates.
 */
function hasDuplicateExactMappings(
	evidence: ProvisioningMappingEvidence,
	canonicalIdentity: string,
): boolean {
	const canonical = (value: string) =>
		canonicalRepositoryProjectIdentity(evidence.repositoryIdentities, value);
	const workspaces = evidence.mappings
		.filter(
			(mapping) =>
				mapping.workspace_identity != null &&
				canonical(mapping.workspace_identity) === canonicalIdentity &&
				canonical(mapping.project_pattern) === canonicalIdentity,
		)
		.map((mapping) => normalizeRepositoryWorkspaceIdentity(mapping.workspace_identity));
	return new Set(workspaces).size !== workspaces.length;
}

/** A Project without a Git remote can't be shared: its record could approve no remote. */
export const RECIPIENT_POLICY_PROJECT_IDENTITY_LOCAL = "recipient_policy_project_identity_local";

/**
 * Whether no session that started here gives this Project a network Git remote. Its memories'
 * names came from a folder, so the Project's record would let none of them go out.
 */
export function projectIdentityLocal(
	db: Database,
	projectIdentity: string,
	repositoryIdentities: ReadonlyMap<string, string> = repositoryIdentitiesByWorkspace(db),
): boolean {
	const canonicalIdentity = canonicalRepositoryProjectIdentity(
		repositoryIdentities,
		projectIdentity,
	);
	return !hasGitRemoteEvidence(db, canonicalIdentity, repositoryIdentities);
}

export type ManagedBoundaryRefusal =
	| "boundary_assigned_elsewhere"
	| "project_mapping_conflict"
	| "project_identity_local";

/**
 * Why this Project can't be given one of the boundaries `boundaryIds`, or null when it can or
 * already maps to one. A mapping that sends it anywhere else, or more than one exact mapping
 * row, is a conflict. A Project without a Git remote can't get a new boundary.
 */
export function managedBoundaryRefusal(
	db: Database,
	input: { canonicalIdentity: string; boundaryIds: readonly string[] },
): ManagedBoundaryRefusal | null {
	const evidence = loadProvisioningMappingEvidence(db);
	const canonicalIdentity = canonicalRepositoryProjectIdentity(
		evidence.repositoryIdentities,
		input.canonicalIdentity,
	);
	const boundaryIds = new Set(input.boundaryIds);
	if (boundaryAssignedElsewhere(evidence, canonicalIdentity, boundaryIds)) {
		return "boundary_assigned_elsewhere";
	}
	const fit = mappingFit(canonicalIdentity, boundaryIds, evidence);
	if (fit === "conflict" || hasDuplicateExactMappings(evidence, canonicalIdentity)) {
		return "project_mapping_conflict";
	}
	if (fit === "exact") return null;
	return hasGitRemoteEvidence(db, canonicalIdentity, evidence.repositoryIdentities)
		? null
		: "project_identity_local";
}

/** One Project's boundary plan for recipient-policy provisioning by the admin device. */
export function planRecipientPolicyBoundary(
	db: Database,
	input: { canonicalIdentity: string; groupId: string; initiatingDeviceId: string },
): { project: ManagedProjectPlan; requiredCapabilityDeviceIds: string[] } {
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db);
	const canonicalIdentity = canonicalRepositoryProjectIdentity(
		repositoryIdentities,
		input.canonicalIdentity,
	);
	const boundaryId = managedProjectScopeId(input.groupId, canonicalIdentity);
	const { matched, localOnlyRows, reassignedRows } = selectProjectMemories(db, {
		candidates: memoryCandidates(db),
		repositoryIdentities,
		canonicalIdentity,
		initiatingDeviceId: input.initiatingDeviceId,
	});
	const reassignmentSourceDeviceIds = reassignmentSourceDevices(db, reassignedRows, boundaryId);
	const displayName = matched.map((row) => clean(row.project)).find(Boolean) ?? canonicalIdentity;
	return {
		project: {
			canonicalIdentity,
			displayName,
			boundaryId,
			memoryIds: ids(matched),
			localOnlyMemoryIds: ids(localOnlyRows),
			reassignedMemoryIds: ids(reassignedRows),
			memberDeviceIds: [input.initiatingDeviceId],
			reassignmentSourceDeviceIds,
			projectNames: recordedProjectNames(canonicalIdentity, matched),
		},
		requiredCapabilityDeviceIds: reassignedRows.length > 0 ? reassignmentSourceDeviceIds : [],
	};
}

async function executeShareProvisioningWithStableMappings(
	db: Database,
	input: { operationId: string; initiatingDeviceId: string },
	dependencies: ShareProvisioningDependencies,
): Promise<ShareProvisioningPlan & { superseded: boolean }> {
	const plan = planShareProvisioning(db, input);
	const executeStep = (
		stepKey: string,
		effectId: string,
		work: () => Promise<void> | void,
	): Promise<void> =>
		runStep(
			db,
			plan.operationId,
			stepKey,
			persistedEffectId(db, plan.operationId, stepKey, effectId),
			async () => {
				await dependencies.beforeStep?.(stepKey);
				await work();
			},
		);
	const capabilityEffectId = capabilityPreflightEffectId(plan);
	reopenStepWhenEffectChanges(db, plan.operationId, "capability_preflight", capabilityEffectId);
	await runStep(db, plan.operationId, "capability_preflight", capabilityEffectId, async () => {
		await dependencies.beforeStep?.("capability_preflight");
		for (const deviceId of plan.requiredCapabilityDeviceIds) {
			const capability = await dependencies.supportsReassignScope(deviceId);
			if (capability === "unsupported") throw new Error("reassign_capability_required");
			if (capability === "undetermined") throw new Error("waiting_for_device");
		}
	});
	persistMembershipPlan(db, plan);
	// Every state transition in this flow is guarded against 'cancelled' so a
	// concurrently superseded operation can never overwrite its cancellation
	// while this invocation is between async steps.
	db.prepare(
		"UPDATE share_operations SET state = 'provisioning', updated_at = ? WHERE operation_id = ? AND state != 'cancelled'",
	).run(new Date().toISOString(), plan.operationId);
	for (const project of plan.projects) {
		const stepIdentity = provisioningStepIdentity(project);
		const grantMembers = async () => {
			for (const deviceId of project.memberDeviceIds) {
				const stepKey = `space_grant:${stepIdentity}:${deviceId}`;
				const expectedRole = deviceId === input.initiatingDeviceId ? "admin" : "member";
				const effectId = persistedEffectId(
					db,
					plan.operationId,
					stepKey,
					`space-grant:${project.boundaryId}:${deviceId}:1`,
				);
				await executeStep(stepKey, effectId, async () => {
					assertLegacyShareGrantForProject(db, project, deviceId);
					const membership = await dependencies.grantMembership({
						effectId,
						groupId: plan.groupId,
						scopeId: project.boundaryId,
						deviceId,
						role: expectedRole,
					});
					assertGrantedMembership(membership, project.boundaryId, deviceId, expectedRole);
				});
			}
		};
		await provisionManagedBoundary(
			db,
			{
				project,
				groupId: plan.groupId,
				operationId: plan.operationId,
				initiatingDeviceId: input.initiatingDeviceId,
				stepIdentity,
			},
			{ ...shareBoundaryEffects(dependencies), grantMembers },
			executeStep,
		);
	}
	await executeStep("authorization_refresh", `refresh:${plan.operationId}`, () =>
		dependencies.refreshAuthorization(plan.groupId),
	);
	db.prepare(
		"UPDATE share_operations SET state = 'initial_sync', updated_at = ? WHERE operation_id = ? AND state != 'cancelled'",
	).run(new Date().toISOString(), plan.operationId);
	await executeStep("initial_sync", `initial-sync:${plan.operationId}`, async () => {
		const result = await dependencies.runInitialSync(plan.recipientDeviceId);
		if (!result.ok && result.failureCategory === "connectivity") {
			throw new Error("waiting_for_device");
		}
		for (const project of plan.projects) {
			const scoped = result.perScopeResults?.find((item) => item.scope_id === project.boundaryId);
			if (!scoped?.ok) throw new Error(scoped?.error || "initial_sync_scope_incomplete");
		}
	});
	const activatedAt = new Date().toISOString();
	// The state guard keeps a concurrently superseded (cancelled) duplicate from
	// resurrecting itself to active after its own initial sync resolves. Only an
	// invocation whose row actually transitioned to active may supersede others;
	// a cancelled invocation finishing late has no authority to cancel anything.
	const activation = db
		.prepare(
			"UPDATE share_operations SET state = 'active', updated_at = ? WHERE operation_id = ? AND state != 'cancelled'",
		)
		.run(activatedAt, plan.operationId);
	if (activation.changes > 0) {
		cancelSupersededShareOperations(db, plan.operationId, activatedAt);
	}
	// superseded: a duplicate won the race and cancelled this operation while it
	// was in flight. Callers must not report it as active.
	return { ...plan, superseded: activation.changes === 0 };
}

export async function executeShareProvisioning(
	db: Database,
	input: { operationId: string; initiatingDeviceId: string },
	dependencies: ShareProvisioningDependencies,
): Promise<ShareProvisioningPlan & { superseded: boolean }> {
	// Also for a finished share: running its steps again would mark it unfinished first.
	if (EXACT_PROJECT_SHARES_PAUSED) throw new ProjectSharesPausedError();
	return serializeRecipientPolicyPublicationMutation(db, () =>
		executeShareProvisioningWithStableMappings(db, input, dependencies),
	);
}

/**
 * When a redone invite flow reaches active, older accepted-but-unfinished
 * duplicates for the same recipient device and exact project set become
 * zombies that report misleading states like "waiting for device". Cancel them
 * so only the active operation represents the share.
 *
 * A duplicate must match the coordinator group (managed boundaries and
 * memberships are group-specific), the reviewed inviter-device set (different
 * sets are different provisioning intents), the recipient_device_id (the same
 * person accepting the same project set on a different device is a legitimate
 * in-flight share), and the exact project set. Operations in needs_attention
 * are deliberately excluded — a user may still want to inspect or retry them
 * explicitly.
 */
function cancelSupersededShareOperations(db: Database, operationId: string, now: string): void {
	const active = db
		.prepare(
			`SELECT inviter_actor_id, inviter_device_ids_json, person_id, recipient_actor_id,
				recipient_device_id, coordinator_group_id
			 FROM share_operations WHERE operation_id = ?`,
		)
		.get(operationId) as
		| {
				inviter_actor_id: string;
				inviter_device_ids_json: string;
				person_id: string;
				recipient_actor_id: string | null;
				recipient_device_id: string | null;
				coordinator_group_id: string;
		  }
		| undefined;
	if (!active?.recipient_device_id) return;
	const projectSet = (id: string): string =>
		(
			db
				.prepare(
					`SELECT canonical_project_identity FROM share_operation_projects
					 WHERE operation_id = ? ORDER BY canonical_project_identity`,
				)
				.all(id) as Array<{ canonical_project_identity: string }>
		)
			.map((row) => row.canonical_project_identity)
			.join("\u0000");
	const activeProjects = projectSet(operationId);
	const candidates = db
		.prepare(
			`SELECT operation_id FROM share_operations
			 WHERE operation_id != ? AND inviter_actor_id = ?
			   AND state IN ('accepted', 'provisioning', 'initial_sync', 'waiting_for_device')
			   AND coordinator_group_id = ?
			   AND inviter_device_ids_json = ?
			   AND recipient_device_id = ?
			   AND (person_id = ? OR (recipient_actor_id IS NOT NULL AND recipient_actor_id = ?))`,
		)
		.all(
			operationId,
			active.inviter_actor_id,
			active.coordinator_group_id,
			active.inviter_device_ids_json,
			active.recipient_device_id,
			active.person_id,
			active.recipient_actor_id ?? active.person_id,
		) as Array<{ operation_id: string }>;
	// Re-check the candidate state at write time: a concurrent provisioning
	// process may have activated this candidate between selection and update,
	// and a successfully activated operation must never be overwritten.
	const cancel = db.prepare(
		`UPDATE share_operations SET state = 'cancelled', updated_at = ?
		 WHERE operation_id = ?
		   AND state IN ('accepted', 'provisioning', 'initial_sync', 'waiting_for_device')`,
	);
	for (const row of candidates) {
		if (projectSet(row.operation_id) !== activeProjects) continue;
		cancel.run(now, row.operation_id);
	}
}
