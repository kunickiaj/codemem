import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { KEPT_ACCESS_PRESENT_SQL } from "../../core/src/coordinator-kept-access-schema.js";
import { registerKeptAccessTests } from "../../core/src/coordinator-kept-access-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

const current = [...crypto.getRandomValues(new Uint8Array(32))]
	.map((byte) => byte.toString(16).padStart(2, "0"))
	.join("");
let sequence = 0;

it("is present in a database that ran every migration", async () => {
	const row = await env.COORDINATOR_DB.prepare(KEPT_ACCESS_PRESENT_SQL).first();
	expect(row).toEqual({ present: 1 });
});

describe("kept access in native local D1", () => {
	registerKeptAccessTests(async (use) => {
		const db = env.COORDINATOR_DB;
		await db.exec("DELETE FROM coordinator_kept_access");
		const fixture: Parameters<typeof use>[0] = {
			prefix: `d1-kept-${++sequence}`,
			query: async (sql, ...values) =>
				(
					await db
						.prepare(sql)
						.bind(...values)
						.all()
				).results,
			batch: (statements) =>
				db.batch(statements.map(({ sql, values }) => db.prepare(sql).bind(...values))),
		};
		await use(fixture, new D1CoordinatorStore(db, { inviteTokenKeys: { current } }));
	});
});
