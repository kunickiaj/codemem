import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	giveOwner,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import {
	reviewTeamDeviceChoices,
	saveTeamDeviceChoices,
	type TeamChoiceContext,
} from "./team-device-choices.js";
import { bindDevice, insertActor } from "./team-recovery-test-fixtures.js";
import { initTestSchema } from "./test-utils.js";

const GROUP = "group-a";
const SPACE = "space-a";
const TEAM = { groupId: GROUP, teamId: "team-a" };
const NEW = "ada";
const CONFIRMED = { adminDevicesUpgraded: true };

let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;
let context: TeamChoiceContext;

/**
 * A Team of one person's `phone`, named by one Space, and Ada's `tablet` outside it. Reading the
 * Team makes `phone-person` known here, because the coordinator confirms the phone as theirs.
 */
async function setUp(deviceMode: "person_all_devices" | "reviewed_allowlist", own: string[]) {
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["phone", "tablet"],
		spaces: { [SPACE]: ["phone", ...own] },
	});
	addTeam(coordinator, { ...TEAM, deviceId: "phone", scopeIds: [SPACE] });
	giveOwner(coordinator, "tablet", NEW);
	await storeRoster(coordinator, TEAM, {
		deviceMode,
		people: ["phone-person"],
		choices: deviceMode === "reviewed_allowlist" ? { phone: "included" } : {},
	});
	context = { target: coordinator.target, db };
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-add-person-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	db = new Database(":memory:");
	initTestSchema(db);
	insertActor(db, NEW);
	db.prepare(
		`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision, migration_state,
		 idempotency_key, created_at, updated_at)
		 VALUES (?, 'Team', 'active', 'test', 'r', 'user_managed', 'k', 'then', 'then')`,
	).run(TEAM.teamId);
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const add = (...include: string[]) =>
	reviewTeamDeviceChoices(
		context,
		TEAM,
		include.map((deviceId) => ({ deviceId, decision: "included" as const })),
		{ addIdentityId: NEW },
	);
const localMembers = () =>
	db.prepare("SELECT identity_id FROM policy_team_memberships").pluck().all().sort();

it("previews who gains access, then adds the person and records them here", async () => {
	await setUp("person_all_devices", []);
	const reviewed = await add();
	expect(reviewed.roster?.preview.scopes).toMatchObject([{ gains: ["tablet"] }]);
	expect(localMembers()).toEqual(["phone-person"]);

	await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).resolves.toEqual({
		state: "saved",
	});

	expect(coordinator.membersOf(SPACE)).toEqual(["phone", "tablet"]);
	expect(localMembers()).toEqual([NEW, "phone-person"]);
});

it("names the devices that wait in a reviewed Team, and includes the chosen ones", async () => {
	await setUp("reviewed_allowlist", []);
	await expect(add()).resolves.toMatchObject({ waitingDeviceIds: ["tablet"] });

	await saveTeamDeviceChoices(context, await add("tablet"), CONFIRMED);
	expect(coordinator.membersOf(SPACE)).toEqual(["phone", "tablet"]);
});

it("doesn't end a device's own access for a missing review", async () => {
	await setUp("reviewed_allowlist", ["tablet"]);
	const reviewed = await add();
	expect(reviewed.missingReviews).toEqual([{ scopeId: SPACE, deviceId: "tablet" }]);
	await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).rejects.toMatchObject({
		code: "missing_review",
	});
	expect(coordinator.membersOf(SPACE)).toEqual(["phone", "tablet"]);
});

it("records nothing here when the coordinator saves nothing", async () => {
	await setUp("person_all_devices", []);
	const reviewed = await add();
	// Somebody else saves the roster after the review.
	await storeRoster(coordinator, TEAM, {
		deviceMode: "reviewed_allowlist",
		people: ["phone-person"],
	});

	await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).rejects.toThrow();
	expect(localMembers()).toEqual(["phone-person"]);
});

it("announces no record here for a person whose device the coordinator doesn't have as theirs", async () => {
	await setUp("reviewed_allowlist", []);
	expect((await add("tablet")).local.member).toBe(NEW);

	db.exec("UPDATE policy_teams SET device_eligibility_mode = 'reviewed_allowlist'");
	bindDevice(db, "spare", NEW);
	db.prepare(
		`INSERT INTO policy_team_device_decisions(team_id, device_id, decision, assignment_version,
		 provenance, revision, created_at, updated_at)
		 VALUES (?, 'spare', 'included', 1, 'test', 'r', 'then', 'then')`,
	).run(TEAM.teamId);
	const reviewed = await add("tablet");
	expect(reviewed.local.member).toBeNull();

	await saveTeamDeviceChoices(context, reviewed, CONFIRMED);
	expect(coordinator.membersOf(SPACE)).toEqual(["phone", "tablet"]);
	expect(localMembers()).toEqual(["phone-person"]);
});

it("can't add a removed person again", async () => {
	await setUp("person_all_devices", []);
	coordinator.db
		.prepare(
			`INSERT INTO coordinator_team_member_removals(group_id, team_id, identity_id, removed_at)
			 VALUES (?, ?, ?, 'then')`,
		)
		.run(GROUP, TEAM.teamId, NEW);
	await expect(add()).rejects.toMatchObject({ code: "person_removed" });
});

it("records the added person here although this device didn't know them", async () => {
	await setUp("person_all_devices", []);
	db.prepare("DELETE FROM actors WHERE actor_id = ?").run(NEW);

	await expect(saveTeamDeviceChoices(context, await add(), CONFIRMED)).resolves.toEqual({
		state: "saved",
	});
	expect(localMembers()).toEqual([NEW, "phone-person"]);
});

it("can't add a person whose removal only this device has", async () => {
	await setUp("person_all_devices", []);
	const reviewed = await add();
	db.prepare(
		`INSERT INTO policy_team_member_removal_enforcements(team_id, identity_id, enforced_at)
		 VALUES (?, ?, 'then')`,
	).run(TEAM.teamId, NEW);

	await expect(add()).rejects.toMatchObject({ code: "person_removed" });
	// The removal can also arrive between the review and the save.
	await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).rejects.toMatchObject({
		code: "person_removed",
	});
	expect(coordinator.membersOf(SPACE)).toEqual(["phone"]);
	expect(localMembers()).toEqual(["phone-person"]);
});
