import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wakeRecipientPoliciesForProjectIdentities } from "./device-identity-binding.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import {
	provisionRecipientPolicyBoundary,
	type RecipientPolicyBoundaryDependencies,
	recipientPolicyBoundaryRefusal,
} from "./recipient-policy-boundary-provisioning.js";
import {
	commitRecipientPolicyEdges,
	previewRecipientPolicyEdges,
	RecipientPolicyEdgeRequestError,
} from "./recipient-policy-edges.js";
import {
	type RecipientPolicyReconcilerEffects,
	reconcileRecipientPolicyProject,
} from "./recipient-policy-reconciler.js";
import { runScopeBackfillPass } from "./scope-backfill.js";
import {
	countShareableProjectMemories,
	planRecipientPolicyBoundary,
} from "./share-provisioning.js";
import { initTestSchema } from "./test-utils.js";

const PROJECT = "https://git.example.invalid/acme/api.git";
const GROUP = "group";
const BOUNDARY = managedProjectScopeId(GROUP, PROJECT);
const OWNER_DEVICE = "owner-device";
const MATE_DEVICE = "mate-device";
const BASE_TIME = Date.parse("2026-11-20T10:00:00.000Z");
const at = (offset = 0) => new Date(BASE_TIME + offset).toISOString();

type Db = InstanceType<typeof Database>;

function insertIdentity(db: Db, identityId: string, deviceId: string, isLocal: number): void {
	db.prepare(
		`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		 VALUES (?, ?, ?, 'active', ?, ?)`,
	).run(identityId, identityId, isLocal, at(), at());
	db.prepare(
		`INSERT INTO identity_devices(
		 device_id, identity_id, display_name, status, provenance, revision, migration_state,
		 idempotency_key, created_at, updated_at
		 ) VALUES (?, ?, ?, 'active', 'test', '1', 'native', ?, ?, ?)`,
	).run(deviceId, identityId, deviceId, `device:${deviceId}`, at(), at());
}

/**
 * The owner wrote one memory in a Project that was never shared, with a Git remote. Nothing has
 * bound this device to the owner's local Identity yet, as on a device that never shared.
 */
function insertNeverSharedProject(db: Db, gitRemote = PROJECT): number {
	db.prepare(
		`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		 VALUES ('identity-owner', 'Owner', 1, 'active', ?, ?)`,
	).run(at(), at());
	const sessionId = Number(
		db
			.prepare(
				"INSERT INTO sessions(started_at, cwd, project, git_remote, metadata_json) VALUES (?, '/work/api', 'api', ?, ?)",
			)
			// Capture records the repository on the session, which files these older memories.
			.run(at(), gitRemote, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: gitRemote }))
			.lastInsertRowid,
	);
	return Number(
		db
			.prepare(`INSERT INTO memory_items(
				session_id, kind, title, body_text, active, created_at, updated_at, metadata_json,
				rev, visibility, scope_id, origin_device_id
			 ) VALUES (?, 'decision', 'never shared', 'body', 1, ?, ?, '{}', 1, 'shared',
				'local-default', ?)`)
			.run(sessionId, at(), at(), OWNER_DEVICE).lastInsertRowid,
	);
}

/** Another memory in the same Project, as the owner's agent writes it later. */
function insertLaterMemory(db: Db, title: string): number {
	const sessionId = db.prepare("SELECT id FROM sessions WHERE cwd = '/work/api'").pluck().get();
	return Number(
		db
			.prepare(`INSERT INTO memory_items(
				session_id, kind, title, body_text, active, created_at, updated_at, metadata_json,
				rev, visibility, scope_id, origin_device_id
			 ) VALUES (?, 'decision', ?, 'body', 1, ?, ?, '{}', 1, 'shared', 'local-default', ?)`)
			.run(sessionId, title, at(), at(), OWNER_DEVICE).lastInsertRowid,
	);
}

/** A copy of a peer's memory that sync stored here with a blank origin, in this Project. */
function insertReceivedCopy(db: Db): number {
	const sessionId = Number(
		db
			.prepare(
				`INSERT INTO sessions(started_at, project, user, tool_version, metadata_json)
				 VALUES (?, 'api', 'sync', 'sync_replication', '{"source":"sync"}')`,
			)
			.run(at()).lastInsertRowid,
	);
	return Number(
		db
			.prepare(`INSERT INTO memory_items(
				session_id, kind, title, body_text, active, created_at, updated_at, metadata_json,
				rev, visibility, scope_id, origin_device_id, workspace_id, import_key
			 ) VALUES (?, 'decision', 'received from a peer', 'body', 1, ?, ?, '{}', 1, 'shared',
				'local-default', '', ?, 'peer:received')`)
			.run(sessionId, at(), at(), PROJECT).lastInsertRowid,
	);
}

/** Another Project's mapping to the scope this Project's boundary would use. */
function insertForeignMapping(db: Db): void {
	const other = "https://git.example.invalid/acme/other.git";
	db.prepare(
		`INSERT INTO project_scope_mappings(
		 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
		 ) VALUES (?, ?, ?, 1000, 'share_operation', ?, ?)`,
	).run(other, other, BOUNDARY, at(), at());
}

function scopeOf(db: Db, memoryId: number): unknown {
	return db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(memoryId);
}

function insertUserRecipient(db: Db, kind: "team" | "identity", recipientId: string): void {
	db.prepare(
		`INSERT INTO project_recipients(
		 canonical_project_identity, recipient_kind, recipient_id, status, provenance,
		 policy_revision, migration_state, idempotency_key, created_at, updated_at
		 ) VALUES (?, ?, ?, 'active', 'user', '1', 'user_managed', ?, ?, ?)`,
	).run(PROJECT, kind, recipientId, `recipient:${kind}:${recipientId}`, at(), at());
}

function insertTeam(db: Db, teamId: string): void {
	db.prepare(
		`INSERT INTO policy_teams(
		 team_id, display_name, status, provenance, revision, migration_state,
		 idempotency_key, created_at, updated_at
		 ) VALUES (?, ?, 'active', 'test', '1', 'native', ?, ?, ?)`,
	).run(teamId, teamId, `team:${teamId}`, at(), at());
}

function joinTeam(db: Db, teamId: string, identityId: string): void {
	db.prepare(
		`INSERT INTO policy_team_memberships(
		 team_id, identity_id, role, status, provenance, revision, migration_state,
		 idempotency_key, created_at, updated_at
		 ) VALUES (?, ?, 'member', 'active', 'test', '1', 'native', ?, ?, ?)`,
	).run(teamId, identityId, `membership:${teamId}:${identityId}`, at(), at());
}

/** A coordinator in memory, and this admin device's effects against it. */
function coordinator(db: Db) {
	let tick = 0;
	const members = new Set<string>();
	const now = () => at(++tick * 1_000);
	const scope = {
		scope_id: BOUNDARY,
		label: "api",
		kind: "managed_project",
		authority_type: "coordinator",
		coordinator_id: "coord",
		group_id: GROUP,
		manifest_issuer_device_id: null,
		membership_epoch: 1,
		manifest_hash: null,
		status: "active",
		created_at: at(),
		updated_at: at(),
	};
	const boundary: RecipientPolicyBoundaryDependencies = {
		groupId: GROUP,
		initiatingDeviceId: OWNER_DEVICE,
		ownerIdentityId: "identity-owner",
		createOrGetBoundary: vi.fn(async () => scope),
		grantMembership: vi.fn(async ({ scopeId, deviceId, role }) => {
			members.add(deviceId);
			return {
				scope_id: scopeId,
				device_id: deviceId,
				role,
				status: "active",
				membership_epoch: 1,
				coordinator_id: "coord",
				group_id: GROUP,
				manifest_issuer_device_id: null,
				manifest_hash: null,
				signed_manifest_json: null,
				updated_at: at(),
			};
		}),
		supportsReassignScope: vi.fn(async () => "supported" as const),
		recordProjectSpaces: vi.fn(async () => undefined),
		// The coordinator lists the new scope to its admin member, which caches it.
		refreshAuthorization: vi.fn(async () => {
			db.prepare(
				`INSERT OR IGNORE INTO replication_scopes(
				 scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
				 status, created_at, updated_at
				 ) VALUES (?, 'api', 'managed_project', 'coordinator', 'coord', ?, 1, 'active', ?, ?)`,
			).run(BOUNDARY, GROUP, at(), at());
		}),
	};
	const enrollment = (deviceId: string, identityId: string) => ({
		deviceId,
		identityId,
		publicKey: `pk-${deviceId}`,
		fingerprint: `fp-${deviceId}`,
		enabled: true,
	});
	const effects: RecipientPolicyReconcilerEffects = {
		now,
		snapshot: vi.fn(async ({ scopeId }) => {
			const deviceIds = [...members].toSorted();
			return {
				authoritative: true,
				scopeId,
				fingerprint: `snapshot:${deviceIds.join(",")}`,
				observedAt: now(),
				memberships: deviceIds.map((deviceId) => ({ deviceId, status: "active" as const })),
			};
		}),
		listBoundaryEnrollments: vi.fn(async () => [
			enrollment(OWNER_DEVICE, "identity-owner"),
			enrollment(MATE_DEVICE, "identity-mate"),
		]),
		probeCapability: vi.fn(async () => "supported" as const),
		revoke: vi.fn(async (input) => {
			members.delete(input.deviceId);
			return { ...input, status: "revoked" as const };
		}),
		grant: vi.fn(async (input) => {
			members.add(input.deviceId);
			return { ...input, status: "active" as const };
		}),
		refresh: vi.fn(async () => undefined),
		provisionBoundary: (input) => provisionRecipientPolicyBoundary(db, input, boundary),
	};
	return { boundary, effects, members };
}

function reconcile(db: Db, effects: RecipientPolicyReconcilerEffects, leaseOwner: string) {
	return reconcileRecipientPolicyProject(
		db,
		{ canonicalProjectIdentity: PROJECT, leaseOwner },
		effects,
	);
}

function mappings(db: Db) {
	return db.prepare("SELECT workspace_identity, scope_id FROM project_scope_mappings").all();
}

let db: Db;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => db.close());

describe("migration hold before recipient-policy boundary provisioning", () => {
	it("cannot provision a boundary after the coordinator copied members but its reply was lost", async () => {
		insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { boundary, effects, members } = coordinator(db);
		members.add(OWNER_DEVICE);
		db.prepare(`INSERT INTO project_boundary_migrations
			(boundary_scope_id,source_scope_id,state,generation,admin_intent_json,created_at,updated_at)
			VALUES (?, 'older', 'requested', 1, ?, ?, ?)`).run(
			BOUNDARY,
			JSON.stringify(PROJECT),
			at(),
			at(),
		);

		expect(await reconcile(db, effects, "worker-after-lost-reply")).toMatchObject({
			status: "waiting",
			safeErrorCode: "project_move_recipients_pending",
		});
		expect(boundary.createOrGetBoundary).not.toHaveBeenCalled();
		expect(boundary.grantMembership).not.toHaveBeenCalled();
		expect(effects.grant).not.toHaveBeenCalled();
		expect(effects.revoke).not.toHaveBeenCalled();
		expect(mappings(db)).toEqual([]);
	});

	it("waits for a migration hold before provisioning an unmapped Project", async () => {
		const memoryId = insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { boundary, effects, members } = coordinator(db);
		recordProjectBoundaryMigration(db, {
			boundaryScopeId: BOUNDARY,
			sourceScopeId: "older",
			state: "committed",
			generation: 1,
			now: at(),
		});

		const held = await reconcile(db, effects, "worker-held");
		expect(held).toMatchObject({
			status: "waiting",
			safeErrorCode: "project_move_recipients_pending",
		});
		expect(boundary.createOrGetBoundary).not.toHaveBeenCalled();
		expect(boundary.grantMembership).not.toHaveBeenCalled();
		expect(boundary.refreshAuthorization).not.toHaveBeenCalled();
		expect(effects.grant).not.toHaveBeenCalled();
		expect(effects.revoke).not.toHaveBeenCalled();
		expect(members.size).toBe(0);
		expect(mappings(db)).toEqual([]);
		expect(scopeOf(db, memoryId)).toBe("local-default");

		// What an earlier release's admin device stored when it recorded the recipients.
		db.prepare(`UPDATE project_boundary_migrations SET hold_cleared_generation = 1,
			hold_cleared_reason = 'recipients_changed', hold_cleared_at = ? WHERE boundary_scope_id = ?`).run(
			at(),
			BOUNDARY,
		);
		const released = await reconcile(db, effects, "worker-released");
		expect(released.safeErrorCode).toBeNull();
		expect(boundary.createOrGetBoundary).toHaveBeenCalledOnce();
		expect(boundary.grantMembership).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ scopeId: BOUNDARY, deviceId: OWNER_DEVICE, role: "admin" }),
		);
		expect(mappings(db)).toEqual([{ workspace_identity: PROJECT, scope_id: BOUNDARY }]);
		expect(scopeOf(db, memoryId)).toBe(BOUNDARY);
	});
});

describe("recipient-policy boundary provisioning", () => {
	it("gives a never-shared Project a boundary for a Team, and a member who joins later receives it", async () => {
		const memoryId = insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { boundary, effects, members } = coordinator(db);

		const first = await reconcile(db, effects, "worker-team");

		expect(first.safeErrorCode).toBeNull();
		expect(boundary.createOrGetBoundary).toHaveBeenCalledTimes(1);
		expect(boundary.grantMembership).toHaveBeenCalledWith(
			expect.objectContaining({ scopeId: BOUNDARY, deviceId: OWNER_DEVICE, role: "admin" }),
		);
		expect(mappings(db)).toEqual([{ workspace_identity: PROJECT, scope_id: BOUNDARY }]);
		expect(db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(memoryId)).toBe(
			BOUNDARY,
		);
		expect(
			db
				.prepare(
					"SELECT recipient_id FROM project_recipients WHERE recipient_kind = 'identity' AND status = 'active'",
				)
				.pluck()
				.all(),
		).toEqual(["identity-owner"]);
		expect([...members]).toEqual([OWNER_DEVICE]);

		insertIdentity(db, "identity-mate", MATE_DEVICE, 0);
		joinTeam(db, "team-research", "identity-mate");
		wakeRecipientPoliciesForProjectIdentities(db, [PROJECT], at(600_000));
		const joined = await reconcile(db, effects, "worker-joined");

		expect(joined.grantedDeviceIds).toEqual([MATE_DEVICE]);
		expect([...members].toSorted()).toEqual([MATE_DEVICE, OWNER_DEVICE]);
		expect(boundary.createOrGetBoundary).toHaveBeenCalledTimes(1);
	});

	it("gives a never-shared Project a boundary for one person and keeps the owner's device", async () => {
		insertNeverSharedProject(db);
		insertIdentity(db, "identity-mate", MATE_DEVICE, 0);
		insertUserRecipient(db, "identity", "identity-mate");
		const { effects, members } = coordinator(db);

		const outcome = await reconcile(db, effects, "worker-person");

		expect(outcome).toMatchObject({ grantedDeviceIds: [MATE_DEVICE], revokedDeviceIds: [] });
		expect([...members].toSorted()).toEqual([MATE_DEVICE, OWNER_DEVICE]);
	});

	it("repeats no completed step when it retries after a crash before the mapping", async () => {
		const memoryId = insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { boundary, effects } = coordinator(db);
		db.exec(`CREATE TRIGGER crash_before_mapping BEFORE INSERT ON project_scope_mappings
			BEGIN SELECT RAISE(ABORT, 'crash'); END`);
		const opsFor = () =>
			db
				.prepare("SELECT COUNT(*) FROM replication_ops WHERE entity_id = ?")
				.pluck()
				.get(String(memoryId));

		const crashed = await reconcile(db, effects, "worker-crash");
		const opsAfterMove = opsFor();
		db.exec("DROP TRIGGER crash_before_mapping");
		// The owner's agent writes to the Project before the retry.
		const captured = insertLaterMemory(db, "captured before the retry");
		wakeRecipientPoliciesForProjectIdentities(db, [PROJECT], at(600_000));
		const retried = await reconcile(db, effects, "worker-retry");

		expect(crashed.status).toBe("needs_attention");
		expect(opsAfterMove).toBe(1);
		expect(retried.safeErrorCode).toBeNull();
		expect(mappings(db)).toEqual([{ workspace_identity: PROJECT, scope_id: BOUNDARY }]);
		expect(opsFor()).toBe(1);
		expect(scopeOf(db, captured)).toBe(BOUNDARY);
		expect(boundary.createOrGetBoundary).toHaveBeenCalledTimes(1);
		expect(boundary.grantMembership).toHaveBeenCalledTimes(1);
		expect(boundary.refreshAuthorization).toHaveBeenCalledTimes(1);
	});
});

describe("recipient-policy boundary refusals", () => {
	it("refuses a Project whose existing mapping sends it elsewhere and overwrites nothing", async () => {
		insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (NULL, 'https://git.example.invalid/acme/*', 'local-default', 300, 'user', ?, ?)`,
		).run(at(), at());
		const { boundary, effects } = coordinator(db);

		const outcome = await reconcile(db, effects, "worker-conflict");

		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_project_mapping_conflict",
		});
		expect(boundary.createOrGetBoundary).not.toHaveBeenCalled();
		expect(mappings(db)).toEqual([{ workspace_identity: null, scope_id: "local-default" }]);
	});

	it("refuses to save a recipient for a Project mapped elsewhere or known only by its folder", () => {
		insertNeverSharedProject(db);
		insertIdentity(db, "identity-mate", MATE_DEVICE, 0);
		const refuseAddition = (canonicalProjectIdentity: string) =>
			recipientPolicyBoundaryRefusal(db, { canonicalProjectIdentity, groupIds: [GROUP] });
		const request = (canonicalProjectIdentity: string) => ({
			version: 1,
			changes: [
				{
					canonicalProjectIdentity,
					recipient: { recipientKind: "identity", identityId: "identity-mate" },
					action: "add",
				},
			],
		});
		const expectRefused = (canonicalProjectIdentity: string, errorCode: string) => {
			const preview = previewRecipientPolicyEdges(db, request(canonicalProjectIdentity));
			expect(() =>
				previewRecipientPolicyEdges(db, request(canonicalProjectIdentity), { refuseAddition }),
			).toThrow(new RecipientPolicyEdgeRequestError("invalid", errorCode));
			const committed = commitRecipientPolicyEdges(
				db,
				{
					...request(canonicalProjectIdentity),
					reviewedPolicyDigest: preview.reviewedPolicyDigest,
				},
				{ refuseAddition },
			);
			expect(committed).toMatchObject({ status: "conflict", errorCode, writeCount: 0 });
		};
		db.prepare(
			"INSERT INTO sessions(started_at, cwd, project, metadata_json) VALUES (?, '/work/notes', 'notes', '{}')",
		).run(at());

		expectRefused("/work/notes", "recipient_policy_project_identity_local");
		db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, 'local-default', 700, 'user', ?, ?)`,
		).run(PROJECT, PROJECT, at(), at());
		expectRefused(PROJECT, "recipient_policy_project_mapping_conflict");

		expect(db.prepare("SELECT COUNT(*) FROM project_recipients").pluck().get()).toBe(0);
	});

	it("provisions nothing for a recipient that no user added", async () => {
		insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		db.prepare("UPDATE project_recipients SET provenance = 'migration'").run();
		const { boundary, effects } = coordinator(db);

		const outcome = await reconcile(db, effects, "worker-migrated");

		expect(outcome.safeErrorCode).toBe("recipient_policy_exact_mapping_required");
		expect(boundary.createOrGetBoundary).not.toHaveBeenCalled();
	});

	it("leaves a Project unprovisioned on a device without the admin secret", async () => {
		insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { boundary, effects } = coordinator(db);
		// Only the admin device's effects can provision a boundary.
		effects.provisionBoundary = undefined;

		const outcome = await reconcile(db, effects, "worker-no-secret");

		expect(outcome.safeErrorCode).toBe("recipient_policy_exact_mapping_required");
		expect(boundary.createOrGetBoundary).not.toHaveBeenCalled();
		expect(mappings(db)).toEqual([]);
		expect(db.prepare("SELECT COUNT(*) FROM project_recipients").pluck().get()).toBe(1);
	});
});

describe("recipient-policy boundary safety", () => {
	it("revokes a grant an interrupted share left behind before any memory moves", async () => {
		// Arrange: an interrupted exact share created the boundary and granted a device, then
		// its recipient was removed. The owner now gives the Project to someone else.
		const memoryId = insertNeverSharedProject(db);
		insertIdentity(db, "identity-mate", MATE_DEVICE, 0);
		insertUserRecipient(db, "identity", "identity-mate");
		const { effects, members } = coordinator(db);
		members.add("removed-device");
		const scopeAtRevoke: unknown[] = [];
		const revoke = effects.revoke;
		effects.revoke = vi.fn(async (input) => {
			scopeAtRevoke.push(scopeOf(db, memoryId));
			return revoke(input);
		});

		const outcome = await reconcile(db, effects, "worker-stale-grant");

		expect(outcome.revokedDeviceIds).toEqual(["removed-device"]);
		expect(scopeAtRevoke).toEqual(["local-default"]);
		expect([...members].toSorted()).toEqual([MATE_DEVICE, OWNER_DEVICE]);
		expect(scopeOf(db, memoryId)).toBe(BOUNDARY);
	});

	it("moves nothing while the boundary's members are not yet right", async () => {
		const memoryId = insertNeverSharedProject(db);
		insertIdentity(db, "identity-mate", MATE_DEVICE, 0);
		insertUserRecipient(db, "identity", "identity-mate");
		const { effects } = coordinator(db);
		vi.mocked(effects.probeCapability).mockResolvedValue("undetermined");

		const outcome = await reconcile(db, effects, "worker-undetermined");

		expect(outcome.status).not.toBe("active");
		expect(scopeOf(db, memoryId)).toBe("local-default");
		expect(mappings(db)).toEqual([]);
	});

	it("never moves a copy received from a peer, even with a blank origin", async () => {
		const ownId = insertNeverSharedProject(db);
		const receivedId = insertReceivedCopy(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { effects } = coordinator(db);
		const shareable = countShareableProjectMemories(db, {
			canonicalIdentity: PROJECT,
			initiatingDeviceId: OWNER_DEVICE,
		});

		await reconcile(db, effects, "worker-received");

		expect(shareable).toBe(1);
		expect(scopeOf(db, ownId)).toBe(BOUNDARY);
		expect(scopeOf(db, receivedId)).toBe("local-default");
	});

	it("keeps memories shared before Spaces in their review through setup, a crash and its retry", async () => {
		// Arrange: one is in the review, and the upgrade files another there only while setup waits on
		// the coordinator. Setup leaves both out from the start.
		const ownId = insertNeverSharedProject(db);
		const reviewId = insertLaterMemory(db, "in the review");
		const lateId = insertLaterMemory(db, "filed into the review during setup");
		const setScope = db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?");
		setScope.run("legacy-shared-review", reviewId);
		setScope.run(null, lateId);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { boundary, effects } = coordinator(db);
		const refresh = boundary.refreshAuthorization;
		boundary.refreshAuthorization = async (groupId) => {
			await refresh(groupId);
			await runScopeBackfillPass(db);
		};
		const review = () => ({
			memories: db.prepare("SELECT * FROM memory_items WHERE id IN (?, ?)").all(reviewId, lateId),
			ops: db
				.prepare("SELECT * FROM replication_ops WHERE entity_id IN (?, ?)")
				.all(String(reviewId), String(lateId)),
		});
		const before = review();
		const { project } = planRecipientPolicyBoundary(db, {
			canonicalIdentity: PROJECT,
			groupId: GROUP,
			initiatingDeviceId: OWNER_DEVICE,
		});
		db.exec(`CREATE TRIGGER crash_before_mapping BEFORE INSERT ON project_scope_mappings
			BEGIN SELECT RAISE(ABORT, 'crash'); END`);

		// Act
		const crashed = await reconcile(db, effects, "worker-crash");
		const afterCrash = review();
		db.exec("DROP TRIGGER crash_before_mapping");
		const capturedId = insertLaterMemory(db, "captured before the retry");
		wakeRecipientPoliciesForProjectIdentities(db, [PROJECT], at(600_000));
		const retried = await reconcile(db, effects, "worker-retry");

		// Assert: the backfill's own stamp is the only change to either.
		expect([crashed.status, retried.safeErrorCode]).toEqual(["needs_attention", null]);
		const filed = before.memories.map((row) => ({
			...(row as Record<string, unknown>),
			scope_id: "legacy-shared-review",
		}));
		expect(afterCrash).toEqual({ memories: filed, ops: [] });
		expect(review()).toEqual(afterCrash);
		expect([scopeOf(db, ownId), scopeOf(db, capturedId)]).toEqual([BOUNDARY, BOUNDARY]);
		expect(project.memoryIds).toEqual([ownId]);
		expect(mappings(db)).toEqual([{ workspace_identity: PROJECT, scope_id: BOUNDARY }]);
	});

	it("refuses a reused boundary that a mapping assigns to another Project", async () => {
		const memoryId = insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		insertForeignMapping(db);
		const { boundary, effects } = coordinator(db);

		const outcome = await reconcile(db, effects, "worker-foreign-scope");

		expect(outcome.safeErrorCode).toBe("recipient_policy_boundary_assigned_elsewhere");
		expect(boundary.createOrGetBoundary).not.toHaveBeenCalled();
		expect(boundary.grantMembership).not.toHaveBeenCalled();
		expect(effects.grant).not.toHaveBeenCalled();
		expect(scopeOf(db, memoryId)).toBe("local-default");
	});
});

describe("recipient-policy boundary safety under change", () => {
	it("moves nothing when a recipient is removed while the final listing is read", async () => {
		const memoryId = insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		insertIdentity(db, "identity-mate", MATE_DEVICE, 0);
		insertUserRecipient(db, "identity", "identity-mate");
		const { effects, members } = coordinator(db);
		const snapshot = effects.snapshot;
		let granted = false;
		const grant = effects.grant;
		effects.grant = vi.fn(async (input) => {
			granted = true;
			return grant(input);
		});
		effects.snapshot = vi.fn(async (input) => {
			// The Viewer saves the removal while reconciliation reads the final listing.
			if (granted) {
				granted = false;
				db.prepare(
					"UPDATE project_recipients SET status = 'revoked' WHERE recipient_id = 'identity-mate'",
				).run();
			}
			return snapshot(input);
		});
		const scopeAtRevoke: unknown[] = [];
		const revoke = effects.revoke;
		effects.revoke = vi.fn(async (input) => {
			scopeAtRevoke.push(scopeOf(db, memoryId));
			return revoke(input);
		});

		const raced = await reconcile(db, effects, "worker-raced");
		const movedAfterRace = scopeOf(db, memoryId);
		const mappedAfterRace = mappings(db);
		wakeRecipientPoliciesForProjectIdentities(db, [PROJECT], at(600_000));
		const retried = await reconcile(db, effects, "worker-after-removal");

		expect(raced.status).toBe("stale");
		expect(movedAfterRace).toBe("local-default");
		expect(mappedAfterRace).toEqual([]);
		expect(retried.revokedDeviceIds).toEqual([MATE_DEVICE]);
		expect(scopeAtRevoke).toEqual(["local-default"]);
		expect([...members]).toEqual([OWNER_DEVICE]);
		expect(scopeOf(db, memoryId)).toBe(BOUNDARY);
	});

	it("writes no mapping when a recipient is removed during a retry's final listing", async () => {
		// Arrange: the first pass moved the memories and crashed before the mapping. The retry's
		// pass re-checks the members, and the Viewer saves a removal while it reads the listing.
		insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		insertIdentity(db, "identity-mate", MATE_DEVICE, 0);
		insertUserRecipient(db, "identity", "identity-mate");
		const { effects } = coordinator(db);
		db.exec(`CREATE TRIGGER crash_before_mapping BEFORE INSERT ON project_scope_mappings
			BEGIN SELECT RAISE(ABORT, 'crash'); END`);
		await reconcile(db, effects, "worker-crash");
		db.exec("DROP TRIGGER crash_before_mapping");
		let snapshots = 0;
		const snapshot = effects.snapshot;
		effects.snapshot = vi.fn(async (input) => {
			snapshots += 1;
			// The retry's pass lists the boundary first to plan and last to verify.
			if (snapshots === 2) {
				db.prepare(
					"UPDATE project_recipients SET status = 'revoked' WHERE recipient_id = 'identity-mate'",
				).run();
			}
			return snapshot(input);
		});
		wakeRecipientPoliciesForProjectIdentities(db, [PROJECT], at(600_000));

		const retried = await reconcile(db, effects, "worker-retry-raced");

		expect(retried.status).toBe("stale");
		expect(mappings(db)).toEqual([]);
	});

	it("checks a device that a memory captured during provisioning brings before moving it", async () => {
		// Arrange: while provisioning waits on the coordinator, the owner's agent writes a
		// memory that a legacy paired device also receives, and that device can't take a move.
		insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { boundary, effects } = coordinator(db);
		const refresh = boundary.refreshAuthorization;
		let capturedId = 0;
		boundary.refreshAuthorization = vi.fn(async (groupId) => {
			await refresh(groupId);
			capturedId = insertLaterMemory(db, "captured during provisioning");
			db.prepare("UPDATE memory_items SET import_key = 'captured:during' WHERE id = ?").run(
				capturedId,
			);
			db.prepare(
				`INSERT INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, created_at)
				 VALUES ('legacy-peer', '["api"]', '[]', ?)`,
			).run(at());
		});
		vi.mocked(boundary.supportsReassignScope).mockImplementation(async (deviceId) =>
			deviceId === "legacy-peer" ? "unsupported" : "supported",
		);

		const outcome = await reconcile(db, effects, "worker-captured");

		expect(outcome.safeErrorCode).toBe("recipient_policy_capability_unsupported");
		expect(boundary.supportsReassignScope).toHaveBeenCalledWith("legacy-peer");
		expect(scopeOf(db, capturedId)).toBe("local-default");
		expect(mappings(db)).toEqual([]);
	});

	it("refuses before any coordinator write when this device's owner binding ended", async () => {
		insertNeverSharedProject(db);
		db.prepare(
			`INSERT INTO identity_devices(
			 device_id, identity_id, display_name, status, provenance, revision, migration_state,
			 idempotency_key, created_at, updated_at
			 ) VALUES (?, 'identity-owner', 'Owner Mac', 'removed', 'test', '1', 'native',
			 'device:ended', ?, ?)`,
		).run(OWNER_DEVICE, at(), at());
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { boundary, effects } = coordinator(db);

		const outcome = await reconcile(db, effects, "worker-ended-binding");

		expect(outcome.safeErrorCode).toBe("recipient_policy_owner_identity_required");
		expect(boundary.createOrGetBoundary).not.toHaveBeenCalled();
		expect(boundary.grantMembership).not.toHaveBeenCalled();
	});
});

describe("recipient-policy refusals the review and the save share", () => {
	const refuseAddition = (canonicalProjectIdentity: string) =>
		recipientPolicyBoundaryRefusal(db, { canonicalProjectIdentity, groupIds: [GROUP] });
	const request = (canonicalProjectIdentity: string) => ({
		version: 1,
		changes: [
			{
				canonicalProjectIdentity,
				recipient: { recipientKind: "identity", identityId: "identity-mate" },
				action: "add",
			},
		],
	});
	function expectRefused(canonicalProjectIdentity: string, errorCode: string): void {
		const preview = previewRecipientPolicyEdges(db, request(canonicalProjectIdentity));
		expect(() =>
			previewRecipientPolicyEdges(db, request(canonicalProjectIdentity), { refuseAddition }),
		).toThrow(new RecipientPolicyEdgeRequestError("invalid", errorCode));
		const committed = commitRecipientPolicyEdges(
			db,
			{ ...request(canonicalProjectIdentity), reviewedPolicyDigest: preview.reviewedPolicyDigest },
			{ refuseAddition },
		);
		expect(committed).toMatchObject({ status: "conflict", errorCode, writeCount: 0 });
	}

	beforeEach(() => insertIdentity(db, "identity-mate", MATE_DEVICE, 0));

	it("refuses a Project known only by a workspace name", () => {
		db.prepare(
			"INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, 'notes', '{}')",
		).run(at());
		db.prepare(`INSERT INTO memory_items(
			session_id, kind, title, body_text, active, created_at, updated_at, metadata_json, rev,
			visibility, scope_id, origin_device_id, workspace_id
		 ) VALUES (last_insert_rowid(), 'decision', 'notes', 'body', 1, ?, ?, '{}', 1, 'shared',
			'local-default', ?, 'shared:default')`).run(at(), at(), OWNER_DEVICE);

		expectRefused("shared:default", "recipient_policy_project_identity_local");
	});

	it("refuses a Project whose boundary a mapping assigns to another Project", () => {
		insertNeverSharedProject(db);
		insertForeignMapping(db);

		expectRefused(PROJECT, "recipient_policy_boundary_assigned_elsewhere");
	});

	it("refuses a Project with two exact mapping rows for one boundary", () => {
		insertNeverSharedProject(db);
		db.prepare(
			`INSERT INTO replication_scopes(
			 scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
			 status, created_at, updated_at
			 ) VALUES (?, 'api', 'managed_project', 'coordinator', 'coord', ?, 1, 'active', ?, ?)`,
		).run(BOUNDARY, GROUP, at(), at());
		const insertMapping = db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, ?, ?, 'share_operation', ?, ?)`,
		);
		insertMapping.run(PROJECT, PROJECT, BOUNDARY, 1000, at(), at());
		insertMapping.run(PROJECT, PROJECT, BOUNDARY, 900, at(), at());

		expectRefused(PROJECT, "recipient_policy_project_mapping_conflict");
	});
});

describe("recipient-policy additions for a Project in an older shared scope", () => {
	const OLDER_SCOPE = "older-team";
	const OTHER_PROJECT = "https://git.example.invalid/acme/web.git";
	const refusal = (canonicalProjectIdentity: string) =>
		recipientPolicyBoundaryRefusal(db, { canonicalProjectIdentity, groupIds: [GROUP] });

	/** A mapping as the Projects tab saves it: the workspace, and the Project's name as its pattern. */
	function mapByName(workspace: string, name: string) {
		db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, ?, 0, 'user', ?, ?)`,
		).run(workspace, name, OLDER_SCOPE, at(), at());
	}

	beforeEach(() => {
		insertIdentity(db, "identity-mate", MATE_DEVICE, 0);
		insertNeverSharedProject(db);
		db.prepare(
			`INSERT INTO replication_scopes(
			 scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
			 status, created_at, updated_at
			 ) VALUES (?, 'Older team', 'team', 'coordinator', 'coord', ?, 1, 'active', ?, ?)`,
		).run(OLDER_SCOPE, GROUP, at(), at());
	});

	it("accepts a Project the older scope holds with other Projects, mapped by name", () => {
		mapByName(PROJECT, "api");
		mapByName(OTHER_PROJECT, "web");

		expect(refusal(PROJECT)).toBeNull();
	});

	it("accepts a Project mapped by its checkout folder, which this device knows as the repository", () => {
		mapByName("/work/api", "api");
		mapByName(OTHER_PROJECT, "web");

		expect(refusal(PROJECT)).toBeNull();
	});

	it("still refuses a Project kept in the device-local Space beside other Projects", () => {
		// The device-local Space exists on every store, as scope backfill creates it.
		db.prepare(
			`INSERT OR IGNORE INTO replication_scopes(
			 scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES ('local-default', 'Local only', 'system', 'local', 0, 'active', ?, ?)`,
		).run(at(), at());
		const keepLocal = db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, 'local-default', 0, 'user', ?, ?)`,
		);
		keepLocal.run(PROJECT, "api", at(), at());
		keepLocal.run(OTHER_PROJECT, "web", at(), at());

		expect(refusal(PROJECT)).toBe("recipient_policy_project_mapping_conflict");
	});

	it("still refuses a Project that is the only one its older scope holds", () => {
		mapByName(PROJECT, "api");

		expect(refusal(PROJECT)).toBe("recipient_policy_project_mapping_conflict");
	});

	it("still refuses a Project whose mappings send it to two scopes", () => {
		mapByName(PROJECT, "api");
		mapByName(OTHER_PROJECT, "web");
		db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES ('/work/api', 'api', 'local-default', 0, 'user', ?, ?)`,
		).run(at(), at());

		expect(refusal(PROJECT)).toBe("recipient_policy_project_mapping_conflict");
	});
});

describe("recipient-policy boundary Project records", () => {
	it("records the Project's names for its boundary, with its remote, before any memory moves", async () => {
		const memoryId = insertNeverSharedProject(db);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { boundary, effects } = coordinator(db);
		const scopeWhenRecorded: unknown[] = [];
		vi.mocked(boundary.recordProjectSpaces).mockImplementation(async () => {
			scopeWhenRecorded.push(scopeOf(db, memoryId));
		});

		expect((await reconcile(db, effects, "worker-record")).safeErrorCode).toBeNull();

		expect(boundary.recordProjectSpaces).toHaveBeenCalledWith({
			groupId: GROUP,
			scopeId: BOUNDARY,
			projectNames: ["api"],
			approvedRemote: "git.example.invalid/acme/api",
			operationId: `recipient-policy-boundary:${BOUNDARY}`,
		});
		expect(scopeWhenRecorded).toEqual(["local-default"]);
		expect(scopeOf(db, memoryId)).toBe(BOUNDARY);
	});

	it("records both the memory's and its session's names when they differ", async () => {
		const memoryId = insertNeverSharedProject(db);
		db.prepare("UPDATE memory_items SET project = 'api-notes' WHERE id = ?").run(memoryId);
		insertTeam(db, "team-research");
		insertUserRecipient(db, "team", "team-research");
		const { boundary, effects } = coordinator(db);

		expect((await reconcile(db, effects, "worker-names")).safeErrorCode).toBeNull();

		expect(boundary.recordProjectSpaces).toHaveBeenCalledWith(
			expect.objectContaining({ projectNames: ["api", "api-notes"] }),
		);
		expect(scopeOf(db, memoryId)).toBe(BOUNDARY);
	});
});
