import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
	checkLegacyMembershipReplay,
	checkMembershipFenceDenial,
	type FenceFixture,
	membershipFenceSnapshot,
} from "../../core/src/coordinator-legacy-membership-fence-test-harness.js";
import { MANAGED_SCOPE_MIGRATION_NAME } from "../../core/src/coordinator-managed-scope-schema.js";
import { MANAGED_TABLES } from "../../core/src/coordinator-managed-scope-schema-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

function fixture(db: D1Database): FenceFixture {
	const statement = (sql: string, values: unknown[]) => db.prepare(sql).bind(...values);
	return {
		store: new D1CoordinatorStore(db),
		exec: async (sql, ...values) => {
			await statement(sql, values).run();
		},
		rows: async (sql, ...values) => (await statement(sql, values).all()).results,
	};
}

function interleaveMembershipBatch(db: D1Database, beforeBatch: () => Promise<void>) {
	let called = false;
	return new D1CoordinatorStore({
		prepare: db.prepare.bind(db),
		batch: async (statements) => {
			if (!called) {
				called = true;
				await beforeBatch();
			}
			// prepare above returns the real D1 statement, including for each guard.
			return db.batch(statements as D1PreparedStatement[]);
		},
	});
}

it("honors legacy effects before 0062 and refuses a stale grant if the migration and marker win the race", async () => {
	const { MANAGED_SCOPE_UPGRADE_DB: db, TEST_MIGRATIONS } = env;
	await applyD1Migrations(
		db,
		TEST_MIGRATIONS.filter(({ name }) => name < MANAGED_SCOPE_MIGRATION_NAME),
	);
	const f = fixture(db);
	const scopeId = "fence-migration-race";
	const req = await checkLegacyMembershipReplay(f, scopeId);
	const before = await membershipFenceSnapshot(f, scopeId);
	const racingStore = interleaveMembershipBatch(db, async () => {
		await applyD1Migrations(
			db,
			TEST_MIGRATIONS.filter(({ name }) => name === MANAGED_SCOPE_MIGRATION_NAME),
		);
		await req.mark();
	});
	await expect(racingStore.grantScopeMembership(req.newGrant)).rejects.toMatchObject({
		code: "scope_membership_managed",
	});
	expect(await membershipFenceSnapshot(f, scopeId)).toEqual(before);
	await checkMembershipFenceDenial(f, req, "scope_membership_managed");

	// Missing post-migration storage cannot be confused with the original legacy layout.
	for (const table of MANAGED_TABLES.toReversed()) await f.exec(`DROP TABLE ${table}`);
	await checkMembershipFenceDenial(f, req, "scope_membership_authority_unavailable");
});

it("refuses stale ordinary revokes after another transaction commits a marker", async () => {
	const { COORDINATOR_DB: db } = env;
	const f = fixture(db);
	for (const revoke of ["newRevoke", "newNoop"] as const) {
		const scopeId = `fence-race-${revoke}`;
		const req = await checkLegacyMembershipReplay(f, scopeId);
		const before = await membershipFenceSnapshot(f, scopeId);
		const racingStore = interleaveMembershipBatch(db, () => req.mark());
		await expect(racingStore.revokeScopeMembership(req[revoke])).rejects.toMatchObject({
			code: "scope_membership_managed",
		});
		expect(await membershipFenceSnapshot(f, scopeId)).toEqual(before);
	}
});

it("refuses receipt replay and writes for a conflicting marker while other scopes stay legacy", async () => {
	const f = fixture(env.COORDINATOR_DB);
	const req = await checkLegacyMembershipReplay(f, "fence-conflicting");
	await req.mark("other-coordinator");
	await checkMembershipFenceDenial(f, req, "scope_membership_authority_unavailable");
	await checkLegacyMembershipReplay(f, "fence-other-legacy");
});
