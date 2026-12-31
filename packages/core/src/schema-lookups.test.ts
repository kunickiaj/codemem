import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { columnExists, rememberingSchemaLookups, tableExists } from "./schema-lookups.js";

type Db = InstanceType<typeof Database>;

let db: Db;

/** How many lookup statements the connection compiles while `work` runs. */
function lookupsCompiled(target: Db, work: () => void): number {
	const prepare = vi.spyOn(target, "prepare");
	work();
	const compiled = prepare.mock.calls.filter(([sql]) =>
		/sqlite_master|pragma_table_info/u.test(String(sql)),
	).length;
	prepare.mockRestore();
	return compiled;
}

beforeEach(() => {
	db = new Database(":memory:");
	db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY, title TEXT)");
});

afterEach(() => {
	db.close();
});

describe("tableExists and columnExists", () => {
	it("reuse two statements but read the current schema across nested rollbacks", () => {
		const compiled = lookupsCompiled(db, () => {
			db.transaction(() => {
				expect(columnExists(db, "notes", "body")).toBe(false);
				db.exec("SAVEPOINT edit");
				db.exec("ALTER TABLE notes ADD COLUMN body TEXT");
				db.exec("CREATE TABLE draft(id INTEGER PRIMARY KEY)");
				expect(columnExists(db, "notes", "body")).toBe(true);
				expect(tableExists(db, "draft")).toBe(true);
				db.exec("ROLLBACK TO edit; RELEASE edit");
				expect(columnExists(db, "notes", "body")).toBe(false);
				expect(tableExists(db, "draft")).toBe(false);
			})();
		});
		expect(compiled).toBe(2);
	});

	it("answer for tables and columns that exist and that do not", () => {
		expect(tableExists(db, "notes")).toBe(true);
		expect(tableExists(db, "missing")).toBe(false);
		expect(columnExists(db, "notes", "title")).toBe(true);
		expect(columnExists(db, "notes", "missing")).toBe(false);
		expect(columnExists(db, "missing", "title")).toBe(false);
	});

	it("ask the database once while the schema stays the same", () => {
		const first = lookupsCompiled(db, () => {
			tableExists(db, "notes");
			tableExists(db, "missing");
			columnExists(db, "notes", "title");
		});
		const repeated = lookupsCompiled(db, () => {
			for (let index = 0; index < 100; index++) {
				tableExists(db, "notes");
				tableExists(db, "missing");
				columnExists(db, "notes", "title");
			}
		});

		expect(first).toBe(3);
		expect(repeated).toBe(0);
	});

	it("see a table created after it was found missing", () => {
		expect(tableExists(db, "later")).toBe(false);

		db.exec("CREATE TABLE later(id INTEGER PRIMARY KEY)");

		expect(tableExists(db, "later")).toBe(true);
	});

	it("see a dropped table and an added column", () => {
		expect(tableExists(db, "notes")).toBe(true);
		expect(columnExists(db, "notes", "body")).toBe(false);

		db.exec("ALTER TABLE notes ADD COLUMN body TEXT");
		const added = columnExists(db, "notes", "body");
		db.exec("DROP TABLE notes");

		expect(added).toBe(true);
		expect(tableExists(db, "notes")).toBe(false);
		expect(columnExists(db, "notes", "body")).toBe(false);
	});

	it("keep the answers of two connections apart", () => {
		const other = new Database(":memory:");
		expect(tableExists(db, "notes")).toBe(true);

		expect(tableExists(other, "notes")).toBe(false);
		other.close();
	});
});

describe("schema changes from another connection", () => {
	let dir: string;
	let viewer: Db;
	let worker: Db;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "codemem-schema-lookups-"));
		const path = join(dir, "mem.sqlite");
		viewer = new Database(path);
		viewer.pragma("journal_mode = WAL");
		viewer.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY)");
		worker = new Database(path);
	});

	afterEach(() => {
		worker.close();
		viewer.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("are seen on the next lookup", () => {
		expect(tableExists(viewer, "later")).toBe(false);
		expect(columnExists(viewer, "notes", "title")).toBe(false);

		worker.exec("CREATE TABLE later(id INTEGER PRIMARY KEY)");
		worker.exec("ALTER TABLE notes ADD COLUMN title TEXT");

		expect(tableExists(viewer, "later")).toBe(true);
		expect(columnExists(viewer, "notes", "title")).toBe(true);
	});

	it("reuse statements across snapshots without retaining the previous answers", () => {
		const compiled = lookupsCompiled(viewer, () => {
			viewer.transaction(() => {
				expect(columnExists(viewer, "notes", "title")).toBe(false);
				worker.exec("ALTER TABLE notes ADD COLUMN title TEXT");
				expect(columnExists(viewer, "notes", "title")).toBe(false);
			})();
			viewer.transaction(() => {
				expect(columnExists(viewer, "notes", "title")).toBe(true);
			})();
		});
		expect(compiled).toBe(2);
	});

	it("do not bring back an answer from a rolled-back transaction", () => {
		tableExists(viewer, "notes");
		viewer.exec("BEGIN");
		viewer.exec("CREATE TABLE rolled_back(id INTEGER PRIMARY KEY)");
		const insideTransaction = tableExists(viewer, "rolled_back");
		viewer.exec("ROLLBACK");
		// The schema counter reaches the value the rolled-back transaction had given it.
		worker.exec("CREATE TABLE committed(id INTEGER PRIMARY KEY)");

		expect(insideTransaction).toBe(true);
		expect(tableExists(viewer, "rolled_back")).toBe(false);
		expect(tableExists(viewer, "committed")).toBe(true);
	});
});

/** How often the connection runs the table lookup while `work` runs. */
function tableQueries(target: Db, work: () => void): number {
	let runs = 0;
	const prepare = target.prepare.bind(target);
	const spy = vi.spyOn(target, "prepare").mockImplementation((sql: string) => {
		const statement = prepare(sql);
		if (sql.includes("sqlite_master")) {
			const get = statement.get.bind(statement);
			statement.get = (...args: unknown[]) => {
				runs++;
				return get(...args);
			};
		}
		return statement;
	});
	work();
	spy.mockRestore();
	return runs;
}

describe("rememberingSchemaLookups", () => {
	const askTwice = () =>
		db.transaction(() => {
			tableExists(db, "notes");
			tableExists(db, "notes");
		})();

	it("asks once inside a transaction, and again in the next call", () => {
		const runs = tableQueries(db, () => {
			rememberingSchemaLookups(db, askTwice);
			rememberingSchemaLookups(db, askTwice);
			askTwice();
		});

		expect(runs).toBe(4);
	});

	it("sees a schema change and its rollback inside one call", () => {
		rememberingSchemaLookups(db, () =>
			db.transaction(() => {
				expect(tableExists(db, "draft")).toBe(false);
				db.exec("SAVEPOINT edit");
				db.exec("CREATE TABLE draft(id INTEGER PRIMARY KEY)");
				expect(tableExists(db, "draft")).toBe(true);
				db.exec("ROLLBACK TO edit");
				expect(tableExists(db, "draft")).toBe(false);
			})(),
		);
	});

	it("forgets a rolled-back table when the next change reuses the counter", () => {
		rememberingSchemaLookups(db, () =>
			db.transaction(() => {
				db.exec("SAVEPOINT edit");
				db.exec("CREATE TABLE draft(id INTEGER PRIMARY KEY)");
				expect(tableExists(db, "draft")).toBe(true);
				db.exec("ROLLBACK TO edit");
				// Another change before the next question brings the counter back to the same value.
				db.exec("CREATE TABLE other(id INTEGER PRIMARY KEY)");
				expect(tableExists(db, "draft")).toBe(false);
			})(),
		);
	});

	it("sees a schema change made between two calls", () => {
		const ask = () => db.transaction(() => columnExists(db, "notes", "body"))();

		expect(rememberingSchemaLookups(db, ask)).toBe(false);
		db.exec("ALTER TABLE notes ADD COLUMN body TEXT");

		expect(rememberingSchemaLookups(db, ask)).toBe(true);
	});
});
