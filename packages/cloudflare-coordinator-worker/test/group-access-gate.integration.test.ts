import { env } from "cloudflare:workers";
import { describe } from "vitest";
import {
	registerGroupAccessGateContract,
	registerGroupAccessRaces,
} from "../../core/src/coordinator-group-access-gate-test-harness.js";
import type { FenceFixture } from "../../core/src/coordinator-legacy-membership-fence-test-harness.js";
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

describe("native D1 group access", () => {
	registerGroupAccessGateContract(withFixture, "native");
	registerGroupAccessRaces(
		withFixture,
		(_f, beforeBatch) => {
			let called = false;
			return new D1CoordinatorStore({
				prepare: db.prepare.bind(db),
				batch: async (statements) => {
					if (!called) {
						called = true;
						await beforeBatch();
					}
					return db.batch(statements as D1PreparedStatement[]);
				},
			});
		},
		"native",
	);
});
