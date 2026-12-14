import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { readVerifiedSpacePlacement } from "./space-placement-source.test-support.js";

const SPACE_A = "scope-alpha";
const SPACE_B = "scope-beta";
const HIDDEN = "scope-hidden";
const REPO = "https://git.example.test/org/repo.git";

let db: Database.Database;

beforeEach(() => {
	db = new Database(":memory:");
	db.exec(`
		CREATE TABLE sessions (
			id INTEGER PRIMARY KEY, cwd TEXT, project TEXT, git_remote TEXT,
			metadata_json TEXT, user TEXT, tool_version TEXT
		);
		CREATE TABLE memory_items (
			id INTEGER PRIMARY KEY, session_id INTEGER, scope_id TEXT, project TEXT,
			active INTEGER, deleted_at TEXT, visibility TEXT
		);
		CREATE INDEX idx_memory_items_scope_visibility_created
			ON memory_items(scope_id, visibility);`);
});

afterEach(() => {
	db.close();
});

interface SessionOptions {
	cwd?: string;
	project?: string;
	repository?: string;
	remote?: string;
	toolVersion?: string;
}

function session(id: number, options: SessionOptions = {}): void {
	const { cwd, project, repository, remote, toolVersion } = options;
	db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, NULL, ?)").run(
		id,
		cwd ?? null,
		project ?? null,
		remote ?? null,
		repository ? JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository }) : null,
		toolVersion ?? null,
	);
}

interface MemoryOptions {
	project?: string;
	active?: number;
	deletedAt?: string;
	visibility?: string;
}

function memory(scopeId: string, sessionId: number, options: MemoryOptions = {}): void {
	db.prepare(
		`INSERT INTO memory_items(session_id, scope_id, project, active, deleted_at, visibility)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	).run(
		sessionId,
		scopeId,
		options.project ?? null,
		options.active ?? 1,
		options.deletedAt ?? null,
		options.visibility ?? "shared",
	);
}

it("tracks different observed names for one recorded repository across verified Spaces", () => {
	session(1, { repository: ` ${REPO}/ `, project: "Old name" });
	session(2, { remote: REPO, project: "Session name" });
	memory(SPACE_A, 1);
	memory(SPACE_A, 1);
	memory(SPACE_B, 2, { project: "New name" });

	const projects = readVerifiedSpacePlacement(db, new Set([SPACE_A, SPACE_B]));

	expect(projects).toEqual([
		{
			projectId: expect.stringMatching(/^[0-9a-f]{64}$/),
			placements: expect.arrayContaining([
				{
					spaceId: expect.stringMatching(/^[0-9a-f]{64}$/),
					memoryCount: 2,
					observedLabels: ["Old name"],
				},
				{
					spaceId: expect.stringMatching(/^[0-9a-f]{64}$/),
					memoryCount: 1,
					observedLabels: ["New name"],
				},
			]),
		},
	]);
	expect(new Set(projects[0]?.placements.map(({ spaceId }) => spaceId)).size).toBe(2);
});

it("keeps identical names from distinct repositories separate", () => {
	session(1, { repository: REPO, project: "API" });
	session(2, { repository: "https://git.example.test/other/repo.git", project: "API" });
	memory(SPACE_A, 1);
	memory(SPACE_A, 2);

	const projects = readVerifiedSpacePlacement(db, new Set([SPACE_A]));

	expect(new Set(projects.map(({ projectId }) => projectId)).size).toBe(2);
	expect(projects.map(({ placements }) => placements[0]?.observedLabels)).toEqual([
		["API"],
		["API"],
	]);
});

it("does not let unverified or system scopes contribute rows, labels, or checkout aliases", () => {
	session(1, { repository: REPO, project: "Visible" });
	session(2, { cwd: "/checkouts/unknown", project: "Unknown" });
	memory(SPACE_A, 1);
	memory(SPACE_A, 2);
	const verified = new Set([SPACE_A, "local-default", "legacy-shared-review"]);
	const before = readVerifiedSpacePlacement(db, verified);

	session(3, { cwd: "/checkouts/unknown", repository: REPO, project: "Hidden alias" });
	session(4, { repository: "/hidden/repository", project: "Hidden project" });
	memory(HIDDEN, 3);
	memory(HIDDEN, 4);
	memory("local-default", 3);
	memory("legacy-shared-review", 4);

	expect(readVerifiedSpacePlacement(db, verified)).toEqual(before);
	expect(before.flatMap(({ placements }) => placements)).toEqual([
		{ spaceId: expect.any(String), memoryCount: 1, observedLabels: ["Visible"] },
	]);
});

it("counts only active, undeleted, shared rows for named Projects outside synthetic sync sessions", () => {
	session(1, { repository: REPO, project: "API" });
	session(2, { repository: REPO });
	session(3, { repository: REPO, project: "Received", toolVersion: "sync_replication" });
	session(4, { repository: REPO, project: "Snapshot", cwd: "__sync_bootstrap__:API" });
	memory(SPACE_A, 1);
	memory(SPACE_A, 1, { active: 0, project: "Inactive" });
	memory(SPACE_A, 1, { deletedAt: "2026-01-01", project: "Deleted" });
	memory(SPACE_A, 1, { visibility: "private", project: "Private" });
	memory(SPACE_A, 2);
	memory(SPACE_A, 3);
	memory(SPACE_A, 4);
	memory(SPACE_A, 99, { project: "Missing session" });

	expect(readVerifiedSpacePlacement(db, new Set([SPACE_A]))[0]?.placements).toEqual([
		{ spaceId: expect.any(String), memoryCount: 1, observedLabels: ["API"] },
	]);
});

it("can run with SQLite writes disabled and does not change the database", () => {
	session(1, { repository: "/repositories/example", project: "/repositories/example" });
	memory(SPACE_A, 1);
	db.pragma("query_only = ON");
	const before = db.serialize();

	expect(readVerifiedSpacePlacement(db, new Set([SPACE_A]))).toEqual([
		{
			projectId: expect.stringMatching(/^[0-9a-f]{64}$/),
			placements: [{ spaceId: expect.any(String), memoryCount: 1, observedLabels: [] }],
		},
	]);
	expect(db.serialize().equals(before)).toBe(true);
});

it("returns no evidence when the verified set is empty", () => {
	session(1, { repository: REPO, project: "API" });
	memory(SPACE_A, 1);

	expect(readVerifiedSpacePlacement(db, new Set())).toEqual([]);
});
