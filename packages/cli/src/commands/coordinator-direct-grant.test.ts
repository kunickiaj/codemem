import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BetterSqliteCoordinatorStore, initDatabase, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildCoordinatorCommand } from "./coordinator.js";

const publicKey =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINdamAGCsQq31Uv+08lkBzoO4XLz2qYjJa8CGmj3B1Ea";
const exitCode = process.exitCode;
let directory: string;
let coordinator: BetterSqliteCoordinatorStore;
let path: string;

beforeEach(async () => {
	process.exitCode = undefined;
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network forbidden")));
	directory = mkdtempSync(join(tmpdir(), "codemem-cli-grant-"));
	path = join(directory, "coordinator.sqlite");
	const devicePath = join(directory, "device.sqlite");
	vi.stubEnv("CODEMEM_DB", devicePath);
	initDatabase(devicePath);
	const device = new MemoryStore(devicePath);
	device.db
		.prepare(
			`INSERT INTO recipient_policy_deny_overlays (canonical_project_identity, scope_id,
			 device_id, generation, reason_code, created_at, updated_at)
			 VALUES ('project', 'scope-1', 'device-1', 1, 'revoked', 'then', 'then')`,
		)
		.run();
	device.close();
	coordinator = new BetterSqliteCoordinatorStore(path);
	await coordinator.createGroup("group-1");
	await coordinator.enrollDevice("group-1", {
		deviceId: "device-1",
		publicKey,
		fingerprint: "fixture",
	});
	await coordinator.createScope({ scopeId: "scope-1", label: "Work", groupId: "group-1" });
});

afterEach(async () => {
	try {
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		await coordinator.close();
		rmSync(directory, { recursive: true, force: true });
		process.exitCode = exitCode;
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	}
});

it("saves no grant that this device's records exclude", async () => {
	await buildCoordinatorCommand().parseAsync(
		[
			...["domain", "grant", "group-1", "scope-1", "device-1"],
			...["--effect-id", "grant-1", "--db-path", path, "--json"],
		],
		{ from: "user" },
	);

	const answer = JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0]));
	expect(answer.message).toMatch(/^Nothing was saved\..* device device-1 out of Space "Work"/u);
	expect(process.exitCode).toBe(1);
	expect(await coordinator.listScopeMemberships("scope-1", true)).toEqual([]);
});
