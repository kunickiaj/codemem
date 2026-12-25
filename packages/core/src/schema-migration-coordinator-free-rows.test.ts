import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applySchemaMigrations } from "./schema-migrations.js";
import { initTestSchema } from "./test-utils.js";

// The removed sync created its own tables with the first row, so a store may have none of them.
const tables = {
	coordinator_free_replicas: "memory_id INTEGER PRIMARY KEY",
	coordinator_free_snapshot_progress: "peer_device_id TEXT PRIMARY KEY",
	coordinator_free_snapshot_receipts: "peer_device_id TEXT PRIMARY KEY",
};
const cursor = (scopeId: string) =>
	db
		.prepare(
			`INSERT INTO replication_cursors_v2(peer_device_id, scope_id, updated_at)
			VALUES ('peer', ?, 'now')`,
		)
		.run(scopeId);

let db: InstanceType<typeof Database>;

const recordedSteps = () =>
	db.prepare("SELECT id FROM schema_migrations ORDER BY id").pluck().all();

function expectStop(table: string): void {
	const before = recordedSteps();
	expect(() => applySchemaMigrations(db)).toThrow(
		`no longer has (${table}). The upgrade stopped and deleted nothing.`,
	);
	expect(recordedSteps()).toEqual(before);
	expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(1);
}

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	// A store that the previous release left, so the check has not run on it.
	db.prepare("DELETE FROM schema_migrations WHERE id >= 39").run();
});
afterEach(() => db.close());

it.each(Object.entries(tables))("stops the upgrade while %s holds a row", (table, column) => {
	db.exec(`CREATE TABLE ${table}(${column}); INSERT INTO ${table} VALUES (1)`);
	expectStop(table);
});

it("stops the upgrade while a transfer position of that sync is stored", () => {
	cursor("coordinator-free-lane");
	expectStop("replication_cursors_v2");
});

it("upgrades a store with empty tables of that sync and other transfer positions", () => {
	for (const [table, column] of Object.entries(tables)) db.exec(`CREATE TABLE ${table}(${column})`);
	cursor("space");

	expect(applySchemaMigrations(db)).toContain(39);
});
