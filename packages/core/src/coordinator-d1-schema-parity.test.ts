import { readdirSync, readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import {
	COORDINATOR_D1_BASELINE_LAST_MIGRATION,
	coordinatorAuthStageBaselineSql,
} from "./coordinator-auth-schema-stage.js";

const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, worker), "utf8");

interface SchemaObject {
	type: string;
	name: string;
	sql: string | null;
}

const migrations = readdirSync(new URL("migrations/", worker))
	.filter((name) => name.endsWith(".sql"))
	.sort();

function apply(db: Database.Database, names: readonly string[]) {
	for (const name of names) db.transaction(() => db.exec(read(`migrations/${name}`)))();
}

/** A coordinator that applied every migration through `last`, one transaction per file. */
function migratedDatabase(last: string | undefined): Database.Database {
	const db = new Database(":memory:");
	apply(
		db,
		migrations.filter((name) => name <= String(last)),
	);
	return db;
}

/** A database created from schema.sql, before its baseline. */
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

describe("schema.sql and a database that stopped at the last migration it contains", () => {
	const migrated = migratedDatabase(COORDINATOR_D1_BASELINE_LAST_MIGRATION);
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

// Changing this would leave databases built from an earlier schema.sql without a safe upgrade.
it("keeps the baseline and schema.sql frozen at 0066", () => {
	const statement = coordinatorAuthStageBaselineSql("current");
	const named = [...statement.matchAll(/'(\d{4}_\w+\.sql)'/gu)].map(([, name = ""]) => name);

	expect(named.toSorted().at(-1)).toBe("0066_add_project_space_records.sql");
	expect(COORDINATOR_D1_BASELINE_LAST_MIGRATION).toBe("0066_add_project_space_records.sql");
});

it("upgrades a database built from schema.sql to the same schema as the whole chain", () => {
	const db = freshDatabase();
	const complete = migratedDatabase(migrations.at(-1));
	try {
		db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)");
		db.exec(coordinatorAuthStageBaselineSql("current"));
		const recorded = db.prepare<[], string>("SELECT name FROM d1_migrations").pluck().all();
		const remaining = migrations.filter((name) => !recorded.includes(name));
		apply(db, remaining);

		expect(remaining).toEqual([
			"0053_add_team_group_bindings.sql",
			...migrations.filter((name) => name > COORDINATOR_D1_BASELINE_LAST_MIGRATION),
		]);
		const [built, chain] = [definitions(db), definitions(complete)];
		expect([...built.keys()]).toEqual([...chain.keys()]);
		// The tests above compare the tables whose columns are in another order.
		for (const key of COLUMNS_IN_ANOTHER_ORDER) for (const map of [built, chain]) map.delete(key);
		expect(Object.fromEntries(built)).toEqual(Object.fromEntries(chain));
	} finally {
		db.close();
		complete.close();
	}
});
