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
import {
	readTeamDevices,
	reviewTeamDeviceChoices,
	saveTeamDeviceChoices,
	type TeamChoiceContext,
	type TeamDeviceChoice,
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
		expect(reviewed.preview.scopes).toMatchObject([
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
		expect(reviewed.preview.scopes).toMatchObject([{ gains: [], staysRemoved: ["phone"] }]);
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
		["nothing_to_change", [include("phone")]],
		["device_chosen_twice", [exclude("phone"), include("phone")]],
		["device_not_in_team", [exclude("spare")]],
	])("refuses with %s", async (code, choices) => {
		await expect(review(...choices)).rejects.toMatchObject({ code });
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
