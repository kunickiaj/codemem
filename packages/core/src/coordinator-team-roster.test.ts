import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { connectCoordinator, initializeBaseSchema } from "./better-sqlite-coordinator-store.js";
import { TeamRosterOperations } from "./coordinator-team-roster.js";
import { registerTeamRosterCurrentChoicesTests } from "./coordinator-team-roster-current-choices-test-harness.js";
import {
	TEAM_ROSTER_MIGRATION_NAME,
	TEAM_ROSTER_SCHEMA_SQL,
} from "./coordinator-team-roster-schema.js";
import { sqliteRosterBatch } from "./coordinator-team-roster-sqlite-test-fixture.js";
import {
	registerTeamRosterContract,
	teamRosterHarness,
} from "./coordinator-team-roster-test-harness.js";

describe("SQLite Team roster storage", () => {
	const test = teamRosterHarness(async (use) => {
		const db = new Database(":memory:");
		try {
			initializeBaseSchema(db);
			await use({
				prefix: "sqlite-roster",
				...sqliteRosterBatch(db),
			});
		} finally {
			db.close();
		}
	});
	registerTeamRosterContract(test);
	registerTeamRosterCurrentChoicesTests(test);
});

const TEAM = { teamId: "team-old", groupId: "group-old" };
const rosterDefinitions = (db: Database.Database) =>
	db
		.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name IN (
	 'coordinator_teams', 'coordinator_team_members', 'coordinator_team_device_choices'
	) ORDER BY name`)
		.all();

function oldState(db: Database.Database) {
	const objects = db
		.prepare<[], { name: string; type: string; sql: string }>(`
		SELECT name, type, sql FROM sqlite_schema WHERE tbl_name NOT IN (
		 'coordinator_teams', 'coordinator_team_members', 'coordinator_team_device_choices'
		) ORDER BY name`)
		.all();
	const tables = objects.filter(({ type }) => type === "table");
	const rows = tables.map(({ name }) =>
		db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all(),
	);
	return { objects, rows };
}

function seedPredecessor(db: Database.Database): void {
	// Removing the empty roster tables yields the prior self-hosted schema.
	db.exec(`DROP TABLE IF EXISTS coordinator_team_device_choices;
		DROP TABLE IF EXISTS coordinator_team_members;
		DROP TABLE IF EXISTS coordinator_teams;
		INSERT INTO groups (group_id, created_at) VALUES ('group-old', 'then');
		INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
		 VALUES ('team-old', 'group-old', 'then', 'admin');
		INSERT INTO coordinator_scopes (scope_id, label, group_id, created_at, updated_at)
		 VALUES ('space-old', 'Space', 'group-old', 'then', 'then');
		INSERT INTO coordinator_scope_memberships (scope_id, device_id, group_id, updated_at)
		 VALUES ('space-old', 'device-old', 'group-old', 'then');`);
}

it("reopens a populated SQLite predecessor with the same empty roster schema as a fresh coordinator", async () => {
	const directory = mkdtempSync(join(tmpdir(), "coordinator-team-schema-"));
	const path = join(directory, "coordinator.sqlite");
	const predecessor = connectCoordinator(path);
	const fresh = connectCoordinator(":memory:");
	let upgraded: Database.Database | undefined;
	try {
		seedPredecessor(predecessor);
		const before = oldState(predecessor);
		predecessor.close();
		upgraded = connectCoordinator(path);

		expect(rosterDefinitions(upgraded)).toHaveLength(3);
		expect(rosterDefinitions(upgraded)).toEqual(rosterDefinitions(fresh));
		expect(oldState(upgraded)).toEqual(before);
		expect(await new TeamRosterOperations(sqliteRosterBatch(upgraded)).read(TEAM)).toBeNull();
	} finally {
		if (predecessor.open) predecessor.close();
		upgraded?.close();
		fresh.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each([
	["missing", ""],
	[
		"a table with the wrong definition",
		"CREATE TABLE coordinator_team_device_choices (team_id TEXT)",
	],
])(
	"reports unavailable for every roster operation with %s device choice storage",
	async (_name, replacement) => {
		const db = connectCoordinator(":memory:");
		try {
			db.exec("DROP TABLE coordinator_team_device_choices");
			if (replacement) db.exec(replacement);
			const store = new TeamRosterOperations(sqliteRosterBatch(db));
			const contents = {
				deviceMode: "person_all_devices",
				memberIdentityIds: [],
				deviceChoices: [],
			} as const;
			await expect(store.read(TEAM)).rejects.toThrow(/^team_roster_unavailable$/u);
			await expect(store.adopt(TEAM, contents, "device-old")).rejects.toThrow(
				/^team_roster_unavailable$/u,
			);
			await expect(store.edit(TEAM, 1, contents)).rejects.toThrow(/^team_roster_unavailable$/u);
		} finally {
			db.close();
		}
	},
);

it.each(["coordinator_teams", "coordinator_team_members", "coordinator_team_device_choices"])(
	"edits the stored roster when a temporary table is named %s",
	async (table) => {
		const db = connectCoordinator(":memory:");
		try {
			db.exec(`INSERT INTO groups (group_id, created_at) VALUES ('group-old', 'then');
			 INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
			  VALUES ('team-old', 'group-old', 'then', 'admin')`);
			const store = new TeamRosterOperations(sqliteRosterBatch(db));
			const contents = (identityId: string) => ({
				deviceMode: "person_all_devices" as const,
				memberIdentityIds: [identityId],
				deviceChoices: [
					{
						deviceId: `${identityId}-device`,
						ownershipBindingId: `${identityId}-binding`,
						keyFingerprint: "a".repeat(64),
						decision: "included" as const,
					},
				],
			});
			await store.adopt(TEAM, contents("before"), "device-old");
			db.exec(`CREATE TEMP TABLE ${table} AS SELECT * FROM main.${table} WHERE 0`);

			expect(await store.edit(TEAM, 1, contents("after"))).toBe(2);

			expect(await store.read(TEAM)).toMatchObject({ revision: 2, ...contents("after") });
		} finally {
			db.close();
		}
	},
);

it("ships the exact same additive DDL for SQLite, migration 0061 and the fresh Worker schema", () => {
	const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
	const migration = readFileSync(
		new URL(`migrations/${TEAM_ROSTER_MIGRATION_NAME}`, worker),
		"utf8",
	);
	const schema = readFileSync(new URL("schema.sql", worker), "utf8");
	expect(migration).toBe(TEAM_ROSTER_SCHEMA_SQL);
	expect(schema).toContain(`-- migration ${TEAM_ROSTER_MIGRATION_NAME}\n${TEAM_ROSTER_SCHEMA_SQL}`);
	const statements = migration.trim().split(";");
	expect(statements).toHaveLength(4);
	for (const statement of statements.slice(0, -1))
		expect(statement.trim()).toMatch(/^CREATE TABLE IF NOT EXISTS /u);
});
