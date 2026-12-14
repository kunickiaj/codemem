import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { refreshManagedScopeFixture } from "./managed-scope-test-fixtures.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { resolveVisibleScopeIds } from "./scope-visibility.js";
import { readSpacePlacementPanel } from "./space-placement-projection.js";
import { initTestSchema } from "./test-utils.js";

const DEVICE = "placement-device";
const FIRST = "scope-first";
const SECOND = "scope-second";
const EMPTY = "scope-empty";
const HIDDEN = "scope-hidden";
const REPO = "https://git.example.test/org/repo.git";
const TIME = "2026-12-01T00:00:00.000Z";
const NO_SPACES = { spaces: [], localProjects: [], reviewProjects: [] };
const HASH = /^[0-9a-f]{64}$/u;

let db: Database.Database;
let keysDir: string;

beforeEach(() => {
	keysDir = mkdtempSync(join(tmpdir(), "codemem-placement-test-"));
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => {
	db.close();
	rmSync(keysDir, { recursive: true, force: true });
});

function scope(id: string, label: string, kind = "team"): void {
	db.prepare(
		`INSERT OR REPLACE INTO replication_scopes
		 (scope_id, label, kind, authority_type, coordinator_id, group_id, created_at, updated_at)
		 VALUES (?, ?, ?, 'coordinator', 'https://coordinator.example.test', 'fixture-group', ?, ?)`,
	).run(id, label, kind, TIME, TIME);
}

function grant(scopeIds: string[]): Promise<string> {
	return refreshManagedScopeFixture(db, {
		keysDir,
		deviceId: DEVICE,
		scopeIds,
		now: new Date(TIME),
	});
}

function sharedMemory(
	scopeId: string,
	name: string | null,
	options: { repository?: string | null; toolVersion?: string } = {},
): void {
	const { repository = REPO, toolVersion = "test" } = options;
	const metadata = repository
		? JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository })
		: null;
	const session = db
		.prepare(
			"INSERT INTO sessions(started_at, project, metadata_json, tool_version) VALUES (?, ?, ?, ?)",
		)
		.run(TIME, name, metadata, toolVersion);
	db.prepare(
		`INSERT INTO memory_items
		 (session_id, scope_id, kind, title, body_text, created_at, updated_at, visibility)
		 VALUES (?, ?, 'discovery', 'Fixture', 'Fixture', ?, ?, 'shared')`,
	).run(session.lastInsertRowid, scopeId, TIME, TIME);
}

it("checks the actual runtime key and denies a current membership without retained proof", async () => {
	scope(FIRST, "North");
	const expectedPublicKey = await grant([FIRST]);
	sharedMemory(FIRST, "Ledger");

	expect(readSpacePlacementPanel(db, { deviceId: DEVICE, expectedPublicKey }).spaces).toHaveLength(
		1,
	);
	const loadExpectedPublicKey = vi.fn(() => expectedPublicKey);
	expect(
		readSpacePlacementPanel(db, { deviceId: DEVICE, loadExpectedPublicKey }).spaces,
	).toHaveLength(1);
	expect(loadExpectedPublicKey).toHaveBeenCalledOnce();
	expect(readSpacePlacementPanel(db, { deviceId: DEVICE })).toEqual(NO_SPACES);
	expect(
		readSpacePlacementPanel(db, { deviceId: DEVICE, expectedPublicKey: CANONICAL_PUBLIC_KEY }),
	).toEqual(NO_SPACES);

	db.exec("DELETE FROM scope_membership_authorization_evidence");
	const membership = db
		.prepare("SELECT status FROM scope_memberships WHERE scope_id = ?")
		.pluck()
		.get(FIRST);
	expect(membership).toBe("active");
	expect(readSpacePlacementPanel(db, { deviceId: DEVICE, expectedPublicKey })).toEqual(NO_SPACES);
});

it("projects verified active Spaces, distinguishes an empty Space, and excludes other scope kinds", async () => {
	scope(FIRST, "North", "team");
	scope(EMPTY, "Empty", "team_default");
	const excluded = [
		["scope-managed", "managed_project"],
		["scope-personal", "personal"],
		["scope-system", "system"],
		["scope-future", "future"],
		["personal:fixture", "team"],
		["managed-project:fixture", "team"],
		["local-default", "team"],
		["legacy-shared-review", "team"],
		["scope-archived", "user"],
	] as const;
	for (const [id, kind] of excluded) scope(id, "Excluded", kind);
	const expectedPublicKey = await grant([FIRST, EMPTY, ...excluded.map(([id]) => id)]);
	db.prepare("UPDATE replication_scopes SET status = 'archived' WHERE scope_id = ?").run(
		"scope-archived",
	);
	sharedMemory(FIRST, "Ledger");
	for (const [id] of excluded) sharedMemory(id, "Excluded Project");

	const runtime = { deviceId: DEVICE, expectedPublicKey };
	const visibleBeforeProjection = resolveVisibleScopeIds(db, DEVICE, runtime);
	expect(visibleBeforeProjection).toContain("scope-managed");
	expect(visibleBeforeProjection).toContain("scope-personal");
	expect(visibleBeforeProjection).toContain("scope-system");
	expect(readSpacePlacementPanel(db, runtime)).toEqual({
		spaces: [
			{
				id: expect.stringMatching(HASH),
				label: "Empty",
				placementEvidence: "complete",
				projects: [],
			},
			{
				id: expect.stringMatching(HASH),
				label: "North",
				placementEvidence: "complete",
				projects: [{ id: expect.stringMatching(HASH), label: "Ledger", memoryCount: 1 }],
			},
		],
		localProjects: [],
		reviewProjects: [],
	});
});

it("does not expose hidden placements and adds one Review entry for a verified split", async () => {
	scope(FIRST, "North");
	scope(SECOND, "/private/unsafe-label", "org");
	const expectedPublicKey = await grant([FIRST, SECOND]);
	const runtime = { deviceId: DEVICE, expectedPublicKey };
	sharedMemory(FIRST, "Ledger");
	const before = readSpacePlacementPanel(db, runtime);

	scope(HIDDEN, "Hidden Scope");
	sharedMemory(HIDDEN, "Hidden Alias");
	sharedMemory(HIDDEN, "Hidden Project", { repository: "https://git.example.test/hidden.git" });
	expect(readSpacePlacementPanel(db, runtime)).toEqual(before);

	sharedMemory(SECOND, "Renamed Ledger");
	const panel = readSpacePlacementPanel(db, runtime);
	const project = panel.spaces.find(({ label }) => label === "North")?.projects[0];
	expect(project).toEqual({ id: expect.stringMatching(HASH), label: "Ledger", memoryCount: 1 });
	expect(panel.spaces.find(({ label }) => label === "Unnamed Space")?.projects).toEqual([project]);
	expect(panel.reviewProjects).toEqual([{ id: project?.id, label: "Ledger" }]);
});

it.each([
	["unknown identity", { repository: null }],
	["received memory", { toolVersion: "sync_replication" }],
])("withholds partial totals when a verified Space holds an %s", async (_reason, options) => {
	scope(FIRST, "North");
	scope(SECOND, "South");
	const expectedPublicKey = await grant([FIRST, SECOND]);
	sharedMemory(FIRST, "Ledger");
	sharedMemory(FIRST, "Ledger", options);
	sharedMemory(SECOND, "Ledger");

	db.pragma("query_only = ON");
	const before = db.serialize();
	const { spaces } = readSpacePlacementPanel(db, { deviceId: DEVICE, expectedPublicKey });

	expect(spaces.map(({ label, projects }) => [label, projects[0]?.memoryCount])).toEqual([
		["North", null],
		["South", 1],
	]);
	expect(db.serialize().equals(before)).toBe(true);
});

it("does not fabricate a Project from unprojected memories or use a binding ID as a label", async () => {
	scope(FIRST, "fixture-group", "client");
	const expectedPublicKey = await grant([FIRST]);
	sharedMemory(FIRST, null);

	expect(readSpacePlacementPanel(db, { deviceId: DEVICE, expectedPublicKey })).toEqual({
		spaces: [
			{
				id: expect.stringMatching(HASH),
				label: "Unnamed Space",
				placementEvidence: "incomplete",
				projects: [],
			},
		],
		localProjects: [],
		reviewProjects: [],
	});
});
