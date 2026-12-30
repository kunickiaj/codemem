import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
	openCoordinator,
} from "./adopted-coordinator-test-fixture.js";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import {
	coordinatorEnableDeviceAction,
	coordinatorEnrollDeviceAction,
	coordinatorGrantScopeMembershipAction,
	coordinatorReviewJoinRequestAction,
	coordinatorRevokeScopeMembershipAction,
	coordinatorUnarchiveGroupAction,
	coordinatorUpdateScopeAction,
} from "./coordinator-actions.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import { RestoredAccessRefusedError } from "./restored-access-local-check.js";
import {
	COORDINATOR_ID,
	GROUP_ID as GROUP,
	NOW,
	PROJECT,
	quarantinedTeam,
} from "./team-recovery-test-fixtures.js";
import { initTestSchema } from "./test-utils.js";

/** Holds the Project of the Team on this device. */
const SPACE = "scope-engineering";
/** The Team's setup left this device out. */
const LEFT_OUT = deviceKey("device-x");
const INCLUDED = deviceKey("device-a");

let directory: string;
let deviceDb: InstanceType<typeof Database>;
let coordinatorPath: string;

/** This device's records: an active Team that includes `device-a` and left `device-x` out. */
async function sharingRecords() {
	const db = new Database(":memory:");
	await quarantinedTeam(db);
	db.exec(`UPDATE policy_teams SET status = 'active', migration_state = 'completed';
		UPDATE legacy_team_setup_drafts
		 SET finish_digest = (SELECT finish_digest FROM legacy_team_setup_completions);
		UPDATE project_recipients SET status = 'active', migration_state = 'completed'`);
	db.prepare(
		`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, priority,
		 source, created_at, updated_at) VALUES (?, ?, ?, 0, 'user', ?, ?)`,
	).run(PROJECT, PROJECT, SPACE, NOW, NOW);
	return db;
}

async function withStore<T>(run: (store: BetterSqliteCoordinatorStore) => Promise<T>): Promise<T> {
	const store = new BetterSqliteCoordinatorStore(coordinatorPath);
	try {
		return await run(store);
	} finally {
		await store.close();
	}
}

beforeEach(async () => {
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	directory = mkdtempSync(join(tmpdir(), "codemem-restored-access-"));
	coordinatorPath = join(directory, "coordinator.sqlite");
	deviceDb = await sharingRecords();
	await withStore(async (store) => {
		await store.createGroup(GROUP);
		for (const key of [INCLUDED, LEFT_OUT]) await store.enrollDevice(GROUP, key);
		await store.createScope({ scopeId: SPACE, label: "Engineering", groupId: GROUP });
		for (const { deviceId } of [INCLUDED, LEFT_OUT])
			await store.grantScopeMembership({
				effectId: `grant-${deviceId}`,
				scopeId: SPACE,
				deviceId,
				groupId: GROUP,
			});
	});
});

afterEach(() => {
	deviceDb.close();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const local = () => ({ dbPath: coordinatorPath, remoteUrl: "", adminSecret: "", deviceDb });

const joinRequest = (key = LEFT_OUT) =>
	withStore(async (store) => {
		const invite = await store.createInvite({
			groupId: GROUP,
			policy: "approval_required",
			expiresAt: "2099-01-01T00:00:00Z",
		});
		const request = await store.createJoinRequest({
			...key,
			groupId: GROUP,
			token: invite.token,
		});
		return request.request_id;
	});

/** Each admin action that makes stored access count again, with what it would change. */
const ACTIONS = {
	"turn a device on": {
		prepare: () => withStore((store) => store.setDeviceEnabled(GROUP, LEFT_OUT.deviceId, false)),
		run: () =>
			coordinatorEnableDeviceAction({
				...local(),
				groupId: GROUP,
				deviceId: LEFT_OUT.deviceId,
			}),
		state: () => withStore((store) => store.listEnrolledDevices(GROUP, true)),
	},
	"approve a join request": {
		prepare: () => undefined,
		run: async () =>
			coordinatorReviewJoinRequestAction({
				...local(),
				requestId: await joinRequest(),
				approve: true,
			}),
		state: () => withStore((store) => store.listEnrolledDevices(GROUP, true)),
	},
	"enroll a device": {
		prepare: () => undefined,
		run: () =>
			coordinatorEnrollDeviceAction({
				...LEFT_OUT,
				displayName: "Renamed",
				groupId: GROUP,
				dbPath: coordinatorPath,
				deviceDb,
			}),
		state: () => withStore((store) => store.listEnrolledDevices(GROUP, true)),
	},
	"make a Space active": {
		prepare: () => withStore((store) => store.updateScope({ scopeId: SPACE, status: "archived" })),
		run: () =>
			coordinatorUpdateScopeAction({
				...local(),
				groupId: GROUP,
				scopeId: SPACE,
				status: "active",
			}),
		state: () => withStore((store) => store.listScopes({ groupId: GROUP, includeInactive: true })),
	},
	"unarchive a group": {
		prepare: () => withStore((store) => store.archiveGroup(GROUP)),
		run: () => coordinatorUnarchiveGroupAction({ ...local(), groupId: GROUP }),
		state: () => withStore((store) => store.getGroup(GROUP)),
	},
};

describe.each(Object.entries(ACTIONS))("%s", (_name, action) => {
	it("saves nothing, and names the device and the Space, when this device refuses one", async () => {
		await action.prepare();
		const before = await action.state();

		const run = action.run();

		await expect(run).rejects.toBeInstanceOf(RestoredAccessRefusedError);
		await expect(run).rejects.toMatchObject({
			code: "device_refused_here",
			refused: [{ deviceId: LEFT_OUT.deviceId, scopeId: SPACE }],
		});
		await expect(run).rejects.toThrow(
			/Device device-x, Space "Engineering" \(scope-engineering\).*remove its access to this Space/s,
		);
		expect(await action.state()).toEqual(before);
	});

	it("works once the device's access to the Space is removed", async () => {
		await action.prepare();
		await withStore((store) =>
			store.revokeScopeMembership({
				effectId: "take-out",
				scopeId: SPACE,
				deviceId: LEFT_OUT.deviceId,
			}),
		);

		await expect(action.run()).resolves.toBeTruthy();
	});

	it("works as before on a device without sharing records", async () => {
		await action.prepare();
		deviceDb.close();
		deviceDb = new Database(":memory:");
		initTestSchema(deviceDb);

		await expect(action.run()).resolves.toBeTruthy();
	});
});

it("names the local coordinator in the removal that it suggests", async () => {
	await withStore((store) => store.archiveGroup(GROUP));

	await expect(coordinatorUnarchiveGroupAction({ ...local(), groupId: GROUP })).rejects.toThrow(
		`--effect-id <new-id> --db-path ${coordinatorPath}`,
	);
});

it("quotes a coordinator path, so that a shell takes it as written", async () => {
	await withStore((store) => store.archiveGroup(GROUP));
	const odd = join(directory, "it's $USER.sqlite");
	renameSync(coordinatorPath, odd);
	coordinatorPath = odd;

	await expect(coordinatorUnarchiveGroupAction({ ...local(), groupId: GROUP })).rejects.toThrow(
		`--db-path '${directory}/it'\\''s $USER.sqlite'\``,
	);
});

it.each([
	["approved", true],
	["denied", false],
])(
	"gives the earlier answer for a request that was %s, when approval is sent again",
	async (status, approve) => {
		const requestId = await joinRequest(INCLUDED);
		const send = (decision: boolean) =>
			coordinatorReviewJoinRequestAction({ ...local(), requestId, approve: decision });
		await send(approve);

		await expect(send(true)).resolves.toMatchObject({ status, _no_transition: true });
	},
);

describe("a refusal's next step", () => {
	const turnOn = async (deviceId: string) => {
		await withStore((store) => store.setDeviceEnabled(GROUP, deviceId, false));
		return coordinatorEnableDeviceAction({ ...local(), groupId: GROUP, deviceId });
	};

	beforeEach(async () => {
		await withStore((store) =>
			store.revokeScopeMembership({
				effectId: "take-out",
				scopeId: SPACE,
				deviceId: LEFT_OUT.deviceId,
			}),
		);
	});

	const decide = (decision: "included" | "excluded") =>
		deviceDb
			.prepare("UPDATE policy_team_device_decisions SET decision = ? WHERE device_id = ?")
			.run(decision, INCLUDED.deviceId);

	it("clears an exclusion once the device is included", async () => {
		decide("excluded");
		await expect(turnOn(INCLUDED.deviceId)).rejects.toThrow("Include it there, or remove");

		decide("included");

		await expect(turnOn(INCLUDED.deviceId)).resolves.toBe(true);
	});

	it("clears a removed person once the Project is shared with them directly", async () => {
		const teamId = deviceDb.prepare("SELECT team_id FROM policy_teams").pluck().get();
		deviceDb
			.prepare(`INSERT INTO policy_team_member_removals(team_id, identity_id, coordinator_id,
			 group_id, removal_seq, removed_at, removed_by_device_id, recorded_at)
			 VALUES (?, 'identity-a', ?, ?, 1, ?, NULL, ?)`)
			.run(teamId, COORDINATOR_ID, GROUP, NOW, NOW);
		deviceDb
			.prepare("UPDATE policy_team_memberships SET status = 'revoked' WHERE identity_id = ?")
			.run("identity-a");
		await expect(turnOn(INCLUDED.deviceId)).rejects.toThrow("with that person directly");

		deviceDb
			.prepare(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind,
			 recipient_id, status, provenance, policy_revision, migration_state, idempotency_key,
			 created_at, updated_at)
			 VALUES (?, 'identity', 'identity-a', 'active', 'user', 'r1', 'completed', 'direct', ?, ?)`)
			.run(PROJECT, NOW, NOW);

		await expect(turnOn(INCLUDED.deviceId)).resolves.toBe(true);
	});
});

/* The same against a hosted coordinator, which answers over HTTP. */

let hosted: AdoptedCoordinator;

const group = () => ({
	directory,
	groupId: GROUP,
	deviceIds: ["device-a", "device-b", "device-x"],
	spaces: { [SPACE]: ["device-a", "device-b", "device-x"] },
});

const remote = () => ({
	remoteUrl: hosted.target.remoteUrl,
	adminSecret: hosted.target.adminSecret,
	deviceDb,
});

const unarchive = () => coordinatorUnarchiveGroupAction({ ...remote(), groupId: GROUP });

const archive = () =>
	hosted.db.prepare("UPDATE groups SET archived_at = 'then' WHERE group_id = ?").run(GROUP);

const isArchived = () =>
	hosted.db.prepare("SELECT archived_at FROM groups WHERE group_id = ?").pluck().get(GROUP) !==
	null;

const disable = (deviceId: string) =>
	hosted.db.prepare("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = ?").run(deviceId);

const enabled = (deviceId: string) =>
	hosted.db
		.prepare("SELECT enabled FROM enrolled_devices WHERE device_id = ?")
		.pluck()
		.get(deviceId);

const turnOn = (deviceId: string) =>
	coordinatorEnableDeviceAction({ ...remote(), groupId: GROUP, deviceId });

/** Answers the requests that match in place of the coordinator. */
function answer(matches: (url: string) => boolean, response: () => Response) {
	const send = hosted.fetch.getMockImplementation();
	hosted.fetch.mockImplementation(async (url, init) =>
		matches(url) ? response() : ((await send?.(url, init)) as Response),
	);
}

const writes = () => hosted.fetch.mock.calls.filter(([, init]) => init.method !== "GET").length;

describe("an open hosted group", () => {
	beforeEach(async () => {
		hosted = await openCoordinator(group());
	});

	it("checks an archived group before unarchiving it", async () => {
		archive();

		await expect(unarchive()).rejects.toMatchObject({
			refused: [{ deviceId: "device-x", scopeId: SPACE }],
		});

		expect(isArchived()).toBe(true);
		expect(writes()).toBe(0);
	});

	it.each([
		["fails", () => Response.json({ error: "unavailable" }, { status: 503 })],
		["is partial", () => Response.json({ items: [] }, { status: 206 })],
		["has no list", () => Response.json({})],
		["has a row that can't be read", () => Response.json({ items: [{ device_id: 1 }] })],
		[
			"has a row without a device",
			() => Response.json({ items: [{ device_id: "", status: "active" }] }),
		],
	])("saves nothing when a member read %s", async (_name, response) => {
		disable("device-x");
		answer((url) => url.includes("/members"), response);

		const run = turnOn("device-x");

		await expect(run).rejects.toThrow();
		await expect(run).rejects.not.toBeInstanceOf(RestoredAccessRefusedError);
		expect(enabled("device-x")).toBe(0);
		expect(writes()).toBe(0);
	});

	it.each([
		["no device", { request_id: "request-1" }],
		["an empty device", { request_id: "request-1", device_id: "" }],
	])("saves nothing when a join request row has %s", async (_name, row) => {
		answer(
			(url) => url.includes("/join-requests?"),
			() => Response.json({ items: [row] }),
		);

		const run = coordinatorReviewJoinRequestAction({
			...remote(),
			requestId: "request-1",
			approve: true,
		});

		await expect(run).rejects.toThrow("coordinator_response_invalid");
		expect(writes()).toBe(0);
	});

	it.each([
		["a row without a Space", [{ scope_id: "" }]],
		["a row without a status", [{ scope_id: "scope-1" }]],
	])("records no adoption from a Space list with %s", async (_name, items) => {
		disable("device-x");
		answer(
			(url) => url.includes("/scopes"),
			() => Response.json({ group_access: "adopted", items }),
		);

		await expect(turnOn("device-x")).rejects.toThrow("coordinator_response_invalid");

		const recorded = deviceDb.prepare("SELECT count(*) FROM adopted_coordinator_groups");
		expect(recorded.pluck().get()).toBe(0);
	});

	it("checks a Space that this device comes to refuse while the check runs", async () => {
		hosted = await openCoordinator({
			...group(),
			directory: join(directory, "two-spaces"),
			spaces: { [SPACE]: ["device-x"], "scope-other": ["device-x"] },
		});
		disable("device-x");
		// While the first Space's members are read, it loses the device and the second is excluded.
		answer(
			(url) => url.includes(`/${SPACE}/members`),
			() => {
				deviceDb.exec(`INSERT INTO recipient_policy_deny_overlays (canonical_project_identity,
					 scope_id, device_id, generation, reason_code, created_at, updated_at)
					 VALUES ('project', 'scope-other', 'device-x', 1, 'revoked', 'then', 'then')`);
				return Response.json({ items: [] });
			},
		);

		await expect(turnOn("device-x")).rejects.toMatchObject({
			refused: [{ scopeId: "scope-other" }],
		});

		expect(writes()).toBe(0);
	});

	const memberReads = () =>
		hosted.fetch.mock.calls.filter(([url]) => url.includes("/members")).length;

	it("reads no members for a device that this device admits", async () => {
		disable("device-a");

		await turnOn("device-a");

		expect(memberReads()).toBe(0);
	});

	it("turns on a device that this device admits", async () => {
		disable("device-a");

		await expect(turnOn("device-a")).resolves.toBe(true);

		expect(enabled("device-a")).toBe(1);
	});

	it("saves nothing when the coordinator doesn't answer", async () => {
		hosted.fetch.mockRejectedValue(new TypeError("fetch failed"));

		await expect(turnOn("device-a")).rejects.toThrow();
	});
});

describe("an archived hosted group", () => {
	beforeEach(async () => {
		hosted = await openCoordinator(group());
	});

	it("lists an archived group only when asked, and says that it is archived", async () => {
		archive();
		const read = async (path: string) => {
			const url = `${hosted.target.remoteUrl}/v1/admin/groups/${GROUP}/scopes${path}`;
			const headers = { "X-Codemem-Coordinator-Admin": hosted.target.adminSecret };
			const response = await fetch(url, { method: "GET", headers });
			return { status: response.status, body: await response.json() };
		};

		for (const path of ["", `/${SPACE}/members`]) {
			expect(await read(path)).toMatchObject({ status: 409, body: { error: "group_archived" } });
			expect(await read(`${path}?archived_group=1`)).toMatchObject({
				status: 200,
				body: { group_archived: true },
			});
		}
	});

	const limited = () => Response.json({ error: "rate_limited", retry_after_s: 0 }, { status: 429 });

	/** Answers the first member reads with the read limit. */
	function limitReads(times: number) {
		let left = times;
		const send = hosted.fetch.getMockImplementation();
		hosted.fetch.mockImplementation(async (url, init) =>
			url.includes("/members") && left-- > 0 ? limited() : ((await send?.(url, init)) as Response),
		);
	}

	it("waits out the coordinator's read limit, and then checks", async () => {
		archive();
		limitReads(2);

		await expect(unarchive()).rejects.toBeInstanceOf(RestoredAccessRefusedError);
	});

	it("saves nothing while the read limit stays", async () => {
		archive();
		limitReads(Number.POSITIVE_INFINITY);

		await expect(unarchive()).rejects.toThrow("rate_limited");

		expect(isArchived()).toBe(true);
		expect(writes()).toBe(0);
	});

	it("names the coordinator in the removal that it suggests", async () => {
		archive();

		await expect(unarchive()).rejects.toThrow(
			`--effect-id <new-id> --remote-url ${hosted.target.remoteUrl}`,
		);
	});

	it("quotes a coordinator address that a shell would read as two commands", async () => {
		archive();
		const send = hosted.fetch.getMockImplementation();
		hosted.fetch.mockImplementation(
			async (url, init) => (await send?.(url.replace("/a;b", ""), init)) as Response,
		);
		const remoteUrl = `${hosted.target.remoteUrl}/a;b`;

		await expect(
			coordinatorUnarchiveGroupAction({ ...remote(), remoteUrl, groupId: GROUP }),
		).rejects.toThrow(`--remote-url '${remoteUrl}'\``);
	});

	it("unarchives once the named device's access is removed, for good", async () => {
		archive();
		const onSpace = { ...remote(), groupId: GROUP, scopeId: SPACE, deviceId: "device-x" };
		await expect(unarchive()).rejects.toThrow(
			new RegExp(
				`domain revoke ${GROUP} <space-id> <device-id>.*domain access ${GROUP} <space-id> --add-device`,
				"s",
			),
		);

		await coordinatorRevokeScopeMembershipAction({ ...onSpace, effectId: "take-out" });

		await expect(unarchive()).resolves.toMatchObject({ archived_at: null });
		expect(hosted.membersOf(SPACE)).toEqual(["device-a", "device-b"]);
		await expect(
			coordinatorGrantScopeMembershipAction({ ...onSpace, effectId: "give-back" }),
		).rejects.toThrow("revoked");
	});

	it.each([
		["turning a device on", () => turnOn("device-a")],
		[
			"approving a join request",
			async () => {
				hosted.db
					.prepare(
						`INSERT INTO coordinator_join_requests (request_id, group_id, device_id, public_key,
						 fingerprint, token, status, created_at)
						 VALUES ('request-1', ?, 'device-j', 'key', 'print', 't', 'pending', 'then')`,
					)
					.run(GROUP);
				return coordinatorReviewJoinRequestAction({
					...remote(),
					requestId: "request-1",
					approve: true,
				});
			},
		],
	])("says to unarchive the group first when %s", async (_name, run) => {
		archive();

		await expect(run()).rejects.toThrow("This group is archived. Unarchive it");

		expect(writes()).toBe(0);
	});

	it("asks to update a coordinator that can't list an archived group", async () => {
		archive();
		answer(
			(url) => url.includes("/scopes"),
			() => Response.json({ error: "group_archived" }, { status: 409 }),
		);

		await expect(unarchive()).rejects.toThrow("Update the coordinator");

		expect(isArchived()).toBe(true);
	});
});

/** This device's record that the Team removed the person of `device-b`. */
function recordRemovalOfPersonB() {
	const teamId = deviceDb.prepare("SELECT team_id FROM policy_teams").pluck().get();
	deviceDb
		.prepare(`INSERT INTO policy_team_member_removals(team_id, identity_id, coordinator_id,
		 group_id, removal_seq, removed_at, removed_by_device_id, recorded_at)
		 VALUES (?, 'identity-b', ?, ?, 1, ?, NULL, ?)`)
		.run(teamId, COORDINATOR_ID, GROUP, NOW, NOW);
	deviceDb
		.prepare("UPDATE policy_team_memberships SET status = 'revoked' WHERE identity_id = ?")
		.run("identity-b");
}

it("leaves a removed person to an adopted group's member list", async () => {
	hosted = await openCoordinator(group());
	recordRemovalOfPersonB();
	disable("device-b");
	await expect(turnOn("device-b")).rejects.toMatchObject({
		refused: [{ deviceId: "device-b" }],
	});

	hosted = await adoptedCoordinator({ ...group(), directory: join(directory, "adopted") });
	disable("device-b");

	await expect(turnOn("device-b")).resolves.toBe(true);
});

it("keeps to an adopted group's member list past the coordinator's read limit", async () => {
	hosted = await adoptedCoordinator(group());
	recordRemovalOfPersonB();
	disable("device-b");
	let limited = 1;
	const send = hosted.fetch.getMockImplementation();
	hosted.fetch.mockImplementation(async (url, init) =>
		url.includes("/scopes") && limited-- > 0
			? Response.json({ error: "rate_limited", retry_after_s: 0 }, { status: 429 })
			: ((await send?.(url, init)) as Response),
	);

	await expect(turnOn("device-b")).resolves.toBe(true);
});
