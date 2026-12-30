import { isAbsolute } from "node:path";
import type { Database } from "./db.js";
import { belongsInLegacyReview, ensureScopeBackfillScopes } from "./legacy-memory-scope.js";
import { resolveGitRepositoryIdentity } from "./project.js";
import { repositoryIdentitiesFromIndexedEvidence } from "./repository-discovery-cache.js";
import {
	discoverKnownRepositoryIdentity,
	hasConflictingRepositoryMappings,
	hasRecordedRepositoryWorkspace,
	normalizeRepositoryWorkspaceIdentity,
	type RepositoryIdentitySnapshot,
	readRepositoryIdentitySnapshot,
	recordedRepositoryIdentityEvidenceByWorkspace,
	repositoryIdentitiesByWorkspace,
	repositoryIdentityForWorkspace,
	withRepositoryMappingAliasesFromIdentities,
} from "./repository-mapping-aliases.js";
import {
	LEGACY_SHARED_REVIEW_SCOPE_ID,
	LOCAL_DEFAULT_SCOPE_ID,
	resolveProjectScope,
	type ScopeMapping,
	type ScopeResolution,
} from "./scope-resolution.js";

interface SessionScopeRow {
	cwd: string | null;
	project: string | null;
	git_remote: string | null;
	git_branch: string | null;
	metadata_json: string | null;
}

type IndexedRepositoryEvidence = NonNullable<
	ReturnType<typeof repositoryIdentitiesFromIndexedEvidence>
>;

function refreshMappedWorkspace(
	indexed: IndexedRepositoryEvidence,
	workspace: string | null | undefined,
	currentCwd: string | null,
): void {
	const mapped = normalizeRepositoryWorkspaceIdentity(workspace);
	if (!mapped || mapped === currentCwd || indexed.workspaces.has(mapped)) return;
	indexed.identities.delete(mapped);
	const identity = discoverKnownRepositoryIdentity(mapped, indexed.known);
	if (identity) indexed.identities.set(mapped, identity);
}

function refreshIndexedWorkspaces(
	indexed: IndexedRepositoryEvidence,
	row: SessionScopeRow | null,
	mappedWorkspaces: Array<string | null | undefined>,
): Set<string> {
	const cwd = normalizeRepositoryWorkspaceIdentity(row?.cwd);
	const recordedWorkspaces = new Set<string>();
	if (cwd && hasRecordedRepositoryWorkspace(indexed.identities, cwd)) {
		recordedWorkspaces.add(cwd);
	} else if (cwd) {
		indexed.identities.delete(cwd);
		if (isAbsolute(cwd)) {
			const identity = normalizeRepositoryWorkspaceIdentity(
				resolveGitRepositoryIdentity(row?.cwd ?? cwd)?.identity,
			);
			if (identity && indexed.known.has(identity)) indexed.identities.set(cwd, identity);
		}
	}
	for (const workspace of mappedWorkspaces) {
		refreshMappedWorkspace(indexed, workspace, cwd);
	}
	return recordedWorkspaces;
}

interface MemoryScopeRow extends SessionScopeRow {
	id: number;
	session_id: number;
	visibility: string | null;
	workspace_id: string | null;
	workspace_kind: string | null;
	scope_id: string | null;
}

export interface ResolveSessionScopeOptions {
	sessionId: number;
	workspaceId?: string | null;
	explicitScopeId?: string | null;
	localDefaultScopeId?: string;
	/** Admission checks must not rebuild persisted repository evidence. */
	readOnly?: boolean;
}

interface RepositoryScopeContext {
	allowRepositoryCwdFallback: boolean;
	mappings: ScopeMapping[];
	repositoryIdentity: string | null;
	/** The repository's mappings disagree, or its checkout is ambiguous, so none applies. */
	mappingsSetAside: boolean;
}

/**
 * A stamping decision and whether mappings were set aside to reach it. When
 * they were, the fallback scope does not mean that nothing maps the repository.
 */
export interface SessionScopeResolution extends ScopeResolution {
	mappingsSetAside: boolean;
}

function clean(value: string | null | undefined): string | null {
	const trimmed = value?.trim();
	return trimmed ? trimmed : null;
}

function loadProjectScopeMappings(db: Database): ScopeMapping[] {
	return db
		.prepare(
			`SELECT id, workspace_identity, project_pattern, scope_id, priority, source, updated_at
			 FROM project_scope_mappings
			 WHERE scope_id IS NOT NULL AND TRIM(scope_id) != ''
			 ORDER BY priority DESC, id ASC`,
		)
		.all() as ScopeMapping[];
}

function hasRepositoryConflict(
	mappings: ScopeMapping[],
	repositoryIdentities: ReadonlyMap<string, string>,
	repositoryIdentity: string | null,
): boolean {
	return Boolean(
		repositoryIdentity &&
			hasConflictingRepositoryMappings(mappings, repositoryIdentities, repositoryIdentity),
	);
}

function emptyRepositoryScopeContext(
	row: SessionScopeRow | null,
	mappings: ScopeMapping[],
): RepositoryScopeContext {
	return {
		allowRepositoryCwdFallback: true,
		mappings,
		mappingsSetAside: false,
		repositoryIdentity: repositoryIdentityForWorkspace(new Map(), {
			cwd: row?.cwd,
			gitRemote: row?.git_remote ?? null,
			metadataJson: row?.metadata_json,
		}),
	};
}

function addDiscoveredRepositoryWorkspaces(
	db: Database,
	repositoryIdentities: Map<string, string>,
	repositoryIdentity: string,
	mappedWorkspaces: Array<string | null | undefined>,
	repositoryIdentitySnapshot?: RepositoryIdentitySnapshot,
): void {
	const discoveredWorkspaces = repositoryIdentitiesByWorkspace(db, {
		repositoryIdentitySnapshot,
		knownRepositoryIdentities: [repositoryIdentity, ...mappedWorkspaces],
	});
	for (const [workspace, identity] of discoveredWorkspaces) {
		if (identity === repositoryIdentity) repositoryIdentities.set(workspace, identity);
	}
}

interface RepositoryReadOptions {
	readOnly?: boolean;
	repositoryIdentitySnapshot?: RepositoryIdentitySnapshot;
}

function scopeRepositoryEvidence(
	db: Database,
	row: SessionScopeRow | null,
	mappedWorkspaces: Array<string | null | undefined>,
	mappingIdentitySeeds: Array<string | null | undefined>,
	options: RepositoryReadOptions = {},
) {
	const legacy = () => ({
		evidence: recordedRepositoryIdentityEvidenceByWorkspace(db, [row?.cwd, ...mappedWorkspaces], {
			freshWorkspaces: [row?.cwd],
			repositoryIdentitySnapshot: options.repositoryIdentitySnapshot,
		}),
		indexed: false,
	});
	// Authorization must not rebuild the persisted discovery cache before it permits a write.
	if (options.readOnly) return legacy();
	const indexed = repositoryIdentitiesFromIndexedEvidence(db, mappingIdentitySeeds);
	if (!indexed) return legacy();
	const recordedWorkspaces = refreshIndexedWorkspaces(indexed, row, mappedWorkspaces);
	return {
		evidence: { byWorkspace: indexed.identities, recordedWorkspaces },
		indexed: true,
	};
}

function discoverCurrentWorkspace(
	cwd: string | null,
	repositoryIdentities: Map<string, string>,
	recordedWorkspaces: ReadonlySet<string>,
	mappingIdentitySeeds: Array<string | null | undefined>,
): void {
	if (!cwd || recordedWorkspaces.has(cwd)) return;
	const known = new Set(
		[
			...repositoryIdentities.values(),
			...mappingIdentitySeeds.map((identity) => normalizeRepositoryWorkspaceIdentity(identity)),
		].filter((identity): identity is string => identity != null),
	);
	const identity = discoverKnownRepositoryIdentity(cwd, known);
	if (identity) repositoryIdentities.set(cwd, identity);
}

function mappingIdentitySeeds(mappings: ScopeMapping[]) {
	return mappings.flatMap((mapping) => [mapping.workspace_identity, mapping.project_pattern]);
}

function repositoryScopeContext(
	db: Database,
	row: SessionScopeRow | null,
	mappings: ScopeMapping[],
	options: RepositoryReadOptions = {},
): RepositoryScopeContext {
	if (mappings.length === 0) return emptyRepositoryScopeContext(row, mappings);
	const mappedWorkspaces = mappings.map((mapping) => mapping.workspace_identity);
	const identitySeeds = mappingIdentitySeeds(mappings);
	const { evidence, indexed } = scopeRepositoryEvidence(
		db,
		row,
		mappedWorkspaces,
		identitySeeds,
		options,
	);
	const repositoryIdentities = evidence.byWorkspace;
	const cwd = normalizeRepositoryWorkspaceIdentity(row?.cwd);
	const ambiguousCwd = Boolean(
		cwd && evidence.recordedWorkspaces.has(cwd) && !repositoryIdentities.has(cwd),
	);
	if (!indexed)
		discoverCurrentWorkspace(cwd, repositoryIdentities, evidence.recordedWorkspaces, identitySeeds);
	const repositoryIdentity = repositoryIdentityForWorkspace(repositoryIdentities, {
		cwd: row?.cwd,
		gitRemote: row?.git_remote ?? null,
		metadataJson: row?.metadata_json,
	});
	if (repositoryIdentity && !indexed) {
		addDiscoveredRepositoryWorkspaces(
			db,
			repositoryIdentities,
			repositoryIdentity,
			identitySeeds,
			options.repositoryIdentitySnapshot,
		);
	}
	const repositoryConflict = hasRepositoryConflict(
		mappings,
		repositoryIdentities,
		repositoryIdentity,
	);
	const unresolvedAmbiguousCwd = ambiguousCwd && !repositoryIdentity;
	let effectiveMappings = mappings;
	if (repositoryConflict || unresolvedAmbiguousCwd) {
		effectiveMappings = [];
	} else if (!ambiguousCwd) {
		effectiveMappings = withRepositoryMappingAliasesFromIdentities(mappings, repositoryIdentities, {
			discoverFilesystem: true,
		});
	}
	return {
		allowRepositoryCwdFallback: !ambiguousCwd && !repositoryConflict,
		mappings: effectiveMappings,
		mappingsSetAside: repositoryConflict || unresolvedAmbiguousCwd,
		repositoryIdentity,
	};
}

function loadSessionScopeRow(db: Database, sessionId: number): SessionScopeRow | null {
	const row = db
		.prepare(
			"SELECT cwd, project, git_remote, git_branch, metadata_json FROM sessions WHERE id = ? LIMIT 1",
		)
		.get(sessionId) as SessionScopeRow | undefined;
	return row ?? null;
}

/**
 * The stamping decision for a session: the scope, and the mapping and reason
 * that chose it. `local_default` is the fallback when nothing routes the
 * session. A mapping can also name the local default scope, which is a route.
 */
export function resolveSessionScope(
	db: Database,
	options: ResolveSessionScopeOptions,
): SessionScopeResolution {
	const session = loadSessionScopeRow(db, options.sessionId);
	const context = repositoryScopeContext(db, session, loadProjectScopeMappings(db), {
		readOnly: options.readOnly,
	});
	return resolveWithContext(session, context, options);
}

/**
 * Resolves each session's mapping from its own folder and remote only, so that no other session,
 * such as one this device may not read, takes part in the answer.
 */
export function createOwnEvidenceScopeResolver(db: Database) {
	const mappings = loadProjectScopeMappings(db);
	return (sessionId: number) => {
		const session = loadSessionScopeRow(db, sessionId);
		const context = emptyRepositoryScopeContext(session, mappings);
		return resolveWithContext(session, context, { sessionId });
	};
}

/** Use only within one split review. Branch and project still participate in every vote. */
export function createReviewScopeResolver(db: Database) {
	const mappings = loadProjectScopeMappings(db);
	const repositoryIdentitySnapshot = mappings.length
		? readRepositoryIdentitySnapshot(db)
		: undefined;
	const contexts = new Map<string, RepositoryScopeContext>();
	return (sessionId: number) => {
		const session = loadSessionScopeRow(db, sessionId);
		const direct = emptyRepositoryScopeContext(session, mappings);
		const key = JSON.stringify([session?.cwd, direct.repositoryIdentity]);
		let context = contexts.get(key);
		if (!context) {
			context = repositoryScopeContext(db, session, mappings, {
				readOnly: true,
				repositoryIdentitySnapshot,
			});
			contexts.set(key, context);
		}
		return resolveWithContext(session, context, { sessionId });
	};
}

function resolveWithContext(
	session: SessionScopeRow | null,
	context: RepositoryScopeContext,
	options: ResolveSessionScopeOptions,
): SessionScopeResolution {
	const resolution = resolveProjectScope({
		allowRepositoryCwdFallback: context.allowRepositoryCwdFallback,
		explicitScopeId: options.explicitScopeId,
		gitRemote: session?.git_remote ?? null,
		gitBranch: session?.git_branch ?? null,
		repositoryIdentity: context.repositoryIdentity,
		cwd: session?.cwd ?? null,
		project: session?.project ?? null,
		workspaceId: options.workspaceId ?? null,
		localDefaultScopeId: options.localDefaultScopeId ?? LOCAL_DEFAULT_SCOPE_ID,
		mappings: context.mappings,
	});
	return { ...resolution, mappingsSetAside: context.mappingsSetAside };
}

/**
 * The stamping decision for a repository known only by its identity, with no
 * checkout: the same matching rules, with each mapping of a checkout path also
 * applying to the repository that checkout belongs to. Reads only.
 */
export function resolveRepositoryIdentityScope(
	db: Database,
	repositoryIdentity: string,
): SessionScopeResolution {
	const mappings = loadProjectScopeMappings(db);
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db);
	const mappingsSetAside = hasRepositoryConflict(
		mappings,
		repositoryIdentities,
		normalizeRepositoryWorkspaceIdentity(repositoryIdentity),
	);
	const resolution = resolveProjectScope({
		allowRepositoryCwdFallback: false,
		repositoryIdentity,
		mappings: mappingsSetAside
			? []
			: withRepositoryMappingAliasesFromIdentities(mappings, repositoryIdentities, {
					discoverFilesystem: true,
				}),
	});
	return { ...resolution, mappingsSetAside };
}

export function resolveSessionScopeId(db: Database, options: ResolveSessionScopeOptions): string {
	const explicitScopeId = clean(options.explicitScopeId);
	if (explicitScopeId) return explicitScopeId;
	return resolveSessionScope(db, options).scopeId;
}

function loadMemoryScopeRow(db: Database, memoryId: number): MemoryScopeRow | null {
	const row = db
		.prepare(
			`SELECT
				mi.id,
				mi.session_id,
				mi.visibility,
				mi.workspace_id,
				mi.workspace_kind,
				mi.scope_id,
				s.cwd,
				s.project,
				s.git_remote,
				s.git_branch,
				s.metadata_json
			 FROM memory_items mi
			 LEFT JOIN sessions s ON s.id = mi.session_id
			 WHERE mi.id = ?
			 LIMIT 1`,
		)
		.get(memoryId) as MemoryScopeRow | undefined;
	return row ?? null;
}

/** Resolve the eventual stamp without writing schema, caches, keys, or memory rows. */
export function resolveMemoryScopeId(
	db: Database,
	memoryId: number,
	options: { mappings?: ScopeMapping[] } = {},
): string | null {
	const row = loadMemoryScopeRow(db, memoryId);
	if (!row) return null;
	const existingScopeId = clean(row.scope_id);
	if (existingScopeId) return existingScopeId;
	const context = repositoryScopeContext(
		db,
		row,
		options.mappings ?? loadProjectScopeMappings(db),
		{ readOnly: true },
	);
	const result = resolveProjectScope({
		allowRepositoryCwdFallback: context.allowRepositoryCwdFallback,
		gitRemote: row.git_remote,
		gitBranch: row.git_branch,
		repositoryIdentity: context.repositoryIdentity,
		cwd: row.cwd,
		project: row.project,
		workspaceId: row.workspace_id,
		localDefaultScopeId: LOCAL_DEFAULT_SCOPE_ID,
		mappings: context.mappings,
	});
	return result.scopeId;
}

function stampMemoryWithoutScope(db: Database, memoryId: number, scopeId: string): void {
	db.prepare(
		`UPDATE memory_items
		 SET scope_id = ?
		 WHERE id = ?
		   AND (scope_id IS NULL OR TRIM(scope_id) = '')`,
	).run(scopeId, memoryId);
}

export function ensureMemoryScopeId(db: Database, memoryId: number): string | null {
	const scopeId = resolveMemoryScopeId(db, memoryId);
	if (!scopeId) return null;
	const row = loadMemoryScopeRow(db, memoryId);
	if (clean(row?.scope_id)) return scopeId;
	stampMemoryWithoutScope(db, memoryId, scopeId);
	return scopeId;
}

/**
 * The scope for an op that sync adds because a memory has none. A shared memory from before
 * scopes is filed in the legacy review, as the scope backfill would file it, so its op waits
 * there whichever of the two reaches the memory first. Every other memory keeps the scope it
 * has or gets one as usual.
 */
export function ensureBackfilledOpScopeId(db: Database, memoryId: number): string | null {
	const row = loadMemoryScopeRow(db, memoryId);
	if (row && belongsInLegacyReview(row)) {
		// Only a recorded review scope is refused to a peer that asks for its snapshot.
		ensureScopeBackfillScopes(db);
		stampMemoryWithoutScope(db, memoryId, LEGACY_SHARED_REVIEW_SCOPE_ID);
	}
	return ensureMemoryScopeId(db, memoryId);
}
