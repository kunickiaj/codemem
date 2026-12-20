import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toJson } from "./db.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import {
	analyzeProjectScopeMappingChangeGuardrails,
	listProjectScopeCandidates,
	listProjectScopeInventory,
	listProjectScopeSettingsMappings,
	listSharingDomainSettingsScopes,
	reassignProjectScopeInventoryProject,
	upsertProjectScopeSettingsMapping,
} from "./project-scope-settings.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { initTestSchema } from "./test-utils.js";

function insertSession(
	db: InstanceType<typeof Database>,
	input: {
		active?: boolean;
		cwd?: string | null;
		project?: string | null;
		gitRemote?: string | null;
		gitBranch?: string | null;
		toolVersion?: string;
	} = {},
) {
	const now = "2026-05-06T00:00:00Z";
	const result = db
		.prepare(
			`INSERT INTO sessions(started_at, cwd, project, git_remote, git_branch, user, tool_version)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			now,
			input.cwd === undefined ? "/workspace/work/exampleco/api" : input.cwd,
			input.project === undefined ? "api" : input.project,
			input.gitRemote === undefined
				? "https://git.example.invalid/exampleco/api.git"
				: input.gitRemote,
			input.gitBranch === undefined ? "main" : input.gitBranch,
			"test-user",
			input.toolVersion ?? "test",
		);
	return Number(result.lastInsertRowid);
}

function insertMemory(
	db: InstanceType<typeof Database>,
	sessionId: number,
	input: {
		active?: boolean;
		importKey?: string | null;
		originDeviceId?: string | null;
		project?: string | null;
		scopeId?: string | null;
		workspaceId?: string | null;
	} = {},
) {
	const now = "2026-05-06T00:00:00Z";
	const result = db
		.prepare(
			`INSERT INTO memory_items(
			session_id, kind, title, body_text, created_at, updated_at,
			visibility, workspace_id, origin_device_id, active, metadata_json, project, scope_id, import_key
		 ) VALUES (?, 'discovery', 'Scoped project', 'Body', ?, ?, 'shared', ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			sessionId,
			now,
			now,
			input.workspaceId === undefined ? "shared:acme" : input.workspaceId,
			input.originDeviceId === undefined ? null : input.originDeviceId,
			input.active === false ? 0 : 1,
			toJson({}),
			input.project === undefined ? null : input.project,
			input.scopeId === undefined ? null : input.scopeId,
			input.importKey === undefined ? null : input.importKey,
		);
	return Number(result.lastInsertRowid);
}

function insertScope(
	db: InstanceType<typeof Database>,
	input: {
		scopeId: string;
		label: string;
		kind?: string;
		authorityType?: string;
	},
) {
	db.prepare(
		`INSERT INTO replication_scopes(
			scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
		 ) VALUES (?, ?, ?, ?, 1, 'active', ?, ?)`,
	).run(
		input.scopeId,
		input.label,
		input.kind ?? "team",
		input.authorityType ?? "coordinator",
		"2026-05-06T00:00:00Z",
		"2026-05-06T00:00:00Z",
	);
}

function seedManagedReceivedProjectOrigins(
	db: InstanceType<typeof Database>,
	scopeId: string,
): void {
	const bootstrapSession = insertSession(db, {
		cwd: "__sync_bootstrap__:codemem",
		gitRemote: null,
		project: "codemem",
	});
	insertMemory(db, bootstrapSession, {
		originDeviceId: "owner-laptop",
		project: "codemem",
		scopeId,
		workspaceId: "shared:default",
	});
	const replicationSession = insertSession(db, {
		cwd: null,
		gitRemote: null,
		project: "codemem",
		toolVersion: "sync_replication",
	});
	for (const originDeviceId of ["owner,desktop", "", "owner-laptop", "unknown"]) {
		insertMemory(db, replicationSession, {
			originDeviceId,
			project: "codemem",
			scopeId,
			workspaceId: "shared:default",
		});
	}
}

function listsDistinctManagedReceivedProjectOrigins(): void {
	const db = new Database(":memory:");
	try {
		initTestSchema(db);
		const scopeId = "managed-project:abc123";
		seedManagedReceivedProjectOrigins(db, scopeId);
		db.prepare(
			"UPDATE memory_items SET metadata_json = ?, origin_device_id = NULL WHERE origin_device_id = ?",
		).run(JSON.stringify({ origin_device_id: "owner-laptop" }), "owner-laptop");
		const prepare = vi.spyOn(db, "prepare");
		const received = listProjectScopeInventory(db).projects.filter(
			(project) => project.read_only_reason === "peer_received",
		);
		expect(
			prepare.mock.calls.filter(([sql]) => sql.includes("s.tool_version = 'sync_replication'")),
		).toHaveLength(1);
		expect(received).toHaveLength(1);
		expect(received[0]).toMatchObject({
			display_project: "codemem",
			memory_count: 5,
			origin_devices: [{ device_id: "owner-laptop" }, { device_id: "owner,desktop" }],
			workspace_identity: `peer-received:scope:${scopeId}`,
		});
	} finally {
		db.close();
	}
}

function propagateHistoricalRepositoryMapping(db: InstanceType<typeof Database>): void {
	insertScope(db, { scopeId: "acme-work", label: "Acme Work" });
	const cwd = "/workspace/work/exampleco/historical-api";
	const repositoryIdentity = "https://git.example.invalid/exampleco/historical-api.git";
	const historicalSession = insertSession(db, {
		cwd,
		gitBranch: null,
		gitRemote: null,
		project: "api",
	});
	const historicalMemoryId = insertMemory(db, historicalSession, {
		originDeviceId: "source-device",
		project: "api",
		scopeId: LOCAL_DEFAULT_SCOPE_ID,
	});
	const reusedRemoteSession = insertSession(db, {
		cwd,
		gitBranch: null,
		gitRemote: "https://git.example.invalid/exampleco/older-api.git",
		project: "older-api",
	});
	const reusedRemoteMemoryId = insertMemory(db, reusedRemoteSession, {
		originDeviceId: "source-device",
		project: "older-api",
		scopeId: LOCAL_DEFAULT_SCOPE_ID,
	});
	const discoveredSession = insertSession(db, {
		cwd,
		gitBranch: null,
		gitRemote: null,
		project: "api",
	});
	db.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?").run(
		toJson({ [REPOSITORY_IDENTITY_METADATA_KEY]: repositoryIdentity }),
		discoveredSession,
	);
	upsertProjectScopeSettingsMapping(db, {
		deviceId: "source-device",
		workspace_identity: repositoryIdentity,
		project_pattern: "api",
		scope_id: "acme-work",
	});
	expect(
		db.prepare("SELECT scope_id, rev FROM memory_items WHERE id = ?").get(historicalMemoryId),
	).toMatchObject({ rev: 0, scope_id: LOCAL_DEFAULT_SCOPE_ID });
	expect(
		db.prepare("SELECT scope_id, rev FROM memory_items WHERE id = ?").get(reusedRemoteMemoryId),
	).toMatchObject({ rev: 0, scope_id: LOCAL_DEFAULT_SCOPE_ID });
}

describe("received project origin devices", () => {
	it(
		"keeps distinct origin devices, including IDs containing commas",
		listsDistinctManagedReceivedProjectOrigins,
	);
});

describe("project scope settings", () => {
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});
	afterEach(() => {
		db.close();
	});

	it("lists local sharing-domain defaults and unknown projects as local-only", () => {
		const sessionId = insertSession(db);
		insertMemory(db, sessionId);

		const scopes = listSharingDomainSettingsScopes(db);
		const projects = listProjectScopeCandidates(db);

		expect(scopes.map((scope) => scope.scope_id)).toContain(LOCAL_DEFAULT_SCOPE_ID);
		expect(projects).toEqual([
			expect.objectContaining({
				display_project: "api",
				identity_source: "git_remote",
				resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
				resolution_reason: "local_default",
				guardrail_warnings: [
					expect.objectContaining({
						code: "unknown_project_local_only",
						requires_confirmation: false,
					}),
				],
			}),
		]);
	});

	it("surfaces a legacy malformed identity as unmapped for repair", () => {
		const sessionId = insertSession(db, {
			cwd: "Command failed: git rev-parse --show-toplevel",
			gitRemote: "fatal: not a git repository (or any of the parent directories): .git",
			project: "error: failed to discover project",
		});
		insertMemory(db, sessionId, { workspaceId: null });

		expect(listProjectScopeInventory(db).projects).toEqual([
			expect.objectContaining({
				cwd: null,
				display_project: expect.stringMatching(/^unmapped:/),
				git_remote: null,
				identity_source: "unmapped",
				project: null,
				resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
				statuses: expect.arrayContaining(["local_only", "unmapped"]),
				workspace_identity: expect.stringMatching(/^unmapped:/),
			}),
		]);
	});

	it("keeps distinct malformed legacy sessions as separate repair candidates", () => {
		for (const [index, failure] of [
			"fatal: not a git repository",
			"Command failed: git remote get-url origin",
		].entries()) {
			const sessionId = insertSession(db, {
				cwd: failure,
				gitRemote: failure,
				project: `error: failed project ${index}`,
			});
			insertMemory(db, sessionId, { workspaceId: null });
		}

		const projects = listProjectScopeInventory(db).projects;

		expect(projects).toHaveLength(2);
		expect(new Set(projects.map((project) => project.workspace_identity)).size).toBe(2);
		expect(projects.every((project) => project.identity_source === "unmapped")).toBe(true);
	});

	it("allows repeated sessions for one project within a bounded candidate scan", () => {
		const maxScannedRows = 5;
		for (let index = 0; index < maxScannedRows + 5; index += 1) {
			insertSession(db);
		}

		expect(listProjectScopeCandidates(db, { limit: null, maxScannedRows })).toHaveLength(1);
	});

	it("fails closed when distinct candidates exceed the bounded scan budget", () => {
		const maxScannedRows = 5;
		for (let index = 0; index < maxScannedRows + 1; index += 1) {
			insertSession(db, {
				cwd: `/workspace/project-${index}`,
				gitRemote: null,
				project: `project-${index}`,
			});
		}

		expect(() => listProjectScopeCandidates(db, { limit: null, maxScannedRows })).toThrow(
			"project_scope_candidate_scan_too_large",
		);
	});

	it("does not count filtered-out sessions toward the bounded candidate scan budget", () => {
		insertSession(db, { cwd: null, gitRemote: null, project: null });
		insertSession(db, { cwd: null, gitRemote: null, project: null });
		insertSession(db);

		expect(listProjectScopeCandidates(db, { limit: null, maxScannedRows: 2 })).toHaveLength(1);
	});

	it("pages the candidate scan by a composite (started_at, id) keyset", () => {
		insertSession(db);
		const prepare = vi.spyOn(db, "prepare");
		let pageSqls: string[] = [];
		try {
			listProjectScopeCandidates(db, { limit: null, maxScannedRows: 5 });
			pageSqls = prepare.mock.calls
				.map(([sql]) => String(sql))
				.filter((sql) => sql.includes("FROM sessions s"));
		} finally {
			prepare.mockRestore();
		}

		// Two prepared shapes: an unbounded first page and a keyset-bounded
		// continuation. Neither may rely on a sentinel start value, and the
		// continuation must be two seekable ranges, not an OR predicate that
		// forces a full index scan from the newest entry every page.
		expect(pageSqls).toHaveLength(2);
		const [firstPage, nextPage] = pageSqls;
		expect(firstPage).not.toMatch(/s\.started_at < \?/u);
		expect(firstPage).toMatch(/ORDER BY s\.started_at DESC, s\.id DESC\s+LIMIT \?/u);
		expect(nextPage).not.toMatch(/s\.started_at < \? OR/u);
		expect(nextPage).toMatch(/s\.started_at = \? AND s\.id < \?/u);
		expect(nextPage).toMatch(/UNION ALL/u);
		expect(nextPage).toMatch(/\bs\.started_at < \?\s+AND/u);
	});

	it("continues each page with an index seek rather than a rescan", () => {
		// The composite index only helps if SQLite can SEEK to the cursor. An
		// OR-form keyset predicate degrades to SCAN of the whole index from the
		// top every page, which is quadratic on large histories.
		insertSession(db);
		const prepare = vi.spyOn(db, "prepare");
		let nextPageSql: string | undefined;
		try {
			listProjectScopeCandidates(db, { limit: null, maxScannedRows: 5 });
			nextPageSql = prepare.mock.calls
				.map(([sql]) => String(sql))
				.find((sql) => sql.includes("FROM sessions s") && sql.includes("UNION ALL"));
		} finally {
			prepare.mockRestore();
		}
		if (!nextPageSql) throw new Error("continuation page SQL not prepared");

		const filterParameterCount = 0; // excludePeerReceived not set in this call
		const plan = db
			.prepare(`EXPLAIN QUERY PLAN ${nextPageSql}`)
			.all(
				"2026-05-06T00:00:00Z",
				1,
				...Array(filterParameterCount).fill(""),
				500,
				"2026-05-06T00:00:00Z",
				...Array(filterParameterCount).fill(""),
				500,
				500,
			) as Array<{ detail: string }>;
		const sessionSteps = plan.map((row) => row.detail).filter((d) => /\bs\b/u.test(d));
		expect(sessionSteps.length).toBeGreaterThanOrEqual(2);
		for (const step of sessionSteps) {
			expect(step).toMatch(/^SEARCH s USING INDEX idx_sessions_started_id/u);
		}
	});

	it("includes sessions whose started_at sorts above any BMP sentinel", () => {
		// started_at is free-form NOT NULL text; raw-event ingestion does not
		// enforce ISO-8601. A value beginning with a supplementary-plane character
		// sorts above "\uFFFF" in SQLite's byte collation, so a sentinel-seeded
		// first page would exclude it forever. The first page must be unbounded.
		db.prepare(
			`INSERT INTO sessions(started_at, cwd, project, git_remote, git_branch, user, tool_version)
			 VALUES ('🚀 not a timestamp', '/workspace/odd', 'odd', 'https://git.example.invalid/odd.git', 'main', 'u', 't')`,
		).run();
		insertSession(db);

		const candidates = listProjectScopeCandidates(db, { limit: null, maxScannedRows: 10 });
		expect(candidates.map((candidate) => candidate.project).toSorted()).toEqual(["api", "odd"]);
	});

	it("does not evict an old distinct Project when newer sessions exceed one page", () => {
		// Regression for the truncated-window false negative: a Project whose
		// only sessions are older than several pages of other-project activity
		// must still be found. The scan must page until distinct candidates
		// are exhausted, not stop at a fixed row count.
		const oldStartedAt = "2026-01-01T00:00:00Z";
		db.prepare(
			`INSERT INTO sessions(started_at, cwd, project, git_remote, git_branch, user, tool_version)
			 VALUES (?, '/workspace/old', 'old-project', 'https://git.example.invalid/old.git', 'main', 'u', 't')`,
		).run(oldStartedAt);
		// 1200 newer sessions on one other Project: > 2 pages of 500.
		const insertNewer = db.prepare(
			`INSERT INTO sessions(started_at, cwd, project, git_remote, git_branch, user, tool_version)
			 VALUES (?, '/workspace/busy', 'busy', 'https://git.example.invalid/busy.git', 'main', 'u', 't')`,
		);
		db.transaction(() => {
			for (let index = 0; index < 1200; index += 1) {
				insertNewer.run(`2026-06-01T00:${String(index % 60).padStart(2, "0")}:00Z`);
			}
		})();

		const candidates = listProjectScopeCandidates(db, { limit: null, maxScannedRows: 10 });
		expect(candidates.map((candidate) => candidate.project).toSorted()).toEqual([
			"busy",
			"old-project",
		]);
		expect(
			candidates.find((candidate) => candidate.project === "old-project")?.latest_session_at,
		).toBe(oldStartedAt);
	});

	it("keeps the scan budget armed when a result limit is also supplied", () => {
		// A numeric limit must not silently disable the fail-closed guard: the
		// budget bounds distinct candidates regardless of how many are returned.
		// Both orderings matter — limit > cap and limit <= cap — because a walk
		// ceiling of min(limit, cap+1) would stop before overflow is visible.
		const maxScannedRows = 5;
		for (let index = 0; index < maxScannedRows + 1; index += 1) {
			insertSession(db, {
				cwd: `/workspace/project-${index}`,
				gitRemote: null,
				project: `project-${index}`,
			});
		}

		expect(() => listProjectScopeCandidates(db, { limit: 250, maxScannedRows })).toThrow(
			"project_scope_candidate_scan_too_large",
		);
		expect(() => listProjectScopeCandidates(db, { limit: 5, maxScannedRows })).toThrow(
			"project_scope_candidate_scan_too_large",
		);
		expect(() => listProjectScopeCandidates(db, { limit: 1, maxScannedRows })).toThrow(
			"project_scope_candidate_scan_too_large",
		);
	});

	it("stops walking as soon as the scan budget overflows, even with a larger result limit", () => {
		// With limit > budget, a walk ceiling of max(limit, cap+1) would keep
		// scanning until `limit` distinct candidates or table exhaustion — on a
		// DB with a few distinct Projects followed by many duplicate sessions,
		// that means reading every row before throwing. The cap+1'th distinct
		// candidate already proves overflow; the walk must stop there.
		const maxScannedRows = 5;
		const insert = db.prepare(
			`INSERT INTO sessions(started_at, cwd, project, git_remote, git_branch, user, tool_version)
			 VALUES (?, ?, ?, NULL, 'main', 'u', 't')`,
		);
		db.transaction(() => {
			// Six distinct Projects, newest first (these are page 1).
			for (let index = 0; index < maxScannedRows + 1; index += 1) {
				insert.run("2026-09-01T00:00:00Z", `/workspace/distinct-${index}`, `distinct-${index}`);
			}
			// Then 1500 older sessions on one Project — three more pages of 500.
			for (let index = 0; index < 1500; index += 1) {
				insert.run("2026-01-01T00:00:00Z", "/workspace/dup", "dup");
			}
		})();

		const prepare = vi.spyOn(db, "prepare");
		let pageFetches = 0;
		try {
			prepare.mockImplementation((sql: string) => {
				const statement = Database.prototype.prepare.call(db, sql);
				if (sql.includes("FROM sessions s")) {
					const all = statement.all.bind(statement);
					statement.all = ((...params: unknown[]) => {
						pageFetches += 1;
						return all(...params);
					}) as typeof statement.all;
				}
				return statement;
			});
			expect(() => listProjectScopeCandidates(db, { limit: 250, maxScannedRows })).toThrow(
				"project_scope_candidate_scan_too_large",
			);
		} finally {
			prepare.mockRestore();
		}
		// The six distinct rows are all on page 1; the walk must not fetch page 2.
		expect(pageFetches).toBe(1);
	});

	it("applies the result limit after the overflow check, not before", () => {
		// Under budget: limit trims the sorted result without affecting the guard.
		const maxScannedRows = 10;
		for (let index = 0; index < 4; index += 1) {
			insertSession(db, {
				cwd: `/workspace/project-${index}`,
				gitRemote: null,
				project: `project-${index}`,
			});
		}

		expect(listProjectScopeCandidates(db, { limit: 2, maxScannedRows })).toHaveLength(2);
		expect(listProjectScopeCandidates(db, { limit: null, maxScannedRows })).toHaveLength(4);
	});

	it("reports latest_session_at from the newest session of each Project", () => {
		// sessions.id and started_at are not monotonic together (imports
		// backdate started_at); the representative row must be chosen by time.
		const insert = db.prepare(
			`INSERT INTO sessions(started_at, cwd, project, git_remote, git_branch, user, tool_version)
			 VALUES (?, '/workspace/p', 'p', 'https://git.example.invalid/p.git', ?, 'u', 't')`,
		);
		insert.run("2026-06-01T00:00:00Z", "newer-branch"); // lower id, newer time
		insert.run("2026-01-01T00:00:00Z", "older-branch"); // higher id, older time

		const [candidate] = listProjectScopeCandidates(db, { limit: null, maxScannedRows: 10 });
		expect(candidate?.latest_session_at).toBe("2026-06-01T00:00:00Z");
		expect(candidate?.git_branch).toBe("newer-branch");
	});

	it("fails closed when candidate mapping metadata exceeds its row budget", () => {
		const insert = db.prepare(
			`INSERT INTO project_scope_mappings(
				workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, ?, 1000, 'user', ?, ?)`,
		);
		for (const name of ["one", "two", "three"]) {
			insert.run(
				`unmapped:${name}`,
				name,
				LOCAL_DEFAULT_SCOPE_ID,
				"2026-05-06T00:00:00Z",
				"2026-05-06T00:00:00Z",
			);
		}

		expect(() => listProjectScopeCandidates(db, { maxMetadataRows: 2 })).toThrow(
			"project_scope_candidate_metadata_too_large",
		);
	});

	it("fails closed when active Sharing-domain metadata exceeds its row budget", () => {
		insertScope(db, { scopeId: "scope-extra", label: "Extra" });

		expect(() => listProjectScopeCandidates(db, { maxMetadataRows: 2 })).toThrow(
			"project_scope_candidate_metadata_too_large",
		);
	});

	it("excludes peer-received sessions from locally manageable candidates", () => {
		insertSession(db, { project: "local", gitRemote: "https://example.invalid/local.git" });
		insertSession(db, {
			cwd: null,
			project: "replicated",
			gitRemote: "https://example.invalid/replicated.git",
			toolVersion: "sync_replication",
		});
		insertSession(db, {
			cwd: "__sync_bootstrap__/peer-a",
			project: "bootstrap",
			gitRemote: "https://example.invalid/bootstrap.git",
		});

		expect(
			listProjectScopeCandidates(db, { limit: null, excludePeerReceived: true }).map(
				(candidate) => candidate.display_project,
			),
		).toEqual(["local"]);
	});

	it("counts only active memories in project inventory", () => {
		const sessionId = insertSession(db);
		insertMemory(db, sessionId);
		insertMemory(db, sessionId, { active: false, importKey: "inactive-memory" });

		const inventory = listProjectScopeInventory(db);

		expect(inventory.projects).toEqual([
			expect.objectContaining({ display_project: "api", memory_count: 1 }),
		]);
	});

	it("warns when same-basename projects need review before assignment", () => {
		const workSession = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		insertMemory(db, workSession);
		const ossSession = insertSession(db, {
			cwd: "/workspace/oss/api",
			gitRemote: "https://git.example.invalid/oss/api.git",
			project: "api",
		});
		insertMemory(db, ossSession, { workspaceId: "shared:oss-api" });

		const projects = listProjectScopeCandidates(db);

		expect(projects).toHaveLength(2);
		expect(projects).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					workspace_identity: "https://git.example.invalid/exampleco/api.git",
					guardrail_warnings: expect.arrayContaining([
						expect.objectContaining({
							code: "basename_collision_review",
							requires_confirmation: true,
							severity: "info",
							related_workspace_identities: ["https://git.example.invalid/oss/api.git"],
						}),
					]),
				}),
				expect.objectContaining({
					workspace_identity: "https://git.example.invalid/oss/api.git",
					guardrail_warnings: expect.arrayContaining([
						expect.objectContaining({
							code: "basename_collision_review",
							requires_confirmation: true,
							severity: "info",
							related_workspace_identities: ["https://git.example.invalid/exampleco/api.git"],
						}),
					]),
				}),
			]),
		);
	});

	it("does not mark same-basename worktrees as persistent needs-attention inventory", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		const workSession = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		insertMemory(db, workSession);
		const ossSession = insertSession(db, {
			cwd: "/workspace/oss/api",
			gitRemote: "https://git.example.invalid/oss/api.git",
			project: "api",
		});
		insertMemory(db, ossSession, { workspaceId: "shared:oss-api" });

		const inventory = listProjectScopeInventory(db);
		const work = inventory.projects.find(
			(project) => project.workspace_identity === "https://git.example.invalid/exampleco/api.git",
		);
		if (!work) throw new Error("work project missing");

		expect(work.statuses).not.toContain("needs_attention");
		expect(work.guardrail_warnings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "basename_collision_review",
					requires_confirmation: true,
					severity: "info",
				}),
			]),
		);

		const analysis = analyzeProjectScopeMappingChangeGuardrails(db, {
			workspace_identity: work.workspace_identity,
			project_pattern: work.display_project,
			scope_id: "exampleco-work",
		});
		expect(analysis.warnings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "basename_collision_review",
					requires_confirmation: true,
				}),
			]),
		);
	});

	it("checks basename collisions beyond the default candidate list when confirming assignments", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		const targetSession = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		insertMemory(db, targetSession);
		const siblingSession = insertSession(db, {
			cwd: "/workspace/oss/api",
			gitRemote: "https://git.example.invalid/oss/api.git",
			project: "api",
		});
		insertMemory(db, siblingSession, { workspaceId: "shared:oss-api" });
		for (let i = 0; i < 260; i++) {
			const sessionId = insertSession(db, {
				cwd: `/workspace/noise/project-${i}`,
				gitRemote: `https://git.example.invalid/noise/project-${i}.git`,
				project: `project-${i}`,
			});
			insertMemory(db, sessionId, { workspaceId: `shared:noise-${i}` });
		}

		const analysis = analyzeProjectScopeMappingChangeGuardrails(db, {
			workspace_identity: "https://git.example.invalid/exampleco/api.git",
			project_pattern: "api",
			scope_id: "exampleco-work",
		});

		expect(analysis.warnings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "basename_collision_review",
					requires_confirmation: true,
					related_workspace_identities: ["https://git.example.invalid/oss/api.git"],
				}),
			]),
		);
	});

	it("reassigns sessions for a stable workspace identity to the corrected project", () => {
		const sessionId = insertSession(db, {
			cwd: "/Users/adam/workspace/codemem/.claude/worktrees/injection",
			gitBranch: null,
			gitRemote: null,
			project: "injection",
		});
		insertMemory(db, sessionId, { originDeviceId: "source-device", project: "injection" });
		insertMemory(db, sessionId, { originDeviceId: "peer-device", project: "injection" });

		const result = reassignProjectScopeInventoryProject(db, {
			deviceId: "source-device",
			project: "codemem",
			workspaceIdentity: "/Users/adam/workspace/codemem/.claude/worktrees/injection",
		});

		expect(result).toMatchObject({
			moved_memory_count: 1,
			moved_session_count: 1,
			previous_projects: ["injection"],
			project: "codemem",
		});
		const row = db.prepare("SELECT project FROM sessions WHERE id = ?").get(sessionId) as {
			project: string;
		};
		expect(row.project).toBe("codemem");
		const memory = db
			.prepare(
				"SELECT id, project, rev FROM memory_items WHERE session_id = ? AND origin_device_id = 'source-device'",
			)
			.get(sessionId) as { id: number; project: string; rev: number };
		expect(memory).toMatchObject({ project: "codemem", rev: 1 });
		const peerMemory = db
			.prepare(
				"SELECT project, rev FROM memory_items WHERE session_id = ? AND origin_device_id = 'peer-device'",
			)
			.get(sessionId) as { project: string; rev: number };
		expect(peerMemory).toMatchObject({ project: "injection", rev: 0 });
		const op = db
			.prepare(
				"SELECT clock_device_id, clock_rev, device_id, payload_json FROM replication_ops WHERE entity_id = ?",
			)
			.get(String(memory.id)) as {
			clock_device_id: string;
			clock_rev: number;
			device_id: string;
			payload_json: string;
		};
		expect(op).toMatchObject({
			clock_device_id: "source-device",
			clock_rev: 1,
			device_id: "source-device",
		});
		expect(JSON.parse(op.payload_json)).toMatchObject({ project: "codemem" });
		expect(listProjectScopeInventory(db, { query: "codemem" }).projects).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					project: "codemem",
					workspace_identity: "/Users/adam/workspace/codemem/.claude/worktrees/injection",
				}),
			]),
		);
	});

	it("requires a current device id before reassigning a project", () => {
		const sessionId = insertSession(db, {
			cwd: "/Users/adam/workspace/codemem/.claude/worktrees/injection",
			gitBranch: null,
			gitRemote: null,
			project: "injection",
		});
		insertMemory(db, sessionId, { originDeviceId: "source-device", project: "injection" });

		expect(() =>
			reassignProjectScopeInventoryProject(db, {
				deviceId: " ",
				project: "codemem",
				workspaceIdentity: "/Users/adam/workspace/codemem/.claude/worktrees/injection",
			}),
		).toThrow("device_id must be a non-empty string");
	});

	it("reassigns local sessions without memory rows", () => {
		const sessionId = insertSession(db, {
			cwd: "/Users/adam/workspace/codemem/.claude/worktrees/injection",
			gitBranch: null,
			gitRemote: null,
			project: "injection",
		});

		const result = reassignProjectScopeInventoryProject(db, {
			deviceId: "source-device",
			project: "codemem",
			workspaceIdentity: "/Users/adam/workspace/codemem/.claude/worktrees/injection",
		});

		expect(result).toMatchObject({
			moved_memory_count: 0,
			moved_session_count: 1,
			previous_projects: ["injection"],
			project: "codemem",
		});
		expect(
			(
				db.prepare("SELECT project FROM sessions WHERE id = ?").get(sessionId) as {
					project: string;
				}
			).project,
		).toBe("codemem");
		expect(
			(db.prepare("SELECT COUNT(*) AS count FROM replication_ops").get() as { count: number })
				.count,
		).toBe(0);
	});

	it("does not reassign peer-owned-only project rows", () => {
		const sessionId = insertSession(db, {
			cwd: "/Users/adam/workspace/codemem/.claude/worktrees/injection",
			gitBranch: null,
			gitRemote: null,
			project: "injection",
		});
		insertMemory(db, sessionId, { originDeviceId: "peer-device", project: "injection" });

		expect(() =>
			reassignProjectScopeInventoryProject(db, {
				deviceId: "source-device",
				project: "codemem",
				workspaceIdentity: "/Users/adam/workspace/codemem/.claude/worktrees/injection",
			}),
		).toThrow("project identity has no source-owned memories on this device");
		expect(
			(
				db.prepare("SELECT project FROM sessions WHERE id = ?").get(sessionId) as {
					project: string;
				}
			).project,
		).toBe("injection");
		expect(
			db.prepare("SELECT project, rev FROM memory_items WHERE session_id = ?").get(sessionId) as {
				project: string;
				rev: number;
			},
		).toMatchObject({ project: "injection", rev: 0 });
		expect(
			(db.prepare("SELECT COUNT(*) AS count FROM replication_ops").get() as { count: number })
				.count,
		).toBe(0);
	});

	it("suggests mappings from canonical signals without saving them", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		insertScope(db, {
			scopeId: "personal-devices",
			label: "Personal Devices",
			kind: "personal",
			authorityType: "local",
		});
		const workSession = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		insertMemory(db, workSession);
		const personalSession = insertSession(db, {
			cwd: "/workspace/personal/api",
			gitRemote: null,
			project: "api",
		});
		insertMemory(db, personalSession, { workspaceId: "personal:api" });

		const projects = listProjectScopeCandidates(db);
		const work = projects.find(
			(project) => project.workspace_identity === "https://git.example.invalid/exampleco/api.git",
		);
		const personal = projects.find(
			(project) => project.workspace_identity === "/workspace/personal/api",
		);
		const mappingCount = db.prepare("SELECT COUNT(*) AS n FROM project_scope_mappings").get() as {
			n: number;
		};

		expect(work).toMatchObject({
			identity_source: "git_remote",
			resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
			resolution_reason: "local_default",
			suggested_scope_id: "exampleco-work",
			suggestion_signal: "git_remote",
		});
		expect(work?.suggestion_reason).toContain("git remote");
		expect(personal).toMatchObject({
			identity_source: "cwd",
			resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
			suggested_scope_id: "personal-devices",
			suggestion_signal: "cwd",
		});
		expect(projects).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					workspace_identity: "https://git.example.invalid/exampleco/api.git",
					guardrail_warnings: expect.arrayContaining([
						expect.objectContaining({ code: "basename_collision_review" }),
					]),
				}),
				expect.objectContaining({
					workspace_identity: "/workspace/personal/api",
					guardrail_warnings: expect.arrayContaining([
						expect.objectContaining({ code: "basename_collision_review" }),
					]),
				}),
			]),
		);
		expect(mappingCount.n).toBe(0);
	});

	it("lists searchable project inventory after identity dedupe", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		const olderSession = insertSession(db, {
			cwd: "/workspace/work/exampleco/api-old",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		insertMemory(db, olderSession);
		const newerSession = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		insertMemory(db, newerSession);
		upsertProjectScopeSettingsMapping(db, {
			workspace_identity: "https://git.example.invalid/exampleco/api.git",
			project_pattern: "api",
			scope_id: "exampleco-work",
		});

		const inventory = listProjectScopeInventory(db, {
			query: "api-old",
			status: "explicitly_mapped",
		});

		expect(inventory).toMatchObject({ total: 1, limit: 50, offset: 0, has_more: false });
		expect(inventory.projects).toEqual([
			expect.objectContaining({
				memory_count: 2,
				resolved_scope_id: "exampleco-work",
				session_count: 2,
				statuses: expect.arrayContaining(["explicitly_mapped"]),
				workspace_identity: "https://git.example.invalid/exampleco/api.git",
			}),
		]);
	});

	it("includes explicitly mapped projects with no recent sessions", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		upsertProjectScopeSettingsMapping(db, {
			workspace_identity: "workspace:retired-api",
			project_pattern: "retired-api",
			scope_id: "exampleco-work",
		});

		const inventory = listProjectScopeInventory(db, { query: "retired" });

		expect(inventory.projects).toEqual([
			expect.objectContaining({
				display_project: "retired-api",
				memory_count: 0,
				resolved_scope_id: "exampleco-work",
				session_count: 0,
				workspace_identity: "workspace:retired-api",
			}),
		]);
	});

	it("rejects inert unmapped and legacy-review assignments", () => {
		expect(() =>
			upsertProjectScopeSettingsMapping(db, {
				workspace_identity: "unmapped:abc123",
				project_pattern: "unknown",
				scope_id: LOCAL_DEFAULT_SCOPE_ID,
			}),
		).toThrow(/unmapped projects cannot be assigned/);
		expect(() =>
			upsertProjectScopeSettingsMapping(db, {
				workspace_identity: "workspace:legacy-target",
				project_pattern: "legacy-target",
				scope_id: "legacy-shared-review",
			}),
		).toThrow(/not an assignable Sharing domain/);
	});

	it("does not guess when multiple scopes match a project signal equally", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		insertScope(db, { scopeId: "exampleco-client", label: "ExampleCo Client", kind: "client" });
		const sessionId = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		insertMemory(db, sessionId);

		const [project] = listProjectScopeCandidates(db);

		expect(project).toMatchObject({
			resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
			suggested_scope_id: null,
			suggestion_reason: null,
		});
	});

	it("falls back from git remote to cwd when suggesting mappings", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		const sessionId = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/vendor/api.git",
			project: "api",
		});
		insertMemory(db, sessionId);

		const [project] = listProjectScopeCandidates(db);

		expect(project).toMatchObject({
			resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
			suggested_scope_id: "exampleco-work",
			suggestion_signal: "cwd",
		});
	});

	it("does not suggest org domains from generic category tokens only", () => {
		insertScope(db, { scopeId: "exampleco-client", label: "ExampleCo Client", kind: "client" });
		const sessionId = insertSession(db, {
			cwd: "/workspace/client/api",
			gitRemote: null,
			project: "api",
		});
		insertMemory(db, sessionId);

		const [project] = listProjectScopeCandidates(db);

		expect(project).toMatchObject({
			resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
			suggested_scope_id: null,
			suggestion_reason: null,
		});
	});

	it("does not require basename collision confirmation for local-only assignments", () => {
		const workSession = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		insertMemory(db, workSession);
		const ossSession = insertSession(db, {
			cwd: "/workspace/oss/api",
			gitRemote: "https://git.example.invalid/oss/api.git",
			project: "api",
		});
		insertMemory(db, ossSession, { workspaceId: "shared:oss-api" });
		const [project] = listProjectScopeCandidates(db);
		if (!project) throw new Error("project missing");

		const analysis = analyzeProjectScopeMappingChangeGuardrails(db, {
			workspace_identity: project.workspace_identity,
			project_pattern: project.display_project,
			scope_id: LOCAL_DEFAULT_SCOPE_ID,
		});

		expect(analysis.warnings).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "basename_collision_review" })]),
		);
	});

	it("includes workspace-id-only and unmapped sessions with memories as local-only", () => {
		const workspaceOnlySession = insertSession(db, {
			cwd: null,
			gitBranch: null,
			gitRemote: null,
			project: null,
		});
		insertMemory(db, workspaceOnlySession, { workspaceId: "shared:workspace-only" });
		const unmappedSession = insertSession(db, {
			cwd: null,
			gitBranch: null,
			gitRemote: null,
			project: null,
		});
		insertMemory(db, unmappedSession, { workspaceId: null });

		const projects = listProjectScopeCandidates(db);

		expect(projects).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					display_project: "shared:workspace-only",
					identity_source: "workspace_id",
					resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
					resolution_reason: "local_default",
				}),
				expect.objectContaining({
					identity_source: "unmapped",
					resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
					resolution_reason: "local_default",
				}),
			]),
		);
	});

	it("assigns a canonical project identity without granting membership", () => {
		const sessionId = insertSession(db);
		insertMemory(db, sessionId);
		db.prepare(
			`INSERT INTO replication_scopes(
				scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES ('acme-work', 'Acme Work', 'team', 'coordinator', 1, 'active', ?, ?)`,
		).run("2026-05-06T00:00:00Z", "2026-05-06T00:00:00Z");

		const [project] = listProjectScopeCandidates(db);
		if (!project) throw new Error("project missing");
		const mapping = upsertProjectScopeSettingsMapping(db, {
			workspace_identity: project.workspace_identity,
			project_pattern: project.display_project,
			scope_id: "acme-work",
		});
		const [resolved] = listProjectScopeCandidates(db);
		const memberships = db.prepare("SELECT COUNT(*) AS n FROM scope_memberships").get() as {
			n: number;
		};

		expect(mapping).toMatchObject({ scope_id: "acme-work", source: "user" });
		expect(resolved).toMatchObject({
			resolved_scope_id: "acme-work",
			resolution_reason: "exact_mapping",
			mapping_id: mapping.id,
		});
		expect(memberships.n).toBe(0);
	});

	it("propagates source-owned project Space assignments into syncable memory ops", () => {
		insertScope(db, { scopeId: "acme-work", label: "Acme Work" });
		const localSession = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		const localMemoryId = insertMemory(db, localSession, {
			importKey: "key:source-owned-api",
			originDeviceId: "source-device",
			project: "api",
			scopeId: LOCAL_DEFAULT_SCOPE_ID,
		});
		const peerSession = insertSession(db, {
			cwd: "/workspace/work/exampleco/api-peer-copy",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		const peerMemoryId = insertMemory(db, peerSession, {
			originDeviceId: "peer-device",
			project: "api",
			scopeId: LOCAL_DEFAULT_SCOPE_ID,
		});

		const mapping = upsertProjectScopeSettingsMapping(db, {
			deviceId: "source-device",
			workspace_identity: "https://git.example.invalid/exampleco/api.git",
			project_pattern: "api",
			scope_id: "acme-work",
		});

		expect(mapping.scope_id).toBe("acme-work");
		expect(
			db.prepare("SELECT scope_id, rev FROM memory_items WHERE id = ?").get(localMemoryId),
		).toMatchObject({ rev: 2, scope_id: "acme-work" });
		expect(
			db.prepare("SELECT scope_id, rev FROM memory_items WHERE id = ?").get(peerMemoryId),
		).toMatchObject({ rev: 0, scope_id: LOCAL_DEFAULT_SCOPE_ID });
		const ops = db
			.prepare(
				`SELECT op_type, scope_id, clock_rev, clock_device_id, payload_json
				 FROM replication_ops
				 WHERE entity_id = ?
				 ORDER BY clock_rev, op_type`,
			)
			.all("key:source-owned-api") as Array<{
			clock_device_id: string;
			clock_rev: number;
			op_type: string;
			payload_json: string | null;
			scope_id: string;
		}>;
		expect(ops).toEqual([
			expect.objectContaining({
				clock_device_id: "source-device",
				clock_rev: 1,
				op_type: "access_cleanup",
				scope_id: LOCAL_DEFAULT_SCOPE_ID,
			}),
			expect.objectContaining({
				clock_device_id: "source-device",
				clock_rev: 1,
				op_type: "delete",
				scope_id: LOCAL_DEFAULT_SCOPE_ID,
			}),
			expect.objectContaining({
				clock_device_id: "source-device",
				clock_rev: 2,
				op_type: "upsert",
				scope_id: "acme-work",
			}),
		]);
		expect(JSON.parse(ops[0]?.payload_json ?? "{}")).toMatchObject({
			cleanup_scope_id: LOCAL_DEFAULT_SCOPE_ID,
			reason: "project_scope_reassignment",
		});
		expect(JSON.parse(ops[2]?.payload_json ?? "{}")).toMatchObject({
			project: "api",
			scope_id: "acme-work",
		});
	});

	it("propagates rows that matched a project Space mapping before it was edited", () => {
		insertScope(db, { scopeId: "acme-work", label: "Acme Work" });
		const sessionId = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		const memoryId = insertMemory(db, sessionId, {
			importKey: "key:edited-api",
			originDeviceId: "source-device",
			project: "api",
			scopeId: LOCAL_DEFAULT_SCOPE_ID,
		});
		const mapping = upsertProjectScopeSettingsMapping(db, {
			deviceId: "source-device",
			workspace_identity: "https://git.example.invalid/exampleco/api.git",
			project_pattern: "api",
			scope_id: "acme-work",
		});

		upsertProjectScopeSettingsMapping(db, {
			deviceId: "source-device",
			id: mapping.id,
			workspace_identity: "https://git.example.invalid/exampleco/other.git",
			project_pattern: "other",
			scope_id: "acme-work",
		});

		expect(
			db.prepare("SELECT scope_id, rev FROM memory_items WHERE id = ?").get(memoryId),
		).toMatchObject({ rev: 4, scope_id: LOCAL_DEFAULT_SCOPE_ID });
		const ops = db
			.prepare(
				`SELECT op_type, scope_id, clock_rev, clock_device_id, payload_json
				 FROM replication_ops
				 WHERE entity_id = ?
				 ORDER BY clock_rev, op_type`,
			)
			.all("key:edited-api") as Array<{
			clock_device_id: string;
			clock_rev: number;
			op_type: string;
			payload_json: string | null;
			scope_id: string;
		}>;
		expect(ops).toEqual([
			expect.objectContaining({
				clock_device_id: "source-device",
				clock_rev: 1,
				op_type: "access_cleanup",
				scope_id: LOCAL_DEFAULT_SCOPE_ID,
			}),
			expect.objectContaining({
				clock_device_id: "source-device",
				clock_rev: 1,
				op_type: "delete",
				scope_id: LOCAL_DEFAULT_SCOPE_ID,
			}),
			expect.objectContaining({
				clock_device_id: "source-device",
				clock_rev: 2,
				op_type: "upsert",
				scope_id: "acme-work",
			}),
			expect.objectContaining({
				clock_device_id: "source-device",
				clock_rev: 3,
				op_type: "access_cleanup",
				scope_id: LOCAL_DEFAULT_SCOPE_ID,
			}),
			expect.objectContaining({
				clock_device_id: "source-device",
				clock_rev: 3,
				op_type: "delete",
				scope_id: "acme-work",
			}),
			expect.objectContaining({
				clock_device_id: "source-device",
				clock_rev: 4,
				op_type: "upsert",
				scope_id: LOCAL_DEFAULT_SCOPE_ID,
			}),
		]);
		expect(JSON.parse(ops[3]?.payload_json ?? "{}")).toMatchObject({
			cleanup_scope_id: "acme-work",
			reason: "project_scope_reassignment",
		});
	});

	it("normalizes incoming workspace identities before matching existing mappings", () => {
		insertScope(db, { scopeId: "acme-work", label: "Acme Work" });
		insertScope(db, { scopeId: "acme-oss", label: "Acme OSS" });

		const first = upsertProjectScopeSettingsMapping(db, {
			workspace_identity: "C:\\workspace\\work\\exampleco\\api\\",
			project_pattern: "api",
			scope_id: "acme-work",
		});
		const second = upsertProjectScopeSettingsMapping(db, {
			workspace_identity: "C:/workspace/work/exampleco/api",
			project_pattern: "api",
			scope_id: "acme-oss",
		});
		const rows = db.prepare("SELECT COUNT(*) AS n FROM project_scope_mappings").get() as {
			n: number;
		};

		expect(second.id).toBe(first.id);
		expect(second).toMatchObject({
			scope_id: "acme-oss",
			workspace_identity: "C:/workspace/work/exampleco/api",
		});
		expect(rows.n).toBe(1);
	});

	it("warns before saving broad home-directory patterns to org domains", () => {
		insertScope(db, { scopeId: "acme-work", label: "Acme Work" });

		const analysis = analyzeProjectScopeMappingChangeGuardrails(db, {
			project_pattern: "/home/fixture-user/*",
			scope_id: "acme-work",
		});
		const mapping = upsertProjectScopeSettingsMapping(db, {
			project_pattern: "/home/fixture-user/*",
			scope_id: "acme-work",
		});
		const [listed] = listProjectScopeSettingsMappings(db);

		expect(analysis.warnings.map((warning) => warning.code)).toEqual([
			"broad_org_domain_pattern",
			"home_directory_org_domain_pattern",
		]);
		expect(
			analysis.warnings.every((warning) => warning.confirmation_token?.startsWith("psg_")),
		).toBe(true);
		expect(new Set(analysis.warnings.map((warning) => warning.confirmation_token)).size).toBe(2);
		expect(mapping.scope_id).toBe("acme-work");
		expect(listed?.guardrail_warnings.map((warning) => warning.code)).toEqual([
			"broad_org_domain_pattern",
			"home_directory_org_domain_pattern",
		]);
	});

	it("warns that scope reassignment may leave old copies behind", () => {
		const sessionId = insertSession(db);
		insertMemory(db, sessionId);
		insertScope(db, { scopeId: "acme-work", label: "Acme Work" });
		insertScope(db, { scopeId: "personal-devices", label: "Personal Devices" });
		const [project] = listProjectScopeCandidates(db);
		if (!project) throw new Error("project missing");
		const existing = upsertProjectScopeSettingsMapping(db, {
			workspace_identity: project.workspace_identity,
			project_pattern: project.display_project,
			scope_id: "acme-work",
		});

		const analysis = analyzeProjectScopeMappingChangeGuardrails(db, {
			id: existing.id,
			scope_id: "personal-devices",
		});

		expect(analysis).toMatchObject({
			existing_mapping: expect.objectContaining({ id: existing.id, scope_id: "acme-work" }),
			requested_scope_id: "personal-devices",
			requested_workspace_identity: project.workspace_identity,
		});
		expect(analysis.warnings).toEqual([
			expect.objectContaining({
				code: "scope_reassignment_old_copies",
				mapping_id: existing.id,
				previous_scope_id: "acme-work",
				requires_confirmation: true,
			}),
		]);
	});

	it("rejects basename-only pattern mappings", () => {
		expect(() =>
			upsertProjectScopeSettingsMapping(db, {
				project_pattern: "api",
				scope_id: LOCAL_DEFAULT_SCOPE_ID,
			}),
		).toThrow(/canonical path, remote, or workspace pattern/);
	});

	it("rejects mappings to inactive or unknown Sharing domains", () => {
		db.prepare(
			`INSERT INTO replication_scopes(
				scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES ('inactive-work', 'Inactive Work', 'team', 'coordinator', 1, 'archived', ?, ?)`,
		).run("2026-05-06T00:00:00Z", "2026-05-06T00:00:00Z");

		expect(() =>
			upsertProjectScopeSettingsMapping(db, {
				workspace_identity: "https://git.example.invalid/exampleco/api.git",
				project_pattern: "api",
				scope_id: "missing-domain",
			}),
		).toThrow(/not an active Sharing domain/);
		expect(() =>
			upsertProjectScopeSettingsMapping(db, {
				workspace_identity: "https://git.example.invalid/exampleco/api.git",
				project_pattern: "api",
				scope_id: "inactive-work",
			}),
		).toThrow(/not an active Sharing domain/);
	});

	it("surfaces bootstrap memory projects without exposing synthetic session cwd", () => {
		// Real session — should appear in the inventory.
		const realSession = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		insertMemory(db, realSession);

		// Synthetic placeholder session created by sync-bootstrap.ts when
		// inbound memories arrive from a peer. Must be hidden from the
		// Projects tab read model.
		const bootstrapSession = insertSession(db, {
			cwd: "__sync_bootstrap__:codemem",
			gitRemote: null,
			project: "codemem",
		});
		insertMemory(db, bootstrapSession, {
			originDeviceId: "peer-a",
			project: "codemem",
			workspaceId: "shared:default",
		});

		const bareBootstrapSession = insertSession(db, {
			cwd: "__sync_bootstrap__",
			gitRemote: null,
			project: null,
		});
		insertMemory(db, bareBootstrapSession, { workspaceId: "shared:default" });

		const inventory = listProjectScopeInventory(db);
		const cwds = inventory.projects.map((project) => project.cwd ?? "");
		expect(cwds).not.toContain("__sync_bootstrap__:codemem");
		expect(cwds).not.toContain("__sync_bootstrap__");
		expect(inventory.projects).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					cwd: null,
					display_project: "codemem",
					memory_count: 1,
					project: "codemem",
					read_only: true,
					read_only_reason: "peer_received",
					statuses: ["received"],
					workspace_identity: "peer-received:peer-a:project:codemem",
				}),
			]),
		);
		// Real session is still surfaced.
		expect(
			inventory.projects.some(
				(project) => project.workspace_identity === "https://git.example.invalid/exampleco/api.git",
			),
		).toBe(true);
	});

	it("marks projects from incremental replication sessions as peer received", () => {
		// Sessions minted by ensureSessionForReplication carry no cwd and
		// tool_version 'sync_replication'. Their memories are peer-owned and
		// must be classified peer_received, matching bootstrap sessions.
		const replicatedSession = insertSession(db, {
			cwd: null,
			gitRemote: null,
			project: "codemem",
			toolVersion: "sync_replication",
		});
		insertMemory(db, replicatedSession, {
			originDeviceId: "peer-a",
			project: "codemem",
			workspaceId: "shared:default",
		});

		const inventory = listProjectScopeInventory(db);
		expect(inventory.projects).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					display_project: "codemem",
					memory_count: 1,
					read_only: true,
					read_only_reason: "peer_received",
					workspace_identity: "peer-received:peer-a:project:codemem",
				}),
			]),
		);
		// The synthetic replication session itself is not listed as a local project.
		expect(
			inventory.projects.filter((project) => project.display_project === "codemem"),
		).toHaveLength(1);
	});

	it("does not double-list a replicated session whose memories gained a project later", () => {
		// Older senders create the session without a project; later upserts
		// backfill only memory_items.project. The session must not surface as a
		// shareable local project next to the peer-received card.
		const upgradedSession = insertSession(db, {
			cwd: null,
			gitRemote: null,
			project: null,
			toolVersion: "sync_replication",
		});
		insertMemory(db, upgradedSession, {
			originDeviceId: "peer-a",
			project: "codemem",
			workspaceId: "shared:default",
		});

		const inventory = listProjectScopeInventory(db);
		const cards = inventory.projects.filter(
			(project) => project.display_project === "codemem" || project.project === "codemem",
		);
		expect(cards).toHaveLength(1);
		expect(cards[0]).toMatchObject({ read_only: true, read_only_reason: "peer_received" });
	});

	it("keeps project-less siblings visible when a replicated session is partially upgraded", () => {
		// Mixed legacy session: one row upgraded with a project (represented by
		// the peer-received card) and one still project-less (must stay visible
		// through the session row without double counting the upgraded one).
		const mixedSession = insertSession(db, {
			cwd: null,
			gitRemote: null,
			project: null,
			toolVersion: "sync_replication",
		});
		insertMemory(db, mixedSession, {
			originDeviceId: "peer-a",
			project: "codemem",
			workspaceId: "shared:default",
		});
		insertMemory(db, mixedSession, {
			originDeviceId: "peer-a",
			project: null,
			workspaceId: "shared:default",
		});

		const inventory = listProjectScopeInventory(db);
		const receivedCard = inventory.projects.find(
			(project) => project.read_only_reason === "peer_received",
		);
		expect(receivedCard).toMatchObject({ display_project: "codemem", memory_count: 1 });
		const sessionCard = inventory.projects.find(
			(project) => project.read_only_reason !== "peer_received",
		);
		// The project-less sibling remains represented, counted once.
		expect(sessionCard?.memory_count).toBe(1);
	});

	it("keeps project-less replicated sessions visible via their workspace identity", () => {
		// Older senders may omit the project on replicated payloads; those
		// sessions must not vanish from the inventory entirely.
		const projectlessSession = insertSession(db, {
			cwd: null,
			gitRemote: null,
			project: null,
			toolVersion: "sync_replication",
		});
		insertMemory(db, projectlessSession, {
			originDeviceId: "peer-a",
			workspaceId: "shared:default",
		});

		const inventory = listProjectScopeInventory(db);
		expect(
			inventory.projects.some((project) => project.workspace_identity === "shared:default"),
		).toBe(true);
	});

	it("lists project inventory when every memory arrived from sync bootstrap", () => {
		const codememSession = insertSession(db, {
			cwd: "__sync_bootstrap__:codemem",
			gitRemote: null,
			project: "codemem",
		});
		insertMemory(db, codememSession, {
			originDeviceId: "peer-a",
			project: "codemem",
			workspaceId: "shared:default",
		});

		const backstageSession = insertSession(db, {
			cwd: "__sync_bootstrap__:backstage",
			gitRemote: null,
			project: "backstage",
		});
		insertMemory(db, backstageSession, {
			originDeviceId: "peer-a",
			project: "backstage",
			workspaceId: "shared:default",
		});

		const inventory = listProjectScopeInventory(db);
		expect(inventory.total).toBe(2);
		expect(inventory.projects.map((project) => project.display_project).sort()).toEqual([
			"backstage",
			"codemem",
		]);
		expect(inventory.projects.every((project) => project.cwd === null)).toBe(true);
		expect(inventory.projects.every((project) => project.read_only)).toBe(true);
		expect(inventory.projects.every((project) => project.session_count === 0)).toBe(true);
		expect(inventory.projects.every((project) => project.statuses.includes("received"))).toBe(true);
	});

	it("keeps peer-received identities separate from local project-like identities", () => {
		const localSession = insertSession(db, {
			cwd: null,
			gitRemote: null,
			project: "codemem",
		});
		insertMemory(db, localSession, { project: "codemem", workspaceId: "project:codemem" });

		const bootstrapSession = insertSession(db, {
			cwd: "__sync_bootstrap__:codemem",
			gitRemote: null,
			project: "codemem",
		});
		insertMemory(db, bootstrapSession, {
			originDeviceId: "peer-a",
			project: "codemem",
			workspaceId: "shared:default",
		});

		const inventory = listProjectScopeInventory(db);
		const local = inventory.projects.find(
			(project) => project.workspace_identity === "project:codemem",
		);
		const received = inventory.projects.find(
			(project) => project.workspace_identity === "peer-received:peer-a:project:codemem",
		);

		expect(local).toEqual(
			expect.objectContaining({
				memory_count: 1,
				read_only: false,
				read_only_reason: null,
				session_count: 1,
			}),
		);
		expect(received).toEqual(
			expect.objectContaining({
				memory_count: 1,
				read_only: true,
				read_only_reason: "peer_received",
				session_count: 0,
				statuses: ["received"],
			}),
		);
	});

	it("keeps peer-received rows separate when local workspace ids use the reserved prefix", () => {
		const localSession = insertSession(db, {
			cwd: null,
			gitRemote: null,
			project: "codemem",
		});
		insertMemory(db, localSession, {
			project: "codemem",
			workspaceId: "peer-received:peer-a:project:codemem",
		});

		const bootstrapSession = insertSession(db, {
			cwd: "__sync_bootstrap__:codemem",
			gitRemote: null,
			project: "codemem",
		});
		insertMemory(db, bootstrapSession, {
			originDeviceId: "peer-a",
			project: "codemem",
			workspaceId: "shared:default",
		});

		const matches = listProjectScopeInventory(db).projects.filter(
			(project) => project.workspace_identity === "peer-received:peer-a:project:codemem",
		);

		expect(matches).toHaveLength(2);
		expect(matches).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					memory_count: 1,
					read_only: false,
					read_only_reason: null,
					session_count: 1,
				}),
				expect.objectContaining({
					memory_count: 1,
					read_only: true,
					read_only_reason: "peer_received",
					session_count: 0,
					statuses: ["received"],
				}),
			]),
		);
	});

	it("keeps mapping-only project identities editable when received projects share a name", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		upsertProjectScopeSettingsMapping(db, {
			project_pattern: "codemem",
			scope_id: "exampleco-work",
			workspace_identity: "project:codemem",
		});

		const bootstrapSession = insertSession(db, {
			cwd: "__sync_bootstrap__:codemem",
			gitRemote: null,
			project: "codemem",
		});
		insertMemory(db, bootstrapSession, {
			originDeviceId: "peer-a",
			project: "codemem",
			workspaceId: "shared:default",
		});

		const inventory = listProjectScopeInventory(db);
		const mappingOnly = inventory.projects.find(
			(project) => project.workspace_identity === "project:codemem",
		);
		const received = inventory.projects.find(
			(project) => project.workspace_identity === "peer-received:peer-a:project:codemem",
		);

		expect(mappingOnly).toEqual(
			expect.objectContaining({
				memory_count: 0,
				read_only: false,
				resolved_scope_id: "exampleco-work",
				statuses: expect.arrayContaining(["explicitly_mapped"]),
			}),
		);
		expect(received).toEqual(
			expect.objectContaining({
				memory_count: 1,
				read_only: true,
				statuses: ["received"],
			}),
		);
	});

	it("rejects direct assignment of peer-received project identities without local rows", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });

		expect(() =>
			upsertProjectScopeSettingsMapping(db, {
				project_pattern: "codemem",
				scope_id: "exampleco-work",
				workspace_identity: "peer-received:peer-a:project:codemem",
			}),
		).toThrow(/peer-received projects cannot be assigned/);
	});

	it("keeps reserved-prefix identities editable after local memories become inactive", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		const localSession = insertSession(db, {
			cwd: null,
			gitRemote: null,
			project: "codemem",
		});
		insertMemory(db, localSession, {
			active: false,
			project: "codemem",
			workspaceId: "peer-received:peer-a:project:codemem",
		});

		const mapping = upsertProjectScopeSettingsMapping(db, {
			project_pattern: "codemem",
			scope_id: "exampleco-work",
			workspace_identity: "peer-received:peer-a:project:codemem",
		});

		expect(mapping.scope_id).toBe("exampleco-work");
	});

	it("does not let peer-received duplicates inherit local mapping semantics", () => {
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		const localSession = insertSession(db, {
			cwd: null,
			gitRemote: null,
			project: "codemem",
		});
		insertMemory(db, localSession, {
			project: "codemem",
			workspaceId: "peer-received:peer-a:project:codemem",
		});
		upsertProjectScopeSettingsMapping(db, {
			project_pattern: "codemem",
			scope_id: "exampleco-work",
			workspace_identity: "peer-received:peer-a:project:codemem",
		});

		const bootstrapSession = insertSession(db, {
			cwd: "__sync_bootstrap__:codemem",
			gitRemote: null,
			project: "codemem",
		});
		insertMemory(db, bootstrapSession, {
			originDeviceId: "peer-a",
			project: "codemem",
			workspaceId: "shared:default",
		});

		const matches = listProjectScopeInventory(db).projects.filter(
			(project) => project.workspace_identity === "peer-received:peer-a:project:codemem",
		);
		const received = matches.find((project) => project.read_only === true);
		const mapped = listProjectScopeInventory(db, { scopeId: "exampleco-work" }).projects;

		expect(received).toEqual(
			expect.objectContaining({
				mapping_id: null,
				matched_pattern: null,
				read_only: true,
				resolution_reason: "local_default",
				resolved_scope_id: LOCAL_DEFAULT_SCOPE_ID,
				statuses: ["received"],
			}),
		);
		expect(mapped).toHaveLength(1);
		expect(mapped[0]).toEqual(
			expect.objectContaining({
				read_only: false,
				resolved_scope_id: "exampleco-work",
			}),
		);
	});

	it("keeps cwds that only coincidentally match the bootstrap LIKE-wildcard shape", () => {
		// Regression: a naive `LIKE '__sync_bootstrap__%'` predicate treats
		// each `_` as a single-character wildcard, so any 18-char cwd whose
		// position 3-15 spell "sync" + 13 chars matching "_bootstrap" pattern
		// would be silently dropped. Use a cwd that LIKE would wrongly
		// exclude but a literal-prefix comparison must keep.
		const trickySession = insertSession(db, {
			// 18 chars total, matching the wildcard count of "__sync_bootstrap__"
			// but with characters that don't form the literal prefix.
			cwd: "xxsyncXbootstrapYY",
			gitRemote: "https://git.example.invalid/team/tricky.git",
			project: "tricky",
		});
		insertMemory(db, trickySession);

		const inventory = listProjectScopeInventory(db);
		expect(inventory.projects.map((project) => project.cwd ?? "")).toContain("xxsyncXbootstrapYY");
	});
});

describe("the name a Project is listed under", () => {
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});
	afterEach(() => db.close());

	it("names a repository by the name most of its sessions recorded, not the newest one", () => {
		for (let index = 0; index < 3; index += 1) insertMemory(db, insertSession(db));
		// The newest session in the same checkout recorded another Project's name.
		insertMemory(db, insertSession(db, { project: "greenroom" }));

		const inventory = listProjectScopeInventory(db);

		expect(inventory.projects).toEqual([
			expect.objectContaining({ display_project: "api", project: "api", session_count: 4 }),
		]);
	});

	it("names a repository by its majority name in Project candidates too", () => {
		for (let index = 0; index < 3; index += 1) insertSession(db);
		insertSession(db, { project: "greenroom" });

		const names = listProjectScopeCandidates(db, { limit: null }).map(
			(candidate) => candidate.display_project,
		);

		expect(names).toEqual(["api"]);
	});

	it("never takes a Project's name from sessions another device sent", () => {
		insertSession(db);
		for (let index = 0; index < 2; index += 1) {
			insertSession(db, { project: "greenroom", toolVersion: "sync_replication" });
		}

		const names = listProjectScopeCandidates(db, { limit: null }).map(
			(candidate) => candidate.display_project,
		);

		expect(names).toEqual(["api"]);
	});

	it("keeps the newest recorded name when names are tied", () => {
		insertMemory(db, insertSession(db));
		insertMemory(db, insertSession(db, { project: "api-renamed" }));

		const inventory = listProjectScopeInventory(db);

		expect(inventory.projects).toEqual([
			expect.objectContaining({ display_project: "api-renamed", session_count: 2 }),
		]);
	});
});

describe("searching for the No project title", () => {
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});
	afterEach(() => {
		db.close();
	});

	function seedUnnamedAndNamedProjects(): void {
		const unnamedSession = insertSession(db, {
			cwd: null,
			gitBranch: null,
			gitRemote: null,
			project: null,
		});
		insertMemory(db, unnamedSession, { workspaceId: "ws-generated-a1b2" });
		insertMemory(db, insertSession(db));
		const generatedLookingSession = insertSession(db, {
			cwd: null,
			gitBranch: null,
			gitRemote: null,
			project: "ws-recorded-c3d4",
		});
		insertMemory(db, generatedLookingSession, { workspaceId: "ws-recorded-c3d4" });
	}

	it("finds an unnamed Project by its displayed title, ignoring case", () => {
		seedUnnamedAndNamedProjects();

		const inventory = listProjectScopeInventory(db, { query: "no PROJECT" });

		expect(inventory.total).toBe(1);
		expect(inventory.projects[0]).toMatchObject({
			display_project: "ws-generated-a1b2",
			identity_source: "workspace_id",
			project: null,
			workspace_identity: "ws-generated-a1b2",
		});
	});

	it("does not match Projects whose recorded name differs from the title", () => {
		seedUnnamedAndNamedProjects();

		const names = listProjectScopeInventory(db, { query: "No project" }).projects.map(
			(project) => project.display_project,
		);

		expect(names).not.toContain("api");
		expect(names).not.toContain("ws-recorded-c3d4");
	});

	it("still finds a recorded Project named like a generated ID by its own name", () => {
		seedUnnamedAndNamedProjects();

		const inventory = listProjectScopeInventory(db, { query: "ws-recorded-c3d4" });

		expect(inventory.projects).toEqual([
			expect.objectContaining({
				display_project: "ws-recorded-c3d4",
				project: "ws-recorded-c3d4",
			}),
		]);
	});
});

describe("projects with no memories", () => {
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});
	afterEach(() => {
		db.close();
	});

	function insertEmptySession(project: string): string {
		insertSession(db, { cwd: `/workspace/${project}`, gitBranch: null, gitRemote: null, project });
		const entry = listProjectScopeInventory(db).projects.find(
			(candidate) => candidate.display_project === project,
		);
		if (!entry) throw new Error(`missing inventory entry for ${project}`);
		return entry.workspace_identity;
	}

	function insertRecipient(projectIdentity: string, status: "active" | "revoked"): void {
		db.prepare(`INSERT INTO project_recipients(
			canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			policy_revision, migration_state, idempotency_key, created_at, updated_at
		) VALUES (?, 'identity', 'identity-a', ?, 'user', 'r1', 'user_managed', ?, ?, ?)`).run(
			projectIdentity,
			status,
			`edge-${projectIdentity}`,
			"2026-05-06T00:00:00Z",
			"2026-05-06T00:00:00Z",
		);
	}

	/** One Project with memories, two empty ones that are hidden and two that are kept. */
	function seedInventory(): void {
		insertMemory(db, insertSession(db));
		insertEmptySession("idle");
		insertRecipient(insertEmptySession("revoked-idle"), "revoked");
		insertRecipient(insertEmptySession("shared-idle"), "active");
		insertScope(db, { scopeId: "exampleco-work", label: "ExampleCo Work" });
		upsertProjectScopeSettingsMapping(db, {
			workspace_identity: "workspace:retired-api",
			project_pattern: "retired-api",
			scope_id: "exampleco-work",
		});
	}

	function names(result: ReturnType<typeof listProjectScopeInventory>): string[] {
		return result.projects.map((project) => project.display_project).sort();
	}

	it("lists empty Projects by default with the empty status", () => {
		seedInventory();

		const inventory = listProjectScopeInventory(db);

		expect(inventory).toMatchObject({ total: 5, hidden_empty_count: 0 });
		expect(inventory.projects.find((project) => project.display_project === "idle")).toMatchObject({
			memory_count: 0,
			statuses: expect.arrayContaining(["empty"]),
		});
		expect(
			inventory.projects.find((project) => project.display_project === "api")?.statuses,
		).not.toContain("empty");
	});

	it("hides empty Projects without a saved Space assignment or active recipient", () => {
		seedInventory();

		const inventory = listProjectScopeInventory(db, { includeEmpty: false });

		expect(names(inventory)).toEqual(["api", "retired-api", "shared-idle"]);
		expect(inventory).toMatchObject({ total: 3, has_more: false, hidden_empty_count: 2 });
	});

	it("lists every empty Project, kept or hidden, under the empty status", () => {
		seedInventory();

		const inventory = listProjectScopeInventory(db, { includeEmpty: false, status: "empty" });

		expect(names(inventory)).toEqual(["idle", "retired-api", "revoked-idle", "shared-idle"]);
		expect(inventory.hidden_empty_count).toBe(0);
	});

	it("counts and pages the pruned list when a query is applied", () => {
		seedInventory();

		const inventory = listProjectScopeInventory(db, {
			includeEmpty: false,
			limit: 1,
			query: "IDLE",
		});

		expect(names(inventory)).toEqual(["shared-idle"]);
		expect(inventory).toMatchObject({ total: 1, has_more: false, hidden_empty_count: 2 });
	});

	it("pages past the hidden Projects", () => {
		seedInventory();

		const first = listProjectScopeInventory(db, { includeEmpty: false, limit: 2 });
		const second = listProjectScopeInventory(db, { includeEmpty: false, limit: 2, offset: 2 });

		expect(first).toMatchObject({ total: 3, has_more: true, hidden_empty_count: 2 });
		expect(second).toMatchObject({ total: 3, has_more: false, hidden_empty_count: 2 });
		expect([...names(first), ...names(second)].sort()).toEqual([
			"api",
			"retired-api",
			"shared-idle",
		]);
	});
});

describe("empty Projects in a group", () => {
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});
	afterEach(() => {
		db.close();
	});

	function insertCheckout(project: string, cwd: string, options: { memories: number }): void {
		const sessionId = insertSession(db, { cwd, gitBranch: null, gitRemote: null, project });
		for (let index = 0; index < options.memories; index += 1) insertMemory(db, sessionId);
	}

	it("keeps an empty, unshared entry while its group has listed entries", () => {
		insertCheckout("api", "/workspace/api-one", { memories: 1 });
		insertCheckout("api", "/workspace/api-two", { memories: 1 });
		insertCheckout("api", "/workspace/api-empty", { memories: 0 });

		const inventory = listProjectScopeInventory(db, { includeEmpty: false });

		expect(inventory.projects.map((project) => project.cwd).sort()).toEqual([
			"/workspace/api-empty",
			"/workspace/api-one",
			"/workspace/api-two",
		]);
		expect(inventory).toMatchObject({ total: 3, hidden_empty_count: 0 });
	});

	it("drops and counts a group whose entries are all prunable", () => {
		insertCheckout("api", "/workspace/api-one", { memories: 1 });
		insertCheckout("idle", "/workspace/idle-one", { memories: 0 });
		insertCheckout("idle", "/workspace/idle-two", { memories: 0 });

		const inventory = listProjectScopeInventory(db, { includeEmpty: false });

		expect(inventory.projects.map((project) => project.cwd)).toEqual(["/workspace/api-one"]);
		expect(inventory).toMatchObject({ total: 1, has_more: false, hidden_empty_count: 2 });
	});
});

describe("historical repository scope propagation", () => {
	it("keeps cwd-only memories local when repository history is ambiguous", () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			propagateHistoricalRepositoryMapping(db);
		} finally {
			db.close();
		}
	});
});

describe("historical repository project reassignment", () => {
	it("renames inferred cwd-only members", () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			const cwd = "/workspace/work/exampleco/historical-rename";
			const repositoryIdentity = "https://git.example.invalid/exampleco/historical-rename.git";
			const historicalSession = insertSession(db, {
				cwd,
				gitBranch: null,
				gitRemote: null,
				project: "old-name",
			});
			insertMemory(db, historicalSession, {
				originDeviceId: "source-device",
				project: "old-name",
			});
			const discoveredSession = insertSession(db, {
				cwd,
				gitBranch: null,
				gitRemote: null,
				project: "old-name",
			});
			db.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?").run(
				toJson({ [REPOSITORY_IDENTITY_METADATA_KEY]: repositoryIdentity }),
				discoveredSession,
			);
			insertMemory(db, discoveredSession, {
				originDeviceId: "source-device",
				project: "old-name",
			});

			expect(
				reassignProjectScopeInventoryProject(db, {
					deviceId: "source-device",
					project: "new-name",
					workspaceIdentity: repositoryIdentity,
				}),
			).toMatchObject({
				moved_memory_count: 2,
				moved_session_count: 2,
				previous_projects: ["old-name"],
			});
			expect(db.prepare("SELECT DISTINCT project FROM sessions").pluck().all()).toEqual([
				"new-name",
			]);
			expect(db.prepare("SELECT DISTINCT project FROM memory_items").pluck().all()).toEqual([
				"new-name",
			]);
		} finally {
			db.close();
		}
	});
});

describe("device-local Space name", () => {
	let db: InstanceType<typeof Database>;
	let configDir: string;

	function useConfig(config: Record<string, unknown>): void {
		const path = join(configDir, "config.json");
		writeFileSync(path, JSON.stringify(config));
		vi.stubEnv("CODEMEM_CONFIG", path);
		for (const name of ["URL", "GROUP", "GROUPS"])
			vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${name}`, undefined);
	}

	function arrangeConflictingRepositoryMappings(): string {
		const repository = "https://git.example.invalid/exampleco/conflict.git";
		for (const [scopeId, cwd, startedAt] of [
			["conflict-a", "/workspace/conflict-main", "2026-09-22T00:00:00.000Z"],
			["conflict-b", "/workspace/conflict-worktree", "2026-09-23T00:00:00.000Z"],
		]) {
			db.prepare(
				`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch,
					status, created_at, updated_at)
				 VALUES (?, ?, 'team', 'coordinator', 1, 'active', ?, ?)`,
			).run(scopeId, scopeId, startedAt, startedAt);
			db.prepare(
				`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
					priority, source, created_at, updated_at)
				 VALUES (NULL, ?, ?, 10, 'user', ?, ?)`,
			).run(cwd, scopeId, startedAt, startedAt);
			db.prepare(
				"INSERT INTO sessions(started_at, cwd, project, metadata_json) VALUES (?, ?, ?, ?)",
			).run(
				startedAt,
				cwd,
				"conflict",
				JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository }),
			);
		}
		return repository;
	}

	function warningMessage(workspaceIdentity: string, code: string): string | undefined {
		return listProjectScopeCandidates(db, { limit: null })
			.find((project) => project.workspace_identity === workspaceIdentity)
			?.guardrail_warnings.find((warning) => warning.code === code)?.message;
	}

	beforeEach(() => {
		configDir = mkdtempSync(join(tmpdir(), "codemem-local-space-name-"));
		useConfig({});
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
		vi.unstubAllEnvs();
		rmSync(configDir, { recursive: true, force: true });
	});

	const localLabel = () =>
		listSharingDomainSettingsScopes(db).find((scope) => scope.scope_id === LOCAL_DEFAULT_SCOPE_ID)
			?.label;

	it("lists the device-local Space as Paired devices without a coordinator", () => {
		expect(localLabel()).toBe("Paired devices");
	});

	it("lists the device-local Space as This device only with a coordinator", () => {
		useConfig({ sync_coordinator_url: "https://coordinator.example.test" });

		expect(localLabel()).toBe("This device only");
	});

	it.each([
		[
			"without a coordinator",
			{},
			"No Space matches this project, so future memories go to your paired devices until you assign a Space.",
		],
		[
			"with a coordinator",
			{ sync_coordinator_group: "fixture-group" },
			"No Space matches this project, so future memories stay on this device until you assign a Space.",
		],
	])("tells an unmapped Project %s where its memories go", (_state, config, message) => {
		useConfig(config);
		insertMemory(db, insertSession(db));

		expect(
			warningMessage("https://git.example.invalid/exampleco/api.git", "unknown_project_local_only"),
		).toBe(message);
	});

	it.each([
		[
			"without a coordinator",
			{},
			"Repository worktrees resolve to conflicting Spaces. Memories go to your paired devices until the mappings agree.",
		],
		[
			"with a coordinator",
			{ sync_coordinator_group: "fixture-group" },
			"Repository worktrees resolve to conflicting Spaces. Memories stay on this device until the mappings agree.",
		],
	])("tells conflicting worktree mappings %s where memories go", (_state, config, message) => {
		useConfig(config);
		const repository = arrangeConflictingRepositoryMappings();

		expect(warningMessage(repository, "conflicting_repository_mappings")).toBe(message);
	});
});

describe("Save Space and memories written before sync was set up", () => {
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});
	afterEach(() => {
		db.close();
	});

	it("claims a memory written before this device had a sync id when Save Space moves it", () => {
		insertScope(db, { scopeId: "acme-work", label: "Acme Work" });
		const session = insertSession(db, {
			cwd: "/workspace/work/exampleco/api",
			gitRemote: "https://git.example.invalid/exampleco/api.git",
			project: "api",
		});
		const memoryId = insertMemory(db, session, {
			importKey: "key:early-api",
			originDeviceId: null,
			project: "api",
			scopeId: LOCAL_DEFAULT_SCOPE_ID,
		});

		upsertProjectScopeSettingsMapping(db, {
			deviceId: "source-device",
			workspace_identity: "https://git.example.invalid/exampleco/api.git",
			project_pattern: "api",
			scope_id: "acme-work",
		});

		expect(
			db.prepare("SELECT origin_device_id, scope_id FROM memory_items WHERE id = ?").get(memoryId),
		).toEqual({ origin_device_id: "source-device", scope_id: "acme-work" });
		const upsert = db
			.prepare(
				"SELECT payload_json FROM replication_ops WHERE entity_id = ? AND op_type = 'upsert'",
			)
			.pluck()
			.get("key:early-api") as string;
		expect(JSON.parse(upsert)).toMatchObject({ origin_device_id: "source-device" });
	});
});
