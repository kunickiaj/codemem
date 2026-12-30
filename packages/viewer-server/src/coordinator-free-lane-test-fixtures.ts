import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ensureDeviceIdentity,
	fingerprintPublicKey,
	initTestSchema,
	loadPublicKey,
	MemoryStore,
	recordPairAcceptance,
} from "@codemem/core";
import Database from "better-sqlite3";
import { vi } from "vitest";
import type { OwnedPeerHttpConnection } from "../../core/src/peer-http-client.js";
import { servePeerHttpConnection } from "../../core/src/peer-http-server.js";
import { syncCoordinatorFreeChannelOnce } from "../../core/src/sync-channel-pass.js";
import type { SyncScopeResult } from "../../core/src/sync-pass.js";
import { updatePeerAddresses } from "../../core/src/sync-peer-addresses.js";
import {
	createSyncChannelDispatcher,
	type SyncChannelRequest,
	type SyncChannelResponse,
} from "./sync-channel-dispatch.js";
import { openNoisePair } from "./sync-channel-pass-test-fixtures.js";

/*
 * Two devices with no coordinator, paired as `sync pair --accept` pairs them, exchanging over
 * a real in-memory direct Noise channel. A test file calls laneSetup and laneTeardown around
 * each test.
 */

export const LANE_ORIGIN = "https://peer.invalid";
export const LANE_CURSOR_SCOPE = "coordinator-free-lane";

export type LaneIntercept = (request: SyncChannelRequest) => SyncChannelResponse | null;

export interface LaneExchangeOptions {
	intercept?: LaneIntercept;
	/** Runs once the server has built its reply but has not sent any of it. */
	prepared?: (request: SyncChannelRequest, reply: SyncChannelResponse) => void;
	limit?: number;
	/** Largest single entry the server's channel sends. */
	maxEntryBytes?: number;
}

let directory = "";
const cleanups: (() => unknown)[] = [];

export function laneSetup(): void {
	directory = mkdtempSync(join(tmpdir(), "codemem-coordinator-free-lane-"));
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
}

export async function laneTeardown(): Promise<void> {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
}

export interface LaneDevice {
	name: string;
	store: MemoryStore;
	keysDir: string;
	dbPath: string;
	deviceId: string;
	publicKey: string;
	pin: string;
}

/**
 * A device with its own keys and store. SQLite flushes the database to disk only while the store
 * opens it. Otherwise a test waits for dozens of flushes, which can take over 10 seconds on a busy
 * disk. No test here needs a store that survives a crash of the machine.
 */
export function laneDevice(name: string): LaneDevice {
	const keysDir = join(directory, `${name}-keys`);
	const dbPath = join(directory, `${name}.sqlite`);
	const db = new Database(dbPath);
	db.pragma("synchronous = OFF");
	db.pragma("journal_mode = WAL");
	initTestSchema(db);
	const [deviceId] = ensureDeviceIdentity(db, { keysDir });
	db.close();
	const publicKey = loadPublicKey(keysDir) ?? "";
	const store = new MemoryStore(dbPath, { keysDir });
	store.db.pragma("synchronous = OFF");
	cleanups.push(() => store.close());
	const pin = publicKey.trim().split(/\s+/).slice(0, 2).join(" ");
	return { name, store, keysDir, dbPath, deviceId, publicKey, pin };
}

/** What `sync pair --accept` saves on each side. */
export function lanePair(a: LaneDevice, b: LaneDevice): void {
	for (const [self, other] of [
		[a, b],
		[b, a],
	] as const) {
		updatePeerAddresses(self.store.db, other.deviceId, ["127.0.0.1:7337"], {
			pinnedFingerprint: fingerprintPublicKey(other.publicKey),
			publicKey: other.publicKey,
			replaceTrust: true,
		});
		recordPairAcceptance(self.store.db, other.deviceId);
	}
}

/** A memory this device writes, under an import key the test chooses so page order is known. */
export function laneRemember(
	d: LaneDevice,
	title: string,
	options: { visibility?: "private" | "shared"; body?: string; importKey?: string } = {},
): number {
	const session = d.store.startSession({ cwd: directory, project: "lane" });
	const id = d.store.remember(
		session,
		"discovery",
		title,
		options.body ?? `${title} body`,
		0.5,
		[],
		{
			visibility: options.visibility ?? "shared",
		},
	);
	if (options.importKey)
		d.store.db
			.prepare("UPDATE memory_items SET import_key = ? WHERE id = ?")
			.run(options.importKey, id);
	return Number(id);
}

export function laneActiveTitles(d: LaneDevice): unknown[] {
	return d.store.db
		.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY title")
		.pluck()
		.all();
}

function channelTo(server: LaneDevice, client: LaneDevice, options: LaneExchangeOptions) {
	const dispatch = createSyncChannelDispatcher({
		storeFactory: () => server.store,
		mode: "noise-direct",
		maxEntryBytes: options.maxEntryBytes,
	});
	return {
		async open() {
			const noise = await openNoisePair({
				clientKeysDir: client.keysDir,
				clientPin: client.pin,
				serverKeysDir: server.keysDir,
				serverPin: server.pin,
			});
			cleanups.push(() => noise.close());
			void servePeerHttpConnection(noise.targetOwner, {
				origin: LANE_ORIGIN,
				async dispatch(request) {
					const intercepted = options.intercept?.(request);
					if (intercepted) return intercepted;
					vi.stubEnv("CODEMEM_KEYS_DIR", server.keysDir);
					const reply = await dispatch({ ...request, peerDeviceId: client.deviceId });
					options.prepared?.(request, reply);
					return reply;
				},
			}).catch(() => {});
			return noise.sourceOwner as OwnedPeerHttpConnection;
		},
	};
}

/** One exchange `client` starts with `server`. */
export function laneExchange(
	server: LaneDevice,
	client: LaneDevice,
	options: LaneExchangeOptions = {},
): Promise<SyncScopeResult> {
	return syncCoordinatorFreeChannelOnce({
		db: client.store.db,
		peerDeviceId: server.deviceId,
		logicalOrigin: LANE_ORIGIN,
		factory: channelTo(server, client, options),
		keysDir: client.keysDir,
		dbPath: client.dbPath,
		scanner: client.store.scanner,
		limit: options.limit,
	});
}

/** A JSON reply the intercept sends in the server's place. */
export function laneReply(status: number, body: unknown): SyncChannelResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		bodyBytes: new TextEncoder().encode(JSON.stringify(body)),
	};
}
