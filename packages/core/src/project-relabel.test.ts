import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyProjectRelabel, planProjectRelabel } from "./project-relabel.js";
import { MemoryStore } from "./store.js";

const remotes = new Map<string, string>([
	["/src/codemem-feature-x", "git@example.test:team/codemem.git"],
	["/src/codemem-feature-y", "git@example.test:team/codemem.git"],
	["/src/chezmoi", "https://example.test/team/dotfiles.git"],
	["/src/local-only", "/srv/repos/local-only.git"],
	["/src/file-remote", "file:///srv/repos/dotfiles.git"],
	["/work/notes/chezmoi", "https://example.test/team/dotfiles.git"],
]);

vi.mock("./project.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./project.js")>()),
	resolveGitRepositoryIdentity: (cwd: string) => {
		const identity = remotes.get(cwd);
		return identity ? { identity, root: cwd, source: "git_remote" } : null;
	},
}));
vi.mock("./vectors.js", () => ({ storeVectors: vi.fn(async () => {}) }));

const committedMoves = vi.hoisted(() => ({
	names: [] as Array<string | null>,
	scopeId: null as string | null,
}));
vi.mock("./opaque-project-assignment.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./opaque-project-assignment.js")>()),
	readCommittedSpaceAttachments: (_db: unknown, scopeId: string | null) =>
		committedMoves.scopeId && scopeId !== committedMoves.scopeId
			? []
			: committedMoves.names.map((projectName) => ({ key: {}, named: true, projectName })),
}));

let dir: string;
let store: MemoryStore;

// A configured coordinator keeps the device-local Space on this device.
const WITH_COORDINATOR = { sync_coordinator_group: "docs-group" };

function useConfig(config: Record<string, unknown>) {
	writeFileSync(join(dir, "config.json"), JSON.stringify(config));
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-relabel-"));
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", undefined);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUP", undefined);
	useConfig(WITH_COORDINATOR);
	store = new MemoryStore(join(dir, "mem.sqlite"));
	committedMoves.names = [];
	committedMoves.scopeId = null;
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

function capture(cwd: string, project: string | null, scopeId = "local-default"): number {
	const sessionId = store.startSession({ cwd, project });
	const memoryId = store.remember(sessionId, "discovery", `In ${project}`, "body");
	store.db
		.prepare("UPDATE memory_items SET project = ?, scope_id = ? WHERE id = ?")
		.run(project, scopeId, memoryId);
	return memoryId;
}

function stored(memoryId: number) {
	return store.db
		.prepare(
			`SELECT m.project AS memory_project, s.project AS session_project
			FROM memory_items m JOIN sessions s ON s.id = m.session_id WHERE m.id = ?`,
		)
		.get(memoryId) as { memory_project: string | null; session_project: string | null };
}

describe("project relabel renames", () => {
	it("renames a worktree-named Project to its remote's name", () => {
		const memoryId = capture("/src/codemem-feature-x", "codemem-feature-x");

		const plan = applyProjectRelabel(store);

		expect(plan.changes).toEqual([{ from: "codemem-feature-x", to: "codemem", memoryCount: 1 }]);
		expect(stored(memoryId)).toEqual({ memory_project: "codemem", session_project: "codemem" });
	});

	it("as a new revision of each renamed memory", () => {
		const memoryId = capture("/src/codemem-feature-x", "codemem-feature-x");
		const revision = () =>
			store.db.prepare("SELECT rev FROM memory_items WHERE id = ?").pluck().get(memoryId) as number;
		const before = revision();

		applyProjectRelabel(store);

		expect(revision()).toBe(before + 1);
	});

	it("names memories with no Project after the remote", () => {
		const memoryId = capture("/src/chezmoi", null);

		applyProjectRelabel(store);

		expect(stored(memoryId).memory_project).toBe("dotfiles");
	});

	it("renames a session that stored a sibling worktree's name", () => {
		capture("/src/codemem-feature-x", "codemem");
		const memoryId = capture("/src/codemem-feature-y", "codemem-feature-x");

		expect(applyProjectRelabel(store).skipped).toEqual([]);
		expect(stored(memoryId).memory_project).toBe("codemem");
	});

	it("renames a worktree-style name that no checkout used", () => {
		const memoryId = capture("/src/codemem-feature-y", "codemem-unrelated-worktree");

		applyProjectRelabel(store);

		expect(stored(memoryId).memory_project).toBe("codemem");
	});

	it("previews without writing", () => {
		capture("/src/chezmoi", "chezmoi");
		const before = store.db.serialize();

		const plan = planProjectRelabel(store);

		expect(plan.changes).toEqual([{ from: "chezmoi", to: "dotfiles", memoryCount: 1 }]);
		expect(store.db.serialize().equals(before)).toBe(true);
	});
});

describe("project relabel keeps", () => {
	it("a name that did not come from the session's folders", () => {
		const memoryId = capture("/src/chezmoi", "OpenAgentsControl");
		const before = stored(memoryId);

		const plan = applyProjectRelabel(store);

		expect(plan.changes).toEqual([]);
		expect(plan.skipped).toEqual([
			{ from: "OpenAgentsControl", to: "dotfiles", memoryCount: 1, reason: "named_on_purpose" },
		]);
		expect(stored(memoryId)).toEqual(before);
	});

	it("a name that matches a parent folder of the checkout", () => {
		const memoryId = capture("/work/notes/chezmoi", "notes");

		expect(applyProjectRelabel(store).changes).toEqual([]);
		expect(stored(memoryId).memory_project).toBe("notes");
	});

	it("sessions with a memory that can leave this device", () => {
		const local = capture("/src/chezmoi", "chezmoi");
		const sessionId = store.db
			.prepare("SELECT session_id FROM memory_items WHERE id = ?")
			.pluck()
			.get(local) as number;
		const shared = store.remember(sessionId, "discovery", "Shared", "body");
		store.db.prepare("UPDATE memory_items SET scope_id = 'space-a' WHERE id = ?").run(shared);

		expect(applyProjectRelabel(store).changes).toEqual([]);
		expect(stored(local)).toEqual({ memory_project: "chezmoi", session_project: "chezmoi" });
	});

	it("shared device-local Space sessions while paired devices can sync without a coordinator", () => {
		useConfig({});
		const shared = capture("/src/chezmoi", "chezmoi");
		const kept = capture("/src/codemem-feature-x", "codemem-feature-x");
		store.db.prepare("UPDATE memory_items SET visibility = 'shared' WHERE id = ?").run(shared);
		store.db.prepare("UPDATE memory_items SET visibility = 'private' WHERE id = ?").run(kept);

		const plan = applyProjectRelabel(store);

		expect(plan.changes).toEqual([{ from: "codemem-feature-x", to: "codemem", memoryCount: 1 }]);
		expect(stored(shared).memory_project).toBe("chezmoi");
	});

	it("names that a committed Space move depends on, after its memories left that Space", () => {
		committedMoves.names = ["chezmoi"];
		committedMoves.scopeId = "old-space";
		store.db
			.prepare(
				"INSERT INTO replication_scopes(scope_id, label, created_at, updated_at) VALUES ('old-space', 'Old', '2026-01-01', '2026-01-01')",
			)
			.run();
		const memoryId = capture("/src/chezmoi", "chezmoi");

		const plan = applyProjectRelabel(store);

		expect(plan.skipped.map((skip) => skip.reason)).toEqual(["space_move"]);
		expect(stored(memoryId).memory_project).toBe("chezmoi");
	});

	it("memories with no Project while a move of the Unassigned Project is committed", () => {
		committedMoves.names = [null];
		const memoryId = capture("/src/chezmoi", null);

		const plan = applyProjectRelabel(store);

		expect(plan.skipped.map((skip) => skip.reason)).toEqual(["space_move"]);
		expect(stored(memoryId).memory_project).toBeNull();
	});

	it("memories another device wrote and repositories without a remote", () => {
		const received = capture("/src/chezmoi", "chezmoi");
		store.db
			.prepare("UPDATE memory_items SET origin_device_id = 'other-device' WHERE id = ?")
			.run(received);
		const noRemote = capture("/src/local-only", "local-only-checkout");
		const fileRemote = capture("/src/file-remote", "file-remote");

		expect(applyProjectRelabel(store).changes).toEqual([]);
		expect(stored(received).memory_project).toBe("chezmoi");
		expect(stored(noRemote).memory_project).toBe("local-only-checkout");
		expect(stored(fileRemote).memory_project).toBe("file-remote");
	});
});
