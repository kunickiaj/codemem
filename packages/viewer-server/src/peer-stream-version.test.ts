import "../../core/src/exchange-off-test-fixtures.js";
import { writeFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadPeerOn } from "../../core/src/earlier-peer-stream-test-fixtures.js";
import { simulatedRelayPairPacing } from "../../core/src/relay-pair-pacing-test-fixtures.js";
import { relayDeadline } from "../../core/src/relay-peer-client-test-fixtures.js";
import { promotePeerToNoiseRequired } from "../../core/src/sync-transport-policy.js";
import { vouchForWorkerGrant } from "./bootstrap-grant-test-fixtures.js";
import { relaySyncCleanups, relaySyncFixture, titles } from "./relay-sync-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/**
 * Devices on different encrypted protocols, over real listeners and a real local
 * relay. All of them run this build's code. A device on another version than this
 * build's has that version's wire constants underneath.
 */
const loadPeer = async () => ({
	createSyncApp: (await import("./sync-app.js")).createSyncApp,
	createGuardedSyncServer: (await import("./sync-listener-guard.js")).createGuardedSyncServer,
	syncOnce: (await import("../../core/src/sync-pass.js")).syncOnce,
	syncScopedChannelOnce: (await import("../../core/src/sync-channel-pass.js"))
		.syncScopedChannelOnce,
	createRelayPeerClient: (await import("../../core/src/relay-peer-client.js"))
		.createRelayPeerClient,
});
type Peer = Awaited<ReturnType<typeof loadPeer>>;
/** Two versions next to each other. Each group of tests below sets them. */
let current: Peer;
let earlier: Peer;

afterEach(async () => {
	for (const cleanup of relaySyncCleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

type Stores = Pick<Awaited<ReturnType<typeof passFixture>>, "client" | "remote">;
const BOTH = ["queued-client", "queued-remote"];

/** The rows no refusal may change on either device: queued changes, cursors, pairing, trust and access. */
function saved(f: Stores) {
	return [f.client, f.remote.store].map(({ db }) =>
		[
			"SELECT * FROM replication_ops ORDER BY op_id",
			"SELECT * FROM replication_cursors_v2 ORDER BY peer_device_id, scope_id",
			"SELECT * FROM replication_scopes ORDER BY scope_id",
			"SELECT * FROM scope_memberships ORDER BY scope_id, device_id",
			"SELECT peer_device_id, public_key, pinned_fingerprint, pending_bootstrap_grant_id, trust_provenance FROM sync_peers",
			"SELECT title, body_text, active FROM memory_items ORDER BY title",
		].map((sql) => db.prepare(sql).all()),
	);
}

/** What authentication records. A first connection that is refused must leave this alone too. */
function authenticationRows(f: Stores) {
	return [f.client, f.remote.store].map(({ db }) =>
		[
			"SELECT * FROM sync_nonces",
			"SELECT * FROM sync_peer_signature_state",
			"SELECT * FROM sync_peer_transport_policy",
		].map((sql) => db.prepare(sql).all()),
	);
}

function memories(f: Stores, side: "client" | "remote") {
	const { db } = side === "client" ? f.client : f.remote.store;
	return db.prepare("SELECT title FROM memory_items ORDER BY title").pluck().all();
}

async function portOf(server: Server | ReturnType<typeof serve>) {
	relaySyncCleanups.push(() => new Promise((resolve) => server.close(resolve)));
	return (server.address() as AddressInfo).port;
}

/** Two paired devices, each with one queued change, and a listener per version for the serving one. */
async function directFixture() {
	const f = await passFixture();
	relaySyncCleanups.push(f.cleanup);
	const config = join(dirname(f.remote.peerKeysDir), "config.json");
	writeFileSync(config, "{}");
	vi.stubEnv("CODEMEM_CONFIG", config);
	f.seed("client", "queued-client");
	f.seed("remote", "queued-remote");
	const listen = async (peer: Peer) => {
		const app = peer.createSyncApp({ storeFactory: f.remote.storeFactory });
		const directNoise = {
			storeFactory: f.remote.storeFactory,
			keysDir: join(dirname(f.remote.peerKeysDir), "local-keys"),
		};
		const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
			const createServer = peer.createGuardedSyncServer({ directNoise });
			const started = serve(
				{ hostname: "127.0.0.1", port: 0, createServer, fetch: app.fetch },
				() => resolve(started),
			);
		});
		return portOf(server);
	};
	const ports = { current: await listen(current), earlier: await listen(earlier) };
	/** The version that answers each new connection, as if the process behind the address changed. */
	const serving: { version: (connection: number) => keyof typeof ports } = {
		version: () => "current",
	};
	const exchanges: string[] = [];
	const front = createServer((socket) => {
		const index = exchanges.push("") - 1;
		const upstream = connect(ports[serving.version(index)], "127.0.0.1");
		const line = (chunk: Buffer) => chunk.toString("latin1").split(/\r\n|\?| HTTP/, 1)[0] ?? "";
		socket.once("data", (chunk) => {
			exchanges[index] = line(chunk);
		});
		upstream.once("data", (chunk) => {
			exchanges[index] += ` -> ${line(chunk).split(" ")[1]}`;
		});
		for (const side of [socket, upstream]) side.on("error", () => {});
		socket.pipe(upstream).pipe(socket);
		socket.once("close", () => upstream.destroy());
	});
	await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
	const address = `127.0.0.1:${await portOf(front)}`;
	const sync = (peer: Peer) =>
		peer.syncOnce(f.client.db, f.remote.localDeviceId, [address], {
			keysDir: f.remote.peerKeysDir,
			dbPath: f.options.dbPath,
			scanner: f.client.scanner,
		});
	return { ...f, sync, serving, exchanges };
}

async function expectRetryDelivers(f: Awaited<ReturnType<typeof directFixture>>) {
	f.serving.version = () => "current";
	expect(await f.sync(current)).toMatchObject({ ok: true });
	for (const side of ["client", "remote"] as const) expect(memories(f, side)).toEqual(BOTH);
}

/** The direct fixture, with the serving device as a seed that must pin its worker from a grant first. */
async function grantFixture() {
	const f = await directFixture();
	const lookups = vouchForWorkerGrant(f.remote);
	promotePeerToNoiseRequired(f.client.db, f.remote.localDeviceId, "transport_statement");
	f.client.db
		.prepare(
			"UPDATE sync_peers SET pending_bootstrap_grant_id = 'grant-1' WHERE peer_device_id = ?",
		)
		.run(f.remote.localDeviceId);
	const pendingGrant = () =>
		f.client.db.prepare("SELECT pending_bootstrap_grant_id FROM sync_peers").pluck().get();
	/** The updated pair pins with the kept grant, clears it over the encrypted status, and delivers. */
	const expectGrantRetryDelivers = async () => {
		f.serving.version = () => "current";
		expect(await f.sync(current)).toMatchObject({ ok: true });
		expect(pendingGrant()).toBeNull();
		expect(
			f.remote.store.db.prepare("SELECT peer_device_id, public_key FROM sync_peers").all(),
		).toEqual([{ peer_device_id: f.remote.peerDeviceId, public_key: f.remote.peerPublicKey }]);
		// Both devices read this process's config, and the stub coordinator doesn't govern
		// their Space, which pauses it. Delivery is checked with the stub gone.
		writeFileSync(join(dirname(f.remote.peerKeysDir), "config.json"), "{}");
		await expectRetryDelivers(f);
	};
	return { ...f, lookups, pendingGrant, expectGrantRetryDelivers };
}

/** Two devices paired through the local relay, each with one queued change. */
async function relayFixture() {
	const pacing = simulatedRelayPairPacing();
	const f = await relaySyncFixture({ simulatedPairPacing: pacing });
	f.seed("client", "queued-client");
	f.seed("remote", "queued-remote");
	/** Puts a serving device on the relay, after the time a device's registrations take to refill. */
	const serveFrom = async (peer = current) => {
		pacing.advance(60_000);
		const target = f.openTarget(peer.createRelayPeerClient);
		await target.connect(new AbortController().signal, relayDeadline());
		return target;
	};
	const syncFrom = (peer = current) => {
		const source = f.relay.client("source", {}, peer.createRelayPeerClient);
		const connections = source.factory(f.remote.localDeviceId, f.remote.localPublicKey);
		const factory = { ...connections, open: vi.fn(connections.open) };
		const run = () =>
			peer.syncScopedChannelOnce({ ...f.options, factory }).finally(() => source.close());
		return { factory, run };
	};
	const expectDelivery = async () => {
		pacing.advance(60_000);
		expect(await syncFrom().run()).toMatchObject({ ok: true, opsIn: 1, opsOut: 1 });
		for (const side of ["client", "remote"] as const) expect(titles(f, side)).toEqual(BOTH);
	};
	return { ...f, serveFrom, syncFrom, expectDelivery };
}

/** How a device on each version asks to be pinned, and what a listener one version ahead answers. */
const EARLIER_GRANT = { 1: "GET /v1/status -> 401", 2: "GET /v2/bootstrap-pin -> 404" };

/** Version 3 is current. Version 2 is what 0.55 speaks. */
const VERSIONS = [
	{ now: 2, before: 1 },
	{ now: 3, before: 2 },
] as const;

function loadPeers({ now, before }: (typeof VERSIONS)[number]) {
	beforeAll(async () => {
		current = await loadPeerOn(now, loadPeer);
		earlier = await loadPeerOn(before, loadPeer);
	}, 120_000);
}

describe.each(VERSIONS)("version $now and version $before, direct", (versions) => {
	const { now, before } = versions;
	loadPeers(versions);

	it("still syncs two earlier devices with each other, so the refusals below come from the version", async () => {
		const f = await directFixture();
		f.serving.version = () => "earlier";

		expect(await f.sync(earlier)).toMatchObject({ ok: true });

		for (const side of ["client", "remote"] as const) expect(memories(f, side)).toEqual(BOTH);
	});

	it("sends an earlier listener nothing over direct sync, then delivers once it is updated", async () => {
		const f = await directFixture();
		f.serving.version = () => "earlier";
		const untouched = [saved(f), authenticationRows(f)];

		const refused = await f.sync(current);

		expect(refused).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
		expect(refused.error).toContain("noise_rejected");
		expect(f.exchanges).toEqual([`GET /v${now}/noise -> 400`]);
		expect([saved(f), authenticationRows(f)]).toEqual(untouched);
		await expectRetryDelivers(f);
	});

	it("answers an earlier device 426 over direct sync, then delivers once it is updated", async () => {
		const f = await directFixture();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		// Each signed upgrade leaves its nonce, so that a copy of it can't note the device again.
		const authentication = () => authenticationRows(f).map(([, ...states]) => states);
		const untouched = [saved(f), authentication()];

		const refused = await f.sync(earlier);
		await f.sync(earlier);

		expect(refused).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
		expect(refused.error).toContain("status 426");
		expect(f.exchanges).toEqual([`GET /v${before}/noise -> 426`, `GET /v${before}/noise -> 426`]);
		expect([saved(f), authentication()]).toEqual(untouched);
		expect(authenticationRows(f).map(([nonces]) => nonces?.length)).toEqual([0, 2]);
		// The updated device names the device to update, once.
		expect(warn.mock.calls.map(([line]) => line)).toEqual([
			`[sync] device ${f.remote.peerDeviceId} uses an earlier sync protocol. Update codemem on it to resume syncing.`,
		]);
		await expectRetryDelivers(f);
	});

	it.each([
		["current", "earlier", `GET /v${now}/noise -> 400`],
		["earlier", "current", `GET /v${before}/noise -> 426`],
	] as const)(
		"exchanges no memory when the listener changes from %s to %s after the status",
		async (first, second, refusal) => {
			const f = await directFixture();
			f.serving.version = (connection) => (connection === 0 ? first : second);
			const untouched = saved(f);

			const result = await f.sync(first === "current" ? current : earlier);

			expect(result.ok).toBe(false);
			expect(f.exchanges.slice(0, 2)).toEqual([expect.stringMatching(/ -> 101$/), refusal]);
			expect(f.exchanges.slice(1).every((exchange) => exchange === refusal)).toBe(true);
			expect(saved(f)).toEqual(untouched);
			await expectRetryDelivers(f);
		},
	);

	it.each([
		["an updated worker", "an earlier seed", "earlier", `GET /v${now}/bootstrap-pin -> 404`],
		["an earlier worker", "an updated seed", "current", EARLIER_GRANT[before]],
	] as const)(
		"pins nothing when %s holds a grant for %s, then pins and delivers once both are updated",
		async (_worker, _seed, serving, refusal) => {
			const f = await grantFixture();
			f.serving.version = () => serving;
			const untouched = [saved(f), authenticationRows(f)];

			const refused = await f.sync(serving === "earlier" ? current : earlier);

			expect(refused).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
			expect(f.exchanges).toEqual([refusal]);
			expect(f.lookups).toEqual([]);
			expect(f.pendingGrant()).toBe("grant-1");
			expect([saved(f), authenticationRows(f)]).toEqual(untouched);
			await f.expectGrantRetryDelivers();
		},
	);

	it("keeps a grant pending when the seed is replaced by an earlier one after pinning", async () => {
		const f = await grantFixture();
		f.serving.version = (connection) => (connection === 0 ? "current" : "earlier");

		const refused = await f.sync(current);

		expect(refused).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
		expect(f.exchanges).toEqual([`GET /v${now}/bootstrap-pin -> 200`, `GET /v${now}/noise -> 400`]);
		expect(f.pendingGrant()).toBe("grant-1");
		await f.expectGrantRetryDelivers();
	});
});

describe.each(VERSIONS)("version $now and version $before, over relay", (versions) => {
	loadPeers(versions);

	it("still syncs two earlier devices with each other through the relay", async () => {
		const f = await relayFixture();
		await f.serveFrom(earlier);

		expect(await f.syncFrom(earlier).run()).toMatchObject({ ok: true, opsIn: 1, opsOut: 1 });
	}, 60_000);

	it("sends an earlier device nothing through the relay, then delivers once it is updated", async () => {
		const f = await relayFixture();
		const target = await f.serveFrom(earlier);
		const untouched = [saved(f), authenticationRows(f)];

		const refused = await f.syncFrom().run();

		expect(refused).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
		expect([saved(f), authenticationRows(f)]).toEqual(untouched);
		await target.close();
		await f.serveFrom();
		await f.expectDelivery();
	}, 60_000);

	it("takes nothing from an earlier device through the relay, then syncs once it is updated", async () => {
		const f = await relayFixture();
		await f.serveFrom();
		const untouched = [saved(f), authenticationRows(f)];

		const refused = await f.syncFrom(earlier).run();

		expect(refused).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
		expect([saved(f), authenticationRows(f)]).toEqual(untouched);
		await f.expectDelivery();
	}, 60_000);

	it("exchanges no memory when the relay peer is replaced by an earlier one after the status", async () => {
		const f = await relayFixture();
		let target = await f.serveFrom();
		const untouched = saved(f);
		const { factory, run } = f.syncFrom();
		const open = factory.open.getMockImplementation();
		if (!open) throw new Error("relay factory missing");
		factory.open.mockImplementation(async (options) => {
			if (factory.open.mock.calls.length === 2) {
				await target.close();
				target = await f.serveFrom(earlier);
			}
			return open(options);
		});

		const result = await run();

		expect(factory.open.mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(result).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
		expect(saved(f)).toEqual(untouched);
		await target.close();
		await f.serveFrom();
		await f.expectDelivery();
	}, 60_000);
});
