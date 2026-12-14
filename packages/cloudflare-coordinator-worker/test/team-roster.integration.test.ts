import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { registerTeamRosterCurrentChoicesTests } from "../../core/src/coordinator-team-roster-current-choices-test-harness.js";
import { TeamRosterOperations } from "../../core/src/coordinator-team-roster.js";
import { TEAM_ROSTER_MIGRATION_NAME } from "../../core/src/coordinator-team-roster-schema.js";
import {
	registerTeamRosterContract,
	teamRosterHarness,
} from "../../core/src/coordinator-team-roster-test-harness.js";

function d1Batch(db: D1Database): ConstructorParameters<typeof TeamRosterOperations>[0] {
	return {
		batch: (statements) =>
			db.batch(statements.map(({ sql, values }) => db.prepare(sql).bind(...values))),
	};
}

let sequence = 0;
describe("native D1 Team roster storage", () => {
	const test = teamRosterHarness(async (use) => {
		const db = env.COORDINATOR_DB;
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
		try {
			await use({
				prefix: `d1-roster-${++sequence}`,
				...d1Batch(db),
			});
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});
	registerTeamRosterContract(test);
	registerTeamRosterCurrentChoicesTests(test);
});

const rosterDefinitions = (db: D1Database) =>
	db
		.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name IN (
	 'coordinator_teams', 'coordinator_team_members', 'coordinator_team_device_choices'
	) ORDER BY name`)
		.all()
		.then(({ results }) => results);

function predecessorState(db: D1Database) {
	return db
		.batch([
			db.prepare(`SELECT name, type, sql FROM sqlite_schema WHERE tbl_name NOT IN (
		 'coordinator_teams', 'coordinator_team_members', 'coordinator_team_device_choices'
		) ORDER BY name`),
			db.prepare("SELECT * FROM groups WHERE group_id = 'group-old'"),
			db.prepare("SELECT * FROM coordinator_team_group_bindings WHERE team_id = 'team-old'"),
			db.prepare("SELECT * FROM coordinator_scopes WHERE scope_id = 'space-old'"),
			db.prepare("SELECT * FROM coordinator_scope_memberships WHERE scope_id = 'space-old'"),
		])
		.then((results) => results.map((result) => result.results));
}

it("upgrades a populated native D1 predecessor without changing existing definitions or rows", async () => {
	const { TEAM_ROSTER_UPGRADE_DB: db, TEAM_ROSTER_FRESH_DB: fresh } = env;
	await applyD1Migrations(
		db,
		env.TEST_MIGRATIONS.filter(({ name }) => name < TEAM_ROSTER_MIGRATION_NAME),
	);
	await db.batch([
		db.prepare("INSERT INTO groups (group_id, created_at) VALUES ('group-old', 'then')"),
		db.prepare(`INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
		 VALUES ('team-old', 'group-old', 'then', 'admin')`),
		db.prepare(`INSERT INTO coordinator_scopes (scope_id, label, group_id, created_at, updated_at)
		 VALUES ('space-old', 'Space', 'group-old', 'then', 'then')`),
		db.prepare(`INSERT INTO coordinator_scope_memberships (scope_id, device_id, group_id, updated_at)
		 VALUES ('space-old', 'device-old', 'group-old', 'then')`),
	]);
	const before = await predecessorState(db);
	const store = new TeamRosterOperations(d1Batch(db));
	const target = { teamId: "team-old", groupId: "group-old" };
	const contents = {
		deviceMode: "person_all_devices",
		memberIdentityIds: [],
		deviceChoices: [],
	} as const;
	expect(await rosterDefinitions(db)).toEqual([]);
	await expect(store.read(target)).rejects.toThrow(/^team_roster_unavailable$/u);
	await expect(store.adopt(target, contents, "device-old")).rejects.toThrow(
		/^team_roster_unavailable$/u,
	);
	await expect(store.edit(target, 1, contents)).rejects.toThrow(/^team_roster_unavailable$/u);

	const migration = env.TEST_MIGRATIONS.filter(({ name }) => name === TEAM_ROSTER_MIGRATION_NAME);
	expect(migration).toHaveLength(1);
	await applyD1Migrations(db, migration);
	await fresh.batch(env.TEST_FRESH_SCHEMA_QUERIES.map((sql) => fresh.prepare(sql)));

	const upgraded = await rosterDefinitions(db);
	expect(upgraded).toHaveLength(3);
	expect(upgraded).toEqual(await rosterDefinitions(fresh));
	expect(await predecessorState(db)).toEqual(before);
	expect(await store.read(target)).toBeNull();
});
