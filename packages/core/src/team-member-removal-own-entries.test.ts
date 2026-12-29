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
import { isAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import type { OwnEntryDecision } from "./own-space-entries.js";
import { isTeamMemberRemoved } from "./team-member-removal-lookup.js";
import {
	commitTeamMemberRemoval,
	previewTeamMemberRemoval,
	type TeamMemberRemovalContext,
	type TeamMemberRemovalPreview,
} from "./team-member-removal-review.js";
import { teamWithAda } from "./team-with-ada-test-fixture.js";
import { initTestSchema } from "./test-utils.js";

const GROUP = "group-a";
let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;
let context: TeamMemberRemovalContext;
let team: string;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-remove-person-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop", "phone", "other", "unknown"],
		spaces: {
			work: ["laptop", "phone", "other", "unknown"],
			family: ["laptop", "other"],
			empty: ["other"],
		},
	});
	coordinator.db.exec(`UPDATE enrolled_devices SET identity_id = 'ada' WHERE device_id = 'phone';
		UPDATE enrolled_devices SET identity_id = 'bob' WHERE device_id = 'other'`);
	db = new Database(":memory:");
	initTestSchema(db);
	const { remoteUrl, adminSecret, device } = coordinator.target;
	team = teamWithAda(db, { coordinatorId: remoteUrl, groupId: GROUP });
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

const ada = () => ({ teamId: team, identityId: "ada" });
const previewed = () => previewTeamMemberRemoval(db, ada(), context);

async function ready(): Promise<TeamMemberRemovalPreview> {
	const preview = await previewed();
	if (preview.state !== "ready") throw new Error(`The preview was refused: ${preview.error}`);
	return preview;
}

/** Takes out every entry that the preview lists, except those in the Spaces to keep. */
const decide = (
	{ ownEntries }: TeamMemberRemovalPreview,
	keepIn: readonly string[] = [],
): OwnEntryDecision[] =>
	(ownEntries?.spaces ?? []).flatMap(({ scopeId, devices }) =>
		devices.map(({ deviceId }) => ({
			scopeId,
			deviceId,
			decision: keepIn.includes(scopeId) ? ("keep" as const) : ("take_out" as const),
		})),
	);

const commit = (preview: TeamMemberRemovalPreview, ownEntryDecisions: OwnEntryDecision[]) =>
	commitTeamMemberRemoval(
		db,
		{
			...ada(),
			expectedDigest: preview.expectedDigest,
			revokeInvitationIds: [],
			ownEntryDecisions,
		},
		context,
	);

/** Answers as `replace` says for the requests that match, and sends the others on. */
function intercept(
	matches: (url: string, init: RequestInit) => boolean,
	replace: (send: () => Promise<Response>) => Promise<Response>,
) {
	const send = coordinator.fetch.getMockImplementation();
	if (!send) throw new Error("The coordinator doesn't answer.");
	coordinator.fetch.mockImplementation(async (url, init) =>
		matches(url, init) ? replace(() => send(url, init)) : send(url, init),
	);
	return () => coordinator.fetch.mockImplementation(send);
}
const savesOf = (scopeId: string) => (url: string, init: RequestInit) =>
	init.method === "POST" && url.endsWith(`/scopes/${scopeId}/audience/reviewed-projects`);
/** Files a Project into a Space, as another admin's change would. */
const file = (name: string, scopeId = "work") =>
	coordinator.db
		.prepare("INSERT INTO coordinator_project_spaces VALUES (?, ?, ?, '[]', 3, 'then')")
		.run(GROUP, name, scopeId);
const fail = async (): Promise<Response> => {
	throw new TypeError("fetch failed");
};

it("lists the person's entries in every Space, and the devices without a known owner", async () => {
	const { ownEntries } = await ready();

	expect(ownEntries).toEqual({
		spaces: [
			{
				scopeId: "family",
				label: "family",
				devices: [{ deviceId: "laptop", displayName: "laptop", otherOwners: [] }],
				holdsTeamProjects: false,
				gains: [],
				loses: ["laptop"],
				refusedHere: [],
				becomesPermanent: [],
				projects: [],
				digest: expect.any(String),
			},
			{
				scopeId: "work",
				label: "work",
				devices: [
					{ deviceId: "laptop", displayName: "laptop", otherOwners: [] },
					{ deviceId: "phone", displayName: "phone", otherOwners: [] },
				],
				holdsTeamProjects: true,
				gains: [],
				loses: ["laptop", "phone"],
				refusedHere: [],
				becomesPermanent: [],
				projects: [],
				digest: expect.any(String),
			},
		],
		withoutOwner: [{ deviceId: "unknown", displayName: "unknown", scopeIds: ["work"] }],
		archivedSpaces: [],
	});
});

it("finds a device that only its ownership record ties to the person", async () => {
	const phone = coordinator.db
		.prepare("SELECT public_key FROM enrolled_devices WHERE device_id = 'phone'")
		.pluck()
		.get() as string;
	coordinator.db
		.prepare(
			`INSERT INTO coordinator_device_ownership_bindings
			 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
			 VALUES ('phone', ?, 'ada', 'coordinator', 'binding', 'owner_enrollment', 'source', 'then')`,
		)
		.run(await ed25519KeyId(phone));
	coordinator.db.exec("UPDATE enrolled_devices SET identity_id = NULL WHERE device_id = 'phone'");

	const { ownEntries } = await ready();

	expect(ownEntries?.spaces[1]?.devices.map(({ deviceId }) => deviceId)).toContain("phone");
});

it("removes the person and ends the access of their devices", async () => {
	const preview = await ready();

	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "removed",
		appliedHere: true,
		ownEntries: { complete: true, kept: [], remaining: [] },
	});
	expect(isTeamMemberRemoved(db, team, "ada")).toBe(true);
	expect(coordinator.membersOf("work")).toEqual(["other", "unknown"]);
	expect(coordinator.membersOf("family")).toEqual(["other"]);
});

it("takes out an own entry in a Space that is shared with the Team as well", async () => {
	for (const deviceId of ["laptop", "phone"]) giveOwner(coordinator, deviceId, "ada");
	coordinator.db
		.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')")
		.run(team, GROUP);
	await storeRoster(coordinator, { groupId: GROUP, teamId: team }, { people: ["ada"] });
	coordinator.db
		.prepare(
			"INSERT INTO coordinator_space_audience_entries VALUES ('work', 'team', ?, NULL, NULL)",
		)
		.run(team);
	const preview = await ready();
	// The Team still gives the devices access before the removal.
	expect(preview.ownEntries?.spaces[1]).toMatchObject({ scopeId: "work", loses: [] });

	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "removed",
		ownEntries: { complete: true, remaining: [] },
	});
	expect(coordinator.membersOf("work")).toEqual(["other", "unknown"]);
});

it("keeps what the admin kept, and says so", async () => {
	const preview = await ready();

	expect(await commit(preview, decide(preview, ["family"]))).toMatchObject({
		state: "removed",
		ownEntries: { complete: true, kept: [{ scopeId: "family", deviceId: "laptop" }] },
	});
	expect(coordinator.membersOf("family")).toEqual(["laptop", "other"]);
});

it.each([
	["no decisions", () => []],
	["a decision too few", (all: OwnEntryDecision[]) => all.slice(1)],
	[
		"a decision about another device",
		([first, ...rest]: OwnEntryDecision[]) => [
			...rest,
			{ ...(first as OwnEntryDecision), deviceId: "other" },
		],
	],
	[
		"the same decision twice",
		(all: OwnEntryDecision[]) => [...all.slice(1), all[1] as OwnEntryDecision],
	],
])("refuses %s, and records nothing", async (_what, change) => {
	const preview = await ready();
	expect(await commit(preview, change(decide(preview)))).toEqual({
		state: "rejected",
		error: "invalid_input",
	});
	expect(isTeamMemberRemoved(db, team, "ada")).toBe(false);
});

it("doesn't report success when a Space can't be saved, and finishes in a second run", async () => {
	const preview = await ready();
	const restore = intercept(savesOf("family"), fail);

	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "incomplete",
		ownEntries: {
			complete: false,
			remaining: [{ scopeId: "family", deviceId: "laptop", problem: "outcome_unknown" }],
		},
	});
	expect(coordinator.membersOf("work")).toEqual(["other", "unknown"]);
	restore();

	const again = await ready();
	expect(again).toMatchObject({
		alreadyRemoved: true,
		ownEntries: { spaces: [{ scopeId: "family" }] },
	});
	expect(await commit(again, decide(again))).toMatchObject({ state: "removed" });
	expect(coordinator.membersOf("family")).toEqual(["other"]);
	expect(await previewed()).toEqual({
		state: "rejected",
		error: "member_already_removed",
		accessChecked: true,
	});
});

it("doesn't say that no access is left when the Team's group has changed meanwhile", async () => {
	const preview = await ready();
	expect(await commit(preview, decide(preview))).toMatchObject({ state: "removed" });
	intercept(
		(url) => url.endsWith("/scopes?include_inactive=1"),
		async (send) => {
			db.prepare("UPDATE policy_teams SET status = 'archived' WHERE team_id = ?").run(team);
			return send();
		},
	);
	expect(await previewed()).toEqual({ state: "rejected", error: "team_not_found" });
});

it("doesn't report success when the Spaces can't be read at the end", async () => {
	const preview = await ready();
	let offline = false;
	intercept(
		(url, init) => offline || savesOf("work")(url, init),
		async () => {
			offline = true;
			return fail();
		},
	);
	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "incomplete",
		ownEntries: {
			remaining: [
				{ scopeId: "work", deviceId: "laptop" },
				{ scopeId: "work", deviceId: "phone" },
			],
		},
	});
});

it("doesn't report success when every save worked but the Spaces can't be read again", async () => {
	const preview = await ready();
	let offline = false;
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (offline) return fail();
		const answer = (await send?.(url, init)) as Response;
		// The last save.
		offline = savesOf("work")(url, init);
		return answer;
	});
	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "incomplete",
		ownEntries: { complete: false, checked: false, remaining: [] },
	});
});

it("still names an entry when its Space was archived before it could be saved", async () => {
	const preview = await ready();
	intercept(savesOf("family"), async () => {
		coordinator.db.exec(
			"UPDATE coordinator_scopes SET status = 'archived' WHERE scope_id = 'family'",
		);
		return fail();
	});
	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "incomplete",
		ownEntries: {
			checked: true,
			remaining: [{ scopeId: "family", deviceId: "laptop", problem: "outcome_unknown" }],
		},
	});
});

it("says who else is recorded as the owner of a device", async () => {
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, actor_id, created_at) VALUES ('other', 'ada', ?)",
	).run("then");
	const { ownEntries } = await ready();
	const other = { deviceId: "other", displayName: "other" };
	const otherOwners = [{ identityId: "bob", displayName: "bob" }];
	for (const space of ownEntries?.spaces ?? [])
		expect(space.devices).toContainEqual({ ...other, otherOwners });
});

it("names a device that this device refuses and that would get access", async () => {
	coordinator.db.exec(`INSERT INTO coordinator_space_audience_entries
		SELECT 'family', 'device', device_id, fingerprint, NULL FROM enrolled_devices
		WHERE device_id = 'unknown'`);
	db.prepare(
		`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
		 generation, reason_code, created_at, updated_at)
		 VALUES ('project', 'family', 'unknown', 1, 'pending_revoke', 'then', 'then')`,
	).run();

	const preview = await ready();

	expect(preview.ownEntries?.spaces[0]).toMatchObject({
		scopeId: "family",
		gains: ["unknown"],
		refusedHere: ["unknown"],
	});
	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "incomplete",
		ownEntries: {
			remaining: [{ scopeId: "family", deviceId: "laptop", problem: "device_refused_here" }],
		},
	});
});

it("refuses the preview when the coordinator lists a Space without a status", async () => {
	intercept(
		(url) => url.endsWith("/scopes?include_inactive=1"),
		async () => Response.json({ items: [{ scope_id: "work", label: "work" }] }),
	);
	expect(await previewed()).toEqual({ state: "rejected", error: "coordinator_unavailable" });
});

it("doesn't report success when a device gets a new entry meanwhile", async () => {
	const preview = await ready();
	intercept(savesOf("work"), async (send) => {
		coordinator.db.exec(`INSERT INTO coordinator_space_audience_entries
			SELECT 'empty', 'device', device_id, fingerprint, NULL FROM enrolled_devices
			WHERE device_id = 'phone'`);
		return send();
	});
	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "incomplete",
		ownEntries: { remaining: [{ scopeId: "empty", deviceId: "phone", problem: null }] },
	});
});

it.each([
	["somebody else's", "UPDATE identity_devices SET identity_id = 'bob' WHERE device_id = 'laptop'"],
	["nobody's", "DELETE FROM identity_devices WHERE device_id = 'laptop'"],
	[
		"also somebody else's",
		"INSERT INTO sync_peers(peer_device_id, actor_id, created_at) VALUES ('laptop', 'bob', 'then')",
	],
])("leaves a device alone that has become %s since the preview", async (_what, change) => {
	const preview = await ready();
	intercept(
		(url) => url.endsWith("/v1/admin/team-member-removals"),
		async (send) => {
			db.exec(change);
			return send();
		},
	);
	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "incomplete",
		ownEntries: {
			remaining: [
				{ scopeId: "family", deviceId: "laptop", problem: "device_owner_changed" },
				{ scopeId: "work", deviceId: "laptop", problem: "device_owner_changed" },
				{ scopeId: "work", deviceId: "phone", problem: "device_owner_changed" },
			],
		},
	});
	expect(coordinator.membersOf("family")).toContain("laptop");
	expect(coordinator.membersOf("work")).toContain("laptop");
});

it("doesn't save a Space where more access would end than the admin has seen", async () => {
	const preview = await ready();
	intercept(
		(url) => url.endsWith("/v1/admin/team-member-removals"),
		async (send) => {
			const answer = await send();
			coordinator.db.exec(
				"DELETE FROM coordinator_space_audience_entries WHERE scope_id = 'work' AND subject_id = 'unknown'",
			);
			return answer;
		},
	);
	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "incomplete",
		ownEntries: {
			remaining: [
				{ scopeId: "work", deviceId: "laptop", problem: "audience_plan_changed" },
				{ scopeId: "work", deviceId: "phone", problem: "audience_plan_changed" },
			],
		},
	});
	expect(coordinator.membersOf("work")).toContain("unknown");
});

it("refuses a commit when a device got an entry after the preview", async () => {
	const preview = await ready();
	coordinator.db.exec(`INSERT INTO coordinator_space_audience_entries
		SELECT 'empty', 'device', device_id, fingerprint, NULL FROM enrolled_devices
		WHERE device_id = 'phone'`);
	expect(await commit(preview, decide(preview))).toEqual({
		state: "rejected",
		error: "removal_preview_stale",
	});
	expect(isTeamMemberRemoved(db, team, "ada")).toBe(false);
});

it("refuses the preview when a Space can't be read or this device can't sign", async () => {
	const refused = { state: "rejected", error: "coordinator_unavailable" };
	expect(await previewTeamMemberRemoval(db, ada(), { ...context, signer: undefined })).toEqual(
		refused,
	);
	intercept((url) => url.endsWith("/scopes/work/audience"), fail);
	expect(await previewed()).toEqual(refused);
});

it("doesn't report success when the preview didn't know that the group is adopted", async () => {
	const readGroupAccess = vi.fn(async () => null);
	const preview = await previewTeamMemberRemoval(db, ada(), {
		...context,
		actions: { readGroupAccess },
	});
	if (preview.state !== "ready") throw new Error("The preview was refused.");
	expect(preview.ownEntries).toBeUndefined();

	const result = await commitTeamMemberRemoval(
		db,
		{ ...ada(), expectedDigest: preview.expectedDigest, revokeInvitationIds: [] },
		{ ...context, actions: { readGroupAccess } },
	);

	expect(result).toMatchObject({ state: "incomplete", ownEntries: null });
	const { remoteUrl: coordinatorUrl } = context.coordinator;
	expect(isAdoptedCoordinatorGroup(db, { coordinatorUrl, groupId: GROUP })).toBe(true);
	expect((await ready()).ownEntries?.spaces).toHaveLength(2);
});

it("names archived Spaces, which it can't check", async () => {
	coordinator.db.exec(
		"UPDATE coordinator_scopes SET status = 'archived' WHERE scope_id = 'family'",
	);
	const { ownEntries } = await ready();
	expect(ownEntries?.archivedSpaces).toEqual([{ scopeId: "family", label: "family" }]);
	expect(ownEntries?.spaces.map(({ scopeId }) => scopeId)).toEqual(["work"]);
});

const workEntries = (problem: string) =>
	["laptop", "phone"].map((deviceId) => ({ scopeId: "work", deviceId, problem }));

it("lists the Projects filed in each Space, and refuses a commit after they changed", async () => {
	file("garden");
	const preview = await ready();
	expect(preview.ownEntries?.spaces.map(({ projects }) => projects)).toEqual([
		[],
		[{ projectName: "garden", revision: 3 }],
	]);
	file("orchard");

	expect(await commit(preview, decide(preview))).toEqual({
		state: "rejected",
		error: "removal_preview_stale",
	});
	expect(isTeamMemberRemoved(db, team, "ada")).toBe(false);
});

it("doesn't save a Space where a Project was filed after the commit started", async () => {
	const preview = await ready();
	intercept(
		(url) => url.endsWith("/v1/admin/team-member-removals"),
		async (send) => {
			file("garden");
			return send();
		},
	);

	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "incomplete",
		ownEntries: { remaining: workEntries("audience_projects_changed") },
	});
	expect(coordinator.membersOf("work")).toContain("laptop");
	expect(coordinator.membersOf("family")).toEqual(["other"]);
});

it("has the coordinator check the Projects in the save itself", async () => {
	const preview = await ready();
	intercept(savesOf("work"), async (send) => {
		file("garden");
		return send();
	});

	expect(await commit(preview, decide(preview))).toMatchObject({
		state: "incomplete",
		ownEntries: { remaining: workEntries("audience_projects_changed") },
	});
	expect(coordinator.membersOf("work")).toContain("laptop");
});
