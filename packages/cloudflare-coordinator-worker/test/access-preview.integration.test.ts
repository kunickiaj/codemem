import { env } from "cloudflare:workers";
import { describe, expect, vi } from "vitest";
import { registerAccessPreviewTests } from "../../core/src/coordinator-access-preview-test-harness.js";
import { registerAudienceExpansionTests } from "../../core/src/coordinator-audience-expansion-test-harness.js";

let sequence = 0;

const withLocalD1: Parameters<typeof registerAccessPreviewTests>[0] = async (use) => {
		const db = env.COORDINATOR_DB;
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
		try {
			await use({
				prefix: `d1-preview-${++sequence}`,
				query: async (sql, ...values) => {
					const result = await db
						.prepare(sql)
						.bind(...values)
						.all();
					return result.results;
				},
				batch: async (statements) => {
					const results = await db.batch(
						statements.map(({ sql, values }) => db.prepare(sql).bind(...values)),
					);
					for (const { meta } of results) {
						expect(meta.changed_db).toBe(false);
						expect(meta.rows_written).toBe(0);
					}
					return results;
				},
			});
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
};

describe("native local D1 coordinator access preview", () => registerAccessPreviewTests(withLocalD1));
describe("native local D1 coordinator audience expansion", () => registerAudienceExpansionTests(withLocalD1));
