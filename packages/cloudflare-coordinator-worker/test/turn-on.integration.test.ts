import { env } from "cloudflare:workers";
import { describe } from "vitest";
import type { AudienceFixture } from "../../core/src/coordinator-audience-derivation-test-harness.js";
import { type Racing, registerTurnOnTests } from "../../core/src/coordinator-turn-on-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

let sequence = 0;

async function withStore(use: (db: AudienceFixture, store: D1CoordinatorStore) => Promise<void>) {
	const db = env.COORDINATOR_DB;
	await use(
		{
			prefix: `d1-turn-on-${++sequence}`,
			query: async (sql, ...values) =>
				(
					await db
						.prepare(sql)
						.bind(...values)
						.all()
				).results,
			batch: (statements) =>
				db.batch(statements.map(({ sql, values }) => db.prepare(sql).bind(...values))),
		},
		new D1CoordinatorStore(db),
	);
}

/** The change happens between what the turn-on reads and the batch that writes. */
const racing: Racing = (_db, change) => {
	const db = env.COORDINATOR_DB;
	let writing = false;
	return new D1CoordinatorStore({
		prepare: (sql) => {
			// Only a guard can abort a batch this way, and guards are prepared for the write.
			writing ||= sql.includes("auth_snapshot_changed");
			return db.prepare(sql);
		},
		batch: async (statements) => {
			if (writing) await change();
			writing = false;
			return db.batch(statements as D1PreparedStatement[]);
		},
	});
};

describe("native local D1 turning a device on in a managed group", () => {
	registerTurnOnTests(withStore, racing);
});
