import Database from "better-sqlite3";
import { describe } from "vitest";
import { initializeBaseSchema } from "./better-sqlite-coordinator-store.js";
import type { TeamRosterChoiceEvidence } from "./coordinator-team-roster-choice-evidence.js";
import { registerTeamRosterChoiceEvidenceTests } from "./coordinator-team-roster-choice-evidence-test-harness.js";

describe("SQLite Team roster choice evidence", () => {
	registerTeamRosterChoiceEvidenceTests(async (use) => {
		const db = new Database(":memory:");
		try {
			initializeBaseSchema(db);
			await use({
				read: ({ sql, values }) =>
					db.prepare<string[], TeamRosterChoiceEvidence>(sql).get(...values) ?? null,
				write: (sql, ...values) => {
					db.prepare(sql).run(...values);
					return Promise.resolve();
				},
			});
		} finally {
			db.close();
		}
	});
});
