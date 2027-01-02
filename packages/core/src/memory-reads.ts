/**
 * The memory reads that decide what an Identity may see, as functions over a connection
 * and an Identity.
 *
 * `MemoryStore` answers `get`, `recent`, `recentByKinds` and its ownership checks through
 * these functions. {@link createMemoryReadHandle} answers the same questions on any
 * connection, including a read-only one, for an Identity it is given. It reads no
 * configuration, environment or key file, so code that runs away from the store, such as a
 * worker thread, sees exactly what the store would show that Identity.
 */

import { and, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { notSetAsideSql, setAsideAmong } from "./copies-set-aside.js";
import { type Database, fromJson } from "./db.js";
import {
	buildFilterClausesWithContext,
	type CheckedReadContext,
	LIVE_MEMORY_CLAUSES,
	type OwnershipFilterContext,
	withSetAsideCopies,
} from "./filters.js";
import { canClaimLocalOrigin, hasUnattributedOrigin } from "./local-origin-claim.js";
import { ownerOf } from "./memory-owner.js";
import { projectCandidateClause } from "./project-candidates.js";
import { resolveSameActorPeerIds } from "./same-actor-peers.js";
import { resolveVisibleScopeIds, type ScopeVisibilityOptions } from "./scope-visibility.js";
import type { StoreHandle } from "./search.js";
import { shownAuthors } from "./shown-memory-author.js";
import { summaryContinuityFilter } from "./summary-memory.js";
import { shownVisibility } from "./sync-replication.js";
import type { MemoryFilters, MemoryItem, MemoryItemResponse, MemoryResult } from "./types.js";

type OwnedItem = MemoryItem | MemoryResult | Record<string, unknown>;

/** Whose reads these are: the acting person and the device they act from. */
interface ReaderIdentity {
	readonly actorId: string;
	readonly deviceId: string;
}

/** What building the ownership and scope-visibility filter context needs from a reader. */
interface FilterContextSource extends ReaderIdentity {
	readonly db: Database;
	sameActorPeerIds(): string[];
}

/** What snapshotting the ownership predicate needs from a reader. */
interface OwnershipSource extends ReaderIdentity {
	sameActorPeerIds(): string[];
}

/** What a filtered memory query needs from a reader. */
interface FilteredQuerySource {
	readonly db: Database;
	ownershipFilterContext(): OwnershipFilterContext;
}

/** Trim a string value, returning null for empty/non-string. Matches Python's _clean_optional_str. */
export function cleanStr(value: unknown): string | null {
	if (value == null || typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function countQuestionPlaceholders(clause: string): number {
	return (clause.match(/\?/g) ?? []).length;
}

function sqlFromParameterizedClause(clause: string, params: unknown[]): SQL {
	const parts = clause.split("?");
	let acc: SQL = sql.raw(parts[0] ?? "");
	for (let i = 1; i < parts.length; i++) {
		acc = sql`${acc}${params[i - 1]}${sql.raw(parts[i] ?? "")}`;
	}
	return acc;
}

function buildWhereSql(clauses: string[], params: unknown[]): SQL {
	const sqlClauses: SQL[] = [];
	let cursor = 0;
	for (const clause of clauses) {
		const count = countQuestionPlaceholders(clause);
		const clauseParams = params.slice(cursor, cursor + count);
		sqlClauses.push(sqlFromParameterizedClause(clause, clauseParams));
		cursor += count;
	}
	if (cursor !== params.length) {
		throw new Error("filter parameter mismatch while building SQL clauses");
	}
	if (sqlClauses.length === 1) return sqlClauses[0] ?? sql`1=1`;
	const combined = and(...sqlClauses);
	if (!combined) throw new Error("failed to combine filter SQL clauses");
	return combined;
}

/**
 * A stored row without its dedup key, for every reader that hands whole rows out. Whether a row
 * has a key can depend on a memory in a Space that this device can't read.
 */
export function withoutDedupKey<Row extends object>(row: Row): Row {
	const { dedup_key: _dedupKey, ...rest } = row as Row & { dedup_key?: unknown };
	return rest as Row;
}

/**
 * Parse a row's metadata_json string into a plain object.
 * Returns a new MemoryItemResponse with metadata_json as a parsed object.
 */
export function parseMetadata(row: MemoryItem): MemoryItemResponse {
	const { metadata_json, ...rest } = withoutDedupKey(row);
	return { ...rest, visibility: shownVisibility(row), metadata_json: fromJson(metadata_json) };
}

const queryWrappers = new WeakMap<Database, ReturnType<typeof drizzle>>();

/** One Drizzle wrapper per connection, for the parameterized SQL the filters produce. */
function queries(db: Database): ReturnType<typeof drizzle> {
	let wrapper = queryWrappers.get(db);
	if (!wrapper) {
		wrapper = drizzle(db);
		queryWrappers.set(db, wrapper);
	}
	return wrapper;
}

/**
 * Build the ownership/scope-visibility filter context for SQL filter
 * builders. Snapshots claimed same-actor peers (and their legacy-sync actor
 * ids) once so `ownership_scope=mine/theirs` SQL matches
 * {@link snapshotOwnershipPredicate}.
 */
export function resolveOwnershipFilterContext(
	reader: FilterContextSource,
	options: ScopeVisibilityOptions,
): CheckedReadContext {
	const claimedDeviceIds = reader.sameActorPeerIds();
	const context: OwnershipFilterContext = {
		actorId: reader.actorId,
		deviceId: reader.deviceId,
		claimedDeviceIds,
		legacyActorIds: claimedDeviceIds.map((peerId) => `legacy-sync:${peerId}`),
		enforceScopeVisibility: true,
		// Resolve the visible scope set once per request so the SQL filter can
		// use the index-eligible `scope_id IN (...)` fast path instead of the
		// per-row EXISTS predicate. Fronts get()/recent()/recentByKinds() and
		// every viewer-server route.
		visibleScopeIds: resolveVisibleScopeIds(reader.db, reader.deviceId, options),
		scopeVisibilityDb: reader.db,
		expectedPublicKey: options.expectedPublicKey,
		loadExpectedPublicKey: options.loadExpectedPublicKey,
	};
	return context as CheckedReadContext;
}

/**
 * Reads the Spaces this device may read and the rows in one snapshot. A refusal that another process
 * stores in between then hides both or neither.
 */
export function inOneSnapshot<T>(db: Database, read: () => T): T {
	return db.inTransaction ? read() : db.transaction(read)();
}

/**
 * Snapshot the current ownership state into a fast inline predicate.
 *
 * The closure captures the actor + device + claimed-peer sets at construction
 * time and returns synchronous boolean checks without touching sqlite. Because
 * the snapshot is frozen, callers should rebuild the predicate once per request.
 */
export function snapshotOwnershipPredicate(reader: OwnershipSource): (item: OwnedItem) => boolean {
	const peerIds = reader.sameActorPeerIds();
	const claimedDeviceIds = new Set(peerIds);
	const legacyActorIds = new Set(peerIds.map((peerId) => `legacy-sync:${peerId}`));
	const ownerActorId = reader.actorId;
	const ownerDeviceId = reader.deviceId;
	return (item) => {
		const { actorId, deviceId } = ownerOf(item as Record<string, unknown>);
		if (actorId === ownerActorId) return true;
		if (deviceId === ownerDeviceId) return true;
		if (deviceId && claimedDeviceIds.has(deviceId)) return true;
		if (actorId && legacyActorIds.has(actorId)) return true;
		return false;
	};
}

/**
 * Fetch a single memory item by ID.
 * Returns null if not found (does not filter by active status).
 */
export function getMemory(
	reader: FilteredQuerySource,
	memoryId: number,
): MemoryItemResponse | null {
	const row = inOneSnapshot(reader.db, () => {
		const filterResult = buildFilterClausesWithContext(null, reader.ownershipFilterContext());
		const whereSql = buildWhereSql(
			["memory_items.id = ?", ...filterResult.clauses],
			[memoryId, ...filterResult.params],
		);
		return queries(reader.db).get<MemoryItem>(
			sql`SELECT memory_items.* FROM memory_items WHERE ${whereSql}`,
		);
	});
	if (!row) return null;
	return parseMetadata(row);
}

/**
 * Which of `memoryIds` may be delivered to the reader now: memories it may see that are
 * active and not deleted. {@link getMemory} also returns a forgotten memory to a reader who
 * may see it. A pack must not.
 */
export function deliverableMemoryIds(
	reader: FilteredQuerySource,
	memoryIds: readonly number[],
): Set<number> {
	if (memoryIds.length === 0) return new Set();
	const rows = inOneSnapshot(reader.db, () =>
		queries(reader.db).all<{ id: number }>(
			sql`SELECT memory_items.id FROM memory_items WHERE ${deliverableWhere(reader, memoryIds)}`,
		),
	);
	return new Set(rows.map((row) => row.id));
}

/** The stored rows of {@link deliverableMemoryIds}, every column as it is stored. */
export function deliverableMemories(
	reader: FilteredQuerySource,
	memoryIds: readonly number[],
): MemoryItem[] {
	if (memoryIds.length === 0) return [];
	return inOneSnapshot(reader.db, () =>
		queries(reader.db).all<MemoryItem>(
			sql`SELECT memory_items.* FROM memory_items WHERE ${deliverableWhere(reader, memoryIds)}`,
		),
	);
}

function deliverableWhere(reader: FilteredQuerySource, memoryIds: readonly number[]): SQL {
	const filterResult = buildFilterClausesWithContext(null, reader.ownershipFilterContext());
	return buildWhereSql(
		[
			"memory_items.id IN (SELECT value FROM json_each(?))",
			...LIVE_MEMORY_CLAUSES,
			...filterResult.clauses,
		],
		[JSON.stringify(memoryIds), ...filterResult.params],
	);
}

/** The session's memories that {@link getMemory} would return, forgotten ones included. */
export function readableSessionMemoryIds(
	reader: FilteredQuerySource,
	sessionId: number,
): Set<number> {
	const rows = inOneSnapshot(reader.db, () => {
		const filterResult = buildFilterClausesWithContext(null, reader.ownershipFilterContext());
		const whereSql = buildWhereSql(
			["memory_items.session_id = ?", ...filterResult.clauses],
			[sessionId, ...filterResult.params],
		);
		return queries(reader.db).all<{ id: number }>(
			sql`SELECT memory_items.id FROM memory_items WHERE ${whereSql}`,
		);
	});
	return new Set(rows.map((row) => row.id));
}

/**
 * The rows {@link getMemory} would return whose key is stored more than once, forgotten ones and
 * those that the person set aside included. The other row can be one the reader may not see, so a
 * key can come back only once.
 */
export function readableRowsStoredTwice(reader: FilteredQuerySource): MemoryItem[] {
	return selectWithSetAside(
		reader,
		`memory_items.import_key IN (SELECT import_key FROM memory_items
			WHERE import_key IS NOT NULL GROUP BY import_key HAVING COUNT(*) > 1)`,
	);
}

/**
 * The readable copies of the memory that this row is a copy of, the row included. Empty when the
 * reader may not read that row, as for a row that doesn't exist.
 */
export function readableCopiesOf(reader: FilteredQuerySource, memoryId: number): MemoryItem[] {
	const rows = selectWithSetAside(
		reader,
		`(memory_items.id = ? OR memory_items.import_key =
			(SELECT import_key FROM memory_items WHERE id = ?))`,
		[memoryId, memoryId],
	);
	return rows.some(({ id }) => id === memoryId) ? rows : [];
}

export interface OtherCopies {
	/** The same for every copy of the memory. */
	key: string;
	/** Whether another copy could be used: it is in use, or the person set it aside. */
	usable: boolean;
	/** Whether more than one copy still counts, so that no copy was picked. */
	undecided: boolean;
}

/**
 * Which of these memories the reader can read another copy of. One lookup in the index of the keys
 * serves them all. Copies are read only for a memory that is stored more than once.
 */
export function readOtherCopies(
	reader: FilteredQuerySource,
	memoryIds: readonly number[],
): Map<number, OtherCopies> {
	return inOneSnapshot(reader.db, () => {
		const keys = reader.db
			.prepare(`SELECT import_key FROM memory_items WHERE import_key IN (
				SELECT import_key FROM memory_items WHERE id IN (SELECT value FROM json_each(?)))
				GROUP BY import_key HAVING COUNT(*) > 1`)
			.pluck()
			.all(JSON.stringify(memoryIds)) as string[];
		if (keys.length === 0) return new Map();
		const condition = "memory_items.import_key IN (SELECT value FROM json_each(?))";
		const copies = rowsWithSetAside(reader, condition, [JSON.stringify(keys)]);
		const asked = new Set(memoryIds);
		const setAside = setAsideAmong(
			reader.db,
			copies.map(({ id }) => id),
		);
		return new Map(
			[...Map.groupBy(copies, ({ import_key }) => import_key).values()]
				.filter((ofOne) => ofOne.length > 1)
				.flatMap((ofOne) => {
					const key = String(ofOne[0]?.import_key);
					const undecided = ofOne.filter(({ id }) => !setAside.has(id)).length > 1;
					const isUsable = (id: number) => ofOne.some((other) => other.id !== id && isInUse(other));
					return ofOne
						.filter(({ id }) => asked.has(id))
						.map(({ id }): [number, OtherCopies] => [id, { key, usable: isUsable(id), undecided }]);
				}),
		);
	});
}

const isInUse = ({ active, deleted_at }: MemoryItem) => active === 1 && !deleted_at;

/** The readable copies that the person set aside, also when no other copy is left. */
export function readableSetAsideRows(reader: FilteredQuerySource): MemoryItem[] {
	return selectWithSetAside(reader, `NOT (${notSetAsideSql(reader.db, "memory_items.id")})`);
}

function selectWithSetAside(
	reader: FilteredQuerySource,
	condition: string,
	params: unknown[] = [],
): MemoryItem[] {
	return inOneSnapshot(reader.db, () => rowsWithSetAside(reader, condition, params));
}

function rowsWithSetAside(
	reader: FilteredQuerySource,
	condition: string,
	params: unknown[],
): MemoryItem[] {
	const context = withSetAsideCopies(reader.ownershipFilterContext());
	const filterResult = buildFilterClausesWithContext(null, context);
	const whereSql = buildWhereSql(
		[condition, ...filterResult.clauses],
		[...params, ...filterResult.params],
	);
	return queries(reader.db).all<MemoryItem>(
		sql`SELECT memory_items.* FROM memory_items WHERE ${whereSql} ORDER BY memory_items.id`,
	);
}

/** What {@link unverifiedAuthorIds} needs from a reader. */
interface AuthorSource {
	readonly db: Database;
	readonly deviceId: string;
	memoryOwnedBySelf(item: OwnedItem): boolean;
	buildOwnershipPredicate?(): (item: OwnedItem) => boolean;
}

/** How pack text marks a memory: not this person's, or from another device with no verified author. */
export type AuthorMark = true | "not_verified";

/**
 * The mark for each of `memoryIds` that the reader and their linked devices are not known to have
 * written. For a memory from another device that the author check looked at, the check answers.
 * Otherwise a memory with no recorded device counts as the reader's unless it was imported or synced.
 * The author columns are read again here because some pack rows carry no author.
 */
export function unverifiedAuthorIds(
	reader: AuthorSource,
	memoryIds: readonly number[],
): Map<number, AuthorMark> {
	if (memoryIds.length === 0) return new Map();
	const owned =
		reader.buildOwnershipPredicate?.() ?? ((item: OwnedItem) => reader.memoryOwnedBySelf(item));
	const rows = queries(reader.db).all<{
		id: number;
		actor_id: string | null;
		origin_device_id: string | null;
	}>(
		sql`SELECT id, actor_id, origin_device_id FROM memory_items
			WHERE id IN (SELECT value FROM json_each(${JSON.stringify(memoryIds)}))`,
	);
	// Without a recorded device the actor proves nothing: every store starts as "local:local",
	// and turning on sync rewrites that to the reader's actor, including on imported rows.
	const known = (row: (typeof rows)[number]) =>
		hasUnattributedOrigin(row.origin_device_id)
			? canClaimLocalOrigin(reader.db, row.id)
			: owned(row);
	const marks = new Map<number, AuthorMark>(
		rows.filter((row) => !known(row)).map((row) => [row.id, true]),
	);
	for (const [id, author] of shownAuthors(reader.db, reader.deviceId, memoryIds)) {
		// A memory from before author checks keeps the mark above, or every one of them from the
		// reader's own other computer would read as unverified.
		if (author.check === "unchecked") continue;
		if (author.check === "unconfirmed") marks.set(id, "not_verified");
		else if (!author.self) marks.set(id, true);
		else marks.delete(id);
	}
	return marks;
}

export interface RecentMemoriesQuery {
	limit: number;
	filters: MemoryFilters | null | undefined;
	offset: number;
	summarySessionId: number | null | undefined;
}

/** Recent active memories matching `baseClauses`, newest first. */
function recentMatching(
	reader: FilteredQuerySource,
	base: { clauses: string[]; params: unknown[] },
	query: RecentMemoriesQuery,
): MemoryItemResponse[] {
	const filterResult = buildFilterClausesWithContext(
		query.filters,
		reader.ownershipFilterContext(),
	);
	// Automatic continuity applies inside the query so LIMIT counts eligible rows only.
	const continuity = summaryContinuityFilter(query.summarySessionId);
	const candidates = projectCandidateClause(reader.db, query.filters);
	const allClauses = [
		...base.clauses,
		...(candidates ? [candidates.clause] : []),
		...filterResult.clauses,
		...continuity.clauses,
	];
	const params = [
		...base.params,
		...(candidates?.params ?? []),
		...filterResult.params,
		...continuity.params,
	];
	const whereSql = buildWhereSql(allClauses, params);

	const fromSql = filterResult.joinSessions
		? sql.raw("memory_items JOIN sessions ON sessions.id = memory_items.session_id")
		: sql.raw("memory_items");

	const rows = queries(reader.db).all<MemoryItem>(
		sql`SELECT memory_items.* FROM ${fromSql}
				WHERE ${whereSql}
				ORDER BY created_at DESC, id DESC
				LIMIT ${query.limit} OFFSET ${Math.max(query.offset, 0)}`,
	);

	return rows.map((row) => parseMetadata(row));
}

/** Return recent active memories, newest first. */
export function recentMemories(
	reader: FilteredQuerySource,
	query: RecentMemoriesQuery,
): MemoryItemResponse[] {
	return inOneSnapshot(reader.db, () =>
		recentMatching(reader, { clauses: [...LIVE_MEMORY_CLAUSES], params: [] }, query),
	);
}

/** Return recent active memories filtered to specific kinds, newest first. */
export function recentMemoriesByKinds(
	reader: FilteredQuerySource,
	kinds: string[],
	query: RecentMemoriesQuery,
): MemoryItemResponse[] {
	const kindsList = kinds.filter((k) => k.length > 0);
	if (kindsList.length === 0) return [];

	const kindPlaceholders = kindsList.map(() => "?").join(", ");
	const base = {
		clauses: [...LIVE_MEMORY_CLAUSES, `memory_items.kind IN (${kindPlaceholders})`],
		params: kindsList,
	};
	return inOneSnapshot(reader.db, () => recentMatching(reader, base, query));
}

/** The Identity a read handle answers for, with the device's actual public key if it has one. */
export interface MemoryReadIdentity extends ReaderIdentity {
	/** Public key of the device's signing key, already loaded by whoever vouches for it. */
	readonly expectedPublicKey: string | undefined;
}

/**
 * The store's reads for one fixed Identity on `db`. Everything it knows about who is
 * reading comes from `identity`: it loads no key and reads no configuration.
 */
export function createMemoryReadHandle(db: Database, identity: MemoryReadIdentity): StoreHandle {
	const scopeVisibility: ScopeVisibilityOptions = {
		expectedPublicKey: identity.expectedPublicKey,
	};
	const reader = {
		db,
		actorId: identity.actorId,
		deviceId: identity.deviceId,
		sameActorPeerIds: () => resolveSameActorPeerIds(db, identity.actorId),
		ownershipFilterContext: () => resolveOwnershipFilterContext(reader, scopeVisibility),
	};
	const query = (
		limit: number | undefined,
		filters: MemoryFilters | null | undefined,
		offset: number | undefined,
		summarySessionId: number | null | undefined,
	): RecentMemoriesQuery => ({
		limit: limit ?? 10,
		filters,
		offset: offset ?? 0,
		summarySessionId,
	});
	return {
		db,
		actorId: identity.actorId,
		deviceId: identity.deviceId,
		scopeResolutionDeviceContext: () => ({ ...scopeVisibility }),
		sameActorPeerIds: reader.sameActorPeerIds,
		get: (memoryId) => getMemory(reader, memoryId),
		memoryOwnedBySelf: (item) => snapshotOwnershipPredicate(reader)(item),
		buildOwnershipPredicate: () => snapshotOwnershipPredicate(reader),
		recent: (limit, filters, offset, summarySessionId) =>
			recentMemories(reader, query(limit, filters, offset, summarySessionId)),
		recentByKinds: (kinds, limit, filters, offset, summarySessionId) =>
			recentMemoriesByKinds(reader, kinds, query(limit, filters, offset, summarySessionId)),
	};
}
