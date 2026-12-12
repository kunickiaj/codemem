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
import { type ProjectMoveAdminEffects, runProjectMoves } from "./project-move-admin.js";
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

/*
 * Devices no longer request Project moves. An admin device still finishes moves the coordinator
 * logged: one this device recorded as committed, or an intent an earlier release left behind.
 */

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

function enrollments() {
	const bindings = db
		.prepare("SELECT device_id AS deviceId, identity_id AS identityId FROM identity_devices")
		.all() as Array<{ deviceId: string; identityId: string }>;
	return new Map(
		bindings.map(({ deviceId, identityId }) => [deviceId, { enabled: true, identityId }]),
	);
}

/**
 * The coordinator's view: each scope's members and each logged move's source. A logged move's
 * granted devices are its boundary's members.
 */
function coordinator(authorized = TEAM_DEVICES) {
	const memberships = new Map<string, Set<string>>();
	const sources = new Map<string, string>();
	const members = (scopeId: string) =>
		scopeId === SOURCE ? authorized : [...(memberships.get(scopeId) ?? [])];
	const effects = {
		readMoveLog: vi.fn(async (_db: Database, groupId: string) => ({
			moves: [...sources].map(([id, source]) => ({
				version: 1,
				group_id: groupId,
				source_scope_id: source,
				boundary_scope_id: id,
				committed_by_device_id: ADMIN,
				created_at: NOW,
				granted_devices: members(id).map((device_id) => ({ device_id, role: "member" })),
				excluded_devices: [],
			})),
		})),
		readTeamRemovals: vi.fn<ProjectMoveAdminEffects["readTeamRemovals"]>(async () => []),
		readAccess: vi.fn<ProjectMoveAdminEffects["readAccess"]>(async (source) => ({
			authorized: members(source.scope_id),
			enrollments: new Map([
				...authorized.map((id) => [id, { enabled: true, identityId: null }] as const),
				...enrollments(),
			]),
		})),
	};
	return { effects, memberships, sources };
}

/** The coordinator logged `project`'s move with `deviceIds`, which the coordinator copied. */
function logMove(
	remote: ReturnType<typeof coordinator>,
	project: string,
	{ deviceIds = TEAM_DEVICES, source = SOURCE }: { deviceIds?: string[]; source?: string } = {},
) {
	remote.memberships.set(boundary(project), new Set(deviceIds));
	remote.sources.set(boundary(project), source);
}

/** This device adopted the logged move, as a refresh does, without its recipients yet. */
function recordCommitted(project: string, source = SOURCE) {
	recordProjectBoundaryMigration(db, {
		boundaryScopeId: boundary(project),
		sourceScopeId: source,
		state: "committed",
		generation: 1,
		now: NOW,
	});
}

/** A move request an earlier release recorded before sending it. */
function recordIntent(project: string, source = SOURCE) {
	db.prepare(`INSERT INTO project_boundary_migrations
		(boundary_scope_id,source_scope_id,state,generation,admin_intent_json,created_at,updated_at)
		VALUES (?,?,'requested',1,?,?,?)`).run(
		boundary(project),
		source,
		JSON.stringify(project),
		NOW,
		NOW,
	);
}

/** The coordinator logged the move and this device adopted it. */
function moved(
	remote: ReturnType<typeof coordinator>,
	project: string,
	options: { deviceIds?: string[]; source?: string } = {},
) {
	logMove(remote, project, options);
	recordCommitted(project, options.source);
}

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
	const remote = coordinator();
	moved(remote, project);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	const id = store.remember(session, "discovery", "New memory", "Written after the move.");
	expect(db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(id)).toBe(
		boundary(project),
	);
	expect(
		db.prepare("SELECT workspace_identity, scope_id FROM project_scope_mappings").all(),
	).toEqual([{ workspace_identity: project, scope_id: boundary(project) }]);
});

it("records recipients from the devices the coordinator copied", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	bind("formerly-copied");
	bind("newly-copied");
	const remote = coordinator([...TEAM_DEVICES, "formerly-copied"]);
	moved(remote, project, { deviceIds: [...TEAM_DEVICES, "newly-copied"] });
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual([
		{ project, kind: "identity", recipient: "person-newly-copied" },
		{ project, kind: "team", recipient: "team" },
	]);
});

it("starts no move for a mapped Project the coordinator never logged", async () => {
	mapProject(PROJECTS[0]);
	const remote = coordinator();
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.effects.readAccess).not.toHaveBeenCalled();
	expect(getProjectBoundaryMigrationHold(db, boundary(PROJECTS[0]))).toBeNull();
	expect(recipients()).toEqual([]);
});

it("finishes a logged move on an admin device that did not request it", async () => {
	const [project] = PROJECTS;
	const id = boundary(project);
	const remote = coordinator();
	mapProject(project);
	adoptBoundary(project);
	recordCommitted(project);
	remote.sources.set(id, SOURCE);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(getProjectBoundaryMigrationHold(db, id)?.held).toBe(true);
	expect(recipients()).toEqual([]);

	remote.memberships.set(id, new Set(TEAM_DEVICES));
	await runProjectMoves(db, config, ADMIN, remote.effects);

	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
	expect(getProjectBoundaryMigrationHold(db, id)?.held).toBe(false);
});

describe("a move request an earlier release recorded", () => {
	it("finishes when the log shows the move, even if the source plan now blocks", async () => {
		const [project] = PROJECTS;
		mapProject(project);
		bind("independent");
		const remote = coordinator([...TEAM_DEVICES, "independent", "now-unlinked"]);
		recordIntent(project);
		logMove(remote, project, { deviceIds: [...TEAM_DEVICES, "independent"] });
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(recipients()).toEqual([
			{ project, kind: "identity", recipient: "person-independent" },
			{ project, kind: "team", recipient: "team" },
		]);
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
		expect(
			db.prepare("SELECT state, admin_intent_json FROM project_boundary_migrations").all(),
		).toEqual([{ state: "committed", admin_intent_json: null }]);
	});

	it("finishes after the mappings are gone", async () => {
		const [project] = PROJECTS;
		mapProject(project);
		const remote = coordinator();
		recordIntent(project);
		logMove(remote, project);
		db.exec("DELETE FROM project_scope_mappings");
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
		expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
		adoptBoundary(project);
		const pass = reconcile(project, remote.memberships);
		expect((await pass.result).safeErrorCode).toBeNull();
		expect(remote.memberships.get(boundary(project))).toEqual(new Set(TEAM_DEVICES));
	});

	it.each(["on", "off", "report"])(
		"keeps an unlogged request while the log is unreadable, then drops it (%s)",
		async (mode) => {
			const [project] = PROJECTS;
			mapProject(project);
			const remote = coordinator();
			recordIntent(project);
			const settings = readCoordinatorSyncConfig({ ...RAW_CONFIG, sync_boundary_migration: mode });
			remote.effects.readMoveLog.mockRejectedValueOnce(new Error("move log unavailable"));

			await runProjectMoves(db, settings, ADMIN, remote.effects);
			expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);

			await runProjectMoves(db, settings, ADMIN, remote.effects);
			expect(getProjectBoundaryMigrationHold(db, boundary(project))).toBeNull();
			expect(recipients()).toEqual([]);
		},
	);

	it("finalizes a logged request and drops an unlogged one in the same pass", async () => {
		const [unlogged, logged] = PROJECTS;
		mapProject(unlogged);
		mapProject(logged);
		const remote = coordinator();
		recordIntent(unlogged);
		recordIntent(logged);
		logMove(remote, logged);
		const off = readCoordinatorSyncConfig({ ...RAW_CONFIG, sync_boundary_migration: "off" });

		await runProjectMoves(db, off, ADMIN, remote.effects);

		expect(recipients()).toEqual([{ project: logged, kind: "team", recipient: "team" }]);
		expect(
			db
				.prepare("SELECT scope_id FROM project_scope_mappings WHERE workspace_identity = ?")
				.pluck()
				.get(logged),
		).toBe(boundary(logged));
		expect(getProjectBoundaryMigrationHold(db, boundary(logged))?.held).toBe(false);
		expect(getProjectBoundaryMigrationHold(db, boundary(unlogged))).toBeNull();
	});

	it("retires a second admin's request when another older setup won the move", async () => {
		const [project] = PROJECTS;
		const winningDb = db;
		const other = connect(":memory:");
		const remote = coordinator();
		try {
			db = other;
			scope("other-source", "client");
			mapProject(project, "other-source");
			for (const device of TEAM_DEVICES) bind(device);
			recordIntent(project, "other-source");
			logMove(remote, project);
			await runProjectMoves(other, config, "b", remote.effects);
			expect(
				other.prepare("SELECT admin_intent_json FROM project_boundary_migrations").all(),
			).toEqual([]);
			expect(recipients()).toEqual([]);
		} finally {
			db = winningDb;
			other.close();
		}
	});
});

it("keeps the mapping and recipient skip safe when a conflict appears before recording recipients", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	const remote = coordinator();
	moved(remote, project);
	mapProject(project, "local-default");
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual([]);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual([]);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(true);
	db.exec("DELETE FROM project_scope_mappings WHERE scope_id = 'local-default'");
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
	expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
});

describe("finalization preserves Project access", () => {
	it("reactivates a selected Team recipient on the normal path", async () => {
		const [project] = PROJECTS;
		mapProject(project);
		shareTeam(project);
		db.prepare(
			"UPDATE project_recipients SET status = 'revoked' WHERE idempotency_key = 'share'",
		).run();
		const remote = coordinator();
		moved(remote, project);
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
			moved(remote, project);
			db.prepare(
				"UPDATE actors SET status = ?, merged_into_actor_id = ? WHERE actor_id = 'person-c'",
			).run(status, status === "merged" ? "person-b" : null);
			await runProjectMoves(db, config, ADMIN, remote.effects);
			expect(getProjectBoundaryMigrationHold(db, boundary(project))?.held).toBe(false);
			adoptBoundary(project);
			expect((await reconcile(project, remote.memberships).result).revokedDeviceIds).toEqual(["c"]);
		},
	);

	/** The coordinator copied only two of the Team's three devices. */
	function fallback(project: string) {
		mapProject(project);
		shareTeam(project);
		const remote = coordinator();
		moved(remote, project, { deviceIds: ["a", "b"] });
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
		moved(remote, project);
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
	moved(remote, project, { deviceIds: [...TEAM_DEVICES, "outside"] });
	const log = await remote.effects.readMoveLog(db, "test");
	remote.effects.readMoveLog.mockResolvedValueOnce(log);
	remote.memberships.get(boundary(project))?.delete("outside");
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
	await expectReconciled(project, remote, TEAM_DEVICES);
});

it("does not infer a Team when some active members do not receive the Project", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	const remote = coordinator(["a", "b"]);
	moved(remote, project, { deviceIds: ["a", "b"] });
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
		moved(remote, project, { deviceIds: ["a", "b"] });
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

it("refreshes removals before finalizing with direct shares when an assumed Team would block", async () => {
	const [project] = PROJECTS;
	mapProject(project);
	const remote = coordinator();
	moved(remote, project);
	remote.effects.readTeamRemovals.mockResolvedValueOnce([teamRemoval]);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(remote.effects.readTeamRemovals).toHaveBeenCalledOnce();
	expect(remote.effects.readTeamRemovals.mock.invocationCallOrder[0]).toBeLessThan(
		remote.effects.readAccess.mock.invocationCallOrder[0] ?? 0,
	);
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
	moved(remote, project, { deviceIds: [...TEAM_DEVICES, "outside"] });
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toContainEqual({ project, kind: "identity", recipient: "person-outside" });
	await expectReconciled(project, remote, [...TEAM_DEVICES, "outside"]);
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
		moved(remote, project, { deviceIds: direct ? authorized : TEAM_DEVICES });
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(recipients().filter((row) => (row as { kind: string }).kind === "identity")).toEqual(
			direct ? [{ project, kind: "identity", recipient: "person-a" }] : [],
		);
		await expectReconciled(project, remote, direct ? authorized : TEAM_DEVICES);
	},
);

it("finishes three logged moves without changing the Team's devices", async () => {
	const remote = coordinator();
	for (const project of PROJECTS) {
		mapProject(project);
		moved(remote, project);
	}
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual(
		PROJECTS.map((project) => ({ project, kind: "team", recipient: "team" })),
	);
	for (const project of PROJECTS) await expectReconciled(project, remote, TEAM_DEVICES);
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
		moved(remote, project, { source, deviceIds: authorized });
		await runProjectMoves(db, config, ADMIN, remote.effects);
		expect(recipients()).toEqual([
			...(!useTeam ? [{ project, kind: "identity", recipient: "person-a" }] : []),
			{ project, kind: "identity", recipient: "person-outside" },
			...(useTeam ? [{ project, kind: "team", recipient: "team" }] : []),
		]);
		await expectReconciled(project, remote, useTeam ? [...TEAM_DEVICES, "outside"] : authorized);
	},
);

it("counts received copies without a Project identity", () => {
	const [project] = PROJECTS;
	mapProject(project);
	mapProject("unmapped:stored");
	db.exec(`INSERT INTO sessions(id,started_at,project,tool_version) VALUES (1,'now','moves-two.git','sync_replication');
		INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,scope_id)
		VALUES (1,'note','one','body','now','now','${SOURCE}'),
		       (1,'note','two','body','now','now','${SOURCE}');`);
	expect(readLocalProjectMigrationReport(db, RAW_CONFIG)).toMatchObject({
		project_moves: [{ projectIdentity: project }],
		unmatched_received: [{ sourceScopeId: SOURCE, label: "Older sharing setup", memoryCount: 2 }],
	});
});

it("does not report a workspace ID that happens to look like a Git address", () => {
	const workspace = "https://git.example/org/workspace.git";
	db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,created_at,updated_at)
		VALUES (?,?,?,?,?)`).run(workspace, workspace, SOURCE, NOW, NOW);
	expect(mappedProjectInventory(db, GROUP)).toEqual([]);
});

it("reports a recorded remote that looks secret without showing its value", () => {
	const credential = "Q7zTy19xW4vKpR82nL6sBcE3";
	const project = `https://git.example/org/${credential}.git`;
	mapProject(project);
	db.prepare("INSERT INTO sessions(started_at,git_remote) VALUES (?,?)").run(NOW, project);
	const snapshot = readLocalProjectMigrationReport(db, RAW_CONFIG);
	expect(JSON.stringify(snapshot)).not.toContain(credential);
	expect(snapshot).toMatchObject({ project_moves: [{ issue: { reason: "remote_looks_secret" } }] });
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
	moved(remote, project, { deviceIds: original });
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
	moved(remote, project);
	db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'person-b'").run();
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(getProjectBoundaryMigrationHold(db, id)?.held).toBe(false);
	expect(remote.effects.readAccess.mock.calls.map(([source]) => source.scope_id)).toEqual([id]);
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
	moved(remote, project, { deviceIds: ["a", "b"] });
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
	await expectReconciled(project, remote, ["a", "b"]);
});

it.each([
	["keeps a direct share after a Team removal", "direct-share"],
	["revokes a copied membership after deactivation", "deactivated"],
] as const)("%s between the move and recording its recipients", async (_, change) => {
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
	moved(remote, project);
	if (change === "direct-share") removeTeamMember();
	if (change === "deactivated")
		db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'person-c'").run();
	await runProjectMoves(db, config, ADMIN, remote.effects);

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

it("reports Projects with migration off", () => {
	mapProject(PROJECTS[0]);
	const off = { ...RAW_CONFIG, sync_boundary_migration: "off" };
	expect(readLocalProjectMigrationReport(db, off)).toMatchObject({
		mode: "off",
		state: "local_report",
		project_moves: [{ projectIdentity: PROJECTS[0] }],
	});
});

it("names an unlinked device in the report", () => {
	for (const project of PROJECTS) mapProject(project);
	member("unlinked");
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id,name,created_at) VALUES ('unlinked','Office Mac',?)",
	).run(NOW);
	expect(report()?.[0]?.plan?.unlinkedDevices).toEqual([
		{ deviceId: "unlinked", name: "Office Mac" },
	]);
});

it("lists a Project in two older sharing setups", () => {
	scope("other", "client");
	mapProject(PROJECTS[0]);
	mapProject(PROJECTS[0], "other");
	expect(report()).toEqual([
		expect.objectContaining({ projectIdentity: PROJECTS[0], multipleSources: true, plan: null }),
	]);
});

it("reports a Project whose Team is linked to a different coordinator group", () => {
	const [project] = PROJECTS;
	mapProject(project);
	shareTeam(project);
	db.prepare(
		"UPDATE policy_team_coordinator_links SET group_id = 'other' WHERE team_id = 'team'",
	).run();
	expect(report()?.[0]?.plan).toMatchObject({ teamInAnotherGroup: true });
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
	moved(remote, project);
	await runProjectMoves(db, config, ADMIN, remote.effects);
	expect(recipients()).toEqual([{ project, kind: "team", recipient: "team" }]);
});

it("skips ordinary reconciliation on a committed boundary until recipients exist", async () => {
	const project = PROJECTS[0];
	const id = boundary(project);
	const remote = coordinator();
	adoptBoundary(project);
	recordCommitted(project);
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
	moved(remote, project, { deviceIds: [...TEAM_DEVICES, "new-unlinked"] });
	await runProjectMoves(db, config, ADMIN, remote.effects);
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

it("rolls back recipients and mapping if ending the skip fails", async () => {
	const [project] = PROJECTS;
	const remote = coordinator();
	mapProject(project);
	moved(remote, project);
	db.exec(`CREATE TRIGGER fail_clear_move BEFORE UPDATE OF hold_cleared_generation ON project_boundary_migrations
		BEGIN SELECT RAISE(ABORT, 'test cut power'); END`);
	await runProjectMoves(db, config, ADMIN, remote.effects);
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
