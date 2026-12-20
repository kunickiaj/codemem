/* ADR 0009 Decision 2: `codemem coordinator project` previews, confirms and writes records. */
import { mkdtempSync, rmSync } from "node:fs";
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

async function enroll(deviceId: string, scopeIds: string[]): Promise<void> {
	await store.enrollDevice(GROUP, { deviceId, fingerprint: deviceId, publicKey: deviceId });
	await store.upsertPresence({
		groupId: GROUP,
		deviceId,
		addresses: [],
		ttlS: 300,
		capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
	});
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
	mocks.readCodememConfigFile.mockReturnValue({ ...config });
	mocks.isCancel.mockImplementation((value) => typeof value === "symbol");
	vi.spyOn(console, "log").mockImplementation(() => {});
	dir = mkdtempSync(join(tmpdir(), "codemem-coordinator-project-"));
	dbPath = join(dir, "mem.sqlite");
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

describe("codemem coordinator project review", () => {
	const review = (...args: string[]) =>
		buildCoordinatorProjectCommand().parseAsync(["review", ...args, "--db-path", dbPath], {
			from: "user",
		});

	beforeEach(() => {
		// garden now also has a memory in space-a, beside the one on this device.
		const local = new MemoryStore(dbPath);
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
					{ scope_id: "space-a", label: null, memories: 1 },
				],
				remotes: [{ remote: null, memories: 2 }],
				suggested_scope_id: null,
				suggestion_source: null,
				resolve_remotes: [],
				can_write_records: true,
			},
		]);

		await review();
		expect(printed()).toContain("garden: local-default 1, space-a 1");
		expect(printed()).toContain("  Remotes: unknown 2");
		expect(printed()).toContain("  Resolve: codemem coordinator project set garden <space>");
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
		expect(command).toBe("set garden <space> --remote example.test/team/garden");

		await run(...(command ?? "").replace("<space>", "space-b").split(" "), "--yes", "--json");
		expect((await records()).map((record) => record.approved_remotes)).toEqual([
			["example.test/team/garden"],
		]);
	});

	it("says there is nothing to review without a coordinator", async () => {
		mocks.readCodememConfigFile.mockReturnValue({});

		await review("--json");

		expect(lastJson()).toEqual([]);
	});
});
