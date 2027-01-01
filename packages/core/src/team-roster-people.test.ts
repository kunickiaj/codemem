import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
	giveOwner,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import type { TeamRosterAccessView } from "./coordinator-access-edit-client.js";
import { connect, type Database } from "./db.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";
import { linkTeamToCoordinatorGroup } from "./team-member-removal-test-fixtures.js";
import { keepTeamRoster, readTeamRoster } from "./team-roster-copy.js";

const GROUP = "group-a";
const PERSON = `identity-invited-${"5e".repeat(16)}`;

let directory: string;
let coordinator: AdoptedCoordinator;
let team: { groupId: string; teamId: string };
let db: Database;

const openStore = (name: string) => {
	const path = join(directory, name);
	db.prepare("VACUUM INTO ?").run(path);
	return connect(path);
};

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-roster-people-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["phone", "tablet"],
		spaces: {},
	});
	db = connect(coordinator.target.device.dbPath);
	const group = { coordinatorId: coordinator.target.remoteUrl, groupId: GROUP };
	team = { groupId: GROUP, teamId: linkTeamToCoordinatorGroup(db, { candidateId: "t", ...group }) };
	db.prepare(
		`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision, migration_state,
		 idempotency_key, device_eligibility_mode, created_at, updated_at)
		 VALUES (?, 'Team', 'active', 'test', 'r', 'user_managed', 'k', 'person_all_devices', 't', 't')`,
	).run(team.teamId);
	run(
		"INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')",
		team.teamId,
		GROUP,
	);
	for (const deviceId of ["phone", "tablet"]) giveOwner(coordinator, deviceId, PERSON);
	await storeRoster(coordinator, team, { people: [PERSON] });
	callPhone("Ada’s phone");
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const run = (sql: string, ...values: unknown[]) => coordinator.db.prepare(sql).run(...values);
const callPhone = (name: string | null) =>
	run("UPDATE enrolled_devices SET display_name = ? WHERE device_id = 'phone'", name);
const read = (on = db) => readTeamRoster({ db: on, target: coordinator.target }, team);
const people = (on = db) => on.prepare("SELECT actor_id, display_name FROM actors").raw().all();
const members = () =>
	db
		.prepare("SELECT identity_id FROM policy_team_memberships WHERE status = 'active'")
		.pluck()
		.all();
const nameOf = (id: string) =>
	db.prepare("SELECT display_name FROM actors WHERE actor_id = ?").pluck().get(id);

function addPerson(id: string, name: string, status = "active") {
	db.prepare("INSERT INTO actors VALUES (?, ?, 0, ?, NULL, 'then', 'then')").run(id, name, status);
}

it("records the coordinator's ID for the person, the same on each admin device", async () => {
	const other = openStore("other.sqlite");
	try {
		await read();
		await read(other);

		expect(people()).toEqual([[PERSON, "Ada’s phone (5e5e5e5e)"]]);
		expect(people(other)).toEqual(people());
		expect(members()).toEqual([PERSON]);
	} finally {
		other.close();
	}
});

it.each([
	["a line break and hidden characters", "Ada\n\u200Bphone\u2060\u0000", "Ada phone"],
	["characters that turn the text around", "\u202EAda\u2066 phone\u200F\u061C", "Ada phone"],
	["hundreds of characters", "x".repeat(500), "x".repeat(80)],
	["letters of two code units", "𝔸".repeat(200), "A".repeat(80)],
	["an ID of somebody else behind it", "Ada (0123abcd)", "Ada (0123abcd)"],
	["nothing", null, "Team member"],
	["only hidden characters", "\u200B\u2060\u202E\n", "Team member"],
	["only invisible letters", "\u3164\u115F", "Team member"],
	["only marks", "...", "Team member"],
	["an ID", "identity-invited-5e5e5e5e", "Team member"],
])("ends in the person's own ID when the device's name is %s", async (_, deviceName, name) => {
	callPhone(deviceName);

	await read();

	expect(nameOf(PERSON)).toBe(`${name} (5e5e5e5e)`);
});

it("prefers the name of a device that is still on", async () => {
	run("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'phone'");
	run("UPDATE enrolled_devices SET display_name = 'Ada’s tablet' WHERE device_id = 'tablet'");

	await read();

	expect(nameOf(PERSON)).toBe("Ada’s tablet (5e5e5e5e)");
});

it("tells them apart from somebody here with the same name, whom it leaves alone", async () => {
	addPerson("somebody", "Ada’s phone");

	await read();

	expect(people()).toEqual([
		["somebody", "Ada’s phone"],
		[PERSON, "Ada’s phone (5e5e5e5e)"],
	]);
});

it("shows more of the ID when that of somebody here starts the same way", async () => {
	addPerson("local:5e5e5e5e-laptop", "Ada");
	await read();
	expect(nameOf(PERSON)).toBe("Ada’s phone (5e5e5e5e5)");
});

it("doesn't put the ID back once an admin gave them a name", async () => {
	await read();
	db.prepare("UPDATE actors SET display_name = 'Ada' WHERE actor_id = ?").run(PERSON);
	callPhone("Another name");

	await read();

	expect(people()).toEqual([[PERSON, "Ada"]]);
});

it.each(["active", "deactivated", "pending"])(
	"leaves a record that is %s as it is",
	async (status) => {
		addPerson(PERSON, "Named by an admin", status);
		const before = db.prepare("SELECT * FROM actors").all();

		await read();

		expect(db.prepare("SELECT * FROM actors").all()).toEqual(before);
	},
);

it("waits while no device is confirmed as theirs", async () => {
	// The coordinator never ends an ownership record, so this removes what keeps it from that.
	const triggers = `SELECT name FROM sqlite_master WHERE type = 'trigger'
		AND tbl_name = 'coordinator_device_ownership_bindings'`;
	for (const name of coordinator.db.prepare(triggers).pluck().all()) run(`DROP TRIGGER ${name}`);
	run("DELETE FROM coordinator_device_ownership_bindings");

	await read();

	expect(people()).toEqual([]);
	expect(members()).toEqual([]);
});

/** Calls `change` when the coordinator has answered about the Team, and not about the names yet. */
function betweenAnswers(change: () => void) {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (/\/v1\/admin\/devices/u.test(url)) change();
		return (await send?.(url, init)) as Response;
	});
}

const recordRemoval = () =>
	applyTeamMemberRemovals(db, {
		coordinatorId: coordinator.target.remoteUrl,
		groupId: GROUP,
		removals: [
			{
				group_id: GROUP,
				team_id: team.teamId,
				identity_id: PERSON,
				removal_seq: 1,
				removed_at: "then",
				removed_by_device_id: null,
			},
		],
		now: "then",
	});

it.each([
	["doesn't have", "DELETE FROM policy_teams"],
	["has archived", "UPDATE policy_teams SET status = 'archived'"],
])("records nobody of a Team that this device %s, and asks for no names", async (_, change) => {
	db.exec(change);
	coordinator.fetch.mockClear();

	const view = await read();

	expect(view.contents?.memberIdentityIds).toEqual([PERSON]);
	expect(people()).toEqual([]);
	expect(coordinator.fetch).toHaveBeenCalledTimes(1);
});

it("doesn't bring somebody back whom this device has as removed", async () => {
	recordRemoval();

	await read();

	expect(people()).toEqual([]);
});

it("doesn't bring somebody back whom the coordinator has as removed", async () => {
	run(
		`INSERT INTO coordinator_team_member_removals(group_id, team_id, identity_id, removed_at)
		 VALUES (?, ?, ?, 'then')`,
		GROUP,
		team.teamId,
		PERSON,
	);

	const view = await read();

	expect(view.contents?.memberIdentityIds).toContain(PERSON);
	expect(view.removedIdentityIds).toEqual([PERSON]);
	expect(people()).toEqual([]);
});

it.each([
	["this device removed", recordRemoval],
	[
		"another answer has as removed",
		(view: TeamRosterAccessView) =>
			keepTeamRoster(
				{ db, target: coordinator.target },
				{ view: { ...view, removedIdentityIds: [PERSON] }, readAt: new Date().toISOString() },
			),
	],
	[
		"a newer answer doesn't have any more",
		(view: TeamRosterAccessView) =>
			keepTeamRoster(
				{ db, target: coordinator.target },
				{
					view: {
						...view,
						revision: view.revision + 1,
						contents: view.contents && { ...view.contents, memberIdentityIds: [] },
					},
					readAt: new Date().toISOString(),
				},
			),
	],
])("doesn't record somebody whom %s before the names arrived", async (_, change) => {
	const other = openStore("other.sqlite");
	const view = await read(other);
	other.close();
	let changes = 0;
	betweenAnswers(() => {
		changes += 1;
		change(view);
	});

	await read();

	expect(changes).toBe(1);
	expect(people()).toEqual([]);
	expect(members()).toEqual([]);
});

it("waits for the next turn when the coordinator doesn't say the names", async () => {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) =>
		/\/v1\/admin\/devices/u.test(url)
			? Response.json({ error: "unavailable" }, { status: 503 })
			: ((await send?.(url, init)) as Response),
	);
	await expect(read()).resolves.toMatchObject({ teamId: team.teamId });
	expect(people()).toEqual([]);

	if (send) coordinator.fetch.mockImplementation(send);
	await read();
	expect(people()).toEqual([[PERSON, "Ada’s phone (5e5e5e5e)"]]);
});

it("asks for the names only when there is somebody new", async () => {
	await read();
	coordinator.fetch.mockClear();

	await read();

	expect(coordinator.fetch).toHaveBeenCalledTimes(1);
});
