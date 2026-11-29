import { env } from "cloudflare:workers";
import { describe, expect, vi } from "vitest";
import type { DeviceRemovalBackend } from "../../core/src/coordinator-device-removal.js";
import {
	PROJECT_MOVE_CLOCK_MS,
	projectMoveHarness,
	registerProjectMoveContract,
} from "../../core/src/coordinator-project-move-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

const db = env.COORDINATOR_DB;
// The atomic batch the D1 store uses, over the native database.
const backend: DeviceRemovalBackend = {
	all: (statement) =>
		db
			.prepare(statement.sql)
			.bind(...statement.values)
			.all(),
	batch: (statements) =>
		db.batch(statements.map((statement) => db.prepare(statement.sql).bind(...statement.values))),
};

let sequence = 0;
describe("native D1 Project moves", () => {
	const test = projectMoveHarness(async (use) => {
		const store = new D1CoordinatorStore(db, { authClock: () => PROJECT_MOVE_CLOCK_MS });
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
		try {
			await use({
				store,
				backend,
				prefix: `move-native-${++sequence}`,
				exec: async (sql, ...params) => {
					await db
						.prepare(sql)
						.bind(...params)
						.run();
				},
				query: async (sql, ...params) =>
					(
						await db
							.prepare(sql)
							.bind(...params)
							.all<Record<string, unknown>>()
					).results,
			});
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});
	registerProjectMoveContract(test);
});
