import { env } from "cloudflare:workers";
import { it } from "vitest";
import { checkPendingClaimStorage } from "../../core/src/coordinator-person-invitation-claim-storage-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

it("stores only a pending claim from one consumed person invitation sign-in in native D1", async () => {
	const db = env.COORDINATOR_DB;
	const current = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	await checkPendingClaimStorage({
		storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
		query: async (sql) => (await db.prepare(sql).all()).results,
	});
});
