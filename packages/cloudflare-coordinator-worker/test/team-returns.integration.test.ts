import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { registerTeamReturnTests } from "../../core/src/coordinator-team-returns-test-harness.js";

let sequence = 0;

describe("native local D1 returns in a Team edit", () => {
	registerTeamReturnTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			prefix: `d1-team-returns-${++sequence}`,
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
