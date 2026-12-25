import Database from "better-sqlite3";
import { expect, it } from "vitest";

const long = (sql: string) => `${sql} /* ${"x".repeat(8_000)} */`;

it("sees rows and schema changes made after the statement was first compiled", () => {
	const db = new Database(":memory:");
	const sql = long("SELECT count(*) AS n FROM sqlite_master");
	const first = db.prepare(sql);
	expect(first.pluck().get()).toBe(0);

	db.exec("CREATE TABLE added (id INTEGER)");

	const again = db.prepare(sql);
	expect(again).toBe(first);
	expect(again.get()).toEqual({ n: 1 });
	db.close();
});

it("reports a dropped table and a closed database", () => {
	const db = new Database(":memory:");
	db.exec("CREATE TABLE gone (id INTEGER)");
	const sql = long("SELECT * FROM gone");
	db.prepare(sql).all();

	db.exec("DROP TABLE gone");

	expect(() => db.prepare(sql).all()).toThrow(/no such table/);
	db.close();
	expect(() => db.prepare(sql)).toThrow(/not open/);
});
