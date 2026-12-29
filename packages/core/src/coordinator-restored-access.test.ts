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
import { loseAudienceTables } from "./coordinator-space-audience-sqlite-test-fixture.js";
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
			rows: async (sql, ...values) => {
				const statement = db.prepare(sql);
				if (statement.reader) return statement.all(...values);
				statement.run(...values);
				return [];
			},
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

	it("with damaged access tables, doesn't turn a Space active, even without members", () =>
		withFixture(async (f) => {
			await f.store.createGroup("group");
			await f.store.createScope({ scopeId: "space", label: "Space", groupId: "group" });
			await f.store.updateScope({ scopeId: "space", status: "inactive" });
			await f.exec("DROP TRIGGER coordinator_group_access_only_adopts");

			await expect(
				f.store.updateScope({ scopeId: "space", status: "active" }),
			).rejects.toMatchObject({ code: "scope_membership_authority_unavailable" });
		}));

	it("works as before on a database from before the access tables", () =>
		withFixture(async (f) => {
			for (const table of SPACE_AUDIENCE_TABLES.toReversed()) await f.exec(`DROP TABLE ${table}`);
			await leftBehind(f);

			await f.store.enrollDevice("group", joining("left-behind"));
			for (const status of ["inactive", "active"])
				expect(await f.store.updateScope({ scopeId: "space", status })).toMatchObject({ status });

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

function racing(f: FenceFixture, beforeBatch: () => Promise<void>) {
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
}

describe("D1 changes that restore access", () => {
	registerRestoredAccessRaces(fixtureOn("D1"), racing, "restore");

	it("keeps a Space inactive when the tables are added and the group adopted right before", () =>
		fixtureOn("D1")(async (f) => {
			await f.store.createGroup("group");
			await f.store.createScope({ scopeId: "space", label: "Space", groupId: "group" });
			await f.store.updateScope({ scopeId: "space", status: "inactive" });
			const addTables = await loseAudienceTables({ query: f.rows });
			const store = racing(f, async () => {
				await addTables();
				await closeGroup(f.exec, "group", "adopted");
			});

			await expect(store.updateScope({ scopeId: "space", status: "active" })).rejects.toMatchObject(
				{ code: "scope_membership_managed" },
			);
			expect(await f.store.listScopes({ groupId: "group" })).toEqual([]);
		}));
});
