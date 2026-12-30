import { mkdtempSync, readFileSync } from "node:fs";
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
import { mountRecipientPolicySharing } from "../src/tabs/recipient-policy-sharing.js";

const DEVICE = "fixture-space-device";
const TIME = "2026-12-01T00:00:00.000Z";
const REPOSITORY = "https://git.example.test/org/ledger.git";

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

/** The first read starts a thread that compiles its modules, which takes seconds on a busy computer. */
const FIRST_READ = { timeout: 15_000 };

describe("Spaces placement over a disposable loopback Viewer", () => {
	let root: HTMLDivElement;
	let store: MemoryStore;
	let keysDir: string;
	let viewer: Awaited<ReturnType<typeof listenForPlacementTest>> | undefined;
	const panel = () => root.querySelector<HTMLElement>(".spaces-panel");
	const status = () => panel()?.querySelector('[role="status"]')?.textContent;
	const cardTitles = () =>
		Array.from(panel()?.querySelectorAll("article h3") ?? [], (node) => node.textContent);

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
		try {
			await viewer?.close();
		} finally {
			viewer = undefined;
			await store?.closeAsync();
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
		}
	});

	async function mountViewer() {
		viewer = await listenForPlacementTest(() => store);
		return mountSharingFromViewerShell(root, viewer.origin);
	}

	it("shows this device's Spaces above the existing Sharing views", {
		timeout: 20_000,
	}, async () => {
		const { responses } = await mountViewer();
		expect(status()).toBe("Loading Spaces…");
		await vi.waitFor(() => expect(cardTitles()).toHaveLength(2), FIRST_READ);

		expect(responses).toEqual([200]);
		expect(
			[...root.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent?.trim()),
		).toEqual(["Teams 0", "Identities 0", "From other devices 0", "Invitations"]);
		expect(cardTitles()).toEqual(["North", "South"]);
		const north = panel()?.querySelector("article");
		expect([...(north?.querySelectorAll("span") ?? [])].map((chip) => chip.textContent)).toEqual([
			"This device",
			"Ledger · 1",
		]);
		// Split Projects in the Projects tab lists a Project in more than one Space, so this panel has no notice.
		expect(panel()?.querySelector('[role="note"]')).toBeNull();
		expect(panel()?.textContent).not.toMatch(
			/Hidden|This device only|Paired devices|Could not load Spaces/,
		);
	});

	it("offers Retry when the read fails and shows Spaces once it succeeds", {
		timeout: 20_000,
	}, async () => {
		store.db.exec("ALTER TABLE sessions RENAME TO held_sessions");
		const { responses } = await mountViewer();
		await vi.waitFor(() => expect(status()).toBe("Could not load Spaces."), FIRST_READ);
		expect(responses).toEqual([503]);

		store.db.exec("ALTER TABLE held_sessions RENAME TO sessions");
		act(() => panel()?.querySelector("button")?.click());
		await vi.waitFor(() => expect(cardTitles()).toHaveLength(2));
		expect(responses).toEqual([503, 200]);
	});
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
	},
);
