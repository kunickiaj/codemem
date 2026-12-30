import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { registerTrustedTeamAudienceTests } from "../../core/src/coordinator-trusted-team-audience-test-harness.js";

let sequence = 0;

describe("native local D1 audience work that needs a trusted removal history", () => {
	registerTrustedTeamAudienceTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			prefix: `d1-trusted-audience-${++sequence}`,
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
