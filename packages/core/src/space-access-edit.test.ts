import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type AdoptedCoordinator, adoptedCoordinator } from "./adopted-coordinator-test-fixture.js";
import {
	type AccessReview,
	reviewSpaceAccess,
	type SpaceAccessContext,
	saveSpaceAccess,
} from "./space-access-edit.js";
import type { SpaceAccessChange } from "./space-access-entries.js";
import { GROUP_ID as GROUP, NOW, PROJECT, quarantinedTeam } from "./team-recovery-test-fixtures.js";
import { initTestSchema } from "./test-utils.js";

/** Holds the Project of the Team on this device. */
const SPACE = "scope-engineering";
const OTHER = "scope-other";
const CONFIRMED = { adminDevicesUpgraded: true };

let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;
let context: SpaceAccessContext;

/** A Team that includes `device-a` and `device-b`, and whose setup left `device-c` out. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-space-access-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	db = new Database(":memory:");
	await quarantinedTeam(db);
	db.exec(`UPDATE policy_teams SET status = 'active', migration_state = 'completed';
		UPDATE legacy_team_setup_drafts
		 SET finish_digest = (SELECT finish_digest FROM legacy_team_setup_completions);
		UPDATE project_recipients SET status = 'active', migration_state = 'completed'`);
	db.prepare(
		`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, priority,
		 source, created_at, updated_at) VALUES (?, ?, ?, 0, 'user', ?, ?)`,
	).run(PROJECT, PROJECT, SPACE, NOW, NOW);
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["device-a", "device-b", "device-d"],
		spaces: { [SPACE]: ["device-a"], [OTHER]: ["device-a"] },
	});
	context = { target: coordinator.target, db };
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const change = (changes: Partial<SpaceAccessChange> = {}): SpaceAccessChange => ({
	groupId: GROUP,
	scopeId: SPACE,
	addDeviceIds: [],
	removeDeviceIds: [],
	...changes,
});
const review = (...changes: SpaceAccessChange[]) => reviewSpaceAccess(context, changes);
const exclude = (deviceId: string) =>
	db
		.prepare("UPDATE policy_team_device_decisions SET decision = 'excluded' WHERE device_id = ?")
		.run(deviceId);
/** The requests to save that were sent, by the end of their path. */
const savePaths = () =>
	coordinator.fetch.mock.calls.flatMap(([url, init]) => {
		const path = /\/audience(\/reviewed-projects)?$/u.exec(String(url));
		return init.method === "POST" && path ? [path[0]] : [];
	});
const saves = () => savePaths().length;
/** Files a Project into the Space, as another admin's change would. */
const file = (name: string, scopeId = SPACE) =>
	coordinator.db
		.prepare("INSERT INTO coordinator_project_spaces VALUES (?, ?, ?, '[]', 3, 'then')")
		.run(GROUP, name, scopeId);

/** Answers as a coordinator that lists no Projects and takes the earlier save. */
function olderCoordinator() {
	const send = coordinator.fetch.getMockImplementation();
	let planned: Record<string, unknown> = {};
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (init.method === "POST" && url.endsWith("/audience")) {
			const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
			const revision = Number(planned.revision) + 1;
			return Response.json({ ...planned, revision, commit_id: "older", request_nonce: nonce });
		}
		const answer = (await send?.(url, init)) as Response;
		if (!url.endsWith("/preview")) return answer;
		const { projects: _, ...body } = (await answer.json()) as Record<string, unknown>;
		planned = body;
		return Response.json(body);
	});
}

it("adds and removes devices in several Spaces, after a review that changes nothing", async () => {
	const reviewed = await review(
		change({ addDeviceIds: ["device-b"] }),
		change({ scopeId: OTHER, addDeviceIds: ["device-d"], removeDeviceIds: ["device-a"] }),
	);

	expect(reviewed).toMatchObject({
		localCheck: "checked",
		spaces: [
			{ preview: { gains: ["device-b"], loses: [] }, refusedHere: [] },
			{ preview: { gains: ["device-d"], loses: ["device-a"] }, refusedHere: [] },
		],
	});
	expect(coordinator.membersOf(SPACE)).toEqual(["device-a"]);

	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toEqual([
		{ scopeId: SPACE, state: "saved" },
		{ scopeId: OTHER, state: "saved" },
	]);
	expect(coordinator.membersOf(SPACE)).toEqual(["device-a", "device-b"]);
	expect(coordinator.membersOf(OTHER)).toEqual(["device-d"]);
});

it("reviews the Projects filed in each Space, and saves only while they are the same", async () => {
	file("garden");
	file("orchard", OTHER);
	const reviewed = await review(
		change({ addDeviceIds: ["device-b"] }),
		change({ scopeId: OTHER, addDeviceIds: ["device-d"] }),
	);
	expect(reviewed.spaces.map(({ projects }) => projects)).toEqual([
		[{ projectName: "garden", revision: 3 }],
		[{ projectName: "orchard", revision: 3 }],
	]);

	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toEqual([
		{ scopeId: SPACE, state: "saved" },
		{ scopeId: OTHER, state: "saved" },
	]);
	expect(savePaths()).toEqual(Array(2).fill("/audience/reviewed-projects"));
});

it("doesn't save a Space whose filed Projects changed, nor the Spaces after it", async () => {
	const reviewed = await review(
		change({ addDeviceIds: ["device-b"] }),
		change({ scopeId: OTHER, addDeviceIds: ["device-d"] }),
	);
	file("garden");

	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([
		{ scopeId: SPACE, state: "not_saved", error: { code: "audience_projects_changed" } },
		{ scopeId: OTHER, state: "not_started" },
	]);
	expect(coordinator.membersOf(SPACE)).toEqual(["device-a"]);
	expect(coordinator.membersOf(OTHER)).toEqual(["device-a"]);
});

it("uses the earlier save for a coordinator that lists no Projects", async () => {
	olderCoordinator();
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	expect(reviewed.spaces[0]?.projects).toBeNull();

	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toEqual([
		{ scopeId: SPACE, state: "saved" },
	]);
	expect(savePaths()).toEqual(["/audience"]);
});

it("saves nothing in any Space while this device refuses one of the devices", async () => {
	exclude("device-b");
	const reviewed = await review(
		change({ scopeId: OTHER, addDeviceIds: ["device-d"] }),
		change({ addDeviceIds: ["device-b"] }),
	);

	expect(reviewed.spaces[1]?.refusedHere).toEqual([
		{ deviceId: "device-b", refusals: [{ reason: "excluded", teamId: expect.any(String) }] },
	]);
	await expect(saveSpaceAccess(context, reviewed, CONFIRMED)).rejects.toMatchObject({
		code: "device_refused_here",
		scopeId: SPACE,
		subjectId: "device-b",
	});
	expect(saves()).toBe(0);
});

it("asks this device's rule again when it saves", async () => {
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	exclude("device-b");
	await expect(saveSpaceAccess(context, reviewed, CONFIRMED)).rejects.toMatchObject({
		code: "device_refused_here",
	});
	expect(saves()).toBe(0);
});

it("stops when this device starts to refuse a device between two Spaces", async () => {
	const reviewed = await review(
		change({ scopeId: OTHER, addDeviceIds: ["device-d"] }),
		change({ addDeviceIds: ["device-b"] }),
	);
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementationOnce(async (url, init) => {
		exclude("device-b");
		return (await send?.(url, init)) as Response;
	});

	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([
		{ state: "saved" },
		{ state: "not_saved", error: { code: "device_refused_here" } },
	]);
	expect(coordinator.membersOf(SPACE)).toEqual(["device-a"]);
});

it("checks a new entry that gives no access yet, because the device is turned off", async () => {
	exclude("device-b");
	coordinator.db
		.prepare("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'device-b'")
		.run();

	const { spaces } = await review(change({ addDeviceIds: ["device-b"] }));

	expect(spaces).toMatchObject([
		{ preview: { gains: [] }, refusedHere: [{ deviceId: "device-b" }] },
	]);
});

it("checks a device that gains access although the change doesn't name it", async () => {
	coordinator.db
		.prepare(
			`INSERT INTO coordinator_space_audience_entries
			 SELECT ?, 'device', device_id, fingerprint, NULL FROM enrolled_devices
			 WHERE device_id = 'device-b'`,
		)
		.run(SPACE);
	exclude("device-b");

	const { spaces } = await review(change({ addDeviceIds: ["device-d"] }));

	expect(spaces).toMatchObject([
		{
			preview: { gains: ["device-b", "device-d"] },
			refusedHere: [{ deviceId: "device-b" }],
		},
	]);
});

it("says that it couldn't check when this device has no sharing records", async () => {
	const empty = new Database(":memory:");
	initTestSchema(empty);
	try {
		const changes = [change({ addDeviceIds: ["device-b"] })];
		const reviewed = await reviewSpaceAccess({ ...context, db: empty }, changes);
		expect(reviewed).toMatchObject({ localCheck: "no_records", spaces: [{ refusedHere: [] }] });
	} finally {
		empty.close();
	}
});

it("needs the confirmation for the first added device before it saves anything", async () => {
	const reviewed = await review(
		change({ removeDeviceIds: ["device-a"] }),
		change({ scopeId: OTHER, addDeviceIds: ["device-b"] }),
	);
	await expect(
		saveSpaceAccess(context, reviewed, { adminDevicesUpgraded: false }),
	).rejects.toMatchObject({ code: "upgrade_confirmation_required", scopeId: OTHER });
	expect(saves()).toBe(0);
});

it("stops at the first Space that isn't saved, and says which ones are", async () => {
	const third = "scope-third";
	const reviewed = await review(
		change({ addDeviceIds: ["device-b"] }),
		change({ scopeId: OTHER, addDeviceIds: ["device-b"] }),
	);
	const [first, second] = reviewed.spaces;
	if (!first || !second) throw new Error("The review has no Spaces.");
	const last = { ...first, edit: { ...first.edit, scopeId: third } };
	await saveSpaceAccess(
		context,
		await review(change({ scopeId: OTHER, addDeviceIds: ["device-d"] })),
		CONFIRMED,
	);

	const spaces: AccessReview["spaces"] = [first, second, last];
	expect(await saveSpaceAccess(context, { ...reviewed, spaces }, CONFIRMED)).toMatchObject([
		{ scopeId: SPACE, state: "saved" },
		{ scopeId: OTHER, state: "not_saved", error: { code: "audience_revision_conflict" } },
		{ scopeId: third, state: "not_started" },
	]);
});

/** The next request reaches the coordinator or doesn't, and its answer gets lost either way. */
function loseAnswer({ arrives }: { arrives: boolean }, afterwards?: () => Promise<unknown>) {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementationOnce(async (url, init) => {
		if (arrives) await send?.(url, init);
		await afterwards?.();
		throw new TypeError("fetch failed");
	});
}

it("finds out that a save without an answer took effect", async () => {
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	loseAnswer({ arrives: true });
	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toEqual([
		{ scopeId: SPACE, state: "saved", withoutAnswer: true },
	]);
});

it("finds out about a save without an answer when the same Projects are still filed", async () => {
	file("garden");
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	loseAnswer({ arrives: true });
	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toEqual([
		{ scopeId: SPACE, state: "saved", withoutAnswer: true },
	]);
});

it.each([
	["another Project was filed", () => void file("orchard")],
	[
		"a filed Project was written again",
		() => void coordinator.db.exec("UPDATE coordinator_project_spaces SET revision = 4"),
	],
	[
		"a filed Project was deleted",
		() => void coordinator.db.exec("DELETE FROM coordinator_project_spaces"),
	],
])("doesn't call a save without an answer saved when %s", async (_when, changeProjects) => {
	file("garden");
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	loseAnswer({ arrives: true }, async () => changeProjects());
	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([{ state: "unknown" }]);
});

it("doesn't take another admin's same change for a save that was refused", async () => {
	const wanted = change({ addDeviceIds: ["device-b"] });
	const reviewed = await review(wanted);
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementationOnce(async (url, init) => {
		file("garden");
		expect((await send?.(url, init))?.status).toBe(409);
		await saveSpaceAccess(context, await review(wanted), CONFIRMED);
		throw new TypeError("fetch failed");
	});

	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([{ state: "unknown" }]);
	expect(coordinator.membersOf(SPACE)).toEqual(["device-a", "device-b"]);
});

it("doesn't claim to know when a request may still be on its way", async () => {
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	loseAnswer({ arrives: false });
	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([{ state: "unknown" }]);
});

it("doesn't take the entries alone as proof of a save without an answer", async () => {
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	loseAnswer({ arrives: false }, async () =>
		coordinator.db.exec(`UPDATE coordinator_managed_scopes SET revision = 2 WHERE scope_id = '${SPACE}';
			INSERT INTO coordinator_space_audience_entries
			SELECT '${SPACE}', 'device', device_id, fingerprint, NULL FROM enrolled_devices
			WHERE device_id = 'device-b'`),
	);
	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([{ state: "unknown" }]);
});

it("doesn't call a save without an answer saved when somebody else lost access", async () => {
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	expect(reviewed.spaces[0]?.preview.unchanged).toEqual(["device-a"]);
	loseAnswer({ arrives: true }, async () =>
		coordinator.db.exec(
			"UPDATE coordinator_scope_memberships SET status = 'revoked' WHERE device_id = 'device-a'",
		),
	);
	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([{ state: "unknown" }]);
});

it("doesn't call a save without an answer saved when a membership is out of date", async () => {
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	loseAnswer({ arrives: true }, async () =>
		coordinator.db.exec(
			`UPDATE coordinator_scopes SET membership_epoch = membership_epoch + 5
			 WHERE scope_id = '${SPACE}'`,
		),
	);
	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([{ state: "unknown" }]);
});

it("doesn't call a save without an answer saved when the Space lists a device twice", async () => {
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	loseAnswer({ arrives: true }, async () => {
		const send = coordinator.fetch.getMockImplementation();
		coordinator.fetch.mockImplementation(async (url, init) => {
			const answer = (await send?.(url, init)) as Response;
			const body = (await answer.json()) as { members: object[] };
			return Response.json({ ...body, members: [body.members[0], body.members[0]] });
		});
	});
	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([{ state: "unknown" }]);
});

it("sees that another edit took the place of a save without an answer", async () => {
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	const other = await review(change({ addDeviceIds: ["device-d"] }));
	loseAnswer({ arrives: false }, () => saveSpaceAccess(context, other, CONFIRMED));
	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([
		{ state: "not_saved" },
	]);
	expect(coordinator.membersOf(SPACE)).toEqual(["device-a", "device-d"]);
});

it("doesn't claim to know when more than one edit was saved meanwhile", async () => {
	const reviewed = await review(change({ addDeviceIds: ["device-b"] }));
	loseAnswer({ arrives: true }, async () =>
		saveSpaceAccess(context, await review(change({ addDeviceIds: ["device-d"] })), CONFIRMED),
	);
	expect(await saveSpaceAccess(context, reviewed, CONFIRMED)).toMatchObject([{ state: "unknown" }]);
});

it.each<[string, Partial<SpaceAccessChange>, object]>([
	["nothing", {}, { code: "nothing_to_change" }],
	["a device that is in already", { addDeviceIds: ["device-a"] }, { code: "nothing_to_change" }],
	[
		"a device that isn't enrolled",
		{ addDeviceIds: ["device-x"] },
		{ code: "device_not_enrolled", subjectId: "device-x" },
	],
	[
		"taking out a device without an entry",
		{ removeDeviceIds: ["device-b"] },
		{ code: "device_without_entry", subjectId: "device-b" },
	],
	[
		"adding and taking out the same device",
		{ addDeviceIds: ["device-a"], removeDeviceIds: ["device-a"] },
		{ code: "added_and_removed", subjectId: "device-a" },
	],
])("refuses a change with %s", async (_what, changes, expected) => {
	await expect(review(change(changes))).rejects.toMatchObject({ scopeId: SPACE, ...expected });
});

it("renews the entry of a device whose key has changed", async () => {
	coordinator.db
		.prepare(
			"UPDATE coordinator_space_audience_entries SET key_fingerprint = ? WHERE subject_id = 'device-a'",
		)
		.run("a".repeat(64));

	const { spaces } = await review(change({ addDeviceIds: ["device-a"] }));

	expect(spaces[0]?.edit.entries).toEqual([
		expect.objectContaining({
			deviceId: "device-a",
			keyFingerprint: expect.not.stringMatching(/^a+$/u),
		}),
	]);
});
