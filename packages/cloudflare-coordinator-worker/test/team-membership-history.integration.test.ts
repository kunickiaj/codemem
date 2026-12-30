import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { checkTeamMembershipHistoryReads } from "../../core/src/coordinator-team-membership-history-read-test-harness.js";
import {
	TEAM_MEMBERSHIP_HISTORY_MIGRATION,
	TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL,
} from "../../core/src/coordinator-team-membership-history-schema.js";
import {
	events,
	expectCopied,
	HISTORY_COLLISIONS,
	HISTORY_RULES,
	HISTORY_SEED,
	legacyRows,
} from "../../core/src/coordinator-team-membership-history-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

const query = async (sql: string) =>
	(await env.TEAM_HISTORY_DB.prepare(sql).all<Record<string, unknown>>()).results;
const schema = () =>
	query("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE '_cf%' ORDER BY name");

beforeAll(async () => {
	const { TEAM_HISTORY_DB: db, TEST_MIGRATIONS } = env;
	await applyD1Migrations(
		db,
		TEST_MIGRATIONS.filter(({ name }) => name < TEAM_MEMBERSHIP_HISTORY_MIGRATION),
	);
	for (const sql of HISTORY_SEED) await query(sql);
});

it("upgrades native D1 all at once or not at all, and copies every removal", async () => {
	const { TEAM_HISTORY_DB: db, TEST_MIGRATIONS } = env;
	// Later migrations may change definitions. This one only adds them.
	const upToHistory = () =>
		TEST_MIGRATIONS.filter(({ name }) => name <= TEAM_MEMBERSHIP_HISTORY_MIGRATION);
	const removals = await legacyRows(query);
	for (const collision of HISTORY_COLLISIONS) {
		await query(collision);
		const expected = await schema();
		await expect(applyD1Migrations(db, upToHistory())).rejects.toThrow();
		expect(await schema()).toEqual(expected);
		const [, type, name] = /^CREATE (TABLE|TRIGGER) (\w+)/u.exec(collision) ?? [];
		await query(`DROP ${type} ${name}`);
	}
	const before = await schema();

	await applyD1Migrations(db, upToHistory());

	await expectCopied(query);
	expect(await legacyRows(query)).toEqual(removals);
	// D1 adds a row to its own migration table, which changes no definition.
	expect(await schema()).toEqual(expect.arrayContaining(before));
	expect(await query(TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL)).toEqual([{ present: 1 }]);
	const installed = [await schema(), await events(query)];
	const migration = TEST_MIGRATIONS.find(({ name }) => name === TEAM_MEMBERSHIP_HISTORY_MIGRATION);
	await db.batch((migration?.queries ?? []).map((sql) => db.prepare(sql)));
	expect([await schema(), await events(query)]).toEqual(installed);
});

it("is present in a database that ran every migration", async () => {
	const row = await env.COORDINATOR_DB.prepare(TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL).first();
	expect(row).toEqual({ present: 1 });
});

it.each(HISTORY_RULES)("in native D1, %s", async (_name, check) => {
	await check(query);
});

it("trusts the history in native D1 only while it matches the removals", async () => {
	const db = env.COORDINATOR_DB;
	const current = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	await checkTeamMembershipHistoryReads({
		store: new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
		query: async (sql) => (await db.prepare(sql).all<Record<string, unknown>>()).results,
	});
});
