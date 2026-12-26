/**
 * Stats routes — GET /api/stats, GET /api/usage.
 *
 * Ports Python's viewer_routes/stats.py.
 */

import {
	automaticRecallHealth,
	buildFilterClausesWithContext,
	type CheckedReadContext,
	inOneSnapshot,
	listMaintenanceJobs,
	type MemoryStore,
	sessionsWithUnreadableMemories,
	shownSessionSql,
	VERSION,
	withWithheldSessions,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import { networkAdminRefused } from "../network-admin-guard.js";

function maintenanceJobSortKey(job: {
	started_at: string | null;
	updated_at: string;
	kind: string;
}): [string, string] {
	return [job.started_at ?? job.updated_at, job.kind];
}

function sortActiveMaintenanceJobs<
	T extends { started_at: string | null; updated_at: string; kind: string },
>(jobs: T[]): T[] {
	return [...jobs].sort((a, b) => {
		const [aTime, aKind] = maintenanceJobSortKey(a);
		const [bTime, bKind] = maintenanceJobSortKey(b);
		if (aTime !== bTime) return aTime.localeCompare(bTime);
		return aKind.localeCompare(bKind);
	});
}

const MEMORY_ID_METADATA_KEYS = ["pack_item_ids", "added_ids", "removed_ids", "retained_ids"];

type UsageRow = {
	id: number;
	session_id: number | null;
	event: string;
	tokens_read: number;
	tokens_written: number;
	tokens_saved: number;
	created_at: string;
	metadata_json: Record<string, unknown> | null;
};

type UsageVisibility = {
	visibleMemoryIds: Set<number>;
	visibleSessionIds: Set<number>;
	/** Sessions with an unreadable memory. */
	withheldSessionIds: Set<number>;
};

function toUsageRow(
	row: Record<string, unknown>,
	metadata: Record<string, unknown> | null,
): UsageRow {
	return {
		id: Number(row.id ?? 0),
		session_id: row.session_id == null ? null : Number(row.session_id),
		event: String(row.event ?? "pack"),
		tokens_read: Number(row.tokens_read ?? 0),
		tokens_written: Number(row.tokens_written ?? 0),
		tokens_saved: Number(row.tokens_saved ?? 0),
		created_at: String(row.created_at ?? ""),
		metadata_json: metadata,
	};
}

function metadataMemoryIds(value: unknown): number[] {
	if (!Array.isArray(value)) return [];
	return value
		.map((item) => (typeof item === "number" ? item : Number(item)))
		.filter((item) => Number.isInteger(item) && item > 0);
}

function chunkNumbers(values: number[], chunkSize = 500): number[][] {
	const chunks: number[][] = [];
	for (let start = 0; start < values.length; start += chunkSize) {
		chunks.push(values.slice(start, start + chunkSize));
	}
	return chunks;
}

function visibleMemoryIdSet(store: MemoryStore, memoryIds: Set<number>): Set<number> {
	if (memoryIds.size === 0) return new Set();
	const filterResult = buildFilterClausesWithContext(null, store.ownershipFilterContext());
	const visibleIds = new Set<number>();
	for (const chunk of chunkNumbers([...memoryIds])) {
		const placeholders = chunk.map(() => "?").join(", ");
		const clauses = [
			"memory_items.active = 1",
			`memory_items.id IN (${placeholders})`,
			...filterResult.clauses,
		];
		const rows = store.db
			.prepare(`SELECT memory_items.id FROM memory_items WHERE ${clauses.join(" AND ")}`)
			.all(...chunk, ...filterResult.params) as Array<{ id: number }>;
		for (const row of rows) visibleIds.add(Number(row.id));
	}
	return visibleIds;
}

function visibleSessionIdSet(store: MemoryStore, sessionIds: Set<number>): Set<number> {
	if (sessionIds.size === 0) return new Set();
	const filterResult = buildFilterClausesWithContext(null, store.ownershipFilterContext());
	const visibleIds = new Set<number>();
	for (const chunk of chunkNumbers([...sessionIds])) {
		const placeholders = chunk.map(() => "?").join(", ");
		const clauses = [
			"memory_items.active = 1",
			`memory_items.session_id IN (${placeholders})`,
			...filterResult.clauses,
		];
		const rows = store.db
			.prepare(
				`SELECT DISTINCT memory_items.session_id AS session_id
				 FROM memory_items
				 WHERE ${clauses.join(" AND ")}`,
			)
			.all(...chunk, ...filterResult.params) as Array<{ session_id: number | null }>;
		for (const row of rows) {
			if (typeof row.session_id === "number") visibleIds.add(row.session_id);
		}
	}
	return visibleIds;
}

function buildUsageVisibility(store: MemoryStore, rows: UsageRow[]): UsageVisibility {
	const memoryIds = new Set<number>();
	const sessionIds = new Set<number>();
	for (const row of rows) {
		if (typeof row.session_id === "number") sessionIds.add(row.session_id);
		for (const key of MEMORY_ID_METADATA_KEYS) {
			for (const memoryId of metadataMemoryIds(row.metadata_json?.[key])) {
				memoryIds.add(memoryId);
			}
		}
	}
	return {
		visibleMemoryIds: visibleMemoryIdSet(store, memoryIds),
		visibleSessionIds: visibleSessionIdSet(store, sessionIds),
		withheldSessionIds: sessionsWithUnreadableMemories(store.db, store.ownershipFilterContext(), [
			...sessionIds,
		]),
	};
}

function usageRowVisible(row: UsageRow, visibility: UsageVisibility): boolean {
	const rowSessionVisible =
		row.session_id == null || visibility.visibleSessionIds.has(row.session_id);
	const packItemIds = row.metadata_json?.pack_item_ids;
	if (Array.isArray(packItemIds)) {
		if (packItemIds.length === 0) {
			return row.session_id != null && visibility.visibleSessionIds.has(row.session_id);
		}
		return (
			rowSessionVisible &&
			metadataMemoryIds(packItemIds).some((memoryId) => visibility.visibleMemoryIds.has(memoryId))
		);
	}
	return row.session_id != null && visibility.visibleSessionIds.has(row.session_id);
}

function sanitizePackUsageMetadata(
	{ session_id: sessionId, metadata_json: metadata }: UsageRow,
	visibility: UsageVisibility,
): Record<string, unknown> | null {
	if (!metadata) return null;
	// Of a session with an unreadable memory, the metadata tells at least the Project.
	const isWithheld = sessionId !== null && visibility.withheldSessionIds.has(sessionId);
	const hasUnresolvedReference = MEMORY_ID_METADATA_KEYS.some((key) => {
		if (!Object.hasOwn(metadata, key)) return false;
		const ids = metadata[key];
		if (!Array.isArray(ids)) return true;
		return ids.some((value) => {
			if (typeof value !== "number" && typeof value !== "string") return true;
			const id = Number(value);
			return !Number.isInteger(id) || id <= 0 || !visibility.visibleMemoryIds.has(id);
		});
	});
	// Arbitrary text and nested fields cannot be attributed to individual memories.
	// When any reference is unresolved, expose only confirmed visible ID arrays.
	const sanitized: Record<string, unknown> =
		isWithheld || hasUnresolvedReference ? {} : { ...metadata };
	for (const key of MEMORY_ID_METADATA_KEYS) {
		const ids = metadata[key];
		if (Array.isArray(ids)) {
			const validIds = ids.filter(
				(value) => typeof value === "number" || typeof value === "string",
			);
			sanitized[key] = metadataMemoryIds(validIds).filter((memoryId) =>
				visibility.visibleMemoryIds.has(memoryId),
			);
		}
	}
	return sanitized;
}

type UsageAggregateRow = {
	event: string;
	count: number;
	tokens_read: number;
	tokens_written: number;
	tokens_saved: number;
	token_unit: "tokens";
	measured_count: number;
	estimated_count: number;
	unavailable_count: number;
	legacy_text_length_count: number;
	legacy_unclassified_count: number;
};

/**
 * Convert the neutral core aggregate rows into the wire shape for /api/usage
 * (ApiUsageEventSummary: total_tokens_* names), sorted by event name ASC to
 * match the route's historical ordering.
 */
function mapAggregateEvents(rows: UsageAggregateRow[]): Record<string, unknown>[] {
	return rows
		.map((row) => ({
			event: row.event,
			total_tokens_read: row.tokens_read,
			total_tokens_written: row.tokens_written,
			total_tokens_saved: row.tokens_saved,
			count: row.count,
			token_unit: row.token_unit,
			measured_count: row.measured_count,
			estimated_count: row.estimated_count,
			unavailable_count: row.unavailable_count,
			legacy_text_length_count: row.legacy_text_length_count,
			legacy_unclassified_count: row.legacy_unclassified_count,
		}))
		.sort((a, b) => a.event.localeCompare(b.event));
}

/**
 * Sum the neutral core aggregate rows into the ApiUsageTotals wire shape.
 */
type UsageAggregateTotals = {
	tokens_read: number;
	tokens_written: number;
	tokens_saved: number;
	count: number;
	token_unit: "tokens";
	measured_count: number;
	estimated_count: number;
	unavailable_count: number;
	legacy_text_length_count: number;
	legacy_unclassified_count: number;
};

function totalsFromAggregate(rows: UsageAggregateRow[]): UsageAggregateTotals {
	return rows.reduce<UsageAggregateTotals>(
		(acc, row) => ({
			tokens_read: acc.tokens_read + row.tokens_read,
			tokens_written: acc.tokens_written + row.tokens_written,
			tokens_saved: acc.tokens_saved + row.tokens_saved,
			count: acc.count + row.count,
			token_unit: "tokens",
			measured_count: acc.measured_count + row.measured_count,
			estimated_count: acc.estimated_count + row.estimated_count,
			unavailable_count: acc.unavailable_count + row.unavailable_count,
			legacy_text_length_count: acc.legacy_text_length_count + row.legacy_text_length_count,
			legacy_unclassified_count: acc.legacy_unclassified_count + row.legacy_unclassified_count,
		}),
		{
			tokens_read: 0,
			tokens_written: 0,
			tokens_saved: 0,
			count: 0,
			token_unit: "tokens",
			measured_count: 0,
			estimated_count: 0,
			unavailable_count: 0,
			legacy_text_length_count: 0,
			legacy_unclassified_count: 0,
		},
	);
}

function usageAggregatePayload(
	store: MemoryStore,
	project: string | null,
	context?: CheckedReadContext,
) {
	const globalRows = store.classifiedUsageAggregate();
	const filteredRows = project ? store.classifiedUsageAggregate(project, context) : null;
	return {
		eventsGlobal: mapAggregateEvents(globalRows),
		totalsGlobal: totalsFromAggregate(globalRows),
		eventsFiltered: filteredRows ? mapAggregateEvents(filteredRows) : null,
		totalsFiltered: filteredRows ? totalsFromAggregate(filteredRows) : null,
	};
}

type UsagePayload = Record<string, unknown>;

interface UsageCacheEntry {
	payload: UsagePayload;
	expiresAtMs: number;
}

/**
 * Short-lived cache for the unfiltered /api/usage aggregates only.
 *
 * The health dot polls /api/usage on every 5s refresh regardless of the
 * active tab. The token/event totals come from indexed SQL aggregates and the
 * recent-pack window must resolve current visibility on every request, even
 * on cache hits. Only the cumulative dashboard totals tolerate staleness.
 * Keyed by db path + scope identity + project filter so distinct
 * stores/projects never share an entry. Never cache recent packs or their
 * authorization: key, proof, policy, and ownership changes must apply now.
 */
const usagePayloadCache = new Map<string, UsageCacheEntry>();
const USAGE_PAYLOAD_CACHE_MS = 10_000;

/**
 * Hard cap on cached usage payloads. The cache key folds in the arbitrary
 * `?project=` filter and a scope-visibility fingerprint that becomes
 * per-request-unique on the error/bypass path, so without a bound the map
 * would grow without limit in a long-running viewer. The cap is far above the
 * realistic working set (a handful of projects times one or two scope
 * generations), so legitimate hits are never evicted under normal load.
 */
const USAGE_PAYLOAD_CACHE_MAX_ENTRIES = 256;

/**
 * Sweep expired entries and enforce the size cap before inserting a new one.
 *
 * Mirrors the lazy-sweep approach in request-rate-limit.ts: eviction is
 * piggybacked on writes rather than run on a timer, so an idle viewer does no
 * background work. Expired entries (those past `expiresAtMs`) are always
 * dropped; if the map is still at capacity afterward — e.g. a burst of
 * distinct, still-live bypass keys — the oldest-expiring entries are evicted
 * to make room. This never changes hit/miss semantics for a live entry: the
 * caller still re-checks `expiresAtMs` on read, and only already-expired or
 * over-cap entries are removed here.
 */
function sweepUsagePayloadCache(cache: Map<string, UsageCacheEntry>, nowMs: number): void {
	for (const [key, entry] of cache) {
		if (entry.expiresAtMs <= nowMs) cache.delete(key);
	}
	if (cache.size < USAGE_PAYLOAD_CACHE_MAX_ENTRIES) return;
	// Leave room for the entry about to be inserted by evicting down to one
	// below the cap. Drop the soonest-to-expire entries first.
	const byExpiry = [...cache.entries()].sort((a, b) => a[1].expiresAtMs - b[1].expiresAtMs);
	let overflow = cache.size - USAGE_PAYLOAD_CACHE_MAX_ENTRIES + 1;
	for (const [key] of byExpiry) {
		if (overflow <= 0) break;
		cache.delete(key);
		overflow -= 1;
	}
}

/**
 * Cheap fingerprint of the state that drives scope visibility
 * (`scope_memberships` / `replication_scopes`). Folding this into the usage
 * cache key preserves aggregate invalidation on membership/scope changes.
 * This fingerprint is not authorization: recent packs always use the current
 * ownership/scope filter independently of the aggregate cache. These tables
 * are small, so the aggregate is negligible next to the usage_events scan the
 * cache exists to avoid. Any error forces a unique value to bypass the cache.
 */
function scopeVisibilityGeneration(store: MemoryStore): string {
	try {
		const row = store.db
			.prepare(
				`SELECT
					(SELECT COUNT(*) FROM scope_memberships) AS m_count,
					(SELECT COUNT(*) FROM scope_memberships WHERE status = 'active') AS m_active,
					(SELECT COALESCE(MAX(updated_at), '') FROM scope_memberships) AS m_updated,
					(SELECT COALESCE(MAX(membership_epoch), 0) FROM scope_memberships) AS m_epoch,
					(SELECT COUNT(*) FROM replication_scopes) AS s_count,
					(SELECT COUNT(*) FROM replication_scopes WHERE status = 'active') AS s_active,
					(SELECT COALESCE(MAX(updated_at), '') FROM replication_scopes) AS s_updated`,
			)
			.get() as Record<string, unknown> | undefined;
		if (!row) return "no-scope-state";
		return [
			row.m_count,
			row.m_active,
			row.m_updated,
			row.m_epoch,
			row.s_count,
			row.s_active,
			row.s_updated,
		].join(":");
	} catch {
		// Fail safe: bypass the cache rather than risk serving a payload
		// computed under stale visibility rules.
		return `bypass-${Date.now()}-${Math.random()}`;
	}
}

/**
 * Totals of a Project leave out the withheld sessions, so the key names those: access can also end
 * without a change in the store, when the device's key is gone.
 */
function usageCacheKey(
	store: MemoryStore,
	projectFilter: string | null,
	context?: CheckedReadContext,
): string {
	const visibilityGeneration = scopeVisibilityGeneration(store);
	const withheld = context?.withheldSessionIds?.join() ?? "";
	return `${store.dbPath}|${store.actorId}|${store.deviceId}|${projectFilter ?? ""}|${visibilityGeneration}|${withheld}`;
}

/**
 * Token/event aggregates are unfiltered SQL GROUP BYs (matching store.stats()), so they never load
 * the full usage_events table into JS.
 */
function cachedUsageAggregates(
	store: MemoryStore,
	projectFilter: string | null,
	context?: CheckedReadContext,
) {
	const cacheKey = usageCacheKey(store, projectFilter, context);
	const cached = usagePayloadCache.get(cacheKey);
	if (cached && Date.now() < cached.expiresAtMs) return cached.payload;
	const payload = usageAggregatePayload(store, projectFilter, context);
	const setAtMs = Date.now();
	sweepUsagePayloadCache(usagePayloadCache, setAtMs);
	usagePayloadCache.set(cacheKey, { payload, expiresAtMs: setAtMs + USAGE_PAYLOAD_CACHE_MS });
	return payload;
}

/** The running version, and whether this viewer refuses changes because it listens on the network. */
function runtimeInfo(c: Context) {
	return c.json({ version: VERSION, network_admin_disabled: networkAdminRefused(c) });
}

/**
 * Create stats routes. The store factory is called per-request to get a
 * fresh connection (matching the Python viewer pattern).
 */
export function statsRoutes(getStore: () => MemoryStore) {
	const app = new Hono();

	const parseMetadataJson = (value: unknown): Record<string, unknown> | null => {
		if (typeof value !== "string" || !value.trim()) return null;
		try {
			return JSON.parse(value) as Record<string, unknown>;
		} catch {
			return null;
		}
	};

	// Keep completed jobs visible in /api/stats for a short window after
	// finished_at so the health UI has a chance to render success confirmation
	// for fast-completing backfills (often <1s). Failed jobs stay indefinitely.
	const RECENTLY_COMPLETED_WINDOW_MS = 120_000;

	app.get("/api/stats", (c) => {
		const store = getStore();
		const jobs = listMaintenanceJobs(store.db);
		const now = Date.now();
		const surfacedJobs = sortActiveMaintenanceJobs(
			jobs.filter((job) => {
				if (job.status === "pending" || job.status === "running" || job.status === "failed") {
					return true;
				}
				if (job.status === "completed" && job.finished_at) {
					const finished = Date.parse(job.finished_at);
					if (Number.isFinite(finished) && now - finished <= RECENTLY_COMPLETED_WINDOW_MS) {
						return true;
					}
				}
				return false;
			}),
		).map((job) => ({
			kind: job.kind,
			title: job.title,
			status: job.status,
			message: job.message,
			progress: job.progress,
			finished_at: job.finished_at,
			error: job.error,
		}));
		return c.json({
			...healthStats(store),
			viewer_pid: process.pid,
			maintenance_jobs: surfacedJobs,
		});
	});

	app.get("/api/runtime", runtimeInfo);

	app.get("/api/usage", (c) => {
		const store = getStore();
		{
			const projectFilter = c.req.query("project") || null;
			// recent_packs candidate window. Over-fetch the most-recent pack
			// events (20x the 10 we surface) so that, in the common case where a
			// device sees most of its own packs, 10 *visible* packs survive the
			// scope filter below without ever scanning the whole table.
			// Tradeoff vs. the old full-scan-then-slice: if MORE than
			// (LIMIT - 10) of the newest packs are non-visible, fewer than 10
			// surface, and a visible pack older than the newest 200 is not
			// shown at all. That only bites a heavily-shared DB whose recent
			// activity is dominated by other scopes; for an activity widget the
			// bounded recompute on a 5s poll is the right call.
			const RECENT_PACK_SCAN_LIMIT = 200;
			const loadRecentPackWindow = (
				project: string | null,
				context?: CheckedReadContext,
			): UsageRow[] => {
				const shown = shownSessionSql(context, "sessions.id");
				const rows = project
					? (store.db
							.prepare(
								`SELECT usage_events.id, usage_events.session_id, usage_events.event,
									usage_events.tokens_read, usage_events.tokens_written, usage_events.tokens_saved,
									usage_events.created_at, usage_events.metadata_json
								 FROM usage_events
								 JOIN sessions ON sessions.id = usage_events.session_id
								 WHERE sessions.project = ? AND ${shown.sql} AND usage_events.event = 'pack'
								 ORDER BY usage_events.created_at DESC
								 LIMIT ?`,
							)
							.all(project, ...shown.params, RECENT_PACK_SCAN_LIMIT) as Record<string, unknown>[])
					: (store.db
							.prepare(
								`SELECT id, session_id, event, tokens_read, tokens_written, tokens_saved,
									created_at, metadata_json
								 FROM usage_events
								 WHERE event = 'pack'
								 ORDER BY created_at DESC
								 LIMIT ?`,
							)
							.all(RECENT_PACK_SCAN_LIMIT) as Record<string, unknown>[]);
				return rows.map((row) => toUsageRow(row, parseMetadataJson(row.metadata_json)));
			};
			const [aggregates, recentWindow, recentVisibility] = inOneSnapshot(store.db, () => {
				const context = projectFilter
					? withWithheldSessions(store.db, store.ownershipFilterContext())
					: undefined;
				const window = loadRecentPackWindow(projectFilter, context);
				const visibility = buildUsageVisibility(store, window);
				return [cachedUsageAggregates(store, projectFilter, context), window, visibility] as const;
			});
			const recentPacks = recentWindow
				.filter((row) => usageRowVisible(row, recentVisibility))
				.slice(0, 10)
				.map((row) => ({
					...row,
					metadata_json: sanitizePackUsageMetadata(row, recentVisibility),
				}));

			const payload: UsagePayload = {
				project: projectFilter,
				events: projectFilter ? aggregates.eventsFiltered : aggregates.eventsGlobal,
				totals: projectFilter ? aggregates.totalsFiltered : aggregates.totalsGlobal,
				events_global: aggregates.eventsGlobal,
				totals_global: aggregates.totalsGlobal,
				events_filtered: aggregates.eventsFiltered,
				totals_filtered: aggregates.totalsFiltered,
				recent_packs: recentPacks,
			};
			return c.json(payload);
		}
	});

	return app;
}

function healthStats(store: MemoryStore) {
	return {
		...store.stats(),
		automatic_recall: automaticRecallHealth(store.db, store.ownershipFilterContext()),
	};
}

/**
 * Internals exposed for unit tests of the usage-cache eviction. Not part of the
 * route's public surface; consumers should go through the HTTP handlers.
 */
export const __usageCacheTestHooks = {
	cache: usagePayloadCache,
	sweep: sweepUsagePayloadCache,
	maxEntries: USAGE_PAYLOAD_CACHE_MAX_ENTRIES,
	ttlMs: USAGE_PAYLOAD_CACHE_MS,
};
