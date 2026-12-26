import { afterEach, beforeEach, expect, it } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import {
	checkGrantsRefusedAndRevokesWork,
	checkLegacyMembershipReplay,
	type FenceFixture,
	membershipFenceSnapshot,
} from "./coordinator-legacy-membership-fence-test-harness.js";
import { MANAGED_TABLES } from "./coordinator-managed-scope-schema-test-harness.js";

let store: BetterSqliteCoordinatorStore;
let f: FenceFixture;
beforeEach(() => {
	store = new BetterSqliteCoordinatorStore(":memory:");
	f = {
		store,
		exec: async (sql, ...values) => {
			store.db.prepare(sql).run(...values);
		},
		rows: async (sql, ...values) => store.db.prepare(sql).all(...values),
	};
});
afterEach(async () => store.close());

it("allows legacy writes and receipt replay when migration 0062 is genuinely absent", async () => {
	for (const table of MANAGED_TABLES.toReversed()) await f.exec(`DROP TABLE ${table}`);
	await checkLegacyMembershipReplay(f, "prior");
});

it("refuses grants and old grant receipts after a verified marker appears, and still revokes", async () => {
	const req = await checkLegacyMembershipReplay(f, "switched");
	await req.mark();
	await checkGrantsRefusedAndRevokesWork(f, req, "scope_membership_managed");
	await checkLegacyMembershipReplay(f, "still-legacy");
});

it("treats a marker with conflicting authority as unavailable", async () => {
	const req = await checkLegacyMembershipReplay(f, "conflict");
	await req.mark("other-coordinator");
	await checkGrantsRefusedAndRevokesWork(f, req, "scope_membership_authority_unavailable");
});

it("treats a marker with a corrupt revision as unavailable", async () => {
	const req = await checkLegacyMembershipReplay(f, "corrupt-revision");
	await req.mark();
	store.db.pragma("ignore_check_constraints = ON");
	await f.exec("UPDATE coordinator_managed_scopes SET revision = 0");
	store.db.pragma("ignore_check_constraints = OFF");
	await checkGrantsRefusedAndRevokesWork(f, req, "scope_membership_authority_unavailable");
});

it("treats partial storage with no marker table as unavailable", async () => {
	const req = await checkLegacyMembershipReplay(f, "partial");
	await f.exec("DROP TABLE coordinator_preserved_scope_vetoes");
	await f.exec("DROP TABLE coordinator_managed_scopes");
	await checkGrantsRefusedAndRevokesWork(f, req, "scope_membership_authority_unavailable");
});

it("does not let a temporary table hide the main marker", async () => {
	const req = await checkLegacyMembershipReplay(f, "shadowed");
	await req.mark();
	await f.exec("CREATE TEMP TABLE coordinator_managed_scopes (scope_id TEXT)");
	await checkGrantsRefusedAndRevokesWork(f, req, "scope_membership_authority_unavailable");
});

it("rolls back the membership, audit and receipt if a write trigger installs a marker", async () => {
	const req = await checkLegacyMembershipReplay(f, "during-write");
	await f.exec(`CREATE TRIGGER synthetic_switch BEFORE INSERT ON coordinator_scope_memberships
	 BEGIN INSERT INTO coordinator_managed_scopes VALUES ('during-write', 'coordinator',
	  'during-write-group', 1); END`);
	const before = await membershipFenceSnapshot(f, "during-write");
	await expect(f.store.grantScopeMembership(req.newGrant)).rejects.toMatchObject({
		code: "scope_membership_managed",
	});
	expect(await membershipFenceSnapshot(f, "during-write")).toEqual(before);
	expect(await f.rows("SELECT * FROM coordinator_managed_scopes")).toEqual([]);
});
