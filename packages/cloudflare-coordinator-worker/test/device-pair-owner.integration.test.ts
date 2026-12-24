import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
	checkPairCase,
	type DevicePairOwnerFixture,
	PAIR_CASES,
	seedPair,
} from "../../core/src/coordinator-device-pair-owner-test-fixture.js";
import {
	D1CoordinatorStore,
	type D1PreparedStatementLike,
} from "../../core/src/d1-coordinator-store.js";

const db = env.COORDINATOR_DB;

function refuse(): never {
	throw new Error("expected one native batch on the primary database");
}

/** Allows only read statements that are sent together in one native batch. */
function batchOnlyStore() {
	let prepared: D1PreparedStatementLike[] = [];
	const batches: number[] = [];
	const store = new D1CoordinatorStore({
		prepare(sql) {
			expect(sql).toMatch(/^SELECT\b/u);
			const statement = db.prepare(sql);
			return {
				bind(...values) {
					const bound = statement.bind(...values);
					prepared.push(bound);
					return bound;
				},
				first: refuse,
				all: refuse,
				raw: refuse,
				run: refuse,
			};
		},
		async batch(statements) {
			expect(statements).toEqual(prepared);
			prepared = [];
			batches.push(statements.length);
			const results = await db.batch(statements as D1PreparedStatement[]);
			for (const result of results) expect(result.meta.changes).toBe(0);
			return results;
		},
		// A session could answer from a read replica.
		withSession: refuse,
	} as ConstructorParameters<typeof D1CoordinatorStore>[0]);
	return { store, batches };
}

const run: DevicePairOwnerFixture["run"] = async (sql, ...values) => {
	await db.prepare(sql).bind(...values).run();
};

it.each(PAIR_CASES)("reads $name as $expected in both orders on native D1", async (pairCase) => {
	const { store, batches } = batchOnlyStore();
	await checkPairCase({ run, read: (input) => store.readDevicePairOwner(input) }, pairCase);
	expect(batches).toEqual([2, 2]);
});

it("does not fall back to individual D1 reads without native batch support", async () => {
	const store = new D1CoordinatorStore({ prepare: refuse });
	const input = await seedPair({ run, read: (value) => store.readDevicePairOwner(value) }, "no-batch");
	expect(await store.readDevicePairOwner(input)).toEqual({ kind: "unproven" });
});
