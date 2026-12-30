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

/** A listener that answers every upgrade with one fixed response head, closes at once, or stays silent. */
async function answering(
	head: string | string[] | "close at once" | "never",
	extra: { answerByMs?: number } = {},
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
		else if (head === "never") socket.resume();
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

it("gives up on an address whose network never answers after 5 s, with a minute left", async () => {
	const factory = await answering("close at once");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	cleanups.push(() => vi.useRealTimers());
	const socket = new net.Socket();
	const dial = vi.spyOn(net, "connect").mockReturnValue(socket);
	cleanups.push(() => dial.mockRestore());

	const settled = vi.fn();
	const opening = factory.open({
		signal: new AbortController().signal,
		deadlineMs: performance.now() + 60_000,
	});
	opening.catch(settled);
	await vi.waitFor(() => expect(dial).toHaveBeenCalled(), { interval: 0 });
	await vi.advanceTimersByTimeAsync(4_999);
	expect(settled).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);

	await expect(opening).rejects.toBeInstanceOf(DirectNoiseUnreachable);
	// The daemon reads this text as an offline device and tries it less often.
	await expect(opening).rejects.toThrow("connect timed out");
	expect(socket.destroyed).toBe(true);
});

it("gives up on a listener that hasn't answered the upgrade by the given time", async () => {
	const factory = await answering("never", { answerByMs: performance.now() + 150 });
	const started = performance.now();

	await expect(open(factory)).rejects.toThrow(
		"peer unreachable (the encrypted connection upgrade got no answer in time)",
	);

	expect(performance.now() - started).toBeLessThan(2_000);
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
