import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { registerBlockAccessTests } from "../../core/src/coordinator-device-block-access-test-harness.js";

let sequence = 0;

describe("native local D1 access that a block ends", () => {
	registerBlockAccessTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			prefix: `d1-block-access-${++sequence}`,
			query: async (sql, ...values) =>
				(
					await db
						.prepare(sql)
						.bind(...values)
						.all()
				).results,
			batch: (statements) =>
				db.batch(statements.map(({ sql, values }) => db.prepare(sql).bind(...values))),
		});
	});
});
