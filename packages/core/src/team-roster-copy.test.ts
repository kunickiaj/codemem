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
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	giveOwner,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import type { TeamRosterAccessView } from "./coordinator-access-edit-client.js";
import { rememberAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import { connect, type Database } from "./db.js";
import { deterministicPolicyTeamId } from "./recipient-policy-identifiers.js";
import { isScopeDeviceAdmissionRefused } from "./scope-device-admission.js";
import { reviewSpaceAccess, saveSpaceAccess } from "./space-access-edit.js";
import { reviewTeamDeviceChoices, saveTeamDeviceChoices } from "./team-device-choices.js";
import { readTeamDeviceEligibility } from "./team-device-eligibility-read.js";
import { recordTeamMember } from "./team-member-record.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";
import { commitTeamMemberRemoval, previewTeamMemberRemoval } from "./team-member-removal-review.js";
import { linkTeamToCoordinatorGroup } from "./team-member-removal-test-fixtures.js";
import { bindDevice, insertActor, insertScope } from "./team-recovery-test-fixtures.js";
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

	expect(members(second)).toEqual(["ada", "phone-person"]);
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
	expect(members(first)).toEqual(["phone-person"]);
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

/** The roster as Ada's tablet goes in, out, in and out again. Each step is a new revision. */
const HISTORY = ["included", "excluded", "included", "excluded"] as const;

async function readHistory() {
	await addAda(first);
	const views = [await readTeamRoster(on(first), team)];
	for (const decision of HISTORY.slice(1)) {
		await decide(first, decision);
		views.push(await readTeamRoster(on(first), team));
	}
	return views;
}

let history: ReturnType<typeof readHistory> | undefined;
// The fixed seed makes every run the same. PBT_SEED and PBT_MAX_RUNS search further.
propTest(
	"has the choice of the newest answer, whatever the order and whenever the file is lost",
	{ seed: 60712, maxRuns: 60, failureDir: ".tmp/tear-failures", slowCaseMs: null },
	property(
		gen.record({
			before: gen.constantFrom("included", "excluded"),
			takesAll: gen.constantFrom(false, true),
			steps: gen.array(gen.constantFrom(0, 1, 2, 3, "lose the file" as const), { maxLength: 6 }),
		}),
		async ({ before, takesAll, steps }) => {
			history ??= readHistory();
			const views = await history;
			const readAt = new Date().toISOString();
			second.exec("DELETE FROM policy_team_device_decisions");
			second.exec("UPDATE policy_teams SET device_eligibility_mode = 'reviewed_allowlist'");
			rmSync(fileOf(second), { force: true });
			keepTeamRoster(on(second), { view: views[0] as (typeof views)[0], readAt });
			second.exec(
				`UPDATE policy_team_device_decisions SET decision = '${before}', revision = 'by hand'`,
			);
			rmSync(fileOf(second));
			// It records only exclusions, so without one the file says which answer is the newest.
			if (takesAll) {
				second.exec("DELETE FROM policy_team_device_decisions WHERE decision = 'included'");
				second.exec("UPDATE policy_teams SET device_eligibility_mode = 'person_all_devices'");
			}
			let newest = -1;
			for (const step of steps) {
				if (step === "lose the file") {
					if (takesAll) continue;
					rmSync(fileOf(second), { force: true });
					continue;
				}
				keepTeamRoster(on(second), { view: views[step] as (typeof views)[0], readAt });
				newest = Math.max(newest, step);
				const decision = HISTORY[newest];
				const hasRow = !takesAll || decision === "excluded";
				expect(choices(second)).toEqual(hasRow ? [["tablet", decision]] : []);
			}
		},
	),
);

it("adds a person without an excluded device to a Team that takes every device", async () => {
	for (const db of [first, second])
		db.exec("UPDATE policy_teams SET device_eligibility_mode = 'person_all_devices'");
	bindDevice(second, "watch", "ada");
	await addAda(first);
	await decide(first, "excluded");

	await turn(second);

	expect(members(second)).toEqual(["ada", "phone-person"]);
	expect(readTeamDeviceEligibility(second, team.teamId)).toMatchObject({
		status: "eligible",
		eligibleDeviceIds: ["watch"],
	});
	expect(choices(second)).toEqual([["tablet", "excluded"]]);

	const older = await readTeamRoster(on(second), team);
	second.exec(
		"INSERT INTO policy_team_device_decisions SELECT team_id, 'watch', decision, 0, provenance, 'by hand', 'then', 'then' FROM policy_team_device_decisions",
	);
	await decide(first, "included");
	const newer = await readTeamRoster(on(first), team);
	const { contents } = newer;
	const deviceChoices = contents?.deviceChoices.map((choice) => ({
		...choice,
		ownershipBindingId: "earlier",
	}));
	const forEarlierOwner = {
		...newer,
		contents: contents && { ...contents, deviceChoices: deviceChoices ?? [] },
	};
	keepTeamRoster(on(second), { view: forEarlierOwner, readAt: new Date().toISOString() });
	expect(choices(second)).toContainEqual(["tablet", "excluded"]);

	await turn(second, LATER());
	expect(choices(second)).toEqual([["watch", "excluded"]]);

	keepTeamRoster(on(second), { view: older, readAt: new Date().toISOString() });
	expect(choices(second)).toEqual([["watch", "excluded"]]);
});

it("keeps a device out that this device has with somebody else, until both agree", async () => {
	for (const db of [first, second])
		db.exec("UPDATE policy_teams SET device_eligibility_mode = 'person_all_devices'");
	await addAda(first);
	await decide(first, "excluded");
	await turn(second);
	insertActor(second, "bob");
	recordTeamMember(second, team.teamId, "bob");
	second.exec("UPDATE identity_devices SET identity_id = 'bob' WHERE device_id = 'tablet'");

	// The coordinator includes Ada's tablet. Here it is Bob's, and nobody has reviewed that.
	await decide(first, "included");
	await turn(second, LATER());
	expect(choices(second)).toEqual([["tablet", "excluded"]]);
	expect(readTeamDeviceEligibility(second, team.teamId)).not.toMatchObject({
		eligibleDeviceIds: ["tablet"],
	});

	second.exec("UPDATE identity_devices SET identity_id = 'ada' WHERE device_id = 'tablet'");
	await readTeamRoster(on(second), team);
	expect(choices(second)).toEqual([]);
});

const PROJECT = "https://git.example.invalid/team/project.git";
const HELD = "space-held";

/** Ada was removed from another Team, whose Project this Team has too. */
function refuseAda(db: Database) {
	const group = { coordinatorId: coordinator.target.remoteUrl, groupId: GROUP };
	knowAnotherTeam(db);
	const other = deterministicPolicyTeamId("team-b");
	const share = db.prepare(
		`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id, status,
		 provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
		 VALUES ('${PROJECT}', 'team', ?, 'active', 'test', 'r', 'user_managed', ?, 'then', 'then')`,
	);
	for (const teamId of [team.teamId, other]) share.run(teamId, `share-${teamId}`);
	// Of a group that nobody adopted, so that this device decides.
	insertScope(db, HELD, "group-other");
	db.exec(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, priority,
		source, created_at, updated_at)
		VALUES ('${PROJECT}', '${PROJECT}', '${HELD}', 0, 'user', 'then', 'then')`);
	const removal = { group_id: GROUP, team_id: other, identity_id: "ada", removed_at: "then" };
	const removals = [{ ...removal, removal_seq: 1, removed_by_device_id: null }];
	applyTeamMemberRemovals(db, { ...group, removals, now: "then" });
}

const refuses = (deviceId: string) =>
	isScopeDeviceAdmissionRefused(second, { scopeId: HELD, deviceId });

type Row = TeamRosterAccessView["devices"][number];

it.each<[string, (tablet: Row) => Row[]]>([
	["with somebody else", (tablet) => [{ ...tablet, identityId: "bob" }]],
	["with nobody", (tablet) => [{ ...tablet, identityId: null, ownershipBindingId: null }]],
	["without an ownership record", (tablet) => [{ ...tablet, ownershipBindingId: null }]],
	["not at all", () => []],
])("keeps refusing a device that the coordinator has %s", async (_what, change) => {
	second.exec("UPDATE policy_teams SET device_eligibility_mode = 'person_all_devices'");
	refuseAda(second);
	expect(refuses("tablet")).toBe(true);
	await addAda(first);
	const view = await readTeamRoster(on(first), team);
	const devices = view.devices.flatMap((row) => (row.deviceId === "tablet" ? change(row) : [row]));
	const readAt = new Date().toISOString();

	keepTeamRoster(on(second), { view: { ...view, devices }, readAt });
	expect(refuses("tablet")).toBe(true);

	keepTeamRoster(on(second), { view, readAt });
	expect(refuses("tablet")).toBe(false);
});

it("doesn't let an earlier inclusion count for a device that the coordinator has elsewhere", async () => {
	await addAda(first);
	const view = await readTeamRoster(on(first), team);
	const devices = view.devices.map((row) =>
		row.deviceId === "tablet" ? { ...row, identityId: "bob" } : row,
	);
	second
		.prepare(
			`INSERT INTO policy_team_device_decisions(team_id, device_id, decision, assignment_version,
			 provenance, revision, created_at, updated_at)
			 VALUES (?, 'tablet', 'included', (SELECT assignment_version FROM identity_devices
			 WHERE device_id = 'tablet'), 'test', 'by hand', 'then', 'then')`,
		)
		.run(team.teamId);
	const eligible = () => readTeamDeviceEligibility(second, team.teamId);
	const readAt = new Date().toISOString();

	keepTeamRoster(on(second), { view: { ...view, devices }, readAt });
	expect(eligible()).toMatchObject({ eligibleDeviceIds: [] });

	keepTeamRoster(on(second), { view, readAt });
	expect(eligible()).toMatchObject({ eligibleDeviceIds: ["tablet"] });
});

it("records only what the answer says, and not what the copy has", async () => {
	const older = await readTeamRoster(on(second), team);
	await addAda(first);
	second.exec("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'ada'");
	await readTeamRoster(on(second), team);
	second.exec("UPDATE actors SET status = 'active' WHERE actor_id = 'ada'");

	keepTeamRoster(on(second), { view: older, readAt: new Date().toISOString() });

	expect(copyOf(second)?.contents?.memberIdentityIds).toContain("ada");
	expect(members(second)).toEqual(["phone-person"]);
	expect(choices(second)).toEqual([]);
});

it("has no copy of a roster that couldn't be recorded", async () => {
	await addAda(first);
	// The transaction fails only when it is committed.
	second.exec(`CREATE TABLE late (id TEXT REFERENCES actors(actor_id) DEFERRABLE INITIALLY DEFERRED);
		CREATE TRIGGER fails_late AFTER INSERT ON policy_team_device_decisions
		BEGIN INSERT INTO late VALUES ('nobody'); END`);

	await turn(second);

	expect(choices(second)).toEqual([]);
	expect(existsSync(fileOf(second))).toBe(false);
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
	["a broken device", (file: string) => file.replace(/"devices":\[/, '"devices":[null,')],
	[
		"a broken choice",
		(file: string) => file.replace(/"deviceChoices":\[\]/, '"deviceChoices":[{}]'),
	],
	["a broken name", (file: string) => file.replace(/"scopeIds":\[\]/, '"scopeIds":[7]')],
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

it("asks about each Team in the end when only one fits into a turn", async () => {
	knowAnotherTeam(first);
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const asked: string[] = [];
	coordinator.fetch.mockReset().mockImplementation(async (url) => {
		now += 60_000;
		asked.push(decodeURIComponent(url));
		return new Response("{}", { status: 503 });
	});

	await turn(first);
	await turn(first);

	const teams = first.prepare("SELECT team_id FROM policy_teams").pluck().all() as string[];
	expect(asked).toHaveLength(2);
	expect(teams.filter((id) => !asked.some((url) => url.includes(id)))).toEqual([]);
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
