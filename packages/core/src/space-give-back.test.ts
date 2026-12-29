import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	decideInTeam,
} from "./adopted-coordinator-test-fixture.js";
import { connect, type Database } from "./db.js";
import { reviewSpaceGiveBack, saveSpaceGiveBack } from "./space-give-back.js";

const space = { groupId: "group-a", scopeId: "space-a" };
const inTeam = { groupId: "group-a", teamId: "team-a", deviceId: "phone" };
const confirmation = { deviceIds: ["phone"], adminDevicesUpgraded: true };

let directory: string;
let coordinator: AdoptedCoordinator;
let db: Database;

/** The phone has lost the Space because its Team left it out, and the Team includes it again. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-give-back-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: ["laptop", "phone"],
		spaces: { "space-a": ["laptop", "phone"] },
	});
	addTeam(coordinator, { ...inTeam, scopeIds: ["space-a"] });
	await decideInTeam(coordinator, inTeam, "excluded");
	await decideInTeam(coordinator, inTeam, "included");
	expect(coordinator.membersOf("space-a")).toEqual(["laptop"]);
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
const refuseHere = () =>
	db
		.prepare(
			`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
			  generation, reason_code, created_at, updated_at)
			 VALUES ('https://git.example.test/acme/api.git', 'space-a', 'phone', 1, 'pending_revoke',
			  'then', 'then')`,
		)
		.run();

/** Lets the commit reach the coordinator or not, and gives no answer. */
function loseTheAnswer({ saved, reads }: { saved: boolean; reads: boolean }) {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (url.endsWith("/give-back")) {
			if (saved) await send?.(url, init);
			throw new TypeError("fetch failed");
		}
		if (!reads) throw new TypeError("fetch failed");
		return (await send?.(url, init)) as Response;
	});
}

it("gives the Space back to the device that was confirmed", async () => {
	const review = await reviewSpaceGiveBack(context(), space);
	expect(review).toMatchObject({
		preview: {
			devices: [{ deviceId: "phone", reasons: [{ teamId: "team-a", reason: "device_excluded" }] }],
		},
		localCheck: "no_records",
		refusedHere: [],
	});
	expect(await saveSpaceGiveBack(context(), review, confirmation)).toEqual({
		scopeId: "space-a",
		state: "saved",
	});
	expect(coordinator.membersOf("space-a")).toEqual(["laptop", "phone"]);
});

it("names a device that this device refuses, and never saves it", async () => {
	const before = await reviewSpaceGiveBack(context(), space);
	refuseHere();
	expect(await reviewSpaceGiveBack(context(), space)).toMatchObject({
		localCheck: "checked",
		refusedHere: [{ deviceId: "phone", refusals: [{ reason: "ending_unfinished" }] }],
	});
	await expect(saveSpaceGiveBack(context(), before, confirmation)).rejects.toMatchObject({
		code: "device_refused_here",
		subjectId: "phone",
	});
	expect(coordinator.membersOf("space-a")).toEqual(["laptop"]);
});

it.each([
	["saved it", { saved: true, reads: true }, "saved"],
	["didn't save it", { saved: false, reads: true }, "unknown"],
	["can't be asked again", { saved: true, reads: false }, "unknown"],
])("without an answer from a coordinator that %s", async (_what, answers, state) => {
	const review = await reviewSpaceGiveBack(context(), space);
	loseTheAnswer(answers);
	expect(await saveSpaceGiveBack(context(), review, confirmation)).toMatchObject({ state });
});

it.each([
	["is turned off", "UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'phone'"],
	[
		"is enrolled with another key",
		`UPDATE enrolled_devices SET fingerprint = '${"b".repeat(64)}' WHERE device_id = 'phone'`,
	],
	[
		"has the Space back, and other Projects are filed there",
		"INSERT INTO coordinator_project_spaces VALUES ('group-a', 'garden', 'space-a', '[]', 1, 'then')",
	],
	[
		"has a membership that is out of date",
		"UPDATE coordinator_scopes SET membership_epoch = 50 WHERE scope_id = 'space-a'",
	],
])("doesn't call a request without an answer saved when the device %s", async (_what, sql) => {
	const review = await reviewSpaceGiveBack(context(), space);
	loseTheAnswer({ saved: true, reads: true });
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (!url.endsWith("/give-back")) coordinator.db.exec(sql);
		return (await send?.(url, init)) as Response;
	});
	expect(await saveSpaceGiveBack(context(), review, confirmation)).toMatchObject({
		state: "unknown",
	});
	expect(coordinator.membersOf("space-a")).toContain("phone");
});

it("saves nothing when another Project was filed in the Space since the review", async () => {
	const review = await reviewSpaceGiveBack(context(), space);
	coordinator.db.exec(
		"INSERT INTO coordinator_project_spaces VALUES ('group-a', 'garden', 'space-a', '[]', 1, 'then')",
	);
	expect(await saveSpaceGiveBack(context(), review, confirmation)).toMatchObject({
		state: "not_saved",
		error: { code: "audience_plan_changed" },
	});
	expect(coordinator.membersOf("space-a")).toEqual(["laptop"]);
});

it("saves nothing when the Team has left the device out again", async () => {
	const review = await reviewSpaceGiveBack(context(), space);
	await decideInTeam(coordinator, inTeam, "excluded");
	expect(await saveSpaceGiveBack(context(), review, confirmation)).toMatchObject({
		state: "not_saved",
		error: { code: "audience_plan_changed" },
	});
});
