import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	PROJECT_MOVE_CLOCK_MS,
	projectMoveHarness,
	registerProjectMoveContract,
} from "./coordinator-project-move-test-harness.js";

/** The atomic batch the stores use, over the fixture's database. */
function sqliteBackend(db: Database.Database): DeviceRemovalBackend {
	return {
		all: async (statement) => ({ results: db.prepare(statement.sql).all(...statement.values) }),
		batch: async (statements) =>
			db.transaction(() =>
				statements.map((statement) => {
					const prepared = db.prepare(statement.sql);
					if (statement.read) return { results: prepared.all(...statement.values) };
					return { meta: { changes: prepared.run(...statement.values).changes } };
				}),
			)(),
	};
}

describe.each(["SQLite", "D1"] as const)("%s Project move contract", (backend) => {
	let sequence = 0;
	const test = projectMoveHarness(async (use) => {
		const f = setupStore(backend, { authClock: () => PROJECT_MOVE_CLOCK_MS });
		try {
			await use({
				store: f.store,
				backend: sqliteBackend(f.db),
				prefix: `move-${++sequence}`,
				exec: async (sql, ...params) => {
					f.db.prepare(sql).run(...params);
				},
				query: async (sql, ...params) =>
					f.db.prepare(sql).all(...params) as Record<string, unknown>[],
			});
		} finally {
			await f.store.close();
			if (f.db.open) f.db.close();
		}
	});
	registerProjectMoveContract(test);
});

describe.each(["SQLite", "D1"] as const)("%s coordinator without move storage", (backend) => {
	it("answers unavailable and lists nothing", async () => {
		const f = setupStore(backend, { authClock: () => PROJECT_MOVE_CLOCK_MS });
		try {
			f.db.exec(`DROP TRIGGER coordinator_project_move_no_update;
				DROP TRIGGER coordinator_project_move_no_delete; DROP TABLE coordinator_project_moves;`);
			const input = {
				groupId: "g",
				sourceScopeId: "s",
				boundaryScopeId: `managed-project:${"a".repeat(64)}`,
				deviceId: "d",
				excludedDeviceIds: [],
				teamRemovalSeq: 0,
			};
			expect(await f.store.commitProjectMove(input)).toEqual({ kind: "unavailable" });
			expect(await f.store.listProjectMoves("g")).toBeNull();
		} finally {
			await f.store.close();
			if (f.db.open) f.db.close();
		}
	});
});
