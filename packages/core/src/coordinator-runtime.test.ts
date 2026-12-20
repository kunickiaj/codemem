import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	MAX_PEER_ADDRESSES,
	mergeAddresses,
	mergeCoordinatorPeerAddresses,
} from "./address-utils.js";
import { createBetterSqliteCoordinatorApp } from "./better-sqlite-coordinator-runtime.js";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import {
	CANONICAL_PUBLIC_KEY,
	publicKeyFromWire,
	wireBytes,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import {
	advertisedSyncAddresses,
	coordinatorStatusSnapshot,
	createCoordinatorReciprocalApproval,
	fetchCoordinatorStalePeers,
	lookupCoordinatorPeers,
	readCoordinatorSyncConfig,
	refreshAuthorizedCoordinatorPeerTrust,
	refreshStoredCoordinatorPeerAddresses,
	registerCoordinatorPresence,
	revokeUnauthorizedCoordinatorPeerTrust,
	trustCoordinatorPeersWithSharedManagedScopes,
} from "./coordinator-runtime.js";
import { recordHighestObservedDirectSignatureVersion } from "./db.js";
import { stageLegacySourceHistoryRefresh } from "./legacy-source-history-store.js";
import { getRetirementPeer, retainRetirementPeerTrust } from "./memory-retirement-trust.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { removePeerFromThisDevice } from "./peer-removal.js";
import { getEffectiveCachedScopeAuthorization } from "./scope-membership-cache.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { markSpaceMigrationParticipation } from "./space-migration-selection.js";
import type { MemoryStore } from "./store.js";
import { buildAuthHeaders } from "./sync-auth.js";
import { holdSelectedSpaces } from "./sync-daemon.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { syncProjectAllowed } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";

const EXPECTED_PRESENCE_CAPABILITIES = {
	sync_capability: "scoped",
	// The last says this device follows the coordinator's Project records (ADR 0009).
	sync_features: [
		"peer_removal_check",
		"reassign_scope",
		"relay_aware",
		"project_space_records_v1",
	],
	// No lookup has run, so this device has applied no removal yet.
	applied_removal_seq: 0,
	// With direct Noise on, presence carries this device's signed statement that it offers it.
	transport_statement: { payload: expect.any(String), signature: expect.any(String) },
};

it.each(["off", "on"] as const)(
	"omits the Project move feature when migration is %s",
	async (mode) => {
		const keysDir = mkdtempSync(join(tmpdir(), "project-move-presence-"));
		const db = new Database(":memory:");
		vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", undefined);
		const post = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		try {
			initTestSchema(db);
			await registerCoordinatorPresence(
				{ db, dbPath: ":memory:" },
				readCoordinatorSyncConfig({
					sync_coordinator_url: "https://coord.example.test",
					sync_coordinator_group: "team-a",
					sync_boundary_migration: mode,
				}),
				{ keysDir },
			);
			const request = post.mock.calls.find(([url]) => String(url).endsWith("/v1/presence"));
			expect(request).toBeDefined();
			const body = JSON.parse(Buffer.from(request?.[1]?.body as Uint8Array).toString("utf8"));
			expect(body.capabilities.sync_features).not.toContain("project_boundary_migration_v1");
		} finally {
			post.mockRestore();
			vi.unstubAllEnvs();
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	},
);

it.each([
	["one group whose Space this process's sync runs with", ["team-a"], "running", true],
	["a Space that sync hasn't picked up since it started", ["team-a"], "none", false],
	["a Space only an earlier run staged", ["team-a"], "staged", false],
	["more than one group", ["team-a", "team-b"], "running", false],
])("claims the Space attachment capability only for %s", async (_case, groups, sync, claims) => {
	const keysDir = mkdtempSync(join(tmpdir(), "space-migration-presence-"));
	const db = new Database(":memory:");
	const post = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
	try {
		initTestSchema(db);
		const [deviceId] = ensureDeviceIdentity(db, { keysDir });
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES ('space', 'Space', 'team', 'coordinator', 'https://coord.example.test', 'team-a', 1,
			'active', 'seed', 'seed')`).run();
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES ('space', ?, 'member', 'active', 1, 'seed')`).run(deviceId);
		const selection = {
			groupId: "team-a",
			coordinatorUrl: "https://coord.example.test",
			sourceScopeIds: new Set(["space"]),
			spaceMigration: true as const,
		};
		if (sync === "running") holdSelectedSpaces(db, selection);
		// History staged on disk by an earlier run that this process isn't running with.
		if (sync === "staged") stageLegacySourceHistoryRefresh(db, "team-a", new Set(["space"]));
		await registerCoordinatorPresence(
			{ db, dbPath: ":memory:" },
			readCoordinatorSyncConfig({
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_groups: groups,
				sync_space_migration: "on",
			}),
			{ keysDir },
		);
		const requests = post.mock.calls.filter(([url]) => String(url).endsWith("/v1/presence"));
		expect(requests.length).toBeGreaterThan(0);
		for (const request of requests) {
			const body = JSON.parse(Buffer.from(request[1]?.body as Uint8Array).toString("utf8"));
			expect(body.capabilities.sync_features.includes("project_source_attachment_v2")).toBe(claims);
		}
	} finally {
		markSpaceMigrationParticipation();
		post.mockRestore();
		db.close();
		rmSync(keysDir, { recursive: true, force: true });
	}
});

describe("readCoordinatorSyncConfig.syncOpsLimit", () => {
	afterEach(() => {
		delete process.env.CODEMEM_SYNC_OPS_LIMIT;
	});

	it("defaults to 500 when neither config nor env supplies a value", () => {
		const config = readCoordinatorSyncConfig({});
		expect(config.syncOpsLimit).toBe(500);
	});

	it("reads the value from the sync_ops_limit config key", () => {
		const config = readCoordinatorSyncConfig({ sync_ops_limit: "250" });
		expect(config.syncOpsLimit).toBe(250);
	});

	it("honors the CODEMEM_SYNC_OPS_LIMIT env var over config", () => {
		process.env.CODEMEM_SYNC_OPS_LIMIT = "750";
		const config = readCoordinatorSyncConfig({ sync_ops_limit: "250" });
		expect(config.syncOpsLimit).toBe(750);
	});

	it("clamps values above the server cap of 1000", () => {
		const config = readCoordinatorSyncConfig({ sync_ops_limit: "10000" });
		expect(config.syncOpsLimit).toBe(1000);
	});

	it("clamps values below 1 up to 1", () => {
		const config = readCoordinatorSyncConfig({ sync_ops_limit: "0" });
		expect(config.syncOpsLimit).toBe(1);
	});

	it("falls back to the default when the config value is not an integer", () => {
		const config = readCoordinatorSyncConfig({ sync_ops_limit: "not-a-number" });
		expect(config.syncOpsLimit).toBe(500);
	});
});

describe("readCoordinatorSyncConfig raw-events retention", () => {
	afterEach(() => {
		delete process.env.CODEMEM_RAW_EVENTS_RETENTION_ENABLED;
		delete process.env.CODEMEM_RAW_EVENTS_RETENTION_MAX_AGE_DAYS;
	});

	it("defaults to disabled with a 90-day max age when nothing is supplied", () => {
		const config = readCoordinatorSyncConfig({});
		expect(config.rawEventsRetentionEnabled).toBe(false);
		expect(config.rawEventsRetentionMaxAgeDays).toBe(90);
	});

	it("marks retention configured only when the enabled key is explicitly present", () => {
		// Absent → not configured (legacy env may still apply downstream).
		expect(readCoordinatorSyncConfig({}).rawEventsRetentionConfigured).toBe(false);
		// Explicitly present — true OR false — counts as configured, so an explicit
		// disable can be treated as authoritative.
		expect(
			readCoordinatorSyncConfig({ raw_events_retention_enabled: false })
				.rawEventsRetentionConfigured,
		).toBe(true);
		expect(
			readCoordinatorSyncConfig({ raw_events_retention_enabled: true })
				.rawEventsRetentionConfigured,
		).toBe(true);
	});

	it("reads enabled + max-age from the config object", () => {
		const config = readCoordinatorSyncConfig({
			raw_events_retention_enabled: true,
			raw_events_retention_max_age_days: 30,
		});
		expect(config.rawEventsRetentionEnabled).toBe(true);
		expect(config.rawEventsRetentionMaxAgeDays).toBe(30);
	});

	it("honors the env vars over config", () => {
		process.env.CODEMEM_RAW_EVENTS_RETENTION_ENABLED = "1";
		process.env.CODEMEM_RAW_EVENTS_RETENTION_MAX_AGE_DAYS = "45";
		const config = readCoordinatorSyncConfig({
			raw_events_retention_enabled: false,
			raw_events_retention_max_age_days: 10,
		});
		expect(config.rawEventsRetentionEnabled).toBe(true);
		expect(config.rawEventsRetentionMaxAgeDays).toBe(45);
	});

	it("clamps max-age below 1 up to 1", () => {
		const config = readCoordinatorSyncConfig({ raw_events_retention_max_age_days: 0 });
		expect(config.rawEventsRetentionMaxAgeDays).toBe(1);
	});
});

describe("advertisedSyncAddresses", () => {
	it("infers the configured sync port for bare advertised hostnames", () => {
		const config = readCoordinatorSyncConfig({
			sync_advertise: "nas.example.test",
			sync_port: "7337",
		});

		expect(advertisedSyncAddresses(config)).toEqual(["http://nas.example.test:7337"]);
	});

	it("preserves explicit ports in advertised URLs", () => {
		const config = readCoordinatorSyncConfig({
			sync_advertise: "http://nas.example.test:7444",
			sync_port: "7337",
		});

		expect(advertisedSyncAddresses(config)).toEqual(["http://nas.example.test:7444"]);
	});

	it("deduplicates bare host and explicit sync port after port inference", () => {
		const config = readCoordinatorSyncConfig({
			sync_advertise: "nas.example.test,http://nas.example.test:7337",
			sync_port: "7337",
		});

		expect(advertisedSyncAddresses(config)).toEqual(["http://nas.example.test:7337"]);
	});
});

describe("lookupCoordinatorPeers", () => {
	it("merges multi-group device groups while emitting only coordinator v2 auth headers", async () => {
		// Arrange
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const requestHeaders: Headers[] = [];
		try {
			initTestSchema(db);
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				requestHeaders.push(new Headers(init?.headers));
				const url = new URL(String(input));
				const groupId = url.searchParams.get("group_id") || "";
				return new Response(
					JSON.stringify({
						items: [
							{
								device_id: "peer-1",
								fingerprint: "fp-1",
								public_key: "pk-1",
								addresses: [`${groupId}.example.test:7337`],
								stale: false,
							},
						],
					}),
					{ status: 200 },
				);
			}) as typeof fetch;

			// Act
			const peers = await lookupCoordinatorPeers(
				{ db, dbPath: ":memory:" },
				readCoordinatorSyncConfig({
					sync_coordinator_url: "https://coord.example.test",
					sync_coordinator_groups: ["team-a", "team-b"],
				}),
				{ keysDir },
			);

			// Assert
			expect(peers).toHaveLength(1);
			expect(peers[0]?.coordinator_id).toBe("https://coord.example.test");
			expect(peers[0]?.groups).toEqual(["team-a", "team-b"]);
			expect(peers[0]?.fresh_groups).toEqual(["team-a", "team-b"]);
			expect(requestHeaders).toHaveLength(2);
			for (const headers of requestHeaders) {
				expect(headers.get("X-Opencode-Signature")).toMatch(/^v2:/u);
				expect(headers.has("X-Codemem-Recipient")).toBe(false);
				expect(headers.has("X-Codemem-Signature")).toBe(false);
			}
		} finally {
			globalThis.fetch = prevFetch;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("tracks freshness per group when merged device sightings disagree", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		try {
			initTestSchema(db);
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const groupId = new URL(String(input)).searchParams.get("group_id") || "";
				const stale = groupId === "team-b";
				const now = Date.now();
				return new Response(
					JSON.stringify({
						items: [
							{
								device_id: "peer-1",
								fingerprint: "fp-1",
								public_key: "pk-1",
								addresses: [`${groupId}.example.test:7337`],
								last_seen_at: new Date(now + (stale ? 1_000 : 0)).toISOString(),
								expires_at: new Date(now + (stale ? -60_000 : 60_000)).toISOString(),
								stale,
							},
						],
					}),
					{ status: 200 },
				);
			}) as typeof fetch;

			const peers = await lookupCoordinatorPeers(
				{ db, dbPath: ":memory:" },
				readCoordinatorSyncConfig({
					sync_coordinator_url: "https://coord.example.test",
					sync_coordinator_groups: ["team-a", "team-b"],
				}),
				{ keysDir },
			);

			expect(peers[0]?.groups).toEqual(["team-a", "team-b"]);
			expect(peers[0]?.fresh_groups).toEqual(["team-a"]);
			expect(peers[0]?.addresses).toEqual(["http://team-a.example.test:7337"]);
			expect(Date.parse(String(peers[0]?.expires_at))).toBeGreaterThan(Date.now());
			expect(peers[0]?.stale).toBe(false);
		} finally {
			globalThis.fetch = prevFetch;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("keeps the earliest expiry when merging fresh sightings across groups", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		try {
			initTestSchema(db);
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const groupId = new URL(String(input)).searchParams.get("group_id") || "";
				const isLaterGroup = groupId === "team-b";
				return new Response(
					JSON.stringify({
						items: [
							{
								device_id: "peer-1",
								fingerprint: "fp-1",
								public_key: "pk-1",
								addresses: [`${groupId}.example.test:7337`],
								last_seen_at: isLaterGroup
									? "2026-08-24T00:00:10.000Z"
									: "2026-08-24T00:00:00.000Z",
								expires_at: isLaterGroup ? "2026-08-24T00:01:10.000Z" : "2026-08-24T00:01:00.000Z",
								stale: false,
							},
						],
					}),
					{ status: 200 },
				);
			}) as typeof fetch;

			const peers = await lookupCoordinatorPeers(
				{ db, dbPath: ":memory:" },
				readCoordinatorSyncConfig({
					sync_coordinator_url: "https://coord.example.test",
					sync_coordinator_groups: ["team-a", "team-b"],
				}),
				{ keysDir },
			);

			expect(peers[0]?.addresses).toEqual([
				"http://team-a.example.test:7337",
				"http://team-b.example.test:7337",
			]);
			expect(peers[0]?.last_seen_at).toBe("2026-08-24T00:00:10.000Z");
			expect(peers[0]?.expires_at).toBe("2026-08-24T00:01:00.000Z");
		} finally {
			globalThis.fetch = prevFetch;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});
});

describe("Node coordinator signature invariance", () => {
	it("accepts the legacy v2 canonical request and rejects v3 in its signature slot", async () => {
		// Arrange
		const coordinatorDir = mkdtempSync(join(tmpdir(), "codemem-node-coordinator-"));
		const coordinatorDbPath = join(coordinatorDir, "coordinator.sqlite");
		const deviceDb = new Database(":memory:");
		const keysDir = join(coordinatorDir, "device-keys");
		try {
			initTestSchema(deviceDb);
			const [deviceId, fingerprint] = ensureDeviceIdentity(deviceDb, { keysDir });
			const publicKey = loadPublicKey(keysDir);
			if (!publicKey) throw new Error("expected device public key");

			const setupStore = new BetterSqliteCoordinatorStore(coordinatorDbPath);
			await setupStore.createGroup("g1", "Team One");
			await setupStore.enrollDevice("g1", {
				deviceId,
				fingerprint,
				publicKey,
			});
			await setupStore.close();

			const app = createBetterSqliteCoordinatorApp({ dbPath: coordinatorDbPath });
			const body = JSON.stringify({
				group_id: "g1",
				fingerprint,
				addresses: ["http://127.0.0.1:7337"],
				ttl_s: 180,
			});
			const headers = buildAuthHeaders({
				deviceId,
				method: "POST",
				url: "https://coordinator.example.test/v1/presence",
				bodyBytes: Buffer.from(body),
				keysDir,
				timestamp: String(Math.floor(Date.now() / 1000)),
				nonce: "node-coordinator-v2-fixture",
			});

			// Act
			const accepted = await app.request("https://coordinator.example.test/v1/presence", {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body,
			});
			const rejected = await app.request("https://coordinator.example.test/v1/presence", {
				method: "POST",
				headers: {
					...headers,
					"Content-Type": "application/json",
					"X-Opencode-Signature": headers["X-Opencode-Signature"].replace(/^v2:/u, "v3:"),
				},
				body,
			});

			// Assert
			expect(accepted.status).toBe(200);
			expect(rejected.status).toBe(401);
			expect(await rejected.json()).toEqual({ error: "invalid_signature" });
		} finally {
			deviceDb.close();
			rmSync(coordinatorDir, { recursive: true, force: true });
		}
	});
});

describe("coordinatorStatusSnapshot", () => {
	it("reuses remote status for 30 seconds and refreshes at the cache boundary", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		const requestsByPath = new Map<string, number>();
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-08-24T00:00:00.000Z"));
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const pathname = new URL(String(input)).pathname;
				requestsByPath.set(pathname, (requestsByPath.get(pathname) ?? 0) + 1);
				if (pathname === "/v1/presence") {
					return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
				}
				if (pathname === "/v1/peers" || pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;
			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			await coordinatorStatusSnapshot(store, config);
			const initialRequests = new Map(requestsByPath);
			vi.advanceTimersByTime(29_999);
			await coordinatorStatusSnapshot(store, config);

			expect(requestsByPath).toEqual(initialRequests);

			vi.advanceTimersByTime(1);
			await coordinatorStatusSnapshot(store, config);

			expect(requestsByPath.get("/v1/peers")).toBe(2);
			expect(requestsByPath.get("/v1/reciprocal-approvals")).toBe(4);
			expect(requestsByPath.get("/v1/presence")).toBe(1);
		} finally {
			vi.useRealTimers();
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("refreshes short-lived presence independently while reusing the status snapshot", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		const requestsByPath = new Map<string, number>();
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-08-24T00:00:00.000Z"));
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const pathname = new URL(String(input)).pathname;
				requestsByPath.set(pathname, (requestsByPath.get(pathname) ?? 0) + 1);
				if (pathname === "/v1/presence") {
					return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
				}
				if (pathname === "/v1/peers" || pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;
			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
				sync_coordinator_presence_ttl_s: 20,
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			await coordinatorStatusSnapshot(store, config);
			vi.advanceTimersByTime(9_999);
			await coordinatorStatusSnapshot(store, config);
			expect(requestsByPath.get("/v1/presence")).toBe(1);

			vi.advanceTimersByTime(1);
			await coordinatorStatusSnapshot(store, config);

			expect(requestsByPath.get("/v1/presence")).toBe(2);
			expect(requestsByPath.get("/v1/peers")).toBe(1);
			expect(requestsByPath.get("/v1/reciprocal-approvals")).toBe(2);
		} finally {
			vi.useRealTimers();
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("does not reuse cached peers after a presence refresh detects enrollment loss", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		let peerRequests = 0;
		let presenceRequests = 0;
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-08-24T00:00:00.000Z"));
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const pathname = new URL(String(input)).pathname;
				if (pathname === "/v1/presence") {
					presenceRequests += 1;
					if (presenceRequests > 1) {
						return new Response(JSON.stringify({ error: "unknown_device" }), { status: 404 });
					}
					return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
				}
				if (pathname === "/v1/peers") {
					peerRequests += 1;
					if (presenceRequests > 1) {
						return new Response(JSON.stringify({ error: "unknown_device" }), { status: 404 });
					}
					return new Response(
						JSON.stringify({
							items: [
								{
									device_id: "peer-before-revocation",
									expires_at: "2026-08-24T00:00:30.000Z",
									stale: false,
								},
							],
						}),
						{ status: 200 },
					);
				}
				if (pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;
			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
				sync_coordinator_presence_ttl_s: 20,
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			await coordinatorStatusSnapshot(store, config);
			vi.advanceTimersByTime(10_000);
			const revoked = await coordinatorStatusSnapshot(store, config);

			expect(revoked.presence_status).toBe("not_enrolled");
			expect(revoked.discovered_devices).toEqual([]);
			expect(peerRequests).toBe(1);
		} finally {
			vi.useRealTimers();
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("refreshes peers when their cache deadline passes during a presence refresh", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		let peerRequests = 0;
		let presenceRequests = 0;
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-08-24T00:00:00.000Z"));
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const pathname = new URL(String(input)).pathname;
				if (pathname === "/v1/presence") {
					presenceRequests += 1;
					if (presenceRequests === 2) vi.advanceTimersByTime(1);
					return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
				}
				if (pathname === "/v1/peers") {
					peerRequests += 1;
					return new Response(
						JSON.stringify({
							items: [
								{
									device_id: "peer-expiring-during-presence-refresh",
									expires_at: "2026-08-24T00:00:15.000Z",
									stale: peerRequests > 1,
								},
							],
						}),
						{ status: 200 },
					);
				}
				if (pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;
			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
				sync_coordinator_presence_ttl_s: 20,
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			await coordinatorStatusSnapshot(store, config);
			vi.advanceTimersByTime(14_999);
			await coordinatorStatusSnapshot(store, config);

			expect(presenceRequests).toBe(2);
			expect(peerRequests).toBe(2);
		} finally {
			vi.useRealTimers();
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("refreshes the status snapshot when its earliest peer presence expires", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		let peerRequests = 0;
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-08-24T00:00:00.000Z"));
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const pathname = new URL(String(input)).pathname;
				if (pathname === "/v1/presence") {
					return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
				}
				if (pathname === "/v1/peers") {
					peerRequests += 1;
					return new Response(
						JSON.stringify({
							items: [
								{
									device_id: "peer-expiring",
									fingerprint: "peer-fingerprint",
									public_key: "peer-public-key",
									addresses: ["http://10.0.0.5:7337"],
									expires_at: "2026-08-24T00:00:15.000Z",
									stale: peerRequests > 1,
								},
							],
						}),
						{ status: 200 },
					);
				}
				if (pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;
			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			await coordinatorStatusSnapshot(store, config);
			vi.advanceTimersByTime(14_999);
			await coordinatorStatusSnapshot(store, config);
			expect(peerRequests).toBe(1);

			vi.advanceTimersByTime(1);
			const refreshed = await coordinatorStatusSnapshot(store, config);

			expect(peerRequests).toBe(2);
			expect(refreshed.discovered_devices).toEqual([
				expect.objectContaining({ device_id: "peer-expiring", stale: true }),
			]);

			vi.advanceTimersByTime(1_000);
			await coordinatorStatusSnapshot(store, config);
			expect(peerRequests).toBe(2);
		} finally {
			vi.useRealTimers();
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("does not cache a status snapshot whose peer expires while approvals load", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		let peerRequests = 0;
		let approvalRequests = 0;
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-08-24T00:00:00.000Z"));
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const pathname = new URL(String(input)).pathname;
				if (pathname === "/v1/presence") {
					return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
				}
				if (pathname === "/v1/peers") {
					peerRequests += 1;
					return new Response(
						JSON.stringify({
							items: [
								{
									device_id: "peer-expiring-during-load",
									expires_at: "2026-08-24T00:00:01.000Z",
									stale: peerRequests > 1,
								},
							],
						}),
						{ status: 200 },
					);
				}
				if (pathname === "/v1/reciprocal-approvals") {
					approvalRequests += 1;
					if (approvalRequests === 1) vi.advanceTimersByTime(1_000);
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;
			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			await coordinatorStatusSnapshot(store, config);
			expect(Date.now()).toBe(Date.parse("2026-08-24T00:00:01.000Z"));
			await coordinatorStatusSnapshot(store, config);
			await coordinatorStatusSnapshot(store, config);

			expect(peerRequests).toBe(2);
		} finally {
			vi.useRealTimers();
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("invalidates cached status after a reciprocal approval succeeds", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		let peerRequests = 0;
		let reciprocalApprovalPayload: Record<string, unknown> | null = null;
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const pathname = new URL(String(input)).pathname;
				const method = String(init?.method || "GET").toUpperCase();
				if (pathname === "/v1/presence") {
					return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
				}
				if (pathname === "/v1/peers") {
					peerRequests += 1;
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				if (pathname === "/v1/reciprocal-approvals" && method === "POST") {
					reciprocalApprovalPayload = JSON.parse(String(init?.body ?? "{}"));
					return new Response(
						JSON.stringify({
							request: {
								request_id: "approval-1",
								group_id: "team-a",
								requesting_device_id: "local-device",
								requested_device_id: "peer-a",
								status: "pending",
							},
						}),
						{ status: 200 },
					);
				}
				if (pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;
			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			await coordinatorStatusSnapshot(store, config);
			await coordinatorStatusSnapshot(store, config);
			expect(peerRequests).toBe(1);

			await createCoordinatorReciprocalApproval(store, config, {
				groupId: "team-a",
				requestedDeviceId: "peer-a",
				expectedIncomingRequestId: "incoming-approval-1",
			});
			await coordinatorStatusSnapshot(store, config);

			expect(peerRequests).toBe(2);
			expect(reciprocalApprovalPayload).toEqual({
				group_id: "team-a",
				requested_device_id: "peer-a",
				expected_incoming_request_id: "incoming-approval-1",
			});
		} finally {
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("invalidates cached status when the reviewed reciprocal approval changed", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		let peerRequests = 0;
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const pathname = new URL(String(input)).pathname;
				const method = String(init?.method || "GET").toUpperCase();
				if (pathname === "/v1/presence") {
					return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
				}
				if (pathname === "/v1/peers") {
					peerRequests += 1;
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				if (pathname === "/v1/reciprocal-approvals" && method === "POST") {
					return new Response(JSON.stringify({ error: "reciprocal_approval_request_changed" }), {
						status: 409,
					});
				}
				if (pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;
			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			await coordinatorStatusSnapshot(store, config);
			await expect(
				createCoordinatorReciprocalApproval(store, config, {
					groupId: "team-a",
					requestedDeviceId: "peer-a",
					expectedIncomingRequestId: "stale-request",
				}),
			).rejects.toThrow("reciprocal_approval_request_changed");
			await coordinatorStatusSnapshot(store, config);

			expect(peerRequests).toBe(2);
		} finally {
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("does not cache a status request that started before reciprocal approval invalidation", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		let peerRequests = 0;
		let markFirstPeerRequestStarted!: () => void;
		let releaseFirstPeerRequest!: () => void;
		const firstPeerRequestStarted = new Promise<void>((resolve) => {
			markFirstPeerRequestStarted = resolve;
		});
		const firstPeerRequestBlocked = new Promise<void>((resolve) => {
			releaseFirstPeerRequest = resolve;
		});
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const pathname = new URL(String(input)).pathname;
				const method = String(init?.method || "GET").toUpperCase();
				if (pathname === "/v1/presence") {
					return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
				}
				if (pathname === "/v1/peers") {
					peerRequests += 1;
					if (peerRequests === 1) {
						markFirstPeerRequestStarted();
						await firstPeerRequestBlocked;
					}
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				if (pathname === "/v1/reciprocal-approvals" && method === "POST") {
					return new Response(
						JSON.stringify({
							request: {
								request_id: "approval-race",
								group_id: "team-a",
								requesting_device_id: "local-device",
								requested_device_id: "peer-a",
								status: "pending",
							},
						}),
						{ status: 200 },
					);
				}
				if (pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;
			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			const staleStatusRequest = coordinatorStatusSnapshot(store, config);
			await firstPeerRequestStarted;
			await createCoordinatorReciprocalApproval(store, config, {
				groupId: "team-a",
				requestedDeviceId: "peer-a",
			});
			releaseFirstPeerRequest();
			await staleStatusRequest;
			await coordinatorStatusSnapshot(store, config);

			expect(peerRequests).toBe(2);
		} finally {
			releaseFirstPeerRequest();
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("does not cache a snapshot with incomplete reciprocal approval data", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		let peerRequests = 0;
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const pathname = new URL(String(input)).pathname;
				if (pathname === "/v1/presence") {
					return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
				}
				if (pathname === "/v1/peers") {
					peerRequests += 1;
					return new Response(
						JSON.stringify({
							items: [
								{
									device_id: "peer-a",
									groups: ["team-a"],
									stale: false,
								},
							],
						}),
						{ status: 200 },
					);
				}
				if (pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ error: "temporary failure" }), { status: 503 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;
			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			const first = await coordinatorStatusSnapshot(store, config);
			const second = await coordinatorStatusSnapshot(store, config);

			expect(first.reciprocal_approval_error).toContain("503");
			expect(second.reciprocal_approval_error).toContain("503");
			expect(peerRequests).toBe(2);
		} finally {
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("reuses a short-lived coordinator snapshot instead of polling remote status on every viewer refresh", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const alternateKeysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		let fetchCount = 0;
		let presenceFetchCount = 0;
		let lastPresenceAddresses: unknown = null;
		let lastPresenceCapabilities: unknown = null;
		try {
			initTestSchema(db);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				fetchCount += 1;
				const url = new URL(String(input));
				if (url.pathname === "/v1/presence") {
					presenceFetchCount += 1;
					const rawBody = init?.body;
					const body = rawBody
						? JSON.parse(Buffer.from(rawBody as ArrayBuffer).toString("utf8"))
						: {};
					lastPresenceAddresses = body.addresses;
					lastPresenceCapabilities = body.capabilities;
					return new Response(JSON.stringify({ addresses: ["http://local.test:7337"] }), {
						status: 200,
					});
				}
				if (url.pathname === "/v1/peers") {
					return new Response(
						JSON.stringify({
							items: [
								{
									device_id: "peer-1",
									fingerprint: "fp-1",
									addresses: ["http://peer.test:7337"],
									stale: false,
								},
							],
						}),
						{ status: 200 },
					);
				}
				if (url.pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;

			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			const first = await coordinatorStatusSnapshot(store, config);
			const firstFetchCount = fetchCount;
			db.prepare("INSERT INTO sync_peers(peer_device_id, created_at) VALUES (?, ?)").run(
				"peer-1",
				new Date().toISOString(),
			);
			const second = await coordinatorStatusSnapshot(store, config);
			const secondFetchCount = fetchCount;
			const secondPresenceFetchCount = presenceFetchCount;
			const disabledSyncConfig = readCoordinatorSyncConfig({
				sync_enabled: false,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
			});
			const disabledSync = await coordinatorStatusSnapshot(store, disabledSyncConfig);
			const disabledSyncFetchCount = fetchCount;
			const changedAdvertiseConfig = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "team-a",
				sync_advertise: "new.example.test",
			});
			await coordinatorStatusSnapshot(store, changedAdvertiseConfig);
			const changedAdvertisePresenceFetchCount = presenceFetchCount;
			cpSync(join(keysDir, "device.key"), join(alternateKeysDir, "device.key"));
			cpSync(join(keysDir, "device.key.pub"), join(alternateKeysDir, "device.key.pub"));
			process.env.CODEMEM_KEYS_DIR = alternateKeysDir;
			await coordinatorStatusSnapshot(store, changedAdvertiseConfig);

			expect(first.sync_enabled).toBe(true);
			expect(first.discovered_peer_count).toBe(1);
			expect(second.discovered_peer_count).toBe(1);
			expect(second.paired_peer_count).toBe(1);
			expect(disabledSync.sync_enabled).toBe(false);
			expect(firstFetchCount).toBeGreaterThan(0);
			expect(secondFetchCount).toBe(firstFetchCount);
			expect(disabledSyncFetchCount).toBeGreaterThan(secondFetchCount);
			expect(secondPresenceFetchCount).toBe(1);
			expect(changedAdvertisePresenceFetchCount).toBeGreaterThan(secondPresenceFetchCount);
			expect(lastPresenceAddresses).toEqual(["http://new.example.test:7337"]);
			expect(lastPresenceCapabilities).toEqual(EXPECTED_PRESENCE_CAPABILITIES);
			expect(fetchCount).toBeGreaterThan(secondFetchCount);
			expect(presenceFetchCount).toBeGreaterThan(changedAdvertisePresenceFetchCount);
		} finally {
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
			rmSync(alternateKeysDir, { recursive: true, force: true });
		}
	});
});

describe("coordinator status refresh uses retained enrollment evidence", () => {
	it("reuses private peer bindings when cached authorization becomes valid", async () => {
		const db = new Database(":memory:");
		const peerDb = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-cache-local-key-"));
		const peerKeysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-cache-peer-key-"));
		const prevFetch = globalThis.fetch;
		const prevKeysDir = process.env.CODEMEM_KEYS_DIR;
		let fetchCount = 0;
		try {
			initTestSchema(db);
			initTestSchema(peerDb);
			process.env.CODEMEM_KEYS_DIR = keysDir;
			const [localDeviceId] = ensureDeviceIdentity(db, { keysDir });
			const [peerDeviceId] = ensureDeviceIdentity(peerDb, { keysDir: peerKeysDir });
			const peerPublicKey = loadPublicKey(peerKeysDir);
			if (!peerPublicKey) throw new Error("expected peer public key");
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				fetchCount += 1;
				const url = new URL(String(input));
				if (url.pathname === "/v1/presence") {
					return new Response(JSON.stringify({ addresses: ["http://local.test:7337"] }), {
						status: 200,
					});
				}
				if (url.pathname === "/v1/peers") {
					return new Response(
						JSON.stringify({
							items: [
								{
									device_id: peerDeviceId,
									display_name: "Project peer",
									public_key: peerPublicKey,
									fingerprint: fingerprintPublicKey(peerPublicKey),
									addresses: ["http://peer.example:7337"],
									stale: false,
								},
							],
						}),
						{ status: 200 },
					);
				}
				if (url.pathname === "/v1/reciprocal-approvals") {
					return new Response(JSON.stringify({ items: [] }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
			}) as typeof fetch;

			const config = readCoordinatorSyncConfig({
				sync_enabled: true,
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_group: "group-1",
			});
			const store = {
				db,
				dbPath: `:memory:-${randomUUID()}`,
			} as unknown as MemoryStore;

			const first = await coordinatorStatusSnapshot(store, config);
			const firstFetchCount = fetchCount;
			expect(db.prepare("SELECT COUNT(1) AS total FROM sync_peers").get()).toEqual({ total: 0 });

			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO replication_scopes(
				 scope_id, label, kind, authority_type, coordinator_id, group_id,
				 membership_epoch, status, created_at, updated_at
				 ) VALUES ('scope-1', 'Project', 'managed_project', 'coordinator',
				 'https://coord.example.test', 'group-1', 1, 'active', ?, ?)`,
			).run(now, now);
			const addMembership = db.prepare(
				`INSERT INTO scope_memberships(
				 scope_id, device_id, role, status, membership_epoch, updated_at
				 ) VALUES ('scope-1', ?, 'member', 'active', 1, ?)`,
			);
			addMembership.run(localDeviceId, now);
			addMembership.run(peerDeviceId, now);
			await refreshTestScopeRows(db, {
				[localDeviceId]: loadPublicKey(keysDir) ?? "",
				[peerDeviceId]: peerPublicKey,
			});
			markScopeMembershipCacheFresh(db, "https://coord.example.test", "group-1", now);

			const second = await coordinatorStatusSnapshot(store, config);
			const discovered = (second.discovered_devices as Array<Record<string, unknown>>)[0];

			expect(fetchCount).toBe(firstFetchCount);
			expect(second.paired_peer_count).toBe(1);
			expect(
				db
					.prepare("SELECT pinned_fingerprint, public_key FROM sync_peers WHERE peer_device_id = ?")
					.get(peerDeviceId),
			).toEqual({
				pinned_fingerprint: fingerprintPublicKey(peerPublicKey),
				public_key: peerPublicKey,
			});
			expect(first.discovered_devices).toEqual(second.discovered_devices);
			expect(Object.hasOwn(discovered ?? {}, "public_key")).toBe(false);
			expect(Object.hasOwn(discovered ?? {}, "coordinator_id")).toBe(false);
		} finally {
			globalThis.fetch = prevFetch;
			if (prevKeysDir == null) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = prevKeysDir;
			db.close();
			peerDb.close();
			rmSync(keysDir, { recursive: true, force: true });
			rmSync(peerKeysDir, { recursive: true, force: true });
		}
	});
});

describe("fetchCoordinatorStalePeers", () => {
	it("derives the stale set from a supplied peer snapshot without a second lookup", async () => {
		const db = new Database(":memory:");
		const prevFetch = globalThis.fetch;
		try {
			initTestSchema(db);
			// Any coordinator call would go through fetch; this asserts none happens.
			globalThis.fetch = (async () => {
				throw new Error("fetchCoordinatorStalePeers must not re-fetch a supplied snapshot");
			}) as typeof fetch;

			const stalePeers = await fetchCoordinatorStalePeers(db, ":memory:", undefined, {
				peers: [
					{ device_id: "peer-1", fingerprint: "old-fp", stale: true },
					{ device_id: "peer-1", fingerprint: "new-fp", stale: false },
					{ device_id: "peer-2", fingerprint: "fp-2", stale: true },
				],
			});

			// Same semantics as the fetching path: device-wide staleness only when
			// every entry is stale, plus the pinned key for a superseded fingerprint.
			expect(stalePeers.has("peer-1")).toBe(false);
			expect(stalePeers.has("peer-1:old-fp")).toBe(true);
			expect(stalePeers.has("peer-2")).toBe(true);
		} finally {
			globalThis.fetch = prevFetch;
			db.close();
		}
	});

	it("returns a stale pinned peer key when the same device has a fresh replacement fingerprint", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-keys-"));
		const configPath = join(
			mkdtempSync(join(tmpdir(), "codemem-coordinator-runtime-config-")),
			"config.json",
		);
		const prevFetch = globalThis.fetch;
		const prevConfig = process.env.CODEMEM_CONFIG;
		try {
			initTestSchema(db);
			db.prepare(
				"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, addresses_json, created_at) VALUES (?, ?, ?, ?)",
			).run("peer-1", "old-fp", "[]", new Date().toISOString());
			writeFileSync(
				configPath,
				JSON.stringify({
					sync_enabled: true,
					sync_coordinator_url: "https://coord.example.test",
					sync_coordinator_group: "team-a",
				}),
			);
			process.env.CODEMEM_CONFIG = configPath;
			globalThis.fetch = (async () =>
				new Response(
					JSON.stringify({
						items: [
							{ device_id: "peer-1", fingerprint: "old-fp", stale: true },
							{ device_id: "peer-1", fingerprint: "new-fp", stale: false },
						],
					}),
					{ status: 200 },
				)) as typeof fetch;

			const stalePeers = await fetchCoordinatorStalePeers(db, ":memory:", keysDir);

			expect(stalePeers.has("peer-1")).toBe(false);
			expect(stalePeers.has("peer-1:old-fp")).toBe(true);
		} finally {
			globalThis.fetch = prevFetch;
			if (prevConfig == null) delete process.env.CODEMEM_CONFIG;
			else process.env.CODEMEM_CONFIG = prevConfig;
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
			rmSync(configPath, { force: true });
		}
	});
});

describe("refreshStoredCoordinatorPeerAddresses with an address that has a path", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("merges no discovered address that has a path", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, addresses_json, created_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", "fp-1", JSON.stringify(["http://old.example:7337"]), new Date().toISOString());

		const pathOnly = refreshStoredCoordinatorPeerAddresses(db, [
			{ device_id: "peer-1", fingerprint: "fp-1", addresses: ["http://10.0.0.5:7337/codemem"] },
		]);
		const mixed = refreshStoredCoordinatorPeerAddresses(db, [
			{
				device_id: "peer-1",
				fingerprint: "fp-1",
				addresses: ["https://peer.example.test/codemem", "http://10.0.0.6:7337"],
			},
		]);

		expect(pathOnly).toBe(0);
		expect(mixed).toBe(1);
		const row = db
			.prepare("SELECT addresses_json FROM sync_peers WHERE peer_device_id = ?")
			.get("peer-1") as { addresses_json: string };
		expect(JSON.parse(row.addresses_json)).toEqual([
			"http://10.0.0.6:7337",
			"http://old.example:7337",
		]);
	});
});

describe("refreshStoredCoordinatorPeerAddresses", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("merges fresh multi-group coordinator addresses into an existing pinned peer", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, name, pinned_fingerprint, public_key, addresses_json, projects_include_json, projects_exclude_json, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			"peer-1",
			"Peer One",
			"fp-1",
			"peer-public-key",
			JSON.stringify(["http://old.example:7337"]),
			JSON.stringify(["work/*"]),
			JSON.stringify(["personal/*"]),
			"offline",
			new Date().toISOString(),
		);

		const updated = refreshStoredCoordinatorPeerAddresses(db, [
			{
				device_id: "peer-1",
				fingerprint: "fp-1",
				addresses: ["http://10.0.0.5:7337"],
				groups: ["team-a"],
			},
			{
				device_id: "peer-1",
				fingerprint: "fp-1",
				addresses: ["10.0.0.6:7337"],
				groups: ["team-b"],
			},
		]);

		expect(updated).toBe(1);
		const row = db
			.prepare(
				"SELECT name, pinned_fingerprint, public_key, addresses_json, projects_include_json, projects_exclude_json, last_error FROM sync_peers WHERE peer_device_id = ?",
			)
			.get("peer-1") as {
			name: string | null;
			pinned_fingerprint: string | null;
			public_key: string | null;
			addresses_json: string;
			projects_include_json: string | null;
			projects_exclude_json: string | null;
			last_error: string | null;
		};
		expect(row.name).toBe("Peer One");
		expect(row.pinned_fingerprint).toBe("fp-1");
		expect(row.public_key).toBe("peer-public-key");
		expect(JSON.parse(row.projects_include_json ?? "[]")).toEqual(["work/*"]);
		expect(JSON.parse(row.projects_exclude_json ?? "[]")).toEqual(["personal/*"]);
		expect(JSON.parse(row.addresses_json)).toEqual([
			"http://10.0.0.5:7337",
			"http://10.0.0.6:7337",
			"http://old.example:7337",
		]);
		expect(row.last_error).toBe("offline");
	});

	it("does not refresh when the discovered fingerprint differs from the pinned peer", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, name, pinned_fingerprint, addresses_json, created_at) VALUES (?, ?, ?, ?, ?)",
		).run(
			"peer-1",
			"Peer One",
			"fp-pinned",
			JSON.stringify(["http://old.example:7337"]),
			new Date().toISOString(),
		);

		const updated = refreshStoredCoordinatorPeerAddresses(db, [
			{
				device_id: "peer-1",
				fingerprint: "fp-other",
				addresses: ["http://10.0.0.5:7337"],
				groups: ["team-a"],
			},
		]);

		expect(updated).toBe(0);
		const row = db
			.prepare("SELECT addresses_json FROM sync_peers WHERE peer_device_id = ?")
			.get("peer-1") as { addresses_json: string };
		expect(JSON.parse(row.addresses_json)).toEqual(["http://old.example:7337"]);
	});

	it("does not refresh addresses from stale coordinator input", () => {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, name, pinned_fingerprint, addresses_json, created_at) VALUES (?, ?, ?, ?, ?)",
		).run(
			"peer-1",
			"Peer One",
			"fp-1",
			JSON.stringify(["http://old.example:7337"]),
			new Date().toISOString(),
		);

		const updated = refreshStoredCoordinatorPeerAddresses(db, [
			{
				device_id: "peer-1",
				fingerprint: "fp-1",
				addresses: ["http://stale.example:7337"],
				stale: true,
			},
		]);

		expect(updated).toBe(0);
		const row = db
			.prepare("SELECT addresses_json FROM sync_peers WHERE peer_device_id = ?")
			.get("peer-1") as { addresses_json: string };
		expect(JSON.parse(row.addresses_json)).toEqual(["http://old.example:7337"]);
	});

	it("does not create peers for coordinator-only discovered devices", () => {
		const updated = refreshStoredCoordinatorPeerAddresses(db, [
			{
				device_id: "peer-new",
				fingerprint: "fp-new",
				addresses: ["http://10.0.0.5:7337"],
				groups: ["team-a"],
			},
		]);

		expect(updated).toBe(0);
		const count = db.prepare("SELECT COUNT(1) AS total FROM sync_peers").get() as {
			total: number;
		};
		expect(count.total).toBe(0);
	});
});

describe("bounded coordinator peer address refresh", () => {
	it("retains previously configured fallbacks when the coordinator advertises eight new addresses", () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			const manual = ["http://manual-a.example:7337", "http://manual-b.example:7337"];
			const fresh = Array.from(
				{ length: MAX_PEER_ADDRESSES },
				(_, index) => `http://fresh-${index}.example:7337`,
			);
			db.prepare(
				"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, addresses_json, created_at) VALUES (?, ?, ?, ?)",
			).run("peer-1", "fp-1", JSON.stringify(manual), new Date().toISOString());

			refreshStoredCoordinatorPeerAddresses(db, [
				{ device_id: "peer-1", fingerprint: "fp-1", addresses: fresh },
			]);

			const row = db
				.prepare("SELECT addresses_json FROM sync_peers WHERE peer_device_id = ?")
				.get("peer-1") as { addresses_json: string };
			expect(JSON.parse(row.addresses_json)).toEqual([...fresh.slice(0, 6), ...manual]);

			const newer = fresh.map((_, index) => `http://newer-${index}.example:7337`);
			refreshStoredCoordinatorPeerAddresses(db, [
				{ device_id: "peer-1", fingerprint: "fp-1", addresses: newer },
			]);
			const refreshed = db
				.prepare(
					"SELECT addresses_json, manual_addresses_json FROM sync_peers WHERE peer_device_id = ?",
				)
				.get("peer-1") as { addresses_json: string; manual_addresses_json: string };
			expect(JSON.parse(refreshed.addresses_json)).toEqual([...newer.slice(0, 6), ...manual]);
			expect(JSON.parse(refreshed.manual_addresses_json)).toEqual(manual);
		} finally {
			db.close();
		}
	});

	it("prunes legacy address growth while keeping fresh coordinator candidates first", () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			const legacyAddresses = Array.from(
				{ length: MAX_PEER_ADDRESSES * 4 },
				(_, index) => `http://old-${index}.example:7337`,
			);
			db.prepare(
				"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, addresses_json, created_at) VALUES (?, ?, ?, ?)",
			).run("peer-1", "fp-1", JSON.stringify(legacyAddresses), new Date().toISOString());

			const updated = refreshStoredCoordinatorPeerAddresses(db, [
				{
					device_id: "peer-1",
					fingerprint: "fp-1",
					addresses: ["http://fresh.example:7337"],
				},
			]);

			expect(updated).toBe(1);
			const row = db
				.prepare("SELECT addresses_json FROM sync_peers WHERE peer_device_id = ?")
				.get("peer-1") as { addresses_json: string };
			const addresses = JSON.parse(row.addresses_json) as string[];
			expect(addresses).toHaveLength(MAX_PEER_ADDRESSES);
			expect(addresses[0]).toBe("http://fresh.example:7337");
			expect(addresses.slice(1)).toEqual([
				...legacyAddresses.slice(0, 2),
				...legacyAddresses.slice(-2),
				...legacyAddresses.slice(2, 5),
			]);
			const archived = db
				.prepare("SELECT manual_addresses_json FROM sync_peers WHERE peer_device_id = ?")
				.get("peer-1") as { manual_addresses_json: string };
			expect(JSON.parse(archived.manual_addresses_json)).toEqual(legacyAddresses);
		} finally {
			db.close();
		}
	});
});

function markScopeMembershipCacheFresh(
	db: InstanceType<typeof Database>,
	coordinatorId: string,
	groupId: string,
	now: string,
): void {
	db.prepare(`INSERT OR REPLACE INTO scope_membership_cache_state(
		coordinator_id, group_id, last_refresh_at, last_success_at, last_error, updated_at
	) VALUES (?, ?, ?, ?, NULL, ?)`).run(coordinatorId, groupId, now, now, now);
}

describe("managed coordinator trust requires actual enrolled keys", () => {
	it.each(["raw rows", "wrong peer", "wrong local", "missing local", "missing peer", "rotation"])(
		"does not automatically trust a fresh managed device with %s evidence",
		async (failure) => {
			// Arrange: freeze cache freshness and enroll the actual local and candidate keys.
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date("2026-10-07T00:00:00.000Z"));
			const db = new Database(":memory:");
			try {
				initTestSchema(db);
				const now = new Date().toISOString();
				const otherWire = wireBytes();
				otherWire[50] ^= 1;
				const wrongKey = publicKeyFromWire(otherWire);
				db.prepare(
					"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
				).run(
					"local-device",
					CANONICAL_PUBLIC_KEY,
					fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
					now,
				);
				db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
				VALUES ('scope-1', 'Project', 'managed_project', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
					now,
					now,
				);
				for (const deviceId of ["local-device", "peer-device"]) {
					db.prepare(
						"INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at) VALUES ('scope-1', ?, 'member', 'active', 1, ?)",
					).run(deviceId, now);
				}
				if (failure !== "raw rows") await refreshTestScopeRows(db);
				markScopeMembershipCacheFresh(db, "coordinator-1", "group-1", now);
				const candidate = {
					device_id: "peer-device",
					public_key: CANONICAL_PUBLIC_KEY,
					fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
					coordinator_id: "coordinator-1",
					groups: ["group-1"],
				};
				if (failure === "wrong peer") {
					candidate.public_key = wrongKey;
					candidate.fingerprint = fingerprintPublicKey(wrongKey);
				}
				if (failure === "wrong local")
					db.prepare("UPDATE sync_device SET public_key = ?").run(wrongKey);
				if (failure === "missing local") db.prepare("DELETE FROM sync_device").run();
				if (failure === "missing peer") candidate.public_key = "";
				if (failure === "rotation") await refreshTestScopeRows(db, { "peer-device": wrongKey });
				// Act: candidate trust uses the candidate public key, not a pin or device ID.
				const trusted = trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", [
					candidate,
				]);
				// Assert.
				expect(trusted).toBe(0);
				expect(
					db
						.prepare(
							"SELECT trust_provenance FROM sync_peers WHERE trust_provenance = 'coordinator_policy'",
						)
						.all(),
				).toEqual([]);
			} finally {
				db.close();
				vi.useRealTimers();
			}
		},
	);
});

async function createRotationFixture() {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-10-07T00:00:00.000Z"));
	const db = new Database(":memory:");
	const oldKeyDb = new Database(":memory:");
	const newKeyDb = new Database(":memory:");
	const keysDir = mkdtempSync(join(tmpdir(), "codemem-rotation-local-"));
	const oldKeysDir = mkdtempSync(join(tmpdir(), "codemem-rotation-old-"));
	const newKeysDir = mkdtempSync(join(tmpdir(), "codemem-rotation-new-"));
	const previousKeysDir = process.env.CODEMEM_KEYS_DIR;
	for (const database of [db, oldKeyDb, newKeyDb]) initTestSchema(database);
	process.env.CODEMEM_KEYS_DIR = keysDir;
	const [localDeviceId] = ensureDeviceIdentity(db, { keysDir });
	const [peerDeviceId] = ensureDeviceIdentity(oldKeyDb, { keysDir: oldKeysDir });
	ensureDeviceIdentity(newKeyDb, { keysDir: newKeysDir });
	const localKey = loadPublicKey(keysDir);
	const oldKey = loadPublicKey(oldKeysDir);
	const newKey = loadPublicKey(newKeysDir);
	if (!localKey || !oldKey || !newKey) throw new Error("expected runtime key pairs");
	const now = new Date().toISOString();
	db.prepare(`INSERT INTO replication_scopes(
				scope_id, label, kind, authority_type, coordinator_id, group_id,
				membership_epoch, status, created_at, updated_at
			) VALUES ('scope-rotation', 'Project', 'managed_project', 'coordinator',
				'https://coord.example.test', 'group-1', 1, 'active', ?, ?)`).run(now, now);
	for (const deviceId of [localDeviceId, peerDeviceId]) {
		db.prepare(`INSERT INTO scope_memberships(
					scope_id, device_id, role, status, membership_epoch, updated_at
				) VALUES ('scope-rotation', ?, 'member', 'active', 1, ?)`).run(deviceId, now);
	}
	await refreshTestScopeRows(db, { [localDeviceId]: localKey, [peerDeviceId]: oldKey });
	const oldPeer = {
		device_id: peerDeviceId,
		public_key: oldKey,
		fingerprint: fingerprintPublicKey(oldKey),
		coordinator_id: "https://coord.example.test",
		groups: ["group-1"],
		addresses: ["http://old-peer.example:7337"],
	};
	expect(trustCoordinatorPeersWithSharedManagedScopes(db, localDeviceId, [oldPeer])).toBe(1);
	const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.pathname === "/v1/peers") {
			return new Response(
				JSON.stringify({
					items: [
						{
							...oldPeer,
							public_key: newKey,
							fingerprint: fingerprintPublicKey(newKey),
							addresses: ["http://new-peer.example:7337"],
							stale: false,
						},
					],
				}),
				{ status: 200 },
			);
		}
		if (url.pathname === "/v1/presence")
			return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
		if (url.pathname === "/v1/reciprocal-approvals")
			return new Response(JSON.stringify({ items: [] }), { status: 200 });
		throw new Error(`unexpected mocked endpoint: ${url.pathname}`);
	});
	vi.stubGlobal("fetch", fetchMock);
	const config = readCoordinatorSyncConfig({
		sync_enabled: true,
		sync_coordinator_url: oldPeer.coordinator_id,
		sync_coordinator_groups: ["group-1"],
	});
	const store = { db, dbPath: `:memory:-${randomUUID()}` } as unknown as MemoryStore;
	return {
		db,
		localDeviceId,
		peerDeviceId,
		localKey,
		oldKey,
		newKey,
		keysDir,
		config,
		store,
		fetchMock,
		close() {
			vi.unstubAllGlobals();
			if (previousKeysDir === undefined) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = previousKeysDir;
			for (const database of [db, oldKeyDb, newKeyDb]) database.close();
			for (const directory of [keysDir, oldKeysDir, newKeysDir])
				rmSync(directory, { recursive: true, force: true });
			vi.useRealTimers();
		},
	};
}

type RotationFixture = Awaited<ReturnType<typeof createRotationFixture>>;
type RotationEvidence = "proven" | "stale" | "unproven" | "manual" | "direct";
type RotationCaller = "refresh" | "status" | "cached status";

async function prepareRotation(
	fixture: RotationFixture,
	caller: RotationCaller,
	evidence: RotationEvidence,
) {
	const { db, localDeviceId, peerDeviceId, localKey, newKey, store, config } = fixture;
	if (evidence === "manual" || evidence === "direct") {
		db.prepare(`UPDATE sync_peers SET trust_provenance = NULL,
			discovered_via_coordinator_id = ?, discovered_via_group_id = ? WHERE peer_device_id = ?`).run(
			evidence === "manual" ? "https://coord.example.test" : null,
			evidence === "manual" ? "group-1" : null,
			peerDeviceId,
		);
	}
	if (caller === "cached status") await coordinatorStatusSnapshot(store, config);
	if (evidence !== "unproven") {
		await refreshTestScopeRows(db, { [localDeviceId]: localKey, [peerDeviceId]: newKey });
	}
	if (evidence === "stale") {
		db.prepare(
			"UPDATE scope_membership_cache_state SET last_error = 'coordinator_unavailable'",
		).run();
	}
}

function assertRotation(fixture: RotationFixture, evidence: RotationEvidence) {
	const { db, peerDeviceId, localDeviceId, oldKey, newKey } = fixture;
	const pinned = db
		.prepare(`SELECT public_key, pinned_fingerprint, trust_provenance,
				addresses_json FROM sync_peers WHERE peer_device_id = ?`)
		.get(peerDeviceId) as
		| {
				public_key: string;
				pinned_fingerprint: string;
				trust_provenance: string | null;
				addresses_json: string;
		  }
		| undefined;
	if (evidence === "proven") {
		expect(pinned).toMatchObject({
			public_key: newKey,
			pinned_fingerprint: fingerprintPublicKey(newKey),
			trust_provenance: "coordinator_policy",
		});
		expect(JSON.parse(pinned?.addresses_json ?? "[]")).toContain("http://new-peer.example:7337");
		expect(
			getEffectiveCachedScopeAuthorization(db, {
				deviceId: peerDeviceId,
				scopeId: "scope-rotation",
				expectedPublicKey: pinned?.public_key,
			}).authorized,
		).toBe(true);
		expect(getRetirementPeer(db, { localDeviceId, peerDeviceId })).toEqual({
			deviceId: peerDeviceId,
			publicKey: oldKey,
		});
	} else {
		expect(pinned?.public_key).not.toBe(newKey);
		if (evidence === "stale") expect(pinned).toBeUndefined();
		else
			expect(pinned).toMatchObject({
				public_key: oldKey,
				pinned_fingerprint: fingerprintPublicKey(oldKey),
			});
		if (evidence === "manual" || evidence === "direct") expect(pinned?.trust_provenance).toBeNull();
		expect(getRetirementPeer(db, { localDeviceId, peerDeviceId })).toEqual({
			deviceId: peerDeviceId,
			publicKey: oldKey,
		});
	}
}

describe("a device unpaired while both devices share a managed Project", () => {
	it("is paired again by coordinator discovery, as the Unpair confirmation says", async () => {
		const fixture = await createRotationFixture();
		try {
			const { db, localDeviceId, peerDeviceId, oldKey } = fixture;
			const peer = {
				device_id: peerDeviceId,
				public_key: oldKey,
				fingerprint: fingerprintPublicKey(oldKey),
				coordinator_id: "https://coord.example.test",
				groups: ["group-1"],
				addresses: ["http://old-peer.example:7337"],
			};
			const firstPairing = readPairingInstanceId(db, peerDeviceId);
			removePeerFromThisDevice(db, { localDeviceId, peerDeviceId });
			expect(db.prepare("SELECT COUNT(*) FROM sync_peers").pluck().get()).toBe(0);

			const trusted = trustCoordinatorPeersWithSharedManagedScopes(db, localDeviceId, [peer]);

			expect(trusted).toBe(1);
			expect(
				db
					.prepare("SELECT trust_provenance FROM sync_peers WHERE peer_device_id = ?")
					.pluck()
					.get(peerDeviceId),
			).toBe("coordinator_policy");
			// A new pairing, so a pass that started before Unpair cannot save progress into it.
			expect(readPairingInstanceId(db, peerDeviceId)).not.toBe(firstPairing);
		} finally {
			fixture.close();
		}
	});
});

describe("managed peer key rotation in the same refresh", () => {
	const callers: RotationCaller[] = ["refresh", "status", "cached status"];
	const evidenceCases: RotationEvidence[] = ["proven", "stale", "unproven", "manual", "direct"];
	it.each(callers.flatMap((caller) => evidenceCases.map((evidence) => ({ caller, evidence }))))(
		"$caller handles $evidence replacement evidence without a second tick",
		async ({ caller, evidence }) => {
			// Arrange: real runtime key pairs and retained V1 proof initially authorize key A.
			const fixture = await createRotationFixture();
			try {
				await prepareRotation(fixture, caller, evidence);
				const callsBeforeRefresh = fixture.fetchMock.mock.calls.length;
				// Act: exactly one normal runtime refresh after the key-B evidence change.
				const result =
					caller === "refresh"
						? await refreshAuthorizedCoordinatorPeerTrust(fixture.store, fixture.config, {
								keysDir: fixture.keysDir,
							})
						: await coordinatorStatusSnapshot(fixture.store, fixture.config);
				// Assert: content trust changes now; historical retirement authority never changes.
				assertRotation(fixture, evidence);
				if (caller === "refresh")
					expect(result).toMatchObject({ trusted: evidence === "proven" ? 1 : 0 });
				else if (evidence === "proven") expect(result).toMatchObject({ paired_peer_count: 1 });
				if (caller === "cached status")
					expect(fixture.fetchMock).toHaveBeenCalledTimes(callsBeforeRefresh);
				else
					expect(
						fixture.fetchMock.mock.calls.filter(
							([input]) => new URL(String(input)).pathname === "/v1/peers",
						),
					).toHaveLength(1);
			} finally {
				fixture.close();
			}
		},
	);
});

function savePeerRotationSettings(fixture: RotationFixture) {
	const saved = {
		name: "User-saved peer name",
		projects_include_json: '["allowed-project","blocked-project"]',
		projects_exclude_json: '["blocked-project"]',
		manual_addresses_json: '["http://manual-peer.example:7337"]',
		last_success_address: "http://manual-peer.example:7337",
		created_at: "2026-10-05T00:00:00.000Z",
		last_seen_at: "2026-10-06T03:00:00.000Z",
		last_sync_at: "2026-10-06T02:00:00.000Z",
		last_error: "saved_previous_error",
		runtime_version: "0.99.0",
		runtime_version_observed_at: "2026-10-06T01:00:00.000Z",
	};
	fixture.db
		.prepare(`UPDATE sync_peers SET name = @name,
		projects_include_json = @projects_include_json, projects_exclude_json = @projects_exclude_json,
		manual_addresses_json = @manual_addresses_json, last_success_address = @last_success_address,
		created_at = @created_at, last_seen_at = @last_seen_at, last_sync_at = @last_sync_at, last_error = @last_error,
		runtime_version = @runtime_version, runtime_version_observed_at = @runtime_version_observed_at
		WHERE peer_device_id = @peerDeviceId`)
		.run({ ...saved, peerDeviceId: fixture.peerDeviceId });
	return saved;
}

function setRotationDiscoveryAddresses(fixture: RotationFixture, addresses: string[]) {
	const originalFetch = fixture.fetchMock.getMockImplementation();
	if (!originalFetch) throw new Error("expected mocked discovery");
	fixture.fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
		const response = await originalFetch(input);
		if (new URL(String(input)).pathname !== "/v1/peers") return response;
		const payload = await response.json();
		payload.items[0].addresses = addresses;
		return new Response(JSON.stringify(payload), { status: 200 });
	});
}

describe("key rotation with a discovered address that has a path", () => {
	it("merges only the addresses without a path", async () => {
		const fixture = await createRotationFixture();
		try {
			setRotationDiscoveryAddresses(fixture, [
				"http://new-peer.example:7337/codemem",
				"http://new-peer.example:7337",
			]);
			await prepareRotation(fixture, "refresh", "proven");

			await refreshAuthorizedCoordinatorPeerTrust(fixture.store, fixture.config, {
				keysDir: fixture.keysDir,
			});

			assertRotation(fixture, "proven");
			const row = fixture.db
				.prepare("SELECT addresses_json FROM sync_peers WHERE peer_device_id = ?")
				.get(fixture.peerDeviceId) as { addresses_json: string };
			expect(JSON.parse(row.addresses_json)).not.toContain("http://new-peer.example:7337/codemem");
		} finally {
			fixture.close();
		}
	});
});

describe("key rotation retains the address archive's source classification", () => {
	const callers: RotationCaller[] = ["refresh", "status", "cached status"];
	it.each(
		callers.flatMap((caller) =>
			["legacy NULL", "explicit JSON"].map((archive) => ({ caller, archive })),
		),
	)(
		"$caller preserves $archive through rotation and later discovery churn",
		async ({ caller, archive }) => {
			// Arrange: legacy caches classify every old cached address as manual; explicit archives do not.
			const fixture = await createRotationFixture();
			vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", "");
			vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", "");
			try {
				const saved = savePeerRotationSettings(fixture);
				const cached = [
					" http://MANUAL-peer.example:7337/ ",
					"http://historic-discovery.example:7337/",
					"http://manual-peer.example:7337",
				];
				const explicit =
					'[ "http://MANUAL-peer.example:7337/", "http://second-manual.example:7337/" ]';
				const manual =
					archive === "legacy NULL"
						? mergeAddresses(cached, [])
						: (JSON.parse(explicit) as string[]);
				const expectedArchive = archive === "legacy NULL" ? JSON.stringify(manual) : explicit;
				fixture.db
					.prepare(
						"UPDATE sync_peers SET addresses_json = ?, manual_addresses_json = ? WHERE peer_device_id = ?",
					)
					.run(
						JSON.stringify(cached),
						archive === "legacy NULL" ? null : explicit,
						fixture.peerDeviceId,
					);
				await prepareRotation(fixture, caller, "proven");
				const expectedRotationCache = mergeCoordinatorPeerAddresses(
					mergeAddresses(cached, []),
					["http://new-peer.example:7337"],
					manual,
					{ successfulAddress: saved.last_success_address },
				);
				const callsBeforeRotation = fixture.fetchMock.mock.calls.length;
				// Act: the normal caller trusts B and refreshes discovery in the same tick.
				if (caller === "refresh")
					await refreshAuthorizedCoordinatorPeerTrust(fixture.store, fixture.config, {
						keysDir: fixture.keysDir,
					});
				else await coordinatorStatusSnapshot(fixture.store, fixture.config);
				// Assert: the helper determines the archive, never the newly merged dialing cache.
				assertRotation(fixture, "proven");
				if (caller === "cached status")
					expect(fixture.fetchMock).toHaveBeenCalledTimes(callsBeforeRotation);
				const row = fixture.db
					.prepare("SELECT * FROM sync_peers WHERE peer_device_id = ?")
					.get(fixture.peerDeviceId) as { addresses_json: string; manual_addresses_json: string };
				expect(row).toMatchObject({
					...saved,
					manual_addresses_json: expectedArchive,
					public_key: fixture.newKey,
					pinned_fingerprint: fingerprintPublicKey(fixture.newKey),
				});
				expect(JSON.parse(row.addresses_json)).toEqual(expectedRotationCache);
				expect(mergeAddresses(JSON.parse(row.manual_addresses_json), [])).not.toContain(
					"http://new-peer.example:7337",
				);
				expect(syncProjectAllowed(fixture.db, "blocked-project", fixture.peerDeviceId)).toBe(false);
				// Act: six fresh candidates fill the dialing cache with the two protected manual fallbacks.
				const later = Array.from({ length: 6 }, (_, index) => `http://later-${index}.example:7337`);
				setRotationDiscoveryAddresses(fixture, later);
				await refreshAuthorizedCoordinatorPeerTrust(fixture.store, fixture.config, {
					keysDir: fixture.keysDir,
				});
				// Assert: the transient rotation address is pruned, not silently promoted into the manual archive.
				const refreshed = fixture.db
					.prepare(
						"SELECT addresses_json, manual_addresses_json, public_key FROM sync_peers WHERE peer_device_id = ?",
					)
					.get(fixture.peerDeviceId) as {
					addresses_json: string;
					manual_addresses_json: string;
					public_key: string;
				};
				const expectedLater = mergeCoordinatorPeerAddresses(expectedRotationCache, later, manual, {
					successfulAddress: saved.last_success_address,
				});
				expect(JSON.parse(refreshed.addresses_json)).toEqual(expectedLater);
				expect(JSON.parse(refreshed.addresses_json)).not.toContain("http://new-peer.example:7337");
				expect(JSON.parse(refreshed.addresses_json)).toContain("http://manual-peer.example:7337");
				expect(mergeAddresses(JSON.parse(refreshed.manual_addresses_json), [])).toEqual(
					mergeAddresses(manual, []),
				);
				expect(refreshed.public_key).toBe(fixture.newKey);
				expect(syncProjectAllowed(fixture.db, "blocked-project", fixture.peerDeviceId)).toBe(false);
				expect(
					getRetirementPeer(fixture.db, {
						localDeviceId: fixture.localDeviceId,
						peerDeviceId: fixture.peerDeviceId,
					}),
				).toEqual({ deviceId: fixture.peerDeviceId, publicKey: fixture.oldKey });
			} finally {
				vi.unstubAllEnvs();
				fixture.close();
			}
		},
	);
});

function setReplacementDiscoveryName(fixture: RotationFixture) {
	const originalFetch = fixture.fetchMock.getMockImplementation();
	if (!originalFetch) throw new Error("expected mocked discovery");
	fixture.fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
		const response = await originalFetch(input);
		if (new URL(String(input)).pathname !== "/v1/peers") return response;
		const payload = await response.json();
		payload.items[0].display_name = "Coordinator replacement label";
		return new Response(JSON.stringify(payload), { status: 200 });
	});
}

describe("proven managed key rotation preserves peer settings", () => {
	it.each<RotationCaller>(["refresh", "status", "cached status"])(
		"%s keeps user filters and operational metadata on the first key-B refresh",
		async (caller) => {
			// Arrange: key A has explicit user overrides; global filters would allow the blocked project.
			const fixture = await createRotationFixture();
			vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", "");
			vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", "");
			try {
				const saved = savePeerRotationSettings(fixture);
				setReplacementDiscoveryName(fixture);
				await prepareRotation(fixture, caller, "proven");
				const callsBefore = fixture.fetchMock.mock.calls.length;
				// Act: a single normal refresh sees fresh V1 key-B proof and discovery.
				if (caller === "refresh")
					await refreshAuthorizedCoordinatorPeerTrust(fixture.store, fixture.config, {
						keysDir: fixture.keysDir,
					});
				else await coordinatorStatusSnapshot(fixture.store, fixture.config);
				// Assert: effective per-peer filters must not fall back to permissive global settings.
				expect(syncProjectAllowed(fixture.db, "allowed-project", fixture.peerDeviceId)).toBe(true);
				expect(syncProjectAllowed(fixture.db, "blocked-project", fixture.peerDeviceId)).toBe(false);
				expect(syncProjectAllowed(fixture.db, "not-included-project", fixture.peerDeviceId)).toBe(
					false,
				);
				assertRotation(fixture, "proven");
				expect(
					fixture.db
						.prepare("SELECT * FROM sync_peers WHERE peer_device_id = ?")
						.get(fixture.peerDeviceId),
				).toMatchObject(saved);
				const addresses = fixture.db
					.prepare("SELECT addresses_json FROM sync_peers WHERE peer_device_id = ?")
					.pluck()
					.get(fixture.peerDeviceId) as string;
				expect(JSON.parse(addresses)).toContain("http://manual-peer.example:7337");
				// A later attempt to retain current key B cannot replace retirement's original key A.
				fixture.db.transaction(() =>
					retainRetirementPeerTrust(fixture.db, {
						localDeviceId: fixture.localDeviceId,
						peerDeviceId: fixture.peerDeviceId,
					}),
				)();
				expect(
					getRetirementPeer(fixture.db, {
						localDeviceId: fixture.localDeviceId,
						peerDeviceId: fixture.peerDeviceId,
					}),
				).toEqual({ deviceId: fixture.peerDeviceId, publicKey: fixture.oldKey });
				if (caller === "cached status")
					expect(fixture.fetchMock).toHaveBeenCalledTimes(callsBefore);
				else
					expect(
						fixture.fetchMock.mock.calls.filter(
							([input]) => new URL(String(input)).pathname === "/v1/peers",
						),
					).toHaveLength(1);
			} finally {
				vi.unstubAllEnvs();
				fixture.close();
			}
		},
	);

	it("does not replace a policy pin from another coordinator's fresh key-B proof", async () => {
		// Arrange: the original coordinator has no replacement authorization; another has fresh key B.
		const fixture = await createRotationFixture();
		try {
			savePeerRotationSettings(fixture);
			await prepareSharedGroupHandoff(fixture, true);
			await refreshTestScopeRows(fixture.db, {
				[fixture.localDeviceId]: fixture.localKey,
				[fixture.peerDeviceId]: fixture.newKey,
			});
			expect(
				getEffectiveCachedScopeAuthorization(fixture.db, {
					deviceId: fixture.peerDeviceId,
					scopeId: "scope-remaining",
					expectedPublicKey: fixture.newKey,
				}),
			).toMatchObject({ authorized: true, freshness: "fresh" });
			// Act: discovery still comes from the original authority.
			const result = await refreshAuthorizedCoordinatorPeerTrust(fixture.store, fixture.config, {
				keysDir: fixture.keysDir,
			});
			// Assert: fresh proof from another coordinator cannot authorize replacement.
			expect(result.trusted).toBe(0);
			expect(
				fixture.db
					.prepare("SELECT public_key FROM sync_peers WHERE peer_device_id = ?")
					.get(fixture.peerDeviceId),
			).toBeUndefined();
			expect(
				getRetirementPeer(fixture.db, {
					localDeviceId: fixture.localDeviceId,
					peerDeviceId: fixture.peerDeviceId,
				}),
			).toEqual({ deviceId: fixture.peerDeviceId, publicKey: fixture.oldKey });
		} finally {
			fixture.close();
		}
	});
});

async function prepareSharedGroupHandoff(fixture: RotationFixture, crossCoordinator: boolean) {
	const { db, localDeviceId, peerDeviceId, localKey, oldKey } = fixture;
	const now = new Date().toISOString();
	db.prepare(`INSERT INTO replication_scopes(
		scope_id, label, kind, authority_type, coordinator_id, group_id,
		membership_epoch, status, created_at, updated_at
	) VALUES ('scope-remaining', 'Remaining project', 'managed_project', 'coordinator',
		?, 'group-2', 1, 'active', ?, ?)`).run(
		crossCoordinator ? "https://other-coord.example.test" : "https://coord.example.test",
		now,
		now,
	);
	for (const deviceId of [localDeviceId, peerDeviceId]) {
		db.prepare(`INSERT INTO scope_memberships(
			scope_id, device_id, role, status, membership_epoch, updated_at
		) VALUES ('scope-remaining', ?, 'member', 'active', 1, ?)`).run(deviceId, now);
	}
	db.prepare(
		"DELETE FROM scope_memberships WHERE scope_id = 'scope-rotation' AND device_id = ?",
	).run(peerDeviceId);
	await refreshTestScopeRows(db, { [localDeviceId]: localKey, [peerDeviceId]: oldKey });
	for (const [deviceId, key] of [
		[localDeviceId, localKey],
		[peerDeviceId, oldKey],
	]) {
		expect(
			getEffectiveCachedScopeAuthorization(db, {
				deviceId,
				scopeId: "scope-remaining",
				expectedPublicKey: key,
			}),
		).toMatchObject({ authorized: true, freshness: "fresh" });
	}
}

function configureSameKeyGroupDiscovery(fixture: RotationFixture) {
	fixture.fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
		const pathname = new URL(String(input)).pathname;
		if (pathname === "/v1/peers")
			return new Response(
				JSON.stringify({
					items: [
						{
							device_id: fixture.peerDeviceId,
							public_key: fixture.oldKey,
							fingerprint: fingerprintPublicKey(fixture.oldKey),
							addresses: ["http://new-peer.example:7337"],
							stale: false,
						},
					],
				}),
				{ status: 200 },
			);
		if (pathname === "/v1/presence")
			return new Response(JSON.stringify({ addresses: [] }), { status: 200 });
		if (pathname === "/v1/reciprocal-approvals")
			return new Response(JSON.stringify({ items: [] }), { status: 200 });
		throw new Error(`unexpected mocked endpoint: ${pathname}`);
	});
	return readCoordinatorSyncConfig({
		sync_enabled: true,
		sync_coordinator_url: "https://coord.example.test",
		sync_coordinator_groups: ["group-2"],
	});
}

describe("managed peer shared-group handoff preserves user overrides", () => {
	it.each([
		{ caller: "refresh", crossCoordinator: false },
		{ caller: "cached status", crossCoordinator: false },
		{ caller: "refresh", crossCoordinator: true },
	])(
		"$caller handles remaining cross-coordinator scope=$crossCoordinator",
		async ({ caller, crossCoordinator }) => {
			// Arrange: stamped group-1 trust has user filters and saved operational metadata.
			const fixture = await createRotationFixture();
			vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", "");
			vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", "");
			try {
				const { db, peerDeviceId, oldKey } = fixture;
				const saved = {
					name: "Saved peer name",
					projects_include_json: '["allowed-project","blocked-project"]',
					projects_exclude_json: '["blocked-project"]',
					manual_addresses_json: '["http://manual-peer.example:7337"]',
					runtime_version: "0.99.0",
					runtime_version_observed_at: "2026-10-06T01:00:00.000Z",
					last_sync_at: "2026-10-06T02:00:00.000Z",
					last_error: "saved_previous_error",
					last_success_address: "http://manual-peer.example:7337",
				};
				db.prepare(`UPDATE sync_peers SET name = @name, projects_include_json = @projects_include_json,
				projects_exclude_json = @projects_exclude_json, manual_addresses_json = @manual_addresses_json,
				runtime_version = @runtime_version, runtime_version_observed_at = @runtime_version_observed_at,
				last_sync_at = @last_sync_at, last_error = @last_error, last_success_address = @last_success_address
				WHERE peer_device_id = @peerDeviceId`).run({ ...saved, peerDeviceId });
				const config = configureSameKeyGroupDiscovery(fixture);
				if (caller === "cached status") await coordinatorStatusSnapshot(fixture.store, config);
				expect(
					db
						.prepare("SELECT discovered_via_group_id FROM sync_peers WHERE peer_device_id = ?")
						.pluck()
						.get(peerDeviceId),
				).toBe("group-1");
				await prepareSharedGroupHandoff(fixture, crossCoordinator);
				const callsBefore = fixture.fetchMock.mock.calls.length;
				// Act: group 1 ends, but a fresh V1 group-2 proof still binds both actual keys.
				if (caller === "refresh")
					await refreshAuthorizedCoordinatorPeerTrust(fixture.store, config, {
						keysDir: fixture.keysDir,
					});
				else await coordinatorStatusSnapshot(fixture.store, config);
				// Assert: another coordinator cannot preserve trust; the same coordinator must preserve filters.
				const row = db
					.prepare("SELECT * FROM sync_peers WHERE peer_device_id = ?")
					.get(peerDeviceId);
				if (crossCoordinator) {
					expect(row).toBeUndefined();
					expect(
						getRetirementPeer(db, { localDeviceId: fixture.localDeviceId, peerDeviceId }),
					).toEqual({ deviceId: peerDeviceId, publicKey: oldKey });
					return;
				}
				expect(syncProjectAllowed(db, "allowed-project", peerDeviceId)).toBe(true);
				expect(syncProjectAllowed(db, "blocked-project", peerDeviceId)).toBe(false);
				expect(syncProjectAllowed(db, "not-included-project", peerDeviceId)).toBe(false);
				expect(row).toMatchObject({
					...saved,
					public_key: oldKey,
					pinned_fingerprint: fingerprintPublicKey(oldKey),
					trust_provenance: "coordinator_policy",
					discovered_via_coordinator_id: "https://coord.example.test",
					discovered_via_group_id: "group-2",
				});
				if (caller === "cached status")
					expect(fixture.fetchMock).toHaveBeenCalledTimes(callsBefore);
				else
					expect(
						fixture.fetchMock.mock.calls.filter(
							([input]) => new URL(String(input)).pathname === "/v1/peers",
						),
					).toHaveLength(1);
			} finally {
				vi.unstubAllEnvs();
				fixture.close();
			}
		},
	);
});

describe("trustCoordinatorPeersWithSharedManagedScopes", () => {
	it("refreshes reciprocal trust after both devices gain the managed scope", async () => {
		const db = new Database(":memory:");
		const peerDb = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-local-key-"));
		const peerKeysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-peer-key-"));
		const prevFetch = globalThis.fetch;
		try {
			initTestSchema(db);
			initTestSchema(peerDb);
			const [localDeviceId] = ensureDeviceIdentity(db, { keysDir });
			const [peerDeviceId] = ensureDeviceIdentity(peerDb, { keysDir: peerKeysDir });
			const peerPublicKey = loadPublicKey(peerKeysDir);
			if (!peerPublicKey) throw new Error("expected peer public key");
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO replication_scopes(
				 scope_id, label, kind, authority_type, coordinator_id, group_id,
				 membership_epoch, status, created_at, updated_at
				 ) VALUES ('scope-1', 'Project', 'managed_project', 'coordinator',
				 'https://coord.example.test', 'group-1', 1, 'active', ?, ?)`,
			).run(now, now);
			const addMembership = db.prepare(
				`INSERT INTO scope_memberships(
				 scope_id, device_id, role, status, membership_epoch, updated_at
				 ) VALUES ('scope-1', ?, 'member', 'active', 1, ?)`,
			);
			addMembership.run(localDeviceId, now);
			addMembership.run(peerDeviceId, now);
			await refreshTestScopeRows(db, {
				[localDeviceId]: loadPublicKey(keysDir) ?? "",
				[peerDeviceId]: peerPublicKey,
			});
			markScopeMembershipCacheFresh(db, "https://coord.example.test", "group-1", now);
			globalThis.fetch = (async () =>
				new Response(
					JSON.stringify({
						items: [
							{
								device_id: peerDeviceId,
								display_name: "Project peer",
								public_key: peerPublicKey,
								fingerprint: fingerprintPublicKey(peerPublicKey),
								addresses: ["http://peer.example:7337"],
								stale: false,
							},
						],
					}),
					{ status: 200 },
				)) as typeof fetch;

			await expect(
				refreshAuthorizedCoordinatorPeerTrust(
					{ db, dbPath: ":memory:" },
					readCoordinatorSyncConfig({
						sync_coordinator_url: "https://coord.example.test",
						sync_coordinator_groups: ["group-1"],
					}),
					{ keysDir },
				),
			).resolves.toMatchObject({ trusted: 1 });
			expect(
				db
					.prepare(
						`SELECT peer_device_id, discovered_via_coordinator_id, discovered_via_group_id,
						 trust_provenance
						 FROM sync_peers WHERE peer_device_id = ?`,
					)
					.get(peerDeviceId),
			).toEqual({
				peer_device_id: peerDeviceId,
				discovered_via_coordinator_id: "https://coord.example.test",
				discovered_via_group_id: "group-1",
				trust_provenance: "coordinator_policy",
			});
			expect(recordHighestObservedDirectSignatureVersion(db, peerDeviceId, 3)).toBe(true);

			db.prepare(
				`UPDATE scope_membership_cache_state SET last_error = 'coordinator_unavailable'
				 WHERE coordinator_id = 'https://coord.example.test' AND group_id = 'group-1'`,
			).run();
			expect(revokeUnauthorizedCoordinatorPeerTrust(db, localDeviceId)).toBe(0);
			expect(
				db
					.prepare("SELECT pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?")
					.pluck()
					.get(peerDeviceId),
			).toBe(fingerprintPublicKey(peerPublicKey));

			db.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = 'scope-1' AND device_id = ?",
			).run(peerDeviceId);
			markScopeMembershipCacheFresh(db, "https://coord.example.test", "group-1", now);
			expect(revokeUnauthorizedCoordinatorPeerTrust(db, localDeviceId)).toBe(1);
			expect(
				db
					.prepare("SELECT peer_device_id FROM sync_peers WHERE peer_device_id = ?")
					.get(peerDeviceId),
			).toBeUndefined();
			expect(
				db
					.prepare(
						`SELECT highest_observed_direct_signature_version
						 FROM sync_peer_signature_state WHERE peer_device_id = ?`,
					)
					.pluck()
					.get(peerDeviceId),
			).toBe(3);
			db.prepare(
				`INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, public_key, created_at)
				 VALUES (?, ?, ?, ?)`,
			).run(peerDeviceId, fingerprintPublicKey(peerPublicKey), peerPublicKey, now);
			expect(
				db
					.prepare(
						`SELECT highest_observed_direct_signature_version
						 FROM sync_peer_signature_state WHERE peer_device_id = ?`,
					)
					.pluck()
					.get(peerDeviceId),
			).toBe(3);
		} finally {
			globalThis.fetch = prevFetch;
			db.close();
			peerDb.close();
			rmSync(keysDir, { recursive: true, force: true });
			rmSync(peerKeysDir, { recursive: true, force: true });
		}
	});

	it("does not revoke invite-derived or manually approved coordinator trust", () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			db.prepare(
				`INSERT INTO sync_peers(
				 peer_device_id, pinned_fingerprint, public_key, actor_id,
				 discovered_via_coordinator_id, discovered_via_group_id, created_at
				 ) VALUES ('peer-invite', 'fp-invite', 'pk-invite', 'identity-invite',
				 'https://coord.example.test', 'group-1', ?)`,
			).run(new Date().toISOString());
			db.prepare(
				`INSERT INTO sync_peers(
				 peer_device_id, pinned_fingerprint, public_key,
				 discovered_via_coordinator_id, discovered_via_group_id, created_at
				 ) VALUES ('peer-manual', 'fp-manual', 'pk-manual',
				 'https://coord.example.test', 'group-1', ?)`,
			).run(new Date().toISOString());

			expect(revokeUnauthorizedCoordinatorPeerTrust(db, "local-device")).toBe(0);
			expect(
				db
					.prepare(
						`SELECT peer_device_id, pinned_fingerprint, public_key FROM sync_peers
						 ORDER BY peer_device_id`,
					)
					.all(),
			).toEqual([
				{
					peer_device_id: "peer-invite",
					pinned_fingerprint: "fp-invite",
					public_key: "pk-invite",
				},
				{
					peer_device_id: "peer-manual",
					pinned_fingerprint: "fp-manual",
					public_key: "pk-manual",
				},
			]);
		} finally {
			db.close();
		}
	});

	it("trusts a discovered peer only when local policy grants both devices the managed scope", async () => {
		const db = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-peer-key-"));
		try {
			initTestSchema(db);
			const [peerDeviceId] = ensureDeviceIdentity(db, { keysDir });
			const publicKey = loadPublicKey(keysDir);
			if (!publicKey) throw new Error("expected peer public key");
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO replication_scopes(
				 scope_id, label, kind, authority_type, coordinator_id, group_id,
				 membership_epoch, status, created_at, updated_at
				 ) VALUES ('scope-1', 'Project', 'managed_project', 'coordinator',
				 'coordinator-1', 'group-1', 1, 'active', ?, ?)`,
			).run(now, now);
			db.prepare(
				`INSERT INTO scope_memberships(
				 scope_id, device_id, role, status, membership_epoch, updated_at
				 ) VALUES ('scope-1', ?, 'member', 'active', 1, ?)`,
			).run(peerDeviceId, now);
			const peers = [
				{
					device_id: peerDeviceId,
					display_name: "Project peer",
					public_key: publicKey,
					fingerprint: fingerprintPublicKey(publicKey),
					addresses: ["http://peer.example:7337"],
					coordinator_id: "coordinator-1",
					groups: ["group-1"],
				},
			];

			db.prepare(
				`INSERT INTO scope_memberships(
				 scope_id, device_id, role, status, membership_epoch, updated_at
				 ) VALUES ('scope-1', 'local-device', 'member', 'active', 1, ?)`,
			).run(now);
			db.prepare(
				"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
			).run("local-device", CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), now);
			await refreshTestScopeRows(db, { [peerDeviceId]: publicKey });
			db.prepare(
				"UPDATE scope_memberships SET membership_epoch = 0 WHERE scope_id = 'scope-1' AND device_id = ?",
			).run(peerDeviceId);

			expect(trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", peers)).toBe(0);
			db.prepare(
				"UPDATE scope_memberships SET membership_epoch = 1 WHERE scope_id = 'scope-1' AND device_id = ?",
			).run(peerDeviceId);

			expect(trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", peers)).toBe(0);
			await refreshTestScopeRows(db, { [peerDeviceId]: publicKey });
			markScopeMembershipCacheFresh(db, "coordinator-1", "group-1", now);
			db.prepare(
				`UPDATE scope_membership_cache_state SET last_error = 'coordinator_unavailable'
				 WHERE coordinator_id = 'coordinator-1' AND group_id = 'group-1'`,
			).run();
			expect(trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", peers)).toBe(0);
			markScopeMembershipCacheFresh(db, "coordinator-1", "group-1", now);
			db.prepare(
				`INSERT INTO sync_peers(peer_device_id, claimed_local_actor, created_at)
				 VALUES (?, 1, ?)`,
			).run(peerDeviceId, now);
			expect(trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", peers)).toBe(0);
			db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(peerDeviceId);
			expect(trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", peers)).toBe(1);
			expect(
				db
					.prepare(
						"SELECT pinned_fingerprint, public_key, addresses_json FROM sync_peers WHERE peer_device_id = ?",
					)
					.get(peerDeviceId),
			).toEqual({
				pinned_fingerprint: fingerprintPublicKey(publicKey),
				public_key: publicKey,
				addresses_json: JSON.stringify(["http://peer.example:7337"]),
			});
		} finally {
			db.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});

	it("pins only the key discovered through the shared scope authority when a conflicting key appears first", async () => {
		const db = new Database(":memory:");
		const attackerDb = new Database(":memory:");
		const legitimateDb = new Database(":memory:");
		const attackerKeysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-attacker-key-"));
		const legitimateKeysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-legitimate-key-"));
		try {
			initTestSchema(db);
			initTestSchema(attackerDb);
			initTestSchema(legitimateDb);
			ensureDeviceIdentity(attackerDb, { keysDir: attackerKeysDir });
			ensureDeviceIdentity(legitimateDb, { keysDir: legitimateKeysDir });
			const attackerPublicKey = loadPublicKey(attackerKeysDir);
			const legitimatePublicKey = loadPublicKey(legitimateKeysDir);
			if (!attackerPublicKey || !legitimatePublicKey) {
				throw new Error("expected peer public keys");
			}
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO replication_scopes(
				 scope_id, label, kind, authority_type, coordinator_id, group_id,
				 membership_epoch, status, created_at, updated_at
				 ) VALUES ('scope-1', 'Project', 'managed_project', 'coordinator',
				 'https://coord.example.test', 'group-legitimate', 1, 'active', ?, ?)`,
			).run(now, now);
			const addMembership = db.prepare(
				`INSERT INTO scope_memberships(
				 scope_id, device_id, role, status, membership_epoch, updated_at
				 ) VALUES ('scope-1', ?, 'member', 'active', 1, ?)`,
			);
			addMembership.run("local-device", now);
			addMembership.run("shared-device", now);
			db.prepare(
				"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
			).run("local-device", CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), now);
			await refreshTestScopeRows(db, { "shared-device": legitimatePublicKey });
			markScopeMembershipCacheFresh(db, "https://coord.example.test", "group-legitimate", now);

			const trusted = trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", [
				{
					device_id: "shared-device",
					public_key: attackerPublicKey,
					fingerprint: fingerprintPublicKey(attackerPublicKey),
					coordinator_id: "https://coord.example.test",
					groups: ["group-attacker"],
				},
				{
					device_id: "shared-device",
					public_key: legitimatePublicKey,
					fingerprint: fingerprintPublicKey(legitimatePublicKey),
					coordinator_id: "https://coord.example.test",
					groups: ["group-legitimate"],
				},
			]);

			expect(trusted).toBe(1);
			expect(
				db
					.prepare("SELECT pinned_fingerprint, public_key FROM sync_peers WHERE peer_device_id = ?")
					.get("shared-device"),
			).toEqual({
				pinned_fingerprint: fingerprintPublicKey(legitimatePublicKey),
				public_key: legitimatePublicKey,
			});
		} finally {
			db.close();
			attackerDb.close();
			legitimateDb.close();
			rmSync(attackerKeysDir, { recursive: true, force: true });
			rmSync(legitimateKeysDir, { recursive: true, force: true });
		}
	});
});

describe("coordinator trust requires matching discovery authority", () => {
	it("rejects discovered peers with missing or mismatched coordinator authority metadata", async () => {
		const db = new Database(":memory:");
		const keysDb = new Database(":memory:");
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-coordinator-mismatch-key-"));
		try {
			initTestSchema(db);
			initTestSchema(keysDb);
			ensureDeviceIdentity(keysDb, { keysDir });
			const publicKey = loadPublicKey(keysDir);
			if (!publicKey) throw new Error("expected peer public key");
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO replication_scopes(
				 scope_id, label, kind, authority_type, coordinator_id, group_id,
				 membership_epoch, status, created_at, updated_at
				 ) VALUES ('scope-1', 'Project', 'managed_project', 'coordinator',
				 'https://coord.example.test', 'group-1', 1, 'active', ?, ?)`,
			).run(now, now);
			const addMembership = db.prepare(
				`INSERT INTO scope_memberships(
				 scope_id, device_id, role, status, membership_epoch, updated_at
				 ) VALUES ('scope-1', ?, 'member', 'active', 1, ?)`,
			);
			addMembership.run("local-device", now);
			addMembership.run("peer-device", now);
			db.prepare(
				"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
			).run("local-device", CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), now);
			await refreshTestScopeRows(db, { "peer-device": publicKey });
			markScopeMembershipCacheFresh(db, "https://coord.example.test", "group-1", now);
			const peer = {
				device_id: "peer-device",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
				groups: ["group-1"],
			};

			expect(trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", [peer])).toBe(0);
			expect(
				trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", [
					{ ...peer, coordinator_id: 123 },
				]),
			).toBe(0);
			expect(
				trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", [
					{ ...peer, coordinator_id: "https://other-coord.example.test" },
				]),
			).toBe(0);
			expect(
				trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", [
					{ ...peer, coordinator_id: "https://coord.example.test", groups: "group-1" },
				]),
			).toBe(0);
			expect(
				trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", [
					{ ...peer, coordinator_id: "https://coord.example.test", groups: undefined },
				]),
			).toBe(0);
			expect(
				trustCoordinatorPeersWithSharedManagedScopes(db, "local-device", [
					{
						...peer,
						coordinator_id: "https://coord.example.test",
						groups: ["group-1", null],
					},
				]),
			).toBe(0);
			expect(db.prepare("SELECT COUNT(1) AS total FROM sync_peers").get()).toEqual({
				total: 0,
			});
		} finally {
			db.close();
			keysDb.close();
			rmSync(keysDir, { recursive: true, force: true });
		}
	});
});
