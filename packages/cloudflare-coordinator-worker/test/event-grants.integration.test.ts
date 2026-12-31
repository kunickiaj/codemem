import { env } from "cloudflare:workers";
import { describe } from "vitest";
import type { AudienceFixture } from "../../core/src/coordinator-audience-derivation-test-harness.js";
import { registerChangedAccountTests } from "../../core/src/coordinator-changed-account-test-harness.js";
import { registerDirectShareTests } from "../../core/src/coordinator-event-grants-direct-share-test-harness.js";
import { registerEventGrantTests } from "../../core/src/coordinator-event-grants-test-harness.js";

let sequence = 0;

async function withDatabase(use: (db: AudienceFixture) => Promise<void>) {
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
}

describe("native local D1 access after an event", () => {
	registerEventGrantTests(withDatabase);
	registerDirectShareTests(withDatabase);
	registerChangedAccountTests(withDatabase);
});
