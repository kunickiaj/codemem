/**
 * Test-only. Returns a function that puts a migrated database back as the migrations
 * left it: every row a test wrote is gone and the rows the migrations inserted are back.
 * Call it once before any test writes, because it reads that starting state.
 *
 * Triggers on some tables refuse a delete, so each run drops the triggers, empties the
 * tables and re-creates the triggers from their stored SQL, in one atomic batch.
 */
export async function coordinatorDatabaseReset(db: D1Database): Promise<() => Promise<void>> {
	const objects = await db
		.prepare(
			`SELECT type, name, sql FROM sqlite_master
			 WHERE type IN ('table', 'trigger')
			   AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'
			 ORDER BY name`,
		)
		.all<{ type: string; name: string; sql: string }>();
	const tables = objects.results.filter((object) => object.type === "table");
	const triggers = objects.results.filter((object) => object.type === "trigger");
	const restoreRows: D1PreparedStatement[] = [];
	for (const table of tables) {
		const rows = await db.prepare(`SELECT * FROM "${table.name}"`).all<Record<string, unknown>>();
		for (const row of rows.results) {
			const columns = Object.keys(row);
			restoreRows.push(
				db
					.prepare(
						`INSERT INTO "${table.name}"(${columns.map((column) => `"${column}"`).join(", ")})
						 VALUES (${columns.map(() => "?").join(", ")})`,
					)
					.bind(...Object.values(row)),
			);
		}
	}
	return async () => {
		await db.batch([
			// A table can be emptied before the tables that refer to it.
			db.prepare("PRAGMA defer_foreign_keys = on"),
			...triggers.map((trigger) => db.prepare(`DROP TRIGGER "${trigger.name}"`)),
			...tables.map((table) => db.prepare(`DELETE FROM "${table.name}"`)),
			...restoreRows,
			...triggers.map((trigger) => db.prepare(trigger.sql)),
		]);
	};
}
