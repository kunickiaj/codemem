import { env } from "cloudflare:workers";
import { it } from "vitest";
import { checkPersonApprovalEvidence } from "../../core/src/coordinator-person-invitation-approval-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

it("takes approval evidence only from invitations it can prove in native D1", async () => {
	const db = env.COORDINATOR_DB;
	const current = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	await checkPersonApprovalEvidence({
		storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
		query: async (sql) => (await db.prepare(sql).all()).results,
	});
});
