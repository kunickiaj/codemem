import { env } from "cloudflare:workers";
import { describe } from "vitest";
import {
	registerEnableEpochContract,
	registerEnableEpochRace,
} from "../../core/src/coordinator-enable-epoch-test-harness.js";
import type { FenceFixture } from "../../core/src/coordinator-legacy-membership-fence-test-harness.js";
import { registerLowerEpochGrantContract } from "../../core/src/coordinator-lower-epoch-grant-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

const { COORDINATOR_DB: db } = env;
const statement = (sql: string, values: unknown[]) => db.prepare(sql).bind(...values);

const withFixture = (use: (f: FenceFixture) => Promise<void>) =>
	use({
		store: new D1CoordinatorStore(db),
		exec: async (sql, ...values) => {
			await statement(sql, values).run();
		},
		rows: async (sql, ...values) => (await statement(sql, values).all()).results,
	});

describe("native D1 membership epochs of a device turned on", () => {
	registerEnableEpochContract(withFixture, "native-enable");
	registerEnableEpochRace(
		withFixture,
		(_f, beforeBatch) =>
			new D1CoordinatorStore({
				prepare: db.prepare.bind(db),
				batch: async (statements) => {
					await beforeBatch();
					return db.batch(statements as D1PreparedStatement[]);
				},
			}),
		"native-enable",
	);
});

describe("native D1 grants below a member's epoch", () => {
	registerLowerEpochGrantContract(withFixture, "native-lower");
});
