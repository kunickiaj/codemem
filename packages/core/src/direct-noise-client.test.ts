import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import {
	DirectNoiseBusy,
	DirectNoiseNotOffered,
	DirectNoiseRejected,
	DirectNoiseUnreachable,
	directNoiseConnectionFactory,
} from "./direct-noise-client.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	ensureDeviceIdentity,
	generateKeypair,
	loadPublicKey,
	resolveKeyPaths,
} from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("does not dial when the pin it must prove is no longer the current pin", async () => {
	const db = new Database(":memory:");
	cleanups.push(() => db.close());
	initTestSchema(db);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, public_key, created_at) VALUES ('peer', ?, 'key-b', '2026-01-01T00:00:00Z')",
	).run(fingerprintPublicKey("key-b"));
	let connections = 0;
	const server = net.createServer((socket) => {
		connections += 1;
		socket.destroy();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
	const factory = directNoiseConnectionFactory({
		db,
		host: "127.0.0.1",
		port: (server.address() as net.AddressInfo).port,
		localDeviceId: "local",
		peerDeviceId: "peer",
		expectedPin: "key-a",
	});

	await expect(
		factory.open({ signal: new AbortController().signal, deadlineMs: performance.now() + 5_000 }),
	).rejects.toThrow(/peer key changed before dialing/);

	expect(connections).toBe(0);
});

it("closes the socket when a listener never answers the upgrade before the deadline", async () => {
	const db = new Database(":memory:");
	cleanups.push(() => db.close());
	initTestSchema(db);
	const keysDir = mkdtempSync(join(tmpdir(), "codemem-direct-noise-hang-"));
	cleanups.push(() => rmSync(keysDir, { recursive: true, force: true }));
	const [localDeviceId] = ensureDeviceIdentity(db, { keysDir });
	const peerKeysDir = join(keysDir, "peer");
	mkdirSync(peerKeysDir);
	generateKeypair(...resolveKeyPaths(peerKeysDir));
	const peerKey = loadPublicKey(peerKeysDir) ?? "";
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, public_key, created_at) VALUES ('peer', ?, ?, '2026-01-01T00:00:00Z')",
	).run(fingerprintPublicKey(peerKey), peerKey);
	// Accepts the connection, reads the upgrade, and never answers.
	let closedByClient: () => void = () => {};
	const clientClosed = new Promise<void>((resolve) => {
		closedByClient = resolve;
	});
	const server = net.createServer((socket) => {
		// Reading lets the server see the client's end of the connection.
		socket.resume();
		socket.once("close", () => closedByClient());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
	const controller = new AbortController();
	const factory = directNoiseConnectionFactory({
		db,
		host: "127.0.0.1",
		port: (server.address() as net.AddressInfo).port,
		localDeviceId,
		peerDeviceId: "peer",
		keysDir,
		expectedPin: peerKey,
	});

	const opening = factory.open({
		signal: controller.signal,
		deadlineMs: performance.now() + 5_000,
	});
	setTimeout(() => controller.abort(), 50);

	// No answer reads as unreachable, which the reachability pass may follow with the relay.
	await expect(opening).rejects.toBeInstanceOf(DirectNoiseUnreachable);
	await expect(opening).rejects.toThrow(
		"peer unreachable (the encrypted connection upgrade got no answer in time)",
	);
	await clientClosed;
});

/** A listener that answers every upgrade with one fixed response head, closes at once, or only reports it. */
async function answering(
	head: string | string[] | "close at once" | ((socket: net.Socket) => void),
	extra: { firstContact?: boolean } = {},
) {
	const db = new Database(":memory:");
	cleanups.push(() => db.close());
	initTestSchema(db);
	const keysDir = mkdtempSync(join(tmpdir(), "codemem-direct-noise-client-"));
	cleanups.push(() => rmSync(keysDir, { recursive: true, force: true }));
	const [localDeviceId] = ensureDeviceIdentity(db, { keysDir });
	const peerKeysDir = join(keysDir, "peer");
	mkdirSync(peerKeysDir);
	generateKeypair(...resolveKeyPaths(peerKeysDir));
	const peerKey = loadPublicKey(peerKeysDir) ?? "";
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, public_key, created_at) VALUES ('peer', ?, ?, '2026-01-01T00:00:00Z')",
	).run(fingerprintPublicKey(peerKey), peerKey);
	const server = net.createServer((socket) => {
		if (head === "close at once") socket.destroy();
		else if (typeof head === "function") socket.once("data", () => head(socket));
		else if (Array.isArray(head)) socket.once("data", () => void writeFragments(socket, head));
		else socket.once("data", () => socket.end(head));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
	return directNoiseConnectionFactory({
		db,
		host: "127.0.0.1",
		port: (server.address() as net.AddressInfo).port,
		localDeviceId,
		peerDeviceId: "peer",
		keysDir,
		expectedPin: peerKey,
		...extra,
	});
}

/** Writes each fragment in its own turn, so the client sees them separately. */
async function writeFragments(socket: net.Socket, fragments: string[]) {
	for (const fragment of fragments) {
		socket.write(fragment);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	socket.end();
}

const open = (factory: Awaited<ReturnType<typeof answering>>) =>
	factory.open({ signal: new AbortController().signal, deadlineMs: performance.now() + 5_000 });

it.each([
	[
		"503",
		"HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nContent-Length: 0\r\n\r\n",
		503,
		2,
	],
	["429", "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n", 429, undefined],
] as const)(
	"reports a %s answer to the upgrade as busy, not as Noise missing",
	async (_label, head, status, retryAfterS) => {
		const failure = await open(await answering(head)).catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(DirectNoiseBusy);
		expect(failure).toMatchObject({ status, retryAfterS });
	},
);

/** Opens a connection whose dial and answer the test controls, on a clock the test moves. */
async function controlledOpening(extra: { firstContact?: boolean }) {
	const upgrade = Promise.withResolvers<net.Socket>();
	const listener = await answering(upgrade.resolve, extra);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	cleanups.push(() => vi.useRealTimers());
	const socket = new net.Socket();
	const dialed = Promise.withResolvers<net.NetConnectOpts>();
	const dial = vi.spyOn(net, "connect").mockImplementation(((target: net.NetConnectOpts) => {
		dialed.resolve(target);
		return socket;
	}) as typeof net.connect);
	cleanups.push(() => dial.mockRestore());
	const controller = new AbortController();
	cleanups.push(() => controller.abort());
	const settled = vi.fn();
	const opening = listener.open({
		signal: controller.signal,
		deadlineMs: performance.now() + 60_000,
	});
	opening.catch(settled);
	const target = await dialed.promise;
	return { opening, settled, socket, connect: () => socket.connect(target), upgrade };
}

it("gives up after 7 s on an address that never accepts the connection", async () => {
	const { opening, settled, socket } = await controlledOpening({ firstContact: true });

	await vi.advanceTimersByTimeAsync(6_999);
	expect(settled).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);

	await expect(opening).rejects.toBeInstanceOf(DirectNoiseUnreachable);
	// The daemon reads this text as an offline device and tries it less often.
	await expect(opening).rejects.toThrow("connect timed out");
	expect(socket.destroyed).toBe(true);
});

it("gives a listener 16 s to answer, however long the connection took", async () => {
	const { opening, settled, socket, connect, upgrade } = await controlledOpening({
		firstContact: true,
	});
	await vi.advanceTimersByTimeAsync(6_999);
	connect();
	await upgrade.promise;

	// 5 s behind other work on that device, then the 10 s its listener allows itself.
	await vi.advanceTimersByTimeAsync(15_000);
	expect(settled).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(999);
	expect(settled).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);

	await expect(opening).rejects.toThrow(
		"peer unreachable (the encrypted connection upgrade got no answer in time)",
	);
	expect(socket.destroyed).toBe(true);
});

it("leaves an address that has answered before the exchange's whole time", async () => {
	const { settled, connect, upgrade } = await controlledOpening({ firstContact: false });

	await vi.advanceTimersByTimeAsync(20_000);
	expect(settled).not.toHaveBeenCalled();
	connect();
	await upgrade.promise;
	await vi.advanceTimersByTimeAsync(30_000);

	expect(settled).not.toHaveBeenCalled();
});

it("does not wait for a connection when the exchange ended just before the dial", async () => {
	const factory = await answering("close at once");
	const controller = new AbortController();
	const socket = new net.Socket();
	const dial = vi.spyOn(net, "connect").mockImplementation((() => {
		controller.abort();
		return socket;
	}) as typeof net.connect);
	cleanups.push(() => dial.mockRestore());

	await expect(
		factory.open({ signal: controller.signal, deadlineMs: performance.now() + 60_000 }),
	).rejects.toBeInstanceOf(DirectNoiseUnreachable);
	expect(socket.destroyed).toBe(true);
});

it("still reports a 404 answer to the upgrade as Noise not offered", async () => {
	const failure = await open(
		await answering("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"),
	).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(DirectNoiseNotOffered);
});

it("reports a connection closed with no answer, as the socket caps refuse, as busy", async () => {
	const failure = await open(await answering("close at once")).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(DirectNoiseBusy);
	expect(failure).toMatchObject({ status: "closed" });
});

it.each([
	["a partial status line", "HTTP/1.1 4"],
	["a 404 cut short", 'HTTP/1.1 404 Not Found\r\nContent-Length: 20\r\n\r\n{"error"'],
	["a 404 with no length", "HTTP/1.1 404 Not Found\r\n\r\nnot found"],
	[
		"a 401 from a listener that speaks Noise",
		"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n",
	],
])("reports %s as a refusal, never as Noise not offered", async (_label, head) => {
	const failure = await open(await answering(head)).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(DirectNoiseRejected);
});

it("refuses a reply larger than 16 KiB sent in one chunk", async () => {
	const head = `HTTP/1.1 404 Not Found\r\nContent-Length: 20000\r\n\r\n${"x".repeat(20_000)}`;
	const failure = await open(await answering(head)).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(DirectNoiseRejected);
	expect(String(failure)).toContain("reply too large");
});

it("reads a complete 404 that arrives in fragments as Noise not offered", async () => {
	const fragments = ["HTTP/1.1 40", "4 Not Found\r\nContent-Len", "gth: 2\r\n\r", "\n{", "}"];
	const failure = await open(await answering(fragments)).catch((error: unknown) => error);

	expect(failure).toBeInstanceOf(DirectNoiseNotOffered);
});
