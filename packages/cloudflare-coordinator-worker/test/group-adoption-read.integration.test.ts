import { env } from "cloudflare:workers";
import { describe } from "vitest";
import { audienceRun } from "../../core/src/coordinator-audience-derivation-test-harness.js";
import { registerGroupAdoptionReadTests } from "../../core/src/coordinator-group-adoption-read-test-harness.js";

let sequence = 0;

describe("native local D1 group adoption preview", () => {
	registerGroupAdoptionReadTests(
		audienceRun(async (use) => {
			const db = env.COORDINATOR_DB;
			await use({
				prefix: `d1-adoption-${++sequence}`,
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
		}, 130_000),
	);
});
