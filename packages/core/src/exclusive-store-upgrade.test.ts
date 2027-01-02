import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What another process does after a store is opened, and just before it is locked to upgrade. */
const race = vi.hoisted(() => ({
	afterOpen: (_db: Database.Database) => {},
	beforeLock: () => {},
}));
vi.mock("./device-database-open.js", async (original) => {
	const actual = await original<typeof import("./device-database-open.js")>();
	return {
		...actual,
		openDeviceDatabase: ((...args) => {
			const db = actual.openDeviceDatabase(...args);
			race.afterOpen(db);
			return db;
		}) satisfies typeof actual.openDeviceDatabase,
		withOfflineDeviceDatabase: ((path, work) => {
			race.beforeLock();
			actual.withOfflineDeviceDatabase(path, work);
		}) satisfies typeof actual.withOfflineDeviceDatabase,
	};
});

import {
	connect,
	connectForWrite,
	connectReadOnly,
	ensureAdditiveSchemaCompatibility,
	loadSqliteVec,
	tableExists,
} from "./db.js";
import { withDiagnosticStoreSnapshot } from "./diagnostic-store-snapshot.js";
import {
	asEarlierRelease,
	connectAsEarlierRelease,
	exclusiveUpgradeIndex,
} from "./exclusive-store-upgrade-test-fixtures.js";
import { initDatabase } from "./maintenance/init-vacuum.js";
import { getMemoryRoleReport } from "./maintenance/memory-role-report.js";
import { getRawEventStatus, retryRawEventFailures } from "./maintenance/status.js";
import { enrollFixtureSigningKey } from "./managed-scope-test-fixtures.js";
import { MemorySharingUnavailableError } from "./memory-sharing.js";
import { bootstrapSchema, canAutoBootstrapSchema } from "./schema-bootstrap.js";
import {
	applySchemaMigrations,
	EXCLUSIVE_UPGRADE_STEP,
	SCHEMA_MIGRATIONS,
	type SchemaMigration,
	StoreNeedsNewerCodememError,
	StoreUpgradeBlockedError,
	StoreUpgradeNeedsCopyError,
} from "./schema-migrations.js";
import { MemoryStore } from "./store.js";
import { runTickOnce } from "./sync-daemon.js";
import { applyReplicationOps } from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";

/** An earlier release doesn't check who wrote an arriving memory. */
const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const coreSource = fileURLToPath(new URL(".", import.meta.url));

let directory: string;
let path: string;
const cleanups: Array<() => unknown> = [];

/** A connection of an earlier release that stays open until the test ends. */
function openEarlierClient(): Database.Database {
	const client = connectAsEarlierRelease(path);
	cleanups.push(() => client.close());
	return client;
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "exclusive-upgrade-"));
	path = join(directory, "mem.sqlite");
	asEarlierRelease(() => {
		const store = new MemoryStore(path);
		const session = store.startSession({ cwd: "/work/api", project: "api" });
		store.remember(session, "decision", "Kept title", "Kept body", 0.5);
		// Work that has not left this device, and a pairing.
		store.db.exec(`
			INSERT INTO raw_events(source, stream_id, opencode_session_id, event_id, event_seq, event_type,
				payload_json, created_at)
			VALUES ('opencode', 's', 's', 'e1', 1, 'user_prompt', '{}', '2026-12-01T00:00:00.000Z');
			INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, public_key, created_at)
			VALUES ('peer', 'fingerprint', 'key', '2026-12-01T00:00:00.000Z');
			DROP TABLE project_boundary_migrations;`);
		store.close();
	});
});

afterEach(async () => {
	race.afterOpen = () => {};
	race.beforeLock = () => {};
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	rmSync(directory, { recursive: true, force: true });
});

/** Every row and definition in the store, apart from what `ANALYZE` derives. */
function contents(file = path): Record<string, unknown> {
	const db = new Database(file, { readonly: true });
	try {
		const schema = db
			.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
			.all() as Array<{ type: string; name: string; sql: string }>;
		const tables = schema.filter(
			(row) => row.type === "table" && !row.sql.startsWith("CREATE VIRTUAL"),
		);
		return {
			schema,
			...Object.fromEntries(
				tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
			),
		};
	} finally {
		db.close();
	}
}

function isUpgraded(): boolean {
	const db = new Database(path, { readonly: true });
	try {
		return (
			db
				.prepare("SELECT COUNT(*) FROM schema_migrations WHERE name = ?")
				.pluck()
				.get(EXCLUSIVE_UPGRADE_STEP) === 1
		);
	} finally {
		db.close();
	}
}

function setJournalMode(file: string, mode: "delete" | "wal"): void {
	const db = new Database(file);
	expect(db.pragma(`journal_mode = ${mode}`, { simple: true })).toBe(mode);
	db.close();
}

function journalMode(file = path): unknown {
	const db = new Database(file, { readonly: true });
	try {
		return db.pragma("journal_mode", { simple: true });
	} finally {
		db.close();
	}
}

/** Every way that codemem opens a store and upgrades it. */
const upgradingOpens: Array<[string, () => unknown]> = [
	["the store that the Viewer, MCP server and commands use", () => new MemoryStore(path)],
	["a direct writer, such as a hook", () => connectForWrite(path)],
	["the Viewer's startup", () => initDatabase(path)],
	["a sync tick", () => runTickOnce(path, join(directory, "keys"))],
];

/** Lets the wait for the lock end after its first attempt. */
function skipLockWait(): void {
	let now = 0;
	vi.spyOn(Date, "now").mockImplementation(() => {
		now += 60_000;
		return now;
	});
}

/** Runs a module that imports core from source, in its own process. */
function runProcess(script: string): ChildProcess {
	const child = spawn(
		process.execPath,
		["--import", "tsx", "--input-type=module", "--eval", script],
		{
			cwd: coreSource,
			env: { ...process.env, CODEMEM_EMBEDDING_DISABLED: "1" },
			stdio: ["pipe", "pipe", "inherit"],
		},
	);
	cleanups.push(async () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		child.kill("SIGKILL");
		await once(child, "exit");
	});
	return child;
}

const coreModule = (name: string) => JSON.stringify(new URL(`./${name}`, import.meta.url).href);

describe("while an earlier release has the store open", () => {
	it.each(upgradingOpens)("refuses the upgrade for %s and changes nothing", async (_name, open) => {
		const client = openEarlierClient();
		const before = contents();
		skipLockWait();

		await expect((async () => open())()).rejects.toThrow(StoreUpgradeBlockedError);

		expect(contents()).toEqual(before);
		// The earlier client can still save, because nothing changed under it.
		client.exec("UPDATE memory_items SET title = 'Saved by the earlier client'");
	});

	it("names what to stop", () => {
		openEarlierClient();
		skipLockWait();

		expect(() => connectForWrite(path)).toThrow(
			/not upgraded.*plugin or MCP server.*Viewer.*background service.*try again/,
		);
	});

	it("refuses until the other process ends, then upgrades with that process's last edit", async () => {
		const client = runProcess(`
			import { SCHEMA_MIGRATIONS } from ${coreModule("schema-migrations.ts")};
			SCHEMA_MIGRATIONS.splice(${exclusiveUpgradeIndex});
			const { MemoryStore } = await import(${coreModule("store.ts")});
			const store = new MemoryStore(${JSON.stringify(path)});
			process.stdout.write("open");
			process.stdin.once("data", () => {
				store.db.exec("UPDATE memory_items SET title = 'Edited while blocked'");
				store.close();
				process.exit(0);
			});
		`);
		await once(client.stdout as NodeJS.ReadableStream, "data");

		expect(() => new MemoryStore(path)).toThrow(StoreUpgradeBlockedError);
		expect(isUpgraded()).toBe(false);

		client.stdin?.write("finish");
		await once(client, "exit");
		const store = new MemoryStore(path);
		cleanups.push(() => store.close());
		expect(isUpgraded()).toBe(true);
		expect(store.db.prepare("SELECT title FROM memory_items").pluck().get()).toBe(
			"Edited while blocked",
		);
	}, 30_000);

	it("refuses when it opens the store after the check and before the lock", () => {
		race.beforeLock = () => {
			race.beforeLock = () => {};
			openEarlierClient();
		};
		skipLockWait();

		expect(() => connectForWrite(path)).toThrow(StoreUpgradeBlockedError);
		expect(isUpgraded()).toBe(false);
	});

	it("waits for a connection that closes shortly", () => {
		const client = openEarlierClient();
		let attempts = 0;
		race.beforeLock = () => {
			attempts += 1;
			if (attempts === 2) client.close();
		};

		connectForWrite(path).close();

		expect(attempts).toBe(2);
		expect(isUpgraded()).toBe(true);
	});

	it("still opens for plain and read-only use, without upgrading", () => {
		openEarlierClient();
		const before = contents();

		connect(path).close();
		connectReadOnly(path).close();

		expect(contents()).toEqual(before);
	});

	it("never repairs or upgrades the store through an ordinary connection", () => {
		const db = connect(path);
		cleanups.push(() => db.close());
		const before = contents();

		expect(() => ensureAdditiveSchemaCompatibility(db)).toThrow(StoreUpgradeBlockedError);
		expect(() => applySchemaMigrations(db)).toThrow(StoreUpgradeBlockedError);
		expect(contents()).toEqual(before);
	});
});

describe("the upgrade", () => {
	it("keeps every row and repairs the baseline", () => {
		const { schema: _before, schema_migrations: _ledger, ...before } = contents();

		connectForWrite(path).close();

		expect(contents()).toMatchObject({ ...before, project_boundary_migrations: [] });
		expect(isUpgraded()).toBe(true);
	});

	it("leaves no lock, so current clients can share the store", () => {
		const first = new MemoryStore(path);
		cleanups.push(() => first.close());
		const second = new MemoryStore(path);
		cleanups.push(() => second.close());

		for (const [index, store] of [first, second].entries()) {
			expect(store.db.pragma("locking_mode", { simple: true })).toBe("normal");
			expect(store.db.pragma("journal_mode", { simple: true })).toBe("wal");
			const session = store.startSession({ project: "api" });
			store.remember(session, "decision", `Shared ${index}`, `Body ${index}`, 0.5);
		}
		expect(first.db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(3);
	});

	it("keeps earlier releases from opening the store again", () => {
		connectForWrite(path).close();

		asEarlierRelease(() => {
			for (const open of [connect, connectReadOnly, connectForWrite]) {
				expect(() => open(path)).toThrow(StoreNeedsNewerCodememError);
			}
			expect(() => new MemoryStore(path)).toThrow(StoreNeedsNewerCodememError);
		});
	});

	it("checks the caller's evidence once, while the store is locked and before any repair", () => {
		const beforeSchemaRepair = vi.fn((db: Database.Database) => {
			expect(tableExists(db, "project_boundary_migrations")).toBe(false);
			const other = new Database(path, { timeout: 0 });
			try {
				expect(() => other.prepare("SELECT 1 FROM sessions").get()).toThrow("database is locked");
			} finally {
				other.close();
			}
		});

		connectForWrite(path, { beforeSchemaRepair }).close();

		expect(beforeSchemaRepair).toHaveBeenCalledOnce();
	});

	it("changes nothing when the caller's evidence is refused, then works on a retry", () => {
		const before = contents();
		const refuse = () => {
			throw new Error("profile is not fresh");
		};

		expect(() => connectForWrite(path, { beforeSchemaRepair: refuse })).toThrow(
			"profile is not fresh",
		);
		expect(contents()).toEqual(before);

		connectForWrite(path).close();
		expect(isUpgraded()).toBe(true);
	});

	it("uses the upgrade that another process finished first", () => {
		race.beforeLock = () => {
			race.beforeLock = () => {};
			connectForWrite(path).close();
		};
		const beforeSchemaRepair = vi.fn();

		connectForWrite(path, { beforeSchemaRepair }).close();

		expect(beforeSchemaRepair).not.toHaveBeenCalled();
		expect(isUpgraded()).toBe(true);
	});

	it.each([
		["an existing store", ["Kept title"]],
		["a new store", []],
	])(
		"lets several processes that start together write to %s",
		async (_name, existing) => {
			if (existing.length === 0) path = join(directory, "new.sqlite");
			const go = join(directory, "go");
			const script = (name: string) => `
			import { existsSync } from "node:fs";
			import { MemoryStore } from ${coreModule("store.ts")};
			process.stdout.write("ready");
			while (!existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 1));
			const store = new MemoryStore(${JSON.stringify(path)});
			const session = store.startSession({ project: "api" });
			store.remember(session, "decision", ${JSON.stringify(name)}, "Body", 0.5);
			store.close();
		`;
			const names = ["one", "two", "three", "four"];
			const processes = names.map((name) => runProcess(script(name)));
			await Promise.all(
				processes.map((child) => once(child.stdout as NodeJS.ReadableStream, "data")),
			);

			const exits = processes.map((child) => once(child, "exit"));
			writeFileSync(go, "");

			expect((await Promise.all(exits)).map(([code]) => code)).toEqual([0, 0, 0, 0]);
			expect(isUpgraded()).toBe(true);
			const titles = (contents().memory_items as Array<{ title: string }>).map((row) => row.title);
			expect(titles.sort()).toEqual([...existing, ...names].sort());
		},
		60_000,
	);

	it("leaves the store as it was when the process dies partway, then works on a retry", async () => {
		const before = contents();
		const child = runProcess(`
			import { SCHEMA_MIGRATIONS } from ${coreModule("schema-migrations.ts")};
			import { connectForWrite, tableExists } from ${coreModule("db.ts")};
			SCHEMA_MIGRATIONS[${exclusiveUpgradeIndex}].up = (db) => {
				if (tableExists(db, "project_boundary_migrations")) process.stdout.write("repaired");
				process.kill(process.pid, "SIGKILL");
			};
			connectForWrite(${JSON.stringify(path)});
		`);
		const [[progress], [, signal]] = await Promise.all([
			once(child.stdout as NodeJS.ReadableStream, "data"),
			once(child, "exit"),
		]);

		expect(String(progress)).toBe("repaired");
		expect(signal).toBe("SIGKILL");
		expect(contents()).toEqual(before);
		connectAsEarlierRelease(path).close();

		connectForWrite(path).close();
		expect(isUpgraded()).toBe(true);
	}, 30_000);

	it("runs for a report whose probes open a second connection", () => {
		const report = getMemoryRoleReport(path, { allProjects: true, probes: ["Kept title"] });

		expect(report.probe_results).toHaveLength(1);
		expect(isUpgraded()).toBe(true);
	});
});

describe("the creator step, which runs in the same transaction", () => {
	const creatorStep = SCHEMA_MIGRATIONS[exclusiveUpgradeIndex + 1] as SchemaMigration;
	const open = () => new MemoryStore(path, { keysDir: join(directory, "keys") });
	let untouched: number;
	let changed: number;

	beforeEach(() => {
		vi.stubEnv("CODEMEM_DEVICE_ID", "");
		vi.stubEnv("CODEMEM_ACTOR_ID", "");
		asEarlierRelease(() => {
			const db = connect(path);
			enrollFixtureSigningKey(db, join(directory, "keys"), "creator");
			db.exec(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				updated_at) VALUES ('team', 'peer', 'member', 'active', 1, '2026-12-01T00:00:00.000Z')`);
			db.close();
			const store = open();
			const session = store.startSession({ cwd: "/work/api", project: "api" });
			const save = (title: string) => store.remember(session, "decision", title, "Body", 0.5);
			untouched = save("Untouched");
			changed = save("Changed by another device");
			const op = store.db
				.prepare(`SELECT replication_ops.* FROM replication_ops
					JOIN memory_items ON import_key = entity_id WHERE memory_items.id = ?`)
				.get(changed) as ReplicationOp;
			const sender = { op_id: "peer-op", device_id: "peer", clock_device_id: "peer" };
			const update = { ...op, ...sender, clock_rev: op.clock_rev + 1 };
			check.on = false;
			const result = applyReplicationOps(store.db, [update], store.deviceId);
			check.on = true;
			expect(result).toMatchObject({ applied: 1, errors: [] });
			store.close();
		});
	});

	it("undoes the exclusive step too when it fails, then keeps everything on a retry", () => {
		const before = contents();
		const { up } = creatorStep;
		vi.spyOn(creatorStep, "up").mockImplementationOnce((db) => {
			up(db);
			expect(db.prepare("SELECT MAX(id) FROM schema_migrations").pluck().get()).toBe(34);
			throw new Error("interrupted");
		});

		expect(open).toThrow('step 35 "memory_copy_foreign_writes": interrupted');

		expect(contents()).toEqual(before);
		connectAsEarlierRelease(path).close();

		connectForWrite(path).close();

		const { schema: _schema, schema_migrations: ledger, ...rows } = before;
		for (const table of ["raw_events", "replication_ops", "scope_memberships", "sync_device"])
			expect(rows).toHaveProperty([table, 0]);
		expect(contents()).toMatchObject(rows);
		expect(contents().schema_migrations).toEqual([
			...(ledger as unknown[]),
			expect.objectContaining({ id: 34, blocks_older_releases: 1 }),
			expect.objectContaining({ id: 35 }),
			expect.objectContaining({ id: 36, blocks_older_releases: 1 }),
			expect.objectContaining({ id: 37 }),
			expect.objectContaining({ id: 38 }),
			expect.objectContaining({ id: 39 }),
			expect.objectContaining({ id: 40 }),
			expect.objectContaining({ id: 41 }),
			expect.objectContaining({ id: 42 }),
			expect.objectContaining({ id: 43 }),
			expect.objectContaining({ id: 44 }),
			expect.objectContaining({ id: 45 }),
			expect.objectContaining({ id: 46 }),
			expect.objectContaining({ id: 47, blocks_older_releases: 1 }),
			expect.objectContaining({ id: 48 }),
			expect.objectContaining({ id: 49 }),
			expect.objectContaining({ id: 50 }),
			expect.objectContaining({ id: 51 }),
			expect.objectContaining({ id: 52 }),
			expect.objectContaining({ id: 53 }),
			expect.objectContaining({ id: 54 }),
			expect.objectContaining({ id: 55 }),
			expect.objectContaining({ id: 56 }),
			expect.objectContaining({ id: 57 }),
			expect.objectContaining({ id: 58 }),
			expect.objectContaining({ id: 59 }),
			expect.objectContaining({ id: 60 }),
			expect.objectContaining({ id: 61 }),
			expect.objectContaining({ id: 62 }),
		]);
		const store = open();
		cleanups.push(() => store.close());
		for (const id of [untouched, changed]) store.updateMemoryVisibility(id, "private");
		expect(store.updateMemoryVisibility(untouched, "shared").visibility).toBe("shared");
		expect(() => store.updateMemoryVisibility(changed, "shared")).toThrow(
			MemorySharingUnavailableError,
		);
	});
});

describe.each([
	// It stops at the first of the two steps that it lacks and that keep it out.
	["0.52.1", 37, "schema step 46, sent_memory_persons"],
	["the last build before the step", 46, "schema step 47, group_access_state"],
])("a store of %s, for the step that lets refusals hide memories", (_name, knownSteps, missing) => {
	const recorded = () => (contents().schema_migrations as unknown[]).length;

	beforeEach(() => {
		connectAsEarlierRelease(path, knownSteps).close();
		asEarlierRelease(() => new MemoryStore(path).close(), knownSteps);
		expect(recorded()).toBe(knownSteps);
	});

	it("isn't upgraded while a process of that release has it open", () => {
		const client = connectAsEarlierRelease(path, knownSteps);
		cleanups.push(() => client.close());
		const before = contents();
		skipLockWait();

		expect(() => new MemoryStore(path)).toThrow(StoreUpgradeBlockedError);

		expect(contents()).toEqual(before);
		client.exec("UPDATE memory_items SET title = 'Saved by that release'");
	});

	it("keeps its rows and keeps that release out", () => {
		const { schema: _schema, schema_migrations: _ledger, ...before } = contents();

		new MemoryStore(path).close();

		expect(contents()).toMatchObject(before);
		asEarlierRelease(() => {
			for (const open of [connect, connectReadOnly, connectForWrite])
				expect(() => open(path)).toThrow(missing);
		}, knownSteps);
	});
});

describe("a store of 0.55.3, which knows the schema up to step 49", () => {
	const asThatRelease = (run: () => void) => asEarlierRelease(run, 49);
	const open = () => new MemoryStore(path);
	const titles = (store: MemoryStore) =>
		store.db.prepare("SELECT title FROM memory_items ORDER BY id").pluck().all();

	beforeEach(() => {
		connectAsEarlierRelease(path, 49).close();
		asThatRelease(() => open().close());
	});

	it("is upgraded, and that release can go back to it", () => {
		const upgraded = open();
		expect(tableExists(upgraded.db, "exchange_failures")).toBe(true);
		const columns = upgraded.db.pragma("table_info(exchange_positions)") as { name: string }[];
		expect(columns.map(({ name }) => name)).toContain("go_back");
		upgraded.close();

		asThatRelease(() => {
			const store = open();
			const session = store.startSession({ project: "api" });
			store.remember(session, "decision", "Written after going back", "Body", 0.5);
			expect(titles(store)).toEqual(["Kept title", "Written after going back"]);
			store.close();
		});

		const again = open();
		expect(titles(again)).toEqual(["Kept title", "Written after going back"]);
		again.close();
	});
});

describe("a store that isn't in WAL mode", () => {
	let original: Buffer;

	beforeEach(() => {
		setJournalMode(path, "delete");
		original = readFileSync(path);
	});

	describe.each(["an idle client", "no client"])("with %s", (holder) => {
		it.each(upgradingOpens)(
			"refuses the upgrade for %s and changes nothing",
			async (_name, open) => {
				const idle = new Database(path);
				cleanups.push(() => idle.close());
				idle.prepare("SELECT 1 FROM sessions").get();
				if (holder === "no client") idle.close();

				await expect((async () => open())()).rejects.toThrow(StoreUpgradeNeedsCopyError);

				expect(readFileSync(path).equals(original)).toBe(true);
				if (idle.open) idle.exec("UPDATE memory_items SET title = 'Saved by the idle client'");
			},
		);
	});

	it("says how to recover", () => {
		expect(() => connectForWrite(path)).toThrow(
			/WAL.*not upgraded.*Quit the apps.*new database file on a local disk.*journal_mode=WAL.*restore a SQLite backup.*--db-path.*keep this store/,
		);
	});

	it.each<[string, () => unknown]>([
		["connect", () => connect(path).close()],
		["connectReadOnly", () => connectReadOnly(path).close()],
		["a status report", () => getRawEventStatus(path)],
		["a role report", () => getMemoryRoleReport(path, { allProjects: true })],
	])("still opens for %s, which doesn't make it pass the check", (_name, open) => {
		open();

		expect(readFileSync(path).equals(original)).toBe(true);
		expect(() => connectForWrite(path)).toThrow(StoreUpgradeNeedsCopyError);
	});

	it("is refused on an ordinary connection too", () => {
		const db = connect(path);
		cleanups.push(() => db.close());

		expect(() => ensureAdditiveSchemaCompatibility(db)).toThrow(StoreUpgradeNeedsCopyError);
		expect(() => applySchemaMigrations(db)).toThrow(StoreUpgradeNeedsCopyError);
		expect(readFileSync(path).equals(original)).toBe(true);
	});

	it("is refused when the mode changes after the check and before the lock", () => {
		setJournalMode(path, "wal");
		race.beforeLock = () => setJournalMode(path, "delete");

		expect(() => connectForWrite(path)).toThrow(StoreUpgradeNeedsCopyError);
		expect(isUpgraded()).toBe(false);
	});

	it.each<[string, (source: Database.Database, to: string) => unknown]>([
		["an online backup", (source, to) => source.backup(to)],
		["VACUUM INTO", (source, to) => source.prepare("VACUUM INTO ?").run(to)],
	])("can be recovered from %s into a new WAL file", async (_name, backUp) => {
		const backup = join(directory, "backup.sqlite");
		const recovered = join(directory, "recovered.sqlite");
		const source = new Database(path, { readonly: true });
		await backUp(source, backup);
		source.close();
		const saved = readFileSync(backup);
		expect(() => connectForWrite(backup)).toThrow(StoreUpgradeNeedsCopyError);

		setJournalMode(recovered, "wal");
		const reader = new Database(backup, { readonly: true });
		await reader.backup(recovered);
		reader.close();
		expect(journalMode(recovered)).toBe("wal");
		const { schema: _schema, schema_migrations: _ledger, ...rows } = contents();
		new MemoryStore(recovered).close();

		expect(contents(recovered)).toMatchObject(rows);
		expect(readFileSync(path).equals(original)).toBe(true);
		expect(readFileSync(backup).equals(saved)).toBe(true);
		expect(isUpgraded()).toBe(false);
		path = recovered;
		expect(isUpgraded()).toBe(true);
	});

	it("can still be diagnosed through a private copy", async () => {
		const title = await withDiagnosticStoreSnapshot(path, async (store) =>
			store.db.prepare("SELECT title FROM memory_items").pluck().get(),
		);

		expect(title).toBe("Kept title");
		expect(readFileSync(path).equals(original)).toBe(true);
	});

	it("opens as before when it is already upgraded", () => {
		setJournalMode(path, "wal");
		connectForWrite(path).close();
		setJournalMode(path, "delete");

		new MemoryStore(path).close();

		expect(journalMode()).toBe("wal");
	});
});

describe.each(["wal", "delete"] as const)("a %s store without the capture claim column", (mode) => {
	/** Changes the store on a connection that checks nothing. */
	function edit(sql: string): void {
		const db = new Database(path);
		loadSqliteVec(db);
		db.exec(sql);
		db.close();
	}

	beforeEach(() => {
		edit(`
			ALTER TABLE raw_event_flush_batches DROP COLUMN claim_generation;
			INSERT INTO raw_event_sessions(source, stream_id, opencode_session_id, updated_at)
			VALUES ('opencode', 's', 's', '2026-12-01T00:00:00.000Z');
			INSERT INTO raw_event_flush_batches(source, stream_id, opencode_session_id, start_event_seq,
				end_event_seq, extractor_version, status, created_at, updated_at)
			VALUES ('opencode', 's', 's', 1, 1, 'v1', 'failed', '2026-12-01T00:00:00.000Z',
				'2026-12-01T00:00:00.000Z');`);
		setJournalMode(path, mode);
	});

	const batches = () => contents().raw_event_flush_batches;

	it("is read, and written to as before, without a repair while a client has it open", () => {
		const client = new Database(path);
		cleanups.push(() => client.close());
		client.prepare("SELECT 1 FROM sessions").get();
		const before = contents();

		expect(getRawEventStatus(path).totals).toEqual({ pending: 2, sessions: 1 });
		connect(path).close();
		expect(contents()).toEqual(before);

		expect(retryRawEventFailures(path)).toEqual({ retried: 1 });
		expect(contents().schema).toEqual(before.schema);
		expect(batches()).toEqual([expect.objectContaining({ status: "pending" })]);
		client.exec("UPDATE raw_event_flush_batches SET status = 'failed'");
	});

	it("gets the column from the upgrade, or from a plain open once it is upgraded", () => {
		setJournalMode(path, "wal");
		connectForWrite(path).close();
		expect(batches()).toEqual([expect.objectContaining({ claim_generation: 0 })]);

		edit("ALTER TABLE raw_event_flush_batches DROP COLUMN claim_generation");
		connect(path).close();
		expect(batches()).toEqual([expect.objectContaining({ claim_generation: 0 })]);
	});
});

describe("stores that no earlier release can have open", () => {
	/** Creates the tables of a new store and stops before their steps are recorded. */
	function startCreatingStore(): void {
		const step = SCHEMA_MIGRATIONS[exclusiveUpgradeIndex];
		vi.spyOn(step as NonNullable<typeof step>, "up").mockImplementationOnce(() => {
			throw new Error("interrupted");
		});
		expect(() => new MemoryStore(path)).toThrow("interrupted");
		expect(contents()).toHaveProperty("memory_items");
		expect(contents()).not.toHaveProperty("schema_migrations");
	}

	it("finishes a new store whose creation was cut short", () => {
		path = join(directory, "new.sqlite");
		startCreatingStore();

		new MemoryStore(path).close();

		expect(isUpgraded()).toBe(true);
	});

	it.each<[string, () => { close: () => unknown }]>([
		["the store", () => new MemoryStore(path)],
		["a direct writer", () => connectForWrite(path)],
	])(
		"opens %s when another process creates it just after this one found it empty",
		(_name, open) => {
			path = join(directory, "new.sqlite");
			race.afterOpen = (db) => {
				race.afterOpen = () => {};
				// The first pragma comes after the check for a pending upgrade.
				vi.spyOn(db, "pragma").mockImplementationOnce(startCreatingStore);
			};

			open().close();

			expect(isUpgraded()).toBe(true);
		},
	);

	describe.each([
		["records steps", undefined],
		["predates the steps", 0],
	])("when an earlier release that %s creates it first and keeps it open", (_name, knownSteps) => {
		let client: Database.Database;
		let before: unknown[];
		const state = () => [contents(), client.pragma("user_version", { simple: true })];

		beforeEach(() => {
			path = join(directory, "new.sqlite");
			vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "0");
			race.afterOpen = (db) => {
				race.afterOpen = () => {};
				const transaction = db.transaction.bind(db);
				const spy = vi.spyOn(db, "transaction");
				// The first transaction locks the store to turn on WAL.
				spy.mockImplementationOnce(transaction as typeof db.transaction);
				// Creation starts the next one right after it finds the store empty.
				spy.mockImplementationOnce(((work: () => unknown) => {
					client = connectAsEarlierRelease(path, knownSteps);
					cleanups.push(() => client.close());
					client.exec(`
						DROP TABLE project_boundary_migrations;
						DROP TABLE IF EXISTS memory_vectors;
						PRAGMA user_version = 6;`);
					before = state();
					return transaction(work);
				}) as typeof db.transaction);
			};
		});

		it.each<[string, () => unknown]>([
			["the store", () => new MemoryStore(path)],
			["a direct writer", () => connectForWrite(path)],
		])("refuses to upgrade it for %s and changes nothing", (_opener, open) => {
			skipLockWait();

			expect(open).toThrow(StoreUpgradeBlockedError);

			expect(state()).toEqual(before);
			client.exec("INSERT INTO sessions(started_at) VALUES ('2026-12-01T00:00:00.000Z')");
			client.close();
			connectForWrite(path).close();
			expect(isUpgraded()).toBe(true);
			expect(contents().sessions).toHaveLength(1);
		});

		it("opens it for plain use and changes nothing", () => {
			connect(path).close();

			expect(state()).toEqual(before);
		});
	});

	it("waits while another process starts to create the same store", () => {
		path = join(directory, "new.sqlite");
		const other = new Database(path);
		cleanups.push(() => other.close());
		other.exec("BEGIN IMMEDIATE");
		// The pause before a retry is a random length.
		const pause = vi.spyOn(Math, "random").mockImplementation(() => {
			other.close();
			return 0;
		});

		new MemoryStore(path).close();

		expect(pause).toHaveBeenCalled();
		expect(isUpgraded()).toBe(true);
	});

	it("waits as long as for any other write once that process has turned on WAL", async () => {
		path = join(directory, "new.sqlite");
		const other = runProcess(`
			import Database from "better-sqlite3";
			const db = new Database(${JSON.stringify(path)});
			db.pragma("journal_mode = WAL");
			db.exec("BEGIN IMMEDIATE");
			process.stdout.write("locked");
			setTimeout(() => db.close(), 300);
		`);
		await once(other.stdout as NodeJS.ReadableStream, "data");
		skipLockWait();

		new MemoryStore(path).close();

		expect(isUpgraded()).toBe(true);
	});

	it("creates a new store with the step already recorded", () => {
		path = join(directory, "new", "mem.sqlite");
		const first = connect(path);
		cleanups.push(() => first.close());

		new MemoryStore(path).close();

		expect(existsSync(path)).toBe(true);
		expect(isUpgraded()).toBe(true);
	});

	it("refuses to finish a new store that an earlier release completed first", () => {
		path = join(directory, "raced.sqlite");
		connectAsEarlierRelease(path).close();
		const db = connect(path);
		cleanups.push(() => db.close());

		expect(() => applySchemaMigrations(db)).toThrow(StoreUpgradeBlockedError);
	});

	it("upgrades a store in memory on its own connection", () => {
		const db = connectAsEarlierRelease(":memory:");
		cleanups.push(() => db.close());

		expect(() => ensureAdditiveSchemaCompatibility(db)).not.toThrow();
		expect(
			db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(EXCLUSIVE_UPGRADE_STEP),
		).toBeDefined();
	});
});

describe.each([
	["records steps", undefined],
	["predates the steps", 0],
])(
	"a new store in which an earlier release that %s creates its tables during the open",
	(_name, knownSteps) => {
		let client: Database.Database | undefined;
		let original: { bytes: Buffer; contents: unknown; mode: unknown };
		let creationStarted: boolean;

		/**
		 * The released code turns on WAL only after it has committed its tables. This stops in
		 * between, where the idle client holds no lock. It does nothing when the store is locked.
		 */
		function createTables(): void {
			const db = new Database(path, { timeout: 0 });
			cleanups.push(() => db.close());
			let foundEmpty = false;
			try {
				expect(canAutoBootstrapSchema(db)).toBe(true);
				foundEmpty = true;
				asEarlierRelease(() => bootstrapSchema(db), knownSteps);
			} catch (error) {
				expect(error).toMatchObject({ code: "SQLITE_BUSY" });
				db.close();
				// In WAL mode the store can be read while this process creates its tables.
				creationStarted = foundEmpty;
				return;
			}
			client = db;
			original = { bytes: readFileSync(path), contents: contents(), mode: journalMode() };
		}

		/** Creates the tables just before statement number `step` of the next connection. */
		function interruptBefore(step: number): void {
			race.afterOpen = (db) => {
				race.afterOpen = () => {};
				let statements = 0;
				for (const method of ["pragma", "prepare", "transaction"] as const) {
					const run = db[method].bind(db) as (...args: unknown[]) => unknown;
					vi.spyOn(db, method).mockImplementation(((...args: unknown[]) => {
						if (statements++ === step) createTables();
						return run(...args);
					}) as never);
				}
			};
		}

		/**
		 * Runs `check` on a new store for every third statement before this process creates the
		 * tables. Starting from 0, 1 and 2 covers them all, in cases that each stay well inside the
		 * time limit. None can miss the end: the lock is held for many more than three statements.
		 */
		function atEveryStep(first: number, check: (step: string) => void): void {
			const modes = new Set<unknown>();
			creationStarted = false;
			for (let step = first; !creationStarted; step += 3) {
				client = undefined;
				path = join(directory, `new-${step}.sqlite`);
				interruptBefore(step);
				check(`statement ${step}`);
				if (client) modes.add(original.mode);
			}
			// The tables can come before this process turns on WAL, and between that and its own tables.
			expect(modes).toEqual(new Set(["delete", "wal"]));
		}

		function expectUnchanged(step: string): void {
			expect(journalMode(), step).toBe(original.mode);
			expect(readFileSync(path).equals(original.bytes), step).toBe(true);
			expect(contents(), step).toEqual(original.contents);
		}

		describe.each([0, 1, 2])("at every third statement from %i", (first) => {
			it.each<[string, () => { close: () => unknown }]>([
				["the store", () => new MemoryStore(path)],
				["a direct writer", () => connectForWrite(path)],
			])("refuses to upgrade it for %s and changes nothing", (_name, open) => {
				skipLockWait();

				atEveryStep(first, (step) => {
					let refusal: unknown;
					try {
						open().close();
					} catch (error) {
						refusal = error;
					}
					if (!client) {
						expect(refusal, step).toBeUndefined();
						expect(isUpgraded(), step).toBe(true);
						return;
					}
					expect(refusal, step).toBeInstanceOf(StoreUpgradeBlockedError);
					expectUnchanged(step);

					expect(client.pragma("journal_mode = WAL", { simple: true })).toBe("wal");
					client.exec("INSERT INTO sessions(started_at) VALUES ('2026-12-01T00:00:00.000Z')");
					client.close();
					open().close();
					expect(isUpgraded(), step).toBe(true);
					expect(contents().sessions, step).toHaveLength(1);
				});
			});

			it("opens it for plain use and changes nothing", () => {
				atEveryStep(first, (step) => {
					connect(path).close();
					if (client) expectUnchanged(step);
				});
			});
		});
	},
);
