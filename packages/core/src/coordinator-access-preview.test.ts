import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { initializeBaseSchema } from "./better-sqlite-coordinator-store.js";
import { previewCoordinatorAccess } from "./coordinator-access-preview.js";
import { registerAccessPreviewTests } from "./coordinator-access-preview-test-harness.js";
import { registerAudienceExpansionTests } from "./coordinator-audience-expansion-test-harness.js";

describe("SQLite coordinator audiences", () => {
	const withSQLite: Parameters<typeof registerAccessPreviewTests>[0] = async (use) => {
		const db = new Database(":memory:");
		try {
			initializeBaseSchema(db);
			await use({
				prefix: "sqlite-preview",
				query: async (sql, ...values) => {
					const statement = db.prepare(sql);
					if (statement.reader) return statement.all(...values);
					statement.run(...values);
					return [];
				},
				batch: async (statements) =>
					db
						.transaction(() =>
							statements.map(({ sql, values }) => {
								const statement = db.prepare(sql);
								expect(statement.readonly).toBe(true);
								return { results: statement.all(...values) };
							}),
						)
						.deferred(),
			});
		} finally {
			db.close();
		}
	};
	describe("access preview", () => registerAccessPreviewTests(withSQLite));
	describe("audience expansion", () => registerAudienceExpansionTests(withSQLite));
});

it.each([
	["a failed transaction", () => Promise.reject(new Error("cannot read"))],
	["truncated batch results", () => Promise.resolve([{ results: [] }])],
])("returns no diff for %s", async (_name, batch) => {
	const result = await previewCoordinatorAccess(
		{ batch },
		{
			groupId: "group",
			scopeId: "space",
			coordinatorId: "coordinator",
			desiredAudience: [],
		},
	);
	expect(result).toEqual({ kind: "unavailable", memoryCounts: null });
});
