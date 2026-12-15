import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
	MANAGED_MEMBER_APPROVAL_MIGRATION,
	MANAGED_MEMBER_APPROVAL_PRESENT,
} from "../../core/src/coordinator-managed-member-approval-schema.js";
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
import {
	MANAGED_TRANSFER_WINDOW_MIGRATION,
	MANAGED_TRANSFER_WINDOW_PRESENT_SQL,
} from "../../core/src/coordinator-managed-transfer-window-schema.js";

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
	await checkWindowUpgrade(db, fresh);
	await checkApprovalUpgrade(db, fresh);
});

async function checkApprovalUpgrade(db: D1Database, fresh: D1Database) {
	const prior = [...PRIOR_ROWS_QUERIES, ...EMPTY_STORAGE_QUERIES, "SELECT * FROM coordinator_managed_transfer_windows"];
	const before = await batch(db, prior);
	const definition = "SELECT sql FROM main.sqlite_schema WHERE name='coordinator_managed_member_revocation_approvals'";
	expect(await batch(db, [MANAGED_MEMBER_APPROVAL_PRESENT, definition])).toEqual([[{ present: 0 }], []]);
	const migration = env.TEST_MIGRATIONS.filter(({ name }) => name === MANAGED_MEMBER_APPROVAL_MIGRATION);
	expect(migration).toHaveLength(1);
	await applyD1Migrations(db, migration);
	expect(await batch(db, [MANAGED_MEMBER_APPROVAL_PRESENT, definition])).toEqual(
		await batch(fresh, [MANAGED_MEMBER_APPROVAL_PRESENT, definition]),
	);
	expect(await batch(db, [MANAGED_MEMBER_APPROVAL_PRESENT, "SELECT * FROM coordinator_managed_member_revocation_approvals"]))
		.toEqual([[{ present: 1 }], []]);
	expect(await batch(db, prior)).toEqual(before);
	const insert = "INSERT INTO coordinator_managed_member_revocation_approvals VALUES ('review-a','space-a',?,'group-a',?,?)";
	await expect(db.prepare(insert).bind("other-coord", "{}", "pending").run()).rejects.toThrow(/FOREIGN KEY/u);
	await expect(db.prepare(insert).bind("coord-a", "{", "pending").run()).rejects.toThrow(/CHECK/u);
	await expect(db.prepare(insert).bind("coord-a", "{}", "unknown").run()).rejects.toThrow(/CHECK/u);
	expect((await db.prepare(insert).bind("coord-a", "{}", "pending").run()).meta.changes).toBe(1);
}

async function checkWindowUpgrade(db: D1Database, fresh: D1Database) {
	const definition = "SELECT sql FROM main.sqlite_schema WHERE name='coordinator_managed_transfer_windows'";
	await db.prepare("INSERT INTO coordinator_managed_scopes VALUES ('space-a','coord-a','group-a',1)").run();
	const preserved = [...PRIOR_ROWS_QUERIES, ...EMPTY_STORAGE_QUERIES];
	const before = await batch(db, preserved);
	const migration = env.TEST_MIGRATIONS.filter(({ name }) => name === MANAGED_TRANSFER_WINDOW_MIGRATION);
	expect(migration).toHaveLength(1);
	await applyD1Migrations(db, migration);
	expect(await batch(db, [MANAGED_TRANSFER_WINDOW_PRESENT_SQL, definition])).toEqual(
		await batch(fresh, [MANAGED_TRANSFER_WINDOW_PRESENT_SQL, definition]),
	);
	expect(await batch(db, [MANAGED_TRANSFER_WINDOW_PRESENT_SQL, "SELECT * FROM coordinator_managed_transfer_windows"]))
		.toEqual([[{ present: 1 }], []]);
	expect(await batch(db, preserved)).toEqual(before);
	const insert = "INSERT INTO coordinator_managed_transfer_windows VALUES ('space-a',?, 'group-a', ?, ?, ?)";
	const digest = "a".repeat(64);
	await expect(db.prepare(insert).bind("other-coord", digest, "{}", "allow").run()).rejects.toThrow(/FOREIGN KEY/u);
	await expect(db.prepare(insert).bind("coord-a", digest, "not-json", "allow").run()).rejects.toThrow(/CHECK/u);
	await expect(db.prepare(insert).bind("coord-a", "bad", "{}", "allow").run()).rejects.toThrow(/CHECK/u);
	await expect(db.prepare(insert).bind("coord-a", digest, "{}", "unknown").run()).rejects.toThrow(/CHECK/u);
	expect((await db.prepare(insert).bind("coord-a", digest, "{}", "allow").run()).meta.changes).toBe(1);
	await expect(db.prepare(insert).bind("coord-a", digest, "{}", "deny").run()).rejects.toThrow(/UNIQUE/u);
}

it("preserves the exact veto and its historical evidence across ordinary native D1 writes", async () => {
	const db = env.COORDINATOR_DB;
	await batch(db, SEED_PRIOR_ROWS);
	await checkVetoConstraints((statements) => batch(db, statements));
	await checkVetoPersistence((statements) => batch(db, statements));
});
