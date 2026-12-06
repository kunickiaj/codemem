import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureAdditiveSchemaCompatibility } from "./db.js";
import { scopedSnapshotRowsReader } from "./sync-replication.js";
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

/** The SQL and parameters the snapshot page reader runs, captured from the real query. */
function capturedPageQuery(token: { importKey: string; id: number } | null) {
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
	scopedSnapshotRowsReader(db as never, "fixture-space")(token as never, 600);
	vi.restoreAllMocks();
	const query = statements.find(({ sql }) => /from "memory_items"/i.test(sql));
	if (!query) throw new Error("snapshot page query not captured");
	return query;
}

it.each([
	["the first page", null],
	["a later page", { importKey: "memory-source-v1:x", id: 7 }],
])("reads %s of a scope's snapshot in index order without sorting it", (_case, token) => {
	const { sql, params } = capturedPageQuery(token);
	const plan = db
		.prepare(`EXPLAIN QUERY PLAN ${sql}`)
		.all(...params)
		.map((row) => (row as { detail: string }).detail);

	expect(plan.some((detail) => detail.includes("idx_memory_items_scope_import_key"))).toBe(true);
	expect(plan.some((detail) => detail.includes("TEMP B-TREE"))).toBe(false);
});
