import type Database from "better-sqlite3";
import type { TeamRosterOperations } from "./coordinator-team-roster.js";

export function sqliteRosterBatch(
	db: Database.Database,
): ConstructorParameters<typeof TeamRosterOperations>[0] {
	return {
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
	};
}
