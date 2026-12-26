/* The candidates tool leaves out memories that changed before the report is given out. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const observeMock = vi.hoisted(() => vi.fn());

vi.mock("@codemem/core", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@codemem/core")>();
	return {
		...actual,
		ObserverClient: class {
			observe = observeMock;
		},
	};
});

import { connect, initTestSchema, MemoryStore } from "@codemem/core";
import { createCodememMcpServer } from "./index.js";

type RegisteredTool = {
	handler: (args: Record<string, unknown>) => Promise<{
		content: Array<{ type: string; text: string }>;
	}>;
};

function getTool(server: ReturnType<typeof createCodememMcpServer>, name: string): RegisteredTool {
	const registry = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
		._registeredTools;
	const tool = registry[name];
	if (!tool) throw new Error(`MCP tool not registered: ${name}`);
	return tool;
}

function parseToolJson(result: { content: Array<{ type: string; text: string }> }): unknown {
	const text = result.content[0]?.text;
	if (typeof text !== "string") throw new Error("tool result missing text content");
	return JSON.parse(text);
}

let dir: string;
let store: MemoryStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-mcp-distill-access-"));
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	const db = connect(join(dir, "mem.sqlite"));
	initTestSchema(db);
	db.close();
	store = new MemoryStore(join(dir, "mem.sqlite"));
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

function remember(project: string, title: string): void {
	const sessionId = store.startSession({ cwd: join(dir, project), project });
	store.remember(sessionId, "discovery", title, `${title} body`, 0.9);
}

it("leaves out a candidate whose memories changed while the model was asked", async () => {
	for (const lesson of ["watering roses recurring lesson", "invoice rounding pitfall"]) {
		remember("atlas", lesson);
		remember("atlas", `${lesson} again`);
	}
	// The other candidate was asked about before, and changes only now.
	observeMock.mockRejectedValueOnce(new Error("no answer"));
	observeMock.mockImplementationOnce(async (_system: string, user: string) => {
		await new Promise((resolve) => setTimeout(resolve, 20));
		store.db
			.prepare("UPDATE memory_items SET title = 'Edited' WHERE instr(?, title) = 0")
			.run(user);
		throw new Error("no answer");
	});
	const distill = getTool(
		createCodememMcpServer(store, { defaultProject: "atlas" }),
		"memory_distill_candidates",
	);
	const result = await distill.handler({
		all_projects: false,
		include_documented: false,
		judge: true,
		limit: 10,
		max_evidence_items: 5,
		min_recurrence: 2,
	});
	const { candidates, metadata } = parseToolJson(result) as {
		candidates: unknown[];
		metadata: { judged: boolean };
	};
	expect(metadata.judged).toBe(false);
	expect(candidates).toHaveLength(1);
});

it("leaves out a candidate that changed right after the report was made", async () => {
	remember("atlas", "watering roses recurring lesson");
	remember("atlas", "watering roses recurring lesson again");
	const tokens = store.sourceTokens.bind(store);
	vi.spyOn(store, "sourceTokens").mockImplementationOnce((ids) => {
		const held = tokens(ids);
		store.db.exec("UPDATE memory_items SET title = 'Edited'");
		return held;
	});
	const distill = getTool(
		createCodememMcpServer(store, { defaultProject: "atlas" }),
		"memory_distill_candidates",
	);
	const args = {
		all_projects: false,
		include_documented: false,
		judge: false,
		limit: 10,
		max_evidence_items: 5,
		min_recurrence: 2,
	};
	expect(parseToolJson(await distill.handler(args))).toMatchObject({
		candidates: [],
		metadata: { candidate_count: 0 },
	});
});
