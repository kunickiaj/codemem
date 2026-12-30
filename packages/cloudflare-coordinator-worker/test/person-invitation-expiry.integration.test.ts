import { env } from "cloudflare:workers";
import { it } from "vitest";
import { checkExpiryWithoutHistory } from "../../core/src/coordinator-person-invitation-expiry-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

it("ends expired person invitations in native D1 even when the history can't be used", async () => {
	const db = env.COORDINATOR_DB;
	const current = "cd".repeat(32);
	await checkExpiryWithoutHistory({
		store: new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
		query: async (sql) => (await db.prepare(sql).all<Record<string, unknown>>()).results,
	});
});
