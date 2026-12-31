import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { addCopiesSetAsideSchema } from "./copies-set-aside-schema.js";
import { memoryCopyId } from "./memory-copy-provenance.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";

let db: InstanceType<typeof Database>;
beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});
afterEach(() => db.close());

const store = (verb: "INSERT" | "REPLACE", id: number) =>
	db
		.prepare(`${verb} INTO memory_items(id, session_id, kind, title, body_text, created_at, updated_at)
			VALUES (?, ?, 'discovery', 'note', 'text', '2026-01-01', '2026-01-01')`)
		.run(id, insertTestSession(db));

function setAside(id: number): void {
	db.prepare("INSERT INTO memory_copies_set_aside VALUES (?, '2026-01-02')").run(
		memoryCopyId(db, id),
	);
}
const setAsideCount = () =>
	db.prepare("SELECT COUNT(*) FROM memory_copies_set_aside").pluck().get();

it("a new store has the table, and adding it again keeps what it holds", () => {
	store("INSERT", 1);
	setAside(1);
	addCopiesSetAsideSchema(db);
	expect(setAsideCount()).toBe(1);
});

it("the choice goes with the copy's row", () => {
	for (const id of [1, 2]) store("INSERT", id);
	for (const id of [1, 2]) setAside(id);
	db.prepare("DELETE FROM memory_items WHERE id = 1").run();
	expect(db.prepare("SELECT copy_id FROM memory_copies_set_aside").pluck().all()).toEqual([
		memoryCopyId(db, 2),
	]);
});

it("a row that replaces another under the same number isn't set aside", () => {
	store("INSERT", 1);
	setAside(1);
	store("REPLACE", 1);
	expect(setAsideCount()).toBe(0);
});

it("a change to the copy keeps the choice, also when the copy is deleted in place", () => {
	store("INSERT", 1);
	setAside(1);
	db.prepare("UPDATE memory_items SET title = 'new', active = 0, deleted_at = '2026-01-03'").run();
	expect(setAsideCount()).toBe(1);
});
