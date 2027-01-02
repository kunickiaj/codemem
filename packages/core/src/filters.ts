/**
 * Filter builder for memory_items queries.
 *
 * Mirrors Python's _extend_memory_filter_clauses in codemem/store/search.py.
 * Builds WHERE clause fragments and parameter arrays from a MemoryFilters object.
 */

import { compiledRead } from "./compiled-read.js";
import { notSetAsideSql } from "./copies-set-aside.js";
import type { Database } from "./db.js";
import { matchingLocalCreationClause } from "./memory-creation-provenance.js";
import { localCreationSourceIds } from "./memory-local-capture.js";
import { ownerFieldSql } from "./memory-owner.js";
import { projectColumnClause, repositoryIdentitySql } from "./project.js";
import { tableExists } from "./schema-lookups.js";
import {
	LEGACY_SHARED_REVIEW_SCOPE_ID,
	LOCAL_DEFAULT_SCOPE_ID,
	MAX_SCOPE_IN_PARAMS,
} from "./scope-resolution.js";
import { resolveVisibleScopeIds } from "./scope-visibility.js";
import { isSharingReads, sharedRead } from "./shared-reads.js";
import type { MemoryFilters } from "./types.js";

/** The Spaces without a coordinator. What this device wrote there stays readable to it. */
const UNMANAGED_SPACES_SQL = `SELECT scope_id FROM replication_scopes
	WHERE authority_type IN ('local', 'manual', 'invite')`;

export interface OwnershipFilterContext {
	actorId: string;
	deviceId: string;
	claimedDeviceIds?: string[];
	legacyActorIds?: string[];
	/**
	 * Apply the local read boundary for replication scopes. This is opt-in so
	 * low-level filter unit tests and non-memory callers can keep using the pure
	 * filter builder, while store/search paths can make scope visibility a hard
	 * invariant.
	 */
	enforceScopeVisibility?: boolean;
	/**
	 * Pre-resolved set of scope_ids this device may read (see
	 * `resolveVisibleScopeIds` in scope-visibility.ts). When present, scope visibility is
	 * enforced with an index-eligible `scope_id IN (...)` predicate instead of
	 * the per-row EXISTS subqueries. Without this set, scopeVisibilityDb resolves
	 * the same decisions. Without either, SQL can grant only unmanaged access.
	 */
	visibleScopeIds?: readonly string[];
	scopeVisibilityDb?: Database;
	/** Public key of the actual runtime signing key; managed reads deny without it. */
	expectedPublicKey?: string;
	/** Lazy read-only actual-key loader; used only for managed scope candidates. */
	loadExpectedPublicKey?: () => string | undefined;
	/**
	 * The withheld sessions, when `withWithheldSessions` already found them. Only for queries of the
	 * same transaction, because access can end after it.
	 */
	withheldSessionIds?: readonly number[];
	/** What `localCreationSourcesForFilter` answers, when the caller asked already. */
	localCreationSources?: string[];
	/** Set by `withSetAsideCopies`. */
	includesSetAside?: boolean;
}

/**
 * The context for a question that is only about access. Reads leave out a copy that the person set
 * aside, but this device may still read it.
 */
export const withSetAsideCopies = <T extends OwnershipFilterContext>(context: T): T => ({
	...context,
	includesSetAside: true,
});

declare const checkedRead: unique symbol;

/**
 * A context with the check on Spaces switched on. Only `resolveOwnershipFilterContext` creates one,
 * so a function that requires it can't be called without the check.
 */
export interface CheckedReadContext extends OwnershipFilterContext {
	readonly enforceScopeVisibility: true;
	readonly visibleScopeIds: readonly string[];
	readonly [checkedRead]: true;
}

export interface FilterResult {
	clauses: string[];
	params: unknown[];
	joinSessions: boolean;
}

/**
 * Normalize a filter value that may be a single string or an array of strings
 * into a clean, non-empty array of trimmed strings.
 */
export function normalizeFilterStrings(value: string | string[] | undefined | null): string[] {
	if (value == null) return [];
	const items = Array.isArray(value) ? value : [value];
	const seen = new Set<string>();
	const normalized: string[] = [];
	for (const item of items) {
		const candidate = String(item).trim();
		if (!candidate || seen.has(candidate)) continue;
		seen.add(candidate);
		normalized.push(candidate);
	}
	return normalized;
}

export function normalizeWorkspaceKinds(value: string | string[] | undefined | null): string[] {
	return normalizeFilterStrings(value)
		.map((raw) => raw.toLowerCase())
		.filter(
			(raw, idx, arr) => (raw === "personal" || raw === "shared") && arr.indexOf(raw) === idx,
		);
}

export function normalizeVisibilityValues(value: string | string[] | undefined | null): string[] {
	return normalizeFilterStrings(value)
		.map((raw) => raw.toLowerCase())
		.filter((raw, idx, arr) => (raw === "private" || raw === "shared") && arr.indexOf(raw) === idx);
}

export function normalizeTrustStates(value: string | string[] | undefined | null): string[] {
	return normalizeFilterStrings(value)
		.map((raw) => raw.toLowerCase())
		.filter(
			(raw, idx, arr) =>
				(raw === "trusted" || raw === "legacy_unknown" || raw === "unreviewed") &&
				arr.indexOf(raw) === idx,
		);
}

/**
 * Add IN / NOT IN clauses for a multi-value filter column.
 * Mirrors Python's _add_multi_value_filter.
 */
function addMultiValueFilter(
	clauses: string[],
	params: unknown[],
	column: string,
	includeValues: string[],
	excludeValues: string[],
): void {
	if (includeValues.length > 0) {
		const placeholders = includeValues.map(() => "?").join(", ");
		clauses.push(`${column} IN (${placeholders})`);
		params.push(...includeValues);
	}
	if (excludeValues.length > 0) {
		const placeholders = excludeValues.map(() => "?").join(", ");
		clauses.push(`(${column} IS NULL OR ${column} NOT IN (${placeholders}))`);
		params.push(...excludeValues);
	}
}

function cleanUniqueStrings(value: string[] | undefined): string[] {
	return [...new Set((value ?? []).map((item) => item.trim()).filter(Boolean))];
}

const OWNERSHIP_ACTOR_SQL = ownerFieldSql("actor_id");
const OWNERSHIP_ORIGIN_DEVICE_SQL = ownerFieldSql("origin_device_id");

function ownershipPredicateSql(context: OwnershipFilterContext): {
	clause: string;
	params: string[];
} {
	const alternatives: string[] = [];
	const params: string[] = [];
	// Guard blank identity: an empty actorId/deviceId must NOT match every
	// ownerless row (mirrors the falsy checks in
	// MemoryStore.buildOwnershipPredicate()). Skip the equality alternative
	// when the value is empty rather than emitting `<expr> = ''`.
	const actorId = context.actorId.trim();
	if (actorId) {
		alternatives.push(`${OWNERSHIP_ACTOR_SQL} = ?`);
		params.push(actorId);
	}
	const deviceId = context.deviceId.trim();
	if (deviceId) {
		alternatives.push(`${OWNERSHIP_ORIGIN_DEVICE_SQL} = ?`);
		params.push(deviceId);
	}
	const claimedDeviceIds = cleanUniqueStrings(context.claimedDeviceIds);
	if (claimedDeviceIds.length > 0) {
		alternatives.push(
			`${OWNERSHIP_ORIGIN_DEVICE_SQL} IN (${claimedDeviceIds.map(() => "?").join(", ")})`,
		);
		params.push(...claimedDeviceIds);
	}
	const legacyActorIds = cleanUniqueStrings(context.legacyActorIds);
	if (legacyActorIds.length > 0) {
		alternatives.push(`${OWNERSHIP_ACTOR_SQL} IN (${legacyActorIds.map(() => "?").join(", ")})`);
		params.push(...legacyActorIds);
	}
	// No usable owner identity → nothing is "mine" (and `theirs` = everything).
	if (alternatives.length === 0) return { clause: "(0 = 1)", params };
	return { clause: `(${alternatives.join(" OR ")})`, params };
}

function localCreationSourcesForFilter(
	context: OwnershipFilterContext,
	visibleScopeIds: readonly string[] | undefined,
): string[] {
	const db = context.scopeVisibilityDb;
	if (!db || !visibleScopeIds) return [];
	const creationClause = matchingLocalCreationClause(db);
	if (!creationClause) return [];
	if (!tableExists(db, "memory_source_bindings")) return [];
	// Check visibility once per scope in the covering index. Keep the scope scan and
	// evidence probe in one statement so neither can outlive its read snapshot.
	// CROSS JOIN keeps SQLite from starting with every creation binding.
	const sql = `WITH outside_scopes AS MATERIALIZED (
			SELECT scope_id FROM memory_items WHERE import_key IS NOT NULL
			GROUP BY scope_id
			HAVING NOT EXISTS (
				SELECT 1 FROM json_each(?) visible WHERE visible.value = COALESCE(memory_items.scope_id, '')
			)
		)
		SELECT 1 FROM outside_scopes
		CROSS JOIN memory_items ON memory_items.scope_id IS outside_scopes.scope_id
		CROSS JOIN memory_source_bindings msb ON memory_items.import_key = msb.entity_id
		WHERE memory_items.import_key IS NOT NULL AND msb.evidence = 'local_creation'
			AND ${creationClause} LIMIT 1`;
	const visible = JSON.stringify(visibleScopeIds);
	const candidate = sharedRead(db, { sql, params: [visible] }, () =>
		compiledRead(db, sql).get(visible),
	);
	return candidate ? localCreationSourceIds(db, context.deviceId.trim(), context) : [];
}

function readableSpaces(
	context: OwnershipFilterContext,
	deviceId: string,
): readonly string[] | undefined {
	if (context.visibleScopeIds) return context.visibleScopeIds;
	if (!context.scopeVisibilityDb) return undefined;
	return resolveVisibleScopeIds(context.scopeVisibilityDb, deviceId, context);
}

/** The check on Spaces, and with it the person's choice between copies of one memory. */
function addScopeVisibilityFilter(
	clauses: string[],
	params: unknown[],
	context: OwnershipFilterContext | undefined,
	resolvedBranches?: FilterResult[],
): void {
	if (!context?.enforceScopeVisibility) return;
	addReadableSpacesFilter(clauses, params, context, resolvedBranches);
	if (context.includesSetAside) return;
	const shown = notSetAsideSql(context.scopeVisibilityDb, "memory_items.id");
	for (const branch of [{ clauses }, ...(resolvedBranches ?? [])]) branch.clauses.push(shown);
}

function addReadableSpacesFilter(
	clauses: string[],
	params: unknown[],
	context: OwnershipFilterContext,
	resolvedBranches?: FilterResult[],
): void {
	const deviceId = context.deviceId.trim();
	if (!deviceId) {
		clauses.push("0 = 1");
		return;
	}
	// Blank/NULL scope_id is treated as local-default for read visibility.
	// Migration backfill promotes legacy rows to explicit scopes asynchronously,
	// but until that completes those rows must remain visible to their owning
	// device exactly the way local-default rows are.
	const visibleScopeIds = readableSpaces(context, deviceId);
	// Mutable origin fields cannot prove managed authorship. Retain this legacy
	// exception only for explicitly unmanaged scopes, even after membership loss.
	// A legacy 'local' origin with an import key may be a foreign replica.
	const unmanagedAuthored = `(memory_items.scope_id IN (${UNMANAGED_SPACES_SQL}) AND ((${OWNERSHIP_ORIGIN_DEVICE_SQL} = ? AND ? <> 'local')
		OR (${OWNERSHIP_ORIGIN_DEVICE_SQL} = 'local'
			AND COALESCE(TRIM(memory_items.import_key), '') = '')))`;
	let authored = unmanagedAuthored;
	const authoredBranches: FilterResult[] = [
		{ clauses: [unmanagedAuthored], params: [deviceId, deviceId], joinSessions: false },
	];
	const sourceIds =
		context.localCreationSources ?? localCreationSourcesForFilter(context, visibleScopeIds);
	if (sourceIds.length && context.scopeVisibilityDb) {
		// Immutable creation history can also remain readable in managed scopes.
		const bindingFilter = `msb.evidence = 'local_creation'
			AND msb.source_device_id IN (${sourceIds.map(() => "?").join(", ")})`;
		const creationClause = matchingLocalCreationClause(context.scopeVisibilityDb);
		authored = `(${authored} OR EXISTS (SELECT 1 FROM memory_source_bindings msb
			WHERE msb.entity_id = memory_items.import_key AND ${bindingFilter}
			AND ${creationClause}))`;
		// Drive this exceptional branch from creation bindings/import keys rather
		// than inspecting provenance JSON for every row in every unreadable scope.
		authoredBranches.push({
			clauses: [
				`memory_items.id IN (SELECT id FROM memory_items
					WHERE import_key IN (SELECT msb.entity_id FROM memory_source_bindings msb WHERE ${bindingFilter}))`,
				`${creationClause}`,
				`NOT COALESCE(${unmanagedAuthored}, 0)`,
			],
			params: [...sourceIds, deviceId, deviceId],
			joinSessions: false,
		});
	}
	if (visibleScopeIds !== undefined) {
		addResolvedScopeVisibilityFilter(
			clauses,
			params,
			visibleScopeIds,
			authored,
			deviceId,
			authoredBranches,
			resolvedBranches,
		);
		params.push(...sourceIds);
		return;
	}
	// DB-less callers cannot validate managed proof. Preserve local/manual/invite
	// membership behavior, but never let raw coordinator rows grant permission.
	clauses.push(`(
		COALESCE(TRIM(memory_items.scope_id), '') IN (?, ?, ?)
		OR EXISTS (
			SELECT 1
			FROM replication_scopes rs
			WHERE rs.scope_id = memory_items.scope_id
			  AND rs.status = 'active'
			  AND rs.authority_type = 'local'
		)
		OR EXISTS (
			SELECT 1
			FROM scope_memberships sm
			JOIN replication_scopes rs ON rs.scope_id = sm.scope_id
			WHERE sm.scope_id = memory_items.scope_id
			  AND sm.device_id = ?
			  AND sm.status = 'active'
			  AND rs.status = 'active'
			  AND rs.authority_type IN ('local', 'manual', 'invite')
			  AND sm.membership_epoch >= rs.membership_epoch
		)
		OR ${authored}
	)`);
	params.push(
		"",
		LOCAL_DEFAULT_SCOPE_ID,
		LEGACY_SHARED_REVIEW_SCOPE_ID,
		deviceId,
		deviceId,
		deviceId,
	);
}

function addResolvedScopeVisibilityFilter(
	clauses: string[],
	params: unknown[],
	visibleScopeIds: readonly string[],
	authored: string,
	deviceId: string,
	authoredBranches: FilterResult[],
	resolvedBranches?: FilterResult[],
): void {
	let scopeClause = "0 = 1";
	const scopeParams: unknown[] = [];
	if (visibleScopeIds.length > MAX_SCOPE_IN_PARAMS) {
		scopeClause = "memory_items.scope_id IN (SELECT value FROM json_each(?))";
		scopeParams.push(JSON.stringify(visibleScopeIds));
	} else if (visibleScopeIds.length > 0) {
		scopeClause = `memory_items.scope_id IN (${visibleScopeIds.map(() => "?").join(", ")})`;
		scopeParams.push(...visibleScopeIds);
	}
	if (resolvedBranches) {
		// UNION ALL consumers must not count NULL, visible and authored rows twice.
		// Keep the full authored predicate, including immutable managed creation proof.
		resolvedBranches.push(
			{ clauses: ["memory_items.scope_id IS NULL"], params: [], joinSessions: false },
			{ clauses: [scopeClause], params: scopeParams, joinSessions: false },
			...authoredBranches.map((branch) => ({
				clauses: ["memory_items.scope_id IS NOT NULL", `NOT (${scopeClause})`, ...branch.clauses],
				params: [...scopeParams, ...branch.params],
				joinSessions: false,
			})),
		);
		return;
	}
	params.push(...scopeParams);
	clauses.push(`(memory_items.scope_id IS NULL OR ${scopeClause} OR ${authored})`);
	params.push(deviceId, deviceId);
}

/**
 * Disjoint equivalents of the central read filter for UNION ALL aggregates.
 * Unresolved/DB-less contexts retain the exact ordinary filter as one branch.
 * Resolve on every call: these branches are not an authorization cache.
 */
export function buildFilterBranchesWithContext(
	filters: MemoryFilters | undefined | null,
	ownership?: OwnershipFilterContext,
): FilterResult[] {
	if (ownership?.visibleScopeIds === undefined) {
		return [buildFilterClausesWithContext(filters, ownership)];
	}
	const branches: FilterResult[] = [];
	const clauses: string[] = [];
	const params: unknown[] = [];
	addScopeVisibilityFilter(clauses, params, ownership, branches);
	const common = buildFilterClausesWithContext(
		filters,
		ownership ? { ...ownership, enforceScopeVisibility: false } : undefined,
	);
	if (!branches.length) branches.push({ clauses, params, joinSessions: false });
	return branches.map((branch) => ({
		clauses: [...branch.clauses, ...common.clauses],
		params: [...branch.params, ...common.params],
		joinSessions: common.joinSessions,
	}));
}

/**
 * What a read of current memories starts from. An active memory can still have a deletion time,
 * which an import can leave, and it counts as deleted.
 */
export const LIVE_MEMORY_CLAUSES: readonly string[] = [
	"memory_items.active = 1",
	"memory_items.deleted_at IS NULL",
];

/**
 * Build WHERE clause fragments from a MemoryFilters object.
 *
 * Returns clauses, params, and whether the sessions table must be joined.
 * The caller is responsible for prepending `memory_items.active = 1` or
 * similar base conditions — this function only appends filter-specific clauses.
 */
export function buildFilterClauses(filters: MemoryFilters | undefined | null): FilterResult {
	return buildFilterClausesWithContext(filters);
}

/**
 * The Spaces that stored memories name, except the ones in the JSON list. It goes from each Space to
 * the next in the index, one step per Space, because DISTINCT reads an entry for every memory. The
 * CROSS JOIN after it makes SQLite start here, and most stores have no such Space.
 */
const OTHER_SPACES_SQL = `WITH RECURSIVE stored(scope_id) AS (
		SELECT MIN(scope_id) FROM memory_items
		UNION ALL SELECT (SELECT MIN(later.scope_id) FROM memory_items later
			WHERE later.scope_id > stored.scope_id)
		FROM stored WHERE stored.scope_id IS NOT NULL)
	SELECT scope_id FROM stored
	WHERE scope_id IS NOT NULL AND scope_id NOT IN (SELECT value FROM json_each(?))`;

/** Whether any memory is stored in a Space that isn't in the list. */
export function hasMemoriesInOtherSpaces(db: Database, scopeIds: readonly string[]): boolean {
	return db.prepare(`${OTHER_SPACES_SQL} LIMIT 1`).get(JSON.stringify(scopeIds)) !== undefined;
}

/**
 * SQL that lists one column of every stored memory that the reader may not read, forgotten memories
 * included. With `session_id` these are the withheld sessions, see `sessionsWithUnreadableMemories`.
 * Null when the context doesn't check Spaces.
 */
export function unreadableMemoriesSql(
	ownership: OwnershipFilterContext | undefined,
	column: "session_id" | "user_prompt_id",
): { sql: string; params: unknown[] } | null {
	if (!ownership?.enforceScopeVisibility && !ownership?.visibleScopeIds) return null;
	const visibleScopeIds = readableSpaces(ownership, ownership.deviceId.trim());
	const access = { ...ownership, enforceScopeVisibility: true, visibleScopeIds };
	const localCreationSources = localCreationSourcesForFilter(access, visibleScopeIds);
	const { clauses, params } = buildFilterClausesWithContext(
		null,
		withSetAsideCopies({ ...access, localCreationSources }),
	);
	const unreadable = `NOT COALESCE((${clauses.join(" AND ")}), 0)`;
	if (!visibleScopeIds) {
		return {
			sql: `SELECT memory_items.${column} FROM memory_items
				WHERE memory_items.scope_id IS NOT NULL AND memory_items.${column} IS NOT NULL
					AND ${unreadable}`,
			params,
		};
	}
	const hasProof = localCreationSources.length > 0;
	const check = hasProof
		? unreadable
		: `CASE WHEN memory_items.scope_id NOT IN (${UNMANAGED_SPACES_SQL}) THEN 1
			WHEN memory_items.id IN (${MAYBE_WRITTEN_HERE_SQL}) THEN ${unreadable} ELSE 1 END`;
	const checkParams = hasProof ? params : [ownership.deviceId.trim(), ...params];
	// `unlikely` keeps SQLite on the index. By statistics from before another Space was stored, it
	// would read every memory once per Space.
	return {
		sql: `SELECT memory_items.${column} FROM (${OTHER_SPACES_SQL}) other_spaces
			CROSS JOIN memory_items ON unlikely(memory_items.scope_id = other_spaces.scope_id)
			WHERE memory_items.${column} IS NOT NULL AND ${check}`,
		params: [JSON.stringify(visibleScopeIds), ...checkParams],
	};
}

/**
 * The memories in another Space that this device may have written, by an index alone. No other memory
 * there is readable, unless the device has proof of its own creations. The full check has to open the
 * wide memory row, so CASE runs it for these only. The `+` keeps SQLite on the index with both columns.
 */
const MAYBE_WRITTEN_HERE_SQL = `SELECT written.id FROM memory_items written
	WHERE +written.scope_id IN (${UNMANAGED_SPACES_SQL})
		AND TRIM(COALESCE(written.origin_device_id, '')) IN ('', 'local', ?)`;

/** The sessions that SQL from `unreadableMemoriesSql` lists, each one once. */
export function readUnreadableSessionIds(
	db: Database,
	{ sql, params }: { sql: string; params: unknown[] },
): readonly number[] {
	return sharedRead(
		db,
		{ sql, params },
		() =>
			db
				.prepare(`SELECT DISTINCT session_id FROM (${sql})`)
				.pluck()
				.all(...params) as number[],
	);
}

/** The withheld sessions while reads are shared, because every query of a pack asks for them. */
function sharedWithheldSessionIds(
	ownership: OwnershipFilterContext | undefined,
): readonly number[] | undefined {
	const db = ownership?.scopeVisibilityDb;
	if (!db || !isSharingReads(db)) return undefined;
	const unreadable = unreadableMemoriesSql(ownership, "session_id");
	return unreadable ? readUnreadableSessionIds(db, unreadable) : undefined;
}

/**
 * SQL that lists the withheld sessions, see `sessionsWithUnreadableMemories`. Null when there are
 * none or the context doesn't check Spaces.
 */
export function withheldSessionsSql(
	ownership: OwnershipFilterContext | undefined,
): { sql: string; params: unknown[] } | null {
	const found = ownership?.withheldSessionIds ?? sharedWithheldSessionIds(ownership);
	if (!found) return unreadableMemoriesSql(ownership, "session_id");
	if (found.length === 0) return null;
	return { sql: "SELECT value FROM json_each(?)", params: [JSON.stringify(found)] };
}

/**
 * The Project to show for a memory, for a query that joins `sessions`: the session's, or the
 * memory's own label when the session is withheld.
 */
export function shownProjectSql(ownership: OwnershipFilterContext): {
	sql: string;
	params: unknown[];
} {
	const withheld = withheldSessionsSql(ownership);
	if (!withheld) return { sql: "sessions.project", params: [] };
	return {
		sql: `CASE WHEN sessions.id IN (${withheld.sql})
			THEN memory_items.project ELSE sessions.project END`,
		params: withheld.params,
	};
}

/**
 * Matches the memories of one Project, for a query that joins `sessions`. The session's Project
 * comes first, because moves change it. In a withheld session only the memory's own label counts.
 * Null when `project` names none.
 */
export function memoryProjectClause(
	project: string,
	ownership: OwnershipFilterContext | undefined,
	options: { memories?: string; alias?: MemoryFilters["projectRecallAlias"] } = {},
): { clause: string; params: unknown[] } | null {
	const { memories = "memory_items", alias } = options;
	const column = `COALESCE(sessions.project, ${memories}.project)`;
	const usual = projectColumnClause(column, project);
	if (!usual.clause) return null;
	if (alias) {
		const recorded = repositoryIdentitySql("sessions.metadata_json");
		usual.clause = `(${usual.clause} OR (${column} = ? AND
			 COALESCE(NULLIF(TRIM(${recorded}), ''), TRIM(sessions.git_remote)) = ?))`;
		usual.params.push(alias.label, alias.repositoryIdentity);
	}
	const withheld = withheldSessionsSql(ownership);
	if (!withheld) return usual;
	// A match by the label or remote of a withheld session would tell what they are.
	const own = projectColumnClause(`${memories}.project`, project);
	return {
		clause: `CASE WHEN sessions.id IN (${withheld.sql}) THEN ${own.clause} ELSE ${usual.clause} END`,
		params: [...withheld.params, ...own.params, ...usual.params],
	};
}

function addProjectFilter(
	filters: MemoryFilters,
	ownership: OwnershipFilterContext | undefined,
	result: FilterResult,
): void {
	if (!filters.project) return;
	const filter = memoryProjectClause(filters.project, ownership, {
		alias: filters.projectRecallAlias,
	});
	if (!filter) return;
	result.clauses.push(filter.clause);
	result.params.push(...filter.params);
	result.joinSessions = true;
}

export function buildFilterClausesWithContext(
	filters: MemoryFilters | undefined | null,
	ownership?: OwnershipFilterContext,
): FilterResult {
	const result: FilterResult = { clauses: [], params: [], joinSessions: false };
	const { clauses, params } = result;
	addScopeVisibilityFilter(clauses, params, ownership);
	if (!filters) return result;

	// Single kind filter — guard against non-string kinds from untyped
	// JSON request bodies (a number/bool would otherwise become a broken
	// bound parameter).
	if (typeof filters.kind === "string" && filters.kind) {
		clauses.push("memory_items.kind = ?");
		params.push(filters.kind);
	}
	if (filters.session_id) {
		clauses.push("memory_items.session_id = ?");
		params.push(filters.session_id);
	}
	if (filters.since) {
		clauses.push("memory_items.created_at >= ?");
		params.push(filters.since);
	}

	const ownershipScope = String(filters.ownership_scope ?? "")
		.trim()
		.toLowerCase();
	if (ownership && (ownershipScope === "mine" || ownershipScope === "theirs")) {
		const ownedPredicate = ownershipPredicateSql(ownership);
		if (ownershipScope === "mine") {
			clauses.push(ownedPredicate.clause);
		} else {
			clauses.push(`NOT ${ownedPredicate.clause}`);
		}
		params.push(...ownedPredicate.params);
	}

	addProjectFilter(filters, ownership, result);

	// Visibility
	addMultiValueFilter(
		clauses,
		params,
		"memory_items.visibility",
		normalizeVisibilityValues(filters.include_visibility ?? filters.visibility),
		normalizeVisibilityValues(filters.exclude_visibility),
	);

	// Replication scope filters. These are an explicit narrowing layer and are
	// always intersected with the central scope-visibility gate above when the
	// caller enables it.
	addMultiValueFilter(
		clauses,
		params,
		"memory_items.scope_id",
		normalizeFilterStrings(filters.include_scope_ids ?? filters.scope_id),
		normalizeFilterStrings(filters.exclude_scope_ids),
	);

	// Workspace IDs
	addMultiValueFilter(
		clauses,
		params,
		"memory_items.workspace_id",
		normalizeFilterStrings(filters.include_workspace_ids),
		normalizeFilterStrings(filters.exclude_workspace_ids),
	);

	// Workspace kinds
	addMultiValueFilter(
		clauses,
		params,
		"memory_items.workspace_kind",
		normalizeWorkspaceKinds(filters.include_workspace_kinds),
		normalizeWorkspaceKinds(filters.exclude_workspace_kinds),
	);

	// Actor IDs
	addMultiValueFilter(
		clauses,
		params,
		"memory_items.actor_id",
		normalizeFilterStrings(filters.include_actor_ids),
		normalizeFilterStrings(filters.exclude_actor_ids),
	);

	// Trust states
	addMultiValueFilter(
		clauses,
		params,
		"memory_items.trust_state",
		normalizeTrustStates(filters.include_trust_states),
		normalizeTrustStates(filters.exclude_trust_states),
	);

	return result;
}
