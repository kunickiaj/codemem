import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect,
	coordinatorAdminRefusedHere,
	initTestSchema,
	MemoryStore,
	putRecipientPolicyDenyOverlay,
	readCodememConfigFile,
} from "@codemem/core";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	enrollFixtureSigningKey,
	refreshManagedScopeFixture,
} from "../../core/src/managed-scope-test-fixtures.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "../../core/src/project.js";
import { createApp } from "./index.js";
import { originGuard, preflightHandler } from "./middleware.js";
import { registerNetworkAdminGuard, VIEWER_NETWORK_ADMIN_ENV } from "./network-admin-guard.js";
import { spacePlacementGetHandler } from "./routes/space-placement.js";
import { installRecipientAccessChangeGate } from "./routes/sync.js";
import { TEAM_SETUP_ROUTE_PREFIX } from "./routes/team-setup.js";
import { type ViewerAuthorityOptions, viewerAuthorityGuard } from "./viewer-authority.js";

const DEVICE = "fixture-device";
const COORDINATOR = "https://coordinator.example.test";
const GROUP = "fixture-group";
const VISIBLE = "fixture-visible-scope";
const EMPTY = "fixture-empty-scope";
const HIDDEN = "fixture-hidden-scope";
const REPO = "https://git.example.test/org/ledger.git";
const TIME = "2026-12-01T00:00:00.000Z";
const PATH = "/api/sync/space-placement";
const HOST = "127.0.0.1:38888";
const UNAVAILABLE = { error: "space_placement_unavailable" };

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
	const listener = { host: network ? "0.0.0.0" : "127.0.0.1", port: 38888 };
	const viewerAuthority: ViewerAuthorityOptions = { getListenerAddress: () => listener };
	const app = new Hono();
	const unsafeGetPathPrefixes = [TEAM_SETUP_ROUTE_PREFIX];
	app.use("*", viewerAuthorityGuard(viewerAuthority));
	app.use("*", preflightHandler());
	app.use("*", originGuard({ unsafeGetPathPrefixes }));
	registerNetworkAdminGuard(app, { viewerAuthority, unsafeGetPathPrefixes });
	const getStore = vi.fn(() => store);
	installRecipientAccessChangeGate(app, getStore);
	app.get(PATH, spacePlacementGetHandler(getStore));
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
		const response = await app.request(`http://${HOST}${PATH}${suffix}`, { headers });
		expect(store.db.serialize().equals(before)).toBe(true);
		expect(keySnapshot()).toEqual(keysBefore);
		expect(globalThis.fetch).not.toHaveBeenCalled();
		return response;
	} finally {
		store.db.pragma("query_only = OFF");
	}
}

const displayId = () => expect.stringMatching(/^[0-9a-f]{64}$/u);

it("returns only display fields for verified Spaces and ignores caller-supplied authority and filters", async () => {
	addMemory(VISIBLE, "Ledger");
	// No admin config is needed. The handler must resolve the actual file-backed key.
	expect(store.scopeResolutionDeviceContext().loadExpectedPublicKey?.()).toBe(publicKey);
	const { app } = disposableViewer();
	const before = await readWithoutWrites(app);
	expect(before.status).toBe(200);
	const expected = await before.json();
	expect(expected).toEqual({
		spaces: [
			{ id: displayId(), label: "Empty", placementEvidence: "complete", projects: [] },
			{
				id: displayId(),
				label: "North",
				placementEvidence: "complete",
				projects: [{ id: displayId(), label: "Ledger", memoryCount: 1 }],
			},
		],
		reviewProjects: [],
	});

	addScope(store.db, HIDDEN, "Hidden Space");
	addMemory(HIDDEN, "A Hidden Alias");
	store.db
		.prepare(
			`INSERT INTO scope_memberships (scope_id, device_id, role, status, membership_epoch, updated_at)
		 SELECT ?, device_id, role, status, membership_epoch, updated_at
		 FROM scope_memberships WHERE scope_id = ? AND device_id = ?`,
		)
		.run(HIDDEN, VISIBLE, DEVICE);
	const query = new URLSearchParams({
		deviceId: "other-device",
		expectedPublicKey: publicKey,
		scope_id: HIDDEN,
		limit: "0",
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

it("keeps incomplete evidence distinct from a verified empty Space and redacts binding IDs used as labels", async () => {
	addMemory(VISIBLE, "Unverified Project", null);
	addMemory(EMPTY, GROUP);

	const response = await readWithoutWrites(disposableViewer().app);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		spaces: [
			{
				id: displayId(),
				label: "Empty",
				placementEvidence: "complete",
				projects: [{ id: displayId(), label: "Unnamed Project", memoryCount: 1 }],
			},
			{ id: displayId(), label: "North", placementEvidence: "incomplete", projects: [] },
		],
		reviewProjects: [],
	});
});

it("returns only the display ID and label for a split with verified placement in both Spaces", async () => {
	addMemory(VISIBLE, "Ledger");
	addMemory(EMPTY, "/private/unsafe-label");

	const response = await readWithoutWrites(disposableViewer().app);
	expect(response.status).toBe(200);
	const result = (await response.json()) as { reviewProjects: { id: string }[] };
	const projectId = result.reviewProjects[0]?.id;
	expect(projectId).toMatch(/^[0-9a-f]{64}$/u);
	const project = { id: projectId, label: "Ledger" };
	expect(result).toEqual({
		spaces: ["Empty", "North"].map((label) => ({
			id: displayId(),
			label,
			placementEvidence: "complete",
			projects: [{ ...project, memoryCount: 1 }],
		})),
		reviewProjects: [project],
	});
});

it.each(["wrong key", "missing key", "missing proof", "read failure"] as const)(
	"reports unavailable without disclosing why or repairing state after %s",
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
		if (failure === "read failure")
			store.db.exec("ALTER TABLE sessions RENAME TO unavailable_sessions");
		const query = new URLSearchParams({
			deviceId: DEVICE,
			expectedPublicKey: publicKey,
			scopeId: VISIBLE,
		});

		const response = await readWithoutWrites(disposableViewer().app, `?${query}`);

		expect(response.status).toBe(503);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.json()).toEqual(UNAVAILABLE);
	},
);

it("gives the same unavailable response when the cache has no membership candidates", async () => {
	store.db.exec("DELETE FROM scope_memberships");
	const { app } = disposableViewer();
	const before = await readWithoutWrites(app);
	addScope(store.db, HIDDEN, "Hidden Space");
	const after = await readWithoutWrites(app);

	expect(before.status).toBe(503);
	expect(after.status).toBe(503);
	expect(await before.json()).toEqual(UNAVAILABLE);
	expect(await after.json()).toEqual(UNAVAILABLE);
});

it("inherits a current recipient-policy denial even with a matching runtime key and retained proof", async () => {
	addMemory(VISIBLE, "Ledger");
	const { app } = disposableViewer();
	const before = await readWithoutWrites(app);
	expect(await before.json()).toMatchObject({ spaces: [{ label: "Empty" }, { label: "North" }] });
	putRecipientPolicyDenyOverlay(store.db, {
		canonicalProjectIdentity: REPO,
		scopeId: VISIBLE,
		deviceId: DEVICE,
		generation: 1,
		reasonCode: "pending_revoke",
		now: TIME,
	});

	const after = await readWithoutWrites(app);
	expect(after.status).toBe(200);
	expect(await after.json()).toEqual({
		spaces: [{ id: displayId(), label: "Empty", placementEvidence: "complete", projects: [] }],
		reviewProjects: [],
	});
});

it("checks loopback authority before reading the store and withholds cross-origin access", async () => {
	const { app, getStore } = disposableViewer();
	expect((await readWithoutWrites(app, "", {})).status).toBe(403);
	expect((await readWithoutWrites(app, "", { Host: "example.test" })).status).toBe(403);
	expect(getStore).not.toHaveBeenCalled();

	const response = await readWithoutWrites(app, "", { Host: HOST, Origin: "https://example.test" });
	expect(response.status).toBe(200);
	expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
});

it("inherits the network Viewer's read policy and admin-secret suppression", async () => {
	const { app, getStore } = disposableViewer({ network: true });
	getStore.mockImplementation(() => {
		expect(coordinatorAdminRefusedHere()).toBe(true);
		return store;
	});
	const response = await readWithoutWrites(app);

	expect(response.status).toBe(200);
	expect(getStore).toHaveBeenCalledOnce();
});

it("does not register the handler in the normal Viewer", async () => {
	writeFileSync(join(directory, "index.html"), "<title>Fixture Viewer</title>");
	vi.stubEnv("CODEMEM_VIEWER_STATIC_DIR", directory);
	const getStore = vi.fn(() => store);
	const response = await readWithoutWrites(createApp({ storeFactory: getStore }));

	expect(response.status).toBe(404);
	expect(getStore).not.toHaveBeenCalled();
});
