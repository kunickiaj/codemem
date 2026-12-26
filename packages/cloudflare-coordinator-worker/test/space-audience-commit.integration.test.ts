import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { registerSpaceAudienceCommitTests } from "../../core/src/coordinator-space-audience-commit-test-harness.js";

let sequence = 0;

describe("native local D1 Space audience commit", () => {
	registerSpaceAudienceCommitTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			prefix: `d1-commit-${++sequence}`,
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
