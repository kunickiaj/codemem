import Database from "better-sqlite3";
import { expect, it } from "vitest";
import {
	ensureProjectInventoryIndex,
	receivedProjectOriginSql,
} from "./project-inventory-index.js";

it("preserves received origins and supports legacy metadata without a schema bump", () => {
	const db = new Database(":memory:");
	try {
		db.exec(`PRAGMA user_version = 26;
			CREATE TABLE memory_items (
				id INTEGER PRIMARY KEY, active INTEGER, session_id INTEGER, scope_id TEXT,
				project TEXT, origin_device_id TEXT, updated_at TEXT, metadata_json TEXT
			);
			INSERT INTO memory_items VALUES
				(1, 1, 10, 'scope', 'api', 'peer-a', 'now', 'not-json'),
				(2, 1, 11, 'scope', 'api', NULL, 'now', '{"origin_device_id":" peer-b "}'),
				(3, 1, 12, 'scope', 'api', NULL, 'now', 'not-json'),
				(4, 0, 13, 'scope', 'api', 'peer-inactive', 'now', NULL);`);
		const sql = `SELECT ${receivedProjectOriginSql("mi")} AS origin
			FROM memory_items mi WHERE mi.active = 1 AND mi.project IS NOT NULL
			AND TRIM(mi.project) <> '' ORDER BY mi.id`;
		const before = db.prepare(sql).pluck().all();

		ensureProjectInventoryIndex(db);
		ensureProjectInventoryIndex(db);

		expect(before).toEqual(["peer-a", "peer-b", null]);
		expect(db.prepare(sql).pluck().all()).toEqual(before);
		expect(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()).toContainEqual(
			expect.objectContaining({
				detail: expect.stringContaining("idx_memory_items_received_project_inventory"),
			}),
		);
		expect(db.pragma("user_version", { simple: true })).toBe(26);
	} finally {
		db.close();
	}
});

it("leaves a partial store usable if it cannot build the optional index", () => {
	const db = new Database(":memory:");
	try {
		db.exec("CREATE TABLE memory_items(id INTEGER PRIMARY KEY)");
		expect(() => ensureProjectInventoryIndex(db)).not.toThrow();
		expect(db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(0);
	} finally {
		db.close();
	}
});
