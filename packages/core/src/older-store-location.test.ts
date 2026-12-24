/* An install from before ~/.codemem keeps its store in the home directory. It is used there: moving
 * it could split it from a process of an earlier release that has it open. Every path here is in the
 * temporary home that the test setup gives this process. */
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	connect,
	connectForWrite,
	connectReadOnly,
	DEFAULT_DB_PATH,
	namesStore,
	reportedDbPath,
	resolveDbPath,
} from "./db.js";
import { connectAsEarlierRelease } from "./exclusive-store-upgrade-test-fixtures.js";
import { initDatabase } from "./maintenance/init-vacuum.js";
import { getRawEventStatus } from "./maintenance/status.js";
import { StoreUpgradeBlockedError, StoreUpgradeNeedsCopyError } from "./schema-migrations.js";
import { MemoryStore } from "./store.js";
import { runTickOnce } from "./sync-daemon.js";

const HOME = homedir();
const FIRST = join(HOME, ".codemem.sqlite");
const SECOND = join(HOME, ".opencode-mem.sqlite");
const cleanups: Array<() => unknown> = [];

function clearHome(): void {
	if (!HOME.startsWith(tmpdir()) || !DEFAULT_DB_PATH.startsWith(HOME))
		throw new Error(`${HOME} is not this test process's temporary home`);
	for (const path of [FIRST, SECOND])
		for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
	rmSync(dirname(DEFAULT_DB_PATH), { recursive: true, force: true });
}

beforeEach(() => {
	clearHome();
	vi.stubEnv("CODEMEM_DB", undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	clearHome();
});

/** A store with one session named after it, and the earlier release that has it open. */
function seed(path: string, project: string): Database.Database {
	// This process doesn't create an older store again once it has found one, so move a new one there.
	const created = join(HOME, "created.sqlite");
	connectAsEarlierRelease(created).close();
	mkdirSync(dirname(path), { recursive: true });
	renameSync(created, path);
	const client = connectAsEarlierRelease(path);
	cleanups.push(() => client.close());
	client
		.prepare("INSERT INTO sessions(started_at, project) VALUES ('2026-12-01T00:00:00.000Z', ?)")
		.run(project);
	return client;
}

function projects(path: string): unknown[] {
	const db = new Database(path, { readonly: true });
	try {
		return db.prepare("SELECT project FROM sessions ORDER BY id").pluck().all();
	} finally {
		db.close();
	}
}

const stores = () => readdirSync(HOME).filter((name) => /^\.(codemem|opencode-mem)/.test(name));

const upgradingOpens: Array<[string, () => unknown]> = [
	["the store", () => new MemoryStore().close()],
	["a direct writer", () => connectForWrite().close()],
	["the Viewer's startup", () => initDatabase()],
	["a sync tick", () => runTickOnce(DEFAULT_DB_PATH, join(HOME, "keys"))],
];
const opens: typeof upgradingOpens = [
	...upgradingOpens,
	["a plain connection", () => connect().close()],
	["a status report", () => getRawEventStatus()],
];

describe.each([FIRST, SECOND])("with only an older store at %s", (older) => {
	it.each(opens)("uses it there for %s", async (_name, open) => {
		seed(older, "older").close();

		await open();

		expect(existsSync(DEFAULT_DB_PATH)).toBe(false);
		expect(projects(older)).toEqual(["older"]);
	});

	it.each(upgradingOpens)("leaves it there when %s can't upgrade it", async (_name, open) => {
		const client = seed(older, "older");
		const before = stores();
		let now = 0;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => {
			now += 60_000;
			return now;
		});

		await expect((async () => open())()).rejects.toThrow(StoreUpgradeBlockedError);

		expect(stores()).toEqual(before);
		client.exec("INSERT INTO sessions(started_at, project) VALUES ('2026-12-02', 'later')");
		client.close();
		clock.mockRestore();
		await open();
		expect(projects(older)).toEqual(["older", "later"]);
		expect(existsSync(DEFAULT_DB_PATH)).toBe(false);
	});

	it("reports and resolves the path it really uses", () => {
		seed(older, "older").close();
		const store = new MemoryStore();
		cleanups.push(() => store.close());

		expect(store.dbPath).toBe(older);
		expect(store.db.name).toBe(older);
		expect(resolveDbPath()).toBe(older);
		expect(resolveDbPath(DEFAULT_DB_PATH)).toBe(older);
		expect(initDatabase().path).toBe(older);
	});
});

it("leaves a store that isn't in WAL mode exactly as it is", () => {
	const client = seed(FIRST, "older");
	client.pragma("journal_mode = DELETE");
	client.close();
	const before = [stores(), readFileSync(FIRST)];

	expect(() => new MemoryStore()).toThrow(StoreUpgradeNeedsCopyError);

	expect([stores(), readFileSync(FIRST)]).toEqual(before);
});

it("uses the default store first, then the older ones in order", () => {
	seed(SECOND, "second").close();
	expect(resolveDbPath()).toBe(SECOND);
	seed(FIRST, "first").close();
	expect(resolveDbPath()).toBe(FIRST);
	seed(DEFAULT_DB_PATH, "current").close();

	const store = new MemoryStore();
	cleanups.push(() => store.close());

	expect(store.dbPath).toBe(DEFAULT_DB_PATH);
	expect(projects(DEFAULT_DB_PATH)).toEqual(["current"]);
	expect(projects(FIRST)).toEqual(["first"]);
});

it("uses the older store for a relative path to the default one", () => {
	seed(FIRST, "older").close();
	vi.spyOn(process, "cwd").mockReturnValue(HOME);
	vi.stubEnv("CODEMEM_DB", ".codemem/mem.sqlite");

	const store = new MemoryStore(resolveDbPath());
	cleanups.push(() => store.close());

	expect(store.dbPath).toBe(FIRST);
	expect(resolve(reportedDbPath(store.dbPath))).toBe(DEFAULT_DB_PATH);
});

it("creates the default store when there is no other", () => {
	new MemoryStore().close();

	expect(stores()).toEqual([".codemem"]);
	expect(existsSync(DEFAULT_DB_PATH)).toBe(true);
});

it("creates nothing when the default store links to a missing file", () => {
	seed(FIRST, "older").close();
	mkdirSync(dirname(DEFAULT_DB_PATH), { recursive: true });
	const target = join(dirname(DEFAULT_DB_PATH), "elsewhere.sqlite");
	symlinkSync(target, DEFAULT_DB_PATH);

	for (const open of [connect, connectForWrite, () => new MemoryStore()])
		expect(() => open()).toThrow(/links to a missing file.*\.codemem\.sqlite/);

	expect(existsSync(target)).toBe(false);
	expect(projects(FIRST)).toEqual(["older"]);
	expect(() => connectReadOnly()).toThrow("unable to open database file");
});

it("creates no second store when an earlier release moves it during the wait for the lock", () => {
	const client = seed(FIRST, "older");
	mkdirSync(dirname(DEFAULT_DB_PATH), { recursive: true });
	// The pause before a retry is a random length.
	vi.spyOn(Math, "random").mockImplementation(() => {
		client.close();
		if (existsSync(FIRST)) renameSync(FIRST, DEFAULT_DB_PATH);
		return 0;
	});

	expect(() => new MemoryStore()).toThrow("unable to open database file");

	expect(existsSync(FIRST)).toBe(false);
	new MemoryStore().close();
	expect(projects(DEFAULT_DB_PATH)).toEqual(["older"]);
});

/** What an earlier release does when it opens the default store. */
function moveToDefault(): void {
	mkdirSync(dirname(DEFAULT_DB_PATH), { recursive: true });
	for (const suffix of ["", "-wal", "-shm"])
		if (existsSync(`${FIRST}${suffix}`))
			renameSync(`${FIRST}${suffix}`, `${DEFAULT_DB_PATH}${suffix}`);
}

it.each<[string, (db: typeof import("./db.js")) => unknown]>([
	["found and hasn't opened yet", (db) => db.resolveDbPath()],
	["was given and has opened", (db) => db.connectForWrite(FIRST).close()],
])("creates no second store when an earlier release moves the one it %s", async (_name, start) => {
	seed(FIRST, "older").close();
	// A new process, which hasn't found any store yet.
	vi.resetModules();
	const db = await import("./db.js");
	start(db);
	moveToDefault();

	expect(() => db.connectForWrite(FIRST)).toThrow("unable to open database file");

	expect(existsSync(FIRST)).toBe(false);
});

it("creates no second store when an earlier release moves it while this process uses it", () => {
	seed(FIRST, "older").close();
	const store = new MemoryStore();
	cleanups.push(() => store.close());
	moveToDefault();

	for (const open of [connect, connectForWrite])
		expect(() => open(store.dbPath)).toThrow("unable to open database file");

	expect(existsSync(FIRST)).toBe(false);
	store.startSession({ project: "later", cwd: "/work/later" });
	const reopened = new MemoryStore();
	cleanups.push(() => reopened.close());
	expect(projects(DEFAULT_DB_PATH)).toEqual(["older", "later"]);
});

describe("the path that clients compare", () => {
	it("is the default for an older store found there, and the given one otherwise", () => {
		seed(FIRST, "older").close();
		expect(reportedDbPath(FIRST)).toBe(DEFAULT_DB_PATH);
		expect(reportedDbPath(SECOND)).toBe(SECOND);

		vi.stubEnv("CODEMEM_DB", FIRST);
		expect(reportedDbPath(FIRST)).toBe(FIRST);
	});

	it("names a store by the path it was given or the path it is at", () => {
		seed(FIRST, "older").close();
		expect(namesStore(DEFAULT_DB_PATH, FIRST)).toBe(true);
		expect(namesStore(FIRST, FIRST)).toBe(true);
		for (const other of [SECOND, "", null, undefined, 1])
			expect(namesStore(other, FIRST)).toBe(false);

		seed(DEFAULT_DB_PATH, "current").close();
		expect(namesStore(DEFAULT_DB_PATH, FIRST)).toBe(false);
	});
});
