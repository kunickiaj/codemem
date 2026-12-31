/* codemem-qv7pf: another writer holds the store from the apply of a pull through its reporting. */
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { createRelayPeerClient } from "./relay-peer-client.js";
import { relayAudienceId, relayBodyDigest } from "./relay-service-proof.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import * as syncAuth from "./sync-auth.js";
import * as channelPass from "./sync-channel-pass.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as syncIdentity from "./sync-identity.js";
import { fingerprintPublicKey } from "./sync-identity.js";
import { writeKeptSyncAttempts } from "./sync-locked-store.js";
import { runSyncPass } from "./sync-orchestration.js";
import * as syncPass from "./sync-pass.js";
import { isConnectivityError, recordSyncAttempt, syncOnce } from "./sync-pass.js";
import { runReachableSyncPass } from "./sync-reachability-pass.js";

vi.mock("./sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("./sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

const PEER = "peer-1";
const SPACE = "acme-work";
const BUSY_TIMEOUT_MS = 400;

let dir: string;
let store: MemoryStore;
let other: InstanceType<typeof Database>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-locked-pass-"));
	const path = join(dir, "mem.sqlite");
	store = new MemoryStore(path);
	store.db
		.prepare(
			`INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, public_key, created_at)
			 VALUES (?, ?, ?, ?)`,
		)
		.run(PEER, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), CANONICAL_PUBLIC_KEY, "2026-01-01");
	store.db
		.prepare(
			`INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, updated_at)
			 VALUES (?, '2025-12-31T00:00:00Z|op-0', '2026-01-01')`,
		)
		.run(PEER);
	store.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
	other = new Database(path);
	vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue(["local-device", "ed25519 AAAA"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
});

afterEach(() => {
	vi.restoreAllMocks();
	if (other.inTransaction) other.exec("ROLLBACK");
	other.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

const reset = {
	generation: 1,
	snapshot_id: "snap-1",
	baseline_cursor: null,
	retained_floor_cursor: null,
};

const remoteOp = {
	op_id: "remote-op-1",
	entity_type: "memory_item",
	entity_id: "key:locked-1",
	op_type: "upsert",
	payload_json: JSON.stringify({
		kind: "discovery",
		title: "Remote title",
		body_text: "Remote body",
		active: 1,
		created_at: "2026-01-01T00:00:00Z",
		updated_at: "2026-01-01T00:00:00Z",
		origin_device_id: PEER,
	}),
	clock_rev: 1,
	clock_updated_at: "2026-01-01T00:00:00Z",
	clock_device_id: PEER,
	device_id: PEER,
	created_at: "2026-01-01T00:00:00Z",
};

/** Answers a peer's pull, and takes the write lock just as the pulled change is handed over. */
const lockingPeer: RequestJsonExecutor = async (method, url) => {
	const { pathname } = new URL(url);
	if (pathname === "/v1/status") {
		return [
			200,
			{
				fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
				protocol_version: "2",
				sync_reset: reset,
			},
		];
	}
	if (method === "GET" && pathname === "/v1/ops") {
		other.exec("BEGIN IMMEDIATE");
		return [
			200,
			{
				reset_required: false,
				...reset,
				ops: [remoteOp],
				next_cursor: "2026-01-01T00:00:00Z|remote-op-1",
				skipped: 0,
			},
		];
	}
	return [200, { applied: 0, skipped: 0, errors: [] }];
};

/** Grants the Space to both devices, with the proofs a coordinator refresh would leave. */
async function grantSpace(): Promise<void> {
	const at = "2026-01-01T00:00:00Z";
	store.db
		.prepare(
			`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			 group_id, membership_epoch, status, created_at, updated_at)
			 VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`,
		)
		.run(SPACE, SPACE, at, at);
	for (const device of [PEER, "local-device"])
		store.db
			.prepare(
				`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				 updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`,
			)
			.run(SPACE, device, at);
	recordTestLocalIdentity(store.db, "local-device");
	await refreshTestScopeRows(store.db);
}

/** Also advertises a Space, and takes the write lock as that Space's snapshot is handed over. */
const lockingSpacePeer: RequestJsonExecutor = async (method, url) => {
	const { pathname, searchParams } = new URL(url);
	if (pathname === "/v1/status") {
		const [status, body] = await lockingPeer(method, url, {});
		return [
			status,
			{
				...body,
				sync_capability: "scoped",
				authorized_scopes: [
					{
						scope_id: SPACE,
						label: SPACE,
						authority_type: "coordinator",
						membership_epoch: 1,
						sync_reset: { ...reset, scope_id: SPACE },
					},
				],
			},
		];
	}
	if (pathname === "/v1/snapshot") {
		other.exec("BEGIN IMMEDIATE");
		const item = { ...remoteOp, payload_json: remoteOp.payload_json };
		return [
			200,
			{ ...reset, scope_id: SPACE, items: [item], next_page_token: null, has_more: false },
		];
	}
	if (method === "GET" && pathname === "/v1/ops") {
		return [200, { reset_required: false, ...reset, ops: [], next_cursor: null, skipped: 0 }];
	}
	expect(searchParams.size).toBe(0);
	return [200, { applied: 0, skipped: 0, errors: [] }];
};

const attempts = () =>
	store.db.prepare("SELECT ok, error FROM sync_attempts ORDER BY id").all() as Array<{
		ok: number;
		error: string | null;
	}>;

const asRow = ({ error }: { error: string }) => ({ ok: 0, error });

describe("a pull that gives up on a locked store", () => {
	it("returns the failure after one wait, and records it with the next write", async () => {
		const started = performance.now();

		const result = await syncOnce(store.db, PEER, ["http://127.0.0.1:9090"], {
			requestExecutor: lockingPeer,
		});

		expect(result.ok).toBe(false);
		expect(result.error).toContain("database is locked");
		expect(performance.now() - started).toBeLessThan(2 * BUSY_TIMEOUT_MS);

		other.exec("ROLLBACK");
		recordSyncAttempt(store.db, PEER, { ok: true });
		// The failure isn't lost, and it doesn't take the place of the newer attempt.
		expect(attempts()).toEqual([
			{ ok: 0, error: expect.stringContaining("database is locked") },
			{ ok: 1, error: null },
		]);
	});

	it("does the same when the pull from a Space gives up", async () => {
		await grantSpace();
		const started = performance.now();

		const result = await syncOnce(store.db, PEER, ["http://127.0.0.1:9090"], {
			requestExecutor: lockingSpacePeer,
		});

		expect(result.perScopeResults?.[0]?.error).toContain("database is locked");
		expect(result.ok).toBe(false);
		expect(performance.now() - started).toBeLessThan(2 * BUSY_TIMEOUT_MS);
		expect(attempts()).toEqual([]);

		other.exec("ROLLBACK");
		writeKeptSyncAttempts(store.db);
		expect(attempts()).toEqual([{ ok: 0, error: expect.stringContaining("database is locked") }]);
	});

	it("does the same when a first sync gives up on a Space", async () => {
		await grantSpace();
		store.db.prepare("DELETE FROM replication_cursors").run();
		const started = performance.now();

		const result = await syncOnce(store.db, PEER, ["http://127.0.0.1:9090"], {
			requestExecutor: async (method, url, options) => {
				const { pathname, searchParams } = new URL(url);
				if (pathname === "/v1/snapshot" && !searchParams.get("scope_id"))
					return [200, { ...reset, items: [], next_page_token: null, has_more: false }];
				return lockingSpacePeer(method, url, options);
			},
		});

		expect(result.perScopeResults?.[0]?.error).toContain("database is locked");
		expect(result.error).toContain("database is locked");
		expect(performance.now() - started).toBeLessThan(2 * BUSY_TIMEOUT_MS);
	});

	it("returns a network failure while another writer holds the store", async () => {
		const result = await syncOnce(store.db, PEER, ["http://127.0.0.1:9090"], {
			requestExecutor: async (method, url, options) => {
				if (new URL(url).pathname !== "/v1/ops") return lockingPeer(method, url, options);
				other.exec("BEGIN IMMEDIATE");
				throw new Error("connection dropped");
			},
		});

		expect(result.error).toContain("connection dropped");
		other.exec("ROLLBACK");
		writeKeptSyncAttempts(store.db);
		expect(attempts()).toEqual([{ ok: 0, error: expect.stringContaining("connection dropped") }]);
	});
});

const failed = (error: string) => ({ ok: false, error });

/** Records each attempt while another connection holds the store, then lets it go. */
function recordWhileLocked(db: MemoryStore["db"], ...errors: string[]): void {
	other.exec("BEGIN IMMEDIATE");
	for (const error of errors) recordSyncAttempt(db, PEER, failed(error));
	other.exec("ROLLBACK");
}

describe("a failed attempt kept while the store is locked", () => {
	it("doesn't wait, whatever its error says", () => {
		other.exec("BEGIN IMMEDIATE");
		const started = performance.now();

		recordSyncAttempt(store.db, PEER, failed("channel pull failed"));

		expect(performance.now() - started).toBeLessThan(BUSY_TIMEOUT_MS / 2);
		other.exec("ROLLBACK");
		writeKeptSyncAttempts(store.db);
		expect(attempts()).toEqual([{ ok: 0, error: "channel pull failed" }]);
	});

	it("is written by a later connection after its own has closed", () => {
		const first = new Database(store.db.name);
		recordWhileLocked(first, "first");
		first.close();

		recordSyncAttempt(store.db, PEER, failed("second"));

		expect(attempts()).toEqual([failed("first"), failed("second")].map(asRow));
	});

	it("is found under either spelling of the database path", () => {
		const spelled = new Database(relative(process.cwd(), store.db.name));
		recordWhileLocked(spelled, "first");
		spelled.close();

		writeKeptSyncAttempts(store.db);

		expect(attempts()).toEqual([asRow(failed("first"))]);
	});

	it("is dropped once the pairing it began under has ended", () => {
		store.db
			.prepare("UPDATE sync_peers SET pairing_instance_id = 'new' WHERE peer_device_id = ?")
			.run(PEER);
		other.exec("BEGIN IMMEDIATE");
		recordSyncAttempt(store.db, PEER, { ...failed("late"), pairingInstanceId: "old" });
		other.exec("ROLLBACK");

		writeKeptSyncAttempts(store.db);

		expect(attempts()).toEqual([]);
	});

	it("is dropped once its peer has been removed", () => {
		store.db.prepare("UPDATE sync_peers SET pairing_instance_id = NULL").run();
		recordWhileLocked(store.db, "late");
		store.db.prepare("DELETE FROM sync_peers").run();

		writeKeptSyncAttempts(store.db);

		expect(attempts()).toEqual([]);
	});

	it("keeps the time it failed, and goes in ahead of the newer attempt", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime("2026-01-01T10:00:00Z");
		recordWhileLocked(store.db, "earlier");
		vi.setSystemTime("2026-01-01T11:00:00Z");

		recordSyncAttempt(store.db, PEER, failed("later"));
		vi.useRealTimers();

		expect(
			store.db.prepare("SELECT error, started_at FROM sync_attempts ORDER BY id").all(),
		).toEqual([
			{ error: "earlier", started_at: "2026-01-01T10:00:00.000Z" },
			{ error: "later", started_at: "2026-01-01T11:00:00.000Z" },
		]);
	});

	it("is one of at most 100, and the oldest goes first", () => {
		const errors = Array.from({ length: 102 }, (_, index) => `failure ${index}`);
		store.db.pragma("busy_timeout = 0");
		recordWhileLocked(store.db, ...errors);

		writeKeptSyncAttempts(store.db);

		expect(attempts().map((row) => row.error)).toEqual(errors.slice(2));
	});

	it("doesn't hold back the newer attempt when it can't be written itself", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		recordWhileLocked(store.db, "unwritable");
		store.db.exec(`CREATE TRIGGER refuse_row BEFORE INSERT ON sync_attempts
			WHEN NEW.error = 'unwritable' BEGIN SELECT RAISE(ABORT, 'refused'); END`);

		recordSyncAttempt(store.db, PEER, { ok: true });
		recordSyncAttempt(store.db, PEER, failed("after"));

		expect(attempts()).toEqual([{ ok: 1, error: null }, asRow(failed("after"))]);
	});

	it("is dropped when the peer is paired only after it failed", () => {
		store.db.prepare("DELETE FROM sync_peers").run();
		recordWhileLocked(store.db, "before pairing");
		store.db
			.prepare("INSERT INTO sync_peers (peer_device_id, created_at) VALUES (?, ?)")
			.run(PEER, "2026-01-02");

		writeKeptSyncAttempts(store.db);

		expect(attempts()).toEqual([]);
	});

	it("is dropped for a replaced pairing when the store is free too", () => {
		recordSyncAttempt(store.db, PEER, { ...failed("late"), pairingInstanceId: "old" });

		expect(attempts()).toEqual([]);
	});

	it("goes in ahead of a success that waits for the same writer", async () => {
		recordWhileLocked(store.db, "earlier");
		// The other writer holds the store from another thread, and lets go during the wait.
		const writer = new Worker(
			`const { parentPort, workerData } = require("node:worker_threads");
			const db = new (require(workerData.sqlite))(workerData.path);
			db.exec("BEGIN IMMEDIATE");
			parentPort.postMessage("locked");
			setTimeout(() => { db.exec("COMMIT"); db.close(); }, 100);`,
			{
				eval: true,
				workerData: {
					sqlite: createRequire(import.meta.url).resolve("better-sqlite3"),
					path: store.db.name,
				},
			},
		);
		await once(writer, "message");

		recordSyncAttempt(store.db, PEER, { ok: true });
		await once(writer, "exit");

		expect(attempts()).toEqual([asRow(failed("earlier")), { ok: 1, error: null }]);
	});

	it("never also leaves a successful row for the same pass", () => {
		other.exec("BEGIN IMMEDIATE");
		expect(() => recordSyncAttempt(store.db, PEER, { ok: true })).toThrow("database is locked");
		other.exec("ROLLBACK");

		writeKeptSyncAttempts(store.db);

		expect(attempts()).toEqual([]);
	});

	it("doesn't count as a peer that couldn't be reached", () => {
		expect(isConnectivityError("a: timed out || b: database is locked")).toBe(false);
		expect(isConnectivityError("a: timed out")).toBe(true);
	});
});

describe("a direct pass with a relay configured", () => {
	it("returns its result when the failed receive can't be noted", async () => {
		const result = {
			ok: false,
			error: "refused",
			receiveFailureCode: "scope_rejected" as const,
			opsIn: 0,
			opsOut: 0,
			addressErrors: [],
		};
		vi.spyOn(syncPass, "syncOnce").mockResolvedValue(result);
		other.exec("BEGIN IMMEDIATE");

		const reached = await runReachableSyncPass(store.db, PEER, [], {
			reachability: { scopeId: SPACE, logicalOrigin: "https://peer.invalid", relay: undefined },
		});

		expect(reached.error).toBe("refused");
	});
});

describe("a relay pass", () => {
	/** A client the reachability pass accepts. The exchange over it is mocked. */
	function relayClient() {
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
		const wire = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), raw]);
		const pin = `ssh-ed25519 ${wire.toString("base64")}`;
		return createRelayPeerClient({
			enabled: false,
			url: "wss://relay.invalid/v1/relay",
			servicePublicKey: pin,
			deviceId: "local-device",
			localIdentity: { key: privateKey, expectedPin: pin },
			authorityId: "authority",
			groupId: "group",
			relayAudienceId: relayAudienceId("wss://relay.invalid", relayBodyDigest(wire)),
			externalPathname: "/v1/relay/admission-check",
			coordinator: { check: vi.fn(async () => null) },
			resolvePeerPin: () => pin,
			validateLocal: () => true,
			onInbound: vi.fn(async () => {}),
		});
	}

	const relayPass = (during: () => void) => {
		vi.spyOn(channelPass, "syncScopedChannelOnce").mockImplementation(async () => {
			during();
			return {
				ok: false,
				scope_id: SPACE,
				opsIn: 0,
				opsOut: 0,
				bootstrapped: false,
				error: "relay refused",
				relayFailureReason: "relay_rejected",
			};
		});
		return runSyncPass(store.db, PEER, {
			reachability: {
				scopeId: SPACE,
				logicalOrigin: "https://peer.invalid",
				relay: relayClient(),
			},
		});
	};

	it("returns the relay's refusal while another writer holds the store", async () => {
		const result = await relayPass(() => other.exec("BEGIN IMMEDIATE"));

		expect(result.error).toBe("relay refused");
	});

	it("records nothing against a pairing made while it ran", async () => {
		await relayPass(() => {
			other
				.prepare("UPDATE sync_peers SET pairing_instance_id = 'new' WHERE peer_device_id = ?")
				.run(PEER);
		});

		expect(attempts()).toEqual([]);
	});
});
