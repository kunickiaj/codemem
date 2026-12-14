import { expect, it } from "vitest";
import { type TeamRosterContents, TeamRosterOperations } from "./coordinator-team-roster.js";

/** Disposable tables only. The coordinator does not install this schema. */
export const TEAM_ROSTER_FIXTURE_DDL = [
	`CREATE TABLE IF NOT EXISTS coordinator_teams (
	 team_id TEXT PRIMARY KEY NOT NULL REFERENCES coordinator_team_group_bindings(team_id),
	 revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
	 device_mode TEXT NOT NULL CHECK (device_mode IN ('person_all_devices', 'reviewed_allowlist')),
	 adopted_by_device_id TEXT NOT NULL,
	 adopted_at TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS coordinator_team_members (
	 team_id TEXT NOT NULL REFERENCES coordinator_teams(team_id),
	 identity_id TEXT NOT NULL CHECK (length(trim(identity_id)) > 0 AND instr(identity_id, char(0)) = 0),
	 PRIMARY KEY (team_id, identity_id)
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS coordinator_team_device_choices (
	 team_id TEXT NOT NULL REFERENCES coordinator_teams(team_id),
	 device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0 AND instr(device_id, char(0)) = 0),
	 ownership_binding_id TEXT NOT NULL CHECK (length(trim(ownership_binding_id)) > 0 AND instr(ownership_binding_id, char(0)) = 0),
	 key_fingerprint TEXT NOT NULL CHECK (length(key_fingerprint) = 64
	  AND key_fingerprint NOT GLOB '*[^a-f0-9]*' AND instr(key_fingerprint, char(0)) = 0),
	 decision TEXT NOT NULL CHECK (decision IN ('included', 'excluded')),
	 PRIMARY KEY (team_id, device_id)
	) STRICT`,
] as const;

type Batch = ConstructorParameters<typeof TeamRosterOperations>[0];
type Statement = Parameters<Batch["batch"]>[0][number];

interface Fixture extends Batch {
	prefix: string;
}

export function teamRosterHarness(fixture: (use: (f: Fixture) => Promise<void>) => Promise<void>) {
	return it.extend<{ fixture: Fixture }>({
		fixture: async ({ task: _task }, use) => fixture(use),
	});
}

type Test = ReturnType<typeof teamRosterHarness>;
const ADOPTION_TIME = "2026-11-26T12:00:00.000Z";
const EMPTY: TeamRosterContents = {
	deviceMode: "person_all_devices",
	memberIdentityIds: [],
	deviceChoices: [],
};
const REVIEWED = {
	deviceMode: "reviewed_allowlist",
	memberIdentityIds: ["identity:a"],
	deviceChoices: [
		{
			deviceId: "device-a",
			ownershipBindingId: "binding-a",
			keyFingerprint: "a".repeat(64),
			decision: "included",
		},
	],
} as const satisfies TeamRosterContents;

function write(sql: string, ...values: string[]): Statement {
	return { sql, values };
}

async function world(fixture: Fixture) {
	const a = { groupId: `${fixture.prefix}-a`, teamId: `${fixture.prefix}-team-a` };
	const b = { groupId: `${fixture.prefix}-b`, teamId: `${fixture.prefix}-team-b` };
	const scopeId = `${fixture.prefix}-scope`;
	await fixture.batch([
		...TEAM_ROSTER_FIXTURE_DDL.map((sql) => write(sql)),
		...[a, b].flatMap(({ groupId, teamId }) => [
			write("INSERT INTO groups (group_id, created_at) VALUES (?, ?)", groupId, ADOPTION_TIME),
			write(
				`INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
				 VALUES (?, ?, ?, 'admin')`,
				teamId,
				groupId,
				ADOPTION_TIME,
			),
		]),
		write(
			`INSERT INTO coordinator_scopes (scope_id, label, group_id, created_at, updated_at)
			 VALUES (?, 'Space', ?, ?, ?)`,
			scopeId,
			a.groupId,
			ADOPTION_TIME,
			ADOPTION_TIME,
		),
		write(
			`INSERT INTO coordinator_scope_memberships (scope_id, device_id, group_id, updated_at)
			 VALUES (?, 'device-existing', ?, ?)`,
			scopeId,
			a.groupId,
			ADOPTION_TIME,
		),
	]);
	const existingState = () =>
		fixture
			.batch([
				{
					sql: "SELECT * FROM groups WHERE group_id IN (?, ?) ORDER BY group_id",
					values: [a.groupId, b.groupId],
					read: true,
				},
				{
					sql: "SELECT * FROM coordinator_team_group_bindings WHERE team_id IN (?, ?) ORDER BY team_id",
					values: [a.teamId, b.teamId],
					read: true,
				},
				{
					sql: "SELECT * FROM coordinator_scopes WHERE scope_id = ?",
					values: [scopeId],
					read: true,
				},
				{
					sql: "SELECT * FROM coordinator_scope_memberships WHERE scope_id = ? ORDER BY device_id",
					values: [scopeId],
					read: true,
				},
			])
			.then((results) => results.map((result) => (result as { results: unknown[] }).results));
	return {
		a,
		b,
		store: new TeamRosterOperations(fixture, () => Date.parse(ADOPTION_TIME)),
		existingState,
	};
}

function registerAdoptionTests(test: Test): void {
	test("distinguishes a missing roster from one adopted with no members or device choices", async ({
		fixture,
	}) => {
		const { a, store } = await world(fixture);

		expect(await store.read(a)).toBeNull();
		await expect(store.edit(a, 1, REVIEWED)).rejects.toThrow("team_roster_missing");
		await expect(store.adopt(a, EMPTY, "device-adopter")).resolves.toBe(1);

		expect(await store.read(a)).toEqual({
			...a,
			...EMPTY,
			revision: 1,
			adoptedByDeviceId: "device-adopter",
			adoptedAt: ADOPTION_TIME,
		});
	});

	test("will adopt only once and never imports a second device's copy", async ({ fixture }) => {
		const { a, store } = await world(fixture);
		await store.adopt(a, REVIEWED, "device-adopter");
		const before = await store.read(a);

		await expect(store.adopt(a, EMPTY, "device-other")).rejects.toThrow(
			"team_roster_already_adopted",
		);

		expect(await store.read(a)).toEqual(before);
	});

	test("requires an existing binding and isolates reads and writes by group", async ({
		fixture,
	}) => {
		const { a, b, store } = await world(fixture);
		const wrongGroup = { ...a, groupId: b.groupId };
		const unbound = { ...a, teamId: `${fixture.prefix}-unbound` };

		await expect(store.adopt(unbound, REVIEWED, "device-adopter")).rejects.toThrow(
			"team_roster_binding_missing",
		);
		await expect(store.adopt(wrongGroup, REVIEWED, "device-adopter")).rejects.toThrow(
			"team_roster_binding_missing",
		);
		expect(await store.read(a)).toBeNull();
		await store.adopt(a, REVIEWED, "device-adopter");
		await store.adopt(b, EMPTY, "device-other");
		const before = await store.read(a);
		const other = await store.read(b);

		expect(await store.read(wrongGroup)).toBeNull();
		await expect(store.edit(wrongGroup, 1, EMPTY)).rejects.toThrow("team_roster_binding_missing");

		expect(await store.read(a)).toEqual(before);
		expect(await store.read(b)).toEqual(other);
	});
}

function registerAdoptionRace(test: Test): void {
	test("lets only one concurrent adoption write its roster and adopter", async ({ fixture }) => {
		const { a, store } = await world(fixture);
		const other = new TeamRosterOperations(fixture, () => Date.parse(ADOPTION_TIME));
		const results = await Promise.allSettled([
			store.adopt(a, REVIEWED, "device-adopter"),
			other.adopt(a, EMPTY, "device-other"),
		]);

		expect(results.filter((result) => result.status === "fulfilled")).toEqual([
			{ status: "fulfilled", value: 1 },
		]);
		const loser = results.find((result) => result.status === "rejected");
		expect(String(loser?.reason)).toContain("team_roster_already_adopted");
		const firstWon = results[0].status === "fulfilled";
		expect(await store.read(a)).toEqual({
			...a,
			...(firstWon ? REVIEWED : EMPTY),
			revision: 1,
			adoptedByDeviceId: firstWon ? "device-adopter" : "device-other",
			adoptedAt: ADOPTION_TIME,
		});
	});
}

function registerEditTests(test: Test): void {
	test("lets one edit win at a revision and keeps its members, mode, choice pins and adoption metadata", async ({
		fixture,
	}) => {
		const { a, store } = await world(fixture);
		const other = new TeamRosterOperations(fixture);
		const before = await store.adopt(a, EMPTY, "device-adopter");
		const proposals: [TeamRosterContents, TeamRosterContents] = [
			REVIEWED,
			{ ...EMPTY, memberIdentityIds: ["identity:b"] },
		];

		const results = await Promise.allSettled([
			store.edit(a, before, proposals[0]),
			other.edit(a, before, proposals[1]),
		]);

		expect(results.filter((result) => result.status === "fulfilled")).toEqual([
			{ status: "fulfilled", value: 2 },
		]);
		const loser = results.find((result) => result.status === "rejected");
		expect(String(loser?.reason)).toContain("team_roster_revision_conflict");
		const winningProposal = results[0].status === "fulfilled" ? proposals[0] : proposals[1];
		expect(await store.read(a)).toEqual({
			...a,
			...winningProposal,
			revision: 2,
			adoptedByDeviceId: "device-adopter",
			adoptedAt: ADOPTION_TIME,
		});
	});

	test("replaces roster rows without changing the existing binding, scopes or memberships", async ({
		fixture,
	}) => {
		const { a, store, existingState } = await world(fixture);
		const before = await existingState();
		await store.adopt(a, REVIEWED, "device-adopter");
		expect(await store.read(a)).toMatchObject(REVIEWED);

		await expect(store.edit(a, 1, EMPTY)).resolves.toBe(2);

		expect(await store.read(a)).toEqual({
			...a,
			...EMPTY,
			revision: 2,
			adoptedByDeviceId: "device-adopter",
			adoptedAt: ADOPTION_TIME,
		});
		expect(await existingState()).toEqual(before);
	});
}

function registerRollbackTests(test: Test): void {
	test("rolls back first adoption when a member write fails", async ({ fixture }) => {
		const { a, store } = await world(fixture);
		const duplicateMember = { ...REVIEWED, memberIdentityIds: ["identity:x", "identity:x"] };

		await expect(store.adopt(a, duplicateMember, "device-adopter")).rejects.toThrow(
			/UNIQUE constraint/u,
		);

		expect(await store.read(a)).toBeNull();
		await expect(store.adopt(a, REVIEWED, "device-adopter")).resolves.toBe(1);
	});

	test("rolls back an edit when a choice write fails after replacing members", async ({
		fixture,
	}) => {
		const { a, store } = await world(fixture);
		await store.adopt(a, REVIEWED, "device-adopter");
		const before = await store.read(a);
		const invalidChoice: TeamRosterContents = {
			...EMPTY,
			memberIdentityIds: ["identity:y"],
			deviceChoices: [{ ...REVIEWED.deviceChoices[0], keyFingerprint: "" }],
		};

		await expect(store.edit(a, 1, invalidChoice)).rejects.toThrow(/CHECK constraint/u);

		expect(await store.read(a)).toEqual(before);
		await expect(store.edit(a, 1, EMPTY)).resolves.toBe(2);
	});
}

function registerWriteRejections(test: Test): void {
	test("rejects an edit that names a future revision without changing the roster", async ({
		fixture,
	}) => {
		const { a, store } = await world(fixture);
		await store.adopt(a, REVIEWED, "device-adopter");
		const before = await store.read(a);

		await expect(store.edit(a, 2, EMPTY)).rejects.toThrow("team_roster_revision_conflict");

		expect(await store.read(a)).toEqual(before);
	});

	test("rejects two choices for the same device, even with different pins", async ({ fixture }) => {
		const { a, store } = await world(fixture);
		await store.adopt(a, EMPTY, "device-adopter");
		const before = await store.read(a);
		const [choice] = REVIEWED.deviceChoices;

		await expect(
			store.edit(a, 1, {
				...REVIEWED,
				deviceChoices: [
					choice,
					{ ...choice, ownershipBindingId: "binding-b", keyFingerprint: "b".repeat(64) },
				],
			}),
		).rejects.toThrow(/UNIQUE constraint/u);

		expect(await store.read(a)).toEqual(before);
	});
}

function rosterWithAlteredResults(fixture: Fixture, alter: (results: unknown[]) => unknown[]) {
	return new TeamRosterOperations({
		batch: async (statements) => alter(await fixture.batch(statements)),
	});
}

function registerBatchResultChecks(test: Test): void {
	test("rejects a short read batch even when the returned header says no roster exists", async ({
		fixture,
	}) => {
		const { a } = await world(fixture);
		const store = rosterWithAlteredResults(fixture, (results) => results.slice(0, -1));

		await expect(store.read(a)).rejects.toThrow(/^team_roster_incomplete$/u);
	});

	test("rejects a short adoption batch even when it returned the final write result", async ({
		fixture,
	}) => {
		const { a } = await world(fixture);
		const store = rosterWithAlteredResults(fixture, (results) => results.slice(1));

		await expect(store.adopt(a, REVIEWED, "device-adopter")).rejects.toThrow(
			/^team_roster_incomplete$/u,
		);
	});

	test("rejects an edit batch with more results than statements", async ({ fixture }) => {
		const { a, store } = await world(fixture);
		await store.adopt(a, EMPTY, "device-adopter");
		const extra = rosterWithAlteredResults(fixture, (results) => [results[0], ...results]);

		await expect(extra.edit(a, 1, REVIEWED)).rejects.toThrow(/^team_roster_incomplete$/u);
	});
}

export function registerTeamRosterContract(test: Test): void {
	registerAdoptionTests(test);
	registerAdoptionRace(test);
	registerEditTests(test);
	registerRollbackTests(test);
	registerWriteRejections(test);
	registerBatchResultChecks(test);
}
