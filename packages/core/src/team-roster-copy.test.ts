import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	giveOwner,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import { rememberAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import { connect, type Database } from "./db.js";
import { reviewSpaceAccess, saveSpaceAccess } from "./space-access-edit.js";
import { reviewTeamDeviceChoices, saveTeamDeviceChoices } from "./team-device-choices.js";
import { commitTeamMemberRemoval, previewTeamMemberRemoval } from "./team-member-removal-review.js";
import { linkTeamToCoordinatorGroup } from "./team-member-removal-test-fixtures.js";
import { bindDevice, insertActor } from "./team-recovery-test-fixtures.js";
import {
	keepTeamRoster,
	readTeamRoster,
	readTeamRosterCopy,
	refreshDueTeamRosters,
	type TeamRosterContext,
} from "./team-roster-copy.js";

const GROUP = "group-a";
const SPACE = "space-a";
const CONFIRMED = { adminDevicesUpgraded: true };
const LATER = () => new Date(Date.now() + 120_000);

let directory: string;
let coordinator: AdoptedCoordinator;
let team: { groupId: string; teamId: string };
/** Two admin devices' stores. Both know the Team, Ada, and her tablet. */
let first: Database;
let second: Database;

function knowTeam(db: Database) {
	const { remoteUrl } = coordinator.target;
	const group = { coordinatorId: remoteUrl, groupId: GROUP };
	const teamId = linkTeamToCoordinatorGroup(db, { candidateId: "team-a", ...group });
	rememberAdoptedCoordinatorGroup(db, { coordinatorUrl: remoteUrl, groupId: GROUP });
	db.prepare(
		`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision, migration_state,
		 idempotency_key, device_eligibility_mode, created_at, updated_at)
		 VALUES (?, 'Team', 'active', 'test', 'r', 'user_managed', 'k', 'reviewed_allowlist', 'then', 'then')`,
	).run(teamId);
	insertActor(db, "ada");
	bindDevice(db, "tablet", "ada");
	return teamId;
}

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-roster-copy-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["phone", "tablet"],
		spaces: { [SPACE]: ["phone"] },
	});
	first = connect(coordinator.target.device.dbPath);
	const other = join(directory, "second.sqlite");
	first.prepare("VACUUM INTO ?").run(other);
	second = connect(other);
	team = { groupId: GROUP, teamId: knowTeam(first) };
	knowTeam(second);
	addTeam(coordinator, { ...team, deviceId: "phone", scopeIds: [] });
	giveOwner(coordinator, "tablet", "ada");
	await storeRoster(coordinator, team, {
		deviceMode: "reviewed_allowlist",
		people: ["phone-person"],
	});
});

afterEach(() => {
	first.close();
	second.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const on = (db: Database): TeamRosterContext => ({ target: coordinator.target, db });
const copyOf = (db: Database) => readTeamRosterCopy(db, coordinator.target.remoteUrl, team)?.view;
const turn = (db: Database, now?: Date) => refreshDueTeamRosters(on(db), [GROUP], now);
const members = (db: Database) =>
	db.prepare("SELECT identity_id FROM policy_team_memberships").pluck().all();
const choices = (db: Database) =>
	db.prepare("SELECT device_id, decision FROM policy_team_device_decisions").raw().all();
const fileOf = (db: Database) => `${db.name}.team-rosters.json`;

function knowAnotherTeam(db: Database) {
	const group = { coordinatorId: coordinator.target.remoteUrl, groupId: GROUP };
	db.prepare(
		`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision,
		 migration_state, idempotency_key, created_at, updated_at)
		 VALUES (?, 'Other', 'active', 'test', 'r', 'user_managed', 'other', 'then', 'then')`,
	).run(linkTeamToCoordinatorGroup(db, { candidateId: "team-b", ...group }));
}

/** An admin adds Ada with her tablet on this device. */
async function addAda(db: Database) {
	const include = [{ deviceId: "tablet", decision: "included" as const }];
	const reviewed = await reviewTeamDeviceChoices(on(db), team, include, { addIdentityId: "ada" });
	await saveTeamDeviceChoices(on(db), reviewed, CONFIRMED);
}

/** An admin includes or excludes Ada's tablet on this device. */
async function decide(db: Database, decision: "included" | "excluded") {
	const choice = [{ deviceId: "tablet", decision }];
	const reviewed = await reviewTeamDeviceChoices(on(db), team, choice);
	await saveTeamDeviceChoices(on(db), reviewed, CONFIRMED);
}

const remove = (identityId: string) =>
	coordinator.db
		.prepare(
			`INSERT INTO coordinator_team_member_removals(group_id, team_id, identity_id, removed_at)
			 VALUES (?, ?, ?, 'then')`,
		)
		.run(GROUP, team.teamId, identityId);

it("brings a person and a device choice to another admin device on its own", async () => {
	await addAda(first);
	expect(members(second)).toEqual([]);

	await turn(second);

	expect(members(second)).toEqual(["ada"]);
	expect(choices(second)).toEqual([["tablet", "included"]]);
	expect(copyOf(second)).toEqual(copyOf(first));
	expect(copyOf(second)?.contents?.memberIdentityIds).toContain("ada");
});

it("has a Space that starts or stops naming the Team right after the save", async () => {
	const phone = { deviceId: "phone", decision: "included" as const };
	const included = await reviewTeamDeviceChoices(on(first), team, [phone]);
	await saveTeamDeviceChoices(on(first), included, CONFIRMED);
	const change = { groupId: GROUP, scopeId: SPACE, addDeviceIds: [], removeDeviceIds: [] };
	const save = async (teams: object) =>
		saveSpaceAccess(
			on(first),
			await reviewSpaceAccess(on(first), [{ ...change, ...teams }]),
			CONFIRMED,
		);

	await save({ addTeamIds: [team.teamId] });
	expect(copyOf(first)?.scopeIds).toEqual([SPACE]);

	await save({ removeTeamIds: [team.teamId] });
	expect(copyOf(first)?.scopeIds).toEqual([]);
});

it("has a person's removal right after it, and another device on its next turn", async () => {
	await addAda(first);
	await turn(second);
	const { remoteUrl, adminSecret, device } = coordinator.target;
	const { deviceId, ...signer } = device;
	const context = {
		coordinator: { remoteUrl, adminSecret, groupIds: [GROUP] },
		localIdentityId: "me",
		localDeviceId: deviceId,
		signer,
	};
	const ada = { teamId: team.teamId, identityId: "ada" };
	const preview = await previewTeamMemberRemoval(first, ada, context);
	if (preview.state !== "ready") throw new Error(preview.error);

	const { expectedDigest } = preview;
	const input = { ...ada, expectedDigest, revokeInvitationIds: [] };
	await expect(commitTeamMemberRemoval(first, input, context)).resolves.toMatchObject({
		state: "removed",
	});

	expect(copyOf(first)?.removedIdentityIds).toEqual(["ada"]);
	await turn(second, LATER());
	expect(copyOf(second)?.removedIdentityIds).toEqual(["ada"]);
});

it("doesn't replace a newer revision, or a later answer about the same one", async () => {
	await addAda(first);
	await decide(first, "excluded");
	const older = await readTeamRoster(on(first), team);
	await decide(first, "included");
	const newer = copyOf(first);
	if (!newer) throw new Error("no copy");

	keepTeamRoster(on(first), { view: older, readAt: new Date().toISOString() });
	keepTeamRoster(on(first), {
		view: { ...newer, scopeIds: ["late"] },
		readAt: "2026-01-01T00:00:00.000Z",
	});

	expect(copyOf(first)).toEqual(newer);
	expect(choices(first)).toEqual([["tablet", "included"]]);
});

it("replaces a copy whose time is ahead of the clock", async () => {
	const view = await readTeamRoster(on(first), team);
	keepTeamRoster(on(first), {
		view: { ...view, scopeIds: ["old"] },
		readAt: "2999-01-01T00:00:00.000Z",
	});
	expect(copyOf(first)?.scopeIds).toEqual(["old"]);

	await turn(first);

	expect(copyOf(first)?.scopeIds).toEqual([]);
});

it("replaces a choice that was recorded ahead of the clock", async () => {
	await addAda(first);
	await turn(second);
	second.exec(
		"UPDATE policy_team_device_decisions SET decision = 'excluded', updated_at = '2999-01-01'",
	);

	await turn(second, LATER());

	expect(choices(second)).toEqual([["tablet", "included"]]);
});

it("keeps a removal that it read once, and doesn't record the person again", async () => {
	remove("ada");
	const view = await readTeamRoster(on(first), team);
	expect(view.removedIdentityIds).toEqual(["ada"]);

	keepTeamRoster(on(first), {
		view: {
			...view,
			revision: view.revision + 1,
			removedIdentityIds: [],
			contents: view.contents && { ...view.contents, memberIdentityIds: ["ada"] },
		},
		readAt: new Date().toISOString(),
	});

	expect(copyOf(first)?.removedIdentityIds).toEqual(["ada"]);
	expect(members(first)).toEqual([]);
});

it("takes over an exclusion, and no inclusion for a device of another person here", async () => {
	insertActor(second, "bob");
	await addAda(first);
	second.exec("UPDATE identity_devices SET identity_id = 'bob' WHERE device_id = 'tablet'");
	second
		.prepare(
			`INSERT INTO policy_team_memberships(team_id, identity_id, role, status, provenance, revision,
			 migration_state, idempotency_key, created_at, updated_at)
			 VALUES (?, 'bob', 'member', 'reviewed_active', 'test', 'r', 'user_managed', 'b', 'then', 'then')`,
		)
		.run(team.teamId);

	await turn(second);
	expect(choices(second)).toEqual([]);

	await decide(first, "excluded");
	await turn(second, LATER());
	expect(choices(second)).toEqual([["tablet", "excluded"]]);
});

it("doesn't undo a choice that was recorded after it asked, also without the file", async () => {
	await addAda(first);
	await turn(second);
	const asked = new Date(Date.now() - 1000).toISOString();
	const older = await readTeamRoster(on(second), team);
	await decide(second, "excluded");
	rmSync(fileOf(second));

	keepTeamRoster(on(second), { view: older, readAt: asked });

	expect(choices(second)).toEqual([["tablet", "excluded"]]);
});

it("records the roster when the file can't be written", async () => {
	await addAda(first);
	mkdirSync(fileOf(second));

	await turn(second);

	expect(choices(second)).toEqual([["tablet", "included"]]);
});

it("keeps a removal from an answer that is otherwise too old", async () => {
	const asked = new Date(Date.now() - 1000).toISOString();
	const view = await readTeamRoster(on(first), team);

	keepTeamRoster(on(first), { view: { ...view, removedIdentityIds: ["ada"] }, readAt: asked });

	expect(copyOf(first)).toEqual({ ...view, removedIdentityIds: ["ada"] });
});

it.each([
	["in another group", "UPDATE legacy_team_setup_drafts SET group_id = 'group-b'"],
	[
		"in two groups",
		`INSERT INTO policy_team_coordinator_links
		 SELECT team_id, 'https://other.invalid', 'group-b', 'team_create', 'then' FROM policy_teams`,
	],
])("records nothing in a Team that this device has %s", async (_, change) => {
	await addAda(first);
	second.exec(change);

	await readTeamRoster(on(second), team);

	expect(members(second)).toEqual([]);
	expect(choices(second)).toEqual([]);
});

it("still has the other Teams next to one without a roster, or with a broken entry", async () => {
	const view = await readTeamRoster(on(first), team);
	const readAt = new Date().toISOString();
	keepTeamRoster(on(first), { view: { ...view, teamId: "team-b", contents: null }, readAt });
	expect(copyOf(first)).toEqual(view);

	const file = readFileSync(fileOf(first), "utf8");
	writeFileSync(fileOf(first), file.replace('"teams":[', '"teams":[{},'));
	expect(copyOf(first)).toEqual(view);
});

it("keeps the file for this user only", async () => {
	await readTeamRoster(on(first), team);
	expect(statSync(fileOf(first)).mode & 0o777).toBe(0o600);
});

it.each([
	["another coordinator", (file: string) => file.replace("coordinator.invalid", "other.invalid")],
	["another device", (file: string) => file.replace(/"deviceId":"[^"]+"/, '"deviceId":"other"')],
	["a view without its lists", (file: string) => file.replace('"removedIdentityIds"', '"gone"')],
	["a broken file", () => "{"],
])("has no copy with %s", async (_, change) => {
	await readTeamRoster(on(first), team);
	expect(copyOf(first)).toBeDefined();

	writeFileSync(fileOf(first), change(readFileSync(fileOf(first), "utf8")));

	expect(copyOf(first)).toBeUndefined();
});

it("asks again on the next turn, and not right after a read", async () => {
	await turn(first);
	coordinator.fetch.mockClear();

	await turn(first);
	expect(coordinator.fetch).not.toHaveBeenCalled();

	await turn(first, LATER());
	expect(coordinator.fetch).toHaveBeenCalledTimes(1);
});

it("asks nothing about a Team of another group", async () => {
	const group = { coordinatorId: coordinator.target.remoteUrl, groupId: "group-b" };
	const elsewhere = linkTeamToCoordinatorGroup(first, { candidateId: "team-b", ...group });
	first.prepare("UPDATE policy_teams SET team_id = ?").run(elsewhere);
	coordinator.fetch.mockClear();

	await turn(first);

	expect(coordinator.fetch).not.toHaveBeenCalled();
});

it("asks nothing about a group that it hasn't seen as adopted", async () => {
	first.exec("DELETE FROM adopted_coordinator_groups");
	coordinator.fetch.mockClear();

	await turn(first);

	expect(coordinator.fetch).not.toHaveBeenCalled();
	expect(existsSync(fileOf(first))).toBe(false);
});

it("leaves the other Teams for the next turn when the coordinator is slow", async () => {
	knowAnotherTeam(first);
	const start = Date.now();
	coordinator.fetch.mockReset().mockImplementation(async () => {
		vi.spyOn(Date, "now").mockReturnValue(start + 60_000);
		return new Response("{}", { status: 503 });
	});

	await turn(first);

	expect(coordinator.fetch).toHaveBeenCalledTimes(1);
});

it("keeps the copy when the coordinator doesn't answer, and stops asking in that turn", async () => {
	await turn(first);
	const kept = copyOf(first);
	knowAnotherTeam(first);
	coordinator.fetch.mockReset().mockRejectedValue(new Error("offline"));

	await turn(first, LATER());

	expect(coordinator.fetch).toHaveBeenCalledTimes(1);
	expect(copyOf(first)).toEqual(kept);
});
