import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	decideInTeam,
	giveOwner,
	storeRoster,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { rememberAdoptedCoordinatorGroup } from "../../../core/src/coordinator-adopted-groups.js";
import { linkTeamToCoordinatorGroup } from "../../../core/src/team-member-removal-test-fixtures.js";
import { insertActor } from "../../../core/src/team-recovery-test-fixtures.js";
import { refreshTeamRosterCopies, teamAccessRoutes } from "./team-access.js";

const TEAM = "/api/sync/team-access/team-a";
const inTeam = { groupId: "group-a", teamId: "team-a", deviceId: "phone" };

let directory: string;
let store: MemoryStore;
let coordinator: AdoptedCoordinator;
let app: ReturnType<typeof teamAccessRoutes>;
let options: NonNullable<Parameters<typeof teamAccessRoutes>[1]>;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "team-access-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: ["phone", "tablet"],
		spaces: { "space-a": ["phone"], "space-b": ["phone", "tablet"] },
	});
	addTeam(coordinator, { ...inTeam, scopeIds: ["space-a"] });
	coordinator.db.exec("DELETE FROM coordinator_space_audience_entries WHERE kind = 'device'");
	await decideInTeam(coordinator, inTeam);
	const { device, remoteUrl, adminSecret } = coordinator.target;
	vi.stubEnv("CODEMEM_KEYS_DIR", device.keysDir);
	store = new MemoryStore(device.dbPath);
	options = {
		readCoordinatorConfig: () =>
			({
				syncCoordinatorUrl: remoteUrl,
				syncCoordinatorAdminSecret: adminSecret,
				syncCoordinatorGroups: ["group-a"],
			}) as never,
	};
	app = teamAccessRoutes(() => store, options);
});

afterEach(() => {
	store.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

async function post(path: string, body: object) {
	const response = await app.request(`${TEAM}/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: (await response.json()) as Record<string, never> };
}

const exclude = { choices: [{ deviceId: "phone", decision: "excluded" }] };

it("lists the Team's devices", async () => {
	const response = await app.request(TEAM);
	await expect(response.json()).resolves.toMatchObject({
		managed: true,
		devices: [{ deviceId: "phone", state: "included" }],
	});
});

const readCopy = async () => (await app.request(`${TEAM}/copy`)).json();

it("gives out what it read last with its time, and asks the coordinator nothing", async () => {
	await expect(readCopy()).resolves.toEqual({ team: null });
	await app.request(TEAM);
	coordinator.fetch.mockClear();

	await expect(readCopy()).resolves.toMatchObject({
		team: {
			devices: [{ deviceId: "phone", state: "included" }],
			readAt: expect.stringMatching(/^\d{4}-.*Z$/),
		},
	});
	expect(coordinator.fetch).not.toHaveBeenCalled();
});

it("reads the group's Teams on the service's turn", async () => {
	const group = { coordinatorId: coordinator.target.remoteUrl, groupId: "group-a" };
	const teamId = linkTeamToCoordinatorGroup(store.db, { candidateId: "team-a", ...group });
	knowAda();
	store.db.prepare("UPDATE policy_teams SET team_id = ?").run(teamId);
	coordinator.db
		.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, 'group-a', 'then', 'admin')")
		.run(teamId);
	await storeRoster(coordinator, { groupId: "group-a", teamId }, { people: ["ada"] });
	rememberAdoptedCoordinatorGroup(store.db, {
		coordinatorUrl: group.coordinatorId,
		groupId: "group-a",
	});

	await refreshTeamRosterCopies(store, options);

	expect(localMembers()).toEqual(["ada"]);
});

it("says a Team that the coordinator doesn't connect isn't managed", async () => {
	const response = await app.request("/api/sync/team-access/other");
	await expect(response.json()).resolves.toEqual({ managed: false });
});

it("previews who loses access, then saves with the preview's digest", async () => {
	const preview = await post("preview", exclude);
	expect(preview.body).toMatchObject({
		spaces: [{ spaceId: "space-a", loses: [{ shortId: "phone" }], returning: [] }],
	});
	expect(coordinator.membersOf("space-a")).toEqual(["phone"]);

	const saved = await post("commit", { ...exclude, digest: preview.body.digest });

	expect(saved.body).toMatchObject({ saved: true, ownEntriesDone: true });
	expect(coordinator.membersOf("space-a")).toEqual([]);
});

it("gives an excluded device its Spaces again when it is included", async () => {
	const excluded = await post("preview", exclude);
	await post("commit", { ...exclude, digest: excluded.body.digest });
	const include = { choices: [{ deviceId: "phone", decision: "included" }] };

	const preview = await post("preview", include);
	expect(preview.body).toMatchObject({
		spaces: [
			{
				gains: [],
				returning: [
					{
						shortId: "phone",
						earlierKeyFingerprint: null,
						reasons: [{ text: "a Team excluded it" }],
					},
				],
				staysRemoved: [],
			},
		],
	});
	expect(coordinator.membersOf("space-a")).toEqual([]);
	const confirmed = { digest: preview.body.digest, adminDevicesUpgraded: true };
	expect((await post("commit", { ...include, ...confirmed })).body).toMatchObject({ saved: true });
	expect(coordinator.membersOf("space-a")).toEqual(["phone"]);

	// It is included and has lost nothing now.
	expect((await post("preview", include)).body).toMatchObject({ nothingToSave: true });
});

it("saves nothing when the Team changed after the preview", async () => {
	const preview = await post("preview", exclude);
	await decideInTeam(coordinator, inTeam, "included");

	const saved = await post("commit", { ...exclude, digest: preview.body.digest });

	expect(saved).toMatchObject({ status: 409, body: { error: "space_access_changed" } });
});

it("takes out an own entry only when the admin chose to", async () => {
	coordinator.db.exec(
		`INSERT INTO coordinator_space_audience_entries
		 SELECT 'space-a', 'device', device_id, fingerprint, NULL
		 FROM enrolled_devices WHERE device_id = 'phone'`,
	);
	const ownEntries = () =>
		coordinator.db
			.prepare("SELECT subject_id FROM coordinator_space_audience_entries WHERE kind = 'device'")
			.pluck()
			.all();
	const preview = await post("preview", exclude);
	expect(preview.body).toMatchObject({ ownEntries: [{ spaceId: "space-a", deviceId: "phone" }] });

	const saved = await post("commit", {
		...exclude,
		digest: preview.body.digest,
		takeOut: [{ spaceId: "space-a", deviceId: "phone" }],
	});

	expect(saved.body).toMatchObject({ saved: true, ownEntriesDone: true });
	expect(ownEntries()).toEqual([]);
});

it.each([
	["no choices", { choices: [] }],
	["an unknown decision", { choices: [{ deviceId: "phone", decision: "maybe" }] }],
])("refuses a request with %s", async (_name, body) => {
	await expect(post("preview", body)).resolves.toMatchObject({ status: 400 });
});

it("doesn't call an own entry saved when nothing confirms that it was taken out", async () => {
	await decideInTeam(coordinator, inTeam, "excluded");
	coordinator.db.exec(
		`INSERT INTO coordinator_space_audience_entries
		 SELECT 'space-a', 'device', device_id, fingerprint, NULL
		 FROM enrolled_devices WHERE device_id = 'phone'`,
	);
	const preview = await post("preview", exclude);
	const forward = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (init.method === "POST" && /\/audience(\/reviewed-projects)?$/.test(url))
			throw new Error("dropped");
		return forward?.(url, init) as Promise<Response>;
	});

	const saved = await post("commit", {
		...exclude,
		digest: preview.body.digest,
		takeOut: [{ spaceId: "space-a", deviceId: "phone" }],
	});

	const left = { spaceId: "space-a", deviceId: "phone", problem: "outcome_unknown" };
	expect(saved).toMatchObject({
		status: 200,
		body: { saved: false, ownEntriesDone: false, ownEntriesLeft: [left] },
	});

	// The Team excludes the device already, so without an entry to remove there is nothing to save.
	const again = await post("preview", exclude);
	await expect(
		post("commit", { ...exclude, digest: again.body.digest, takeOut: [] }),
	).resolves.toMatchObject({ status: 409, body: { error: "space_access_not_saved" } });
});

it("keeps an own entry whose removal would cut off another Team's unreviewed device", async () => {
	// Only space-b names team-b, which has to review the tablet and hasn't.
	const other = { ...inTeam, teamId: "team-b", deviceId: "tablet" };
	addTeam(coordinator, { ...other, scopeIds: ["space-b"] });
	await decideInTeam(coordinator, other);
	coordinator.db.exec(
		`UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist' WHERE team_id = 'team-b';
		 INSERT INTO coordinator_space_audience_entries
		 SELECT 'space-b', 'device', device_id, fingerprint, NULL FROM enrolled_devices
		 WHERE device_id IN ('phone', 'tablet');
		 UPDATE coordinator_scope_memberships SET status = 'active' WHERE scope_id = 'space-b'`,
	);
	const preview = await post("preview", exclude);

	const saved = await post("commit", {
		...exclude,
		digest: preview.body.digest,
		takeOut: [{ spaceId: "space-b", deviceId: "phone" }],
	});

	const ownEntriesLeft = [
		{ spaceId: "space-b", deviceId: "phone", problem: "device_needs_review" },
	];
	expect(saved.body).toMatchObject({ saved: true, ownEntriesDone: false, ownEntriesLeft });
	expect(coordinator.membersOf("space-b")).toEqual(["phone", "tablet"]);

	// Again, with the exclusion already saved: the entry is all that is left.
	const again = await post("preview", exclude);
	await expect(
		post("commit", {
			...exclude,
			digest: again.body.digest,
			takeOut: [{ spaceId: "space-b", deviceId: "phone" }],
		}),
	).resolves.toMatchObject({ body: { saved: false, ownEntriesDone: false, ownEntriesLeft } });
});

/** Ada, whom this device knows, owns the tablet and isn't in the Team. */
function knowAda() {
	insertActor(store.db, "ada");
	giveOwner(coordinator, "tablet", "ada");
	store.db
		.prepare(
			`INSERT OR IGNORE INTO policy_teams(team_id, display_name, status, provenance, revision,
			 migration_state, idempotency_key, created_at, updated_at)
			 VALUES ('team-a', 'Team', 'active', 'test', 'r', 'user_managed', 'k', 'then', 'then')`,
		)
		.run();
}

const localMembers = () =>
	store.db.prepare("SELECT identity_id FROM policy_team_memberships").pluck().all();
const includeTablet = [{ deviceId: "tablet", decision: "included" }];
const addAda = { addIdentityId: "ada", choices: includeTablet };

it("lists the people whom the Team can still take", async () => {
	knowAda();

	const response = await app.request(TEAM);

	await expect(response.json()).resolves.toMatchObject({
		people: expect.arrayContaining([
			{ identityId: "ada", name: "Person ada", shortId: "ada", state: "can_add" },
		]),
	});
});

it("gives people of the same name different short IDs", async () => {
	const ids = [`identity-invited-${"5e".repeat(16)}`, `identity-invited-${"7a".repeat(16)}`];
	for (const id of ids) insertActor(store.db, id);
	store.db.prepare("UPDATE actors SET display_name = 'Ada'").run();

	const { people } = (await (await app.request(TEAM)).json()) as { people: { shortId: string }[] };

	expect(people.map(({ shortId }) => shortId)).toEqual(
		expect.arrayContaining(["5e5e5e5e", "7a7a7a7a"]),
	);
});

it("previews a person's waiting devices, then adds them and records them here", async () => {
	knowAda();
	await storeRoster(coordinator, inTeam, {
		deviceMode: "reviewed_allowlist",
		people: ["phone-person"],
		choices: { phone: "included" },
	});
	const waiting = await post("preview", { addIdentityId: "ada", choices: [] });
	expect(waiting.body).toMatchObject({
		nothingToSave: false,
		person: { name: "Person ada", devices: [{ deviceId: "tablet", state: "waiting" }] },
	});
	const preview = await post("preview", addAda);
	expect(preview.body).toMatchObject({
		person: { devices: [{ deviceId: "tablet", state: "chosen" }] },
		spaces: [{ spaceId: "space-a", gains: [{ shortId: "tablet" }] }],
	});
	expect(coordinator.membersOf("space-a")).toEqual(["phone"]);
	expect(localMembers()).toEqual(["phone-person"]);

	expect(preview.body).toMatchObject({ needsUpgradeConfirmation: true });
	const confirmed = { ...addAda, digest: preview.body.digest, adminDevicesUpgraded: true };

	const saved = await post("commit", confirmed);

	expect(saved.body).toMatchObject({ saved: true });
	expect(coordinator.membersOf("space-a")).toEqual(["phone", "tablet"]);
	expect(localMembers()).toEqual(["ada", "phone-person"]);
});

it("saves nothing when the person's devices changed after the preview", async () => {
	knowAda();
	const preview = await post("preview", { addIdentityId: "ada", choices: [] });
	coordinator.db.exec("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'tablet'");

	const saved = await post("commit", {
		addIdentityId: "ada",
		choices: [],
		digest: preview.body.digest,
	});

	expect(saved).toMatchObject({ status: 409, body: { error: "space_access_changed" } });
	expect(localMembers()).toEqual(["phone-person"]);
});

it("doesn't save one person with another person's preview", async () => {
	knowAda();
	insertActor(store.db, "bea");
	const preview = await post("preview", { addIdentityId: "ada", choices: [] });

	const saved = await post("commit", {
		addIdentityId: "bea",
		choices: [],
		digest: preview.body.digest,
	});

	expect(saved.status).toBe(409);
	expect(localMembers()).toEqual(["phone-person"]);
});

it("says why a removed person can't be added", async () => {
	knowAda();
	coordinator.db.exec(
		`INSERT INTO coordinator_team_member_removals(group_id, team_id, identity_id, removed_at)
		 VALUES ('group-a', 'team-a', 'ada', 'then')`,
	);
	const listed = await app.request(TEAM);
	await expect(listed.json()).resolves.toMatchObject({
		people: expect.arrayContaining([
			{ identityId: "ada", name: "Person ada", shortId: "ada", state: "removed" },
		]),
	});

	const preview = await post("preview", { addIdentityId: "ada", choices: [] });

	expect(preview.body).toMatchObject({
		detail: "This person was removed from the Team and can't be added again.",
	});
});

it("says that the coordinator doesn't know a person yet", async () => {
	insertActor(store.db, "bea");

	const preview = await post("preview", { addIdentityId: "bea", choices: [] });

	expect(preview.body).toMatchObject({
		detail: "The coordinator doesn't know this person yet. Their device has to sign in first.",
	});
});

it("only includes devices while adding a person", async () => {
	knowAda();
	const body = { addIdentityId: "ada", choices: [{ deviceId: "tablet", decision: "excluded" }] };

	await expect(post("preview", body)).resolves.toMatchObject({ status: 400 });
});

it("says that later devices get access in a Team that takes all of them", async () => {
	knowAda();

	const preview = await post("preview", { addIdentityId: "ada", choices: [] });

	expect(preview.body).toMatchObject({
		person: { devices: [{ deviceId: "tablet", state: "included" }] },
		spaces: [{ spaceId: "space-a", gains: [{ shortId: "tablet" }] }],
	});
});

it("saves nothing when a device of the person changes while it is saving", async () => {
	knowAda();
	const request = { addIdentityId: "ada", choices: [] };
	const preview = await post("preview", request);
	const forward = coordinator.fetch.getMockImplementation();
	let reads = 0;
	coordinator.fetch.mockImplementation(async (url, init) => {
		const response = await (forward?.(url, init) as Promise<Response>);
		// Right after the commit's review has read the roster.
		if (init.method === "GET" && url.endsWith("/roster") && ++reads === 1)
			coordinator.db.exec("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'tablet'");
		return response;
	});

	const saved = await post("commit", {
		...request,
		digest: preview.body.digest,
		adminDevicesUpgraded: true,
	});

	expect(saved).toMatchObject({ status: 409, body: { error: "space_access_changed" } });
	expect(coordinator.membersOf("space-a")).toEqual(["phone"]);
	expect(localMembers()).toEqual(["phone-person"]);
});

it("has nothing to save for a person who is on the coordinator's list already", async () => {
	knowAda();
	await storeRoster(coordinator, inTeam, { people: ["phone-person", "ada"] });

	const preview = await post("preview", { addIdentityId: "ada", choices: [] });

	expect(preview.body).toMatchObject({ nothingToSave: true, changesTeam: false });
	expect(localMembers()).toEqual(["ada", "phone-person"]);
});

it("doesn't offer a person whose devices have no ownership record", async () => {
	insertActor(store.db, "bea");

	const response = await app.request(TEAM);

	await expect(response.json()).resolves.toMatchObject({
		people: expect.arrayContaining([
			{ identityId: "bea", name: "Person bea", shortId: "bea", state: "not_signed_in" },
		]),
	});
});

it("names the device that has to sign in before its owner can be added", async () => {
	knowAda();
	// A second device of Ada's that nothing shows to be hers yet.
	coordinator.db.exec(`CREATE TEMP TABLE extra AS SELECT * FROM enrolled_devices
		WHERE device_id = 'tablet';
		UPDATE extra SET device_id = 'laptop', key_id = NULL, fingerprint = 'f2', public_key = 'k2';
		INSERT INTO enrolled_devices SELECT * FROM extra;`);

	await expect(post("preview", { addIdentityId: "ada", choices: [] })).resolves.toMatchObject({
		status: 409,
		body: { detail: expect.stringContaining("has to sign in with Google") },
	});
});
