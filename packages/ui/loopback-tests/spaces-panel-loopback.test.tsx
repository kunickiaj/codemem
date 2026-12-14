import { mkdtempSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { connect, initTestSchema, MemoryStore, readCodememConfigFile } from "@codemem/core";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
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
import {
	SpacesPanel,
	type SpacesPanelData,
	type SpacesPanelState,
} from "../src/components/spaces-panel.js";

const DEVICE = "fixture-space-device";
const TIME = "2026-12-01T00:00:00.000Z";
const REPOSITORY = "https://git.example.test/org/ledger.git";

type ReadPlacement = () => Promise<Response>;

function LoopbackSpacesPanel({ read }: { read: ReadPlacement }) {
	const [state, setState] = useState<SpacesPanelState>({ status: "loading" });
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let current = true;
		const load = async () => {
			try {
				const response = await read();
				if (!response.ok) throw new Error("Placement read failed");
				const { spaces, reviewProjects } = (await response.json()) as Omit<
					SpacesPanelData,
					"localProjects"
				>;
				if (current)
					setState({ status: "ready", data: { spaces, reviewProjects, localProjects: [] } });
			} catch {
				if (current) setState({ status: "unavailable" });
			}
		};
		void load();
		return () => {
			current = false;
		};
	}, [attempt, read]);
	return (
		<SpacesPanel
			state={state}
			onRetry={() => {
				setState({ status: "loading" });
				setAttempt((previous) => previous + 1);
			}}
		/>
	);
}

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

describe("Spaces placement over a disposable loopback Viewer", () => {
	let root: HTMLDivElement;
	let store: MemoryStore;
	let keysDir: string;
	let viewer: Awaited<ReturnType<typeof listenForPlacementTest>> | undefined;
	const status = () => root.querySelector('[role="status"]')?.textContent;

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
		}
	});

	async function mountViewer() {
		const started = await listenForPlacementTest(() => store);
		viewer = started;
		const responses: number[] = [];
		await act(() =>
			render(
				<LoopbackSpacesPanel
					read={async () => {
						const response = await fetch(`${started.origin}${SPACE_PLACEMENT_TEST_PATH}`);
						responses.push(response.status);
						return response;
					}}
				/>,
				root,
			),
		);
		return responses;
	}

	it("renders unavailable without an empty inventory, then reads verified placement on retry", async () => {
		const key = join(keysDir, "device.key");
		renameSync(key, `${key}.held`);
		const responses = await mountViewer();
		await vi.waitFor(() => expect(status()).toBe("Could not load Spaces."));
		expect(responses).toEqual([503]);
		expect(root.textContent).not.toContain("No Spaces yet");

		renameSync(`${key}.held`, key);
		const retry = root.querySelector("button");
		expect(retry?.textContent).toBe("Retry");
		act(() => retry?.click());
		await vi.waitFor(() => expect(root.querySelectorAll("summary")).toHaveLength(2));

		expect(responses).toEqual([503, 200]);
		expect([...root.querySelectorAll("summary")].map((node) => node.textContent)).toEqual([
			"North 1 project",
			"South 1 project",
		]);
		root.querySelector("summary")?.click();
		expect(root.querySelector("details[open] li")?.textContent).toBe("Ledger · 1 memory");
		expect(root.querySelector("h3")?.textContent).toBe("Review");
		expect(root.querySelector("h3")?.parentElement?.querySelector("li")?.textContent).toBe(
			"Ledger",
		);
		expect(root.textContent).not.toMatch(/Hidden|This device only|Could not load Spaces/);
	});

	it("shows verified projects without presenting incomplete project or memory counts as zero", async () => {
		addMemory(store.db, "fixture-north", "Unproven North", null);
		store.db.prepare("DELETE FROM memory_items WHERE scope_id = ?").run("fixture-south");
		addMemory(store.db, "fixture-south", "Unproven South", null);
		await mountViewer();
		await vi.waitFor(() => expect(root.querySelectorAll("summary")).toHaveLength(2));

		expect([...root.querySelectorAll("summary")].map((node) => node.textContent)).toEqual([
			"North",
			"South",
		]);
		expect(root.querySelector("details li")?.textContent).toBe("Ledger");
		expect(root.textContent).toContain("Project counts are unavailable.");
		expect(root.textContent).not.toMatch(/0 projects|No projects|0 memories|Unproven/);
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

	expect(response.status).toBe(status);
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
	},
);
