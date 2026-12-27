import type { MemoryFilters, MemoryStore, PackRenderOptions } from "@codemem/core";
import {
	projectSearchIndex,
	SEARCH_INDEX_DEFAULT_LIMIT,
	SEARCH_INDEX_DESCRIPTION,
	SEARCH_INDEX_MAX_LIMIT,
} from "@codemem/memory-tools";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withMcpRetrieval } from "../mcp-retrieval-ledger.js";
import { readForAnswer } from "../memory-access.js";
import { buildFilters } from "../project-scope.js";
import { filterSchema } from "../schemas.js";
import type { ToolRegistrationContext } from "../tool-context.js";
import { toolAnnotations, toolOutputSchemas } from "../tool-contracts.js";

const searchInputSchema = {
	query: z.string().describe("Search query"),
	limit: z.number().int().min(1).max(50).default(5).describe("Max results"),
	...filterSchema,
};

const searchIndexInputSchema = {
	query: z.string().describe("Search query"),
	limit: z
		.number()
		.int()
		.min(1)
		.max(SEARCH_INDEX_MAX_LIMIT)
		.default(SEARCH_INDEX_DEFAULT_LIMIT)
		.describe("Max results"),
	...filterSchema,
};

const explainInputSchema = {
	query: z.string().optional().describe("Search query"),
	ids: z.array(z.number().int()).max(200).optional().describe("Specific memory IDs to explain"),
	limit: z.number().int().min(1).max(50).default(10).describe("Max results"),
	include_pack_context: z.boolean().default(false).describe("Include formatted pack context"),
	...filterSchema,
};

const recentInputSchema = {
	limit: z.number().int().min(1).max(100).default(8).describe("Max results"),
	...filterSchema,
};

const packInputSchema = {
	context: z.string().describe("Context description to search for"),
	limit: z.number().int().min(1).max(50).optional().describe("Max items to include"),
	compact: z
		.boolean()
		.optional()
		.describe(
			"When true, render a scannable index of all items with full detail only for the top N (default 3). Saves tokens when broad overview matters more than per-item detail.",
		),
	compact_detail_count: z
		.number()
		.int()
		.min(0)
		.max(50)
		.optional()
		.describe("Number of items to show in full detail in compact mode (default 3)"),
	compression_mode: z
		.enum(["off", "compact", "ids"])
		.optional()
		.describe(
			"Near-related compression mode: off disables it, compact applies only to compact rendering, ids applies in all modes. Defaults to CODEMEM_PACK_COMPRESSION or compact.",
		),
	...filterSchema,
};

function packRenderOptions(args: {
	compact?: boolean;
	compact_detail_count?: number;
	compression_mode?: "off" | "compact" | "ids";
}): PackRenderOptions | undefined {
	if (!args.compact && args.compact_detail_count == null && args.compression_mode == null) {
		return undefined;
	}
	return {
		compact: args.compact ?? (args.compact_detail_count != null ? true : undefined),
		compactDetailCount: args.compact_detail_count,
		compressionMode: args.compression_mode,
	};
}

async function buildHeldPack(
	store: MemoryStore,
	args: { context: string; limit?: number } & Parameters<typeof packRenderOptions>[0],
	filters: MemoryFilters | undefined,
	signal: AbortSignal | undefined,
) {
	let sources: readonly string[] = [];
	const result = await store.buildMemoryPackAsync(
		args.context,
		args.limit ?? undefined,
		null,
		filters,
		packRenderOptions(args),
		undefined,
		{
			signal,
			onSources: (tokens) => {
				sources = tokens;
			},
		},
	);
	signal?.throwIfAborted();
	// Renderer spans and fingerprints belong to automatic recall, not model context.
	const { rendered_items: _renderedItems, ...pack } = result;
	const value = { ...pack, items: readForAnswer(store, () => pack.items) };
	return {
		output: { value, memoryIds: result.item_ids, filters },
		isReadable: () => store.stillReadable(sources).size === new Set(sources).size,
	};
}

function searchItems(
	store: MemoryStore,
	{ query, limit }: { query: string; limit?: number },
	filters: MemoryFilters | undefined,
) {
	return readForAnswer(store, () => store.search(query, limit, filters)).map((m) => ({
		id: m.id,
		title: m.title,
		kind: m.kind,
		body: m.body_text,
		confidence: m.confidence,
		score: m.score,
		session_id: m.session_id,
		metadata: m.metadata,
		author_check: m.author_check,
	}));
}

export function registerSearchTools(server: McpServer, context: ToolRegistrationContext): void {
	const { defaultProjectFilter, store } = context;

	server.registerTool(
		"memory_search",
		{
			description:
				"Keyword-search memories when you know exact terms or identifiers. Returns full body text for each match; use memory_search_index when you only need compact candidates.",
			inputSchema: z.object(searchInputSchema),
			outputSchema: toolOutputSchemas.memory_search,
			annotations: toolAnnotations.memory_search,
		},
		async (args, extra) => {
			return withMcpRetrieval(
				context,
				{
					surface: "mcp_search",
					toolName: "memory_search",
					toolArguments: args,
					query: args.query,
					limit: args.limit,
					resolveFilters: () => buildFilters(args, defaultProjectFilter()),
					requestId: extra?.mcpReq.id,
					sourceSessionId: extra?.sessionId,
					invocationIdentity: extra?.mcpReq.signal,
				},
				(filters) => {
					const items = searchItems(store, args, filters);
					return { value: { items }, memoryIds: items.map((item) => item.id), filters };
				},
			);
		},
	);

	server.registerTool(
		"memory_search_index",
		{
			description: SEARCH_INDEX_DESCRIPTION,
			inputSchema: z.object(searchIndexInputSchema),
			outputSchema: toolOutputSchemas.memory_search_index,
			annotations: toolAnnotations.memory_search_index,
		},
		async (args, extra) => {
			return withMcpRetrieval(
				context,
				{
					surface: "mcp_search_index",
					toolName: "memory_search_index",
					toolArguments: args,
					query: args.query,
					limit: args.limit,
					resolveFilters: () => buildFilters(args, defaultProjectFilter()),
					requestId: extra?.mcpReq.id,
					sourceSessionId: extra?.sessionId,
					invocationIdentity: extra?.mcpReq.signal,
				},
				(filters) => {
					const value = projectSearchIndex(
						store.search(args.query, args.limit, filters),
						args.limit,
					);
					return {
						value,
						memoryIds: value.items.map((item) => item.id),
						filters,
					};
				},
			);
		},
	);

	server.registerTool(
		"memory_explain",
		{
			description: "Explain search results with detailed scoring breakdown.",
			inputSchema: z.object(explainInputSchema),
			outputSchema: toolOutputSchemas.memory_explain,
			annotations: toolAnnotations.memory_explain,
		},
		async (args, extra) => {
			return withMcpRetrieval(
				context,
				{
					surface: "mcp_explain",
					toolName: "memory_explain",
					toolArguments: args,
					query: args.query,
					limit: args.limit,
					resolveFilters: () => buildFilters(args, defaultProjectFilter()),
					requestId: extra?.mcpReq.id,
					sourceSessionId: extra?.sessionId,
					invocationIdentity: extra?.mcpReq.signal,
				},
				(filters) => {
					const result = store.explain(args.query ?? null, args.ids ?? null, args.limit, filters, {
						includePackContext: args.include_pack_context,
					});
					const fatalInputError = result.errors.some(
						(error) => error.code === "INVALID_ARGUMENT" && error.field === "query",
					);
					return {
						value: result,
						memoryIds: result.items.map((item) => item.id),
						filters,
						retrievalStatus: fatalInputError ? ("failed" as const) : undefined,
					};
				},
			);
		},
	);

	server.registerTool(
		"memory_recent",
		{
			description: "Return recent memories, newest first.",
			inputSchema: z.object(recentInputSchema),
			outputSchema: toolOutputSchemas.memory_recent,
			annotations: toolAnnotations.memory_recent,
		},
		async (args, extra) => {
			return withMcpRetrieval(
				context,
				{
					surface: "mcp_recent",
					toolName: "memory_recent",
					toolArguments: args,
					limit: args.limit,
					resolveFilters: () => buildFilters(args, defaultProjectFilter()),
					requestId: extra?.mcpReq.id,
					sourceSessionId: extra?.sessionId,
					invocationIdentity: extra?.mcpReq.signal,
				},
				(filters) => {
					const items = readForAnswer(store, () => store.recent(args.limit, filters));
					return { value: { items }, memoryIds: items.map((item) => item.id), filters };
				},
			);
		},
	);

	server.registerTool(
		"memory_pack",
		{
			description:
				"Build a formatted context block for a concept or task using keyword and semantic search when embeddings are available, with automatic keyword-only fallback. Use for conceptually relevant context; use memory_search or memory_search_index for exact identifiers.",
			inputSchema: z.object(packInputSchema),
			outputSchema: toolOutputSchemas.memory_pack,
			annotations: toolAnnotations.memory_pack,
		},
		async (args, extra) => {
			return withMcpRetrieval(
				context,
				{
					surface: "mcp_pack",
					toolName: "memory_pack",
					toolArguments: args,
					query: args.context,
					limit: args.limit ?? null,
					resolveFilters: () => buildFilters(args, defaultProjectFilter()),
					requestId: extra?.mcpReq.id,
					sourceSessionId: extra?.sessionId,
					invocationIdentity: extra?.mcpReq.signal,
				},
				{ held: (filters) => buildHeldPack(store, args, filters, extra?.mcpReq.signal) },
			);
		},
	);
}
