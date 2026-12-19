import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProjectRelabelCommand } from "./project-relabel.js";

let dir: string;
let dbPath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-relabel-cli-"));
	dbPath = join(dir, "mem.sqlite");
	const config = join(dir, "config.json");
	writeFileSync(config, JSON.stringify({ sync_coordinator_group: "docs-group" }));
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", undefined);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUP", undefined);
	const store = new MemoryStore(dbPath);
	try {
		const sessionId = store.startSession({
			cwd: "/src/codemem-feature-x",
			project: "codemem-feature-x",
		});
		store.db
			.prepare(
				"UPDATE sessions SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.codemem_repository_identity', ?) WHERE id = ?",
			)
			.run("git@example.test:team/codemem.git", sessionId);
		store.remember(sessionId, "discovery", "Worktree note", "body");
	} finally {
		store.close();
	}
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<Record<string, unknown>> {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	await createProjectRelabelCommand().parseAsync(["--db-path", dbPath, "--json", ...args], {
		from: "user",
	});
	return JSON.parse(String(log.mock.calls.at(-1)?.[0]));
}

function storedProjects(): unknown[] {
	const store = new MemoryStore(dbPath);
	try {
		return store.db.prepare("SELECT project FROM memory_items").pluck().all();
	} finally {
		store.close();
	}
}

it("previews renames without writing by default", async () => {
	const output = await run();

	expect(output).toMatchObject({
		applied: false,
		changes: [{ from: "codemem-feature-x", to: "codemem", memoryCount: 1 }],
	});
	expect(storedProjects()).not.toContain("codemem");
});

it("decides eligibility from the config named by --config", async () => {
	const store = new MemoryStore(dbPath);
	try {
		store.db.prepare("UPDATE memory_items SET visibility = 'shared'").run();
	} finally {
		store.close();
	}
	const standalone = join(dir, "standalone.json");
	writeFileSync(standalone, "{}");

	expect((await run()).changes).toHaveLength(1);
	expect((await run("--config", standalone)).changes).toEqual([]);
});

it("renames stored Projects with --apply", async () => {
	const output = await run("--apply");

	expect(output.applied).toBe(true);
	expect(storedProjects()).toEqual(["codemem"]);
	expect((await run()).changes).toEqual([]);
});
