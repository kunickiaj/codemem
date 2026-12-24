import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removePairingState } from "./pairing-removal.js";
import { previewRecipientPolicyEdges } from "./recipient-policy-edges.js";
import {
	inviteTokenDigest,
	managedProjectScopeId,
	parseAcceptedProjectIntent,
	persistShareOperation,
	planShareOperation,
	reconcileShareOperationAcceptance,
	shareProjectSetDigest,
} from "./share-operation.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { initTestSchema } from "./test-utils.js";

// Invitations to specific Projects are paused. The tests here that use them cover how they work
// without the pause, which has its own tests.
vi.mock("./project-share-policy.js", async (original) => ({
	...(await original<typeof import("./project-share-policy.js")>()),
	EXACT_PROJECT_SHARES_PAUSED: false,
}));

const createdAt = "2026-07-20T12:00:00.000Z";
const inviteExpiresAt = "2026-07-27T12:00:00.000Z";
const projects = [
	{
		canonicalIdentity: "git:https://example.invalid/acme/api.git",
		displayName: "api",
		identitySource: "git_remote",
		existingMemoryCount: 12,
	},
	{
		canonicalIdentity: "git:https://example.invalid/acme/web.git",
		displayName: "web",
		identitySource: "git_remote",
		existingMemoryCount: 7,
	},
];

type PlanInput = Parameters<typeof planShareOperation>[0];
type AcceptanceInput = Parameters<typeof reconcileShareOperationAcceptance>[1];

function plan(overrides: Partial<PlanInput> = {}) {
	return planShareOperation({
		inviterActorId: "actor-adam",
		inviterDeviceIds: ["device-b", "device-a", "device-a"],
		person: { kind: "pending", displayName: " Brian " },
		projects: [...projects].reverse(),
		coordinatorGroupId: "team-acme",
		createdAt,
		inviteExpiresAt,
		...overrides,
	});
}

function acceptanceInput(
	operation: ReturnType<typeof planShareOperation>,
	overrides: Partial<AcceptanceInput> = {},
): AcceptanceInput {
	const publicKey = "recipient-key";
	return {
		operationId: operation.operationId,
		localInviterActorId: operation.inviterActorId,
		coordinatorGroupId: operation.coordinatorGroupId,
		reviewedProjectSetDigest: operation.reviewedProjectSetDigest,
		recipientActorId: "actor-brian",
		recipientDisplayName: "Brian",
		recipientDeviceId: "device-brian",
		recipientDeviceDisplayName: "Brian's MacBook",
		recipientPublicKey: publicKey,
		recipientFingerprint: fingerprintPublicKey(publicKey),
		consumedAt: "2026-07-20T13:00:00.000Z",
		trustState: "bootstrap_grant_created",
		bootstrapGrantId: "grant-1",
		projects: operation.projects.map((project) => ({
			canonical_identity: project.canonicalIdentity,
			display_name: project.displayName,
			existing_memory_count: project.existingMemoryCount,
		})),
		...overrides,
	};
}

function expectAcceptanceWakesActivePolicies(db: InstanceType<typeof Database>): void {
	const operation = plan();
	persistShareOperation(db, operation, {
		inviteId: "invite-policy-wake",
		tokenDigest: inviteTokenDigest("token-policy-wake"),
	});
	const insertAuthority = db.prepare(`INSERT INTO recipient_policy_authority_states(
		canonical_project_identity, authority_state, generation, state_changed_at,
		last_attempt_at, created_at, updated_at
	) VALUES (?, 'active', 1, ?, ?, ?, ?)`);
	for (const project of operation.projects) {
		insertAuthority.run(project.canonicalIdentity, createdAt, createdAt, createdAt, createdAt);
	}
	db.prepare(`INSERT INTO project_recipients(
		canonical_project_identity, recipient_kind, recipient_id, status, provenance,
		policy_revision, migration_state, idempotency_key, created_at, updated_at
	) VALUES ('unrelated-project', 'identity', 'actor-adam', 'active', 'user',
	'revision-unrelated', 'user_managed', 'key-unrelated', ?, ?)`).run(createdAt, createdAt);
	insertAuthority.run("unrelated-project", createdAt, createdAt, createdAt, createdAt);
	reconcileShareOperationAcceptance(db, acceptanceInput(operation));
	expect(
		db
			.prepare(
				"SELECT last_attempt_at FROM recipient_policy_authority_states ORDER BY canonical_project_identity",
			)
			.pluck()
			.all(),
	).toEqual([null, null, null]);
	const replayAttempt = "2026-07-20T14:00:00.000Z";
	db.prepare("UPDATE recipient_policy_authority_states SET last_attempt_at = ?").run(replayAttempt);
	reconcileShareOperationAcceptance(db, acceptanceInput(operation));
	expect(
		db
			.prepare(
				"SELECT last_attempt_at FROM recipient_policy_authority_states ORDER BY canonical_project_identity",
			)
			.pluck()
			.all(),
	).toEqual([replayAttempt, replayAttempt, replayAttempt]);
}

it("wakes active Project policies after direct-share acceptance", () => {
	const db = new Database(":memory:");
	try {
		initTestSchema(db);
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('actor-adam', 'Adam', 1, 'active', NULL, ?, ?)`).run(createdAt, createdAt);
		expectAcceptanceWakesActivePolicies(db);
	} finally {
		db.close();
	}
});

function managedBoundaryIds(operation: ReturnType<typeof planShareOperation>): string[] {
	return operation.steps
		.filter((item) => item.stepKey.startsWith("managed_boundary:"))
		.map((item) => item.effectId);
}

describe("share-operation planner", () => {
	it("plans deterministic exact-project intent and idempotency metadata", () => {
		const first = plan();
		const second = plan();

		expect(first).toEqual(second);
		expect(first).toMatchObject({
			state: "waiting_for_acceptance",
			historyPolicy: "existing_and_future",
			inviterDeviceIds: ["device-a", "device-b"],
			teammateName: "Brian",
		});
		expect(first.projects.map((project) => project.displayName)).toEqual(["api", "web"]);
		expect(first.steps.every((item) => item.effectId.length > 20)).toBe(true);
		expect(new Set(first.steps.map((item) => item.effectId)).size).toBe(first.steps.length);
		expect(
			first.steps.find((item) => item.stepKey.startsWith("managed_boundary:"))?.effectId,
		).toMatch(/^managed-project:/u);
		expect(managedBoundaryIds(first)).toEqual(
			first.projects.map((project) =>
				managedProjectScopeId(first.coordinatorGroupId, project.canonicalIdentity),
			),
		);
	});

	it("canonicalizes project/device permutations and binds only authorization-relevant identity", () => {
		const baseline = plan({
			inviterDeviceIds: ["device-a", "device-b"],
			projects,
		});
		const permuted = plan({
			inviterDeviceIds: ["device-b", "device-a", "device-b", "device-a"],
			projects: [...projects].reverse(),
		});
		expect(permuted).toEqual(baseline);

		const relabeled = plan({
			inviterDeviceIds: ["device-a", "device-b"],
			projects: projects.map((project) => ({
				...project,
				displayName: `renamed-${project.displayName}`,
			})),
		});
		expect(relabeled.operationId).toBe(baseline.operationId);
		expect(managedBoundaryIds(relabeled)).toEqual(managedBoundaryIds(baseline));

		const changedCanonicalIdentity = plan({
			inviterDeviceIds: ["device-a", "device-b"],
			projects: projects.map((project, index) =>
				index === 0
					? { ...project, canonicalIdentity: "git:https://example.invalid/acme/v2.git" }
					: project,
			),
		});
		expect(changedCanonicalIdentity.operationId).not.toBe(baseline.operationId);
		expect(managedBoundaryIds(changedCanonicalIdentity)).not.toEqual(managedBoundaryIds(baseline));

		const changedGroup = plan({
			inviterDeviceIds: ["device-a", "device-b"],
			projects,
			coordinatorGroupId: "team-other",
		});
		expect(changedGroup.operationId).not.toBe(baseline.operationId);
		expect(managedBoundaryIds(changedGroup)).not.toEqual(managedBoundaryIds(baseline));

		const changedReviewedCount = plan({
			inviterDeviceIds: ["device-a", "device-b"],
			projects: projects.map((project, index) =>
				index === 0
					? { ...project, existingMemoryCount: project.existingMemoryCount + 1 }
					: project,
			),
		});
		expect(changedReviewedCount.operationId).not.toBe(baseline.operationId);
		expect(managedBoundaryIds(changedReviewedCount)).toEqual(managedBoundaryIds(baseline));
	});

	it("digests canonical identities and active-memory counts but excludes labels", () => {
		const changedLabels = projects.map((project) => ({
			...project,
			displayName: `label-${project.displayName}`,
		}));
		const changedCount = projects.map((project, index) =>
			index === 0 ? { ...project, existingMemoryCount: project.existingMemoryCount + 1 } : project,
		);

		expect(shareProjectSetDigest(changedLabels)).toBe(shareProjectSetDigest(projects));
		expect(shareProjectSetDigest(changedCount)).not.toBe(shareProjectSetDigest(projects));
	});

	it("links an existing Person without replacing its identity", () => {
		const operation = planShareOperation({
			inviterActorId: "actor-adam",
			inviterDeviceIds: ["device-a"],
			person: { kind: "existing", personId: "person-brian", displayName: "Brian" },
			projects,
			coordinatorGroupId: "team-acme",
			createdAt,
			inviteExpiresAt,
		});

		expect(operation).toMatchObject({ personId: "person-brian", personKind: "existing" });
	});

	it("reuses an explicitly matched pending Person across new share operations", () => {
		const first = planShareOperation({
			inviterActorId: "actor-adam",
			inviterDeviceIds: ["device-a"],
			person: { kind: "pending", displayName: "Brian" },
			projects,
			coordinatorGroupId: "team-acme",
			createdAt,
			inviteExpiresAt,
		});
		const operation = planShareOperation({
			inviterActorId: "actor-adam",
			inviterDeviceIds: ["device-a"],
			person: { kind: "pending", personId: "pending-brian", displayName: "Brian" },
			projects,
			coordinatorGroupId: "team-acme",
			createdAt,
			inviteExpiresAt,
		});

		expect(operation).toMatchObject({ personId: "pending-brian", personKind: "pending" });
		expect(operation.operationId).toBe(first.operationId);
	});

	it("rejects empty and duplicate project selections", () => {
		expect(() =>
			planShareOperation({
				inviterActorId: "actor-adam",
				inviterDeviceIds: ["device-a"],
				person: { kind: "pending", displayName: "Brian" },
				projects: [],
				coordinatorGroupId: "team-acme",
				createdAt,
				inviteExpiresAt,
			}),
		).toThrow("project_selection_empty");
		expect(() =>
			planShareOperation({
				inviterActorId: "actor-adam",
				inviterDeviceIds: ["device-a"],
				person: { kind: "pending", displayName: "Brian" },
				projects: [projects[0], projects[0]],
				coordinatorGroupId: "team-acme",
				createdAt,
				inviteExpiresAt,
			}),
		).toThrow("project_selection_duplicate");
	});
});

describe("share-operation persistence", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('actor-adam', 'Adam', 1, 'active', NULL, ?, ?)`).run(createdAt, createdAt);
	});

	afterEach(() => db.close());

	it("persists reviewed intent, pending Person, counts, expiry, and steps idempotently", () => {
		const operation = plan();
		const tokenDigest = inviteTokenDigest("secret-invite-token");

		persistShareOperation(db, operation, { inviteId: "invite-1", tokenDigest });
		persistShareOperation(db, operation, { inviteId: "invite-1", tokenDigest });

		const saved = db.prepare("SELECT * FROM share_operations").get() as Record<string, unknown>;
		expect(saved).toMatchObject({
			operation_id: operation.operationId,
			state: "waiting_for_acceptance",
			person_kind: "pending",
			pending_person_operation_id: operation.operationId,
			history_policy: "existing_and_future",
			reviewed_project_set_digest: operation.reviewedProjectSetDigest,
			invite_token_digest: tokenDigest,
			invite_expires_at: inviteExpiresAt,
		});
		expect(
			db
				.prepare("SELECT display_name, status FROM actors WHERE actor_id = ?")
				.get(operation.personId),
		).toEqual({
			display_name: "Brian",
			status: "pending",
		});
		expect(db.prepare("SELECT COUNT(*) AS count FROM share_operation_projects").get()).toEqual({
			count: 2,
		});
		expect(db.prepare("SELECT COUNT(*) AS count FROM share_operation_steps").get()).toEqual({
			count: operation.steps.length,
		});
	});

	it("persists separate teammate invites for the same managed projects", () => {
		const brian = plan({ person: { kind: "pending", displayName: "Brian" } });
		const alex = plan({ person: { kind: "pending", displayName: "Alex" } });

		persistShareOperation(db, brian, {
			inviteId: "invite-brian",
			tokenDigest: inviteTokenDigest("token-brian"),
		});
		persistShareOperation(db, alex, {
			inviteId: "invite-alex",
			tokenDigest: inviteTokenDigest("token-alex"),
		});

		expect(db.prepare("SELECT COUNT(*) FROM share_operations").pluck().get()).toBe(2);
		expect(db.prepare("SELECT COUNT(*) FROM share_operation_steps").pluck().get()).toBe(
			brian.steps.length + alex.steps.length,
		);
		expect(managedBoundaryIds(alex)).toEqual(managedBoundaryIds(brian));
	});

	it("updates invite credentials when a waiting operation is reissued", () => {
		const operation = plan();
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("expired-token"),
		});
		const reissued = {
			...operation,
			createdAt: "2026-07-27T12:00:00.000Z",
			inviteExpiresAt: "2026-08-03T12:00:00.000Z",
		};

		persistShareOperation(db, reissued, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("replacement-token"),
		});

		expect(
			db
				.prepare(
					"SELECT invite_token_digest, invite_expires_at, created_at, updated_at FROM share_operations",
				)
				.get(),
		).toEqual({
			invite_token_digest: inviteTokenDigest("replacement-token"),
			invite_expires_at: reissued.inviteExpiresAt,
			created_at: operation.createdAt,
			updated_at: reissued.createdAt,
		});
	});

	it("rejects retries when any persisted reviewed intent changes", () => {
		const operation = plan();
		const invite = { inviteId: "invite-1", tokenDigest: inviteTokenDigest("token-1") };
		persistShareOperation(db, operation, invite);

		for (const changed of [
			{ ...operation, inviterActorId: "other-actor" },
			{ ...operation, state: "failed" as typeof operation.state },
			{ ...operation, teammateName: "Other Brian" },
			{ ...operation, personId: "other-person" },
			{ ...operation, personKind: "existing" as typeof operation.personKind },
			{ ...operation, inviterDeviceIds: ["other-device"] },
			{ ...operation, coordinatorGroupId: "other-group" },
			{ ...operation, inviteExpiresAt: "2026-08-01T12:00:00.000Z" },
			{ ...operation, reviewedProjectSetDigest: "changed-digest" },
			{ ...operation, historyPolicy: "other-policy" as typeof operation.historyPolicy },
			{
				...operation,
				projects: operation.projects.map((project, index) =>
					index === 0
						? { ...project, existingMemoryCount: project.existingMemoryCount + 1 }
						: project,
				),
			},
			{
				...operation,
				projects: operation.projects.map((project, index) =>
					index === 0 ? { ...project, canonicalIdentity: "git:changed" } : project,
				),
			},
			{
				...operation,
				projects: operation.projects.map((project, index) =>
					index === 0 ? { ...project, displayName: "Renamed API" } : project,
				),
			},
			{
				...operation,
				projects: operation.projects.map((project, index) =>
					index === 0 ? { ...project, identitySource: "workspace_id" } : project,
				),
			},
		]) {
			expect(() => persistShareOperation(db, changed, invite)).toThrow(
				"share_operation_intent_conflict",
			);
		}
		expect(() =>
			persistShareOperation(db, operation, {
				inviteId: "invite-2",
				tokenDigest: invite.tokenDigest,
			}),
		).toThrow("share_operation_intent_conflict");
		expect(() =>
			persistShareOperation(db, operation, {
				inviteId: invite.inviteId,
				tokenDigest: inviteTokenDigest("token-2"),
			}),
		).toThrow("share_operation_intent_conflict");
	});

	it("reconciles authoritative acceptance into the pending Person and device without name matching", () => {
		const operation = plan();
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		db.prepare(`INSERT INTO replication_scopes(
			scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
		) VALUES ('source-scope', 'Source', 'team', 'local', 1, 'active', ?, ?)`).run(
			createdAt,
			createdAt,
		);
		db.prepare(`INSERT INTO scope_memberships(
			scope_id, device_id, role, status, membership_epoch, updated_at
		) VALUES ('source-scope', 'source-bystander', 'member', 'active', 1, ?)`).run(createdAt);
		const protectedBefore = Object.fromEntries(
			[
				"replication_scopes",
				"scope_memberships",
				"scope_membership_cache_state",
				"project_scope_mappings",
				"replication_ops",
				"replication_cursors",
				"replication_cursors_v2",
			].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
		);
		const publicKey = "recipient-key";
		reconcileShareOperationAcceptance(db, {
			operationId: operation.operationId,
			localInviterActorId: operation.inviterActorId,
			coordinatorGroupId: operation.coordinatorGroupId,
			reviewedProjectSetDigest: operation.reviewedProjectSetDigest,
			recipientActorId: "actor-brian",
			recipientDisplayName: "Brian",
			recipientDeviceId: "device-brian",
			recipientDeviceDisplayName: "Brian's MacBook",
			recipientPublicKey: publicKey,
			recipientFingerprint: fingerprintPublicKey(publicKey),
			consumedAt: "2026-07-20T13:00:00.000Z",
			trustState: "bootstrap_grant_created",
			bootstrapGrantId: "grant-1",
			projects: operation.projects.map((project) => ({
				canonical_identity: project.canonicalIdentity,
				display_name: project.displayName,
				existing_memory_count: project.existingMemoryCount,
			})),
		});

		expect(
			db
				.prepare(`SELECT state, person_id, recipient_actor_id, recipient_device_id,
					recipient_device_display_name, bootstrap_grant_id FROM share_operations`)
				.get(),
		).toEqual({
			state: "provisioning",
			person_id: "actor-brian",
			recipient_actor_id: "actor-brian",
			recipient_device_id: "device-brian",
			recipient_device_display_name: "Brian's MacBook",
			bootstrap_grant_id: "grant-1",
		});
		expect(
			db
				.prepare("SELECT status, merged_into_actor_id FROM actors WHERE actor_id = ?")
				.get(operation.personId),
		).toEqual({ status: "merged", merged_into_actor_id: "actor-brian" });
		expect(
			db
				.prepare("SELECT actor_id, name FROM sync_peers WHERE peer_device_id = ?")
				.get("device-brian"),
		).toEqual({ actor_id: "actor-brian", name: "Brian's MacBook" });
		expect(
			db.prepare("SELECT identity_id, device_id FROM identity_devices ORDER BY device_id").all(),
		).toEqual([
			{ identity_id: "actor-adam", device_id: "device-a" },
			{ identity_id: "actor-adam", device_id: "device-b" },
			{ identity_id: "actor-brian", device_id: "device-brian" },
		]);
		expect(
			db
				.prepare(`SELECT canonical_project_identity, recipient_kind, recipient_id
					FROM project_recipients ORDER BY canonical_project_identity, recipient_id`)
				.all(),
		).toEqual(
			operation.projects.flatMap((project) => [
				{
					canonical_project_identity: project.canonicalIdentity,
					recipient_kind: "identity",
					recipient_id: "actor-adam",
				},
				{
					canonical_project_identity: project.canonicalIdentity,
					recipient_kind: "identity",
					recipient_id: "actor-brian",
				},
			]),
		);
		expect(
			db.prepare("SELECT 1 FROM identity_devices WHERE device_id = 'source-bystander'").get(),
		).toBeUndefined();
		expect(db.prepare("SELECT COUNT(*) FROM policy_team_memberships").pluck().get()).toBe(0);
		const reconciliation = previewRecipientPolicyEdges(db, {
			version: 1,
			changes: [
				{
					canonicalProjectIdentity: operation.projects[0]?.canonicalIdentity,
					recipient: { recipientKind: "identity", identityId: "actor-adam" },
					action: "add",
				},
			],
		});
		expect(
			reconciliation.effectiveDevices
				.filter(
					(device) => device.canonicalProjectIdentity === operation.projects[0]?.canonicalIdentity,
				)
				.map((device) => device.deviceId),
		).toEqual(["device-a", "device-b", "device-brian"]);
		expect(
			Object.fromEntries(
				Object.keys(protectedBefore).map((table) => [
					table,
					db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
				]),
			),
		).toEqual(protectedBefore);
	});

	it("preserves the trusted pending Person name over a machine-shaped acceptance fallback", () => {
		const operation = plan({ person: { kind: "pending", displayName: "Dogfood Teammate" } });
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});

		const input = acceptanceInput(operation, {
			recipientDisplayName: "local:a57f7c7c-d531-4148-9917-78acb586caad",
		});
		reconcileShareOperationAcceptance(db, input);
		reconcileShareOperationAcceptance(db, input);

		expect(
			db.prepare("SELECT display_name FROM actors WHERE actor_id = 'actor-brian'").pluck().get(),
		).toBe("Dogfood Teammate");
		expect(db.prepare("SELECT recipient_display_name FROM share_operations").pluck().get()).toBe(
			"Dogfood Teammate",
		);
	});

	it("accepts compatible migrated inviter policy without rewriting its metadata", () => {
		const project = projects[0];
		if (!project) throw new Error("project fixture missing");
		const operation = plan({ inviterDeviceIds: ["device-a"], projects: [project] });
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		db.prepare(`INSERT INTO identity_devices(
			identity_id, device_id, display_name, status, provenance, revision, migration_state,
			source_fingerprint, idempotency_key, created_at, updated_at
		) VALUES ('actor-adam', 'device-a', 'Migrated laptop', 'active', 'migration',
			'migration-device-revision', 'projected', NULL, 'migration-device-key', ?, ?)`).run(
			createdAt,
			createdAt,
		);
		db.prepare(`INSERT INTO project_recipients(
			canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			policy_revision, migration_state, source_fingerprint, idempotency_key,
			created_at, updated_at
		) VALUES (?, 'identity', 'actor-adam', 'active', 'migration',
			'migration-project-revision', 'projected', 'different-source',
			'migration-project-key', ?, ?)`).run(
			operation.projects[0]?.canonicalIdentity,
			createdAt,
			createdAt,
		);
		const migratedRows = JSON.stringify({
			device: db.prepare("SELECT * FROM identity_devices WHERE device_id = 'device-a'").get(),
			project: db
				.prepare("SELECT * FROM project_recipients WHERE recipient_id = 'actor-adam'")
				.get(),
		});
		const input = acceptanceInput(operation);

		reconcileShareOperationAcceptance(db, input);

		expect(
			JSON.stringify({
				device: db.prepare("SELECT * FROM identity_devices WHERE device_id = 'device-a'").get(),
				project: db
					.prepare("SELECT * FROM project_recipients WHERE recipient_id = 'actor-adam'")
					.get(),
			}),
		).toBe(migratedRows);
		expect(db.prepare("SELECT COUNT(*) FROM identity_devices").pluck().get()).toBe(2);
		expect(db.prepare("SELECT COUNT(*) FROM project_recipients").pluck().get()).toBe(2);
		const policyAfterFirstAcceptance = JSON.stringify({
			devices: db.prepare("SELECT * FROM identity_devices ORDER BY device_id").all(),
			recipients: db.prepare("SELECT * FROM project_recipients ORDER BY recipient_id").all(),
		});

		reconcileShareOperationAcceptance(db, input);

		expect(
			JSON.stringify({
				devices: db.prepare("SELECT * FROM identity_devices ORDER BY device_id").all(),
				recipients: db.prepare("SELECT * FROM project_recipients ORDER BY recipient_id").all(),
			}),
		).toBe(policyAfterFirstAcceptance);
	});

	it("rolls back acceptance when a reviewed inviter device is bound to another Identity", () => {
		const operation = plan();
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('actor-other', 'Other', 0, 'active', NULL, ?, ?)`).run(createdAt, createdAt);
		db.prepare(`INSERT INTO identity_devices(
			identity_id, device_id, display_name, status, provenance, revision, migration_state,
			source_fingerprint, idempotency_key, created_at, updated_at
		) VALUES ('actor-other', 'device-a', 'Other device', 'active', 'user',
			'existing-revision', 'user_managed', 'existing-source', 'existing-key', ?, ?)`).run(
			createdAt,
			createdAt,
		);

		expect(() => reconcileShareOperationAcceptance(db, acceptanceInput(operation))).toThrow(
			"device_binding_conflict",
		);
		expect(
			db
				.prepare("SELECT state, person_id FROM share_operations WHERE operation_id = ?")
				.get(operation.operationId),
		).toEqual({ state: "waiting_for_acceptance", person_id: operation.personId });
		expect(db.prepare("SELECT 1 FROM actors WHERE actor_id = 'actor-brian'").get()).toBeUndefined();
		expect(
			db.prepare("SELECT 1 FROM project_recipients WHERE recipient_id = 'actor-brian'").get(),
		).toBeUndefined();
		expect(
			db
				.prepare("SELECT identity_id FROM identity_devices WHERE device_id = 'device-a'")
				.pluck()
				.get(),
		).toBe("actor-other");
	});

	it("rejects acceptance when the persisted inviter does not match the local runtime", () => {
		const operation = plan();
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});

		expect(() =>
			reconcileShareOperationAcceptance(
				db,
				acceptanceInput(operation, { localInviterActorId: "actor-other-local" }),
			),
		).toThrow("operation_scope_mismatch");
		expect(db.prepare("SELECT 1 FROM actors WHERE actor_id = 'actor-brian'").get()).toBeUndefined();
		expect(db.prepare("SELECT COUNT(*) FROM identity_devices").pluck().get()).toBe(0);
		expect(db.prepare("SELECT COUNT(*) FROM project_recipients").pluck().get()).toBe(0);
	});

	it("rejects pending acceptance that collides with an existing active Person", () => {
		const operation = plan();
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		db.prepare(`INSERT INTO actors(
				actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
			) VALUES ('actor-alex', 'Alex', 0, 'active', NULL, ?, ?)`).run(createdAt, createdAt);
		const publicKey = "recipient-key";

		expect(() =>
			reconcileShareOperationAcceptance(db, {
				operationId: operation.operationId,
				localInviterActorId: operation.inviterActorId,
				coordinatorGroupId: operation.coordinatorGroupId,
				reviewedProjectSetDigest: operation.reviewedProjectSetDigest,
				recipientActorId: "actor-alex",
				recipientDisplayName: "Brian",
				recipientDeviceId: "device-brian",
				recipientDeviceDisplayName: "Brian's MacBook",
				recipientPublicKey: publicKey,
				recipientFingerprint: fingerprintPublicKey(publicKey),
				consumedAt: "2026-07-20T13:00:00.000Z",
				trustState: "bootstrap_grant_created",
				bootstrapGrantId: "grant-1",
				projects: operation.projects.map((project) => ({
					canonical_identity: project.canonicalIdentity,
					display_name: project.displayName,
					existing_memory_count: project.existingMemoryCount,
				})),
			}),
		).toThrow("recipient_actor_conflict");
		expect(
			db.prepare("SELECT display_name, status FROM actors WHERE actor_id = 'actor-alex'").get(),
		).toEqual({ display_name: "Alex", status: "active" });
		expect(
			db.prepare("SELECT status FROM actors WHERE actor_id = ?").pluck().get(operation.personId),
		).toBe("pending");
	});

	it.each([
		["locally claimed", "actor-adam", 1],
		["assigned to another Person", "actor-alex", 0],
	] as const)("rejects a recipient device already %s", (_label, actorId, claimedLocalActor) => {
		const operation = plan();
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		db.prepare(`INSERT INTO sync_peers(
				peer_device_id, actor_id, claimed_local_actor, created_at
			) VALUES ('device-brian', ?, ?, ?)`).run(actorId, claimedLocalActor, createdAt);

		expect(() => reconcileShareOperationAcceptance(db, acceptanceInput(operation))).toThrow(
			"recipient_device_identity_conflict",
		);
		expect(
			db
				.prepare("SELECT actor_id, claimed_local_actor FROM sync_peers WHERE peer_device_id = ?")
				.get("device-brian"),
		).toEqual({ actor_id: actorId, claimed_local_actor: claimedLocalActor });
		expect(
			db.prepare("SELECT status FROM actors WHERE actor_id = ?").pluck().get(operation.personId),
		).toBe("pending");
	});

	it("lets an authoritative device binding override stale legacy peer identity hints", () => {
		const operation = plan();
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		db.prepare(`INSERT INTO sync_peers(
				peer_device_id, actor_id, claimed_local_actor, created_at
			) VALUES ('device-brian', 'actor-adam', 1, ?)`).run(createdAt);
		db.prepare(`INSERT INTO identity_devices(
				identity_id, device_id, display_name, status, provenance, revision, migration_state,
				source_fingerprint, idempotency_key, created_at, updated_at
			) VALUES ('actor-brian', 'device-brian', 'Brian device', 'active',
				'user_confirmed_identity_setup', 'reviewed-revision', 'user_managed',
				'reviewed-source', 'reviewed-key', ?, ?)`).run(createdAt, createdAt);

		expect(() => reconcileShareOperationAcceptance(db, acceptanceInput(operation))).not.toThrow();
		expect(
			db
				.prepare("SELECT state, recipient_actor_id FROM share_operations WHERE operation_id = ?")
				.get(operation.operationId),
		).toEqual({ state: "provisioning", recipient_actor_id: "actor-brian" });
	});

	it("rejects acceptance that conflicts with an authoritative recipient device binding", () => {
		const operation = plan();
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		db.prepare(`INSERT INTO sync_peers(
				peer_device_id, actor_id, claimed_local_actor, created_at
			) VALUES ('device-brian', 'actor-brian', 0, ?)`).run(createdAt);
		db.prepare(`INSERT INTO identity_devices(
				identity_id, device_id, display_name, status, provenance, revision, migration_state,
				source_fingerprint, idempotency_key, created_at, updated_at
			) VALUES ('actor-alex', 'device-brian', 'Alex device', 'active',
				'user_confirmed_identity_setup', 'reviewed-revision', 'user_managed',
				'reviewed-source', 'reviewed-key', ?, ?)`).run(createdAt, createdAt);

		expect(() => reconcileShareOperationAcceptance(db, acceptanceInput(operation))).toThrow(
			"recipient_device_identity_conflict",
		);
		expect(
			db
				.prepare("SELECT state, recipient_actor_id FROM share_operations WHERE operation_id = ?")
				.get(operation.operationId),
		).toEqual({ state: "waiting_for_acceptance", recipient_actor_id: null });
	});

	it("does not regress a provisioning lifecycle on authoritative acceptance replay", () => {
		const operation = plan();
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		const input = acceptanceInput(operation);
		reconcileShareOperationAcceptance(db, input);
		const firstPolicySnapshot = JSON.stringify({
			devices: db.prepare("SELECT * FROM identity_devices ORDER BY device_id").all(),
			recipients: db
				.prepare(
					"SELECT * FROM project_recipients ORDER BY canonical_project_identity, recipient_id",
				)
				.all(),
		});
		db.prepare("UPDATE share_operations SET state = 'initial_sync' WHERE operation_id = ?").run(
			operation.operationId,
		);
		reconcileShareOperationAcceptance(db, input);
		expect(
			db
				.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
				.pluck()
				.get(operation.operationId),
		).toBe("initial_sync");
		expect(
			JSON.stringify({
				devices: db.prepare("SELECT * FROM identity_devices ORDER BY device_id").all(),
				recipients: db
					.prepare(
						"SELECT * FROM project_recipients ORDER BY canonical_project_identity, recipient_id",
					)
					.all(),
			}),
		).toBe(firstPolicySnapshot);
	});

	it("uses stable friendly inviter device names without persisting raw long IDs", () => {
		const longDeviceId = `device-${"x".repeat(180)}`;
		const operation = plan({ inviterDeviceIds: [longDeviceId, "device-friendly"] });
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		db.prepare(`INSERT INTO sync_peers(peer_device_id, name, created_at)
			VALUES ('device-friendly', 'Owner laptop', ?), (?, ?, ?)`).run(
			createdAt,
			longDeviceId,
			"x".repeat(121),
			createdAt,
		);
		const input = acceptanceInput(operation);

		reconcileShareOperationAcceptance(db, input);

		expect(
			db
				.prepare(`SELECT device_id, display_name FROM identity_devices
				WHERE identity_id = 'actor-adam' ORDER BY device_id`)
				.all(),
		).toEqual([
			{ device_id: "device-friendly", display_name: "Owner laptop" },
			{ device_id: longDeviceId, display_name: "Existing device" },
		]);
		db.prepare("UPDATE sync_peers SET name = 'Renamed peer' WHERE peer_device_id = ?").run(
			"device-friendly",
		);
		db.prepare("UPDATE sync_peers SET name = 'Now friendly' WHERE peer_device_id = ?").run(
			longDeviceId,
		);

		reconcileShareOperationAcceptance(db, input);

		expect(
			db
				.prepare(`SELECT device_id, display_name FROM identity_devices
				WHERE identity_id = 'actor-adam' ORDER BY device_id`)
				.all(),
		).toEqual([
			{ device_id: "device-friendly", display_name: "Owner laptop" },
			{ device_id: longDeviceId, display_name: "Existing device" },
		]);
		expect(
			db
				.prepare("SELECT COUNT(*) FROM identity_devices WHERE display_name = ?")
				.pluck()
				.get(longDeviceId),
		).toBe(0);
	});

	it("rejects malformed or mismatched authoritative project intent", () => {
		expect(() => parseAcceptedProjectIntent([{ display_name: "codemem" }])).toThrow(
			"operation_intent_invalid",
		);
		const operation = plan();
		persistShareOperation(db, operation, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		const publicKey = "recipient-key";
		expect(() =>
			reconcileShareOperationAcceptance(db, {
				operationId: operation.operationId,
				localInviterActorId: operation.inviterActorId,
				coordinatorGroupId: operation.coordinatorGroupId,
				reviewedProjectSetDigest: operation.reviewedProjectSetDigest,
				recipientActorId: "actor-brian",
				recipientDisplayName: "Brian",
				recipientDeviceId: "device-brian",
				recipientDeviceDisplayName: "Brian's MacBook",
				recipientPublicKey: publicKey,
				recipientFingerprint: fingerprintPublicKey(publicKey),
				consumedAt: "2026-07-20T13:00:00.000Z",
				trustState: "pending_inviter_device",
				bootstrapGrantId: null,
				projects: [
					{
						canonical_identity: "workspace:other",
						display_name: "other",
						existing_memory_count: 0,
					},
				],
			}),
		).toThrow("operation_intent_mismatch");
	});

	it("accepts additive wire fields while preserving known accepted Project intent", () => {
		expect(
			parseAcceptedProjectIntent([
				{
					canonical_identity: "git:https://example.invalid/acme/api.git",
					display_name: "api",
					existing_memory_count: 12,
					future_project_metadata: { version: 2 },
				},
			]),
		).toEqual([
			{
				canonical_identity: "git:https://example.invalid/acme/api.git",
				display_name: "api",
				existing_memory_count: 12,
			},
		]);
	});

	it.each([
		"git:https://example.invalid/acme/api.git",
		"https://git.example.invalid/acme/api.git",
		"/Users/example/workspace/api",
		"workspace:acme/api",
	])("accepts historical canonical Project identity %s", (canonicalIdentity) => {
		expect(
			parseAcceptedProjectIntent([
				{
					canonical_identity: canonicalIdentity,
					display_name: "api",
					existing_memory_count: 0,
				},
			]),
		).toEqual([
			{
				canonical_identity: canonicalIdentity,
				display_name: "api",
				existing_memory_count: 0,
			},
		]);
	});

	it("rejects unmapped canonical Project identities", () => {
		expect(() =>
			parseAcceptedProjectIntent([
				{
					canonical_identity: `unmapped:${"a".repeat(64)}`,
					display_name: "unknown",
					existing_memory_count: 0,
				},
			]),
		).toThrow("operation_intent_invalid");
	});
});

describe("acceptance replay after the recipient device is removed", () => {
	const REMOVED_AT = "2026-07-22T00:00:00.000Z";
	let db: InstanceType<typeof Database>;
	let second: ReturnType<typeof planShareOperation>;
	const secondAcceptance = (consumedAt: string) => acceptanceInput(second, { consumedAt });
	const recipientState = () => ({
		binding: db
			.prepare("SELECT status FROM identity_devices WHERE device_id = 'device-brian'")
			.pluck()
			.get(),
		pairings: db
			.prepare("SELECT COUNT(*) FROM sync_peers WHERE peer_device_id = 'device-brian'")
			.pluck()
			.get(),
	});

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(REMOVED_AT));
		db = new Database(":memory:");
		initTestSchema(db);
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('actor-adam', 'Adam', 1, 'active', NULL, ?, ?)`).run(createdAt, createdAt);
		const first = plan();
		persistShareOperation(db, first, {
			inviteId: "invite-1",
			tokenDigest: inviteTokenDigest("token-1"),
		});
		reconcileShareOperationAcceptance(db, acceptanceInput(first));
		second = plan({
			person: { kind: "existing", personId: "actor-brian", displayName: "Brian" },
			createdAt: "2026-07-20T14:00:00.000Z",
		});
		persistShareOperation(db, second, {
			inviteId: "invite-2",
			tokenDigest: inviteTokenDigest("token-2"),
		});
		// Accepted before the removal: the binding already exists, so its row is unchanged.
		reconcileShareOperationAcceptance(db, secondAcceptance("2026-07-20T15:00:00.000Z"));
		removePairingState(db, {
			localDeviceId: "device-a",
			reason: "removed",
			deviceIds: ["device-brian"],
		});
	});

	afterEach(() => {
		db.close();
		vi.useRealTimers();
	});

	it("refuses an invitation consumed before the removal and recreates neither the binding nor the pairing", () => {
		expect(recipientState()).toEqual({ binding: "removed", pairings: 0 });

		expect(() =>
			reconcileShareOperationAcceptance(db, secondAcceptance("2026-07-20T15:00:00.000Z")),
		).toThrow("device_binding_conflict");

		expect(recipientState()).toEqual({ binding: "removed", pairings: 0 });
	});

	it("binds and pairs the device again for an invitation consumed after the removal", () => {
		reconcileShareOperationAcceptance(db, secondAcceptance("2026-07-22T00:00:01.000Z"));

		expect(recipientState()).toEqual({ binding: "active", pairings: 1 });
	});
});
