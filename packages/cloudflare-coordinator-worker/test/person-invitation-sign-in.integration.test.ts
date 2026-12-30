import { env } from "cloudflare:workers";
import { it } from "vitest";
import { checkPersonSignInStarts } from "../../core/src/coordinator-person-invitation-sign-in-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

it("starts a person invitation sign-in only for a proven device and a usable link in native D1", async () => {
	const db = env.COORDINATOR_DB;
	const current = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	await checkPersonSignInStarts({
		storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
		query: async (sql) => (await db.prepare(sql).all()).results,
	});
});
