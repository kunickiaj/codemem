import "../../../core/src/exchange-off-test-fixtures.js";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import {
	COPY_UNCLEAR_ERROR,
	connect,
	fingerprintPublicKey,
	getSyncResetState,
	MemoryStore,
	readPeerTransportPolicy,
	recordAccessCleanupOp,
	recordReplicationOp,
	resolveDbPath,
	setReplicationCursor,
	setSyncResetState,
	syncOnce,
} from "@codemem/core";
import { serve } from "@hono/node-server";
import { afterEach, expect, it, vi } from "vitest";
import {
	legacySourceTransportScopes,
	pinLegacySourceTransport,
} from "../../../core/src/legacy-source-history-store.js";
import { storePlacementId } from "../../../core/src/memory-placement.js";
import { recordOwnMemoryScopeMove } from "../../../core/src/project-scope-settings.js";
import { refreshTestScopeRows } from "../../../core/src/scope-membership-cache-test-fixtures.js";
import { promotePeerToNoiseRequired } from "../../../core/src/sync-transport-policy.js";
import { createSyncApp } from "../../../viewer-server/src/sync-app.js";
import {
	channelStore,
	SCOPE,
} from "../../../viewer-server/src/sync-channel-dispatch-test-fixtures.js";
import { createGuardedSyncServer } from "../../../viewer-server/src/sync-listener-guard.js";
import { runSyncBootstrap } from "./sync-bootstrap.js";

type SnapshotItem = { entity_id: string; payload_json: string };

/** Requests served inside the encrypted channel, and what happens around them. */
const channel = vi.hoisted(() => ({
	paths: [] as string[],
	status: {} as Record<string, unknown>,
	/** Runs on this device once the seed has built a snapshot page, before it is stored. */
	onSnapshot: undefined as (() => unknown) | undefined,
	/** Runs after the command read the peer and before it reads the pairing. */
	betweenAdmissionReads: undefined as (() => void) | undefined,
	/** Changes the items of a snapshot page on their way to this device. */
	rewriteItems: undefined as ((items: SnapshotItem[]) => SnapshotItem[]) | undefined,
	/** Answers a snapshot request with this error instead. */
	refuseSnapshot: undefined as string | undefined,
	/** Devices this device treats as removed from sharing. */
	removed: new Set<string>(),
}));
vi.mock("../../../core/src/removed-device-peers.js", async (original) => ({
	...(await original<typeof import("../../../core/src/removed-device-peers.js")>()),
	coordinatorPeersWhileRemoved: () => channel.removed,
}));
// These devices share through a coordinator and set up only what they check of it.
vi.mock("../../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));
vi.mock("@codemem/core", async (original) => {
	const actual = await original<typeof import("@codemem/core")>();
	const readPairingInstanceId: typeof actual.readPairingInstanceId = (...args) => {
		channel.betweenAdmissionReads?.();
		return actual.readPairingInstanceId(...args);
	};
	return { ...actual, readPairingInstanceId };
});
/** What this device gets for a snapshot request, after what the test does meanwhile. */
async function snapshotReply<T extends { status: number; bodyBytes: Uint8Array }>(response: T) {
	await channel.onSnapshot?.();
	if (channel.refuseSnapshot) {
		const bodyBytes = Buffer.from(JSON.stringify({ error: channel.refuseSnapshot }));
		return { ...response, status: 400, bodyBytes };
	}
	if (!channel.rewriteItems) return response;
	const page = JSON.parse(Buffer.from(response.bodyBytes).toString());
	const items = channel.rewriteItems(page.items ?? []);
	return { ...response, bodyBytes: Buffer.from(JSON.stringify({ ...page, items })) };
}

vi.mock("../../../viewer-server/src/sync-channel-dispatch.js", async (original) => {
	const actual =
		await original<typeof import("../../../viewer-server/src/sync-channel-dispatch.js")>();
	const createSyncChannelDispatcher: typeof actual.createSyncChannelDispatcher = (options) => {
		const dispatch = actual.createSyncChannelDispatcher(options);
		return async (request) => {
			const response = await dispatch(request);
			const path = new URL(request.url).pathname;
			channel.paths.push(path);
			if (path === "/v1/snapshot") return snapshotReply(response);
			if (path !== "/v1/status" || Object.keys(channel.status).length === 0) return response;
			const status = JSON.parse(Buffer.from(response.bodyBytes).toString());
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
	channel.onSnapshot = undefined;
	channel.rewriteItems = undefined;
	channel.refuseSnapshot = undefined;
	channel.betweenAdmissionReads = undefined;
	channel.removed.clear();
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

const syncPaths = (paths: string[]) => paths.filter((path) => path !== "/v3/noise");

it("bootstraps over Noise with no plaintext sync request, and promotes the seed", async () => {
	const s = await seedAndWorker({ gate: true });

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: true, applied: 0 });
	expect(s.plainPaths).toEqual([]);
	expect(s.policy()).toBe("noise_required");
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
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		if (String(input).includes("/v1/admin/bootstrap-grants/grant-1"))
			return new Response(JSON.stringify(receipt), { status: 200 });
		// The command also asks the coordinator for Project records. This one has none to give.
		if (new URL(String(input)).host === "coord.invalid") return new Response("{}", { status: 503 });
		return realFetch(input, init);
	});
	promotePeerToNoiseRequired(s.worker.db, s.localDeviceId, "transport_statement");

	await s.bootstrap({ bootstrapGrant: "grant-1" });

	expect(s.result()).toMatchObject({ ok: true, applied: 0 });
	// One plaintext request, signed and answered with the pin only.
	expect(s.plainExchanges).toEqual([
		{
			target: "/v3/bootstrap-pin",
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

const NOW = "2026-01-01T00:00:00Z";
const PROJECT = "/fixture/project";

type Seeded = Awaited<ReturnType<typeof seedAndWorker>>;

/** A shared memory of the channel Space, stored by the device that `store` belongs to. */
function remember(store: MemoryStore, title: string, cwd = PROJECT): number {
	const session = store.startSession({ cwd, project: "project" });
	const id = store.rememberForUser(session, "discovery", title, `${title} body`);
	store.db
		.prepare("UPDATE memory_items SET scope_id = ?, visibility = 'shared' WHERE id = ?")
		.run(SCOPE, id);
	return id;
}

/** A seed and a worker that both belong to one Space, and a seed memory in it. */
async function sharing() {
	const s = await seedAndWorker({ gate: true });
	// The fixture gives the seed the Space. The worker has the same cached rows.
	for (const table of ["replication_scopes", "scope_memberships"])
		for (const row of s.store.db.prepare(`SELECT * FROM ${table}`).all() as object[]) {
			const columns = Object.keys(row);
			s.worker.db
				.prepare(
					`INSERT OR REPLACE INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "?")})`,
				)
				.run(...Object.values(row));
		}
	await refreshTestScopeRows(s.worker.db, {
		[s.localDeviceId]: s.localPublicKey,
		[s.peerDeviceId]: s.peerPublicKey,
	});
	for (const store of [s.store, s.worker])
		store.db
			.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
				priority, source, created_at, updated_at) VALUES (?, ?, ?, 100, 'user', ?, ?)`)
			.run(PROJECT, PROJECT, SCOPE, NOW, NOW);
	const seeded = remember(s.store, "From the seed");
	return { ...s, seeded };
}

const titles = (store: MemoryStore) =>
	store.db
		.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY title")
		.pluck()
		.all() as string[];

const syncProgress = (store: MemoryStore) =>
	["replication_cursors", "replication_cursors_v2", "sync_reset_state", "sync_reset_state_v2"].map(
		(table) => store.db.prepare(`SELECT * FROM ${table}`).all(),
	);

it("copies the Space, keeps what the seed lacks, and moves no position", async () => {
	const s = await sharing();
	// Written outside the mapped Project, so the fixture needs no signing key, then filed.
	remember(s.worker, "Only here", "/fixture/elsewhere");
	setSyncResetState(s.store.db, { baseline_cursor: "2027-01-01T00:00:00Z|later" });
	setReplicationCursor(s.worker.db, s.localDeviceId, { lastApplied: `${NOW}|read` });
	getSyncResetState(s.worker.db);
	const before = syncProgress(s.worker);

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: true, applied: 1, deleted: 0 });
	expect(titles(s.worker)).toEqual(["From the seed", "Only here"]);
	expect(syncProgress(s.worker)).toEqual(before);
});

it("leaves a cleanup notice that sync hasn't read to arrive afterwards", async () => {
	const s = await sharing();
	await s.bootstrap();
	const key = s.store.db
		.prepare("SELECT import_key FROM memory_items WHERE id = ?")
		.pluck()
		.get(s.seeded) as string;
	s.store.db.prepare("UPDATE memory_items SET visibility = 'private' WHERE id = ?").run(s.seeded);
	recordAccessCleanupOp(s.store.db, {
		importKey: key,
		deviceId: s.localDeviceId,
		cleanupScopeId: SCOPE,
		clockRev: 2,
		clockUpdatedAt: new Date().toISOString(),
		targetPeerDeviceId: s.peerDeviceId,
	});
	// Read up to before the notice, while the seed's baseline is after it.
	setReplicationCursor(s.worker.db, s.localDeviceId, { lastApplied: `${NOW}|read` });
	setSyncResetState(s.store.db, { baseline_cursor: "2025-01-01T00:00:00Z|old" });

	await s.bootstrap();
	expect(titles(s.worker)).toEqual(["From the seed"]);
	await syncOnce(s.worker.db, s.localDeviceId, addressesOf(s), { keysDir: s.peerKeysDir });

	expect(titles(s.worker)).toEqual([]);
});

const addressesOf = (s: Seeded) =>
	JSON.parse(
		s.worker.db
			.prepare("SELECT addresses_json FROM sync_peers WHERE peer_device_id = ?")
			.pluck()
			.get(s.localDeviceId) as string,
	) as string[];

it("applies a newer version and a newer deletion, and leaves a copy hidden here hidden", async () => {
	const s = await sharing();
	const changed = remember(s.store, "To change");
	const removed = remember(s.store, "To delete");
	await s.bootstrap();
	const hidden = s.worker.db
		.prepare("SELECT id FROM memory_items WHERE title = 'From the seed'")
		.pluck()
		.get() as number;
	s.worker.forget(hidden);
	const newer = "2027-01-01T00:00:00Z";
	s.store.db
		.prepare("UPDATE memory_items SET title = 'Changed', rev = 9, updated_at = ? WHERE id = ?")
		.run(newer, changed);
	s.store.db
		.prepare(
			"UPDATE memory_items SET active = 0, deleted_at = ?, rev = 9, updated_at = ? WHERE id = ?",
		)
		.run(newer, newer, removed);

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: true, applied: 1, deleted: 1 });
	expect(titles(s.worker)).toEqual(["Changed"]);
});

it("fetches a Space again when a cleanup notice arrives during the copy, then gives up", async () => {
	const s = await sharing();
	let fetches = 0;
	channel.onSnapshot = () => {
		recordAccessCleanupOp(s.worker.db, {
			importKey: `unrelated-${++fetches}`,
			deviceId: s.localDeviceId,
			cleanupScopeId: SCOPE,
			clockRev: 1,
			clockUpdatedAt: NOW,
		});
	};

	await s.bootstrap();

	expect(fetches).toBe(4);
	expect(s.result()).toMatchObject({ ok: false, spaces: [{ skipped: "sync_ran" }] });
	expect(titles(s.worker)).toEqual([]);
	expect(process.exitCode).toBe(1);
});

it("doesn't store a memory that a notice removed, when the peer still sends it", async () => {
	const s = await sharing();
	remember(s.store, "Kept");
	const key = s.store.db
		.prepare("SELECT import_key FROM memory_items WHERE id = ?")
		.pluck()
		.get(s.seeded) as string;
	let fetches = 0;
	// The peer hasn't heard from the author, so its next page holds the memory too.
	channel.onSnapshot = () => {
		if (++fetches > 1) return;
		recordAccessCleanupOp(s.worker.db, {
			importKey: key,
			deviceId: s.localDeviceId,
			cleanupScopeId: SCOPE,
			clockRev: 2,
			clockUpdatedAt: NOW,
		});
	};

	await s.bootstrap();

	expect(fetches).toBe(2);
	expect(titles(s.worker)).toEqual(["Kept"]);
	expect(s.result()).toMatchObject({ ok: true, applied: 1 });
});

it("says what failed when the seed can't serve a page", async () => {
	const s = await sharing();
	channel.onSnapshot = () => {
		throw new Error("boom");
	};

	await s.bootstrap();

	expect(s.result()).toMatchObject({
		ok: false,
		spaces: [{ skipped: "failed", detail: expect.any(String) }],
	});
	expect(process.exitCode).toBe(1);
});

it("stores nothing once this device is removed from sharing during the copy", async () => {
	const s = await sharing();
	channel.onSnapshot = () => {
		channel.removed.add(s.localDeviceId);
	};

	await s.bootstrap();

	expect(titles(s.worker)).toEqual([]);
	expect(s.result()).toMatchObject({ spaces: [{ skipped: "not_available" }] });
});

it("copies nothing from a peer whose status a sync would refuse", async () => {
	const s = await sharing();
	channel.status = { sync_reset: {} };

	await s.bootstrap();

	expect(s.result()).toMatchObject({ error: "peer_refused" });
	expect(channel.paths).not.toContain("/v1/snapshot");
});

it("doesn't print the text of the peer's refusal", async () => {
	const s = await sharing();
	channel.refuseSnapshot = "canary-from-the-peer";

	await s.bootstrap();

	expect(s.result()).toMatchObject({
		spaces: [{ skipped: "failed", detail: "snapshot fetch failed" }],
	});
	expect(JSON.stringify(s.result())).not.toContain("canary");
});

it("changes no pin or pairing", async () => {
	const s = await sharing();
	const peers = () => s.worker.db.prepare("SELECT * FROM sync_peers").all();
	const pinned = () =>
		peers().map((peer) => {
			const { pinned_fingerprint, public_key, pending_bootstrap_grant_id } = peer as Record<
				string,
				unknown
			>;
			return [pinned_fingerprint, public_key, pending_bootstrap_grant_id];
		});
	const before = pinned();

	await s.bootstrap();

	expect(pinned()).toEqual(before);
});

it("pins no device that wasn't pinned, and asks it nothing", async () => {
	const s = await sharing();
	s.worker.db.prepare("UPDATE sync_peers SET pinned_fingerprint = NULL").run();

	await s.bootstrap();

	expect(s.result()).toMatchObject({ error: "peer_not_pinned" });
	expect(channel.paths).toEqual([]);
	const pin = s.worker.db.prepare("SELECT pinned_fingerprint FROM sync_peers").pluck().get();
	expect(pin).toBeNull();
});

it("says no more than that it can't copy a Space this device may not receive", async () => {
	const s = await sharing();
	s.worker.db
		.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?")
		.run(s.peerDeviceId);

	await s.bootstrap();

	expect(s.result()).toMatchObject({
		ok: true,
		applied: 0,
		spaces: [{ skipped: "not_available" }],
	});
	expect(channel.paths).not.toContain("/v1/snapshot");
});

it("copies nothing from a device that is removed from sharing", async () => {
	const s = await sharing();
	channel.removed.add(s.localDeviceId);

	await s.bootstrap();

	expect(s.result()).toMatchObject({ error: "peer_refused" });
	expect(channel.paths).not.toContain("/v1/snapshot");
	expect(titles(s.worker)).toEqual([]);
});

it("leaves a Space with an unfinished 0.51 move paused", async () => {
	const s = await sharing();
	pinLegacySourceTransport(s.worker.db, "https://coord.invalid", "g1", new Set([SCOPE]));

	await s.bootstrap();

	expect(s.result()).toMatchObject({ spaces: [{ skipped: "not_available" }] });
	expect(channel.paths).not.toContain("/v1/snapshot");
	expect(legacySourceTransportScopes(s.worker.db)).toEqual(new Set([SCOPE]));
});

it("names the command that syncs when the seed offers no Space", async () => {
	const s = await sharing();
	channel.status = { authorized_scopes: [] };
	const lines: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		lines.push(String(chunk));
		return true;
	});

	await runSyncBootstrap(s.localDeviceId, {
		pageSize: "100",
		dbPath: s.worker.dbPath,
		keysDir: s.peerKeysDir,
	});

	const text = lines.join("").replace(/\s*│?\s*\n│?\s*/g, " ");
	expect(text).toContain("Seed has no Space to copy from here.");
	expect(text).toContain("codemem sync once --peer");
});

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
])("stores nothing when $change while the snapshot arrives", async ({ sql }) => {
	const s = await sharing();
	channel.onSnapshot = () => {
		for (const statement of sql) s.worker.db.exec(statement);
	};

	await s.bootstrap();

	expect(channel.paths).toContain("/v1/snapshot");
	expect(s.result()).toMatchObject({
		error: "bootstrap_failed",
		message:
			"The pairing with this device changed during the copy, so the copy stopped. Run the command again.",
	});
	expect(titles(s.worker)).toEqual([]);
	expect(process.exitCode).toBe(1);
});

it("stores nothing when another process pairs the seed again while the command starts", async () => {
	const s = await sharing();
	channel.betweenAdmissionReads = () => {
		channel.betweenAdmissionReads = undefined;
		const other = connect(s.worker.dbPath);
		other.exec(`CREATE TEMP TABLE paired AS SELECT * FROM sync_peers; DELETE FROM sync_peers;`);
		other.exec(PAIR_AGAIN);
		other.close();
	};

	await s.bootstrap();

	expect(titles(s.worker)).toEqual([]);
});

const LATER = () => new Date(Date.now() + 1000).toISOString();

const importKey = (s: Seeded, id: number) =>
	s.store.db.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck().get(id) as string;

const CHANGES: Record<string, (s: Seeded, id: number) => void> = {
	"a newer version arrives": (s, id) => {
		s.store.db
			.prepare("UPDATE memory_items SET title = 'Newer', rev = 9, updated_at = ? WHERE id = ?")
			.run(LATER(), id);
		recordReplicationOp(s.store.db, { memoryId: id, opType: "upsert", deviceId: s.localDeviceId });
	},
	"a deletion arrives": (s, id) => {
		s.store.forget(id);
	},
	"a cleanup notice removes the copy": (s, id) => {
		const key = importKey(s, id);
		s.store.db.prepare("UPDATE memory_items SET visibility = 'private' WHERE id = ?").run(id);
		recordAccessCleanupOp(s.store.db, {
			importKey: key,
			deviceId: s.localDeviceId,
			cleanupScopeId: SCOPE,
			clockRev: 9,
			clockUpdatedAt: LATER(),
			targetPeerDeviceId: s.peerDeviceId,
		});
	},
	"the memory moves to another Space": (s, id) => {
		const row = s.store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id);
		s.store.db.transaction(() =>
			recordOwnMemoryScopeMove(s.store.db, row as never, {
				deviceId: s.localDeviceId,
				oldScopeId: SCOPE,
				newScopeId: "other-space",
				now: LATER(),
				reason: { key: "moved", value: {} },
			}),
		)();
	},
	"access to the Space ends": (s) => {
		for (const store of [s.store, s.worker])
			store.db
				.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?")
				.run(s.peerDeviceId);
	},
};

const readable = (store: MemoryStore) =>
	store.db
		.prepare(
			`SELECT title, scope_id, visibility FROM memory_items
			 WHERE active = 1 ORDER BY title, scope_id`,
		)
		.all();

/** What the worker can read when a sync brings the change during the copy, or after it. */
async function readableAfter(change: string, held: boolean, when: "during" | "after") {
	const s = await sharing();
	const sync = () =>
		syncOnce(s.worker.db, s.localDeviceId, addressesOf(s), { keysDir: s.peerKeysDir });
	await sync();
	const target = held ? s.seeded : remember(s.store, "Unseen");
	const changeAndSync = async () => {
		CHANGES[change]?.(s, target);
		await sync();
	};
	if (when === "during")
		channel.onSnapshot = async () => {
			channel.onSnapshot = undefined;
			await changeAndSync();
		};
	await s.bootstrap();
	if (when === "after") await changeAndSync();
	await sync();
	const result = readable(s.worker);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	return result;
}

it.each(Object.keys(CHANGES).flatMap((change) => [true, false].map((held) => ({ change, held }))))(
	"ends the same when $change during the copy or after it (held before: $held)",
	async (row) => {
		const during = await readableAfter(row.change, row.held, "during");

		expect(during).toEqual(await readableAfter(row.change, row.held, "after"));
	},
);

it("says no more when access to a Space ends while it is being copied", async () => {
	const s = await sharing();
	const sync = () =>
		syncOnce(s.worker.db, s.localDeviceId, addressesOf(s), { keysDir: s.peerKeysDir });
	await sync();
	channel.onSnapshot = async () => {
		channel.onSnapshot = undefined;
		CHANGES["access to the Space ends"]?.(s, s.seeded);
		await sync();
	};

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: true, spaces: [{ skipped: "not_available" }] });
});

/** The copy that the first run stored, and a newer version of it on the seed. */
async function newerVersionThanStored() {
	const s = await sharing();
	await s.bootstrap();
	CHANGES["a newer version arrives"]?.(s, s.seeded);
	return { ...s, key: importKey(s, s.seeded) };
}

const copiesOf = (store: MemoryStore, key: string) =>
	store.db
		.prepare(`SELECT title, scope_id, visibility FROM memory_items
			WHERE import_key = ? ORDER BY id`)
		.all(key);

/** Changes the text of every item that the seed sends. */
const sendPayload = (change: (payload: string) => string) => {
	channel.rewriteItems = (items) =>
		items.map((item) => ({ ...item, payload_json: change(item.payload_json) }));
};

it("replaces a private copy with a newer version and stores no second one", async () => {
	const s = await newerVersionThanStored();
	s.worker.db.prepare("UPDATE memory_items SET visibility = 'private'").run();

	await s.bootstrap();

	expect(copiesOf(s.worker, s.key)).toEqual([
		{ title: "Newer", scope_id: SCOPE, visibility: "shared" },
	]);
});

it("keeps the stored text when a newer version comes without one", async () => {
	const s = await newerVersionThanStored();
	sendPayload((payload) =>
		JSON.stringify({ ...JSON.parse(payload), title: null, body_text: null }),
	);

	await s.bootstrap();

	expect(titles(s.worker)).toEqual(["From the seed"]);
});

it("copies the rest of a Space when one item can't be read", async () => {
	const s = await sharing();
	remember(s.store, "Also from the seed");
	const unreadable = importKey(s, s.seeded);
	channel.rewriteItems = (items) =>
		items.map((item) =>
			item.entity_id === unreadable ? { ...item, payload_json: "not json" } : item,
		);

	await s.bootstrap();

	expect(s.result()).toMatchObject({ ok: true });
	expect(titles(s.worker)).toEqual(["Also from the seed"]);
});

/** Both devices also belong to a second Space. */
function addSecondSpace(store: MemoryStore) {
	for (const table of ["replication_scopes", "scope_memberships"]) {
		const rows = store.db.prepare(`SELECT * FROM ${table} WHERE scope_id = ?`).all(SCOPE);
		for (const row of rows as Record<string, unknown>[]) {
			const copy = { ...row, scope_id: "second-space" };
			const columns = Object.keys(copy);
			store.db
				.prepare(
					`INSERT OR REPLACE INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "?")})`,
				)
				.run(...Object.values(copy));
		}
	}
}

it("moves the one copy from another Space to the newer version's Space", async () => {
	const s = await newerVersionThanStored();
	addSecondSpace(s.worker);
	await refreshTestScopeRows(s.worker.db, {
		[s.localDeviceId]: s.localPublicKey,
		[s.peerDeviceId]: s.peerPublicKey,
	});
	s.worker.db.prepare("UPDATE memory_items SET scope_id = 'second-space'").run();

	await s.bootstrap();

	expect(copiesOf(s.worker, s.key)).toEqual([
		{ title: "Newer", scope_id: SCOPE, visibility: "shared" },
	]);
});

it("says why when it can't tell which stored copy a newer version is for", async () => {
	const s = await newerVersionThanStored();
	const { db } = s.worker;
	// Two stored copies, one with a placement, and no room to list the change as left out.
	const id = db.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck().get(s.key);
	storePlacementId(db, id as number, "11111111-1111-4111-8111-111111111111");
	const columns = (db.pragma("table_info(memory_items)") as { name: string }[])
		.map(({ name }) => name)
		.filter((name) => name !== "id");
	const changed: Record<string, string> = { dedup_key: "NULL" };
	const copied = columns.map((name) => changed[name] ?? name);
	db.exec(`INSERT INTO memory_items(${columns}) SELECT ${copied} FROM memory_items`);
	db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
		INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream, change_token, kind,
			reason, path, copy_ids, first_seen_at, last_seen_at)
		SELECT peer_device_id, COALESCE(pairing_instance_id, ''), '', i, 'content', 'unreadable', 'pull',
			'[]', '', '' FROM n, sync_peers WHERE peer_device_id = ?`).run(s.localDeviceId);

	await s.bootstrap();

	expect(s.result()).toMatchObject({
		ok: false,
		spaces: [{ skipped: "failed", detail: COPY_UNCLEAR_ERROR }],
	});
});
