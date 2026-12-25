import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { compiledRead } from "./compiled-read.js";

const open: Database.Database[] = [];
function database() {
	const db = new Database(":memory:");
	open.push(db);
	db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT)");
	return db;
}
const TITLES = "SELECT title FROM notes ORDER BY id";

afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

it("compiles a query once per connection and reads the current rows each time", () => {
	const db = database();
	const prepare = vi.spyOn(db, "prepare");

	const before = compiledRead(db, TITLES).all();
	db.prepare("INSERT INTO notes (title) VALUES ('quartz')").run();
	const after = compiledRead(db, TITLES).all();

	expect(before).toEqual([]);
	expect(after).toEqual([{ title: "quartz" }]);
	expect(prepare.mock.calls.filter(([sql]) => sql === TITLES)).toHaveLength(1);
});

it("keeps each connection's statements apart", () => {
	const [first, second] = [database(), database()];
	first.prepare("INSERT INTO notes (title) VALUES ('harbor')").run();

	expect(compiledRead(first, TITLES).all()).toEqual([{ title: "harbor" }]);
	expect(compiledRead(second, TITLES).all()).toEqual([]);
});

it("sees a schema change made after the query was compiled", () => {
	const db = database();
	const all = "SELECT * FROM notes";
	compiledRead(db, all).all();

	db.exec("ALTER TABLE notes ADD COLUMN body TEXT");
	db.prepare("INSERT INTO notes (title, body) VALUES ('ember', 'text')").run();

	expect(compiledRead(db, all).all()).toEqual([{ id: 1, title: "ember", body: "text" }]);
});

it("reports a table that was dropped after the query was compiled", () => {
	const db = database();
	compiledRead(db, TITLES).all();

	db.exec("DROP TABLE notes");

	expect(() => compiledRead(db, TITLES).all()).toThrow(/no such table: notes/u);
});

it("compiles again while an earlier read is still being iterated", () => {
	const db = database();
	db.prepare("INSERT INTO notes (title) VALUES ('willow'), ('quartz')").run();
	const rows = compiledRead(db, TITLES).iterate();
	rows.next();

	expect(compiledRead(db, TITLES).all()).toHaveLength(2);
	rows.return?.();
});
