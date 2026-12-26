import Database from "better-sqlite3";
import { initializeBaseSchema } from "./better-sqlite-coordinator-store.js";
import type { AudienceFixture } from "./coordinator-audience-derivation-test-harness.js";

export async function withAudienceDatabase(
	use: (fixture: AudienceFixture, db: Database.Database) => Promise<void>,
) {
	const db = new Database(":memory:");
	const all = (sql: string, values: readonly unknown[]) => {
		const statement = db.prepare(sql);
		if (statement.reader) return statement.all(...values);
		statement.run(...values);
		return [];
	};
	try {
		initializeBaseSchema(db);
		await use(
			{
				prefix: "sqlite-plan",
				query: async (sql, ...values) => all(sql, values),
				batch: async (statements) =>
					db
						.transaction(() => statements.map(({ sql, values }) => ({ results: all(sql, values) })))
						.deferred(),
			},
			db,
		);
	} finally {
		db.close();
	}
}
