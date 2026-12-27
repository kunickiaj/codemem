import { describe } from "vitest";
import { setupStore, sqliteD1 } from "./coordinator-auth-store-test-fixtures.js";
import {
	registerEnableEpochContract,
	registerEnableEpochRace,
} from "./coordinator-enable-epoch-test-harness.js";
import type { FenceFixture } from "./coordinator-legacy-membership-fence-test-harness.js";
import { registerLowerEpochGrantContract } from "./coordinator-lower-epoch-grant-test-harness.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";

type LocalFixture = FenceFixture & { db: ReturnType<typeof setupStore>["db"] };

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

describe.each(["SQLite", "D1"] as const)(
	"%s membership epochs of a device turned on",
	(backend) => {
		registerEnableEpochContract(fixtureOn(backend), "enable");
	},
);

describe("D1 membership epochs of a device turned on", () => {
	registerEnableEpochRace(
		fixtureOn("D1"),
		(f, beforeBatch) => {
			const d1 = sqliteD1((f as LocalFixture).db);
			return new D1CoordinatorStore({
				prepare: d1.prepare,
				batch: async (statements) => {
					await beforeBatch();
					return (await d1.batch?.(statements)) ?? [];
				},
			});
		},
		"enable",
	);
});

describe.each(["SQLite", "D1"] as const)("%s grants below a member's epoch", (backend) => {
	registerLowerEpochGrantContract(fixtureOn(backend), "lower");
});
