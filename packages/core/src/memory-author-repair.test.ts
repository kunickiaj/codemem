import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import Database, { type Database as DatabaseType } from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	answerDeviceQuestion,
	type DeviceQuestion,
	listDeviceQuestions,
} from "./device-questions.js";
import { addLaterStep, removeLaterSteps } from "./exclusive-store-upgrade-test-fixtures.js";
import { exportMemories } from "./export-import.js";
import { readLocalIdentityGenerationMarker } from "./local-identity-generation.js";
import { planAuthorTriggerRepair, repairAuthorTriggers } from "./memory-author-repair.js";
import {
	authorRepairAdvice,
	authorRepairCommand,
	authorTriggerWarning,
	missingMemoryAuthorTriggers,
	SENT_PERSON_TRIGGER,
} from "./memory-author-schema.js";
import {
	type AuthorFixture,
	confirm,
	fingerprintOf,
	keyOf,
	openAuthorStore,
	pairingInstance,
} from "./memory-author-test-fixtures.js";
import { collectOperationalStatus } from "./operational-status.js";
import { confirmedOwnDevice } from "./own-device-grants.js";
import { SCHEMA_MIGRATIONS } from "./schema-migrations.js";
import { MemoryStore } from "./store.js";

/**
 * Changes to make between the phases of a repair: just before the handle that writes is opened,
 * and just after the repair commits.
 */
const between = vi.hoisted(() => ({
	beforeLock: undefined as (() => void) | undefined,
	afterRepair: undefined as (() => void) | undefined,
}));
vi.mock("./device-database-open.js", async (original) => {
	const actual = await original<typeof import("./device-database-open.js")>();
	const openDeviceDatabase: typeof actual.openDeviceDatabase = (path, options) => {
		if (options?.readonly) return actual.openDeviceDatabase(path, options);
		const { beforeLock, afterRepair } = between;
		between.beforeLock = between.afterRepair = undefined;
		beforeLock?.();
		const db = actual.openDeviceDatabase(path, options);
		if (afterRepair) runAfterFirstCommit(db, afterRepair);
		return db;
	};
	return { ...actual, openDeviceDatabase };
});

/** Runs `after` once the first transaction that takes the write lock has committed. */
function runAfterFirstCommit(db: DatabaseType, after: () => void): void {
	const transaction = db.transaction.bind(db);
	db.transaction = ((work: () => unknown) => {
		db.transaction = transaction;
		const locked = transaction(work);
		const immediate = () => {
			const result = locked.immediate();
			after();
			return result;
		};
		return Object.assign(() => locked(), { immediate });
	}) as typeof db.transaction;
}

const GRANT = [
	"own_device_grants_end_new_pairing",
	"own_device_grants_end_new_assignment",
	"own_device_grants_end_pairing",
	"own_device_grants_end_unpaired",
	"own_device_grants_end_assignment",
	"own_device_grants_end_unassigned",
];
const EVIDENCE = [
	"received_memory_evidence_end_replaced",
	"received_memory_evidence_end_new_placement",
	"received_memory_evidence_end_other_placement",
	"received_memory_evidence_end_placement",
	"received_memory_evidence_forget",
	"received_memory_evidence_end",
];

let fixture: AuthorFixture;
let store: MemoryStore;

beforeEach(() => {
	between.beforeLock = between.afterRepair = undefined;
	fixture = openAuthorStore();
	store = fixture.store;
	expect(confirm(store, "laptop")).toBe(true);
	addEvidence("copy-1");
	addEvidence("copy-2");
});

afterEach(() => {
	removeLaterSteps();
	if (store.db.open) store.close();
	fixture.close();
});

function addEvidence(copyId: string): void {
	store.db
		.prepare(`INSERT INTO received_memory_evidence(copy_id, kind, voucher_device_id,
			voucher_fingerprint, pairing_instance_id, rev, updated_at, content_digest, recorded_at)
			VALUES (?, 'provisional', 'mia', 'fingerprint', 'pairing', 1, 'now', 'digest', 'now')`)
		.run(copyId);
}

const count = (table: string) => store.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
const grants = () => count("own_device_grants");
const evidence = () => count("received_memory_evidence");
const drop = (...names: string[]) => {
	for (const name of names) store.db.exec(`DROP TRIGGER ${name}`);
};
const missing = () => missingMemoryAuthorTriggers(store.db).map((name) => name.split(".").pop());
const cookie = () => store.db.pragma("schema_version", { simple: true });
const repair = () => repairAuthorTriggers(store.dbPath);
const stepRecorded = (id: number) =>
	store.db.prepare("SELECT 1 FROM schema_migrations WHERE id = ?").get(id) !== undefined;
/** Everything a refusal must leave as it was. */
const state = () => ({
	cookie: cookie(),
	grants: count("own_device_grants"),
	evidence: count("received_memory_evidence"),
	steps: count("schema_migrations"),
});

describe("a lost trigger", () => {
	it.each(GRANT)("%s ends the confirmations and comes back", (name) => {
		drop(name);

		const report = repair();

		expect(missing()).toEqual([]);
		expect([grants(), evidence()]).toEqual([0, 2]);
		expect(report).toMatchObject({
			nothingToRepair: false,
			confirmations: { before: 1, after: 0, rebuilt: true, tableMissing: false },
			evidence: { before: 2, after: 2, rebuilt: false },
		});
		expect(report.confirmations.missingTriggers).toEqual([expect.stringContaining(name)]);
		expect(report.upgradeError).toBeUndefined();
		expect(() => new MemoryStore(store.dbPath).close()).not.toThrow();
	});

	it.each(EVIDENCE)("%s ends the evidence and comes back", (name) => {
		drop(name);

		const report = repair();

		expect(missing()).toEqual([]);
		expect([grants(), evidence()]).toEqual([1, 0]);
		expect(report).toMatchObject({
			confirmations: { before: 1, after: 1, rebuilt: false },
			evidence: { before: 2, after: 0, rebuilt: true },
		});
	});

	it("leaves no way for what changed meanwhile to count", () => {
		drop("own_device_grants_end_pairing");
		const pairing = store.db
			.prepare("SELECT pairing_instance_id FROM sync_peers WHERE peer_device_id = 'laptop'")
			.pluck()
			.get();
		const repaired = store.db.prepare(
			"UPDATE sync_peers SET pairing_instance_id = ? WHERE peer_device_id = 'laptop'",
		);
		repaired.run("another");
		repaired.run(pairing);

		repair();

		expect(confirmedOwnDevice(store.db, "laptop", store.actorId)).toBeNull();
	});

	it("fires again for a later write that knows nothing about it", () => {
		drop("own_device_grants_end_unpaired");
		repair();
		expect(confirm(store, "laptop")).toBe(true);
		const older = new Database(store.dbPath);

		older.prepare("DELETE FROM sync_peers WHERE peer_device_id = 'laptop'").run();
		older.close();

		expect(grants()).toBe(0);
	});

	it("installs the current comparison of a copy's content", () => {
		drop("received_memory_evidence_end");

		repair();

		const sql = store.db
			.prepare("SELECT sql FROM sqlite_schema WHERE name = 'received_memory_evidence_end'")
			.pluck()
			.get();
		expect(sql).toContain("request_original");
	});
});

describe("a store that a later step can't upgrade", () => {
	it.each(["own_device_grants_end_unpaired", "received_memory_evidence_end"])(
		"is upgraded by the same command, without %s",
		(name) => {
			addLaterStep(() => {});
			drop(name);
			expect(() => new MemoryStore(store.dbPath)).toThrow(
				"codemem maintenance database repair-triggers",
			);
			expect(stepRecorded(SCHEMA_MIGRATIONS.length)).toBe(false);

			const report = repair();

			expect(report.upgradeError).toBeUndefined();
			expect(stepRecorded(SCHEMA_MIGRATIONS.length)).toBe(true);
			expect(missing()).toEqual([]);
		},
	);

	it("keeps the repair when the upgrade fails, and says so", () => {
		addLaterStep(() => {
			throw new Error("blocked");
		});
		drop("own_device_grants_end_unpaired");

		const report = repair();

		expect(report.upgradeError).toContain("blocked");
		expect(missing()).toEqual([]);
		expect(grants()).toBe(0);
		expect(stepRecorded(SCHEMA_MIGRATIONS.length)).toBe(false);
	});

	it("is left for the next open to upgrade when a step has to run alone", () => {
		store.db.exec("DELETE FROM schema_migrations WHERE id >= 45");
		drop("own_device_grants_end_unpaired");
		store.close();
		expect(() => new MemoryStore(store.dbPath)).toThrow(
			"codemem maintenance database repair-triggers",
		);

		expect(repair().upgradeError).toBeUndefined();

		store = new MemoryStore(store.dbPath);
		expect(stepRecorded(SCHEMA_MIGRATIONS.length)).toBe(true);
		expect(missing()).toEqual([]);
	});
});

describe("tables", () => {
	it.each([
		["own_device_grants", "confirmations", "evidence"],
		["received_memory_evidence", "evidence", "confirmations"],
	] as const)("rebuilds %s and its triggers, also when they are all there", (table, lost, kept) => {
		store.db.exec(`DROP TABLE ${table}`);

		const report = repair();

		expect(missing()).toEqual([]);
		expect(report[lost]).toMatchObject({ tableMissing: true, rebuilt: true, before: 0, after: 0 });
		expect(report[lost].missingTriggers).toEqual([]);
		expect(report[kept]).toMatchObject({ rebuilt: false });
		expect(report[kept].after).toBe(report[kept].before);
		expect(report[kept].before).toBeGreaterThan(0);
	});

	it.each(["refused_memory_text", "authorship_recovery"])(
		"recreates %s without ending anything",
		(table) => {
			store.db.exec(`DROP TABLE ${table}`);

			const report = repair();

			expect(report.otherTablesCreated).toEqual([table]);
			expect([grants(), evidence()]).toEqual([1, 2]);
			expect(missing()).toEqual([]);
		},
	);
});

describe("the statements of writers", () => {
	const TRIGGERS = [
		"memory_writer_statements_copy_gone",
		"memory_writer_statements_version_changed",
	];
	beforeEach(() => {
		store.db.exec(`INSERT INTO memory_writer_statements(copy_id, payload, signature, recorded_at)
			VALUES ('copy-1', 'payload', 'signature', 'now')`);
	});
	const statements = () => count("memory_writer_statements");

	it.each(TRIGGERS)("end when %s was lost, and it comes back", (name) => {
		drop(name);

		const report = repair();

		expect(missing()).toEqual([]);
		expect([grants(), evidence(), statements()]).toEqual([1, 2, 0]);
		expect(report).toMatchObject({
			confirmations: { rebuilt: false },
			evidence: { rebuilt: false },
			statements: { before: 1, after: 0, rebuilt: true, tableMissing: false },
			otherTriggers: [],
		});
		expect(report.statements.missingTriggers).toEqual([expect.stringContaining(name)]);
	});

	it("come back with their table, which the triggers on other tables write to", () => {
		store.db.exec("DROP TABLE memory_writer_statements");

		const report = repair();

		expect(missing()).toEqual([]);
		expect(statements()).toBe(0);
		expect(report).toMatchObject({
			statements: { tableMissing: true, rebuilt: true, before: 0 },
			otherTablesCreated: [],
		});
	});

	it("stay when only another trigger was lost", () => {
		drop("own_device_grants_end_unpaired");

		repair();

		expect(statements()).toBe(1);
	});

	it("aren't added to a store that still waits for the upgrade that adds them", () => {
		store.db.exec("DROP TABLE memory_writer_statements");
		for (const name of TRIGGERS) drop(name);
		store.db.exec("DELETE FROM schema_migrations WHERE id >= 45");
		drop("own_device_grants_end_unpaired");

		repair();

		expect(stepRecorded(48)).toBe(false);
		expect(
			store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_writer_statements'").get(),
		).toBeUndefined();
	});

	it("aren't looked for in a store from before their step", () => {
		store.db.exec("DROP TABLE memory_writer_statements");
		for (const name of TRIGGERS) drop(name);
		store.db.exec("DELETE FROM schema_migrations WHERE id >= 48");

		expect(missing()).toEqual([]);
		drop("own_device_grants_end_unpaired");
		expect(repair().statements).toMatchObject({ rebuilt: false, before: 0, after: 0 });
	});
});

describe("the trigger that removes what a deleted memory named", () => {
	const named = () =>
		store.db.prepare("SELECT copy_id FROM sent_memory_persons ORDER BY copy_id").pluck().all();

	it("comes back, and only what a deleted memory named goes", () => {
		store.db.exec(`INSERT INTO memory_copy_identities(memory_id, copy_id, created_at)
			VALUES (1, 'held', 'now'), (2, 'deleted-meanwhile', 'now')`);
		store.db.exec(`INSERT INTO sent_memory_persons(copy_id, actor_id)
			VALUES ('held', 'mia'), ('deleted-meanwhile', 'mia')`);
		drop("sent_memory_persons_forget");
		store.db.exec("DELETE FROM memory_copy_identities WHERE memory_id = 2");

		const report = repair();

		expect(report.otherTriggers).toEqual(["memory_copy_identities.sent_memory_persons_forget"]);
		expect(report).toMatchObject({
			nothingToRepair: false,
			confirmations: { rebuilt: false, after: 1 },
			evidence: { rebuilt: false, after: 2 },
		});
		expect([grants(), evidence()]).toEqual([1, 2]);
		expect(named()).toEqual(["held"]);
		expect(missing()).toEqual([]);
		store.db.exec("DELETE FROM memory_copy_identities WHERE memory_id = 1");
		expect(named()).toEqual([]);
	});

	it("keeps those rows when only another trigger was lost", () => {
		store.db.exec("INSERT INTO sent_memory_persons(copy_id, actor_id) VALUES ('held', 'mia')");
		drop(...EVIDENCE);

		expect(repair().otherTriggers).toEqual([]);

		expect(named()).toEqual(["held"]);
	});
});

describe("nothing missing", () => {
	it("writes nothing, not even a pending upgrade", () => {
		store.db.exec("DELETE FROM schema_migrations WHERE id >= 45");
		const before = state();

		const report = repair();

		expect(report.nothingToRepair).toBe(true);
		expect(state()).toEqual(before);
	});
});

describe("a dry run", () => {
	it("counts what would be removed and writes nothing", () => {
		drop("received_memory_evidence_end");
		const before = state();

		const report = planAuthorTriggerRepair(store.dbPath);

		expect(report).toMatchObject({
			nothingToRepair: false,
			confirmations: { before: 1, after: 1 },
			evidence: { before: 2, after: 0 },
		});
		expect(state()).toEqual(before);
	});
});

describe("a store the repair refuses", () => {
	const refusals = [
		["no step 44", "DELETE FROM schema_migrations WHERE id >= 44", "step 44"],
		[
			"a step from a newer codemem",
			`INSERT INTO schema_migrations(id, name, applied_at, blocks_older_releases)
				VALUES (${SCHEMA_MIGRATIONS.length + 1}, 'later', 'now', 0)`,
			"newer codemem",
		],
		[
			"a ledger that doesn't match",
			"UPDATE schema_migrations SET name = 'other' WHERE id = 44",
			"ledger_mismatch",
		],
		["no watched table", "DROP TABLE memory_copy_placements", "memory_copy_placements"],
		["no record of accepted keys", "DROP TABLE memory_author_keys", "accepted device keys is gone"],
		["no record of who memories named", "DROP TABLE sent_memory_persons", "memories named is gone"],
		["a newer schema version", "PRAGMA user_version = 9999", "newer codemem"],
		[
			"a newer compatibility version",
			"UPDATE schema_compat_state SET applied_schema_version = 9999",
			"newer codemem",
		],
	] as const;

	it.each(refusals)("with %s is left as it is", (_, change, message) => {
		drop("own_device_grants_end_unpaired");
		store.db.exec(change);
		const before = state();

		expect(repair).toThrow(message);
		expect(() => planAuthorTriggerRepair(store.dbPath)).toThrow(message);

		expect(state()).toEqual(before);
	});

	it.each(refusals)(
		"with %s only once the lock is taken is left as it is",
		(_, change, message) => {
			drop("own_device_grants_end_unpaired");
			let before: ReturnType<typeof state> | undefined;
			between.beforeLock = () => {
				store.db.exec(change);
				before = state();
			};

			expect(repair).toThrow(message);

			expect(state()).toEqual(before);
		},
	);

	it("that doesn't exist isn't created", () => {
		const path = `${store.dbPath}.absent`;

		expect(() => repairAuthorTriggers(path)).toThrow();
		expect(() => planAuthorTriggerRepair(path)).toThrow();

		expect(existsSync(path)).toBe(false);
	});
});

describe("a repair that fails halfway", () => {
	it("leaves everything as it was", () => {
		drop("own_device_grants_end_unpaired", "received_memory_evidence_end");
		store.db.exec(`CREATE TRIGGER block_delete BEFORE DELETE ON received_memory_evidence
			BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
		const before = state();

		expect(repair).toThrow("blocked");

		expect(state()).toEqual(before);
	});
});

describe("the file the repair works on", () => {
	/** A copy of the store as it is now, at another path. */
	function copyOfStore(): string {
		const path = `${store.dbPath}.other`;
		store.db.pragma("wal_checkpoint(TRUNCATE)");
		copyFileSync(store.dbPath, path);
		return path;
	}
	const grantsIn = (path: string) => {
		const db = new Database(path, { readonly: true });
		const rows = db.prepare("SELECT COUNT(*) FROM own_device_grants").pluck().get();
		db.close();
		return rows;
	};

	it("stays the one it checked when a link is pointed elsewhere meanwhile", () => {
		drop("own_device_grants_end_unpaired");
		const other = copyOfStore();
		const link = `${store.dbPath}.link`;
		symlinkSync(store.dbPath, link);
		between.beforeLock = () => {
			unlinkSync(link);
			symlinkSync(other, link);
		};

		repairAuthorTriggers(link);

		expect(grantsIn(other)).toBe(1);
		expect(grants()).toBe(0);
	});

	it("leaves a file put at the path after the repair as it is", () => {
		drop("own_device_grants_end_unpaired");
		store.db.exec("DELETE FROM schema_migrations WHERE id >= 45");
		const path = copyOfStore();
		const replacement = `${path}.replacement`;
		copyFileSync(path, replacement);
		// A database is replaced together with its log, or SQLite reads the old log into the new one.
		between.afterRepair = () => {
			for (const log of [`${path}-wal`, `${path}-shm`]) rmSync(log, { force: true });
			renameSync(replacement, path);
		};

		const report = repairAuthorTriggers(path);

		expect(report.upgradeError).toContain("moved or replaced");
		expect(grantsIn(path)).toBe(1);
		const db = new Database(path, { readonly: true });
		expect(db.prepare("SELECT MAX(id) FROM schema_migrations").pluck().get()).toBe(44);
		db.close();
	});

	it("isn't created again when it goes away before the upgrade", () => {
		drop("own_device_grants_end_unpaired");
		const path = copyOfStore();
		between.afterRepair = () => renameSync(path, `${path}.moved`);

		const report = repairAuthorTriggers(path);

		expect(report.upgradeError).toContain("moved or replaced");
		expect(existsSync(path)).toBe(false);
	});
});

describe("a delete that leaves rows behind", () => {
	it("fails the repair and changes nothing", () => {
		drop("own_device_grants_end_unpaired");
		store.db.exec(`CREATE TRIGGER keep_row BEFORE DELETE ON own_device_grants
			BEGIN SELECT RAISE(IGNORE); END`);
		const before = state();

		expect(repair).toThrow("memory_author_repair_rows_left");

		expect(state()).toEqual(before);
	});
});

describe("the command in a message", () => {
	it("names the store as one argument of a shell", () => {
		const path = String.raw`/tmp/it's $HOME \\two\\`;

		expect(authorRepairCommand(path)).toBe(
			String.raw`codemem maintenance database repair-triggers --db-path '/tmp/it'\''s $HOME '\\''\\'two'\\''\\''`,
		);
	});

	it.skipIf(process.platform === "win32")("comes back from a shell as the same path", () => {
		const path = String.raw`/tmp/it's $HOME \\two\\`;
		const argument = authorRepairCommand(path).split("--db-path ")[1];

		expect(execFileSync("sh", ["-c", `printf %s ${argument}`], { encoding: "utf8" })).toBe(path);
	});

	it("says nothing about what stopped counting when only the accepted keys are gone", () => {
		const keys = authorTriggerWarning(["memory_author_keys"], "/tmp/a.sqlite");
		const trigger = authorTriggerWarning(["own_device_grants"], "/tmp/a.sqlite");

		expect(keys).not.toContain("stopped counting");
		expect(keys.startsWith("The record of accepted device keys is gone")).toBe(true);
		expect(trigger).toContain("received memories don");
	});

	it("says what losing the trigger on who memories named does, alone or with others", () => {
		const alone = authorTriggerWarning([SENT_PERSON_TRIGGER], "/tmp/a.sqlite");
		const both = authorTriggerWarning(["own_device_grants", SENT_PERSON_TRIGGER], "/tmp/a.sqlite");

		expect(alone).toContain("so received memories aren't sent on to other devices. Run");
		expect(alone).not.toMatch(/count|removes/);
		expect(both).toContain("don't count, and received memories aren't sent on to other devices");
		expect(both).toContain("It removes any device confirmations");
	});

	it("says what losing a trigger of the writers' statements does, alone or with others", () => {
		const statement = "memory_items.memory_writer_statements_version_changed";
		const grant = "sync_peers.own_device_grants_end_unpaired";

		const alone = authorTriggerWarning([statement], "/data/mem.sqlite");

		expect(alone).toContain("may be out of date");
		expect(alone).toContain("It removes the kept statements of who wrote received memories.");
		expect(alone).not.toContain("confirmations");
		const both = authorTriggerWarning([statement, grant], "/data/mem.sqlite");
		expect(both).toContain("may be out of date");
		expect(both).toContain("don't count");
		expect(both).toContain("received-memory records that stopped counting");
		expect(both).toContain("kept statements of who wrote");
		const sent = "memory_copy_identities.sent_memory_persons_forget";
		const withSent = authorTriggerWarning([statement, sent], "/data/mem.sqlite");
		expect(withSent).toContain("kept statements of who wrote");
		expect(withSent).not.toContain("received-memory records");
		expect(authorTriggerWarning([grant], "/data/mem.sqlite")).not.toContain("statements");
	});

	it("exports from the damaged store and imports into another one", () => {
		const advice = authorRepairAdvice(["memory_author_keys"], "/tmp/old.sqlite");

		expect(advice).toContain("memory export --all-projects <file> --db-path '/tmp/old.sqlite'");
		expect(advice).toContain("memory import <file> --db-path <new database file>");
	});
});

describe("an answer given before the repair", () => {
	const question = () =>
		listDeviceQuestions(store.db, store.actorId).find((q) => q.kind === "confirm_own_device");

	it("stores nothing afterwards, and a new one does", () => {
		store.db.exec("DELETE FROM own_device_grants");
		const earlier = question()?.revision as string;
		new MemoryStore(store.dbPath).close();
		expect(question()?.revision).toBe(earlier);
		drop("own_device_grants_end_unpaired");

		repair();

		expect(answerDeviceQuestion(store.db, earlier, store.actorId)).toBe(false);
		expect(grants()).toBe(0);
		const later = question()?.revision as string;
		expect(answerDeviceQuestion(store.db, later, store.actorId)).toBe(true);
		expect(grants()).toBe(1);
	});

	it("leaves the revision of a key question as it was before repairs existed", () => {
		store.db
			.prepare(`UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ?
				WHERE peer_device_id = 'laptop'`)
			.run(keyOf("new"), fingerprintOf("new"));
		store.db
			.prepare(`INSERT INTO memory_author_keys(device_id, public_key, fingerprint, source,
				accepted_at) VALUES ('laptop', ?, ?, 'paired', 'now')`)
			.run(keyOf("laptop"), fingerprintOf("laptop"));
		const approval = listDeviceQuestions(store.db, store.actorId).find(
			(q) => q.kind === "approve_key",
		) as DeviceQuestion;
		const assignment = store.db
			.prepare(`SELECT identity_id, status, assignment_version FROM identity_devices
				WHERE device_id = 'laptop'`)
			.raw()
			.get();
		const { kind, deviceId, name, fingerprint, earlierFingerprints } = approval;
		const about = [
			[kind, deviceId, name, fingerprint, earlierFingerprints],
			pairingInstance(store, "laptop"),
			assignment,
			[store.actorId, readLocalIdentityGenerationMarker(store.db)?.generation ?? 0],
		];

		expect(approval.revision).toBe(
			createHash("sha256").update(JSON.stringify(about)).digest("hex"),
		);
	});
});

describe("the error when a step removes a trigger", () => {
	it("doesn't point at the repair", async () => {
		const { applySchemaMigrations } = await import("./schema-migrations.js");
		const removing = {
			id: SCHEMA_MIGRATIONS.length + 1,
			name: "remove a trigger",
			up: () => drop("own_device_grants_end_unpaired"),
		};
		const run = () => applySchemaMigrations(store.db, [...SCHEMA_MIGRATIONS, removing]);

		expect(run).toThrow("This upgrade removed");
		expect(run).not.toThrow("repair-triggers");
	});

	it("names export and import when the record of accepted keys is gone", () => {
		addLaterStep(() => {});
		store.db.exec("DROP TABLE memory_author_keys");

		expect(() => new MemoryStore(store.dbPath)).toThrow("codemem memory import");
		// The way it names has to work on this store.
		expect(() => exportMemories({ dbPath: store.dbPath, allProjects: true })).not.toThrow();
		expect(collectOperationalStatus(store.db).sync.database_accepted_keys_missing).toBe(true);
	});

	it("leaves the accepted keys out of the status of a store that only lost a trigger", () => {
		drop("own_device_grants_end_unpaired");

		const { sync } = collectOperationalStatus(store.db);

		expect(sync.database_trigger_missing).toBe(true);
		expect(sync.database_accepted_keys_missing).toBeUndefined();
		expect(sync.database_sent_persons_missing).toBeUndefined();
		expect(sync.database_only_sent_person_trigger_missing).toBeUndefined();
	});

	it("says in the status when only the trigger on who memories named is gone", () => {
		drop("sent_memory_persons_forget");

		expect(collectOperationalStatus(store.db).sync).toMatchObject({
			database_trigger_missing: true,
			database_only_sent_person_trigger_missing: true,
		});
	});

	it("says in the status that the record of who memories named is gone", () => {
		store.db.exec("DROP TABLE sent_memory_persons");

		expect(collectOperationalStatus(store.db).sync).toMatchObject({
			database_trigger_missing: true,
			database_sent_persons_missing: true,
		});
	});
});
