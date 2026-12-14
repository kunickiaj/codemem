import { env } from "cloudflare:workers";
import { describe, expect } from "vitest";
import { registerCoordinatorDeviceGroupTests } from "../../core/src/coordinator-device-group-test-harness.js";

describe("native D1 coordinator device group fixture", () => {
	registerCoordinatorDeviceGroupTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await use({
			write: (sql, ...values) =>
				db
					.prepare(sql)
					.bind(...values)
					.run()
					.then(() => undefined),
			readBatch: (statements) =>
				db
					.batch(statements.map(({ sql, values }) => db.prepare(sql).bind(...values)))
					.then((results) => {
						results.forEach(({ meta }) => expect(meta.changed_db).toBe(false));
						return results;
					}),
		});
	});
});
