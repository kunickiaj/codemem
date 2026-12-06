import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRecipientPolicyReview, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectInventoryRowsForWorkspace, syncRoutes } from "./sync.js";

// A remembered memory queues an embedding, and closing the store waits for it. Loading the
// local model takes seconds, which these tests don't need.
beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
});

afterEach(() => {
	vi.unstubAllEnvs();
});

it("starts the Projects worker from source without reading inventory on the Viewer connection", async () => {
	const directory = mkdtempSync(join(tmpdir(), "codemem-project-inventory-"));
	const store = new MemoryStore(join(directory, "db.sqlite"));
	try {
		store.db
			.prepare("INSERT INTO sessions(started_at, cwd, project, git_remote) VALUES (?, ?, ?, ?)")
			.run("2026-11-01", "route/api", "api", "https://example.test/acme/api.git");
		const prepare = vi.spyOn(store.db, "prepare");
		const app = syncRoutes(() => store);
		const response = await app.request("/api/sync/projects?q=api");

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ total: 1, projects: [{ project: "api" }] });
		expect(prepare.mock.calls.map(([sql]) => sql).join("\n")).not.toMatch(/inventory_source/);
	} finally {
		await store.closeAsync();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("returns the exact Sharing Review from its worker after repairing the local actor", async () => {
	const directory = mkdtempSync(join(tmpdir(), "codemem-sharing-review-"));
	const store = new MemoryStore(join(directory, "db.sqlite"));
	try {
		const project = "https://example.test/acme/review.git";
		const { lastInsertRowid } = store.db
			.prepare("INSERT INTO sessions(started_at, cwd, project, git_remote) VALUES (?, ?, ?, ?)")
			.run("2026-11-01", "/fixture/acme/review", "review", project);
		store.remember(Number(lastInsertRowid), "discovery", "Fixture review memory", "body");
		const app = syncRoutes(() => store);
		const prepare = vi.spyOn(store.db, "prepare");

		const response = await app.request("/api/sync/recipient-policy/v1/review");
		expect(response.status).toBe(200);
		expect(prepare.mock.calls.map(([sql]) => sql).join("\n")).not.toMatch(
			/WITH session_counts|recipient_policy_review_resolutions|SELECT (?:DISTINCT )?cwd\b/,
		);
		expect(
			store.db.prepare("SELECT actor_id FROM actors WHERE is_local = 1").pluck().all(),
		).toEqual([store.actorId]);
		const expected = listRecipientPolicyReview(store.db, {
			localActorId: store.actorId,
			localDeviceId: store.deviceId,
		});
		expect(expected.reviewItems[0]?.options[0]?.preview.projects[0]?.canonicalIdentity).toBe(
			project,
		);
		expect(await response.json()).toEqual(expected);
	} finally {
		await store.closeAsync();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("returns the same Space settings without the redundant Projects candidates", async () => {
	const store = new MemoryStore(":memory:");
	try {
		store.getOrCreateSessionForOpencodeSession({
			cwd: "/workspace/acme/api",
			opencodeSessionId: "settings-project",
			project: "api",
		});
		const app = syncRoutes(() => store);
		const full = await app.request("/api/sync/sharing-domains/settings");
		const scopesOnly = await app.request(
			"/api/sync/sharing-domains/settings?include_projects=false",
		);
		expect(full.status).toBe(200);
		expect(scopesOnly.status).toBe(200);
		const payload = await full.json();
		expect(payload.projects).toHaveLength(1);
		expect(await scopesOnly.json()).toEqual({ ...payload, projects: [] });
	} finally {
		store.close();
	}
});

describe("project inventory memory lookup", () => {
	const stores: MemoryStore[] = [];

	afterEach(() => {
		for (const store of stores) store.close();
		stores.length = 0;
	});

	it("includes pre-upgrade memories inferred from repository evidence", () => {
		const store = new MemoryStore(":memory:");
		stores.push(store);
		const cwd = "/workspace/acme/api";
		const repositoryIdentity = "https://git.example.invalid/acme/api.git";
		const legacySessionId = store.getOrCreateSessionForOpencodeSession({
			cwd,
			opencodeSessionId: "legacy-session",
			project: "api",
		});
		const memoryId = store.remember(
			legacySessionId,
			"discovery",
			"legacy repository memory",
			"body",
		);
		const evidenceSessionId = store.getOrCreateSessionForOpencodeSession({
			cwd,
			opencodeSessionId: "evidence-session",
			project: "api",
		});
		store.db
			.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
			.run(JSON.stringify({ codemem_repository_identity: repositoryIdentity }), evidenceSessionId);

		expect(
			projectInventoryRowsForWorkspace(store, repositoryIdentity).map((row) => row.id),
		).toEqual([memoryId]);
	});
});

describe("project inventory route repository reads", () => {
	const stores: MemoryStore[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		for (const store of stores) store.close();
		stores.length = 0;
	});

	function createInventoryRequest() {
		const store = new MemoryStore(":memory:");
		stores.push(store);
		store.db
			.prepare("INSERT INTO sessions(started_at, cwd, project, git_remote) VALUES (?, ?, ?, ?)")
			.run("2026-11-01", "route/api", "api", "https://example.test/acme/api.git");
		const evidenceReads = vi.fn();
		const cwdReads = vi.fn();
		const prepare = store.db.prepare.bind(store.db);
		vi.spyOn(store.db, "prepare").mockImplementation((sql) => {
			const statement = prepare(sql);
			const normalized = sql.replace(/\s+/g, " ").trim();
			let recordRead: (() => void) | undefined;
			if (/^SELECT DISTINCT cwd, git_remote, metadata_json FROM sessions\b/i.test(normalized))
				recordRead = evidenceReads;
			if (/^SELECT DISTINCT cwd FROM sessions\b/i.test(normalized)) recordRead = cwdReads;
			if (recordRead) {
				const all = statement.all.bind(statement);
				vi.spyOn(statement, "all").mockImplementation((...args) => {
					recordRead();
					return all(...args);
				});
			}
			return statement;
		});
		return { store, app: syncRoutes(() => store), evidenceReads, cwdReads };
	}

	it("shares one evidence read with sharing decoration and refreshes the next request", async () => {
		// Arrange.
		const { store, app, evidenceReads, cwdReads } = createInventoryRequest();

		// Act.
		const first = await app.request("/api/sync/projects?limit=1");
		const initial = await first.json();
		const initialReads = [evidenceReads.mock.calls.length, cwdReads.mock.calls.length];
		store.db
			.prepare("UPDATE sessions SET git_remote = ?, project = ?")
			.run("https://example.test/acme/updated.git", "updated");
		const next = await app.request("/api/sync/projects?q=updated&status=local_only&limit=1");
		const refreshed = await next.json();

		// Assert: each HTTP request reads SQL evidence once, including decoration.
		expect(first.status).toBe(200);
		expect(next.status).toBe(200);
		expect(initialReads).toEqual([1, 1]);
		expect(evidenceReads).toHaveBeenCalledTimes(2);
		expect(cwdReads).toHaveBeenCalledTimes(2);
		expect(initial).toMatchObject({
			total: 1,
			has_more: false,
			projects: [{ workspace_identity: "https://example.test/acme/api.git" }],
		});
		expect(refreshed).toMatchObject({
			total: 1,
			has_more: false,
			projects: [{ workspace_identity: "https://example.test/acme/updated.git" }],
		});
	});

	it("keeps unmatched filters empty while reading evidence only once", async () => {
		// Arrange.
		const { app, evidenceReads, cwdReads } = createInventoryRequest();

		// Act.
		const response = await app.request("/api/sync/projects?q=missing&status=received&offset=250");
		const result = await response.json();

		// Assert.
		expect(response.status).toBe(200);
		expect(result).toMatchObject({ total: 0, projects: [], has_more: false, offset: 250 });
		expect(evidenceReads).toHaveBeenCalledTimes(1);
		expect(cwdReads).toHaveBeenCalledTimes(1);
	});

	it("can skip migration inventory without changing the Projects list", async () => {
		const { app, store } = createInventoryRequest();
		const prepare = vi.mocked(store.db.prepare);
		const moveSourceReads = () =>
			prepare.mock.calls.filter(([sql]) =>
				sql.includes("kind NOT IN ('managed_project', 'personal')"),
			);

		const plain = await app.request("/api/sync/projects?include_migration_details=false");
		expect(plain.status).toBe(200);
		expect(moveSourceReads()).toHaveLength(0);

		const full = await app.request("/api/sync/projects");
		expect(full.status).toBe(200);
		expect(moveSourceReads()).toHaveLength(1);
		expect(await plain.json()).toEqual(await full.json());
	});

	it("reads migration notices without building a paginated inventory", async () => {
		const { app, store, evidenceReads, cwdReads } = createInventoryRequest();
		const prepare = vi.mocked(store.db.prepare);
		const path = "/api/sync/projects/migration-details";
		const issue = {
			projectIdentity: "https://example.test/acme/api.git",
			projectName: "api",
			reason: "removed_from_assumed_team",
			devices: [],
		};
		store.db.exec(`CREATE TABLE project_move_receiver_notices (
			boundary_scope_id TEXT PRIMARY KEY, notice_json TEXT NOT NULL
		)`);
		store.db
			.prepare("INSERT INTO project_move_receiver_notices VALUES (?, ?)")
			.run("fixture-boundary", JSON.stringify(issue));
		prepare.mockClear();

		const response = await app.request(`${path}?q=no-match&offset=250`);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ migration_issues: [issue] });
		const sql = prepare.mock.calls.map(([statement]) => statement).join("\n");
		expect(sql).not.toContain("AS inventory_source");
		expect(sql).toContain("SELECT notice_json FROM project_move_receiver_notices");
		expect(evidenceReads).toHaveBeenCalledOnce();
		expect(cwdReads).toHaveBeenCalledOnce();

		const combined = await app.request("/api/sync/projects?q=no-match&offset=250");
		expect(await combined.json()).toMatchObject({ projects: [], migration_issues: [issue] });
	});
});

describe("project inventory route empty Projects", () => {
	const stores: MemoryStore[] = [];
	afterEach(() => {
		for (const store of stores) store.close();
		stores.length = 0;
	});

	function createInventoryApp() {
		const store = new MemoryStore(":memory:");
		stores.push(store);
		const insertSession = store.db.prepare(
			"INSERT INTO sessions(started_at, cwd, project, git_remote) VALUES (?, ?, ?, NULL)",
		);
		const busySessionId = Number(
			insertSession.run("2026-11-02", "/workspace/busy", "busy").lastInsertRowid,
		);
		insertSession.run("2026-11-01", "/workspace/idle", "idle");
		store.remember(busySessionId, "discovery", "busy memory", "body");
		return syncRoutes(() => store);
	}

	async function inventoryNames(app: ReturnType<typeof syncRoutes>, query: string) {
		const response = await app.request(`/api/sync/projects${query}`);
		expect(response.status).toBe(200);
		const result = (await response.json()) as {
			hidden_empty_count: number;
			projects: Array<{ display_project: string }>;
			total: number;
		};
		return {
			hidden_empty_count: result.hidden_empty_count,
			names: result.projects.map((project) => project.display_project).sort(),
			total: result.total,
		};
	}

	it.each(["", "?include_empty=true", "?include_empty=yes"])(
		"lists empty Projects when the request is %j",
		async (query) => {
			const app = createInventoryApp();

			await expect(inventoryNames(app, query)).resolves.toEqual({
				hidden_empty_count: 0,
				names: ["busy", "idle"],
				total: 2,
			});
		},
	);

	it.each(["?include_empty=false", "?include_empty=0", "?include_empty=FALSE"])(
		"leaves out empty Projects and reports how many for %j",
		async (query) => {
			const app = createInventoryApp();

			await expect(inventoryNames(app, query)).resolves.toEqual({
				hidden_empty_count: 1,
				names: ["busy"],
				total: 1,
			});
		},
	);

	it("lists empty Projects under the empty status even when pruning", async () => {
		const app = createInventoryApp();

		await expect(inventoryNames(app, "?include_empty=false&status=empty")).resolves.toEqual({
			hidden_empty_count: 0,
			names: ["idle"],
			total: 1,
		});
	});
});
