import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { registerNewReviewTests } from "../../core/src/coordinator-new-review-test-harness.js";

let sequence = 0;

describe("native local D1 reviews of a device with access", () => {
	registerNewReviewTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			prefix: `d1-reviews-${++sequence}`,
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
