import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { initTestSchema } from "../test-utils.js";
import { applyRawEventRelinkPlanWithDb } from "./relink.js";

it("counts memories only for sessions that may be merged", () => {
	const statements: string[] = [];
	const db = new Database(":memory:", { verbose: (sql) => statements.push(String(sql)) });
	try {
		initTestSchema(db);
		const addSession = db.prepare(
			"INSERT INTO sessions(id, started_at, project, metadata_json) VALUES (?, ?, 'codemem', ?)",
		);
		const addMemory = db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at, updated_at)
			 VALUES (?, 'decision', ?, 'body', 1, '2026-03-01', '2026-03-01')`,
		);
		// Sessions 1 and 2 share a stream. The others have nothing to merge.
		for (const [id, streamId] of [
			[1, "shared"],
			[2, "shared"],
			[3, "single-a"],
			[4, "single-b"],
		] as const) {
			const context = { flusher: "raw_events", streamId };
			addSession.run(id, `2026-03-0${id}`, JSON.stringify({ session_context: context }));
			addMemory.run(id, `Memory ${id}`);
		}
		statements.length = 0;

		const result = applyRawEventRelinkPlanWithDb(db);

		const counted = statements.filter((sql) => sql.includes("SELECT COUNT(*)"));
		expect(counted.map((sql) => sql.match(/session_id = (\d+)/)?.[1]).toSorted()).toEqual([
			"1",
			"2",
		]);
		expect(result.totals).toMatchObject({ memory_repoints: 1, session_compactions: 1 });
		expect(db.prepare("SELECT session_id FROM memory_items ORDER BY id").pluck().all()).toEqual([
			1, 1, 3, 4,
		]);
	} finally {
		db.close();
	}
});
