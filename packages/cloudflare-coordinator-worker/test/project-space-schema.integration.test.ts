import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
	PROJECT_SPACE_MIGRATION,
	PROJECT_SPACE_PRESENT_SQL,
	PROJECT_SPACE_TABLES,
} from "../../core/src/coordinator-project-space-schema.js";

const DEFINITIONS_SQL = `SELECT name,type,sql FROM sqlite_schema
 WHERE tbl_name IN (${PROJECT_SPACE_TABLES.map((table) => `'${table}'`).join(",")})
 AND sql IS NOT NULL ORDER BY name`;
const SCOPES = "SELECT * FROM coordinator_scopes ORDER BY scope_id";
const SEED_SCOPE = `INSERT INTO coordinator_scopes (scope_id, label, group_id, created_at, updated_at)
 VALUES ('space-a', 'Space A', 'group-a', '2026-12-19T00:00:00Z', '2026-12-19T00:00:00Z')`;

async function batch(db: D1Database, statements: readonly string[]) {
	return (await db.batch(statements.map((sql) => db.prepare(sql)))).map((result) => result.results);
}

it("installs Project-to-Space storage in native D1 without changing existing Spaces", async () => {
	const { PROJECT_SPACE_UPGRADE_DB: db, PROJECT_SPACE_FRESH_DB: fresh, TEST_MIGRATIONS } = env;
	await applyD1Migrations(
		db,
		TEST_MIGRATIONS.filter(({ name }) => name < PROJECT_SPACE_MIGRATION),
	);
	await batch(db, [SEED_SCOPE]);
	const before = await batch(db, [SCOPES]);
	expect(await batch(db, [PROJECT_SPACE_PRESENT_SQL])).toEqual([[{ present: 0 }]]);

	const migration = TEST_MIGRATIONS.filter(({ name }) => name === PROJECT_SPACE_MIGRATION);
	expect(migration).toHaveLength(1);
	await applyD1Migrations(db, migration);
	await batch(fresh, env.TEST_FRESH_SCHEMA_QUERIES);

	const [ready, definitions] = await batch(db, [PROJECT_SPACE_PRESENT_SQL, DEFINITIONS_SQL]);
	expect(ready).toEqual([{ present: 1 }]);
	expect(definitions).toHaveLength(5);
	expect([definitions]).toEqual(await batch(fresh, [DEFINITIONS_SQL]));
	expect(await batch(db, [SCOPES])).toEqual(before);
	expect(
		await batch(
			db,
			PROJECT_SPACE_TABLES.map((table) => `SELECT * FROM ${table}`),
		),
	).toEqual([[], []]);
});
