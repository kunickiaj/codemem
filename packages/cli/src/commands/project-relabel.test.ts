import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, MemoryStore } from "@codemem/core";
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
	process.exitCode = undefined;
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

it("lists memories written by the device that CODEMEM_DEVICE_ID names", async () => {
	const store = new MemoryStore(dbPath);
	try {
		store.db.prepare("UPDATE memory_items SET origin_device_id = 'laptop'").run();
	} finally {
		store.close();
	}

	expect((await run()).changes).toEqual([]);
	vi.stubEnv("CODEMEM_DEVICE_ID", "laptop");
	expect((await run()).changes).toHaveLength(1);
});

// Opening one of these for writing adds the missing part, which a preview must not do.
it.each([
	["memory_items.project", "ALTER TABLE memory_items DROP COLUMN project", 1],
	["memory_items.deleted_at", "ALTER TABLE memory_items DROP COLUMN deleted_at", 1],
	["replication_scopes", "DROP TABLE replication_scopes", 1],
	["sync_device", "DROP TABLE sync_device", 1],
	// Without a recorded Space, nothing shows that a memory stays on this device.
	["memory_items.scope_id", "ALTER TABLE memory_items DROP COLUMN scope_id", 0],
])("previews an older store without %s as it would after repairing it", async (_, drop, count) => {
	const db = connect(dbPath);
	const bytes = () => {
		const reader = connect(dbPath);
		try {
			return reader.serialize();
		} finally {
			reader.close();
		}
	};
	try {
		const dependents = db
			.prepare(
				"SELECT type, name FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql <> ''",
			)
			.all() as Array<{ type: string; name: string }>;
		for (const { type, name } of dependents) db.exec(`DROP ${type} "${name}"`);
		db.pragma("foreign_keys = OFF");
		// An older store is from before the step that added the triggers, so nothing expects them.
		db.exec(`DELETE FROM schema_compat_state; DELETE FROM schema_migrations WHERE id >= 44;
			DROP TABLE memory_author_keys; DROP TABLE own_device_grants;
			DROP TABLE received_memory_evidence; DROP TABLE refused_memory_text;
			DROP TABLE authorship_recovery; ${drop}`);
	} finally {
		db.close();
	}
	const before = bytes();
	const changes = [{ from: "codemem-feature-x", to: "codemem", memoryCount: 1 }].slice(0, count);

	const preview = await run();
	const applied = await run("--apply");

	expect(preview).toMatchObject({ applied: false, changes });
	expect(applied.error).toBe(count ? "project_change_unavailable" : undefined);
	expect(bytes().equals(before)).toBe(true);
	// The same store after a writable open, which repairs it.
	new MemoryStore(dbPath).close();
	expect((await run()).changes).toEqual(changes);
});

it("refuses to rename with --apply, under either config", async () => {
	const standalone = join(dir, "standalone.json");
	writeFileSync(standalone, "{}");
	const store = new MemoryStore(dbPath);
	try {
		// Private memories are listed with or without a coordinator.
		store.db.prepare("UPDATE memory_items SET visibility = 'private'").run();
	} finally {
		store.close();
	}

	for (const config of [[], ["--config", standalone]]) {
		process.exitCode = undefined;
		expect((await run("--apply", ...config)).error).toBe("project_change_unavailable");
		expect(process.exitCode).toBe(1);
	}

	expect(storedProjects()).toEqual(["codemem-feature-x"]);
	process.exitCode = undefined;
	expect((await run()).changes).toHaveLength(1);
	expect(process.exitCode).toBeUndefined();
});
