/* codemem-3g8y3: after a failed pass the daemon's status writes don't wait for a locked store. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect } from "./db.js";
import { runTickOnce, type SyncDaemonTickCallback } from "./sync-daemon.js";
import * as orchestration from "./sync-orchestration.js";
import type { SyncResult } from "./sync-pass.js";
import { initTestSchema } from "./test-utils.js";

const BUSY_TIMEOUT_MS = 400;

let dir: string;
let path: string;
let other: InstanceType<typeof Database>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-locked-status-"));
	path = join(dir, "mem.sqlite");
	const db = connect(path);
	initTestSchema(db);
	for (const peer of ["peer-1", "peer-2"])
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, 'pin', '2026-01-01')",
		).run(peer);
	db.prepare(
		`INSERT INTO sync_daemon_state (id, last_ok_at, last_error, last_error_at)
		 VALUES (1, '2026-01-01T00:00:00Z', NULL, NULL)`,
	).run();
	db.close();
	other = new Database(path);
});

afterEach(() => {
	vi.restoreAllMocks();
	if (other.inTransaction) other.exec("ROLLBACK");
	other.close();
	rmSync(dir, { recursive: true, force: true });
});

const result = (ok: boolean, extra: Partial<SyncResult> = {}): SyncResult => ({
	ok,
	opsIn: 0,
	opsOut: 0,
	addressErrors: [],
	...extra,
});

/** One tick in which each peer's pass ends as given. `locked` takes the store as they end. */
async function tick(
	results: SyncResult[],
	{ locked = false, callback }: { locked?: boolean; callback?: SyncDaemonTickCallback } = {},
): Promise<number> {
	let next = 0;
	let started = 0;
	vi.spyOn(orchestration, "runSyncPass").mockImplementation(async (db) => {
		db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
		const current = results[next++] as SyncResult;
		if (next === results.length) {
			if (locked) other.exec("BEGIN IMMEDIATE");
			started = performance.now();
		}
		return current;
	});
	await runTickOnce(path, join(dir, "keys"), undefined, callback);
	const elapsed = performance.now() - started;
	if (other.inTransaction) other.exec("ROLLBACK");
	return elapsed;
}

const state = () =>
	other
		.prepare("SELECT last_ok_at, last_error, last_error_at, phase FROM sync_daemon_state")
		.get() as {
		last_ok_at: string;
		last_error: string | null;
		last_error_at: string | null;
		phase: string | null;
	};
const failed = () => [result(false), result(false)];
const busy = () => [result(false, { busy: true }), result(false, { busy: true })];

describe("the daemon's status after a pass that failed on a locked store", () => {
	it("isn't written by waiting for the lock", async () => {
		expect(await tick(failed(), { locked: true })).toBeLessThan(BUSY_TIMEOUT_MS / 2);
		expect(state().last_error).toBeNull();
	});

	it("is written by the next tick that fails too", async () => {
		await tick(failed(), { locked: true });

		await tick(failed());

		expect(state().last_error).toContain("(2)");
	});

	it("is written by the next tick even when that tick attempts nobody", async () => {
		await tick(failed(), { locked: true });

		await tick(busy());

		expect(state().last_error).toContain("(2)");
	});

	it("is forgotten once a later tick has newer health to show", async () => {
		await tick(failed(), { locked: true });

		await tick([result(true), result(true)]);
		await tick(busy());

		expect(state().last_error).toBeNull();
		expect(state().last_ok_at).not.toBe("2026-01-01T00:00:00Z");
	});

	it("doesn't wait when only one of the peers failed", async () => {
		expect(await tick([result(true), result(false)], { locked: true })).toBeLessThan(
			BUSY_TIMEOUT_MS / 2,
		);

		await tick(busy());

		expect(state().last_ok_at).not.toBe("2026-01-01T00:00:00Z");
	});
});

describe("trying an unwritten status again", () => {
	it("doesn't wait in a tick that attempts nobody, and keeps the status", async () => {
		await tick(failed(), { locked: true });

		expect(await tick(busy(), { locked: true })).toBeLessThan(BUSY_TIMEOUT_MS / 2);
		await tick(busy());

		expect(state().last_error).toContain("(2)");
	});

	it("happens at the end of a tick whose callback failed while the store was locked", async () => {
		other.prepare("UPDATE sync_daemon_state SET phase = 'needs_attention'").run();
		await tick(failed(), { locked: true });
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		// The writer holds the store through the callback, and is gone before the tick ends.
		vi.spyOn(orchestration, "runSyncPass").mockImplementation(async () => {
			if (other.inTransaction) other.exec("ROLLBACK");
			return result(false);
		});

		await runTickOnce(path, join(dir, "keys"), undefined, ({ db }) => {
			db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
			other.exec("BEGIN IMMEDIATE");
			throw new Error("coordinator refused");
		});

		expect(state().phase).toBeNull();
		expect(state().last_error).toContain("coordinator refused");
	});
});

/** A tick whose pass throws while another writer holds the store. */
async function thrownTick(error: Error): Promise<number> {
	let started = 0;
	vi.spyOn(orchestration, "runSyncPass").mockImplementation(async (db) => {
		db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
		other.exec("BEGIN IMMEDIATE");
		started = performance.now();
		throw error;
	});
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	await runTickOnce(path, join(dir, "keys"));
	const elapsed = performance.now() - started;
	other.exec("ROLLBACK");
	return elapsed;
}

describe("a daemon error that a locked store kept from being written", () => {
	it.each([
		["the lock", Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })],
		["something else", new Error("unexpected")],
	])("isn't waited for when %s ended the tick, and is written later", async (_name, error) => {
		expect(await thrownTick(error)).toBeLessThan(BUSY_TIMEOUT_MS / 2);

		await tick(busy());

		expect(state().last_error).toBe(error.message);
	});

	it("keeps the time it happened", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime("2026-02-01T10:00:00Z");
		await thrownTick(new Error("unexpected"));
		vi.setSystemTime("2026-02-01T11:00:00Z");

		await tick(busy());
		vi.useRealTimers();

		expect(state().last_error_at).toBe("2026-02-01T10:00:00.000Z");
	});

	it("is replaced by a newer callback error", async () => {
		await tick(failed(), { locked: true });

		await tick(failed(), {
			callback: () => {
				throw new Error("coordinator refused");
			},
		});
		await tick(busy());

		expect(state().last_error).toContain("coordinator refused");
	});
});

describe("an obsolete phase that a locked store kept from being cleared", () => {
	const seedPhase = () =>
		other.prepare("UPDATE sync_daemon_state SET phase = 'needs_attention'").run();

	it("is cleared by the next write, even one that records a callback error", async () => {
		seedPhase();
		await tick(failed(), { locked: true });
		expect(state().phase).toBe("needs_attention");

		await tick(failed(), {
			callback: () => {
				throw new Error("coordinator refused");
			},
		});

		expect(state().phase).toBeNull();
	});

	it("isn't cleared when a newer tick asks for attention again", async () => {
		await tick(failed(), { locked: true });

		await tick([result(false, { error: "needs_attention: reset" }), result(false)]);

		expect(state()).toMatchObject({ phase: "needs_attention", last_error: null });
	});
});

it("keeps a block on saves that a locked store kept from being written", async () => {
	const failedWith = (error: string) => [result(false, { error }), result(false, { error })];
	await tick(failedWith("needs_attention:local_unsynced_shared_memory:1"), { locked: true });

	await tick(failedWith("S=needs_attention:shared_memories_appeared_during_bootstrap"));

	expect(state().phase).toBe("needs_attention");
});
