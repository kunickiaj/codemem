import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	decideInTeam,
} from "./adopted-coordinator-test-fixture.js";
import { coordinatorReadTeamRosterAction } from "./coordinator-access-edit-client.js";
import {
	endsForGood,
	readTeamDevices,
	reviewTeamDeviceChoices,
	saveTeamDeviceChoices,
	type TeamChoiceContext,
	type TeamDeviceChoice,
	takeOutExcludedEntries,
} from "./team-device-choices.js";
import { initTestSchema } from "./test-utils.js";

const GROUP = "group-a";
const SPACE = "space-a";
const TEAM = { groupId: GROUP, teamId: "team-a" };
const inTeam = { ...TEAM, deviceId: "phone", moreDeviceIds: ["laptop"] };
const CONFIRMED = { adminDevicesUpgraded: true };

let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;
let context: TeamChoiceContext;

/** A Team of one person with `phone` and `laptop`, named by one Space. `spare` has no owner. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-team-choices-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	db = new Database(":memory:");
	initTestSchema(db);
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop", "phone", "spare"],
		spaces: { [SPACE]: ["laptop", "phone"] },
	});
	addTeam(coordinator, { ...inTeam, scopeIds: [SPACE] });
	// The Team, and not an entry of its own, gives each device the Space.
	coordinator.db.exec("DELETE FROM coordinator_space_audience_entries WHERE kind = 'device'");
	await decideInTeam(coordinator, inTeam);
	context = { target: coordinator.target, db };
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const review = (...choices: TeamDeviceChoice[]) => reviewTeamDeviceChoices(context, TEAM, choices);
const exclude = (deviceId: string) => ({ deviceId, decision: "excluded" as const });
const include = (deviceId: string) => ({ deviceId, decision: "included" as const });
const save = async (...choices: TeamDeviceChoice[]) =>
	saveTeamDeviceChoices(context, await review(...choices), CONFIRMED);
const states = async () =>
	Object.fromEntries(
		(await readTeamDevices(context, TEAM)).devices.map((row) => [row.deviceId, row.state]),
	);
/** This device's own record that it keeps the device out of the Space. */
const refuse = (deviceId: string) =>
	db
		.prepare(
			`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id,
			 device_id, generation, reason_code, created_at, updated_at)
			 VALUES ('project', ?, ?, 1, 'removed', 'then', 'then')`,
		)
		.run(SPACE, deviceId);

describe("a Team's devices in an adopted group", () => {
	it("lists each member's devices, and the devices that nobody owns", async () => {
		await expect(readTeamDevices(context, TEAM)).resolves.toMatchObject({
			deviceMode: "person_all_devices",
			withoutOwner: expect.arrayContaining(["spare"]),
		});
		expect(await states()).toEqual({ laptop: "included", phone: "included" });
	});

	it("previews an exclusion as a loss that can be undone, then saves it", async () => {
		const reviewed = await review(exclude("phone"));
		expect(reviewed.roster?.preview.scopes).toMatchObject([
			{ scopeId: SPACE, loses: ["phone"], lostAccess: [{ permanent: false }] },
		]);
		expect(coordinator.membersOf(SPACE)).toEqual(["laptop", "phone"]);

		await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).resolves.toEqual({
			state: "saved",
		});

		expect(coordinator.membersOf(SPACE)).toEqual(["laptop"]);
		expect(await states()).toEqual({ laptop: "included", phone: "excluded" });
	});

	it("says that including a device again doesn't bring its access back", async () => {
		await save(exclude("phone"));
		const reviewed = await review(include("phone"));
		expect(reviewed.roster?.preview.scopes).toMatchObject([{ gains: [], staysRemoved: ["phone"] }]);
	});

	it("keeps the other choices as they are", async () => {
		await save(exclude("phone"));
		await save(exclude("laptop"));
		expect(await states()).toEqual({ laptop: "excluded", phone: "excluded" });
	});

	it("saves nothing while this device refuses a device that would be included", async () => {
		await save(exclude("phone"));
		const before = await review(include("phone"));
		refuse("phone");

		expect((await review(include("phone"))).refusedHere).toMatchObject([
			{ deviceId: "phone", scopeId: SPACE },
		]);
		await expect(saveTeamDeviceChoices(context, before, CONFIRMED)).rejects.toMatchObject({
			code: "device_refused_here",
		});
		expect(await states()).toMatchObject({ phone: "excluded" });
	});

	it("saves nothing that was reviewed before another change", async () => {
		const reviewed = await review(exclude("phone"));
		await save(exclude("laptop"));
		await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).rejects.toMatchObject({
			code: "roster_revision_conflict",
		});
		expect(coordinator.membersOf(SPACE)).toEqual(["phone"]);
	});

	it.each([
		["device_chosen_twice", [exclude("phone"), include("phone")]],
		["device_not_in_team", [exclude("spare")]],
	])("refuses with %s", async (code, choices) => {
		await expect(review(...choices)).rejects.toMatchObject({ code });
	});

	it("shows an exclusion made for another key as in force, and replaces it on include", async () => {
		await save(exclude("phone"));
		coordinator.db.exec(
			`UPDATE coordinator_team_device_choices SET key_fingerprint = '${"0".repeat(64)}'
			 WHERE device_id = 'phone'`,
		);
		expect(await states()).toMatchObject({ phone: "excluded" });
		await save(include("phone"));
		expect(await states()).toMatchObject({ phone: "included" });
	});

	it("asks for a review again of an inclusion made for another key", async () => {
		await save(exclude("phone"));
		await save(include("phone"));
		coordinator.db.exec(
			`UPDATE coordinator_team_device_choices SET key_fingerprint = '${"0".repeat(64)}'
			 WHERE device_id = 'phone'`,
		);
		expect(await states()).toMatchObject({ phone: "not_reviewed" });
		await save(include("phone"));
		expect(await states()).toMatchObject({ phone: "included" });
	});

	it("leaves out the devices of a removed person", async () => {
		coordinator.db
			.prepare(
				`INSERT INTO coordinator_team_member_removals(group_id, team_id, identity_id, removed_at)
				 VALUES (?, ?, 'phone-person', 'then')`,
			)
			.run(GROUP, TEAM.teamId);
		expect(await states()).toEqual({});
		await expect(review(include("phone"))).rejects.toMatchObject({ code: "device_not_in_team" });
	});

	it("has nothing to save for a choice that is already made", async () => {
		await expect(review(include("phone"))).resolves.toMatchObject({
			roster: null,
			local: { member: null, reviews: [] },
			ownEntries: [],
		});
	});

	it("refuses a Team that isn't on the coordinator", async () => {
		const other = { groupId: GROUP, teamId: "team-b" };
		coordinator.db
			.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')")
			.run(other.teamId, GROUP);
		await expect(readTeamDevices(context, other)).rejects.toMatchObject({
			code: "team_without_roster",
		});
	});
});

it("offers to take out the excluded device's own entries, which keep its access", async () => {
	coordinator = await adoptedCoordinator({
		directory: mkdtempSync(join(directory, "own-")),
		groupId: GROUP,
		deviceIds: ["laptop", "phone"],
		spaces: { [SPACE]: ["laptop", "phone"] },
	});
	addTeam(coordinator, { ...inTeam, scopeIds: [] });
	await decideInTeam(coordinator, inTeam);
	context = { target: coordinator.target, db };

	const reviewed = await review(exclude("phone"));
	expect(reviewed.ownEntries).toMatchObject([
		{ deviceIds: ["phone"], entries: { spaces: [{ scopeId: SPACE }] } },
	]);
	await saveTeamDeviceChoices(context, reviewed, CONFIRMED);
	expect(coordinator.membersOf(SPACE)).toEqual(["laptop", "phone"]);

	const decisions = [{ scopeId: SPACE, deviceId: "phone", decision: "take_out" as const }];
	const other = { scopeId: "space-b", deviceId: "phone", decision: "take_out" as const };
	await expect(
		takeOutExcludedEntries(context, reviewed, [...decisions, other]),
	).rejects.toMatchObject({ code: "decisions_mismatch" });
	await expect(takeOutExcludedEntries(context, reviewed, decisions)).resolves.toMatchObject({
		complete: true,
		remaining: [],
	});
	expect(coordinator.membersOf(SPACE)).toEqual(["laptop"]);
});

it("removes the own entry that was approved in a Space that names the Team", async () => {
	coordinator = await adoptedCoordinator({
		directory: mkdtempSync(join(directory, "named-")),
		groupId: GROUP,
		deviceIds: ["laptop", "phone"],
		spaces: { [SPACE]: ["laptop", "phone"] },
	});
	addTeam(coordinator, { ...inTeam, scopeIds: [SPACE] });
	await decideInTeam(coordinator, inTeam);
	context = { target: coordinator.target, db };
	const reviewed = await review(exclude("phone"));
	await saveTeamDeviceChoices(context, reviewed, CONFIRMED);

	const decisions = [{ scopeId: SPACE, deviceId: "phone", decision: "take_out" as const }];
	await expect(takeOutExcludedEntries(context, reviewed, decisions)).resolves.toMatchObject({
		complete: true,
		remaining: [],
	});
	expect(coordinator.membersOf(SPACE)).toEqual(["laptop"]);
});

it("counts what the roster change takes reversibly as ending for good after an own removal", () => {
	const space = {
		scopeId: SPACE,
		becomesPermanent: ["spare"],
		devices: [{ deviceId: "phone" }],
	} as Parameters<typeof endsForGood>[0];
	const lost = (deviceId: string, permanent: boolean) => ({ deviceId, permanent });
	const lostAccess = [lost("laptop", false), lost("phone", false), lost("tablet", true)];
	const roster = { preview: { scopes: [{ scopeId: SPACE, lostAccess }] } };

	expect(endsForGood(space, roster as unknown as Parameters<typeof endsForGood>[1])).toEqual([
		"laptop",
		"spare",
	]);
});

it("doesn't end an unreviewed device's own access by including another one", async () => {
	coordinator = await adoptedCoordinator({
		directory: mkdtempSync(join(directory, "waiting-")),
		groupId: GROUP,
		deviceIds: ["laptop", "phone"],
		spaces: { [SPACE]: ["laptop", "phone"] },
	});
	addTeam(coordinator, { ...inTeam, scopeIds: [SPACE] });
	await decideInTeam(coordinator, inTeam);
	// Neither device is reviewed yet, and the Team now takes reviewed devices only.
	const view = await coordinatorReadTeamRosterAction(coordinator.target, TEAM);
	const contents = {
		deviceMode: "reviewed_allowlist" as const,
		memberIdentityIds: ["phone-person"],
		deviceChoices: [],
	};
	coordinator.db.exec("UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist'");
	context = { target: coordinator.target, db };
	expect(view.contents?.memberIdentityIds).toEqual(contents.memberIdentityIds);

	const one = await review(include("phone"));
	expect(one.missingReviews).toEqual([{ scopeId: SPACE, deviceId: "laptop" }]);
	await expect(saveTeamDeviceChoices(context, one, CONFIRMED)).rejects.toMatchObject({
		code: "missing_review",
	});
	expect(coordinator.membersOf(SPACE)).toEqual(["laptop", "phone"]);

	await save(include("phone"), include("laptop"));
	expect(coordinator.membersOf(SPACE)).toEqual(["laptop", "phone"]);
});
