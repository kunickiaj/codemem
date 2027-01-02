import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { type Mock, vi } from "vitest";
import { createExchangeServer, type ExchangeServer } from "../../core/src/exchange-serve.js";
import {
	type SimulatedRelayPairPacing,
	simulatedRelayPairPacing,
} from "../../core/src/relay-pair-pacing-test-fixtures.js";
import {
	relayClientFixture,
	relayDeadline,
} from "../../core/src/relay-peer-client-test-fixtures.js";
import { setReplicationCursor } from "../../core/src/sync-replication.js";
import { createViewerRelayReachability } from "./relay-reachability.js";
import { COORDINATOR, identity, resolver } from "./relay-reachability-test-fixtures.js";
import { createSyncApp } from "./sync-app.js";
import { SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";
import { createGuardedSyncServer } from "./sync-listener-guard.js";

/** What a test leaves open. Each file runs them after each test. */
export const cleanups: (() => unknown)[] = [];

export async function runCleanups(): Promise<void> {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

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
export type Devices = Awaited<ReturnType<typeof passFixture>> & {
	serverKeys: string;
	exchange: Mock<ExchangeServer>;
	release: Mock<() => void>;
};

/** With `positions` off, neither side has read anything of the other, as for a new pairing. */
export async function twoDevices({ positions = true } = {}): Promise<Devices> {
	const f = await passFixture();
	cleanups.push(f.cleanup);
	// Before the answering side starts its exchange, as after an upgrade. A later write to these
	// positions would look like an older release's.
	if (positions) readBefore(f);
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

/** B's sync listener on a loopback port, which answers the exchange with `exchange`. */
export async function listen(f: Devices, exchange?: ExchangeServer): Promise<number> {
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
	return (listener.address() as AddressInfo).port;
}

/**
 * B answers through the Viewer's own relay clients, on a real local relay. Returns A's relay
 * client. With `connected` off, B never reaches the relay. `clock` paces the connections.
 */
export async function answerOverRelay(
	f: Devices,
	{
		connected = true,
		clock = simulatedRelayPairPacing(),
		onAnswering,
	}: {
		connected?: boolean;
		clock?: SimulatedRelayPairPacing;
		/** Gets the other device's client, for a test that takes it offline. */
		onAnswering?: (target: { close(): Promise<void> }) => void;
	} = {},
) {
	const relay = await relayClientFixture(
		{
			source: identity(f.remote.peerKeysDir, f.remote.peerPublicKey),
			target: identity(f.serverKeys, f.remote.localPublicKey),
		},
		{ source: f.remote.peerDeviceId, target: f.remote.localDeviceId },
		// A current coordinator admits far more than the connections that the pacing leaves.
		{ simulatedPairPacing: clock, admissionRatePerMinute: 60 },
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
	onAnswering?.(target);
	if (connected) await target.connect(new AbortController().signal, relayDeadline());
	return relay.client("source");
}
