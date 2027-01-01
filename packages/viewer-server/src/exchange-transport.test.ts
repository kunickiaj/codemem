import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import {
	getMaintenanceJob,
	type MemoryStore,
	type ReplicationOp,
	recordAccessCleanupOp,
	VECTOR_MODEL_MIGRATION_JOB,
} from "@codemem/core";
import {
	createExchangeServer,
	DIRECT_NOISE_LOGICAL_ORIGIN,
	type ExchangeServer,
	exchangeSendOver,
	RELAY_LOGICAL_ORIGIN,
} from "@codemem/core/internal/relay-runtime";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { directNoiseConnectionFactory } from "../../core/src/direct-noise-client.js";
import { newExchangeMemory, runExchangePass } from "../../core/src/exchange-pass.js";
import type { ExchangeSend } from "../../core/src/exchange-pass-link.js";
import { readPairingInstanceId } from "../../core/src/pairing-instance.js";
import { simulatedRelayPairPacing } from "../../core/src/relay-pair-pacing-test-fixtures.js";
import {
	relayClientFixture,
	relayDeadline,
} from "../../core/src/relay-peer-client-test-fixtures.js";
import { setReplicationCursor } from "../../core/src/sync-replication.js";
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

/**
 * Both sides have read one change of the other, as after an upgrade. Without such a position a
 * pass only reports that the Space has to be read again.
 */
function readBefore(f: Awaited<ReturnType<typeof passFixture>>): void {
	for (const [reader, writer, side] of [
		[f.client, f.remote.store, "remote"],
		[f.remote.store, f.client, "client"],
	] as const) {
		// Its entry sorts before the ones that a test adds, which have the same time.
		const op = f.seed(side, `0 before, ${side}`);
		const at = writer.db
			.prepare("SELECT created_at FROM replication_ops WHERE op_id = ?")
			.pluck()
			.get(op.op_id) as string;
		const writerId = side === "remote" ? f.remote.localDeviceId : f.remote.peerDeviceId;
		setReplicationCursor(reader.db, writerId, { lastApplied: `${at}|${op.op_id}` }, SCOPE);
	}
}

/** Device A calls, device B answers, and both are members of one Space. */
async function twoDevices() {
	const f = await passFixture();
	cleanups.push(f.cleanup);
	// Before the answering side starts its exchange, as after an upgrade. A later write to these
	// positions would look like an older release's.
	readBefore(f);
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

async function directSend(f: Devices, exchange?: ExchangeServer): Promise<ExchangeSend> {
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
	return exchangeSendOver(factory, DIRECT_NOISE_LOGICAL_ORIGIN);
}

/**
 * B answers through the Viewer's own relay clients, on a real local relay. Each pass needs a new one,
 * because the relay admits only as many requests at once as one pass makes.
 */
async function relaySend(f: Devices): Promise<ExchangeSend> {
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
	return exchangeSendOver(factory, RELAY_LOGICAL_ORIGIN);
}

const TRANSPORTS = [
	{ transport: "direct", direct: true, sender: (f: Devices) => directSend(f, f.exchange) },
	{ transport: "relay", direct: false, sender: relaySend },
];

function pass(f: Devices, send: ExchangeSend) {
	return runExchangePass({
		db: f.client.db,
		localDeviceId: f.remote.peerDeviceId,
		localPublicKey: f.remote.peerPublicKey,
		peer: { deviceId: f.remote.localDeviceId, publicKey: f.remote.localPublicKey },
		send,
		memory: newExchangeMemory(),
		keysDir: f.remote.peerKeysDir,
		scanner: f.client.scanner,
	});
}

const titlesOn = (f: Devices, side: "client" | "remote") =>
	(side === "client" ? f.client : f.remote.store).db
		.prepare("SELECT title FROM memory_items WHERE scope_id = ? ORDER BY title")
		.pluck()
		.all(SCOPE);

/**
 * The author takes a delivered memory out of the Space and tells one device to remove its copy. The
 * Space's log has no deletion, so only the notice can remove it.
 */
function takeBack(author: MemoryStore, memory: ReplicationOp, targetPeerDeviceId: string): void {
	author.db
		.prepare("UPDATE memory_items SET scope_id = 'local-default' WHERE import_key = ?")
		.run(memory.entity_id);
	recordAccessCleanupOp(author.db, {
		importKey: memory.entity_id,
		deviceId: memory.device_id,
		cleanupScopeId: SCOPE,
		targetPeerDeviceId,
		clockRev: memory.clock_rev + 1,
		clockUpdatedAt: new Date().toISOString(),
	});
}

/** Asks for rows of other devices, which only a direct connection may get. */
function askForOthersRows(f: Devices, send: ExchangeSend) {
	const request = {
		space: SCOPE,
		attempt: 1,
		pairing_instance_id: readPairingInstanceId(f.client.db, f.remote.localDeviceId),
		snapshot: { mark: "mark", page: "page", others: true },
	};
	return send("read", new TextEncoder().encode(JSON.stringify(request)));
}

describe.each(TRANSPORTS)("the exchange over $transport", ({ direct, sender }) => {
	it("syncs a Space both ways, with the peer as the channel proved it", async () => {
		// Arrange.
		const f = await twoDevices();
		f.seed("client", "from A");
		f.seed("remote", "from B");
		const send = await sender(f);
		// Act.
		const result = await pass(f, send);
		// Assert.
		expect(result.ended).toBeNull();
		// Each side lacks the other's earlier memory, which its position says it has read.
		expect(titlesOn(f, "client")).toEqual(["0 before, client", "from A", "from B"]);
		expect(titlesOn(f, "remote")).toEqual(["0 before, remote", "from A", "from B"]);
		const peers = f.exchange.mock.calls.map(([peer]) => peer);
		expect(peers.length).toBeGreaterThan(1);
		for (const peer of peers)
			expect(peer).toEqual({
				deviceId: f.remote.peerDeviceId,
				publicKey: f.remote.peerPublicKey.trim(),
				direct,
			});
		await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(peers.length));
	}, 60_000);

	it("removes the copies that cleanup notices of both sides name", async () => {
		// Arrange.
		const f = await twoDevices();
		const fromA = f.seed("client", "from A");
		const fromB = f.seed("remote", "from B");
		await pass(f, await sender(f));
		const delivered = [titlesOn(f, "client"), titlesOn(f, "remote")];
		takeBack(f.client, fromA, f.remote.localDeviceId);
		takeBack(f.remote.store, fromB, f.remote.peerDeviceId);
		// Act.
		const result = await pass(f, await sender(f));
		// Assert.
		expect(delivered).toEqual([
			["0 before, client", "from A", "from B"],
			["0 before, remote", "from A", "from B"],
		]);
		expect(result).toMatchObject({ ended: null, notices: "done" });
		expect(titlesOn(f, "client")).toEqual(["0 before, client"]);
		expect(titlesOn(f, "remote")).toEqual(["0 before, remote"]);
	}, 60_000);

	// Removing a Team or a device from a Space ends the memberships of the devices it took out.
	it.each([
		// A device that learns of its own removal gives back what it received.
		["the removed device", "client", ["0 before, client", "from A", "late from A"]],
		["the other device", "remote", ["0 before, client", "from A", "from B", "late from A"]],
	] as const)(
		"delivers nothing more once %s knows of a removal",
		async (_who, side, kept) => {
			// Arrange.
			const f = await twoDevices();
			f.seed("client", "from A");
			f.seed("remote", "from B");
			await pass(f, await sender(f));
			f.seed("client", "late from A");
			f.seed("remote", "late from B");
			const knows = side === "client" ? f.client : f.remote.store;
			const { changes } = knows.db
				.prepare(
					"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
				)
				.run(SCOPE, f.remote.peerDeviceId);
			// Act.
			await pass(f, await sender(f));
			// Assert.
			expect(changes).toBe(1);
			expect(titlesOn(f, "client")).toEqual(kept);
			expect(titlesOn(f, "remote")).toEqual([
				"0 before, remote",
				"from A",
				"from B",
				"late from B",
			]);
		},
		60_000,
	);

	it("writes no request that is held back once its connection is open", async () => {
		// Arrange.
		const f = await twoDevices();
		const send = await sender(f);
		const hold = () => {
			throw new Error("held back");
		};
		// Act.
		const reply = send("authorize", new TextEncoder().encode('{"spaces":[]}'), undefined, hold);
		// Assert.
		await expect(reply).rejects.toThrow();
		expect(f.exchange).not.toHaveBeenCalled();
	});

	it("gives rows of other devices only to a direct peer", async () => {
		// Arrange.
		const f = await twoDevices();
		f.seed("remote", "from B");
		const send = await sender(f);
		// Act.
		const reply = await askForOthersRows(f, send);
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
		const reply = await send("authorize", new TextEncoder().encode('{"spaces":[]}'));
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
		const reply = send("authorize", new TextEncoder().encode("{}"), gone.signal);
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

	it("frees the device's turn when noting the search work fails", async () => {
		// Arrange.
		const f = await twoDevices();
		let failing = true;
		const dispatch = createSyncChannelDispatcher({
			storeFactory: () => {
				if (failing) throw new Error("store unavailable");
				return f.remote.storeFactory();
			},
			exchange: (async (...request: Parameters<ExchangeServer>) => ({
				...(await f.exchange(...request)),
				upsertMemoryIds: failing ? [1] : [],
			})) as ExchangeServer,
		});
		const target = "/v3/exchange/authorize";
		const ask = () =>
			dispatch({
				method: "POST",
				headers: {},
				bodyBytes: new TextEncoder().encode('{"spaces":[]}'),
				peerPin: f.remote.peerPin,
				peerDeviceId: f.remote.peerDeviceId,
				signal: new AbortController().signal,
				target,
				url: `${RELAY_LOGICAL_ORIGIN}${target}`,
			});
		// Act.
		const first = await ask();
		failing = false;
		const second = await ask();
		// Assert.
		expect(first.status).toBe(500);
		expect(f.release).toHaveBeenCalledTimes(1);
		expect(new TextDecoder().decode(second.bodyBytes)).not.toContain("later");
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
