/**
 * The harness's network: the built-in coordinator over HTTP on loopback, and one TCP wire in front
 * of each device's sync listener. Devices advertise the wire's address, so the driver can cut a
 * connection after a number of bytes. The wires carry Noise ciphertext and read none of it.
 *
 * Started by `harness.ts`, which passes a CoordinatorSpec as the only argument.
 */
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { serve } from "@hono/node-server";
import { createBetterSqliteCoordinatorApp } from "../../../core/src/better-sqlite-coordinator-runtime.js";
import { serveChannel } from "./process-channel.js";
import { installProcessClock } from "./process-clock.js";
import type { CoordinatorCommand, CoordinatorOpened, CoordinatorSpec } from "./protocol.js";

interface Wire {
	server: Server;
	port: number;
	/** The device's own listener, or null while it is stopped. */
	target: number | null;
	/** How many more bytes cross this wire before it cuts every connection, or null for no limit. */
	allowance: number | null;
	sockets: Set<Socket>;
}

const spec = JSON.parse(process.argv[2] ?? "") as CoordinatorSpec;
installProcessClock({ at: spec.at, seed: 1 });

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

/** A wire refuses connections while its device is stopped, and while it has nothing left to carry. */
async function updateWire(wire: Wire): Promise<void> {
	const open = wire.target !== null && wire.allowance !== 0;
	if (open && !wire.server.listening) await listen(wire.server, wire.port);
	if (!open) {
		wire.server.close();
		cutAll(wire);
	}
}

function openCoordinator(): Promise<number> {
	const app = createBetterSqliteCoordinatorApp({
		dbPath: spec.dbPath,
		runtime: { adminSecret: () => spec.adminSecret, now: () => new Date().toISOString() },
	});
	return new Promise((resolve) => {
		const port = spec.ports?.port ?? 0;
		serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info) => resolve(info.port));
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
	for (const device of spec.devices) {
		const wire = await openWire(spec.ports?.wirePorts[device] ?? 0);
		wires.set(device, wire);
		wirePorts[device] = wire.port;
	}
	return { port: await openCoordinator(), wirePorts };
}

await serveChannel<CoordinatorCommand>((command) => {
	switch (command.do) {
		case "open":
			return open();
		case "clock":
			return;
		case "route":
			wireFor(command.device).target = command.port;
			return updateWire(wireFor(command.device));
		case "allow":
			wireFor(command.device).allowance = command.bytes;
			return updateWire(wireFor(command.device));
	}
});
process.exit(0);
