import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { TEAM_ROSTER_MIGRATION_NAME } from "../../core/src/coordinator-team-roster-schema.js";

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
	expect(await rosterDefinitions(db)).toEqual([]);

	const migration = env.TEST_MIGRATIONS.filter(({ name }) => name === TEAM_ROSTER_MIGRATION_NAME);
	expect(migration).toHaveLength(1);
	await applyD1Migrations(db, migration);
	await fresh.batch(env.TEST_FRESH_SCHEMA_QUERIES.map((sql) => fresh.prepare(sql)));

	const upgraded = await rosterDefinitions(db);
	expect(upgraded).toHaveLength(3);
	expect(upgraded).toEqual(await rosterDefinitions(fresh));
	expect(await predecessorState(db)).toEqual(before);
});
