import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import {
	PERSON_INVITATION_MIGRATION,
	PERSON_INVITATION_OBJECTS,
	PERSON_INVITATION_PRESENT_SQL,
} from "../../core/src/coordinator-person-invitation-schema.js";
import {
	PERSON_INVITATION_RULES,
	PERSON_INVITATION_SEED,
} from "../../core/src/coordinator-person-invitation-schema-test-harness.js";
import { TEAM_READMISSION_GATE_MIGRATION } from "../../core/src/coordinator-team-member-removals.js";

const rows = async (sql: string) => (await env.PERSON_INVITATION_DB.prepare(sql).all()).results;
const SCHEMA = "SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE '_cf%' ORDER BY name";
let before: Record<string, unknown>[];
let after: Record<string, unknown>[];

beforeAll(async () => {
	const { PERSON_INVITATION_DB: db, TEST_MIGRATIONS } = env;
	await applyD1Migrations(
		db,
		TEST_MIGRATIONS.filter(({ name }) => name < PERSON_INVITATION_MIGRATION),
	);
	before = await rows(SCHEMA);
	// The gate of 0070 changes a definition. Everything before it only adds.
	await applyD1Migrations(
		db,
		TEST_MIGRATIONS.filter(({ name }) => name < TEAM_READMISSION_GATE_MIGRATION),
	);
	after = await rows(SCHEMA);
	for (const sql of PERSON_INVITATION_SEED) await rows(sql);
});

it("upgrades native D1 by only adding the person invitation objects", async () => {
	expect(after).toEqual(expect.arrayContaining(before));
	const added = PERSON_INVITATION_OBJECTS.map(({ name }) => name);
	expect(after.filter(({ name }) => added.includes(String(name)))).toHaveLength(added.length);
	expect(await rows(PERSON_INVITATION_PRESENT_SQL)).toEqual([{ present: 1 }]);
});

it.each(PERSON_INVITATION_RULES)("in native D1, %s", async (_name, check) => {
	await check(rows);
});
