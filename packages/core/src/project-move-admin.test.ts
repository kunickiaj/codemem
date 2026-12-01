import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { unassignedProjectIdentity } from "./coordinator-project-moves.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { connect, type Database } from "./db.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { getProjectBoundaryMigrationHold } from "./project-boundary-migration-hold.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { mappedProjectInventory } from "./project-inventory-client.js";
import { projectRepositoryAddress } from "./project-inventory-repository.js";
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
import { MemoryStore } from "./store.js";
import { teamMemberRemovalRefusesScope } from "./team-member-removal-admission.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";

const releaseGate = vi.hoisted(() => ({ allowRequests: true }));
vi.mock("./coordinator-project-moves.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./coordinator-project-moves.js")>()),
	get PROJECT_MOVE_REQUESTS_RELEASED() {
		return releaseGate.allowRequests;
	},
}));

const NOW = "2026-11-28T10:00:00.000Z";
const URL = "https://coordinator.example";
const SOURCE = "team:test:default";
const PROJECTS = ["one", "three", "two"].map((name) => `https://git.example/org/${name}.git`);
const TEAM_DEVICES = ["a", "b", "c"];
const ADMIN = TEAM_DEVICES[0];
const GROUP = { coordinatorId: URL, groupId: "test" };
const RAW_CONFIG = {
	sync_coordinator_url: URL,
	sync_coordinator_group: "test",
	sync_coordinator_admin_secret: "test-admin",
	sync_boundary_migration: "on",
};
const config = readCoordinatorSyncConfig(RAW_CONFIG);
let db: Database;
let store: MemoryStore;

function scope(id: string, kind = "team_default") {
	db.prepare(`INSERT INTO replication_scopes(scope_id,label,kind,authority_type,
		coordinator_id,group_id,membership_epoch,created_at,updated_at)
		VALUES (?,?,?,'coordinator',?,'test',1,?,?)`).run(id, id, kind, URL, NOW, NOW);
}

function mapProject(project: string, source = SOURCE) {
	db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,created_at,updated_at)
		VALUES (?,?,?,?,?)`).run(project, project, source, NOW, NOW);
	if (projectRepositoryAddress(project))
		db.prepare(
			"INSERT INTO sessions(id,started_at,git_remote) VALUES (9000 + COALESCE((SELECT MAX(id) FROM sessions), 0),?,?)",
		).run(NOW, project);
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
	store = new MemoryStore(":memory:");
	db = store.db;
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
	store.close();
});

it("replaces a higher-priority repository alias and writes new memories to the boundary", async () => {
	const [project] = PROJECTS;
	const alias = "/workspace/project-alias";
	const session = store.startSession({
		cwd: alias,
		project: "Example",
		gitRemote: project,
	});
	mapProject(project);
	mapProject(alias);
	db.prepare("UPDATE project_scope_mappings SET priority = 10 WHERE workspace_identity = ?").run(
		alias,
	);
	await runProjectMoves(db, config, ADMIN, coordinator().effects);
	const id = store.remember(session, "discovery", "New memory", "Written after the move.");
	expect(db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(id)).toBe(
		boundary(project),
	);
	expect(
		db.prepare("SELECT workspace_identity, scope_id FROM project_scope_mappings").all(),
	).toEqual([{ workspace_identity: project, scope_id: boundary(project) }]);
});

it.each(["new", "repeated"])(
	"records recipients from the copied members on a %s response",
	async (reply) => {
		const [project] = PROJECTS;
		mapProject(project);
		bind("formerly-copied");
		bind("newly-copied");
		const remote = coordinator([...TEAM_DEVICES, "formerly-copied"]);
		if (reply === "repeated") {
			remote.move.mockRejectedValueOnce(new Error("reply lost"));
			await runProjectMoves(db, config, ADMIN, remote.effects);
		}
		remote.move.mockResolvedValueOnce({
			kind: "moved",
			deviceIds: [...TEAM_DEVICES, "newly-copied"],
			excludedDeviceIds: [],
			createdAt: NOW,
		});
		remote.memberships.set(boundary(project), new Set([...TEAM_DEVICES, "newly-copied"]));
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(recipients()).toEqual([
			{ project, kind: "identity", recipient: "person-newly-copied" },
			{ project, kind: "team", recipient: "team" },
		]);
	},
);

it("rebuilds the exclusions and removal sequence on a retry", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	recordExplicitSetupTarget(project);
	const remote = coordinator();
	remote.move.mockRejectedValueOnce(new Error("request not sent"));
	await runProjectMoves(db, config, ADMIN, remote.effects);
	removeTeamMember();
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move).toHaveBeenLastCalledWith(
		expect.objectContaining({
			excludedDeviceIds: ["c"],
			teamRemovalSeq: teamRemoval.removal_seq,
		}),
	);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
});

it("discards a requested move if fresh access no longer permits sending it", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	const devices = [...TEAM_DEVICES];
	const remote = coordinator(devices);
	remote.move.mockRejectedValueOnce(new Error("request not sent"));
	await runProjectMoves(db, config, ADMIN, remote.effects);
	devices.push("now-unlinked");
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move).toHaveBeenCalledOnce();
	expect(db.prepare("SELECT state FROM project_boundary_migrations").all()).toEqual([]);
});

it("finishes a copy from this pass's move log when the reply was lost and the source plan now blocks", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	bind("independent");
	const devices = [...TEAM_DEVICES, "independent"];
	const remote = coordinator(devices);
	const commit = remote.move.getMockImplementation();
	if (!commit) throw new Error("Coordinator fixture has no commit handler");
	remote.move.mockImplementationOnce(async (request) => {
		await commit(request);
		throw new Error("reply lost after commit");
	});
	await runProjectMoves(db, config, ADMIN, remote.effects);
	devices.push("now-unlinked");
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move).toHaveBeenCalledOnce();
	expect(recipients()).toEqual([
		{ project, kind: "identity", recipient: "person-independent" },
		{ project, kind: "team", recipient: "team" },
	]);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
});

it("keeps the intent without sending or discarding it when this pass cannot read the move log", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	const remote = coordinator();
	remote.move.mockRejectedValueOnce(new Error("request not sent"));
	await runProjectMoves(db, config, ADMIN, remote.effects);
	remote.effects.readMoveLog.mockRejectedValueOnce(new Error("move log unavailable"));
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move).toHaveBeenCalledOnce();
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);
	expect(recipients()).toEqual([]);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move).toHaveBeenCalledTimes(2);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
});

describe("when Project migration is turned off", () => {
	const off = readCoordinatorSyncConfig({ ...RAW_CONFIG, sync_boundary_migration: "off" });

	async function requestWithoutCommit(project: string, remote: ReturnType<typeof coordinator>) {
		mapProject(project);
		remote.move.mockRejectedValueOnce(new Error("request not sent"));
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);
	}

	it.each(["off", "report"])(
		"drops an uncommitted request in %s mode and ends the skip",
		async (mode) => {
			const [project] = PROJECTS;
			const remote = coordinator();
			await requestWithoutCommit(project, remote);

			const disabled = readCoordinatorSyncConfig({ ...RAW_CONFIG, sync_boundary_migration: mode });
			await runProjectMoves(db, disabled, ADMIN, remote.effects);

			expect(remote.move).toHaveBeenCalledOnce();
			expect(getProjectBoundaryMigrationHold(db, boundary(project))).toBeNull();
		},
	);

	it("finalizes the logged move and drops the uncommitted request in the same pass", async () => {
		const [uncommitted, committed] = PROJECTS;
		const remote = coordinator();
		await requestWithoutCommit(uncommitted, remote);
		mapProject(committed);
		const commit = remote.move.getMockImplementation();
		if (!commit) throw new Error("Coordinator fixture has no commit handler");
		remote.move.mockRejectedValueOnce(new Error("request still not sent"));
		remote.move.mockImplementationOnce(async (request) => {
			await commit(request);
			throw new Error("reply lost after commit");
		});
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(getProjectBoundaryMigrationHold(db, boundary(committed))?.held).toBe(true);
		expect(recipients()).toEqual([]);

		await runProjectMoves(db, off, ADMIN, remote.effects);

		expect(recipients()).toEqual([{ project: committed, kind: "team", recipient: "team" }]);
		expect(
			db
				.prepare("SELECT scope_id FROM project_scope_mappings WHERE workspace_identity = ?")
				.pluck()
				.get(committed),
		).toBe(boundary(committed));
		expect(getProjectBoundaryMigrationHold(db, boundary(committed))?.held).toBe(false);
		expect(getProjectBoundaryMigrationHold(db, boundary(uncommitted))).toBeNull();
		expect(remote.move).toHaveBeenCalledTimes(3);
	});

	it("keeps the request while the log is unavailable and drops it once the log is readable", async () => {
		const [project] = PROJECTS;
		const remote = coordinator();
		await requestWithoutCommit(project, remote);
		remote.effects.readMoveLog.mockRejectedValueOnce(new Error("move log unavailable"));

		await runProjectMoves(db, off, ADMIN, remote.effects);
		expect(remote.move).toHaveBeenCalledOnce();
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);

		await runProjectMoves(db, off, ADMIN, remote.effects);
		expect(remote.move).toHaveBeenCalledOnce();
		expect(getProjectBoundaryMigrationHold(db, boundary(project))).toBeNull();
	});

	it("plans and sends a new request after migration is turned back on", async () => {
		const [project] = PROJECTS;
		const remote = coordinator();
		await requestWithoutCommit(project, remote);
		await runProjectMoves(db, off, ADMIN, remote.effects);
		remote.move.mockClear();
		remote.effects.readMoveLog.mockClear();

		await runProjectMoves(db, config, ADMIN, remote.effects);

		expect(remote.effects.readMoveLog).not.toHaveBeenCalled();
		expect(remote.move).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ boundaryScopeId: boundary(project), sourceScopeId: SOURCE }),
		);
		expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
	});
});

it("starts no new move in the upgrade release even when beta configuration requests one", async () => {
	mapProject(PROJECTS[0]);
	const remote = coordinator();
	const readInventory = vi.fn();
	releaseGate.allowRequests = false;
	try {
		await runProjectMoves(db, config, ADMIN, { ...remote.effects, readInventory });
		expect(remote.move).not.toHaveBeenCalled();
		expect(readInventory).not.toHaveBeenCalled();
		expect(getProjectBoundaryMigrationHold(db, boundary(PROJECTS[0]))).toBeNull();
	} finally {
		releaseGate.allowRequests = true;
	}
});

it("finishes a logged beta move on another admin device without posting a move", async () => {
	const [project] = PROJECTS;
	const id = boundary(project);
	const remote = coordinator();
	mapProject(project);
	adoptBoundary(project);
	recordProjectBoundaryMigration(db, {
		boundaryScopeId: id,
		sourceScopeId: SOURCE,
		state: "committed",
		generation: 1,
		now: NOW,
	});
	releaseGate.allowRequests = false;
	try {
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(getProjectBoundaryMigrationHold(db, id)?.held).toBe(true);
		expect(recipients()).toEqual([]);

		remote.memberships.set(id, new Set(TEAM_DEVICES));
		await runProjectMoves(db, config, ADMIN, remote.effects);

		expect(remote.move).not.toHaveBeenCalled();
		expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
		expect(getProjectBoundaryMigrationHold(db, id)?.held).toBe(false);
	} finally {
		releaseGate.allowRequests = true;
	}
});

it.each(["before the request", "before recording recipients"])(
	"keeps the mapping and recipient skip safe when a conflict appears %s",
	async (when) => {
		const [project] = PROJECTS;
		mapProject(project);
		const remote = coordinator();
		const addConflict = () => mapProject(project, "local-default");
		if (when === "before the request") {
			addConflict();
			await runProjectMoves(db, config, ADMIN, remote.effects);
			expect(remote.move).not.toHaveBeenCalled();
			expect(listProjectMoveIssues(db)).toMatchObject([{ reason: "mapping_conflict" }]);
			return;
		}
		const commit = remote.move.getMockImplementation();
		if (!commit) throw new Error("Coordinator fixture has no commit handler");
		remote.move.mockImplementationOnce(async (request) => {
			const result = await commit(request);
			addConflict();
			return result;
		});
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(recipients()).toEqual([]);
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(recipients()).toEqual([]);
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);
		db.exec("DELETE FROM project_scope_mappings WHERE scope_id = 'local-default'");
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(remote.move).toHaveBeenCalledOnce();
		expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
	},
);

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
	const sourceMembers = (scopeId: string) =>
		scopeId === SOURCE ? authorized : [...(memberships.get(scopeId) ?? [])];
	const move = vi.fn<ProjectMoveAdminEffects["move"]>(
		async ({ sourceScopeId, boundaryScopeId, excludedDeviceIds }) => {
			const active = sourceMembers(sourceScopeId);
			const excluded = active.filter((id) => excludedDeviceIds.includes(id));
			const deviceIds = active.filter((id) => !excluded.includes(id));
			memberships.set(boundaryScopeId, new Set(deviceIds));
			return { kind: "moved", deviceIds, excludedDeviceIds: excluded, createdAt: NOW };
		},
	);
	const effects = {
		readMoveLog: vi.fn(async (_db: Database, groupId: string) => ({
			moves: [...memberships].map(([id, members]) => ({
				version: 1,
				group_id: groupId,
				source_scope_id: SOURCE,
				boundary_scope_id: id,
				committed_by_device_id: ADMIN,
				created_at: NOW,
				granted_devices: [...members].map((device_id) => ({ device_id, role: "member" })),
				excluded_devices: [],
			})),
		})),
		readTeamRemovals: vi.fn<ProjectMoveAdminEffects["readTeamRemovals"]>(async () => []),
		readAccess: vi.fn<ProjectMoveAdminEffects["readAccess"]>(async (source) => ({
			authorized: sourceMembers(source.scope_id),
			enrollments: new Map([
				...authorized.map((id) => [id, { enabled: true, identityId: null }] as const),
				...enrollments(),
			]),
		})),
		move,
	};
	return { effects, memberships, move };
}

describe("finalization preserves Project access", () => {
	it("reactivates a selected Team recipient on the normal path", async () => {
		const [project] = PROJECTS;
		mapProject(project);
		shareTeam(project);
		db.prepare(
			"UPDATE project_recipients SET status = 'revoked' WHERE idempotency_key = 'share'",
		).run();
		const remote = coordinator();
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(
			db
				.prepare("SELECT status FROM project_recipients WHERE idempotency_key = 'share'")
				.pluck()
				.get(),
		).toBe("active");
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
		expect(db.prepare("SELECT scope_id FROM project_scope_mappings").pluck().all()).toEqual([
			boundary(project),
		]);
		await expectReconciled(project, remote, TEAM_DEVICES);
	});

	it.each(["merged", "pending"])(
		"does not require coverage for a current device still bound to a %s person",
		async (status) => {
			const [project] = PROJECTS;
			mapProject(project);
			const remote = coordinator();
			const commit = remote.move.getMockImplementation();
			if (!commit) throw new Error("Coordinator fixture has no commit handler");
			remote.move.mockImplementationOnce(async (request) => {
				const result = await commit(request);
				db.prepare(
					"UPDATE actors SET status = ?, merged_into_actor_id = ? WHERE actor_id = 'person-c'",
				).run(status, status === "merged" ? "person-b" : null);
				return result;
			});
			await runProjectMoves(db, config, ADMIN, remote.effects);
			expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
			adoptBoundary(project);
			expect((await reconcile(project, remote.memberships).result).revokedDeviceIds).toEqual(["c"]);
		},
	);

	function fallback(project: string) {
		mapProject(project);
		shareTeam(project);
		const remote = coordinator();
		remote.move.mockImplementationOnce(async () => {
			remote.memberships.set(boundary(project), new Set(["a", "b"]));
			return { kind: "moved", deviceIds: TEAM_DEVICES, excludedDeviceIds: [], createdAt: NOW };
		});
		return remote;
	}

	it("reactivates a revoked direct share for a current member in the fallback", async () => {
		const [project] = PROJECTS;
		const remote = fallback(project);
		db.prepare(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id,
			status, provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
			VALUES (?, 'identity', 'person-b', 'revoked', 'user', '1', 'native', 'existing-direct', ?, ?)`).run(
			project,
			NOW,
			NOW,
		);
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(
			db
				.prepare("SELECT status FROM project_recipients WHERE idempotency_key = 'existing-direct'")
				.pluck()
				.get(),
		).toBe("active");
		await expectReconciled(project, remote, ["a", "b"]);
	});

	it("leaves an unrelated Team recipient alone on the normal path", async () => {
		const [project] = PROJECTS;
		mapProject(project);
		db.prepare(`INSERT INTO policy_teams(team_id,display_name,status,provenance,revision,migration_state,
			idempotency_key,created_at,updated_at) VALUES ('unrelated','Unrelated','active','user','1','native','unrelated',?,?)`).run(
			NOW,
			NOW,
		);
		db.prepare(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id,
			status, provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
			VALUES (?, 'team', 'unrelated', 'active', 'user', 'original', 'native', 'existing-team', ?, ?)`).run(
			project,
			NOW,
			NOW,
		);
		const remote = coordinator();
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(
			db
				.prepare(
					"SELECT status, policy_revision FROM project_recipients WHERE idempotency_key = 'existing-team'",
				)
				.get(),
		).toEqual({ status: "active", policy_revision: "original" });
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
	});

	it("rolls the transaction back and retries if any current member is uncovered", async () => {
		const [project] = PROJECTS;
		const remote = fallback(project);
		db.exec(`CREATE TRIGGER ignore_fallback_recipient BEFORE INSERT ON project_recipients
			WHEN NEW.recipient_kind = 'identity' AND NEW.recipient_id = 'person-b'
			BEGIN SELECT RAISE(IGNORE); END`);
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);
		expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
		expect(db.prepare("SELECT scope_id FROM project_scope_mappings").pluck().all()).toEqual([
			SOURCE,
		]);

		db.exec("DROP TRIGGER ignore_fallback_recipient");
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(remote.move).toHaveBeenCalledOnce();
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
		await expectReconciled(project, remote, ["a", "b"]);
	});
});

function recordExplicitSetupTarget(project: string) {
	db.prepare(`INSERT INTO legacy_team_setup_drafts(attempt_id,candidate_id,coordinator_id,group_id,state,
		display_name,roster_fingerprint,projection_fingerprint,completed_team_id,created_at,updated_at)
		VALUES ('setup','setup',?,'test','completed','Team','roster','projection','team',?,?)`).run(
		URL,
		NOW,
		NOW,
	);
	db.prepare(`INSERT INTO legacy_team_setup_draft_projects(attempt_id,project_ref,source_project_identity,
		display_name,source_fingerprint,target_scope_id,updated_at) VALUES ('setup','project',?,'Project','source',?,?)`).run(
		project,
		SOURCE,
		NOW,
	);
}

it("does not restore a revoked boundary member from an older move log", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	bind("outside");
	const remote = coordinator([...TEAM_DEVICES, "outside"]);
	const commit = remote.move.getMockImplementation();
	if (!commit) throw new Error("Coordinator fixture has no commit handler");
	remote.move.mockImplementationOnce(async (request) => {
		await commit(request);
		throw new Error("reply lost");
	});
	await runProjectMoves(db, config, ADMIN, remote.effects);
	const log = await remote.effects.readMoveLog(db, "test");
	remote.effects.readMoveLog.mockResolvedValueOnce(log);
	remote.memberships.get(boundary(project))?.delete("outside");
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
	await expectReconciled(project, remote, TEAM_DEVICES);
});

it("does not infer a Team before moving when some active members do not receive the Project", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	const remote = coordinator(["a", "b"]);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual(
		["a", "b"].map((id) => ({
			project,
			kind: "identity",
			recipient: `person-${id}`,
		})),
	);
});

it.each([false, true])(
	"does not retain Team access when an active member lost boundary membership (existing Team: %s)",
	async (existingTeam) => {
		const [project] = PROJECTS;
		mapProject(project);
		if (existingTeam) shareTeam(project);
		const remote = coordinator();
		remote.move.mockImplementationOnce(async () => {
			remote.memberships.set(boundary(project), new Set(["a", "b"]));
			return { kind: "moved", deviceIds: TEAM_DEVICES, excludedDeviceIds: [], createdAt: NOW };
		});
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(recipients()).toEqual(
			["a", "b"].map((id) => ({
				project,
				kind: "identity",
				recipient: `person-${id}`,
			})),
		);
		await expectReconciled(project, remote, ["a", "b"]);
	},
);

it("waits before moving an assumed Team's Project while a former member still receives it", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	removeTeamMember();
	const remote = coordinator();
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move).not.toHaveBeenCalled();
	expect(listProjectMoveIssues(db)).toMatchObject([{ reason: "removed_from_assumed_team" }]);
});

it("refreshes removals before finalizing with direct shares when an assumed Team would block the move", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	const remote = coordinator();
	remote.effects.readTeamRemovals.mockResolvedValueOnce([teamRemoval]);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.effects.readTeamRemovals).toHaveBeenCalledOnce();
	expect(remote.effects.readTeamRemovals.mock.invocationCallOrder[0]).toBeLessThan(
		remote.effects.readAccess.mock.invocationCallOrder[1] ?? 0,
	);
	expect(listProjectMoveIssues(db)).toMatchObject([{ reason: "removed_from_assumed_team" }]);
	expect(recipients()).toEqual(
		["a", "b"].map((id) => ({
			project,
			kind: "identity",
			recipient: `person-${id}`,
		})),
	);
	adoptBoundary(project);
	expect((await reconcile(project, remote.memberships).result).revokedDeviceIds).toEqual(["c"]);
});

it("keeps an explicit device exclusion on a migration-created direct share", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	bind("outside");
	bind("outside-laptop", "person-outside");
	db.prepare(`INSERT INTO policy_team_device_decisions(
		team_id, device_id, decision, assignment_version, provenance, revision, created_at, updated_at
		) VALUES ('team', 'outside-laptop', 'excluded', 0, 'test', '1', ?, ?)`).run(NOW, NOW);
	const remote = coordinator([...TEAM_DEVICES, "outside"]);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toContainEqual({ project, kind: "identity", recipient: "person-outside" });
	await expectReconciled(project, remote, [...TEAM_DEVICES, "outside"]);
});

it("retires a second admin's intent when another older setup won the move", async () => {
	const [project] = PROJECTS;
	const winningDb = db;
	const other = connect(":memory:");
	const remote = coordinator();
	try {
		db = other;
		scope("other-source", "client");
		mapProject(project, "other-source");
		for (const device of TEAM_DEVICES) bind(device);
		remote.memberships.set("other-source", new Set(TEAM_DEVICES));
		remote.move.mockRejectedValueOnce(new Error("reply lost"));
		await runProjectMoves(other, config, "b", remote.effects);
		expect(getProjectBoundaryMigrationHold(other, boundary(project))?.held).toBeDefined();
		db = winningDb;
		mapProject(project);
		await runProjectMoves(winningDb, config, ADMIN, remote.effects);
		db = other;
		await runProjectMoves(other, config, "b", remote.effects);
		expect(
			other.prepare("SELECT admin_intent_json FROM project_boundary_migrations").all(),
		).toEqual([]);
		expect(recipients()).toEqual([]);
		expect(remote.move).toHaveBeenCalledTimes(2);
	} finally {
		db = winningDb;
		other.close();
	}
});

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
		FROM project_recipients WHERE status = 'active' ORDER BY project, kind, recipient`)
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

it.each(["independent grants", "all Team members represented", "explicit setup target"] as const)(
	"uses a Team for a second older sharing setup only with enough evidence (%s)",
	async (scenario) => {
		const source = "team:test:second";
		const [project] = PROJECTS;
		const useTeam = scenario !== "independent grants";
		scope(source, "team");
		mapProject(project, source);
		bind("outside");
		const authorized =
			scenario === "all Team members represented"
				? [...TEAM_DEVICES, "outside"]
				: [ADMIN, "outside"];
		for (const id of authorized) member(id, source);
		if (scenario === "explicit setup target") {
			db.prepare(`INSERT INTO legacy_team_setup_drafts(attempt_id,candidate_id,coordinator_id,group_id,state,
				display_name,roster_fingerprint,projection_fingerprint,completed_team_id,created_at,updated_at)
				VALUES ('setup','setup',?,'test','completed','Team','roster','projection','team',?,?)`).run(
				URL,
				NOW,
				NOW,
			);
			db.prepare(`INSERT INTO legacy_team_setup_draft_projects(attempt_id,project_ref,source_project_identity,
				display_name,source_fingerprint,target_scope_id,updated_at) VALUES ('setup','project',?,'Project','source',?,?)`).run(
				project,
				source,
				NOW,
			);
		}
		const remote = coordinator();
		remote.memberships.set(source, new Set(authorized));
		const plan = report()?.[0]?.plan;
		expect(plan?.skippedAssumedTeam).toBe(useTeam ? undefined : "Example Team");
		expect(plan?.newReceivers.map(({ deviceId }) => deviceId)).toEqual(
			scenario === "explicit setup target" ? ["b", "c"] : [],
		);
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(recipients()).toEqual([
			...(!useTeam ? [{ project, kind: "identity", recipient: "person-a" }] : []),
			{ project, kind: "identity", recipient: "person-outside" },
			...(useTeam ? [{ project, kind: "team", recipient: "team" }] : []),
		]);
		await expectReconciled(project, remote, useTeam ? [...TEAM_DEVICES, "outside"] : authorized);
	},
);

it("counts received copies without a Project identity and never requests a move for them", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	mapProject("unmapped:stored");
	db.exec(`INSERT INTO sessions(id,started_at,project,tool_version) VALUES (1,'now','moves-two.git','sync_replication');
		INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,scope_id)
		VALUES (1,'note','one','body','now','now','${SOURCE}'),
		       (1,'note','two','body','now','now','${SOURCE}');`);
	const remote = coordinator();
	remote.move.mockResolvedValue({ kind: "devices_not_updated", deviceIds: ["b"] });
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.move.mock.calls.map(([input]) => input.boundaryScopeId)).toEqual([
		boundary(project),
	]);
	const status = readLocalProjectMigrationReport(db, RAW_CONFIG);
	expect(status).toMatchObject({
		project_moves: [{ projectIdentity: project }],
		unmatched_received: [{ sourceScopeId: SOURCE, label: "Older sharing setup", memoryCount: 2 }],
	});
	expect(listProjectMoveIssues(db).map(({ projectIdentity }) => projectIdentity)).toEqual([
		project,
	]);
});

it("shows a stored device wait instead of an attention notice for the same Project", async () => {
	mapProject(PROJECTS[0]);
	const remote = coordinator();
	remote.move.mockResolvedValueOnce({ kind: "devices_not_updated", deviceIds: ["b"] });
	remote.move.mockResolvedValueOnce({ kind: "refused" });
	await runProjectMoves(db, config, ADMIN, remote.effects);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(listProjectMoveIssues(db).map(({ reason }) => reason)).toEqual(["devices_not_updated"]);
});

it("moves a teammate-only Project and another Project reported on the next pass", async () => {
	const inventory = [PROJECTS[0], PROJECTS[1]].map((project) => ({
		source_scope_id: SOURCE,
		style: "url" as const,
		address: project,
		device_id: "b",
		display_name: "api",
	}));
	const { effects, move } = coordinator();
	const readInventory = vi
		.fn()
		.mockResolvedValueOnce(inventory.slice(0, 1))
		.mockResolvedValueOnce(inventory);
	await runProjectMoves(db, config, ADMIN, { ...effects, readInventory });
	expect(move).toHaveBeenCalledTimes(1);
	await runProjectMoves(db, config, ADMIN, { ...effects, readInventory });
	expect(move).toHaveBeenCalledTimes(2);
	expect(recipients()).toEqual(
		PROJECTS.slice(0, 2).map((project) => ({ project, kind: "team", recipient: "team" })),
	);
	for (const project of PROJECTS.slice(0, 2))
		expect(
			db
				.prepare("SELECT scope_id FROM project_scope_mappings WHERE workspace_identity = ?")
				.pluck()
				.get(project),
		).toBe(boundary(project));
});

it("holds two spellings of one repository across older scopes in the group", async () => {
	const other = "team:test:alias";
	scope(other);
	const { effects, move, memberships } = coordinator();
	memberships.set(other, new Set(TEAM_DEVICES));
	const readInventory = async () => [
		{
			address: "https://git.example/org/api.git",
			style: "url" as const,
			device_id: "b",
			source_scope_id: SOURCE,
		},
		{
			address: "GIT.EXAMPLE:org/api/",
			style: "git_scp" as const,
			device_id: "c",
			source_scope_id: other,
		},
	];
	await runProjectMoves(db, config, ADMIN, { ...effects, readInventory });
	expect(move).not.toHaveBeenCalled();
	expect(listProjectMoveIssues(db)).toHaveLength(2);
	for (const issue of listProjectMoveIssues(db))
		expect(issue).toMatchObject({
			reason: "repository_alias_conflict",
			devices: [{ name: "Device b" }, { name: "Device c" }],
		});
});

it("holds an alias learned after the other spelling already moved", async () => {
	const { effects, move } = coordinator();
	const first = {
		address: "https://git.example/org/api.git",
		style: "url" as const,
		device_id: "b",
		source_scope_id: SOURCE,
	};
	const alias = {
		...first,
		address: "git.example:org/api.git",
		style: "git_scp" as const,
		device_id: "c",
	};
	const readInventory = vi.fn().mockResolvedValueOnce([first]).mockResolvedValueOnce([alias]);
	await runProjectMoves(db, config, ADMIN, { ...effects, readInventory });
	expect(move).toHaveBeenCalledTimes(1);
	await runProjectMoves(db, config, ADMIN, { ...effects, readInventory });
	expect(move).toHaveBeenCalledTimes(1);
	expect(listProjectMoveIssues(db)).toMatchObject([{ reason: "repository_alias_conflict" }]);
});

it("holds a reported Project rather than overwriting another local mapping", async () => {
	const address = PROJECTS[0];
	mapProject(address, "local-default");
	const { effects, move } = coordinator();
	const readInventory = async () => [
		{ address, style: "url" as const, source_scope_id: SOURCE, device_id: "b" },
	];
	await runProjectMoves(db, config, ADMIN, { ...effects, readInventory });
	expect(move).not.toHaveBeenCalled();
	expect(listProjectMoveIssues(db)).toMatchObject([{ reason: "mapping_conflict" }]);
});

it("does not report a workspace ID that happens to look like a Git address", () => {
	const workspace = "https://git.example/org/workspace.git";
	db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,created_at,updated_at)
		VALUES (?,?,?,?,?)`).run(workspace, workspace, SOURCE, NOW, NOW);
	expect(mappedProjectInventory(db, GROUP)).toEqual([]);
});

it("holds a recorded remote that looks secret without showing its value in the report", async () => {
	const credential = "Q7zTy19xW4vKpR82nL6sBcE3";
	const project = `https://git.example/org/${credential}.git`;
	mapProject(project);
	db.prepare("INSERT INTO sessions(started_at,git_remote) VALUES (?,?)").run(NOW, project);
	const { effects, move } = coordinator();
	await runProjectMoves(db, config, ADMIN, effects);
	expect(move).not.toHaveBeenCalled();
	expect(listProjectMoveIssues(db)).toMatchObject([{ reason: "remote_looks_secret" }]);
	const snapshot = readLocalProjectMigrationReport(db, RAW_CONFIG);
	expect(JSON.stringify(snapshot)).not.toContain(credential);
	expect(snapshot).toMatchObject({ project_moves: [{ issue: { reason: "remote_looks_secret" } }] });
});

it.each(["assumed", "explicit"] as const)(
	"applies the %s Team rule to an inventory-only Project",
	async (link) => {
		const [project] = PROJECTS;
		const active = [ADMIN, "b"];
		const remote = coordinator(active);
		if (link === "explicit") recordExplicitSetupTarget(project);
		const readInventory = async () => [
			{ address: project, source_scope_id: SOURCE, style: "url" as const, device_id: "b" },
		];
		await runProjectMoves(db, config, ADMIN, { ...remote.effects, readInventory });
		if (link === "assumed") {
			expect(recipients()).toEqual([
				{ project, kind: "identity", recipient: "person-a" },
				{ project, kind: "identity", recipient: "person-b" },
			]);
			await expectReconciled(project, remote, active);
			expect(listProjectMoveIssues(db)).toEqual([]);
			return;
		}
		expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
		await expectReconciled(project, remote, TEAM_DEVICES);
		expect(listProjectMoveIssues(db)).toMatchObject([
			{ projectIdentity: project, reason: "new_receivers", devices: [{ name: "Device c" }] },
		]);
		expect(readLocalProjectMigrationReport(db, RAW_CONFIG)).toMatchObject({
			recipient_changes: [{ projectIdentity: project, devices: [{ name: "Device c" }] }],
		});
	},
);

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

it("revokes a copied device normally if its person was deactivated before recipients were recorded", async () => {
	const [project] = PROJECTS;
	const id = boundary(project);
	mapProject(project);
	const remote = coordinator();
	const deactivate = (person: string) =>
		db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = ?").run(person);
	remote.move.mockImplementation(async () => {
		remote.memberships.set(id, new Set(TEAM_DEVICES));
		deactivate("person-b");
		return { kind: "moved", deviceIds: TEAM_DEVICES, excludedDeviceIds: [], createdAt: NOW };
	});
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(getProjectBoundaryMigrationHold(db, id)?.held).toBe(false);
	expect(remote.effects.readAccess.mock.calls.map(([source]) => source.scope_id)).toEqual([
		SOURCE,
		id,
	]);
	expect(remote.effects.readTeamRemovals).toHaveBeenCalledOnce();
	adoptBoundary(project);

	const replica = connect(":memory:");
	try {
		expect(await refreshReplicaBoundary(replica, id, false)).toBe(true);
		const pass = reconcile(project, remote.memberships);
		expect(await pass.result).toMatchObject({
			safeErrorCode: null,
			revokedDeviceIds: ["b"],
			grantedDeviceIds: [],
		});
		expect(pass.revoke).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ scopeId: id, deviceId: "b" }),
		);
		expect(remote.memberships.get(id)).toEqual(new Set(["a", "c"]));
		expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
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
	recordExplicitSetupTarget(project);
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
	recordExplicitSetupTarget(project);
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
	expect(fetch).toHaveBeenCalledOnce();
	expect(readTeamRemovals).toHaveBeenCalledOnce();
	expect(recipients()).toEqual([]);
});

it("skips ordinary reconciliation on a committed boundary until recipients exist", async () => {
	const project = PROJECTS[0];
	const id = boundary(project);
	const remote = coordinator();
	adoptBoundary(project);
	recordProjectBoundaryMigration(db, {
		boundaryScopeId: id,
		sourceScopeId: SOURCE,
		state: "committed",
		generation: 1,
		now: NOW,
	});
	remote.memberships.set(id, new Set(TEAM_DEVICES));
	expect((await reconcile(project, remote.memberships).result).status).toBe("waiting");
	db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'person-b'").run();
	const pass = reconcile(project, remote.memberships);
	expect(await pass.result).toMatchObject({
		status: "waiting",
		safeErrorCode: "project_move_recipients_pending",
		grantedDeviceIds: [],
		revokedDeviceIds: [],
	});
	expect(pass.revoke).not.toHaveBeenCalled();
	expect(recipients()).toEqual([]);
});

it("lets ordinary reconciliation revoke a copied device missing from the earlier read", async () => {
	const project = PROJECTS[0];
	mapProject(project);
	const remote = coordinator();
	remote.move.mockResolvedValue({
		kind: "moved",
		createdAt: NOW,
		deviceIds: [...TEAM_DEVICES, "new-unlinked"],
		excludedDeviceIds: [],
	});
	remote.memberships.set(boundary(project), new Set([...TEAM_DEVICES, "new-unlinked"]));
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(listProjectMoveIssues(db)).toMatchObject([{ reason: "unlinked_devices" }]);
	expect(recipients()).toEqual(
		TEAM_DEVICES.map((id) => ({
			project,
			kind: "identity",
			recipient: `person-${id}`,
		})),
	);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
	adoptBoundary(project);
	const pass = reconcile(project, remote.memberships);
	expect((await pass.result).safeErrorCode).toBeNull();
	expect(pass.revoke).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ deviceId: "new-unlinked" }),
	);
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

it("finishes a logged move after losing the reply, even with no mapping or memory", async () => {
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
	db.exec("DELETE FROM project_scope_mappings");
	await runProjectMoves(db, config, ADMIN, effects);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
	adoptBoundary(project);
	const pass = reconcile(project, remote.memberships);
	expect((await pass.result).safeErrorCode).toBeNull();
	expect(remote.memberships.get(boundary(project))).toEqual(new Set(TEAM_DEVICES));
});

it.each(["moved", "refused"] as const)(
	"resumes an unsent request and clears its intent on %s",
	async (outcome) => {
		const [project] = PROJECTS;
		mapProject(project);
		const remote = coordinator();
		remote.move.mockRejectedValueOnce(new Error("stopped before sending"));
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(db.prepare("SELECT state FROM project_boundary_migrations").pluck().all()).toEqual([
			"requested",
		]);
		expect(recipients()).toEqual([]);
		if (outcome === "refused") remote.move.mockResolvedValueOnce({ kind: "refused" });
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(
			db.prepare("SELECT state, admin_intent_json FROM project_boundary_migrations").all(),
		).toEqual(outcome === "moved" ? [{ state: "committed", admin_intent_json: null }] : []);
	},
);

it("rolls back recipients and mapping if ending the skip fails", async () => {
	const [project] = PROJECTS;
	const remote = coordinator();
	mapProject(project);
	db.exec(`CREATE TRIGGER fail_clear_move BEFORE UPDATE OF hold_cleared_generation ON project_boundary_migrations
		BEGIN SELECT RAISE(ABORT, 'test cut power'); END`);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.memberships.get(boundary(project))).toEqual(new Set(TEAM_DEVICES));
	expect(recipients()).toEqual([]);
	expect(db.prepare("SELECT scope_id FROM project_scope_mappings").pluck().all()).toEqual([SOURCE]);
	expect(db.prepare("SELECT state FROM project_boundary_migrations").pluck().all()).toEqual([
		"committed",
	]);
	db.exec("DROP TRIGGER fail_clear_move; DELETE FROM project_scope_mappings");
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(db.prepare("SELECT scope_id FROM project_scope_mappings").pluck().all()).toEqual([
		boundary(project),
	]);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
});
