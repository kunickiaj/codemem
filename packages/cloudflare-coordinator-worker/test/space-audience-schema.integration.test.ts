import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { coordinatorAuthStageBaselineSql } from "../../core/src/coordinator-auth-schema-stage.js";
import {
	SPACE_AUDIENCE_MIGRATION,
	SPACE_AUDIENCE_OBJECTS,
	SPACE_AUDIENCE_PRESENT_SQL,
	SPACE_AUDIENCE_TABLES,
} from "../../core/src/coordinator-space-audience-schema.js";
import {
	checkSpaceAudienceRules,
	EXISTING_ROWS,
	SEED_SPACES,
} from "../../core/src/coordinator-space-audience-schema-test-harness.js";

const DEFINITIONS_SQL = `SELECT name, type, sql FROM sqlite_schema
 WHERE tbl_name IN (${SPACE_AUDIENCE_TABLES.map((table) => `'${table}'`).join(",")})
 AND sql IS NOT NULL ORDER BY name`;
const PRIOR_SQL = DEFINITIONS_SQL.replace(" IN (", " NOT IN ('d1_migrations', 'sqlite_sequence', ");
/** Wrangler's own ledger table, as `wrangler d1 migrations list` creates it. */
const LEDGER_TABLE_SQL = `CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,
 name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`;
const LEDGER_SQL = `SELECT name FROM d1_migrations WHERE name = '${SPACE_AUDIENCE_MIGRATION}'`;

async function batch(db: D1Database, statements: readonly string[]) {
	return (await db.batch(statements.map((sql) => db.prepare(sql)))).map((result) => result.results);
}

it("adds audience storage to native D1 without changing what was there", async () => {
	const { SPACE_AUDIENCE_UPGRADE_DB: db, SPACE_AUDIENCE_FRESH_DB: fresh, TEST_MIGRATIONS } = env;
	await applyD1Migrations(
		db,
		TEST_MIGRATIONS.filter(({ name }) => name < SPACE_AUDIENCE_MIGRATION),
	);
	await batch(db, SEED_SPACES);
	const before = await batch(db, [...EXISTING_ROWS, PRIOR_SQL]);
	expect(await batch(db, [SPACE_AUDIENCE_PRESENT_SQL])).toEqual([[{ present: 0 }]]);

	const migration = TEST_MIGRATIONS.filter(({ name }) => name === SPACE_AUDIENCE_MIGRATION);
	expect(migration).toHaveLength(1);
	// An object that takes a trigger's name would make IF NOT EXISTS skip that trigger.
	await batch(db, [
		"CREATE TRIGGER coordinator_group_access_only_adopts BEFORE UPDATE ON groups BEGIN SELECT 1; END",
	]);
	await expect(applyD1Migrations(db, migration)).rejects.toThrow(/malformed JSON/u);
	await batch(db, ["DROP TRIGGER coordinator_group_access_only_adopts"]);
	expect(await batch(db, [...EXISTING_ROWS, PRIOR_SQL, DEFINITIONS_SQL])).toEqual([...before, []]);
	expect(await batch(db, [LEDGER_SQL])).toEqual([[]]);

	// A database that already has some of the exact objects gets the rest.
	const [firstTable, firstTrigger] = migration[0]?.queries ?? [];
	await batch(db, [String(firstTable), String(firstTrigger)]);
	await applyD1Migrations(db, migration);
	expect(await batch(db, [LEDGER_SQL])).toEqual([[{ name: SPACE_AUDIENCE_MIGRATION }]]);
	// A database built from schema.sql gets there with the baseline and Wrangler's migrations.
	await batch(fresh, env.TEST_FRESH_SCHEMA_QUERIES);
	await batch(fresh, [LEDGER_TABLE_SQL, coordinatorAuthStageBaselineSql("current")]);
	expect(await batch(fresh, [LEDGER_SQL])).toEqual([[]]);
	await applyD1Migrations(
		fresh,
		TEST_MIGRATIONS.filter(({ name }) => name <= SPACE_AUDIENCE_MIGRATION),
	);
	expect(await batch(fresh, [LEDGER_SQL])).toEqual([[{ name: SPACE_AUDIENCE_MIGRATION }]]);

	const [ready, definitions] = await batch(db, [SPACE_AUDIENCE_PRESENT_SQL, DEFINITIONS_SQL]);
	expect(ready).toEqual([{ present: 1 }]);
	expect(definitions).toHaveLength(SPACE_AUDIENCE_OBJECTS.length);
	expect([definitions]).toEqual(await batch(fresh, [DEFINITIONS_SQL]));
	expect(await batch(db, [...EXISTING_ROWS, PRIOR_SQL])).toEqual(before);
	expect(
		await batch(
			db,
			SPACE_AUDIENCE_TABLES.map((table) => `SELECT * FROM ${table}`),
		),
	).toEqual(SPACE_AUDIENCE_TABLES.map(() => []));

	await checkSpaceAudienceRules(async (sql) => (await db.prepare(sql).all()).results);
});
