import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markCoordinatorManaged } from "./coordinator-free-attestation.js";
import { coordinatorJoinPairedPreview } from "./coordinator-join-paired-preview.js";
import { addReadableTestSpace } from "./project-space-test-fixtures.js";
import { writeBefore } from "./space-denial-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { setPeerProjectFilter } from "./sync-discovery.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";
import { initTestSchema } from "./test-utils.js";

const LAPTOP_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILaptopFixtureKeyNotARealKey00000000000000";
const STUDIO_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIStudioFixtureKeyNotARealKey00000000000000";
const TABLET_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITabletFixtureKeyNotARealKey00000000000000";

let directory: string;
let store: MemoryStore;
let local: string;
let keysDir: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "coordinator-join-preview-"));
	keysDir = join(directory, "keys");
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", undefined);
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", undefined);
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", undefined);
	const db = new Database(join(directory, "mem.sqlite"));
	initTestSchema(db);
	[local] = ensureDeviceIdentity(db, { keysDir });
	db.close();
	store = new MemoryStore(join(directory, "mem.sqlite"));
});

afterEach(() => {
	store.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function pair(deviceId: string, key: string, name: string) {
	updatePeerAddresses(store.db, deviceId, ["127.0.0.1:7337"], {
		pinnedFingerprint: fingerprintPublicKey(key),
		publicKey: key,
		replaceTrust: true,
	});
	store.db.prepare("UPDATE sync_peers SET name = ? WHERE peer_device_id = ?").run(name, deviceId);
}

let note = 0;

function remember(project: string, visibility: "shared" | "private" = "shared") {
	note += 1;
	const session = store.startSession({ cwd: directory, project });
	const title = `${project} note ${note}`;
	return store.remember(session, "discovery", title, `${title} body`, 0.5, [], { visibility });
}

function preview(config: Record<string, unknown> = {}) {
	return coordinatorJoinPairedPreview(store.db, {
		localDeviceId: local,
		config,
		attestation: { keysDir },
		readContext: () => store.ownershipFilterContext(),
	});
}

describe("the Projects of a paired device", () => {
	it("names a Project only by the memory where another one of the session isn't readable", () => {
		pair("laptop-id", LAPTOP_KEY, "laptop");
		const labeled = remember("docs");
		remember("site");
		const { db } = store;
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				visibility, scope_id)
			SELECT session_id, kind, 'Hidden', 'body', 'now', 'now', 'shared', 'other-space'
			FROM memory_items`).run();
		const projects = () => preview().paired_devices[0]?.projects;
		db.exec("UPDATE memory_items SET project = NULL");
		expect(projects()).toEqual([{ project: null, memories: 2 }]);
		db.prepare("UPDATE memory_items SET project = 'docs' WHERE id = ?").run(labeled);
		expect(projects()).toEqual([
			{ project: null, memories: 1 },
			{ project: "docs", memories: 1 },
		]);
		// The filters still decide by the session's Project.
		setPeerProjectFilter(db, "laptop-id", { include: [], exclude: ["site"] });
		expect(projects()).toEqual([{ project: "docs", memories: 1 }]);
	});

	it("shows no Project name written after access ended", () => {
		pair("laptop-id", LAPTOP_KEY, "laptop");
		remember("docs");
		const { db } = store;
		db.exec("UPDATE memory_items SET project = NULL");
		addReadableTestSpace(db, "space-x");
		db.exec(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				visibility, scope_id)
			SELECT session_id, kind, 'Other', 'body', 'now', 'now', 'shared', 'space-x' FROM memory_items`);
		const written = writeBefore("AS session_shown", join(directory, "mem.sqlite"), (other) => {
			other.exec("DELETE FROM replication_scopes WHERE scope_id = 'space-x'");
			other.exec("UPDATE sessions SET project = 'later-name'");
		});
		expect(JSON.stringify(preview())).not.toContain("later-name");
		expect(written()).toBe(true);
		vi.restoreAllMocks();
		expect(preview().paired_devices[0]?.projects).toEqual([{ project: null, memories: 1 }]);
	});
});

describe("coordinatorJoinPairedPreview", () => {
	it("lists each paired device with the Projects and counts it would stop receiving", () => {
		// Arrange
		pair("laptop-id", LAPTOP_KEY, "laptop");
		remember("docs");
		remember("docs");
		remember("site");
		remember("site", "private");

		// Act
		const result = preview();

		// Assert: private memories never reach paired devices, so they aren't counted.
		expect(result).toEqual({
			paired_devices: [
				{
					device_id: "laptop-id",
					name: "laptop",
					memories: 3,
					projects: [
						{ project: "docs", memories: 2 },
						{ project: "site", memories: 1 },
					],
				},
			],
		});
	});

	it("leaves out imported and recovered memories, which no paired device gets", () => {
		pair("laptop-id", LAPTOP_KEY, "laptop");
		remember("docs");
		const imported = remember("docs");
		const recovered = remember("docs");
		const mark = store.db.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?");
		mark.run(JSON.stringify({ source: "export" }), imported);
		mark.run(JSON.stringify({ recovered_copy: true }), recovered);

		expect(preview().paired_devices[0]).toMatchObject({ memories: 1 });
	});

	it("counts only the Projects each device's Project filters let through", () => {
		// Arrange
		pair("laptop-id", LAPTOP_KEY, "laptop");
		pair("studio-id", STUDIO_KEY, "studio");
		setPeerProjectFilter(store.db, "studio-id", { include: null, exclude: ["site"] });
		remember("docs");
		remember("site");

		// Act
		const devices = preview().paired_devices;

		// Assert
		expect(devices.map((device) => [device.name, device.projects])).toEqual([
			[
				"laptop",
				[
					{ project: "docs", memories: 1 },
					{ project: "site", memories: 1 },
				],
			],
			["studio", [{ project: "docs", memories: 1 }]],
		]);
	});

	it("applies the global Project filters to a device without its own", () => {
		pair("laptop-id", LAPTOP_KEY, "laptop");
		remember("docs");
		remember("site");

		const devices = preview({ sync_projects_include: ["docs"] }).paired_devices;

		expect(devices[0]?.projects).toEqual([{ project: "docs", memories: 1 }]);
	});

	it("leaves out memories this device received from another device", () => {
		// Arrange
		pair("laptop-id", LAPTOP_KEY, "laptop");
		const id = remember("docs");
		store.db.prepare("UPDATE memory_items SET origin_device_id = 'studio-id' WHERE id = ?").run(id);

		// Act
		const [device] = preview().paired_devices;

		// Assert
		expect(device).toMatchObject({ memories: 0, projects: [] });
	});

	it("lists a paired device that has nothing to receive yet", () => {
		pair("laptop-id", LAPTOP_KEY, "laptop");

		expect(preview().paired_devices).toEqual([
			{ device_id: "laptop-id", name: "laptop", memories: 0, projects: [] },
		]);
	});

	it("leaves out a device whose key was never confirmed with sync pair", () => {
		// Arrange
		pair("laptop-id", LAPTOP_KEY, "laptop");
		store.db
			.prepare("UPDATE sync_peers SET explicit_pairing_fingerprint = NULL WHERE peer_device_id = ?")
			.run("laptop-id");
		remember("docs");

		// Act / Assert
		expect(preview()).toEqual({ paired_devices: [] });
	});

	it("leaves out a device found through a coordinator", () => {
		// Arrange
		pair("laptop-id", LAPTOP_KEY, "laptop");
		store.db
			.prepare(
				"UPDATE sync_peers SET discovered_via_group_id = 'docs-group' WHERE peer_device_id = ?",
			)
			.run("laptop-id");
		remember("docs");

		// Act / Assert
		expect(preview()).toEqual({ paired_devices: [] });
	});

	it.each([
		["a coordinator URL", { sync_coordinator_url: "https://coordinator.example.test" }],
		["a coordinator group", { sync_coordinator_group: "docs-group" }],
	])("is empty when the config already names %s", (_name, config) => {
		pair("laptop-id", LAPTOP_KEY, "laptop");
		remember("docs");

		expect(preview(config)).toEqual({ paired_devices: [] });
	});

	it("is empty when this store already used a coordinator", () => {
		// Arrange
		pair("laptop-id", LAPTOP_KEY, "laptop");
		remember("docs");
		markCoordinatorManaged(store.db, { keysDir });

		// Act / Assert
		expect(preview()).toEqual({ paired_devices: [] });
	});
});

describe("the join preview for a memory whose session names no Project", () => {
	it("goes by a memory's own Project when its session names none", () => {
		// Arrange
		pair("laptop-id", LAPTOP_KEY, "laptop");
		pair("studio-id", STUDIO_KEY, "studio");
		pair("tablet-id", TABLET_KEY, "tablet");
		setPeerProjectFilter(store.db, "studio-id", { include: null, exclude: ["site"] });
		setPeerProjectFilter(store.db, "tablet-id", { include: ["site"], exclude: null });
		remember("site");
		const id = remember("site");
		store.db
			.prepare(`UPDATE sessions SET project = NULL
				WHERE id = (SELECT session_id FROM memory_items WHERE id = ?)`)
			.run(id);
		store.db.prepare("UPDATE memory_items SET project = 'site' WHERE id = ?").run(id);

		// Act
		const devices = preview().paired_devices;

		// Assert: sync holds the second memory back from studio, and an include list holds back a
		// memory whose session names no Project.
		expect(devices.map((device) => [device.name, device.projects])).toEqual([
			["laptop", [{ project: "site", memories: 2 }]],
			["studio", []],
			["tablet", [{ project: "site", memories: 1 }]],
		]);
	});

	it("treats a session name of only whitespace as none, as sync does", () => {
		pair("laptop-id", LAPTOP_KEY, "laptop");
		remember("site");
		remember("tools");
		const id = remember("site");
		store.db
			.prepare(`UPDATE sessions SET project = char(9)
				WHERE id = (SELECT session_id FROM memory_items WHERE id = ?)`)
			.run(id);
		store.db.prepare("UPDATE memory_items SET project = 'site' WHERE id = ?").run(id);

		expect(preview().paired_devices[0]?.projects).toEqual([
			{ project: "site", memories: 2 },
			{ project: "tools", memories: 1 },
		]);
	});
});

describe("the join preview for a memory that names another Project than its session", () => {
	it("leaves it out, since sync sends it to no device", () => {
		pair("laptop-id", LAPTOP_KEY, "laptop");
		remember("site");
		const id = remember("site");
		store.db.prepare("UPDATE memory_items SET project = 'tools' WHERE id = ?").run(id);

		expect(preview().paired_devices[0]?.projects).toEqual([{ project: "site", memories: 1 }]);
	});
});
