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
	giveOwner,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import { coordinatorReadSpaceAudienceAction } from "./coordinator-access-edit-client.js";
import { reviewSpaceAccess, saveSpaceAccess } from "./space-access-edit.js";
import type { SpaceAccessChange } from "./space-access-entries.js";
import { readSpaceReturns } from "./space-return-candidates.js";
import { initTestSchema } from "./test-utils.js";

const SPACE = { groupId: "group-a", scopeId: "space-a" };
const TEAM = { groupId: "group-a", teamId: "team-a", deviceId: "phone" };
const CONFIRMED = { adminDevicesUpgraded: true };

let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-space-returns-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	db = new Database(":memory:");
	initTestSchema(db);
	coordinator = await adoptedCoordinator({
		directory,
		groupId: SPACE.groupId,
		deviceIds: ["laptop", "phone", "tablet"],
		spaces: { [SPACE.scopeId]: ["laptop", "phone"] },
	});
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const context = () => ({ target: coordinator.target, db });
const members = () => coordinator.membersOf(SPACE.scopeId);
const review = (change: Partial<SpaceAccessChange>, addsBack = true) => {
	const whole = { ...SPACE, addDeviceIds: [], removeDeviceIds: [], ...change };
	return reviewSpaceAccess(context(), [whole], { addsBack });
};
const save = async (change: Partial<SpaceAccessChange>) =>
	saveSpaceAccess(context(), await review(change), CONFIRMED);
const takeOut = (deviceId: string) => save({ removeDeviceIds: [deviceId] });
/** Ends the access and leaves the list as it is, as a removal from the group does. */
const endAccess = (deviceId: string) =>
	coordinator.db
		.prepare(
			`UPDATE coordinator_scope_memberships
			 SET status = 'revoked', membership_epoch = membership_epoch + 1 WHERE device_id = ?`,
		)
		.run(deviceId);
const OLD_KEY = "0".repeat(64);
/** The Space's list still has the key that the device had before. */
const withOldKey = (deviceId: string) =>
	coordinator.db
		.prepare(
			`UPDATE coordinator_space_audience_entries SET key_fingerprint = ?
			 WHERE kind = 'device' AND subject_id = ?`,
		)
		.run(OLD_KEY, deviceId);
const storedEntries = async () =>
	(await coordinatorReadSpaceAudienceAction(coordinator.target, SPACE)).entries;
const entries = async () =>
	(await storedEntries()).map((entry) => (entry.kind === "device" ? entry.deviceId : entry.kind));
/** The bodies of the requests since the last call. */
const sent = () => {
	const bodies = coordinator.fetch.mock.calls.flatMap(([, init]) =>
		init.body ? [JSON.parse(String(init.body)) as Record<string, unknown>] : [],
	);
	coordinator.fetch.mockClear();
	return bodies;
};
/** The Team takes all devices of the phone's person, and only the Team admits the phone. */
async function phoneThroughTeam(scopeIds: string[]) {
	addTeam(coordinator, { ...TEAM, scopeIds });
	coordinator.db.exec(
		"DELETE FROM coordinator_space_audience_entries WHERE subject_id = 'phone' AND kind = 'device'",
	);
	await decideInTeam(coordinator, TEAM);
}

describe("devices that a change adds back", () => {
	it("adds a device that was taken out, and shows how it lost the Space", async () => {
		await takeOut("phone");
		expect(members()).toEqual(["laptop"]);

		const reviewed = await review({ addDeviceIds: ["phone"] });

		expect(reviewed.spaces).toMatchObject([
			{
				edit: { returningDeviceIds: ["phone"] },
				preview: {
					gains: ["phone"],
					returning: [{ deviceId: "phone", recordedAs: "space_audience", removal: null }],
					staysRemoved: [],
				},
				checkedDeviceIds: ["phone"],
			},
		]);
		expect(members()).toEqual(["laptop"]);
		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "saved" },
		]);
		expect(members()).toEqual(["laptop", "phone"]);
	});

	it("finds out that a return without an answer was saved", async () => {
		endAccess("phone");
		const reviewed = await review({ addDeviceIds: ["phone"] });
		const send = coordinator.fetch.getMockImplementation();
		coordinator.fetch.mockImplementationOnce(async (url, init) => {
			await send?.(url, init);
			throw new TypeError("fetch failed");
		});
		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "saved" },
		]);
		expect(members()).toEqual(["laptop", "phone"]);
	});

	it("keeps the entry of a listed device as it is, also one without its ownership record", async () => {
		// The entry is from before the record, as an adoption can leave it.
		giveOwner(coordinator, "phone", "ada");
		endAccess("phone");
		const before = await storedEntries();
		expect(await save({ addDeviceIds: ["phone"] })).toMatchObject([{ state: "saved" }]);
		expect(members()).toEqual(["laptop", "phone"]);
		expect(await storedEntries()).toEqual(before);
	});

	it("keeps that entry also next to a new Team that covers the device", async () => {
		// The Team's record of the device came after the entry.
		addTeam(coordinator, { ...TEAM, scopeIds: [] });
		await decideInTeam(coordinator, TEAM);
		endAccess("phone");
		const before = await storedEntries();
		await save({ addDeviceIds: ["phone"], addTeamIds: ["team-a"] });
		expect(members()).toEqual(["laptop", "phone"]);
		expect(await storedEntries()).toEqual(expect.arrayContaining([...before]));
	});

	it("replaces the entry of a device with a new key", async () => {
		withOldKey("phone");
		endAccess("phone");
		expect(await readSpaceReturns(context(), SPACE)).toMatchObject({
			canReturn: [],
			notAdmitted: ["phone"],
		});
		await save({ addDeviceIds: ["phone"] });
		expect(members()).toEqual(["laptop", "phone"]);
		expect(JSON.stringify(await storedEntries())).not.toContain(OLD_KEY);
	});

	it("gives a device that a listed Team admits no entry of its own", async () => {
		await phoneThroughTeam([SPACE.scopeId]);
		endAccess("phone");
		expect(await save({ addDeviceIds: ["phone"] })).toMatchObject([{ state: "saved" }]);
		expect(members()).toEqual(["laptop", "phone"]);
		expect(await entries()).not.toContain("phone");
	});

	it("gives it one when the same change stops sharing with the Team", async () => {
		await phoneThroughTeam([SPACE.scopeId]);
		endAccess("phone");
		await save({ addDeviceIds: ["phone"], removeTeamIds: ["team-a"] });
		expect(members()).toEqual(["laptop", "phone"]);
		expect(await entries()).toEqual(["laptop", "phone"]);
	});

	it("plans each of two devices by itself", async () => {
		await phoneThroughTeam([SPACE.scopeId]);
		await save({ addDeviceIds: ["tablet"] });
		await takeOut("tablet");
		endAccess("phone");
		await save({ addDeviceIds: ["phone", "tablet"] });
		expect(members()).toEqual(["laptop", "phone", "tablet"]);
		expect(await entries()).not.toContain("phone");
		expect(await entries()).toContain("tablet");
	});

	it("adds back the devices that a new Team covers", async () => {
		await phoneThroughTeam([]);
		endAccess("phone");
		const { spaces } = await review({ addTeamIds: ["team-a"] });
		expect(spaces[0]?.preview.returning).toMatchObject([{ deviceId: "phone" }]);
	});

	it("gives a device that is named next to a new Team an entry of its own as well", async () => {
		await phoneThroughTeam([]);
		endAccess("phone");
		await save({ addTeamIds: ["team-a"], addDeviceIds: ["phone"] });
		expect(members()).toEqual(["laptop", "phone"]);
		expect(await entries()).toEqual(expect.arrayContaining(["phone", "team"]));
	});

	it("doesn't add back a covered device that the same change takes out", async () => {
		addTeam(coordinator, { ...TEAM, scopeIds: [] });
		await decideInTeam(coordinator, TEAM);
		endAccess("phone");
		const change = { addTeamIds: ["team-a"], removeDeviceIds: ["phone"] };
		const { spaces } = await review(change);
		expect(spaces[0]?.preview).toMatchObject({
			gains: [],
			returning: [],
			canReturn: [{ deviceId: "phone" }],
		});
	});
});

describe("devices that stay out", () => {
	it("leaves a lost device out of a change about another one, and says that it can return", async () => {
		endAccess("phone");
		const { spaces } = await review({ addDeviceIds: ["tablet"] });
		expect(spaces[0]?.preview).toMatchObject({
			gains: ["tablet"],
			returning: [],
			canReturn: [{ deviceId: "phone" }],
		});
		await save({ addDeviceIds: ["tablet"] });
		expect(members()).toEqual(["laptop", "tablet"]);
	});

	it("leaves it out when the listed Teams are named again", async () => {
		await phoneThroughTeam([SPACE.scopeId]);
		endAccess("phone");
		giveOwner(coordinator, "tablet", "phone-person");
		const { spaces } = await review({ addTeamIds: ["team-a"], keepOwnEntries: true });
		expect(spaces[0]?.preview).toMatchObject({
			gains: ["tablet"],
			returning: [],
			canReturn: [{ deviceId: "phone" }],
		});
	});

	it("leaves it out when only its direct access is kept", async () => {
		await phoneThroughTeam([]);
		endAccess("laptop");
		const { spaces } = await review({ addTeamIds: ["team-a"], keepOwnDeviceIds: ["laptop"] });
		expect(spaces[0]?.preview).toMatchObject({
			returning: [],
			canReturn: [{ deviceId: "laptop" }],
		});
	});

	it("says that a listed device is kept out, and saves nothing", async () => {
		endAccess("phone");
		coordinator.db.exec("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'phone'");
		await expect(review({ addDeviceIds: ["phone"] })).rejects.toMatchObject({
			code: "device_kept_out",
			subjectId: "phone",
		});
	});

	it("saves nothing while this device refuses a returning device", async () => {
		endAccess("phone");
		const reviewed = await review({ addDeviceIds: ["phone"] });
		db.prepare(
			`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
			 generation, reason_code, created_at, updated_at)
			 VALUES ('project', 'space-a', 'phone', 1, 'removed', 'then', 'then')`,
		).run();
		await expect(saveSpaceAccess(context(), reviewed, CONFIRMED)).rejects.toMatchObject({
			code: "device_refused_here",
		});
		expect(members()).toEqual(["laptop"]);
	});

	it("stops when somebody changes an added Team during the review", async () => {
		await phoneThroughTeam([]);
		giveOwner(coordinator, "tablet", "ada");
		endAccess("phone");
		const send = coordinator.fetch.getMockImplementation();
		let isChanged = false;
		coordinator.fetch.mockImplementation(async (url, init) => {
			if (!isChanged && String(init.body).includes("returning_devices")) {
				isChanged = true;
				await storeRoster(coordinator, TEAM, { people: ["phone-person", "ada"] });
			}
			return (await send?.(url, init)) as Response;
		});
		await expect(review({ addTeamIds: ["team-a"] })).rejects.toMatchObject({
			code: "team_changed",
			subjectId: "team-a",
		});
	});

	it("calls a save unknown when the answer names other returning devices", async () => {
		endAccess("phone");
		const reviewed = await review({ addDeviceIds: ["phone"] });
		const send = coordinator.fetch.getMockImplementation();
		coordinator.fetch.mockImplementation(async (url, init) => {
			const response = (await send?.(url, init)) as Response;
			if (!url.endsWith("/reviewed-projects")) return response;
			return Response.json({ ...((await response.json()) as object), returning: [] });
		});
		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "unknown", error: { code: "coordinator_response_invalid" } },
		]);
	});

	it("still asks what was saved when the change adds nobody back", async () => {
		const reviewed = await review({ addDeviceIds: ["tablet"] });
		const send = coordinator.fetch.getMockImplementation();
		coordinator.fetch.mockImplementation(async (url, init) => {
			const response = (await send?.(url, init)) as Response;
			return url.endsWith("/reviewed-projects") ? Response.json({}) : response;
		});
		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "saved" },
		]);
	});

	it("saves nothing when the device loses the Space once more after the review", async () => {
		await takeOut("phone");
		const reviewed = await review({ addDeviceIds: ["phone"] });
		endAccess("phone");
		expect(await saveSpaceAccess(context(), reviewed, CONFIRMED)).toMatchObject([
			{ state: "not_saved", error: { code: "audience_plan_changed" } },
		]);
	});
});

describe("callers and coordinators that don't know returns", () => {
	it("asks for no returns unless the caller wants them", async () => {
		await takeOut("phone");
		sent();
		const { spaces } = await review({ addDeviceIds: ["phone"] }, false);
		expect(spaces[0]?.preview).toMatchObject({ gains: [], staysRemoved: ["phone"], canReturn: [] });
		expect(sent().some((body) => "returning_devices" in body)).toBe(false);
	});

	it.each([
		["adds a device back", { addDeviceIds: ["phone"] }],
		["takes a device out", { removeDeviceIds: ["laptop"] }],
	])("stops at an older coordinator when a change %s", async (_what, change) => {
		endAccess("phone");
		const send = coordinator.fetch.getMockImplementation();
		coordinator.fetch.mockImplementation(async (url, init) => {
			if (!String(init.body).includes("returning_devices"))
				return (await send?.(url, init)) as Response;
			const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
			return Response.json({ error: "audience_invalid", request_nonce: nonce }, { status: 400 });
		});
		await expect(review(change)).rejects.toMatchObject({ code: "coordinator_outdated" });
		expect(sent().every((body) => "returning_devices" in body)).toBe(true);
	});
});

it("lists who lost the Space, by whether its list admits them", async () => {
	expect(await readSpaceReturns(context(), SPACE)).toMatchObject({
		canReturn: [],
		notAdmitted: [],
	});
	await save({ addDeviceIds: ["tablet"] });
	await takeOut("tablet");
	endAccess("phone");
	expect(await readSpaceReturns(context(), SPACE)).toMatchObject({
		canReturn: [{ deviceId: "phone" }],
		notAdmitted: ["tablet"],
	});
	expect(members()).toEqual(["laptop"]);
});
