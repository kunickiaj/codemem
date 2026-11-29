import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listDuplicatedMemoryCopies } from "./memory-duplicate-copies.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => db.close());

function insertCopy(importKey: string | null, scopeId: string | null): number {
	return Number(
		db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				 import_key, scope_id) VALUES (?, 'discovery', 'Title', 'Body', 'now', 'now', ?, ?)`,
			)
			.run(insertTestSession(db), importKey, scopeId).lastInsertRowid,
	);
}

it("lists each memory stored more than once in one scope, with its copies", () => {
	const first = insertCopy("key:twice", "scope-a");
	const second = insertCopy("key:twice", "scope-a");
	insertCopy("key:twice", "scope-b");
	insertCopy("key:once", "scope-a");
	insertCopy(null, "scope-a");
	insertCopy(null, "scope-a");

	expect(listDuplicatedMemoryCopies(db)).toEqual([
		{ scope_id: "scope-a", memory_ids: [first, second] },
	]);
});

it("drops a memory from the list once only one copy is left", () => {
	insertCopy("key:twice", "scope-a");
	const removed = insertCopy("key:twice", "scope-a");

	db.prepare("DELETE FROM memory_items WHERE id = ?").run(removed);

	expect(listDuplicatedMemoryCopies(db)).toEqual([]);
});
