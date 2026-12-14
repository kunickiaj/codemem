import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
	checkVetoConstraints,
	checkVetoPersistence,
	EMPTY_STORAGE_QUERIES,
	MANAGED_DEFINITIONS_SQL,
	PRIOR_ROWS_QUERIES,
	SEED_PRIOR_ROWS,
} from "../../core/src/coordinator-managed-scope-schema-test-harness.js";
import {
	MANAGED_SCOPE_MIGRATION_NAME,
	MANAGED_SCOPE_STORAGE_PRESENT_SQL,
} from "../../core/src/coordinator-managed-scope-schema.js";

async function batch(db: D1Database, statements: readonly string[]) {
	const results = await db.batch(statements.map((sql) => db.prepare(sql)));
	return results.map((result) => result.results);
}

it("adds empty storage to populated native D1 with the same definitions as a pristine database", async () => {
	const { MANAGED_SCOPE_UPGRADE_DB: db, MANAGED_SCOPE_FRESH_DB: fresh, TEST_MIGRATIONS } = env;
	await applyD1Migrations(db, TEST_MIGRATIONS.filter(({ name }) => name < MANAGED_SCOPE_MIGRATION_NAME));
	await batch(db, SEED_PRIOR_ROWS);
	const before = await batch(db, PRIOR_ROWS_QUERIES);
	expect(await batch(db, [MANAGED_SCOPE_STORAGE_PRESENT_SQL, MANAGED_DEFINITIONS_SQL])).toEqual([
		[{ present: 0 }],
		[],
	]);

	const migration = TEST_MIGRATIONS.filter(({ name }) => name === MANAGED_SCOPE_MIGRATION_NAME);
	expect(migration).toHaveLength(1);
	await applyD1Migrations(db, migration);
	await batch(fresh, env.TEST_FRESH_SCHEMA_QUERIES);

	const [presence, definitions] = await batch(db, [MANAGED_SCOPE_STORAGE_PRESENT_SQL, MANAGED_DEFINITIONS_SQL]);
	expect(presence).toEqual([{ present: 1 }]);
	expect(definitions).toHaveLength(3);
	expect([definitions]).toEqual(await batch(fresh, [MANAGED_DEFINITIONS_SQL]));
	expect(await batch(db, EMPTY_STORAGE_QUERIES)).toEqual([[], [], []]);
	expect(await batch(db, PRIOR_ROWS_QUERIES)).toEqual(before);
});

it("preserves the exact veto and its historical evidence across ordinary native D1 writes", async () => {
	const db = env.COORDINATOR_DB;
	await batch(db, SEED_PRIOR_ROWS);
	await checkVetoConstraints((statements) => batch(db, statements));
	await checkVetoPersistence((statements) => batch(db, statements));
});
