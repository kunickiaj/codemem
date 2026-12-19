import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, initTestSchema, MemoryStore, readCodememConfigFile } from "@codemem/core";
import type { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	enrollFixtureSigningKey,
	refreshManagedScopeFixture,
} from "../../core/src/managed-scope-test-fixtures.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "../../core/src/project.js";
import { createApp } from "./index.js";
import { VIEWER_NETWORK_ADMIN_ENV } from "./network-admin-guard.js";
import { SPACE_PLACEMENT_PATH } from "./routes/space-placement.js";

const DEVICE = "fixture-device";
const COORDINATOR = "https://coordinator.example.test";
const GROUP = "fixture-group";
const VISIBLE = "fixture-visible-scope";
const EMPTY = "fixture-empty-scope";
const HIDDEN = "fixture-hidden-scope";
const REPO = "https://git.example.test/org/ledger.git";
const TIME = "2026-12-01T00:00:00.000Z";
const HOST = "127.0.0.1:38888";
const UNAVAILABLE = { error: "space_placement_unavailable" };
const NO_PLACEMENT = {
	spaces: [],
	localLabel: "Paired devices",
	localProjects: [],
	reviewProjects: [],
};

let directory: string;
let keysDir: string;
let store: MemoryStore;
let publicKey: string;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-viewer-placement-"));
	keysDir = join(directory, "keys");
	const config = join(directory, "config.json");
	writeFileSync(config, "{}\n", { mode: 0o600 });
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubEnv("CODEMEM_DEVICE_ID", undefined);
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, undefined);
	writeFileSync(join(directory, "index.html"), "<title>Fixture Viewer</title>");
	vi.stubEnv("CODEMEM_VIEWER_STATIC_DIR", directory);
	vi.stubGlobal(
		"fetch",
		vi.fn(() => {
			throw new Error("Unexpected network request");
		}),
	);
	expect(readCodememConfigFile()).toEqual({});

	const dbPath = join(directory, "memory.sqlite");
	const db = connect(dbPath);
	try {
		initTestSchema(db);
		addScope(db, VISIBLE, "North");
		addScope(db, EMPTY, "Empty");
		publicKey = await refreshManagedScopeFixture(db, {
			keysDir,
			deviceId: DEVICE,
			scopeIds: [VISIBLE, EMPTY],
			now: new Date(TIME),
		});
	} finally {
		db.close();
	}
	store = new MemoryStore(dbPath, { keysDir });
	expect(store.deviceId).toBe(DEVICE);
});

afterEach(async () => {
	await store?.closeAsync();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(directory, { recursive: true, force: true });
});

function addScope(db: MemoryStore["db"], id: string, label: string) {
	db.prepare(
		`INSERT INTO replication_scopes
		 (scope_id, label, kind, authority_type, coordinator_id, group_id, created_at, updated_at)
		 VALUES (?, ?, 'team', 'coordinator', ?, ?, ?, ?)`,
	).run(id, label, COORDINATOR, GROUP, TIME, TIME);
}

function addMemory(scopeId: string, name: string, repository: string | null = REPO) {
	const metadata = repository
		? JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository })
		: null;
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, project, cwd, metadata_json) VALUES (?, ?, ?, ?)")
		.run(TIME, name, "/private/checkout/path", metadata);
	store.db
		.prepare(
			`INSERT INTO memory_items
		 (session_id, scope_id, kind, title, body_text, created_at, updated_at, visibility)
		 VALUES (?, ?, 'discovery', 'Hidden memory title', 'Hidden memory body', ?, ?, 'shared')`,
		)
		.run(session.lastInsertRowid, scopeId, TIME, TIME);
}

function disposableViewer({ network = false } = {}) {
	const host = network ? "0.0.0.0" : "127.0.0.1";
	const getStore = vi.fn(() => store);
	const app = createApp({
		storeFactory: getStore,
		viewerAuthority: { getListenerAddress: () => ({ host, address: host, port: 38888 }) },
	});
	return { app, getStore };
}

function keySnapshot() {
	return readdirSync(keysDir)
		.sort()
		.map((name) => [
			name,
			createHash("sha256")
				.update(readFileSync(join(keysDir, name)))
				.digest("hex"),
		]);
}

async function readWithoutWrites(
	app: Hono,
	suffix = "",
	headers: Record<string, string> = { Host: HOST },
) {
	const before = store.db.serialize();
	const keysBefore = keySnapshot();
	store.db.pragma("query_only = ON");
	try {
		const response = await app.request(`http://${HOST}${SPACE_PLACEMENT_PATH}${suffix}`, {
			headers,
		});
		expect(store.db.serialize().equals(before)).toBe(true);
		expect(keySnapshot()).toEqual(keysBefore);
		expect(globalThis.fetch).not.toHaveBeenCalled();
		return response;
	} finally {
		store.db.pragma("query_only = OFF");
	}
}

const thisDevice = { id: DEVICE, name: "This device", thisDevice: true };

it("lists this device's Spaces with devices and Projects, ignoring caller-supplied identity and filters", async () => {
	addMemory(VISIBLE, "Ledger");
	expect(store.scopeResolutionDeviceContext().loadExpectedPublicKey?.()).toBe(publicKey);
	const { app } = disposableViewer();
	const before = await readWithoutWrites(app);
	expect(before.status).toBe(200);
	const expected = await before.json();
	expect(expected).toEqual({
		spaces: [
			{ id: EMPTY, label: "Empty", devices: [thisDevice], projects: [] },
			{
				id: VISIBLE,
				label: "North",
				devices: [thisDevice],
				projects: [{ id: "Ledger", label: "Ledger", memoryCount: 1 }],
			},
		],
		localLabel: "Paired devices",
		localProjects: [],
		reviewProjects: [],
	});

	addScope(store.db, HIDDEN, "Hidden Space");
	addMemory(HIDDEN, "A Hidden Alias");
	const query = new URLSearchParams({
		deviceId: "other-device",
		expectedPublicKey: publicKey,
		scope_id: HIDDEN,
	});
	const requested = await readWithoutWrites(app, `?${query}`, {
		Host: HOST,
		"X-Codemem-Device-Id": "other-device",
		"X-Codemem-Scope-Id": HIDDEN,
	});
	expect(requested.status).toBe(200);
	expect(requested.headers.get("Cache-Control")).toBe("no-store");
	expect(await requested.json()).toEqual(expected);
});

it.each(["wrong key", "missing key", "missing proof"] as const)(
	"lists no Spaces when membership cannot be proven (%s)",
	async (failure) => {
		addMemory(VISIBLE, "Ledger");
		if (failure === "wrong key") {
			const other = connect(":memory:");
			const otherKeys = join(directory, "other-keys");
			try {
				initTestSchema(other);
				enrollFixtureSigningKey(other, otherKeys, "other-device");
				writeFileSync(join(keysDir, "device.key"), readFileSync(join(otherKeys, "device.key")));
			} finally {
				other.close();
			}
		}
		if (failure === "missing key") rmSync(join(keysDir, "device.key"));
		if (failure === "missing proof")
			store.db.exec("DELETE FROM scope_membership_authorization_evidence");

		const response = await readWithoutWrites(disposableViewer().app);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(NO_PLACEMENT);
	},
);

it("reports unavailable without details when the read fails", async () => {
	store.db.exec("ALTER TABLE sessions RENAME TO unavailable_sessions");

	const response = await readWithoutWrites(disposableViewer().app);

	expect(response.status).toBe(503);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual(UNAVAILABLE);
});

it("applies the Viewer's normal Host checks before reading the store", async () => {
	const { app, getStore } = disposableViewer();
	expect((await readWithoutWrites(app, "", {})).status).toBe(403);
	expect((await readWithoutWrites(app, "", { Host: "example.test" })).status).toBe(403);
	expect(getStore).not.toHaveBeenCalled();

	const response = await readWithoutWrites(app, "", { Host: HOST, Origin: "https://example.test" });
	expect(response.status).toBe(200);
	expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
});
