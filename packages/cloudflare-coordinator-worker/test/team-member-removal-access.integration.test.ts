import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { registerRemovalAccessTests } from "../../core/src/coordinator-team-member-removal-access-test-harness.js";

let sequence = 0;

describe("native local D1 access that a Team member removal ends", () => {
	registerRemovalAccessTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			prefix: `d1-removal-access-${++sequence}`,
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
		// Native D1 counts the history trigger's row too.
	}, 2);
});
