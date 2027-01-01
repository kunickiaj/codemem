import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { registerCoordinatorPresence } from "./coordinator-runtime.js";
import { connect } from "./db.js";
import { SCHEMA_MIGRATIONS, type SchemaMigration } from "./schema-migrations.js";
import {
	createLongTickPresenceRenewal,
	runSyncDaemon,
	scheduledDaemonTick,
} from "./sync-daemon.js";

const reread = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./project-space-sync-refresh.js", async (original) => ({
	...(await original<object>()),
	rereadDueProjectSpaces: reread,
}));

type Register = typeof registerCoordinatorPresence;

let directory: string;
let dbPath: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "presence-renewal-"));
	dbPath = join(directory, "mem.sqlite");
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

it.each([
	["starts a tick when none is running", true, 0],
	["renews presence while the last tick still runs", false, 1],
])("%s", (_case, started, renewals) => {
	const renew = vi.fn();
	scheduledDaemonTick(() => started, dbPath, undefined, renew)();
	expect(renew).toHaveBeenCalledTimes(renewals);
});

it("registers presence on its own connection and doesn't overlap renewals", async () => {
	let finish = () => {};
	const register = vi.fn<Register>(async (store) => {
		expect(store.dbPath).toBe(dbPath);
		expect(store.db.open).toBe(true);
		await new Promise<void>((resolve) => {
			finish = resolve;
		});
		return null;
	});
	const renew = createLongTickPresenceRenewal(dbPath, "keys", register);

	const first = renew();
	const second = renew();
	await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
	expect(second).toBe(first);
	expect(register.mock.calls[0]?.[2]).toEqual({ keysDir: "keys" });
	finish();
	await first;

	// A finished renewal lets the next interval renew again.
	const third = renew();
	await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
	finish();
	await third;
});

it.each(["startup", "presence renewal"])(
	"runs pending schema steps before daemon %s writes",
	async (entrypoint) => {
		const db = connect(dbPath);
		try {
			db.exec("DROP TABLE project_boundary_migrations");
		} finally {
			db.close();
		}
		const steps = SCHEMA_MIGRATIONS as SchemaMigration[];
		steps.push({
			id: steps.length + 1,
			name: "test_daemon_before_identity",
			up(store) {
				store.exec(`CREATE TABLE daemon_migration_snapshot AS SELECT
					(SELECT COUNT(*) FROM project_boundary_migrations) AS boundaries,
					(SELECT COUNT(*) FROM sync_device) AS identities,
					(SELECT COUNT(*) FROM sqlite_master WHERE name = 'test_presence_write') AS presence_writes`);
			},
		});
		const keysDir = join(directory, "keys");
		try {
			if (entrypoint === "startup") {
				await runSyncDaemon({ dbPath, keysDir, signal: AbortSignal.abort() });
			} else {
				const register = vi.fn<Register>(async (store) => {
					store.db.exec("CREATE TABLE test_presence_write (id INTEGER PRIMARY KEY)");
					return null;
				});
				await createLongTickPresenceRenewal(dbPath, keysDir, register)();
				expect(register).toHaveBeenCalledOnce();
			}
			const reopened = connect(dbPath);
			try {
				expect(reopened.prepare("SELECT * FROM daemon_migration_snapshot").get()).toEqual({
					boundaries: 0,
					identities: 0,
					presence_writes: 0,
				});
				if (entrypoint === "startup") {
					expect(reopened.prepare("SELECT COUNT(*) FROM sync_device").pluck().get()).toBe(1);
				}
			} finally {
				reopened.close();
			}
		} finally {
			steps.pop();
		}
	},
);

it.each([
	["a rejected request", () => Promise.reject(new Error("coordinator presence failed (503)"))],
	[
		"a failure before any await",
		() => {
			throw new Error("database is locked");
		},
	],
])("keeps renewing after %s", async (_case, failure) => {
	const register = vi
		.fn<Register>()
		.mockImplementationOnce(failure as Register)
		.mockResolvedValueOnce(null);
	const renew = createLongTickPresenceRenewal(dbPath, undefined, register);

	await expect(renew()).resolves.toBeUndefined();
	await renew();
	expect(register).toHaveBeenCalledTimes(2);
});

it("reads the Project records while a tick runs past the interval, and not after the stop", async () => {
	const stop = new AbortController();
	let finish = () => {};
	const slow = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const daemon = runSyncDaemon({
		dbPath,
		keysDir: join(directory, "keys"),
		intervalS: 0.02,
		signal: stop.signal,
		onAfterCoordinatorRefresh: () => slow,
	});
	try {
		await vi.waitFor(() => expect(reread).toHaveBeenCalled());
	} finally {
		stop.abort();
		await daemon;
		finish();
	}
	const calls = reread.mock.calls.length;
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(reread).toHaveBeenCalledTimes(calls);
});
