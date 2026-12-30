/* ADR 0009 Decision 2: `codemem coordinator project` previews, confirms and writes records. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	readCodememConfigFile: vi.fn(),
	confirm: vi.fn(),
	isCancel: vi.fn((value) => typeof value === "symbol"),
	log: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	readCodememConfigFile: mocks.readCodememConfigFile,
}));
vi.mock("@clack/prompts", () => ({
	confirm: mocks.confirm,
	isCancel: mocks.isCancel,
	log: mocks.log,
}));

import { BetterSqliteCoordinatorStore, createCoordinatorApp, MemoryStore } from "@codemem/core";
import { readCoordinatorSyncConfig } from "../../../core/src/coordinator-sync-config.js";
import { applyProjectSpaceRefiles } from "../../../core/src/project-space-refile.js";
import { applyProjectSpaceRemovals } from "../../../core/src/project-space-send.js";
import {
	addReadableTestSpace,
	confirmTestProjectSpaces,
} from "../../../core/src/project-space-test-fixtures.js";
import { refreshTestScopeRows } from "../../../core/src/scope-membership-cache-test-fixtures.js";
import { ensureDeviceIdentity, loadPublicKey } from "../../../core/src/sync-identity.js";
import { buildCoordinatorProjectCommand } from "./coordinator-project.js";

const ORIGIN = "https://coordinator.example.test";
/** The sync feature a client that reads Project records reports in its presence. */
const PROJECT_SPACE_RECORDS_FEATURE = "project_space_records_v1";
const GROUP = "team";
const SECRET = "fixture-admin-secret";
const config = {
	sync_coordinator_url: ORIGIN,
	sync_coordinator_admin_secret: SECRET,
	sync_coordinator_group: GROUP,
};

let dir: string;
let dbPath: string;
let store: BetterSqliteCoordinatorStore;
let requests: Array<{ method: string; body: Record<string, unknown> | null }>;
const tty = {
	stdin: Object.getOwnPropertyDescriptor(process.stdin, "isTTY"),
	stdout: Object.getOwnPropertyDescriptor(process.stdout, "isTTY"),
};
const setTty = (value: boolean) => {
	for (const stream of [process.stdin, process.stdout])
		Object.defineProperty(stream, "isTTY", { configurable: true, value });
};

/** The rule that ties a secret to an address reads the config file itself. */
function save(saved: Record<string, string>): void {
	const path = join(dir, "config.json");
	writeFileSync(path, JSON.stringify(saved));
	vi.stubEnv("CODEMEM_CONFIG", path);
	mocks.readCodememConfigFile.mockReturnValue({ ...saved });
}

const reportPresence = (deviceId: string) =>
	store.upsertPresence({
		groupId: GROUP,
		deviceId,
		addresses: [],
		ttlS: 300,
		capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
	});

async function enroll(deviceId: string, scopeIds: string[]): Promise<void> {
	await store.enrollDevice(GROUP, { deviceId, fingerprint: deviceId, publicKey: deviceId });
	await reportPresence(deviceId);
	for (const scopeId of scopeIds)
		await store.grantScopeMembership({
			scopeId,
			deviceId,
			effectId: `grant:${scopeId}:${deviceId}`,
			membershipEpoch: 1,
		});
}

beforeEach(async () => {
	vi.resetAllMocks();
	process.exitCode = undefined;
	setTty(false);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", undefined);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", undefined);
	mocks.isCancel.mockImplementation((value) => typeof value === "symbol");
	vi.spyOn(console, "log").mockImplementation(() => {});
	dir = mkdtempSync(join(tmpdir(), "codemem-coordinator-project-"));
	dbPath = join(dir, "mem.sqlite");
	save(config);
	const local = new MemoryStore(dbPath);
	local.db
		.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES ('admin', 'k', 'fp', 'now')",
		)
		.run();
	// One memory this device wrote for garden, which a record for B would move there.
	const session = local.db
		.prepare(`INSERT INTO sessions(started_at, project, metadata_json)
			VALUES ('now', 'garden', '{"project_name_source":"chosen"}')`)
		.run().lastInsertRowid;
	local.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			active, scope_id, origin_device_id, project)
			VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, 'local-default', 'admin', 'garden')`)
		.run(session);
	local.close();
	store = new BetterSqliteCoordinatorStore(":memory:");
	vi.spyOn(store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => store,
		requestVerifier: async () => false,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
	});
	requests = [];
	vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const request = new Request(input, init);
		const text = request.method === "POST" ? await request.clone().text() : "";
		requests.push({ method: request.method, body: text ? JSON.parse(text) : null });
		return app.request(request);
	});
	await store.createGroup(GROUP);
	for (const scopeId of ["space-a", "space-b"])
		await store.createScope({ scopeId, label: scopeId, groupId: GROUP, membershipEpoch: 1 });
	await enroll("admin", ["space-a", "space-b"]);
	await enroll("studio", ["space-b"]);
});

afterEach(() => {
	for (const [name, descriptor] of Object.entries(tty)) {
		const stream = name === "stdin" ? process.stdin : process.stdout;
		if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
		else Reflect.deleteProperty(stream, "isTTY");
	}
	process.exitCode = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

const run = (...args: string[]) =>
	buildCoordinatorProjectCommand().parseAsync([...args, "--db-path", dbPath], { from: "user" });
const runList = (...args: string[]) =>
	buildCoordinatorProjectCommand().parseAsync(["list", ...args], { from: "user" });
const printed = () =>
	vi
		.mocked(console.log)
		.mock.calls.map((call) => String(call[0]))
		.join("\n");
const lastJson = () => JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]));
const writes = () => requests.filter((request) => request.method === "POST");
const records = async () => store.listProjectSpaces(GROUP);

/** Marks the database as changed by a release that this one can't open. */
function upgradeByNewerRelease(path: string): void {
	const newer = new MemoryStore(path);
	newer.db
		.prepare("INSERT INTO schema_migrations VALUES (9999, 'from_a_newer_release', ?, 1)")
		.run("2026-12-25T00:00:00.000Z");
	newer.close();
}

describe("codemem coordinator project", () => {
	it("sets a record with --yes and prints the preview and result as JSON", async () => {
		await run(
			"set",
			"garden",
			"space-b",
			"--remote",
			"git@example.test:team/garden.git",
			"--yes",
			"--json",
		);

		const output = lastJson();
		expect(output.result).toBe("recorded");
		expect(output.preview.devices.map((d: { device_id: string }) => d.device_id)).toEqual([
			"studio",
		]);
		expect(writes()[0]?.body).toMatchObject({
			project_name: "garden",
			scope_id: "space-b",
			approved_remotes: ["example.test/team/garden"],
			expected_revision: null,
		});
		expect(process.exitCode).toBeUndefined();
	});

	it("keeps the port of a remote given in approved form", async () => {
		await run("set", "garden", "space-b", "--remote", "example.test:2222/team/garden", "--yes");

		expect(writes()[0]?.body).toMatchObject({
			approved_remotes: ["example.test:2222/team/garden"],
		});
	});

	it("shows the preview and writes nothing without confirmation", async () => {
		await run("set", "garden", "space-b", "--json");

		expect(lastJson().result).toBe("not_confirmed");
		expect(writes()).toEqual([]);
	});

	it("asks in a terminal and writes only after a yes", async () => {
		setTty(true);
		mocks.confirm.mockResolvedValueOnce(false);
		await run("set", "garden", "space-b");
		expect(writes()).toEqual([]);
		expect(printed()).toContain("garden: This device only → space-b");
		expect(printed()).toContain("- studio: 1 memory");

		mocks.confirm.mockResolvedValueOnce(true);
		await run("set", "garden", "space-b");
		expect(mocks.confirm).toHaveBeenCalledTimes(2);
		expect(writes()).toHaveLength(1);
		expect(mocks.log.success).toHaveBeenCalled();
	});

	it("deletes a record at the revision it previewed", async () => {
		await run("set", "garden", "space-b", "--yes", "--json");

		await run("delete", "garden", "--yes", "--json");

		expect(lastJson().result).toBe("recorded");
		expect(writes()[1]?.body).toMatchObject({ scope_id: null, expected_revision: 1 });
		expect(await records()).toEqual([]);
	});

	it("does not apply incomplete evidence with --yes", async () => {
		// garden is in a Space this admin device is not in, so it cannot count what moves.
		await store.createScope({
			scopeId: "space-c",
			label: "space-c",
			groupId: GROUP,
			membershipEpoch: 1,
		});
		await store.grantScopeMembership({
			scopeId: "space-c",
			deviceId: "studio",
			effectId: "grant:space-c:studio",
			membershipEpoch: 1,
		});
		await store.setProjectSpace({
			groupId: GROUP,
			projectName: "garden",
			scopeId: "space-c",
			approvedRemotes: [],
			effectId: "seed",
		});

		await run("set", "garden", "space-a", "--yes", "--json");

		expect(lastJson()).toMatchObject({
			result: "needs_review",
			preview: { unknown: ["old_space_not_counted"], needs_review: true },
		});
		expect(writes()).toEqual([]);
		expect(process.exitCode).toBe(1);
	});

	it("lists the group's records", async () => {
		await run("set", "garden", "space-b", "--yes", "--json");

		await runList("--json");
		expect(lastJson()).toMatchObject([
			{ project_name: "garden", scope_id: "space-b", revision: 1 },
		]);

		await runList();
		expect(printed()).toContain("garden: space-b, revision 1");
	});

	it("reports a Space the coordinator does not have", async () => {
		await run("set", "garden", "space-z", "--yes");

		expect(mocks.log.error).toHaveBeenCalledWith("The coordinator has no Space space-z.");
		expect(process.exitCode).toBe(1);
	});
});

describe("a coordinator that gives no access revisions", () => {
	beforeEach(() => {
		const send = fetch;
		vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
			const response = await send(input, init);
			if (init?.method !== "GET" || !String(input).includes("project_name=")) return response;
			const { space_access_revisions: _, ...body } = (await response.json()) as {
				space_access_revisions?: unknown;
			};
			return Response.json(body);
		});
	});

	it("says once that access changes aren't checked, and writes the record", async () => {
		await run("set", "garden", "space-b", "--yes");

		const warned = mocks.log.warn.mock.calls.filter(([text]) =>
			String(text).includes("This coordinator is older"),
		);
		expect(warned).toHaveLength(1);
		expect(await records()).toHaveLength(1);
	});
});

describe("a group that now takes only a write that checks access", () => {
	beforeEach(() => {
		const send = fetch;
		vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
			init?.method === "POST"
				? Response.json({ error: "codemem_update_required" }, { status: 409 })
				: send(input, init),
		);
	});

	it("says to update codemem, and writes nothing", async () => {
		await run("set", "garden", "space-b", "--yes");

		expect(mocks.log.warn).toHaveBeenCalledWith(expect.stringContaining("Update codemem"));
		expect(process.exitCode).toBe(1);
		expect(await records()).toEqual([]);
	});
});

describe("confirming who the preview said would receive the Project", () => {
	/** Replaces studio with visitor in space-b, so the Space keeps the same number of members. */
	async function swapStudioForVisitor(): Promise<void> {
		await store.revokeScopeMembership({
			scopeId: "space-b",
			deviceId: "studio",
			effectId: "revoke:space-b:studio",
		});
		await enroll("visitor", ["space-b"]);
	}

	it("writes nothing when another device takes a reviewed one's place at the prompt", async () => {
		setTty(true);
		mocks.confirm.mockImplementationOnce(async () => {
			await swapStudioForVisitor();
			return true;
		});

		await run("set", "garden", "space-b");

		expect(printed()).toContain("- studio: 1 memory");
		expect(mocks.log.warn).toHaveBeenCalledWith(
			expect.stringContaining("changed after this preview. Nothing was written."),
		);
		expect(process.exitCode).toBe(1);
		expect(await records()).toEqual([]);

		// The next run previews the new device, and only a new confirmation writes.
		mocks.confirm.mockResolvedValueOnce(true);
		await run("set", "garden", "space-b");
		expect(printed()).toContain("- visitor: 1 memory");
		expect(await records()).toMatchObject([{ scope_id: "space-b", revision: 1 }]);
	});

	it("never asks to confirm recipients it can't verify, but still deletes the record", async () => {
		await run("set", "garden", "space-b", "--yes", "--json");
		// studio's enrollment is gone. Its membership and last presence stayed behind.
		await store.removeDevice(GROUP, "studio");
		await reportPresence("studio");
		store.db
			.prepare(
				"UPDATE coordinator_scope_memberships SET status = 'active' WHERE device_id = 'studio'",
			)
			.run();
		setTty(true);
		mocks.confirm.mockResolvedValue(true);

		await run("set", "garden", "space-a");

		expect(mocks.confirm).not.toHaveBeenCalled();
		expect(printed()).toContain(
			"Can't confirm which devices would receive this Project: device_not_listed:studio",
		);
		expect(process.exitCode).toBe(1);
		expect(await records()).toMatchObject([{ scope_id: "space-b", revision: 1 }]);

		await run("delete", "garden");
		expect(mocks.confirm).toHaveBeenCalledTimes(1);
		expect(await records()).toEqual([]);
	});
});

describe("the coordinator address and admin secret", () => {
	const SECRET_VARIABLE = "CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET";

	it("takes the admin secret from the environment", async () => {
		save({ sync_coordinator_url: ORIGIN, sync_coordinator_group: GROUP });
		vi.stubEnv(SECRET_VARIABLE, SECRET);

		await run("set", "garden", "space-b", "--yes", "--json");

		expect(await records()).toMatchObject([{ scope_id: "space-b" }]);
	});

	it("names what is missing", async () => {
		mocks.readCodememConfigFile.mockReturnValue({ sync_coordinator_url: ORIGIN });

		await runList("--json");

		expect(JSON.stringify(lastJson())).toContain(SECRET_VARIABLE);
		expect(requests).toEqual([]);
	});

	it("keeps the saved admin secret from another address in the environment", async () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", "https://elsewhere.example.test");

		await runList("--json");

		expect(lastJson().error).toBe("admin_secret_not_sent");
		expect(JSON.stringify(lastJson())).not.toContain(SECRET);
		expect(requests).toEqual([]);
	});
});

describe("an admin secret whose config is rewritten while the command runs", () => {
	it("still goes nowhere else", async () => {
		save({});
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", "https://elsewhere.example.test");
		mocks.readCodememConfigFile.mockReturnValue({
			...config,
			sync_coordinator_admin_secret: "fixture-rewritten-secret",
		});

		await runList("--json");

		expect(lastJson().error).toBe("admin_secret_not_sent");
		expect(requests).toEqual([]);
	});
});

describe("a coordinator reply that repeats the admin secret", () => {
	it.each([
		["the error code", 400, { error: `refused ${SECRET}` }],
		["a field", 200, { items: [{ project_name: SECRET, scope_id: SECRET, revision: 1 }] }],
	])("isn't printed when it is in %s", async (_, status, reply) => {
		vi.stubGlobal("fetch", async () => Response.json(reply, { status }));

		await runList("--json");
		await runList();

		const all = JSON.stringify([vi.mocked(console.log).mock.calls, mocks.log.error.mock.calls]);
		expect(all).not.toContain(SECRET);
		expect(all).not.toBe("[[],[]]");
	});
});

describe("losing the local database at the prompt", () => {
	/** Answers yes to the prompt, after making the local database impossible to open. */
	function loseDatabaseAtPrompt(): void {
		mocks.confirm.mockImplementation(async () => {
			rmSync(dbPath, { force: true });
			mkdirSync(dbPath);
			return true;
		});
	}

	it("deletes the record when the local database is lost at the prompt", async () => {
		await run("set", "garden", "space-b", "--yes");
		setTty(true);
		loseDatabaseAtPrompt();

		await run("delete", "garden");

		expect(await records()).toEqual([]);
		expect(mocks.log.error).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	it("writes no record when the local database is lost at the prompt of a set", async () => {
		setTty(true);
		loseDatabaseAtPrompt();

		await run("set", "garden", "space-b");

		expect(writes()).toEqual([]);
		expect(mocks.log.error).toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
	});
});

describe("deleting a record once the prompt is confirmed", () => {
	/** Confirms the prompt after `meanwhile`, with every later read from the coordinator failing. */
	function confirmOffline(meanwhile: () => Promise<unknown> = async () => {}): void {
		setTty(true);
		mocks.confirm.mockImplementationOnce(async () => {
			await meanwhile();
			const send = globalThis.fetch;
			vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				if (init?.method !== "POST") throw new Error("offline");
				return send(input, init);
			});
			return true;
		});
	}

	it("needs no other read from the coordinator, and notifies the previewed Spaces", async () => {
		await recordedElsewhere();
		confirmOffline();

		await run("delete", "garden");

		expect(mocks.log.success).toHaveBeenCalled();
		expect(await records()).toEqual([]);
		expect(writes().at(-1)?.body).toMatchObject({
			scope_id: null,
			expected_revision: 1,
			source_scope_ids: ["space-a"],
		});
	});

	it("still refuses a record another admin changed at the prompt", async () => {
		await run("set", "garden", "space-b", "--yes", "--json");
		confirmOffline(() =>
			store.setProjectSpace({
				groupId: GROUP,
				projectName: "garden",
				scopeId: "space-a",
				approvedRemotes: [],
				effectId: "other-admin",
			}),
		);

		await run("delete", "garden");

		expect(process.exitCode).toBe(1);
		expect(await records()).toMatchObject([{ scope_id: "space-a", revision: 2 }]);
	});
});

describe("codemem coordinator project with memories already in a Space", () => {
	it("names that Space in the write so its members read the change", async () => {
		const local = new MemoryStore(dbPath);
		local.db.prepare("UPDATE memory_items SET scope_id = 'space-a', visibility = 'shared'").run();
		local.close();

		await run("set", "garden", "space-b", "--yes", "--json");

		expect(lastJson().result).toBe("recorded");
		expect(writes()[0]?.body).toMatchObject({ scope_id: "space-b", source_scope_ids: ["space-a"] });
		expect(
			await store.listProjectSpaceChanges({ groupId: GROUP, scopeIds: ["space-a"] }),
		).toHaveLength(1);
	});
});

/** Confirms a device's records with the changes it reads, as its next sync's refresh would. */
async function readChanges(
	path: string,
	records: Record<string, string>,
	changes: Array<{ left: string | null; entered: string | null }>,
) {
	const device = new MemoryStore(path);
	await confirmTestProjectSpaces(device.db, {
		coordinatorUrl: ORIGIN,
		groupId: GROUP,
		records,
		changes: changes.map(({ left, entered }) => ({
			revision: 2,
			project_name: "garden",
			left_scope_id: left,
			entered_scope_id: entered,
		})),
	});
	return device;
}

const scopesOf = (device: MemoryStore) =>
	device.db.prepare("SELECT scope_id FROM memory_items WHERE active = 1").pluck().all();

/** garden is recorded in space-b, and this device's memory sits in space-a. */
async function recordedElsewhere(): Promise<void> {
	await run("set", "garden", "space-b", "--yes", "--json");
	const local = new MemoryStore(dbPath);
	local.db.prepare("UPDATE memory_items SET scope_id = 'space-a'").run();
	local.close();
}

/** Lets this device read what it holds in space-a, so that the preview counts it. */
function makeSpaceReadable(): void {
	const local = new MemoryStore(dbPath);
	addReadableTestSpace(local.db, "space-a");
	local.close();
}

/**
 * The changes a member of these Spaces reads, as the coordinator's member route lists them: one
 * per Space of its own the Project left, entering the record's Space only when it is one.
 */
async function changesFor(spaces: string[]) {
	const all = await store.listProjectSpaceChanges({ groupId: GROUP, scopeIds: spaces });
	return all.flatMap((change) => {
		const entered =
			change.to_scope_id && spaces.includes(change.to_scope_id) ? change.to_scope_id : null;
		const left = [change.from_scope_id, ...change.source_scope_ids].filter(
			(scopeId): scopeId is string => !!scopeId && spaces.includes(scopeId),
		);
		return (left.length ? [...new Set(left)] : [null]).map((leftScopeId) => ({
			revision: change.revision,
			project_name: change.project_name,
			left_scope_id: leftScopeId,
			entered_scope_id: entered,
		}));
	});
}

/** Records the device as an active member of these coordinator Spaces, as its membership cache would. */
function joinSpaces(device: MemoryStore, spaces: string[]): void {
	const deviceId = device.db.prepare("SELECT device_id FROM sync_device").pluck().get();
	for (const scopeId of spaces) {
		device.db
			.prepare(`INSERT OR IGNORE INTO replication_scopes(scope_id, label, kind, authority_type,
				group_id, membership_epoch, status, created_at, updated_at)
				VALUES (?, ?, 'team', 'coordinator', ?, 1, 'active', 'now', 'now')`)
			.run(scopeId, scopeId, GROUP);
		device.db
			.prepare(`INSERT OR IGNORE INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, 'now')`)
			.run(scopeId, deviceId);
	}
}

/** Gives a device a real key and memberships for it, so that it may read its coordinator Spaces. */
async function proveMemberships(device: MemoryStore, deviceId: string): Promise<void> {
	const keysDir = join(dir, `${deviceId}-keys`);
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	device.db.exec("DELETE FROM sync_device");
	ensureDeviceIdentity(device.db, { deviceId, keysDir });
	device.db.exec(
		"UPDATE replication_scopes SET coordinator_id = 'coordinator' WHERE group_id > ''",
	);
	await refreshTestScopeRows(device.db, { [deviceId]: loadPublicKey(keysDir) ?? "" }, { keysDir });
}

/** Refreshes a device's records with every change its Spaces read, then applies them. */
async function syncDevice(path: string, spaces: string[]) {
	const device = new MemoryStore(path);
	try {
		joinSpaces(device, spaces);
		await confirmTestProjectSpaces(device.db, {
			coordinatorUrl: ORIGIN,
			groupId: GROUP,
			records: spaces.includes("space-b") ? { garden: "space-b" } : {},
			changes: await changesFor(spaces),
		});
		const settings = readCoordinatorSyncConfig(config);
		applyProjectSpaceRemovals(device.db, settings);
		applyProjectSpaceRefiles(device.db, settings);
		return scopesOf(device);
	} finally {
		device.close();
	}
}

/**
 * A device holding a copy of garden in this Space, received from an author that had no device id
 * yet, so its origin is "local". Returns its database path.
 */
function peerCopy(deviceId: string, scopeId: string): string {
	const path = join(dir, `${deviceId}.sqlite`);
	const peer = new MemoryStore(path);
	try {
		peer.db
			.prepare(
				"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, 'k', 'fp', 'now')",
			)
			.run(deviceId);
	} finally {
		peer.close();
	}
	peerCopyIn(path, scopeId);
	return path;
}

/** Adds a copy of garden that another device sent, before it had a device id, to a database. */
function peerCopyIn(path: string, scopeId: string): void {
	const device = new MemoryStore(path);
	try {
		const session = device.db
			.prepare(`INSERT INTO sessions(started_at, project, user, tool_version)
				VALUES ('now', 'garden', 'sync', 'sync_replication')`)
			.run().lastInsertRowid;
		device.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				active, scope_id, origin_device_id, project)
				VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, ?, 'local', 'garden')`)
			.run(session, scopeId);
	} finally {
		device.close();
	}
}

/** An author device whose own memory of garden sits in this coordinator Space. */
function authorWithMemoryIn(deviceId: string, scopeId: string): string {
	const path = join(dir, `${deviceId}.sqlite`);
	const author = new MemoryStore(path);
	try {
		author.db
			.prepare(
				"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, 'k', 'fp', 'now')",
			)
			.run(deviceId);
		author.db
			.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, group_id,
				membership_epoch, status, created_at, updated_at)
				VALUES (?, ?, 'team', 'coordinator', ?, 1, 'active', 'now', 'now')`)
			.run(scopeId, scopeId, GROUP);
		const session = author.db
			.prepare(`INSERT INTO sessions(started_at, project, metadata_json)
				VALUES ('now', 'garden', '{"project_name_source":"chosen"}')`)
			.run().lastInsertRowid;
		author.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				active, scope_id, origin_device_id, project)
				VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, ?, ?, 'garden')`)
			.run(session, scopeId, deviceId);
	} finally {
		author.close();
	}
	return path;
}

describe("writing the record a Project already has", () => {
	it("writes the record it already has again, so devices file their Local-only memories", async () => {
		// garden is recorded in space-a, but this device's memory still sits in Local only.
		await run("set", "garden", "space-a", "--yes", "--json");

		await run("set", "garden", "space-a", "--yes", "--json");

		const { preview, result } = lastJson();
		expect(result).toBe("recorded");
		expect(preview.unchanged).toBe(false);
		expect(preview.authors).toEqual([expect.objectContaining({ device_id: "admin", memories: 1 })]);
		expect((await records()).map((record) => record.revision)).toEqual([2]);
		// The new revision reaches this device, which files the memory.
		const local = await readChanges(dbPath, { garden: "space-a" }, [
			{ left: "space-a", entered: "space-a" },
		]);
		try {
			joinSpaces(local, ["space-a"]);
			applyProjectSpaceRefiles(local.db, readCoordinatorSyncConfig(config));
			expect(scopesOf(local)).toEqual(["space-a"]);
		} finally {
			local.close();
		}
	});

	it("doesn't count or name the author of memories in a Space this device can't read", async () => {
		await recordedElsewhere();

		await run("set", "garden", "space-b", "--yes", "--json");

		const { preview } = lastJson();
		expect(preview.authors).toEqual([]);
		expect(preview.source_scope_ids).toEqual(["space-a"]);
	});

	it("names the Space a memory leaves in the rewrite, and the device moves it", async () => {
		await recordedElsewhere();
		makeSpaceReadable();

		await run("set", "garden", "space-b", "--yes", "--json");

		const { preview, result } = lastJson();
		expect(result).toBe("recorded");
		expect(preview.authors).toEqual([expect.objectContaining({ device_id: "admin", memories: 1 })]);
		// The change notifies space-a, so each of its members drops the copies it holds there.
		expect(writes().at(-1)?.body).toMatchObject({
			scope_id: "space-b",
			source_scope_ids: ["space-a"],
		});
		// This device is in both Spaces, so it reads the change once for each Space it leaves.
		const local = await readChanges(dbPath, { garden: "space-b" }, [
			{ left: "space-b", entered: "space-b" },
			{ left: "space-a", entered: "space-b" },
		]);
		try {
			joinSpaces(local, ["space-a", "space-b"]);
			applyProjectSpaceRefiles(local.db, readCoordinatorSyncConfig(config));
			expect(scopesOf(local)).toEqual(["space-b"]);
		} finally {
			local.close();
		}
	});
});

describe("a copy in a Space no record change names", () => {
	it("keeps an author's copy in a Space no change names, until a rewrite names it", async () => {
		await enroll("laptop", ["space-a"]);
		await recordedElsewhere();
		// laptop received the memory in space-a before its author had a device id.
		const peerPath = peerCopy("laptop", "space-a");

		// Another admin device, which holds no memories in space-a, rewrites B and names no source.
		await store.setProjectSpace({
			groupId: GROUP,
			projectName: "garden",
			scopeId: "space-b",
			approvedRemotes: [],
			effectId: "rewrite",
			expectedRevision: 1,
			sourceScopeIds: [],
		});
		// The author reads only B's change, so its memory stays in A, where laptop still has it.
		expect(await syncDevice(dbPath, ["space-a", "space-b"])).toEqual(["space-a"]);
		expect(await syncDevice(peerPath, ["space-a"])).toEqual(["space-a"]);

		// A rewrite from this device, which sees its memory in A, names A.
		makeSpaceReadable();
		await run("set", "garden", "space-b", "--yes", "--json");
		expect(lastJson().result).toBe("recorded");
		expect(lastJson().preview.devices).toContainEqual(
			expect.objectContaining({ device_id: "laptop", access: "loses", memories: 1 }),
		);
		expect(writes().at(-1)?.body).toMatchObject({ source_scope_ids: ["space-a"] });

		expect(await syncDevice(dbPath, ["space-a", "space-b"])).toEqual(["space-b"]);
		// laptop reads the Project leaving A and drops its copy, whatever origin it stored.
		expect(await syncDevice(peerPath, ["space-a"])).toEqual([]);
	});
});

describe("naming a source Space the admin device can't see", () => {
	it("adds each --source-space to the write, ignoring the old and new Spaces", async () => {
		await run("set", "garden", "space-b", "--yes", "--json");

		await run(
			"set",
			"garden",
			"space-b",
			"--source-space",
			"space-a",
			"--source-space",
			"space-b",
			"--source-space",
			"space-a",
			"--yes",
			"--json",
		);

		expect(lastJson().result).toBe("recorded");
		expect(lastJson().preview.source_scope_ids).toEqual(["space-a"]);
		expect(writes().at(-1)?.body).toMatchObject({ source_scope_ids: ["space-a"] });
	});

	it("writes a named --source-space even where this device holds only received copies", async () => {
		await run("set", "garden", "space-b", "--yes", "--json");
		// This device's own memory is in B already. It holds only laptop's copy in A.
		const local = new MemoryStore(dbPath);
		local.db.prepare("UPDATE memory_items SET scope_id = 'space-b'").run();
		local.close();
		peerCopyIn(dbPath, "space-a");

		await run("set", "garden", "space-b", "--source-space", "space-a", "--yes", "--json");

		expect(lastJson()).toMatchObject({ result: "recorded", preview: { unchanged: false } });
		expect(writes().at(-1)?.body).toMatchObject({ source_scope_ids: ["space-a"] });
	});

	it("refuses a --source-space the coordinator doesn't have", async () => {
		await run("set", "garden", "space-b", "--source-space", "space-gone", "--yes", "--json");

		expect(lastJson()).toMatchObject({
			error: "space_not_found",
			message: "The coordinator has no Space space-gone.",
		});
		expect(writes()).toEqual([]);
	});

	it("moves an author's copy and drops a peer's when the admin runs the author's command", async () => {
		// space-c holds the author and laptop. The admin device isn't in it and sees nothing there.
		await store.createScope({
			scopeId: "space-c",
			label: "space-c",
			groupId: GROUP,
			membershipEpoch: 1,
		});
		await enroll("author", ["space-b", "space-c"]);
		await enroll("laptop", ["space-c"]);
		await run("set", "garden", "space-b", "--yes", "--json");
		const authorPath = authorWithMemoryIn("author", "space-c");
		const peerPath = peerCopy("laptop", "space-c");
		const authorDevice = new MemoryStore(authorPath);
		joinSpaces(authorDevice, ["space-b", "space-c"]);
		await proveMemberships(authorDevice, "author");
		await confirmTestProjectSpaces(authorDevice.db, {
			coordinatorUrl: ORIGIN,
			groupId: GROUP,
			records: { garden: "space-b" },
		});
		authorDevice.close();

		// The author has no admin secret, so its review names the admin device and the command.
		mocks.readCodememConfigFile.mockReturnValue({ ...config, sync_coordinator_admin_secret: "" });
		await buildCoordinatorProjectCommand().parseAsync(["review", "--db-path", authorPath], {
			from: "user",
		});
		const line = printed()
			.split("\n")
			.findLast((entry) => entry.startsWith("  Resolve: "));
		const prefix =
			"  Resolve: on a device with the coordinator admin secret: codemem coordinator project ";
		expect(line).toBe(`${prefix}set garden space-b --source-space space-c`);

		// The admin can't count space-c, so the preview holds the change for a confirmation.
		mocks.readCodememConfigFile.mockReturnValue({ ...config });
		const command = (line ?? "").replace(prefix, "").split(" ");
		await run(...command, "--json");
		expect(lastJson().preview).toMatchObject({
			source_scope_ids: ["space-c"],
			unknown: expect.arrayContaining(["space_not_counted:space-c"]),
		});
		setTty(true);
		mocks.confirm.mockResolvedValueOnce(true);
		await run(...command);
		expect(writes().at(-1)?.body).toMatchObject({ source_scope_ids: ["space-c"] });

		expect(await syncDevice(authorPath, ["space-b", "space-c"])).toEqual(["space-b"]);
		expect(await syncDevice(peerPath, ["space-c"])).toEqual([]);
	});
});

it("says how many memories this device can't read", async () => {
	const local = new MemoryStore(dbPath);
	// A Space that this device isn't in.
	local.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			active, scope_id, origin_device_id, project)
			SELECT session_id, kind, 'third', body_text, created_at, updated_at, 1, 'space-unknown',
				'peer', 'hidden-project' FROM memory_items LIMIT 1`)
		.run();
	local.close();
	await buildCoordinatorProjectCommand().parseAsync(["review", "--db-path", dbPath], {
		from: "user",
	});
	expect(printed()).toContain("Memories that this device can't read, not counted here: 1.");
	expect(printed()).not.toContain("hidden-project");
});

describe("codemem coordinator project review", () => {
	const review = (...args: string[]) =>
		buildCoordinatorProjectCommand().parseAsync(["review", ...args, "--db-path", dbPath], {
			from: "user",
		});

	beforeEach(() => {
		// garden now also has a memory in space-a, beside the one on this device.
		const local = new MemoryStore(dbPath);
		for (const scopeId of ["space-a", "space-b"]) addReadableTestSpace(local.db, scopeId);
		local.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				active, scope_id, origin_device_id, project)
				SELECT session_id, kind, 'second', body_text, created_at, updated_at, 1, 'space-a',
					origin_device_id, project FROM memory_items LIMIT 1`)
			.run();
		local.close();
	});

	it("lists each split Project with its Spaces, remotes and suggestion", async () => {
		await review("--json");

		expect(lastJson()).toEqual([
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
				can_write_records: true,
			},
		]);

		await review();
		expect(printed()).toContain("garden: local-default 1, Label space-a 1");
		expect(printed()).toContain("  Remotes: unknown 2");
		expect(printed()).toContain(
			`  Resolve: codemem coordinator project set garden <space> --db-path ${dbPath}`,
		);
	});

	it("shows a Resolve command that approves each known remote, and running it does", async () => {
		const local = new MemoryStore(dbPath);
		const session = local.db
			.prepare(
				`INSERT INTO sessions(started_at, project, metadata_json) VALUES ('now', 'garden', ?)`,
			)
			.run(
				JSON.stringify({ codemem_repository_identity: "git@example.test:team/garden.git" }),
			).lastInsertRowid;
		local.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				active, scope_id, origin_device_id, project)
				VALUES (?, 'discovery', 'remote', 'b', 'now', 'now', 1, 'space-b', 'admin', 'garden')`)
			.run(session);
		local.close();

		await review();
		const command = printed()
			.split("\n")
			.find((line) => line.startsWith("  Resolve: "))
			?.replace("  Resolve: codemem coordinator project ", "");
		expect(command).toBe(
			`set garden <space> --remote example.test/team/garden --db-path ${dbPath}`,
		);

		await run(...(command ?? "").replace("<space>", "space-b").split(" "), "--yes", "--json");
		expect((await records()).map((record) => record.approved_remotes)).toEqual([
			["example.test/team/garden"],
		]);
	});

	it("shows no set command when the record already matches", async () => {
		const local = new MemoryStore(dbPath);
		try {
			await confirmTestProjectSpaces(local.db, {
				coordinatorUrl: ORIGIN,
				groupId: GROUP,
				records: { garden: "space-a" },
			});
		} finally {
			local.close();
		}
		const resolveLine = () =>
			printed()
				.split("\n")
				.findLast((line) => line.startsWith("  Resolve: "));

		// The memory in Local only passes the check, and only a change to the record files it.
		await review();
		expect(resolveLine()).toBe(
			`  Resolve: codemem coordinator project set garden space-a --db-path ${dbPath}`,
		);

		// Without a chosen name it fails the check, so writing the record again would move nothing.
		const again = new MemoryStore(dbPath);
		again.db.prepare("UPDATE sessions SET metadata_json = '{}'").run();
		again.close();
		await review("--json");
		expect(lastJson()).toEqual([
			expect.objectContaining({ record_scope_id: "space-a", record_matches: true }),
		]);
		await review();
		expect(resolveLine()).toBe(
			"  Resolve: nothing to set. Sync files the memories that pass the record's check.",
		);
	});

	it("passes review's explicit --config and --db-path to the Resolve command, quoted", async () => {
		const configPath = join(dir, "team config.json");
		writeFileSync(configPath, JSON.stringify(config));
		mocks.readCodememConfigFile.mockReturnValue({});

		await review("--config", configPath);

		expect(printed()).toContain(
			`  Resolve: codemem coordinator project set garden <space> --db-path ${dbPath} --config '${configPath}'`,
		);
	});

	it("says there is nothing to review without a coordinator", async () => {
		mocks.readCodememConfigFile.mockReturnValue({});

		await review("--json");

		expect(lastJson()).toEqual([]);
	});
});

describe("a local database that won't open", () => {
	it.each([
		["set", ["set", "garden", "space-b", "--yes"]],
		["delete", ["delete", "garden", "--yes"]],
		["review", ["review"]],
	])("is what %s reports, not an unreachable coordinator", async (_action, args) => {
		rmSync(dbPath, { force: true });
		mkdirSync(dbPath);

		await run(...args, "--json");

		expect(lastJson()).toEqual({
			error: "database_unavailable",
			message:
				"codemem couldn't open its database, so nothing was changed. Check the database path and its permissions, then try again.",
		});
		expect(process.exitCode).toBe(1);
		expect(writes()).toEqual([]);
	});
});

it("tells an older codemem to upgrade when a newer one changed the database", async () => {
	upgradeByNewerRelease(dbPath);

	await run("set", "garden", "space-b", "--yes", "--json");

	expect(lastJson()).toMatchObject({
		error: "database_unavailable",
		message: expect.stringContaining("Upgrade this codemem"),
	});
});
