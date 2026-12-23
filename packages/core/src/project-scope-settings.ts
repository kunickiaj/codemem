import { createHash } from "node:crypto";
import { type Database, fromJson, toJson } from "./db.js";
import { claimLocalOrigin } from "./local-origin-claim.js";
import { hasLocalInventoryIdentity } from "./local-project-inventory.js";
import { REPOSITORY_IDENTITY_METADATA_KEY, repositoryIdentityFromMetadata } from "./project.js";
import {
	ProjectChangeUnavailableError,
	ProjectMappingChangeUnavailableError,
} from "./project-change-unavailable.js";
import { cleanProjectIdentity, isMalformedProjectIdentity } from "./project-identity.js";
import { projectInventoryGroupKeys, projectInventoryNameKey } from "./project-inventory-groups.js";
import { receivedProjectOriginSql } from "./project-inventory-index.js";
import {
	canonicalRepositoryProjectIdentity,
	hasConflictingRepositoryMappings,
	hasRecordedRepositoryWorkspace,
	normalizeRepositoryWorkspaceIdentity,
	type RepositoryIdentitySnapshot,
	readRepositoryIdentitySnapshot,
	repositoryIdentitiesByWorkspace,
	repositoryIdentityForWorkspace,
	withRepositoryMappingAliases,
	withRepositoryMappingAliasesFromIdentities,
} from "./repository-mapping-aliases.js";
import { ensureScopeBackfillScopes, LEGACY_SHARED_REVIEW_SCOPE_ID } from "./scope-backfill.js";
import {
	canonicalWorkspaceIdentity,
	LOCAL_DEFAULT_SCOPE_ID,
	resolveProjectScope,
	type ScopeMapping,
	type ScopeResolutionReason,
	scopeIdsMatchingProjectPatterns,
	type WorkspaceIdentitySource,
} from "./scope-resolution.js";
import { resolveMemoryScopeId } from "./scope-stamping.js";
import {
	describeSpaceAccessChange,
	type SpaceAccessChange,
	spaceAccessChange,
	spaceAccessChangeFacts,
	spaceLabel,
} from "./space-access-change.js";
import {
	deviceCoordinatorConfigured,
	spaceDisplayLabel,
	THIS_DEVICE_ONLY_SPACE_LABEL,
} from "./space-display-label.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import {
	type MemoryReachColumns,
	recordAccessCleanupOp,
	recordReplicationOp,
	storedMemoryReach,
} from "./sync-replication.js";

export interface SharingDomainSettingsScope {
	scope_id: string;
	label: string;
	kind: string;
	authority_type: string;
	coordinator_id: string | null;
	group_id: string | null;
	membership_epoch: number;
	status: string;
	updated_at: string;
}

export interface ProjectScopeSettingsMapping extends ScopeMapping {
	id: number;
	workspace_identity: string | null;
	project_pattern: string;
	scope_id: string;
	priority: number;
	source: string;
	created_at: string;
	updated_at: string;
	guardrail_warnings: ProjectScopeGuardrailWarning[];
}

export type ProjectScopeGuardrailCode =
	| "unknown_project_local_only"
	| "basename_collision_review"
	| "conflicting_repository_mappings"
	| "broad_org_domain_pattern"
	| "home_directory_org_domain_pattern"
	| "conflicting_repository_mappings"
	| "scope_reassignment_old_copies";

export type ProjectScopeGuardrailSeverity = "info" | "warning";

export interface ProjectScopeGuardrailWarning {
	code: ProjectScopeGuardrailCode;
	severity: ProjectScopeGuardrailSeverity;
	message: string;
	requires_confirmation: boolean;
	scope_id?: string | null;
	previous_scope_id?: string | null;
	mapping_id?: number | null;
	workspace_identity?: string | null;
	project_pattern?: string | null;
	related_workspace_identities?: string[];
	related_projects?: string[];
	confirmation_token?: string;
	conflict_state?: string;
	/**
	 * For a change of Space: each move it makes, with how many memories move and which devices
	 * gain or stop receiving them.
	 */
	access_changes?: SpaceAccessChange[];
}

export interface ProjectScopeCandidate {
	workspace_identity: string;
	identity_source: WorkspaceIdentitySource;
	display_project: string;
	project: string | null;
	cwd: string | null;
	git_remote: string | null;
	git_branch: string | null;
	repository_identity?: string | null;
	latest_session_at: string | null;
	resolved_scope_id: string;
	resolution_reason: ScopeResolutionReason;
	mapping_id: number | null;
	matched_pattern: string | null;
	suggested_scope_id: string | null;
	suggestion_reason: string | null;
	suggestion_signal: WorkspaceIdentitySource | null;
	guardrail_warnings: ProjectScopeGuardrailWarning[];
	read_only: boolean;
	read_only_reason: "peer_received" | null;
	origin_devices?: Array<{ device_id: string }>;
}

export type ProjectScopeInventoryStatus =
	| "empty"
	| "explicitly_mapped"
	| "legacy_review"
	| "local_only"
	| "needs_attention"
	| "received"
	| "suggested"
	| "unmapped"
	| "unnamed";

export interface ProjectScopeInventoryProject extends ProjectScopeCandidate {
	/**
	 * Whether another entry on this device has the same name. Sharing stays unavailable for
	 * such an entry, as before, even when its row needs no review.
	 */
	ambiguous_name?: boolean;
	/**
	 * The row this entry belongs to, computed against every entry in the inventory, so it does
	 * not depend on paging or filters. The UI groups rows by this key alone.
	 */
	group_key?: string;
	memory_count: number | null;
	origin_devices: Array<{ device_id: string }>;
	session_count: number;
	statuses: ProjectScopeInventoryStatus[];
	worktrees: ProjectScopeInventoryWorktree[];
}

export interface ProjectScopeInventoryWorktree {
	cwd: string;
	latest_session_at: string | null;
	memory_count: number;
	session_count: number;
}

export interface ProjectScopeInventoryOptions {
	repositoryIdentitySnapshot?: RepositoryIdentitySnapshot;
	identitySource?: string | null;
	/**
	 * When false, leaves out Projects with no memories that `pruneEmptyProjects` can hide.
	 * Defaults to true so lookups by identity still see every Project.
	 */
	includeEmpty?: boolean;
	limit?: number;
	offset?: number;
	query?: string | null;
	scopeId?: string | null;
	status?: string | null;
}

export interface ProjectScopeInventoryResult {
	projects: ProjectScopeInventoryProject[];
	total: number;
	limit: number;
	offset: number;
	has_more: boolean;
	/** Empty Projects that matched the other filters but were left out by `includeEmpty: false`. */
	hidden_empty_count: number;
	/** Entries without a usable Project name left out by `includeEmpty: false`. */
	hidden_unnamed_count: number;
}

interface ProjectScopeSuggestion {
	scopeId: string;
	reason: string;
	signal: WorkspaceIdentitySource;
}

export interface UpsertProjectScopeMappingInput {
	canWriteScope?: (scopeId: string | null) => boolean;
	deviceId?: string | null;
	id?: number | null;
	workspace_identity?: string | null;
	project_pattern?: string | null;
	scope_id: string;
	priority?: number | null;
	source?: string | null;
}

export interface ProjectScopeMappingChangeGuardrailAnalysis {
	existing_mapping: ProjectScopeSettingsMapping | null;
	requested_scope_id: string;
	requested_workspace_identity: string | null;
	requested_project_pattern: string | null;
	warnings: ProjectScopeGuardrailWarning[];
}

const PEER_RECEIVED_WORKSPACE_IDENTITY_PREFIX = "peer-received:";

export interface ReassignProjectScopeInventoryProjectResult {
	workspace_identity: string;
	project: string;
	previous_projects: string[];
	moved_session_count: number;
	moved_memory_count: number;
}

interface ProjectScopeCandidateRow {
	id: number;
	inventory_source?: "local" | "peer_received" | null;
	started_at: string | null;
	cwd: string | null;
	project: string | null;
	git_remote: string | null;
	git_branch: string | null;
	metadata_json?: string | null;
	repository_identity?: string | null;
	workspace_id: string | null;
	origin_devices?: Array<{ device_id: string }>;
	memory_count?: number | null;
	session_count?: number | null;
}

type ProjectScopeCandidateWithOrigins = ProjectScopeCandidate & {
	origin_devices: Array<{ device_id: string }>;
};

function clean(value: string | null | undefined): string | null {
	const trimmed = value?.trim();
	return trimmed ? trimmed : null;
}

function originDevicesForCandidate(row: ProjectScopeCandidateRow): Array<{ device_id: string }> {
	if (row.inventory_source !== "peer_received") return [];
	return [...new Set((row.origin_devices ?? []).map((device) => device.device_id))]
		.toSorted((left, right) => left.localeCompare(right))
		.map((deviceId) => ({ device_id: deviceId }));
}

function explicitRepositoryIdentityForRow(row: ProjectScopeCandidateRow): string | null {
	return normalizeRepositoryWorkspaceIdentity(
		cleanProjectIdentity(row.repository_identity) ??
			cleanProjectIdentity(repositoryIdentityFromMetadata(row.metadata_json)),
	);
}

function repositoryIdentityForRow(row: ProjectScopeCandidateRow): string | null {
	return (
		explicitRepositoryIdentityForRow(row) ??
		normalizeRepositoryWorkspaceIdentity(cleanProjectIdentity(row.git_remote))
	);
}

function workspaceIdentityForRow(row: ProjectScopeCandidateRow) {
	return canonicalWorkspaceIdentity({
		gitRemote: row.git_remote,
		gitBranch: row.git_branch,
		repositoryIdentity: explicitRepositoryIdentityForRow(row),
		cwd: row.cwd,
		project: row.project,
		workspaceId: row.workspace_id,
	});
}

function identifyRepositoryRow(
	row: ProjectScopeCandidateRow,
	repositoryIdentityByCwd: Map<string, string>,
): ProjectScopeCandidateRow {
	const discoveredRepositoryIdentity = explicitRepositoryIdentityForRow(row);
	const cwd = normalizeRepositoryWorkspaceIdentity(row.cwd);
	const explicitRemote = cleanProjectIdentity(row.git_remote);
	const ambiguousWorkspace = Boolean(
		cwd &&
			hasRecordedRepositoryWorkspace(repositoryIdentityByCwd, cwd) &&
			!repositoryIdentityByCwd.has(cwd),
	);
	if (discoveredRepositoryIdentity && cwd && !ambiguousWorkspace) {
		repositoryIdentityByCwd.set(cwd, discoveredRepositoryIdentity);
	}
	return {
		...row,
		repository_identity:
			discoveredRepositoryIdentity ??
			(!explicitRemote && cwd && !ambiguousWorkspace
				? (repositoryIdentityByCwd.get(cwd) ?? null)
				: null),
	};
}

function repositoryIdentitiesByCwd(
	db: Database,
	_rows: ProjectScopeCandidateRow[],
	mappings: ProjectScopeSettingsMapping[] = [],
	repositoryIdentitySnapshot?: RepositoryIdentitySnapshot,
): Map<string, string> {
	return repositoryIdentitiesByWorkspace(db, {
		knownRepositoryIdentities: knownRepositoryIdentitiesForMappings(mappings),
		repositoryIdentitySnapshot,
	});
}

function knownRepositoryIdentitiesForMappings(
	mappings: ProjectScopeSettingsMapping[],
): Array<string | null> {
	return mappings.flatMap((mapping) => [mapping.workspace_identity, mapping.project_pattern]);
}

function persistMappedRepositoryIdentityEvidence(
	db: Database,
	mappings: ProjectScopeSettingsMapping[],
): void {
	const identities = repositoryIdentitiesByWorkspace(db, {
		knownRepositoryIdentities: knownRepositoryIdentitiesForMappings(mappings),
	});
	const rows = db
		.prepare(
			"SELECT id, cwd, metadata_json FROM sessions WHERE cwd IS NOT NULL AND TRIM(cwd) <> ''",
		)
		.all() as Array<{ id: number; cwd: string; metadata_json: string | null }>;
	const update = db.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?");
	for (const row of rows) {
		const cwd = normalizeRepositoryWorkspaceIdentity(row.cwd);
		const repositoryIdentity = cwd ? identities.get(cwd) : null;
		if (!repositoryIdentity) continue;
		const metadata = fromJson(row.metadata_json);
		if (cleanProjectIdentity(repositoryIdentityFromMetadata(row.metadata_json))) {
			continue;
		}
		update.run(
			toJson({ ...metadata, [REPOSITORY_IDENTITY_METADATA_KEY]: repositoryIdentity }),
			row.id,
		);
	}
}

function mergeWorktree(project: ProjectScopeInventoryProject, row: ProjectScopeCandidateRow): void {
	const cwd = cleanProjectIdentity(row.cwd);
	if (!cwd) return;
	const memoryCount = Number(row.memory_count ?? 0);
	const sessionCount = Number(row.session_count ?? 1);
	const existing = project.worktrees.find((member) => member.cwd === cwd);
	if (existing) {
		existing.memory_count += memoryCount;
		existing.session_count += sessionCount;
		return;
	}
	project.worktrees.push({
		cwd,
		latest_session_at: row.started_at,
		memory_count: memoryCount,
		session_count: sessionCount,
	});
}

function worktreesForRow(row: ProjectScopeCandidateRow): ProjectScopeInventoryWorktree[] {
	const cwd = cleanProjectIdentity(row.cwd);
	if (!cwd) return [];
	return [
		{
			cwd,
			latest_session_at: row.started_at,
			memory_count: Number(row.memory_count ?? 0),
			session_count: Number(row.session_count ?? 1),
		},
	];
}

function inventoryMergeKey(
	row: ProjectScopeCandidateRow,
	candidate: ProjectScopeCandidate,
): string {
	return `${row.inventory_source === "peer_received" ? "peer_received" : "local"}:${candidate.workspace_identity}`;
}

function normalizeWorkspaceIdentity(value: string | null | undefined): string | null {
	const cleaned = clean(value);
	if (!cleaned) return null;
	const normalized = cleaned.replaceAll("\\", "/").replace(/\/+$/, "");
	return normalized || cleaned;
}

function scopeDisplayName(scope: SharingDomainSettingsScope | undefined, scopeId: string): string {
	return scope?.label || scopeId;
}

/** Who receives the device-local Space: this device alone, or the devices paired with it. */
type LocalSpaceReach = "device" | "paired";

const UNMAPPED_PROJECT_MESSAGES: Record<LocalSpaceReach, string> = {
	device:
		"No Space matches this project, so future memories stay on this device until you assign a Space.",
	paired:
		"No Space matches this project, so future memories go to your paired devices until you assign a Space.",
};

const CONFLICTING_WORKTREES_MESSAGES: Record<LocalSpaceReach, string> = {
	device:
		"Repository worktrees resolve to conflicting Spaces. Memories stay on this device until the mappings agree.",
	paired:
		"Repository worktrees resolve to conflicting Spaces. Memories go to your paired devices until the mappings agree.",
};

/**
 * Who receives the device-local Space. `scopes` come from listSharingDomainSettingsScopes, which
 * names that Space from the same coordinator config read, so its label answers without reading
 * the config again for every candidate.
 */
function localSpaceReach(scopes: readonly SharingDomainSettingsScope[]): LocalSpaceReach {
	const local = scopes.find((scope) => scope.scope_id === LOCAL_DEFAULT_SCOPE_ID);
	const staysOnDevice = local
		? local.label === THIS_DEVICE_ONLY_SPACE_LABEL
		: deviceCoordinatorConfigured();
	return staysOnDevice ? "device" : "paired";
}

function scopeLookup(
	scopes: SharingDomainSettingsScope[],
): Map<string, SharingDomainSettingsScope> {
	return new Map(scopes.map((scope) => [scope.scope_id, scope]));
}

function isOrgLikeScope(scope: SharingDomainSettingsScope | undefined): boolean {
	if (!scope || scope.scope_id === LOCAL_DEFAULT_SCOPE_ID) return false;
	if (scope.authority_type !== "local") return true;
	return scope.kind === "team" || scope.kind === "org" || scope.kind === "client";
}

function tokenSet(value: string | null | undefined): Set<string> {
	const normalized = clean(value)?.toLowerCase() ?? "";
	return new Set(normalized.match(/[a-z0-9][a-z0-9-]{1,}/g) ?? []);
}

function scopeSuggestionTokens(scope: SharingDomainSettingsScope): {
	generic: string[];
	specific: string[];
} {
	const ignored = new Set(["domain", "sharing", "devices", "scope", "team", "org", "local"]);
	const generic = new Set(["client", "dev", "oss", "personal", "work"]);
	const tokens = [...tokenSet(`${scope.scope_id} ${scope.label}`)].filter(
		(token) => !ignored.has(token),
	);
	return {
		generic: tokens.filter((token) => generic.has(token)),
		specific: tokens.filter((token) => !generic.has(token)),
	};
}

function signalTexts(
	project: Pick<ProjectScopeCandidate, "git_remote" | "cwd" | "workspace_identity">,
): Array<{ signal: WorkspaceIdentitySource; text: string }> {
	const signals: Array<{ signal: WorkspaceIdentitySource; text: string }> = [];
	if (project.git_remote) signals.push({ signal: "git_remote", text: project.git_remote });
	if (project.cwd) signals.push({ signal: "cwd", text: project.cwd });
	signals.push({ signal: "workspace_id", text: project.workspace_identity });
	return signals;
}

function suggestProjectScope(
	project: Pick<
		ProjectScopeCandidate,
		"git_remote" | "cwd" | "workspace_identity" | "resolved_scope_id" | "resolution_reason"
	>,
	scopes: SharingDomainSettingsScope[],
): ProjectScopeSuggestion | null {
	if (project.resolution_reason !== "local_default") return null;
	if (project.workspace_identity.startsWith("unmapped:")) return null;
	for (const signal of signalTexts(project)) {
		const signalTokens = tokenSet(signal.text);
		const candidates = scopes
			.filter(
				(scope) =>
					scope.scope_id !== LOCAL_DEFAULT_SCOPE_ID &&
					scope.scope_id !== LEGACY_SHARED_REVIEW_SCOPE_ID &&
					scope.status === "active",
			)
			.flatMap((scope) => {
				const tokens = scopeSuggestionTokens(scope);
				const specificMatches = tokens.specific.filter((token) => signalTokens.has(token));
				const genericMatches = tokens.generic.filter(
					(token) => token === "personal" && signalTokens.has(token) && scope.kind === token,
				);
				if (specificMatches.length === 0 && genericMatches.length === 0) return [];
				return [
					{
						scope,
						matches: [...specificMatches, ...genericMatches],
						score: specificMatches.length * 10 + genericMatches.length,
					},
				];
			})
			.toSorted((left, right) => right.score - left.score);
		const [best, second] = candidates;
		if (!best) continue;
		if (second && second.score === best.score) continue;
		const scopeName = scopeDisplayName(best.scope, best.scope.scope_id);
		const signalName = signal.signal === "git_remote" ? "git remote" : signal.signal;
		return {
			scopeId: best.scope.scope_id,
			reason: `${scopeName} is suggested because the ${signalName} contains ${best.matches.join(
				", ",
			)}. Confirm before mapping; this does not grant peer access.`,
			signal: signal.signal,
		};
	}
	return null;
}

function hasWildcard(value: string): boolean {
	return /[*?]/.test(value);
}

function prefixBeforeWildcard(value: string): string {
	const index = value.search(/[*?]/);
	return (index >= 0 ? value.slice(0, index) : value).replace(/\/+$/, "");
}

function isHomeDirectoryRootPattern(pattern: string): boolean {
	const prefix = prefixBeforeWildcard(pattern.replaceAll("\\", "/"));
	return (
		prefix === "~" ||
		/^\/Users\/[^/]+$/i.test(prefix) ||
		/^\/home\/[^/]+$/i.test(prefix) ||
		/^\/var\/home\/[^/]+$/i.test(prefix) ||
		/^[A-Z]:\/Users\/[^/]+$/i.test(prefix)
	);
}

function guardrailConfirmationToken(warning: ProjectScopeGuardrailWarning): string {
	const payload = JSON.stringify({
		// Absent for a warning that states no access change, which keeps its token as it was.
		access_changes: warning.access_changes?.map(spaceAccessChangeFacts),
		code: warning.code,
		conflict_state: warning.conflict_state ?? null,
		mapping_id: warning.mapping_id ?? null,
		project_pattern: warning.project_pattern ?? null,
		previous_scope_id: warning.previous_scope_id ?? null,
		related_workspace_identities: warning.related_workspace_identities?.toSorted() ?? [],
		scope_id: warning.scope_id ?? null,
		workspace_identity: warning.workspace_identity ?? null,
	});
	return `psg_${createHash("sha256").update(payload).digest("hex").slice(0, 32)}`;
}

function withGuardrailConfirmationToken(
	warning: ProjectScopeGuardrailWarning,
): ProjectScopeGuardrailWarning {
	if (!warning.requires_confirmation) return warning;
	return { ...warning, confirmation_token: guardrailConfirmationToken(warning) };
}

function projectScopeMappingGuardrailWarnings(
	mapping: Pick<
		ProjectScopeSettingsMapping,
		"id" | "workspace_identity" | "project_pattern" | "scope_id"
	>,
	scopesById: Map<string, SharingDomainSettingsScope>,
): ProjectScopeGuardrailWarning[] {
	if (mapping.workspace_identity) return [];
	const pattern = normalizeWorkspaceIdentity(mapping.project_pattern) ?? mapping.project_pattern;
	const scope = scopesById.get(mapping.scope_id);
	if (!isOrgLikeScope(scope)) return [];
	const scopeName = scopeDisplayName(scope, mapping.scope_id);
	const warnings: ProjectScopeGuardrailWarning[] = [];
	if (hasWildcard(pattern)) {
		warnings.push({
			code: "broad_org_domain_pattern",
			severity: "warning",
			message: `Wildcard project pattern ${pattern} can catch multiple projects. Review before attaching it to ${scopeName}.`,
			requires_confirmation: true,
			scope_id: mapping.scope_id,
			mapping_id: mapping.id ?? null,
			project_pattern: mapping.project_pattern,
		});
	}
	if (isHomeDirectoryRootPattern(pattern)) {
		warnings.push({
			code: "home_directory_org_domain_pattern",
			severity: "warning",
			message: `Home-directory project pattern ${pattern} can mix personal and work projects. Review before attaching it to ${scopeName}.`,
			requires_confirmation: true,
			scope_id: mapping.scope_id,
			mapping_id: mapping.id ?? null,
			project_pattern: mapping.project_pattern,
		});
	}
	return warnings.map(withGuardrailConfirmationToken);
}

function projectNameKey(project: ProjectScopeCandidate): string {
	return (
		clean(project.project) ??
		clean(project.display_project) ??
		project.workspace_identity
	).toLowerCase();
}

function candidateCollisionMap(
	candidates: ProjectScopeCandidate[],
): Map<string, ProjectScopeCandidate[]> {
	const groups = new Map<string, ProjectScopeCandidate[]>();
	for (const candidate of candidates) {
		const key = projectNameKey(candidate);
		groups.set(key, [...(groups.get(key) ?? []), candidate]);
	}
	return groups;
}

function projectScopeCandidateGuardrailWarnings(
	project: ProjectScopeCandidate,
	collisions: Map<string, ProjectScopeCandidate[]>,
	localReach: LocalSpaceReach,
): ProjectScopeGuardrailWarning[] {
	const warnings: ProjectScopeGuardrailWarning[] = [];
	if (project.read_only) return warnings;
	if (project.resolution_reason === "local_default") {
		warnings.push({
			code: "unknown_project_local_only",
			severity: "info",
			message: UNMAPPED_PROJECT_MESSAGES[localReach],
			requires_confirmation: false,
			workspace_identity: project.workspace_identity,
			scope_id: LOCAL_DEFAULT_SCOPE_ID,
		});
	}
	const related = (collisions.get(projectNameKey(project)) ?? []).filter(
		(candidate) => candidate.workspace_identity !== project.workspace_identity,
	);
	if (related.length > 0) {
		warnings.push({
			code: "basename_collision_review",
			severity: "info",
			message: `Another workspace is also named ${project.display_project}. Review the git remote or path before assigning a non-local Sharing domain.`,
			requires_confirmation: true,
			workspace_identity: project.workspace_identity,
			related_workspace_identities: related.map((candidate) => candidate.workspace_identity),
			related_projects: related.map((candidate) => candidate.display_project),
		});
	}
	return warnings.map(withGuardrailConfirmationToken);
}

function withCandidateGuardrails<T extends ProjectScopeCandidate>(
	candidates: T[],
	scopes: readonly SharingDomainSettingsScope[],
): T[] {
	const collisions = candidateCollisionMap(candidates);
	const localReach = localSpaceReach(scopes);
	return candidates.map((candidate) => ({
		...candidate,
		guardrail_warnings: dedupeGuardrailWarnings([
			...candidate.guardrail_warnings,
			...projectScopeCandidateGuardrailWarnings(candidate, collisions, localReach),
		]),
	}));
}

function markConflictingRepositoryScopes(project: ProjectScopeInventoryProject): void {
	project.resolved_scope_id = LOCAL_DEFAULT_SCOPE_ID;
	project.resolution_reason = "local_default";
	project.mapping_id = null;
	project.matched_pattern = null;
	project.suggested_scope_id = null;
	project.suggestion_reason = null;
	project.suggestion_signal = null;
	if (
		project.guardrail_warnings.some((warning) => warning.code === "conflicting_repository_mappings")
	) {
		return;
	}
	project.guardrail_warnings.push(
		withGuardrailConfirmationToken({
			code: "conflicting_repository_mappings",
			severity: "warning",
			message:
				"Linked checkouts map this repository to different Sharing domains. Resolve the conflicting mappings before sharing this Project.",
			requires_confirmation: true,
			workspace_identity: project.workspace_identity,
		}),
	);
}

function mergeInventoryProject(
	existing: ProjectScopeInventoryProject,
	candidate: ProjectScopeCandidate,
	row: ProjectScopeCandidateRow,
	readOnly: boolean,
): void {
	if (!readOnly && existing.resolved_scope_id !== candidate.resolved_scope_id) {
		markConflictingRepositoryScopes(existing);
	}
	existing.memory_count = (existing.memory_count ?? 0) + Number(row.memory_count ?? 0);
	existing.session_count += Number(row.session_count ?? 1);
	mergeWorktree(existing, row);
	if (readOnly) return;
	existing.read_only = false;
	existing.read_only_reason = null;
}

function inventoryStatuses(
	project: ProjectScopeCandidate & { memory_count: number | null },
): ProjectScopeInventoryStatus[] {
	const statuses = new Set<ProjectScopeInventoryStatus>();
	if (project.read_only) return ["received"];
	if (project.memory_count === 0) statuses.add("empty");
	if (!project.read_only && project.resolved_scope_id === LOCAL_DEFAULT_SCOPE_ID) {
		statuses.add("local_only");
	}
	if (project.resolved_scope_id === LEGACY_SHARED_REVIEW_SCOPE_ID) statuses.add("legacy_review");
	if (project.identity_source === "unmapped") statuses.add("unmapped");
	if (project.suggested_scope_id && project.suggested_scope_id !== project.resolved_scope_id) {
		statuses.add("suggested");
	}
	if (project.mapping_id != null) statuses.add("explicitly_mapped");
	if (hasWarningGuardrail(project)) statuses.add("needs_attention");
	if (isUnusableProjectName(project)) statuses.add("unnamed");
	return [...statuses].sort();
}

function hasWarningGuardrail(project: ProjectScopeCandidate): boolean {
	return (project.guardrail_warnings ?? []).some((warning) => warning.severity === "warning");
}

// The Projects table titles these Projects "No project" (projectHeading in
// packages/ui/src/tabs/projects/project-view.ts). Keep both copies of the label and
// the condition in step so searching for the visible title finds the row.
const UNNAMED_PROJECT_LABEL = "No project";

function isUnnamedWorkspaceProject(project: ProjectScopeInventoryProject): boolean {
	return (
		!project.project &&
		project.identity_source === "workspace_id" &&
		project.display_project === project.workspace_identity
	);
}

function projectMatchesInventoryQuery(
	project: ProjectScopeInventoryProject,
	query: string | null | undefined,
): boolean {
	const normalized = clean(query)?.toLowerCase();
	if (!normalized) return true;
	return [
		isUnnamedWorkspaceProject(project) ? UNNAMED_PROJECT_LABEL : null,
		project.display_project,
		project.project,
		project.cwd,
		project.git_remote,
		project.git_branch,
		project.workspace_identity,
		project.resolved_scope_id,
		project.suggested_scope_id,
		...project.worktrees.map((worktree) => worktree.cwd),
	]
		.filter((value): value is string => typeof value === "string" && value.length > 0)
		.some((value) => value.toLowerCase().includes(normalized));
}

function repositoryConflictWarnings(
	conflicting: boolean,
	workspaceIdentity: string,
	localReach: LocalSpaceReach,
): ProjectScopeGuardrailWarning[] {
	if (!conflicting) return [];
	return [
		{
			code: "conflicting_repository_mappings",
			severity: "warning",
			message: CONFLICTING_WORKTREES_MESSAGES[localReach],
			requires_confirmation: true,
			workspace_identity: workspaceIdentity,
		},
	];
}

function buildProjectScopeCandidate(
	row: ProjectScopeCandidateRow,
	mappings: ProjectScopeSettingsMapping[],
	scopes: SharingDomainSettingsScope[],
	options: {
		ambiguousRepositoryWorkspace?: boolean;
		conflictingRepositoryMappings?: boolean;
	} = {},
): ProjectScopeCandidateWithOrigins {
	const project = cleanProjectIdentity(row.project);
	const cwd = cleanProjectIdentity(row.cwd);
	const gitRemote = cleanProjectIdentity(row.git_remote);
	const gitBranch = cleanProjectIdentity(row.git_branch);
	const repositoryIdentity = repositoryIdentityForRow(row);
	const identity = workspaceIdentityForRow(row);
	const conflicting = options.conflictingRepositoryMappings === true;
	const ambiguousWorkspace = options.ambiguousRepositoryWorkspace === true;
	const resolution = resolveProjectScope({
		allowRepositoryCwdFallback: !ambiguousWorkspace && !conflicting,
		gitRemote: row.git_remote,
		gitBranch: row.git_branch,
		repositoryIdentity,
		cwd: row.cwd,
		project: row.project,
		workspaceId: row.workspace_id,
		mappings: conflicting ? [] : mappings,
	});
	const baseCandidate = {
		workspace_identity: identity.value,
		identity_source: identity.source,
		display_project: identity.displayProject ?? project ?? cwd ?? identity.value,
		project,
		cwd,
		git_remote: gitRemote,
		git_branch: gitBranch,
		repository_identity: repositoryIdentity,
		latest_session_at: row.started_at,
		resolved_scope_id: resolution.scopeId,
		resolution_reason: resolution.reason,
		mapping_id: resolution.mapping?.id ?? null,
		matched_pattern: resolution.matchedPattern,
		read_only: false,
		read_only_reason: null,
		origin_devices: originDevicesForCandidate(row),
		suggested_scope_id: null,
		suggestion_reason: null,
		suggestion_signal: null,
		guardrail_warnings: repositoryConflictWarnings(
			conflicting,
			identity.value,
			localSpaceReach(scopes),
		),
	} satisfies ProjectScopeCandidateWithOrigins;
	if (conflicting) return baseCandidate;
	const suggestion = suggestProjectScope(baseCandidate, scopes);
	return {
		...baseCandidate,
		suggested_scope_id: suggestion?.scopeId ?? null,
		suggestion_reason: suggestion?.reason ?? null,
		suggestion_signal: suggestion?.signal ?? null,
	};
}

function buildConflictAwareCandidate(
	row: ProjectScopeCandidateRow,
	mappings: ProjectScopeSettingsMapping[],
	scopes: SharingDomainSettingsScope[],
	repositoryIdentities: ReadonlyMap<string, string>,
	conflictsByRepository?: Map<string, boolean>,
): ProjectScopeCandidateWithOrigins {
	const repositoryIdentity = repositoryIdentityForRow(row);
	const cwd = normalizeRepositoryWorkspaceIdentity(row.cwd);
	const ambiguousWorkspace = Boolean(
		cwd &&
			hasRecordedRepositoryWorkspace(repositoryIdentities, cwd) &&
			!repositoryIdentities.has(cwd),
	);
	let conflicting = false;
	if (repositoryIdentity) {
		if (conflictsByRepository?.has(repositoryIdentity)) {
			conflicting = conflictsByRepository.get(repositoryIdentity) ?? false;
		} else {
			conflicting = hasConflictingRepositoryMappings(
				mappings,
				repositoryIdentities,
				repositoryIdentity,
			);
			conflictsByRepository?.set(repositoryIdentity, conflicting);
		}
	}
	const unresolvedAmbiguousWorkspace = ambiguousWorkspace && !repositoryIdentity;
	return buildProjectScopeCandidate(row, unresolvedAmbiguousWorkspace ? [] : mappings, scopes, {
		ambiguousRepositoryWorkspace: ambiguousWorkspace,
		conflictingRepositoryMappings: conflicting,
	});
}

function dedupeGuardrailWarnings(
	warnings: ProjectScopeGuardrailWarning[],
): ProjectScopeGuardrailWarning[] {
	const seen = new Set<string>();
	return warnings
		.filter((warning) => {
			const key = [
				warning.code,
				warning.scope_id ?? "",
				warning.workspace_identity ?? "",
				warning.project_pattern ?? "",
				warning.related_workspace_identities?.join("|") ?? "",
			].join("\0");
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.map(withGuardrailConfirmationToken);
}

function assertCanonicalPattern(workspaceIdentity: string | null, projectPattern: string): void {
	if (workspaceIdentity) return;
	if (/[\\/:]/.test(projectPattern)) return;
	if (/[*?]/.test(projectPattern) && /[\\/:]/.test(projectPattern.replace(/[*?]/g, ""))) return;
	throw new Error("project_pattern must use a canonical path, remote, or workspace pattern");
}

function rowToScope(
	row: Record<string, unknown>,
	options: { coordinatorConfigured: boolean },
): SharingDomainSettingsScope {
	const scopeId = String(row.scope_id ?? "");
	return {
		scope_id: scopeId,
		label: spaceDisplayLabel({ scopeId, label: String(row.label ?? "") }, options),
		kind: String(row.kind ?? "user"),
		authority_type: String(row.authority_type ?? "local"),
		coordinator_id: clean(row.coordinator_id as string | null | undefined),
		group_id: clean(row.group_id as string | null | undefined),
		membership_epoch: Number(row.membership_epoch ?? 0),
		status: String(row.status ?? "active"),
		updated_at: String(row.updated_at ?? ""),
	};
}

function rowToMapping(row: Record<string, unknown>): ProjectScopeSettingsMapping {
	return {
		id: Number(row.id ?? 0),
		workspace_identity: normalizeWorkspaceIdentity(
			row.workspace_identity as string | null | undefined,
		),
		project_pattern: String(row.project_pattern ?? ""),
		scope_id: String(row.scope_id ?? ""),
		priority: Number(row.priority ?? 0),
		source: String(row.source ?? "user"),
		created_at: String(row.created_at ?? ""),
		updated_at: String(row.updated_at ?? ""),
		guardrail_warnings: [],
	};
}

/** Active Spaces, each with the label users see. */
export function listSharingDomainSettingsScopes(db: Database): SharingDomainSettingsScope[] {
	ensureScopeBackfillScopes(db);
	const labelOptions = { coordinatorConfigured: deviceCoordinatorConfigured() };
	return db
		.prepare(
			`SELECT scope_id, label, kind, authority_type, coordinator_id, group_id,
				membership_epoch, status, updated_at
			 FROM replication_scopes
			 WHERE status = 'active'
			 ORDER BY CASE WHEN scope_id = ? THEN 0 ELSE 1 END, label COLLATE NOCASE, scope_id`,
		)
		.all(LOCAL_DEFAULT_SCOPE_ID)
		.map((row) => rowToScope(row as Record<string, unknown>, labelOptions));
}

export function listProjectScopeSettingsMappings(db: Database): ProjectScopeSettingsMapping[] {
	ensureScopeBackfillScopes(db);
	return listProjectScopeSettingsMappingsForScopes(db, listSharingDomainSettingsScopes(db));
}

function listProjectScopeSettingsMappingsForScopes(
	db: Database,
	scopes: SharingDomainSettingsScope[],
): ProjectScopeSettingsMapping[] {
	const scopesById = scopeLookup(scopes);
	return db
		.prepare(
			`SELECT id, workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 FROM project_scope_mappings
			 ORDER BY priority DESC, updated_at DESC, id DESC`,
		)
		.all()
		.map((row) => {
			const mapping = rowToMapping(row as Record<string, unknown>);
			return {
				...mapping,
				guardrail_warnings: projectScopeMappingGuardrailWarnings(mapping, scopesById),
			};
		});
}

/** Without their Spaces, which only label warnings: listing those can create the system Spaces. */
function readStoredMappings(db: Database): ProjectScopeSettingsMapping[] {
	return listProjectScopeSettingsMappingsForScopes(db, []);
}

function getProjectScopeSettingsMappingById(
	db: Database,
	id: number,
): ProjectScopeSettingsMapping | null {
	const row = db
		.prepare(
			`SELECT id, workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 FROM project_scope_mappings
			 WHERE id = ?
			 LIMIT 1`,
		)
		.get(id) as Record<string, unknown> | undefined;
	return row ? rowToMapping(row) : null;
}

function assertActiveScope(db: Database, scopeId: string): void {
	if (scopeId === LEGACY_SHARED_REVIEW_SCOPE_ID) {
		throw new Error("legacy-shared-review is a review bucket, not an assignable Sharing domain");
	}
	const row = db
		.prepare("SELECT 1 FROM replication_scopes WHERE scope_id = ? AND status = 'active' LIMIT 1")
		.get(scopeId);
	if (!row) throw new Error(`scope_id ${scopeId} is not an active Sharing domain`);
}

interface ProjectScopeMappingDraft {
	deviceId: string | null;
	existing: ProjectScopeSettingsMapping | null;
	mappingId: number | null;
	workspaceIdentity: string | null;
	projectPattern: string | null;
	scopeId: string;
	priority: number;
	source: string;
}

function projectScopeMappingById(
	db: Database,
	mappings: ProjectScopeSettingsMapping[] | undefined,
	id: number | null,
): ProjectScopeSettingsMapping | null {
	if (!id || !Number.isInteger(id)) return null;
	if (mappings) return mappings.find((mapping) => mapping.id === id) ?? null;
	return getProjectScopeSettingsMappingById(db, id);
}

function projectScopeMappingByWorkspace(
	db: Database,
	mappings: ProjectScopeSettingsMapping[] | undefined,
	workspaceIdentity: string | null,
): ProjectScopeSettingsMapping | null {
	if (!workspaceIdentity) return null;
	return (
		(mappings ?? readStoredMappings(db)).find(
			(mapping) =>
				normalizeRepositoryWorkspaceIdentity(mapping.workspace_identity) === workspaceIdentity,
		) ?? null
	);
}

function resolveProjectScopeMappingDraft(
	db: Database,
	input: UpsertProjectScopeMappingInput,
	mappings?: ProjectScopeSettingsMapping[],
): ProjectScopeMappingDraft {
	const id = input.id == null ? null : Number(input.id);
	if (id != null && (!Number.isSafeInteger(id) || id <= 0)) {
		throw new Error("id must be a positive integer");
	}
	const byId = projectScopeMappingById(db, mappings, id);
	const workspaceIdentity =
		normalizeWorkspaceIdentity(input.workspace_identity) ?? byId?.workspace_identity ?? null;
	const byWorkspace = projectScopeMappingByWorkspace(db, mappings, workspaceIdentity);
	const existing = byId ?? byWorkspace;
	const projectPattern =
		clean(input.project_pattern) ?? existing?.project_pattern ?? workspaceIdentity;
	const priority = input.priority == null ? (existing?.priority ?? 0) : Number(input.priority);
	return {
		deviceId: clean(input.deviceId),
		existing,
		mappingId: existing?.id ?? null,
		workspaceIdentity,
		projectPattern,
		scopeId: clean(input.scope_id) ?? "",
		priority,
		source: clean(input.source) ?? "user",
	};
}

/**
 * Whether saving these mappings can only narrow who receives Projects: every
 * target is local-only, and no existing mapping changes what it matches or its
 * precedence, because that could let the Projects it covered fall through to a
 * broader shared mapping. Input the route would reject passes through unchanged.
 */
export function projectScopeMappingSavesOnlyNarrow(
	db: Database,
	inputs: UpsertProjectScopeMappingInput[],
): boolean {
	return inputs.every((input) => {
		if (clean(input.scope_id) !== LOCAL_DEFAULT_SCOPE_ID) return false;
		let draft: ProjectScopeMappingDraft;
		try {
			draft = resolveProjectScopeMappingDraft(db, input);
		} catch {
			return true;
		}
		const existing = draft.existing;
		return (
			!existing ||
			(existing.workspace_identity === draft.workspaceIdentity &&
				existing.project_pattern === draft.projectPattern &&
				existing.priority === draft.priority)
		);
	});
}

interface SourceOwnedMemoryScopeRow {
	id: number;
	import_key: string | null;
	rev: number | null;
	scope_id: string | null;
	metadata_json: string | null;
	session_metadata_json: string | null;
	workspace_id: string | null;
	cwd: string | null;
	git_branch: string | null;
	git_remote: string | null;
	project: string | null;
}

type PreviewMemoryScopeRow = Pick<
	SourceOwnedMemoryScopeRow,
	| "id"
	| "scope_id"
	| "workspace_id"
	| "session_metadata_json"
	| "cwd"
	| "git_branch"
	| "git_remote"
	| "project"
> & { session_id: number; memory_metadata_json: string | null } & Omit<
		MemoryReachColumns,
		"workspace_id" | "metadata_json"
	>;

function resolveSourceOwnedMemoryScope(
	row: PreviewMemoryScopeRow | SourceOwnedMemoryScopeRow,
	mappings: ProjectScopeSettingsMapping[],
	repositoryIdentities: ReadonlyMap<string, string>,
	conflictsByRepository: Map<string, boolean>,
	repositoryIdentity = repositoryIdentityForWorkspace(repositoryIdentities, {
		cwd: row.cwd,
		gitRemote: row.git_remote,
		metadataJson: row.session_metadata_json,
	}),
) {
	const cwd = normalizeRepositoryWorkspaceIdentity(row.cwd);
	const ambiguousWorkspace = Boolean(
		cwd &&
			hasRecordedRepositoryWorkspace(repositoryIdentities, cwd) &&
			!repositoryIdentities.has(cwd),
	);
	let conflicting = false;
	if (repositoryIdentity) {
		const cached = conflictsByRepository.get(repositoryIdentity);
		if (cached == null) {
			conflicting = hasConflictingRepositoryMappings(
				mappings,
				repositoryIdentities,
				repositoryIdentity,
			);
			conflictsByRepository.set(repositoryIdentity, conflicting);
		} else {
			conflicting = cached;
		}
	}
	const unresolvedAmbiguousWorkspace = ambiguousWorkspace && !repositoryIdentity;
	return resolveProjectScope({
		allowRepositoryCwdFallback: !ambiguousWorkspace && !conflicting,
		gitBranch: row.git_branch,
		gitRemote: row.git_remote,
		repositoryIdentity,
		cwd: row.cwd,
		project: row.project,
		workspaceId: row.workspace_id,
		mappings: conflicting || unresolvedAmbiguousWorkspace ? [] : mappings,
	});
}

function sourceOwnedMemoryScopeQuery(deviceId: string) {
	return {
		fromAndWhere: `FROM memory_items mi
			 JOIN sessions s ON s.id = mi.session_id
			 WHERE mi.active = 1
			   AND (mi.origin_device_id IS NULL OR TRIM(mi.origin_device_id) = '' OR mi.origin_device_id = ?)
			   AND (s.cwd IS NULL OR substr(s.cwd, 1, length(?)) <> ?)`,
		bindings: [deviceId, SYNC_BOOTSTRAP_CWD_PREFIX, SYNC_BOOTSTRAP_CWD_PREFIX] as const,
	};
}

function sourceOwnedMemoryRowsForScopePropagation(
	db: Database,
	deviceId: string,
): SourceOwnedMemoryScopeRow[] {
	const source = sourceOwnedMemoryScopeQuery(deviceId);
	return db
		.prepare(
			`SELECT
				mi.id,
				mi.import_key,
				mi.rev,
				mi.scope_id,
				mi.metadata_json,
				mi.workspace_id,
				s.metadata_json AS session_metadata_json,
				s.cwd,
				s.git_branch,
				s.git_remote,
				s.project
			 ${source.fromAndWhere}`,
		)
		.all(...source.bindings) as SourceOwnedMemoryScopeRow[];
}

function recordSourceOwnedMemoryScopeMove(
	db: Database,
	row: SourceOwnedMemoryScopeRow,
	input: {
		deviceId: string;
		mappingId: number;
		newScopeId: string;
		now: string;
		oldScopeId: string;
		canWriteScope?: (scopeId: string | null) => boolean;
	},
): void {
	assertScopeWritesAllowed([input.oldScopeId, input.newScopeId], input.canWriteScope);
	recordOwnMemoryScopeMove(db, row, {
		...input,
		reason: {
			key: "last_project_scope_mapping",
			value: {
				mapping_id: input.mappingId,
				old_scope_id: input.oldScopeId,
				new_scope_id: input.newScopeId,
				updated_at: input.now,
			},
		},
	});
}

/**
 * Refiles a memory this device wrote into another Space, as Save Space does: a delete in the old
 * Space, an upsert in the new one, and an access cleanup for the old Space's copies. `reason` is
 * kept in the memory's metadata under its key.
 *
 * A memory written before this device had a sync identity is claimed first, so both ops carry
 * this device's ID. Recipients that stored "local" would refuse this device's later cleanup of
 * the copy, and it would survive a revoke. Call it inside the write transaction.
 */
export function recordOwnMemoryScopeMove(
	db: Database,
	row: Pick<SourceOwnedMemoryScopeRow, "id" | "import_key" | "rev" | "metadata_json">,
	input: {
		deviceId: string;
		oldScopeId: string;
		newScopeId: string;
		now: string;
		reason: { key: string; value: Record<string, unknown> };
	},
): void {
	const oldRev = Number(row.rev ?? 0);
	const tombstoneRev = oldRev + 1;
	const upsertRev = oldRev + 2;
	claimLocalOrigin(db, row.id, input.deviceId);
	const metadata = fromJson(row.metadata_json);
	metadata.clock_device_id = input.deviceId;
	metadata[input.reason.key] = input.reason.value;
	db.prepare(
		`UPDATE memory_items SET scope_id = ?, updated_at = ?, metadata_json = ?, rev = ? WHERE id = ?`,
	).run(input.newScopeId, input.now, toJson(metadata), upsertRev, row.id);
	for (const [opType, scopeId, clockRev] of [
		["delete", input.oldScopeId, tombstoneRev],
		["upsert", input.newScopeId, upsertRev],
	] as const) {
		recordReplicationOp(db, {
			memoryId: row.id,
			opType,
			deviceId: input.deviceId,
			scopeId,
			clockRev,
			clockUpdatedAt: input.now,
			clockDeviceId: input.deviceId,
			createdAt: input.now,
		});
	}
	if (!row.import_key) return;
	recordAccessCleanupOp(db, {
		importKey: row.import_key,
		deviceId: input.deviceId,
		cleanupScopeId: input.oldScopeId,
		clockRev: tombstoneRev,
		clockUpdatedAt: input.now,
		clockDeviceId: input.deviceId,
		createdAt: input.now,
		reason: "project_scope_reassignment",
	});
}

function mappingChangeAffectsSourceOwnedMemory(
	mappingIds: ReadonlySet<number>,
	repositoryIdentity: string | null,
	previousResolution: ReturnType<typeof resolveProjectScope>,
	resolution: ReturnType<typeof resolveProjectScope>,
	previousConflicts: ReadonlyMap<string, boolean>,
	conflicts: ReadonlyMap<string, boolean>,
): boolean {
	if (repositoryIdentity) {
		if (previousConflicts.get(repositoryIdentity) || conflicts.get(repositoryIdentity)) return true;
	}
	return (
		(previousResolution.mapping?.id != null && mappingIds.has(previousResolution.mapping.id)) ||
		(resolution.mapping?.id != null && mappingIds.has(resolution.mapping.id))
	);
}

function changedMappingIdForScopeMove(
	changedMappings: ProjectScopeSettingsMapping[],
	previousResolution: ReturnType<typeof resolveProjectScope>,
	resolution: ReturnType<typeof resolveProjectScope>,
	fallbackMappingId: number,
): number {
	const selectedId = resolution.mapping?.id ?? previousResolution.mapping?.id;
	return changedMappings.find((mapping) => mapping.id === selectedId)?.id ?? fallbackMappingId;
}

function resolveSourceOwnedMemoryMappingTransition(
	row: SourceOwnedMemoryScopeRow,
	oldMappings: ProjectScopeSettingsMapping[],
	mappings: ProjectScopeSettingsMapping[],
	repositoryIdentities: ReadonlyMap<string, string>,
	oldConflicts: Map<string, boolean>,
	conflicts: Map<string, boolean>,
) {
	return {
		previousResolution: resolveSourceOwnedMemoryScope(
			row,
			oldMappings,
			repositoryIdentities,
			oldConflicts,
		),
		resolution: resolveSourceOwnedMemoryScope(row, mappings, repositoryIdentities, conflicts),
		repositoryIdentity: repositoryIdentityForWorkspace(repositoryIdentities, {
			cwd: row.cwd,
			gitRemote: row.git_remote,
			metadataJson: row.session_metadata_json,
		}),
	};
}

function memoryScopeBeforeMappingChange(
	db: Database,
	row: Pick<SourceOwnedMemoryScopeRow, "id">,
	oldMappings: ScopeMapping[],
): string {
	const scopeId = resolveMemoryScopeId(db, row.id, { mappings: oldMappings });
	if (!scopeId) throw new Error("memory scope could not be resolved");
	return scopeId;
}

function propagateProjectScopeMappingsToSourceOwnedMemories(
	db: Database,
	changedMappings: ProjectScopeSettingsMapping[],
	deviceId: string | null,
	previousMappings?: ProjectScopeSettingsMapping[],
	canWriteScope?: (scopeId: string | null) => boolean,
): number {
	const firstMapping = changedMappings[0];
	if (!deviceId || !firstMapping) return 0;
	const mappingIds = new Set(changedMappings.map((mapping) => mapping.id));
	const mappings = withRepositoryMappingAliases(db, listProjectScopeSettingsMappings(db));
	const oldMappings = previousMappings
		? withRepositoryMappingAliases(db, previousMappings)
		: mappings;
	const now = new Date().toISOString();
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db, {
		knownRepositoryIdentities: knownRepositoryIdentitiesForMappings([...oldMappings, ...mappings]),
	});
	const conflicts = { previous: new Map<string, boolean>(), current: new Map<string, boolean>() };
	let moved = 0;
	for (const row of sourceOwnedMemoryRowsForScopePropagation(db, deviceId)) {
		const { previousResolution, resolution, repositoryIdentity } =
			resolveSourceOwnedMemoryMappingTransition(
				row,
				oldMappings,
				mappings,
				repositoryIdentities,
				conflicts.previous,
				conflicts.current,
			);
		if (
			!mappingChangeAffectsSourceOwnedMemory(
				mappingIds,
				repositoryIdentity,
				previousResolution,
				resolution,
				conflicts.previous,
				conflicts.current,
			)
		)
			continue;
		const oldScopeId = memoryScopeBeforeMappingChange(db, row, oldMappings);
		const newScopeId = resolution.scopeId;
		if (oldScopeId === newScopeId) continue;
		recordSourceOwnedMemoryScopeMove(db, row, {
			canWriteScope,
			deviceId,
			mappingId: changedMappingIdForScopeMove(
				changedMappings,
				previousResolution,
				resolution,
				firstMapping.id,
			),
			newScopeId,
			now,
			oldScopeId,
		});
		moved += 1;
	}
	return moved;
}

function propagateProjectScopeMappingToSourceOwnedMemories(
	db: Database,
	mapping: ProjectScopeSettingsMapping,
	input: Pick<UpsertProjectScopeMappingInput, "deviceId" | "canWriteScope">,
	previousMappings?: ProjectScopeSettingsMapping[],
): number {
	return propagateProjectScopeMappingsToSourceOwnedMemories(
		db,
		[mapping],
		clean(input.deviceId),
		previousMappings,
		input.canWriteScope,
	);
}

function sourceOwnedMemoryRowsForScopePreview(db: Database, deviceId: string) {
	// Only this preview streams rows. Mutation propagation must materialize before writing.
	const source = sourceOwnedMemoryScopeQuery(deviceId);
	const rows = db.prepare(
		`SELECT mi.id, mi.session_id, mi.scope_id, mi.workspace_id,
		        mi.visibility, mi.workspace_kind, mi.actor_id,
		        mi.metadata_json AS memory_metadata_json,
		        s.metadata_json AS session_metadata_json, s.cwd, s.git_branch, s.git_remote, s.project
		 ${source.fromAndWhere}`,
	);
	return rows.iterate(...source.bindings) as Iterable<PreviewMemoryScopeRow>;
}

function previewRepositoryIdentityResolver(identities: ReadonlyMap<string, string>) {
	// Session IDs alone are insufficient if metadata changes. Keep exact inputs and derived
	// identities only for this preview, including null results and reused workspace paths.
	const repositoryBySession = new Map<
		number,
		{
			cwd: string | null;
			gitRemote: string | null;
			metadataJson: string | null;
			identity: string | null;
		}
	>();
	return (row: PreviewMemoryScopeRow): string | null => {
		let cached = repositoryBySession.get(row.session_id);
		if (
			!cached ||
			cached.cwd !== row.cwd ||
			cached.gitRemote !== row.git_remote ||
			cached.metadataJson !== row.session_metadata_json
		) {
			cached = {
				cwd: row.cwd,
				gitRemote: row.git_remote,
				metadataJson: row.session_metadata_json,
				identity: repositoryIdentityForWorkspace(identities, {
					cwd: row.cwd,
					gitRemote: row.git_remote,
					metadataJson: row.session_metadata_json,
				}),
			};
			repositoryBySession.set(row.session_id, cached);
		}
		return cached.identity;
	};
}

/** How many memories make one move, and how many of them are private. */
interface MoveCount {
	projectName: string | null | undefined;
	memoryCount: number;
	privateMemoryCount: number;
	/**
	 * False while every shared memory reaches the members of both Spaces and every
	 * private one reaches no other device in either. True when a memory breaks that,
	 * which takes a personal Space on one side of the move. The device lists of the two
	 * Spaces then do not say who receives it.
	 */
	reachDiffers: boolean;
}

/** Adds one memory that moves from `oldScopeId` to `newScopeId` to the count of that move. */
function countMove(
	changes: Map<string, MoveCount>,
	row: PreviewMemoryScopeRow,
	move: { oldScopeId: string; newScopeId: string },
): void {
	const change = JSON.stringify([move.oldScopeId, move.newScopeId]);
	const columns = { ...row, metadata_json: row.memory_metadata_json };
	const before = storedMemoryReach(columns, move.oldScopeId);
	const after = storedMemoryReach(columns, move.newScopeId);
	const membersReceive = !after.private;
	const count = changes.get(change) ?? {
		// Snapshots and the upsert recorded by this mapping change use the session Project.
		projectName: row.project,
		memoryCount: 0,
		privateMemoryCount: 0,
		reachDiffers: false,
	};
	changes.set(change, {
		projectName: sharedProjectName(count, row.project, after.private),
		memoryCount: count.memoryCount + 1,
		privateMemoryCount: count.privateMemoryCount + Number(after.private),
		reachDiffers:
			count.reachDiffers ||
			before.reachesMembers !== membersReceive ||
			after.reachesMembers !== membersReceive,
	});
}

function sharedProjectName(count: MoveCount, project: string | null, isPrivate: boolean) {
	if (isPrivate) return count.projectName;
	if (count.memoryCount === count.privateMemoryCount) return project;
	return count.projectName === project ? project : undefined;
}

function changedScopesAfterMappingTransition(
	db: Database,
	id: number,
	deviceId: string,
	oldMappings: ProjectScopeSettingsMapping[],
	newMappings: ProjectScopeSettingsMapping[],
): Map<string, MoveCount> {
	const identities = repositoryIdentitiesByWorkspace(db, {
		knownRepositoryIdentities: knownRepositoryIdentitiesForMappings([
			...oldMappings,
			...newMappings,
		]),
	});
	const oldAliases = withRepositoryMappingAliasesFromIdentities(oldMappings, identities, {
		discoverFilesystem: true,
	});
	const newAliases = withRepositoryMappingAliasesFromIdentities(newMappings, identities, {
		discoverFilesystem: true,
	});
	const oldConflicts = new Map<string, boolean>();
	const newConflicts = new Map<string, boolean>();
	// Each old and new Space pair, with how many of this device's memories make that move.
	const changes = new Map<string, MoveCount>();
	const mappingIds = new Set([id]);
	const repositoryIdentity = previewRepositoryIdentityResolver(identities);
	for (const row of sourceOwnedMemoryRowsForScopePreview(db, deviceId)) {
		const oldScopeId = memoryScopeBeforeMappingChange(db, row, oldAliases);
		const repository = repositoryIdentity(row);
		const before = resolveSourceOwnedMemoryScope(
			row,
			oldAliases,
			identities,
			oldConflicts,
			repository,
		);
		const after = resolveSourceOwnedMemoryScope(
			row,
			newAliases,
			identities,
			newConflicts,
			repository,
		);
		if (
			!mappingChangeAffectsSourceOwnedMemory(
				mappingIds,
				repository,
				before,
				after,
				oldConflicts,
				newConflicts,
			)
		)
			continue;
		if (after.scopeId === oldScopeId) continue;
		countMove(changes, row, { oldScopeId, newScopeId: after.scopeId });
	}
	return changes;
}

interface ScopeMove {
	projectName: string | null | undefined;
	previousScopeId: string;
	scopeId: string;
	memoryCount?: number;
	privateMemoryCount?: number;
	reachDiffers?: boolean;
}

/** The message and device lists for memories that move between Spaces, one entry per move. */
function scopeMovesAccess(
	db: Database,
	deviceId: string | null,
	moves: readonly ScopeMove[],
): Pick<ProjectScopeGuardrailWarning, "message" | "access_changes"> {
	const accessChanges = moves.map((move) =>
		spaceAccessChange(db, {
			projectName: move.projectName,
			fromScopeId: move.previousScopeId,
			toScopeId: move.scopeId,
			localDeviceId: deviceId,
			memoryCount: move.memoryCount,
			privateMemoryCount: move.privateMemoryCount,
			reachDiffers: move.reachDiffers,
		}),
	);
	return {
		message: accessChanges
			.map((change) =>
				describeSpaceAccessChange(change, {
					from: spaceLabel(db, change.from_scope_id),
					to: spaceLabel(db, change.to_scope_id),
				}),
			)
			.join(" "),
		access_changes: accessChanges,
	};
}

/** The counted moves in a stable order: by old Space, then by new Space. */
function countedScopeMoves(changes: ReadonlyMap<string, MoveCount>): Required<ScopeMove>[] {
	return [...changes].sort(byChangeKey).map(([change, count]) => {
		const [previousScopeId, scopeId] = JSON.parse(change) as [string, string];
		return {
			previousScopeId,
			scopeId,
			projectName: count.projectName,
			memoryCount: count.memoryCount,
			privateMemoryCount: count.privateMemoryCount,
			reachDiffers: count.reachDiffers,
		};
	});
}

/** Moves grouped by the Space they end in, keeping the order of each group's first move. */
function movesByDestination(moves: readonly Required<ScopeMove>[]): Required<ScopeMove>[][] {
	const groups = new Map<string, Required<ScopeMove>[]>();
	for (const move of moves) groups.set(move.scopeId, [...(groups.get(move.scopeId) ?? []), move]);
	return [...groups.values()];
}

function byChangeKey(left: [string, unknown], right: [string, unknown]): number {
	return left[0] < right[0] ? -1 : Number(left[0] > right[0]);
}

function mappingConfirmationState(mappings: ProjectScopeSettingsMapping[]): string {
	const state = JSON.stringify(
		mappings
			.map((row) => [
				row.id,
				row.workspace_identity,
				row.project_pattern,
				row.scope_id,
				row.priority,
			])
			.toSorted((left, right) => Number(left[0]) - Number(right[0])),
	);
	return createHash("sha256").update(state).digest("hex");
}

function deletionConfirmationState(
	db: Database,
	deviceId: string,
	mappings: ProjectScopeSettingsMapping[],
): string {
	// Keep the legacy JSON bytes, but never construct a whole-corpus string.
	const hash = createHash("sha256").update(
		`[${JSON.stringify(mappingConfirmationState(mappings))},[`,
	);
	// One ordered statement keeps the cursor's rows in one SQLite read snapshot.
	const source = sourceOwnedMemoryScopeQuery(deviceId);
	const rows = db.prepare(
		`SELECT mi.id, mi.scope_id, s.cwd, s.git_remote,
		        s.metadata_json AS session_metadata_json, mi.workspace_id
		 ${source.fromAndWhere}
		 ORDER BY mi.id`,
	);
	let separator = "";
	for (const row of rows.iterate(...source.bindings) as Iterable<SourceOwnedMemoryScopeRow>) {
		hash
			.update(separator)
			.update(
				JSON.stringify([
					row.id,
					row.scope_id,
					row.cwd,
					row.git_remote,
					row.session_metadata_json,
					row.workspace_id,
				]),
			);
		separator = ",";
	}
	return hash.update("]]").digest("hex");
}

export function analyzeProjectScopeMappingDeletionGuardrails(
	db: Database,
	id: number,
	deviceId: string | null,
): ProjectScopeGuardrailWarning[] {
	if (!Number.isInteger(id) || id <= 0) throw new Error("id must be a positive integer");
	const mapping = getProjectScopeSettingsMappingById(db, id);
	if (!mapping || !deviceId) return [];
	const oldMappings = listProjectScopeSettingsMappings(db);
	const changes = changedScopesAfterMappingTransition(
		db,
		id,
		deviceId,
		oldMappings,
		oldMappings.filter((row) => row.id !== id),
	);
	return countedScopeMoves(changes).map((move) => {
		const { previousScopeId, scopeId } = move;
		return withGuardrailConfirmationToken({
			code: "scope_reassignment_old_copies",
			severity: "warning",
			...scopeMovesAccess(db, deviceId, [move]),
			requires_confirmation: true,
			mapping_id: id,
			previous_scope_id: previousScopeId,
			scope_id: scopeId,
			workspace_identity: mapping.workspace_identity,
			project_pattern: mapping.project_pattern,
			conflict_state: deletionConfirmationState(db, deviceId, oldMappings),
		});
	});
}

function projectScopeMappingFromDraft(
	draft: ProjectScopeMappingDraft,
	syntheticId: number,
): ProjectScopeSettingsMapping | null {
	if (!draft.projectPattern || !draft.scopeId) return null;
	const now = new Date().toISOString();
	return {
		id: draft.existing?.id ?? syntheticId,
		workspace_identity: draft.workspaceIdentity,
		project_pattern: draft.projectPattern,
		scope_id: draft.scopeId,
		priority: draft.priority,
		source: draft.source,
		created_at: draft.existing?.created_at ?? now,
		updated_at: now,
		guardrail_warnings: [],
	};
}

function applyProjectScopeDraft(
	mappings: ProjectScopeSettingsMapping[],
	draft: ProjectScopeMappingDraft,
	syntheticId: number,
): ProjectScopeSettingsMapping[] {
	const requested = projectScopeMappingFromDraft(draft, syntheticId);
	if (!requested) return mappings;
	if (!draft.existing) return [...mappings, requested];
	return mappings.map((mapping) => (mapping.id === draft.existing?.id ? requested : mapping));
}

function resolveProjectScopeMappingDrafts(
	db: Database,
	scopes: SharingDomainSettingsScope[],
	inputs: UpsertProjectScopeMappingInput[],
): { drafts: ProjectScopeMappingDraft[]; mappings: ProjectScopeSettingsMapping[] } {
	let mappings = listProjectScopeSettingsMappingsForScopes(db, scopes);
	const drafts: ProjectScopeMappingDraft[] = [];
	let nextSyntheticId = Math.max(0, ...mappings.map((mapping) => mapping.id)) + 1;
	for (const input of inputs) {
		const draft = resolveProjectScopeMappingDraft(db, input, mappings);
		draft.mappingId = draft.existing?.id ?? nextSyntheticId;
		drafts.push(draft);
		mappings = applyProjectScopeDraft(mappings, draft, nextSyntheticId);
		if (!draft.existing) nextSyntheticId += 1;
	}
	return { drafts, mappings };
}

function candidateMatchesProjectScopeDraft(
	candidate: ProjectScopeCandidate,
	mapping: ProjectScopeSettingsMapping,
	repositoryIdentities: ReadonlyMap<string, string>,
	workspacesByRepository: Map<string, ReadonlySet<string>>,
): boolean {
	const normalizedWorkspace = normalizeRepositoryWorkspaceIdentity(mapping.workspace_identity);
	if (normalizedWorkspace) {
		const candidateWorkspace = normalizeRepositoryWorkspaceIdentity(candidate.workspace_identity);
		if (candidateWorkspace === normalizedWorkspace) return true;
		const repositoryIdentity = repositoryIdentities.get(normalizedWorkspace);
		return repositoryIdentity != null && candidate.repository_identity === repositoryIdentity;
	}
	const identities = new Set(
		[
			candidate.workspace_identity,
			candidate.cwd,
			candidate.git_remote,
			candidate.repository_identity,
		].filter((identity): identity is string => identity != null),
	);
	if (candidate.repository_identity) {
		for (const workspace of workspacesByRepository.get(candidate.repository_identity) ?? []) {
			identities.add(workspace);
		}
	}
	return scopeIdsMatchingProjectPatterns([mapping], identities).size > 0;
}

function candidatesForProjectScopeDraft(
	db: Database,
	draft: ProjectScopeMappingDraft,
	scopes: SharingDomainSettingsScope[],
	mappings: ProjectScopeSettingsMapping[],
): ProjectScopeCandidate[] {
	if (!draft.projectPattern || !draft.scopeId) return [];
	const requested = projectScopeMappingFromDraft(draft, -1);
	if (!requested) return [];
	const effectiveMappings = withRepositoryMappingAliases(db, mappings);
	const affectedMappings = draft.existing ? [requested, draft.existing] : [requested];
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db, {
		knownRepositoryIdentities: knownRepositoryIdentitiesForMappings([
			...effectiveMappings,
			...affectedMappings,
		]),
	});
	const workspacesByRepository = new Map<string, Set<string>>();
	for (const [workspace, repository] of repositoryIdentities) {
		const workspaces = workspacesByRepository.get(repository) ?? new Set<string>();
		workspaces.add(workspace);
		workspacesByRepository.set(repository, workspaces);
	}
	const candidates = withCandidateGuardrails(
		collectProjectScopeCandidates(db, {
			candidateCeiling: null,
			excludePeerReceived: false,
			mappings: effectiveMappings,
			scopes,
		}),
		scopes,
	);
	return candidates.filter((candidate) =>
		affectedMappings.some((mapping) =>
			candidateMatchesProjectScopeDraft(
				candidate,
				mapping,
				repositoryIdentities,
				workspacesByRepository,
			),
		),
	);
}

function bindDraftConflictWarning(
	warning: ProjectScopeGuardrailWarning,
	draft: ProjectScopeMappingDraft,
	conflictState: string,
): ProjectScopeGuardrailWarning {
	if (warning.code !== "conflicting_repository_mappings") return warning;
	return {
		...warning,
		mapping_id: draft.existing?.id ?? null,
		project_pattern: draft.projectPattern,
		scope_id: draft.scopeId,
		conflict_state: conflictState,
	};
}

function mappingTransitionGuardrailWarnings(
	db: Database,
	draft: ProjectScopeMappingDraft,
	scopes: SharingDomainSettingsScope[],
	mappings: ProjectScopeSettingsMapping[],
): ProjectScopeGuardrailWarning[] {
	const deviceId = draft.deviceId;
	if (!draft.mappingId || !deviceId) return [];
	const oldMappings = listProjectScopeSettingsMappingsForScopes(db, scopes);
	const transitionState = createHash("sha256")
		.update(
			JSON.stringify([
				mappingConfirmationState(oldMappings),
				deletionConfirmationState(db, deviceId, mappings),
			]),
		)
		.digest("hex");
	const changes = changedScopesAfterMappingTransition(
		db,
		draft.mappingId,
		deviceId,
		oldMappings,
		mappings,
	);
	// One warning per Space the memories end in. Warnings are deduplicated without regard to
	// the Space they leave, so each warning carries every move into its Space.
	return movesByDestination(countedScopeMoves(changes)).map((moves) => {
		const [{ previousScopeId, scopeId }] = moves as [Required<ScopeMove>, ...Required<ScopeMove>[]];
		return {
			code: "scope_reassignment_old_copies",
			severity: "warning",
			...scopeMovesAccess(db, deviceId, moves),
			requires_confirmation: true,
			mapping_id: draft.mappingId,
			previous_scope_id: previousScopeId,
			scope_id: scopeId,
			workspace_identity: draft.existing?.workspace_identity ?? draft.workspaceIdentity,
			project_pattern: draft.existing?.project_pattern ?? draft.projectPattern,
			conflict_state: transitionState,
		};
	});
}

function analyzeProjectScopeMappingDraftGuardrails(
	db: Database,
	draft: ProjectScopeMappingDraft,
	scopes: SharingDomainSettingsScope[],
	mappings: ProjectScopeSettingsMapping[],
): ProjectScopeMappingChangeGuardrailAnalysis {
	const scopesById = scopeLookup(scopes);
	const warnings: ProjectScopeGuardrailWarning[] = [];
	if (draft.projectPattern && draft.scopeId) {
		warnings.push(
			...projectScopeMappingGuardrailWarnings(
				{
					id: draft.existing?.id ?? 0,
					workspace_identity: draft.workspaceIdentity,
					project_pattern: draft.projectPattern,
					scope_id: draft.scopeId,
				},
				scopesById,
			),
		);
	}
	const requestedScope = scopesById.get(draft.scopeId);
	const conflictState = mappingConfirmationState(mappings);
	for (const candidate of candidatesForProjectScopeDraft(db, draft, scopes, mappings)) {
		warnings.push(
			...candidate.guardrail_warnings
				.filter(
					(warning) =>
						warning.code !== "basename_collision_review" || isOrgLikeScope(requestedScope),
				)
				.map((warning) => bindDraftConflictWarning(warning, draft, conflictState)),
		);
	}
	warnings.push(...mappingTransitionGuardrailWarnings(db, draft, scopes, mappings));
	if (draft.scopeId && draft.existing && draft.existing.scope_id !== draft.scopeId) {
		warnings.push({
			code: "scope_reassignment_old_copies",
			severity: "warning",
			...scopeMovesAccess(db, draft.deviceId, [
				{
					previousScopeId: draft.existing.scope_id,
					scopeId: draft.scopeId,
					projectName: undefined,
				},
			]),
			requires_confirmation: true,
			scope_id: draft.scopeId,
			previous_scope_id: draft.existing.scope_id,
			mapping_id: draft.existing.id,
			workspace_identity: draft.workspaceIdentity,
			project_pattern: draft.projectPattern,
		});
	}
	return {
		existing_mapping: draft.existing,
		requested_scope_id: draft.scopeId,
		requested_workspace_identity: draft.workspaceIdentity,
		requested_project_pattern: draft.projectPattern,
		warnings: dedupeGuardrailWarnings(warnings),
	};
}

export function analyzeProjectScopeMappingChangesGuardrails(
	db: Database,
	inputs: UpsertProjectScopeMappingInput[],
): ProjectScopeMappingChangeGuardrailAnalysis[] {
	ensureScopeBackfillScopes(db);
	const scopes = listSharingDomainSettingsScopes(db);
	const { drafts, mappings } = resolveProjectScopeMappingDrafts(db, scopes, inputs);
	for (const draft of drafts) {
		if (!draft.scopeId) throw new Error("scope_id must be a non-empty string");
		assertActiveScope(db, draft.scopeId);
	}
	return drafts.map((draft) =>
		analyzeProjectScopeMappingDraftGuardrails(db, draft, scopes, mappings),
	);
}

function sameRequestedProjectMapping(
	left: UpsertProjectScopeMappingInput,
	right: UpsertProjectScopeMappingInput,
): boolean {
	return (
		left.id === right.id &&
		left.workspace_identity === right.workspace_identity &&
		left.project_pattern === right.project_pattern &&
		left.scope_id === right.scope_id &&
		left.priority === right.priority &&
		left.source === right.source &&
		left.deviceId === right.deviceId
	);
}

export function analyzeProjectScopeMappingChangeGuardrails(
	db: Database,
	input: UpsertProjectScopeMappingInput,
	options: { requestedMappings?: UpsertProjectScopeMappingInput[] } = {},
): ProjectScopeMappingChangeGuardrailAnalysis {
	const requestedMappings = options.requestedMappings ?? [input];
	let inputIndex = requestedMappings.indexOf(input);
	if (inputIndex < 0) {
		const matches = requestedMappings.flatMap((requested, index) =>
			sameRequestedProjectMapping(requested, input) ? [index] : [],
		);
		if (matches.length !== 1) throw new Error("requested_project_mapping_ambiguous");
		inputIndex = matches[0] ?? -1;
	}
	const analysis = analyzeProjectScopeMappingChangesGuardrails(db, requestedMappings)[inputIndex];
	if (!analysis) throw new Error("project_scope_mapping_analysis_missing");
	return analysis;
}

/**
 * How many distinct candidates the scan must observe before it may stop.
 *
 * When a scan budget exists it is the only ceiling: `maxScannedRows + 1`.
 * Seeing that many distinct identities proves overflow, so walking further is
 * pure waste; seeing fewer means the whole roster fits and the result limit is
 * applied afterwards. Using the result limit here would either disable the
 * guard (limit <= budget) or defeat its bounded failure path (limit > budget).
 * Without a budget, the result limit bounds the walk; without either, unbounded.
 */
function candidateWalkCeiling(limit: number | null, maxScannedRows: number | null): number | null {
	if (maxScannedRows != null) return maxScannedRows + 1;
	return limit;
}

function candidatePageQueries(db: Database, excludePeerReceived: boolean) {
	const pageSize = 500;
	const filter = `(
		COALESCE(TRIM(s.git_remote), TRIM(s.cwd), TRIM(s.project), '') <> ''
		OR EXISTS (SELECT 1 FROM memory_items candidate WHERE candidate.session_id = s.id)
	)${
		excludePeerReceived
			? ` AND (s.cwd IS NULL OR substr(s.cwd, 1, length(?)) <> ?)
				AND COALESCE(s.tool_version, '') <> 'sync_replication'`
			: ""
	}`;
	// Sessions another device sent are marked, so their recorded names never name a local Project.
	const bootstrapPrefix = SYNC_BOOTSTRAP_CWD_PREFIX.replaceAll("'", "''");
	const columns = `s.id, s.started_at, s.cwd, s.project, s.git_remote, s.git_branch,
		CASE WHEN COALESCE(s.tool_version, '') = 'sync_replication'
		       OR substr(COALESCE(s.cwd, ''), 1, ${SYNC_BOOTSTRAP_CWD_PREFIX.length}) = '${bootstrapPrefix}'
		     THEN 'peer_received' ELSE 'local' END AS inventory_source,
		s.metadata_json, (SELECT mi.workspace_id FROM memory_items mi
		WHERE mi.session_id = s.id AND mi.workspace_id IS NOT NULL
		AND TRIM(mi.workspace_id) <> '' ORDER BY mi.id DESC LIMIT 1) AS workspace_id`;
	return {
		filterParameters: excludePeerReceived
			? [SYNC_BOOTSTRAP_CWD_PREFIX, SYNC_BOOTSTRAP_CWD_PREFIX]
			: [],
		pageSize,
		selectFirstPage: db.prepare(`SELECT ${columns} FROM sessions s WHERE ${filter}
			ORDER BY s.started_at DESC, s.id DESC LIMIT ?`),
		selectNextPage: db.prepare(`SELECT * FROM (
			SELECT ${columns} FROM sessions s WHERE s.started_at = ? AND s.id < ? AND ${filter}
			ORDER BY s.id DESC LIMIT ?
		) UNION ALL SELECT * FROM (
			SELECT ${columns} FROM sessions s WHERE s.started_at < ? AND ${filter}
			ORDER BY s.started_at DESC, s.id DESC LIMIT ?
		) ORDER BY started_at DESC, id DESC LIMIT ?`),
	};
}

function collectProjectScopeCandidates(
	db: Database,
	input: {
		candidateCeiling: number | null;
		excludePeerReceived: boolean;
		mappings: ProjectScopeSettingsMapping[];
		scopes: SharingDomainSettingsScope[];
	},
): ProjectScopeCandidate[] {
	const queries = candidatePageQueries(db, input.excludePeerReceived);
	const seen = new Set<string>();
	const repositories = repositoryIdentitiesByWorkspace(db, {
		knownRepositoryIdentities: knownRepositoryIdentitiesForMappings(input.mappings),
	});
	const conflictsByRepository = new Map<string, boolean>();
	const candidates: ProjectScopeCandidate[] = [];
	const nameVotes = new Map<string, Map<string, number>>();
	let cursor: { startedAt: string; id: number } | null = null;
	const ceilingReached = () =>
		input.candidateCeiling != null && candidates.length >= input.candidateCeiling;
	pages: while (!ceilingReached()) {
		const rows = (
			cursor
				? queries.selectNextPage.all(
						cursor.startedAt,
						cursor.id,
						...queries.filterParameters,
						queries.pageSize,
						cursor.startedAt,
						...queries.filterParameters,
						queries.pageSize,
						queries.pageSize,
					)
				: queries.selectFirstPage.all(...queries.filterParameters, queries.pageSize)
		) as ProjectScopeCandidateRow[];
		if (rows.length === 0) break;
		for (const row of rows) {
			const identifiedRow = identifyRepositoryRow(row, repositories);
			const candidate = buildConflictAwareCandidate(
				identifiedRow,
				input.mappings,
				input.scopes,
				repositories,
				conflictsByRepository,
			);
			recordNameVote(nameVotes, candidate.workspace_identity, candidate, row);
			if (seen.has(candidate.workspace_identity)) continue;
			seen.add(candidate.workspace_identity);
			candidates.push(candidate);
			if (ceilingReached()) break pages;
		}
		if (rows.length < queries.pageSize) break;
		const last = rows.at(-1);
		if (!last || last.started_at == null) break;
		cursor = { startedAt: last.started_at, id: last.id };
	}
	// Names come from the rows walked: every row when no ceiling stops the walk.
	applyMostRecordedNames(
		new Map(candidates.map((candidate) => [candidate.workspace_identity, candidate])),
		nameVotes,
	);
	return candidates;
}

export function listProjectScopeCandidates(
	db: Database,
	options: {
		limit?: number | null;
		maxScannedRows?: number;
		maxMetadataRows?: number;
		excludePeerReceived?: boolean;
	} = {},
): ProjectScopeCandidate[] {
	ensureScopeBackfillScopes(db);
	const limit = options.limit === null ? null : Math.max(1, Math.min(options.limit ?? 250, 1000));
	const maxScannedRows =
		options.maxScannedRows == null ? null : Math.max(1, Math.floor(options.maxScannedRows));
	const maxMetadataRows =
		options.maxMetadataRows == null ? null : Math.max(1, Math.floor(options.maxMetadataRows));
	if (
		maxMetadataRows != null &&
		(db.prepare("SELECT 1 FROM project_scope_mappings LIMIT 1 OFFSET ?").get(maxMetadataRows) ||
			db
				.prepare("SELECT 1 FROM replication_scopes WHERE status = 'active' LIMIT 1 OFFSET ?")
				.get(maxMetadataRows))
	) {
		throw new Error("project_scope_candidate_metadata_too_large");
	}
	// maxScannedRows bounds DISTINCT candidates, not raw session rows. A large
	// history on few Projects must not trip it, so the session stream is walked
	// in keyset pages and deduplicated as it goes. Stopping once cap+1 distinct
	// identities are seen makes the overflow signal truthful: it fires only when
	// the roster genuinely exceeds the budget, never because the window was cut
	// short by volume. The walk ceiling is the LARGER of the result limit and
	// cap+1: the overflow check must always be able to see cap+1 distinct
	// identities, even when the caller only wants a handful back. The result
	// limit is applied after the overflow check, never before it.
	const candidateCeiling = candidateWalkCeiling(limit, maxScannedRows);
	const scopes = listSharingDomainSettingsScopes(db);
	const mappings = withRepositoryMappingAliases(
		db,
		listProjectScopeSettingsMappingsForScopes(db, scopes),
	);
	const candidates = collectProjectScopeCandidates(db, {
		candidateCeiling,
		excludePeerReceived: options.excludePeerReceived === true,
		mappings,
		scopes,
	});
	if (maxScannedRows != null && candidates.length > maxScannedRows) {
		throw new Error("project_scope_candidate_scan_too_large");
	}

	const sorted = withCandidateGuardrails(
		candidates.toSorted(
			(left, right) =>
				left.display_project.localeCompare(right.display_project) ||
				left.workspace_identity.localeCompare(right.workspace_identity),
		),
		scopes,
	);
	return limit == null ? sorted : sorted.slice(0, limit);
}

// Bootstrap sessions use a placeholder cwd to satisfy the memory_items FK. They
// represent inbound memories and must not surface as local projects. Match the
// prefix with substr because SQLite LIKE treats its underscores as wildcards.
function listLocalProjectScopeInventoryRows(db: Database): ProjectScopeCandidateRow[] {
	return db
		.prepare(
			`SELECT
				s.id,
				'local' AS inventory_source,
				MAX(s.started_at) AS started_at,
				s.cwd,
				s.project,
				s.git_remote,
				s.git_branch,
				s.metadata_json,
				(
					SELECT mi.workspace_id
					FROM memory_items mi
					WHERE mi.session_id = s.id
					  AND mi.workspace_id IS NOT NULL
					  AND TRIM(mi.workspace_id) <> ''
					ORDER BY mi.id DESC
					LIMIT 1
				) AS workspace_id,
				1 AS session_count,
				COUNT(mi_count.id) AS memory_count
			 FROM sessions s
			 LEFT JOIN memory_items mi_count ON mi_count.session_id = s.id AND mi_count.active = 1
				AND NOT (
					COALESCE(s.tool_version, '') = 'sync_replication'
					AND COALESCE(TRIM(mi_count.project), '') <> ''
				)
			 WHERE (
			           COALESCE(TRIM(s.git_remote), TRIM(s.cwd), TRIM(s.project), '') <> ''
			        OR mi_count.id IS NOT NULL
			       )
			   AND (s.cwd IS NULL OR substr(s.cwd, 1, length(?)) <> ?)
			   AND NOT (
			         COALESCE(s.tool_version, '') = 'sync_replication'
			     AND (
			           COALESCE(TRIM(s.project), '') <> ''
			        OR NOT EXISTS (
			             SELECT 1 FROM memory_items mp
			             WHERE mp.session_id = s.id AND mp.active = 1
			               AND COALESCE(TRIM(mp.project), '') = ''
			           )
			         )
			       )
			 GROUP BY s.id
			 ORDER BY MAX(s.started_at) DESC, s.id DESC`,
		)
		.all(SYNC_BOOTSTRAP_CWD_PREFIX, SYNC_BOOTSTRAP_CWD_PREFIX) as ProjectScopeCandidateRow[];
}

function listPeerReceivedProjectScopeInventoryRows(db: Database): ProjectScopeCandidateRow[] {
	// Peer-received rows cover both bootstrap snapshot sessions (marked by the
	// bootstrap cwd prefix) and sessions minted by incremental replication
	// (tool_version 'sync_replication', no cwd). Both hold peer-owned content
	// the local device receives but does not manage. Memories in a managed
	// Project scope key on that scope — it is the sender's canonical Project
	// identity and stays stable across multiple authoring devices — while
	// legacy rows without a managed scope fall back to origin device + name.
	// MAX(project) makes the displayed name deterministic when scope members
	// briefly disagree (renames converge as replication upserts rewrite the
	// project on existing rows).
	const rows = db
		.prepare(
			`SELECT
				MIN(s.id) AS id,
				'peer_received' AS inventory_source,
				MAX(COALESCE(mi.updated_at, s.started_at)) AS started_at,
				NULL AS cwd,
				MAX(TRIM(mi.project)) AS project,
				NULL AS git_remote,
				NULL AS git_branch,
				NULL AS metadata_json,
				'peer-received:' || CASE
					WHEN mi.scope_id LIKE 'managed-project:%' THEN 'scope:' || mi.scope_id
					ELSE COALESCE(NULLIF(TRIM(mi.origin_device_id), ''), 'unknown') || ':project:' || TRIM(mi.project)
				END AS workspace_id,
				0 AS session_count,
				COUNT(mi.id) AS memory_count,
				json_group_array(DISTINCT ${receivedProjectOriginSql("mi")}) AS origin_devices_json
			 FROM memory_items mi
			 JOIN sessions s ON s.id = mi.session_id
			 WHERE mi.active = 1
			   AND mi.project IS NOT NULL
			   AND TRIM(mi.project) <> ''
			   AND (
			         (s.cwd IS NOT NULL AND substr(s.cwd, 1, length(?)) = ?)
			      OR (s.cwd IS NULL AND s.tool_version = 'sync_replication')
			       )
			 GROUP BY CASE
				WHEN mi.scope_id LIKE 'managed-project:%' THEN 'scope:' || mi.scope_id
				ELSE COALESCE(NULLIF(TRIM(mi.origin_device_id), ''), 'unknown') || ':project:' || TRIM(mi.project)
			 END
			 ORDER BY MAX(COALESCE(mi.updated_at, s.started_at)) DESC, TRIM(mi.project) ASC`,
		)
		.all(SYNC_BOOTSTRAP_CWD_PREFIX, SYNC_BOOTSTRAP_CWD_PREFIX) as Array<
		ProjectScopeCandidateRow & { origin_devices_json: string }
	>;
	return rows.map(({ origin_devices_json, ...row }) => ({
		...row,
		origin_devices: (JSON.parse(origin_devices_json) as Array<string | null>)
			.filter((id): id is string => id !== null && id !== "unknown")
			.sort()
			.map((device_id) => ({ device_id })),
	}));
}

interface BuiltProjectScopeInventory {
	byIdentity: Map<string, ProjectScopeInventoryProject>;
	inventory: ProjectScopeInventoryProject[];
}

function mappingOnlyProject(mapping: ProjectScopeSettingsMapping): ProjectScopeInventoryProject {
	return {
		workspace_identity: mapping.workspace_identity ?? "",
		identity_source: "workspace_id",
		display_project: mapping.project_pattern || mapping.workspace_identity || "",
		project: mapping.project_pattern || null,
		cwd: null,
		git_remote: null,
		git_branch: null,
		repository_identity: null,
		latest_session_at: null,
		resolved_scope_id: mapping.scope_id,
		resolution_reason: "exact_mapping",
		mapping_id: mapping.id,
		matched_pattern: null,
		read_only: false,
		read_only_reason: null,
		origin_devices: [],
		suggested_scope_id: null,
		suggestion_reason: null,
		suggestion_signal: null,
		guardrail_warnings: [],
		memory_count: 0,
		session_count: 0,
		statuses: [],
		worktrees: [],
	};
}

function appendMappingOnlyProjects(
	mappings: ProjectScopeSettingsMapping[],
	byIdentity: Map<string, ProjectScopeInventoryProject>,
	inventory: ProjectScopeInventoryProject[],
	repositoryIdentityByWorkspace: Map<string, string>,
): void {
	for (const mapping of mappings) {
		if (!mapping.workspace_identity) continue;
		const normalized = normalizeWorkspaceIdentity(mapping.workspace_identity) ?? "";
		const repositoryIdentity = repositoryIdentityByWorkspace.get(normalized);
		if (
			byIdentity.has(`local:${mapping.workspace_identity}`) ||
			(repositoryIdentity != null && byIdentity.has(`local:${repositoryIdentity}`))
		) {
			continue;
		}
		const project = mappingOnlyProject(mapping);
		byIdentity.set(`local:${mapping.workspace_identity}`, project);
		inventory.push(project);
	}
}

function buildProjectScopeInventory(
	db: Database,
	rows: ProjectScopeCandidateRow[],
	mappings: ProjectScopeSettingsMapping[],
	scopes: SharingDomainSettingsScope[],
	repositoryIdentitySnapshot: RepositoryIdentitySnapshot,
): BuiltProjectScopeInventory {
	const byIdentity = new Map<string, ProjectScopeInventoryProject>();
	const inventory: ProjectScopeInventoryProject[] = [];
	const repositoryIdentityByCwd = repositoryIdentitiesByCwd(
		db,
		rows,
		mappings,
		repositoryIdentitySnapshot,
	);
	const conflictsByRepository = new Map<string, boolean>();
	const nameVotes = new Map<string, Map<string, number>>();
	for (const row of rows) {
		const identifiedRow = identifyRepositoryRow(row, repositoryIdentityByCwd);
		const readOnly = row.inventory_source === "peer_received";
		const candidate = {
			...buildConflictAwareCandidate(
				identifiedRow,
				mappings,
				scopes,
				repositoryIdentityByCwd,
				conflictsByRepository,
			),
			read_only: readOnly,
			read_only_reason: readOnly ? "peer_received" : null,
			...(readOnly
				? {
						mapping_id: null,
						matched_pattern: null,
						resolution_reason: "local_default" as const,
						resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
						suggested_scope_id: null,
						suggestion_reason: null,
						suggestion_signal: null,
					}
				: {}),
		} satisfies ProjectScopeCandidate;
		const key = inventoryMergeKey(identifiedRow, candidate);
		recordNameVote(nameVotes, key, candidate, row);
		const existing = byIdentity.get(key);
		if (existing) {
			mergeInventoryProject(existing, candidate, row, readOnly);
			continue;
		}
		const project = {
			...candidate,
			memory_count: Number(row.memory_count ?? 0),
			session_count: Number(row.session_count ?? 1),
			statuses: [],
			worktrees: worktreesForRow(row),
		};
		byIdentity.set(key, project);
		inventory.push(project);
	}
	applyMostRecordedNames(byIdentity, nameVotes);
	return { byIdentity, inventory };
}

// Identities that come from a repository or folder. Their recorded name is only a label.
const NAME_IS_LABEL_SOURCES = new Set(["git_repository", "git_remote", "git_remote_branch", "cwd"]);

/**
 * Counts the sessions that recorded each name for a Project. Only this device's own sessions
 * vote, and only where the Project's identity comes from a repository or folder.
 */
function recordNameVote(
	votes: Map<string, Map<string, number>>,
	key: string,
	candidate: ProjectScopeCandidate,
	row: ProjectScopeCandidateRow,
): void {
	if (row.inventory_source === "peer_received") return;
	if (!NAME_IS_LABEL_SOURCES.has(candidate.identity_source)) return;
	const name = candidate.project;
	if (!name || candidate.display_project !== name) return;
	const counts = votes.get(key) ?? new Map<string, number>();
	counts.set(name, (counts.get(name) ?? 0) + Number(row.session_count ?? 1));
	votes.set(key, counts);
}

/**
 * Names each Project by the name most of its sessions recorded, so a few sessions that
 * recorded another name don't rename a repository. Rows arrive newest first, so on a tie
 * the newest name stays.
 */
function applyMostRecordedNames(
	byIdentity: ReadonlyMap<string, { display_project: string; project: string | null }>,
	votes: Map<string, Map<string, number>>,
): void {
	for (const [key, counts] of votes) {
		const project = byIdentity.get(key);
		if (!project || project.display_project !== project.project) continue;
		let best: [string, number] | null = null;
		for (const entry of counts) if (!best || entry[1] > best[1]) best = entry;
		if (!best || best[0] === project.display_project) continue;
		project.display_project = best[0];
		project.project = best[0];
	}
}

function inventoryRepositoryContext(db: Database, options: ProjectScopeInventoryOptions) {
	const repositoryIdentitySnapshot =
		options.repositoryIdentitySnapshot ?? readRepositoryIdentitySnapshot(db);
	const mappings = withRepositoryMappingAliases(db, listProjectScopeSettingsMappings(db), {
		repositoryIdentitySnapshot,
	});
	return { snapshot: repositoryIdentitySnapshot, mappings };
}

export function listProjectScopeInventory(
	db: Database,
	options: ProjectScopeInventoryOptions = {},
): ProjectScopeInventoryResult {
	ensureScopeBackfillScopes(db);
	const limit = Math.max(1, Math.min(options.limit ?? 50, 250));
	const offset = Math.max(0, options.offset ?? 0);
	const { snapshot, mappings } = inventoryRepositoryContext(db, options);
	const scopes = listSharingDomainSettingsScopes(db);
	const rows = listLocalProjectScopeInventoryRows(db);
	const bootstrapRows = listPeerReceivedProjectScopeInventoryRows(db);
	const { byIdentity, inventory } = buildProjectScopeInventory(
		db,
		[...rows, ...bootstrapRows],
		mappings,
		scopes,
		snapshot,
	);

	const repositoryIdentityByWorkspace = repositoryIdentitiesByCwd(
		db,
		[...rows, ...bootstrapRows],
		mappings,
		snapshot,
	);
	appendMappingOnlyProjects(mappings, byIdentity, inventory, repositoryIdentityByWorkspace);

	const counted = withCandidateGuardrails(inventory, scopes).map((project, index) => {
		const original = inventory[index];
		return {
			...project,
			memory_count: original?.memory_count ?? null,
			session_count: original?.session_count ?? 0,
		};
	});
	const withGuardrails = withInventoryGuardrails(counted).map((project) => ({
		...project,
		statuses: inventoryStatuses(project),
	}));

	const matched = withGuardrails
		.filter((project) => matchesInventoryFilters(project, options))
		.toSorted(compareInventoryProjects);
	const withRecipients = projectsWithActiveRecipients(db, repositoryIdentityByWorkspace);
	const named = shouldHideUnnamedProjects(options)
		? matched.filter((project) => !isHiddenUnnamedProject(project, withRecipients))
		: matched;
	const filtered = shouldPruneEmptyProjects(options)
		? pruneEmptyProjects(named, withRecipients)
		: named;

	return {
		projects: filtered.slice(offset, offset + limit),
		total: filtered.length,
		limit,
		offset,
		has_more: offset + limit < filtered.length,
		hidden_empty_count: named.length - filtered.length,
		hidden_unnamed_count: matched.length - named.length,
	};
}

/**
 * Inventory warnings differ from mapping guardrails in two ways. A Project that stays on this
 * device is a normal state, shown as status text. A shared name needs review only between
 * entries that form different rows: a different scope or a different repository identity.
 */
function withInventoryGuardrails<T extends ProjectScopeInventoryProject>(projects: T[]): T[] {
	const groupKeys = projectInventoryGroupKeys(projects);
	const byName = new Map<string, T[]>();
	for (const project of projects) {
		const name = projectInventoryNameKey(project);
		if (name) byName.set(name, [...(byName.get(name) ?? []), project]);
	}
	return projects.map((project) => {
		const ambiguousName = project.guardrail_warnings.some(
			(warning) => warning.code === "basename_collision_review",
		);
		const kept = project.guardrail_warnings.filter(
			(warning) =>
				warning.code !== "unknown_project_local_only" &&
				warning.code !== "basename_collision_review",
		);
		const name = projectInventoryNameKey(project);
		const related = (name ? (byName.get(name) ?? []) : []).filter(
			(other) => groupKeys.get(other) !== groupKeys.get(project),
		);
		const collision =
			!project.read_only && related.length > 0 ? [basenameCollisionWarning(project, related)] : [];
		return {
			...project,
			ambiguous_name: ambiguousName,
			group_key: groupKeys.get(project),
			guardrail_warnings: [...kept, ...collision],
		};
	});
}

function basenameCollisionWarning(
	project: ProjectScopeCandidate,
	related: ProjectScopeCandidate[],
): ProjectScopeGuardrailWarning {
	return withGuardrailConfirmationToken({
		code: "basename_collision_review",
		severity: "info",
		message: `Another workspace is also named ${project.display_project}. Review the git remote or path before assigning a non-local Sharing domain.`,
		requires_confirmation: true,
		workspace_identity: project.workspace_identity,
		related_workspace_identities: related.map((candidate) => candidate.workspace_identity),
		related_projects: related.map((candidate) => candidate.display_project),
	});
}

// Names that tools left behind instead of a Project name: a path separator or dot with nothing
// around it, or an exception name such as `GitError:` that the capture-time check does not catch.
const UNUSABLE_PROJECT_NAME = /^(?:[\\/.\s]*|[a-z]*error:.*)$/isu;

/** Whether an entry's recorded name cannot be a Project name a person would recognize. */
export function isUnusableProjectName(
	project: Pick<ProjectScopeCandidate, "display_project" | "project">,
): boolean {
	const name = (project.project ?? project.display_project ?? "").trim();
	return (
		UNUSABLE_PROJECT_NAME.test(name) ||
		isMalformedProjectIdentity(name) ||
		name.startsWith(SYNC_BOOTSTRAP_CWD_PREFIX)
	);
}

/**
 * The default list hides unnamed and empty entries. Each filter lists its own hidden entries
 * again, and an entry that is both stays reachable through either, so every entry a hidden
 * count includes can be revealed.
 */
const REVEALING_STATUSES = new Set(["empty", "unnamed"]);

function shouldHideUnnamedProjects(options: ProjectScopeInventoryOptions): boolean {
	return options.includeEmpty === false && !REVEALING_STATUSES.has(options.status ?? "");
}

/** An unnamed entry leaves the default list only when nothing about it needs a decision. */
function isHiddenUnnamedProject(
	project: ProjectScopeInventoryProject,
	withRecipients: ReadonlySet<string>,
): boolean {
	return (
		project.statuses.includes("unnamed") &&
		!hasWarningGuardrail(project) &&
		project.mapping_id == null &&
		!withRecipients.has(project.workspace_identity)
	);
}

function matchesInventoryFilters(
	project: ProjectScopeInventoryProject,
	options: ProjectScopeInventoryOptions,
): boolean {
	return (
		projectMatchesInventoryQuery(project, options.query) &&
		(!options.scopeId || project.resolved_scope_id === options.scopeId) &&
		(!options.identitySource || project.identity_source === options.identitySource) &&
		(!options.status || project.statuses.some((status) => status === options.status))
	);
}

function undatedLast(left: ProjectScopeInventoryProject, right: ProjectScopeInventoryProject) {
	if (left.latest_session_at == null) return 1;
	if (right.latest_session_at == null) return -1;
	return 0;
}

function compareInventoryProjects(
	left: ProjectScopeInventoryProject,
	right: ProjectScopeInventoryProject,
): number {
	return (
		undatedLast(left, right) ||
		String(right.latest_session_at ?? "").localeCompare(String(left.latest_session_at ?? "")) ||
		left.display_project.localeCompare(right.display_project) ||
		left.workspace_identity.localeCompare(right.workspace_identity)
	);
}

function shouldPruneEmptyProjects(options: ProjectScopeInventoryOptions): boolean {
	return options.includeEmpty === false && !REVEALING_STATUSES.has(options.status ?? "");
}

/**
 * Projects with active saved recipients, keyed by their canonical identity. Rows may
 * carry an older workspace identity, so they canonicalize the same way the recipient
 * policy edges do before matching the inventory's `workspace_identity`.
 */
function projectsWithActiveRecipients(
	db: Database,
	repositoryIdentities: ReadonlyMap<string, string>,
): Set<string> {
	const rows = db
		.prepare(
			"SELECT DISTINCT canonical_project_identity FROM project_recipients WHERE status = 'active'",
		)
		.all() as Array<{ canonical_project_identity: string }>;
	return new Set(
		rows.flatMap(({ canonical_project_identity: identity }) => [
			identity,
			canonicalRepositoryProjectIdentity(repositoryIdentities, identity),
		]),
	);
}

/**
 * A Project with no memories can be hidden only when nothing would be lost by hiding
 * it: no saved Space assignment or recipients that would share its future memories, and
 * no warning that needs the user's attention.
 */
function isPrunableEmptyProject(
	project: ProjectScopeInventoryProject,
	withRecipients: ReadonlySet<string>,
): boolean {
	return (
		project.statuses.includes("empty") &&
		!hasWarningGuardrail(project) &&
		project.mapping_id == null &&
		project.resolution_reason === "local_default" &&
		!withRecipients.has(project.workspace_identity)
	);
}

/**
 * Drops prunable empty Projects, except those whose group still has a listed entry, so
 * a group's entry count and sharing coverage include every entry. Runs on the whole
 * matched list before paging.
 */
function pruneEmptyProjects(
	projects: ProjectScopeInventoryProject[],
	withRecipients: ReadonlySet<string>,
): ProjectScopeInventoryProject[] {
	const prunable = new Set(
		projects.filter((project) => isPrunableEmptyProject(project, withRecipients)),
	);
	const groupOf = (project: ProjectScopeInventoryProject) =>
		project.group_key ?? `identity:${project.workspace_identity}`;
	const listedGroups = new Set(projects.filter((project) => !prunable.has(project)).map(groupOf));
	return projects.filter((project) => !prunable.has(project) || listedGroups.has(groupOf(project)));
}

function projectRowsForScopeReassignment(db: Database): ProjectScopeCandidateRow[] {
	return db
		.prepare(
			`SELECT s.id, s.started_at, s.cwd, s.project, s.git_remote, s.git_branch,
				s.metadata_json,
				(
					SELECT mi.workspace_id FROM memory_items mi
					WHERE mi.session_id = s.id
					  AND mi.workspace_id IS NOT NULL
					  AND TRIM(mi.workspace_id) <> ''
					ORDER BY mi.id DESC LIMIT 1
				) AS workspace_id,
				COUNT(mi_count.id) AS memory_count
			 FROM sessions s
			 LEFT JOIN memory_items mi_count ON mi_count.session_id = s.id
			 WHERE COALESCE(TRIM(s.git_remote), TRIM(s.cwd), TRIM(s.project), '') <> ''
			    OR mi_count.id IS NOT NULL
			 GROUP BY s.id`,
		)
		.all() as ProjectScopeCandidateRow[];
}

function sourceOwnedMemoriesForSessions(
	db: Database,
	sessionIds: number[],
	deviceId: string,
): Array<{ id: number; project: string | null; session_id: number; scope_id: string | null }> {
	const placeholders = sessionIds.map(() => "?").join(", ");
	return db
		.prepare(
			`SELECT id, session_id, project, scope_id FROM memory_items
			 WHERE session_id IN (${placeholders})
			   AND active = 1
			   AND (origin_device_id IS NULL OR TRIM(origin_device_id) = '' OR origin_device_id = ?)`,
		)
		.all(...sessionIds, deviceId) as Array<{
		id: number;
		project: string | null;
		session_id: number;
		scope_id: string | null;
	}>;
}

function assertScopeWritesAllowed(
	scopeIds: Array<string | null>,
	canWriteScope?: (scopeId: string | null) => boolean,
): void {
	if (canWriteScope && [...new Set(scopeIds)].some((scopeId) => !canWriteScope(scopeId))) {
		throw new Error("unauthorized_scope");
	}
}

function validatedReassignmentInput(input: {
	deviceId: string;
	workspaceIdentity: string;
	project: string;
}): { deviceId: string; workspaceIdentity: string; project: string } {
	const deviceId = clean(input.deviceId);
	if (!deviceId) throw new Error("device_id must be a non-empty string");
	const workspaceIdentity = normalizeWorkspaceIdentity(input.workspaceIdentity);
	if (!workspaceIdentity) throw new Error("workspace_identity must be a non-empty string");
	if (workspaceIdentity.startsWith("unmapped:")) {
		throw new Error("unmapped projects cannot be reassigned until they have a stable identity");
	}
	const project = clean(input.project);
	if (!project) throw new Error("project must be a non-empty string");
	return { deviceId, workspaceIdentity, project };
}

/**
 * Answers for a Project that already has the requested name, and refuses any other name.
 *
 * Peer filters and Project records choose recipients by name, and a session's name also files its
 * later captures. No store records who was last approved to receive a memory, so nothing here can
 * prove that another name keeps the same recipients (ADR 0011). A matching name or origin, a
 * common Space, a private memory and an empty peer list are not proof.
 *
 * Reads only. A refusal and an answer both leave names, pending Spaces and queued ops as they are.
 */
export function reassignProjectScopeInventoryProject(
	db: Database,
	input: {
		deviceId: string;
		workspaceIdentity: string;
		project: string;
		canWriteScope?: (scopeId: string | null) => boolean;
	},
): ReassignProjectScopeInventoryProjectResult {
	// One read snapshot, so the permission check and the comparison see the same rows.
	return db.transaction(() => checkInventoryProjectName(db, input)).deferred();
}

function checkInventoryProjectName(
	db: Database,
	input: Parameters<typeof reassignProjectScopeInventoryProject>[1],
): ReassignProjectScopeInventoryProjectResult {
	const { deviceId, workspaceIdentity, project } = validatedReassignmentInput(input);
	const matched = inventorySessions(db, workspaceIdentity);
	assertStoredSpacesReadable(db, matched, input.canWriteScope);
	const { sessions, memories } = sourceOwnedSelection(db, matched, deviceId);
	assertSessionMemoryWritesAllowed(db, sessions, input.canWriteScope);
	// Only a null label takes the session's name. Some readers use a blank one as the name. Earlier
	// versions kept a memory's label that differs only in the spaces around it, so that is no change.
	const alreadyNamed =
		sessions.every((session) => session.project === project) &&
		memories.every((memory) => memory.project === null || clean(memory.project) === project);
	if (!alreadyNamed) throw new ProjectChangeUnavailableError();
	return {
		moved_memory_count: 0,
		moved_session_count: 0,
		previous_projects: [project],
		project,
		workspace_identity: workspaceIdentity,
	};
}

function inventorySessions(db: Database, workspaceIdentity: string): ProjectScopeCandidateRow[] {
	const rows = projectRowsForScopeReassignment(db);
	const mappings = readStoredMappings(db);
	const repositoryIdentityByCwd = repositoryIdentitiesByCwd(db, rows, mappings);
	const matched = rows.filter((row) => {
		const identity = workspaceIdentityForRow(identifyRepositoryRow(row, repositoryIdentityByCwd));
		return identity.value === workspaceIdentity;
	});
	if (matched.length === 0) throw new Error("project identity not found");
	return matched;
}

/**
 * The sessions and memories a name for this Project would apply to. It leaves out other devices'
 * memories, so a difference in one of those doesn't show in the answer.
 */
function sourceOwnedSelection(db: Database, matched: ProjectScopeCandidateRow[], deviceId: string) {
	const memories = sourceOwnedMemoriesForSessions(
		db,
		matched.map((row) => row.id),
		deviceId,
	);
	const sourceOwnedSessionIds = new Set(memories.map((memory) => memory.session_id));
	const sessions = matched.filter(
		(row) => sourceOwnedSessionIds.has(row.id) || Number(row.memory_count ?? 0) === 0,
	);
	if (sessions.length === 0) {
		throw new Error("project identity has no source-owned memories on this device");
	}
	return { sessions, memories };
}

/**
 * Denies a user's request for a Project with a memory stored under an untrimmed Space, such as "  ".
 * Write checks trim it and reads match it exactly, so only such a memory can be writable but
 * unreadable. Answering from its label or state would reveal them, so this ignores both.
 */
function assertStoredSpacesReadable(
	db: Database,
	sessions: Array<{ id: number }>,
	canWriteScope?: (scopeId: string | null) => boolean,
): void {
	if (!canWriteScope) return;
	const scopeIds = db
		.prepare(
			`SELECT DISTINCT scope_id FROM memory_items
			 WHERE scope_id IS NOT NULL AND session_id IN (${sessions.map(() => "?").join(", ")})`,
		)
		.pluck()
		.all(...sessions.map((session) => session.id)) as string[];
	assertScopeWritesAllowed(
		scopeIds.filter((scopeId) => scopeId.trim() !== scopeId),
		canWriteScope,
	);
}

function assertSessionMemoryWritesAllowed(
	db: Database,
	sessions: Array<{ id: number }>,
	canWriteScope?: (scopeId: string | null) => boolean,
): void {
	if (!canWriteScope || sessions.length === 0) return;
	const scopes = db
		.prepare(
			`SELECT id FROM memory_items
		 WHERE session_id IN (${sessions.map(() => "?").join(", ")})`,
		)
		.all(...sessions.map((session) => session.id)) as Array<{ id: number }>;
	assertScopeWritesAllowed(
		scopes.map((memory) => resolveMemoryScopeId(db, memory.id)),
		canWriteScope,
	);
}

/** Denies values that no mapping on this device may have. */
function assertAssignableMapping(db: Database, draft: ProjectScopeMappingDraft): void {
	const { scopeId, workspaceIdentity, projectPattern, priority } = draft;
	if (!scopeId) throw new Error("scope_id must be a non-empty string");
	// Every store has this Space, but the first settings read is what creates its row.
	if (scopeId !== LOCAL_DEFAULT_SCOPE_ID) assertActiveScope(db, scopeId);
	if (workspaceIdentity?.startsWith("unmapped:")) {
		throw new Error("unmapped projects cannot be assigned to a Sharing domain");
	}
	if (
		workspaceIdentity?.startsWith(PEER_RECEIVED_WORKSPACE_IDENTITY_PREFIX) &&
		!hasLocalInventoryIdentity(db, workspaceIdentity)
	) {
		throw new Error("peer-received projects cannot be assigned on this device");
	}
	if (!projectPattern) throw new Error("project_pattern or workspace_identity is required");
	assertCanonicalPattern(workspaceIdentity, projectPattern);
	if (!Number.isInteger(priority)) throw new Error("priority must be an integer");
}

/** The mappings a request can mean: the one it names, or every one for its folder or pattern. */
function mappingsForRequest(
	input: UpsertProjectScopeMappingInput,
	draft: ProjectScopeMappingDraft,
	mappings: ProjectScopeSettingsMapping[],
): ProjectScopeSettingsMapping[] {
	if (input.id != null) return mappings.filter((mapping) => mapping.id === Number(input.id));
	return mappings.filter(
		(mapping) =>
			mapping.workspace_identity === draft.workspaceIdentity &&
			(draft.workspaceIdentity !== null || mapping.project_pattern === draft.projectPattern),
	);
}

/** The stored mapping that already says what the request asks for. Anything else is refused. */
function storedMappingForRequest(
	db: Database,
	input: UpsertProjectScopeMappingInput,
	canWriteScope: UpsertProjectScopeMappingInput["canWriteScope"],
): ProjectScopeSettingsMapping {
	const mappings = readStoredMappings(db);
	const draft = resolveProjectScopeMappingDraft(db, input, mappings);
	assertAssignableMapping(db, draft);
	assertScopeWritesAllowed([draft.scopeId], canWriteScope);
	const [stored, another] = mappingsForRequest(input, draft, mappings);
	const source = clean(input.source);
	const unchanged =
		stored !== undefined &&
		another === undefined &&
		stored.workspace_identity === draft.workspaceIdentity &&
		stored.project_pattern === draft.projectPattern &&
		stored.scope_id === draft.scopeId &&
		stored.priority === draft.priority &&
		(source === null || stored.source === source);
	if (!unchanged) throw new ProjectMappingChangeUnavailableError();
	return { ...stored, guardrail_warnings: [] };
}

function upsertProjectScopeSettingsMappingInTransaction(
	db: Database,
	input: UpsertProjectScopeMappingInput,
): ProjectScopeSettingsMapping {
	ensureScopeBackfillScopes(db);
	const draft = resolveProjectScopeMappingDraft(db, input);
	assertAssignableMapping(db, draft);
	const { existing, workspaceIdentity, projectPattern, scopeId, priority, source } = draft;
	const now = new Date().toISOString();
	const previousMappings = listProjectScopeSettingsMappings(db);
	if (existing) {
		persistMappedRepositoryIdentityEvidence(db, previousMappings);
		db.prepare(
			`UPDATE project_scope_mappings
			 SET workspace_identity = ?, project_pattern = ?, scope_id = ?, priority = ?, source = ?, updated_at = ?
			 WHERE id = ?`,
		).run(workspaceIdentity, projectPattern, scopeId, priority, source, now, existing.id);
		const saved = getProjectScopeSettingsMappingById(db, existing.id);
		if (!saved) throw new Error("project_scope_mapping update returned no row");
		propagateProjectScopeMappingToSourceOwnedMemories(db, saved, input, previousMappings);
		return saved;
	}

	const result = db
		.prepare(
			`INSERT INTO project_scope_mappings(
				workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(workspaceIdentity, projectPattern, scopeId, priority, source, now, now);
	const saved = getProjectScopeSettingsMappingById(db, Number(result.lastInsertRowid));
	if (!saved) throw new Error("project_scope_mapping insert returned no row");
	propagateProjectScopeMappingToSourceOwnedMemories(db, saved, input, previousMappings);
	return saved;
}

export function upsertProjectScopeSettingsMapping(
	db: Database,
	input: UpsertProjectScopeMappingInput,
): ProjectScopeSettingsMapping {
	return db
		.transaction(() => upsertProjectScopeSettingsMappingInTransaction(db, input))
		.immediate();
}

/** Answers for several mappings at once. One that isn't stored as requested refuses them all. */
export function upsertProjectScopeSettingsMappings(
	db: Database,
	inputs: UpsertProjectScopeMappingInput[],
	options: { canWriteScope?: (scopeId: string | null) => boolean } = {},
): ProjectScopeSettingsMapping[] {
	return db
		.transaction(() =>
			inputs.map((input) => storedMappingForRequest(db, input, options.canWriteScope)),
		)
		.deferred();
}

/**
 * Refuses to remove a stored mapping, and answers false when there is none. Without its mapping, a
 * folder takes the Space of a broader one or the device's own, so its recipients can change too.
 */
export function deleteProjectScopeSettingsMapping(
	db: Database,
	id: number,
	options: { canWriteScope?: (scopeId: string | null) => boolean } = {},
): boolean {
	if (!Number.isInteger(id) || id <= 0) throw new Error("id must be a positive integer");
	const stored = getProjectScopeSettingsMappingById(db, id);
	if (!stored) return false;
	assertScopeWritesAllowed([stored.scope_id], options.canWriteScope);
	throw new ProjectMappingChangeUnavailableError();
}
