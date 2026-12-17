import { buildMemoryPackTrace, MemoryStore } from "@codemem/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sanitizeSearchQuery } from "../../../core/src/query-sanitizer.js";
import * as retrieval from "../../../core/src/search.js";
import { buildInjectQuery, workingSetPathsFromState } from "./claude-hook-session-state.js";

const runtimePath = "../../../opencode-plugin/.opencode/lib/runtime.js";
const { __testUtils: runtime } = await import(new URL(runtimePath, import.meta.url).href);
const project = "codemem";
const files = Array.from({ length: 9 }, (_, index) => `src/file${index}.ts`);

const builders = {
	claude(prompt: string, modifiedFiles = files) {
		const state = {
			first_prompt: prompt,
			last_prompt: prompt,
			files_modified: modifiedFiles,
			updated_at: "",
		};
		return {
			query: buildInjectQuery({ prompt, project, state }),
			paths: workingSetPathsFromState(state),
		};
	},
	opencode(prompt: string, modifiedFiles = files) {
		const query: string = runtime.buildInjectQuery({
			firstPrompt: prompt,
			lastPromptText: prompt,
			projectName: project,
			filesModified: new Set(modifiedFiles),
		});
		const args: string[] = runtime.buildPackArgs({ query, filesModified: new Set(modifiedFiles) });
		const paths = args.filter((_, index) => args[index - 1] === "--working-set-file");
		return { query, paths };
	},
};

afterEach(() => vi.restoreAllMocks());

describe("OpenCode recall after compaction", () => {
	const checkpoint = `<conversation-checkpoint>\n${"Historical instructions about orchards.\n".repeat(30)}</conversation-checkpoint>`;
	function query(firstPrompt: string, lastPromptText: string) {
		return sanitizeSearchQuery(
			runtime.buildInjectQuery({
				firstPrompt,
				lastPromptText,
				projectName: project,
				filesModified: ["src/report.ts"],
			}),
		).clean_query;
	}
	it("uses each new question without carrying checkpoint text into retrieval", () => {
		for (const request of ["How do I grade proposals?", "Where are reports stored?"]) {
			expect(query(checkpoint, request)).toBe(`${request} codemem report.ts`);
			const combined = `${checkpoint}\n${request}`;
			expect(query(combined, combined)).toBe(`${request} codemem report.ts`);
		}
	});
	it("falls back to project and file hints for a checkpoint and a short acknowledgment", () => {
		expect(query(checkpoint, "Yes")).toBe("codemem report.ts");
		expect(query(checkpoint, checkpoint)).toBe("codemem report.ts");
		expect(query("<conversation-checkpoint>\nIncomplete history", "Show grading results")).toBe(
			"Show grading results codemem report.ts",
		);
	});
	it("does not let a long ordinary opener displace the current request", () => {
		expect(query(`How do I grow orchards? ${"seed ".repeat(120)}`, "Show grading results")).toBe(
			"Show grading results codemem report.ts",
		);
	});
	it.each(["How do I grow orchards? <notes>", `How do I grow orchards? ${"seed ".repeat(60)}`])(
		"keeps earlier questions out of sanitizer extraction: %.25s",
		(first) => {
			expect(query(first, "Show grading results")).toBe("Show grading results codemem report.ts");
		},
	);
	it("preserves short ordinary requests and their suffix", () => {
		expect(query("How do I grade proposals?", "Show grading results")).toBe(
			"How do I grade proposals? Show grading results codemem report.ts",
		);
	});
	it("ranks the current subject first and excludes other projects", () => {
		const store = new MemoryStore(":memory:");
		try {
			for (const name of [project, "other"]) {
				const id = Number(
					store.db
						.prepare("INSERT INTO sessions(started_at,cwd,project) VALUES (?, ?, ?)")
						.run(new Date().toISOString(), `/${name}`, name).lastInsertRowid,
				);
				store.remember(
					id,
					"decision",
					"Grading proposals",
					`${name} grading proposals use rubric ${name}`,
					0.9,
				);
				store.remember(
					id,
					"decision",
					"Historical orchards",
					"Historical instructions about orchards.",
					0.9,
				);
			}
			const pack = store.buildMemoryPack(query(checkpoint, "Grading proposals"), 1, null, {
				project,
			});
			// Observations can include recent fallback items independently of search rank.
			expect(pack.pack_text).toMatch(/## Timeline\n[^\n]*rubric codemem/);
			expect(pack.pack_text).not.toContain("rubric other");
		} finally {
			store.close();
		}
	});
});

describe.each(Object.entries(builders))("%s hook task intent", (_, build) => {
	it.each([
		{ prompt: "show pending tasks", mode: "task" },
		{ prompt: "list tasks", mode: "task" },
		{ prompt: "PLEASE show us our open follow ups about Orchid?!", mode: "task" },
		{ prompt: "pending tasks!!!", mode: "task" },
		{ prompt: "show follow\tups", mode: "default" },
		{ prompt: "show the pending tasks table schema", mode: "default" },
		{ prompt: "show how the scheduler queues tasks", mode: "default" },
	])("classifies the prompt without losing retrieval context: $prompt", ({ prompt, mode }) => {
		const { query, paths } = build(prompt);
		expect(query).toBe(`${prompt} codemem file4.ts file5.ts file6.ts file7.ts file8.ts`);
		expect(paths).toEqual(files.slice(-8));
		const store = new MemoryStore(":memory:");
		try {
			const search = vi.spyOn(retrieval, "search");
			const trace = buildMemoryPackTrace(store, query, 10, null, {
				project,
				working_set_paths: paths,
			});
			expect(trace.mode.selected).toBe(mode);
			expect(trace.inputs.query).toBe(query);
			const searched = search.mock.calls[0]?.[1];
			if (mode === "task") expect(searched?.startsWith(`${query} `)).toBe(true);
			else expect(searched).toBe(query);
		} finally {
			store.close();
		}
	});

	it("does not guess a suffix when metadata differs or the builder truncated it", () => {
		const { query, paths } = build("show pending tasks");
		const truncated = build(`show pending tasks ${"x".repeat(490)}`).query;
		const store = new MemoryStore(":memory:");
		try {
			for (const { context, filters } of [
				{ context: query, filters: { project: "different", working_set_paths: paths } },
				{ context: query, filters: undefined },
				{ context: truncated, filters: { project, working_set_paths: paths } },
			]) {
				const trace = buildMemoryPackTrace(store, context, 10, null, filters);
				expect(trace.mode.selected).toBe("default");
				expect(trace.inputs.query).toBe(context);
			}
		} finally {
			store.close();
		}
	});

	it("handles adversarial prompts through the real capped builder", () => {
		const store = new MemoryStore(":memory:");
		try {
			for (const prompt of [
				`show ${"open ".repeat(20_000)}tasks trailing`,
				`show${" ".repeat(100_000)}!`,
				`tasks${"!".repeat(100_000)}x`,
			]) {
				const { query, paths } = build(prompt);
				expect(query.length).toBeLessThanOrEqual(500);
				const trace = buildMemoryPackTrace(store, query, 10, null, {
					project,
					working_set_paths: paths,
				});
				expect(trace.inputs.query).toBe(query);
				// The punctuation run is truncated to a valid bare collection.
				expect(trace.mode.selected).toBe(prompt.startsWith("tasks") ? "task" : "default");
			}
		} finally {
			store.close();
		}
	});

	it("handles a long trailing-slash path using the builder's actual query and metadata", () => {
		const { query, paths } = build("list tasks", [`src/file.ts${"/".repeat(100_000)}`]);
		const store = new MemoryStore(":memory:");
		try {
			const trace = buildMemoryPackTrace(store, query, 10, null, {
				project,
				working_set_paths: paths,
			});
			expect(trace.mode.selected).toBe("task");
			expect(trace.inputs.query).toBe(query);
		} finally {
			store.close();
		}
	});
});
