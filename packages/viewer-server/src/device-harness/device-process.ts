/**
 * One device of the harness: a store, keys and config file of its own, the sync listener `serve`
 * runs, and the sync daemon's pass, run when the driver asks. Memories are written, corrected and
 * forgotten through the store methods the product uses.
 *
 * Started by `harness.ts`, which passes a DeviceSpec as the only argument. Stopping the process and
 * starting it again on the same directory is a restart.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
	buildPairingPayload,
	createDeviceExchangeServer,
	ensureDeviceIdentity,
	fingerprintPublicKey,
	loadPublicKey,
	MemoryStore,
	recordPairingTransportEvidence,
	setPeerProjectFilterChecked,
	updatePeerAddresses,
} from "@codemem/core";
import { serve } from "@hono/node-server";
import { connectUpgraded } from "../../../core/src/db.js";
import { HeldPullWaits } from "../../../core/src/held-pull-waits.js";
import { memoryWrittenHere } from "../../../core/src/memory-copy-provenance.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "../../../core/src/project.js";
import type { RelayGroupClientConfig } from "../../../core/src/relay-client-config.js";
import { simulatedRelayPairPacing } from "../../../core/src/relay-pair-pacing-test-fixtures.js";
import { runTickOnce } from "../../../core/src/sync-daemon.js";
import { maintainSyncReachability } from "../../../core/src/sync-reachability-pass.js";
import { pruneReplicationOps } from "../../../core/src/sync-replication.js";
import type { PairingPayload } from "../../../core/src/sync-transport-evidence.js";
import { createViewerRelayReachability } from "../relay-reachability.js";
import { createSyncApp } from "../sync-app.js";
import { createGuardedSyncServer, createSyncListenerLimiter } from "../sync-listener-guard.js";
import { serveChannel } from "./process-channel.js";
import { installProcessClock } from "./process-clock.js";
import {
	type DeviceCommand,
	type DeviceOpened,
	type DeviceReport,
	type DeviceSpec,
	repositoryOf,
	type StoredCopy,
} from "./protocol.js";

const spec = JSON.parse(process.argv[2] ?? "") as DeviceSpec;
installProcessClock({ at: spec.at, seed: spec.seed });
const dbPath = join(spec.dir, "mem.sqlite");
const keysDir = join(spec.dir, "keys");
process.env.CODEMEM_DB = dbPath;
process.env.CODEMEM_KEYS_DIR = keysDir;
process.env.CODEMEM_CONFIG = join(spec.dir, "config.json");

const store = openStore();
const heldPulls = new HeldPullWaits();
const exchange = createDeviceExchangeServer(store, { keysDir });

let relayConfig: RelayGroupClientConfig | null = null;
/** The relay clients as `serve` builds them, without the real seconds they wait between two connections. */
const relay = createViewerRelayReachability({
	store,
	keysDir,
	allowLoopback: true,
	resolveGroup: async (_db, groupId) =>
		relayConfig
			? { status: "ready", config: relayConfig }
			: { status: "disabled", groupId, reason: "relay_opt_out" },
	pairPacingByGroup: new Map([[spec.group, simulatedRelayPairPacing().pairPacing]]),
	log: (message) => console.error(message),
	exchange,
});

async function useRelay(config: RelayGroupClientConfig | null): Promise<void> {
	relayConfig = config;
	await relay?.refresh();
	const clients = relay?.reachability.clients() ?? [];
	await Promise.all(clients.map((client) => maintainSyncReachability({ relay: client })));
}

/** Retention goes by age. The size limit deletes the same entries without moving the clock by weeks. */
function prune(): void {
	const spaces = store.db.prepare("SELECT DISTINCT scope_id FROM replication_ops").pluck().all();
	for (const scopeId of spaces as (string | null)[])
		pruneReplicationOps(store.db, { scopeId, maxSizeBytes: 1 });
	const left = store.db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get();
	if (spaces.length === 0 || left !== 0) throw new Error(`${spec.id} pruned nothing, or not all`);
}

/** The first open gives the device its id and key pair. Later ones find them. */
function openStore(): MemoryStore {
	const db = connectUpgraded(dbPath);
	try {
		ensureDeviceIdentity(db, { keysDir, deviceId: spec.id });
	} finally {
		db.close();
	}
	return new MemoryStore(dbPath);
}

/** The listener as `serve` builds it: guarded, with one limiter for its routes and Noise streams. */
function listen(): Promise<number> {
	const limiter = createSyncListenerLimiter();
	const storeFactory = () => store;
	const app = createSyncApp({ storeFactory, syncRequestRateLimit: { limiter } });
	const createServer = createGuardedSyncServer({
		limiter,
		directNoise: { storeFactory, keysDir, exchange },
	});
	return new Promise((resolve) => {
		serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0, createServer }, ({ port }) =>
			resolve(port),
		);
	});
}

async function open(): Promise<DeviceOpened> {
	const [deviceId, fingerprint] = ensureDeviceIdentity(store.db, { keysDir });
	const publicKey = loadPublicKey(keysDir);
	if (!publicKey) throw new Error("The device has no public key");
	const addresses = [spec.advertise];
	const payload = buildPairingPayload({ deviceId, fingerprint, publicKey, addresses });
	return { port: await listen(), payload };
}

function pair(payload: PairingPayload): void {
	const { device_id: deviceId, public_key: publicKey } = payload;
	store.db
		.transaction(() => {
			updatePeerAddresses(store.db, deviceId, payload.addresses, {
				pinnedFingerprint: fingerprintPublicKey(publicKey),
				publicKey,
				replaceTrust: true,
			});
			recordPairingTransportEvidence(store.db, deviceId, { ...payload });
		})
		.immediate();
}

/** A session in a checkout of the Project's repository. It records the remote a capture would. */
function startSession(project: string): number {
	const gitRemote = `https://${repositoryOf(project)}.git`;
	const id = store.startSession({ project, cwd: "", gitRemote, user: "synthetic" });
	store.db
		.prepare("UPDATE sessions SET metadata_json = json_set(metadata_json, ?, ?) WHERE id = ?")
		.run(`$.${REPOSITORY_IDENTITY_METADATA_KEY}`, gitRemote, id);
	return id;
}

function write({ title, project, text }: Extract<DeviceCommand, { do: "write" }>): void {
	store.remember(startSession(project), "discovery", title, text, 0.8, [], {
		visibility: "shared",
	});
}

function liveMemory(title: string): number {
	const ids = store.db
		.prepare("SELECT id FROM memory_items WHERE title = ? AND active = 1")
		.pluck()
		.all(title) as number[];
	if (ids.length !== 1 || ids[0] === undefined)
		throw new Error(`${ids.length} live copies of ${title} on ${spec.id}`);
	return ids[0];
}

/** Replaces the whole text through the Viewer's method, with the token of a fresh preview. */
function edit({ title, text }: Extract<DeviceCommand, { do: "edit" }>): void {
	const id = liveMemory(title);
	const { audience, history: _, ...reviewed } = store.memoryCorrectionForUser(id);
	const change = { start: 0, end: reviewed.body.length, replacement: text };
	store.memoryCorrectionForUser(id, { ...reviewed, audienceToken: audience?.token, ...change });
}

/** Adds the Project to the pairing's excluded ones, with the check the Viewer and the CLI make. */
function filter({ peer, project }: Extract<DeviceCommand, { do: "filter" }>): void {
	const row = store.db
		.prepare(`SELECT projects_include_json AS include, projects_exclude_json AS exclude
			FROM sync_peers WHERE peer_device_id = ?`)
		.get(peer) as { include: string | null; exclude: string | null } | undefined;
	if (!row) throw new Error(`${spec.id} has no pairing with ${peer}`);
	const list = (json: string | null) => JSON.parse(json ?? "[]") as string[];
	const exclude = [...new Set([...list(row.exclude), project])];
	const lists = { include: list(row.include), exclude };
	const saved = setPeerProjectFilterChecked(store.db, peer, lists);
	if (saved !== "saved") throw new Error(saved);
}

const copiesIn = (title: string, space: string) =>
	store.db
		.prepare("SELECT id FROM memory_items WHERE title = ? AND scope_id = ?")
		.pluck()
		.all(title, space) as number[];

function duplicate({ title, space }: Extract<DeviceCommand, { do: "duplicate" }>): void {
	if (copiesIn(title, space).length > 0) throw new Error(`${title} is already in ${space}`);
	const names = store.db.prepare("SELECT name FROM pragma_table_info('memory_items')").pluck();
	const columns = (names.all() as string[]).filter((name) => name !== "id");
	// Only one active copy in a session may hold a dedup key, and sync stores a second without one.
	const planted = new Map([
		["scope_id", "?"],
		["dedup_key", "NULL"],
	]);
	const values = columns.map((name) => planted.get(name) ?? name);
	store.db
		.prepare(
			`INSERT INTO memory_items (${columns}) SELECT ${values} FROM memory_items WHERE id = ?`,
		)
		.run(space, liveMemory(title));
}

function removeDuplicate({ title, space }: Extract<DeviceCommand, { do: "removeDuplicate" }>) {
	const [id, ...others] = copiesIn(title, space);
	const stored = store.db
		.prepare("SELECT COUNT(*) FROM memory_items WHERE title = ?")
		.pluck()
		.get(title);
	if (id === undefined || others.length > 0 || Number(stored) < 2)
		throw new Error(`${spec.id} holds no second copy of ${title} in ${space}`);
	store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
}

/** The stand-in for a value in the list, as `token` in core's unapplied-changes.ts makes it. */
const listToken = (field: "key" | "writer", value: string) =>
	createHash("sha256").update(`codemem:unapplied:${field}\0${value}`).digest("hex");

/**
 * Whether the list has a change to this version in this Space: its text, or the deletion of it. For
 * a live copy, an earlier text by the same writer counts too when it was refused for its author.
 */
function isListed(
	{ key, revision, space, live }: Omit<StoredCopy, "listed">,
	writer: string,
): boolean {
	const kinds = live ? "'content', 'move_new'" : "'deletion'";
	const entry = store.db.prepare(`SELECT 1 FROM unapplied_changes WHERE key_token = @key
		AND (version = @revision OR (@live AND version < @revision AND writer_token = @writer
			AND reason = 'author_not_checked' AND changed_at IS NOT NULL
			AND (SELECT COUNT(*) FROM memory_items WHERE import_key = @importKey) = 1))
		AND stream = @space AND dismissed_at IS NULL AND kind IN (${kinds})`);
	const tokens = { key: listToken("key", key), writer: listToken("writer", writer) };
	return (
		entry.get({ ...tokens, importKey: key, revision, space, live: Number(live) }) !== undefined
	);
}

function copies(): Pick<DeviceReport, "memories" | "extraCopies"> {
	const rows = store.db
		.prepare(`SELECT id, import_key AS key, title, active, body_text AS text, rev AS revision, scope_id AS space,
				COALESCE(json_extract(metadata_json, '$.clock_device_id'), origin_device_id) AS writer
			FROM memory_items ORDER BY title, active DESC, id`)
		.all() as Array<{
		id: number;
		key: string;
		title: string;
		active: number;
		text: string;
		revision: number;
		space: string;
		writer: string;
	}>;
	const memories: DeviceReport["memories"] = {};
	const extraCopies: DeviceReport["extraCopies"] = {};
	for (const { id, title, active, writer, ...row } of rows) {
		const received = !memoryWrittenHere(store.db, id, store.deviceId);
		const readable = active === 1 && store.get(id) !== null;
		const stored = { ...row, live: active === 1, readable, received };
		const copy = { ...stored, listed: isListed(stored, writer) };
		if (memories[title]) extraCopies[title] = [...(extraCopies[title] ?? []), copy];
		else memories[title] = copy;
	}
	return { memories, extraCopies };
}

const deletions = (): string[] =>
	store.db.prepare("SELECT DISTINCT import_key FROM memory_tombstones").pluck().all() as string[];

function members(): DeviceReport["members"] {
	const rows = store.db
		.prepare(`SELECT m.scope_id AS space, m.device_id AS device FROM scope_memberships m
			JOIN replication_scopes s ON s.scope_id = m.scope_id
			WHERE m.status = 'active' AND s.authority_type = 'coordinator'
				AND m.membership_epoch >= s.membership_epoch
			ORDER BY 1, 2`)
		.all() as Array<{ space: string; device: string }>;
	const report: DeviceReport["members"] = {};
	for (const { space, device } of rows) report[space] = [...(report[space] ?? []), device];
	return report;
}

function attempts(): DeviceReport["attempts"] {
	const rows = store.db
		.prepare(`SELECT peer_device_id AS peer, error, transport FROM sync_attempts
			WHERE id IN (SELECT MAX(id) FROM sync_attempts GROUP BY peer_device_id) ORDER BY 1`)
		.all() as Array<{ peer: string; error: string | null; transport: string | null }>;
	return Object.fromEntries(rows.map(({ peer, ...attempt }) => [peer, attempt]));
}

await serveChannel<DeviceCommand>((command) => {
	switch (command.do) {
		case "open":
			return open();
		case "clock":
			return;
		case "pair":
			return pair(command.payload);
		case "write":
			return write(command);
		case "edit":
			return edit(command);
		case "forget":
			return store.forget(liveMemory(command.title));
		case "filter":
			return filter(command);
		case "duplicate":
			return duplicate(command);
		case "removeDuplicate":
			return removeDuplicate(command);
		case "prune":
			return prune();
		case "relay":
			return useRelay(command.config);
		case "pass":
			return runTickOnce(
				dbPath,
				keysDir,
				store.scanner,
				undefined,
				relay?.reachability,
				undefined,
				heldPulls,
			);
		case "report":
			return {
				...copies(),
				deletions: deletions(),
				members: members(),
				attempts: attempts(),
			};
	}
});
process.exit(0);
