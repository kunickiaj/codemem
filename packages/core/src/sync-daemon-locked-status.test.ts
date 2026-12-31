/* codemem-3g8y3: after a failed pass the daemon's status writes don't wait for a locked store. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect } from "./db.js";
import { runTickOnce } from "./sync-daemon.js";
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
async function tick(results: SyncResult[], locked = false): Promise<number> {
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
	await runTickOnce(path, join(dir, "keys"));
	const elapsed = performance.now() - started;
	if (other.inTransaction) other.exec("ROLLBACK");
	return elapsed;
}

const state = () =>
	other.prepare("SELECT last_ok_at, last_error FROM sync_daemon_state WHERE id = 1").get() as {
		last_ok_at: string;
		last_error: string | null;
	};
const failed = () => [result(false), result(false)];
const busy = () => [result(false, { busy: true }), result(false, { busy: true })];

describe("the daemon's status after a pass that failed on a locked store", () => {
	it("isn't written by waiting for the lock", async () => {
		expect(await tick(failed(), true)).toBeLessThan(BUSY_TIMEOUT_MS / 2);
		expect(state().last_error).toBeNull();
	});

	it("is written by the next tick that fails too", async () => {
		await tick(failed(), true);

		await tick(failed());

		expect(state().last_error).toContain("(2)");
	});

	it("is written by the next tick even when that tick attempts nobody", async () => {
		await tick(failed(), true);

		await tick(busy());

		expect(state().last_error).toContain("(2)");
	});

	it("is forgotten once a later tick has newer health to show", async () => {
		await tick(failed(), true);

		await tick([result(true), result(true)]);
		await tick(busy());

		expect(state().last_error).toBeNull();
		expect(state().last_ok_at).not.toBe("2026-01-01T00:00:00Z");
	});

	it("doesn't wait when only one of the peers failed", async () => {
		expect(await tick([result(true), result(false)], true)).toBeLessThan(BUSY_TIMEOUT_MS / 2);

		await tick(busy());

		expect(state().last_ok_at).not.toBe("2026-01-01T00:00:00Z");
	});

	it("doesn't wait to report a tick that the lock ended", async () => {
		let started = 0;
		vi.spyOn(orchestration, "runSyncPass").mockImplementation(async (db) => {
			db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
			other.exec("BEGIN IMMEDIATE");
			started = performance.now();
			throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
		});

		await runTickOnce(path, join(dir, "keys"));

		expect(performance.now() - started).toBeLessThan(BUSY_TIMEOUT_MS / 2);
	});
});
