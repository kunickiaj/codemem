import { readdirSync, readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, worker), "utf8");

interface SchemaObject {
	type: string;
	name: string;
	sql: string | null;
}

/** A coordinator that applied every migration in order, one transaction per file. */
function migratedDatabase(): Database.Database {
	const db = new Database(":memory:");
	const names = readdirSync(new URL("migrations/", worker))
		.filter((name) => name.endsWith(".sql"))
		.sort();
	for (const name of names) db.transaction(() => db.exec(read(`migrations/${name}`)))();
	return db;
}

/** A coordinator created from schema.sql, as a new deployment is. */
function freshDatabase(): Database.Database {
	const db = new Database(":memory:");
	db.exec(read("schema.sql"));
	return db;
}

/** One definition without comments, quoting, spacing or IF NOT EXISTS, which SQLite stores as written. */
function normalized(sql: string | null): string {
	return (sql ?? "")
		.replace(/--[^\n]*/gu, "")
		.replace(/\s+/gu, " ")
		.replace(/IF NOT EXISTS /giu, "")
		.replace(/["`]/gu, "")
		.replace(/\( /gu, "(")
		.replace(/ \)/gu, ")")
		.replace(/ ,/gu, ",")
		.trim();
}

function definitions(db: Database.Database): Map<string, string> {
	const objects = db
		.prepare(
			`SELECT type, name, sql FROM sqlite_master
			 WHERE name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations' ORDER BY type, name`,
		)
		.all() as SchemaObject[];
	return new Map(
		objects.map((object) => [`${object.type} ${object.name}`, normalized(object.sql)]),
	);
}

/** The columns and constraints of a CREATE TABLE statement, in name order. */
function tableParts(sql: string): string[] {
	const body = sql.slice(sql.indexOf("(") + 1, sql.lastIndexOf(")"));
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let index = 0; index < body.length; index += 1) {
		const character = body[index];
		if (character === "(") depth += 1;
		if (character === ")") depth -= 1;
		if (character !== "," || depth > 0) continue;
		parts.push(body.slice(start, index).trim());
		start = index + 1;
	}
	return [...parts, body.slice(start).trim()].sort();
}

/**
 * Tables that a migration extended with ALTER TABLE ADD COLUMN. SQLite puts such a column
 * last, and schema.sql lists it where it reads best, so these tables hold the same
 * columns and constraints in a different order. Every other definition must match as
 * written. A table belongs here only for that reason.
 */
const COLUMNS_IN_ANOTHER_ORDER = [
	"table coordinator_invites",
	"table coordinator_reciprocal_approvals",
	"table coordinator_scope_membership_audit_log",
	"table enrolled_devices",
	"table groups",
];

describe("the D1 schema a new coordinator gets and the one an upgraded coordinator has", () => {
	const migrated = migratedDatabase();
	const fresh = freshDatabase();
	afterAll(() => {
		migrated.close();
		fresh.close();
	});
	const fromMigrations = definitions(migrated);
	const fromSchemaFile = definitions(fresh);
	const reordered = new Set(COLUMNS_IN_ANOTHER_ORDER);

	it("hold the same tables, indexes, triggers and views", () => {
		expect([...fromMigrations.keys()]).toEqual([...fromSchemaFile.keys()]);
	});

	it("define each of them the same way", () => {
		const differing = [...fromSchemaFile.keys()].filter(
			(key) => !reordered.has(key) && fromMigrations.get(key) !== fromSchemaFile.get(key),
		);

		expect(differing).toEqual([]);
	});

	it.each(COLUMNS_IN_ANOTHER_ORDER)("%s has the same columns and constraints in both", (key) => {
		const migratedSql = fromMigrations.get(key) ?? "";
		const freshSql = fromSchemaFile.get(key) ?? "";

		expect(tableParts(migratedSql)).toEqual(tableParts(freshSql));
		// The table stays on the list only while the order differs.
		expect(migratedSql).not.toBe(freshSql);
	});
});
