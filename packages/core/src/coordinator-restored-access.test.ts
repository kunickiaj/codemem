import type { Database } from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { setupStore, sqliteD1 } from "./coordinator-auth-store-test-fixtures.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import type { FenceFixture } from "./coordinator-legacy-membership-fence-test-harness.js";
import {
	registerRestoredAccessContract,
	registerRestoredAccessRaces,
} from "./coordinator-restored-access-test-harness.js";
import { SPACE_AUDIENCE_TABLES } from "./coordinator-space-audience-schema.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";

type LocalFixture = FenceFixture & { db: Database };

const fixtureOn = (backend: "SQLite" | "D1") => async (use: (f: LocalFixture) => Promise<void>) => {
	const { store, db } = setupStore(backend);
	try {
		await use({
			store,
			db,
			exec: async (sql, ...values) => {
				db.prepare(sql).run(...values);
			},
			rows: async (sql, ...values) => db.prepare(sql).all(...values),
		});
	} finally {
		await store.close();
		if (db.open) db.close();
	}
};

const joining = (deviceId: string) => ({
	deviceId,
	fingerprint: `${deviceId}-fingerprint`,
	publicKey: `${deviceId}-key`,
});

/** A group whose Space has a membership for `left-behind`, which isn't enrolled. */
async function leftBehind(f: LocalFixture) {
	await f.store.createGroup("group");
	await f.store.createScope({ scopeId: "space", label: "Space", groupId: "group" });
	await f.exec(
		`INSERT INTO coordinator_scope_memberships(scope_id, device_id, updated_at)
		VALUES ('space', 'left-behind', 'then')`,
	);
}

describe.each(["SQLite", "D1"] as const)("%s changes that restore access", (backend) => {
	const withFixture = fixtureOn(backend);
	registerRestoredAccessContract(withFixture, "restore");

	it("with damaged access tables, refuses only a device whose access would return", () =>
		withFixture(async (f) => {
			await leftBehind(f);
			await f.exec("DROP TRIGGER coordinator_group_access_only_adopts");

			await expect(f.store.enrollDevice("group", joining("left-behind"))).rejects.toMatchObject({
				code: "scope_membership_authority_unavailable",
			});
			await f.store.enrollDevice("group", joining("newcomer"));

			expect(await f.store.listEnrolledDevices("group", true)).toMatchObject([
				{ device_id: "newcomer" },
			]);
		}));

	it("works as before on a database from before the access tables", () =>
		withFixture(async (f) => {
			for (const table of SPACE_AUDIENCE_TABLES.toReversed()) await f.exec(`DROP TABLE ${table}`);
			await leftBehind(f);

			await f.store.enrollDevice("group", joining("left-behind"));

			expect(await f.store.getEnrollment("group", "left-behind")).toMatchObject({ enabled: 1 });
		}));
});

it("SQLite isn't misled by a temporary table that hides the group's state", () =>
	fixtureOn("SQLite")(async (f) => {
		await leftBehind(f);
		await closeGroup(f.exec, "group", "frozen");
		f.db.exec("CREATE TEMP TABLE coordinator_group_access (group_id TEXT, state TEXT)");

		await expect(f.store.enrollDevice("group", joining("left-behind"))).rejects.toMatchObject({
			code: "scope_membership_authority_unavailable",
		});
	}));

describe("D1 changes that restore access", () => {
	registerRestoredAccessRaces(
		fixtureOn("D1"),
		(f, beforeBatch) => {
			const d1 = sqliteD1((f as LocalFixture).db);
			let called = false;
			return new D1CoordinatorStore({
				prepare: (sql) => d1.prepare(sql),
				batch: async (statements) => {
					if (!called) {
						called = true;
						await beforeBatch();
					}
					if (!d1.batch) throw new Error("Fixture batch unavailable");
					return d1.batch(statements);
				},
			});
		},
		"restore",
	);
});
