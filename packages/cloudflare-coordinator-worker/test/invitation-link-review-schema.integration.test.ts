import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { without0074 } from "../../core/src/coordinator-invitation-space-migration-test-harness.js";
import {
	INVITATION_LINK_REVIEW_MIGRATION,
	INVITATION_LINK_REVIEW_PRESENT_SQL,
	INVITATION_LINK_REVIEW_TABLE,
} from "../../core/src/coordinator-invitation-link-review-schema.js";
import { snapshot } from "./owner-ceremony-test-fixtures.js";

const db = env.COORDINATOR_DB;
const rows = async (sql: string) => (await db.prepare(sql).all()).results;
/** One transaction, as D1 applies a migration. */
const migrate = () => {
	const found = env.TEST_MIGRATIONS.find(({ name }) => name === INVITATION_LINK_REVIEW_MIGRATION);
	if (!found) throw new Error("The migration is missing");
	return db.batch(found.queries.map((query) => db.prepare(query)));
};
const schema = () =>
	rows("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE '_cf%' ORDER BY name");
const present = () => rows(INVITATION_LINK_REVIEW_PRESENT_SQL);

// 0072 is only ever applied before 0074, which changes one of its triggers.
beforeAll(() => without0074(rows));

it("runs 0072 again in native D1 without changing anything", async () => {
	const shipped = await schema();
	expect(await present()).toEqual([{ present: 1 }]);
	await migrate();
	expect(await schema()).toEqual(shipped);
});

const TABLE = INVITATION_LINK_REVIEW_TABLE;
const TAKEN = `${TABLE}_from_claim`;

it("includes the review table and orders unfamiliar rowid-free tables by their full primary key", async () => {
	const synthetic = "snapshot_composite_key";
	await rows(`CREATE TABLE ${synthetic} (minor INTEGER, major TEXT, payload TEXT,
		PRIMARY KEY (major DESC, minor DESC)) WITHOUT ROWID`);
	try {
		await rows(`INSERT INTO ${synthetic} VALUES (2, 'a', 'second'), (1, 'b', 'third'), (1, 'a', 'first')`);
		const tables = new Map(await snapshot());
		expect(tables.get(TABLE)).toEqual([]);
		expect(tables.get(synthetic)).toEqual([
			{ major: "a", minor: 1, payload: "first" },
			{ major: "a", minor: 2, payload: "second" },
			{ major: "b", minor: 1, payload: "third" },
		]);
	} finally {
		await rows(`DROP TABLE ${synthetic}`);
	}
});

it.each([
	[
		"a table of another shape",
		[`DROP TABLE ${TABLE}`, `CREATE TABLE ${TABLE} (invitation_id TEXT)`],
		[`DROP TABLE ${TABLE}`],
	],
	[
		"a taken name",
		[`DROP TABLE ${TABLE}`, `CREATE TRIGGER ${TAKEN} BEFORE DELETE ON groups BEGIN SELECT 1; END`],
		[`DROP TRIGGER ${TAKEN}`],
	],
	[
		"a trigger that it doesn't own",
		[`CREATE TRIGGER extra BEFORE DELETE ON ${TABLE} BEGIN SELECT 1; END`],
		["DROP TRIGGER extra"],
	],
])("fails 0072 in native D1 beside %s, and writes nothing", async (_name, damage, undo) => {
	const shipped = await schema();
	for (const sql of damage) await rows(sql);
	const damaged = await schema();
	expect(await present()).toEqual([{ present: 0 }]);
	await expect(migrate()).rejects.toThrow();
	expect(await schema()).toEqual(damaged);
	for (const sql of undo) await rows(sql);
	await migrate();
	expect(await schema()).toEqual(shipped);
});
