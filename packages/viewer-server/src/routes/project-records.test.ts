import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BetterSqliteCoordinatorStore,
	createCoordinatorApp,
	MemoryStore,
	readCoordinatorSyncConfig,
} from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmTestProjectSpaces } from "../../../core/src/project-space-test-fixtures.js";
import { authorityId } from "../../../core/src/scope-membership-cache.js";
import { PROJECT_RECORDS_PATH, projectRecordRoutes } from "./project-records.js";

const ORIGIN = "https://coordinator.example.test";
const GROUP = "team";
const SECRET = "admin-secret-for-tests";
/** The sync feature a client that reads Project records reports in its presence. */
const RECORDS_FEATURE = "project_space_records_v1";
const ADMIN = {
	syncCoordinatorUrl: ORIGIN,
	syncCoordinatorGroups: [GROUP],
	syncCoordinatorAdminSecret: SECRET,
};

let coordinator: BetterSqliteCoordinatorStore;
let store: MemoryStore;

async function enroll(deviceId: string, features: string[], scopeIds: string[]): Promise<void> {
	await coordinator.enrollDevice(GROUP, { deviceId, fingerprint: deviceId, publicKey: deviceId });
	await coordinator.upsertPresence({
		groupId: GROUP,
		deviceId,
		addresses: [],
		ttlS: 300,
		capabilities: { sync_features: features },
	});
	for (const scopeId of scopeIds)
		await coordinator.grantScopeMembership({
			scopeId,
			deviceId,
			effectId: `grant:${scopeId}:${deviceId}`,
			membershipEpoch: 1,
		});
}

beforeEach(async () => {
	coordinator = new BetterSqliteCoordinatorStore(":memory:");
	vi.spyOn(coordinator, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => coordinator,
		requestVerifier: async () => false,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
	});
	vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
		app.request(new Request(input, init)),
	);
	await coordinator.createGroup(GROUP);
	for (const scopeId of ["space-a", "space-b"])
		await coordinator.createScope({
			scopeId,
			label: `Label ${scopeId}`,
			groupId: GROUP,
			membershipEpoch: 1,
		});
	await enroll("admin", [RECORDS_FEATURE], ["space-a", "space-b"]);
	await enroll("studio", [RECORDS_FEATURE], ["space-b"]);
	store = new MemoryStore(":memory:");
	store.db
		.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES ('admin', 'k', 'fp', 'now')",
		)
		.run();
});

afterEach(() => {
	vi.unstubAllGlobals();
	store.close();
});

function request(path: string, body?: unknown, config: Record<string, unknown> = ADMIN) {
	const app = projectRecordRoutes(
		() => store,
		() => ({ ...readCoordinatorSyncConfig({}), ...config }),
	);
	return app.request(`${PROJECT_RECORDS_PATH}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

async function json(response: Response) {
	return (await response.json()) as Record<string, unknown> & {
		preview?: Record<string, unknown>;
	};
}

const garden = (scopeId: string | null, extra: Record<string, unknown> = {}) => ({
	project_name: "garden",
	scope_id: scopeId,
	approved_remotes: [],
	...extra,
});

describe("Project record routes", () => {
	it("lists the group's records and active Spaces", async () => {
		await coordinator.setProjectSpace({
			groupId: GROUP,
			projectName: "garden",
			scopeId: "space-a",
			approvedRemotes: ["example.com/team/garden"],
			effectId: "seed",
		});

		const response = await request("");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			coordinator: true,
			admin: true,
			records: [
				{
					project_name: "garden",
					scope_id: "space-a",
					approved_remotes: ["example.com/team/garden"],
					revision: 1,
				},
			],
			scopes: [
				{ scope_id: "space-a", label: "Label space-a" },
				{ scope_id: "space-b", label: "Label space-b" },
			],
		});
	});

	it("previews a change and applies it at the previewed revision", async () => {
		const preview = await request(
			"/preview",
			garden("space-b", { approved_remotes: ["git@example.com:team/garden.git"] }),
		);
		expect(preview.status).toBe(200);
		const body = await json(preview);
		expect(body.preview).toMatchObject({
			current: null,
			proposed: { scope_id: "space-b", approved_remotes: ["example.com/team/garden"] },
			// This store holds no memories of garden, so studio's own are the ones not counted.
			uncounted_devices: [expect.objectContaining({ device_id: "studio" })],
		});

		const applied = await request(
			"/apply",
			garden("space-b", { approved_remotes: ["example.com/team/garden"], expected_revision: null }),
		);

		expect(applied.status).toBe(200);
		expect(await applied.json()).toEqual({ result: "recorded" });
		expect(await coordinator.listProjectSpaces(GROUP)).toMatchObject([
			{ project_name: "garden", scope_id: "space-b", revision: 1 },
		]);
	});

	it("refuses a record that changed since the preview", async () => {
		await request("/apply", garden("space-a", { expected_revision: null }));

		const response = await request("/apply", garden("space-b", { expected_revision: null }));

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_conflict" });
		expect(await coordinator.listProjectSpaces(GROUP)).toMatchObject([{ scope_id: "space-a" }]);
	});

	it("names older clients in the preview and reports the coordinator holding the change", async () => {
		await enroll("legacy", [], ["space-b"]);

		const preview = await json(await request("/preview", garden("space-b")));
		expect(preview.preview?.older_clients).toEqual([
			{ device_id: "legacy", name: null, scope_id: "space-b" },
		]);

		const response = await request("/apply", garden("space-b", { expected_revision: null }));
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "older_clients" });
	});

	it("deletes a record", async () => {
		await request("/apply", garden("space-a", { expected_revision: null }));

		const response = await request("/apply", garden(null, { expected_revision: 1 }));

		expect(await response.json()).toEqual({ result: "recorded" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("counts this store's memories of the Project by remote", async () => {
		const session = Number(
			store.db
				.prepare(
					"INSERT INTO sessions(started_at, cwd, project, git_remote, user, tool_version) VALUES ('now', '/w', 'garden', ?, 'u', 't')",
				)
				.run("git@example.com:fork/garden.git").lastInsertRowid,
		);
		for (let i = 0; i < 2; i++)
			store.db
				.prepare(
					`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
						rev, active, visibility, project, metadata_json)
					 VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, 1, 'shared', 'garden', '{}')`,
				)
				.run(session);

		const response = await request("/remotes?project=garden");

		expect(await response.json()).toEqual({
			remotes: [{ remote: "example.com/fork/garden", memories: 2 }],
		});
	});

	it("refuses a remote that is not a Git remote and a Space the coordinator lacks", async () => {
		const remote = await request(
			"/preview",
			garden("space-b", { approved_remotes: ["/local/path"] }),
		);
		expect(remote.status).toBe(400);
		expect(await remote.json()).toEqual({ error: "invalid_remote" });

		const space = await request("/preview", garden("space-z"));
		expect(space.status).toBe(404);
		expect(await space.json()).toEqual({ error: "space_not_found" });
	});
});

describe("Project record route inputs and coordinator answers", () => {
	it("keeps a remote's port from the preview through the apply", async () => {
		const remotes = { approved_remotes: ["example.com:2222/team/garden"] };
		const body = await json(await request("/preview", garden("space-b", remotes)));
		expect(body.preview?.proposed).toEqual({
			scope_id: "space-b",
			approved_remotes: ["example.com:2222/team/garden"],
		});

		await request("/apply", garden("space-b", { ...remotes, expected_revision: null }));

		expect(await coordinator.listProjectSpaces(GROUP)).toMatchObject([
			{ approved_remotes: ["example.com:2222/team/garden"] },
		]);
	});

	it("answers space_not_found when the coordinator no longer has the Space", async () => {
		const response = await request("/apply", garden("space-z", { expected_revision: null }));

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "space_not_found" });
	});
});

describe("listing Project records without the coordinator's admin answer", () => {
	it("answers that there is no coordinator, so the Projects tab shows no Space column", async () => {
		const response = await request("", undefined, {
			syncCoordinatorUrl: "",
			syncCoordinatorGroups: [],
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ coordinator: false });
	});

	it.each([
		["without the admin secret", { ...ADMIN, syncCoordinatorAdminSecret: "" }],
		["with several groups", { ...ADMIN, syncCoordinatorGroups: [GROUP, "other"] }],
	])("lists the records this device cached %s", async (_label, config) => {
		const coordinatorId = authorityId(ORIGIN);
		store.db
			.prepare(
				`INSERT INTO project_space_records(coordinator_id, group_id, project_name, scope_id,
					approved_remotes_json, revision) VALUES (?, ?, 'garden', 'space-a', '[]', 4)`,
			)
			.run(coordinatorId, GROUP);
		store.db
			.prepare(
				`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
					group_id, membership_epoch, status, created_at, updated_at)
				 VALUES ('space-a', 'Garden team', 'team', 'coordinator', ?, ?, 1, 'active', 'now', 'now')`,
			)
			.run(coordinatorId, GROUP);
		// The coordinator holds a different record, which this device must not read.
		await coordinator.setProjectSpace({
			groupId: GROUP,
			projectName: "garden",
			scopeId: "space-b",
			approvedRemotes: [],
			effectId: "seed",
		});

		const response = await request("", undefined, config);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			coordinator: true,
			admin: false,
			records: [{ project_name: "garden", scope_id: "space-a", approved_remotes: [], revision: 4 }],
			scopes: [{ scope_id: "space-a", label: "Garden team" }],
		});
	});

	it("lists an admin's cached records while the coordinator can't be reached", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("offline");
		});

		const response = await request("");

		expect(await response.json()).toEqual({
			coordinator: true,
			admin: true,
			stale: true,
			records: [],
			scopes: [],
		});
	});
});

describe("incomplete preview evidence", () => {
	it("lists devices the coordinator does not list as not counted", async () => {
		await enroll("ghost", [RECORDS_FEATURE], ["space-b"]);
		// The device listing leaves the member out, as a listing cut short would.
		const fetch = globalThis.fetch;
		vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			const response = await fetch(input, init);
			if (!String(input instanceof Request ? input.url : input).includes("/v1/admin/devices"))
				return response;
			const payload = (await response.json()) as { items: Array<{ device_id: string }> };
			const items = payload.items.filter((item) => item.device_id !== "ghost");
			return Response.json({ ...payload, items });
		});

		// The member is in the Space the Project leaves, so no other list names it.
		await request("/apply", garden("space-b", { expected_revision: null }));

		const body = await json(await request("/preview", garden("space-a")));

		expect(body.preview).toMatchObject({
			unknown: ["device_not_listed:ghost"],
			needs_review: true,
		});
		expect(body.preview?.uncounted_devices).toContainEqual({ device_id: "ghost", name: null });
	});

	it.each([
		["its configured name", { sync_device_name: "Studio desk" }, "Studio desk"],
		["its id without a name", {}, null],
	])("lists this device as not counted by %s when it has no sync id", async (_l, file, name) => {
		const dir = mkdtempSync(join(tmpdir(), "codemem-project-records-"));
		const path = join(dir, "config.json");
		writeFileSync(path, JSON.stringify(file));
		vi.stubEnv("CODEMEM_CONFIG", path);
		store.db.prepare("DELETE FROM sync_device").run();

		try {
			const body = await json(await request("/preview", garden("space-b")));

			expect(body.preview?.unknown).toContain("local_device_unknown");
			expect(body.preview?.uncounted_devices).toContainEqual({ device_id: store.deviceId, name });
		} finally {
			vi.unstubAllEnvs();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("admin-only Project record routes", () => {
	it.each([
		["remotes", "/remotes?project=garden", undefined],
		["preview", "/preview", garden("space-b")],
		["apply", "/apply", garden("space-b", { expected_revision: null })],
	])("refuses %s without the admin secret", async (_name, path, body) => {
		const response = await request(path, body, { ...ADMIN, syncCoordinatorAdminSecret: "" });

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ error: "coordinator_admin_required" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
	});
});

describe("detected remotes recorded only in session metadata", () => {
	it("counts a session whose remote is only its recorded repository identity", async () => {
		const insert = store.db.prepare(
			`INSERT INTO sessions(started_at, cwd, project, git_remote, user, tool_version, metadata_json)
			 VALUES ('now', '/w', 'garden', ?, 'u', 't', ?)`,
		);
		const sessions = [
			insert.run(
				null,
				JSON.stringify({ codemem_repository_identity: "https://example.com/team/garden.git" }),
			),
			insert.run("git@example.com:team/garden.git", null),
		].map((result) => Number(result.lastInsertRowid));
		for (const session of sessions)
			store.db
				.prepare(
					`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
						rev, active, visibility, project, metadata_json)
					 VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, 1, 'shared', 'garden', '{}')`,
				)
				.run(session);

		const response = await request("/remotes?project=garden");

		expect(await response.json()).toEqual({
			remotes: [{ remote: "example.com/team/garden", memories: 2 }],
		});
	});
});

describe("applying a Project record for memories already in a Space", () => {
	it("names that Space from this store's memories, ignoring any the client sends", async () => {
		const session = Number(
			store.db
				.prepare(
					`INSERT INTO sessions(started_at, project, metadata_json)
					VALUES ('now', 'garden', '{"project_name_source":"chosen"}')`,
				)
				.run().lastInsertRowid,
		);
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
					rev, active, visibility, scope_id, origin_device_id, project, metadata_json)
				VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, 1, 'shared', 'space-a', 'admin',
					'garden', '{}')`,
			)
			.run(session);

		const response = await request(
			"/apply",
			garden("space-b", { expected_revision: null, source_scope_ids: ["space-b"] }),
		);

		expect(await response.json()).toEqual({ result: "recorded" });
		expect(
			await coordinator.listProjectSpaceChanges({ groupId: GROUP, scopeIds: ["space-a"] }),
		).toMatchObject([{ to_scope_id: "space-b", source_scope_ids: ["space-a"] }]);
	});
});

it("serves overlapping split reviews and releases a cancelled waiter's place", async () => {
	const dir = mkdtempSync(join(tmpdir(), "split-overlap-"));
	try {
		store.close();
		store = new MemoryStore(join(dir, "review.sqlite"));
		const app = projectRecordRoutes(
			() => store,
			() => ({ ...readCoordinatorSyncConfig({}), ...ADMIN }),
		);
		const review = (signal?: AbortSignal) =>
			app.request(`${PROJECT_RECORDS_PATH}/review`, { signal });
		const first = review();
		const controller = new AbortController();
		const cancelled = review(controller.signal);
		controller.abort();
		const second = review();
		const excess = review();
		const responses = await Promise.all([first, cancelled, second, excess]);
		expect(responses.map((r) => r.status)).toEqual([200, 503, 200, 503]);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reads file-backed splits off the Viewer connection and honors cancellation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "split-review-"));
	try {
		store.close();
		store = new MemoryStore(join(dir, "review.sqlite"));
		store.db
			.prepare("INSERT INTO sessions(started_at,cwd,project) VALUES ('now','/w','garden')")
			.run();
		store.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			rev, active, visibility, project, scope_id, metadata_json)
			VALUES (last_insert_rowid(), 'discovery', 't','b','now','now',1,1,'shared','garden','space-a','{}')`)
			.run();
		const prepare = vi.spyOn(store.db, "prepare");
		const response = await request("/review");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			items: [{ project_name: "garden", can_write_records: true }],
		});
		expect(prepare.mock.calls.some(([sql]) => sql.includes("AS memories"))).toBe(false);
		prepare.mockRestore();
		const app = projectRecordRoutes(
			() => store,
			() => ({ ...readCoordinatorSyncConfig({}), ...ADMIN }),
		);
		const cancelled = await app.request(`${PROJECT_RECORDS_PATH}/review`, {
			signal: AbortSignal.abort(),
		});
		expect(cancelled.status).toBe(503);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("the split review list", () => {
	beforeEach(async () => {
		const session = Number(
			store.db
				.prepare(
					"INSERT INTO sessions(started_at, cwd, project, user, tool_version) VALUES ('now', '/w', 'garden', 'u', 't')",
				)
				.run().lastInsertRowid,
		);
		for (const scopeId of ["space-a", "local-default"])
			store.db
				.prepare(
					`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
						rev, active, visibility, project, scope_id, metadata_json)
					 VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, 1, 'shared', 'garden', ?, '{}')`,
				)
				.run(session, scopeId);
		await confirmTestProjectSpaces(store.db, { coordinatorUrl: ORIGIN, groupId: GROUP });
	});

	it("lists each split Project without the admin secret", async () => {
		const response = await request("/review", undefined, {
			...ADMIN,
			syncCoordinatorAdminSecret: "",
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			items: [
				{
					project_name: "garden",
					record_scope_id: null,
					spaces: [
						{ scope_id: "local-default", label: null, memories: 1 },
						{ scope_id: "space-a", label: null, memories: 1 },
					],
					remotes: [{ remote: null, memories: 2 }],
					suggested_scope_id: null,
					suggestion_source: null,
					resolve_remotes: [],
					resolve_source_spaces: [],
					record_matches: false,
					can_write_records: false,
				},
			],
		});
	});

	it("lists nothing without a coordinator", async () => {
		const response = await request("/review", undefined, {
			syncCoordinatorUrl: "",
			syncCoordinatorGroups: [],
		});

		expect(await response.json()).toEqual({ items: [] });
	});
});
