import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureAdditiveSchemaCompatibility } from "./db.js";
import { loadReplicationOpsSince } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";

let db: Database.Database;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	ensureAdditiveSchemaCompatibility(db);
});

afterEach(() => {
	db.close();
});

/** The SQL and parameters the own-ops reader runs, captured from the real query. */
function capturedOwnOpsQuery(cursor: string | null) {
	const statements: { sql: string; params: unknown[] }[] = [];
	const prepare = db.prepare.bind(db);
	vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
		const statement = prepare(sql);
		const all = statement.all.bind(statement);
		statement.all = ((...params: unknown[]) => {
			statements.push({ sql, params });
			return all(...params);
		}) as typeof statement.all;
		return statement;
	}) as typeof db.prepare);
	loadReplicationOpsSince(db as never, cursor, 500, "this-device", "fixture-space");
	vi.restoreAllMocks();
	const query = statements.find(({ sql }) => /from "replication_ops"/i.test(sql));
	if (!query) throw new Error("own-ops query not captured");
	return query;
}

function indexColumns(): string[] {
	return db
		.prepare("SELECT name FROM pragma_index_info('idx_replication_ops_scope_created')")
		.pluck()
		.all() as string[];
}

it.each([
	["the first page", null],
	["a later page", "2026-09-02T17:01:06.885Z|op-1"],
])("reads %s of this device's ops in a scope from the index, in order", (_case, cursor) => {
	const { sql, params } = capturedOwnOpsQuery(cursor);
	const plan = db
		.prepare(`EXPLAIN QUERY PLAN ${sql}`)
		.all(...params)
		.map((row) => (row as { detail: string }).detail);

	expect(plan.some((detail) => detail.includes("idx_replication_ops_scope_created"))).toBe(true);
	expect(plan.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
	expect(indexColumns()).toEqual([
		"scope_id",
		"created_at",
		"op_id",
		"device_id",
		"clock_device_id",
	]);
});

it("widens the older scope index on a store already at the current schema version", () => {
	// Arrange: the index as earlier releases created it.
	db.exec(`DROP INDEX idx_replication_ops_scope_created;
		CREATE INDEX idx_replication_ops_scope_created ON replication_ops(scope_id, created_at, op_id)`);
	expect(indexColumns()).toEqual(["scope_id", "created_at", "op_id"]);

	// Act
	ensureAdditiveSchemaCompatibility(db);

	// Assert
	expect(indexColumns()).toEqual([
		"scope_id",
		"created_at",
		"op_id",
		"device_id",
		"clock_device_id",
	]);
});
