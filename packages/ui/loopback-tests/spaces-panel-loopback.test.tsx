import { mkdtempSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { connect, initTestSchema, MemoryStore, readCodememConfigFile } from "@codemem/core";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refreshManagedScopeFixture } from "../../core/src/managed-scope-test-fixtures.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "../../core/src/project.js";
import { VIEWER_NETWORK_ADMIN_ENV } from "../../viewer-server/src/network-admin-guard.js";
import {
	createDisposablePlacementApp,
	listenForPlacementTest,
	SPACE_PLACEMENT_TEST_PATH,
} from "../../viewer-server/src/space-placement-loopback-test-fixture.js";
import type { ViewerAuthorityOptions } from "../../viewer-server/src/viewer-authority.js";
import { mountRecipientPolicySharing } from "../src/tabs/recipient-policy-sharing.js";

const DEVICE = "fixture-space-device";
const TIME = "2026-12-01T00:00:00.000Z";
const REPOSITORY = "https://git.example.test/org/ledger.git";

const CAPABILITY = 'meta[name="codemem-internal-space-placement"]';

function addScope(db: MemoryStore["db"], id: string, label: string) {
	db.prepare(
		`INSERT INTO replication_scopes
		 (scope_id, label, kind, authority_type, coordinator_id, group_id, created_at, updated_at)
		 VALUES (?, ?, 'team', 'coordinator', 'https://coordinator.example.test', 'team', ?, ?)`,
	).run(id, label, TIME, TIME);
}

function addMemory(db: MemoryStore["db"], space: string, label: string, repository: string | null) {
	const metadata = repository
		? JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository })
		: null;
	const session = db
		.prepare("INSERT INTO sessions(started_at, project, cwd, metadata_json) VALUES (?, ?, ?, ?)")
		.run(TIME, label, "/test/checkout", metadata);
	db.prepare(
		`INSERT INTO memory_items
		 (session_id, scope_id, kind, title, body_text, created_at, updated_at, visibility)
		 VALUES (?, ?, 'discovery', 'Fixture title', 'Fixture body', ?, ?, 'shared')`,
	).run(session.lastInsertRowid, space, TIME, TIME);
}

async function seedStore(dbPath: string, keysDir: string) {
	const db = connect(dbPath);
	try {
		initTestSchema(db);
		addScope(db, "fixture-north", "North");
		addScope(db, "fixture-south", "South");
		addScope(db, "fixture-hidden", "Hidden Space");
		addMemory(db, "fixture-north", "Ledger", REPOSITORY);
		addMemory(db, "fixture-south", "Ledger", REPOSITORY);
		addMemory(db, "fixture-hidden", "Hidden Project", REPOSITORY);
		const publicKey = await refreshManagedScopeFixture(db, {
			keysDir,
			deviceId: DEVICE,
			scopeIds: ["fixture-north", "fixture-south"],
			now: new Date(TIME),
		});
		return publicKey;
	} finally {
		db.close();
	}
}

async function mountSharingFromViewerShell(root: HTMLElement, origin: string) {
	const loopbackFetch = globalThis.fetch;
	const html = await loopbackFetch(`${origin}/`);
	expect(html.status).toBe(200);
	expect(html.headers.get("Cache-Control")).toBe("no-store");
	const shell = new DOMParser().parseFromString(await html.text(), "text/html");
	const marker = shell.head.querySelector(CAPABILITY);
	if (marker) document.head.append(marker);

	const responses: number[] = [];
	const placementRead = vi.fn(async (init?: RequestInit) => {
		const response = await loopbackFetch(`${origin}${SPACE_PLACEMENT_TEST_PATH}`, init);
		responses.push(response.status);
		return response;
	});
	vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
		path === SPACE_PLACEMENT_TEST_PATH
			? placementRead(init)
			: Promise.resolve(new Response(null, { status: 404 })),
	);
	act(() =>
		mountRecipientPolicySharing(root, [], {
			version: 1,
			identities: [],
			teams: [],
			teamMemberships: [],
			identityDevices: [],
			projectRecipients: [],
		}),
	);
	return { responses, placementRead };
}

describe("Spaces placement over a disposable loopback Viewer", () => {
	let root: HTMLDivElement;
	let store: MemoryStore;
	let keysDir: string;
	let viewer: Awaited<ReturnType<typeof listenForPlacementTest>> | undefined;
	const panel = () => root.querySelector<HTMLElement>(".spaces-panel");
	const status = () => panel()?.querySelector('[role="status"]')?.textContent;
	const summaries = () =>
		Array.from(panel()?.querySelectorAll("summary") ?? [], (node) => node.textContent);

	beforeEach(async () => {
		vi.stubEnv("CODEMEM_DEVICE_ID", undefined);
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		const config = process.env.CODEMEM_CONFIG;
		if (!config) throw new Error("Run with the workspace test isolation setup");
		expect(JSON.parse(readFileSync(config, "utf-8"))).toEqual({});
		expect(readCodememConfigFile()).toEqual({});
		expect(Object.keys(process.env).filter((key) => /^CODEMEM_.*COORDINATOR/u.test(key))).toEqual(
			[],
		);
		expect(process.env[VIEWER_NETWORK_ADMIN_ENV]).toBeUndefined();
		const directory = mkdtempSync(join(dirname(config), "spaces-"));
		const dbPath = join(directory, "memory.sqlite");
		keysDir = join(directory, "keys");
		const publicKey = await seedStore(dbPath, keysDir);
		store = new MemoryStore(dbPath, { keysDir });
		expect(store.deviceId).toBe(DEVICE);
		expect(store.scopeResolutionDeviceContext().loadExpectedPublicKey?.()).toBe(publicKey);
		root = document.createElement("div");
		document.body.append(root);
	});

	afterEach(async () => {
		if (root) {
			act(() => render(null, root));
			root.remove();
		}
		document.head.querySelector(CAPABILITY)?.remove();
		try {
			await viewer?.close();
		} finally {
			viewer = undefined;
			await store?.closeAsync();
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
		}
	});

	async function mountViewer(options?: { enabled?: boolean }) {
		viewer = await listenForPlacementTest(() => store, options);
		return mountSharingFromViewerShell(root, viewer.origin);
	}

	it("keeps the existing Sharing views and does not probe placement without the capability", async () => {
		const { placementRead } = await mountViewer({ enabled: false });
		expect(document.head.querySelector(CAPABILITY)).toBeNull();
		expect(panel()).toBeNull();
		expect(
			[...root.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent?.trim()),
		).toEqual(["Teams 0", "Identities 0", "From other devices 0", "Invitations"]);
		expect(placementRead).not.toHaveBeenCalled();
	});

	it("renders unavailable without an empty inventory, then reads verified placement on retry", async () => {
		const key = join(keysDir, "device.key");
		renameSync(key, `${key}.held`);
		const { responses } = await mountViewer();
		expect(status()).toBe("Loading Spaces…");
		expect(
			[...root.querySelectorAll("h2")].filter((heading) => heading.textContent === "Spaces"),
		).toHaveLength(1);
		await vi.waitFor(() => expect(status()).toBe("Could not load Spaces."));
		expect(responses).toEqual([503]);
		expect(root.textContent).not.toContain("No Spaces yet");

		renameSync(`${key}.held`, key);
		const retry = panel()?.querySelector("button");
		expect(retry?.textContent).toBe("Retry");
		act(() => retry?.click());
		await vi.waitFor(() => expect(panel()?.querySelectorAll("summary")).toHaveLength(2));

		expect(responses).toEqual([503, 200]);
		expect(summaries()).toEqual(["North 1 project", "South 1 project"]);
		panel()?.querySelector("summary")?.click();
		expect(panel()?.querySelector("details[open] li")?.textContent).toBe("Ledger · 1 memory");
		expect(panel()?.querySelector("h3")?.textContent).toBe("Review");
		expect(panel()?.querySelector("h3")?.parentElement?.querySelector("li")?.textContent).toBe(
			"Ledger",
		);
		expect(panel()?.textContent).not.toMatch(/Hidden|This device only|Could not load Spaces/);
	});

	it("shows verified projects without presenting incomplete project or memory counts as zero", async () => {
		addMemory(store.db, "fixture-north", "Unproven North", null);
		store.db.prepare("DELETE FROM memory_items WHERE scope_id = ?").run("fixture-south");
		addMemory(store.db, "fixture-south", "Unproven South", null);
		await mountViewer();
		await vi.waitFor(() => expect(panel()?.querySelectorAll("summary")).toHaveLength(2));

		expect(summaries()).toEqual(["North", "South"]);
		expect(panel()?.querySelector("details li")?.textContent).toBe("Ledger");
		expect(panel()?.textContent).toContain("Project counts are unavailable.");
		expect(panel()?.textContent).not.toMatch(/0 projects|No projects|0 memories|Unproven/);
	});
});

type Listener = ReturnType<ViewerAuthorityOptions["getListenerAddress"]>;

it.each<{ listener: Listener; status: number }>([
	{ listener: { host: "0.0.0.0", address: "0.0.0.0", port: 38888 }, status: 404 },
	{ listener: { host: "localhost", address: "192.0.2.10", port: 38888 }, status: 404 },
	{ listener: { host: "::", address: "::", port: 38888 }, status: 404 },
	{ listener: { host: "127.0.0.1", port: 38888 }, status: 404 },
	{ listener: null, status: 403 },
])("never reads placement for listener $listener", async ({ listener, status }) => {
	const getStore = vi.fn(() => {
		throw new Error("Placement store accessed without a loopback listener");
	});
	const app = createDisposablePlacementApp({ getListenerAddress: () => listener }, getStore);
	const authority = "127.0.0.1:38888";
	const response = await app.request(`http://${authority}${SPACE_PLACEMENT_TEST_PATH}`, {
		headers: { Host: authority, "X-Forwarded-Host": authority, "X-Forwarded-For": "127.0.0.1" },
	});
	const shell = await app.request(`http://${authority}/?spacePlacementPreview=true`, {
		headers: { Host: authority, "X-Forwarded-Host": authority, "X-Forwarded-For": "127.0.0.1" },
	});

	expect(response.status).toBe(status);
	expect(shell.status).toBe(listener ? 200 : 403);
	expect(await shell.text()).not.toContain("codemem-internal-space-placement");
	expect(getStore).not.toHaveBeenCalled();
});

it.each([
	{
		name: "explicitly disabled",
		listener: { host: "127.0.0.1", address: "127.0.0.1", port: 38888 },
		enabled: false,
	},
	{ name: "no listener callback", listener: undefined, enabled: true },
])("leaves placement unavailable with $name", async ({ listener, enabled }) => {
	const getStore = vi.fn(() => {
		throw new Error("Placement store accessed without opt-in and bound loopback");
	});
	const authority = listener ? { getListenerAddress: () => listener } : undefined;
	const app = createDisposablePlacementApp(authority, getStore, { enabled });
	const response = await app.request(`http://127.0.0.1:38888${SPACE_PLACEMENT_TEST_PATH}`, {
		headers: { Host: "127.0.0.1:38888" },
	});

	expect(response.status).toBe(404);
	expect(getStore).not.toHaveBeenCalled();
});

it.each(["GET", "OPTIONS"])(
	"rejects %s with invalid Host before reading placement",
	async (method) => {
		const getStore = vi.fn(() => {
			throw new Error("Placement store accessed without valid authority");
		});
		const app = createDisposablePlacementApp(
			{ getListenerAddress: () => ({ host: "localhost", address: "127.0.0.1", port: 38888 }) },
			getStore,
		);
		const response = await app.request(`http://example.test:38888${SPACE_PLACEMENT_TEST_PATH}`, {
			method,
			headers: {
				Host: "example.test:38888",
				"X-Forwarded-Host": "127.0.0.1:38888",
				Origin: "http://127.0.0.1:38888",
			},
		});

		expect(getStore).not.toHaveBeenCalled();
		expect(response.status).toBe(403);
		const shell = await app.request("http://example.test:38888/", {
			method,
			headers: { Host: "example.test:38888", "X-Forwarded-Host": "127.0.0.1:38888" },
		});
		expect(shell.status).toBe(403);
		expect(await shell.text()).not.toContain("codemem-internal-space-placement");
	},
);
