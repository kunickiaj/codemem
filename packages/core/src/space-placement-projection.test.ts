import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { refreshManagedScopeFixture } from "./managed-scope-test-fixtures.js";
import { resolveVisibleScopeIds } from "./scope-visibility.js";
import { readSpacePlacementPanel } from "./space-placement-projection.js";
import { initTestSchema } from "./test-utils.js";

const DEVICE = "placement-device";
const PEER = "peer-device";
const FIRST = "personal";
const SECOND = "scope-second";
const TIME = "2026-12-01T00:00:00.000Z";
const NO_SPACES = {
	spaces: [],
	localLabel: "Paired devices",
	localProjects: [],
	reviewProjects: [],
};

let db: Database.Database;
let keysDir: string;

beforeEach(() => {
	keysDir = mkdtempSync(join(tmpdir(), "codemem-placement-test-"));
	useConfig({});
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => {
	vi.unstubAllEnvs();
	db.close();
	rmSync(keysDir, { recursive: true, force: true });
});

function useConfig(config: Record<string, unknown>): void {
	const path = join(keysDir, "config.json");
	writeFileSync(path, JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", path);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", undefined);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUP", undefined);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", undefined);
}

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

function member(scopeId: string, deviceId: string, status = "active"): void {
	db.prepare(
		`INSERT INTO scope_memberships (scope_id, device_id, role, status, membership_epoch, updated_at)
		 VALUES (?, ?, 'member', ?, 0, ?)`,
	).run(scopeId, deviceId, status, TIME);
}

function peer(deviceId: string, name: string): void {
	db.prepare("INSERT INTO sync_peers (peer_device_id, name, created_at) VALUES (?, ?, ?)").run(
		deviceId,
		name,
		TIME,
	);
}

function memory(
	scopeId: string,
	project: string | null,
	{ visibility = "shared", active = 1 }: { visibility?: string; active?: number } = {},
): void {
	const session = db
		.prepare("INSERT INTO sessions(started_at, project) VALUES (?, ?)")
		.run(TIME, project);
	db.prepare(
		`INSERT INTO memory_items
		 (session_id, scope_id, kind, title, body_text, created_at, updated_at, visibility, active)
		 VALUES (?, ?, 'discovery', 'Fixture', 'Fixture', ?, ?, ?, ?)`,
	).run(session.lastInsertRowid, scopeId, TIME, TIME, visibility, active);
}

it("lists only Spaces whose membership this device can prove", async () => {
	scope(FIRST, "Personal Projects");
	const expectedPublicKey = await grant([FIRST]);

	expect(readSpacePlacementPanel(db, { deviceId: DEVICE, expectedPublicKey }).spaces).toHaveLength(
		1,
	);
	expect(readSpacePlacementPanel(db, { deviceId: DEVICE })).toEqual(NO_SPACES);
	expect(
		readSpacePlacementPanel(db, { deviceId: DEVICE, expectedPublicKey: CANONICAL_PUBLIC_KEY }),
	).toEqual(NO_SPACES);
});

it("shows each Space's name, active devices and shared memories by Project", async () => {
	scope(FIRST, "Personal Projects");
	scope(SECOND, "My Devices", "team_default");
	const expectedPublicKey = await grant([FIRST, SECOND]);
	peer(PEER, "pi4");
	member(FIRST, PEER);
	member(SECOND, PEER, "revoked");
	member(SECOND, "unnamed-device-id");
	memory(FIRST, "/home/me/work/btha");
	memory(FIRST, "btha");
	memory(FIRST, "btha", { visibility: "private" });
	memory(FIRST, "btha", { active: 0 });
	memory(FIRST, null);
	memory(SECOND, "chezmoi");

	expect(readSpacePlacementPanel(db, { deviceId: DEVICE, expectedPublicKey })).toEqual({
		spaces: [
			{
				id: SECOND,
				label: "My Devices",
				devices: [
					{ id: DEVICE, name: "This device", thisDevice: true },
					{ id: "unnamed-device-id", name: "Device unnamed-", thisDevice: false },
				],
				projects: [{ id: "chezmoi", label: "chezmoi", memoryCount: 1 }],
			},
			{
				// A label that contains the Space's own ID is shown as is.
				id: FIRST,
				label: "Personal Projects",
				devices: [
					{ id: DEVICE, name: "This device", thisDevice: true },
					{ id: PEER, name: "pi4", thisDevice: false },
				],
				projects: [
					{ id: "btha", label: "btha", memoryCount: 2 },
					{ id: "No Project", label: "No Project", memoryCount: 1 },
				],
			},
		],
		localLabel: "Paired devices",
		localProjects: [],
		reviewProjects: [],
	});
});

it("lists Projects split across Spaces and Projects kept on this device", async () => {
	scope(FIRST, "Personal Projects");
	scope(SECOND, "My Devices");
	const expectedPublicKey = await grant([FIRST, SECOND]);
	memory(FIRST, "chezmoi");
	memory(SECOND, "chezmoi");
	memory(FIRST, null);
	memory(SECOND, null);
	memory("local-default", "sketchbook");

	const panel = readSpacePlacementPanel(db, { deviceId: DEVICE, expectedPublicKey });
	expect(panel.reviewProjects).toEqual([{ id: "chezmoi", label: "chezmoi" }]);
	expect(panel.localProjects).toEqual([{ id: "sketchbook", label: "sketchbook", memoryCount: 1 }]);
});

it.each([
	[
		"without a coordinator, only shared memories, which paired devices receive",
		{},
		[{ id: "sketchbook", label: "sketchbook", memoryCount: 2 }],
	],
	[
		"with a coordinator, every memory, since all stay on this device",
		{ sync_coordinator_group: "fixture-group" },
		[
			{ id: "diary", label: "diary", memoryCount: 1 },
			{ id: "sketchbook", label: "sketchbook", memoryCount: 3 },
		],
	],
])("counts the device-local Space's memories %s", (_state, config, expected) => {
	useConfig(config);
	memory("local-default", "sketchbook");
	memory("local-default", "sketchbook");
	memory("local-default", "sketchbook", { visibility: "private" });
	memory("local-default", "diary", { visibility: "private" });

	expect(readSpacePlacementPanel(db, { deviceId: DEVICE }).localProjects).toEqual(expected);
});

it("names the device-local Space for who receives it", () => {
	expect(readSpacePlacementPanel(db, { deviceId: DEVICE }).localLabel).toBe("Paired devices");
	useConfig({ sync_coordinator_url: "https://coordinator.example.test" });
	expect(readSpacePlacementPanel(db, { deviceId: DEVICE }).localLabel).toBe("This device only");
});

it("leaves out scopes that are not Spaces", async () => {
	scope(FIRST, "Personal Projects");
	const excluded = [
		["scope-managed", "managed_project"],
		["scope-system", "system"],
		["personal:fixture", "team"],
		["managed-project:fixture", "team"],
		["local-default", "team"],
		["legacy-shared-review", "team"],
		["scope-archived", "user"],
	] as const;
	for (const [id, kind] of excluded) scope(id, "Excluded", kind);
	const expectedPublicKey = await grant([FIRST, ...excluded.map(([id]) => id)]);
	db.prepare("UPDATE replication_scopes SET status = 'archived' WHERE scope_id = ?").run(
		"scope-archived",
	);
	const runtime = { deviceId: DEVICE, expectedPublicKey };
	expect(resolveVisibleScopeIds(db, DEVICE, runtime)).toContain("scope-managed");

	expect(readSpacePlacementPanel(db, runtime).spaces.map((space) => space.id)).toEqual([FIRST]);
});
