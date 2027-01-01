/**
 * The harness's network: the built-in coordinator and its relay over HTTP on loopback, and one TCP
 * wire in front of the coordinator and of each device's sync listener. Devices know only the wires'
 * addresses, so the driver can cut a connection after a number of bytes. A wire reads nothing.
 *
 * Started by `harness.ts`, which passes a CoordinatorSpec as the only argument.
 */
import type { Server as HttpServer } from "node:http";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { serve } from "@hono/node-server";
import { createBetterSqliteCoordinatorApp } from "../../../core/src/better-sqlite-coordinator-runtime.js";
import {
	RELAY_ADMISSION_PATH,
	type RelayGroupClientConfig,
} from "../../../core/src/relay-client-config.js";
import { serveChannel } from "./process-channel.js";
import { installProcessClock } from "./process-clock.js";
import {
	COORDINATOR_WIRE,
	type CoordinatorCommand,
	type CoordinatorOpened,
	type CoordinatorSpec,
} from "./protocol.js";
import {
	installDatabaseClock,
	openRelay,
	type RelayHost,
	relayAdmission,
	relayClientConfig,
} from "./relay-host.js";

interface Wire {
	server: Server;
	port: number;
	/** The listener behind it, or null while its device is stopped. */
	target: number | null;
	/** How many more bytes cross this wire before it cuts every connection, or null for no limit. */
	allowance: number | null;
	sockets: Set<Socket>;
}

const spec = JSON.parse(process.argv[2] ?? "") as CoordinatorSpec;
installProcessClock({ at: spec.at, seed: 1 });
installDatabaseClock();
let relayHost: RelayHost | null = null;

function cutAll(wire: Wire): void {
	for (const socket of wire.sockets) socket.destroy();
	wire.sockets.clear();
}

/** Forwards one direction. The bytes that fit the allowance arrive, then the connection ends. */
function forward(wire: Wire, from: Socket, to: Socket): void {
	from.on("data", (bytes: Buffer) => {
		if (wire.allowance === null) return void to.write(bytes);
		const passed = bytes.subarray(0, wire.allowance);
		wire.allowance -= passed.length;
		if (wire.allowance > 0) return void to.write(passed);
		// An `end` delivers what was already written, which `cutAll` alone would discard.
		from.destroy();
		to.end(passed, () => cutAll(wire));
		wire.server.close();
	});
}

function accept(wire: Wire, incoming: Socket): void {
	if (wire.target === null) return void incoming.destroy();
	const outgoing = connect(wire.target, "127.0.0.1");
	for (const [socket, other] of [
		[incoming, outgoing],
		[outgoing, incoming],
	] as const) {
		wire.sockets.add(socket);
		socket.setNoDelay(true);
		socket.on("error", () => other.destroy());
		socket.on("end", () => other.end());
		socket.on("close", () => {
			wire.sockets.delete(socket);
			other.end();
		});
		forward(wire, socket, other);
	}
}

function listen(server: Server, port: number): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
	});
}

async function openWire(port: number): Promise<Wire> {
	const server = createServer((socket) => accept(wire, socket));
	const wire: Wire = { server, port: 0, target: null, allowance: null, sockets: new Set() };
	wire.port = await listen(server, port);
	return wire;
}

/** A wire refuses connections while nothing listens behind it, and while it has nothing left to carry. */
async function updateWire(wire: Wire): Promise<void> {
	const open = wire.target !== null && wire.allowance !== 0;
	if (open && !wire.server.listening) await listen(wire.server, wire.port);
	if (!open) {
		wire.server.close();
		cutAll(wire);
	}
}

async function openCoordinator(relay: RelayGroupClientConfig): Promise<number> {
	const app = createBetterSqliteCoordinatorApp({
		dbPath: spec.dbPath,
		runtime: { adminSecret: () => spec.adminSecret, now: () => new Date().toISOString() },
		relayAdmission: relayAdmission(relay),
	});
	const { dbPath } = spec;
	return new Promise((resolve) => {
		const fetch = (request: Request) => {
			if (new URL(request.url).pathname === RELAY_ADMISSION_PATH) relayHost?.refillDevices();
			return app.fetch(request);
		};
		const server = serve({ fetch, hostname: "127.0.0.1", port: 0 }, ({ port }) => {
			relayHost = openRelay(server as HttpServer, { dbPath, port, config: relay });
			resolve(port);
		});
	});
}

const wires = new Map<string, Wire>();

function wireFor(device: string): Wire {
	const wire = wires.get(device);
	if (!wire) throw new Error(`No wire for ${device}`);
	return wire;
}

async function open(): Promise<CoordinatorOpened> {
	const wirePorts: Record<string, number> = {};
	for (const name of [COORDINATOR_WIRE, ...spec.devices]) {
		const wire = await openWire(spec.ports?.wirePorts[name] ?? 0);
		wires.set(name, wire);
		wirePorts[name] = wire.port;
	}
	const coordinator = wireFor(COORDINATOR_WIRE);
	const relay = relayClientConfig(coordinator.port, spec.group);
	coordinator.target = await openCoordinator(relay);
	return { port: coordinator.target, wirePorts, relay };
}

await serveChannel<CoordinatorCommand>((command) => {
	switch (command.do) {
		case "open":
			return open();
		case "clock":
			return relayHost?.reportHealthy();
		case "route":
			wireFor(command.device).target = command.port;
			return updateWire(wireFor(command.device));
		case "allow":
			wireFor(command.device).allowance = command.bytes;
			return updateWire(wireFor(command.device));
	}
});
process.exit(0);
