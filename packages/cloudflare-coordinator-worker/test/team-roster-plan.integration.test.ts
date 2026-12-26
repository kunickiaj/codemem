import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { registerTeamRosterPlanTests } from "../../core/src/coordinator-team-roster-plan-test-harness.js";

let sequence = 0;

describe("native local D1 Team roster plan", () => {
	registerTeamRosterPlanTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			prefix: `d1-roster-plan-${++sequence}`,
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
