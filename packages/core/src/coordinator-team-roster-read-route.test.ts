import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { createBetterSqliteCoordinatorApp } from "./better-sqlite-coordinator-runtime.js";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import {
	type DeviceKey,
	deviceKey,
	NOW,
	signedHeaders,
} from "./coordinator-device-headless-link-test-fixtures.js";
import * as projectMoveRoutes from "./coordinator-project-move-route.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { type TeamRosterContents, TeamRosterOperations } from "./coordinator-team-roster.js";
import { readTeamRoster } from "./coordinator-team-roster-read-route.js";
import { sqliteRosterBatch } from "./coordinator-team-roster-sqlite-test-fixture.js";

const PATH = "/test/team-roster-read";
const ADMIN = "fixture-roster-admin";
const TEAM = { teamId: "team-a", groupId: "group-a" };
const OTHER_GROUP = "group-b";
const EMPTY: TeamRosterContents = {
	deviceMode: "person_all_devices",
	memberIdentityIds: [],
	deviceChoices: [],
};
const POPULATED: TeamRosterContents = {
	deviceMode: "reviewed_allowlist",
	memberIdentityIds: ["identity-a"],
	deviceChoices: [
		{
			deviceId: "device-a",
			ownershipBindingId: "binding-a",
			keyFingerprint: "a".repeat(64),
			decision: "included",
		},
	],
};

function signedRead(key: DeviceKey, target = TEAM) {
	const body = JSON.stringify(target);
	const headers = {
		...signedHeaders(key, "POST", PATH, body),
		"X-Codemem-Coordinator-Admin": ADMIN,
	};
	return { method: "POST", body, headers };
}

function makeApps(dbPath: string) {
	// Capture the existing route's injected dependencies without changing how it registers.
	// The roster mounts on a separate app and uses the real admin and nonce checks.
	using registration = vi.spyOn(projectMoveRoutes, "registerCoordinatorProjectMoveRoutes");
	const coordinator = createBetterSqliteCoordinatorApp({
		dbPath,
		runtime: {
			now: () => new Date(NOW).toISOString(),
			adminSecret: () => ADMIN,
		},
	});
	const deps = registration.mock.calls[0]?.[1];
	if (!deps) throw new Error("Missing signed route dependencies");
	const read = vi.fn((store: CoordinatorStore, target: typeof TEAM) => {
		if (!(store instanceof BetterSqliteCoordinatorStore))
			throw new Error("Expected a disposable SQLite store");
		return new TeamRosterOperations(sqliteRosterBatch(store.db)).read(target);
	});
	const app = new Hono();
	app.post(PATH, (c) => readTeamRoster(c, deps, read));
	return { app, coordinator, read };
}

async function seed(store: BetterSqliteCoordinatorStore) {
	const member = deviceKey("device-a");
	const other = deviceKey("device-b");
	await store.createGroup(TEAM.groupId);
	await store.createGroup(OTHER_GROUP);
	await store.enrollDevice(TEAM.groupId, member);
	await store.enrollDevice(OTHER_GROUP, other);
	await store.bindTeamGroup(TEAM);
	return { member, other };
}

async function withFixture(
	use: (
		fixture: Awaited<ReturnType<typeof seed>> &
			ReturnType<typeof makeApps> & {
				store: BetterSqliteCoordinatorStore;
				roster: TeamRosterOperations;
			},
	) => Promise<void>,
) {
	using _clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
	const directory = mkdtempSync(join(tmpdir(), "coordinator-roster-route-"));
	const dbPath = join(directory, "coordinator.sqlite");
	const store = new BetterSqliteCoordinatorStore(dbPath);
	try {
		const callers = await seed(store);
		const roster = new TeamRosterOperations(sqliteRosterBatch(store.db), () => NOW);
		await use({ ...callers, ...makeApps(dbPath), store, roster });
	} finally {
		await store.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

async function expectJson(response: Response, status: number, body: unknown) {
	expect(response.status).toBe(status);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual(body);
}

it.each([EMPTY, POPULATED])("reads the adopted revision in mode $deviceMode", (contents) =>
	withFixture(async ({ app, member, roster }) => {
		await roster.adopt(TEAM, contents, member.deviceId);
		const request = signedRead(member);

		await expectJson(await app.request(PATH, request), 200, {
			roster: {
				...TEAM,
				...contents,
				revision: 1,
				adoptedByDeviceId: member.deviceId,
				adoptedAt: new Date(NOW).toISOString(),
			},
			request_nonce: request.headers["X-Opencode-Nonce"],
		});
		expect(await roster.read(TEAM)).toMatchObject({ ...contents, revision: 1 });
	}),
);

it("returns the same missing response for an unadopted Team and a Team in another group", () =>
	withFixture(async ({ app, member, other, roster }) => {
		const missing = { error: "team_roster_missing" };
		await expectJson(await app.request(PATH, signedRead(member)), 404, missing);

		await roster.adopt(TEAM, EMPTY, member.deviceId);
		await expectJson(
			await app.request(PATH, signedRead(other, { ...TEAM, groupId: OTHER_GROUP })),
			404,
			missing,
		);
	}));

it("does not read the roster without both credentials for the signed group", () =>
	withFixture(async ({ app, member, other, read }) => {
		const request = signedRead(member);
		await expectJson(
			await app.request(PATH, {
				...request,
				headers: signedHeaders(member, "POST", PATH, request.body),
			}),
			401,
			{ error: "missing_admin_header" },
		);
		await expectJson(
			await app.request(PATH, { ...request, headers: { "X-Codemem-Coordinator-Admin": ADMIN } }),
			401,
			{ error: "missing_headers" },
		);
		await expectJson(await app.request(PATH, signedRead(other)), 401, { error: "unknown_device" });
		expect(read).not.toHaveBeenCalled();
	}));

it("uses the signed body bytes and rejects a replay before another read", () =>
	withFixture(async ({ app, member, read, roster }) => {
		await roster.adopt(TEAM, EMPTY, member.deviceId);
		const request = signedRead(member);
		await expectJson(
			await app.request(PATH, { ...request, body: JSON.stringify({ ...TEAM, teamId: "team-b" }) }),
			401,
			{ error: "invalid_signature" },
		);
		expect((await app.request(PATH, request)).status).toBe(200);
		await expectJson(await app.request(PATH, request), 401, { error: "nonce_replay" });
		expect(read).toHaveBeenCalledTimes(1);
	}));

it("maps missing roster storage and internal storage errors to the same 503", () =>
	withFixture(async ({ app, member, read, store }) => {
		const unavailable = { error: "team_roster_unavailable" };
		store.db.exec("DROP TABLE coordinator_team_device_choices");
		await expectJson(await app.request(PATH, signedRead(member)), 503, unavailable);

		read.mockRejectedValueOnce(new Error("fixture internal SQL diagnostic"));
		await expectJson(await app.request(PATH, signedRead(member)), 503, unavailable);
	}));

it("returns a fixed 503 when the request body stream rejects", () =>
	withFixture(async ({ app, member, read }) => {
		const init = {
			...signedRead(member),
			duplex: "half",
			body: new ReadableStream({
				start(controller) {
					controller.error(new Error("fixture body stream diagnostic"));
				},
			}),
		} as const;
		const request = new Request(`https://coordinator.example.test${PATH}`, init);

		await expectJson(await app.request(request), 503, { error: "team_roster_unavailable" });
		expect(read).not.toHaveBeenCalled();
	}));

it("rejects an oversized body, query parameters and extra JSON fields before reading", () =>
	withFixture(async ({ app, member, read }) => {
		const request = signedRead(member);
		const invalid = { error: "invalid_team_roster_request" };
		await expectJson(await app.request(PATH, { ...request, body: "x".repeat(4097) }), 413, {
			error: "body_too_large",
		});
		await expectJson(await app.request(`${PATH}?groupId=group-b`, request), 400, invalid);
		await expectJson(
			await app.request(PATH, { ...request, body: JSON.stringify({ ...TEAM, extra: 1 }) }),
			400,
			invalid,
		);
		expect(read).not.toHaveBeenCalled();
	}));

it("leaves the disposable route unregistered on the coordinator", () =>
	withFixture(async ({ coordinator, member }) => {
		const response = await coordinator.request(PATH, signedRead(member));
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("404 Not Found");
	}));
