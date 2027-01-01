/**
 * The relay on the coordinator's own HTTP server, as a self-hosted coordinator runs it. Sockets,
 * proofs, admission and routes are the product's. Capacity and health aren't under test, so its
 * quota grants every request, and its readiness is written here instead of being probed.
 */
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import type { Server } from "node:http";
import Database from "better-sqlite3";
import { ADMISSION_BUDGET_SCHEMA_STATEMENTS } from "../../../core/src/admission-budget-schema.js";
import type { CoordinatorRelayAdmissionRuntimeOptions } from "../../../core/src/coordinator-relay-admission-route.js";
import { RELAY_ADMISSION_METADATA_SCHEMA_STATEMENTS } from "../../../core/src/relay-admission-metadata-schema.js";
import {
	RELAY_ADMISSION_PATH,
	type RelayGroupClientConfig,
	relayGroupClientConfig,
} from "../../../core/src/relay-client-config.js";
import { createRelayCoordinatorClient } from "../../../core/src/relay-coordinator-client.js";
import { parseRelayEd25519PublicKey } from "../../../core/src/relay-ed25519.js";
import { relayAuthorityId, relayBodyDigest } from "../../../core/src/relay-service-proof.js";
import { createRelayWebSocketRuntime } from "../../../core/src/relay-websocket-runtime.js";

const MiB = 1024 * 1024;
/** One fixed synthetic key, so a copy of the coordinator's files still names its relay. */
const PRIVATE_KEY = createPrivateKey({
	key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 7)]),
	format: "der",
	type: "pkcs8",
});

function servicePublicKey(): string {
	const rawKey = createPublicKey(PRIVATE_KEY).export({ format: "der", type: "spki" }).subarray(-32);
	const field = (bytes: Buffer) => {
		const length = Buffer.alloc(4);
		length.writeUInt32BE(bytes.length);
		return Buffer.concat([length, bytes]);
	};
	const wire = Buffer.concat([field(Buffer.from("ssh-ed25519")), field(rawKey)]);
	return `ssh-ed25519 ${wire.toString("base64")}`;
}

/**
 * What a device's relay client needs to reach this relay at the coordinator's loopback address.
 * Relay takes its identifiers from a coordinator's HTTPS address, so they name one here too.
 */
export function relayClientConfig(port: number, groupId: string): RelayGroupClientConfig {
	const address = `127.0.0.1:${port}`;
	const endpoint = {
		coordinatorId: `http://${address}`,
		origin: `http://${address}`,
		authorityId: relayAuthorityId(`https://${address}`),
		admissionUrl: `http://${address}${RELAY_ADMISSION_PATH}`,
		audienceOrigin: `wss://${address}`,
	};
	const config = relayGroupClientConfig(endpoint, groupId, servicePublicKey());
	return { ...config, url: config.url.replace("wss://", "ws://") };
}

export function relayAdmission(
	config: RelayGroupClientConfig,
): CoordinatorRelayAdmissionRuntimeOptions {
	return {
		namespaces: new Map([[config.groupId, config]]),
		externalPathname: RELAY_ADMISSION_PATH,
		ingressKey: "device-harness",
		servicePublicKey: config.servicePublicKey,
	};
}

/**
 * Relay admission reads the time from SQLite. This gives it the process clock. As SQLite's own, it
 * stands still while a statement runs, and it never runs back.
 */
export function installDatabaseClock(): void {
	const prepare = Database.prototype.prepare;
	const installed = new WeakSet<Database.Database>();
	let latest = 0;
	let running = false;
	const read = (): number => {
		if (running) return latest;
		running = true;
		queueMicrotask(() => {
			running = false;
		});
		latest = Math.max(latest, Date.now());
		return latest;
	};
	const clock = (format: unknown, time: unknown): string => {
		if (time !== "now") throw new Error("The harness clock only knows the current time");
		const ms = read();
		const iso = new Date(ms).toISOString();
		if (format === "%s") return String(Math.floor(ms / 1000));
		if (format === "%f") return iso.slice(17, 23);
		if (format === "%Y-%m-%dT%H:%M:%fZ") return iso;
		throw new Error(`The harness clock doesn't know the format ${format}`);
	};
	Database.prototype.prepare = function (this: Database.Database, sql: string) {
		if (!installed.has(this)) {
			installed.add(this);
			this.function("strftime", clock);
		}
		return prepare.call(this, sql);
	} as typeof prepare;
}

/** Writes the rows an operator's setup writes, once per coordinator database. */
function setUpAdmission(db: Database.Database, config: RelayGroupClientConfig): void {
	const { authorityId, groupId, relayAudienceId } = config;
	for (const statement of [
		...RELAY_ADMISSION_METADATA_SCHEMA_STATEMENTS,
		...ADMISSION_BUDGET_SCHEMA_STATEMENTS,
	])
		db.exec(statement);
	if (db.prepare("SELECT 1 FROM relay_admission_authority_policy").get()) return;
	const insert = (table: string, ...values: (string | number | null)[]) =>
		db.prepare(`INSERT INTO ${table} VALUES (${values.map(() => "?")})`).run(...values);
	insert("relay_admission_authority_policy", authorityId, 1, "enabled");
	insert("relay_admission_audiences", authorityId, relayAudienceId, "enabled", 1);
	insert("relay_admission_readiness", authorityId, "authority", "", 1, "tripped", null);
	insert("relay_admission_realms", authorityId, groupId, "enabled", 1);
	insert("relay_admission_readiness", authorityId, "realm", groupId, 1, "tripped", null);
	const allocate = db.prepare(`INSERT INTO admission_budget_allocations
		(authority_id, pool, audience_id, group_id, rate_per_min, burst) VALUES (?, ?, ?, ?, ?, ?)`);
	allocate.run(authorityId, "authority", "", "", 240, 128);
	allocate.run(authorityId, "device", "", "", 96, 16);
	allocate.run(authorityId, "device-registration", "", "", 2, 2);
	for (const pool of ["relay-route", "relay-registration"])
		for (const group of ["", groupId])
			allocate.run(authorityId, pool, relayAudienceId, group, 120, 64);
}

export interface RelayHost {
	/** Reports the relay as healthy now. Admission refuses a report that is a minute old. */
	reportHealthy(): void;
	/**
	 * Gives each device its whole budget again. A device's clock stands still during its pass and
	 * its relay client skips the wait between two connections, so the budget would run out in a
	 * pass that the coordinator admits over real time.
	 */
	refillDevices(): void;
}

export function openRelay(
	server: Server,
	{ dbPath, port, config }: { dbPath: string; port: number; config: RelayGroupClientConfig },
): RelayHost {
	const db = new Database(dbPath);
	db.transaction(() => setUpAdmission(db, config)).immediate();
	const keyId = relayBodyDigest(parseRelayEd25519PublicKey(config.servicePublicKey).wireKey);
	const reserve = async () => "reserved" as const;
	let elapsed = 0;
	createRelayWebSocketRuntime({
		server,
		path: new URL(config.url).pathname,
		enabled: true,
		relay: {
			namespace: config,
			signer: { keyId, sign: async (bytes) => new Uint8Array(sign(null, bytes, PRIVATE_KEY)) },
			coordinator: createRelayCoordinatorClient({
				url: `http://127.0.0.1:${port}${RELAY_ADMISSION_PATH}`,
				allowLoopbackHttp: true,
			}),
			quota: { reserve },
			limits: {
				sockets: 128,
				pendingSockets: 16,
				routes: 8,
				deviceRoutes: 4,
				queuedBytes: 4 * MiB,
				deviceQueuedBytes: 2 * MiB,
				coordinatorTimeoutMs: 10_000,
				quotaTimeoutMs: 3_000,
			},
		},
		limits: { sockets: 128, pendingSockets: 16, writeBytes: 2 * MiB },
		reserveUpgrade: reserve,
		// All devices share one loopback address, so its limit on new connections would hit them.
		addressMonotonicMs: () => (elapsed += 60_000),
	});
	const report = db.prepare(`UPDATE relay_admission_readiness
		SET revision = revision + 1, state = 'ready', observed_at_ms = ? WHERE scope = ?`);
	const reportHealthy = db.transaction(() => {
		for (const scope of ["authority", "realm"]) report.run(Date.now(), scope);
	});
	const refill = db.prepare(`UPDATE admission_budget_buckets
		SET units = last_capacity - 60000, granted = 1, exec_id = lower(hex(randomblob(16)))
		WHERE pool = 'device' AND last_capacity > 0`);
	return {
		reportHealthy: () => reportHealthy.immediate(),
		refillDevices: () => void refill.run(),
	};
}
