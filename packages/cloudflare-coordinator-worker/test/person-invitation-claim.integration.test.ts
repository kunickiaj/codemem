import { env } from "cloudflare:workers";
import { it } from "vitest";
import { checkPersonInvitationClaims } from "../../core/src/coordinator-person-invitation-claim-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

it("claims a person invitation by verified account and proven device in native D1", async () => {
	const db = env.COORDINATOR_DB;
	const current = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	await checkPersonInvitationClaims({
		storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
		query: async (sql) => (await db.prepare(sql).all()).results,
	});
});
