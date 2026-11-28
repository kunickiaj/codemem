/**
 * Real-process check of the one-hour proof window for a transitioned group,
 * using the current build on both sides of a direct exchange with the
 * coordinator unreachable. A refresh "now minus N minutes" is written with the
 * trusted test refresh, as a successful coordinator refresh at that time would.
 */
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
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
const { refreshTestScopeRows } = await import(
	"../../packages/core/src/scope-membership-cache-test-fixtures.js"
);
type Peer = import("./serving-proof-fixture.js").Peer;
const cli = join(current, "packages/cli/dist/index.js");
const peerScript = fileURLToPath(new URL("./serving-proof-peer.mjs", import.meta.url));

async function disconnectedUrl() {
	const s = createServer();
	s.listen(0, "127.0.0.1");
	await once(s, "listening");
	const address = s.address();
	assert.ok(address && typeof address !== "string");
	await new Promise<void>((resolve, reject) => s.close((e) => (e ? reject(e) : resolve())));
	return `http://127.0.0.1:${address.port}`;
}

function count(p: Peer, key: string) {
	return p.db.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key=?").pluck().get(key);
}

/** A successful refresh of both peers' proofs, `ageMinutes` ago. */
async function refreshedAgo(p: Peer, a: Peer, b: Peer, ageMinutes: number) {
	await refreshTestScopeRows(
		p.db,
		{ [a.deviceId]: a.publicKey, [b.deviceId]: b.publicKey },
		{ now: new Date(Date.now() - ageMinutes * 60_000) },
	);
}

/** One `sync once` from sender to receiver; returns what arrived and what crossed the wire. */
async function exchange(sender: Peer, receiver: Peer) {
	const keys = fixture.seedCanaries(sender);
	const back = fixture.seedCanaries(receiver);
	const wire = join(receiver.env.HOME, "wire.jsonl");
	writeFileSync(wire, "");
	const server = fork(peerScript, [current, "serve-lazy"], {
		execArgv: [],
		env: receiver.env,
		stdio: ["ignore", "ignore", "inherit", "ipc"],
	});
	const exit = once(server, "exit");
	try {
		const [message] = await once(server, "message", { signal: AbortSignal.timeout(20_000) });
		sender.db
			.prepare("UPDATE sync_peers SET addresses_json=? WHERE peer_device_id=?")
			.run(JSON.stringify([`http://127.0.0.1:${message.port}`]), receiver.deviceId);
		const run = spawnSync(
			process.execPath,
			[cli, "sync", "once", "--peer", receiver.deviceId, "--db-path", sender.dbPath, "--json"],
			{ cwd: current, env: sender.env, encoding: "utf8", timeout: 60_000 },
		);
		const hits = readFileSync(wire, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { id: string; direction: string });
		return {
			status: run.status,
			arrived: keys.filter((key) => count(receiver, key) === 1).length,
			bodies: hits.filter((hit) => keys.includes(hit.id)).length,
			pulled: back.filter((key) => count(sender, key) === 1).length,
			bodiesBack: hits.filter((hit) => back.includes(hit.id)).length,
		};
	} finally {
		server.kill();
		await exit;
	}
}

function locallyVisible(p: Peer) {
	const list = spawnSync(
		process.execPath,
		[cli, "memory", "list", "--all-projects", "--json", "--limit", "500", "--db-path", p.dbPath],
		{ cwd: current, env: p.env, encoding: "utf8", timeout: 30_000 },
	);
	assert.equal(list.status, 0, list.stderr);
	return list.stdout.includes("Synthetic transfer check");
}

try {
	const coordinator = await disconnectedUrl();
	const a = fixture.peer(join(root, "a"), coordinator);
	const b = fixture.peer(join(root, "b"), coordinator);
	await fixture.prime(a, b, coordinator);
	await fixture.prime(b, a, coordinator);
	const generation = randomUUID();
	fixture.transition(a, b, coordinator, generation);
	fixture.transition(b, a, coordinator, generation);
	const steps: Array<[string, number, number, (r: Awaited<ReturnType<typeof exchange>>) => void]> = [
		["both refreshed 10 minutes ago", 10, 10, (r) => assert.deepEqual([r.arrived, r.pulled], [2, 2])],
		[
			"both refreshed 61 minutes ago",
			61,
			61,
			(r) => assert.deepEqual([r.arrived, r.bodies, r.pulled, r.bodiesBack], [0, 0, 0, 0]),
		],
		// The sender's own proofs are fresh, so it still pushes. The receiver refuses
		// to store anything for the group until its own refresh succeeds.
		[
			"only the receiver expired",
			10,
			61,
			(r) => assert.deepEqual([r.arrived, r.status, r.pulled, r.bodiesBack], [0, 1, 0, 0]),
		],
		[
			"only the sender expired",
			61,
			10,
			(r) => assert.deepEqual([r.arrived, r.bodies, r.pulled, r.bodiesBack], [0, 0, 0, 0]),
		],
		["both refreshed again", 0, 0, (r) => assert.deepEqual([r.arrived, r.pulled], [2, 2])],
	];
	for (const [name, senderAge, receiverAge, check] of steps) {
		await refreshedAgo(a, a, b, senderAge);
		await refreshedAgo(b, a, b, receiverAge);
		const result = await exchange(a, b);
		check(result);
		assert.ok(locallyVisible(a), `${name}: sender's local history must stay readable`);
		process.stdout.write(
			`${name}: sent ${result.arrived}/2 (${result.bodies} bodies on the wire), pulled ${result.pulled}/2 (${result.bodiesBack} bodies), local history readable\n`,
		);
	}
	a.db.close();
	b.db.close();
} finally {
	rmSync(root, { recursive: true, force: true });
}
