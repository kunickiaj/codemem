import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { getMaintenanceJob, VECTOR_MODEL_MIGRATION_JOB } from "@codemem/core";
import {
	createExchangeServer,
	DIRECT_NOISE_LOGICAL_ORIGIN,
	EXCHANGE_PATH_PREFIX,
	type ExchangeReply,
	type ExchangeServer,
	RELAY_LOGICAL_ORIGIN,
} from "@codemem/core/internal/relay-runtime";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { directNoiseConnectionFactory } from "../../core/src/direct-noise-client.js";
import { readPairingInstanceId } from "../../core/src/pairing-instance.js";
import {
	createPeerHttpExecutor,
	type PeerHttpConnectionFactory,
} from "../../core/src/peer-http-client.js";
import { simulatedRelayPairPacing } from "../../core/src/relay-pair-pacing-test-fixtures.js";
import {
	relayClientFixture,
	relayDeadline,
} from "../../core/src/relay-peer-client-test-fixtures.js";
import { createViewerRelayReachability } from "./relay-reachability.js";
import { COORDINATOR, identity, resolver } from "./relay-reachability-test-fixtures.js";
import { createSyncApp } from "./sync-app.js";
import { createSyncChannelDispatcher } from "./sync-channel-dispatch.js";
import { SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";
import { createGuardedSyncServer } from "./sync-listener-guard.js";

vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

/** Device A calls, device B answers, and both are members of one Space. */
async function twoDevices() {
	const f = await passFixture();
	cleanups.push(f.cleanup);
	const serverKeys = join(dirname(f.remote.peerKeysDir), "local-keys");
	const server = createExchangeServer({
		db: f.remote.store.db,
		localDeviceId: f.remote.localDeviceId,
		localPublicKey: f.remote.localPublicKey,
		keysDir: serverKeys,
		scanner: f.remote.store.scanner,
	});
	const release = vi.fn();
	// The channel awaits the handler, so this may answer now or later.
	const exchange = vi.fn(async (...request: Parameters<ExchangeServer>) => {
		const answer = await server(...request);
		return {
			...answer,
			release: () => {
				answer.release?.();
				release();
			},
		};
	}) as unknown as Mock<ExchangeServer>;
	return { ...f, serverKeys, exchange, release };
}

type Devices = Awaited<ReturnType<typeof twoDevices>>;

type Send = (kind: string, body: unknown, signal?: AbortSignal) => Promise<ExchangeReply>;

const sendOver =
	(factory: PeerHttpConnectionFactory, origin: string): Send =>
	async (kind, body, signal) => {
		const execute = createPeerHttpExecutor({ factory, signal });
		const url = `${origin}${EXCHANGE_PATH_PREFIX}${kind}`;
		const bodyBytes = new TextEncoder().encode(JSON.stringify(body));
		const [status, payload] = await execute("POST", url, { bodyBytes });
		return { status, body: payload ?? {} };
	};

async function directSend(f: Devices, exchange?: ExchangeServer): Promise<Send> {
	const app = createSyncApp({ storeFactory: f.remote.storeFactory });
	const createServer = createGuardedSyncServer({
		directNoise: { storeFactory: f.remote.storeFactory, keysDir: f.serverKeys, exchange },
	});
	const listener = await new Promise<ReturnType<typeof serve>>((resolve) => {
		const started = serve({ hostname: "127.0.0.1", port: 0, createServer, fetch: app.fetch }, () =>
			resolve(started),
		);
	});
	cleanups.push(() => new Promise((resolve) => listener.close(resolve)));
	const factory = directNoiseConnectionFactory({
		db: f.client.db,
		host: "127.0.0.1",
		port: (listener.address() as AddressInfo).port,
		localDeviceId: f.remote.peerDeviceId,
		peerDeviceId: f.remote.localDeviceId,
		keysDir: f.remote.peerKeysDir,
		dbPath: f.options.dbPath,
		expectedPin: f.remote.localPublicKey.trim(),
	});
	return sendOver(factory, DIRECT_NOISE_LOGICAL_ORIGIN);
}

/** B answers through the Viewer's own relay clients, on a real local relay. */
async function relaySend(f: Devices): Promise<Send> {
	const clock = simulatedRelayPairPacing();
	const relay = await relayClientFixture(
		{
			source: identity(f.remote.peerKeysDir, f.remote.peerPublicKey),
			target: identity(f.serverKeys, f.remote.localPublicKey),
		},
		{ source: f.remote.peerDeviceId, target: f.remote.localDeviceId },
		{ simulatedPairPacing: clock },
	);
	cleanups.push(() => relay.dispose());
	const groupId = relay.namespace.groupId;
	const answering = createViewerRelayReachability({
		store: f.remote.store,
		keysDir: f.serverKeys,
		config: {
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_groups: [groupId],
			sync_relay_enabled: true,
		},
		allowLoopback: true,
		resolveGroup: resolver({ [groupId]: relay }),
		pairPacingByGroup: new Map([[groupId, clock.pairPacing]]),
		exchange: f.exchange,
	});
	if (!answering) throw new Error("Relay reachability not configured");
	cleanups.push(() => answering.close());
	await answering.refresh();
	const [target] = answering.reachability.clients?.() ?? [];
	if (!target) throw new Error("No relay client");
	await target.connect(new AbortController().signal, relayDeadline());
	const factory = relay.client("source").factory(f.remote.localDeviceId, f.remote.localPublicKey);
	return sendOver(factory, RELAY_LOGICAL_ORIGIN);
}

const TRANSPORTS = [
	{ transport: "direct", direct: true, sender: (f: Devices) => directSend(f, f.exchange) },
	{ transport: "relay", direct: false, sender: relaySend },
];

const about = (f: Devices) => ({
	space: SCOPE,
	attempt: 1,
	pairing_instance_id: readPairingInstanceId(f.client.db, f.remote.localDeviceId),
});

/** Asks for the changes after B's first one, as with a position of an earlier release. */
function askForChanges(f: Devices, send: Send) {
	const first = f.seed("remote", "0 before");
	const at = f.remote.store.db
		.prepare("SELECT created_at FROM replication_ops WHERE op_id = ?")
		.pluck()
		.get(first.op_id) as string;
	f.seed("remote", "from B");
	return send("read", { ...about(f), older_cursor: `${at}|${first.op_id}` });
}

describe.each(TRANSPORTS)("the exchange over $transport", ({ direct, sender }) => {
	it("answers with a Space's changes, for the peer as the channel proved it", async () => {
		// Arrange.
		const f = await twoDevices();
		const send = await sender(f);
		// Act.
		const reply = await askForChanges(f, send);
		// Assert.
		expect(reply).toMatchObject({ status: 200, body: { answer: "page", space: SCOPE } });
		expect(JSON.stringify(reply.body.ops)).toContain("from B");
		expect(f.exchange.mock.calls.map(([peer]) => peer)).toEqual([
			{ deviceId: f.remote.peerDeviceId, publicKey: f.remote.peerPublicKey.trim(), direct },
		]);
		await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(1));
	}, 60_000);

	it("gives rows of other devices only to a direct peer", async () => {
		// Arrange.
		const f = await twoDevices();
		const send = await sender(f);
		// Act.
		const reply = await send("read", {
			...about(f),
			snapshot: { mark: "mark", page: "page", others: true },
		});
		// Assert.
		expect(reply.status).toBe(200);
		expect(reply.body.answer === "no").toBe(!direct);
	}, 60_000);
});

describe("the exchange on a channel", () => {
	it("doesn't exist on a listener that was given none", async () => {
		// Arrange.
		const f = await twoDevices();
		const send = await directSend(f);
		// Act.
		const reply = await send("authorize", { spaces: [] });
		// Assert.
		expect(reply.status).toBe(404);
		expect(f.exchange).not.toHaveBeenCalled();
	});

	it("frees an answer's slot when the caller is gone before it is written", async () => {
		// Arrange.
		const f = await twoDevices();
		const gone = new AbortController();
		const answered = Promise.withResolvers<void>();
		const release = vi.fn();
		const slow = async () => {
			gone.abort();
			await answered.promise;
			return { status: 200, body: {}, release };
		};
		const send = await directSend(f, slow as unknown as ExchangeServer);
		// Act.
		const reply = send("authorize", {}, gone.signal);
		await expect(reply).rejects.toThrow();
		answered.resolve();
		// Assert.
		await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
	});

	it("notes the search work for what an answer stored and removed", async () => {
		// Arrange.
		const f = await twoDevices();
		const answered = { status: 200, body: {}, upsertMemoryIds: [1], deletedMemoryIds: [2] };
		const dispatch = createSyncChannelDispatcher({
			storeFactory: f.remote.storeFactory,
			exchange: async () => answered,
		});
		const target = "/v3/exchange/notices";
		// Act.
		await dispatch({
			method: "POST",
			headers: {},
			bodyBytes: new TextEncoder().encode("{}"),
			peerPin: f.remote.peerPin,
			peerDeviceId: f.remote.peerDeviceId,
			signal: new AbortController().signal,
			target,
			url: `${RELAY_LOGICAL_ORIGIN}${target}`,
		});
		// Assert.
		const job = getMaintenanceJob(f.remote.store.db, VECTOR_MODEL_MIGRATION_JOB);
		expect(job?.metadata).toMatchObject({
			pending_upsert_memory_ids: [1],
			pending_delete_memory_ids: [2],
		});
	});

	it.each([
		["a request without the admitted device", { peerDeviceId: undefined }, 401],
		["another method", { method: "GET" as const }, 404],
		["a query", { target: "/v3/exchange/authorize?direct=1" }, 404],
	])("refuses %s", async (_name, change, status) => {
		// Arrange.
		const f = await twoDevices();
		const dispatch = createSyncChannelDispatcher({
			storeFactory: f.remote.storeFactory,
			exchange: f.exchange,
		});
		const target = change.target ?? "/v3/exchange/authorize";
		// Act.
		const response = await dispatch({
			method: "POST",
			headers: {},
			bodyBytes: new TextEncoder().encode('{"spaces":[]}'),
			peerPin: f.remote.peerPin,
			peerDeviceId: f.remote.peerDeviceId,
			signal: new AbortController().signal,
			...change,
			target,
			url: `${RELAY_LOGICAL_ORIGIN}${target}`,
		});
		// Assert.
		expect(response.status).toBe(status);
		expect(f.exchange).not.toHaveBeenCalled();
	});
});
