import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	giveOwner,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import { coordinatorRecordTeamMemberRemovalAction } from "./coordinator-team-member-removal-admin-client.js";
import { connect, type Database } from "./db.js";
import { reviewSpaceAccess, saveSpaceAccess } from "./space-access-edit.js";
import type { SpaceAccessChange } from "./space-access-entries.js";

const TEAM = { groupId: "group-a", teamId: "team-a" };
const SPACE = "work";
const ADA = "laptop-person";
const CONFIRMED = { adminDevicesUpgraded: true };

let directory: string;
let coordinator: AdoptedCoordinator;
let db: Database;

/** As an adoption leaves it: Ada's laptop and phone, a device without a record, and Bob's. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-space-people-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: TEAM.groupId,
		deviceIds: ["laptop", "phone", "tablet", "old", "bob"],
		spaces: { [SPACE]: ["laptop", "phone", "old", "bob"] },
	});
	addTeam(coordinator, { ...TEAM, deviceId: "laptop", moreDeviceIds: ["phone"], scopeIds: [] });
	giveOwner(coordinator, "bob", "bob-person");
	db = connect(coordinator.target.device.dbPath);
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const context = () => ({ target: coordinator.target, db });
async function review(changes: Partial<SpaceAccessChange>) {
	const { groupId } = TEAM;
	const change = { groupId, scopeId: SPACE, addDeviceIds: [], removeDeviceIds: [], ...changes };
	const reviewed = await reviewSpaceAccess(context(), [change]);
	const [space] = reviewed.spaces;
	if (!space) throw new Error("The review has no Space.");
	return { reviewed, space };
}
async function save(changes: Partial<SpaceAccessChange>) {
	const { reviewed, space } = await review(changes);
	expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toEqual([
		{ scopeId: SPACE, state: "saved" },
	]);
	return space;
}
const members = () => coordinator.membersOf(SPACE);
const entries = () =>
	coordinator.db
		.prepare(
			"SELECT kind || ' ' || subject_id FROM coordinator_space_audience_entries ORDER BY kind, subject_id",
		)
		.pluck()
		.all();
const saves = () =>
	coordinator.fetch.mock.calls.filter(([url]) =>
		String(url).endsWith("/audience/reviewed-projects"),
	).length;
const wholeTeam = () => storeRoster(coordinator, TEAM, { people: [ADA] });
const reviewedOnly = (...included: string[]) =>
	storeRoster(coordinator, TEAM, {
		deviceMode: "reviewed_allowlist",
		people: [ADA],
		choices: Object.fromEntries(included.map((id) => [id, "included"])),
	});

describe("adding a Team", () => {
	it("replaces the own entries of its devices, keeps the others, and changes nobody's access", async () => {
		await wholeTeam();
		const before = members();

		const space = await save({ addTeamIds: [TEAM.teamId] });

		expect(space).toMatchObject({
			preview: { gains: [], loses: [], unchanged: before },
			replacedDeviceIds: ["laptop", "phone"],
			keptOwnEntries: [
				{ deviceId: "bob", hasOwnershipRecord: true },
				{ deviceId: "old", hasOwnershipRecord: false },
			],
			addedTeams: [
				expect.objectContaining({
					teamId: TEAM.teamId,
					deviceMode: "person_all_devices",
					identityIds: [ADA],
				}),
			],
			needsReview: [],
		});
		expect(entries()).toEqual(["device bob", "device old", "team team-a"]);
		expect(members()).toEqual(before);
	});

	it("lets a removal from the Team end access, except where the admin kept a device", async () => {
		await wholeTeam();
		const space = await save({ addTeamIds: [TEAM.teamId], addDeviceIds: ["phone"] });
		expect(space.replacedDeviceIds).toEqual(["laptop"]);
		expect(space.keptOwnEntries).toContainEqual({ deviceId: "phone", hasOwnershipRecord: true });

		const { remoteUrl, adminSecret } = coordinator.target;
		await coordinatorRecordTeamMemberRemovalAction(
			{ remoteUrl, adminSecret },
			{ ...TEAM, identityId: ADA, removedByDeviceId: null },
		);

		expect(members()).toEqual(["bob", "old", "phone"]);
	});

	it("names each device that gets access, and saves nothing while this device refuses one", async () => {
		giveOwner(coordinator, "tablet", ADA);
		await wholeTeam();
		const wanted = { addTeamIds: [TEAM.teamId] };
		expect((await review(wanted)).space.preview.gains).toEqual(["tablet"]);

		db.prepare(
			`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
			  generation, reason_code, created_at, updated_at)
			 VALUES ('https://git.example.test/acme/api.git', 'work', 'tablet', 1, 'pending_revoke',
			  'then', 'then')`,
		).run();
		const { reviewed, space } = await review(wanted);
		expect(space.refusedHere).toMatchObject([{ deviceId: "tablet" }]);
		await expect(saveSpaceAccess(context(), reviewed, CONFIRMED)).rejects.toMatchObject({
			code: "device_refused_here",
		});
		expect(saves()).toBe(0);
	});

	it("saves nothing when the Team would let another device in by then", async () => {
		await wholeTeam();
		const { reviewed } = await review({ addTeamIds: [TEAM.teamId] });
		giveOwner(coordinator, "tablet", ADA);
		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "not_saved", error: { code: "audience_plan_changed" } },
		]);
		expect(members()).not.toContain("tablet");
	});

	it("keeps every entry as stored when asked to, and gives a waiting device access", async () => {
		await wholeTeam();
		await save({ addTeamIds: [TEAM.teamId], addDeviceIds: ["phone"] });
		giveOwner(coordinator, "old", ADA);
		giveOwner(coordinator, "tablet", ADA);
		const stored = () =>
			coordinator.db.prepare("SELECT * FROM coordinator_space_audience_entries").all();
		const before = stored();
		await save({ addTeamIds: [TEAM.teamId], keepOwnEntries: true });
		expect(members()).toContain("tablet");
		expect(stored()).toEqual(before);
	});

	it("gives a waiting device access when the Team is added again", async () => {
		await wholeTeam();
		await save({ addTeamIds: [TEAM.teamId] });
		await expect(review({ addTeamIds: [TEAM.teamId] })).rejects.toMatchObject({
			code: "nothing_to_change",
		});
		giveOwner(coordinator, "tablet", ADA);
		expect((await save({ addTeamIds: [TEAM.teamId] })).preview.gains).toEqual(["tablet"]);
		expect(members()).toContain("tablet");
	});

	it("doesn't cover a device of its people without an ownership record", async () => {
		await wholeTeam();
		coordinator.db
			.prepare("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = 'old'")
			.run(ADA);
		await expect(review({ addTeamIds: [TEAM.teamId] })).rejects.toMatchObject({
			code: "audience_evidence_incomplete",
			problem: "ownership_unverified",
			subjectId: "old",
		});
	});
});

describe("choosing which devices keep direct access", () => {
	it("keeps the direct access that the admin chooses, exactly as it is stored", async () => {
		await wholeTeam();
		const stored = () =>
			coordinator.db
				.prepare("SELECT * FROM coordinator_space_audience_entries WHERE subject_id = 'phone'")
				.all();
		const before = stored();
		const active = members();

		const space = await save({ addTeamIds: [TEAM.teamId], keepOwnDeviceIds: ["phone"] });

		expect(space).toMatchObject({
			preview: { gains: [], loses: [], unchanged: active },
			replacedDeviceIds: ["laptop"],
			keptCoveredDeviceIds: ["phone"],
			checkedDeviceIds: [],
		});
		expect(space.keptOwnEntries).toContainEqual({ deviceId: "phone", hasOwnershipRecord: true });
		expect(before).toHaveLength(1);
		expect(stored()).toEqual(before);
	});

	it("gives no direct access to a device that has none and is only named to keep it", async () => {
		giveOwner(coordinator, "tablet", ADA);
		await wholeTeam();
		const space = await save({ addTeamIds: [TEAM.teamId], keepOwnDeviceIds: ["tablet"] });
		expect(space.keptCoveredDeviceIds).toEqual([]);
		expect(entries()).toEqual(["device bob", "device old", "team team-a"]);
	});

	it("doesn't call a device covered that the new Team doesn't cover", async () => {
		await wholeTeam();
		const space = await save({ addTeamIds: [TEAM.teamId], keepOwnDeviceIds: ["bob"] });
		expect(space.keptCoveredDeviceIds).toEqual([]);
		expect(space.keptOwnEntries).toContainEqual({ deviceId: "bob", hasOwnershipRecord: true });
	});

	it("refuses to keep and take out the direct access of one device", async () => {
		await wholeTeam();
		const change = { addTeamIds: [TEAM.teamId], removeDeviceIds: ["phone"] };
		await expect(review({ ...change, keepOwnDeviceIds: ["phone"] })).rejects.toMatchObject({
			code: "added_and_removed",
			subjectId: "phone",
		});
	});
});

describe("a Team that another admin edits after the review", () => {
	it.each([
		["another person", { people: [ADA, "cy-person"] }],
		["another device rule", { deviceMode: "reviewed_allowlist" as const, people: [ADA] }],
	])("saves nothing when the Team has %s since the review", async (_what, roster) => {
		giveOwner(coordinator, "tablet", "cy-person");
		coordinator.db.exec("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'tablet'");
		const choices = { laptop: "included", phone: "included" } as const;
		await storeRoster(coordinator, TEAM, { people: [ADA], choices });
		const { reviewed } = await review({ addTeamIds: [TEAM.teamId] });
		await storeRoster(coordinator, TEAM, { choices, ...roster });

		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "not_saved", error: { code: "team_changed", subjectId: TEAM.teamId } },
		]);
		expect(saves()).toBe(0);
	});

	it("saves nothing when the Team has included a turned-off device since the review", async () => {
		giveOwner(coordinator, "tablet", ADA);
		coordinator.db.exec("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'tablet'");
		await reviewedOnly("laptop", "phone");
		const { reviewed } = await review({ addTeamIds: [TEAM.teamId] });
		await reviewedOnly("laptop", "phone", "tablet");

		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "not_saved", error: { code: "team_changed" } },
		]);
		expect(saves()).toBe(0);
	});
});

/** The coordinator's answers, with `teams` in a preview replaced, or left out as in an older one. */
function previewsWithTeams(teams?: unknown[]) {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		const response = (await send?.(url, init)) as Response;
		if (!String(url).endsWith("/audience/preview")) return response;
		const { teams: _, ...body } = await response.json();
		return Response.json(teams ? { ...body, teams } : body, { status: response.status });
	});
}

describe("a coordinator that checks an added Team in the save, or doesn't", () => {
	it.each([
		["lists no Teams", undefined],
		["leaves the added Team out", [{ team_id: "other", roster: null }]],
	])("refuses to add a Team when the preview %s", async (_what, teams) => {
		await wholeTeam();
		previewsWithTeams(teams);
		await expect(review({ addTeamIds: [TEAM.teamId] })).rejects.toMatchObject({
			code: "coordinator_outdated",
			subjectId: TEAM.teamId,
		});
		expect(saves()).toBe(0);
	});

	it("still saves everything else with an older coordinator", async () => {
		await wholeTeam();
		await save({ addTeamIds: [TEAM.teamId] });
		previewsWithTeams();
		await save({ addTeamIds: [TEAM.teamId], addDeviceIds: ["tablet"] });
		await save({ removeTeamIds: [TEAM.teamId], addIdentityIds: [ADA] });
		expect(entries()).toEqual(["device bob", "device old", "device tablet", `identity ${ADA}`]);
	});

	it("shows the people whom the digest covers, not those of a later read", async () => {
		await wholeTeam();
		const send = coordinator.fetch.getMockImplementation();
		let previews = 0;
		coordinator.fetch.mockImplementation(async (url, init) => {
			const response = (await send?.(url, init)) as Response;
			// The first preview only finds the devices that the Team covers.
			const isReal = String(url).endsWith("/audience/preview") && ++previews === 2;
			if (isReal) await storeRoster(coordinator, TEAM, { people: [ADA, "bob-person"] });
			return response;
		});
		const { reviewed, space } = await review({ addTeamIds: [TEAM.teamId] });
		expect(space.addedTeams).toMatchObject([{ identityIds: [ADA] }]);
		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "not_saved", error: { code: "team_changed" } },
		]);
	});

	it("doesn't call a save without an answer saved when the Team is another one now", async () => {
		await wholeTeam();
		const { reviewed } = await review({ addTeamIds: [TEAM.teamId] });
		const send = coordinator.fetch.getMockImplementation();
		coordinator.fetch.mockImplementation(async (url, init) => {
			const response = (await send?.(url, init)) as Response;
			if (!String(url).endsWith("/audience/reviewed-projects")) return response;
			await reviewedOnly("laptop", "phone");
			throw new TypeError("fetch failed");
		});
		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "unknown" },
		]);
	});

	it("saves nothing when the Team changes after the client's last look at it", async () => {
		await wholeTeam();
		const { reviewed } = await review({ addTeamIds: [TEAM.teamId] });
		const before = entries();
		const send = coordinator.fetch.getMockImplementation();
		coordinator.fetch.mockImplementation(async (url, init) => {
			if (String(url).endsWith("/audience/reviewed-projects"))
				await reviewedOnly("laptop", "phone");
			return (await send?.(url, init)) as Response;
		});
		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "not_saved", error: { code: "audience_plan_changed" } },
		]);
		expect(saves()).toBe(1);
		expect(entries()).toEqual(before);
	});
});

describe("a device that its Team hasn't reviewed", () => {
	/** The Space is shared with the Team, and the old device gets its record afterwards. */
	async function lateRecord() {
		await reviewedOnly("laptop", "phone");
		await save({ addTeamIds: [TEAM.teamId] });
		giveOwner(coordinator, "old", ADA);
	}
	const needsReview = [{ deviceId: "old", teamId: TEAM.teamId }];

	it("keeps its access: an edit about something else saves nothing", async () => {
		await lateRecord();
		const before = { entries: entries(), members: members(), saves: saves() };

		const { reviewed, space } = await review({ addDeviceIds: ["tablet"] });

		expect(space).toMatchObject({ needsReview, preview: { loses: ["old"] } });
		await expect(saveSpaceAccess(context(), reviewed, CONFIRMED)).rejects.toMatchObject({
			code: "device_needs_review",
			subjectId: "old",
		});
		expect({ entries: entries(), members: members(), saves: saves() }).toEqual(before);
	});

	it("saves nothing in any Space while one Space has such a device", async () => {
		await lateRecord();
		const blocked = await review({ addDeviceIds: ["tablet"] });
		const fine = { ...blocked.space, needsReview: [] };
		const before = saves();
		await expect(
			saveSpaceAccess(context(), { ...blocked.reviewed, spaces: [fine, blocked.space] }, CONFIRMED),
		).rejects.toMatchObject({ code: "device_needs_review" });
		expect(saves()).toBe(before);
	});

	it("can be included first, and then keeps its access", async () => {
		await lateRecord();
		await reviewedOnly("laptop", "phone", "old");
		expect((await save({ addDeviceIds: ["tablet"] })).preview.loses).toEqual([]);
		expect(members()).toEqual(["bob", "laptop", "old", "phone", "tablet"]);
	});

	it("can be taken out by name in the same change", async () => {
		await lateRecord();
		const space = await save({ addDeviceIds: ["tablet"], removeDeviceIds: ["old"] });
		expect(space).toMatchObject({ needsReview: [], preview: { loses: ["old"] } });
		expect(members()).toEqual(["bob", "laptop", "phone", "tablet"]);
	});

	it("can be taken out by name when it has no entry of its own", async () => {
		await lateRecord();
		coordinator.db.exec("DELETE FROM coordinator_space_audience_entries WHERE subject_id = 'old'");
		expect((await save({ removeDeviceIds: ["old"] })).preview.loses).toEqual(["old"]);
	});

	it("stops the change that adds the Team, too", async () => {
		await reviewedOnly("laptop");
		const { reviewed, space } = await review({ addTeamIds: [TEAM.teamId] });
		expect(space.needsReview).toEqual([{ deviceId: "phone", teamId: TEAM.teamId }]);
		await expect(saveSpaceAccess(context(), reviewed, CONFIRMED)).rejects.toMatchObject({
			code: "device_needs_review",
		});
		expect(saves()).toBe(0);
	});

	it("can be taken out by name when the change adds the Team that needs the review", async () => {
		await save({ addIdentityIds: [ADA] });
		await reviewedOnly("laptop");
		const change = { addTeamIds: [TEAM.teamId], removeDeviceIds: ["phone"] };
		expect(entries()).not.toContain("device phone");
		expect((await review({ addTeamIds: [TEAM.teamId] })).space.needsReview).toHaveLength(1);
		expect(await save(change)).toMatchObject({ needsReview: [], preview: { loses: ["phone"] } });
		expect(members()).toEqual(["bob", "laptop", "old"]);
	});

	it("can't be taken out by name when the change leaves its access as it is", async () => {
		await save({ addIdentityIds: [ADA] });
		await expect(
			review({ addDeviceIds: ["tablet"], removeDeviceIds: ["phone"] }),
		).rejects.toMatchObject({ code: "device_without_entry", subjectId: "phone" });
	});

	it("isn't mistaken for one that an admin left out", async () => {
		await storeRoster(coordinator, TEAM, {
			deviceMode: "reviewed_allowlist",
			people: [ADA],
			choices: { laptop: "included", phone: "excluded" },
		});
		expect(await save({ addTeamIds: [TEAM.teamId] })).toMatchObject({
			needsReview: [],
			preview: { loses: ["phone"] },
		});
	});
});

describe("taking a Team out", () => {
	it("ends the access that came from it, and keeps a device that is named", async () => {
		await wholeTeam();
		await save({ addTeamIds: [TEAM.teamId] });
		const space = await save({ removeTeamIds: [TEAM.teamId], addDeviceIds: ["laptop"] });
		expect(space.preview.loses).toEqual(["phone"]);
		expect(members()).toEqual(["bob", "laptop", "old"]);
	});

	it("changes nobody's access when every one of its devices is named", async () => {
		await wholeTeam();
		await save({ addTeamIds: [TEAM.teamId] });
		const before = members();
		const space = await save({
			removeTeamIds: [TEAM.teamId],
			addDeviceIds: ["laptop", "phone"],
		});
		expect(space).toMatchObject({ preview: { gains: [], loses: [] }, keptOwnEntries: [] });
		expect(members()).toEqual(before);
	});
});

describe("a person", () => {
	it("replaces their devices' own entries, and a new device waits for an admin", async () => {
		const space = await save({ addIdentityIds: [ADA] });
		expect(space).toMatchObject({
			preview: { gains: [], loses: [] },
			replacedDeviceIds: ["laptop", "phone"],
			addedTeams: [],
		});
		expect(entries()).toEqual(["device bob", "device old", `identity ${ADA}`]);

		giveOwner(coordinator, "tablet", ADA);
		expect(members()).not.toContain("tablet");
		expect((await save({ addIdentityIds: [ADA] })).preview.gains).toEqual(["tablet"]);
	});

	it("can be taken out with all their devices", async () => {
		await save({ addIdentityIds: [ADA] });
		expect((await save({ removeIdentityIds: [ADA] })).preview.loses).toEqual(["laptop", "phone"]);
		expect(members()).toEqual(["bob", "old"]);
	});

	it("can't be added when no device of theirs has an ownership record", async () => {
		await expect(review({ addIdentityIds: ["stranger"] })).rejects.toMatchObject({
			problem: "identity_unknown",
			subjectId: "stranger",
		});
	});
});

it.each<[string, Partial<SpaceAccessChange>, object]>([
	["taking out a Team that isn't listed", { removeTeamIds: ["x"] }, { code: "team_not_listed" }],
	["taking out a person who isn't", { removeIdentityIds: ["x"] }, { code: "person_not_listed" }],
	[
		"adding and taking out the same Team",
		{ addTeamIds: ["x"], removeTeamIds: ["x"] },
		{ code: "added_and_removed" },
	],
	[
		"adding and taking out the same person",
		{ addIdentityIds: ["x"], removeIdentityIds: ["x"] },
		{ code: "added_and_removed" },
	],
])("refuses %s", async (_what, change, expected) => {
	await expect(review(change)).rejects.toMatchObject({ ...expected, subjectId: "x" });
});
