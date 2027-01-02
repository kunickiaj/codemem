/**
 * Memory routes — observations, summaries, sessions, projects, pack, artifacts.
 */

import { createHash } from "node:crypto";
import type { CheckedReadContext, MemoryFilters, MemoryStore } from "@codemem/core";
import {
	buildFilterBranchesWithContext,
	buildFilterClausesWithContext,
	canonicalMemoryKind,
	ForgetDeviceNotYoursError,
	ForgetHistoryUncertainError,
	ForgetMemoryMovedError,
	fromJson,
	logSlowLookup,
	normalizeHumanPresentationName,
	parsePositiveMemoryId,
	parseStrictInteger,
	schema,
	sessionsWithUnreadableMemories,
	shownAuthors,
	summaryLikeSqlPredicate,
	uncheckedAuthorCondition,
	unreadableMemoriesSql,
	withAuthorChecks,
	withoutDedupKey,
} from "@codemem/core";
import {
	type FeedContextResponse,
	feedFullContextText,
	projectFeedItem,
} from "@codemem/core/feed-contract";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { type Context, Hono } from "hono";
import { z } from "zod";
import {
	decodeFeedCursor,
	type FeedCursorPosition,
	feedCursorFilterKey,
	tryEncodeFeedCursor,
} from "../feed-cursor.js";
import { queryInt } from "../helpers.js";
import { countUnlessUnchanged } from "../unchecked-author-count.js";
import type { ViewerAuthorityOptions } from "../viewer-authority.js";
import { memoriesWithOtherCopies } from "./copy-choice.js";
import { localCopyRevisions, registerLocalCopyRemoval } from "./local-copy-removal.js";

type StoreFactory = () => MemoryStore;

const correctionTarget = z.object({ memory_id: z.number().int().positive() }).strict();
const correctionRequest = z.union([
	correctionTarget,
	correctionTarget
		.extend({
			revision: z.number().int().positive(),
			audienceToken: z
				.string()
				.regex(/^[a-f0-9]{64}$/)
				.optional(),
			visibility: z.enum(["private", "shared"]),
			body: z.string().min(1).max(65536),
			start: z.number().int().nonnegative(),
			end: z.number().int().positive(),
			replacement: z.string().min(1).max(4096),
		})
		.strict(),
]);

const PROJECT_CONFIRMATION_REQUIRED = {
	code: "project_confirmation_required",
	error:
		"No Project record on this device matches this shared memory, so the correction was not saved. In Projects, a coordinator admin can select the Project's entry in the Space column to open Choose Space, choose the intended Space, and approve the memory's recorded Git remote if appropriate. Then sync this device, reopen the memory and try again. If the memory has no recorded Git remote, it may not be possible to correct it while it is shared.",
};

const PROJECT_NAMES_CONFLICT = {
	code: "project_names_conflict",
	error:
		"This shared memory is recorded under two different Projects, and codemem can't confirm which devices may receive it, so the correction was not saved. This device won't send the memory to other devices. You can still read or forget it. To correct it on this device only, first change it to Only me.",
};

const STALE_CORRECTION = { error: "Refresh the memory and check sync before saving." };

/** The 409 answers, by the reason the store gives. */
const CORRECTION_CONFLICTS = new Map<string, { error: string; code?: string }>([
	["stale memory", STALE_CORRECTION],
	["sync_rebootstrap_in_progress", STALE_CORRECTION],
	["project confirmation required", PROJECT_CONFIRMATION_REQUIRED],
	["project names conflict", PROJECT_NAMES_CONFLICT],
]);

async function handleCorrection(c: Context, getStore: StoreFactory) {
	c.header("Cache-Control", "no-store");
	const parsed = correctionRequest.safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: "Invalid correction." }, 400);
	const request = parsed.data;
	try {
		const edit = "revision" in request ? request : undefined;
		return c.json(getStore().memoryCorrectionForUser(request.memory_id, edit));
	} catch (error) {
		const reason = error instanceof Error ? error.message : "";
		if (reason === "memory not found") return c.json({ error: "Memory unavailable." }, 404);
		if (reason === "invalid correction")
			return c.json({ error: "Check the selected text and replacement." }, 400);
		const conflict = CORRECTION_CONFLICTS.get(reason);
		if (conflict) return c.json(conflict, 409);
		return c.json({ error: "Could not load or save the correction." }, 500);
	}
}

type OwnershipPredicate = (item: Record<string, unknown>) => boolean;

const MAX_FEED_QUERY_CODE_UNITS = 256;
const searchFunctionsRegisteredStores = new WeakSet<MemoryStore>();

function casefold(value: unknown): string {
	return String(value ?? "").toLowerCase();
}

function normalizeMemorySearchQuery(value: string | undefined): string | undefined {
	const normalized = casefold(value?.trim()).slice(0, MAX_FEED_QUERY_CODE_UNITS);
	return normalized || undefined;
}

function ensureMemorySearchFunctions(store: MemoryStore): void {
	if (searchFunctionsRegisteredStores.has(store)) return;
	store.db.function("codemem_casefold", { deterministic: true }, casefold);
	store.db.function("codemem_project_basename", { deterministic: true }, (value: unknown) =>
		projectBasename(String(value ?? "").trim()),
	);
	searchFunctionsRegisteredStores.add(store);
}

interface ActorPresentationRow {
	actor_id: string;
	display_name: string;
	status: string;
	merged_into_actor_id: string | null;
}

interface DevicePresentationRow {
	device_id: string;
	display_name: string;
}

interface PeerPresentationRow {
	peer_device_id: string;
	name: string | null;
	actor_id: string | null;
}

const IDENTITY_LOOKUP_BATCH_SIZE = 500;

function identityValue(item: Record<string, unknown>, key: string): string {
	const direct = String(item[key] ?? "").trim();
	if (direct) return direct;
	const rawMetadata = item.metadata ?? item.metadata_json;
	const metadata = typeof rawMetadata === "string" ? fromJson(rawMetadata) : rawMetadata;
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return "";
	return String((metadata as Record<string, unknown>)[key] ?? "").trim();
}

function uniqueStrings(items: Record<string, unknown>[], key: string): string[] {
	return [...new Set(items.map((item) => identityValue(item, key)).filter(Boolean))];
}

function batchedLookup<T>(
	store: MemoryStore,
	values: string[],
	query: (placeholders: string) => string,
): T[] {
	const rows: T[] = [];
	for (let offset = 0; offset < values.length; offset += IDENTITY_LOOKUP_BATCH_SIZE) {
		const batch = values.slice(offset, offset + IDENTITY_LOOKUP_BATCH_SIZE);
		const placeholders = batch.map(() => "?").join(", ");
		rows.push(...(store.db.prepare(query(placeholders)).all(...batch) as T[]));
	}
	return rows;
}

function humanName(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	try {
		return normalizeHumanPresentationName(value, "display_name");
	} catch {
		return undefined;
	}
}

/**
 * Add presentation-only identity labels without changing persisted provenance.
 * Resolved names are display hints, not authority or ownership evidence; legacy
 * metadata receives the same top-level-first fallback as existing read paths.
 */
function attachResolvedIdentityFieldsUnsafe(
	store: MemoryStore,
	items: Record<string, unknown>[],
): void {
	const actorIds = uniqueStrings(items, "actor_id");
	const deviceIds = uniqueStrings(items, "origin_device_id");
	const peers = batchedLookup<PeerPresentationRow>(
		store,
		deviceIds,
		(placeholders) =>
			`SELECT peer_device_id, name, actor_id FROM sync_peers
		 WHERE peer_device_id IN (${placeholders})
		   AND TRIM(COALESCE(pinned_fingerprint, '')) <> ''`,
	);
	const peerByDevice = new Map(peers.map((peer) => [peer.peer_device_id, peer]));
	const peerActorIds = peers
		.map((peer) => String(peer.actor_id ?? "").trim())
		.filter((actorId) => actorId.length > 0);
	const actorRows = batchedLookup<ActorPresentationRow>(
		store,
		[...new Set([...actorIds, ...peerActorIds])],
		(placeholders) =>
			`SELECT actor_id, display_name, status, merged_into_actor_id FROM actors
			 WHERE actor_id IN (${placeholders})`,
	);
	const devices = batchedLookup<DevicePresentationRow>(
		store,
		deviceIds,
		(placeholders) =>
			`SELECT device_id, display_name FROM identity_devices
		 WHERE device_id IN (${placeholders}) AND status = 'active'`,
	);
	const actorById = new Map(actorRows.map((actor) => [actor.actor_id, actor] as const));
	let pendingMergeTargets = [
		...new Set(
			actorRows
				.map((actor) => String(actor.merged_into_actor_id ?? "").trim())
				.filter((actorId) => actorId && !actorById.has(actorId)),
		),
	];
	while (pendingMergeTargets.length > 0) {
		const targetRows = batchedLookup<ActorPresentationRow>(
			store,
			pendingMergeTargets,
			(placeholders) =>
				`SELECT actor_id, display_name, status, merged_into_actor_id FROM actors
				 WHERE actor_id IN (${placeholders})`,
		);
		for (const actor of targetRows) actorById.set(actor.actor_id, actor);
		pendingMergeTargets = [
			...new Set(
				targetRows
					.map((actor) => String(actor.merged_into_actor_id ?? "").trim())
					.filter((actorId) => actorId && !actorById.has(actorId)),
			),
		];
	}
	const resolvedActorName = (actorId: string): string | undefined => {
		const seen = new Set<string>();
		let currentActorId = actorId;
		while (currentActorId && !seen.has(currentActorId)) {
			seen.add(currentActorId);
			const actor = actorById.get(currentActorId);
			if (!actor) return undefined;
			if (actor.status === "active" && actor.merged_into_actor_id === null) {
				return humanName(actor.display_name);
			}
			currentActorId = String(actor.merged_into_actor_id ?? "").trim();
		}
		return undefined;
	};
	const deviceNameById = new Map(
		devices
			.map((device) => [device.device_id, humanName(device.display_name)] as const)
			.filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
	);

	for (const item of items) {
		const actorId = identityValue(item, "actor_id");
		const deviceId = identityValue(item, "origin_device_id");
		const peer = peerByDevice.get(deviceId);
		const peerActorId = String(peer?.actor_id ?? "").trim();
		const knownMemoryActor = actorById.has(actorId);
		const actorName = knownMemoryActor
			? (resolvedActorName(actorId) ?? humanName(item.actor_display_name))
			: (resolvedActorName(peerActorId) ?? humanName(item.actor_display_name));
		const deviceName = deviceNameById.get(deviceId) ?? humanName(peer?.name);
		// With a check, the name comes from that check alone.
		if (actorName && !item.author_check) item.resolved_actor_display_name = actorName;
		if (deviceName) item.resolved_device_display_name = deviceName;
	}
}

function attachResolvedIdentityFields(store: MemoryStore, items: Record<string, unknown>[]): void {
	try {
		attachResolvedIdentityFieldsUnsafe(store, items);
	} catch {
		// Presentation enrichment is optional; neutral Feed fallbacks must remain
		// available for legacy or partially initialized databases.
	}
}

/** Says for each memory from another device whether it is known here who wrote it. */
function attachAuthorChecks(store: MemoryStore, items: Record<string, unknown>[]): void {
	const authors = shownAuthors(
		store.db,
		store.deviceId,
		items.map((item) => Number(item.id)),
	);
	for (const item of items) {
		const author = authors.get(Number(item.id));
		if (!author) continue;
		item.author_check = author.check;
		if (author.check === "confirmed") item.author_is_self = author.self;
		if (author.name) item.resolved_actor_display_name = author.name;
	}
}

function serializeMemoryRow(
	ownedBySelf: OwnershipPredicate,
	row: Record<string, unknown>,
): Record<string, unknown> {
	const metadata = fromJson((row.metadata_json as string) ?? null);
	// Evaluate ownership against the raw row (top-level columns + metadata_json
	// fallback) before we overwrite metadata_json with the parsed object.
	const owned_by_self = ownedBySelf(row);
	return {
		...withoutDedupKey(row),
		kind: canonicalMemoryKind((row.kind as string | null | undefined) ?? null, row.metadata_json),
		metadata_json: metadata,
		owned_by_self,
	};
}

/** The fields of these sessions can come from a memory that isn't readable, so only their IDs are. */
function withheldSessions(store: MemoryStore, sessionIds?: readonly number[]): Set<number> {
	return sessionsWithUnreadableMemories(store.db, store.ownershipFilterContext(), sessionIds);
}

function sessionIdsOf(items: readonly Record<string, unknown>[]): number[] {
	const ids = items
		.filter((item) => item.session_id != null)
		.map((item) => Number(item.session_id));
	return [...new Set(ids)].filter((id) => !Number.isNaN(id));
}

/**
 * Attach session project/cwd fields to memory items, except for withheld sessions.
 */
function attachSessionFields(store: MemoryStore, items: Record<string, unknown>[]): void {
	const sessionIds = sessionIdsOf(items);
	if (sessionIds.length === 0) return;
	const withheld = withheldSessions(store, sessionIds);
	const readableIds = sessionIds.filter((id) => !withheld.has(id));
	if (readableIds.length === 0) return;

	const d = drizzle(store.db);
	const rows = d
		.select({
			id: schema.sessions.id,
			project: schema.sessions.project,
			cwd: schema.sessions.cwd,
		})
		.from(schema.sessions)
		.where(inArray(schema.sessions.id, readableIds))
		.all();

	const bySession = new Map<number, { project: string; cwd: string }>();
	for (const row of rows) {
		const projectRaw = String(row.project ?? "").trim();
		const project = projectRaw ? projectBasename(projectRaw) : "";
		const cwd = String(row.cwd ?? "");
		bySession.set(row.id, { project, cwd });
	}

	for (const item of items) {
		const sid = Number(item.session_id);
		if (Number.isNaN(sid)) continue;
		const fields = bySession.get(sid);
		if (!fields) continue;
		item.project ??= fields.project;
		item.cwd ??= fields.cwd;
	}
}

/**
 * Extract the basename of a project path.
 * Strips "fatal:" prefixed values.
 */
function projectBasename(raw: string): string {
	if (raw.toLowerCase().startsWith("fatal:")) return "";
	const parts = raw.replace(/\\/g, "/").split("/");
	return parts[parts.length - 1] ?? raw;
}

function normalizeScope(raw: string | undefined): "mine" | "theirs" | undefined {
	const value = String(raw ?? "")
		.trim()
		.toLowerCase();
	if (value === "mine" || value === "theirs") return value;
	return undefined;
}

function buildViewerMemoryFilters(store: MemoryStore, filters?: MemoryFilters | null) {
	return buildFilterClausesWithContext(filters, store.ownershipFilterContext());
}

function countVisibleMemoryRows(store: MemoryStore, filters?: MemoryFilters | null): number {
	const filterResult = buildViewerMemoryFilters(store, filters);
	const clauses = ["memory_items.active = 1", ...filterResult.clauses];
	const from = filterResult.joinSessions
		? "memory_items JOIN sessions ON sessions.id = memory_items.session_id"
		: "memory_items";
	const row = store.db
		.prepare(`SELECT COUNT(*) AS total FROM ${from} WHERE ${clauses.join(" AND ")}`)
		.get(...filterResult.params) as Record<string, unknown> | undefined;
	return Number(row?.total ?? 0);
}

function memorySearchSql(
	query: string,
	ownership: CheckedReadContext,
): { clause: string; params: unknown[] } {
	// A match by the Project of a withheld session would tell its name.
	const withheld = unreadableMemoriesSql(ownership, "session_id") ?? {
		sql: "SELECT NULL WHERE 0",
		params: [],
	};
	const textClause = `INSTR(codemem_casefold(
		COALESCE(memory_items.title, '') || CHAR(10) ||
		COALESCE(memory_items.body_text, '') || CHAR(10) ||
		CASE WHEN ${summaryLikeSqlPredicate()} THEN 'session_summary' ELSE
			COALESCE(NULLIF(LOWER(TRIM(COALESCE(memory_items.kind, ''))), ''), 'change')
		END || CHAR(10) ||
		COALESCE(
			memory_items.project,
			codemem_project_basename(
				(SELECT sessions.project FROM sessions WHERE sessions.id = memory_items.session_id
					AND sessions.id NOT IN (${withheld.sql}))
			),
			''
		) || CHAR(10) ||
		COALESCE(memory_items.tags_text, '') || CHAR(10) ||
		COALESCE(memory_items.facts, '') || CHAR(10) ||
		COALESCE(memory_items.subtitle, '') || CHAR(10) ||
		COALESCE(memory_items.narrative, '') || CHAR(10) ||
		CASE WHEN json_valid(COALESCE(memory_items.metadata_json, '')) THEN
			COALESCE(json_extract(memory_items.metadata_json, '$.request'), '') || CHAR(10) ||
			COALESCE(json_extract(memory_items.metadata_json, '$.subtitle'), '') || CHAR(10) ||
			COALESCE(json_extract(memory_items.metadata_json, '$.narrative'), '') || CHAR(10) ||
			COALESCE(json_extract(memory_items.metadata_json, '$.facts'), '') || CHAR(10) ||
			COALESCE(json_extract(memory_items.metadata_json, '$.summary'), '')
		ELSE '' END
	), codemem_casefold(?)) > 0`;
	const parsedMemoryId = parsePositiveMemoryId(query);
	const memoryId =
		parsedMemoryId != null && String(parsedMemoryId) === query ? parsedMemoryId : null;
	if (memoryId != null) {
		return {
			clause: `(memory_items.id = ? OR ${textClause})`,
			params: [memoryId, ...withheld.params, query],
		};
	}
	return { clause: textClause, params: [...withheld.params, query] };
}

function countVisibleMemoryClassifications(store: MemoryStore, filters?: MemoryFilters | null) {
	const branches = buildFilterBranchesWithContext(filters, store.ownershipFilterContext());
	const source = branches
		.map((branch) => {
			const from = branch.joinSessions
				? "memory_items JOIN sessions ON sessions.id = memory_items.session_id"
				: "memory_items";
			return `SELECT ${summaryLikeSqlPredicate()} AS is_summary FROM ${from}
			WHERE memory_items.active = 1 AND ${branch.clauses.join(" AND ") || "1 = 1"}`;
		})
		.join(" UNION ALL ");
	const row = store.db
		.prepare(`SELECT COUNT(*) AS memories,
			COUNT(CASE WHEN NOT is_summary THEN 1 END) AS observations FROM (${source})`)
		.get(...branches.flatMap((branch) => branch.params)) as
		| { memories: number; observations: number }
		| undefined;
	return { memories: Number(row?.memories ?? 0), observations: Number(row?.observations ?? 0) };
}

function sessionAllowsArtifactAccess(store: MemoryStore, sessionId: number): boolean {
	// The filter below takes 0 as no session, and no session has it.
	if (sessionId <= 0 || countVisibleMemoryRows(store, { session_id: sessionId }) === 0)
		return false;
	return !withheldSessions(store, [sessionId]).has(sessionId);
}

function countVisiblePromptRows(
	store: MemoryStore,
	project: string | null,
	withheld: string,
): number {
	const filterResult = buildViewerMemoryFilters(store, null);
	const clauses = [
		"user_prompts.session_id IS NOT NULL",
		`EXISTS (
			SELECT 1 FROM memory_items
			WHERE memory_items.session_id = user_prompts.session_id
			  AND memory_items.active = 1
			  AND ${filterResult.clauses.join(" AND ")}
		)`,
		"user_prompts.session_id NOT IN (SELECT value FROM json_each(?))",
	];
	const params: unknown[] = [...filterResult.params, withheld];
	// As in an export: a memory can be in another session than its prompt.
	const named = unreadableMemoriesSql(store.ownershipFilterContext(), "user_prompt_id");
	if (named) {
		clauses.push(`user_prompts.id NOT IN (${named.sql})`);
		params.push(...named.params);
	}
	if (project) {
		clauses.unshift("user_prompts.project = ?");
		params.unshift(project);
	}
	const row = store.db
		.prepare(`SELECT COUNT(*) AS total FROM user_prompts WHERE ${clauses.join(" AND ")}`)
		.get(...params) as Record<string, unknown> | undefined;
	return Number(row?.total ?? 0);
}

function countVisibleArtifactRows(
	store: MemoryStore,
	project: string | null,
	withheld: string,
): number {
	const filterResult = buildViewerMemoryFilters(store, null);
	const clauses = [
		`EXISTS (
			SELECT 1 FROM memory_items
			WHERE memory_items.session_id = artifacts.session_id
			  AND memory_items.active = 1
			  AND ${filterResult.clauses.join(" AND ")}
		)`,
		"artifacts.session_id NOT IN (SELECT value FROM json_each(?))",
	];
	const params: unknown[] = [...filterResult.params, withheld];
	const from = project
		? "artifacts JOIN sessions ON sessions.id = artifacts.session_id"
		: "artifacts";
	if (project) {
		clauses.unshift("sessions.project = ?");
		params.unshift(project);
	}
	const row = store.db
		.prepare(`SELECT COUNT(*) AS total FROM ${from} WHERE ${clauses.join(" AND ")}`)
		.get(...params) as Record<string, unknown> | undefined;
	return Number(row?.total ?? 0);
}

/**
 * Sessions with a readable memory, newest first. A withheld session is only its ID, and its place
 * comes from its oldest readable memory, because the order would tell when it began.
 */
function listSessions(store: MemoryStore, limit: number) {
	const readable = buildViewerMemoryFilters(store, null);
	const readableMemories = ["memory_items.active = 1", ...readable.clauses].join(" AND ");
	const withheld = JSON.stringify([...withheldSessions(store)]);
	const whole = store.db
		.prepare(
			`SELECT sessions.* FROM sessions
			 WHERE EXISTS (SELECT 1 FROM memory_items
				WHERE memory_items.session_id = sessions.id AND ${readableMemories})
			 AND sessions.id NOT IN (SELECT value FROM json_each(?))
			 ORDER BY sessions.started_at DESC, sessions.id DESC
			 LIMIT ?`,
		)
		.all(...readable.params, withheld, limit) as Array<
		Record<string, unknown> & { id: number; started_at: string }
	>;
	const partial = store.db
		.prepare(
			`SELECT session_id AS id, MIN(created_at) AS started_at FROM memory_items
			 WHERE session_id IN (SELECT value FROM json_each(?)) AND ${readableMemories}
			 GROUP BY session_id ORDER BY started_at DESC, id DESC
			 LIMIT ?`,
		)
		.all(withheld, ...readable.params, limit) as Array<{ id: number; started_at: string }>;
	const sessions = [
		...whole.map((row) => ({
			id: row.id,
			start: row.started_at,
			item: { ...row, metadata_json: fromJson((row.metadata_json as string | null) ?? null) },
		})),
		...partial.map(({ id, started_at }) => ({ id, start: started_at, item: { id } })),
	]
		.sort((a, b) => compareText(b.start, a.start) || b.id - a.id)
		.map(({ item }) => item);
	// A negative limit is none, as in SQL.
	return limit < 0 ? sessions : sessions.slice(0, limit);
}

/** By code unit, as SQLite compares text. */
function compareText(a: string, b: string): number {
	if (a === b) return 0;
	return a < b ? -1 : 1;
}

/**
 * Project names of sessions with a readable memory. From a withheld session, only the names that its
 * readable memories carry themselves.
 */
function listProjectNames(store: MemoryStore): string[] {
	const readable = buildViewerMemoryFilters(store, null);
	const withheld = [...withheldSessions(store)];
	const clauses = [
		"memory_items.session_id = sessions.id",
		"memory_items.active = 1",
		...readable.clauses,
	];
	// Nested existence checks keep memory lookups tied to each session even without planner statistics.
	const names = store.db
		.prepare(
			`SELECT candidates.project AS project
			 FROM (SELECT DISTINCT project FROM sessions WHERE project IS NOT NULL) candidates
			 WHERE EXISTS (SELECT 1 FROM sessions
			 WHERE sessions.project = candidates.project
			 ${withheld.length > 0 ? "AND sessions.id NOT IN (SELECT value FROM json_each(?))" : ""}
			 AND EXISTS (SELECT 1 FROM memory_items WHERE ${clauses.join(" AND ")}))`,
		)
		.pluck()
		.all(...(withheld.length > 0 ? [JSON.stringify(withheld)] : []), ...readable.params);
	if (withheld.length > 0) {
		names.push(
			...store.db
				.prepare(
					`SELECT DISTINCT memory_items.project FROM memory_items
					 WHERE memory_items.session_id IN (SELECT value FROM json_each(?))
					 AND memory_items.active = 1 AND ${readable.clauses.join(" AND ")}`,
				)
				.pluck()
				.all(JSON.stringify(withheld), ...readable.params),
		);
	}
	const shown = names
		.map((name) => String(name ?? "").trim())
		.filter((name) => name && !name.toLowerCase().startsWith("fatal:"))
		.map(projectBasename)
		.filter(Boolean);
	return [...new Set(shown)].sort();
}

/** How many readable memories, prompts and artifacts there are. */
function sessionTotals(store: MemoryStore, project: string | null) {
	const { memories, observations } = countVisibleMemoryClassifications(
		store,
		project ? { project } : undefined,
	);
	const withheld = JSON.stringify([...withheldSessions(store)]);
	const prompts = countVisiblePromptRows(store, project, withheld);
	const artifacts = countVisibleArtifactRows(store, project, withheld);
	return { total: prompts + artifacts + memories, memories, artifacts, prompts, observations };
}

/** The artifacts of a session, or null when it has no readable memory or is withheld. */
function sessionArtifacts(store: MemoryStore, sessionId: number) {
	if (!sessionAllowsArtifactAccess(store, sessionId)) return null;
	return drizzle(store.db)
		.select()
		.from(schema.artifacts)
		.where(eq(schema.artifacts.session_id, sessionId))
		.all();
}

type MemoryReadOptions = {
	project?: string;
	scope?: "mine" | "theirs";
	q?: string;
	classification?: "observation" | "summary";
};

function buildMemoryReadQuery(store: MemoryStore, options: MemoryReadOptions) {
	ensureMemorySearchFunctions(store);
	const filters: MemoryFilters = {};
	if (options.project) filters.project = options.project;
	if (options.scope) filters.ownership_scope = options.scope;

	const ownership = store.ownershipFilterContext();
	const filterResult = buildFilterClausesWithContext(filters, ownership);
	const clauses = ["memory_items.active = 1"];
	if (options.classification) {
		const summaryPredicate = summaryLikeSqlPredicate();
		clauses.push(
			options.classification === "summary" ? summaryPredicate : `NOT ${summaryPredicate}`,
		);
	}
	clauses.push(...filterResult.clauses);
	const params: unknown[] = [...filterResult.params];
	if (options.q) {
		const search = memorySearchSql(options.q, ownership);
		clauses.push(search.clause);
		params.push(...search.params);
	}
	const where = clauses.join(" AND ");
	const from = filterResult.joinSessions
		? "memory_items JOIN sessions ON sessions.id = memory_items.session_id"
		: "memory_items";
	return { from, where, params };
}

function queryMemoryPage(
	store: MemoryStore,
	options: MemoryReadOptions & {
		limit: number;
		paging: MemoryPaging;
		classification: "observation" | "summary";
	},
): Record<string, unknown>[] {
	const query = buildMemoryReadQuery(store, options);
	const { from, params } = query;
	let where = query.where;
	let limitClause = "LIMIT ?";
	if (options.paging.mode === "cursor" && options.paging.position) {
		where += " AND (memory_items.created_at, memory_items.id) < (?, ?)";
		params.push(options.paging.position.created_at, options.paging.position.id);
	}
	params.push(options.limit + 1);
	if (options.paging.mode === "offset") {
		limitClause += " OFFSET ?";
		params.push(options.paging.offset);
	}
	const rows = store.db
		.prepare(
			`SELECT memory_items.* FROM ${from}
			 WHERE ${where}
			 ORDER BY memory_items.created_at DESC, memory_items.id DESC
			 ${limitClause}`,
		)
		.all(...params) as Record<string, unknown>[];

	const ownedBySelf = store.buildOwnershipPredicate();
	return rows.map((row) => serializeMemoryRow(ownedBySelf, row));
}

type MemoryPaging =
	| { mode: "offset"; offset: number }
	| { mode: "cursor"; filter: string; position: FeedCursorPosition | null };

function parseMemoryPaging(
	c: Context,
	store: MemoryStore,
	options: MemoryReadOptions & { classification: "observation" | "summary" },
): MemoryPaging | null {
	if (c.req.query("paging") !== "cursor") {
		return { mode: "offset", offset: Math.max(0, queryInt(c.req.query("offset"), 0)) } as const;
	}
	const offset = c.req.query("offset");
	if (offset !== undefined && offset !== "0") return null;
	const filter = feedCursorFilterKey({
		...options,
		actorId: store.actorId,
		dbPath: store.dbPath,
	});
	const cursor = c.req.query("cursor");
	if (cursor === undefined) return { mode: "cursor", filter, position: null } as const;
	const position = decodeFeedCursor({ cursor, filter });
	if (!position) return null;
	return { mode: "cursor", filter, position } as const;
}

function memoryPagePagination(options: {
	paging: MemoryPaging;
	limit: number;
	hasMore: boolean;
	items: Record<string, unknown>[];
}) {
	const { paging, limit, hasMore, items } = options;
	if (paging.mode === "offset") {
		return {
			limit,
			offset: paging.offset,
			next_offset: hasMore ? paging.offset + items.length : null,
			has_more: hasMore,
		};
	}
	const last = items.at(-1);
	const nextCursor =
		hasMore && last
			? tryEncodeFeedCursor({
					position: { created_at: last.created_at as string, id: last.id as number },
					filter: paging.filter,
				})
			: null;
	if (hasMore && nextCursor === null) return null;
	return {
		limit,
		offset: null,
		next_offset: null,
		has_more: hasMore,
		paging: "cursor" as const,
		next_cursor: nextCursor,
	};
}

function handleMemoryListRequest(
	c: Context,
	getStore: StoreFactory,
	options: {
		classification: "observation" | "summary";
		defaultLimit: number;
		authority?: ViewerAuthorityOptions;
	},
) {
	if (c.req.query("paging") === "cursor") c.header("Cache-Control", "no-store");
	const store = getStore();
	const limit = Math.max(1, queryInt(c.req.query("limit"), options.defaultLimit));
	const q = normalizeMemorySearchQuery(c.req.query("q"));
	const readOptions = {
		project: c.req.query("project") || undefined,
		scope: normalizeScope(c.req.query("scope")),
		q,
		classification: options.classification,
	};
	const paging = parseMemoryPaging(c, store, readOptions);
	if (!paging) return c.json({ error: "invalid_cursor" }, 400);
	const isFeed = c.req.query("view") === "feed";
	// One snapshot, so a session's fields are judged by the access that its memories were read with.
	const { result, hasMore, copies } = store.db.transaction(() => {
		const items = queryMemoryPage(store, { ...readOptions, limit, paging });
		const page = items.slice(0, limit);
		attachSessionFields(store, page);
		attachAuthorChecks(store, page);
		const copies = isFeed ? memoriesWithOtherCopies(store, page, options.authority) : null;
		return { result: page, hasMore: items.length > limit, copies };
	})();
	const pagination = memoryPagePagination({ paging, limit, hasMore, items: result });
	if (pagination === null) return c.json({ error: "cursor_unavailable" }, 409);
	attachResolvedIdentityFields(store, result);
	return c.json({
		items: copies
			? feedResponseItems(result, q, {
					localCopyRevision: localCopyRevisions(store, options.authority),
					copies,
				})
			: result,
		pagination,
		...(isFirstPage(paging) ? uncheckedAuthors(store, options.classification) : {}),
	});
}

const isFirstPage = (paging: MemoryPaging) =>
	paging.mode === "cursor" ? paging.position === null : paging.offset === 0;

/** How many memories from other devices have no author check. The Feed says it once, store-wide. */
function uncheckedAuthors(store: MemoryStore, classification: "observation" | "summary") {
	const unchecked = uncheckedAuthorCondition(store.db, store.deviceId);
	if (!unchecked) return {};
	const { from, where, params } = buildMemoryReadQuery(store, {});
	// Adding up summaries in one pass costs less than GROUP BY or a count for each list.
	const { total, summaries } = countUnlessUnchanged(store.db, {
		sql: `SELECT COUNT(*) AS total, COALESCE(SUM(${summaryLikeSqlPredicate()}), 0) AS summaries
			FROM ${from} WHERE ${where} AND ${unchecked.sql}`,
		params: [...params, ...unchecked.params],
	});
	return { unchecked_authors: classification === "summary" ? summaries : total - summaries };
}

function fullContextRevision(context: string): string {
	// The revision detects changed text. Every context read still checks current access.
	return createHash("sha256").update(context).digest("hex");
}

function feedResponseItems(
	items: Record<string, unknown>[],
	query: string | undefined,
	{
		localCopyRevision,
		copies,
	}: { localCopyRevision: ReturnType<typeof localCopyRevisions>; copies: ReadonlySet<number> },
) {
	return items.map((item) => {
		const context = feedFullContextText(item);
		return projectFeedItem({
			item,
			query,
			contextRevision: context === null ? "" : fullContextRevision(context),
			localCopyRevision: localCopyRevision(item),
			hasOtherCopies: copies.has(Number(item.id)),
		});
	});
}

function queryMemoryContextItem(
	store: MemoryStore,
	id: number,
	options: MemoryReadOptions,
): Record<string, unknown> | null {
	const { from, where, params } = buildMemoryReadQuery(store, options);
	const row = store.db
		.prepare(`SELECT memory_items.* FROM ${from} WHERE ${where} AND memory_items.id = ?`)
		.get(...params, id) as Record<string, unknown> | undefined;
	if (!row) return null;
	return serializeMemoryRow(store.buildOwnershipPredicate(), row);
}

/** An active, readable memory with the fields the Feed lists it by. */
function readFeedItem(store: MemoryStore, id: number): Record<string, unknown> | null {
	const item = store.db.transaction(() => {
		const found = queryMemoryContextItem(store, id, {});
		if (found) {
			attachSessionFields(store, [found]);
			attachAuthorChecks(store, [found]);
		}
		return found;
	})();
	if (!item) return null;
	attachResolvedIdentityFields(store, [item]);
	return item;
}

function readRecentItems(store: MemoryStore, limit: number, filters: MemoryFilters) {
	return store.db.transaction(() => {
		const items = store.recent(limit, filters) as unknown as Record<string, unknown>[];
		attachSessionFields(store, items);
		attachAuthorChecks(store, items);
		return withAuthorChecks(
			store.db,
			store.deviceId,
			items as Array<Record<string, unknown> & { id: number }>,
		) as Record<string, unknown>[];
	})();
}

function handleMemoryContextRequest(c: Context, getStore: StoreFactory) {
	c.header("Cache-Control", "no-store");
	const rawId = c.req.param("id") ?? "";
	const id = Number(rawId);
	if (!/^[1-9][0-9]*$/.test(rawId) || !Number.isSafeInteger(id)) {
		return c.json({ error: "id must be a positive safe integer" }, 400);
	}
	const classification = c.req.query("classification");
	if (
		classification !== undefined &&
		classification !== "observation" &&
		classification !== "summary"
	) {
		return c.json({ error: "classification must be observation or summary" }, 400);
	}
	const item = queryMemoryContextItem(getStore(), id, {
		project: c.req.query("project") || undefined,
		scope: normalizeScope(c.req.query("scope")),
		q: normalizeMemorySearchQuery(c.req.query("q")),
		classification,
	});
	const context = item ? feedFullContextText(item) : null;
	if (context === null) return c.json({ error: "memory not found" }, 404);
	const response: FeedContextResponse = { id, revision: fullContextRevision(context), context };
	return c.json(response);
}

const handleLegacyPackRequest = (c: Context, getStore: StoreFactory) =>
	logSlowLookup(() => answerLegacyPackRequest(c, getStore), { getDb: () => getStore().db });

async function answerLegacyPackRequest(c: Context, getStore: StoreFactory) {
	const store = getStore();
	const context = c.req.query("context") || "";
	if (!context) {
		return c.json({ error: "context required" }, 400);
	}
	const limit = queryInt(c.req.query("limit"), 10);
	const tokenBudgetStr = c.req.query("token_budget");
	let tokenBudget: number | undefined;
	if (tokenBudgetStr) {
		tokenBudget = parseStrictInteger(tokenBudgetStr) ?? undefined;
		if (tokenBudget === undefined) {
			return c.json({ error: "token_budget must be int" }, 400);
		}
	}
	const project = c.req.query("project") || undefined;
	const filters: { project?: string } = {};
	if (project) filters.project = project;
	const pack = await store.buildMemoryPackAsync(
		context,
		limit,
		tokenBudget ?? null,
		filters,
		undefined,
		undefined,
		{ signal: c.req.raw.signal, usageLockWait: "short" },
	);
	return c.json(pack);
}

export function memoryRoutes(getStore: StoreFactory, authority?: ViewerAuthorityOptions) {
	const app = new Hono();

	app.get("/api/sessions", (c) => {
		const store = getStore();
		const limit = queryInt(c.req.query("limit"), 20);
		return c.json({ items: store.db.transaction(() => listSessions(store, limit))() });
	});

	app.get("/api/projects", (c) => {
		const store = getStore();
		return c.json({ projects: store.db.transaction(() => listProjectNames(store))() });
	});

	// GET /api/observations (aliased from /api/memories)
	app.get("/api/memories", (c) => {
		const search = new URL(c.req.url).search;
		return c.redirect(`/api/observations${search}`, 301);
	});

	app.get("/api/session", (c) => {
		const store = getStore();
		const project = c.req.query("project") || null;
		return c.json(store.db.transaction(() => sessionTotals(store, project))());
	});

	// GET /api/pack
	app.get("/api/pack", (c) => handleLegacyPackRequest(c, getStore));

	app.post("/api/pack/trace", async (c) => {
		const store = getStore();
		const parsed = await c.req.json().catch(() => Symbol.for("invalid-json"));
		if (parsed === Symbol.for("invalid-json")) {
			return c.json({ error: "invalid json body" }, 400);
		}
		const body = parsed as {
			context?: unknown;
			limit?: unknown;
			token_budget?: unknown;
			project?: unknown;
			working_set_files?: unknown;
		} | null;
		const context = typeof body?.context === "string" ? body.context.trim() : "";
		if (!context) {
			return c.json({ error: "context required" }, 400);
		}
		const limit =
			body?.limit == null
				? 10
				: typeof body.limit === "number" && Number.isInteger(body.limit) && body.limit >= 1
					? body.limit
					: null;
		if (limit == null) {
			return c.json({ error: "limit must be a positive int" }, 400);
		}
		let tokenBudget: number | null = null;
		if (body?.token_budget != null) {
			if (
				typeof body.token_budget !== "number" ||
				!Number.isInteger(body.token_budget) ||
				body.token_budget < 0
			) {
				return c.json({ error: "token_budget must be int" }, 400);
			}
			tokenBudget = body.token_budget;
		}
		const project = typeof body?.project === "string" && body.project.trim() ? body.project : null;
		if (body?.working_set_files != null && !Array.isArray(body.working_set_files)) {
			return c.json({ error: "working_set_files must be an array of strings" }, 400);
		}
		if (
			Array.isArray(body?.working_set_files) &&
			body.working_set_files.some((value) => typeof value !== "string")
		) {
			return c.json({ error: "working_set_files must be an array of strings" }, 400);
		}
		const workingSetFiles = Array.isArray(body?.working_set_files) ? body.working_set_files : [];
		const filters: { project?: string; working_set_paths?: string[] } = {};
		if (project) filters.project = project;
		if (workingSetFiles.length > 0) filters.working_set_paths = workingSetFiles;
		const trace = await store.buildMemoryPackTraceAsync(
			context,
			limit,
			tokenBudget,
			filters,
			...([undefined, undefined, { signal: c.req.raw.signal }] as const),
		);
		return c.json(trace);
	});

	app.get("/api/memory/:id/context", (c) => handleMemoryContextRequest(c, getStore));

	// GET /api/memory
	app.get("/api/memory", (c) => {
		const store = getStore();
		{
			const limit = queryInt(c.req.query("limit"), 20);
			const kind = c.req.query("kind") || undefined;
			const project = c.req.query("project") || undefined;
			const filters: MemoryFilters = {};
			if (kind) filters.kind = kind;
			if (project) filters.project = project;
			const asRecords = readRecentItems(store, limit, filters);
			attachResolvedIdentityFields(store, asRecords);
			return c.json({ items: asRecords });
		}
	});

	app.get("/api/artifacts", (c) => {
		const sessionIdStr = c.req.query("session_id");
		if (!sessionIdStr) return c.json({ error: "session_id required" }, 400);
		const sessionId = parseStrictInteger(sessionIdStr);
		if (sessionId == null) return c.json({ error: "session_id must be int" }, 400);
		const store = getStore();
		const items = store.db.transaction(() => sessionArtifacts(store, sessionId))();
		return items ? c.json({ items }) : c.json({ error: "session not found" }, 404);
	});

	registerMemoryLists(app, getStore, authority);
	registerMemoryEdits(app, getStore);
	registerProjectChange(app, getStore);
	registerForget(app, getStore);
	registerLocalCopyRemoval(app, { getStore, authority, readCopy: readFeedItem });
	return app;
}

/** GET /api/observations and /api/summaries */
function registerMemoryLists(
	app: Hono,
	getStore: StoreFactory,
	authority?: ViewerAuthorityOptions,
) {
	const list = (classification: "observation" | "summary", defaultLimit: number) => (c: Context) =>
		handleMemoryListRequest(c, getStore, { classification, defaultLimit, authority });
	app.get("/api/observations", list("observation", 20));
	app.get("/api/summaries", list("summary", 50));
}

function registerMemoryEdits(app: Hono, getStore: StoreFactory) {
	app.post("/api/memories/correction", (c) => handleCorrection(c, getStore));

	// POST /api/memories/visibility
	app.post("/api/memories/visibility", async (c) => {
		const store = getStore();
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid JSON" }, 400);
		}
		const memoryId = parseStrictInteger(
			typeof body.memory_id === "string" ? body.memory_id : String(body.memory_id ?? ""),
		);
		if (memoryId == null || memoryId <= 0) {
			return c.json({ error: "memory_id must be int" }, 400);
		}
		if (!store.getForMutation(memoryId)) {
			return c.json({ error: "memory not found" }, 404);
		}
		const visibility = String(body.visibility ?? "").trim();
		if (visibility !== "private" && visibility !== "shared") {
			return c.json({ error: "visibility must be private or shared" }, 400);
		}
		try {
			const item = store.updateMemoryVisibilityForUser(memoryId, visibility);
			return c.json({ item });
		} catch (err) {
			return c.json(...visibilityChangeFailure(err));
		}
	});
}

/** The Feed shows only the error field. */
function visibilityChangeFailure(
	err: unknown,
): [body: { error: string; code?: string }, status: 400 | 403 | 404] {
	const msg = err instanceof Error ? err.message : String(err);
	if (err instanceof Error && "code" in err && err.code === "memory_sharing_unavailable") {
		return [{ error: msg, code: err.code }, 403];
	}
	if (msg.includes("not found")) return [{ error: msg }, 404];
	if (msg.includes("not owned")) return [{ error: msg }, 403];
	return [{ error: msg }, 400];
}

function registerProjectChange(app: Hono, getStore: StoreFactory) {
	// POST /api/memories/project
	app.post("/api/memories/project", async (c) => {
		const store = getStore();
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid JSON" }, 400);
		}
		const memoryId = parseStrictInteger(
			typeof body.memory_id === "string" ? body.memory_id : String(body.memory_id ?? ""),
		);
		if (memoryId == null || memoryId <= 0) {
			return c.json({ error: "memory_id must be int" }, 400);
		}
		const project = String(body.project ?? "").trim();
		if (!project) {
			return c.json({ error: "project must be a non-empty string" }, 400);
		}
		if (!store.getForMutation(memoryId)) {
			return c.json({ error: "memory not found" }, 404);
		}
		try {
			const result = store.moveMemoryProjectForUser(memoryId, project);
			return c.json(result);
		} catch (err) {
			return c.json(...projectChangeFailure(err));
		}
	});
}

/** Earlier Feed clients display only the error field. */
function projectChangeFailure(
	err: unknown,
): [body: { error: string; code?: string }, status: 400 | 403 | 404 | 409] {
	const msg = err instanceof Error ? err.message : String(err);
	if (err instanceof Error && "code" in err && err.code === "project_change_unavailable") {
		return [{ error: msg, code: err.code }, 409];
	}
	if (msg.includes("not found")) return [{ error: msg }, 404];
	if (msg.includes("not owned")) return [{ error: msg }, 403];
	return [{ error: msg }, 400];
}

function registerForget(app: Hono, getStore: StoreFactory) {
	// POST /api/memories/forget
	app.post("/api/memories/forget", async (c) => {
		const store = getStore();
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid JSON" }, 400);
		}
		const memoryId = parseStrictInteger(
			typeof body.memory_id === "string" ? body.memory_id : String(body.memory_id ?? ""),
		);
		if (memoryId == null || memoryId <= 0) {
			return c.json({ error: "memory_id must be int" }, 400);
		}
		if (!forgetTargetExists(store, memoryId, forgetSafetyFilters(body))) {
			return c.json(...forgetNotFound(forgetSafetyFilters(body)));
		}

		const row = drizzle(store.db)
			.select()
			.from(schema.memoryItems)
			.where(eq(schema.memoryItems.id, memoryId))
			.get();
		if (!row) {
			return c.json({ error: "memory not found" }, 404);
		}
		if (!store.memoryOwnedBySelf(row as Record<string, unknown>)) {
			return c.json({ error: "memory not owned by this device" }, 403);
		}

		try {
			forgetMemoryForViewer(store, memoryId, forgetSafetyFilters(body));
			return c.json({ status: "ok" });
		} catch (err) {
			return c.json(...forgetFailure(err, forgetSafetyFilters(body)));
		}
	});
}

/** Earlier Feed clients display only the error field. */
function forgetFailure(
	err: unknown,
	filters: MemoryFilters,
): [body: { error: string; code?: string }, status: 400 | 403 | 404 | 409 | 503] {
	if (err instanceof ForgetHistoryUncertainError || err instanceof ForgetMemoryMovedError) {
		return [{ error: err.message, code: err.code }, 409];
	}
	if (err instanceof ForgetDeviceNotYoursError) {
		return [{ error: err.message, code: err.code }, 403];
	}
	const msg = err instanceof Error ? err.message : String(err);
	const code = err instanceof Error && "code" in err ? String(err.code) : "";
	// With filters, taking the lock and committing happen here, outside the errors core reports.
	if (code === "forget_not_saved" || code.startsWith("SQLITE_")) {
		const error = "Could not forget this memory. Nothing changed. Try again.";
		return [{ error, code: "forget_not_saved" }, 503];
	}
	if (msg.includes("not found")) return forgetNotFound(filters);
	if (msg.includes("not owned")) return [{ error: msg }, 403];
	if (msg.includes("sync_rebootstrap_in_progress")) return [{ error: msg }, 409];
	return [{ error: msg }, 400];
}

function forgetNotFound(filters: MemoryFilters): [body: { error: string }, status: 404] {
	return [{ error: Object.keys(filters).length > 0 ? "not_found" : "memory not found" }, 404];
}

function forgetSafetyFilters(body: Record<string, unknown>): MemoryFilters {
	const filters: MemoryFilters = {};
	if (typeof body.kind === "string" && body.kind.trim()) filters.kind = body.kind.trim();
	if (typeof body.project === "string" && body.project.trim()) {
		filters.project = body.project.trim();
	}
	return filters;
}

function forgetTargetExists(store: MemoryStore, memoryId: number, filters: MemoryFilters): boolean {
	if (!store.canForgetMemory(memoryId)) return false;
	if (Object.keys(filters).length === 0) return true;
	return store.matchesForForget(memoryId, filters);
}

/**
 * Filters are checked again under the write lock. Core doesn't know them, so it would record a
 * Forget of a memory that maintenance hid, or that changed, after the first check.
 */
function forgetMemoryForViewer(store: MemoryStore, memoryId: number, filters: MemoryFilters): void {
	const forgetMatch = store.db.transaction(
		() => forgetTargetExists(store, memoryId, filters) && store.forgetForUser(memoryId),
	);
	const isFiltered = Object.keys(filters).length > 0;
	const forgotten = isFiltered ? forgetMatch.immediate() : store.forgetForUser(memoryId);
	if (!forgotten) throw new Error("memory not found");
}
