import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, RemoteCoordinatorRequestError } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildCoordinatorCommand } from "./coordinator.js";

const mocks = vi.hoisted(() => ({ readConfig: vi.fn(), listSpaces: vi.fn() }));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	readCodememConfigFile: mocks.readConfig,
	coordinatorListScopesAction: mocks.listSpaces,
}));

const CONFIG = {
	sync_coordinator_url: "https://coordinator.example.test",
	sync_coordinator_admin_secret: "fixture-admin-secret",
};
const DEVICE = "device-admin";
const NOW = "2026-10-01T00:00:00.000Z";
const initialExitCode = process.exitCode;
let dir: string;
let file: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-export-refusals-"));
	file = join(dir, "refusals.json");
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_SYNC_")))
		vi.stubEnv(name, undefined);
	const store = new MemoryStore(join(dir, "mem.sqlite"));
	store.db
		.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, 'key', 'print', ?)",
		)
		.run(DEVICE, NOW);
	// An ending that this device started and the coordinator hasn't confirmed.
	store.db
		.prepare(
			`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
			 generation, reason_code, created_at, updated_at)
			 VALUES ('https://git.example.test/acme/api.git', 'space-a', 'device-b', 1, 'pending_revoke', ?, ?)`,
		)
		.run(NOW, NOW);
	store.close();
	process.exitCode = undefined;
	mocks.readConfig.mockReturnValue(CONFIG);
	mocks.listSpaces.mockResolvedValue([{ scope_id: "space-a" }, { scope_id: "space-b" }]);
	vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
	process.exitCode = initialExitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

const run = () =>
	buildCoordinatorCommand().parseAsync(
		["group", "export-refusals", "group-a", file, "--db-path", join(dir, "mem.sqlite"), "--json"],
		{ from: "user" },
	);

const output = () => JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0]));

it("saves the refusals for every Space of the group in a file only this user can read", async () => {
	await run();

	expect(output()).toEqual({
		file,
		spaces: 2,
		spaces_with_refusals: 1,
		refused_devices: 1,
		teams: 0,
		sharing_records: { teams: 0, project_shares: 0, unfinished_endings: 1 },
	});
	expect(process.exitCode).toBeUndefined();
	expect(statSync(file).mode & 0o777).toBe(0o600);
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
		version: 1,
		coordinatorId: CONFIG.sync_coordinator_url,
		groupId: "group-a",
		deviceId: DEVICE,
		exportedAt: expect.any(String),
		spaces: [
			{
				scopeId: "space-a",
				refusals: [{ deviceId: "device-b", reason: "ending_unfinished", teamId: null }],
			},
			{ scopeId: "space-b", refusals: [] },
		],
		teams: [],
	});
});

it.each([
	["how many sharing records it has", false, "0 Teams, 0 Project shares, 1 unfinished ending."],
	["that a preview doesn't need its file", true, "has no sharing records"],
])("tells the admin %s", async (_what, empty, text) => {
	if (empty) {
		const store = new MemoryStore(join(dir, "mem.sqlite"));
		store.db.prepare("DELETE FROM recipient_policy_deny_overlays").run();
		store.close();
	}
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

	await buildCoordinatorCommand().parseAsync(
		["group", "export-refusals", "group-a", file, "--db-path", join(dir, "mem.sqlite")],
		{ from: "user" },
	);

	expect(stderr.mock.calls.join("")).toContain(text);
	expect(existsSync(file)).toBe(true);
});

it("doesn't replace a file that exists", async () => {
	writeFileSync(file, "kept");

	await run();

	expect(output()).toMatchObject({ error: "file_exists" });
	expect(process.exitCode).toBe(2);
	expect(readFileSync(file, "utf8")).toBe("kept");
});

it.each([
	[
		"without a coordinator",
		"coordinator_not_configured",
		() => mocks.readConfig.mockReturnValue({}),
	],
	[
		"without the admin secret",
		"admin_secret_missing",
		() => mocks.readConfig.mockReturnValue({ ...CONFIG, sync_coordinator_admin_secret: "" }),
	],
	[
		"when the coordinator refuses the secret",
		"unauthorized",
		() =>
			mocks.listSpaces.mockRejectedValue(new RemoteCoordinatorRequestError(401, "unauthorized")),
	],
	[
		"for a group the coordinator doesn't have",
		"group_not_found",
		() =>
			mocks.listSpaces.mockRejectedValue(new RemoteCoordinatorRequestError(404, "group_not_found")),
	],
	[
		"when the coordinator can't be reached",
		"refusal_export_failed",
		() => mocks.listSpaces.mockRejectedValue(new Error("fetch failed: secret detail")),
	],
])("writes no file %s", async (_case, error, arrange) => {
	arrange();

	await run();

	expect(output()).toMatchObject({ error });
	expect(output().message).not.toContain("secret detail");
	expect(process.exitCode).toBe(1);
	expect(existsSync(file)).toBe(false);
});

it("writes the file for a group whose Spaces are all archived", async () => {
	mocks.listSpaces.mockResolvedValue([]);
	await run();
	expect(process.exitCode).toBeUndefined();
	expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ spaces: [] });
});

it("says so when the database has no sync device", async () => {
	const store = new MemoryStore(join(dir, "mem.sqlite"));
	store.db.prepare("DELETE FROM sync_device").run();
	store.close();

	await run();

	expect(output()).toMatchObject({ error: "device_not_set_up" });
	expect(existsSync(file)).toBe(false);
});
