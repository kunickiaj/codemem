import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
	giveOwner,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import { isTeamMemberRemoved } from "./team-member-removal-lookup.js";
import {
	commitTeamMemberRemoval,
	listRemovableRosterMembers,
	previewTeamMemberRemoval,
	type TeamMemberRemovalContext,
	type TeamMemberRemovalPreview,
} from "./team-member-removal-review.js";
import { teamWithAda } from "./team-with-ada-test-fixture.js";
import { initTestSchema } from "./test-utils.js";

const GROUP = "group-a";
const ZOE = "identity-invited-5f0c11d2a9";
const ZOES_NAME = "Zoe's phone (5f0c11d2)";
let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;
let context: TeamMemberRemovalContext;
let team: string;

const nameDevice = (deviceId: string, name: string | null) =>
	coordinator.db
		.prepare("UPDATE enrolled_devices SET display_name = ? WHERE device_id = ?")
		.run(name, deviceId);

/**
 * Ada and Zoe are on the Team's roster. This device knows only Ada. Zoe's phone has access to
 * `work` through the Team, and its own entry in `family`.
 */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-roster-member-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop", "phone", "other", "spare"],
		spaces: { work: ["laptop", "phone"], family: ["phone", "other"] },
	});
	db = new Database(":memory:");
	initTestSchema(db);
	const { remoteUrl, adminSecret, device } = coordinator.target;
	team = teamWithAda(db, { coordinatorId: remoteUrl, groupId: GROUP });
	giveOwner(coordinator, "laptop", "ada");
	giveOwner(coordinator, "phone", ZOE);
	giveOwner(coordinator, device.deviceId, "admin-there");
	nameDevice("laptop", "Ada's laptop");
	nameDevice("phone", "Zoe's phone");
	coordinator.db
		.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')")
		.run(team, GROUP);
	await storeRoster(
		coordinator,
		{ groupId: GROUP, teamId: team },
		{ people: ["ada", "admin-there", ZOE] },
	);
	coordinator.db.exec("DELETE FROM coordinator_space_audience_entries WHERE scope_id = 'work'");
	coordinator.db
		.prepare(
			"INSERT INTO coordinator_space_audience_entries VALUES ('work', 'team', ?, NULL, NULL)",
		)
		.run(team);
	const { deviceId, ...signer } = device;
	context = {
		coordinator: { remoteUrl, adminSecret, groupIds: [GROUP] },
		localIdentityId: "me",
		localDeviceId: deviceId,
		signer,
	};
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const previewOf = (identityId: string) =>
	previewTeamMemberRemoval(db, { teamId: team, identityId }, context);

async function ready(identityId = ZOE): Promise<TeamMemberRemovalPreview> {
	const preview = await previewOf(identityId);
	if (preview.state !== "ready") throw new Error(`The preview was refused: ${preview.error}`);
	return preview;
}

const commit = ({ identityId, expectedDigest, ownEntries }: TeamMemberRemovalPreview) =>
	commitTeamMemberRemoval(
		db,
		{
			teamId: team,
			identityId,
			expectedDigest,
			revokeInvitationIds: [],
			ownEntryDecisions: (ownEntries?.spaces ?? []).flatMap(({ scopeId, devices }) =>
				devices.map(({ deviceId }) => ({ scopeId, deviceId, decision: "take_out" as const })),
			),
		},
		context,
	);

/** Answers as `replace` says for the requests that match, and sends the others on. */
function intercept(
	matches: (url: string) => boolean,
	replace: (send: () => Promise<Response>) => Promise<Response>,
) {
	const send = coordinator.fetch.getMockImplementation();
	if (!send) throw new Error("The coordinator doesn't answer.");
	coordinator.fetch.mockImplementation(async (url, init) =>
		matches(url) ? replace(() => send(url, init)) : send(url, init),
	);
	return () => coordinator.fetch.mockImplementation(send);
}
const isRosterRead = (url: string) => url.includes(`/teams/${encodeURIComponent(team)}/`);
const removalsThere = () =>
	coordinator.db
		.prepare("SELECT identity_id FROM coordinator_team_member_removals ORDER BY 1")
		.pluck()
		.all();

it("reviews and removes somebody whom only the coordinator has", async () => {
	const preview = await ready();

	expect(preview).toMatchObject({
		displayName: ZOES_NAME,
		devices: [{ deviceId: "phone", displayName: "Zoe's phone" }],
		ownEntries: { spaces: [{ scopeId: "family", devices: [{ deviceId: "phone" }] }] },
		teamAccess: { ended: 1, spaces: [{ scopeId: "work", ends: [{ deviceId: "phone" }] }] },
	});
	expect(preview.alreadyRemoved).toBeUndefined();

	expect(await commit(preview)).toMatchObject({ state: "removed", appliedHere: true });
	expect(removalsThere()).toEqual([ZOE]);
	expect(isTeamMemberRemoved(db, team, ZOE)).toBe(true);
	expect(coordinator.membersOf("work")).toEqual(["laptop"]);
	expect(coordinator.membersOf("family")).toEqual(["other"]);
	expect(await previewOf(ZOE)).toEqual({
		state: "rejected",
		error: "member_already_removed",
		accessChecked: true,
	});
});

const person = (identityId: string, name: string) =>
	db
		.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES (?, ?, 0, 'active', 'then', 'then')`,
		)
		.run(identityId, name);

/** This device has one more device as the person's. */
const recordHere = (deviceId: string, identityId: string) =>
	db
		.prepare(
			`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			 revision, migration_state, idempotency_key, created_at, updated_at)
			 VALUES (?, ?, ?, 'active', 'test', 'r1', 'user_managed', ?, 'then', 'then')`,
		)
		.run(deviceId, identityId, deviceId, deviceId);

const membership = (status: string, identityId = ZOE) =>
	db
		.prepare(
			`INSERT INTO policy_team_memberships(team_id, identity_id, role, status, provenance,
			 revision, migration_state, idempotency_key, created_at, updated_at)
			 VALUES (?, ?, 'member', ?, 'test', 'r1', 'user_managed', 'zoe', 'then', 'then')`,
		)
		.run(team, identityId, status);

it.each([
	["a membership without a person", () => membership("active")],
	[
		"a membership that ended here",
		() => {
			person(ZOE, "Zoe");
			membership("revoked");
		},
	],
])("removes somebody whose record here is %s", async (_what, arrange) => {
	db.pragma("foreign_keys = OFF");
	arrange();
	const preview = await ready();
	expect(preview.displayName).toBe(ZOES_NAME);
	expect(await commit(preview)).toMatchObject({ state: "removed" });
	expect(removalsThere()).toEqual([ZOE]);
});

it("finishes a removal that stopped halfway, although this device has no record", async () => {
	const restore = intercept(
		(url) => url.endsWith("/scopes/family/audience/reviewed-projects"),
		async () => {
			throw new TypeError("fetch failed");
		},
	);
	expect(await commit(await ready())).toMatchObject({ state: "incomplete" });
	restore();

	const again = await ready();
	expect(again).toMatchObject({ alreadyRemoved: true, displayName: ZOES_NAME });
	expect(await commit(again)).toMatchObject({ state: "removed" });
	expect(coordinator.membersOf("family")).toEqual(["other"]);
});

it("finishes a removal that another admin device recorded", async () => {
	await commit(await ready());
	db.exec(
		"DELETE FROM policy_team_member_removals; DELETE FROM policy_team_member_removal_enforcements",
	);
	expect(await previewOf(ZOE)).toMatchObject({
		error: "member_already_removed",
		accessChecked: true,
	});
});

it("says that somebody is gone only when the roster says so", async () => {
	expect(await previewOf("nobody")).toEqual({ state: "rejected", error: "member_not_found" });

	for (const table of ["coordinator_team_members", "coordinator_teams"])
		coordinator.db.prepare(`DELETE FROM ${table} WHERE team_id = ?`).run(team);
	expect(await previewOf(ZOE)).toEqual({ state: "rejected", error: "member_unknown_here" });
	intercept(isRosterRead, async () => Response.json({ error: "team_not_found" }, { status: 404 }));
	expect(await previewOf(ZOE)).toEqual({ state: "rejected", error: "member_unknown_here" });
});

it.each([
	[
		"can't be reached",
		() => Promise.reject(new TypeError("fetch failed")),
		"coordinator_unavailable",
	],
	[
		"fails",
		async () => Response.json({ error: "internal" }, { status: 500 }),
		"coordinator_unavailable",
	],
	["answers with something else", async () => Response.json({}), "coordinator_unavailable"],
	[
		"doesn't know the request",
		async () => new Response("no", { status: 404 }),
		"coordinator_unavailable",
	],
	[
		"limits requests",
		async () => Response.json({ error: "rate_limited" }, { status: 429 }),
		"rate_limited",
	],
] as const)(
	"doesn't say that somebody is gone when the coordinator %s",
	async (_what, answer, error) => {
		const preview = await ready();
		const restore = intercept(() => true, answer as () => Promise<Response>);

		expect(await previewOf(ZOE)).toEqual({ state: "rejected", error });
		expect(await commit(preview)).toEqual({ state: "rejected", error });
		expect(await listRemovableRosterMembers(db, { teamId: team }, context)).toEqual({
			state: "rejected",
			error,
		});
		restore();
		expect(removalsThere()).toEqual([]);

		const restoreRoster = intercept(isRosterRead, answer as () => Promise<Response>);
		expect(await previewOf(ZOE)).toEqual({ state: "rejected", error });
		restoreRoster();
	},
);

it("asks for another review when the person's devices changed", async () => {
	const preview = await ready();
	giveOwner(coordinator, "other", ZOE);
	expect(await commit(preview)).toEqual({ state: "rejected", error: "removal_preview_stale" });
	expect(removalsThere()).toEqual([]);
});

it("asks for another review when the person has one more device, also without any access", async () => {
	const preview = await ready();
	coordinator.db
		.prepare("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = 'spare'")
		.run(ZOE);
	expect(await commit(preview)).toEqual({ state: "rejected", error: "removal_preview_stale" });
	expect((await ready()).devices.map(({ deviceId }) => deviceId)).toEqual(["phone", "spare"]);
});

it("doesn't take a group whose state can't be read for one without rosters", async () => {
	context = { ...context, actions: { readGroupAccess: async () => null } };
	expect(await previewOf(ZOE)).toEqual({ state: "rejected", error: "coordinator_unavailable" });
	expect(await listRemovableRosterMembers(db, { teamId: team }, context)).toEqual({
		state: "rejected",
		error: "coordinator_unavailable",
	});
});

it("refuses to remove the person who asks, under whatever ID the coordinator has them", async () => {
	expect(await previewOf("me")).toEqual({ state: "rejected", error: "cannot_remove_yourself" });
	expect(await previewOf("admin-there")).toEqual({
		state: "rejected",
		error: "cannot_remove_yourself",
	});
});

it("refuses to remove the person who asks, also when a record here has them under that ID", async () => {
	person("admin-there", "Somebody");
	membership("active", "admin-there");
	const error = "cannot_remove_yourself";
	expect(await previewOf("admin-there")).toEqual({ state: "rejected", error });
	const digest = { identityId: "admin-there", expectedDigest: "0".repeat(64) };
	expect(await commit(digest as TeamMemberRemovalPreview)).toEqual({ state: "rejected", error });
	expect(removalsThere()).toEqual([]);
});

it("doesn't list a device that the coordinator also has as somebody else's", async () => {
	giveOwner(coordinator, "spare", "ada");
	coordinator.db
		.prepare("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = 'spare'")
		.run(ZOE);
	expect((await ready()).devices.map(({ deviceId }) => deviceId)).toEqual(["phone"]);
	expect((await ready("ada")).devices.map(({ deviceId }) => deviceId)).not.toContain("spare");
});

it("leaves out a device recorded here as the person's that the coordinator has as another's", async () => {
	recordHere("other", "ada");
	recordHere("spare", "ada");
	giveOwner(coordinator, "other", ZOE);
	const devices = async (identityId: string) =>
		(await ready(identityId)).devices.map(({ deviceId }) => deviceId);

	// The coordinator has nobody for the spare one, so nothing contradicts the record here.
	expect(await devices("ada")).toEqual(["laptop", "spare"]);
	expect(await devices(ZOE)).toEqual(["other", "phone"]);
});

it("lists the coordinator's devices for somebody whose record here has none", async () => {
	person(ZOE, "Zoe");
	const before = await ready();
	membership("active");
	const preview = await ready();
	expect(preview).toMatchObject({
		displayName: "Zoe",
		devices: [{ deviceId: "phone", displayName: "Zoe's phone" }],
	});
	// The same person with the same devices, so a record that arrives doesn't undo a review.
	expect(preview.expectedDigest).toBe(before.expectedDigest);
});

it("shortens a long device name from this device's own record too", async () => {
	expect((await ready("ada")).devices.length).toBeGreaterThan(0);
	db.prepare("UPDATE identity_devices SET display_name = ?").run("x".repeat(200));
	for (const { displayName } of (await ready("ada")).devices)
		expect(displayName.length).toBeLessThanOrEqual(80);
});

it("asks for no roster when this device has a record", async () => {
	const asked = vi.fn();
	intercept(isRosterRead, async (send) => {
		asked();
		return send();
	});
	expect(await ready("ada")).toMatchObject({ displayName: "Ada" });
	expect(asked).not.toHaveBeenCalled();
});

it("lists who can be removed, without the person who asks and without the removed", async () => {
	const list = () => listRemovableRosterMembers(db, { teamId: team }, context);
	expect(await list()).toEqual({
		state: "listed",
		people: [
			{ identityId: "ada", displayName: "Ada's laptop (ada)" },
			{ identityId: ZOE, displayName: ZOES_NAME },
		],
	});
	await commit(await ready());
	expect(await list()).toMatchObject({ people: [{ identityId: "ada" }] });
});

it.each([
	["a\u202eb\u0000c\n  d\u200b", "ab c d (5f0c11d2)"],
	["x".repeat(200), `${"x".repeat(80)} (5f0c11d2)`],
	["\u200b \u2066", "Unnamed person (5f0c11d2)"],
	[null, "Unnamed person (5f0c11d2)"],
])("shows the device name %j so that it can be read", async (name, shown) => {
	nameDevice("phone", name);
	const { displayName, devices, ownEntries, teamAccess } = await ready();
	expect(displayName).toBe(shown);
	const label = shown.startsWith("Unnamed") ? "phone" : shown.replace(" (5f0c11d2)", "");
	const phone = { deviceId: "phone", displayName: label };
	expect(devices).toEqual([phone]);
	expect(ownEntries?.spaces[0]?.devices).toMatchObject([phone]);
	expect(teamAccess?.spaces[0]?.ends).toEqual([phone]);
});

it("shows the whole ID when two people's differ only in how they start", async () => {
	const twin = ZOE.replace("identity-invited-", "identity-");
	giveOwner(coordinator, "other", twin);
	nameDevice("other", "Zoe's phone");
	await storeRoster(
		coordinator,
		{ groupId: GROUP, teamId: team },
		{ people: ["ada", "admin-there", twin, ZOE] },
	);
	expect((await ready()).displayName).toBe(`Zoe's phone (${ZOE})`);
	expect((await ready(twin)).displayName).toBe(`Zoe's phone (${twin})`);
});

it("shows more of the ID when another person's starts the same way", async () => {
	const twin = `${ZOE.slice(0, -2)}ff`;
	giveOwner(coordinator, "other", twin);
	await storeRoster(
		coordinator,
		{ groupId: GROUP, teamId: team },
		{ people: ["ada", "admin-there", twin, ZOE] },
	);
	expect((await ready()).displayName).toBe("Zoe's phone (5f0c11d2a)");
});
