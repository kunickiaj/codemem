import { env } from "cloudflare:workers";
import { beforeAll, describe } from "vitest";
import { registerPersonInvitationJoinRouteTests } from "../../core/src/coordinator-person-invitation-join-route-test-harness.js";
import { registerPersonInvitationSpaceJoinTests } from "../../core/src/coordinator-person-invitation-space-join-test-harness.js";
import type { Setup } from "../../core/src/coordinator-person-invitation-sign-in-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { coordinatorDatabaseReset } from "./empty-coordinator-database.js";

describe("an invited person's own requests on native D1", () => {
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

	registerPersonInvitationJoinRouteTests(run);
	registerPersonInvitationSpaceJoinTests(run);
});
