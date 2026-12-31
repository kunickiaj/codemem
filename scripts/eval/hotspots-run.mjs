/**
 * One process of the hotspot benchmark: fills a store, or times each operation on a copy of one.
 * `hotspots.mjs` starts it. It imports the built packages of the checkout it is given, so the same
 * script measures any commit.
 */
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const [mode, root, dbPath, sizeText] = process.argv.slice(2);
const MEMORIES = Number(sizeText);
const [PROJECTS, RUNS, PEER, SPACE] = [40, 9, "bench-peer", "bench-space"];
const SESSIONS = Math.ceil(MEMORIES / 20);
const AT = "2026-01-01T00:00:00Z";
const TOPICS = ["sync", "viewer", "migration", "ranking", "invite", "vector", "release", "relay"];
const WORDS = ["cursor", "index", "retry", "lease", "schema", "worker", "batch", "digest"];

const load = (name) => import(pathToFileURL(join(root, `packages/${name}/dist/index.js`)).href);
const core = await load("core");
const pick = (list, index) => list[index % list.length];

function textFor(index) {
	const topic = pick(TOPICS, index);
	const word = pick(WORDS, Math.floor(index / TOPICS.length));
	return {
		title: `${topic} ${word} note ${index}`,
		body: `The ${topic} path reads the ${word} before it writes. `.repeat(20),
	};
}

function fill(db) {
	const session = db.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version,
		metadata_json) VALUES (?, ?, ?, 'user', 'bench', '{}')`);
	for (let index = 0; index < SESSIONS; index++) {
		const project = `p${index % PROJECTS}`;
		session.run(AT, `/work/${project}`, project);
	}
	const memory = db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active,
		created_at, updated_at, metadata_json, scope_id, import_key, origin_device_id)
		VALUES (?, ?, ?, ?, 1, ?, ?, '{}', 'local-default', ?, 'another-device')`);
	const kinds = ["discovery", "decision", "change", "bugfix"];
	for (let index = 0; index < MEMORIES; index++) {
		const { title, body } = textFor(index);
		const at = new Date(Date.parse(AT) + index * 60_000).toISOString();
		memory.run((index % SESSIONS) + 1, pick(kinds, index), title, body, at, at, `key-${index}`);
	}
	db.prepare(`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at)
		VALUES (?, 'bench-key', ?, ?)`).run(PEER, core.fingerprintPublicKey("bench-key"), AT);
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
		membership_epoch, status, created_at, updated_at)
		VALUES (?, 'Bench', 'team', 'local', 1, 'active', ?, ?)`).run(SPACE, AT, AT);
}

/** `count` new memories from the paired peer, as a sync page carries them. */
function arriving(from, count) {
	return Array.from({ length: count }, (_, offset) => {
		const id = from + offset;
		const { title, body } = textFor(id);
		const payload = { kind: "discovery", title, body_text: body, active: 1, created_at: AT };
		return {
			op_id: `bench-op-${id}`,
			entity_type: "memory_item",
			entity_id: `bench:${id}`,
			op_type: "upsert",
			payload_json: JSON.stringify({ ...payload, updated_at: AT, origin_device_id: PEER }),
			clock_rev: 1,
			clock_updated_at: AT,
			clock_device_id: PEER,
			device_id: PEER,
			created_at: AT,
			scope_id: SPACE,
		};
	});
}

function applyPage(store, run) {
	const { fingerprint, instance } = store.db
		.prepare(`SELECT pinned_fingerprint AS fingerprint, pairing_instance_id AS instance
			FROM sync_peers WHERE peer_device_id = ?`)
		.get(PEER);
	const result = core.applyReplicationOps(
		store.db,
		arriving(run * 50, 50),
		store.deviceId,
		undefined,
		{ activityPeerDeviceId: PEER, admittedFingerprint: fingerprint, admittedPairing: instance },
	);
	if (result.applied !== 50) throw new Error(`Applied ${result.applied} of 50 changes`);
}

async function operations(store) {
	const { createApp } = await load("viewer-server");
	const app = createApp({ storeFactory: () => store });
	const request = async (path, init) => {
		const response = await app.request(`http://localhost${path}`, init);
		const text = await response.text();
		if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 200)}`);
	};
	const some = (rows) => {
		if (rows.length === 0) throw new Error("Expected results");
	};
	const query = (run) => `${pick(TOPICS, run)} ${pick(WORDS, run)}`;
	return {
		"search": (run) => some(store.search(query(run), 10)),
		"search in a Project": (run) => some(store.search(query(run), 10, { project: "p10" })),
		"recent": () => some(store.recent(20)),
		"pack in this thread": (run) => some(store.buildMemoryPack(query(run), 10).items),
		"remember": (run) => {
			const { body } = textFor(run);
			store.remember(1, "discovery", `A new note ${run}`, `${body} ${run}`);
		},
		"apply 50 synced changes": (run) => applyPage(store, run),
		"raw event ingest": (run) =>
			request("/api/raw-events", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					session_id: `bench-${run % 3}`,
					event_id: `event-${run}`,
					event_type: "prompt",
					payload: { text: textFor(run).body },
				}),
			}),
		"GET /api/pack": (run) => request(`/api/pack?context=${encodeURIComponent(query(run))}`),
		"GET /api/observations": () => request("/api/observations?view=feed&limit=50"),
		"GET /api/stats": () => request("/api/stats"),
		"GET /api/projects": () => request("/api/projects"),
		"GET /api/sync/status": () => request("/api/sync/status"),
		"GET /api/sync/projects": () => request("/api/sync/projects"),
	};
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[sorted.length >> 1];
}

/** Times `run`, and the CPU time it took on this thread, where the Viewer answers requests. */
async function time(run) {
	const before = process.threadCpuUsage();
	const start = performance.now();
	await run();
	const ms = performance.now() - start;
	const { user, system } = process.threadCpuUsage(before);
	return { ms, mainThread: (user + system) / 1000 };
}

/** Adds up each statement's calls and time while `run` executes. */
async function traceStatements(db, run) {
	const statement = Object.getPrototypeOf(db.prepare("SELECT 1"));
	const seen = new Map();
	const methods = ["run", "get", "all"];
	const originals = methods.map((name) => statement[name]);
	for (const [index, name] of methods.entries()) {
		statement[name] = function (...values) {
			const start = performance.now();
			try {
				return originals[index].apply(this, values);
			} finally {
				const sql = this.source.replace(/\s+/g, " ").trim();
				const entry = seen.get(sql) ?? { calls: 0, ms: 0 };
				entry.calls++;
				entry.ms += performance.now() - start;
				seen.set(sql, entry);
			}
		};
	}
	try {
		await run();
	} finally {
		for (const [index, name] of methods.entries()) statement[name] = originals[index];
	}
	const statements = [...seen].map(([sql, entry]) => ({ sql, ...entry }));
	return {
		calls: statements.reduce((sum, { calls }) => sum + calls, 0),
		slowest: statements.sort((a, b) => b.ms - a.ms).slice(0, 3),
	};
}

async function measure() {
	const results = {};
	const opened = performance.now();
	const store = new core.MemoryStore(dbPath);
	results["open the store"] = { ms: performance.now() - opened };
	for (const [name, operation] of Object.entries(await operations(store))) {
		try {
			// The first call prepares statements, so it is reported apart from the later ones.
			const first = await time(() => operation(0));
			const later = [];
			for (let run = 1; run <= RUNS; run++) later.push(await time(() => operation(run)));
			const traced = await traceStatements(store.db, () => operation(RUNS + 1));
			results[name] = {
				ms: median(later.map(({ ms }) => ms)),
				// A mean, because the clock for CPU time can move in steps of several ms.
				mainThread: later.reduce((sum, { mainThread }) => sum + mainThread, 0) / RUNS,
				first: first.ms,
				...traced,
			};
		} catch (error) {
			results[name] = { error: String(error?.message ?? error) };
		}
	}
	store.close();
	return results;
}

if (mode === "fill") {
	const store = new core.MemoryStore(dbPath);
	store.db.transaction(() => fill(store.db))();
	store.db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
		membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?), (?, ?, 'member',
		'active', 1, ?)`).run(SPACE, store.deviceId, AT, SPACE, PEER, AT);
	store.db.exec("ANALYZE; PRAGMA wal_checkpoint(TRUNCATE)");
	store.close();
} else {
	process.stdout.write(`\n${JSON.stringify(await measure())}\n`, () => process.exit(0));
}
