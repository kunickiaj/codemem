import Database from "better-sqlite3";
import { describe } from "vitest";
import { initializeBaseSchema } from "./better-sqlite-coordinator-store.js";
import {
	registerTeamRosterContract,
	teamRosterHarness,
} from "./coordinator-team-roster-test-harness.js";

describe("SQLite Team roster storage", () => {
	const test = teamRosterHarness(async (use) => {
		const db = new Database(":memory:");
		try {
			initializeBaseSchema(db);
			await use({
				prefix: "sqlite-roster",
				batch: async (statements) =>
					db
						.transaction(() =>
							statements.map(({ sql, values, read }) => {
								const prepared = db.prepare(sql);
								if (read) return { results: prepared.all(...values) };
								return { meta: { changes: prepared.run(...values).changes } };
							}),
						)
						.immediate(),
			});
		} finally {
			db.close();
		}
	});
	registerTeamRosterContract(test);
});
