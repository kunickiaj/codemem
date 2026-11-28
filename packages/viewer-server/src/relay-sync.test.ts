import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { serve } from "@hono/node-server";
import { afterEach, expect, it, vi } from "vitest";
import { decodeRelayCheckPacket } from "../../core/src/relay-admission-codec.js";
import { encodeRelayControl } from "../../core/src/relay-control-codec.js";
import {
	observeRelayWrites,
	relayDeadline,
} from "../../core/src/relay-peer-client-test-fixtures.js";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import { getSyncChannelProgress } from "../../core/src/sync-channel-progress.js";
import { runSyncPass } from "../../core/src/sync-orchestration.js";
import { getReplicationCursor, setReplicationCursor } from "../../core/src/sync-replication.js";
import { readPeerSyncActivity } from "../../core/src/sync-transfer-activity.js";
import { createSyncApp } from "./index.js";
import {
	onSourceFrame,
	relaySyncCleanups,
	relaySyncFixture,
	runRelaySyncCleanups,
	seedOtherSpace,
	titles,
} from "./relay-sync-test-fixtures.js";
import { ORIGIN, SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { createGuardedSyncServer } from "./sync-listener-guard.js";

const cleanups = relaySyncCleanups;
afterEach(async () => {
	await runRelaySyncCleanups();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});
const fixture = relaySyncFixture;

async function storeUnreachableAddress(f: Awaited<ReturnType<typeof fixture>>) {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing disposable listener");
	const url = `http://127.0.0.1:${address.port}`;
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
	f.client.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify([url]), f.remote.localDeviceId);
	return url;
}

function persistedAddresses(f: Awaited<ReturnType<typeof fixture>>) {
	return f.client.db
		.prepare(
			"SELECT addresses_json, manual_addresses_json, last_success_address FROM sync_peers WHERE peer_device_id = ?",
		)
		.get(f.remote.localDeviceId);
}

/**
 * The peer's own sync listener at a direct address. `noise` attaches the upgrade gate a
 * current build serves. Without it the listener is an older build's, which offers only
 * plaintext. `legacy` serves plaintext as sync_allow_legacy_plaintext does.
 */
async function ordinarySyncServer(
	f: Awaited<ReturnType<typeof fixture>>,
	options: { noise: boolean; legacy?: boolean },
) {
	const serverKeysDir = join(dirname(f.remote.peerKeysDir), "local-keys");
	const app = createSyncApp({
		storeFactory: f.remote.storeFactory,
		...(options.legacy ? { mode: { kind: "plain-direct", allowLegacyPlaintext: true } } : {}),
	});
	const requests: Request[] = [];
	const createServer = options.noise
		? createGuardedSyncServer({
				directNoise: { storeFactory: f.remote.storeFactory, keysDir: serverKeysDir },
			})
		: undefined;
	const url = await new Promise<string>((resolve) => {
		const server = serve(
			{
				hostname: "127.0.0.1",
				port: 0,
				...(createServer ? { createServer } : {}),
				fetch: (request) => {
					vi.stubEnv("CODEMEM_KEYS_DIR", join(dirname(f.remote.peerKeysDir), "local-keys"));
					requests.push(request);
					return app.fetch(request);
				},
			},
			({ port }) => resolve(`http://127.0.0.1:${port}`),
		);
		cleanups.push(
			() =>
				new Promise<void>((resolveClose, reject) =>
					server.close((error) => (error ? reject(error) : resolveClose())),
				),
		);
	});
	f.client.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify([url]), f.remote.localDeviceId);
	return { url, requests };
}

it("converges authorized Space pull/push through the actual relay and saves a completed outbound ACK", async () => {
	// Arrange: use the real scoped dispatcher, identities, replication operations and stores.
	const f = await fixture();
	setReplicationCursor(
		f.client.db,
		f.remote.localDeviceId,
		{ lastApplied: "2025-01-01T00:00:00Z|initial" },
		SCOPE,
	);
	f.seed("remote", "remote-relay-item");
	const authored = f.seed("client", "client-relay-item", "Private héllo relay marker");
	seedOtherSpace(f, authored);
	await f.target.connect(new AbortController().signal, relayDeadline());
	// Act.
	const result = await syncScopedChannelOnce(f.options);
	// Assert: both databases converge only after completed encrypted exchanges.
	expect(result).toMatchObject({ ok: true, opsIn: 1, opsOut: 1, bootstrapped: false });
	expect(titles(f, "client")).toEqual(["client-relay-item", "remote-relay-item"]);
	expect(titles(f, "remote")).toEqual(["client-relay-item", "remote-relay-item"]);
	expect(
		f.remote.store.db
			.prepare("SELECT title FROM memory_items WHERE scope_id = 'other-space'")
			.all(),
	).toEqual([]);
	expect(
		f.client.db
			.prepare("SELECT title FROM memory_items WHERE scope_id = 'other-space'")
			.pluck()
			.all(),
	).toEqual(["other-space-item"]);
	expect(
		getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor,
	).toContain("|client-relay-item-op");
	expect(f.relay.runtime.counters().routes).toBe(0);
	expect(f.factory.open).toHaveBeenCalledTimes(3);
}, 30000);

it("converges large memories over a 2 MiB relay route because pull pages stop at 1 MiB", async () => {
	// Arrange: the Durable Object host's per-exchange cap, and six ~400 KB memories that
	// together exceed it, as an uncapped 500-op page would.
	const f = await fixture({ routeBytes: 2 * 1024 * 1024, admissionRatePerMinute: 96 });
	setReplicationCursor(
		f.client.db,
		f.remote.localDeviceId,
		{ lastApplied: "2025-01-01T00:00:00Z|initial" },
		SCOPE,
	);
	const large = Array.from({ length: 6 }, (_, i) => `large-${i}`);
	const seeded = large.map((id) => f.seed("remote", id, "z".repeat(400_000)));
	expect(Buffer.byteLength(JSON.stringify({ ops: seeded }))).toBeGreaterThan(2 * 1024 * 1024);
	await f.target.connect(new AbortController().signal, relayDeadline());
	// Act: one pull page per pass, as the daemon runs them.
	const results = [];
	for (let pass = 0; pass < 4 && titles(f, "client").length < large.length; pass++)
		results.push(await syncScopedChannelOnce(f.options));
	// Assert: every pass succeeded and the pages split, so no exchange hit the route cap.
	expect(results.every((result) => result.ok)).toBe(true);
	expect(results.length).toBeGreaterThan(1);
	expect(titles(f, "client")).toEqual(large);
	expect(f.factory.failureReason()).toBeUndefined();
}, 120000);

it("does not save an outbound ACK or retry after an interrupted POST response", async () => {
	// Arrange: the remote applies the operation, but the physical relay disconnects before its reply.
	const f = await fixture();
	setReplicationCursor(
		f.client.db,
		f.remote.localDeviceId,
		{ lastApplied: "2025-01-01T00:00:00Z|initial" },
		SCOPE,
	);
	f.seed("client", "interrupted-item");
	f.control.interruptPost = true;
	await f.target.connect(new AbortController().signal, relayDeadline());
	// Act.
	const result = await syncScopedChannelOnce(f.options);
	// Assert.
	expect(result.ok).toBe(false);
	expect(titles(f, "remote")).toEqual(["interrupted-item"]);
	expect(
		getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor ?? null,
	).toBeNull();
	expect(f.factory.open).toHaveBeenCalledTimes(3);
}, 30000);

it("requires current Space membership even after relay admission and Noise authentication", async () => {
	// Arrange.
	const f = await fixture();
	f.seed("client", "unauthorized-item");
	f.remote.store.db
		.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ? AND scope_id = ?")
		.run(f.remote.peerDeviceId, SCOPE);
	await f.target.connect(new AbortController().signal, relayDeadline());
	// Act.
	const result = await syncScopedChannelOnce(f.options);
	// Assert.
	expect(result.ok).toBe(false);
	expect(titles(f, "remote")).toEqual([]);
	expect(
		getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor ?? null,
	).toBeNull();
	expect(f.factory.open).toHaveBeenCalledTimes(1);
}, 10000);

it("leaves scoped progress and outbound ACK unchanged when the relay target is offline", async () => {
	// Arrange.
	const f = await fixture();
	f.seed("client", "pending-private-item");
	const before = getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE);
	// Act.
	const result = await syncScopedChannelOnce(f.options);
	// Assert: the relay sends a bare REJECTED, so the local reason cannot say "offline".
	expect(result).toMatchObject({
		ok: false,
		error: "scoped channel exchange failed: relay_rejected",
		relayFailureReason: "relay_rejected",
	});
	expect(getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE)).toEqual(before);
	expect(
		getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor ?? null,
	).toBeNull();
	expect(titles(f, "remote")).toEqual([]);
	expect(f.factory.open).toHaveBeenCalledTimes(1);
}, 10000);

it("holds the outbound ACK and records relay_rejected when the push route is rejected", async () => {
	// Arrange: status and pull routes succeed, then the push route's ACCEPTED becomes REJECTED.
	const rule = onSourceFrame((frame) => frame.kind === "control" && frame.type === "ACCEPTED", 2, {
		type: "substitute",
		bytes: (original) => {
			const { session } = JSON.parse(original.toString()) as { session: string };
			return encodeRelayControl({ v: 1, type: "REJECTED", session, body: {} });
		},
	});
	const f = await fixture({ faultProxy: { rule } });
	setReplicationCursor(
		f.client.db,
		f.remote.localDeviceId,
		{ lastApplied: "2025-01-01T00:00:00Z|initial" },
		SCOPE,
	);
	f.seed("client", "rejected-push-item");
	await f.target.connect(new AbortController().signal, relayDeadline());
	// Act.
	const result = await syncScopedChannelOnce(f.options);
	// Assert: the push never reached the remote, so no ACK advances.
	expect(result).toMatchObject({
		ok: false,
		error: "scoped channel exchange failed: relay_rejected",
		relayFailureReason: "relay_rejected",
	});
	expect(titles(f, "remote")).toEqual([]);
	expect(
		getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor ?? null,
	).toBeNull();
	expect(
		readPeerSyncActivity(f.client.db, [f.remote.localDeviceId]).get(f.remote.localDeviceId),
	).toMatchObject({ send: { errorCode: "exchange_failed" } });
	expect(f.factory.open).toHaveBeenCalledTimes(3);
}, 30000);

it("keeps the replication cursor and records relay_frame_invalid for a truncated response DATA frame", async () => {
	// Arrange: the first DATA toward the source is the responder handshake of the status route.
	const rule = onSourceFrame((frame) => frame.kind === "data", 0, { type: "truncate", keep: 40 });
	const f = await fixture({ faultProxy: { rule } });
	f.seed("remote", "truncated-remote-item");
	f.seed("client", "truncated-client-item");
	const before = getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE);
	await f.target.connect(new AbortController().signal, relayDeadline());
	// Act.
	const result = await syncScopedChannelOnce(f.options);
	// Assert.
	expect(result).toMatchObject({ ok: false, opsIn: 0, relayFailureReason: "relay_frame_invalid" });
	expect(getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE)).toEqual(before);
	expect(
		getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor ?? null,
	).toBeNull();
	expect(titles(f, "client")).toEqual(["truncated-client-item"]);
	expect(titles(f, "remote")).toEqual(["truncated-remote-item"]);
	expect(f.factory.open).toHaveBeenCalledTimes(1);
}, 30000);

it("selects the relay when the direct listener accepts the connection but never answers the upgrade", async () => {
	// Arrange: a listener that accepts TCP and then says nothing, as a stuck or filtered peer does.
	const f = await fixture();
	const sockets: Socket[] = [];
	const silent = createServer((socket) => sockets.push(socket));
	await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
	cleanups.push(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise((resolve) => silent.close(resolve));
	});
	const { port } = silent.address() as { port: number };
	f.client.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify([`http://127.0.0.1:${port}`]), f.remote.localDeviceId);
	f.seed("remote", "silent-direct-item");
	await f.target.connect(new AbortController().signal, relayDeadline());
	// Act
	const result = await runSyncPass(f.client.db, f.remote.localDeviceId, {
		keysDir: f.remote.peerKeysDir,
		dbPath: f.options.dbPath,
		scanner: f.client.scanner,
		reachability: {
			scopeId: SCOPE,
			logicalOrigin: ORIGIN,
			relay: f.source,
			deadlineMs: performance.now() + 30000,
		},
	});
	// Assert: the timed-out upgrade counts as unreachable, so the relay carries the pull.
	expect(result).toMatchObject({ ok: true, transport: "relay", opsIn: 1 });
	expect(result.addressErrors?.[0]?.error).toContain("peer unreachable");
	expect(titles(f, "client")).toEqual(["silent-direct-item"]);
}, 30000);

it("selects the actual relay after a persisted direct address fails and completes authorized Space sync", async () => {
	// Arrange: a closed, owned loopback port produces an actual pre-authentication network failure.
	const f = await fixture();
	const direct = await storeUnreachableAddress(f);
	f.seed("remote", "selected-remote-item");
	const authored = f.seed("client", "selected-client-item");
	seedOtherSpace(f, authored);
	await f.target.connect(new AbortController().signal, relayDeadline());
	// Act: use the public selector entry and the actual client, without replacing its capability.
	const result = await runSyncPass(f.client.db, f.remote.localDeviceId, {
		keysDir: f.remote.peerKeysDir,
		dbPath: f.options.dbPath,
		scanner: f.client.scanner,
		reachability: {
			scopeId: SCOPE,
			logicalOrigin: ORIGIN,
			relay: f.source,
			deadlineMs: performance.now() + 30000,
		},
	});
	// Assert: the selected path completes both directions and persists only ordinary addresses.
	expect(result).toMatchObject({
		ok: true,
		transport: "relay",
		opsIn: 1,
		opsOut: 1,
		perScopeResults: [{ scope_id: SCOPE, ok: true, opsIn: 1, opsOut: 1, bootstrapped: true }],
	});
	expect(result.addressErrors).toHaveLength(1);
	expect(titles(f, "client")).toEqual(["selected-client-item", "selected-remote-item"]);
	expect(titles(f, "remote")).toEqual(["selected-client-item", "selected-remote-item"]);
	expect(
		f.remote.store.db
			.prepare("SELECT title FROM memory_items WHERE scope_id = 'other-space'")
			.all(),
	).toEqual([]);
	expect(
		getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor,
	).toContain("|selected-client-item-op");
	expect(persistedAddresses(f)).toEqual({
		addresses_json: JSON.stringify([direct]),
		manual_addresses_json: null,
		last_success_address: null,
	});
	expect(f.relay.runtime.counters().routes).toBe(0);
}, 30000);

it("reports failed relay selection without saving an ACK or replaying payload when both paths are offline", async () => {
	// Arrange.
	const f = await fixture();
	const direct = await storeUnreachableAddress(f);
	f.seed("client", "selected-pending-item");
	const cursor = getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE);
	// Act.
	const result = await runSyncPass(f.client.db, f.remote.localDeviceId, {
		keysDir: f.remote.peerKeysDir,
		dbPath: f.options.dbPath,
		scanner: f.client.scanner,
		reachability: {
			scopeId: SCOPE,
			logicalOrigin: ORIGIN,
			relay: f.source,
			deadlineMs: relayDeadline(),
		},
	});
	// Assert: only one source/relay admission attempt occurs and no application bytes transfer.
	expect(result).toMatchObject({
		ok: false,
		transport: "relay",
		opsIn: 0,
		opsOut: 0,
		perScopeResults: [{ scope_id: SCOPE, ok: false }],
	});
	expect(result.addressErrors).toHaveLength(1);
	expect(
		f.relay.checks
			.map(({ packet }) => decodeRelayCheckPacket(packet))
			.filter((packet) => packet.kind === "admission")
			.map((packet) => packet.value.role)
			.sort(),
	).toEqual(["relay", "source"]);
	expect(getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE)).toEqual(cursor);
	expect(
		getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor ?? null,
	).toBeNull();
	expect(titles(f, "remote")).toEqual([]);
	expect(persistedAddresses(f)).toEqual({
		addresses_json: JSON.stringify([direct]),
		manual_addresses_json: null,
		last_success_address: null,
	});
}, 10000);

it("selects direct Noise for an authorized Space pull without contacting the available relay", async () => {
	// Arrange: the peer's listener and the registered relay target are both available.
	const f = await fixture();
	f.seed("remote", "direct-noise-item");
	await f.target.connect(new AbortController().signal, relayDeadline());
	const beforeChecks = f.relay.checks.length;
	const relayWrites = observeRelayWrites();
	const direct = await ordinarySyncServer(f, { noise: true });
	// Act: use the public selector and its default executor.
	const result = await runSyncPass(f.client.db, f.remote.localDeviceId, {
		keysDir: f.remote.peerKeysDir,
		dbPath: f.options.dbPath,
		scanner: f.client.scanner,
		reachability: {
			scopeId: SCOPE,
			logicalOrigin: ORIGIN,
			relay: f.source,
			deadlineMs: relayDeadline(),
		},
	});
	// Assert: the pull ran inside the encrypted channel, and nothing reached the relay.
	expect(result).toMatchObject({ ok: true, transport: "direct", opsIn: 1 });
	expect(titles(f, "client")).toEqual(["direct-noise-item"]);
	expect(direct.requests.map((request) => new URL(request.url).pathname)).toEqual([]);
	expect(f.relay.checks).toHaveLength(beforeChecks);
	expect(relayWrites()).toBe(0);
	expect(persistedAddresses(f)).toMatchObject({
		addresses_json: JSON.stringify([direct.url]),
		last_success_address: direct.url,
	});
}, 10000);

it("carries an authorized Space pull over the relay when the direct peer offers no Noise", async () => {
	// Arrange: the direct address answers as an older build, with plaintext only.
	const f = await fixture();
	f.seed("remote", "older-peer-item");
	await f.target.connect(new AbortController().signal, relayDeadline());
	const direct = await ordinarySyncServer(f, { noise: false });
	// Act
	const result = await runSyncPass(f.client.db, f.remote.localDeviceId, {
		keysDir: f.remote.peerKeysDir,
		dbPath: f.options.dbPath,
		scanner: f.client.scanner,
		reachability: {
			scopeId: SCOPE,
			logicalOrigin: ORIGIN,
			relay: f.source,
			deadlineMs: relayDeadline(),
		},
	});
	// Assert: no plaintext sync request went to the direct address, and the relay carried the pull.
	expect(result).toMatchObject({ ok: true, transport: "relay", opsIn: 1 });
	expect(titles(f, "client")).toEqual(["older-peer-item"]);
	expect(
		direct.requests.filter((request) => new URL(request.url).pathname !== "/v1/noise"),
	).toEqual([]);
}, 10000);

it("selects plaintext ordinary HTTP for an older peer when sync_allow_legacy_plaintext is on", async () => {
	// Arrange: ordinary HTTP and the registered relay target are both available with real identities.
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", "1");
	const f = await fixture();
	f.seed("remote", "ordinary-direct-item");
	await f.target.connect(new AbortController().signal, relayDeadline());
	const beforeChecks = f.relay.checks.length;
	const relayWrites = observeRelayWrites();
	const direct = await ordinarySyncServer(f, { noise: false, legacy: true });
	// Act: use the public selector and its normal HTTP executor without replacing any capability.
	const result = await runSyncPass(f.client.db, f.remote.localDeviceId, {
		keysDir: f.remote.peerKeysDir,
		dbPath: f.options.dbPath,
		scanner: f.client.scanner,
		reachability: {
			scopeId: SCOPE,
			logicalOrigin: ORIGIN,
			relay: f.source,
			deadlineMs: relayDeadline(),
		},
	});
	// Assert: legacy direct scope behavior pulls the authorized memory and uses both signature versions.
	expect(result).toMatchObject({ ok: true, transport: "direct", opsIn: 1 });
	expect(titles(f, "client")).toEqual(["ordinary-direct-item"]);
	expect(direct.requests.some((request) => new URL(request.url).pathname === "/v1/status")).toBe(
		true,
	);
	for (const request of direct.requests.filter(
		(request) => new URL(request.url).pathname !== "/v1/noise",
	)) {
		expect(request.headers.get("x-opencode-signature")).toBeTruthy();
		expect(request.headers.get("x-codemem-signature")).toBeTruthy();
		expect(request.headers.get("x-codemem-recipient")).toBe(f.remote.localDeviceId);
	}
	expect(f.relay.checks).toHaveLength(beforeChecks);
	expect(relayWrites()).toBe(0);
	expect(f.relay.runtime.counters()).toMatchObject({ sockets: 1, routes: 0, queuedBytes: 0 });
	expect(persistedAddresses(f)).toMatchObject({
		addresses_json: JSON.stringify([direct.url]),
		last_success_address: direct.url,
	});
}, 10000);
