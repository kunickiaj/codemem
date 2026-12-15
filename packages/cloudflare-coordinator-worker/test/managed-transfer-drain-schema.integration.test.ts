import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { MANAGED_MEMBER_APPROVAL_MIGRATION } from "../../core/src/coordinator-managed-member-approval-schema.js";
import {
	MANAGED_TRANSFER_DRAIN_MIGRATION,
	MANAGED_TRANSFER_DRAIN_PRESENT_SQL,
} from "../../core/src/coordinator-managed-transfer-drain-schema.js";
import {
	DRAIN_DEFINITIONS_SQL,
	APPROVAL_ROWS,
	DRAIN_EMPTY_TABLE_QUERIES,
	DRAIN_PRIOR_SEED,
	DRAIN_PRIOR_SNAPSHOT,
	SEED_APPROVAL,
} from "../../core/src/coordinator-managed-transfer-drain-schema-test-harness.js";

async function batch(db: D1Database, statements: readonly string[]) {
	return (await db.batch(statements.map((sql) => db.prepare(sql)))).map((result) => result.results);
}

it("installs approval then drain storage in native D1 without changing prior rows", async () => {
	const { MANAGED_DRAIN_UPGRADE_DB: db, MANAGED_DRAIN_FRESH_DB: fresh, TEST_MIGRATIONS } = env;
	await applyD1Migrations(db, TEST_MIGRATIONS.filter(({ name }) => name < MANAGED_MEMBER_APPROVAL_MIGRATION));
	await batch(db, DRAIN_PRIOR_SEED);
	const before = await batch(db, DRAIN_PRIOR_SNAPSHOT);
	const approvalMigration = TEST_MIGRATIONS.filter(({ name }) => name === MANAGED_MEMBER_APPROVAL_MIGRATION);
	expect(approvalMigration).toHaveLength(1);
	await applyD1Migrations(db, approvalMigration);
	expect(await batch(db, [APPROVAL_ROWS, ...DRAIN_PRIOR_SNAPSHOT])).toEqual([[], ...before]);
	await batch(db, [SEED_APPROVAL]);
	const approvals = await batch(db, [APPROVAL_ROWS]);
	expect(await batch(db, [MANAGED_TRANSFER_DRAIN_PRESENT_SQL])).toEqual([[{ present: 0 }]]);

	const migration = TEST_MIGRATIONS.filter(({ name }) => name === MANAGED_TRANSFER_DRAIN_MIGRATION);
	expect(migration).toHaveLength(1);
	await applyD1Migrations(db, migration);
	await batch(fresh, env.TEST_FRESH_SCHEMA_QUERIES);

	const [ready, definitions] = await batch(db, [MANAGED_TRANSFER_DRAIN_PRESENT_SQL, DRAIN_DEFINITIONS_SQL]);
	expect(ready).toEqual([{ present: 1 }]);
	expect(definitions).toHaveLength(4);
	expect([definitions]).toEqual(await batch(fresh, [DRAIN_DEFINITIONS_SQL]));
	expect(await batch(fresh, [APPROVAL_ROWS])).toEqual([[]]);
	expect(await batch(fresh, DRAIN_EMPTY_TABLE_QUERIES)).toEqual([[], []]);
	expect(await batch(db, DRAIN_EMPTY_TABLE_QUERIES)).toEqual([[], []]);
	expect(await batch(db, DRAIN_PRIOR_SNAPSHOT)).toEqual(before);
	expect(await batch(db, [APPROVAL_ROWS])).toEqual(approvals);
});
