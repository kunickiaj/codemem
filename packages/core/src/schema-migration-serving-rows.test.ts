import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applySchemaMigrations } from "./schema-migrations.js";
import { MemoryStore } from "./store.js";
import { initTestSchema } from "./test-utils.js";

let db: InstanceType<typeof Database>;

const recordedSteps = () =>
	db.prepare("SELECT id FROM schema_migrations ORDER BY id").pluck().all();

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	// A store that the previous release left, so the check has not run on it.
	db.prepare("DELETE FROM schema_migrations WHERE id >= 40").run();
	db.exec(`CREATE TABLE scope_serving_preparations (
		coordinator_id TEXT, group_id TEXT, generation TEXT)`);
});
afterEach(() => db.close());

it("stops the upgrade while a group is prepared for per-Project serving", () => {
	db.exec("INSERT INTO scope_serving_preparations VALUES ('coordinator', 'group', 'generation')");
	const before = recordedSteps();

	expect(() => applySchemaMigrations(db)).toThrow(
		"(scope_serving_preparations). Nothing was changed.",
	);
	expect(recordedSteps()).toEqual(before);
	expect(db.prepare("SELECT COUNT(*) FROM scope_serving_preparations").pluck().get()).toBe(1);
});

it("upgrades a store whose preparation table is empty", () => {
	expect(applySchemaMigrations(db)).toContain(40);
});

it("refuses to reopen a store that gained a preparation after step 40, and changes nothing", () => {
	const directory = mkdtempSync(join(tmpdir(), "serving-rows-"));
	const path = join(directory, "device.sqlite");
	const open = () => new MemoryStore(path, { keysDir: join(directory, "keys") });
	const editStore = (sql: string) => {
		const raw = new Database(path);
		raw.exec(sql);
		raw.pragma("wal_checkpoint(TRUNCATE)");
		raw.close();
	};
	try {
		open().close();
		editStore(`CREATE TABLE scope_serving_preparations (
			coordinator_id TEXT, group_id TEXT, generation TEXT)`);
		const reopened = open();
		expect(reopened.db.prepare("SELECT 1 FROM schema_migrations WHERE id = 40").get()).toBeTruthy();
		reopened.close();
		editStore(
			"INSERT INTO scope_serving_preparations VALUES ('coordinator', 'group', 'generation')",
		);
		const before = readFileSync(path);

		expect(open).toThrow("(scope_serving_preparations). Nothing was changed.");
		expect(readFileSync(path).equals(before), "store file changed").toBe(true);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
