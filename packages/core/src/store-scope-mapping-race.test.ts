import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { connect } from "./db.js";
import { MemoryStore } from "./store.js";

const REMOTE = "https://git.example.invalid/acme/api.git";
const OLD_SCOPE = "old-scope";
const BOUNDARY = "managed-project:api-boundary";
const STAMP = "2026-11-29T10:00:00.000Z";
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
});

type Change = (db: ReturnType<typeof connect>) => void;

const insertMapping: Change = (db) => {
	db.prepare(
		`INSERT INTO project_scope_mappings(
		 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
		 ) VALUES (?, ?, ?, 1000, 'share_operation', ?, ?)`,
	).run(REMOTE, REMOTE, BOUNDARY, STAMP, STAMP);
};

/** Points the existing mapping at another scope and leaves its timestamp as it was. */
const retargetInPlace: Change = (db) => {
	db.prepare("UPDATE project_scope_mappings SET scope_id = ? WHERE workspace_identity = ?").run(
		BOUNDARY,
		REMOTE,
	);
};

it.each([
	["a mapping is added", false, insertMapping],
	["a mapping is retargeted in place with the same timestamp", true, retargetInPlace],
])(
	"writes a memory to the scope its mapping names at the insert when %s during the write",
	(_label, startsMapped, change) => {
		// Arrange: another connection changes the Project's mapping while this connection writes
		// a memory, at the point where the scope used to be resolved before the write lock.
		const dir = mkdtempSync(join(tmpdir(), "codemem-scope-race-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const dbPath = join(dir, "mem.sqlite");
		const store = new MemoryStore(dbPath);
		cleanups.push(() => store.close());
		const sessionId = store.startSession({ cwd: "/work/api", project: "api", gitRemote: REMOTE });
		if (startsMapped) {
			store.db
				.prepare(
					`INSERT INTO project_scope_mappings(
					 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
					 ) VALUES (?, ?, ?, 1000, 'user', ?, ?)`,
				)
				.run(REMOTE, REMOTE, OLD_SCOPE, STAMP, STAMP);
		}
		const other = connect(dbPath);
		cleanups.push(() => other.close());
		other.pragma("busy_timeout = 0");
		let landed = false;
		const hooks = store as unknown as {
			findExistingDuplicateMemory: (...args: unknown[]) => unknown;
		};
		const lookup = hooks.findExistingDuplicateMemory.bind(store);
		vi.spyOn(hooks, "findExistingDuplicateMemory").mockImplementation((...args) => {
			try {
				change(other);
				landed = true;
			} catch (error) {
				// While this connection holds the write lock, the change waits for the insert.
				if (!/database is locked|SQLITE_BUSY/u.test(String(error))) throw error;
			}
			return lookup(...args);
		});

		// Act
		const memoryId = store.remember(sessionId, "decision", "written during a change", "body", 0.5);

		// Assert
		const written = store.db
			.prepare("SELECT scope_id FROM memory_items WHERE id = ?")
			.pluck()
			.get(memoryId);
		const before = startsMapped ? OLD_SCOPE : "local-default";
		expect(written).toBe(landed ? BOUNDARY : before);
	},
);
