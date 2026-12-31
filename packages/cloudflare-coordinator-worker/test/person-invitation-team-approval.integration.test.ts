import { env } from "cloudflare:workers";
import { beforeAll, describe } from "vitest";
import { registerPersonTeamApprovalTests } from "../../core/src/coordinator-person-invitation-team-approval-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { coordinatorDatabaseReset } from "./empty-coordinator-database.js";

describe("native D1 person invitation Team approval", () => {
	const db = env.COORDINATOR_DB;
	const current = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	let reset: () => Promise<void>;
	beforeAll(async () => {
		reset = await coordinatorDatabaseReset(db);
	});

	registerPersonTeamApprovalTests(async (test) => {
		// The reset only knows the migrations' triggers, so drop the ones that cases add.
		await db.batch(
			["foreign_trigger", "lost"].map((name) => db.prepare(`DROP TRIGGER IF EXISTS ${name}`)),
		);
		await reset();
		await test({
			storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
			query: async (sql) => (await db.prepare(sql).all()).results,
		});
	});
});
