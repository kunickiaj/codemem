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
	endsForGood,
	readTeamDevices,
	reviewTeamDeviceChoices,
	saveTeamDeviceChoices,
	type TeamChoiceContext,
	type TeamDeviceChoice,
	takeOutExcludedEntries,
} from "./team-device-choices.js";
import { listTeamReviewDevices } from "./team-device-review.js";
import { bindDevice, GROUP_ID, quarantinedTeam } from "./team-recovery-test-fixtures.js";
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
			unrecorded: [],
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

	it("has nothing to save for a choice that is already made", async () => {
		await expect(review(include("phone"))).resolves.toMatchObject({
			roster: null,
			localReviews: [],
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

describe("this device's own review of the Team", () => {
	const scope = "scope-engineering";
	let team: { groupId: string; teamId: string };

	/** This device reviewed the Team's devices and not `device-c`, which the roster leaves out. */
	beforeEach(async () => {
		db.close();
		db = new Database(":memory:");
		await quarantinedTeam(db);
		const teamId = db.prepare("SELECT team_id FROM policy_teams").pluck().get() as string;
		db.exec("UPDATE policy_teams SET status = 'active', migration_state = 'completed'");
		db.exec("UPDATE project_recipients SET status = 'active', migration_state = 'completed'");
		bindDevice(db, "device-c", "identity-b");
		team = { groupId: GROUP_ID, teamId };
		coordinator = await adoptedCoordinator({
			directory: mkdtempSync(join(directory, "local-")),
			groupId: GROUP_ID,
			deviceIds: ["device-c"],
			spaces: { [scope]: [] },
		});
		const named = { ...team, deviceId: "device-c" };
		addTeam(coordinator, { ...named, scopeIds: [] });
		await decideInTeam(coordinator, named, "excluded");
		coordinator.db
			.prepare("INSERT INTO coordinator_space_audience_entries VALUES (?, 'team', ?, NULL, NULL)")
			.run(scope, teamId);
		context = { target: coordinator.target, db };
	});

	const recorded = () => {
		const listing = listTeamReviewDevices(db, team.teamId);
		if (listing.state !== "listed") throw new Error(listing.error);
		return listing.devices.find((row) => row.deviceId === "device-c")?.decision;
	};
	const reviewInclude = () => reviewTeamDeviceChoices(context, team, [include("device-c")]);

	it("previews an include without writing it, then writes it with the roster", async () => {
		const reviewed = await reviewInclude();
		expect(reviewed).toMatchObject({
			localReviews: [{ deviceId: "device-c", decision: "included" }],
			refusedHere: [],
		});
		expect(recorded()).toBeNull();

		await saveTeamDeviceChoices(context, reviewed, CONFIRMED);

		expect(recorded()).toBe("included");
		expect(coordinator.membersOf(scope)).toEqual(["device-c"]);
	});

	it("records nothing before the coordinator has the include", async () => {
		db.prepare(
			`INSERT INTO scope_memberships(scope_id, device_id, updated_at) VALUES (?, ?, 'then')`,
		).run(scope, "device-c");
		const reviewed = await reviewInclude();
		expect(reviewed.localChanges).toEqual([
			{ deviceId: "device-c", scopeId: scope, now: "shared" },
		]);
		const seen: unknown[] = [];
		const answer = globalThis.fetch;
		vi.stubGlobal("fetch", (...request: Parameters<typeof fetch>) => {
			seen.push(recorded());
			return answer(...request);
		});

		await saveTeamDeviceChoices(context, reviewed, CONFIRMED);

		expect(seen.length).toBeGreaterThan(0);
		expect(seen.filter(Boolean)).toEqual([]);
		expect(recorded()).toBe("included");
	});

	it("reports a record that this device can't write after the save", async () => {
		const reviewed = await reviewInclude();
		const answer = globalThis.fetch;
		vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
			const response = await answer(...request);
			db.exec("UPDATE policy_teams SET status = 'disabled'");
			return response;
		});

		await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).resolves.toEqual({
			state: "saved",
			unrecorded: ["device-c"],
		});
	});

	it("records nothing when the roster isn't saved", async () => {
		const reviewed = await reviewInclude();
		// Somebody else saves the roster after the review.
		await decideInTeam(coordinator, { ...team, deviceId: "device-c" }, "included");

		await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).rejects.toMatchObject({
			code: "roster_revision_conflict",
		});
		expect(recorded()).toBeNull();
	});

	it("only writes the record when the roster already has the choice", async () => {
		await saveTeamDeviceChoices(context, await reviewInclude(), CONFIRMED);
		db.exec("DELETE FROM policy_team_device_decisions WHERE device_id = 'device-c'");

		const reviewed = await reviewInclude();
		expect(reviewed).toMatchObject({ roster: null, localReviews: [{ deviceId: "device-c" }] });
		await saveTeamDeviceChoices(context, reviewed, CONFIRMED);
		expect(recorded()).toBe("included");
	});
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
