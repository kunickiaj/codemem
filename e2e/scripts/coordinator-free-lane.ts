/**
 * Drives sync without a coordinator inside one e2e peer container.
 *
 *   remember --title <t> --visibility shared|private   write a memory as this device
 *   forget --title <t>                                  forget it as this device
 *   serve --port <n>                                    sync listener with direct Noise on
 *   exchange --peer-device-id <id> --host <h> --port <n>
 *                                                       one exchange over direct Noise
 *   titles                                              active and forgotten titles
 *
 * `serve` turns direct Noise on for its own listener whatever the default, and `exchange`
 * starts the lane directly, because no sync pass starts it yet.
 * Pairing uses the real `codemem sync pair` commands, run by the scenario.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { directNoiseConnectionFactory } from "../../packages/core/src/direct-noise-client.ts";
import { ensureDeviceIdentity, MemoryStore } from "../../packages/core/src/index.ts";
import { syncCoordinatorFreeChannelOnce } from "../../packages/core/src/sync-channel-pass.ts";
import { DIRECT_NOISE_LOGICAL_ORIGIN } from "../../packages/core/src/direct-noise-upgrade.ts";
import {
	createGuardedSyncServer,
	createSyncApp,
	createSyncListenerLimiter,
} from "../../packages/viewer-server/src/index.ts";

const DB_PATH = "/data/mem.sqlite";
const KEYS_DIR = "/keys";
const PROJECT = "e2e-coordinator-free";

function option(name: string, fallback = ""): string {
	const index = process.argv.indexOf(`--${name}`);
	return index >= 0 ? String(process.argv[index + 1] ?? fallback) : fallback;
}

function openStore(): MemoryStore {
	process.env.CODEMEM_EMBEDDING_DISABLED = process.env.CODEMEM_EMBEDDING_DISABLED || "1";
	return new MemoryStore(DB_PATH);
}

function remember(store: MemoryStore): unknown {
	const title = option("title");
	const visibility = option("visibility", "shared") as "shared" | "private";
	const session = store.startSession({ cwd: "/workspace/e2e-coordinator-free", project: PROJECT });
	const id = store.remember(session, "discovery", title, `${title} body`, 0.5, [], { visibility });
	return { ok: true, id };
}

function forget(store: MemoryStore): unknown {
	const id = store.db
		.prepare("SELECT id FROM memory_items WHERE title = ? AND active = 1")
		.pluck()
		.get(option("title"));
	if (typeof id !== "number") throw new Error(`no active memory titled ${option("title")}`);
	store.forget(id);
	return { ok: true, id };
}

function titles(store: MemoryStore): unknown {
	const rows = store.db
		.prepare("SELECT title, active, visibility FROM memory_items ORDER BY title")
		.all() as Array<{ title: string; active: number; visibility: string | null }>;
	return {
		active: rows.filter((row) => row.active === 1).map((row) => row.title),
		forgotten: rows.filter((row) => row.active !== 1).map((row) => row.title),
		private: rows.filter((row) => row.visibility === "private").map((row) => row.title),
	};
}

async function serve(store: MemoryStore): Promise<void> {
	const viewerServer = createRequire(join(process.cwd(), "packages/viewer-server/package.json"));
	const { serve: listen } = (await import(
		viewerServer.resolve("@hono/node-server")
	)) as typeof import("@hono/node-server");
	const limiter = createSyncListenerLimiter();
	const app = createSyncApp({ storeFactory: () => store, syncRequestRateLimit: { limiter } });
	const port = Number(option("port", "7337"));
	listen(
		{
			fetch: app.fetch,
			hostname: "0.0.0.0",
			port,
			createServer: createGuardedSyncServer({
				limiter,
				directNoise: { storeFactory: () => store, keysDir: KEYS_DIR, active: true },
			}),
		},
		() => console.log(JSON.stringify({ ok: true, listening: port })),
	);
	await new Promise(() => {});
}

async function exchange(store: MemoryStore): Promise<unknown> {
	const peerDeviceId = option("peer-device-id");
	const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir: KEYS_DIR });
	const expectedPin = String(
		store.db
			.prepare("SELECT public_key FROM sync_peers WHERE peer_device_id = ?")
			.pluck()
			.get(peerDeviceId) ?? "",
	)
		.trim()
		.split(/\s+/)
		.slice(0, 2)
		.join(" ");
	const factory = directNoiseConnectionFactory({
		db: store.db,
		host: option("host"),
		port: Number(option("port", "7337")),
		localDeviceId,
		peerDeviceId,
		keysDir: KEYS_DIR,
		dbPath: DB_PATH,
		expectedPin,
	});
	const result = await syncCoordinatorFreeChannelOnce({
		db: store.db,
		peerDeviceId,
		logicalOrigin: DIRECT_NOISE_LOGICAL_ORIGIN,
		factory,
		keysDir: KEYS_DIR,
		dbPath: DB_PATH,
		scanner: store.scanner,
	});
	return { ...result, transport_failure: factory.lastFailure()?.message ?? null };
}

async function main(): Promise<void> {
	const command = process.argv[2];
	const store = openStore();
	if (command === "serve") return serve(store);
	try {
		const handlers: Record<string, () => unknown> = {
			remember: () => remember(store),
			forget: () => forget(store),
			titles: () => titles(store),
			exchange: () => exchange(store),
		};
		const handler = handlers[command ?? ""];
		if (!handler) throw new Error(`unknown command: ${command}`);
		console.log(JSON.stringify(await handler(), null, 2));
	} finally {
		store.close();
	}
}

await main();
