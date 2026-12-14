import { env } from "cloudflare:workers";
import { describe, expect, vi } from "vitest";
import {
	registerTeamRosterContract,
	teamRosterHarness,
} from "../../core/src/coordinator-team-roster-test-harness.js";

let sequence = 0;
describe("native D1 Team roster storage", () => {
	const test = teamRosterHarness(async (use) => {
		const db = env.COORDINATOR_DB;
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
		try {
			await use({
				prefix: `d1-roster-${++sequence}`,
				batch: (statements) =>
					db.batch(statements.map(({ sql, values }) => db.prepare(sql).bind(...values))),
			});
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});
	registerTeamRosterContract(test);
});
