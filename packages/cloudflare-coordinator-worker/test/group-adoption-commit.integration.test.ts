import { env } from "cloudflare:workers";
import { describe } from "vitest";
import {
	adopterRun,
	registerGroupAdoptionCommitTests,
} from "../../core/src/coordinator-group-adoption-commit-test-harness.js";

let sequence = 0;

describe("native local D1 group adoption", () => {
	registerGroupAdoptionCommitTests(
		adopterRun(async (use) => {
			const db = env.COORDINATOR_DB;
			await use({
				prefix: `d1-adopt-${++sequence}`,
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
		}, 160_000),
	);
});
