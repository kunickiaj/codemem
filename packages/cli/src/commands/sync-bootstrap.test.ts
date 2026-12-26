import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import {
	connect,
	fingerprintPublicKey,
	MemoryStore,
	readPeerTransportPolicy,
	resolveDbPath,
	type SyncMemorySnapshotItem,
} from "@codemem/core";
import { serve } from "@hono/node-server";
import { afterEach, expect, it, vi } from "vitest";
import {
	legacySourceTransportScopes,
	pinLegacySourceTransport,
} from "../../../core/src/legacy-source-history-store.js";
import { promotePeerToNoiseRequired } from "../../../core/src/sync-transport-policy.js";
import { createSyncApp } from "../../../viewer-server/src/sync-app.js";
import { channelStore } from "../../../viewer-server/src/sync-channel-dispatch-test-fixtures.js";
import { createGuardedSyncServer } from "../../../viewer-server/src/sync-listener-guard.js";
import { runSyncBootstrap } from "./sync-bootstrap.js";

/** Requests served inside the encrypted channel, and a change to what its status says. */
const channel = vi.hoisted(() => ({
	paths: [] as string[],
	status: {} as Record<string, unknown>,
	/** A Space that the seed's status names in its reset boundary. */
	resetScope: undefined as string | undefined,
	/** Memories a seed puts in its snapshot although the request names no Space. */
	items: [] as SyncMemorySnapshotItem[],
	/** Runs on this device once the snapshot has arrived, before it is stored. */
	afterDownload: undefined as (() => void) | undefined,
	/** Runs after the command read the peer and before it reads the pairing. */
	betweenAdmissionReads: undefined as (() => void) | undefined,
	/** What the command handed to the apply step for the author check. */
	authorCheck: undefined as unknown,
}));
vi.mock("@codemem/core", async (original) => {
	const actual = await original<typeof import("@codemem/core")>();
	const fetchAllSnapshotPages: typeof actual.fetchAllSnapshotPages = async (...args) => {
		const snapshot = await actual.fetchAllSnapshotPages(...args);
		channel.afterDownload?.();
		return { ...snapshot, items: [...snapshot.items, ...channel.items] };
	};
	const readPairingInstanceId: typeof actual.readPairingInstanceId = (...args) => {
		channel.betweenAdmissionReads?.();
		return actual.readPairingInstanceId(...args);
	};
	const applyBootstrapSnapshot: typeof actual.applyBootstrapSnapshot = (...args) => {
		channel.authorCheck = args[5]?.authorCheck;
		return actual.applyBootstrapSnapshot(...args);
	};
	return { ...actual, applyBootstrapSnapshot, fetchAllSnapshotPages, readPairingInstanceId };
});
vi.mock("../../../viewer-server/src/sync-channel-dispatch.js", async (original) => {
	const actual =
		await original<typeof import("../../../viewer-server/src/sync-channel-dispatch.js")>();
	const createSyncChannelDispatcher: typeof actual.createSyncChannelDispatcher = (options) => {
		const dispatch = actual.createSyncChannelDispatcher(options);
		return async (request) => {
			const response = await dispatch(request);
			const path = new URL(request.url).pathname;
			channel.paths.push(path);
			const unchanged = Object.keys(channel.status).length === 0 && !channel.resetScope;
			if (path !== "/v1/status" || unchanged) return response;
			const status = JSON.parse(Buffer.from(response.bodyBytes).toString());
			if (channel.resetScope) status.sync_reset.scope_id = channel.resetScope;
			const bodyBytes = Buffer.from(JSON.stringify({ ...status, ...channel.status }));
			return { ...response, bodyBytes };
		};
	};
	return { ...actual, createSyncChannelDispatcher };
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	channel.paths.length = 0;
	channel.status = {};
	channel.resetScope = undefined;
	channel.items = [];
	channel.afterDownload = undefined;
	channel.betweenAdmissionReads = undefined;
	channel.authorCheck = undefined;
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	process.exitCode = undefined;
});

/**
 * A seed behind the guarded listener, and a worker store that pinned it.
 * The default stream's snapshot is empty, so these tests check where the
 * requests went, not what they carried.
 */
async function seedAndWorker(options: { gate: boolean }) {
	const f = await channelStore();
	cleanups.push(f.cleanup);
	const plainPaths: string[] = [];
	const plainExchanges: PlainExchange[] = [];
	const app = createSyncApp({ storeFactory: f.storeFactory });
	const fetch = async (request: Request) => {
		const url = new URL(request.url);
		plainPaths.push(url.pathname);
		const response = await app.fetch(request);
		plainExchanges.push({
			target: `${url.pathname}${url.search}`,
			grant: request.headers.get("X-Codemem-Bootstrap-Grant"),
			signature: request.headers.get("X-Codemem-Signature"),
			status: response.status,
			body: await response.clone().text(),
		});
		return response;
	};
	const keysDir = join(dirname(f.peerKeysDir), "local-keys");
	const createServer = createGuardedSyncServer({
		directNoise: { storeFactory: f.storeFactory, keysDir, active: options.gate },
	});
	const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
		const started = serve({ fetch, hostname: "127.0.0.1", port: 0, createServer }, () =>
			resolve(started),
		);
	});
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
	const workerDbPath = join(dirname(f.peerKeysDir), "peer.sqlite");
	const worker = new MemoryStore(workerDbPath);
	cleanups.push(() => worker.close());
	const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	worker.db
		.prepare(
			"INSERT INTO sync_peers(peer_device_id, name, pinned_fingerprint, public_key, addresses_json, created_at) VALUES (?, 'Seed', ?, ?, ?, ?)",
		)
		.run(
			f.localDeviceId,
			fingerprintPublicKey(f.localPublicKey),
			f.localPublicKey,
			JSON.stringify([address]),
			"2026-01-01T00:00:00Z",
		);
	const output: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line: unknown) => {
		output.push(String(line));
	});
	const bootstrap = (extra: { bootstrapGrant?: string } = {}) =>
		runSyncBootstrap(f.localDeviceId, {
			pageSize: "100",
			dbPath: resolveDbPath(workerDbPath),
			keysDir: f.peerKeysDir,
			force: true,
			json: true,
			...extra,
		});
	const result = () => JSON.parse(output.at(-1) ?? "{}") as Record<string, unknown>;
	const policy = () => readPeerTransportPolicy(worker.db, f.localDeviceId);
	return { ...f, worker, plainPaths, plainExchanges, bootstrap, result, policy };
}

type PlainExchange = {
	target: string;
	grant: string | null;
	signature: string | null;
	status: number;
	body: string;
};

const syncPaths = (paths: string[]) => paths.filter((path) => path !== "/v2/noise");

it("bootstraps over Noise with no plaintext sync request, and promotes the seed", async () => {
	const s = await seedAndWorker({ gate: true });

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: true, applied: 0 });
	expect(s.plainPaths).toEqual([]);
	expect(s.policy()).toBe("noise_required");
});

it("hands over this device and the key and pairing that the copy started with", async () => {
	const s = await seedAndWorker({ gate: true });

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: true });
	expect(channel.authorCheck).toEqual({
		localDeviceId: s.peerDeviceId,
		sender: {
			deviceId: s.localDeviceId,
			fingerprint: fingerprintPublicKey(s.localPublicKey),
			pairingInstanceId: expect.any(String),
		},
	});
});

it("sends no plaintext to a noise_required seed whose Upgrade is refused", async () => {
	const s = await seedAndWorker({ gate: false });
	promotePeerToNoiseRequired(s.worker.db, s.localDeviceId, "pairing_payload");

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: false });
	expect(String(s.result().error)).toContain("noise_required");
	expect(syncPaths(s.plainPaths)).toEqual([]);
	expect(process.exitCode).toBe(1);
});

it("pins with the grant in plaintext, then bootstraps over Noise", async () => {
	const s = await seedAndWorker({ gate: true });
	// The seed does not know the worker yet. A coordinator vouches for its grant.
	s.store.db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(s.peerDeviceId);
	const config = join(dirname(s.peerKeysDir), "config.json");
	writeFileSync(
		config,
		JSON.stringify({
			sync_coordinator_url: "https://coord.invalid",
			sync_coordinator_groups: ["g1"],
		}),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "fixture-secret");
	const enrollment = (deviceId: string, publicKey: string) => ({
		group_id: "g1",
		device_id: deviceId,
		public_key: publicKey,
		fingerprint: fingerprintPublicKey(publicKey),
		enabled: 1,
		identity_id: null,
		display_name: null,
		created_at: "2026-01-01T00:00:00Z",
	});
	const receipt = {
		authorization_version: 1,
		grant: {
			grant_id: "grant-1",
			group_id: "g1",
			seed_device_id: s.localDeviceId,
			worker_device_id: s.peerDeviceId,
			expires_at: "2099-01-01T00:00:00Z",
			created_at: "2026-01-01T00:00:00Z",
			created_by: null,
			revoked_at: null,
		},
		seed_enrollment: enrollment(s.localDeviceId, s.localPublicKey),
		worker_enrollment: enrollment(s.peerDeviceId, s.peerPublicKey),
	};
	const realFetch = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
		String(input).includes("/v1/admin/bootstrap-grants/grant-1")
			? new Response(JSON.stringify(receipt), { status: 200 })
			: realFetch(input, init),
	);
	promotePeerToNoiseRequired(s.worker.db, s.localDeviceId, "transport_statement");

	await s.bootstrap({ bootstrapGrant: "grant-1" });

	expect(s.result()).toMatchObject({ ok: true, applied: 0 });
	// One plaintext request, signed and answered with the pin only.
	expect(s.plainExchanges).toEqual([
		{
			target: "/v2/bootstrap-pin",
			grant: "grant-1",
			signature: expect.stringMatching(/^v3:/),
			status: 200,
			body: JSON.stringify({
				device_id: s.localDeviceId,
				fingerprint: fingerprintPublicKey(s.localPublicKey),
			}),
		},
	]);
	expect(s.policy()).toBe("noise_required");
});

it("bootstraps over Noise with this build's defaults", async () => {
	const s = await seedAndWorker({ gate: true });

	await runSyncBootstrap(s.localDeviceId, {
		pageSize: "100",
		dbPath: s.worker.dbPath,
		keysDir: s.peerKeysDir,
		force: true,
		json: true,
	});

	expect(s.result()).toMatchObject({ ok: true, applied: 0 });
	expect(s.plainPaths).toEqual([]);
	expect(s.policy()).toBe("noise_required");
});

const syncProgress = (store: MemoryStore) =>
	["replication_cursors", "replication_cursors_v2", "sync_reset_state", "sync_reset_state_v2"].map(
		(table) => store.db.prepare(`SELECT * FROM ${table}`).all(),
	);

const PAIR_AGAIN = `INSERT INTO sync_peers(peer_device_id, name, pinned_fingerprint, public_key,
	addresses_json, created_at)
	SELECT peer_device_id, name, pinned_fingerprint, public_key, addresses_json, created_at
	FROM paired`;

it.each([
	{ change: "the pairing was deleted", sql: ["DELETE FROM sync_peers"] },
	{
		change: "the seed was paired again under the same key",
		sql: [
			"CREATE TEMP TABLE paired AS SELECT * FROM sync_peers",
			"DELETE FROM sync_peers",
			PAIR_AGAIN,
		],
	},
	{
		change: "the seed was paired with another key",
		sql: ["UPDATE sync_peers SET pinned_fingerprint = 'other'"],
	},
])("changes nothing here when $change while the snapshot arrives", async ({ sql }) => {
	const s = await seedAndWorker({ gate: true });
	const before = syncProgress(s.worker);
	channel.afterDownload = () => {
		for (const statement of sql) s.worker.db.exec(statement);
	};

	await s.bootstrap();

	expect(channel.paths).toContain("/v1/snapshot");
	expect(s.result()).toEqual({
		ok: false,
		applied: 0,
		deleted: 0,
		error:
			"The pairing with this device changed during the copy, so nothing was copied. Run the command again.",
	});
	expect(syncProgress(s.worker)).toEqual(before);
	expect(process.exitCode).toBe(1);
});

it("changes nothing here when another process pairs the seed again while the command starts", async () => {
	const s = await seedAndWorker({ gate: true });
	const before = syncProgress(s.worker);
	channel.betweenAdmissionReads = () => {
		channel.betweenAdmissionReads = undefined;
		const other = connect(s.worker.dbPath);
		other.exec(`CREATE TEMP TABLE paired AS SELECT * FROM sync_peers; DELETE FROM sync_peers;`);
		other.exec(PAIR_AGAIN);
		other.close();
	};

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: false, applied: 0 });
	expect(syncProgress(s.worker)).toEqual(before);
});

it.each([
	{ seed: "names no Space", resetScope: undefined },
	{ seed: "names a Space", resetScope: "space-a" },
])("keeps every memory stored here when the seed's status $seed", async ({ resetScope }) => {
	const s = await seedAndWorker({ gate: true });
	// The command must not copy the Space into the snapshot it applies, which deletes that Space.
	channel.resetScope = resetScope;
	const session = s.worker.startSession({ cwd: "/fixture/project", project: "project" });
	const kept = s.worker.rememberForUser(session, "discovery", "Kept", "Only on this device");
	s.worker.db
		.prepare("UPDATE memory_items SET scope_id = 'space-a', visibility = 'shared' WHERE id = ?")
		.run(kept);
	const memories = () => s.worker.db.prepare("SELECT * FROM memory_items ORDER BY id").all();
	const before = memories();

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: true, applied: 0, deleted: 0 });
	expect(before).toHaveLength(1);
	expect(memories()).toEqual(before);
});

it("stores no memory of a Space, so an unfinished 0.51 move there stays paused", async () => {
	const s = await seedAndWorker({ gate: true });
	pinLegacySourceTransport(s.worker.db, "https://coord.invalid", "g1", new Set(["space-a"]));
	const before = syncProgress(s.worker);
	const now = "2026-01-01T00:00:00Z";
	channel.items = [
		{
			entity_id: "memory-1",
			op_type: "upsert",
			payload_json: JSON.stringify({
				title: "From the seed",
				body_text: "text",
				kind: "discovery",
				visibility: "shared",
				scope_id: "space-a",
			}),
			clock_rev: 1,
			clock_updated_at: now,
			clock_device_id: s.localDeviceId,
		},
	];

	await s.bootstrap();

	expect(channel.paths).toContain("/v1/snapshot");
	expect(s.result()).toEqual({ error: "bootstrap_failed", message: "scope_mismatch" });
	expect(s.worker.db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(0);
	expect(syncProgress(s.worker)).toEqual(before);
	expect(legacySourceTransportScopes(s.worker.db)).toEqual(new Set(["space-a"]));
	expect(process.exitCode).toBe(1);
});

it("asks for no snapshot when the seed's status names another sync protocol", async () => {
	const s = await seedAndWorker({ gate: true });
	channel.status = { protocol_version: "3" };

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: false });
	expect(String(s.result().error)).toContain("peer protocol mismatch (expected 2, got 3)");
	expect(channel.paths).toEqual(["/v1/status"]);
	expect(s.policy()).toBe("legacy_plaintext");
	expect(process.exitCode).toBe(1);
});

it("copies nothing from a seed that does not offer Noise, even with the retired plaintext setting on", async () => {
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", "1");
	const s = await seedAndWorker({ gate: false });

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: false });
	expect(String(s.result().error)).toContain("legacy_not_allowed");
	expect(syncPaths(s.plainPaths)).toEqual([]);
});

it("sends nothing to a seed saved at an https:// address, with the retired plaintext setting on", async () => {
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", "1");
	const s = await seedAndWorker({ gate: true });
	s.worker.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify(["https://seed.invalid"]), s.localDeviceId);
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled"));

	await s.bootstrap();

	expect(String(s.result().error)).toContain("https_not_allowed");
	expect(fetch).not.toHaveBeenCalled();
});

it("stops before any request when the seed has no saved public key, and says how to fix it", async () => {
	const s = await seedAndWorker({ gate: true });
	promotePeerToNoiseRequired(s.worker.db, s.localDeviceId, "transport_statement");
	s.worker.db
		.prepare("UPDATE sync_peers SET public_key = NULL WHERE peer_device_id = ?")
		.run(s.localDeviceId);
	const fetch = vi.spyOn(globalThis, "fetch");

	await s.bootstrap({ bootstrapGrant: "grant-1" });

	expect(s.result()).toEqual({
		error: "peer_key_missing",
		message:
			"Peer Seed has no saved public key, so codemem can't open an encrypted connection to it. On that device, run `codemem sync pair --payload-only` and save the output. Then run `codemem sync pair --accept-file <file>` here. The payload's public key must match the pinned fingerprint.",
	});
	expect(process.exitCode).toBe(1);
	expect(s.plainPaths).toEqual([]);
	expect(fetch).not.toHaveBeenCalled();
});
