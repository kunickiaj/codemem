/**
 * Memory tool-support routes — HTTP twins of MCP tools that the viewer
 * previously lacked (remember, timeline, expand, schema, search_index,
 * explain, distill_candidates). Used by thin clients (pi extension, CLI)
 * that prefer HTTP over opening the store in-process.
 *
 * Behavioral contracts mirror packages/mcp-server/src/tools/* against the
 * same @codemem/core MemoryStore APIs. No dependency on @codemem/mcp.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	CreatedMemory,
	DistillContextDocument,
	MemoryFilters,
	MemoryItemResponse,
	MemoryStore,
} from "@codemem/core";
import {
	buildHeldDistillReport,
	dedupeOrderedIds,
	inOneSnapshot,
	judgeDistillReport,
	limitCandidates,
	MEMORY_FILTER_FIELD_TYPES,
	MEMORY_FILTER_NAMES,
	MEMORY_KIND_DESCRIPTIONS as MEMORY_KINDS,
	memoryFilterValueMatchesType,
	ObserverClient,
	PROJECT_NAME_SOURCE_METADATA_KEY,
	parseStrictInteger,
	projectMatchesFilter,
	REMEMBER_MEMORY_KINDS,
	resolveProject,
	resolveProjectRoot,
	searchPiSessions,
	shownProjects,
	toJson,
	withAuthorChecks,
	withReadableCandidates,
} from "@codemem/core";
import {
	clampSearchIndexLimit,
	projectSearchIndex,
	SEARCH_INDEX_DEFAULT_LIMIT,
} from "@codemem/memory-tools";
import { Hono } from "hono";
import { parseJsonObjectBody, queryInt } from "../helpers.js";

type StoreFactory = () => MemoryStore;

const ALLOWED_REMEMBER_KINDS = new Set<string>(REMEMBER_MEMORY_KINDS);

const MEMORY_TOOLS_MAX_BODY_BYTES = 1_048_576;

const SCHEMA_FIELDS = {
	title: "short text",
	body: "long text",
	subtitle: "short text",
	facts: "list<string>",
	narrative: "long text",
	concepts: "list<string>",
	files_read: "list<string>",
	files_modified: "list<string>",
	prompt_number: "int",
};

function cleanProject(value: string | null | undefined): string | null {
	const trimmed = value?.trim();
	return trimmed ? trimmed : null;
}

function resolveWriteProject(input: {
	project?: string | null;
	envProject?: string | null;
}): string | null {
	return cleanProject(input.project) ?? cleanProject(input.envProject) ?? null;
}

/**
 * Build MemoryFilters from a raw args object (query or body).
 *
 * Project scoping matches existing viewer routes (pack/memory/forget): only an
 * explicit `project` arg applies. Unlike MCP tools, the viewer does not inject
 * cwd/CODEMEM_PROJECT as an implicit default — the server process cwd is not a
 * reliable client project signal. Callers (pi extension, CLI) pass project when
 * they want scope.
 */
type FilterParse = { ok: true; filters: MemoryFilters | undefined } | { ok: false; error: string };

function buildFilters(
	raw: Record<string, unknown>,
	defaultProject: string | null = null,
): FilterParse {
	const filters: MemoryFilters = {};
	let hasAny = false;

	if (raw.project != null && typeof raw.project !== "string") {
		return { ok: false, error: "project must be a string" };
	}
	const explicitProject = typeof raw.project === "string" ? cleanProject(raw.project) : undefined;
	// Only fall back to defaultProject when the caller omitted `project` entirely
	// (expand uses defaultProject=null for blank-string clear; see expand route).
	const resolvedProject =
		explicitProject !== undefined
			? explicitProject || undefined
			: cleanProject(defaultProject) || undefined;
	if (resolvedProject) {
		filters.project = resolvedProject;
		hasAny = true;
	}

	for (const [key, fieldType] of Object.entries(MEMORY_FILTER_FIELD_TYPES)) {
		if (key === "project") continue;
		const val = raw[key];
		if (val === undefined || val === null) continue;
		if (key === "kind" && typeof val !== "string") {
			return { ok: false, error: "kind must be a string" };
		}
		if (!memoryFilterValueMatchesType(val, fieldType)) {
			return { ok: false, error: `${key} has an invalid type` };
		}
		(filters as Record<string, unknown>)[key] = val;
		hasAny = true;
	}

	return { ok: true, filters: hasAny ? filters : undefined };
}

/**
 * Parse MemoryFilters from a GET query string.
 *
 * Full filter surface (arrays / booleans / numbers matching MCP filterSchema)
 * is accepted via a single JSON-encoded `filters` query param so GET stays
 * ergonomic without multi-value keys. Top-level `project` and `kind` remain
 * as convenience aliases for existing callers and override the same keys in
 * the JSON object when both are present.
 *
 * Example:
 *   /api/memories/search_index?query=foo&filters={"include_visibility":["private"]}
 */
function parseGetFilters(queryGetter: (name: string) => string | undefined): FilterParse {
	const filterRaw: Record<string, unknown> = {};

	const filtersParam = queryGetter("filters");
	if (filtersParam != null && filtersParam.trim() !== "") {
		let parsed: unknown;
		try {
			parsed = JSON.parse(filtersParam);
		} catch {
			return { ok: false, error: "filters must be valid JSON" };
		}
		if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, error: "filters must be a JSON object" };
		}
		Object.assign(filterRaw, parsed as Record<string, unknown>);
	}

	// Top-level convenience aliases (backward compatible with project+kind only).
	const project = queryGetter("project");
	const kind = queryGetter("kind");
	if (project != null) filterRaw.project = project;
	if (kind != null) filterRaw.kind = kind;

	return buildFilters(filterRaw);
}

/** A memory that a read reports as not found. An active one can still have a deletion time. */
function isGone(item: { active?: unknown; deleted_at?: string | null } | null | undefined) {
	return !item?.active || item.deleted_at != null;
}

function getMemoryForAccess(
	store: MemoryStore,
	memoryId: number,
	filters?: MemoryFilters,
): MemoryItemResponse | null {
	const rows = store.timeline(null, memoryId, 0, 0, filters ?? null);
	return rows.find((row) => row.id === memoryId) ?? null;
}

function getManyForAccess(
	store: MemoryStore,
	ids: number[],
	filters?: MemoryFilters,
): MemoryItemResponse[] {
	if (ids.length === 0) return [];
	const results: MemoryItemResponse[] = [];
	for (const id of ids) {
		const item = getMemoryForAccess(store, id, filters);
		if (item) results.push(item);
	}
	return results;
}

function clampInt(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function parseOptionalInt(value: unknown): number | null {
	if (value == null) return null;
	if (typeof value === "number" && Number.isInteger(value)) return value;
	if (typeof value === "string") return parseStrictInteger(value);
	return null;
}

function parseOptionalBoolean(value: unknown): boolean | "invalid" {
	if (value == null) return false;
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
		if (normalized === "false" || normalized === "0" || normalized === "no") return false;
	}
	return "invalid";
}
function parseJsonBody(
	body: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
	if (body == null || typeof body !== "object" || Array.isArray(body)) {
		return { ok: false, error: "payload must be an object" };
	}
	return { ok: true, value: body as Record<string, unknown> };
}

const VISIBILITY_MESSAGE = "visibility must be private or shared";

const isBadRememberRequest = (message: string) =>
	message.includes("Invalid memory kind") || message === VISIBILITY_MESSAGE;

const filingOf = (args: Record<string, unknown>) => ({
	project: typeof args.project === "string" ? args.project : undefined,
	visibility: args.visibility,
});

/** Nothing when the request leaves it out; any value but the two is refused. */
function visibilityMetadata(visibility: unknown): { visibility: string } | undefined {
	if (visibility === undefined || visibility === null) return undefined;
	if (visibility !== "private" && visibility !== "shared") throw new Error(VISIBILITY_MESSAGE);
	return { visibility };
}

function rememberMemory(
	store: MemoryStore,
	input: {
		kind: string;
		title: string;
		body: string;
		confidence: number;
		project?: string | null;
		visibility?: unknown;
	},
): { memId: number; title: string; body: string } {
	const createdMemories: CreatedMemory[] = [];
	const result = store.db.transaction(() => {
		const now = new Date().toISOString();
		const user = process.env.USER ?? "unknown";
		const cwd = process.cwd();
		const project = resolveWriteProject({
			project: input.project,
			envProject: process.env.CODEMEM_PROJECT,
		});

		// A write's Project is always named on purpose: by the caller or CODEMEM_PROJECT.
		const metadata = toJson(
			project ? { viewer: true, [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" } : { viewer: true },
		);
		const sessionInfo = store.db
			.prepare(
				`INSERT INTO sessions(started_at, ended_at, cwd, project, user, tool_version, metadata_json, import_key)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(now, now, cwd, project, user, "viewer-api", metadata, randomUUID());
		const sessionId = Number(sessionInfo.lastInsertRowid);

		const memId = store.rememberForUser(
			sessionId,
			input.kind,
			input.title,
			input.body,
			input.confidence,
			undefined,
			visibilityMetadata(input.visibility),
			{ createdMemories },
		);
		if (!getMemoryForAccess(store, memId)) {
			throw new Error("unauthorized_scope");
		}

		store.db
			.prepare("UPDATE sessions SET ended_at = ?, metadata_json = ? WHERE id = ?")
			.run(new Date().toISOString(), metadata, sessionId);

		return { memId, title: input.title, body: input.body };
	})();
	store.enqueueCommittedVectorWrites(createdMemories);
	return result;
}

function readContextFile(
	path: string,
	displayPath: string,
	scope: DistillContextDocument["scope"],
): DistillContextDocument | null {
	if (!existsSync(path)) return null;
	const text = readFileSync(path, "utf8");
	return text.trim() ? { path: displayPath, text, scope } : null;
}

function loadDefaultContextDocuments(
	includeProjectContext: boolean,
	cwd = process.cwd(),
): DistillContextDocument[] {
	const projectRoot = resolveProjectRoot(cwd) ?? cwd;
	const documents = [
		includeProjectContext
			? readContextFile(join(projectRoot, "AGENTS.md"), "AGENTS.md", "project")
			: null,
		readContextFile(
			join(homedir(), ".config", "opencode", "AGENTS.md"),
			"~/.config/opencode/AGENTS.md",
			"user",
		),
	];
	return documents.filter((document): document is DistillContextDocument => document != null);
}

function shouldIncludeProjectContext(
	args: { all_projects?: boolean; project?: unknown },
	defaultProject: string | null,
): boolean {
	if (args.all_projects) return false;
	const currentProject = resolveProject(process.cwd());
	if (!currentProject) return false;
	const explicitProject = typeof args.project === "string" ? args.project.trim() : "";
	const targetProject = explicitProject
		? resolveProject(process.cwd(), explicitProject)
		: defaultProject;
	if (!targetProject) return false;
	return projectMatchesFilter(targetProject, currentProject);
}

function buildDistillFilters(
	args: { all_projects?: boolean } & Record<string, unknown>,
	defaultProject: string | null,
): FilterParse {
	if (args.all_projects && typeof args.project === "string" && args.project.trim()) {
		return { ok: false, error: "project cannot be combined with all_projects" };
	}
	return buildFilters(args, args.all_projects ? null : defaultProject);
}

/** A name from another device only where the check confirmed it, as the MCP tools answer. */
function checked(store: MemoryStore, items: MemoryItemResponse[]) {
	return withAuthorChecks(store.db, store.deviceId, items);
}

function checkedTimeline(
	store: MemoryStore,
	args: {
		query: string | null;
		memoryId: number | null;
		depthBefore: number;
		depthAfter: number;
		filters?: MemoryFilters;
	},
) {
	const { query, memoryId, depthBefore, depthAfter, filters } = args;
	return inOneSnapshot(store.db, () =>
		checked(store, store.timeline(query, memoryId, depthBefore, depthAfter, filters)),
	);
}

function checkedExpansion(store: MemoryStore, request: Parameters<typeof expandMemories>[1]) {
	return inOneSnapshot(store.db, () => {
		const expanded = expandMemories(store, request);
		return {
			...expanded,
			anchors: checked(store, expanded.anchors),
			timeline: checked(store, expanded.timeline),
			observations: checked(store, expanded.observations),
		};
	});
}

function expandMemories(
	store: MemoryStore,
	args: {
		ids: unknown[];
		depth_before: number;
		depth_after: number;
		include_observations: boolean;
		filters?: MemoryFilters;
	},
) {
	const resolvedProject = args.filters?.project ?? null;
	const { ordered: orderedIds, invalid: invalidIds } = dedupeOrderedIds(args.ids);
	const errors: Array<Record<string, unknown>> = [];

	if (invalidIds.length > 0) {
		errors.push({
			code: "INVALID_ARGUMENT",
			field: "ids",
			message: "some ids are not valid integers",
			ids: invalidIds,
		});
	}

	const missingNotFound: number[] = [];
	const missingProjectMismatch: number[] = [];
	const missingFilterMismatch: number[] = [];
	const anchors: MemoryItemResponse[] = [];
	const timelineItems: MemoryItemResponse[] = [];
	const timelineSeen = new Set<number>();
	const projects = resolvedProject
		? shownProjects(store.db, () => store.ownershipFilterContext(), orderedIds)
		: null;

	for (const memoryId of orderedIds) {
		const item = store.get(memoryId);
		if (isGone(item)) {
			missingNotFound.push(memoryId);
			continue;
		}

		if (projects && !projectMatchesFilter(resolvedProject, projects.get(memoryId))) {
			missingProjectMismatch.push(memoryId);
			continue;
		}

		const expanded = store.timeline(
			null,
			memoryId,
			args.depth_before,
			args.depth_after,
			args.filters,
		);
		const anchor = expanded.find((expandedItem) => expandedItem.id === memoryId);
		if (!anchor) {
			missingFilterMismatch.push(memoryId);
			continue;
		}

		anchors.push(anchor);
		for (const expandedItem of expanded) {
			const expandedId = expandedItem.id;
			if (expandedId <= 0 || timelineSeen.has(expandedId)) continue;
			timelineSeen.add(expandedId);
			timelineItems.push(expandedItem);
		}
	}

	if (missingNotFound.length > 0) {
		errors.push({
			code: "NOT_FOUND",
			field: "ids",
			message: "some requested ids were not found",
			ids: missingNotFound,
		});
	}
	if (missingProjectMismatch.length > 0) {
		errors.push({
			code: "PROJECT_MISMATCH",
			field: "project",
			message: "some requested ids are outside the requested project scope",
			ids: missingProjectMismatch,
		});
	}
	if (missingFilterMismatch.length > 0) {
		errors.push({
			code: "FILTER_MISMATCH",
			field: "filters",
			message: "some requested ids are outside the requested filters",
			ids: missingFilterMismatch,
		});
	}

	let observations: MemoryItemResponse[] = [];
	if (args.include_observations) {
		const observationSeen = new Set<number>();
		const observationIds: number[] = [];
		for (const item of [...anchors, ...timelineItems]) {
			if (item.id > 0 && !observationSeen.has(item.id)) {
				observationSeen.add(item.id);
				observationIds.push(item.id);
			}
		}
		observations = getManyForAccess(store, observationIds, args.filters);
	}

	return {
		anchors,
		timeline: timelineItems,
		observations,
		missing_ids: orderedIds.filter(
			(memoryId: number) =>
				missingNotFound.includes(memoryId) ||
				missingProjectMismatch.includes(memoryId) ||
				missingFilterMismatch.includes(memoryId),
		),
		errors,
		metadata: {
			project: resolvedProject,
			requested_ids_count: orderedIds.length,
			returned_anchor_count: anchors.length,
			timeline_count: timelineItems.length,
			include_observations: args.include_observations,
		},
	};
}

// GET /api/pi/sessions/search — lexical search over stored pi session events.
// Same params/result shape as core searchPiSessions (shared contract with the
// pi-extension tool and the CLI); bounds/clamps live in the core function.
// Registered from its own named sub-app (not inside memoryToolRoutes) so the
// new route's lines and branching don't move that ratchet-measured function's
// baselines or shift the scope identities its neighboring diagnostics pair by.
function piSessionSearchRoutes(getStore: StoreFactory) {
	const searchApp = new Hono();
	searchApp.get("/api/pi/sessions/search", (c) => {
		const store = getStore();
		const query = c.req.query("query") ?? "";
		if (!query.trim()) {
			return c.json({ error: "query required" }, 400);
		}
		const result = searchPiSessions(store.db, query, {
			project: c.req.query("project"),
			session_id: c.req.query("session_id"),
			limit: queryInt(c.req.query("limit"), 10),
			snippet_chars: queryInt(c.req.query("snippet_chars"), 1200),
			readContext: () => store.ownershipFilterContext(),
		});
		return c.json(result);
	});
	return searchApp;
}

export function memoryToolRoutes(getStore: StoreFactory) {
	const app = new Hono();

	// POST /api/memories/remember — twin of memory_remember
	app.post("/api/memories/remember", async (c) => {
		const store = getStore();
		const body = await parseJsonObjectBody(c, MEMORY_TOOLS_MAX_BODY_BYTES);
		if (body instanceof Response) return body;
		const parsed = parseJsonBody(body);
		if (!parsed.ok) return c.json({ error: parsed.error }, 400);
		const args = parsed.value;

		const kind = typeof args.kind === "string" ? args.kind.trim().toLowerCase() : "";
		if (!kind || !ALLOWED_REMEMBER_KINDS.has(kind)) {
			return c.json(
				{
					error: `kind must be one of: ${[...ALLOWED_REMEMBER_KINDS].join(", ")}`,
				},
				400,
			);
		}
		const title = typeof args.title === "string" ? args.title : "";
		const bodyText = typeof args.body === "string" ? args.body : "";
		if (!title.trim()) return c.json({ error: "title is required" }, 400);
		if (!bodyText.trim()) return c.json({ error: "body is required" }, 400);

		let confidence = 0.5;
		if (args.confidence != null) {
			if (typeof args.confidence !== "number" || Number.isNaN(args.confidence)) {
				return c.json({ error: "confidence must be a number" }, 400);
			}
			confidence = Math.min(1, Math.max(0, args.confidence));
		}
		const filing = filingOf(args);

		try {
			const result = rememberMemory(store, {
				kind,
				title,
				body: bodyText,
				confidence,
				...filing,
			});
			try {
				await store.flushPendingVectorWrites();
			} catch {
				// Memory writes should succeed even if embeddings are unavailable.
			}
			return c.json({ id: result.memId });
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (isBadRememberRequest(msg)) return c.json({ error: msg }, 400);
			if (msg === "unauthorized_scope") return c.json({ error: msg }, 403);
			return c.json({ error: msg }, 400);
		}
	});

	// GET /api/memories/timeline — twin of memory_timeline
	// Full filter surface via JSON `filters` query param (MCP filterSchema parity).
	app.get("/api/memories/timeline", (c) => {
		const store = getStore();
		const query = c.req.query("query") || undefined;
		const memoryIdRaw = c.req.query("memory_id");
		const memoryId =
			memoryIdRaw != null && memoryIdRaw !== "" ? parseStrictInteger(memoryIdRaw) : null;
		if (memoryIdRaw != null && memoryIdRaw !== "" && memoryId == null) {
			return c.json({ error: "memory_id must be int" }, 400);
		}
		const depthBefore = clampInt(queryInt(c.req.query("depth_before"), 3), 0, 100);
		const depthAfter = clampInt(queryInt(c.req.query("depth_after"), 3), 0, 100);

		const parsedFilters = parseGetFilters((name) => c.req.query(name));
		if (!parsedFilters.ok) return c.json({ error: parsedFilters.error }, 400);

		const items = checkedTimeline(store, {
			query: query ?? null,
			memoryId,
			depthBefore,
			depthAfter,
			filters: parsedFilters.filters,
		});
		return c.json({ items });
	});

	// POST /api/memories/expand — twin of memory_expand
	app.post("/api/memories/expand", async (c) => {
		const store = getStore();
		const body = await parseJsonObjectBody(c, MEMORY_TOOLS_MAX_BODY_BYTES);
		if (body instanceof Response) return body;
		const parsed = parseJsonBody(body);
		if (!parsed.ok) return c.json({ error: parsed.error }, 400);
		const args = parsed.value;

		if (!Array.isArray(args.ids)) {
			return c.json({ error: "ids must be an array" }, 400);
		}
		if (args.ids.length > 200) {
			return c.json({ error: "ids must contain at most 200 entries" }, 400);
		}

		const depthBeforeRaw = parseOptionalInt(args.depth_before);
		const depthAfterRaw = parseOptionalInt(args.depth_after);
		const depthBefore = clampInt(depthBeforeRaw ?? 3, 0, 100);
		const depthAfter = clampInt(depthAfterRaw ?? 3, 0, 100);
		const includeObservations = parseOptionalBoolean(args.include_observations);
		if (includeObservations === "invalid") {
			return c.json({ error: "include_observations must be a boolean" }, 400);
		}
		// Explicit blank project clears scoping (MCP expand parity). Viewer routes
		// do not inject a cwd default project; only an explicit non-blank project scopes.
		const parsedFilters = buildFilters(args, null);
		if (!parsedFilters.ok) return c.json({ error: parsedFilters.error }, 400);

		const request = {
			ids: args.ids,
			depth_before: depthBefore,
			depth_after: depthAfter,
			include_observations: includeObservations === true,
			filters: parsedFilters.filters,
		};
		// One snapshot, so that access that ends now hides a memory's Project and text alike.
		return c.json(checkedExpansion(store, request));
	});

	// GET /api/memories/schema — twin of memory_schema
	app.get("/api/memories/schema", (c) => {
		return c.json({
			kinds: Object.keys(MEMORY_KINDS),
			kind_descriptions: MEMORY_KINDS,
			fields: SCHEMA_FIELDS,
			filters: MEMORY_FILTER_NAMES,
		});
	});

	// GET /api/memories/search_index — twin of memory_search_index
	// Full filter surface via JSON `filters` query param (MCP filterSchema parity).
	app.get("/api/memories/search_index", (c) => {
		const store = getStore();
		const query = c.req.query("query") ?? "";
		if (!query.trim()) {
			return c.json({ error: "query required" }, 400);
		}
		const limit = clampSearchIndexLimit(queryInt(c.req.query("limit"), SEARCH_INDEX_DEFAULT_LIMIT));
		const parsedFilters = parseGetFilters((name) => c.req.query(name));
		if (!parsedFilters.ok) return c.json({ error: parsedFilters.error }, 400);
		return c.json(projectSearchIndex(store.search(query, limit, parsedFilters.filters), limit));
	});

	// POST /api/memories/explain — twin of memory_explain
	app.post("/api/memories/explain", async (c) => {
		const store = getStore();
		const body = await parseJsonObjectBody(c, MEMORY_TOOLS_MAX_BODY_BYTES);
		if (body instanceof Response) return body;
		const parsed = parseJsonBody(body);
		if (!parsed.ok) return c.json({ error: parsed.error }, 400);
		const args = parsed.value;
		const query = typeof args.query === "string" ? args.query : null;
		let ids: number[] | null = null;
		if (args.ids != null) {
			if (!Array.isArray(args.ids)) {
				return c.json({ error: "ids must be an array" }, 400);
			}
			if (args.ids.length > 200) {
				return c.json({ error: "ids must contain at most 200 entries" }, 400);
			}
			const { ordered, invalid } = dedupeOrderedIds(args.ids);
			if (invalid.length > 0) {
				return c.json({ error: "some ids are not valid integers", ids: invalid }, 400);
			}
			ids = ordered;
		}
		const limit = clampInt(parseOptionalInt(args.limit) ?? 10, 1, 50);
		const includePackContext = parseOptionalBoolean(args.include_pack_context);
		if (includePackContext === "invalid") {
			return c.json({ error: "include_pack_context must be a boolean" }, 400);
		}
		const parsedFilters = buildFilters(args);
		if (!parsedFilters.ok) return c.json({ error: parsedFilters.error }, 400);

		const result = store.explain(query, ids, limit, parsedFilters.filters, {
			includePackContext: includePackContext === true,
		});
		return c.json(result);
	});

	// POST /api/memories/distill_candidates — twin of memory_distill_candidates
	app.post("/api/memories/distill_candidates", async (c) => {
		const store = getStore();
		const body = await parseJsonObjectBody(c, MEMORY_TOOLS_MAX_BODY_BYTES);
		if (body instanceof Response) return body;
		const parsed = parseJsonBody(body);
		if (!parsed.ok) return c.json({ error: parsed.error }, 400);
		const args = parsed.value;
		const limit = clampInt(parseOptionalInt(args.limit) ?? 10, 1, 50);
		const minRecurrence = clampInt(parseOptionalInt(args.min_recurrence) ?? 2, 1, 50);
		const allProjects = parseOptionalBoolean(args.all_projects);
		if (allProjects === "invalid") {
			return c.json({ error: "all_projects must be a boolean" }, 400);
		}
		const includeDocumented = parseOptionalBoolean(args.include_documented);
		if (includeDocumented === "invalid") {
			return c.json({ error: "include_documented must be a boolean" }, 400);
		}
		const maxEvidenceItems = clampInt(parseOptionalInt(args.max_evidence_items) ?? 5, 1, 20);
		const judgeParsed = args.judge === undefined ? true : parseOptionalBoolean(args.judge);
		if (judgeParsed === "invalid") {
			return c.json({ error: "judge must be a boolean" }, 400);
		}
		const judge = judgeParsed === true;
		try {
			// Prefer explicit project / CODEMEM_PROJECT for context docs; no cwd default.
			const resolvedDefaultProject =
				cleanProject(typeof args.project === "string" ? args.project : null) ??
				cleanProject(process.env.CODEMEM_PROJECT);
			const filterArgs = { ...args, all_projects: allProjects };
			const parsedFilters = buildDistillFilters(filterArgs, resolvedDefaultProject);
			if (!parsedFilters.ok) return c.json({ error: parsedFilters.error }, 400);
			const kinds = typeof args.kind === "string" && args.kind.trim() ? [args.kind] : undefined;
			const fetchLimit = judge ? Math.min(limit * 3, limit + 20) : limit;

			const { report, sources } = await buildHeldDistillReport(store, {
				candidate: {
					includeDocumented,
					maxEvidenceItems,
				},
				contextDocuments: loadDefaultContextDocuments(
					shouldIncludeProjectContext(
						{ all_projects: allProjects, project: args.project },
						resolvedDefaultProject,
					),
				),
				corpus: { filters: parsedFilters.filters ?? null, kinds },
				limit: fetchLimit,
				minRecurrence,
			});

			let result = report;
			if (judge) {
				try {
					const client = new ObserverClient();
					const ask = async (system: string, user: string) =>
						(await client.observe(system, user)).raw;
					result = await judgeDistillReport(result, ask, { sources });
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					result = {
						...result,
						metadata: { ...result.metadata, judged: false, judge_error: message },
					};
				}
			}

			return c.json(limitCandidates(withReadableCandidates(result, sources), limit));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return c.json({ error: msg }, 400);
		}
	});

	return app.route("/", piSessionSearchRoutes(getStore));
}
