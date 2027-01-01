import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTestSchema, type MemoryStore, readCoordinatorSyncConfig } from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
	giveOwner,
	storeRoster,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { teamWithAda } from "../../../core/src/team-with-ada-test-fixture.js";
import { teamMemberRemovalRoutes } from "./team-member-removal.js";

const GROUP = "group-a";
let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;
let routes: ReturnType<typeof teamMemberRemovalRoutes>;
let team: string;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "viewer-remove-person-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	// The fixture's admin device keeps its key here.
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop", "other"],
		spaces: { work: ["laptop", "other"], family: ["laptop"] },
	});
	db = new Database(":memory:");
	initTestSchema(db);
	const { remoteUrl, adminSecret, device } = coordinator.target;
	team = teamWithAda(db, { coordinatorId: remoteUrl, groupId: GROUP });
	const store = {
		db,
		actorId: "me",
		deviceId: device.deviceId,
		dbPath: device.dbPath,
	} as unknown as MemoryStore;
	routes = teamMemberRemovalRoutes(() => store, {
		readCoordinatorConfig: () => ({
			...readCoordinatorSyncConfig({}),
			syncCoordinatorUrl: remoteUrl,
			syncCoordinatorGroups: [GROUP],
			syncCoordinatorAdminSecret: adminSecret,
		}),
	});
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

interface Preview {
	expectedDigest: string;
	keepReview?: string;
	ownEntries: { spaces: { scopeId: string; devices: { deviceId: string }[] }[] };
}

async function post(path: "people" | "preview" | "commit", body: Record<string, unknown>) {
	const response = await routes.request(
		`/api/sync/recipient-policy/v1/teams/${team}/member-removals/${path}`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ identityId: "ada", ...body }),
		},
	);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const entries = () =>
	coordinator.db
		.prepare("SELECT scope_id, subject_id FROM coordinator_space_audience_entries ORDER BY 1, 2")
		.raw()
		.all();

/** Zoe joined with `other`. Only the coordinator has her in the Team. */
async function zoeJoins() {
	giveOwner(coordinator, "laptop", "ada");
	giveOwner(coordinator, "other", "zoe");
	coordinator.db
		.prepare("UPDATE enrolled_devices SET display_name = 'Zoe phone' WHERE device_id = 'other'")
		.run();
	coordinator.db
		.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')")
		.run(team, GROUP);
	await storeRoster(coordinator, { groupId: GROUP, teamId: team }, { people: ["ada", "zoe"] });
}

it("lists and removes somebody whom this device has no record of", async () => {
	expect(await post("people", {})).toEqual({
		status: 200,
		body: { state: "listed", people: null },
	});
	await zoeJoins();
	expect(await post("people", {})).toMatchObject({
		status: 200,
		body: {
			people: [{ identityId: "ada" }, { identityId: "zoe", displayName: "Zoe phone (zoe)" }],
		},
	});
	const zoe = { identityId: "zoe" };
	const preview = await post("preview", zoe);
	expect(preview).toMatchObject({ status: 200, body: { displayName: "Zoe phone (zoe)" } });

	const { expectedDigest } = preview.body;
	const ownEntryDecisions = [{ scopeId: "work", deviceId: "other", decision: "take_out" }];
	const commit = { ...zoe, expectedDigest, revokeInvitationIds: [], ownEntryDecisions };
	expect(await post("commit", commit)).toMatchObject({ status: 200, body: { state: "removed" } });
	expect(coordinator.membersOf("work")).toEqual(["laptop"]);
});

it("answers that a person is gone only when the coordinator says so", async () => {
	const nobody = { identityId: "nobody" };
	expect(await post("preview", nobody)).toEqual({
		status: 404,
		body: { error: "member_unknown_here" },
	});
	await zoeJoins();
	expect(await post("preview", nobody)).toEqual({
		status: 404,
		body: { error: "member_not_found" },
	});
	coordinator.fetch.mockRejectedValue(new TypeError("fetch failed"));
	for (const path of ["people", "preview"] as const)
		expect(await post(path, { identityId: "zoe" })).toEqual({
			status: 503,
			body: { error: "coordinator_unavailable" },
		});
});

/** The preview, and a commit of it that keeps the entries in the Spaces to keep. */
async function reviewed(keepIn: readonly string[] = []) {
	const preview = (await post("preview", {})).body as unknown as Preview;
	const ownEntryDecisions = preview.ownEntries.spaces.flatMap(({ scopeId, devices }) =>
		devices.map(({ deviceId }) => ({
			scopeId,
			deviceId,
			decision: keepIn.includes(scopeId) ? "keep" : "take_out",
		})),
	);
	const { expectedDigest, keepReview } = preview;
	return { expectedDigest, revokeInvitationIds: [], ownEntryDecisions, keepReview };
}

it("takes the person's devices out of the Spaces as decided", async () => {
	const commit = await reviewed(["family"]);

	const answer = await post("commit", commit);

	expect(answer).toMatchObject({
		status: 200,
		body: {
			state: "removed",
			ownEntries: { checked: true, kept: [{ scopeId: "family", deviceId: "laptop" }] },
			stillListed: [],
		},
	});
	expect(entries()).toEqual([
		["family", "laptop"],
		["work", "other"],
	]);
});

it("changes nothing without one well-formed decision for each entry", async () => {
	const commit = await reviewed();
	const before = entries();
	const [first] = commit.ownEntryDecisions;

	for (const ownEntryDecisions of [
		[],
		[first],
		[{ ...first, decision: "later" }],
		"take_out",
		undefined,
	]) {
		const answer = await post("commit", { ...commit, ownEntryDecisions });
		expect(answer).toEqual({ status: 400, body: { error: "invalid_input" } });
	}
	expect(entries()).toEqual(before);
});

it("says what is still listed when the review of a kept entry isn't sent back", async () => {
	const { keepReview, ...commit } = await reviewed(["family"]);
	expect(keepReview).toEqual(expect.any(String));
	const outcome = {
		status: 200,
		body: { state: "removed", stillListed: [{ scopeId: "family", deviceId: "laptop" }] },
	};
	expect(await post("commit", commit)).toMatchObject(outcome);
	// One that can't be used doesn't stop the removal either.
	for (const unusable of [7, null, "x".repeat(2_000_001)]) {
		const again = await reviewed(["family"]);
		expect(await post("commit", { ...again, keepReview: unusable })).toMatchObject(outcome);
	}
});

it("says that no access is left when a finished removal is reviewed again", async () => {
	await post("commit", await reviewed());

	expect(await post("preview", {})).toEqual({
		status: 409,
		body: { error: "member_already_removed", accessChecked: true },
	});
});

/** Files a Project into a Space, as another admin's change would. */
const file = (projectName: string) =>
	coordinator.db
		.prepare("INSERT INTO coordinator_project_spaces VALUES (?, ?, 'work', '[]', 3, 'then')")
		.run(GROUP, projectName);

it("lists the Projects filed in each Space, and refuses a commit after a list changed", async () => {
	file("garden");
	const preview = (await post("preview", {})).body as unknown as {
		ownEntries: { spaces: { scopeId: string; projects: unknown }[] };
	};
	expect(preview.ownEntries.spaces.map(({ scopeId, projects }) => [scopeId, projects])).toEqual([
		["family", []],
		["work", [{ projectName: "garden", revision: 3 }]],
	]);
	const commit = await reviewed();
	const before = entries();
	file("orchard");

	expect(await post("commit", commit)).toEqual({
		status: 409,
		body: { error: "removal_preview_stale" },
	});
	expect(entries()).toEqual(before);
});

it("names a Space whose Projects changed while the removal was saving", async () => {
	const commit = await reviewed();
	const send = coordinator.fetch.getMockImplementation();
	if (!send) throw new Error("The coordinator doesn't answer.");
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (url.endsWith("/scopes/work/audience/reviewed-projects")) file("garden");
		return send(url, init);
	});

	expect(await post("commit", commit)).toMatchObject({
		status: 200,
		body: {
			state: "incomplete",
			ownEntries: {
				remaining: [{ scopeId: "work", deviceId: "laptop", problem: "audience_projects_changed" }],
			},
		},
	});
});
