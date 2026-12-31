import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import {
	ADMIN_SECRET_VARIABLE_MESSAGE,
	connect,
	ensureDeviceIdentity,
	fingerprintPublicKey,
	initTestSchema,
	loadPublicKey,
	MemoryStore,
	resolveKeyPaths,
} from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import { refreshTestScopeRows } from "../../../core/src/scope-membership-cache-test-fixtures.js";
import { saveSyncChannelCompletedBoundary } from "../../../core/src/sync-channel-progress.js";
import {
	diagnosticDatabaseSnapshot,
	diagnosticKeySnapshot,
	expectedDiagnosticScopes,
	seedSigningStatusFixture,
	selectSigningContext,
	signingContexts,
} from "../../../core/src/sync-status-test-fixtures.js";
import { buildCoordinatorCommand } from "./coordinator.js";
import { syncCommand } from "./sync.js";
import {
	buildServeLifecycleArgs,
	collectAdvertiseAddresses,
	formatSyncAttempt,
	formatSyncOnceResult,
	parseProjectList,
} from "./sync-helpers.js";

// These tests cover the plaintext sync protocol, so they run with direct Noise
// off, as every build did before activation. Noise behavior has its own tests.
vi.mock("../../../core/src/sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("../../../core/src/sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

const configFailureFixtures = {
	malformed: (configPath: string) => writeFileSync(configPath, "{", "utf8"),
	unreadable: (configPath: string) => mkdirSync(configPath),
	"active-lock": (configPath: string) => {
		writeFileSync(configPath, '{"sync_enabled":true}\n', "utf8");
		writeFileSync(`${configPath}.lock`, "active writer", "utf8");
	},
} satisfies Record<string, (configPath: string) => void>;

async function seedScopeStatusFixture(store: MemoryStore, now: string, keysDir: string) {
	const publicKey = CANONICAL_PUBLIC_KEY;
	const fingerprint = fingerprintPublicKey(publicKey);
	ensureDeviceIdentity(store.db, { keysDir, deviceId: "local-device" });
	const localPublicKey = loadPublicKey(keysDir);
	if (!localPublicKey) throw new Error("Missing generated status signer");
	store.db
		.prepare(
			"INSERT INTO sync_peers(peer_device_id, name, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, ?, ?)",
		)
		.run("peer-device", "Work laptop", publicKey, fingerprint, now);
	for (const [scopeId, label] of [
		["work", "Work"],
		["personal", "Personal"],
	] as const) {
		store.db
			.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'user', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`)
			.run(scopeId, label, now, now);
		for (const deviceId of ["local-device", "peer-device"]) {
			store.db
				.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
				VALUES (?, ?, 'member', 'active', 1, ?)`)
				.run(scopeId, deviceId, now);
		}
	}
	await refreshTestScopeRows(store.db, { "local-device": localPublicKey });
}

/** The coordinator's visible command groups, as the command reference lists them. */
const COORDINATOR_GROUPS = [
	"account",
	"owner",
	"group",
	"device",
	"schema",
	"domain",
	"serve",
	"grant",
	"invitation",
	"request",
	"project",
	"team",
];

describe("coordinator command parity", () => {
	it("registers coordinator parity subcommands", () => {
		const coordinator = syncCommand.commands.find((command) => command.name() === "coordinator");
		expect(coordinator).toBeDefined();
		expect(
			coordinator
				?.createHelp()
				.visibleCommands(coordinator)
				.map((command) => command.name())
				.filter((name) => name !== "help")
				.sort(),
		).toEqual([...COORDINATOR_GROUPS].sort());
	});
});

const BOOTSTRAP_STATUS = {
	fingerprint: "peer-fingerprint",
	protocol_version: "2",
	sync_reset: { generation: 1, snapshot_id: "snapshot-1", baseline_cursor: null },
};

describe("formatSyncAttempt", () => {
	it("matches the compact Python-era output shape", () => {
		expect(
			formatSyncAttempt({
				peer_device_id: "peer-1",
				ok: 1,
				ops_in: 3,
				ops_out: 5,
				error: null,
				finished_at: "2026-03-18T20:00:00Z",
			}),
		).toBe("peer-1|ok|in=3|out=5|2026-03-18T20:00:00Z");
	});

	it("includes the error suffix when present", () => {
		expect(
			formatSyncAttempt({
				peer_device_id: "peer-2",
				ok: 0,
				ops_in: 0,
				ops_out: 1,
				error: "timeout",
				finished_at: "2026-03-18T21:00:00Z",
			}),
		).toBe("peer-2|error|in=0|out=1|2026-03-18T21:00:00Z | timeout");
	});

	it("builds sync start as a background serve invocation using the current runner", () => {
		expect(
			buildServeLifecycleArgs(
				"start",
				{ dbPath: "/tmp/test.sqlite", host: "127.0.0.1", port: "7337" },
				"/repo/packages/cli/src/index.ts",
				["--conditions", "source"],
			),
		).toEqual([
			"--conditions",
			"source",
			"/repo/packages/cli/src/index.ts",
			"serve",
			"--restart",
			"--db-path",
			"/tmp/test.sqlite",
			"--host",
			"127.0.0.1",
			"--port",
			"7337",
		]);
	});

	it("builds sync start without host/port when not explicitly provided", () => {
		expect(
			buildServeLifecycleArgs(
				"start",
				{ dbPath: "/tmp/test.sqlite" },
				"/repo/packages/cli/src/index.ts",
				["--conditions", "source"],
			),
		).toEqual([
			"--conditions",
			"source",
			"/repo/packages/cli/src/index.ts",
			"serve",
			"--restart",
			"--db-path",
			"/tmp/test.sqlite",
		]);
	});

	it("passes config path through sync lifecycle args", () => {
		expect(
			buildServeLifecycleArgs(
				"start",
				{ dbPath: "/tmp/test.sqlite", config: "/tmp/workspace-config.json" },
				"/repo/packages/cli/src/index.ts",
				[],
			),
		).toEqual([
			"/repo/packages/cli/src/index.ts",
			"serve",
			"--restart",
			"--db-path",
			"/tmp/test.sqlite",
			"--config",
			"/tmp/workspace-config.json",
		]);
	});

	it("builds sync restart as a serve restart invocation", () => {
		expect(
			buildServeLifecycleArgs(
				"restart",
				{ dbPath: "/tmp/test.sqlite" },
				"/repo/packages/cli/src/index.ts",
				[],
			),
		).toEqual([
			"/repo/packages/cli/src/index.ts",
			"serve",
			"--restart",
			"--db-path",
			"/tmp/test.sqlite",
		]);
	});

	it("formats sync once success output like the Python command", () => {
		expect(formatSyncOnceResult("peer-1", { ok: true })).toBe("- peer-1: ok");
	});

	it("formats sync once error output like the Python command", () => {
		expect(formatSyncOnceResult("peer-2", { ok: false, error: "timeout" })).toBe(
			"- peer-2: error: timeout",
		);
	});

	it("parses comma-separated project filter lists", () => {
		expect(parseProjectList("foo, bar ,baz")).toEqual(["foo", "bar", "baz"]);
	});

	it("drops empty project filter entries", () => {
		expect(parseProjectList("foo, , ,bar")).toEqual(["foo", "bar"]);
	});

	it("collects advertise addresses from non-loopback interfaces when host is unspecified", () => {
		expect(
			collectAdvertiseAddresses(null, "0.0.0.0", 7337, {
				lo0: [{ address: "127.0.0.1", internal: true, family: "IPv4" }],
				en0: [{ address: "192.168.1.10", internal: false, family: "IPv4" }],
			}),
		).toEqual(["192.168.1.10:7337"]);
	});

	it("brackets configured IPv6 advertise hosts", () => {
		expect(collectAdvertiseAddresses(null, "fd00::1", 7337, {})).toEqual(["[fd00::1]:7337"]);
	});

	it("brackets IPv6 interface advertise addresses", () => {
		expect(
			collectAdvertiseAddresses(null, "0.0.0.0", 7337, {
				utun0: [{ address: "fd00::2", internal: false, family: "IPv6" }],
			}),
		).toEqual(["[fd00::2]:7337"]);
	});

	it("documents the coordinator command surface in help output", () => {
		const coordinator = syncCommand.commands.find((command) => command.name() === "coordinator");
		const help = coordinator?.helpInformation() ?? "";
		for (const name of COORDINATOR_GROUPS) {
			expect(help).toMatch(new RegExp(`^\\s+${name}(?:\\s|$)`, "m"));
		}
		expect(help).not.toContain("group-create");
		expect(help).not.toContain("import-invite");
	});

	it("manages Sharing domains through coordinator CLI JSON commands", async () => {
		const tmpDbDir = mkdtempSync(join(tmpdir(), "coordinator-scope-cli-test-"));
		const dbPath = join(tmpDbDir, "coordinator.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const prevExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			const devicePublicKey = "test-public-key-device-a";
			await buildCoordinatorCommand().parseAsync(
				["group", "create", "team-a", "--db-path", dbPath, "--json"],
				{ from: "user" },
			);
			await buildCoordinatorCommand().parseAsync(
				[
					"device",
					"enroll",
					"team-a",
					"device-a",
					"--fingerprint",
					fingerprintPublicKey(devicePublicKey),
					"--public-key",
					devicePublicKey,
					"--db-path",
					dbPath,
					"--json",
				],
				{ from: "user" },
			);
			logSpy.mockClear();
			await buildCoordinatorCommand().parseAsync(
				[
					"domain",
					"create",
					"team-a",
					"scope-acme",
					"--label",
					"Acme Work",
					"--membership-epoch",
					"2",
					"--db-path",
					dbPath,
					"--json",
				],
				{ from: "user" },
			);
			await buildCoordinatorCommand().parseAsync(
				[
					"domain",
					"grant",
					"team-a",
					"scope-acme",
					"device-a",
					"--effect-id",
					"cli:scope-acme:device-a:grant",
					"--role",
					"admin",
					"--db-path",
					dbPath,
					"--json",
				],
				{ from: "user" },
			);
			await buildCoordinatorCommand().parseAsync(
				["domain", "members", "team-a", "scope-acme", "--db-path", dbPath, "--json"],
				{ from: "user" },
			);

			const createdScope = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
			const grant = JSON.parse(String(logSpy.mock.calls[1]?.[0])) as Record<string, unknown>;
			const members = JSON.parse(String(logSpy.mock.calls[2]?.[0])) as Array<
				Record<string, unknown>
			>;
			expect(createdScope).toMatchObject({
				scope_id: "scope-acme",
				label: "Acme Work",
				membership_epoch: 2,
			});
			expect(grant).toMatchObject({ device_id: "device-a", role: "admin" });
			expect(members).toEqual([expect.objectContaining({ device_id: "device-a" })]);
			expect(process.exitCode).toBeUndefined();
		} finally {
			logSpy.mockRestore();
			process.exitCode = prevExitCode;
			rmSync(tmpDbDir, { recursive: true, force: true });
		}
	});

	it("reports Sharing domain CLI errors as JSON", async () => {
		const tmpDbDir = mkdtempSync(join(tmpdir(), "coordinator-scope-cli-error-test-"));
		const dbPath = join(tmpDbDir, "coordinator.sqlite");
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const prevExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			await buildCoordinatorCommand().parseAsync(
				["group", "create", "team-a", "--db-path", dbPath, "--json"],
				{ from: "user" },
			);
			await buildCoordinatorCommand().parseAsync(
				[
					"domain",
					"grant",
					"team-a",
					"missing-scope",
					"device-a",
					"--effect-id",
					"cli:missing-scope:device-a:grant",
					"--db-path",
					dbPath,
					"--json",
				],
				{ from: "user" },
			);

			const error = JSON.parse(String(logSpy.mock.calls[1]?.[0])) as Record<string, unknown>;
			expect(error).toMatchObject({
				error: "grant_scope_member_failed",
				message: "Scope not found: missing-scope",
			});
			expect(process.exitCode).toBe(1);
		} finally {
			logSpy.mockRestore();
			process.exitCode = prevExitCode;
			rmSync(tmpDbDir, { recursive: true, force: true });
		}
	});

	it("defaults coordinator serve to the coordinator store database", () => {
		const coordinator = syncCommand.commands.find((command) => command.name() === "coordinator");
		const serve = coordinator?.commands.find((command) => command.name() === "serve");
		expect(serve?.options.find((opt) => opt.long === "--db")?.defaultValue).toBeUndefined();
		// Defaults live in the action handler, not on the Option definitions,
		// so that hidden --host/--port aliases can fall through correctly.
		expect(
			serve?.options.find((opt) => opt.long === "--coordinator-port")?.defaultValue,
		).toBeUndefined();
		const help = serve?.helpInformation() ?? "";
		expect(help).toContain("coordinator database path");
		expect(help).toContain("bind port");
	});

	it("creates Team or add-device invitations and keeps a positional group for list-join-requests", () => {
		const coordinator = syncCommand.commands.find((command) => command.name() === "coordinator");
		const createInvite = coordinator?.commands
			.find((command) => command.name() === "invitation")
			?.commands.find((command) => command.name() === "create");
		const listRequests = coordinator?.commands
			.find((command) => command.name() === "request")
			?.commands.find((command) => command.name() === "list");
		expect(createInvite?.registeredArguments).toEqual([]);
		expect(createInvite?.helpInformation()).toMatch(/--team <team>[\s\S]*--add-device/);
		expect(listRequests?.registeredArguments[0]?.required).toBe(false);
		expect(listRequests?.helpInformation()).toContain("[group]");
	});

	it("initializes sync identity from CODEMEM_KEYS_DIR during sync enable", async () => {
		const tmpDbDir = mkdtempSync(join(tmpdir(), "sync-enable-keys-dir-test-"));
		const dbPath = join(tmpDbDir, "mem.sqlite");
		const configPath = join(tmpDbDir, "codemem.json");
		const keysDir = join(tmpDbDir, "keys");
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			process.env.CODEMEM_KEYS_DIR = keysDir;
			const enable = syncCommand.commands.find((command) => command.name() === "enable");
			await enable?.parseAsync(["--db-path", dbPath, "--config", configPath, "--json"], {
				from: "user",
			});

			const publicKey = loadPublicKey(keysDir);
			expect(publicKey).toBeTruthy();
			const store = new MemoryStore(dbPath);
			try {
				const row = store.db.prepare("SELECT public_key FROM sync_device LIMIT 1").get() as
					| { public_key: string }
					| undefined;
				expect(row?.public_key).toBe(publicKey);
			} finally {
				store.close();
			}
		} finally {
			logSpy.mockRestore();
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			rmSync(tmpDbDir, { recursive: true, force: true });
		}
	});

	it("registers peer repair subcommands", () => {
		const peers = syncCommand.commands.find((command) => command.name() === "peers");
		const names = peers?.commands.map((command) => command.name());
		expect(names).toEqual(["remove", "confirm", "approve-key"]);
	});

	it("signs bootstrap status and snapshot requests for the selected peer", async () => {
		const tmpDbDir = mkdtempSync(join(tmpdir(), "sync-bootstrap-auth-test-"));
		const dbPath = join(tmpDbDir, "mem.sqlite");
		const keysDir = join(tmpDbDir, "keys");
		const rawDb = connect(dbPath);
		initTestSchema(rawDb);
		ensureDeviceIdentity(rawDb, { keysDir });
		rawDb
			.prepare(
				`INSERT INTO sync_peers(
					peer_device_id, name, pinned_fingerprint, addresses_json, created_at
				 ) VALUES (?, ?, ?, ?, ?)`,
			)
			.run(
				"peer-bootstrap",
				"Bootstrap peer",
				"peer-fingerprint",
				JSON.stringify(["http://127.0.0.1:47337"]),
				new Date().toISOString(),
			);
		rawDb.close();
		const previousFetch = globalThis.fetch;
		const requestedPaths: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
				const url = new URL(String(input));
				requestedPaths.push(url.pathname);
				expect(init?.headers).toMatchObject({
					"X-Codemem-Recipient": "peer-bootstrap",
					"X-Codemem-Signature": expect.stringMatching(/^v3:/),
				});
				if (url.pathname === "/v1/status") {
					return new Response(JSON.stringify(BOOTSTRAP_STATUS), { status: 200 });
				}
				return new Response(
					JSON.stringify({
						generation: 1,
						snapshot_id: "snapshot-1",
						baseline_cursor: null,
						items: [],
						next_page_token: null,
						has_more: false,
					}),
					{ status: 200 },
				);
			}) as typeof fetch;

			await syncCommand.parseAsync(
				[
					"bootstrap",
					"peer-bootstrap",
					"--db-path",
					dbPath,
					"--keys-dir",
					keysDir,
					"--force",
					"--json",
				],
				{ from: "user" },
			);

			expect(requestedPaths).toEqual(["/v1/status", "/v1/snapshot"]);
		} finally {
			globalThis.fetch = previousFetch;
			logSpy.mockRestore();
			rmSync(tmpDbDir, { recursive: true, force: true });
		}
	});
});

describe("sync peers scope progress", () => {
	it("reports received and pending scopes while preserving peer fields", async () => {
		// Arrange: one authorized scope has a cursor and one is still pending.
		const tmpDbDir = mkdtempSync(join(tmpdir(), "sync-status-scopes-test-"));
		const dbPath = join(tmpDbDir, "mem.sqlite");
		const keysDir = join(tmpDbDir, "keys");
		const previousKeysDir = process.env.CODEMEM_KEYS_DIR;
		const rawDb = connect(dbPath);
		initTestSchema(rawDb);
		rawDb.close();
		const store = new MemoryStore(dbPath);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			process.env.CODEMEM_KEYS_DIR = keysDir;
			const now = "2026-01-01T00:00:00.000Z";
			await seedScopeStatusFixture(store, now, keysDir);
			store.db
				.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
				.run('["http://127.0.0.1:7337"]', "peer-device");
			store.db
				.prepare(
					`INSERT INTO replication_cursors_v2(peer_device_id, scope_id, last_applied_cursor, last_acked_cursor, updated_at)
					 VALUES (?, ?, ?, ?, ?)`,
				)
				.run("peer-device", "work", "2026-01-01T00:00:01Z|op", null, now);

			// Act: read scope diagnostics from the peer listing.
			await syncCommand.parseAsync(["peers", "--db-path", dbPath, "--json"], {
				from: "user",
			});

			// Assert: retain the existing peer identity and add scope progress.
			const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Array<{
				peer_device_id: string;
				scopes: Array<{ label: string; scope_id: string; bootstrapped: boolean }>;
			}>;
			expect(payload[0]).toMatchObject({
				peer_device_id: "peer-device",
				name: "Work laptop",
				addresses: '["http://127.0.0.1:7337"]',
			});
			expect(payload[0]).not.toHaveProperty("public_key");
			expect(payload[0]?.scopes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ label: "Work", scope_id: "work", bootstrapped: true }),
					expect.objectContaining({
						label: "Personal",
						bootstrapped: false,
						scope_id: "personal",
					}),
				]),
			);

			logSpy.mockClear();
			const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
			try {
				await syncCommand.parseAsync(["peers", "--db-path", dbPath], {
					from: "user",
				});

				const rendered = writeSpy.mock.calls.map((call) => String(call[0])).join("\n");
				expect(rendered).toContain("Spaces:");
				expect(rendered).toContain("Work (work): received");
				expect(rendered).toContain("Personal (personal): pending");
			} finally {
				writeSpy.mockRestore();
			}
		} finally {
			logSpy.mockRestore();
			if (previousKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = previousKeysDir;
			store.close();
			rmSync(tmpDbDir, { recursive: true, force: true });
		}
	});
});

describe("sync doctor identity diagnostics", () => {
	it("reports missing restored identity keys in sync doctor output", async () => {
		const tmpDbDir = mkdtempSync(join(tmpdir(), "sync-doctor-identity-test-"));
		const dbPath = join(tmpDbDir, "mem.sqlite");
		const keysDir = join(tmpDbDir, "keys");
		const rawDb = connect(dbPath);
		initTestSchema(rawDb);
		ensureDeviceIdentity(rawDb, { keysDir });
		rawDb.close();
		const [privatePath] = resolveKeyPaths(keysDir);
		rmSync(privatePath);
		const previousKeysDir = process.env.CODEMEM_KEYS_DIR;
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			process.env.CODEMEM_KEYS_DIR = keysDir;
			await syncCommand.parseAsync(["doctor", "--db-path", dbPath, "--json"], {
				from: "user",
			});

			const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
				identity_error?: string | null;
				issues?: string[];
			};
			expect(payload.identity_error).toContain("device_identity_private_key_missing");
			expect(payload.issues).toEqual(
				expect.arrayContaining([expect.stringContaining("device_identity_private_key_missing")]),
			);
		} finally {
			logSpy.mockRestore();
			if (previousKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = previousKeysDir;
			rmSync(tmpDbDir, { recursive: true, force: true });
		}
	});
});

describe("sync peers actual runtime signer diagnostics", () => {
	it.each(signingContexts)(
		"reports only authorized received scopes with %s, without writes",
		async (context) => {
			// Arrange: real v1 proof and cursors alone must not authorize a missing/wrong signer.
			const root = mkdtempSync(join(tmpdir(), "sync-status-signer-test-"));
			const dbPath = join(root, "mem.sqlite");
			const rawDb = connect(dbPath);
			initTestSchema(rawDb);
			rawDb.close();
			const store = new MemoryStore(dbPath);
			const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
			vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
			vi.stubGlobal(
				"fetch",
				vi.fn(() => {
					throw new Error("Unexpected network request");
				}),
			);
			try {
				const fixture = await seedSigningStatusFixture(store.db, root);
				vi.stubEnv("CODEMEM_KEYS_DIR", selectSigningContext(store.db, fixture, context));
				// Finish planner maintenance before measuring the command's read-only behavior.
				store.db.exec("ANALYZE");
				const beforeDb = diagnosticDatabaseSnapshot(store.db);
				const beforeKeys = diagnosticKeySnapshot(root);
				const beforeVersion = store.db.pragma("data_version", { simple: true });

				// Act: exercise the public command, including its separate store connection.
				await syncCommand.parseAsync(["peers", "--db-path", dbPath, "--json"], { from: "user" });
				const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Array<{
					peer_device_id: string;
					scopes: Array<{ scope_id: string; bootstrapped: boolean }>;
				}>;

				// Assert: no false received claim, and neither manual scopes nor the direct peer are reported.
				expect(
					payload
						.find((peer) => peer.peer_device_id === "peer-device")
						?.scopes.map(({ scope_id, bootstrapped }) => ({ scope_id, bootstrapped })),
				).toEqual(expectedDiagnosticScopes(context));
				expect(payload.find((peer) => peer.peer_device_id === "direct-peer")).toMatchObject({
					scopes: [],
				});
				expect(diagnosticDatabaseSnapshot(store.db)).toEqual(beforeDb);
				expect(store.db.pragma("data_version", { simple: true })).toBe(beforeVersion);
				expect(diagnosticKeySnapshot(root)).toEqual(beforeKeys);
				expect(fetch).not.toHaveBeenCalled();
			} finally {
				logSpy.mockRestore();
				vi.unstubAllEnvs();
				vi.unstubAllGlobals();
				store.close();
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
});

describe("sync config mutation errors", () => {
	for (const commandName of ["disable", "connect"] as const) {
		it(`sync ${commandName} reports failures without success output`, async () => {
			const tmpConfigDir = mkdtempSync(join(tmpdir(), `sync-${commandName}-config-failure-`));
			const command = syncCommand.commands.find((candidate) => candidate.name() === commandName);
			const logErrorSpy = vi.spyOn(p.log, "error").mockImplementation(() => {});
			const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
			const prevExitCode = process.exitCode;
			try {
				for (const failure of ["malformed", "unreadable", "active-lock"] as const) {
					const configPath = join(tmpConfigDir, `${failure}.json`);
					configFailureFixtures[failure](configPath);
					process.exitCode = undefined;
					logErrorSpy.mockClear();
					writeSpy.mockClear();
					const args =
						commandName === "connect"
							? ["https://coord.example.test", "--config", configPath]
							: ["--config", configPath];
					await command?.parseAsync(args, { from: "user" });
					const output = writeSpy.mock.calls.map((call) => String(call[0])).join("\n");
					expect(process.exitCode).toBe(1);
					expect(logErrorSpy).toHaveBeenCalledWith(
						expect.stringContaining("Cannot update config because"),
					);
					expect(output).not.toContain("Sync disabled");
					expect(output).not.toContain("Coordinator:");
				}
			} finally {
				logErrorSpy.mockRestore();
				writeSpy.mockRestore();
				process.exitCode = prevExitCode;
				rmSync(tmpConfigDir, { recursive: true, force: true });
			}
		});
	}
});

describe("sync connect and the saved admin secret", () => {
	it.each([
		{ next: "https://other.example.test", removed: true },
		{ next: "", removed: true },
		{ next: "https://COORD.example.test/", removed: false },
	])("connects to '$next' with the admin secret removed: $removed", async ({ next, removed }) => {
		// Arrange
		const root = mkdtempSync(join(tmpdir(), "sync-connect-secret-"));
		const configPath = join(root, "config.json");
		writeFileSync(
			configPath,
			JSON.stringify({
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_admin_secret: "test-admin-secret",
			}),
		);
		vi.stubEnv("CODEMEM_CONFIG", join(root, "runtime.json"));
		const warn = vi.spyOn(p.log, "warn").mockImplementation(() => {});
		vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			// Act
			await syncCommand.commands
				.find((candidate) => candidate.name() === "connect")
				?.parseAsync(
					[
						next,
						"--confirm-coordinator-join",
						"--config",
						configPath,
						"--db-path",
						join(root, "db"),
					],
					{ from: "user" },
				);

			// Assert
			const config = JSON.parse(readFileSync(configPath, "utf8"));
			expect(config.sync_coordinator_url).toBe(next);
			expect(config.sync_coordinator_admin_secret).toBe(removed ? undefined : "test-admin-secret");
			const told = warn.mock.calls.some(([text]) => text.includes("admin secret was removed"));
			expect(told).toBe(removed);
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("sync connect and the admin secret variable", () => {
	it.each([
		{ next: "https://other.example.test", warned: true },
		{ next: "https://COORD.example.test/", warned: false },
		{ next: "", warned: false },
	])("connects to '$next' with a warning: $warned", async ({ next, warned }) => {
		const root = mkdtempSync(join(tmpdir(), "sync-connect-variable-"));
		const configPath = join(root, "config.json");
		writeFileSync(
			configPath,
			JSON.stringify({ sync_coordinator_url: "https://coord.example.test" }),
		);
		vi.stubEnv("CODEMEM_CONFIG", join(root, "runtime.json"));
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "test-admin-secret");
		const warn = vi.spyOn(p.log, "warn").mockImplementation(() => {});
		vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const files = ["--config", configPath, "--db-path", join(root, "db")];
		try {
			await syncCommand.commands
				.find((candidate) => candidate.name() === "connect")
				?.parseAsync([next, "--confirm-coordinator-join", ...files], { from: "user" });

			expect(JSON.parse(readFileSync(configPath, "utf8")).sync_coordinator_url).toBe(next);
			const told = warn.mock.calls.some(([text]) => text === ADMIN_SECRET_VARIABLE_MESSAGE);
			expect(told).toBe(warned);
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/** A paired, bound device with sync progress in both cursor tables. */
function seedRemovablePeer(dbPath: string) {
	const rawDb = connect(dbPath);
	initTestSchema(rawDb);
	rawDb.close();
	const store = new MemoryStore(dbPath);
	const now = new Date().toISOString();
	store.db
		.prepare("INSERT INTO sync_peers(peer_device_id, name, created_at) VALUES (?, ?, ?)")
		.run("peer-1", "work", now);
	store.db
		.prepare(
			"INSERT INTO replication_cursors(peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		)
		.run("peer-1", "cursor-1", "cursor-1", now);
	store.db
		.prepare(
			"INSERT INTO replication_cursors_v2(peer_device_id, scope_id, last_applied_cursor, updated_at) VALUES (?, ?, ?, ?)",
		)
		.run("peer-1", "scope-a", "cursor-2", now);
	store.db
		.prepare(
			`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			 revision, migration_state, idempotency_key, created_at, updated_at)
			 VALUES ('peer-1', 'identity-a', 'Work', 'active', 'test', '1', 'user_managed', 'binding:peer-1', ?, ?)`,
		)
		.run(now, now);
	saveSyncChannelCompletedBoundary(store.db, {
		peerDeviceId: "peer-1",
		scopeId: "scope-a",
		boundary: { generation: 1, snapshot_id: "snapshot-1", baseline_cursor: null },
	});
	return store;
}

const POLICY_ATTEMPT_AT = "2026-11-17T00:00:00.000Z";

/** Shares a Project with the peer's Identity, so removal has a Project policy to wake. */
function shareProjectWithPeerIdentity(store: MemoryStore) {
	const at = POLICY_ATTEMPT_AT;
	store.db
		.prepare(
			`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id,
			 status, provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
			 VALUES ('project-a', 'identity', 'identity-a', 'active', 'test', '1', 'native', 'recipient:a', ?, ?)`,
		)
		.run(at, at);
	store.db
		.prepare(
			`INSERT INTO recipient_policy_authority_states(canonical_project_identity, authority_state,
			 generation, state_changed_at, last_attempt_at, created_at, updated_at)
			 VALUES ('project-a', 'active', 1, ?, ?, ?, ?)`,
		)
		.run(at, at, at, at);
}

/** The reconciler clears this when a Project's policy is woken. */
function policyLastAttemptAt(store: MemoryStore) {
	return store.db
		.prepare("SELECT last_attempt_at FROM recipient_policy_authority_states")
		.pluck()
		.get();
}

function removedPeerState(store: MemoryStore) {
	const count = (table: string) =>
		store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE peer_device_id = 'peer-1'`).pluck().get();
	return {
		pairings: count("sync_peers"),
		cursors: count("replication_cursors"),
		cursorsV2: count("replication_cursors_v2"),
		channelProgress: count("sync_channel_progress"),
		binding: store.db
			.prepare("SELECT status FROM identity_devices WHERE device_id = 'peer-1'")
			.pluck()
			.get(),
	};
}

async function runPeersRemove(args: string[]) {
	const peers = syncCommand.commands.find((command) => command.name() === "peers");
	const remove = peers?.commands.find((command) => command.name() === "remove");
	await remove?.parseAsync(args, { from: "user" });
}

const RESUME_NOTICE =
	"This device stops syncing with work. If both devices share a Team Project, codemem can pair them again automatically.";
const REMOVE_NOTICE = "To stop syncing with work on all your devices, use Remove device.";
const WITH_COORDINATOR_NOTICE = `${RESUME_NOTICE} ${REMOVE_NOTICE}`;
const WITHOUT_COORDINATOR_NOTICE =
	"This device stops syncing with work. work keeps syncing with your other devices.";
const WITHOUT_ADMIN_SECRET = {
	sync_coordinator_url: "https://coord.example.test",
	sync_coordinator_groups: ["group-a"],
};
const ADMIN_DEVICE = {
	...WITHOUT_ADMIN_SECRET,
	sync_coordinator_admin_secret: "fixture-admin-secret",
};
const DISCONNECTED = {
	pairings: 0,
	cursors: 0,
	cursorsV2: 0,
	channelProgress: 0,
	binding: "active",
};

let peersRemoveConfigDir: string;

/** Each test reads only this file: no coordinator unless the test writes one. */
function useCoordinatorSettings(config: Record<string, unknown>) {
	writeFileSync(join(peersRemoveConfigDir, "config.json"), JSON.stringify(config), "utf8");
}

/** Keeps the developer's own config file and coordinator environment out of each test. */
function isolateCoordinatorSettings() {
	beforeEach(() => {
		peersRemoveConfigDir = mkdtempSync(join(tmpdir(), "sync-peers-remove-config-"));
		vi.stubEnv("CODEMEM_CONFIG", join(peersRemoveConfigDir, "config.json"));
		for (const name of ["URL", "GROUP", "GROUPS", "ADMIN_SECRET"]) {
			vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${name}`, undefined);
		}
		useCoordinatorSettings({});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(peersRemoveConfigDir, { recursive: true, force: true });
	});
}

/** Runs the removal as JSON and returns what it printed and what it left in the store. */
async function removeAsJson(
	run: (dbPath: string) => Promise<void> = (dbPath) =>
		runPeersRemove(["work", "--db-path", dbPath, "--json"]),
) {
	const tmpDbDir = mkdtempSync(join(tmpdir(), "sync-peers-remove-rule-test-"));
	const dbPath = join(tmpDbDir, "mem.sqlite");
	const store = seedRemovablePeer(dbPath);
	shareProjectWithPeerIdentity(store);
	const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		await run(dbPath);
		return {
			payload: JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Record<string, unknown>,
			state: removedPeerState(store),
			policyLastAttemptAt: policyLastAttemptAt(store),
		};
	} finally {
		logSpy.mockRestore();
		store.close();
		rmSync(tmpDbDir, { recursive: true, force: true });
	}
}

describe("sync peers remove: leaves the other device's binding", () => {
	isolateCoordinatorSettings();

	const expectedPayload = (notice: string) => ({
		ok: true,
		peer_device_id: "peer-1",
		name: "work",
		removed: {
			sync_peers: 1,
			replication_cursors: 1,
			replication_cursors_v2: 1,
			sync_channel_progress: 1,
			identity_devices: 0,
		},
		binding: "kept",
		remove_from_projects: "needs_admin_device",
		notice,
	});

	it.each([
		["no coordinator is configured", {}, WITHOUT_COORDINATOR_NOTICE],
		["there is no admin secret", WITHOUT_ADMIN_SECRET, WITH_COORDINATOR_NOTICE],
		["this device holds the admin secret", ADMIN_DEVICE, WITH_COORDINATOR_NOTICE],
	])(
		"when %s, removes the pairing and its sync progress, keeps the binding, and wakes no Project policy",
		async (_name, settings, notice) => {
			useCoordinatorSettings(settings);

			const result = await removeAsJson();

			expect(result.state).toEqual(DISCONNECTED);
			expect(result.policyLastAttemptAt).toBe(POLICY_ATTEMPT_AT);
			expect(result.payload).toEqual(expectedPayload(notice));
		},
	);

	it("keeps the binding with truncated config", async () => {
		writeFileSync(
			join(peersRemoveConfigDir, "config.json"),
			'{"sync_coordinator_url":"https://coordinator.invalid"',
		);
		const result = await removeAsJson();
		expect(result.state).toEqual(DISCONNECTED);
		expect(result.policyLastAttemptAt).toBe(POLICY_ATTEMPT_AT);
		expect(result.payload).toMatchObject({ binding: "kept" });
	});

	it("on an admin device, prints that the device was unpaired, that it can pair again, and that Remove device stops syncing everywhere", async () => {
		useCoordinatorSettings(ADMIN_DEVICE);
		const tmpDbDir = mkdtempSync(join(tmpdir(), "sync-peers-remove-kept-text-test-"));
		const dbPath = join(tmpDbDir, "mem.sqlite");
		const store = seedRemovablePeer(dbPath);
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			await runPeersRemove(["peer-1", "--db-path", dbPath]);

			const rendered = writeSpy.mock.calls.map((call) => String(call[0])).join("\n");
			expect(rendered).toContain("Unpaired this device from work.");
			expect(rendered).not.toContain("Removed peer");
			expect(rendered).toContain(RESUME_NOTICE);
			expect(rendered).toContain(REMOVE_NOTICE);
			expect(rendered).not.toContain("Identity bindings ended");
			expect(removedPeerState(store)).toEqual(DISCONNECTED);
		} finally {
			writeSpy.mockRestore();
			store.close();
			rmSync(tmpDbDir, { recursive: true, force: true });
		}
	});
});

describe("sync peers remove", () => {
	isolateCoordinatorSettings();

	it("K1: removes a peer by exact name from both cursor tables, keeps its binding, and returns the counts as JSON", async () => {
		const tmpDbDir = mkdtempSync(join(tmpdir(), "sync-peers-remove-test-"));
		const dbPath = join(tmpDbDir, "mem.sqlite");
		const store = seedRemovablePeer(dbPath);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const prevExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			await runPeersRemove(["work", "--db-path", dbPath, "--json"]);

			expect(logSpy).toHaveBeenCalledWith(
				JSON.stringify(
					{
						ok: true,
						peer_device_id: "peer-1",
						name: "work",
						removed: {
							sync_peers: 1,
							replication_cursors: 1,
							replication_cursors_v2: 1,
							sync_channel_progress: 1,
							identity_devices: 0,
						},
						binding: "kept",
						remove_from_projects: "needs_admin_device",
						notice: WITHOUT_COORDINATOR_NOTICE,
					},
					null,
					2,
				),
			);
			expect(removedPeerState(store)).toEqual({
				pairings: 0,
				cursors: 0,
				cursorsV2: 0,
				channelProgress: 0,
				binding: "active",
			});
			expect(process.exitCode).toBeUndefined();
		} finally {
			logSpy.mockRestore();
			store.close();
			rmSync(tmpDbDir, { recursive: true, force: true });
			process.exitCode = prevExitCode;
		}
	});

	it("K1: prints the counts and the notice that other devices still sync with the removed peer", async () => {
		const tmpDbDir = mkdtempSync(join(tmpdir(), "sync-peers-remove-notice-test-"));
		const dbPath = join(tmpDbDir, "mem.sqlite");
		const store = seedRemovablePeer(dbPath);
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			await runPeersRemove(["peer-1", "--db-path", dbPath]);

			const rendered = writeSpy.mock.calls.map((call) => String(call[0])).join("\n");
			expect(rendered).toContain(WITHOUT_COORDINATOR_NOTICE);
			expect(rendered).toContain("pairing: 1");
			expect(rendered).toContain("sync progress rows: 3");
			expect(removedPeerState(store).pairings).toBe(0);
		} finally {
			writeSpy.mockRestore();
			store.close();
			rmSync(tmpDbDir, { recursive: true, force: true });
		}
	});
	it("reports a failed removal as JSON, exits nonzero, and changes nothing", async () => {
		const tmpDbDir = mkdtempSync(join(tmpdir(), "sync-peers-remove-failure-test-"));
		const dbPath = join(tmpDbDir, "mem.sqlite");
		const store = seedRemovablePeer(dbPath);
		store.db.exec(`CREATE TRIGGER fail_peer_delete BEFORE DELETE ON sync_peers
			BEGIN SELECT RAISE(ABORT, 'peer delete failed'); END`);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const prevExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			await runPeersRemove(["work", "--db-path", dbPath, "--json"]);

			expect(logSpy).toHaveBeenCalledWith(
				JSON.stringify({
					error: "peer_remove_failed",
					message: "Could not remove peer work. Nothing was changed.",
				}),
			);
			expect(process.exitCode).toBe(1);
			expect(removedPeerState(store)).toEqual({
				pairings: 1,
				cursors: 1,
				cursorsV2: 1,
				channelProgress: 1,
				binding: "active",
			});
		} finally {
			logSpy.mockRestore();
			store.close();
			rmSync(tmpDbDir, { recursive: true, force: true });
			process.exitCode = prevExitCode;
		}
	});
});

it("has no sync migration commands: each Project's record moves it (ADR 0009 Decision 8)", () => {
	expect(syncCommand.commands.map((command) => command.name())).not.toContain("migration");
});

it("says that a sync isn't finished while changes are held back", () => {
	const heldBack = { heldBack: true };
	expect(formatSyncOnceResult("peer-1", { ok: true }, heldBack)).toBe(
		"- peer-1: not finished, some changes are still being held back",
	);
	expect(formatSyncOnceResult("peer-1", { ok: false, error: "timeout" }, heldBack)).toBe(
		"- peer-1: error: timeout",
	);
});
