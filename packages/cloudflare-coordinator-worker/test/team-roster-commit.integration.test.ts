import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { registerTeamRosterCommitTests } from "../../core/src/coordinator-team-roster-commit-test-harness.js";

let sequence = 0;

describe("native local D1 Team roster commit", () => {
	registerTeamRosterCommitTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			prefix: `d1-roster-commit-${++sequence}`,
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
