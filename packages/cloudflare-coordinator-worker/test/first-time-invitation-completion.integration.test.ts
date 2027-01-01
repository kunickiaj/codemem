import { env } from "cloudflare:workers";
import { beforeAll, describe } from "vitest";
import { registerFirstTimeInvitationCompletionTests } from "../../core/src/coordinator-first-time-invitation-completion-test-harness.js";
import { registerFirstTimeInvitationRetryTests } from "../../core/src/coordinator-first-time-invitation-retry-test-harness.js";
import { registerFirstTimeSpaceCompletionTests } from "../../core/src/coordinator-first-time-invitation-space-completion-test-harness.js";
import type { Setup } from "../../core/src/coordinator-person-invitation-sign-in-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { coordinatorDatabaseReset } from "./empty-coordinator-database.js";

describe("native D1 first-time invitation completion", () => {
	const db = env.COORDINATOR_DB;
	const current = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	let reset: () => Promise<void>;
	beforeAll(async () => {
		reset = await coordinatorDatabaseReset(db);
	});

	const run = async (test: (setup: Setup) => Promise<void>) => {
		await reset();
		await test({
			storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
			query: async (sql) => (await db.prepare(sql).all()).results,
		});
	};

	registerFirstTimeInvitationCompletionTests(run);
	registerFirstTimeInvitationRetryTests(run);
	registerFirstTimeSpaceCompletionTests(run);
});
