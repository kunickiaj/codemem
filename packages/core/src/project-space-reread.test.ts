import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as databases from "./db.js";
import { connect, type Database } from "./db.js";
import { projectSpaceCacheConfirmedAt } from "./project-space-cache.js";
import { loadProjectSpaceRules } from "./project-space-send.js";
import {
	refreshProjectSpacesForSync,
	rereadDueProjectSpaces,
	rereadProjectSpaces,
} from "./project-space-sync-refresh.js";
import { confirmTestProjectSpaces, testProjectSpacesPage } from "./project-space-test-fixtures.js";
import type { signedCoordinatorGet } from "./signed-coordinator-get.js";
import { createLongTickRecordReads } from "./sync-daemon.js";
import { initTestSchema } from "./test-utils.js";

const URL = "https://coordinator.example.test";
const AUTHORITY = { coordinatorId: URL, groupId: "group-1" };
const RECORDS = { garden: "space-a" };

/** Answers the coordinator's requests, and counts those that run at the same time. */
const coordinator = vi.hoisted(() => ({
	asked: 0,
	running: 0,
	most: 0,
	wait: async () => {},
}));
vi.mock("./signed-coordinator-get.js", async (original) => ({
	...(await original<object>()),
	signedCoordinatorGet: async (...request: Parameters<typeof signedCoordinatorGet>) => {
		const { nonce } = request[2];
		coordinator.asked++;
		request[5]?.signal?.throwIfAborted();
		coordinator.most = Math.max(coordinator.most, ++coordinator.running);
		try {
			await coordinator.wait();
			return testProjectSpacesPage(nonce, { records: RECORDS });
		} finally {
			coordinator.running--;
		}
	},
}));

let dir: string;
let dbPath: string;
let db: Database;

const configure = (settings: Record<string, unknown> = {}) =>
	writeFileSync(
		process.env.CODEMEM_CONFIG as string,
		JSON.stringify({
			sync_coordinator_url: URL,
			sync_coordinator_group: AUTHORITY.groupId,
			sync_interval_s: 10,
			...settings,
		}),
	);
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
const confirmed = () => loadProjectSpaceRules(db)?.confirmed;
const unreachable = async () => {
	throw new Error("unreachable");
};

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	dir = mkdtempSync(join(tmpdir(), "record-reread-"));
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	configure();
	dbPath = join(dir, "mem.sqlite");
	db = connect(dbPath);
	initTestSchema(db);
	await confirmTestProjectSpaces(db, { ...AUTHORITY, coordinatorUrl: URL, records: RECORDS });
	Object.assign(coordinator, { asked: 0, running: 0, most: 0, wait: async () => {} });
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("reading the Project records again", () => {
	it("waits until an interval went by since the last read", async () => {
		later(10);
		await rereadDueProjectSpaces(db);
		expect(coordinator.asked).toBe(0);

		later(1);
		await rereadDueProjectSpaces(db);
		await rereadDueProjectSpaces(db);
		expect(coordinator.asked).toBe(1);
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBe(new Date().toISOString());
	});

	it("reads nothing during the longest pass at the default interval", async () => {
		configure({ sync_interval_s: undefined });
		later(90);

		await rereadDueProjectSpaces(db);

		expect(coordinator.asked).toBe(0);
		expect(confirmed()).toBe(true);
	});

	it("doesn't make a confirmation count for longer, and asks a failing coordinator once an interval", async () => {
		coordinator.wait = unreachable;
		later(11);
		await rereadDueProjectSpaces(db);
		await rereadDueProjectSpaces(db);
		expect(coordinator.asked).toBe(1);
		expect(confirmed()).toBe(false);

		coordinator.wait = async () => {};
		later(11);
		await rereadDueProjectSpaces(db);
		expect(coordinator.asked).toBe(2);
		expect(confirmed()).toBe(true);
	});

	it("never runs two reads of a store at once, also through two connections", async () => {
		coordinator.wait = () => new Promise((resolve) => setTimeout(resolve, 20));
		const second = connect(dbPath);
		later(11);
		try {
			await Promise.all([
				rereadDueProjectSpaces(db),
				refreshProjectSpacesForSync(second),
				rereadDueProjectSpaces(second),
				createLongTickRecordReads({ dbPath })(),
			]);
		} finally {
			second.close();
		}

		expect(coordinator.most).toBe(1);
		// The one that was due, and the one that a pass always starts with.
		expect(coordinator.asked).toBe(2);
	});
});

describe("a read of the Project records that can't go on", () => {
	it("fails when the store is locked, so that a pass doesn't go on by the old records", async () => {
		const writer = connect(dbPath);
		db.pragma("busy_timeout = 0");
		coordinator.wait = async () => {
			writer.exec("BEGIN IMMEDIATE");
			await unreachable();
		};
		later(11);
		try {
			await expect(rereadDueProjectSpaces(db)).rejects.toThrow("locked");
		} finally {
			writer.close();
		}
	});

	it("stops waiting for another read when it is told to, and starts none beside it", async () => {
		let finish = () => {};
		coordinator.wait = () =>
			new Promise((resolve) => {
				finish = resolve;
			});
		const slow = refreshProjectSpacesForSync(db);
		await vi.waitFor(() => expect(coordinator.running).toBe(1));
		later(11);

		await rereadDueProjectSpaces(db, { signal: AbortSignal.timeout(10) });
		// A pass's first read was asked for while the other one runs, and stops as it waits.
		const stopped = await rereadProjectSpaces(db, { signal: AbortSignal.timeout(10) });
		// Nothing was read, so nothing counts as read since an arrival.
		expect(stopped).toBeNull();
		const next = rereadDueProjectSpaces(db);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(coordinator).toMatchObject({ asked: 1, running: 1 });

		finish();
		await slow;
		coordinator.wait = async () => {};
		await next;
		expect(coordinator.most).toBe(1);
	});
});

describe("a daemon tick that outlasts the interval", () => {
	it("reads the records on a connection of its own", async () => {
		later(11);

		await createLongTickRecordReads({ dbPath })();

		expect(coordinator.asked).toBe(1);
		expect(confirmed()).toBe(true);
	});

	it("opens one connection at a time, however long a read takes", async () => {
		let finish = () => {};
		coordinator.wait = () =>
			new Promise((resolve) => {
				finish = resolve;
			});
		const opened = vi.spyOn(databases, "connectForWrite");
		const read = createLongTickRecordReads({ dbPath });
		later(11);

		const first = read();
		await vi.waitFor(() => expect(coordinator.running).toBe(1));
		await Promise.all([read(), read()]);

		expect(opened).toHaveBeenCalledOnce();
		finish();
		await first;
		opened.mockRestore();
	});

	it("isn't ended by a read that fails, which ends no hold either", async () => {
		coordinator.wait = unreachable;
		later(31);
		expect(confirmed()).toBe(false);

		await expect(createLongTickRecordReads({ dbPath })()).resolves.toBeUndefined();
		await expect(createLongTickRecordReads({ dbPath: dir })()).resolves.toBeUndefined();

		expect(confirmed()).toBe(false);
	});

	it("reads nothing, and stores nothing, once the daemon was told to stop", async () => {
		const stop = new AbortController();
		const read = createLongTickRecordReads({ dbPath, signal: stop.signal });
		const before = projectSpaceCacheConfirmedAt(db, AUTHORITY);
		coordinator.wait = async () => stop.abort();
		later(11);

		await read();
		await read();

		expect(coordinator.asked).toBe(1);
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBe(before);
	});
});
