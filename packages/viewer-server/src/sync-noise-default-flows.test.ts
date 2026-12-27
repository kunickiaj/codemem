import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
	applyReplicationOps,
	DEFAULT_SYNC_SCOPE_ID,
	readPeerTransportPolicy,
	recordAccessCleanupOp,
	syncOnce,
} from "@codemem/core";
import { serve } from "@hono/node-server";
import { afterEach, expect, it, vi } from "vitest";
import type { LegacySourceHistoryEntry } from "../../core/src/legacy-source-history.js";
import {
	installAuthoritativeLegacySourceHistory,
	legacySourceTransportScopes,
	pinLegacySourceTransport,
	readLegacySourceHistoryState,
} from "../../core/src/legacy-source-history-store.js";
import { canonicalKeyId } from "../../core/src/retired-device-aliases.js";
import { releaseSpaceMovePauses, runTickOnce } from "../../core/src/sync-daemon.js";
import { getReplicationCursor, pruneReplicationOps } from "../../core/src/sync-replication.js";
import { CLOSED_LOOPBACK_URL } from "./relay-reachability-test-fixtures.js";
import { takeLookupsWithoutKeysDir } from "./signing-key-watch-test-fixtures.js";
import { createSyncApp } from "./sync-app.js";
import { SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";
import { createGuardedSyncServer } from "./sync-listener-guard.js";

/**
 * The main sync flows between two real stores, through the real listener and
 * syncOnce, over direct Noise as this build always runs it. The
 * plaintext protocol tests elsewhere mock Noise off. This file keeps the
 * default path covered end to end.
 */

/** Each request the listener's Noise channel served, as "METHOD /path status". */
const channel = vi.hoisted(() => ({
	requests: [] as string[],
	beforeSnapshotReply: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("../../core/src/writer-statement.js", async (original) => {
	const { watchSigningKeys } = await import("./signing-key-watch-test-fixtures.js");
	return watchSigningKeys(await original());
});
afterEach(() => expect(takeLookupsWithoutKeysDir()).toBe(0));
vi.mock("./sync-channel-dispatch.js", async (original) => {
	const actual = await original<typeof import("./sync-channel-dispatch.js")>();
	return {
		...actual,
		createSyncChannelDispatcher: (
			options: Parameters<typeof actual.createSyncChannelDispatcher>[0],
		) => {
			const dispatch = actual.createSyncChannelDispatcher(options);
			return async (request: Parameters<typeof dispatch>[0]) => {
				const response = await dispatch(request);
				const url = new URL(request.url);
				const scope = url.searchParams.get("scope_id") ? " scoped" : "";
				channel.requests.push(`${request.method} ${url.pathname}${scope} ${response.status}`);
				if (url.pathname === "/v1/snapshot" && scope && response.status === 200)
					await channel.beforeSnapshotReply?.();
				return response;
			};
		},
	};
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	channel.requests.length = 0;
	channel.beforeSnapshotReply = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** Two paired stores, the server behind the listener a current build serves. */
async function defaultsFixture() {
	const f = await passFixture();
	cleanups.push(f.cleanup);
	// An empty config on both sides, so the defaults decide, whatever this machine sets.
	const config = join(dirname(f.remote.peerKeysDir), "config.json");
	writeFileSync(config, "{}");
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", undefined);
	const serverKeysDir = join(dirname(f.remote.peerKeysDir), "local-keys");
	const app = createSyncApp({ storeFactory: f.remote.storeFactory });
	const plaintext: string[] = [];
	const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
		const started = serve(
			{
				hostname: "127.0.0.1",
				port: 0,
				createServer: createGuardedSyncServer({
					directNoise: { storeFactory: f.remote.storeFactory, keysDir: serverKeysDir },
				}),
				fetch: (request) => {
					plaintext.push(new URL(request.url).pathname);
					return app.fetch(request);
				},
			},
			() => resolve(started),
		);
	});
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
	const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
	const sync = () =>
		syncOnce(f.client.db, f.remote.localDeviceId, [address], {
			keysDir: f.remote.peerKeysDir,
			dbPath: f.options.dbPath,
			scanner: f.client.scanner,
		});
	const bodies = (side: "client" | "remote") =>
		(side === "client" ? f.client : f.remote.store).db
			.prepare("SELECT title, body_text FROM memory_items ORDER BY title")
			.all();
	return { ...f, sync, plaintext, bodies, address };
}

type Fixture = Awaited<ReturnType<typeof defaultsFixture>>;

const pauseGroup = "fixture-group";
const pauseAuthority = "https://coordinator.invalid";

/** Installs the coordinator's history for the fixture move into `stores`, both by default. */
function installFixtureHistory(
	f: Fixture,
	state: "prepared" | "cancelled" | "next prepared",
	stores: readonly { db: Fixture["client"]["db"] }[] = [f.client, f.remote.store],
) {
	const initiatorKeyId = canonicalKeyId(f.remote.localPublicKey);
	if (!initiatorKeyId) throw new Error("fixture key unavailable");
	const request = { groupId: pauseGroup, sourceScopeId: SCOPE, nonce: "fixture-history" };
	const entry: LegacySourceHistoryEntry = {
		key: {
			groupId: pauseGroup,
			sourceScopeId: SCOPE,
			destinationScopeId: "fixture-destination",
			attemptId: "fixture-attempt",
			assignmentId: "fixture-assignment",
		},
		state: state === "prepared" ? state : "cancelled",
		sourceGeneration: 1,
		initiatorDeviceId: f.remote.localDeviceId,
		initiatorKeyId,
		participantDeviceIds: [f.remote.localDeviceId, f.remote.peerDeviceId],
	};
	const entries: LegacySourceHistoryEntry[] = [entry];
	if (state === "next prepared")
		entries.push({
			...entry,
			state: "prepared",
			sourceGeneration: 2,
			key: { ...entry.key, attemptId: "next-attempt", assignmentId: "next-assignment" },
		});
	for (const { db } of stores)
		installAuthoritativeLegacySourceHistory(
			db,
			{
				...request,
				request_nonce: request.nonce,
				version: 2,
				complete: true,
				sourceGeneration: entries.length,
				entries,
			},
			request,
		);
}

async function separateSyncOnce(f: Fixture) {
	await promisify(execFile)(
		process.execPath,
		[
			"--conditions=source",
			"--import",
			"tsx",
			"packages/cli/src/index.ts",
			"sync",
			"once",
			"--db-path",
			f.client.dbPath,
			"--peer",
			f.remote.localDeviceId,
			"--json",
		],
		{
			cwd: new URL("../../../", import.meta.url),
			env: { ...process.env, CODEMEM_KEYS_DIR: f.remote.peerKeysDir },
			timeout: 15_000,
		},
	);
}

it("releases an upgraded device's paused Space, which syncs once the 0.51 peer releases its own", async () => {
	const f = await defaultsFixture();
	f.seed("client", "queued-client");
	f.seed("remote", "queued-remote");
	f.client.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify([f.address]), f.remote.localDeviceId);
	for (const { db } of [f.client, f.remote.store])
		pinLegacySourceTransport(db, pauseAuthority, pauseGroup, new Set([SCOPE]));
	installFixtureHistory(f, "prepared");
	const exchanged = () => ({
		remote: f.bodies("remote").some((row) => (row as { title: string }).title === "queued-client"),
		client: f.bodies("client").some((row) => (row as { title: string }).title === "queued-remote"),
	});
	await separateSyncOnce(f);
	await runTickOnce(f.client.dbPath, f.remote.peerKeysDir);
	// The upgraded client drops the move it can no longer confirm, and nothing holds its Space.
	expect(legacySourceTransportScopes(f.client.db)?.size ?? 0).toBe(0);
	expect(readLegacySourceHistoryState(f.client.db, SCOPE).kind).toBe("installed");
	// The peer still runs 0.51, so its own pause refuses the exchange.
	expect(readLegacySourceHistoryState(f.remote.store.db, SCOPE).kind).toBe("prepared");
	expect(exchanged()).toEqual({ remote: false, client: false });
	expect(getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE)).toEqual([null, null]);
	// Once the coordinator cancels the move, a 0.51 peer still pins the Space and serves it only to
	// peers that pin it too, the same as it did for a 0.51 device with sync_space_migration off.
	// An upgraded device reads no move history, so only the 0.51 peer installs the cancel.
	installFixtureHistory(f, "cancelled", [f.remote.store]);
	channel.requests.length = 0;
	await separateSyncOnce(f);
	expect(channel.requests).toContain("POST /v1/ops 503");
	expect(exchanged()).toEqual({ remote: false, client: false });
	// The peer upgrades, which releases its pin, and the Space syncs both ways.
	releaseSpaceMovePauses(f.remote.store.db);
	await separateSyncOnce(f);
	expect(exchanged(), channel.requests.join(", ")).toEqual({ remote: true, client: true });
}, 30_000);

it("does not apply or acknowledge a Noise snapshot admitted before the next durable pause", async () => {
	const f = await defaultsFixture();
	f.seed("client", "client-own");
	f.seed("remote", "older-generation");
	for (const { db } of [f.client, f.remote.store])
		pinLegacySourceTransport(db, pauseAuthority, pauseGroup, new Set([SCOPE]));
	installFixtureHistory(f, "cancelled");
	const dispatched = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	channel.beforeSnapshotReply = () => {
		dispatched.resolve();
		return release.promise;
	};
	const pass = f.sync();
	try {
		await Promise.race([
			dispatched.promise,
			pass.then(() => {
				throw new Error(`Snapshot did not reach Noise: ${channel.requests.join(", ")}`);
			}),
		]);
		installFixtureHistory(f, "next prepared");
	} finally {
		release.resolve();
		await pass;
	}
	expect(f.bodies("client")).not.toContainEqual(
		expect.objectContaining({ title: "older-generation" }),
	);
	expect(getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE)).toEqual([null, null]);
});

/** Prunes the server's ops past the client's cursor, so its next pull needs a reset. */
async function pruneBehindClient(f: Fixture) {
	const original = f.seed("remote", "tracked", "Before pruning");
	expect((await f.sync()).ok).toBe(true);
	f.seed("remote", "cursor-anchor");
	expect((await f.sync()).ok).toBe(true);
	const updatedAt = "2026-01-02T00:00:00Z";
	const update = {
		...original,
		op_id: "tracked-update-op",
		clock_rev: 2,
		clock_updated_at: updatedAt,
		created_at: updatedAt,
		payload_json: JSON.stringify({
			...JSON.parse(original.payload_json),
			body_text: "After pruning",
			updated_at: updatedAt,
		}),
	};
	applyReplicationOps(f.remote.store.db, [update], f.remote.peerDeviceId, f.remote.store.scanner);
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-04T00:00:00Z"));
	try {
		expect(
			pruneReplicationOps(f.remote.store.db, { scopeId: SCOPE, maxAgeDays: 1 }).deleted,
		).toBeGreaterThan(0);
	} finally {
		clock.mockRestore();
	}
	channel.requests.length = 0;
}

const flows: [string, (f: Fixture) => Promise<string[]>][] = [
	[
		"unscoped pull",
		async (f) => {
			// A client with memories of its own pulls the default stream's ops, not a snapshot.
			f.seed("client", "client-item");
			expect((await f.sync()).ok).toBe(true);
			// The default scope's content stays on each device. What the default stream
			// carries is a cleanup notice, which every peer receives.
			recordAccessCleanupOp(f.remote.store.db, {
				importKey: "memory-source-v1:default-scope-copy",
				deviceId: f.remote.localDeviceId,
				cleanupScopeId: DEFAULT_SYNC_SCOPE_ID,
				clockRev: 2,
				clockUpdatedAt: new Date().toISOString(),
				opId: "default-scope-cleanup",
			});
			channel.requests.length = 0;
			expect(await f.sync()).toMatchObject({ ok: true });
			expect(getReplicationCursor(f.client.db, f.remote.localDeviceId)[0]).toContain(
				"default-scope-cleanup",
			);
			return ["GET /v1/ops 200"];
		},
	],
	[
		"snapshot bootstrap of a Space",
		async (f) => {
			f.seed("remote", "bootstrap-item");
			expect(await f.sync()).toMatchObject({ ok: true });
			expect(f.bodies("client")).toContainEqual({
				title: "bootstrap-item",
				body_text: "Shared memory",
			});
			return ["GET /v1/snapshot scoped 200"];
		},
	],
	[
		"scoped incremental pull",
		async (f) => {
			expect((await f.sync()).ok).toBe(true);
			f.seed("remote", "later-item");
			channel.requests.length = 0;
			expect(await f.sync()).toMatchObject({ ok: true, opsIn: 1 });
			expect(f.bodies("client")).toContainEqual({
				title: "later-item",
				body_text: "Shared memory",
			});
			return ["GET /v1/ops scoped 200"];
		},
	],
	[
		"push",
		async (f) => {
			expect((await f.sync()).ok).toBe(true);
			f.seed("client", "pushed-item", "From the client");
			channel.requests.length = 0;
			expect(await f.sync()).toMatchObject({ ok: true });
			expect(f.bodies("remote")).toContainEqual({
				title: "pushed-item",
				body_text: "From the client",
			});
			return ["POST /v1/ops 200"];
		},
	],
	[
		"reset and 409 recovery",
		async (f) => {
			await pruneBehindClient(f);
			// The client clears its cursor on the 409, and its next pass downloads a fresh snapshot.
			await f.sync();
			expect((await f.sync()).ok).toBe(true);
			expect(f.bodies("client")).toContainEqual({ title: "tracked", body_text: "After pruning" });
			return ["GET /v1/ops scoped 409", "GET /v1/snapshot scoped 200"];
		},
	],
];

it.each(flows)(
	"runs %s over direct Noise by default, with no plaintext sync request",
	async (_name, flow) => {
		const f = await defaultsFixture();

		const expected = await flow(f);

		expect(channel.requests).toEqual(expect.arrayContaining(expected));
		expect(f.plaintext.filter((path) => path !== "/v2/noise")).toEqual([]);
		expect(readPeerTransportPolicy(f.client.db, f.remote.localDeviceId)).toBe("noise_required");
	},
);

it("reports a peer whose listener is down as a connectivity failure, and sends no plaintext", async () => {
	const f = await defaultsFixture();
	// An address that refuses, as when the peer's device is off.
	const { host } = new URL(CLOSED_LOOPBACK_URL);

	const result = await syncOnce(f.client.db, f.remote.localDeviceId, [host], {
		keysDir: f.remote.peerKeysDir,
		dbPath: f.options.dbPath,
		scanner: f.client.scanner,
	});

	// Share provisioning waits for an offline device only on a connectivity failure.
	expect(result).toMatchObject({ ok: false, failureCategory: "connectivity" });
	expect(result.error).toContain("peer unreachable");
	expect(result.error).not.toContain("refused the encrypted connection");
	expect(f.plaintext).toEqual([]);
});

it("reports a peer that no longer trusts this device as a trust failure, and sends no plaintext", async () => {
	const f = await defaultsFixture();
	// The server unpairs the client, so its listener refuses the client's upgrade.
	f.remote.store.db
		.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?")
		.run(f.remote.peerDeviceId);

	const result = await f.sync();

	expect(result).toMatchObject({ ok: false, failureCategory: "trust" });
	expect(result.error).toContain("401: unauthorized");
	expect(f.plaintext).toEqual([]);
});

it("keeps sync over Noise when sync_allow_legacy_plaintext is on", async () => {
	const f = await defaultsFixture();
	f.seed("remote", "fallback-on-item");
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", "1");

	expect(await f.sync()).toMatchObject({ ok: true });

	expect(f.bodies("client")).toContainEqual({
		title: "fallback-on-item",
		body_text: "Shared memory",
	});
	expect(channel.requests).toContain("GET /v1/status 200");
	expect(f.plaintext.filter((path) => path !== "/v2/noise")).toEqual([]);
});

/** The rows a refused pass must leave alone: queued ops, cursors, the pairing and its policy. */
function savedSyncState(f: Fixture) {
	return [
		"SELECT * FROM replication_ops ORDER BY op_id",
		"SELECT * FROM replication_cursors_v2 ORDER BY peer_device_id, scope_id",
		"SELECT peer_device_id, public_key, pinned_fingerprint, addresses_json FROM sync_peers",
		"SELECT * FROM scope_memberships ORDER BY scope_id, device_id",
		"SELECT * FROM sync_peer_transport_policy ORDER BY peer_device_id",
	].map((sql) => f.client.db.prepare(sql).all());
}

it("keeps queued changes while a peer offers no Noise, then sends them once it does", async () => {
	const f = await defaultsFixture();
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", "1");
	f.seed("client", "queued-client");
	f.seed("remote", "queued-remote");
	// An older listener has no Noise route, so it answers the upgrade with a 404.
	const sent: string[] = [];
	const older = createNetServer((socket) => {
		socket.once("data", (data) => {
			sent.push(String(data).split(/[ ?]/)[1] ?? "");
			socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
		});
	});
	await new Promise<void>((resolve) => older.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise((resolve) => older.close(resolve)));
	const before = savedSyncState(f);

	const refused = await syncOnce(
		f.client.db,
		f.remote.localDeviceId,
		[`127.0.0.1:${(older.address() as AddressInfo).port}`],
		{ keysDir: f.remote.peerKeysDir, dbPath: f.options.dbPath, scanner: f.client.scanner },
	);

	expect(refused).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
	expect(refused.error).toContain("legacy_not_allowed");
	expect(sent).toEqual(["/v2/noise"]);
	expect(savedSyncState(f)).toEqual(before);

	expect(await f.sync()).toMatchObject({ ok: true });
	for (const side of ["remote", "client"] as const)
		expect(f.bodies(side)).toMatchObject([{ title: "queued-client" }, { title: "queued-remote" }]);
	expect(f.plaintext.filter((path) => path !== "/v2/noise")).toEqual([]);
});
