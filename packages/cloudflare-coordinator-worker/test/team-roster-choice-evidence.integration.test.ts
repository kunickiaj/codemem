import { env } from "cloudflare:workers";
import { describe, expect, vi } from "vitest";
import type { TeamRosterChoiceEvidence } from "../../core/src/coordinator-team-roster-choice-evidence.js";
import { registerTeamRosterChoiceEvidenceTests } from "../../core/src/coordinator-team-roster-choice-evidence-test-harness.js";

describe("native D1 Team roster choice evidence", () => {
	registerTeamRosterChoiceEvidenceTests(async (use) => {
		const db = env.COORDINATOR_DB;
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
		try {
			await use({
				read: ({ sql, values }) =>
					db
						.prepare(sql)
						.bind(...values)
						.first<TeamRosterChoiceEvidence>(),
				write: (sql, ...values) =>
					db
						.prepare(sql)
						.bind(...values)
						.run()
						.then(() => undefined),
			});
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});
});
