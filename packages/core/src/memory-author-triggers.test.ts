import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listDeviceQuestions } from "./device-questions.js";
import { initDatabase } from "./maintenance/init-vacuum.js";
import { missingMemoryAuthorTriggers } from "./memory-author-schema.js";
import { type AuthorFixture, confirm, openAuthorStore } from "./memory-author-test-fixtures.js";
import { collectOperationalStatus } from "./operational-status.js";
import { confirmedOwnDevice, unconfirmedOwnDevice } from "./own-device-grants.js";
import { applySchemaMigrations, SCHEMA_MIGRATIONS } from "./schema-migrations.js";
import { MemoryStore } from "./store.js";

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
const STATEMENTS = [
	"memory_writer_statements_copy_gone",
	"memory_writer_statements_version_changed",
];

let fixture: AuthorFixture;
let store: MemoryStore;

beforeEach(() => {
	fixture = openAuthorStore();
	store = fixture.store;
});

afterEach(() => fixture.close());

const reopen = () => new MemoryStore(store.dbPath).close();
const missing = () => missingMemoryAuthorTriggers(store.db).map((name) => name.split(".")[1]);
const reported = () => collectOperationalStatus(store.db).sync.database_trigger_missing;

it("finds all of them in a store it opened", () => {
	const names = store.db
		.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'")
		.pluck()
		.all();
	expect(names).toEqual(expect.arrayContaining([...GRANT, ...EVIDENCE]));
	expect(missing()).toEqual([]);
	expect(reported()).toBeUndefined();
	expect(reopen).not.toThrow();
});

it.each([...GRANT, ...EVIDENCE])("opens a store without %s and reports it", (name) => {
	store.db.exec(`DROP TRIGGER ${name}`);
	expect(reopen).not.toThrow();
	expect(missing()).toEqual([name]);
	expect(reported()).toBe(true);
});

it.each(STATEMENTS)("opens a store without %s and reports that only statements lack it", (name) => {
	store.db.exec(`DROP TRIGGER ${name}`);
	expect(reopen).not.toThrow();
	expect(missing()).toEqual([name]);
	expect(collectOperationalStatus(store.db).sync).toMatchObject({
		database_trigger_missing: true,
		database_statement_records_missing: true,
		database_only_statement_records_missing: true,
	});
	expect(
		collectOperationalStatus(store.db).sync.database_only_sent_person_trigger_missing,
	).toBeUndefined();
	store.db.exec("DROP TRIGGER own_device_grants_end_unpaired");
	const both = collectOperationalStatus(store.db).sync;
	expect(both.database_statement_records_missing).toBe(true);
	expect(both.database_only_statement_records_missing).toBeUndefined();
	expect(both.database_only_sent_person_trigger_missing).toBeUndefined();
});

it("reports no statement loss when only another trigger is gone", () => {
	store.db.exec("DROP TRIGGER own_device_grants_end_unpaired");
	expect(collectOperationalStatus(store.db).sync.database_statement_records_missing).toBe(
		undefined,
	);
});

it("counts a trigger that followed a renamed table as missing", () => {
	store.db.exec("ALTER TABLE memory_copy_placements RENAME TO memory_copy_placements_old");
	store.db.exec(`CREATE TABLE memory_copy_placements AS
		SELECT * FROM memory_copy_placements_old`);
	expect(missing().length).toBeGreaterThan(0);
});

it("doesn't check a store from before the tables were added", () => {
	const db = new Database(":memory:");
	expect(missingMemoryAuthorTriggers(db)).toEqual([]);
	db.close();
	store.db.exec("DROP TRIGGER own_device_grants_end_unpaired");
	store.db.exec("DELETE FROM schema_migrations WHERE id >= 44");
	expect(missing()).toEqual([]);
});

it("reports a table of the step that is gone", () => {
	store.db.exec("DROP TABLE own_device_grants");
	expect(missingMemoryAuthorTriggers(store.db)).toContain("own_device_grants");
	expect(reported()).toBe(true);
});

it("fails the open whose repair comes before the others, when a trigger is missing", () => {
	store.db.exec("DROP TRIGGER own_device_grants_end_unpaired");
	store.db.exec("ALTER TABLE raw_event_flush_batches DROP COLUMN claim_generation");
	expect(reopen).toThrow(
		/memory_author_triggers_missing: sync_peers\..*maintenance database repair-triggers/,
	);
	expect(reopen).not.toThrow();
});

it.each(GRANT)("asks for no confirmation and stores none while %s is missing", (name) => {
	const asked = () =>
		listDeviceQuestions(store.db, store.actorId).filter((q) => q.kind === "confirm_own_device");
	expect(asked().length).toBeGreaterThan(0);
	store.db.exec(`DROP TRIGGER ${name}`);
	expect(asked()).toEqual([]);
	expect(confirm(store, "laptop")).toBe(false);
	expect(store.db.prepare("SELECT COUNT(*) FROM own_device_grants").pluck().get()).toBe(0);
});

it.each(["sync_peers", "memory_items"])("keeps no step that rebuilds %s", (table) => {
	const id = SCHEMA_MIGRATIONS.length + 1;
	const rebuild = {
		id,
		name: "rebuild a table",
		up: () => {
			const triggers = store.db
				.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ?")
				.pluck()
				.all(table) as string[];
			for (const name of triggers) store.db.exec(`DROP TRIGGER ${name}`);
		},
	};
	expect(() => applySchemaMigrations(store.db, [...SCHEMA_MIGRATIONS, rebuild])).toThrow(
		"memory_author_triggers_missing",
	);
	expect(missing()).toEqual([]);
	expect(store.db.prepare("SELECT 1 FROM schema_migrations WHERE id = ?").get(id)).toBeUndefined();
});

it("fails the open that repairs the schema of a store without one, and only that one", () => {
	store.db.exec("DROP TRIGGER own_device_grants_end_unpaired");
	store.db.exec("DROP INDEX idx_replication_ops_scope_created");
	expect(reopen).toThrow("memory_author_triggers_missing: sync_peers.");
	expect(reopen).not.toThrow();
});

it.each(GRANT)("counts no confirmation while %s is missing", (name) => {
	expect(confirm(store, "laptop")).toBe(true);
	expect(confirmedOwnDevice(store.db, "laptop", store.actorId)).not.toBeNull();
	store.db.exec(`DROP TRIGGER ${name}`);
	expect(confirmedOwnDevice(store.db, "laptop", store.actorId)).toBeNull();
});

/** Has another connection drop the trigger just before the first statement that matches. */
function dropBefore(statement: RegExp, trigger: string): void {
	const other = new Database(store.db.name);
	const prepare = store.db.prepare.bind(store.db);
	const spy = vi.spyOn(store.db, "prepare").mockImplementation((sql: string) => {
		if (statement.test(sql)) {
			spy.mockRestore();
			other.exec(`DROP TRIGGER ${trigger}`);
			other.close();
		}
		return prepare(sql);
	});
}

it("counts no confirmation when a trigger is dropped while it is being read", () => {
	expect(confirm(store, "laptop")).toBe(true);
	dropBefore(/FROM own_device_grants/, "own_device_grants_end_unpaired");
	expect(confirmedOwnDevice(store.db, "laptop", store.actorId)).toBeNull();
	expect(missing()).toEqual(["own_device_grants_end_unpaired"]);
});

it("asks nothing when a trigger is dropped while the question is being worked out", () => {
	dropBefore(/FROM own_device_grants/, "own_device_grants_end_unpaired");
	expect(unconfirmedOwnDevice(store.db, "laptop", store.actorId)).toBe(false);
	expect(missing()).toEqual(["own_device_grants_end_unpaired"]);
});

it("still lists the other questions when the assignment table is gone", () => {
	expect(confirm(store, "laptop")).toBe(true);
	store.db.exec("DROP TABLE identity_devices");
	expect(confirmedOwnDevice(store.db, "laptop", store.actorId)).toBeNull();
	expect(unconfirmedOwnDevice(store.db, "laptop", store.actorId)).toBe(false);
});

it("fails db init when its own repair changes a store without a trigger", () => {
	store.db.exec("DROP TRIGGER own_device_grants_end_unpaired");
	store.db.exec("DROP INDEX idx_maintenance_jobs_status_updated");
	expect(() => initDatabase(store.db.name)).toThrow("memory_author_triggers_missing: sync_peers.");
});
