import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect,
	type MemoryStore,
	readCoordinatorSyncConfig,
	serializeRecipientPolicyTeamMutation,
} from "@codemem/core";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	limiterWithClock,
	storeRoster,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { rememberAdoptedCoordinatorGroup } from "../../../core/src/coordinator-adopted-groups.js";
import { teamWithAda } from "../../../core/src/team-with-ada-test-fixture.js";
import { ADMIN_WORK_PATH, adminWorkRoutes, WORK_ID_HEADER } from "./admin-work.js";
import { SPACE_ACCESS_PATH, spaceAccessRoutes } from "./space-access.js";
import { TEAM_ACCESS_PATH, teamAccessRoutes } from "./team-access.js";
import { teamMemberRemovalRoutes } from "./team-member-removal.js";

const GROUP = "group-a";
const WORK_ID = "work-0123456789abcdef";
const LIMIT =
	"The coordinator limits admin requests each minute, counted across all admin devices. Wait about a minute, then try again.";
const PREVIEW = { identityId: "ada" };

let directory: string;
let db: ReturnType<typeof connect>;
let coordinator: AdoptedCoordinator;
let clock: ReturnType<typeof limiterWithClock>;
let app: Hono;
let removals: string;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "viewer-admin-work-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	// The fixture's admin device keeps its key here.
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	clock = limiterWithClock();
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop", "other"],
		spaces: { family: ["laptop"], work: ["laptop", "other"] },
		limiter: clock.limiter,
	});
	const { remoteUrl, adminSecret, device } = coordinator.target;
	db = connect(device.dbPath);
	const team = teamWithAda(db, { coordinatorId: remoteUrl, groupId: GROUP });
	removals = `/api/sync/recipient-policy/v1/teams/${team}/member-removals`;
	rememberAdoptedCoordinatorGroup(db, { coordinatorUrl: remoteUrl, groupId: GROUP });
	const store = { db, actorId: "me", deviceId: device.deviceId, dbPath: device.dbPath };
	const getStore = () => store as unknown as MemoryStore;
	const options = {
		readCoordinatorConfig: () => ({
			...readCoordinatorSyncConfig({}),
			syncCoordinatorUrl: remoteUrl,
			syncCoordinatorGroups: [GROUP],
			syncCoordinatorAdminSecret: adminSecret,
		}),
	};
	app = new Hono();
	app.route("/", teamMemberRemovalRoutes(getStore, options));
	app.route("/", spaceAccessRoutes(getStore, options));
	app.route("/", teamAccessRoutes(getStore, options));
	app.route("/", adminWorkRoutes());
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const headers = { "Content-Type": "application/json", [WORK_ID_HEADER]: WORK_ID };
const refuse = () => ({ allowed: false, retryAfterS: 2 });
const progress = async () => (await app.request(`${ADMIN_WORK_PATH}/${WORK_ID}`)).json();
const isWaiting = () =>
	vi.waitFor(async () => expect(await progress()).toMatchObject({ progress: { isWaiting: true } }));

describe("a request that waits for the coordinator's limit", () => {
	it("tells the page how far it is", async () => {
		const { check } = clock.limiter;
		clock.limiter.check = refuse;
		const init = { method: "POST", headers, body: JSON.stringify(PREVIEW) };
		const answer = app.request(`${removals}/preview`, init);
		await isWaiting();
		clock.limiter.check = check;

		expect((await answer).status).toBe(200);
		expect(await progress()).toEqual({ progress: null });
	});

	it.each([
		["GET", `${SPACE_ACCESS_PATH}/${GROUP}/work`],
		["GET", `${TEAM_ACCESS_PATH}/team-a`],
	])("names the limit when it gives up: %s %s", async (method, path) => {
		clock.skipWaits();
		clock.limiter.check = refuse;

		const answer = await app.request(path, { method, headers });

		expect(answer.status).toBe(429);
		expect(await answer.json()).toEqual({ error: "space_access_rate_limited", detail: LIMIT });
	});

	it.each([`${SPACE_ACCESS_PATH}/${GROUP}/work`, `${TEAM_ACCESS_PATH}/team-a`])(
		"also names it before this device knows that the group is adopted: %s",
		async (path) => {
			db.prepare("DELETE FROM adopted_coordinator_groups").run();
			clock.skipWaits();
			clock.limiter.check = refuse;

			expect((await app.request(path, { headers })).status).toBe(429);
		},
	);

	it("names the limit when a person's removal gives up", async () => {
		clock.skipWaits();
		clock.limiter.check = refuse;

		const init = { method: "POST", headers, body: JSON.stringify(PREVIEW) };
		const answer = await app.request(`${removals}/preview`, init);

		expect(answer.status).toBe(429);
		expect(await answer.json()).toEqual({ error: "rate_limited" });
	});

	it("doesn't start a save that was queued behind another when its page has gone", async () => {
		const teamId = "team-a";
		addTeam(coordinator, { groupId: GROUP, teamId, deviceId: "laptop", scopeIds: [] });
		const page = new AbortController();
		const body = { choices: [{ deviceId: "laptop", decision: "excluded" }], digest: "reviewed" };
		let finishOther = () => {};
		const other = serializeRecipientPolicyTeamMutation(
			db,
			teamId,
			() => new Promise<void>((resolve) => (finishOther = resolve)),
		);
		const save = app.request(`${TEAM_ACCESS_PATH}/${teamId}/commit`, {
			...{ method: "POST", headers, body: JSON.stringify(body), signal: page.signal },
		});
		// Listing the devices is the last request before the queue.
		await vi.waitFor(() =>
			expect(coordinator.fetch.mock.calls.at(-1)?.[0]).toMatch(/\/devices(\?|$)/u),
		);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const { length: sent } = coordinator.fetch.mock.calls;

		page.abort();
		finishOther();
		await Promise.all([save, other]);

		expect(coordinator.fetch.mock.calls).toHaveLength(sent);
	});

	it("sends nothing more once the page is gone", async () => {
		clock.limiter.check = refuse;
		const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
		try {
			await vi.waitFor(() => expect(server.address()).not.toBeNull());
			const { port } = server.address() as AddressInfo;
			const page = request({
				...{ host: "127.0.0.1", port, method: "POST", path: `${removals}/preview`, headers },
			});
			page.on("error", () => {});
			page.end(JSON.stringify(PREVIEW));
			await isWaiting();
			const { length: sent } = coordinator.fetch.mock.calls;

			page.destroy();

			await vi.waitFor(async () => expect(await progress()).toEqual({ progress: null }));
			expect(coordinator.fetch.mock.calls).toHaveLength(sent);
		} finally {
			server.close();
		}
	});
});

describe("a Team's save at the coordinator's limit", () => {
	const path = `${TEAM_ACCESS_PATH}/team-a`;
	const choices = [{ deviceId: "laptop", decision: "included" }];
	const isSave = (url: string, init?: RequestInit) =>
		init?.method === "POST" && url.endsWith("/roster/reviewed-projects");
	const limited = () => Response.json({ error: "rate_limited", retry_after_s: 2 }, { status: 429 });
	const post = (url: string, body: object) =>
		app.request(url, { method: "POST", headers, body: JSON.stringify(body) });
	const choicesStored = () =>
		coordinator.db.prepare("SELECT count(*) FROM coordinator_team_device_choices").pluck().get();

	/** Saves a reviewed change. `answer` takes the place of the answer to the save. */
	async function save(answer: (send: () => Promise<Response>) => Promise<Response>) {
		const team = { groupId: GROUP, teamId: "team-a" };
		addTeam(coordinator, { ...team, deviceId: "laptop", scopeIds: ["work"] });
		await storeRoster(coordinator, team, {
			deviceMode: "reviewed_allowlist",
			people: ["laptop-person"],
		});
		const { digest } = (await (await post(`${path}/preview`, { choices })).json()) as {
			digest: string;
		};
		clock.skipWaits();
		const send = coordinator.fetch.getMockImplementation() as typeof coordinator.fetch;
		let isAfter = false;
		coordinator.fetch.mockImplementation(async (url, init) => {
			if (isAfter && !isSave(url, init)) return limited();
			if (!isSave(url, init)) return send(url, init);
			const answered = await answer(() => send(url, init));
			isAfter = answered.status !== 429;
			return answered;
		});
		return post(`${path}/commit`, { choices, digest, takeOut: [], adminDevicesUpgraded: true });
	}

	it("names the limit only when nothing was saved", async () => {
		const answer = await save(async () => limited());
		expect(answer.status).toBe(429);
		expect(await answer.json()).toMatchObject({ error: "space_access_rate_limited" });
		expect(choicesStored()).toBe(0);
	});

	it("says that it's saved when only the reads after it meet the limit", async () => {
		const answer = await save((send) => send());
		expect(await answer.json()).toMatchObject({ ownEntriesDone: true });
		expect(answer.status).toBe(200);
		expect(choicesStored()).toBe(1);
	});

	it("says that it's unconfirmed when the answer is lost and the limit follows", async () => {
		const answer = await save(async (send) => {
			await send();
			return new Response("", { status: 502 });
		});
		expect(await answer.json()).toMatchObject({ error: "space_access_unconfirmed" });
		expect(choicesStored()).toBe(1);
	});
});
