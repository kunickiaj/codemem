import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, MemoryStore, runWithoutCoordinatorAdmin } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "../../core/src/coordinator-api.js";
import { setupStore } from "../../core/src/coordinator-auth-store-test-fixtures.js";
import { initTestSchema } from "../../core/src/test-utils.js";
import { createApp } from "./index.js";

const URL = "https://coordinator.invalid";
const SECRET = "fixture-admin";
const GROUP = "group-a";
/** What an open Projects page asks every five seconds that can reach the coordinator. */
const PAGE = [
	"/api/sync/project-records/v1?recent=1",
	"/api/coordinator/admin/groups?recent=1",
	"/api/sync/team-setup/v1",
];
const POLL_MS = 5_000;
const POLLS_PER_MINUTE = 12;

let directory: string;
let store: MemoryStore;
let remote: ReturnType<typeof setupStore>;
/** The admin requests that reached the coordinator, and the status of each. */
let asked: Array<{ request: string; status: number }>;

const configure = (groups: string[]) =>
	writeFileSync(
		join(directory, "config.json"),
		JSON.stringify({
			sync_coordinator_url: URL,
			sync_coordinator_groups: groups,
			sync_coordinator_admin_secret: SECRET,
		}),
	);

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	directory = mkdtempSync(join(tmpdir(), "admin-reads-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	for (const name of ["URL", "GROUP", "GROUPS", "ADMIN_SECRET"])
		vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${name}`, undefined);
	configure([GROUP]);
	const dbPath = join(directory, "db.sqlite");
	const db = connect(dbPath);
	initTestSchema(db);
	db.close();
	store = new MemoryStore(dbPath);
	remote = setupStore("SQLite");
	vi.spyOn(remote.store, "close").mockResolvedValue();
	await remote.store.createGroup(GROUP);
	await remote.store.createScope({
		scopeId: "space-a",
		label: "Space A",
		groupId: GROUP,
		membershipEpoch: 1,
	});
	// One coordinator, with its own request limits, for every Viewer.
	const coordinator = createCoordinatorApp({
		storeFactory: () => remote.store,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
		requestVerifier: async () => false,
	});
	asked = [];
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		const response = await coordinator.request(url, init);
		const request = `${init?.method ?? "GET"} ${new globalThis.URL(url).pathname}`;
		asked.push({ request, status: response.status });
		return response;
	});
});

afterEach(() => {
	store.close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const viewer = () => createApp({ storeFactory: () => store });
type Viewer = ReturnType<typeof viewer>;

const get = async (app: Viewer, path: string) =>
	(await app.request(path)).json() as Promise<Record<string, unknown>>;

/** The groups' IDs as the Viewer lists them, when a recent answer will do unless `query` says. */
const groupIds = async (app: Viewer, query = "?recent=1") => {
	const listed = await get(app, `/api/coordinator/admin/groups${query}`);
	return (listed.items as Array<{ group_id: string }>).map((group) => group.group_id);
};

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("admin reads of an open Projects page", () => {
	it.each([
		["one group", [GROUP]],
		["three groups", [GROUP, "group-b", "group-c"]],
	])("keeps three admins well below the limit with %s", async (_name, groups) => {
		for (const group of groups.slice(1)) await remote.store.createGroup(group);
		configure(groups);
		const admins = [viewer(), viewer(), viewer()];
		const poll = async () => {
			for (const admin of admins) for (const path of PAGE) await admin.request(path);
		};
		await poll();
		asked = [];

		for (let tick = 0; tick < POLLS_PER_MINUTE; tick += 1) {
			later(POLL_MS);
			await poll();
		}

		// The coordinator takes 120 admin reads a minute. This is a third of them.
		expect(asked.length).toBeLessThanOrEqual(40);
		expect(asked.filter(({ status }) => status !== 200)).toEqual([]);
	});

	it("shows a change from elsewhere after 30 seconds", async () => {
		const app = viewer();
		expect(await groupIds(app)).toEqual([GROUP]);
		await remote.store.createGroup("group-b");

		later(29_000);
		expect(await groupIds(app)).toEqual([GROUP]);
		later(1_000);
		expect(await groupIds(app)).toEqual([GROUP, "group-b"]);
	});

	it("reads again for a caller that doesn't ask for a recent answer, and keeps that", async () => {
		const app = viewer();
		expect(await groupIds(app)).toEqual([GROUP]);
		await remote.store.createGroup("group-b");

		expect(await groupIds(app, "")).toEqual([GROUP, "group-b"]);
		expect(await groupIds(app)).toEqual([GROUP, "group-b"]);
	});

	it("gives no kept answer to a request that may not use the admin secret", async () => {
		const app = viewer();
		await get(app, "/api/sync/project-records/v1?recent=1");
		asked = [];

		const listed = await runWithoutCoordinatorAdmin(async () =>
			get(app, "/api/sync/project-records/v1?recent=1"),
		);

		expect(listed).toMatchObject({ stale: true, records: [] });
		expect(listed.scopes).toEqual([]);
		expect(asked).toEqual([]);
	});

	it("shows a change made in the same Viewer at once", async () => {
		const app = viewer();
		expect(await groupIds(app)).toEqual([GROUP]);

		const created = await app.request("/api/coordinator/admin/groups", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ group_id: "group-b" }),
		});

		expect(created.status).toBeLessThan(300);
		expect(await groupIds(app)).toEqual([GROUP, "group-b"]);
	});

	it("keeps the answers while hooks post events", async () => {
		const app = viewer();
		expect(await groupIds(app)).toEqual([GROUP]);
		await remote.store.createGroup("group-b");

		await app.request("/api/raw-events", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});

		expect(await groupIds(app)).toEqual([GROUP]);
	});

	it("asks again at once after a read that failed", async () => {
		const app = viewer();
		const answering = globalThis.fetch;
		vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
		expect(await get(app, "/api/sync/project-records/v1?recent=1")).toMatchObject({ stale: true });
		vi.stubGlobal("fetch", answering);

		const listed = await get(app, "/api/sync/project-records/v1?recent=1");

		expect(listed).toMatchObject({ admin: true, scopes: [{ scope_id: "space-a" }] });
		expect(listed).not.toHaveProperty("stale");
	});
});
