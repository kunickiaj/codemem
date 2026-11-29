/**
 * Real-process check of a transitioned group's transfer window, with the current
 * build on both sides of a direct exchange and an HTTPS stub coordinator that
 * echoes each request's nonce. Each peer opens its window only with a refresh in
 * its own process: the receiver before it serves, and `codemem sync once` before
 * it syncs. The stub can also replay an earlier answer, with its earlier nonce.
 */
import assert from "node:assert/strict";
import { fork, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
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
const { ed25519KeyId } = await import("../../packages/core/src/coordinator-ed25519-key-id.js");
const { fingerprintPublicKey } = await import("../../packages/core/src/sync-fingerprint.js");
type Peer = import("./serving-proof-fixture.js").Peer;
const cli = join(current, "packages/cli/dist/index.js");
const peerScript = fileURLToPath(new URL("./serving-proof-peer.mjs", import.meta.url));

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
		if (state.mode === "echo") {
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

/**
 * Starts the receiver in a new process, then runs `codemem sync once` from the
 * sender in another. Returns the receiver's refresh, the sync's exit status and
 * the synthetic body IDs that crossed the connection.
 */
async function exchange(sender: Peer, receiver: Peer, receiverAction: "serve" | "refresh-then-serve") {
	const wire = join(receiver.env.HOME, "wire.jsonl");
	writeFileSync(wire, "");
	const server = fork(peerScript, [current, receiverAction, coordinatorUrl], {
		execArgv: [],
		env: receiver.env,
		stdio: ["ignore", "ignore", "inherit", "ipc"],
	});
	const exit = once(server, "exit");
	try {
		const [message] = await once(server, "message", { signal: AbortSignal.timeout(30_000) });
		sender.db
			.prepare("UPDATE sync_peers SET addresses_json=? WHERE peer_device_id=?")
			.run(JSON.stringify([`http://127.0.0.1:${message.port}`]), receiver.deviceId);
		// Asynchronous, because the stub coordinator answers on this process's event loop.
		const sync = spawn(
			process.execPath,
			[cli, "sync", "once", "--peer", receiver.deviceId, "--db-path", sender.dbPath, "--json"],
			{ cwd: current, env: sender.env, stdio: "ignore", timeout: 90_000 },
		);
		const [status] = (await once(sync, "exit")) as [number | null];
		const hits = readFileSync(wire, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { id: string; direction: string });
		return { refresh: message.refresh as string | null, status, hits };
	} finally {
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
	for (const p of [a, b])
		Object.assign(p.env, {
			NODE_EXTRA_CA_CERTS: tls.certPath,
			// The script reads memory bodies on the wire, so direct sync runs outside Noise here.
			CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT: "1",
		});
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
		const before = { a: cursors(a), b: cursors(b) };
		const result = await exchange(a, b, receiverAction);
		const moved = {
			toB: toB.filter((key) => count(b, key) === 1).length,
			toA: toA.filter((key) => count(a, key) === 1).length,
		};
		check(result, moved);
		if (moved.toB < toB.length || moved.toA < toA.length) {
			// Paused work stays pending: neither side moved its cursors for it.
			assert.equal(cursors(a), before.a, `${name}: the sender kept its cursors`);
		}
		const bodies = (keys: string[]) => result.hits.filter((hit) => keys.includes(hit.id)).length;
		process.stdout.write(
			`${name}: receiver refresh ${result.refresh ?? "none"}, ${moved.toB}/${toB.length} sent (${bodies(toB)} bodies on the wire), ${moved.toA}/${toA.length} pulled (${bodies(toA)} bodies)\n`,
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
