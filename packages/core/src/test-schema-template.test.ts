import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as mocked from "./schema-bootstrap.js";
import { SCHEMA_MIGRATIONS, type SchemaMigration } from "./schema-migrations.js";
import { readStoreCopy, writeStoreCopy } from "./test-schema-template.js";

const real = await vi.importActual<typeof import("./schema-bootstrap.js")>("./schema-bootstrap.js");
const open: Database.Database[] = [];

function build(bootstrap: (db: Database.Database) => void): Database.Database {
	const db = new Database(":memory:");
	open.push(db);
	bootstrap(db);
	return db;
}

function contents(db: Database.Database) {
	const objects = db
		.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
		.all() as { type: string; name: string; sql: string | null }[];
	const rows = objects
		.filter(({ type }) => type === "table")
		.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()] as const);
	return { objects, rows: Object.fromEntries(rows), version: db.pragma("user_version") };
}

/** Masks the values each real build makes afresh. Anything else must match exactly. */
function masked(db: Database.Database) {
	const all = contents(db);
	const mask = (table: string, columns: string[]) => {
		for (const row of all.rows[table] as Record<string, unknown>[])
			for (const column of columns) row[column] = typeof row[column];
	};
	mask("store_identity", ["store_id", "created_at"]);
	mask("schema_migrations", ["applied_at"]);
	return all;
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const db of open.splice(0)) db.close();
});

describe("schema template", () => {
	it("preserves the next generated ID when the last allocated row is gone", () => {
		const source = build((db) =>
			db.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT);
				INSERT INTO items VALUES (1), (2);
				DELETE FROM items WHERE id = 2;`),
		);
		const copy = build((db) => writeStoreCopy(db, readStoreCopy(source), () => {}));

		expect(copy.prepare("INSERT INTO items DEFAULT VALUES").run().lastInsertRowid).toBe(3);
	});

	it.each([
		["with", "0"],
		["without", "1"],
	])("replays a store equal to a built one %s the vector table", (_name, disabled) => {
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", disabled);
		build(mocked.bootstrapSchema);

		const replayed = build(mocked.bootstrapSchema);

		const built = build(real.bootstrapSchema);
		expect(masked(replayed)).toEqual(masked(built));
		expect(replayed.pragma("foreign_key_check")).toEqual([]);
		expect(replayed.pragma("integrity_check", { simple: true })).toBe("ok");
	});

	it("gives each store its own identity", () => {
		const ids = [1, 2, 3].map(() =>
			build(mocked.ensureSchemaBootstrapped)
				.prepare("SELECT store_id FROM store_identity")
				.pluck()
				.get(),
		);

		expect(new Set(ids).size).toBe(3);
	});

	it("builds a store again when the migration steps have changed", () => {
		build(mocked.bootstrapSchema);
		const last = SCHEMA_MIGRATIONS.at(-1) as SchemaMigration;
		const steps = SCHEMA_MIGRATIONS as SchemaMigration[];
		const up = vi.fn();
		steps.push({ id: last.id + 1, name: "added_by_test", up });
		try {
			build(mocked.bootstrapSchema);
		} finally {
			steps.pop();
		}

		expect(up).toHaveBeenCalledOnce();
	});

	it("doesn't keep a store that the current steps didn't build", () => {
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		const steps = SCHEMA_MIGRATIONS as SchemaMigration[];
		const later = steps.splice(1);
		try {
			build(mocked.bootstrapSchema);
		} finally {
			steps.push(...later);
		}

		const next = build(mocked.bootstrapSchema);

		expect(masked(next)).toEqual(masked(build(real.bootstrapSchema)));
	});

	it("leaves a store that already has a table alone", () => {
		build(mocked.bootstrapSchema);
		const db = build((empty) => empty.exec("CREATE TABLE mine (id INTEGER)"));

		mocked.ensureSchemaBootstrapped(db);

		expect(contents(db).objects.map(({ name }) => name)).toEqual(["mine"]);
	});
});
