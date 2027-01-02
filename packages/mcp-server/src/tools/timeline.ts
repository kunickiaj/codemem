import {
	dedupeOrderedIds,
	inOneSnapshot,
	type MemoryFilters,
	type MemoryItemResponse,
	type MemoryStore,
	projectMatchesFilter,
	shownProjects,
} from "@codemem/core";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withMcpRetrieval } from "../mcp-retrieval-ledger.js";
import { getManyForMcp, readForAnswer } from "../memory-access.js";
import { buildFilters } from "../project-scope.js";
import { filterSchema } from "../schemas.js";
import type { ToolRegistrationContext } from "../tool-context.js";
import { toolAnnotations, toolOutputSchemas } from "../tool-contracts.js";

const timelineInputSchema = {
	query: z.string().optional().describe("Search query to find anchor"),
	memory_id: z.number().int().optional().describe("Anchor memory ID"),
	depth_before: z.number().int().min(0).default(3).describe("Items before anchor"),
	depth_after: z.number().int().min(0).default(3).describe("Items after anchor"),
	...filterSchema,
};

const expandInputSchema = {
	ids: z
		.array(z.union([z.number(), z.string()]))
		.max(200)
		.describe("Memory IDs to expand"),
	depth_before: z.number().int().min(0).default(3).describe("Timeline items before"),
	depth_after: z.number().int().min(0).default(3).describe("Timeline items after"),
	include_observations: z.boolean().default(false).describe("Include full observation details"),
	...filterSchema,
};

function timelineItems(
	store: MemoryStore,
	args: z.infer<z.ZodObject<typeof timelineInputSchema>>,
	filters: MemoryFilters | undefined,
) {
	const { query, memory_id, depth_before, depth_after } = args;
	return store.timeline(query ?? null, memory_id ?? null, depth_before, depth_after, filters);
}

type ExpandArguments = z.infer<z.ZodObject<typeof expandInputSchema>>;

export function registerTimelineTools(server: McpServer, context: ToolRegistrationContext): void {
	const { defaultProject, store } = context;

	server.registerTool(
		"memory_timeline",
		{
			description: "Get a chronological window of memories around an anchor (by ID or query).",
			inputSchema: z.object(timelineInputSchema),
			outputSchema: toolOutputSchemas.memory_timeline,
			annotations: toolAnnotations.memory_timeline,
		},
		async (args, extra) => {
			return withMcpRetrieval(
				context,
				{
					surface: "mcp_timeline",
					toolName: "memory_timeline",
					toolArguments: args,
					query: args.query,
					limit: args.depth_before + args.depth_after + 1,
					resolveFilters: () => buildFilters(args, defaultProject()),
					requestId: extra?.mcpReq.id,
					sourceSessionId: extra?.sessionId,
					invocationIdentity: extra?.mcpReq.signal,
				},
				(filters) => {
					const items = readForAnswer(store, () => timelineItems(store, args, filters));
					return { value: { items }, memoryIds: items.map((item) => item.id), filters };
				},
			);
		},
	);

	server.registerTool(
		"memory_expand",
		{
			description: "Fetch memories by ID with surrounding timeline context.",
			inputSchema: z.object(expandInputSchema),
			outputSchema: toolOutputSchemas.memory_expand,
			annotations: toolAnnotations.memory_expand,
		},
		async (args, extra) => {
			return withMcpRetrieval(
				context,
				{
					surface: "mcp_expand",
					toolName: "memory_expand",
					toolArguments: args,
					limit: args.ids.length,
					resolveFilters: () => {
						// Explicit blank `project` clears scoping for cross-project expansion.
						// Only fall back to the server default when `project` is omitted entirely.
						const filterDefaultProject =
							args.project !== undefined && !args.project.trim() ? null : defaultProject();
						return buildFilters(args, filterDefaultProject);
					},
					requestId: extra?.mcpReq.id,
					sourceSessionId: extra?.sessionId,
					invocationIdentity: extra?.mcpReq.signal,
				},
				// One snapshot, so that access that ends now hides a memory's Project and text alike.
				(filters) => inOneSnapshot(store.db, () => expandMemories(store, args, filters)),
			);
		},
	);
}

/** Why an ID isn't expanded, in the order in which the answer lists the reasons. */
const EXPAND_ERRORS = {
	INVALID_ARGUMENT: { field: "ids", message: "some ids are not valid integers" },
	NOT_FOUND: { field: "ids", message: "some requested ids were not found" },
	PROJECT_MISMATCH: {
		field: "project",
		message: "some requested ids are outside the requested project scope",
	},
	FILTER_MISMATCH: {
		field: "filters",
		message: "some requested ids are outside the requested filters",
	},
} as const;

type ExpandErrorCode = keyof typeof EXPAND_ERRORS;

function expandErrors(ids: Record<ExpandErrorCode, unknown[]>) {
	return (Object.keys(EXPAND_ERRORS) as ExpandErrorCode[])
		.filter((code) => ids[code].length > 0)
		.map((code) => ({ code, ...EXPAND_ERRORS[code], ids: ids[code] }));
}

/** Each memory with an ID once, in the order given. */
function uniqueMemories(items: readonly MemoryItemResponse[]): MemoryItemResponse[] {
	const byId = new Map<number, MemoryItemResponse>();
	for (const item of items) if (item.id > 0 && !byId.has(item.id)) byId.set(item.id, item);
	return [...byId.values()];
}

function expandMemories(
	store: MemoryStore,
	args: ExpandArguments,
	filters: MemoryFilters | undefined,
) {
	const project = filters?.project ?? null;
	const { ordered: requestedIds, invalid } = dedupeOrderedIds(args.ids);
	const projects = project
		? shownProjects(store.db, () => store.ownershipFilterContext(), requestedIds)
		: null;
	const anchors: MemoryItemResponse[] = [];
	const around: MemoryItemResponse[] = [];

	const expand = (id: number): ExpandErrorCode | null => {
		const item = store.get(id);
		if (!item?.active || item.deleted_at != null) return "NOT_FOUND";
		if (projects && !projectMatchesFilter(project, projects.get(id))) return "PROJECT_MISMATCH";
		const expanded = store.timeline(null, id, args.depth_before, args.depth_after, filters);
		const anchor = expanded.find((item) => item.id === id);
		if (!anchor) return "FILTER_MISMATCH";
		anchors.push(anchor);
		around.push(...expanded);
		return null;
	};
	const failed = new Map(requestedIds.map((id) => [id, expand(id)]));
	const failedWith = (code: ExpandErrorCode) =>
		requestedIds.filter((id) => failed.get(id) === code);

	const timeline = uniqueMemories(around);
	const observations = args.include_observations
		? getManyForMcp(
				store,
				uniqueMemories([...anchors, ...timeline]).map(({ id }) => id),
				filters,
			)
		: [];
	const checked = <T extends MemoryItemResponse>(items: T[]) => readForAnswer(store, () => items);
	const value = {
		anchors: checked(anchors),
		timeline: checked(timeline),
		observations: checked(observations),
		missing_ids: requestedIds.filter((id) => failed.get(id)),
		errors: expandErrors({
			INVALID_ARGUMENT: invalid,
			NOT_FOUND: failedWith("NOT_FOUND"),
			PROJECT_MISMATCH: failedWith("PROJECT_MISMATCH"),
			FILTER_MISMATCH: failedWith("FILTER_MISMATCH"),
		}),
		metadata: {
			project,
			requested_ids_count: requestedIds.length,
			returned_anchor_count: anchors.length,
			timeline_count: timeline.length,
			include_observations: args.include_observations,
		},
	};
	const memoryIds = [...new Set([...anchors, ...timeline, ...observations].map(({ id }) => id))];
	return { value, memoryIds, filters };
}
