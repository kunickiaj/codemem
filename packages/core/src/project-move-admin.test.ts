import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { unassignedProjectIdentity } from "./coordinator-project-moves.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { connect, type Database } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { getProjectBoundaryMigrationHold } from "./project-boundary-migration-hold.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { readLocalProjectMigrationReport } from "./project-migration-report.js";
import {
	listProjectMoveIssues,
	type ProjectMoveAdminEffects,
	projectMoveAdminEffects,
	runProjectMoves,
} from "./project-move-admin.js";
import {
	type RecipientPolicyReconcilerEffects,
	reconcileRecipientPolicyProject,
} from "./recipient-policy-reconciler.js";
import {
	getEffectiveCachedScopeAuthorization,
	refreshScopeMembershipCache,
} from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
} from "./scope-membership-cache-test-fixtures.js";
import { teamMemberRemovalRefusesScope } from "./team-member-removal-admission.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";

const NOW = "2026-11-28T10:00:00.000Z";
const URL = "https://coordinator.example";
const SOURCE = "team:test:default";
const PROJECTS = ["repo:one", "repo:three", "repo:two"];
const TEAM_DEVICES = ["a", "b", "c"];
const ADMIN = TEAM_DEVICES[0];
const RAW_CONFIG = {
	sync_coordinator_url: URL,
	sync_coordinator_group: "test",
	sync_coordinator_admin_secret: "test-admin",
	sync_boundary_migration: "on",
};
const config = readCoordinatorSyncConfig(RAW_CONFIG);
let db: Database;

function scope(id: string, kind = "team_default") {
	db.prepare(`INSERT INTO replication_scopes(scope_id,label,kind,authority_type,
		coordinator_id,group_id,membership_epoch,created_at,updated_at)
		VALUES (?,?,?,'coordinator',?,'test',1,?,?)`).run(id, id, kind, URL, NOW, NOW);
}

function mapProject(project: string, source = SOURCE) {
	db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,created_at,updated_at)
		VALUES (?,?,?,?,?)`).run(project, project, source, NOW, NOW);
}

function member(id: string, source = SOURCE) {
	db.prepare(`INSERT INTO scope_memberships(scope_id,device_id,membership_epoch,updated_at)
		VALUES (?,?,1,?)`).run(source, id, NOW);
}

function bind(device: string, person = `person-${device}`, inTeam = false) {
	db.prepare(`INSERT OR IGNORE INTO actors(actor_id,display_name,is_local,status,created_at,updated_at)
		VALUES (?,?,0,'active',?,?)`).run(person, person, NOW, NOW);
	db.prepare(`INSERT INTO identity_devices(device_id,identity_id,display_name,status,provenance,revision,
		migration_state,idempotency_key,created_at,updated_at)
		VALUES (?,?,?,'active','test','1','native',?,?,?)`).run(
		device,
		person,
		`Device ${device}`,
		device,
		NOW,
		NOW,
	);
	if (inTeam)
		db.prepare(`INSERT INTO policy_team_memberships(team_id,identity_id,role,status,provenance,
		revision,migration_state,idempotency_key,created_at,updated_at)
		VALUES ('team',?,'member','active','test','1','native',?,?,?)`).run(person, person, NOW, NOW);
}

beforeEach(() => {
	db = connect(":memory:");
	scope(SOURCE);
	db.prepare(`INSERT INTO policy_teams(team_id,display_name,status,provenance,revision,migration_state,
		idempotency_key,created_at,updated_at) VALUES ('team','Example Team','active','test','1','native','team',?,?)`).run(
		NOW,
		NOW,
	);
	db.prepare(`INSERT INTO policy_team_coordinator_links(team_id,coordinator_id,group_id,source,recorded_at)
		VALUES ('team',?,'test','team_create',?)`).run(URL, NOW);
	for (const device of TEAM_DEVICES) {
		bind(device, `person-${device}`, true);
		member(device);
	}
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

function enrollments() {
	const bindings = db
		.prepare("SELECT device_id AS deviceId, identity_id AS identityId FROM identity_devices")
		.all() as Array<{ deviceId: string; identityId: string }>;
	return new Map(
		bindings.map(({ deviceId, identityId }) => [deviceId, { enabled: true, identityId }]),
	);
}

function coordinator(authorized = TEAM_DEVICES) {
	const memberships = new Map<string, Set<string>>();
	const move = vi.fn<ProjectMoveAdminEffects["move"]>(
		async ({ boundaryScopeId, excludedDeviceIds }) => {
			const excluded = authorized.filter((id) => excludedDeviceIds.includes(id));
			const deviceIds = authorized.filter((id) => !excluded.includes(id));
			memberships.set(boundaryScopeId, new Set(deviceIds));
			return { kind: "moved", deviceIds, excludedDeviceIds: excluded, createdAt: NOW };
		},
	);
	const effects = {
		readTeamRemovals: vi.fn<ProjectMoveAdminEffects["readTeamRemovals"]>(async () => []),
		readAccess: vi.fn<ProjectMoveAdminEffects["readAccess"]>(async (source) => ({
			authorized:
				source.scope_id === SOURCE ? authorized : [...(memberships.get(source.scope_id) ?? [])],
			enrollments: new Map([
				...authorized.map((id) => [id, { enabled: true, identityId: null }] as const),
				...enrollments(),
			]),
		})),
		move,
	};
	return { effects, memberships, move };
}

function boundary(project: string) {
	return managedProjectScopeId("test", project);
}

function adoptBoundary(project: string) {
	const id = boundary(project);
	scope(id, "managed_project");
	db.prepare("DELETE FROM project_scope_mappings WHERE workspace_identity = ?").run(project);
	mapProject(project, id);
}

function reconcile(project: string, memberships: Map<string, Set<string>>) {
	const revoke = vi.fn<RecipientPolicyReconcilerEffects["revoke"]>(
		async ({ effectId, scopeId, deviceId }) => {
			memberships.get(scopeId)?.delete(deviceId);
			return { effectId, scopeId, deviceId, status: "revoked" };
		},
	);
	const effects: RecipientPolicyReconcilerEffects = {
		now: () => NOW,
		async snapshot({ scopeId }) {
			const devices = [...(memberships.get(scopeId) ?? [])].sort();
			return {
				scopeId,
				authoritative: true,
				observedAt: NOW,
				fingerprint: devices.join(","),
				memberships: devices.map((deviceId) => ({ deviceId, status: "active" })),
			};
		},
		async listBoundaryEnrollments() {
			return [...enrollments()].map(([deviceId, enrollment]) => ({
				...enrollment,
				deviceId,
				publicKey: `key-${deviceId}`,
				fingerprint: `fp-${deviceId}`,
			}));
		},
		probeCapability: async () => "supported",
		revoke,
		async grant({ effectId, deviceId, scopeId }) {
			memberships.get(scopeId)?.add(deviceId);
			return { effectId, deviceId, scopeId, status: "active" };
		},
		refresh: async () => {},
	};
	return {
		revoke,
		result: reconcileRecipientPolicyProject(
			db,
			{
				canonicalProjectIdentity: project,
				leaseOwner: "test-worker",
			},
			effects,
		),
	};
}

async function expectReconciled(
	project: string,
	remote: ReturnType<typeof coordinator>,
	devices: string[],
) {
	adoptBoundary(project);
	const pass = reconcile(project, remote.memberships);
	expect((await pass.result).safeErrorCode).toBeNull();
	expect(pass.revoke).not.toHaveBeenCalled();
	expect(remote.memberships.get(boundary(project))).toEqual(new Set(devices));
}

function recipients() {
	return db
		.prepare(`SELECT canonical_project_identity AS project, recipient_kind AS kind, recipient_id AS recipient
		FROM project_recipients ORDER BY project, kind, recipient`)
		.all();
}

function report() {
	const result = readLocalProjectMigrationReport(db, RAW_CONFIG);
	if (result.state !== "local_report") throw new Error("expected migration report");
	return result.project_moves;
}

it.each([false, true])(
	"preserves a Team device exclusion unless the Project is shared directly (%s)",
	async (direct) => {
		const [project] = PROJECTS;
		const extra = "a-laptop";
		const authorized = [...TEAM_DEVICES, extra];
		mapProject(project);
		bind(extra, "person-a");
		member(extra);
		db.prepare(`INSERT INTO policy_team_device_decisions(
		team_id, device_id, decision, assignment_version, provenance, revision, created_at, updated_at
		) VALUES ('team', ?, 'excluded', 0, 'test', '1', ?, ?)`).run(extra, NOW, NOW);
		if (direct)
			db.prepare(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id, status,
			provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
			VALUES (?,'identity','person-a','active','user','1','native','direct',?,?)`).run(
				project,
				NOW,
				NOW,
			);

		const remote = coordinator(authorized);
		expect(report()?.[0]?.plan?.excludedDevices.map(({ deviceId }) => deviceId)).toEqual(
			direct ? [] : [extra],
		);
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(remote.move).toHaveBeenCalledWith(
			expect.objectContaining({
				excludedDeviceIds: direct ? [] : [extra],
			}),
		);
		expect(recipients().filter((row) => (row as { kind: string }).kind === "identity")).toEqual(
			direct ? [{ project, kind: "identity", recipient: "person-a" }] : [],
		);
		await expectReconciled(project, remote, direct ? authorized : TEAM_DEVICES);
	},
);

it("moves three Projects to their own boundaries without changing the Team's devices", async () => {
	for (const project of PROJECTS) mapProject(project);
	const remote = coordinator();
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move.mock.calls.map(([input]) => input.boundaryScopeId)).toEqual(
		PROJECTS.map(boundary),
	);
	expect(recipients()).toEqual(
		PROJECTS.map((project) => ({ project, kind: "team", recipient: "team" })),
	);
	for (const project of PROJECTS) await expectReconciled(project, remote, TEAM_DEVICES);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move).toHaveBeenCalledTimes(3);
});

it("keeps the device outside the Team and adds only the new devices of the mapped people", async () => {
	const project = PROJECTS[0];
	mapProject(project);
	bind("outside");
	bind("outside-laptop", "person-outside");
	bind("team-laptop", "person-a");
	bind("unrelated");
	member("outside");
	const original = [...TEAM_DEVICES, "outside"];
	const remote = coordinator(original);
	expect(report()?.[0]?.plan?.newReceivers.map(({ deviceId }) => deviceId)).toEqual([
		"outside-laptop",
		"team-laptop",
	]);
	expect(recipients()).toEqual([]);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual([
		{ project, kind: "identity", recipient: "person-outside" },
		{ project, kind: "team", recipient: "team" },
	]);
	await expectReconciled(project, remote, [...original, "outside-laptop", "team-laptop"]);
});

function shareTeam(project: string) {
	db.prepare(`INSERT INTO project_recipients(canonical_project_identity,recipient_kind,recipient_id,status,
		provenance,policy_revision,migration_state,idempotency_key,created_at,updated_at)
		VALUES (?,'team','team','active','test','1','native','share',?,?)`).run(project, NOW, NOW);
}

const teamRemoval = {
	removal_seq: 1,
	group_id: "test",
	team_id: "team",
	identity_id: "person-c",
	removed_at: NOW,
	removed_by_device_id: ADMIN,
};

function removeTeamMember() {
	applyTeamMemberRemovals(db, {
		coordinatorId: URL,
		groupId: "test",
		now: NOW,
		removals: [teamRemoval],
	});
}

async function refreshReplicaBoundary(replica: Database, id: string, revoked: boolean) {
	const scope = cacheScope({
		scope_id: id,
		kind: "managed_project",
		group_id: "test",
		coordinator_id: URL,
		membership_epoch: revoked ? 2 : 1,
	});
	const memberships = TEAM_DEVICES.filter((deviceId) => !revoked || deviceId !== "b").map(
		(deviceId) => cacheMember(scope, deviceId),
	);
	const refreshed = await refreshScopeMembershipCache(replica, {
		coordinatorId: URL,
		groupIds: ["test"],
		fetchers: {
			listScopes: async () => ({ version: 1, items: [scope] }),
			getScopeSnapshot: async () => cacheWireSnapshot(scope, memberships),
		},
	});
	expect(refreshed.status, JSON.stringify(refreshed)).toBe("refreshed");
	return getEffectiveCachedScopeAuthorization(replica, {
		deviceId: "b",
		scopeId: id,
		expectedPublicKey: CANONICAL_PUBLIC_KEY,
	}).authorized;
}

it("revokes only a newly deactivated device during a held Project move", async () => {
	const [project] = PROJECTS;
	const id = boundary(project);
	mapProject(project);
	const copied = [...TEAM_DEVICES, "unlinked"];
	const remote = coordinator();
	const deactivate = (person: string) =>
		db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = ?").run(person);
	deactivate("person-a");
	remote.move.mockImplementation(async () => {
		remote.memberships.set(id, new Set(copied));
		return { kind: "moved", deviceIds: copied, excludedDeviceIds: [], createdAt: NOW };
	});
	const readAccess = remote.effects.readAccess.getMockImplementation();
	if (!readAccess) throw new Error("Expected a coordinator access fixture");
	remote.effects.readAccess.mockImplementation(async (source) => {
		if (source.scope_id === id) deactivate("person-b");
		return readAccess(source);
	});
	await runProjectMoves(db, config, "c", remote.effects);
	expect(getProjectBoundaryMigrationHold(db, id)?.held).toBe(true);
	adoptBoundary(project);
	removeTeamMember();

	const replica = connect(":memory:");
	try {
		expect(await refreshReplicaBoundary(replica, id, false)).toBe(true);
		const pass = reconcile(project, remote.memberships);
		expect(await pass.result).toMatchObject({
			status: "waiting",
			safeErrorCode: "project_move_recipients_pending",
			revokedDeviceIds: ["b"],
			grantedDeviceIds: [],
		});
		expect(pass.revoke).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ scopeId: id, deviceId: "b" }),
		);
		expect(remote.memberships.get(id)).toEqual(new Set(["a", "c", "unlinked"]));
		expect(getProjectBoundaryMigrationHold(db, id)?.withdrawnAtFirstPassDeviceIds).toEqual(["a"]);
		expect(recipients()).toEqual([]);
		expect(await refreshReplicaBoundary(replica, id, !remote.memberships.get(id)?.has("b"))).toBe(
			false,
		);
	} finally {
		replica.close();
	}
});

it.each([
	["removed Team member", removeTeamMember, true],
	["removed Team member without a recipient row", removeTeamMember, false],
	[
		"deactivated person",
		() => db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'person-c'").run(),
		false,
	],
])("excludes a %s who still has an active source membership", async (_, withdraw, share) => {
	const [project] = PROJECTS;
	mapProject(project);
	if (share) shareTeam(project);
	withdraw();
	expect(teamMemberRemovalRefusesScope(db, { scopeId: SOURCE, deviceId: "c" })).toBe(share);
	expect(
		db
			.prepare("SELECT status FROM scope_memberships WHERE scope_id = ? AND device_id = 'c'")
			.pluck()
			.get(SOURCE),
	).toBe("active");
	expect(report()?.[0]?.plan?.excludedDevices).toEqual([{ deviceId: "c", name: "Device c" }]);
	const remote = coordinator();
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move.mock.calls[0]?.[0].excludedDeviceIds).toEqual(["c"]);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
	await expectReconciled(project, remote, ["a", "b"]);
});

it.each([
	["keeps a direct share after a Team removal", "direct-share"],
	["applies a coordinator Team removal missing from the local roster", "remote-removal"],
	["revokes a copied membership after deactivation", "deactivated"],
] as const)("%s during a move", async (_, change) => {
	const [project] = PROJECTS;
	mapProject(project);
	if (change === "direct-share") {
		db.prepare(`INSERT INTO project_recipients(canonical_project_identity,recipient_kind,recipient_id,status,
			provenance,policy_revision,migration_state,idempotency_key,created_at,updated_at)
			VALUES (?,'identity','person-c','active','user','1','native','direct',?,?)`).run(
			project,
			NOW,
			NOW,
		);
	}
	const remote = coordinator();
	const committed = Promise.withResolvers<void>();
	const respond = Promise.withResolvers<void>();
	const move = remote.move.getMockImplementation();
	if (!move) throw new Error("missing test coordinator move");
	remote.move.mockImplementationOnce(async (input) => {
		const result = await move(input);
		committed.resolve();
		await respond.promise;
		return result;
	});
	const moving = runProjectMoves(db, config, ADMIN, remote.effects);
	await committed.promise;
	if (change === "direct-share") removeTeamMember();
	if (change === "remote-removal") remote.effects.readTeamRemovals.mockResolvedValue([teamRemoval]);
	if (change === "deactivated")
		db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'person-c'").run();
	respond.resolve();
	await moving;

	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
	expect(remote.memberships.get(boundary(project))).toEqual(new Set(TEAM_DEVICES));
	adoptBoundary(project);
	const pass = reconcile(project, remote.memberships);
	expect((await pass.result).safeErrorCode).toBeNull();
	if (change === "direct-share") {
		expect(pass.revoke).not.toHaveBeenCalled();
		expect(remote.memberships.get(boundary(project))).toEqual(new Set(TEAM_DEVICES));
		return;
	}
	expect(pass.revoke).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ scopeId: boundary(project), deviceId: "c" }),
	);
	expect(remote.memberships.get(boundary(project))).toEqual(new Set(["a", "b"]));
});

it("reports Projects with migration off without requesting a move", async () => {
	mapProject(PROJECTS[0]);
	const off = { ...RAW_CONFIG, sync_boundary_migration: "off" };
	const remote = coordinator();
	await runProjectMoves(db, readCoordinatorSyncConfig(off), ADMIN, remote.effects);
	expect.soft(remote.move).not.toHaveBeenCalled();
	expect(readLocalProjectMigrationReport(db, off)).toMatchObject({
		mode: "off",
		state: "local_report",
		project_moves: [{ projectIdentity: PROJECTS[0] }],
	});
});

it("names an unlinked device without moving any Project in its sharing setup", async () => {
	for (const project of PROJECTS) mapProject(project);
	member("unlinked");
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id,name,created_at) VALUES ('unlinked','Office Mac',?)",
	).run(NOW);
	const remote = coordinator([...TEAM_DEVICES, "unlinked"]);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move).not.toHaveBeenCalled();
	expect(recipients()).toEqual([]);
	expect(report()?.[0]?.plan?.unlinkedDevices).toEqual([
		{ deviceId: "unlinked", name: "Office Mac" },
	]);
	expect(listProjectMoveIssues(db)).toEqual(
		PROJECTS.map((projectIdentity) => ({
			projectIdentity,
			projectName: projectIdentity,
			reason: "unlinked_devices",
			devices: [{ deviceId: "unlinked", name: "Office Mac" }],
		})),
	);
});

it("lists a Project in two older sharing setups and leaves its sharing unchanged", async () => {
	scope("other", "client");
	mapProject(PROJECTS[0]);
	mapProject(PROJECTS[0], "other");
	const remote = coordinator();
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move).not.toHaveBeenCalled();
	expect(report()).toEqual([
		expect.objectContaining({ projectIdentity: PROJECTS[0], multipleSources: true, plan: null }),
	]);
	expect(listProjectMoveIssues(db)[0]?.reason).toBe("multiple_sources");
});

it("holds a Project whose Team is linked to a different coordinator group", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	shareTeam(project);
	db.prepare(
		"UPDATE policy_team_coordinator_links SET group_id = 'other' WHERE team_id = 'team'",
	).run();
	const remote = coordinator();
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move).not.toHaveBeenCalled();
	expect(report()?.[0]?.plan).toMatchObject({ teamInAnotherGroup: true });
	expect(listProjectMoveIssues(db)[0]?.reason).toBe("team_in_another_group");
});

it("uses the reserved Unassigned identity for a memory without a Project", async () => {
	db.exec(`INSERT INTO sessions(id,started_at) VALUES (1,'now');
		INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,scope_id,workspace_id)
		VALUES (1,'note','title','body','now','now','${SOURCE}','shared:default');`);
	const remote = coordinator();
	const project = unassignedProjectIdentity(SOURCE);
	expect(report()).toEqual([
		expect.objectContaining({ projectIdentity: project, projectName: "Unassigned" }),
	]);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move.mock.calls[0]?.[0].boundaryScopeId).toBe(boundary(project));
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
});

it.each(["devices_not_updated", "device_keys_missing"] as const)(
	"names the device when the coordinator refuses a move with %s",
	async (reason) => {
		mapProject(PROJECTS[0]);
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json(
				{
					error: "project_move_refused",
					reason,
					device_ids: ["b"],
				},
				{ status: 409 },
			),
		);
		await runProjectMoves(db, config, ADMIN, {
			...coordinator().effects,
			move: projectMoveAdminEffects(config).move,
		});
		expect(fetch).toHaveBeenCalledWith(
			`${URL}/v1/admin/groups/test/project-moves`,
			expect.objectContaining({ method: "POST", redirect: "error" }),
		);
		expect(await new Response(fetch.mock.calls[0]?.[1]?.body).json()).toEqual({
			source_scope_id: SOURCE,
			boundary_scope_id: boundary(PROJECTS[0]),
			device_id: ADMIN,
			excluded_device_ids: [],
			team_removal_seq: 0,
		});
		expect(listProjectMoveIssues(db)).toEqual([
			expect.objectContaining({
				reason,
				devices: [{ deviceId: "b", name: "Device b" }],
			}),
		]);
		expect(recipients()).toEqual([]);
	},
);

it("rebuilds the exclusion list and sends the applied sequence after Team removals change", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	const removal = {
		removal_seq: 12,
		group_id: "test",
		team_id: "team",
		identity_id: "person-c",
		removed_at: NOW,
		removed_by_device_id: ADMIN,
	};
	applyTeamMemberRemovals(db, {
		coordinatorId: URL,
		groupId: "other",
		now: NOW,
		removals: [{ ...removal, group_id: "other", removal_seq: 99 }],
	});
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(removalsChanged())
		.mockResolvedValueOnce(loggedMoveResponse(project, ["c"]));
	const readTeamRemovals = vi.fn(async () => [removal]);
	const remote = coordinator();
	remote.memberships.set(boundary(project), new Set(["a", "b"]));
	const effects = {
		...remote.effects,
		move: projectMoveAdminEffects(config).move,
		readTeamRemovals,
	};
	await runProjectMoves(db, config, ADMIN, effects);
	const requests = await Promise.all(
		fetch.mock.calls.map(([, init]) => new Response(init?.body).json()),
	);
	expect(requests).toEqual([
		expect.objectContaining({ team_removal_seq: 0, excluded_device_ids: [] }),
		expect.objectContaining({ team_removal_seq: 12, excluded_device_ids: ["c"] }),
	]);
	expect(readTeamRemovals).toHaveBeenCalledTimes(2);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
});

function removalsChanged() {
	return Response.json(
		{ error: "project_move_refused", reason: "team_removals_changed", device_ids: [] },
		{ status: 409 },
	);
}

it("leaves the Project in place when Team removals change on every retry", async () => {
	mapProject(PROJECTS[0]);
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => removalsChanged());
	const readTeamRemovals = vi.fn(async () => []);
	await runProjectMoves(db, config, ADMIN, {
		...coordinator().effects,
		move: projectMoveAdminEffects(config).move,
		readTeamRemovals,
	});
	expect(fetch).toHaveBeenCalledTimes(3);
	expect(readTeamRemovals).toHaveBeenCalledTimes(2);
	expect(recipients()).toEqual([]);
});

it.each([
	{ conflict: false, name: "automatically releases the hold after recording matching intent" },
	{ conflict: true, name: "rolls back mismatched intent and keeps reconciliation on hold" },
])("$name", async ({ conflict }) => {
	const project = PROJECTS[0];
	const id = boundary(project);
	const remote = coordinator();
	if (conflict) {
		bind("unrelated");
		db.prepare(`INSERT INTO project_recipients(canonical_project_identity,recipient_kind,recipient_id,status,
			provenance,policy_revision,migration_state,idempotency_key,created_at,updated_at)
			VALUES (?,'identity','person-unrelated','active','user','1','native','conflict',?,?)`).run(
			project,
			NOW,
			NOW,
		);
	}
	remote.move.mockImplementation(async () => {
		adoptBoundary(project);
		recordProjectBoundaryMigration(db, {
			boundaryScopeId: id,
			sourceScopeId: SOURCE,
			state: "committed",
			generation: 1,
			now: NOW,
		});
		remote.memberships.set(id, new Set(TEAM_DEVICES));
		const pass = reconcile(project, remote.memberships);
		expect(await pass.result).toMatchObject({
			status: "waiting",
			safeErrorCode: "project_move_recipients_pending",
		});
		expect(pass.revoke).not.toHaveBeenCalled();
		return { kind: "moved", deviceIds: TEAM_DEVICES, excludedDeviceIds: [], createdAt: NOW };
	});
	mapProject(project);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(getProjectBoundaryMigrationHold(db, id)?.held).toBe(conflict);
	expect(recipients()).toEqual([
		conflict
			? { project, kind: "identity", recipient: "person-unrelated" }
			: { project, kind: "team", recipient: "team" },
	]);
	expect(listProjectMoveIssues(db).map(({ reason }) => reason)).toEqual(
		conflict ? ["access_needs_attention"] : [],
	);
});

it("keeps the hold when the coordinator copied a device missing from the earlier read", async () => {
	const project = PROJECTS[0];
	mapProject(project);
	const remote = coordinator();
	remote.move.mockResolvedValue({
		kind: "moved",
		createdAt: NOW,
		deviceIds: [...TEAM_DEVICES, "new-unlinked"],
		excludedDeviceIds: [],
	});
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(listProjectMoveIssues(db)[0]).toMatchObject({
		reason: "unlinked_devices",
		devices: [{ deviceId: "new-unlinked" }],
	});
	expect(recipients()).toEqual([]);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);
});

function loggedMoveResponse(project: string, excluded_devices: string[] = []) {
	return Response.json({
		repeated: true,
		move: {
			version: 1,
			group_id: "test",
			source_scope_id: SOURCE,
			boundary_scope_id: boundary(project),
			committed_by_device_id: ADMIN,
			created_at: NOW,
			granted_devices: TEAM_DEVICES.filter((id) => !excluded_devices.includes(id)).map(
				(device_id) => ({ device_id, role: "member" }),
			),
			excluded_devices,
		},
	});
}

it("finishes a logged move from another admin after its response was lost", async () => {
	const project = PROJECTS[0];
	mapProject(project);
	vi.spyOn(globalThis, "fetch")
		.mockRejectedValueOnce(new Error("response lost"))
		.mockResolvedValueOnce(loggedMoveResponse(project));
	const remote = coordinator();
	remote.memberships.set(boundary(project), new Set(TEAM_DEVICES));
	const effects = { ...remote.effects, move: projectMoveAdminEffects(config).move };
	await runProjectMoves(db, config, ADMIN, effects);
	expect(recipients()).toEqual([]);
	remote.effects.readTeamRemovals.mockResolvedValue([teamRemoval]);
	await runProjectMoves(db, config, "b", effects);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
	adoptBoundary(project);
	const pass = reconcile(project, remote.memberships);
	expect((await pass.result).safeErrorCode).toBeNull();
	expect(remote.memberships.get(boundary(project))).toEqual(new Set(["a", "b"]));
});

it("does not let a repeat re-add a device that the move log excluded", async () => {
	const project = PROJECTS[0];
	mapProject(project);
	bind("a-laptop", "person-a");
	vi.spyOn(globalThis, "fetch").mockResolvedValue(loggedMoveResponse(project, ["a-laptop"]));
	await runProjectMoves(db, config, ADMIN, {
		...coordinator().effects,
		move: projectMoveAdminEffects(config).move,
	});
	expect(recipients()).toEqual([]);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);
});
