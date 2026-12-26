import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { registerEventGrantTests } from "../../core/src/coordinator-event-grants-test-harness.js";

let sequence = 0;

describe("native local D1 access after an event", () => {
	registerEventGrantTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			prefix: `d1-events-${++sequence}`,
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
