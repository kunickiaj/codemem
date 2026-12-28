import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { registerGiveBackTests } from "../../core/src/coordinator-space-give-back-test-harness.js";

let sequence = 0;

describe("native local D1 give-back", () => {
	registerGiveBackTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			prefix: `d1-give-back-${++sequence}`,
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
