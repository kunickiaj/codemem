/**
 * One device of the harness: a store, keys and config file of its own, the sync listener `serve`
 * runs, and the sync daemon's pass, run when the driver asks. Memories are written, corrected and
 * forgotten through the store methods the product uses.
 *
 * Started by `harness.ts`, which passes a DeviceSpec as the only argument. Stopping the process and
 * starting it again on the same directory is a restart.
 */
import { join } from "node:path";
import {
	buildPairingPayload,
	ensureDeviceIdentity,
	fingerprintPublicKey,
	loadPublicKey,
	MemoryStore,
	recordPairingTransportEvidence,
	updatePeerAddresses,
} from "@codemem/core";
import { serve } from "@hono/node-server";
import { connectUpgraded } from "../../../core/src/db.js";
import { HeldPullWaits } from "../../../core/src/held-pull-waits.js";
import { memoryWrittenHere } from "../../../core/src/memory-copy-provenance.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "../../../core/src/project.js";
import { runTickOnce } from "../../../core/src/sync-daemon.js";
import type { PairingPayload } from "../../../core/src/sync-transport-evidence.js";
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
	const createServer = createGuardedSyncServer({ limiter, directNoise: { storeFactory, keysDir } });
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

function memories(): DeviceReport["memories"] {
	const rows = store.db
		.prepare(`SELECT id, import_key AS key, title, active, body_text AS text, rev AS revision, scope_id AS space
			FROM memory_items ORDER BY title, active`)
		.all() as Array<{
		id: number;
		key: string;
		title: string;
		active: number;
		text: string;
		revision: number;
		space: string;
	}>;
	const report: DeviceReport["memories"] = {};
	for (const { id, title, active, ...copy } of rows) {
		if (active === 1 && report[title]?.live) throw new Error(`Two live copies of ${title}`);
		const received = !memoryWrittenHere(store.db, id, store.deviceId);
		const readable = active === 1 && store.get(id) !== null;
		report[title] = { ...copy, live: active === 1, readable, received };
	}
	return report;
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
		case "pass":
			return runTickOnce(
				dbPath,
				keysDir,
				store.scanner,
				undefined,
				undefined,
				undefined,
				undefined,
				heldPulls,
			);
		case "report":
			return {
				memories: memories(),
				deletions: deletions(),
				members: members(),
				attempts: attempts(),
			};
	}
});
process.exit(0);
