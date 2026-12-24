/**
 * Real-process check of a transitioned group's transfer window, with the current
 * build on both sides of a direct exchange and an HTTPS stub coordinator that
 * echoes each request's nonce. Each peer opens its window only with a refresh in
 * its own process: the receiver before it serves, and `codemem sync once` before
 * it syncs. The stub can also replay an earlier answer, with its earlier nonce.
 *
 * The peers sync over direct Noise. The receiver counts memory bodies inside the
 * authenticated channel, and a tap between the peers checks that none can be read
 * on the connection itself.
 */
import assert from "node:assert/strict";
import { fork, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { type AddressInfo, connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const current = fileURLToPath(new URL("../../", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "serving-proof-freshness-"));
for (const name of Object.keys(process.env))
	if (name.startsWith("CODEMEM_") || name.startsWith("XDG_")) delete process.env[name];
Object.assign(process.env, {
	HOME: root,
	CODEMEM_SYNC_KEY_STORE: "file",
	CODEMEM_EMBEDDING_DISABLED: "1",
});
const fixture = await import("./serving-proof-fixture.js");
const { cacheMember, cacheScope, cacheWireSnapshot } = await import(
	"../../packages/core/src/scope-membership-cache-test-fixtures.js"
);
const { confirmTestProjectSpaces } = await import(
	"../../packages/core/src/project-space-test-fixtures.js"
);
const { ed25519KeyId } = await import("../../packages/core/src/coordinator-ed25519-key-id.js");
const { fingerprintPublicKey } = await import("../../packages/core/src/sync-fingerprint.js");
type Peer = import("./serving-proof-fixture.js").Peer;
type CanaryObservation = import("./serving-proof-wire.js").CanaryObservation;
const cli = join(current, "packages/cli/dist/index.js");
const peerScript = fileURLToPath(new URL("./serving-proof-peer.mjs", import.meta.url));

const projectSpacesPath = "/v1/project-spaces";

/** A self-signed certificate for 127.0.0.1 that the peer processes trust. */
function certificate() {
	const key = join(root, "coordinator-key.pem");
	const cert = join(root, "coordinator-cert.pem");
	const made = spawnSync("openssl", [
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-days",
		"1",
		"-subj",
		"/CN=127.0.0.1",
		"-addext",
		"subjectAltName=IP:127.0.0.1",
		"-keyout",
		key,
		"-out",
		cert,
	]);
	assert.equal(made.status, 0, String(made.stderr));
	return { key: readFileSync(key), cert: readFileSync(cert), certPath: cert };
}

/** The stub coordinator. In `echo` it answers each request with its own nonce. */
async function stubCoordinator(tls: ReturnType<typeof certificate>) {
	const state = {
		mode: "echo" as "echo" | "replay",
		members: [] as Peer[],
		url: "",
		requests: 0,
		recorded: new Map<string, string>(),
	};
	const body = async (path: string) => {
		const scopes = fixture.scopes.map((scope_id) =>
			cacheScope({
				scope_id,
				kind: scope_id === fixture.scopes[0] ? "team" : "managed_project",
				coordinator_id: state.url,
				group_id: fixture.groupId,
			}),
		);
		if (path === "/v1/scopes") return { version: 1, items: scopes };
		if (path === projectSpacesPath) {
			const records = Object.entries(fixture.projectSpaces).map(([project_name, scope_id]) => ({
				project_name,
				scope_id,
				approved_remotes: [],
				revision: 1,
			}));
			return { version: 1, scope_ids: fixture.scopes, records, changes: [], complete: true };
		}
		const scope = scopes.find((item) => path === `/v1/scopes/${item.scope_id}/members`);
		assert.ok(scope, `unexpected coordinator path ${path}`);
		const snapshot = cacheWireSnapshot(
			scope,
			state.members.map((member) => cacheMember(scope, member.deviceId)),
		);
		for (const item of snapshot.items) {
			const member = state.members.find((m) => m.deviceId === item.membership.device_id);
			assert.ok(member);
			item.enrollment.public_key = member.publicKey;
			item.enrollment.fingerprint = fingerprintPublicKey(member.publicKey);
			item.key_id = (await ed25519KeyId(member.publicKey)) ?? "";
		}
		return snapshot;
	};
	const server = createServer({ key: tls.key, cert: tls.cert }, async (request, response) => {
		state.requests += 1;
		const path = new URL(request.url ?? "/", state.url).pathname;
		let text: string | undefined;
		// Project records are always current. Stale ones would hold memories back too, and
		// hide whether the closed transfer window does.
		if (state.mode === "echo" || path === projectSpacesPath) {
			const nonce = request.headers["x-opencode-nonce"];
			text = JSON.stringify({ ...(await body(path)), request_nonce: nonce });
			state.recorded.set(path, text);
		} else {
			// An earlier answer replayed verbatim, as a cache would serve it.
			text = state.recorded.get(path);
		}
		response.writeHead(text ? 200 : 503, {
			"content-type": "application/json",
			"cache-control": "no-store",
		});
		response.end(text ?? "{}");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	state.url = `https://127.0.0.1:${address.port}`;
	return { state, close: () => new Promise((resolve) => server.close(resolve)) };
}

function count(p: Peer, key: string) {
	return p.db.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key=?").pluck().get(key);
}

function cursors(p: Peer) {
	return JSON.stringify(
		p.db.prepare("SELECT * FROM replication_cursors_v2 ORDER BY peer_device_id, scope_id").all(),
	);
}

/** Passes connections on to the receiver and keeps each one's bytes, as the network sees them. */
async function networkTap(receiverPort: number) {
	const connections: { sent: Buffer[]; received: Buffer[] }[] = [];
	const server = createTcpServer((client) => {
		const seen = { sent: [] as Buffer[], received: [] as Buffer[] };
		connections.push(seen);
		const upstream = connect(receiverPort, "127.0.0.1");
		client.on("data", (chunk: Buffer) => seen.sent.push(chunk)).pipe(upstream);
		upstream.on("data", (chunk: Buffer) => seen.received.push(chunk)).pipe(client);
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString("latin1");
	return {
		port: (server.address() as AddressInfo).port,
		connections: () =>
			connections.map((seen) => ({ sent: text(seen.sent), received: text(seen.received) })),
		close: () => server.close(),
	};
}

type ChannelRequest = { method: string; path: string; status: number; peerPin: string };

function readLines<T>(path: string): T[] {
	const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
	return lines.map((line) => JSON.parse(line) as T);
}

/** The keys whose bodies crossed the channel in this direction. */
function counted(
	hits: CanaryObservation[],
	keys: string[],
	direction: CanaryObservation["direction"],
) {
	return keys.filter((key) => hits.some((hit) => hit.id === key && hit.direction === direction));
}

/**
 * Starts the receiver in a new process, then runs `codemem sync once` from the
 * sender in another. Returns the receiver's refresh, the sync's exit status, the
 * requests the receiver served inside the Noise channel, and the synthetic body
 * IDs in them and in their answers.
 */
async function exchange(sender: Peer, receiver: Peer, receiverAction: "serve" | "refresh-then-serve") {
	const wire = join(receiver.env.HOME, "wire.jsonl");
	const channel = join(receiver.env.HOME, "channel.jsonl");
	for (const file of [wire, channel]) writeFileSync(file, "");
	let tap: Awaited<ReturnType<typeof networkTap>> | undefined;
	const server = fork(peerScript, [current, receiverAction, coordinatorUrl], {
		execArgv: [],
		env: receiver.env,
		stdio: ["ignore", "ignore", "inherit", "ipc"],
	});
	const exit = once(server, "exit");
	try {
		const [message] = await once(server, "message", { signal: AbortSignal.timeout(30_000) });
		tap = await networkTap(message.port);
		sender.db
			.prepare("UPDATE sync_peers SET addresses_json=? WHERE peer_device_id=?")
			.run(JSON.stringify([`http://127.0.0.1:${tap.port}`]), receiver.deviceId);
		// Asynchronous, because the stub coordinator answers on this process's event loop.
		const sync = spawn(
			process.execPath,
			[cli, "sync", "once", "--peer", receiver.deviceId, "--db-path", sender.dbPath, "--json"],
			{ cwd: current, env: sender.env, stdio: ["ignore", "ignore", "inherit"], timeout: 90_000 },
		);
		const [status] = (await once(sync, "exit")) as [number | null];
		const requests = readLines<ChannelRequest>(channel);
		// A count of zero bodies says something only if the counter was watching real requests.
		assert.ok(requests.length > 0, "the receiver counted no request inside the Noise channel");
		for (const request of requests) assert.equal(request.peerPin, sender.publicKey);
		const connections = tap.connections();
		assert.ok(connections.length > 0, "the sync did not pass through the tap");
		for (const { sent, received } of connections) {
			assert.match(sent, /^GET \/v2\/noise\?/, "a connection was not a Noise upgrade");
			assert.ok(!(sent + received).includes("synthetic-body"), "a body crossed in plaintext");
		}
		const hits = readLines<CanaryObservation>(wire);
		return { refresh: message.refresh as string | null, status, hits, requests };
	} finally {
		tap?.close();
		server.kill();
		await exit;
	}
}

const tls = certificate();
const coordinator = await stubCoordinator(tls);
const coordinatorUrl = coordinator.state.url;
try {
	const a = fixture.peer(join(root, "a"), coordinatorUrl);
	const b = fixture.peer(join(root, "b"), coordinatorUrl);
	for (const p of [a, b]) Object.assign(p.env, { NODE_EXTRA_CA_CERTS: tls.certPath });
	coordinator.state.members = [a, b];
	await fixture.prime(a, b, coordinatorUrl);
	await fixture.prime(b, a, coordinatorUrl);
	const generation = randomUUID();
	fixture.transition(a, b, coordinatorUrl, generation);
	fixture.transition(b, a, coordinatorUrl, generation);
	const toB: string[] = [];
	const toA: string[] = [];
	const step = async (
		name: string,
		receiverAction: "serve" | "refresh-then-serve",
		check: (r: Awaited<ReturnType<typeof exchange>>, moved: { toB: number; toA: number }) => void,
	) => {
		toB.push(...fixture.seedCanaries(a));
		toA.push(...fixture.seedCanaries(b));
		// A running device's sync daemon keeps these records confirmed. The receiver here runs
		// no daemon, and `sync once` refreshes only the sender's.
		const confirmed = await confirmTestProjectSpaces(b.db, {
			coordinatorUrl,
			groupId: fixture.groupId,
			records: fixture.projectSpaces,
		});
		assert.equal(confirmed.status, "refreshed");
		const before = { a: cursors(a), b: cursors(b) };
		const held = {
			toB: toB.filter((key) => count(b, key) === 0),
			toA: toA.filter((key) => count(a, key) === 0),
		};
		const result = await exchange(a, b, receiverAction);
		// Every body that arrived must have been counted, in the direction it travelled.
		const arrived = {
			toB: held.toB.filter((key) => count(b, key) === 1),
			toA: held.toA.filter((key) => count(a, key) === 1),
		};
		const pushed = counted(result.hits, toB, "sender-to-receiver");
		const served = counted(result.hits, toA, "receiver-to-sender");
		for (const key of arrived.toB) assert.ok(pushed.includes(key), `${name}: an uncounted push`);
		for (const key of arrived.toA) assert.ok(served.includes(key), `${name}: an uncounted pull`);
		const moved = {
			toB: toB.filter((key) => count(b, key) === 1).length,
			toA: toA.filter((key) => count(a, key) === 1).length,
		};
		check(result, moved);
		if (moved.toB < toB.length || moved.toA < toA.length) {
			// Paused work stays pending: neither side moved its cursors for it.
			assert.equal(cursors(a), before.a, `${name}: the sender kept its cursors`);
		}
		process.stdout.write(
			`${name}: receiver refresh ${result.refresh ?? "none"}, ${moved.toB}/${toB.length} sent (${pushed.length} bodies pushed), ${moved.toA}/${toA.length} pulled (${served.length} bodies served), ${result.requests.length} channel requests\n`,
		);
	};

	await step("both refresh in their own processes", "refresh-then-serve", (r, moved) => {
		assert.equal(r.refresh, "refreshed");
		assert.deepEqual(moved, { toB: 2, toA: 2 });
	});
	// A restarted receiver has no window until its own refresh. The sender's window
	// is open, so it still pushes, and the receiver stores nothing.
	await step("the receiver restarts without refreshing", "serve", (r, moved) => {
		assert.equal(r.refresh, null);
		assert.deepEqual(moved, { toB: 2, toA: 2 });
		// Counting the refused pushes shows that the zero below comes from a working counter.
		assert.deepEqual(counted(r.hits, toB.slice(2), "sender-to-receiver"), toB.slice(2));
		assert.equal(
			r.hits.filter((hit) => toA.slice(2).includes(hit.id)).length,
			0,
			"the paused receiver served no bodies",
		);
	});
	coordinator.state.mode = "replay";
	await step("the coordinator's earlier answers are replayed", "refresh-then-serve", (r, moved) => {
		assert.equal(r.refresh, "stale");
		assert.deepEqual(moved, { toB: 2, toA: 2 });
		assert.equal(r.hits.length, 0, "no bodies crossed while both windows were closed");
	});
	coordinator.state.mode = "echo";
	await step("the coordinator answers again", "refresh-then-serve", (r, moved) => {
		assert.equal(r.refresh, "refreshed");
		assert.equal(r.status, 0);
		assert.deepEqual(moved, { toB: 8, toA: 8 });
	});
	a.db.close();
	b.db.close();
} finally {
	await coordinator.close();
	rmSync(root, { recursive: true, force: true });
}
