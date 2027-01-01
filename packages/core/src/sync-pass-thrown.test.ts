import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect } from "./db.js";
import * as exchangePass from "./exchange-sync-pass.js";
import { runSyncDaemon, runTickOnce, type SyncDaemonReachability } from "./sync-daemon.js";
import { DeviceIdentityError } from "./sync-identity.js";
import type { SyncResult } from "./sync-pass.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

vi.mock("./exchange-peer-kind.js", async (original) => ({
	...(await original<typeof import("./exchange-peer-kind.js")>()),
	syncsOverExchange: () => true,
}));

const worked: SyncResult = { ok: true, opsIn: 0, opsOut: 0, addressErrors: [] };
const sqlite = (code: string, message: string) => Object.assign(new Error(message), { code });

let dir = "";
let path = "";
let other: InstanceType<typeof Database>;
/** The peers whose pass began, in order. */
let begun: string[];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-thrown-pass-"));
	path = join(dir, "mem.sqlite");
	const db = connect(path);
	initTestSchema(db);
	insertTestPeer(db, "peer-1");
	insertTestPeer(db, "peer-2");
	db.close();
	other = new Database(path);
	begun = [];
});
afterEach(() => {
	vi.restoreAllMocks();
	if (other.inTransaction) other.exec("ROLLBACK");
	other.close();
	rmSync(dir, { recursive: true, force: true });
});

/** The first peer's pass throws, and the second one's works. */
function passes(error: Error, before?: (db: Database.Database) => void) {
	vi.spyOn(exchangePass, "runExchangeSyncPass").mockImplementation(async (db, peer) => {
		begun.push(peer);
		if (peer !== "peer-1") return worked;
		db.pragma("busy_timeout = 100");
		before?.(db);
		throw error;
	});
}

async function tick(
	error: Error,
	{
		before,
		reachability,
	}: {
		before?: (db: Database.Database) => void;
		reachability?: SyncDaemonReachability;
	} = {},
) {
	passes(error, before);
	await runTickOnce(path, join(dir, "keys"), undefined, undefined, reachability);
}

const attempts = () => other.prepare("SELECT peer_device_id, ok, error FROM sync_attempts").all();
const daemon = () =>
	other.prepare("SELECT last_error, phase FROM sync_daemon_state").get() as
		| { last_error: string | null; phase: string | null }
		| undefined;
const peerError = () =>
	other.prepare("SELECT last_error FROM sync_peers WHERE peer_device_id = 'peer-1'").pluck().get();

describe("a sync pass that throws", () => {
	it.each([
		["with only direct addresses", undefined],
		["with a relay route", { logicalOrigin: "https://peer.invalid" } as SyncDaemonReachability],
	])("is that device's failure, and the next device still syncs %s", async (_way, reachability) => {
		await tick(new Error("unexpected"), { reachability });

		expect(begun).toEqual(["peer-1", "peer-2"]);
		expect(attempts()).toEqual([{ peer_device_id: "peer-1", ok: 0, error: "unexpected" }]);
		expect(peerError()).toBe("unexpected");
		expect(daemon()?.last_error).toBeNull();
	});

	it.each([
		sqlite("SQLITE_BUSY_SNAPSHOT", "database is locked"),
		sqlite("SQLITE_CONSTRAINT_UNIQUE", "UNIQUE constraint failed"),
	])("goes on to the next device after $code", async (error) => {
		await tick(error);

		expect(begun).toEqual(["peer-1", "peer-2"]);
		expect(attempts()).toMatchObject([{ error: error.message }]);
	});

	it("is recorded once the store is free, when it is still locked as the pass ends", async () => {
		const error = sqlite("SQLITE_BUSY", "database is locked");
		await tick(error, { before: () => other.exec("BEGIN IMMEDIATE") });
		other.exec("ROLLBACK");
		expect(attempts()).toEqual([]);

		await tick(error);

		expect(attempts()).toHaveLength(2);
	});

	it("records nothing for a pairing made while it ran", async () => {
		const pairAgain = () =>
			other.exec(
				"UPDATE sync_peers SET pairing_instance_id = 'new' WHERE peer_device_id = 'peer-1'",
			);

		await tick(new Error("unexpected"), { before: pairAgain });

		expect(attempts()).toEqual([]);
		expect(peerError()).toBeNull();
	});

	it.each(["needs_attention", "space_copy_incomplete"])("leaves `%s` in place", async (phase) => {
		other.prepare("INSERT OR REPLACE INTO sync_daemon_state (id, phase) VALUES (1, ?)").run(phase);

		await tick(new Error("unexpected"));

		expect(begun).toEqual(["peer-1", "peer-2"]);
		expect(daemon()?.phase).toBe(phase);
	});

	it("keeps a block without waiting for a locked store, until a tick in which no pass throws", async () => {
		other
			.prepare("INSERT OR REPLACE INTO sync_daemon_state (id, phase) VALUES (1, 'needs_attention')")
			.run();
		const waited = 1_000;
		let thrownAt = 0;

		await tick(sqlite("SQLITE_BUSY", "database is locked"), {
			before: (db) => {
				db.pragma(`busy_timeout = ${waited}`);
				other.exec("BEGIN IMMEDIATE");
				thrownAt = performance.now();
			},
		});

		expect(performance.now() - thrownAt).toBeLessThan(waited / 2);
		expect(begun).toEqual(["peer-1", "peer-2"]);
		other.exec("ROLLBACK");
		expect(daemon()).toMatchObject({ phase: "needs_attention", last_error: null });

		await tick(new Error("unexpected"));
		expect(daemon()?.phase).toBe("needs_attention");

		vi.mocked(exchangePass.runExchangeSyncPass).mockResolvedValue(worked);
		await runTickOnce(path, join(dir, "keys"));
		expect(daemon()?.phase).toBeNull();
	});
});

describe("a tick ends with the error", () => {
	it.each([
		["a damaged store", sqlite("SQLITE_CORRUPT", "database disk image is malformed")],
		["a full disk", sqlite("SQLITE_FULL", "database or disk is full")],
		["a store without a table", sqlite("SQLITE_ERROR", "no such table: sync_peers")],
		[
			"this device's key",
			new DeviceIdentityError("device_identity_private_key_missing", "key missing"),
		],
	])("about %s", async (_what, error) => {
		await tick(error);

		expect(begun).toEqual(["peer-1"]);
		expect(attempts()).toEqual([]);
		expect(daemon()?.last_error).toBe(error.message);
	});

	it("of a pass whose route was cancelled", async () => {
		const stop = new AbortController();

		await tick(new Error("stopped"), {
			before: () => stop.abort(),
			// Only this device's route carries the signal.
			reachability: {
				forPeer: () => ({ logicalOrigin: "https://peer.invalid", signal: stop.signal }) as never,
				clients: () => [],
			},
		});

		expect(begun).toEqual(["peer-1"]);
		expect(attempts()).toEqual([]);
	});

	const noRoute = { forPeer: () => undefined, clients: () => [] };
	it.each([
		["has only direct addresses", undefined, false],
		["has no relay route for the device", noRoute, false],
		["is stopped by the relay's signal alone", noRoute, true],
	])("of a pass during which a daemon stops that %s", async (_what, resolver, byRelay) => {
		const stop = new AbortController();
		const testEnd = new AbortController();
		passes(new Error("stopped"), () => stop.abort());
		const ended = new Promise<void>((resolve) => {
			const close = Database.prototype.close;
			vi.spyOn(Database.prototype, "close").mockImplementation(function (this: typeof other) {
				// The tick closes its store last.
				if (begun.length > 0) resolve();
				return close.call(this);
			});
		});

		void runSyncDaemon({
			dbPath: path,
			keysDir: join(dir, "keys"),
			signal: byRelay ? testEnd.signal : stop.signal,
			reachability: resolver && { ...resolver, signal: byRelay ? stop.signal : undefined },
		});
		await ended;
		testEnd.abort();

		expect(begun).toEqual(["peer-1"]);
		expect(attempts()).toEqual([]);
	});
});
