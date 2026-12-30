import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ADMIN_SECRET_REMOVED_MESSAGE, ADMIN_SECRET_VARIABLE_MESSAGE } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildWorkspaceConfigPatch,
	configCommand,
	mergeWorkspaceConfig,
	runWorkspaceConfigCommand,
} from "./config.js";

describe("runWorkspaceConfigCommand", () => {
	let tmpHome: string;
	let prevHome: string | undefined;

	beforeEach(() => {
		tmpHome = mkdtempSync(join(tmpdir(), "codemem-config-command-"));
		prevHome = process.env.HOME;
		process.env.HOME = tmpHome;
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		if (prevHome == null) delete process.env.HOME;
		else process.env.HOME = prevHome;
		rmSync(tmpHome, { recursive: true, force: true });
	});

	it("rejects no-op workspace config writes", () => {
		expect(() => runWorkspaceConfigCommand({ workspaceId: "pilot-1" })).toThrow(
			"Provide at least one config field to update",
		);
	});

	it("rejects conflicting sync enable flags", () => {
		expect(() =>
			runWorkspaceConfigCommand({
				workspaceId: "pilot-1",
				enableSync: true,
				disableSync: true,
			}),
		).toThrow("Use only one of --enable-sync or --disable-sync");
	});

	it("writes the workspace config file and reports updated keys", () => {
		const result = runWorkspaceConfigCommand({
			workspaceId: "pilot-1",
			enableSync: true,
			syncHost: "0.0.0.0",
			coordinatorGroup: "team-a",
			json: true,
		});
		expect(result.config_path).toBe(
			join(tmpHome, ".codemem", "workspaces", "pilot-1", "config", "codemem.json"),
		);
		expect(result.updated_keys).toEqual(["sync_coordinator_group", "sync_enabled", "sync_host"]);
		expect(result.config).toMatchObject({
			sync_enabled: true,
			sync_host: "0.0.0.0",
			sync_coordinator_group: "team-a",
		});
	});

	it("seeds a first workspace config from the currently effective config", () => {
		process.env.CODEMEM_CONFIG = join(tmpHome, ".config", "codemem", "config.json");
		const result = runWorkspaceConfigCommand({
			workspaceId: "pilot-3",
			coordinatorGroup: "team-c",
		});
		expect(result.config).toMatchObject({
			sync_coordinator_group: "team-c",
		});
	});

	it.each([
		{ next: "https://other.example.test", removed: true },
		{ next: "https://COORD.example.test/", removed: false },
		{ next: undefined, removed: false },
	])(
		"sets the workspace coordinator to $next with the admin secret removed: $removed",
		({ next, removed }) => {
			// Arrange: a new workspace config starts from this one.
			const globalPath = join(tmpHome, ".config", "codemem", "config.json");
			vi.stubEnv("CODEMEM_CONFIG", globalPath);
			const globalConfig = {
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_admin_secret: "test-admin-secret",
			};
			mkdirSync(dirname(globalPath), { recursive: true });
			writeFileSync(globalPath, JSON.stringify(globalConfig));

			// Act
			const result = runWorkspaceConfigCommand({
				workspaceId: "pilot-5",
				coordinatorUrl: next,
				coordinatorGroup: "team-e",
			});

			// Assert
			const saved = JSON.parse(readFileSync(result.config_path, "utf8"));
			expect(saved.sync_coordinator_url).toBe(next ?? globalConfig.sync_coordinator_url);
			expect(saved.sync_coordinator_admin_secret).toBe(removed ? undefined : "test-admin-secret");
			expect(result.admin_secret_removed).toBe(removed ? true : undefined);
			expect(JSON.parse(readFileSync(globalPath, "utf8"))).toEqual(globalConfig);
		},
	);

	it("does not overwrite malformed workspace config", () => {
		const configPath = join(tmpHome, ".codemem", "workspaces", "pilot-4", "config", "codemem.json");
		mkdirSync(dirname(configPath), { recursive: true });
		const malformed = '{ "existing": true,';
		writeFileSync(configPath, malformed, "utf8");

		expect(() => runWorkspaceConfigCommand({ workspaceId: "pilot-4", enableSync: true })).toThrow(
			"not a valid JSON object",
		);
		expect(readFileSync(configPath, "utf8")).toBe(malformed);
	});

	it("supports the commander command path with json output", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			await configCommand.parseAsync(
				[
					"workspace",
					"--workspace-id",
					"pilot-2",
					"--enable-sync",
					"--coordinator-group",
					"team-b",
					"--json",
				],
				{ from: "user" },
			);
			const output = logSpy.mock.calls.at(-1)?.[0];
			expect(typeof output).toBe("string");
			expect(JSON.parse(String(output))).toMatchObject({
				workspace_id: "pilot-2",
				updated_keys: ["sync_coordinator_group", "sync_enabled"],
			});
		} finally {
			logSpy.mockRestore();
		}
	});
});

describe("buildWorkspaceConfigPatch", () => {
	it("builds a patch from supported sync options", () => {
		expect(
			buildWorkspaceConfigPatch({
				workspaceId: "pilot-1",
				syncEnabled: true,
				syncHost: "0.0.0.0",
				syncPort: "47337",
				syncIntervalS: "5",
				coordinatorUrl: "https://coord.example.test:47347",
				coordinatorGroup: "team-a",
			}),
		).toEqual({
			sync_enabled: true,
			sync_host: "0.0.0.0",
			sync_port: 47337,
			sync_interval_s: 5,
			sync_coordinator_url: "https://coord.example.test:47347",
			sync_coordinator_group: "team-a",
		});
	});

	it.each(["http://coord.example.test:47347", "coord.example.test:47347"])(
		"refuses %s as a coordinator URL",
		(coordinatorUrl) => {
			expect(() => buildWorkspaceConfigPatch({ workspaceId: "pilot-1", coordinatorUrl })).toThrow(
				"The coordinator URL must",
			);
		},
	);

	it("ignores unset values and preserves disable-sync", () => {
		expect(
			buildWorkspaceConfigPatch({
				workspaceId: "pilot-1",
				syncEnabled: false,
			}),
		).toEqual({ sync_enabled: false });
	});

	it("rejects invalid numeric flags", () => {
		expect(() =>
			buildWorkspaceConfigPatch({
				workspaceId: "pilot-1",
				syncPort: "not-a-port",
			}),
		).toThrow("Invalid --sync-port");
	});
});

describe("mergeWorkspaceConfig", () => {
	it("merges the patch over existing config", () => {
		expect(
			mergeWorkspaceConfig(
				{ sync_enabled: false, observer_model: "gpt-5.1" },
				{ sync_enabled: true, sync_port: 47337 },
			),
		).toEqual({ sync_enabled: true, observer_model: "gpt-5.1", sync_port: 47337 });
	});
});

it("says that a new coordinator address removed the admin secret", async () => {
	const tmpHome = mkdtempSync(join(tmpdir(), "codemem-config-address-"));
	vi.stubEnv("HOME", tmpHome);
	const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	const configPath = join(tmpHome, ".codemem", "workspaces", "pilot-6", "config", "codemem.json");
	mkdirSync(dirname(configPath), { recursive: true });
	const config = {
		sync_coordinator_url: "https://coord.example.test",
		sync_coordinator_admin_secret: "test-admin-secret",
	};
	writeFileSync(configPath, JSON.stringify(config));
	try {
		await configCommand.parseAsync(
			["workspace", "pilot-6", "--coordinator-url", "https://other.example.test"],
			{ from: "user" },
		);

		expect(logSpy.mock.calls.flat()).toContain(ADMIN_SECRET_REMOVED_MESSAGE);
	} finally {
		logSpy.mockRestore();
		vi.unstubAllEnvs();
		rmSync(tmpHome, { recursive: true, force: true });
	}
});

it("answers config workspace --json with the updated settings only", async () => {
	const tmpHome = mkdtempSync(join(tmpdir(), "codemem-config-answer-"));
	vi.stubEnv("HOME", tmpHome);
	const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	const configPath = join(tmpHome, ".codemem", "workspaces", "pilot-8", "config", "codemem.json");
	mkdirSync(dirname(configPath), { recursive: true });
	const saved = {
		sync_coordinator_admin_secret: "test-admin-secret",
		sync_coordinator_invite_token_key: "test-token-key",
		observer_headers: { authorization: "test-header" },
		observer_model: "gpt-5.1",
	};
	writeFileSync(configPath, JSON.stringify(saved));
	try {
		await configCommand.parseAsync(["workspace", "pilot-8", "--enable-sync", "--json"], {
			from: "user",
		});

		expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])).config).toEqual({
			sync_enabled: true,
		});
		expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
			...saved,
			sync_enabled: true,
		});
	} finally {
		logSpy.mockRestore();
		vi.unstubAllEnvs();
		rmSync(tmpHome, { recursive: true, force: true });
	}
});

it.each([
	{ next: "https://other.example.test", json: false, warned: true },
	{ next: "https://other.example.test", json: true, warned: true },
	{ next: "https://COORD.example.test/", json: false, warned: false },
	{ next: "https://COORD.example.test/", json: true, warned: false },
])(
	"warns about the admin secret variable with the address $next and json $json: $warned",
	async ({ next, json, warned }) => {
		const tmpHome = mkdtempSync(join(tmpdir(), "codemem-config-variable-"));
		vi.stubEnv("HOME", tmpHome);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "test-admin-secret");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const run = (address: string) =>
			configCommand.parseAsync(
				["workspace", "pilot-7", "--coordinator-url", address, ...(json ? ["--json"] : [])],
				{ from: "user" },
			);
		try {
			await run("https://coord.example.test");
			logSpy.mockClear();
			await run(next);

			const output = logSpy.mock.calls.flat().join("\n");
			const told = json
				? JSON.parse(output).admin_secret_variable_set === true
				: output.includes(ADMIN_SECRET_VARIABLE_MESSAGE);
			expect(told).toBe(warned);
			expect(output).not.toContain("test-admin-secret");
		} finally {
			logSpy.mockRestore();
			vi.unstubAllEnvs();
			rmSync(tmpHome, { recursive: true, force: true });
		}
	},
);

it("counts config workspace with the saved address as the user's choice of an invitation's address", async () => {
	const tmpHome = mkdtempSync(join(tmpdir(), "codemem-config-invited-"));
	vi.stubEnv("HOME", tmpHome);
	const configPath = join(tmpHome, ".codemem", "workspaces", "pilot-9", "config", "codemem.json");
	mkdirSync(dirname(configPath), { recursive: true });
	const url = "https://coord.example.test";
	writeFileSync(
		configPath,
		JSON.stringify({ sync_coordinator_url: url, sync_coordinator_url_from_invitation: url }),
	);
	try {
		runWorkspaceConfigCommand({ workspaceId: "pilot-9", coordinatorUrl: url });

		expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ sync_coordinator_url: url });
	} finally {
		vi.unstubAllEnvs();
		rmSync(tmpHome, { recursive: true, force: true });
	}
});
