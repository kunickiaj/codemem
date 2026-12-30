import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkAdoptedRefusedAccess, refusedAccessLine } from "./adopted-refused-access.js";
import {
	checkAndKeepRefusedAccess,
	readRefusedAccessReport,
	refreshRefusedAccess,
	refusedAccessSummary,
} from "./adopted-refused-access-report.js";
import { recordAdminSecretAddressAtStart } from "./coordinator-admin-secret-binding.js";
import { rememberAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import { putRecipientPolicyDenyOverlay } from "./recipient-policy-reconciliation.js";
import { scopeDeviceRefusals } from "./scope-device-admission.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";
import { placeTeamRecoveryHold } from "./team-recovery-holds.js";
import {
	COORDINATOR_ID,
	GROUP_ID,
	NOW,
	PROJECT,
	quarantinedTeam,
	TABLET,
	TARGET,
} from "./team-recovery-test-fixtures.js";

const audience = vi.hoisted(() => vi.fn());
vi.mock("./coordinator-access-edit-client.js", async (original) => ({
	...(await original<object>()),
	coordinatorReadSpaceAudienceAction: audience,
}));

const SPACE = "scope-engineering";
const CONFIG = { syncCoordinatorUrl: COORDINATOR_ID, syncCoordinatorAdminSecret: "fixture" };

let db: InstanceType<typeof Database>;
let teamId: string;
let members: ReturnType<typeof member>[];
let off: string[];
let removals: Parameters<typeof applyTeamMemberRemovals>[1]["removals"];
let enrolledExtra: string;
let space: string;

const run = (sql: string, ...values: unknown[]) => db.prepare(sql).run(...values);
const member = (deviceId: string, membership_epoch = 2, status = "active", updated_at = NOW) => ({
	scope_id: space,
	device_id: deviceId,
	status,
	membership_epoch,
	updated_at,
	group_id: null,
	coordinator_id: null,
	manifest_issuer_device_id: null,
	manifest_hash: null,
});

/** The coordinator's answers to the four reads. `device-new` was added there by another admin. */
function answer(url: string): unknown {
	const { pathname } = new URL(url);
	if (pathname.endsWith("/members")) return { items: members };
	if (pathname.endsWith("/team-member-removals"))
		return { version: 1, items: removals, next_after_seq: null };
	if (pathname.endsWith("/scopes"))
		return {
			items: [{ scope_id: space, group_id: GROUP_ID, label: "Engineering", membership_epoch: 2 }],
		};
	const enrolled = (deviceId: string, display_name: string) => ({
		group_id: GROUP_ID,
		device_id: deviceId,
		public_key: "key",
		fingerprint: "fingerprint",
		display_name,
		enabled: off.includes(deviceId) ? 0 : 1,
		created_at: NOW,
	});
	const names = [
		["device-b", "Desktop"],
		["device-new", "Added later"],
		[TABLET.deviceId, "Tablet"],
		...(enrolledExtra ? [[enrolledExtra, "Odd"] as const] : []),
	] as const;
	return { items: names.map(([deviceId, name]) => enrolled(String(deviceId), String(name))) };
}

const coordinator = () =>
	vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (url) => Response.json(answer(String(url))));

/** The Laptop and the Desktop are included in the Team, and its setup left out the Tablet. */
beforeEach(async () => {
	db = new Database(":memory:");
	const manifest = await quarantinedTeam(db);
	teamId = manifest.team_id;
	run("UPDATE policy_teams SET status = 'active', migration_state = 'completed'");
	run(
		"UPDATE legacy_team_setup_drafts SET finish_digest = (SELECT finish_digest FROM legacy_team_setup_completions)",
	);
	run("UPDATE project_recipients SET status = 'active', migration_state = 'completed'");
	run(
		`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, priority,
		 source, created_at, updated_at) VALUES (?, ?, ?, 0, 'user', ?, ?)`,
		PROJECT,
		PROJECT,
		SPACE,
		NOW,
		NOW,
	);
	// The Space is the Project's own, as the sharing job manages it.
	run("UPDATE replication_scopes SET kind = 'managed_project' WHERE scope_id = ?", SPACE);
	rememberAdoptedCoordinatorGroup(db, { coordinatorUrl: COORDINATOR_ID, groupId: GROUP_ID });
	space = SPACE;
	members = [member("device-b"), member("device-new")];
	off = [];
	removals = [];
	enrolledExtra = "";
	// Each member has its own entry, as after an adoption.
	audience.mockImplementation(async () => ({
		entries: members.map(({ device_id }) => ({ kind: "device", deviceId: device_id })),
	}));
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

/** A removal saved on this device that never reached the coordinator. */
const removeUnsent = () =>
	putRecipientPolicyDenyOverlay(db, {
		canonicalProjectIdentity: PROJECT,
		scopeId: SPACE,
		deviceId: "device-b",
		generation: 1,
		reasonCode: "pending_revoke",
		now: NOW,
	});

const exclude = () =>
	run("UPDATE policy_team_device_decisions SET decision = 'excluded' WHERE device_id = 'device-b'");

const removePerson = () => {
	removals = [
		{
			removal_seq: 1,
			group_id: GROUP_ID,
			team_id: teamId,
			identity_id: "identity-b",
			removed_by_device_id: null,
			removed_at: NOW,
		},
	];
	applyTeamMemberRemovals(db, { ...TARGET, removals, now: NOW });
};

const check = () => checkAdoptedRefusedAccess(db, CONFIG);
const listed = async () =>
	(await check()).entries.map(({ deviceId, reason }) => [deviceId, reason]);

/** The Team is taken off the Project here, after the members were given access. */
const removeTeam = () =>
	run(
		`UPDATE project_recipients SET status = 'revoked', provenance = 'user', updated_at = ?
		 WHERE recipient_kind = 'team'`,
		"2026-12-27T00:00:00.000Z",
	);

/** A second device of a member, which nobody reviewed here. */
const addDevice = (deviceId = "device-new") => {
	const columns = db
		.prepare(
			`SELECT name FROM pragma_table_info('identity_devices')
			 WHERE name NOT IN ('device_id', 'idempotency_key')`,
		)
		.pluck()
		.all()
		.join(", ");
	run(
		`INSERT INTO identity_devices (device_id, idempotency_key, ${columns})
		 SELECT ?, 'added', ${columns} FROM identity_devices WHERE device_id = 'device-b'`,
		deviceId,
	);
};
const reasonsFor = (deviceId: string) =>
	[...scopeDeviceRefusals(db, { scopeId: SPACE, deviceId })].map(({ reason }) => reason);

describe("access that this device refuses in an adopted group", () => {
	it.each([
		["ending_unfinished", removeUnsent],
		["excluded", exclude],
		["person_removed", removePerson],
	])(
		"lists a member refused for %s, and no device that another admin added",
		async (reason, act) => {
			coordinator();
			expect(await listed()).toEqual([]);

			act();

			expect(await listed()).toEqual([["device-b", reason]]);
		},
	);

	it("names the device, the Space and the command that ends the access", async () => {
		coordinator();
		removeUnsent();

		const [entry] = (await check()).entries;

		expect(entry && refusedAccessLine(entry)).toBe(
			`Desktop still has access to "Engineering" although its access was taken away on this device and the coordinator never confirmed it. To end the access: codemem coordinator domain access ${GROUP_ID} ${SPACE} --remove-device device-b`,
		);
	});

	it.each([
		["ended", () => member("device-b", 2, "revoked")],
		["below the Space's epoch", () => member("device-b", 1)],
		[
			"bound to an older manifest",
			() => ({ ...member("device-b"), manifest_hash: "old" as never }),
		],
		["of a device that is off", () => member("device-b"), ["device-b"]],
	])("drops the line for access that is %s", async (_name, after, turnedOff = []) => {
		coordinator();
		removeUnsent();
		expect(await listed()).toHaveLength(1);

		members = [after()];
		off = turnedOff;

		expect(await check()).toMatchObject({ entries: [], uncheckedGroups: [] });
	});

	it.each([
		["nothing on the Space's list admits it", "couldn't tell which Team or person", []],
		[
			"a Team's list can't be read",
			"couldn't tell which Team or person",
			[{ kind: "team", teamId: "team-x" }],
		],
		[
			"a Team's list can't be read, also with its own entry",
			"couldn't tell which Team or person",
			[
				{ kind: "team", teamId: "team-x" },
				{ kind: "device", deviceId: "device-b" },
			],
		],
		["the Space's list can't be read", "couldn't read who has access to the Space", null],
	])("offers no command to remove a device when %s", async (_name, said, entries) => {
		coordinator();
		removeUnsent();
		audience.mockImplementation(async () => {
			if (!entries) throw new Error("unreadable");
			return { entries };
		});

		const [entry] = (await check()).entries;

		expect(entry?.command).toBeNull();
		expect(entry && refusedAccessLine(entry)).toContain(said);
		expect(entry?.instead).toMatch(`codemem coordinator domain access ${GROUP_ID} ${SPACE}`);
		expect(entry?.instead).not.toContain("--remove-device");
	});

	it("shows names and IDs from elsewhere without control characters or shell syntax", async () => {
		const answers = coordinator();
		const answered = answers.getMockImplementation();
		answers.mockImplementation(async (url, init) => {
			const response = (await answered?.(url, init)) as Response;
			if (!String(url).includes("/devices")) return response;
			const { items } = (await response.json()) as { items: object[] };
			return Response.json({
				items: items.map((row) => ({ ...row, ownership_identity_id: "ada;id" })),
			});
		});
		audience.mockResolvedValue({ entries: [{ kind: "identity", identityId: "ada;id" }] });
		run(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES ('ada;id', ?, 0, 'active', ?, ?)`,
			"Ada\u001b[2J",
			NOW,
			NOW,
		);
		removeUnsent();

		const [entry] = (await check()).entries;

		expect(entry).toMatchObject({
			command: null,
			through: 'It has access because the Space is shared with its owner, "Ada [2J" (ada;id).',
			instead: expect.stringContaining("No command is shown"),
		});
	});

	it("lists a device that the Team's setup left out", async () => {
		coordinator();
		members = [member(TABLET.deviceId)];

		expect(await listed()).toEqual([[TABLET.deviceId, "left_out_by_setup"]]);
	});
});

describe("removals saved on this device", () => {
	it("lists a removal that was saved and never reached the sharing job", async () => {
		coordinator();
		expect(await listed()).toEqual([]);

		removeTeam();

		expect(reasonsFor("device-b")).not.toContain("ending_unfinished");
		expect((await listed()).map(([deviceId]) => deviceId)).toContain("device-b");
	});

	it("leaves out a device that was given access after the removal was saved", async () => {
		coordinator();
		addDevice();
		removeTeam();
		members = [member("device-new", 2, "active", "2026-12-28T00:00:00.000Z")];

		expect(await listed()).toEqual([]);

		members = [member("device-new")];

		expect(await listed()).toEqual([["device-new", "removed_from_project"]]);
	});

	it("lets the Project's own row win over an old one kept under another name for it", async () => {
		coordinator();
		addDevice();
		members = [member("device-new")];
		// A folder of the repository, which an older row still names.
		run(
			"INSERT INTO sessions(started_at, cwd, git_remote) VALUES (?, '/work/api', ?)",
			NOW,
			PROJECT,
		);
		run(
			`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id,
			 status, provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
			 SELECT '/work/api', recipient_kind, recipient_id, 'revoked', 'user', policy_revision,
			 migration_state, 'old-alias', created_at, '2026-12-27T00:00:00.000Z'
			 FROM project_recipients WHERE recipient_kind = 'team'`,
		);

		expect(await listed()).toEqual([]);

		removeTeam();

		expect(await listed()).toEqual([["device-new", "removed_from_project"]]);
	});

	it("reads no removal from a Space that also holds another Project", async () => {
		coordinator();
		members = [member("device-b")];
		removeTeam();
		expect(await listed()).toHaveLength(1);

		run(
			`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, priority,
			 source, created_at, updated_at) VALUES (NULL, '/work/other/*', ?, 0, 'user', ?, ?)`,
			SPACE,
			NOW,
			NOW,
		);

		expect(await listed()).toEqual([]);
	});
});

describe("the command for an entry", () => {
	it.each([
		["a space", "device b"],
		["shell syntax after two dashes", "--x;id"],
		["a leading equals sign, which zsh expands", "=device"],
	])("writes no command for a device ID with %s", async (_name, deviceId) => {
		coordinator();
		members = [member(deviceId)];
		enrolledExtra = deviceId;
		addDevice(deviceId);
		removeTeam();

		const [entry] = (await check()).entries;

		expect(entry).toMatchObject({ deviceId, command: null });
		expect(entry && refusedAccessLine(entry)).toContain("No command is shown");
	});

	it("leaves out refusals that nobody chose", async () => {
		coordinator();
		// Another admin added a second device of a member, and nobody reviewed it here.
		addDevice();
		expect(reasonsFor("device-new")).toEqual(["not_reviewed"]);
		expect(await listed()).toEqual([]);

		placeTeamRecoveryHold(db, { teamId, recoveryId: "recovery-1", now: NOW });

		expect(reasonsFor("device-new")).toEqual(["team_held"]);
		expect(await listed()).toEqual([]);
	});

	it.each([
		["didn't answer", () => vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"))],
		[
			"answered with another Space's members",
			() => {
				members = [{ ...member("device-b"), scope_id: "scope-other" }];
				coordinator();
			},
		],
	])("names a group whose coordinator %s", async (_name, arrange) => {
		arrange();
		removeUnsent();

		expect(await check()).toMatchObject({ entries: [], uncheckedGroups: [GROUP_ID] });
	});
});

const saved = { sync_coordinator_url: COORDINATOR_ID, sync_coordinator_admin_secret: "fixture" };
const withoutSecret = { sync_coordinator_url: COORDINATOR_ID };
const at = (time: string) => new Date(time);
const LATER = "2026-12-28T12:00:00.000Z";
let directory: string;

const source = (config: Record<string, unknown> = saved, now = at(LATER)) => ({
	db,
	dbPath: join(directory, "mem.sqlite"),
	config,
	now,
});

/** A removal to find, and a folder for the kept check. */
function keepingChecks() {
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "refused-access-"));
		removeUnsent();
	});
	afterEach(() => rmSync(directory, { recursive: true, force: true }));
}

describe("the kept check", () => {
	keepingChecks();

	it("is read back with its age, without asking the coordinator again", async () => {
		const asked = coordinator();
		expect(readRefusedAccessReport(source())).toEqual({ state: "not_checked" });
		expect(asked).not.toHaveBeenCalled();

		await checkAndKeepRefusedAccess(source());
		asked.mockClear();
		const report = readRefusedAccessReport(source());

		expect(report).toMatchObject({ state: "checked", checkedAt: LATER });
		expect(refusedAccessSummary(report, at("2026-12-28T15:00:00.000Z"))).toBe(
			"Devices still had access in 1 place after a removal or exclusion, when checked 3 hours ago.",
		);
		expect(asked).not.toHaveBeenCalled();
	});

	it("says when the coordinator couldn't be asked", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unreachable"));

		const report = await checkAndKeepRefusedAccess(source());

		expect(refusedAccessSummary(report, at(LATER))).toBe(
			"Couldn't fully check just now whether devices still have access after a removal or exclusion.",
		);
	});

	it("uses an admin secret that is only in the environment", async () => {
		const asked = coordinator();
		const path = join(directory, "config.json");
		writeFileSync(path, JSON.stringify(withoutSecret));
		vi.stubEnv("CODEMEM_CONFIG", path);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "from-the-environment");

		expect(readRefusedAccessReport(source(withoutSecret))).toEqual({ state: "not_checked" });
		expect(await checkAndKeepRefusedAccess(source(withoutSecret))).toMatchObject({
			state: "checked",
			entries: [{ deviceId: "device-b" }],
		});
		const headers = asked.mock.calls.map(([, init]) => new Headers(init?.headers));
		expect(new Set(headers.map((each) => each.get("X-Codemem-Coordinator-Admin")))).toEqual(
			new Set(["from-the-environment"]),
		);
		vi.unstubAllEnvs();
	});

	it.each([
		["2026-12-28T12:29:59.000Z", "checked"],
		["2026-12-28T12:30:00.000Z", "no_admin_secret"],
		["2026-12-28T11:59:00.000Z", "no_admin_secret"],
	])(
		"without a secret, shows the service's check only while it's recent: %s",
		async (time, state) => {
			const asked = coordinator();
			expect(await checkAndKeepRefusedAccess(source(withoutSecret))).toEqual({
				state: "no_admin_secret",
			});
			await checkAndKeepRefusedAccess(source());
			asked.mockClear();

			expect(await checkAndKeepRefusedAccess(source(withoutSecret, at(time)))).toMatchObject({
				state,
			});
			expect(asked).not.toHaveBeenCalled();
		},
	);

	it("is left alone by the service until it's 15 minutes old or ahead of the clock", async () => {
		const asked = coordinator();
		const turn = async (time: string) => {
			asked.mockClear();
			await refreshRefusedAccess(source(saved, at(time)));
			return asked.mock.calls.length > 0;
		};
		expect(await turn(LATER)).toBe(true);
		expect(await turn("2026-12-28T12:14:59.000Z")).toBe(false);
		expect(await turn("2026-12-28T12:15:00.000Z")).toBe(true);
		expect(await turn("2026-12-28T11:00:00.000Z")).toBe(true);
	});

	it("keeps the answer to the question that was asked last", async () => {
		coordinator();
		await checkAndKeepRefusedAccess(source());

		await checkAndKeepRefusedAccess(source(saved, at("2026-12-28T11:00:00.000Z")));

		expect(readRefusedAccessReport(source())).toMatchObject({ checkedAt: LATER });
	});

	it("doesn't send a secret to an address that it isn't recorded for, or show another one's check", async () => {
		const path = join(directory, "config.json");
		writeFileSync(path, JSON.stringify(saved));
		vi.stubEnv("CODEMEM_CONFIG", path);
		recordAdminSecretAddressAtStart();
		const other = { coordinatorUrl: "https://other.invalid", groupId: GROUP_ID };
		rememberAdoptedCoordinatorGroup(db, other);
		const asked = coordinator();
		await checkAndKeepRefusedAccess(source());
		expect(asked).toHaveBeenCalled();
		asked.mockClear();
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", other.coordinatorUrl);

		expect(readRefusedAccessReport(source())).toEqual({ state: "not_checked" });
		expect(await checkAndKeepRefusedAccess(source())).toMatchObject({
			state: "secret_not_sent",
			reason: "other_address",
		});

		expect(asked).not.toHaveBeenCalled();
		vi.unstubAllEnvs();
	});
});

describe("the kept check for a group that this device doesn't know as adopted", () => {
	keepingChecks();
	const configured = { ...saved, sync_coordinator_groups: [GROUP_ID] };
	const states = (group: object) =>
		vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (url) =>
				Response.json({ ...(answer(String(url)) as object), ...group }),
			);
	const turn = async (config: Record<string, unknown>, time = LATER) => {
		await refreshRefusedAccess(source(config, at(time)));
		return readRefusedAccessReport(source(config));
	};
	beforeEach(() => run("DELETE FROM adopted_coordinator_groups"));

	it.each([
		["is open", { group_access: "open" }],
		["is being adopted", { group_access: "frozen" }],
		["has no state, as before adoption existed", {}],
	])("says nothing while the group %s, and asks again on the next turn", async (_name, group) => {
		const asked = states(group);

		expect(await turn(configured)).toEqual({ state: "no_adopted_group" });
		expect(asked).toHaveBeenCalledTimes(1);
		// `sync doctor` uses this answer.
		expect(await checkAndKeepRefusedAccess(source(configured))).toEqual({
			state: "no_adopted_group",
		});

		asked.mockRestore();
		states({ group_access: "adopted" });
		expect(await turn(configured)).toMatchObject({
			state: "checked",
			entries: [{ deviceId: "device-b" }],
		});
	});

	it("asks about the same groups as sync does", async () => {
		const asked = states({ group_access: "open" });
		const config = { ...saved, sync_coordinator_group: GROUP_ID };

		await turn({ ...config, sync_coordinator_groups: [] });
		expect(asked).toHaveBeenCalledTimes(1);

		await turn({ ...config, sync_coordinator_groups: [{ toString: null }, "group-b"] });
		expect(String(asked.mock.lastCall?.[0])).toContain("/group-b/");
	});

	it("records no adoption from an answer without a list of Spaces", async () => {
		const asked = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => Response.json({ group_access: "adopted" }));
		expect(await turn(configured)).toMatchObject({ uncheckedGroups: [GROUP_ID] });

		asked.mockRestore();
		states({ group_access: "open" });
		expect(await turn(configured, "2026-12-28T12:15:00.000Z")).toEqual({
			state: "no_adopted_group",
		});
	});

	it("says that the check is incomplete while the state can't be read", async () => {
		const asked = states({ group_access: null, refuses_job_endings: true });
		const report = await turn(configured);

		expect(report).toMatchObject({ entries: [], uncheckedGroups: [GROUP_ID] });
		expect(refusedAccessSummary(report, at(LATER))).toBe(
			"Couldn't fully check just now whether devices still have access after a removal or exclusion.",
		);

		asked.mockRestore();
		states({ group_access: "open" });
		expect(await turn(configured, "2026-12-28T12:15:00.000Z")).toEqual({
			state: "no_adopted_group",
		});
	});

	it("asks nothing without the admin secret, and drops what it couldn't check before", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unreachable"));
		await turn(configured);
		const asked = states({ group_access: "adopted" });
		asked.mockClear();

		const { sync_coordinator_admin_secret: _secret, ...without } = configured;
		expect(await turn(without)).toEqual({ state: "no_adopted_group" });
		expect(await checkAndKeepRefusedAccess(source(without))).toEqual({ state: "no_adopted_group" });
		expect(asked).not.toHaveBeenCalled();
	});

	it("is incomplete when this device can't look up or record an adoption", async () => {
		states({ group_access: "adopted" });
		run("DROP TABLE adopted_coordinator_groups");

		expect(await turn(configured)).toMatchObject({ uncheckedGroups: [GROUP_ID] });
	});
});
