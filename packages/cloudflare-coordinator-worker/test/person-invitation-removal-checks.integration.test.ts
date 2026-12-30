import { env } from "cloudflare:workers";
import { beforeAll, describe } from "vitest";
import { registerPersonRemovalCheckTests } from "../../core/src/coordinator-person-invitation-removal-checks-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { coordinatorDatabaseReset } from "./empty-coordinator-database.js";

describe("native D1 person invitation removal checks", () => {
	const db = env.COORDINATOR_DB;
	const current = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	let reset: () => Promise<void>;
	beforeAll(async () => {
		reset = await coordinatorDatabaseReset(db);
	});

	registerPersonRemovalCheckTests(async (test) => {
		// The reset only knows the migrations' triggers, so drop the one that a case adds.
		await db.prepare("DROP TRIGGER IF EXISTS foreign_trigger").run();
		await reset();
		await test({
			storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
			query: async (sql) => (await db.prepare(sql).all()).results,
		});
	});
});
