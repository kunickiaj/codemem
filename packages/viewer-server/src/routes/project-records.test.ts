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
import { CANONICAL_PUBLIC_KEY } from "../../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import {
	addReadableTestSpace,
	confirmTestProjectSpaces,
} from "../../../core/src/project-space-test-fixtures.js";
import { authorityId } from "../../../core/src/scope-membership-cache.js";
import { refreshTestScopeRows } from "../../../core/src/scope-membership-cache-test-fixtures.js";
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

const reportPresence = (deviceId: string, features: string[]) =>
	coordinator.upsertPresence({
		groupId: GROUP,
		deviceId,
		addresses: [],
		ttlS: 300,
		capabilities: { sync_features: features },
	});

async function enroll(deviceId: string, features: string[], scopeIds: string[]): Promise<void> {
	await coordinator.enrollDevice(GROUP, { deviceId, fingerprint: deviceId, publicKey: deviceId });
	await reportPresence(deviceId, features);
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

/** Previews a change and returns the preview with the body that confirms it, as the Viewer sends. */
async function reviewedChange(change: ReturnType<typeof garden>) {
	const { preview } = await json(await request("/preview", change));
	const current = preview?.current as { revision: number } | null | undefined;
	const proposed = preview?.proposed as { scope_id: string | null; approved_remotes: string[] };
	return {
		preview,
		body: {
			project_name: change.project_name,
			...proposed,
			expected_revision: current?.revision ?? null,
			source_scope_ids: preview?.source_scope_ids,
			review_digest: preview?.review_digest,
		},
	};
}

/** Previews a change and confirms that preview at once. */
const confirmChange = async (change: ReturnType<typeof garden>) =>
	request("/apply", (await reviewedChange(change)).body);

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
			garden("space-b", {
				approved_remotes: ["example.com/team/garden"],
				expected_revision: null,
				review_digest: body.preview?.review_digest,
			}),
		);

		expect(applied.status).toBe(200);
		expect(await applied.json()).toEqual({ result: "recorded" });
		expect(await coordinator.listProjectSpaces(GROUP)).toMatchObject([
			{ project_name: "garden", scope_id: "space-b", revision: 1 },
		]);
	});

	it("refuses a record that changed since the preview", async () => {
		const reviewed = await reviewedChange(garden("space-b"));
		await confirmChange(garden("space-a"));

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_conflict" });
		expect(await coordinator.listProjectSpaces(GROUP)).toMatchObject([{ scope_id: "space-a" }]);
	});

	it("names older clients in the preview and reports the coordinator holding the change", async () => {
		await enroll("legacy", [], ["space-b"]);

		const reviewed = await reviewedChange(garden("space-b"));
		expect(reviewed.preview?.older_clients).toEqual([
			{ device_id: "legacy", name: null, scope_id: "space-b" },
		]);

		const response = await request("/apply", reviewed.body);
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "older_clients" });
	});

	it("deletes a record", async () => {
		await confirmChange(garden("space-a"));

		const response = await confirmChange(garden(null));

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

		const tooMany = Array.from({ length: 51 }, (_, index) => `example.com/team/garden-${index}`);
		const over = await request("/preview", garden("space-b", { approved_remotes: tooMany }));
		expect(over.status).toBe(400);
		expect(await over.json()).toEqual({ error: "invalid_remote" });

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

		await confirmChange(garden("space-b", remotes));

		expect(await coordinator.listProjectSpaces(GROUP)).toMatchObject([
			{ approved_remotes: ["example.com:2222/team/garden"] },
		]);
	});

	it("answers space_not_found when the coordinator no longer has the Space", async () => {
		const response = await request(
			"/apply",
			garden("space-z", { expected_revision: null, review_digest: "0".repeat(64) }),
		);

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
	it("doesn't count or name the author of memories in a Space this device can't read", async () => {
		const session = store.db
			.prepare(`INSERT INTO sessions(started_at, project, metadata_json)
				VALUES ('now', 'garden', '{"project_name_source":"chosen"}')`)
			.run().lastInsertRowid;
		store.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
					active, scope_id, origin_device_id)
				VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, 'space-a', 'admin')`)
			.run(session);
		const authors = async () =>
			(await json(await request("/preview", garden("space-b")))).preview?.authors;
		expect(await authors()).toEqual([]);
		addReadableTestSpace(store.db, "space-a");
		expect(await authors()).toMatchObject([{ device_id: "admin", memories: 1 }]);
	});

	it("lists devices the coordinator does not list as not counted", async () => {
		await enroll("ghost", [RECORDS_FEATURE], ["space-b"]);
		// The member is in the Space the Project leaves, so no other list names it.
		await confirmChange(garden("space-b"));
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

		const { body } = await reviewedChange(garden("space-b"));

		const response = await request("/apply", { ...body, source_scope_ids: ["space-b"] });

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
		const waiting = Array.from({ length: 7 }, () => review());
		const excess = review();
		const responses = await Promise.all([first, cancelled, ...waiting, excess]);
		expect(responses.map((r) => r.status)).toEqual([200, 503, ...waiting.map(() => 200), 503]);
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
		addReadableTestSpace(store.db, "space-a");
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

/** One memory of garden on this device, which a record for a Space would send to its members. */
function storeGardenMemory(): void {
	const session = store.db
		.prepare(
			`INSERT INTO sessions(started_at, project, metadata_json)
			 VALUES ('now', 'garden', '{"project_name_source":"chosen"}')`,
		)
		.run().lastInsertRowid;
	store.db
		.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, rev,
				active, visibility, scope_id, origin_device_id, project, metadata_json)
			 VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, 1, 'shared', 'local-default', 'admin',
				'garden', '{}')`,
		)
		.run(session);
}

/** Leaves the membership and last presence of a device the coordinator no longer lists. */
async function removeEnrollment(deviceId: string): Promise<void> {
	await coordinator.removeDevice(GROUP, deviceId);
	coordinator.db
		.prepare("UPDATE coordinator_scope_memberships SET status = 'active' WHERE device_id = ?")
		.run(deviceId);
	await reportPresence(deviceId, [RECORDS_FEATURE]);
}

/** Replaces studio with visitor in space-b, so the Space keeps the same number of members. */
async function swapStudioForVisitor(): Promise<void> {
	await coordinator.revokeScopeMembership({
		scopeId: "space-b",
		deviceId: "studio",
		effectId: "revoke:space-b:studio",
	});
	await enroll("visitor", [RECORDS_FEATURE], ["space-b"]);
}

/** Each device whose access the preview changes, with how many memories. */
function accessRows(preview: Record<string, unknown> | undefined) {
	const devices = (preview?.devices ?? []) as Array<Record<string, unknown>>;
	return devices.map((device) => [device.device_id, device.access, device.memories]);
}

describe("confirming who the preview said would receive the Project", () => {
	beforeEach(storeGardenMemory);

	it("refuses when another device took the reviewed one's place, until it is previewed again", async () => {
		const reviewed = await reviewedChange(garden("space-b"));
		expect(accessRows(reviewed.preview)).toEqual([["studio", "gains", 1]]);
		await swapStudioForVisitor();

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_recipients_changed" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);

		const again = await reviewedChange(garden("space-b"));
		expect(accessRows(again.preview)).toEqual([["visitor", "gains", 1]]);
		expect(await (await request("/apply", again.body)).json()).toEqual({ result: "recorded" });
	});

	it("refuses a device that joins between this server's own check and the coordinator's write", async () => {
		const reviewed = await reviewedChange(garden("space-b"));
		const send = globalThis.fetch;
		vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			if (init?.method === "POST") await swapStudioForVisitor();
			return send(input, init);
		});

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_recipients_changed" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
	});

	it.each([
		["another Space", { scope_id: "space-a" }],
		["another remote", { approved_remotes: ["example.com/team/garden"] }],
		["another Project", { project_name: "orchard" }],
	])("refuses a review of one change sent with %s", async (_label, change) => {
		const reviewed = await reviewedChange(garden("space-b"));

		const response = await request("/apply", { ...reviewed.body, ...change });

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_recipients_changed" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("requires the review the preview returned", async () => {
		const response = await request("/apply", garden("space-b", { expected_revision: null }));

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "project_record_invalid" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
	});
});

describe("a reviewed Project change the server accepts or can't verify", () => {
	beforeEach(storeGardenMemory);

	it("still applies after a new memory, a rename or a change to an unrelated Space", async () => {
		const reviewed = await reviewedChange(garden("space-b"));
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, rev,
					active, visibility, scope_id, origin_device_id, project, metadata_json)
				 SELECT session_id, kind, 'second', body_text, created_at, updated_at, rev, active,
					visibility, scope_id, origin_device_id, project, metadata_json FROM memory_items`,
			)
			.run();
		await coordinator.renameDevice(GROUP, "studio", "Studio desk");
		await enroll("visitor", [RECORDS_FEATURE], ["space-a"]);

		const response = await request("/apply", reviewed.body);

		expect(await response.json()).toEqual({ result: "recorded" });
	});

	it("stops sharing even when the Space's members changed or cannot all be verified", async () => {
		await confirmChange(garden("space-b"));
		const reviewed = await reviewedChange(garden(null));
		await swapStudioForVisitor();
		await removeEnrollment("visitor");

		const response = await request("/apply", reviewed.body);

		expect(await response.json()).toEqual({ result: "recorded" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("refuses while a member of the Space cannot be verified, and says so in the preview", async () => {
		await removeEnrollment("studio");
		const reviewed = await reviewedChange(garden("space-b"));
		expect(reviewed.preview).toMatchObject({
			unknown: ["device_not_listed:studio"],
			recipients_verified: false,
		});

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_recipients_unverified" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("passes on that codemem has to be updated to set a Space in this group", async () => {
		const reviewed = await reviewedChange(garden("space-b"));
		const send = globalThis.fetch;
		vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
			/\/project-spaces\/reviewed(-access)?$/.test(String(input))
				? Response.json({ error: "codemem_update_required" }, { status: 409 })
				: send(input, init),
		);

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "codemem_update_required" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("refuses a coordinator that cannot check the reviewed recipients when it writes", async () => {
		const reviewed = await reviewedChange(garden("space-b"));
		const send = globalThis.fetch;
		// An older coordinator has no route for a reviewed write.
		vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
			/\/project-spaces\/reviewed(-access)?$/.test(String(input))
				? new Response("404 Not Found", { status: 404 })
				: send(input, init),
		);

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "coordinator_outdated" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
	});
});

describe("a review of a Project whose record was written and deleted since", () => {
	beforeEach(storeGardenMemory);

	/** Another admin files a Project into space-a, then deletes the record. */
	async function setAndDelete(projectName: string): Promise<void> {
		for (const scopeId of ["space-a", null])
			await coordinator.setProjectSpace({
				groupId: GROUP,
				projectName,
				scopeId,
				approvedRemotes: [],
				effectId: `${projectName}:${scopeId}`,
			});
	}

	it("is refused, until the change is previewed again", async () => {
		const reviewed = await reviewedChange(garden("space-b"));
		await setAndDelete("garden");

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_recipients_changed" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);

		expect(await (await confirmChange(garden("space-b"))).json()).toEqual({ result: "recorded" });
		expect(await coordinator.listProjectSpaces(GROUP)).toMatchObject([{ revision: 3 }]);
	});

	it("is refused by the coordinator when that happens after this server's own check", async () => {
		const reviewed = await reviewedChange(garden("space-b"));
		const send = globalThis.fetch;
		vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			if (init?.method === "POST") await setAndDelete("garden");
			return send(input, init);
		});

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_conflict" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("still applies when only another Project's record was", async () => {
		const reviewed = await reviewedChange(garden("space-b"));
		await setAndDelete("orchard");

		expect(await (await request("/apply", reviewed.body)).json()).toEqual({ result: "recorded" });
	});
});

describe("stopping sharing once the preview is confirmed", () => {
	beforeEach(storeGardenMemory);

	/** Previews the deletion of garden's record in space-b while its memory sits in space-a. */
	async function reviewedDeletion() {
		await confirmChange(garden("space-b"));
		store.db.prepare("UPDATE memory_items SET scope_id = 'space-a'").run();
		return reviewedChange(garden(null));
	}

	/** Every read from the coordinator fails from now on. Writes still reach it. */
	function failReads(): void {
		const send = globalThis.fetch;
		vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			if (init?.method !== "POST") throw new Error("offline");
			return send(input, init);
		});
	}

	it("needs no other read from the coordinator, and notifies the previewed Spaces", async () => {
		const reviewed = await reviewedDeletion();
		expect(reviewed.body.source_scope_ids).toEqual(["space-a"]);
		failReads();

		const response = await request("/apply", reviewed.body);

		expect(await response.json()).toEqual({ result: "recorded" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([]);
		expect(
			await coordinator.listProjectSpaceChanges({ groupId: GROUP, scopeIds: ["space-a"] }),
		).toMatchObject([{ from_scope_id: "space-b", source_scope_ids: ["space-a"] }]);
	});

	it("still refuses a record that changed since the preview", async () => {
		const reviewed = await reviewedDeletion();
		await confirmChange(garden("space-a"));
		failReads();

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_conflict" });
		expect(await coordinator.listProjectSpaces(GROUP)).toMatchObject([{ scope_id: "space-a" }]);
	});

	it.each([
		["other source Spaces", { source_scope_ids: [] }],
		["another Project", { project_name: "orchard" }],
	])("refuses a deletion that names %s than the preview", async (_label, altered) => {
		const reviewed = await reviewedDeletion();

		const response = await request("/apply", { ...reviewed.body, ...altered });

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_conflict" });
		expect(await coordinator.listProjectSpaces(GROUP)).toHaveLength(1);
	});

	it("refuses a deletion of a newer revision than the preview showed", async () => {
		const reviewed = await reviewedDeletion();
		await confirmChange(garden("space-a"));
		const [record] = await coordinator.listProjectSpaces(GROUP);
		const newer = { ...reviewed.body, expected_revision: record?.revision };

		const response = await request("/apply", newer);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_conflict" });
		expect(await coordinator.listProjectSpaces(GROUP)).toEqual([record]);
	});

	it("does not take a review of another change as consent to stop sharing", async () => {
		await confirmChange(garden("space-b"));
		const reviewed = await reviewedChange(garden("space-a"));

		const response = await request("/apply", { ...reviewed.body, scope_id: null });

		expect(response.status).toBe(409);
		expect(await coordinator.listProjectSpaces(GROUP)).toHaveLength(1);
	});

	it("asks for a new preview when a previewed source Space closed since", async () => {
		const reviewed = await reviewedDeletion();
		await coordinator.updateScope({ scopeId: "space-a", status: "inactive" });

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "project_record_conflict" });
		expect(await (await confirmChange(garden(null))).json()).toEqual({ result: "recorded" });
	});

	it("still waits for a member whose last presence can't read records", async () => {
		await confirmChange(garden("space-b"));
		await removeEnrollment("studio");
		await reportPresence("studio", []);
		const reviewed = await reviewedChange(garden(null));
		// The preview can't tell: the coordinator doesn't list the device.
		expect(reviewed.preview).toMatchObject({
			older_clients: [],
			unknown: ["device_not_listed:studio"],
		});

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "older_clients" });
		expect(await coordinator.listProjectSpaces(GROUP)).toHaveLength(1);
	});
});

describe("the split review list", () => {
	beforeEach(async () => {
		addReadableTestSpace(store.db, "space-a");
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
						{ scope_id: "space-a", label: "Label space-a", memories: 1 },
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
			unreadable: 0,
		});
	});

	it("lists nothing without a coordinator", async () => {
		const response = await request("/review", undefined, {
			syncCoordinatorUrl: "",
			syncCoordinatorGroups: [],
		});

		expect(await response.json()).toEqual({ items: [], unreadable: 0 });
	});
});

describe("a record write whose answer says nothing", () => {
	/** Answers the write in the coordinator's place, or loses its answer. */
	function answerWrites(answer: () => Response) {
		const app = globalThis.fetch;
		vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
			init?.method === "POST" && String(input).includes("/project-spaces")
				? Promise.resolve().then(answer)
				: app(input, init),
		);
	}

	it.each([
		["an empty 200", () => Response.json({})],
		["a 204", () => new Response(null, { status: 204 })],
		["a 503", () => Response.json({ error: "unavailable" }, { status: 503 })],
		[
			"no answer",
			(): Response => {
				throw new TypeError("fetch failed");
			},
		],
	])("is shown as unconfirmed: %s", async (_name, answer) => {
		const reviewed = await reviewedChange(garden("space-b"));
		answerWrites(answer);

		const response = await request("/apply", reviewed.body);

		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ error: "project_record_unconfirmed" });
	});

	it("is unconfirmed for a deletion too", async () => {
		await confirmChange(garden("space-a"));
		const reviewed = await reviewedChange(garden(null));
		answerWrites(() => Response.json({ error: "unavailable" }, { status: 503 }));

		const response = await request("/apply", reviewed.body);

		expect(await response.json()).toEqual({ error: "project_record_unconfirmed" });
	});
});

/** Stores a garden memory the way a hook on a device with a coordinator does. */
function captureGarden(): number {
	const dir = mkdtempSync(join(tmpdir(), "codemem-kept-local-route-"));
	const path = join(dir, "config.json");
	writeFileSync(
		path,
		JSON.stringify({ sync_coordinator_url: ORIGIN, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", path);
	const session = store.startSession({ project: "garden", cwd: "/work/garden" });
	const id = store.remember(session, "discovery", "Watering", "Water the beds at dawn.");
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
	return id;
}

/** Makes this device a member of a coordinator Space, so its key can read it. */
async function joinCoordinatorSpace(scopeId: string, keysDir: string): Promise<void> {
	store.db
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, 'Workshop', 'team', 'coordinator', ?, ?, 1, 'active', 'now', 'now')`)
		.run(scopeId, authorityId(ORIGIN), GROUP);
	store.db
		.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, 'now')`)
		.run(scopeId, store.deviceId);
	await refreshTestScopeRows(store.db, {}, { keysDir });
}

/** A garden memory that a mapping puts in a Space the coordinator has no record for. */
function holdGarden(): void {
	store.db
		.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
			priority, source, created_at, updated_at) VALUES ('/work/garden', 'garden', 'space-a', 0,
			'user', 'now', 'now')`)
		.run();
	captureGarden();
}

/** One app for several reads, so they share the report it keeps. */
function viewer() {
	const app = projectRecordRoutes(
		() => store,
		() => ({ ...readCoordinatorSyncConfig({}), ...ADMIN }),
	);
	const read = async () =>
		(await json(await app.request(`${PROJECT_RECORDS_PATH}/kept-local`))).items;
	return { app, read };
}

describe("the Projects kept on this device", () => {
	const items = async () => (await json(await request("/kept-local"))).items;

	it("lists a held Project, and nothing without a coordinator", async () => {
		holdGarden();

		expect(await items()).toEqual([
			expect.objectContaining({ project_name: "garden", memories: 1, reason: "no_record" }),
		]);
		const alone = await request("/kept-local", undefined, {
			syncCoordinatorUrl: "",
			syncCoordinatorGroups: [],
		});
		expect(await alone.json()).toEqual({ items: [] });
	});
});

describe("how long the kept-local report is reused", () => {
	it("reuses the report for a minute while the database is unchanged", async () => {
		const { read } = viewer();
		holdGarden();
		const prepare = vi.spyOn(store.db, "prepare");
		const reports = () =>
			prepare.mock.calls.filter(([sql]) => String(sql).includes("MAX(memory_items.created_at)"))
				.length;
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		await read();

		clock.mockReturnValue(start + 59_000);
		expect(await read()).toHaveLength(1);
		expect(reports()).toBe(1);
		clock.mockReturnValue(start + 60_000);
		await read();
		expect(reports()).toBe(2);
		clock.mockRestore();
	});

	it("follows this device's access once its key changes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "codemem-kept-local-key-"));
		try {
			const { deviceId } = store;
			store.close();
			store = new MemoryStore(join(dir, "mem.sqlite"), {
				runtimeSigningKey: { deviceId, publicKey: CANONICAL_PUBLIC_KEY },
			});
			await joinCoordinatorSpace("space-a", join(dir, "keys"));
			store.db
				.prepare("UPDATE memory_items SET scope_id = 'space-a' WHERE id = ?")
				.run(captureGarden());
			captureGarden();
			const { read } = viewer();
			expect(await read()).toHaveLength(1);

			// The key decides which of a coordinator's Spaces are readable, and isn't in the database.
			vi.spyOn(store, "localReader").mockReturnValue({ deviceId: store.deviceId, publicKey: null });

			expect(await read()).toEqual([]);
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads the report again after another connection writes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "codemem-kept-local-writes-"));
		try {
			store.close();
			store = new MemoryStore(join(dir, "mem.sqlite"));
			const { read } = viewer();
			holdGarden();
			expect(await read()).toHaveLength(1);

			const other = new MemoryStore(store.dbPath);
			other.db.exec("DELETE FROM memory_items");
			other.close();

			expect(await read()).toEqual([]);
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads the report again as soon as the device caches a record", async () => {
		const { read } = viewer();
		holdGarden();
		expect(await read()).toEqual([expect.objectContaining({ reason: "no_record" })]);

		// The next sync caches the record. The kept report is less than a minute old.
		await confirmTestProjectSpaces(store.db, {
			coordinatorUrl: ORIGIN,
			groupId: GROUP,
			records: { garden: "space-a" },
		});

		expect(await read()).toEqual([expect.objectContaining({ reason: "no_access" })]);
	});

	it("stops naming a Project once an older Space becomes the coordinator's", async () => {
		const { read } = viewer();
		// A Space set up by hand: this device reads what it wrote there without being a member.
		addReadableTestSpace(store.db, "space-a");
		const setAuthority = store.db.prepare(
			"UPDATE replication_scopes SET authority_type = ? WHERE scope_id = 'space-a'",
		);
		setAuthority.run("manual");
		store.db
			.prepare(
				"UPDATE memory_items SET scope_id = 'space-a', origin_device_id = 'local', import_key = NULL WHERE id = ?",
			)
			.run(captureGarden());
		captureGarden();
		expect(await read()).toHaveLength(1);

		setAuthority.run("coordinator");

		expect(await read()).toEqual([]);
	});

	it("stops naming a Project once this device can't read its earlier memories", async () => {
		const { read } = viewer();
		addReadableTestSpace(store.db, "space-a");
		store.db
			.prepare("UPDATE memory_items SET scope_id = 'space-a' WHERE id = ?")
			.run(captureGarden());
		captureGarden();
		expect(await read()).toHaveLength(1);

		// The Space becomes a coordinator's, and this device is no member of it.
		store.db
			.prepare(`UPDATE replication_scopes SET authority_type = 'coordinator', coordinator_id = ?,
				group_id = ? WHERE scope_id = 'space-a'`)
			.run(ORIGIN, GROUP);

		expect(await read()).toEqual([]);
	});
});
