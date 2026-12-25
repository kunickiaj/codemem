import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXPECTED_KEY_ID } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { createCoordinatorRefreshLifecycle } from "./coordinator-refresh-lifecycle.js";
import { recordCoordinatorDeviceRemoved } from "./coordinator-removal-notice.js";
import { coordinatorEnabled, readCoordinatorSyncConfig } from "./coordinator-runtime.js";
import { readCoordinatorSyncConfig as parseSyncConfig } from "./coordinator-sync-config.js";
import { columnExists, connect } from "./db.js";
import { HeldPullWaits } from "./held-pull-waits.js";
import {
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	legacySourceTransportScopes,
	readLegacySourceHistoryState,
} from "./legacy-source-history-store.js";
import {
	getOrCreateOpaqueProjectAssignment,
	readPrivateProjectAssignment,
} from "./opaque-project-assignment.js";
import { installTestPendingSpaceMove } from "./project-space-test-fixtures.js";
import type { RelayPeerClient } from "./relay-peer-client.js";
import { recordRetiredDeviceAliases } from "./retired-device-aliases.js";
import { refreshConfiguredScopeMembershipCache } from "./scope-membership-cache.js";
import { recordTestLocalIdentity } from "./scope-membership-cache-test-fixtures.js";
import {
	createSerializedDaemonTickRunner,
	getSyncDaemonPhase,
	namedAttachmentRoute,
	refreshCoordinatorForDaemon,
	refreshCoordinatorPresenceForDaemon,
	resolveSyncDaemonKeysDir,
	runSyncDaemon,
	runTickOnce,
	setSyncDaemonError,
	setSyncDaemonOk,
	setSyncDaemonPhase,
	syncDaemonTick,
} from "./sync-daemon.js";
import * as syncIdentity from "./sync-identity.js";
import { ensureDeviceIdentity, resolveKeyPaths } from "./sync-identity.js";
import { runSyncPass } from "./sync-orchestration.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";
import * as reachabilityPass from "./sync-reachability-pass.js";

import { initTestSchema } from "./test-utils.js";

const ORIGINAL_KEYS_DIR = process.env.CODEMEM_KEYS_DIR;

const namedFixtureConfig = {
	sync_enabled: true,
	sync_boundary_migration: "on",
	sync_coordinator_url: "https://coordinator.example.test",
	sync_coordinator_groups: ["fixture-group"],
	sync_test_named_source_scope: "fixture-source",
};

it("requires an explicit fixture gate and a single coordinator group", () => {
	try {
		vi.stubEnv("CODEMEM_TEST_NAMED_ATTACHMENT", undefined);
		expect(parseSyncConfig(namedFixtureConfig).spaceMigrationSelection).toBeUndefined();
		vi.stubEnv("CODEMEM_TEST_NAMED_ATTACHMENT", "1");
		expect(parseSyncConfig(namedFixtureConfig).spaceMigrationSelection?.sourceScopeIds).toEqual(
			new Set(["fixture-source"]),
		);
		expect(
			parseSyncConfig({
				...namedFixtureConfig,
				sync_coordinator_groups: ["fixture-group", "other"],
			}).spaceMigrationSelection,
		).toBeUndefined();
	} finally {
		vi.unstubAllEnvs();
	}
});

it("ignores the released sync_space_migration setting", () => {
	const parsed = parseSyncConfig({ ...namedFixtureConfig, sync_space_migration: "on" });
	expect(parsed).not.toHaveProperty("syncSpaceMigrationEnabled");
});

it("narrows a test fixture's route to relay", () => {
	const route = { scopeId: "space", relay: {} } as unknown as Parameters<
		typeof namedAttachmentRoute
	>[0];
	const sourceScopeIds = new Set(["space"]);
	const base = {
		groupId: "group",
		coordinatorUrl: "https://coordinator.example.test",
		sourceScopeIds,
	};
	expect(namedAttachmentRoute(route, base)).toMatchObject({ legacySourceScopeIds: sourceScopeIds });
});

it("keeps a prepared move paused and no longer installs its Project name in a tick", async () => {
	await resetReachabilityMocks();
	const dir = mkdtempSync(join(tmpdir(), "named-assignment-daemon-"));
	const dbPath = join(dir, "local.sqlite");
	const db = new Database(dbPath);
	const configMock = vi.mocked(readCoordinatorSyncConfig);
	const previousConfig = configMock.getMockImplementation();
	try {
		vi.stubEnv("CODEMEM_TEST_NAMED_ATTACHMENT", "1");
		const config = parseSyncConfig(namedFixtureConfig);
		const selection = config.spaceMigrationSelection;
		if (!selection) throw new Error("fixture selection missing");
		configMock.mockReturnValue(config);
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		initTestSchema(db);
		const fixtureDevice = "fixture-device";
		recordTestLocalIdentity(db, fixtureDevice);
		db.prepare("INSERT INTO sync_peers (peer_device_id, created_at) VALUES (?, ?)").run(
			"fixture-peer",
			new Date(0).toISOString(),
		);
		const request = {
			groupId: selection.groupId,
			sourceScopeId: "fixture-source",
			nonce: "fixture-nonce",
		};
		db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
		installAuthoritativeLegacySourceHistory(
			db,
			{
				...request,
				version: 2,
				sourceGeneration: 0,
				complete: true,
				request_nonce: request.nonce,
				entries: [],
			},
			request,
		);
		const { key } = getOrCreateOpaqueProjectAssignment(db, { ...request, projectName: "Fixture" });
		let stateBeforeInstall: ReturnType<typeof readLegacySourceHistoryState> | undefined;
		vi.mocked(refreshConfiguredScopeMembershipCache).mockImplementationOnce(async (tickDb) => {
			stateBeforeInstall = readLegacySourceHistoryState(tickDb, key.sourceScopeId);
			installAuthoritativeLegacySourceHistory(
				tickDb,
				{
					...request,
					version: 2,
					complete: true,
					request_nonce: request.nonce,
					sourceGeneration: 1,
					entries: [
						{
							key,
							sourceGeneration: 1,
							state: "prepared",
							initiatorDeviceId: fixtureDevice,
							initiatorKeyId: EXPECTED_KEY_ID,
							participantDeviceIds: [fixtureDevice],
							createsDestination: true,
						},
					],
				},
				request,
			);
			return { status: "refreshed", coordinatorId: selection.coordinatorUrl, groups: [] };
		});
		await runTickOnce(
			dbPath,
			join(dir, "keys"),
			undefined,
			undefined,
			{
				scopeId: key.sourceScopeId,
				logicalOrigin: "https://relay.example.test",
				legacySourceScopeIds: selection.sourceScopeIds,
			},
			undefined,
			selection,
		);
		expect(
			vi.mocked(refreshConfiguredScopeMembershipCache).mock.calls.at(-1)?.[2]?.legacySourcesByGroup,
		).toEqual(new Map([[selection.groupId, selection.sourceScopeIds]]));
		expect(stateBeforeInstall?.kind).toBe("history_required");
		expect(readLegacySourceHistoryState(db, key.sourceScopeId).kind).toBe("prepared");
		expect(db.prepare("SELECT last_error FROM sync_daemon_state").pluck().get()).toBeNull();
		// The device step that acknowledged the move and fetched the name is gone (ADR 0009).
		expect(readPrivateProjectAssignment(db, key)).toBeNull();
		expect(db.prepare("SELECT count(*) FROM replication_ops").pluck().get()).toBe(0);
		expect(runSyncPass).toHaveBeenCalledWith(
			expect.any(Database),
			"fixture-peer",
			expect.objectContaining({ reachability: undefined }),
		);
	} finally {
		vi.unstubAllEnvs();
		vi.mocked(coordinatorEnabled).mockReturnValue(false);
		configMock.mockReset();
		if (previousConfig) configMock.mockImplementation(previousConfig);
		vi.restoreAllMocks();
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("releases a pending 0.51 move's pause in the first tick after the upgrade", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pending-move-daemon-"));
	const dbPath = join(dir, "local.sqlite");
	const db = new Database(dbPath);
	const configMock = vi.mocked(readCoordinatorSyncConfig);
	const previousConfig = configMock.getMockImplementation();
	try {
		configMock.mockReturnValue(
			parseSyncConfig({ ...namedFixtureConfig, sync_test_named_source_scope: undefined }),
		);
		initTestSchema(db);
		recordTestLocalIdentity(db, "local-device");
		installTestPendingSpaceMove(db, {
			groupId: "fixture-group",
			sourceScopeId: "paused-space",
			projectName: "garden",
			deviceId: "local-device",
			coordinatorId: "https://coordinator.example.test",
		});
		// The pin waits for a fresh coordinator history, which this device no longer reads.
		expect(readLegacySourceHistoryState(db, "paused-space").kind).toBe("history_required");
		expect([...(legacySourceTransportScopes(db) ?? [])]).toEqual(["paused-space"]);

		await refreshCoordinatorForDaemon(db, dbPath, join(dir, "keys"));

		expect(legacySourceTransportScopes(db)?.size ?? 0).toBe(0);
		expect(readLegacySourceHistoryState(db, "paused-space").kind).toBe("installed");
		// The device drops the move it can't confirm and records no outcome of its own for it.
		expect(db.prepare("SELECT state FROM legacy_source_cutoff_attempts").pluck().all()).toEqual([]);
	} finally {
		configMock.mockReset();
		if (previousConfig) configMock.mockImplementation(previousConfig);
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

async function resetReachabilityMocks(): Promise<void> {
	vi.clearAllMocks();
	const { coordinatorEnabled } = await import("./coordinator-runtime.js");
	const { shouldSkipOfflinePeer } = await import("./sync-pass.js");
	vi.mocked(coordinatorEnabled).mockReturnValue(false);
	vi.mocked(shouldSkipOfflinePeer).mockReturnValue(false);
	vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue(["local", "public-key"]);
}

it("shares the daemon's coordinator maintenance and fallback refresh with Viewer cleanup", async () => {
	await resetReachabilityMocks();
	const lifecycle = createCoordinatorRefreshLifecycle();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const events: string[] = [];
	const tick = runTickOnce(
		":memory:",
		undefined,
		undefined,
		async () => {
			events.push("maintenance");
			entered.resolve();
			await release.promise;
			events.push("maintenance finished");
		},
		undefined,
		async (work) => {
			return lifecycle.runRefresh(async () => {
				events.push("daemon slot");
				return work();
			});
		},
	);
	try {
		await entered.promise;
		const removal = lifecycle.forRemoval(async () => {
			events.push("fresh refresh");
		});
		const finished = (async () => {
			await removal.waitForRefresh();
			events.push("local cleanup");
			await removal.refresh();
		})();
		expect(events).toEqual(["daemon slot", "maintenance"]);
		release.resolve();
		await finished;
		await tick;
		expect(events).toEqual([
			"daemon slot",
			"maintenance",
			"maintenance finished",
			"local cleanup",
			"fresh refresh",
			"daemon slot",
		]);
	} finally {
		release.resolve();
		await tick;
		vi.restoreAllMocks();
	}
});

describe("daemon reachability wiring", () => {
	beforeEach(resetReachabilityMocks);
	afterEach(() => vi.restoreAllMocks());

	it("maintains opt-in reachability before passing the same configuration to peer sync", async () => {
		// Arrange: the existing tick callback seeds a peer in an in-memory database.
		const reachability = {
			scopeId: "space",
			logicalOrigin: "https://peer.invalid",
			signal: new AbortController().signal,
		};
		const maintain = vi.spyOn(reachabilityPass, "maintainSyncReachability").mockResolvedValue();
		// Act.
		await runTickOnce(
			":memory:",
			undefined,
			undefined,
			({ db }) => {
				db.prepare(
					"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, created_at) VALUES ('peer', 'pin', '2026-01-01')",
				).run();
			},
			reachability,
		);
		// Assert.
		expect(maintain).toHaveBeenCalledExactlyOnceWith(reachability);
		expect(runSyncPass).toHaveBeenCalledExactlyOnceWith(
			expect.any(Database),
			"peer",
			expect.objectContaining({ reachability }),
		);
		expect(maintain.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(runSyncPass).mock.invocationCallOrder[0] ?? 0,
		);
	});

	it("does not invoke relay maintenance for a default daemon tick", async () => {
		// Arrange.
		const maintain = vi.spyOn(reachabilityPass, "maintainSyncReachability").mockResolvedValue();
		// Act.
		await runTickOnce(":memory:", undefined, undefined, ({ db }) => {
			db.prepare(
				"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, created_at) VALUES ('peer', 'pin', '2026-01-01')",
			).run();
		});
		// Assert.
		expect(maintain).not.toHaveBeenCalled();
		expect(runSyncPass).toHaveBeenCalledExactlyOnceWith(
			expect.any(Database),
			"peer",
			expect.objectContaining({ reachability: undefined }),
		);
	});

	it("combines daemon and caller cancellation for the scheduled startup tick", async () => {
		// Arrange: stop through the existing first-tick completion callback.
		const daemonAbort = new AbortController();
		const callerAbort = new AbortController();
		let cancelledBeforeDaemonStopped = false;
		const maintain = vi
			.spyOn(reachabilityPass, "maintainSyncReachability")
			.mockImplementation(async (options) => {
				callerAbort.abort();
				cancelledBeforeDaemonStopped =
					options.signal?.aborted === true && !daemonAbort.signal.aborted;
			});
		// Act.
		await runSyncDaemon({
			dbPath: ":memory:",
			signal: daemonAbort.signal,
			reachability: {
				scopeId: "space",
				logicalOrigin: "https://peer.invalid",
				signal: callerAbort.signal,
			},
			onAfterCoordinatorRefresh: ({ db }) => {
				db.prepare(
					"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, created_at) VALUES ('peer', 'pin', '2026-01-01')",
				).run();
			},
			onPhaseChange: (phase) => {
				if (phase === "running") daemonAbort.abort();
			},
		});
		// Assert: a distinct combined signal carries caller cancellation into maintenance.
		expect(maintain).toHaveBeenCalledTimes(1);
		const signal = maintain.mock.calls[0]?.[0].signal;
		expect(signal).not.toBe(daemonAbort.signal);
		expect(signal).not.toBe(callerAbort.signal);
		expect(signal?.aborted).toBe(true);
		expect(cancelledBeforeDaemonStopped).toBe(true);
	});

	it("does not maintain an opted-in relay when no peers are configured", async () => {
		// Arrange: a fresh in-memory store has no sync peers.
		const maintain = vi.spyOn(reachabilityPass, "maintainSyncReachability").mockResolvedValue();
		// Act.
		await runTickOnce(":memory:", undefined, undefined, undefined, {
			scopeId: "space",
			logicalOrigin: "https://peer.invalid",
		});
		// Assert.
		expect(maintain).not.toHaveBeenCalled();
		expect(runSyncPass).not.toHaveBeenCalled();
	});
});

describe("per-peer daemon reachability", () => {
	beforeEach(resetReachabilityMocks);
	afterEach(() => vi.restoreAllMocks());

	it("routes each peer through its group's client and maintains every client", async () => {
		// Arrange: two groups with one client each, and a resolver that maps peers to groups.
		const daemonAbort = new AbortController();
		const callerAbort = new AbortController();
		const cancelledBeforeDaemonStopped: boolean[] = [];
		const maintain = vi
			.spyOn(reachabilityPass, "maintainSyncReachability")
			.mockImplementation(async (target) => {
				callerAbort.abort();
				cancelledBeforeDaemonStopped.push(
					target.signal?.aborted === true && !daemonAbort.signal.aborted,
				);
			});
		const clientA = { group: "a" } as unknown as RelayPeerClient;
		const clientB = { group: "b" } as unknown as RelayPeerClient;
		const routes = new Map([
			["peer-a", { scopeId: "space-a", logicalOrigin: "https://peer.invalid", relay: clientA }],
			["peer-b", { scopeId: "space-b", logicalOrigin: "https://peer.invalid", relay: clientB }],
		]);
		const resolver = {
			forPeer: (_db: unknown, peer: string) => routes.get(peer),
			clients: () => [clientA, clientB, clientA],
			signal: callerAbort.signal,
		};
		// Act: the scheduled startup tick runs through the daemon's combined signal.
		await runSyncDaemon({
			dbPath: ":memory:",
			signal: daemonAbort.signal,
			reachability: resolver,
			onAfterCoordinatorRefresh: ({ db }) => {
				for (const peer of ["peer-a", "peer-b", "peer-direct"])
					db.prepare(
						"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, created_at) VALUES (?, 'pin', '2026-01-01')",
					).run(peer);
			},
			onPhaseChange: (phase) => {
				if (phase === "running") daemonAbort.abort();
			},
		});
		// Assert: duplicate clients are maintained once, before any peer pass.
		expect(maintain.mock.calls.map(([target]) => target.relay)).toEqual([clientA, clientB]);
		const passes = vi.mocked(runSyncPass).mock.calls;
		expect(
			Object.fromEntries(passes.map(([, peer, options]) => [peer, options?.reachability])),
		).toEqual({
			"peer-a": expect.objectContaining({ scopeId: "space-a", relay: clientA }),
			"peer-b": expect.objectContaining({ scopeId: "space-b", relay: clientB }),
			"peer-direct": undefined,
		});
		// Caller cancellation reaches maintenance and every relay pass through a combined signal.
		expect(cancelledBeforeDaemonStopped).toEqual([true, true]);
		const passSignals = passes.flatMap(([, , options]) => options?.reachability?.signal ?? []);
		expect(passSignals).toHaveLength(2);
		for (const signal of passSignals) expect(signal).not.toBe(callerAbort.signal);
		expect(maintain.mock.invocationCallOrder.at(-1)).toBeLessThan(
			vi.mocked(runSyncPass).mock.invocationCallOrder[0] ?? 0,
		);
	});
});

function insertPeers(...peers: string[]) {
	return ({ db }: { db: InstanceType<typeof Database> }) => {
		for (const peer of peers)
			db.prepare(
				"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, created_at) VALUES (?, 'pin', '2026-01-01')",
			).run(peer);
	};
}

describe("relay daemon resilience", () => {
	beforeEach(resetReachabilityMocks);
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("renews relay registration on its own timer while a long tick runs", async () => {
		// Arrange: the first peer pass hangs for longer than two tick intervals.
		vi.useFakeTimers();
		let finishPass = () => {};
		vi.mocked(runSyncPass).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishPass = () => resolve({ ok: true, opsIn: 0, opsOut: 0, addressErrors: [] });
				}),
		);
		const maintain = vi.spyOn(reachabilityPass, "maintainSyncReachability").mockResolvedValue();
		const client = { name: "relay" } as unknown as RelayPeerClient;
		const abort = new AbortController();
		const daemon = runSyncDaemon({
			dbPath: ":memory:",
			intervalS: 120,
			signal: abort.signal,
			reachability: { forPeer: () => undefined, clients: () => [client] },
			onAfterCoordinatorRefresh: insertPeers("peer"),
		});
		try {
			// Act: start the tick, then let 240 s pass while it is still running.
			await vi.advanceTimersByTimeAsync(0);
			const tickMaintenance = maintain.mock.calls.length;
			await vi.advanceTimersByTimeAsync(240_000);
			// Assert: scheduled ticks were skipped, but the timer maintained the client four times.
			expect(tickMaintenance).toBe(1);
			expect(runSyncPass).toHaveBeenCalledTimes(1);
			expect(maintain).toHaveBeenCalledTimes(5);
			for (const [target] of maintain.mock.calls) expect(target.relay).toBe(client);
		} finally {
			finishPass();
			abort.abort();
			await daemon;
		}
	});

	it("remembers from one tick to the next which pulls are waiting", async () => {
		vi.useFakeTimers();
		vi.mocked(runSyncPass).mockClear();
		const abort = new AbortController();
		const daemon = runSyncDaemon({
			dbPath: ":memory:",
			signal: abort.signal,
			onAfterCoordinatorRefresh: insertPeers("peer"),
		});
		try {
			await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(120_000);
			const waits = vi.mocked(runSyncPass).mock.calls.map(([, , options]) => options?.heldPulls);
			expect(waits).toHaveLength(2);
			expect(waits[0]).toBeInstanceOf(HeldPullWaits);
			expect(waits[1]).toBe(waits[0]);
		} finally {
			abort.abort();
			await daemon;
		}
	});

	it("keeps syncing other peers directly when the resolver throws", async () => {
		// Arrange: route resolution fails for one peer and client listing fails outright.
		const maintain = vi.spyOn(reachabilityPass, "maintainSyncReachability").mockResolvedValue();
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const client = { name: "relay" } as unknown as RelayPeerClient;
		const route = { scopeId: "space", logicalOrigin: "https://peer.invalid", relay: client };
		const broken: { peers: string[]; clients: Error | null } = {
			peers: ["peer-bad"],
			clients: new RangeError("listing MARKER-secret"),
		};
		const tick = () =>
			runTickOnce(":memory:", undefined, undefined, insertPeers("peer-bad", "peer-good"), {
				forPeer: (_db, peer) => {
					if (broken.peers.includes(peer)) throw new TypeError("resolver MARKER-secret");
					return route;
				},
				clients: () => {
					if (broken.clients) throw broken.clients;
					return [];
				},
			});
		// Act.
		await tick();
		// Assert.
		const passes = vi.mocked(runSyncPass).mock.calls;
		expect(
			Object.fromEntries(passes.map(([, peer, options]) => [peer, options?.reachability])),
		).toEqual({
			"peer-bad": undefined,
			"peer-good": expect.objectContaining({ scopeId: "space", relay: client }),
		});
		expect(maintain).not.toHaveBeenCalled();
		const listing = ["[codemem] relay client listing failed (RangeError)"];
		const resolution = ["[codemem] relay route resolution failed (TypeError)"];
		expect(errors.mock.calls).toEqual([listing, resolution]);

		// The same failures aren't logged again until they changed or ended.
		await tick();
		expect(errors).toHaveBeenCalledTimes(2);
		broken.clients = new SyntaxError("listing MARKER-secret");
		await tick();
		expect(errors.mock.calls.slice(2)).toEqual([
			["[codemem] relay client listing failed (SyntaxError)"],
		]);
		Object.assign(broken, { peers: [], clients: null });
		await tick();
		Object.assign(broken, { peers: ["peer-bad"] });
		await tick();
		expect(errors.mock.calls.slice(3)).toEqual([resolution]);
		Object.assign(broken, { peers: [] });
		await tick();
	});
});

describe("relay failures in the log", () => {
	beforeEach(resetReachabilityMocks);
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("logs a lasting relay maintenance failure once, without its message", async () => {
		vi.useFakeTimers();
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(reachabilityPass, "maintainSyncReachability").mockRejectedValue(
			Object.assign(new Error("relay said MARKER-secret"), { status: 502 }),
		);
		const abort = new AbortController();
		const daemon = runSyncDaemon({
			dbPath: ":memory:",
			intervalS: 3_600,
			signal: abort.signal,
			reachability: {
				forPeer: () => undefined,
				clients: () => [{ name: "relay" } as unknown as RelayPeerClient],
			},
		});
		try {
			await vi.advanceTimersByTimeAsync(180_000);
			expect(errors.mock.calls).toEqual([["[codemem] relay maintenance failed (Error 502)"]]);
		} finally {
			abort.abort();
			await daemon;
		}
	});

	it("logs a failed relay scope refresh without its message", async () => {
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		const config = parseSyncConfig({ sync_coordinator_url: "https://coordinator.example.test" });
		const previousConfig = vi.mocked(readCoordinatorSyncConfig).getMockImplementation();
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue(config);
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const refused = new Error("coordinator said MARKER-secret");
		vi.mocked(refreshConfiguredScopeMembershipCache)
			.mockRejectedValueOnce(refused)
			.mockRejectedValueOnce(refused)
			.mockResolvedValueOnce({ status: "refreshed" } as never)
			.mockRejectedValueOnce(refused);
		const db = new Database(":memory:");
		initTestSchema(db);
		insertPeers("peer")({ db });
		const resolver = { forPeer: () => undefined, clients: () => [] };
		try {
			for (let tick = 0; tick < 4; tick += 1)
				await syncDaemonTick(db, undefined, undefined, undefined, undefined, resolver);
			expect(refreshConfiguredScopeMembershipCache).toHaveBeenCalledTimes(4);
			// Once for the first two ticks, and again after the third one succeeded.
			const line = "[codemem] relay scope refresh failed (Error)";
			expect(errors.mock.calls).toEqual([[line], [line]]);
		} finally {
			vi.mocked(coordinatorEnabled).mockReturnValue(false);
			if (previousConfig) vi.mocked(readCoordinatorSyncConfig).mockImplementation(previousConfig);
			db.close();
		}
	});
});

describe("relay failures of several stores and peers", () => {
	beforeEach(resetReachabilityMocks);
	afterEach(() => vi.restoreAllMocks());

	let dir: string;
	let stores: Array<InstanceType<typeof Database>>;
	const routeFailed = "[codemem] relay route resolution failed (TypeError)";
	const listingFailed = "[codemem] relay client listing failed (TypeError)";
	const broken = () => {
		throw new TypeError("MARKER-secret");
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "codemem-daemon-failures-"));
		stores = ["one", "two"].map((name) => {
			const store = new Database(join(dir, `${name}.sqlite`));
			initTestSchema(store);
			insertPeers("peer")({ db: store });
			return store;
		});
	});
	afterEach(() => {
		for (const store of stores) store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const tick = (store: InstanceType<typeof Database> | undefined, forPeer: () => undefined) => {
		if (!store) throw new Error("store missing");
		const resolver = { forPeer, clients: () => [] };
		return syncDaemonTick(store, undefined, undefined, undefined, undefined, resolver);
	};

	it("logs each store's failure to resolve a route to the same peer", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		await tick(stores[0], broken);
		await tick(stores[1], broken);
		expect(errors.mock.calls).toEqual([[routeFailed], [routeFailed]]);
		// The second store's success does not end the first one's failure.
		await tick(stores[1], () => undefined);
		await tick(stores[0], broken);
		expect(errors).toHaveBeenCalledTimes(2);
	});

	it("keeps a store's failures when another store's path starts with its path", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const [store] = stores;
		if (!store) throw new Error("store missing");
		const longer = new Database(`${store.name}\nbackup.sqlite`);
		stores.push(longer);
		initTestSchema(longer);
		insertPeers("peer")({ db: longer });
		await tick(longer, broken);
		await tick(store, () => undefined);
		await tick(longer, broken);
		expect(errors.mock.calls).toEqual([[routeFailed]]);
	});

	it("logs each store's failure to list its relay clients", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		for (const store of [...stores, ...stores])
			await runTickOnce(store.name, undefined, undefined, undefined, {
				forPeer: () => undefined,
				clients: broken,
			});
		expect(errors.mock.calls).toEqual([[listingFailed], [listingFailed]]);
	});

	it("logs a peer's failure again when it was removed and paired again", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const [store] = stores;
		await tick(store, broken);
		store?.exec("DELETE FROM sync_peers");
		await tick(store, broken);
		if (store) insertPeers("peer")({ db: store });
		await tick(store, broken);
		expect(errors.mock.calls).toEqual([[routeFailed], [routeFailed]]);
	});

	it("logs the callback's and the tick's unstored errors once each until they end", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const [store] = stores;
		if (!store) throw new Error("store missing");
		const refuseWrites = () =>
			store.exec(`CREATE TRIGGER no_errors BEFORE INSERT ON sync_daemon_state
				BEGIN SELECT RAISE(ABORT, 'MARKER-secret'); END`);
		const failingTick = () => {
			vi.mocked(runSyncPass).mockRejectedValueOnce(new RangeError("MARKER-secret"));
			return runTickOnce(store.name, undefined, undefined, broken);
		};
		const prefix = "[codemem] sync daemon failed and could not persist its diagnostic";
		const refused = "SqliteError SQLITE_CONSTRAINT_TRIGGER";
		const both = [
			[`${prefix} (daemon tick callback failed: TypeError; ${refused})`],
			[`${prefix} (RangeError; ${refused})`],
		];
		refuseWrites();
		await failingTick();
		await failingTick();
		expect(errors.mock.calls).toEqual(both);

		store.exec("DROP TRIGGER no_errors");
		await runTickOnce(store.name);
		refuseWrites();
		await failingTick();
		expect(errors.mock.calls).toEqual([...both, ...both]);
	});
});

it("starts each daemon tick without reusing an expired absolute pass deadline", async () => {
	// Arrange: virtual scheduling runs the existing startup and periodic tick.
	vi.useFakeTimers();
	vi.clearAllMocks();
	const { shouldSkipOfflinePeer } = await import("./sync-pass.js");
	const { coordinatorEnabled } = await import("./coordinator-runtime.js");
	vi.mocked(shouldSkipOfflinePeer).mockReturnValue(false);
	vi.mocked(coordinatorEnabled).mockReturnValue(false);
	vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue(["local", "public-key"]);
	const maintain = vi.spyOn(reachabilityPass, "maintainSyncReachability").mockResolvedValue();
	const abort = new AbortController();
	const daemon = runSyncDaemon({
		dbPath: ":memory:",
		signal: abort.signal,
		reachability: {
			scopeId: "space",
			logicalOrigin: "https://peer.invalid",
			deadlineMs: performance.now() - 1,
		},
		onAfterCoordinatorRefresh: ({ db }) => {
			db.prepare(
				"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, created_at) VALUES ('peer', 'pin', '2026-01-01')",
			).run();
		},
	});
	try {
		// Act.
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(120_000);
		abort.abort();
		await daemon;
		// Assert.
		expect(maintain).toHaveBeenCalledTimes(2);
		expect(runSyncPass).toHaveBeenCalledTimes(2);
		for (const [, , options] of vi.mocked(runSyncPass).mock.calls)
			expect(options?.reachability?.deadlineMs).toBeUndefined();
	} finally {
		abort.abort();
		await daemon;
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

afterEach(() => {
	if (ORIGINAL_KEYS_DIR === undefined) {
		delete process.env.CODEMEM_KEYS_DIR;
	} else {
		process.env.CODEMEM_KEYS_DIR = ORIGINAL_KEYS_DIR;
	}
});

vi.mock("./coordinator-runtime.js", () => ({
	coordinatorEnabled: vi.fn().mockReturnValue(false),
	fetchCoordinatorStalePeers: vi.fn().mockResolvedValue(new Set()),
	readCoordinatorSyncConfig: vi.fn().mockReturnValue({}),
	refreshAuthorizedCoordinatorPeerTrust: vi.fn().mockResolvedValue({ peers: [], trusted: 0 }),
	registerCoordinatorPresence: vi.fn().mockResolvedValue(null),
	removeCoordinatorRevokedPeers: vi.fn().mockResolvedValue({ revoked: 0, status: "checked" }),
}));

vi.mock("./scope-membership-cache.js", () => ({
	refreshConfiguredScopeMembershipCache: vi.fn().mockResolvedValue({
		status: "skipped",
		coordinatorId: null,
		groups: [],
	}),
}));

vi.mock("./project-space-sync-refresh.js", () => ({
	refreshProjectSpacesForSync: vi.fn().mockResolvedValue(undefined),
}));

// Mock orchestration and preflight to avoid needing real keys/network
vi.mock("./sync-orchestration.js", () => ({
	runSyncPass: vi.fn().mockResolvedValue({ ok: true, opsIn: 0, opsOut: 0, addressErrors: [] }),
}));

vi.mock("./sync-pass.js", () => ({
	syncPassPreflight: vi.fn(),
	shouldSkipOfflinePeer: vi.fn().mockReturnValue(false),
}));

// Mock discovery to avoid env var issues
vi.mock("./sync-discovery.js", () => ({
	mdnsEnabled: vi.fn().mockReturnValue(false),
	discoverPeersViaMdns: vi.fn().mockReturnValue([]),
	advertiseMdns: vi.fn().mockReturnValue({ close: vi.fn() }),
}));

// ---------------------------------------------------------------------------
// syncDaemonTick
// ---------------------------------------------------------------------------

describe("syncDaemonTick", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		vi.clearAllMocks();
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("returns empty array when no peers exist", async () => {
		const { syncPassPreflight } = await import("./sync-pass.js");
		const results = await syncDaemonTick(db);
		expect(results).toEqual([]);
		expect(syncPassPreflight).not.toHaveBeenCalled();
	});

	it("runs sync for each peer", async () => {
		const { syncPassPreflight } = await import("./sync-pass.js");
		const now = new Date().toISOString();
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "fp1", now);
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-2", "fp2", now);

		const results = await syncDaemonTick(db);
		expect(results).toHaveLength(2);
		expect(results[0].ok).toBe(true);
		expect(results[1].ok).toBe(true);
		expect(syncPassPreflight).toHaveBeenCalledTimes(1);
	});

	it("skips offline peers in backoff", async () => {
		const { shouldSkipOfflinePeer } = await import("./sync-pass.js");
		vi.mocked(shouldSkipOfflinePeer).mockReturnValue(true);

		const now = new Date().toISOString();
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "fp1", now);

		const results = await syncDaemonTick(db);
		expect(results).toHaveLength(1);
		expect(results[0].skipped).toBe(true);
		expect(results[0].reason).toContain("backoff");
	});

	it("skips peers with expired coordinator presence", async () => {
		const { shouldSkipOfflinePeer } = await import("./sync-pass.js");
		vi.mocked(shouldSkipOfflinePeer).mockReturnValue(false);
		const now = new Date().toISOString();
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "fp1", now);
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-2", "fp2", now);

		const stalePeers = new Set(["peer-1"]);
		const results = await syncDaemonTick(db, undefined, stalePeers);
		expect(results).toHaveLength(2);
		expect(results[0].skipped).toBe(true);
		expect(results[0].reason).toContain("coordinator presence expired");
		expect(results[1].ok).toBe(true);
		expect(runSyncPass).toHaveBeenCalledTimes(1);
		expect(runSyncPass).toHaveBeenCalledWith(db, "peer-2", expect.anything());
	});

	it("skips only the matching stale pinned coordinator identity", async () => {
		const { shouldSkipOfflinePeer } = await import("./sync-pass.js");
		vi.mocked(shouldSkipOfflinePeer).mockReturnValue(false);
		const now = new Date().toISOString();
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "old-fp", now);
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-2", "fp2", now);

		const results = await syncDaemonTick(db, undefined, new Set(["peer-1:old-fp"]));

		expect(results).toHaveLength(2);
		expect(results[0].skipped).toBe(true);
		expect(results[0].reason).toContain("coordinator presence expired");
		expect(results[1].ok).toBe(true);
		expect(runSyncPass).toHaveBeenCalledTimes(1);
		expect(runSyncPass).toHaveBeenCalledWith(db, "peer-2", expect.anything());
	});

	it("syncs all peers when stalePeers set is empty", async () => {
		const { shouldSkipOfflinePeer } = await import("./sync-pass.js");
		vi.mocked(shouldSkipOfflinePeer).mockReturnValue(false);
		const now = new Date().toISOString();
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "fp1", now);

		const results = await syncDaemonTick(db, undefined, new Set());
		expect(results).toHaveLength(1);
		expect(results[0].ok).toBe(true);
		expect(runSyncPass).toHaveBeenCalledTimes(1);
	});

	it("threads syncOpsLimit from coordinator config into runSyncPass", async () => {
		const { readCoordinatorSyncConfig } = await import("./coordinator-runtime.js");
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue({
			syncOpsLimit: 750,
		} as unknown as ReturnType<typeof readCoordinatorSyncConfig>);

		const now = new Date().toISOString();
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "fp1", now);

		await syncDaemonTick(db, "/tmp/keys");

		expect(runSyncPass).toHaveBeenCalledWith(
			db,
			"peer-1",
			expect.objectContaining({ limit: 750, keysDir: "/tmp/keys" }),
		);
	});

	it("forwards the workspace scanner to runSyncPass so inbound peer apply uses workspace rules", async () => {
		// Wiring regression: without this, the daemon path falls back to the
		// built-in default scanner and the foreground viewer's workspace
		// `secret_scanner` config block is silently skipped on inbound
		// peer payloads. sync-pass.ts:syncOnce emits a one-shot warning
		// "[codemem] sync apply running without explicit scanner" when no
		// scanner is supplied; serve.ts now passes store.scanner through
		// runSyncDaemon → runTickOnce → syncDaemonTick → runSyncPass.
		const now = new Date().toISOString();
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "fp1", now);

		const fakeScanner = { scan: vi.fn() } as unknown as Parameters<typeof syncDaemonTick>[3];
		await syncDaemonTick(db, "/tmp/keys", new Set(), fakeScanner);

		expect(runSyncPass).toHaveBeenCalledWith(
			db,
			"peer-1",
			expect.objectContaining({ scanner: fakeScanner }),
		);
	});
});

describe("resolveSyncDaemonKeysDir", () => {
	it("falls back to CODEMEM_KEYS_DIR when the caller omits keysDir", () => {
		process.env.CODEMEM_KEYS_DIR = "/container/keys";
		expect(resolveSyncDaemonKeysDir()).toBe("/container/keys");
	});

	it("prefers the explicit daemon keysDir over CODEMEM_KEYS_DIR", () => {
		process.env.CODEMEM_KEYS_DIR = "/container/keys";
		expect(resolveSyncDaemonKeysDir("/explicit/keys")).toBe("/explicit/keys");
	});
});

describe("runSyncDaemon identity recovery", () => {
	it("records identity_error and keeps retrying when restored private keys are missing", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "codemem-sync-daemon-identity-"));
		const dbPath = join(tempDir, "mem.sqlite");
		const keysDir = join(tempDir, "keys");
		const db = connect(dbPath);
		initTestSchema(db);
		ensureDeviceIdentity(db, { keysDir });
		const [privatePath] = resolveKeyPaths(keysDir);
		const privateKey = readFileSync(privatePath);
		rmSync(privatePath);
		db.close();

		const abort = new AbortController();
		const daemon = runSyncDaemon({ dbPath, keysDir, intervalS: 0.01, signal: abort.signal });
		try {
			await vi.waitFor(() => {
				const stateDb = connect(dbPath);
				try {
					expect(getSyncDaemonPhase(stateDb)).toBe("identity_error");
					expect(
						stateDb.prepare("SELECT last_error FROM sync_daemon_state WHERE id = 1").pluck().get(),
					).toContain("device_identity_private_key_missing");
				} finally {
					stateDb.close();
				}
			});

			writeFileSync(privatePath, privateKey, { mode: 0o600 });
			await vi.waitFor(() => {
				const stateDb = connect(dbPath);
				try {
					expect(getSyncDaemonPhase(stateDb)).toBeNull();
				} finally {
					stateDb.close();
				}
			});
		} finally {
			abort.abort();
			await daemon;
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("records identity_error and recovers when device.key cannot be read", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "codemem-sync-daemon-unreadable-identity-"));
		const dbPath = join(tempDir, "mem.sqlite");
		const keysDir = join(tempDir, "keys");
		const db = connect(dbPath);
		initTestSchema(db);
		ensureDeviceIdentity(db, { keysDir });
		const [privatePath] = resolveKeyPaths(keysDir);
		const privateKey = readFileSync(privatePath);
		rmSync(privatePath);
		mkdirSync(privatePath);
		db.close();

		const abort = new AbortController();
		const daemon = runSyncDaemon({ dbPath, keysDir, intervalS: 0.01, signal: abort.signal });
		try {
			await vi.waitFor(() => {
				const stateDb = connect(dbPath);
				try {
					expect(getSyncDaemonPhase(stateDb)).toBe("identity_error");
					expect(
						stateDb.prepare("SELECT last_error FROM sync_daemon_state WHERE id = 1").pluck().get(),
					).toContain("device_identity_private_key_invalid");
				} finally {
					stateDb.close();
				}
			});

			rmSync(privatePath, { recursive: true });
			writeFileSync(privatePath, privateKey, { mode: 0o600 });
			await vi.waitFor(() => {
				const stateDb = connect(dbPath);
				try {
					expect(getSyncDaemonPhase(stateDb)).toBeNull();
				} finally {
					stateDb.close();
				}
			});
		} finally {
			abort.abort();
			await daemon;
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

describe("refreshCoordinatorPresenceForDaemon", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		vi.clearAllMocks();
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("does nothing when coordinator sync is not configured", async () => {
		const { coordinatorEnabled, registerCoordinatorPresence } = await import(
			"./coordinator-runtime.js"
		);
		const { refreshConfiguredScopeMembershipCache } = await import("./scope-membership-cache.js");
		vi.mocked(coordinatorEnabled).mockReturnValue(false);

		expect(await refreshCoordinatorPresenceForDaemon(db, ":memory:")).toBe(false);
		expect(registerCoordinatorPresence).not.toHaveBeenCalled();
		expect(refreshConfiguredScopeMembershipCache).not.toHaveBeenCalled();
	});

	it("returns the peer snapshot so the tick does not look peers up twice", async () => {
		const { coordinatorEnabled, readCoordinatorSyncConfig, refreshAuthorizedCoordinatorPeerTrust } =
			await import("./coordinator-runtime.js");
		const peers = [{ device_id: "peer-1", fingerprint: "fp-1", stale: false }];
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue({
			syncCoordinatorUrl: "http://coord",
			syncCoordinatorGroups: ["team"],
		} as never);
		vi.mocked(refreshAuthorizedCoordinatorPeerTrust).mockResolvedValue({ peers, trusted: 1 });

		expect(await refreshCoordinatorForDaemon(db, ":memory:", "/tmp/keys")).toEqual({
			refreshed: true,
			peers,
		});
		expect(refreshAuthorizedCoordinatorPeerTrust).toHaveBeenCalledTimes(1);
	});

	it("reports no peer snapshot when the coordinator is not configured", async () => {
		const { coordinatorEnabled } = await import("./coordinator-runtime.js");
		vi.mocked(coordinatorEnabled).mockReturnValue(false);

		expect(await refreshCoordinatorForDaemon(db, ":memory:")).toEqual({
			refreshed: false,
			peers: null,
		});
	});

	it("posts coordinator presence and refreshes scope membership cache when enabled", async () => {
		const {
			coordinatorEnabled,
			readCoordinatorSyncConfig,
			refreshAuthorizedCoordinatorPeerTrust,
			registerCoordinatorPresence,
		} = await import("./coordinator-runtime.js");
		const { refreshConfiguredScopeMembershipCache } = await import("./scope-membership-cache.js");
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue({
			syncCoordinatorUrl: "http://coord",
			syncCoordinatorGroups: ["team"],
			syncCoordinatorAdminSecret: "secret",
		} as never);

		expect(await refreshCoordinatorPresenceForDaemon(db, ":memory:", "/tmp/keys")).toBe(true);
		expect(registerCoordinatorPresence).toHaveBeenCalledWith(
			{ db, dbPath: ":memory:" },
			expect.objectContaining({
				syncCoordinatorUrl: "http://coord",
				syncCoordinatorGroups: ["team"],
			}),
			{ keysDir: "/tmp/keys" },
		);
		expect(refreshConfiguredScopeMembershipCache).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				syncCoordinatorUrl: "http://coord",
				syncCoordinatorGroups: ["team"],
				syncCoordinatorAdminSecret: "secret",
			}),
			{ keysDir: "/tmp/keys", dbPath: ":memory:" },
		);
		expect(refreshAuthorizedCoordinatorPeerTrust).toHaveBeenCalledWith(
			{ db, dbPath: ":memory:" },
			expect.objectContaining({
				syncCoordinatorUrl: "http://coord",
				syncCoordinatorGroups: ["team"],
			}),
			{ keysDir: "/tmp/keys" },
		);
	});

	it("does not refresh authorized peer trust when membership refresh fails", async () => {
		const { coordinatorEnabled, refreshAuthorizedCoordinatorPeerTrust } = await import(
			"./coordinator-runtime.js"
		);
		const { refreshConfiguredScopeMembershipCache } = await import("./scope-membership-cache.js");
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		vi.mocked(refreshConfiguredScopeMembershipCache).mockRejectedValueOnce(
			new Error("membership refresh failed"),
		);

		await expect(refreshCoordinatorPresenceForDaemon(db, ":memory:")).rejects.toThrow(
			"membership refresh failed",
		);
		expect(refreshAuthorizedCoordinatorPeerTrust).not.toHaveBeenCalled();
	});

	it("keeps direct peer sync running when coordinator heartbeat fails", async () => {
		const { coordinatorEnabled, readCoordinatorSyncConfig, registerCoordinatorPresence } =
			await import("./coordinator-runtime.js");
		const { syncPassPreflight } = await import("./sync-pass.js");
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue({
			syncCoordinatorUrl: "http://coord",
			syncCoordinatorGroups: ["team"],
		} as never);
		vi.mocked(registerCoordinatorPresence).mockRejectedValue(new Error("coordinator timeout"));

		const dbPath = join(tmpdir(), `codemem-sync-daemon-${Date.now()}.sqlite`);
		const fileDb = new Database(dbPath);
		try {
			initTestSchema(fileDb);
			fileDb
				.prepare(
					"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
				)
				.run("peer-1", "fp1", new Date().toISOString());

			await runTickOnce(dbPath);
			expect(syncPassPreflight).toHaveBeenCalledTimes(1);
		} finally {
			fileDb.close();
			rmSync(dbPath, { force: true });
		}
	});

	it("threads CODEMEM_KEYS_DIR through one-off ticks when keysDir is omitted", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "codemem-sync-daemon-env-keys-"));
		const keysDir = join(tempDir, "keys");
		process.env.CODEMEM_KEYS_DIR = keysDir;
		const dbPath = join(tmpdir(), `codemem-sync-daemon-env-keys-${Date.now()}.sqlite`);
		const fileDb = new Database(dbPath);
		try {
			initTestSchema(fileDb);
			fileDb
				.prepare(
					"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
				)
				.run("peer-1", "fp1", new Date().toISOString());

			await runTickOnce(dbPath);
			expect(runSyncPass).toHaveBeenCalledWith(
				expect.any(Database),
				"peer-1",
				expect.objectContaining({ keysDir, dbPath }),
			);
		} finally {
			fileDb.close();
			rmSync(dbPath, { force: true });
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("applies additive schema compatibility before daemon tick state writes", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "codemem-sync-daemon-legacy-"));
		const dbPath = join(tempDir, "mem.sqlite");
		const keysDir = join(tempDir, "keys");
		const fileDb = new Database(dbPath);
		try {
			fileDb.exec(`
				CREATE TABLE sync_peers (
					peer_device_id TEXT PRIMARY KEY,
					created_at TEXT NOT NULL
				);
				CREATE TABLE sync_daemon_state (
					id INTEGER PRIMARY KEY,
					last_error TEXT,
					last_traceback TEXT,
					last_error_at TEXT,
					last_ok_at TEXT
				);
				CREATE TABLE sync_attempts (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					peer_device_id TEXT NOT NULL,
					started_at TEXT NOT NULL,
					finished_at TEXT,
					ok INTEGER NOT NULL DEFAULT 0,
					ops_in INTEGER NOT NULL DEFAULT 0,
					ops_out INTEGER NOT NULL DEFAULT 0,
					error TEXT
				);
				CREATE TABLE sync_device (
					device_id TEXT PRIMARY KEY,
					public_key TEXT NOT NULL,
					fingerprint TEXT NOT NULL,
					created_at TEXT NOT NULL
				);
			`);
			ensureDeviceIdentity(fileDb, { keysDir });
			expect(columnExists(fileDb, "sync_daemon_state", "phase")).toBe(false);
			expect(columnExists(fileDb, "sync_attempts", "local_sync_capability")).toBe(false);
		} finally {
			fileDb.close();
		}

		await runTickOnce(dbPath, keysDir);

		const verified = new Database(dbPath);
		try {
			expect(columnExists(verified, "sync_daemon_state", "phase")).toBe(true);
			expect(columnExists(verified, "sync_attempts", "local_sync_capability")).toBe(true);
			expect(columnExists(verified, "sync_attempts", "peer_sync_capability")).toBe(true);
			expect(columnExists(verified, "sync_attempts", "negotiated_sync_capability")).toBe(true);
			const row = verified
				.prepare("SELECT last_ok_at, phase FROM sync_daemon_state WHERE id = 1")
				.get() as { last_ok_at: string | null; phase: string | null } | undefined;
			expect(row?.last_ok_at).toBeTruthy();
			expect(row?.phase).toBeNull();
		} finally {
			verified.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("runs tick maintenance after coordinator refresh and before peer sync", async () => {
		const {
			coordinatorEnabled,
			fetchCoordinatorStalePeers,
			refreshAuthorizedCoordinatorPeerTrust,
			registerCoordinatorPresence,
		} = await import("./coordinator-runtime.js");
		const { refreshConfiguredScopeMembershipCache } = await import("./scope-membership-cache.js");
		const order: string[] = [];
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		vi.mocked(registerCoordinatorPresence).mockImplementation(async () => {
			order.push("presence");
			return null;
		});
		vi.mocked(refreshConfiguredScopeMembershipCache).mockImplementation(async () => {
			order.push("membership");
			return { status: "skipped", coordinatorId: null, groups: [] } as never;
		});
		vi.mocked(refreshAuthorizedCoordinatorPeerTrust).mockImplementation(async () => {
			order.push("trust");
			return { peers: [], trusted: 0 };
		});
		vi.mocked(fetchCoordinatorStalePeers).mockImplementation(async () => {
			order.push("stale-peers");
			return new Set();
		});
		vi.mocked(runSyncPass).mockImplementation(async () => {
			order.push("peer-sync");
			return { ok: true, opsIn: 0, opsOut: 0, addressErrors: [] } as never;
		});
		const dbPath = join(tmpdir(), `codemem-sync-daemon-callback-order-${Date.now()}.sqlite`);
		const fileDb = new Database(dbPath);
		try {
			initTestSchema(fileDb);
			fileDb
				.prepare(
					"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
				)
				.run("peer-1", "fp1", new Date().toISOString());
		} finally {
			fileDb.close();
		}

		try {
			await runTickOnce(dbPath, undefined, undefined, () => {
				order.push("maintenance");
			});
			expect(order).toEqual([
				"presence",
				"membership",
				"trust",
				"maintenance",
				"stale-peers",
				"peer-sync",
			]);
		} finally {
			rmSync(dbPath, { force: true });
		}
	});

	it("records maintenance failure and continues normal peer sync", async () => {
		const { coordinatorEnabled } = await import("./coordinator-runtime.js");
		vi.mocked(coordinatorEnabled).mockReturnValue(false);
		vi.mocked(runSyncPass).mockResolvedValue({
			ok: true,
			opsIn: 0,
			opsOut: 0,
			addressErrors: [],
		} as never);
		const dbPath = join(tmpdir(), `codemem-sync-daemon-callback-error-${Date.now()}.sqlite`);
		const fileDb = new Database(dbPath);
		try {
			initTestSchema(fileDb);
			fileDb
				.prepare(
					"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
				)
				.run("peer-1", "fp1", new Date().toISOString());
		} finally {
			fileDb.close();
		}

		try {
			await runTickOnce(dbPath, undefined, undefined, () => {
				throw new Error("share maintenance unavailable");
			});
			expect(runSyncPass).toHaveBeenCalled();
			const verified = new Database(dbPath);
			try {
				const state = verified
					.prepare(
						"SELECT last_error, last_error_at, last_ok_at FROM sync_daemon_state WHERE id = 1",
					)
					.get() as { last_error: string; last_error_at: string; last_ok_at: string | null };
				expect(state.last_error).toContain(
					"daemon tick callback failed: share maintenance unavailable",
				);
				expect(state.last_error_at).toBeTruthy();
				expect(state.last_ok_at).toBeNull();
			} finally {
				verified.close();
			}
		} finally {
			rmSync(dbPath, { force: true });
		}
	});
});

describe("createSerializedDaemonTickRunner", () => {
	it("does not overlap maintenance callbacks across serialized ticks", async () => {
		let finishFirst!: () => void;
		const first = new Promise<void>((resolve) => {
			finishFirst = resolve;
		});
		const tick = vi.fn().mockReturnValueOnce(first).mockResolvedValue(undefined);
		const firstCompleted = vi.fn();
		const run = createSerializedDaemonTickRunner(tick, firstCompleted);

		expect(run()).toBe(true);
		expect(run()).toBe(false);
		expect(tick).toHaveBeenCalledTimes(1);
		finishFirst();
		await first;
		await Promise.resolve();
		expect(firstCompleted).toHaveBeenCalledTimes(1);
		expect(run()).toBe(true);
		expect(tick).toHaveBeenCalledTimes(2);
	});

	it("consumes a rejected tick and permits the next scheduled tick", async () => {
		const failure = new Error("MARKER-secret before tick setup");
		const tick = vi
			.fn()
			.mockRejectedValueOnce(failure)
			.mockRejectedValueOnce(failure)
			.mockResolvedValue(undefined);
		const firstCompleted = vi.fn();
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const run = createSerializedDaemonTickRunner(tick, firstCompleted);

		try {
			expect(run()).toBe(true);
			await vi.waitFor(() => expect(firstCompleted).toHaveBeenCalledOnce());
			await vi.waitFor(() =>
				expect(errorLog.mock.calls).toEqual([
					["[codemem] scheduled sync daemon tick failed (Error)"],
				]),
			);

			for (const count of [2, 3]) {
				await vi.waitFor(() => expect(run()).toBe(true));
				await vi.waitFor(() => expect(tick).toHaveBeenCalledTimes(count));
			}
			expect(errorLog).toHaveBeenCalledOnce();
		} finally {
			errorLog.mockRestore();
		}
	});

	it("contains a locked diagnostic write and recovers on a later tick", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "codemem-sync-daemon-locked-diagnostic-"));
		const dbPath = join(tempDir, "mem.sqlite");
		const keysDir = join(tempDir, "keys");
		const setupDb = new Database(dbPath);
		initTestSchema(setupDb);
		setupDb.close();
		const lockDb = new Database(dbPath);
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const unhandledRejections: unknown[] = [];
		const onUnhandledRejection = (error: unknown) => unhandledRejections.push(error);
		process.on("unhandledRejection", onUnhandledRejection);
		let lockOnCallback = true;
		const firstCompleted = vi.fn();
		const tick = vi.fn(() =>
			runTickOnce(dbPath, keysDir, undefined, ({ db }) => {
				if (!lockOnCallback) return;
				lockOnCallback = false;
				db.pragma("busy_timeout = 1");
				lockDb.exec("BEGIN EXCLUSIVE");
				throw new Error("MARKER-secret while database is locked");
			}),
		);
		const run = createSerializedDaemonTickRunner(tick, firstCompleted);

		try {
			expect(run()).toBe(true);
			await vi.waitFor(() => expect(firstCompleted).toHaveBeenCalledOnce());
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(unhandledRejections).toEqual([]);
			expect(errorLog.mock.calls).toEqual([
				[
					"[codemem] sync daemon failed and could not persist its diagnostic (daemon tick callback failed: Error; SqliteError SQLITE_BUSY)",
				],
			]);

			lockDb.exec("ROLLBACK");
			expect(run()).toBe(true);
			await vi.waitFor(() => expect(tick).toHaveBeenCalledTimes(2));
			await vi.waitFor(() => {
				const verified = new Database(dbPath);
				try {
					const lastOkAt = verified
						.prepare("SELECT last_ok_at FROM sync_daemon_state WHERE id = 1")
						.pluck()
						.get();
					expect(lastOkAt).toBeTruthy();
				} finally {
					verified.close();
				}
			});
		} finally {
			process.off("unhandledRejection", onUnhandledRejection);
			if (lockDb.inTransaction) lockDb.exec("ROLLBACK");
			lockDb.close();
			errorLog.mockRestore();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

// Daemon tick health fixture: a store whose last OK tick was at EARLIER, at the pinned time NOW.
const EARLIER = "2026-01-01T00:00:00.000Z";
const NOW = "2026-01-02T00:00:00.000Z";
let healthDir: string;
let healthDbPath: string;

async function setUpHealthStore() {
	await resetReachabilityMocks();
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(NOW));
	healthDir = mkdtempSync(join(tmpdir(), "codemem-sync-daemon-health-"));
	healthDbPath = join(healthDir, "mem.sqlite");
	const db = new Database(healthDbPath);
	initTestSchema(db);
	db.prepare("INSERT INTO sync_daemon_state (id, last_ok_at) VALUES (1, ?)").run(EARLIER);
	db.close();
}

async function tearDownHealthStore() {
	const { shouldSkipOfflinePeer } = await import("./sync-pass.js");
	vi.mocked(shouldSkipOfflinePeer).mockReturnValue(false);
	vi.mocked(runSyncPass).mockResolvedValue({
		ok: true,
		opsIn: 0,
		opsOut: 0,
		addressErrors: [],
	});
	vi.mocked(coordinatorEnabled).mockReturnValue(false);
	vi.useRealTimers();
	vi.restoreAllMocks();
	rmSync(healthDir, { recursive: true, force: true });
}

function passResults(outcomes: Record<string, boolean>) {
	vi.mocked(runSyncPass).mockImplementation(async (_db, peer) => ({
		ok: outcomes[peer] === true,
		error: outcomes[peer] ? undefined : "connection refused",
		opsIn: 0,
		opsOut: 0,
		addressErrors: [],
	}));
}

async function tickState(...peers: string[]) {
	await runTickOnce(healthDbPath, join(healthDir, "keys"), undefined, insertPeers(...peers));
	const db = new Database(healthDbPath);
	try {
		return db.prepare("SELECT last_ok_at, last_error FROM sync_daemon_state").get() as {
			last_ok_at: string;
			last_error: string | null;
		};
	} finally {
		db.close();
	}
}

function seedPhase() {
	const db = new Database(healthDbPath);
	setSyncDaemonPhase(db, "needs_attention");
	db.close();
}

function phase() {
	const db = new Database(healthDbPath);
	try {
		return getSyncDaemonPhase(db);
	} finally {
		db.close();
	}
}

/** Peers in `busy` report a pass that another caller already holds. */
function passResultsWithBusy(busy: string[], outcomes: Record<string, boolean> = {}) {
	vi.mocked(runSyncPass).mockImplementation(async (_db, peer) => ({
		ok: outcomes[peer] === true,
		...(busy.includes(peer) ? { transport: "wait" as const, busy: true as const } : {}),
		error: outcomes[peer] ? undefined : "connection refused",
		opsIn: 0,
		opsOut: 0,
		addressErrors: [],
	}));
}

async function skipInBackoff(...peers: string[]) {
	const { shouldSkipOfflinePeer } = await import("./sync-pass.js");
	vi.mocked(shouldSkipOfflinePeer).mockImplementation((_db, peer) => peers.includes(peer));
}

async function failRefresh(failure: Error) {
	const { registerCoordinatorPresence } = await import("./coordinator-runtime.js");
	vi.mocked(coordinatorEnabled).mockReturnValue(true);
	vi.mocked(registerCoordinatorPresence).mockRejectedValueOnce(failure);
}

async function succeedRefresh() {
	const { refreshAuthorizedCoordinatorPeerTrust } = await import("./coordinator-runtime.js");
	vi.mocked(coordinatorEnabled).mockReturnValue(true);
	vi.mocked(refreshAuthorizedCoordinatorPeerTrust).mockResolvedValueOnce({
		peers: [],
		trusted: 0,
	});
}

describe("daemon tick health", () => {
	beforeEach(setUpHealthStore);
	afterEach(tearDownHealthStore);

	it("records an error, not OK, when every attempted peer failed", async () => {
		passResults({});
		await skipInBackoff("peer-c");

		const state = await tickState("peer-a", "peer-b", "peer-c");

		expect(state.last_ok_at).toBe(EARLIER);
		expect(state.last_error).toBe("sync failed for every attempted peer (2)");
	});

	it("records OK when at least one attempted peer succeeded", async () => {
		passResults({ "peer-b": true });

		const state = await tickState("peer-a", "peer-b");

		expect(state.last_ok_at).toBe(NOW);
		expect(state.last_error).toBeNull();
	});

	it("records neither when it only held back peers after repeated failures", async () => {
		passResults({});
		await skipInBackoff("peer-a");

		const state = await tickState("peer-a");

		expect(runSyncPass).not.toHaveBeenCalled();
		expect(state).toEqual({ last_ok_at: EARLIER, last_error: null });
	});

	it("records OK for a tick with no peers", async () => {
		const state = await tickState();

		expect(state.last_ok_at).toBe(NOW);
	});
});

describe("daemon tick reset phase and busy peers", () => {
	beforeEach(setUpHealthStore);
	afterEach(tearDownHealthStore);

	it("keeps the reset state, with no generic error, when the failed peer needs attention", async () => {
		vi.mocked(runSyncPass).mockResolvedValue({
			ok: false,
			error: "needs_attention:local_unsynced_shared_memory:1",
			opsIn: 0,
			opsOut: 0,
			addressErrors: [],
		});

		const state = await tickState("peer-a");

		expect(phase()).toBe("needs_attention");
		expect(state).toEqual({ last_ok_at: EARLIER, last_error: null });
	});

	it("clears an obsolete reset phase when every attempted peer failed", async () => {
		seedPhase();
		passResults({});

		const state = await tickState("peer-a");

		expect(phase()).toBeNull();
		expect(state.last_ok_at).toBe(EARLIER);
		expect(state.last_error).toContain("every attempted peer");
	});

	it("clears an obsolete reset phase when every peer is held back", async () => {
		seedPhase();
		await skipInBackoff("peer-a");

		const state = await tickState("peer-a");

		expect(phase()).toBeNull();
		expect(state).toEqual({ last_ok_at: EARLIER, last_error: null });
	});

	it("leaves health unchanged when the only attempted peer is busy", async () => {
		seedPhase();
		passResultsWithBusy(["peer-a"]);

		const state = await tickState("peer-a");

		expect(state).toEqual({ last_ok_at: EARLIER, last_error: null });
		expect(phase()).toBeNull();
	});

	it("records the error when one peer is busy and another failed", async () => {
		passResultsWithBusy(["peer-a"]);

		const state = await tickState("peer-a", "peer-b");

		expect(state.last_ok_at).toBe(EARLIER);
		expect(state.last_error).toBe("sync failed for every attempted peer (1)");
	});

	it("records OK when one peer is busy and another succeeded", async () => {
		passResultsWithBusy(["peer-a"], { "peer-b": true });

		const state = await tickState("peer-a", "peer-b");

		expect(state).toEqual({ last_ok_at: NOW, last_error: null });
	});
});

describe("coordinator refresh logging", () => {
	beforeEach(setUpHealthStore);
	afterEach(tearDownHealthStore);

	it("logs a failed coordinator refresh without its message and still syncs peers", async () => {
		await failRefresh(new Error("coordinator presence failed (502: MARKER-secret)"));
		const warnLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		passResults({ "peer-a": true });

		const state = await tickState("peer-a");

		expect(warnLog.mock.calls).toEqual([["[codemem] coordinator refresh failed (Error)"]]);
		expect(runSyncPass).toHaveBeenCalledOnce();
		expect(state.last_ok_at).toBe(NOW);
	});

	it("logs a refresh failure once, and again after a recovery", async () => {
		const warnLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const failed = "[codemem] coordinator refresh failed (TypeError)";

		await failRefresh(new TypeError("first"));
		await tickState();
		await failRefresh(new TypeError("second"));
		await tickState();
		expect(warnLog.mock.calls).toEqual([[failed]]);

		await succeedRefresh();
		await tickState();
		await succeedRefresh();
		await tickState();
		await failRefresh(new TypeError("third"));
		await tickState();

		expect(warnLog.mock.calls).toEqual([
			[failed],
			["[codemem] coordinator refresh recovered"],
			[failed],
		]);
	});
});

// ---------------------------------------------------------------------------
// Daemon state helpers
// ---------------------------------------------------------------------------

describe("setSyncDaemonOk", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("inserts daemon ok state", () => {
		setSyncDaemonOk(db);
		const row = db.prepare("SELECT * FROM sync_daemon_state WHERE id = 1").get() as Record<
			string,
			unknown
		>;
		expect(row).toBeTruthy();
		expect(row.last_ok_at).toBeTruthy();
	});

	it("updates daemon ok state on subsequent calls", () => {
		setSyncDaemonOk(db);
		const first = (
			db.prepare("SELECT last_ok_at FROM sync_daemon_state WHERE id = 1").get() as Record<
				string,
				unknown
			>
		).last_ok_at;

		// Small delay to ensure different timestamp
		setSyncDaemonOk(db);
		const second = (
			db.prepare("SELECT last_ok_at FROM sync_daemon_state WHERE id = 1").get() as Record<
				string,
				unknown
			>
		).last_ok_at;

		// Both should be valid ISO timestamps
		expect(typeof first).toBe("string");
		expect(typeof second).toBe("string");
	});
});

describe("setSyncDaemonError", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("records error and traceback", () => {
		setSyncDaemonError(db, "something broke", "Error: something broke\n    at foo.ts:1");
		const row = db.prepare("SELECT * FROM sync_daemon_state WHERE id = 1").get() as Record<
			string,
			unknown
		>;
		expect(row.last_error).toBe("something broke");
		expect(row.last_traceback).toContain("foo.ts");
		expect(row.last_error_at).toBeTruthy();
	});

	it("upserts on subsequent errors", () => {
		setSyncDaemonError(db, "first error");
		setSyncDaemonError(db, "second error");
		const row = db.prepare("SELECT * FROM sync_daemon_state WHERE id = 1").get() as Record<
			string,
			unknown
		>;
		expect(row.last_error).toBe("second error");

		// Should only have 1 row
		const count = db.prepare("SELECT COUNT(*) as n FROM sync_daemon_state").get() as { n: number };
		expect(count.n).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// Sync daemon phase (rebootstrap safety gate)
// ---------------------------------------------------------------------------

describe("getSyncDaemonPhase / setSyncDaemonPhase", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("returns null when no phase is set", () => {
		expect(getSyncDaemonPhase(db)).toBeNull();
	});

	it("returns null when daemon state row exists but phase is null", () => {
		setSyncDaemonOk(db);
		expect(getSyncDaemonPhase(db)).toBeNull();
	});

	it("persists and retrieves needs_attention phase", () => {
		setSyncDaemonPhase(db, "needs_attention");
		expect(getSyncDaemonPhase(db)).toBe("needs_attention");
	});

	it("persists and retrieves identity_error phase", () => {
		setSyncDaemonPhase(db, "identity_error");
		expect(getSyncDaemonPhase(db)).toBe("identity_error");
	});

	it("clears phase when set to null", () => {
		setSyncDaemonPhase(db, "needs_attention");
		setSyncDaemonPhase(db, null);
		expect(getSyncDaemonPhase(db)).toBeNull();
	});

	it("setSyncDaemonOk clears an active phase", () => {
		setSyncDaemonPhase(db, "needs_attention");
		setSyncDaemonOk(db);
		expect(getSyncDaemonPhase(db)).toBeNull();
	});
});

describe("refreshCoordinatorForDaemon revocation check", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		vi.clearAllMocks();
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("removes revoked pairings even when presence fails for a configured group", async () => {
		const {
			coordinatorEnabled,
			readCoordinatorSyncConfig,
			registerCoordinatorPresence,
			removeCoordinatorRevokedPeers,
		} = await import("./coordinator-runtime.js");
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue({
			syncCoordinatorUrl: "http://coord",
			syncCoordinatorGroups: ["disabled-group", "team"],
		} as never);
		vi.mocked(registerCoordinatorPresence).mockRejectedValueOnce(
			new Error("coordinator presence failed (401: device_disabled)"),
		);

		await expect(refreshCoordinatorForDaemon(db, ":memory:", "/tmp/keys")).rejects.toThrow(
			"device_disabled",
		);
		expect(removeCoordinatorRevokedPeers).toHaveBeenCalledTimes(1);
	});
});

function prepareExplicitPairingTest(db: InstanceType<typeof Database>, condition: string) {
	db.prepare(
		"UPDATE sync_peers SET trust_provenance = 'coordinator_policy' WHERE peer_device_id = ?",
	).run("coordinator-peer");
	updatePeerAddresses(db, "coordinator-peer", ["http://127.0.0.1:7337"], {
		pinnedFingerprint: "fp",
		publicKey: "fixture-public-key",
		replaceTrust: true,
	});
	if (condition === "new pin")
		db.prepare("UPDATE sync_peers SET pinned_fingerprint = ? WHERE peer_device_id = ?").run(
			"different-fp",
			"coordinator-peer",
		);
	if (condition === "unchanged pin" || condition === "new pin") return;
	recordRetiredDeviceAliases(db, [
		{
			deviceId: condition === "blocked ID" ? "coordinator-peer" : "retired-alias",
			kind: condition === "blocked key alias" ? "key" : "device_id",
			fingerprint: "fp",
			keyId: condition === "key from blocked ID" ? "fixture-blocked-key-id" : null,
		},
	]);
}

describe("syncDaemonTick while this device is removed from sharing", () => {
	const COORDINATOR = "https://coordinator.example.test";
	let db: InstanceType<typeof Database>;

	beforeEach(async () => {
		vi.clearAllMocks();
		db = new Database(":memory:");
		initTestSchema(db);
		const { coordinatorEnabled, readCoordinatorSyncConfig } = await import(
			"./coordinator-runtime.js"
		);
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue({
			syncCoordinatorUrl: COORDINATOR,
			syncCoordinatorGroups: ["group-a", "group-b"],
		} as unknown as ReturnType<typeof readCoordinatorSyncConfig>);
		const insert = db.prepare(
			`INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, discovered_via_coordinator_id, created_at)
			 VALUES (?, 'fp', ?, '2026-11-18T00:00:00.000Z')`,
		);
		insert.run("coordinator-peer", COORDINATOR);
		insert.run("manual-peer", null);
	});

	afterEach(async () => {
		const { coordinatorEnabled, readCoordinatorSyncConfig } = await import(
			"./coordinator-runtime.js"
		);
		vi.mocked(coordinatorEnabled).mockReturnValue(false);
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue(
			{} as ReturnType<typeof readCoordinatorSyncConfig>,
		);
		db.close();
	});

	it("H14: stops outbound sync to peers found through the coordinator, keeps manual pairings, and deletes nothing", async () => {
		recordCoordinatorDeviceRemoved(db, {
			coordinatorId: COORDINATOR,
			groupIds: ["group-a", "group-b"],
		});

		const results = await syncDaemonTick(db);

		expect(results).toEqual([
			{ ok: false, skipped: true, reason: "this device was removed from sharing" },
			expect.objectContaining({ ok: true }),
		]);
		expect(runSyncPass).toHaveBeenCalledTimes(1);
		expect(runSyncPass).toHaveBeenCalledWith(db, "manual-peer", expect.anything());
		expect(db.prepare("SELECT COUNT(*) FROM sync_peers").pluck().get()).toBe(2);
	});

	it("H14: recognizes the coordinator whether a peer stored its URL as configured or normalized", async () => {
		const { readCoordinatorSyncConfig } = await import("./coordinator-runtime.js");
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue({
			syncCoordinatorUrl: "coordinator.example.test/",
			syncCoordinatorGroups: ["group-a"],
		} as unknown as ReturnType<typeof readCoordinatorSyncConfig>);
		db.exec("DELETE FROM sync_peers");
		const insert = db.prepare(
			`INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, discovered_via_coordinator_id, created_at)
			 VALUES (?, 'fp', ?, '2026-11-18T00:00:00.000Z')`,
		);
		insert.run("stored-as-configured", "coordinator.example.test/");
		insert.run("stored-normalized", "http://coordinator.example.test");
		insert.run("other-coordinator", "https://other.example.test");
		recordCoordinatorDeviceRemoved(db, {
			coordinatorId: "http://coordinator.example.test",
			groupIds: ["group-a"],
		});

		const results = await syncDaemonTick(db);

		expect(results.filter((result) => result.skipped)).toHaveLength(2);
		expect(runSyncPass).toHaveBeenCalledTimes(1);
		expect(runSyncPass).toHaveBeenCalledWith(db, "other-coordinator", expect.anything());
	});

	it("H14: keeps syncing with every peer while one configured group has not answered device_removed", async () => {
		recordCoordinatorDeviceRemoved(db, { coordinatorId: COORDINATOR, groupIds: ["group-a"] });

		await syncDaemonTick(db);

		expect(runSyncPass).toHaveBeenCalledTimes(2);
	});

	it.each([
		"unchanged pin",
		"new pin",
		"blocked ID",
		"blocked key alias",
		"key from blocked ID",
	] as const)(
		"H14: explicit Pair resumes eligible attempts without overriding %s",
		async (condition) => {
			prepareExplicitPairingTest(db, condition);
			recordCoordinatorDeviceRemoved(db, {
				coordinatorId: COORDINATOR,
				groupIds: ["group-a", "group-b"],
			});

			await syncDaemonTick(db);

			const attempts = vi.mocked(runSyncPass).mock.calls.map(([, id]) => id);
			expect(attempts.includes("coordinator-peer")).toBe(condition === "unchanged pin");
			expect(attempts).toContain("manual-peer");
			expect(
				db
					.prepare("SELECT trust_provenance FROM sync_peers WHERE peer_device_id = ?")
					.pluck()
					.get("coordinator-peer"),
			).toBe("coordinator_policy");
		},
	);
});

describe("Project-to-Space records in the coordinator refresh", () => {
	it("refreshes the records of this device's Spaces on every coordinator tick", async () => {
		vi.clearAllMocks();
		const db = new Database(":memory:");
		initTestSchema(db);
		const { coordinatorEnabled, readCoordinatorSyncConfig } = await import(
			"./coordinator-runtime.js"
		);
		const { refreshProjectSpacesForSync } = await import("./project-space-sync-refresh.js");
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue({
			syncCoordinatorUrl: "http://coord",
			syncCoordinatorGroups: ["team"],
		} as never);

		await refreshCoordinatorPresenceForDaemon(db, ":memory:", "/tmp/keys");

		expect(refreshProjectSpacesForSync).toHaveBeenCalledWith(db, {
			keysDir: "/tmp/keys",
			dbPath: ":memory:",
			config: expect.objectContaining({ syncCoordinatorGroups: ["team"] }),
		});
		db.close();
	});
});

describe("the records refresh when presence registration fails", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		vi.clearAllMocks();
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		db.close();
	});

	it("still refreshes the Project records, then reports the presence failure", async () => {
		const { coordinatorEnabled, readCoordinatorSyncConfig, registerCoordinatorPresence } =
			await import("./coordinator-runtime.js");
		const { refreshProjectSpacesForSync } = await import("./project-space-sync-refresh.js");
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue({
			syncCoordinatorUrl: "http://coord",
			syncCoordinatorGroups: ["team"],
		} as never);
		vi.mocked(registerCoordinatorPresence).mockRejectedValueOnce(new Error("presence down"));

		await expect(refreshCoordinatorForDaemon(db, ":memory:", "/tmp/keys")).rejects.toThrow(
			"presence down",
		);
		expect(refreshProjectSpacesForSync).toHaveBeenCalledTimes(1);
	});

	it("reports the presence failure when the records refresh fails too", async () => {
		const { coordinatorEnabled, readCoordinatorSyncConfig, registerCoordinatorPresence } =
			await import("./coordinator-runtime.js");
		const { refreshProjectSpacesForSync } = await import("./project-space-sync-refresh.js");
		vi.mocked(coordinatorEnabled).mockReturnValue(true);
		vi.mocked(readCoordinatorSyncConfig).mockReturnValue({
			syncCoordinatorUrl: "http://coord",
			syncCoordinatorGroups: ["team"],
		} as never);
		vi.mocked(registerCoordinatorPresence).mockRejectedValueOnce(new Error("presence down"));
		vi.mocked(refreshProjectSpacesForSync).mockRejectedValueOnce(new Error("records down"));

		await expect(refreshCoordinatorForDaemon(db, ":memory:", "/tmp/keys")).rejects.toThrow(
			"presence down",
		);
	});
});
