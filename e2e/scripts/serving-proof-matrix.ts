import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Database } from "../../packages/core/src/db.js";
import type { CanaryObservation } from "./serving-proof-wire.js";

const { values } = parseArgs({
	options: { releases: { type: "string" }, version: { type: "string" } },
});
assert.ok(values.releases, "--releases must contain the built release-tag directories");
const current = fileURLToPath(new URL("../../", import.meta.url));
const script = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const cases = ["0.49.1", "0.50.0-beta.2", "0.50.0-beta.3", "0.50.0-beta.4"];
if (values.version) assert.ok(cases.includes(values.version));
const root = mkdtempSync(join(tmpdir(), "serving-proof-matrix-"));
// Isolate even module initialization and fixture helpers from the operator's
// configuration, databases, keychain and inherited sync settings.
for (const name of Object.keys(process.env))
	if (name.startsWith("CODEMEM_") || name.startsWith("XDG_")) delete process.env[name];
Object.assign(process.env, {
	HOME: root,
	CODEMEM_SYNC_KEY_STORE: "file",
	CODEMEM_EMBEDDING_DISABLED: "1",
});
const fixture = await import("./serving-proof-fixture.js");
const { insertTestSession } = await import("../../packages/core/src/test-utils.js");
const { transitionedNames } = await import("../../packages/core/src/transitioned-store-names.js");
const Sqlite = createRequire(join(current, "packages/core/package.json"))(
	"better-sqlite3",
) as new (path: string, options: { readonly: boolean }) => Database;
const releasedNames = Object.keys(transitionedNames);
// A released client stops at the first moved table it touches, whichever that is.
const missingMovedTable = new RegExp(
	`Required tables missing: memory_items|no such table: (?:main\\.)?(?:${releasedNames.join("|")})\\b`,
);
type Peer = import("./serving-proof-fixture.js").Peer;

function run(args: string[], p: Peer) {
	const r = spawnSync(process.execPath, args, {
		cwd: current,
		env: p.env,
		encoding: "utf8",
		timeout: 30_000,
	});
	if (r.error) throw r.error;
	return r;
}
function checked(args: string[], p: Peer) {
	const r = run(args, p);
	assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
	return r.stdout;
}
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
const visibleTitle = "Synthetic stored history sample";
const searchArgs = ["memory", "search", "sample", "--all-projects", "--json"];
function seedHistory(p: Peer) {
	const result = p.db
		.prepare(`INSERT INTO memory_items(session_id,kind,title,body_text,active,created_at,updated_at,scope_id,visibility)
			VALUES (?,'discovery',?,'offline local sample',1,datetime('now'),datetime('now'),'local-default','shared')`)
		.run(insertTestSession(p.db), visibleTitle);
	return Number(result.lastInsertRowid);
}

function checkHistory(p: Peer, build: string, id: number) {
	const title = p.db.prepare("SELECT title FROM memory_items WHERE id=?").pluck().get(id);
	assert.equal(title, visibleTitle, "Recovery changed the original record");
	const cli = join(build, "packages/cli/dist/index.js");
	const matches = checked([cli, ...searchArgs, "--db-path", p.dbPath], p);
	assert.ok(matches.includes(visibleTitle), "The original record must still be searchable");
}

function readControls(p: Peer, build: string, id: number, expected: "visible" | "refused") {
	const cli = join(build, "packages/cli/dist/index.js");
	for (const args of [
		["memory", "list", "--all-projects", "--json", "--limit", "100"],
		["memory", "show", String(id), "--json"],
		searchArgs,
		["memory", "export", "-", "--all-projects"],
	]) {
		const r = run([cli, ...args, "--db-path", p.dbPath], p);
		if (expected === "visible") {
			assert.equal(r.status, 0, r.stderr);
			assert.ok(r.stdout.includes(visibleTitle), `${args[1]} positive control`);
		} else {
			assert.equal(r.status, 1);
			assert.match(r.stderr + r.stdout, /Required tables missing: memory_items/);
			assert.ok(!(r.stdout + r.stderr).includes(visibleTitle));
		}
	}
	const viewer = run([script("serving-proof-peer.mjs"), build, "viewer"], p);
	assert.equal(viewer.status, 0, viewer.stderr);
	const response = JSON.parse(viewer.stdout);
	assert.equal(response.status, expected === "visible" ? 200 : 500);
	assert.equal(response.text.includes(visibleTitle), expected === "visible");
	if (expected === "refused") assert.match(viewer.stderr, /Required tables missing: memory_items/);
}
type ExchangeOutcome =
	| "delivered"
	| "status-refused"
	| "upgrade-refused"
	| "sender-store-refused"
	| "receiver-store-refused";

function checkSyncResult(
	result: ReturnType<typeof run>,
	expected: ExchangeOutcome,
	receiver: Peer,
	refused: string,
) {
	const output = result.stdout + result.stderr;
	if (expected === "delivered") {
		assert.equal(result.status, 0, output);
		assert.equal(JSON.parse(result.stdout).ok, true);
		return;
	}
	assert.equal(result.status, 1, output);
	if (expected === "sender-store-refused") return assert.match(output, missingMovedTable);
	if (expected === "receiver-store-refused") {
		assert.ok(readFileSync(refused, "utf8").length > 0, "Released listener must refuse the store");
		return;
	}
	// A timeout, unreachable listener or unrelated startup error does not prove incompatibility.
	const { ok, results } = JSON.parse(result.stdout);
	assert.equal(ok, false);
	assert.equal(results.length, 1);
	assert.equal(results[0].peer_device_id, receiver.deviceId);
	assert.equal(results[0].ok, false);
	const statusRequest = expected === "status-refused";
	const request = statusRequest
		? { method: "GET", path: "/v1/status", status: 401 }
		: { method: "GET", path: "/v2/noise", status: 404 };
	assert.match(
		results[0].error,
		statusRequest
			? /peer status failed \(401: unauthorized\)/
			: /legacy_not_allowed: peer did not accept an encrypted connection \(status 404\)/,
	);
	const attempts = readFileSync(join(receiver.env.HOME, "requests.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean);
	assert.ok(attempts.length > 0, "The listener must see the incompatible request");
	for (const line of attempts) assert.deepEqual(JSON.parse(line), request);
}

function pending(sender: Peer, receiver: Peer, keys: string[]) {
	const upsert = sender.db.prepare(
		"SELECT * FROM replication_ops WHERE entity_id = ? AND op_type = 'upsert' ORDER BY op_id",
	);
	const operations = keys.map((key) => upsert.all(key));
	for (const rows of operations) assert.ok(rows.length > 0, "Missing pending memory");
	const cursors = [sender, receiver].map((peer) =>
		peer.db.prepare("SELECT * FROM replication_cursors_v2 ORDER BY peer_device_id, scope_id").all(),
	);
	return { keys, operations, cursors };
}

type PendingBatch = ReturnType<typeof pending>;

function checkPending(sender: Peer, receiver: Peer, batches: PendingBatch[]) {
	for (const batch of batches) {
		assert.deepEqual(pending(sender, receiver, batch.keys), batch, "Pending work changed");
		for (const key of batch.keys) {
			assert.equal(count(sender, key), 1, "A pending memory disappeared");
			assert.equal(count(receiver, key), 0, "A held memory reached the receiver");
		}
	}
}

async function exchange(
	sender: Peer,
	receiver: Peer,
	source: string,
	target: string,
	expected: ExchangeOutcome,
	batches: PendingBatch[],
) {
	const keys = fixture.seedCanaries(sender);
	if (expected !== "delivered") batches.push(pending(sender, receiver, keys));
	const wireFile = join(receiver.env.HOME, "wire.jsonl");
	writeFileSync(wireFile, "");
	writeFileSync(join(receiver.env.HOME, "requests.jsonl"), "");
	const refused = join(receiver.env.HOME, "open-refused");
	writeFileSync(refused, "");
	const server = fork(script("serving-proof-peer.mjs"), [target, "serve-lazy"], {
		execArgv: [],
		env: receiver.env,
		silent: false,
		stdio: ["ignore", "ignore", "inherit", "ipc"],
	});
	const exit = once(server, "exit");
	try {
		const [message] = await Promise.race([
			once(server, "message", { signal: AbortSignal.timeout(20_000) }),
			exit.then(() => {
				throw new Error("Peer listener exited before binding");
			}),
		]);
		assert.ok(Number.isInteger(message.port));
		sender.db
			.prepare("UPDATE sync_peers SET addresses_json=? WHERE peer_device_id=?")
			.run(JSON.stringify([`http://127.0.0.1:${message.port}`]), receiver.deviceId);
		const r = run(
			[
				join(source, "packages/cli/dist/index.js"),
				"sync",
				"once",
				"--peer",
				receiver.deviceId,
				"--db-path",
				sender.dbPath,
				"--json",
			],
			sender,
		);
		checkSyncResult(r, expected, receiver, refused);
		if (expected === "sender-store-refused") {
			const daemon = run([script("serving-proof-peer.mjs"), source, "daemon-pass"], sender);
			assert.match(daemon.stdout + daemon.stderr, missingMovedTable);
		}
		const observed: CanaryObservation[] = readFileSync(wireFile, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
		if (expected !== "delivered") {
			assert.deepEqual(observed, [], `${expected}: synthetic body crossed the peer connection`);
			checkPending(sender, receiver, batches);
			return;
		}
		for (const key of keys) {
			assert.equal(count(sender, key), 1);
			assert.equal(count(receiver, key), 1, `Missing delivery: ${source} -> ${target}`);
			assert.ok(
				observed.some((hit) => hit.direction === "sender-to-receiver" && hit.id === key),
				`Missing outbound control: ${key}`,
			);
		}
	} finally {
		server.kill();
		await exit;
	}
}
async function matrix(source: string, target: string, legacy: string, directory: string) {
	mkdirSync(directory);
	const recreated = new Set<string>();
	const coordinator = await disconnectedUrl();
	const a = fixture.peer(join(directory, "a"), coordinator);
	const b = fixture.peer(join(directory, "b"), coordinator);
	const generation = randomUUID();
	try {
		await fixture.prime(a, b, coordinator);
		await fixture.prime(b, a, coordinator);
		for (const p of [a, b])
			checked(
				[
					script("serving-proof-peer.mjs"),
					legacy,
					"inspect-cache",
					coordinator,
					"present",
					...fixture.scopes,
				],
				p,
			);
		let beforePreparation: ExchangeOutcome = "delivered";
		if (source === current) beforePreparation = "upgrade-refused";
		if (target === current) beforePreparation = "status-refused";
		const batches: PendingBatch[] = [];
		const exchangeOnce = (expected: ExchangeOutcome) => exchange(a, b, source, target, expected, batches);
		await exchangeOnce(beforePreparation);
		const history = [
			[a, seedHistory(a)],
			[b, seedHistory(b)],
		] as const;
		for (const [p, id] of history) checkHistory(p, legacy, id);
		for (const stage of ["purge", "first-envelope", "format-before-envelope"])
			for (const [p, id] of history) {
				if (stage === "format-before-envelope") p.db.close();
				const r = run(
					[
						"--import",
						"tsx",
						script("serving-proof-crash.ts"),
						p.dbPath,
						coordinator,
						fixture.groupId,
						generation,
						stage,
					],
					p,
				);
				assert.equal(r.signal, "SIGKILL", r.stderr);
				if (!p.db.open) fixture.reopen(p);
				checkHistory(p, legacy, id);
				checkPending(a, b, batches);
				assert.equal(
					p.db
						.prepare("SELECT count(*) FROM sqlite_schema WHERE name='project_memory_items'")
						.pluck()
						.get(),
					0,
				);
				const installed = p.db
					.prepare("SELECT count(*) FROM sqlite_master WHERE name='scope_serving_preparations'")
					.pluck()
					.get();
				if (installed) {
					assert.equal(
						p.db
							.prepare("SELECT count(*) FROM scope_serving_preparations WHERE group_id=?")
							.pluck()
							.get(fixture.groupId),
						0,
					);
					assert.equal(
						p.db.prepare("SELECT count(*) FROM scope_serving_proofs_v2").pluck().get(),
						0,
					);
				}
				assert.equal(
					p.db
						.prepare("SELECT count(*) FROM scope_membership_authorization_evidence")
						.pluck()
						.get(),
					4,
				);
			}
		// Recovery restores the old store, but cannot make mixed protocols compatible.
		await exchangeOnce(beforePreparation);
		fixture.transition(b, a, coordinator, generation);
		const historyId = history[0][1];
		if (source === legacy && target === legacy) {
			// Only a matching client reaches the released listener's store on the sync route.
			// Prepare the receiver first so the sender can still issue the request.
			await exchangeOnce("receiver-store-refused");
			readControls(a, legacy, historyId, "visible");
		}
		fixture.transition(a, b, coordinator, generation);
		const afterPreparation = source === current ? "upgrade-refused" : "sender-store-refused";
		await exchangeOnce(afterPreparation);
		for (const p of [a, b]) {
			const attempt = run([script("serving-proof-peer.mjs"), legacy, "refresh", coordinator], p);
			assert.equal(attempt.status, 1);
			assert.match(attempt.stderr, /Required tables missing: memory_items/);
			checkPending(a, b, batches);
			const init = run(
				[
					join(legacy, "packages/cli/dist/index.js"),
					"maintenance",
					"database",
					"init",
					"--db-path",
					p.dbPath,
				],
				p,
			);
			assert.match(init.stdout + init.stderr, /Required tables missing: memory_items/);
			checkPending(a, b, batches);
			// The shape-aware connection reports released names, so read the file directly.
			const raw = new Sqlite(p.dbPath, { readonly: true });
			try {
				const present = raw
					.prepare(
						`SELECT name FROM sqlite_schema WHERE name IN (${releasedNames.map(() => "?").join(",")})`,
					)
					.pluck()
					.all(...releasedNames) as string[];
				// Released sync passes recreate the two reference tables. They must stay empty.
				for (const table of present) {
					assert.ok(["memory_concept_refs", "memory_file_refs"].includes(table), table);
					assert.equal(raw.prepare(`SELECT count(*) FROM "${table}"`).pluck().get(), 0);
				}
				recreated.add(present.sort().join(",") || "none");
			} finally {
				raw.close();
			}
		}
		await exchangeOnce(afterPreparation);
		if (source === legacy && target === legacy) {
			readControls(a, legacy, historyId, "refused");
			readControls(a, current, historyId, "visible");
		}
		// Current code still opens the store after the released probes.
		for (const p of [a, b]) {
			p.db.close();
			fixture.reopen(p);
		}
		checkPending(a, b, batches);
		return [...recreated].join(" ");
	} finally {
		if (a.db.open) a.db.close();
		if (b.db.open) b.db.close();
	}
}
const failures: Error[] = [];
try {
	for (const version of cases.filter((v) => !values.version || v === values.version)) {
		const old = resolve(values.releases, `v${version}`);
		const versionRun = spawnSync(
			process.execPath,
			[join(old, "packages/cli/dist/index.js"), "--version"],
			{ env: { HOME: root, PATH: process.env.PATH }, encoding: "utf8", timeout: 15000 },
		);
		assert.equal(versionRun.status, 0, versionRun.stderr);
		assert.equal(versionRun.stdout.trim(), version);
		for (const [direction, source, target] of [
			["old-old", old, old],
			["old-current", old, current],
			["current-old", current, old],
		] as const) {
			try {
				const recreated = await matrix(source, target, old, join(root, `${direction}-${version}`));
				process.stdout.write(
					`${version} ${direction}: control, crash recovery, offline, legacy refresh passed (empty released tables recreated: ${recreated})\n`,
				);
			} catch (cause) {
				failures.push(new Error(`${version} ${direction}`, { cause }));
			}
		}
	}
	if (failures.length) throw new AggregateError(failures, "Serving proof matrix failed");
} finally {
	rmSync(root, { recursive: true, force: true });
}
