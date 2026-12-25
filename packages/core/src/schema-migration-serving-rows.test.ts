import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applySchemaMigrations } from "./schema-migrations.js";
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
		"(scope_serving_preparations). The upgrade stopped and deleted nothing.",
	);
	expect(recordedSteps()).toEqual(before);
	expect(db.prepare("SELECT COUNT(*) FROM scope_serving_preparations").pluck().get()).toBe(1);
});

it("upgrades a store whose preparation table is empty", () => {
	expect(applySchemaMigrations(db)).toContain(40);
});
