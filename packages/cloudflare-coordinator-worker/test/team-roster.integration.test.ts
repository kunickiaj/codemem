import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
	parseTeamRosterRequest,
	TEAM_ROSTER_MAX_BODY_BYTES,
	TEAM_ROSTER_MAX_DEVICE_CHOICES,
	TEAM_ROSTER_MAX_MEMBERS,
} from "../../core/src/coordinator-team-roster-input.js";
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
});

function fullAdoptionBody() {
	// Three-byte characters have the highest UTF-8 cost per UTF-16 unit allowed in an ID.
	const largeId = (index: number, units = 256) => String.fromCharCode(0x4e00 + index).repeat(units);
	const json = JSON.stringify({
		team_id: largeId(0),
		group_id: largeId(1),
		expected_revision: null,
		dry_run: false,
		device_mode: "person_all_devices",
		// Keep both lists full. Maximum-width member IDs as well would exceed the body cap.
		member_identity_ids: Array.from({ length: TEAM_ROSTER_MAX_MEMBERS }, (_, i) =>
			largeId(2 + i, 64),
		),
		device_choices: Array.from({ length: TEAM_ROSTER_MAX_DEVICE_CHOICES }, (_, i) => ({
			device_id: largeId(2 + TEAM_ROSTER_MAX_MEMBERS + i),
			ownership_binding_id: largeId(
				2 + TEAM_ROSTER_MAX_MEMBERS + TEAM_ROSTER_MAX_DEVICE_CHOICES + i,
			),
			key_fingerprint: "a".repeat(64),
			decision: "excluded",
		})),
	});
	const encoder = new TextEncoder();
	const padding = TEAM_ROSTER_MAX_BODY_BYTES - encoder.encode(json).byteLength;
	return encoder.encode(json + " ".repeat(padding));
}

it("stores a maximum-size proposal in local D1 within the bind limit", async () => {
	const db = env.COORDINATOR_DB;
	const body = fullAdoptionBody();
	expect(body.byteLength).toBe(TEAM_ROSTER_MAX_BODY_BYTES);
	const parsed = parseTeamRosterRequest(body);
	if (!parsed.ok) throw new Error(`maximum-size fixture rejected: ${parsed.error}`);
	const { target, contents } = parsed.input;
	await db.batch([
		db.prepare("INSERT INTO groups (group_id, created_at) VALUES (?, 'then')").bind(target.groupId),
		db.prepare(`INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
		 VALUES (?, ?, 'then', 'admin')`).bind(target.teamId, target.groupId),
	]);
	const native = d1Batch(db);
	const store = new TeamRosterOperations({
		batch(statements) {
			for (const { values } of statements) expect(values.length).toBeLessThanOrEqual(100);
			return native.batch(statements);
		},
	});

	// This is a storage-only check. It deliberately supplies no grant or owner evidence.
	await expect(store.adopt(target, contents, "test-device")).resolves.toBe(1);
	expect(await store.read(target)).toMatchObject(contents);
});

it("parses a numeric edit revision in the native D1 worker runtime", () => {
	const body = `{
		"team_id": "team-edit",
		"group_id": "group-edit",
		"expected_revision": 1e0,
		"dry_run": false,
		"device_mode": "reviewed_allowlist",
		"member_identity_ids": [],
		"device_choices": []
	}`;

	expect(parseTeamRosterRequest(new TextEncoder().encode(body))).toMatchObject({
		ok: true,
		input: { expectedRevision: 1 },
	});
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
