import { describeForgetRefusal, FORGET_FAILED_MESSAGE } from "@codemem/core";
import { MEMORY_TOOL_CONTRACTS } from "@codemem/memory-tools";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { errorContent, jsonContent } from "../content.js";
import { withMcpRetrieval } from "../mcp-retrieval-ledger.js";
import {
	forgetMemoryForMcp,
	getManyForMcp,
	getMemoryForMcp,
	readForAnswer,
	rememberMemoryForMcp,
} from "../memory-access.js";
import { buildFilters } from "../project-scope.js";
import { filterSchema, memoryKindSchema } from "../schemas.js";
import type { ToolRegistrationContext } from "../tool-context.js";
import { toolAnnotations, toolOutputSchemas } from "../tool-contracts.js";

const getInputSchema = {
	memory_id: z.number().int().describe("Memory ID"),
	...filterSchema,
};

const getObservationsInputSchema = {
	ids: z.array(z.number().int()).max(200).describe("Memory IDs to fetch"),
	compact: z.boolean().optional().describe("Return only id, kind, title, body_text, and project"),
	...filterSchema,
};

const rememberInputSchema = {
	kind: memoryKindSchema.describe("Memory kind"),
	title: z.string().describe("Short title"),
	body: z.string().describe("Body text (high-signal content)"),
	confidence: z.number().min(0).max(1).default(0.5).describe("Confidence 0-1"),
	project: z.string().optional().describe("Project identifier"),
	visibility: z
		.enum(["private", "shared"])
		.optional()
		.describe("private keeps the memory on this device. Leave it out for the default, shared."),
};

const forgetInputSchema = {
	memory_id: z.number().int().describe("Memory ID to forget"),
	...filterSchema,
};

function registerGetTool(server: McpServer, context: ToolRegistrationContext): void {
	server.registerTool(
		"memory_get",
		{
			description:
				"Fetch one memory by exact ID. Does not inherit the default project; optional filters constrain the lookup, and a mismatch returns not_found.",
			inputSchema: z.object(getInputSchema),
			outputSchema: toolOutputSchemas.memory_get,
			annotations: toolAnnotations.memory_get,
		},
		async (args, extra) => {
			// Direct-ID ops do not inherit the server default project. Callers already
			// have an exact ID; cwd/env should not silently scope the lookup.
			return withMcpRetrieval(
				context,
				{
					surface: "mcp_get",
					toolName: "memory_get",
					toolArguments: args,
					limit: 1,
					resolveFilters: () => buildFilters(args, null),
					requestId: extra?.mcpReq.id,
					sourceSessionId: extra?.sessionId,
					invocationIdentity: extra?.mcpReq.signal,
				},
				(filters) => {
					const [item] = readForAnswer(context.store, () => {
						const found = getMemoryForMcp(context.store, args.memory_id, filters);
						return found ? [found] : [];
					});
					return item
						? { value: item, memoryIds: [item.id], filters }
						: { value: null, memoryIds: [], error: "not_found", filters };
				},
			);
		},
	);
}

function registerGetObservationsTool(server: McpServer, context: ToolRegistrationContext): void {
	server.registerTool(
		"memory_get_observations",
		{
			description: MEMORY_TOOL_CONTRACTS.memory_get_observations.description,
			inputSchema: z.object(getObservationsInputSchema),
			outputSchema: toolOutputSchemas.memory_get_observations,
			annotations: toolAnnotations.memory_get_observations,
		},
		async (args, extra) => {
			return withMcpRetrieval(
				context,
				{
					surface: "mcp_get_observations",
					toolName: "memory_get_observations",
					toolArguments: args,
					limit: args.ids.length,
					resolveFilters: () => buildFilters(args, null),
					requestId: extra?.mcpReq.id,
					sourceSessionId: extra?.sessionId,
					invocationIdentity: extra?.mcpReq.signal,
				},
				(filters) => {
					const items = readForAnswer(context.store, () =>
						getManyForMcp(context.store, args.ids, filters),
					);
					const value = {
						items: args.compact
							? items.map(({ id, kind, title, body_text, project }) => ({
									id,
									kind,
									title,
									body_text,
									project,
								}))
							: items,
					};
					return { value, memoryIds: items.map((item) => item.id), filters };
				},
			);
		},
	);
}

function registerRememberTool(server: McpServer, context: ToolRegistrationContext): void {
	server.registerTool(
		"memory_remember",
		{
			description: "Create a new memory. Use for milestones, decisions, and notable facts.",
			inputSchema: z.object(rememberInputSchema),
			outputSchema: toolOutputSchemas.memory_remember,
			annotations: toolAnnotations.memory_remember,
		},
		async (args) => {
			try {
				// Writes never inherit the server default project. They only honor an
				// explicit `project` input or CODEMEM_PROJECT; otherwise project stays null.
				const result = rememberMemoryForMcp(context.store, args, {
					envProject: context.envProject(),
					cwd: context.cwd(),
				});

				try {
					await context.store.flushPendingVectorWrites();
				} catch {
					// Memory writes should succeed even if embeddings are unavailable.
				}

				return jsonContent({ id: result.memId });
			} catch (err) {
				return errorContent(err instanceof Error ? err.message : String(err));
			}
		},
	);
}

function registerForgetTool(server: McpServer, context: ToolRegistrationContext): void {
	server.registerTool(
		"memory_forget",
		{
			description: MEMORY_TOOL_CONTRACTS.memory_forget.description,
			inputSchema: z.object(forgetInputSchema),
			outputSchema: toolOutputSchemas.memory_forget,
			annotations: toolAnnotations.memory_forget,
		},
		async (args) => {
			try {
				if (!forgetMemoryForMcp(context.store, args.memory_id, buildFilters(args, null))) {
					return errorContent("not_found");
				}
				return jsonContent({ status: "ok" });
			} catch (err) {
				const refusal = describeForgetRefusal(err);
				if (refusal) return errorContent(refusal.message, refusal.code);
				return errorContent(FORGET_FAILED_MESSAGE, "forget_failed");
			}
		},
	);
}

export function registerItemTools(server: McpServer, context: ToolRegistrationContext): void {
	registerGetTool(server, context);
	registerGetObservationsTool(server, context);
	registerRememberTool(server, context);
	registerForgetTool(server, context);
}
