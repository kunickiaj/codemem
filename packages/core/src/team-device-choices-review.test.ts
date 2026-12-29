import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	decideInTeam,
	giveOwner,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import {
	reviewTeamDeviceChoices,
	saveTeamDeviceChoices,
	type TeamChoiceContext,
} from "./team-device-choices.js";
import { listTeamReviewDevices } from "./team-device-review.js";
import {
	bindDevice,
	GROUP_ID,
	insertActor,
	quarantinedTeam,
} from "./team-recovery-test-fixtures.js";

/* This device's own review of a Team, which a save writes once the coordinator has the choice. */

const CONFIRMED = { adminDevicesUpgraded: true };
const include = (deviceId: string) => ({ deviceId, decision: "included" as const });

let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;
let context: TeamChoiceContext;

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const scope = "scope-engineering";
let team: { groupId: string; teamId: string };

/** This device reviewed the Team's devices and not `device-c`, which the roster leaves out. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-team-reviews-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	db = new Database(":memory:");
	await quarantinedTeam(db);
	const teamId = db.prepare("SELECT team_id FROM policy_teams").pluck().get() as string;
	db.exec("UPDATE policy_teams SET status = 'active', migration_state = 'completed'");
	db.exec("UPDATE project_recipients SET status = 'active', migration_state = 'completed'");
	bindDevice(db, "device-c", "identity-b");
	team = { groupId: GROUP_ID, teamId };
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP_ID,
		deviceIds: ["device-c"],
		spaces: { [scope]: [] },
	});
	coordinator.db
		.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')")
		.run(teamId, GROUP_ID);
	giveOwner(coordinator, "device-c", "identity-b");
	await decide("excluded");
	coordinator.db
		.prepare("INSERT INTO coordinator_space_audience_entries VALUES (?, 'team', ?, NULL, NULL)")
		.run(scope, teamId);
	context = { target: coordinator.target, db };
});

/** Another admin's choice for `device-c` on the coordinator. */
const decide = (decision: "included" | "excluded") =>
	storeRoster(coordinator, team, { people: ["identity-b"], choices: { "device-c": decision } });
const recorded = () => {
	const listing = listTeamReviewDevices(db, team.teamId);
	if (listing.state !== "listed") throw new Error(listing.error);
	return listing.devices.find((row) => row.deviceId === "device-c")?.decision;
};
const reviewInclude = () => reviewTeamDeviceChoices(context, team, [include("device-c")]);

it("previews an include without writing it, then writes it with the roster", async () => {
	const reviewed = await reviewInclude();
	expect(reviewed).toMatchObject({
		local: { reviews: [{ deviceId: "device-c", decision: "included" }] },
		refusedHere: [],
	});
	expect(recorded()).toBe("excluded");

	await saveTeamDeviceChoices(context, reviewed, CONFIRMED);

	expect(recorded()).toBe("included");
	expect(coordinator.membersOf(scope)).toEqual(["device-c"]);
});

it("records nothing before the coordinator has the include", async () => {
	db.prepare(
		`INSERT INTO scope_memberships(scope_id, device_id, updated_at) VALUES (?, ?, 'then')`,
	).run(scope, "device-c");
	const reviewed = await reviewInclude();
	expect(reviewed.localChanges).toEqual([{ deviceId: "device-c", scopeId: scope, now: "shared" }]);
	const seen: unknown[] = [];
	const answer = globalThis.fetch;
	vi.stubGlobal("fetch", (...request: Parameters<typeof fetch>) => {
		if (coordinator.membersOf(scope).length === 0) seen.push(recorded());
		return answer(...request);
	});

	await saveTeamDeviceChoices(context, reviewed, CONFIRMED);

	expect(seen.length).toBeGreaterThan(0);
	expect(new Set(seen)).toEqual(new Set(["excluded"]));
	expect(recorded()).toBe("included");
});

it("is saved also when this device can't record it", async () => {
	const reviewed = await reviewInclude();
	const answer = globalThis.fetch;
	vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
		const response = await answer(...request);
		db.exec("UPDATE policy_teams SET status = 'disabled'");
		return response;
	});

	await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).resolves.toEqual({
		state: "saved",
	});
});

/** Runs `meanwhile` after the coordinator has saved and before this device records it. */
const afterCommit = (meanwhile: () => unknown) => {
	const answer = globalThis.fetch;
	let isDone = false;
	vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
		const response = await answer(...request);
		const isCommit = String(request[0]).endsWith("/roster/reviewed-projects");
		if (isCommit && !isDone) {
			isDone = true;
			await meanwhile();
		}
		return response;
	});
};

it("records a newer exclusion in place of the saved include", async () => {
	const reviewed = await reviewInclude();
	afterCommit(() => decide("excluded"));

	await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).resolves.toEqual({
		state: "saved",
	});
	expect(recorded()).toBe("excluded");
});

it("records nothing when the roster isn't saved", async () => {
	const reviewed = await reviewInclude();
	// Somebody else saves the roster after the review.
	await decide("included");

	await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).rejects.toMatchObject({
		code: "roster_revision_conflict",
	});
	expect(recorded()).toBe("excluded");
});

it.each([
	["this device's cache has", true],
	["only the coordinator has", false],
])("doesn't add a person whose device would lose a Space that %s", async (_, isCached) => {
	insertActor(db, "identity-c");
	bindDevice(db, "device-d", "identity-c");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP_ID,
		deviceIds: ["device-c", "device-d"],
		spaces: { "scope-engineering": isCached ? [] : ["device-d"] },
	});
	const named = { ...team, deviceId: "device-c" };
	addTeam(coordinator, { ...named, scopeIds: [] });
	await decideInTeam(coordinator, named, "included");
	giveOwner(coordinator, "device-d", "identity-c");
	context = { target: coordinator.target, db };
	// It has this Space from somewhere else, and the Space holds the Team's Project.
	if (isCached)
		db.prepare(
			`INSERT INTO scope_memberships(scope_id, device_id, updated_at) VALUES (?, ?, 'then')`,
		).run("scope-engineering", "device-d");

	const reviewed = await reviewTeamDeviceChoices(context, team, [], {
		addIdentityId: "identity-c",
	});

	expect(reviewed.missingReviews).toEqual([{ scopeId: "scope-engineering", deviceId: "device-d" }]);
	await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).rejects.toMatchObject({
		code: "missing_review",
	});
	expect(
		db.prepare("SELECT 1 FROM policy_team_memberships WHERE identity_id = 'identity-c'").all(),
	).toEqual([]);
});

it("doesn't add a person whose device got a Space after the review", async () => {
	insertActor(db, "identity-c");
	bindDevice(db, "device-d", "identity-c");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP_ID,
		deviceIds: ["device-c", "device-d"],
		spaces: { "scope-engineering": ["device-d"] },
	});
	const access = (status: string) =>
		coordinator.db.prepare("UPDATE coordinator_scope_memberships SET status = ?").run(status);
	access("revoked");
	const named = { ...team, deviceId: "device-c" };
	addTeam(coordinator, { ...named, scopeIds: [] });
	await decideInTeam(coordinator, named, "included");
	giveOwner(coordinator, "device-d", "identity-c");
	context = { target: coordinator.target, db };
	const reviewed = await reviewTeamDeviceChoices(context, team, [], {
		addIdentityId: "identity-c",
	});
	expect(reviewed.missingReviews).toEqual([]);

	access("active");

	await expect(saveTeamDeviceChoices(context, reviewed, CONFIRMED)).rejects.toMatchObject({
		code: "missing_review",
	});
	expect(
		db.prepare("SELECT 1 FROM policy_team_memberships WHERE identity_id = 'identity-c'").all(),
	).toEqual([]);
});
