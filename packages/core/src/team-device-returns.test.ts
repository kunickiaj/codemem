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
	reviewTeamDeviceChoices,
	saveTeamDeviceChoices,
	type TeamChoiceOptions,
	type TeamDeviceChoice,
} from "./team-device-choices.js";
import { initTestSchema } from "./test-utils.js";

const TEAM = { groupId: "group-a", teamId: "team-a" };
const inTeam = { ...TEAM, deviceId: "phone", moreDeviceIds: ["laptop"] };
const SPACES = ["space-a", "space-b"];
const include = (deviceId: string): TeamDeviceChoice => ({ deviceId, decision: "included" });
const exclude = (deviceId: string): TeamDeviceChoice => ({ deviceId, decision: "excluded" });

let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;

/** A Team that takes all devices of one person, `phone` and `laptop`, and gives them two Spaces. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-team-returns-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	db = new Database(":memory:");
	initTestSchema(db);
	coordinator = await adoptedCoordinator({
		directory,
		groupId: TEAM.groupId,
		deviceIds: ["laptop", "phone"],
		spaces: { "space-a": ["laptop", "phone"], "space-b": ["laptop", "phone"] },
	});
	addTeam(coordinator, { ...inTeam, scopeIds: SPACES });
	coordinator.db.exec("DELETE FROM coordinator_space_audience_entries WHERE kind = 'device'");
	await decideInTeam(coordinator, inTeam);
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const context = () => ({ target: coordinator.target, db });
const review = (choices: TeamDeviceChoice[], options: TeamChoiceOptions = { addsBack: true }) =>
	reviewTeamDeviceChoices(context(), TEAM, choices, options);
const save = async (reviewed: Awaited<ReturnType<typeof review>>) =>
	saveTeamDeviceChoices(context(), reviewed, { adminDevicesUpgraded: true });
const members = () => SPACES.map((scopeId) => coordinator.membersOf(scopeId));
const endAccess = (deviceId: string, scopeId: string) =>
	coordinator.db
		.prepare(
			`UPDATE coordinator_scope_memberships SET status = 'revoked',
			 membership_epoch = membership_epoch + 1 WHERE device_id = ? AND scope_id = ?`,
		)
		.run(deviceId, scopeId);
const both = ["laptop", "phone"];

describe("devices that a Team change adds back", () => {
	it("gives an included device back every Space of the Team that it lost", async () => {
		await save(await review([exclude("phone")]));
		expect(members()).toEqual([["laptop"], ["laptop"]]);

		const reviewed = await review([include("phone")]);

		const back = [{ deviceId: "phone", reasons: [{ reason: "device_excluded" }] }];
		expect(reviewed.roster?.preview.scopes).toMatchObject([
			{ gains: ["phone"], returning: back, staysRemoved: [] },
			{ gains: ["phone"], returning: back, staysRemoved: [] },
		]);
		expect(await save(reviewed)).toEqual({ state: "saved" });
		expect(members()).toEqual([both, both]);
	});

	it("does so for a device that the Team already includes", async () => {
		endAccess("phone", "space-b");
		const reviewed = await review([include("phone")]);
		expect(reviewed.roster).toMatchObject({
			changes: [],
			edit: { returningDevices: [{ scopeId: "space-b", deviceId: "phone" }] },
		});
		await save(reviewed);
		expect(members()).toEqual([both, both]);
		expect(await review([include("phone")])).toMatchObject({ roster: null });
	});

	it("does so for the devices of a person who joins", async () => {
		coordinator.db.exec("DELETE FROM coordinator_team_members");
		for (const scopeId of SPACES) endAccess("phone", scopeId);
		const options = { addsBack: true, addIdentityId: "phone-person" };
		const reviewed = await review([], options);
		expect(reviewed.roster?.preview.scopes).toMatchObject([
			{ returning: [{ deviceId: "phone" }] },
			{ returning: [{ deviceId: "phone" }] },
		]);
	});

	it("leaves another lost device out", async () => {
		endAccess("laptop", "space-a");
		await save(await review([exclude("phone")]));
		const reviewed = await review([include("phone")]);
		expect(reviewed.roster?.preview.scopes).toMatchObject([
			{ returning: [{ deviceId: "phone" }], canReturn: [{ deviceId: "laptop" }] },
			{ returning: [{ deviceId: "phone" }], canReturn: [] },
		]);
		await save(reviewed);
		expect(members()).toEqual([["phone"], both]);
	});

	it("saves nothing while this device refuses a returning device", async () => {
		endAccess("phone", "space-a");
		const reviewed = await review([include("phone")]);
		db.prepare(
			`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
			 generation, reason_code, created_at, updated_at)
			 VALUES ('project', 'space-a', 'phone', 1, 'removed', 'then', 'then')`,
		).run();
		await expect(save(reviewed)).rejects.toMatchObject({ code: "device_refused_here" });
		expect(members()).toEqual([["laptop"], both]);
	});
});

it("asks for no returns unless the caller wants them", async () => {
	endAccess("phone", "space-a");
	coordinator.fetch.mockClear();
	expect(await review([include("phone")], {})).toMatchObject({ roster: null });
	await review([exclude("phone")], {});
	const bodies = coordinator.fetch.mock.calls.map(([, init]) => String(init.body));
	expect(bodies.some((body) => body.includes("device_choices"))).toBe(true);
	expect(bodies.some((body) => body.includes("returning_devices"))).toBe(false);
});

/** Answers each Team preview that asks for returns with this error. */
function refusePreview(status: number, error: string) {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (!String(init.body).includes("returning_devices") || !url.includes("/teams/"))
			return (await send?.(url, init)) as Response;
		const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
		return Response.json({ error, request_nonce: nonce }, { status });
	});
}

it("stops at an older coordinator", async () => {
	refusePreview(400, "roster_invalid");
	const outdated = { code: "coordinator_outdated" };
	await expect(review([exclude("phone")])).rejects.toMatchObject(outdated);
	// The Team has excluded it already, so only an entry of its own could still go.
	await decideInTeam(coordinator, inTeam, "excluded");
	await expect(review([exclude("phone")])).rejects.toMatchObject(outdated);
});

it("reviews direct access although something else in the Team has to be settled", async () => {
	await decideInTeam(coordinator, inTeam, "excluded");
	refusePreview(409, "audience_evidence_incomplete");
	const unsettled = { code: "audience_evidence_incomplete" };
	expect(await review([exclude("phone")])).toMatchObject({ roster: null });
	await expect(review([include("phone")])).rejects.toMatchObject(unsettled);
	await decideInTeam(coordinator, inTeam, "included");
	await expect(review([include("phone")])).rejects.toMatchObject(unsettled);
});
