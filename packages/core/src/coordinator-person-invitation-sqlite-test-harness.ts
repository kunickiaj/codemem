/** Runs a person invitation check against the built-in SQLite coordinator store. */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import type { Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";

export async function withSqliteCoordinator(check: (setup: Setup) => Promise<void>) {
	const directory = mkdtempSync(join(tmpdir(), "person-invitation-"));
	const path = join(directory, "coordinator.sqlite");
	const inviteTokenKeys = { current: randomBytes(32).toString("hex") };
	const storeFactory = () => new BetterSqliteCoordinatorStore(path, { inviteTokenKeys });
	const setup = storeFactory();
	try {
		await check({
			storeFactory,
			query: async (sql) => {
				const statement = setup.db.prepare(sql);
				if (statement.reader) return statement.all() as Record<string, unknown>[];
				statement.run();
				return [];
			},
		});
	} finally {
		await setup.close();
		rmSync(directory, { recursive: true, force: true });
	}
}
