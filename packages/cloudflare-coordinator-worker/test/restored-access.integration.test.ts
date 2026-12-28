import { env } from "cloudflare:workers";
import { describe } from "vitest";
import type { AudienceFixture } from "../../core/src/coordinator-audience-derivation-test-harness.js";
import type { FenceFixture } from "../../core/src/coordinator-legacy-membership-fence-test-harness.js";
import {
	type Racing,
	registerRestoredAccessContract,
	registerRestoredAccessRaces,
	registerTurnOnTests,
} from "../../core/src/coordinator-restored-access-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

const { COORDINATOR_DB: db } = env;
const statement = (sql: string, values: unknown[]) => db.prepare(sql).bind(...values);

const withFixture = (use: (f: FenceFixture) => Promise<void>) =>
	use({
		store: new D1CoordinatorStore(db),
		exec: async (sql, ...values) => {
			await statement(sql, values).run();
		},
		rows: async (sql, ...values) => (await statement(sql, values).all()).results,
	});

describe("native D1 changes that restore access", () => {
	registerRestoredAccessContract(withFixture, "native-restore");
	registerRestoredAccessRaces(
		withFixture,
		(_f, beforeBatch) => {
			let called = false;
			return new D1CoordinatorStore({
				prepare: db.prepare.bind(db),
				batch: async (statements) => {
					if (!called) {
						called = true;
						await beforeBatch();
					}
					return db.batch(statements as D1PreparedStatement[]);
				},
			});
		},
		"native-restore",
	);
});

let sequence = 0;

async function withAdoptedStore(use: (db: AudienceFixture, store: D1CoordinatorStore) => Promise<void>) {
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
	registerTurnOnTests(withAdoptedStore, racing);
});
