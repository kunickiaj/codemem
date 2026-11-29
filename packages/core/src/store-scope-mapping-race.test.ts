import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { connect } from "./db.js";
import { MemoryStore } from "./store.js";

const REMOTE = "https://git.example.invalid/acme/api.git";
const BOUNDARY = "managed-project:api-boundary";
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
});

it("writes a memory to a Project's boundary when its mapping commits after the scope resolved", () => {
	// Arrange: an agent's connection resolves the memory's scope before the Project's mapping
	// exists, and another connection commits the mapping before the memory is inserted.
	const dir = mkdtempSync(join(tmpdir(), "codemem-scope-race-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const dbPath = join(dir, "mem.sqlite");
	const store = new MemoryStore(dbPath);
	cleanups.push(() => store.close());
	const sessionId = store.startSession({ cwd: "/work/api", project: "api", gitRemote: REMOTE });
	const provisioning = connect(dbPath);
	cleanups.push(() => provisioning.close());
	const hooks = store as unknown as {
		findExistingDuplicateMemory: (...args: unknown[]) => unknown;
	};
	const lookup = hooks.findExistingDuplicateMemory.bind(store);
	vi.spyOn(hooks, "findExistingDuplicateMemory").mockImplementation((...args) => {
		const now = new Date().toISOString();
		provisioning
			.prepare(
				`INSERT INTO project_scope_mappings(
				 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
				 ) VALUES (?, ?, ?, 1000, 'share_operation', ?, ?)`,
			)
			.run(REMOTE, REMOTE, BOUNDARY, now, now);
		return lookup(...args);
	});

	// Act
	const memoryId = store.remember(
		sessionId,
		"decision",
		"written during provisioning",
		"body",
		0.5,
	);

	// Assert
	expect(
		store.db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(memoryId),
	).toBe(BOUNDARY);
});
