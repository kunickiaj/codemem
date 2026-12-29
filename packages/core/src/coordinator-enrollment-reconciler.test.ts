import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database as DatabaseType } from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type CoordinatorEnrollmentSnapshotInput,
	coordinatorEnrollmentDigest,
	reconcileCoordinatorEnrollmentSnapshot as reconcileSnapshot,
} from "./coordinator-enrollment-reconciler.js";
import { connect } from "./db.js";
import { deriveRecipientPolicyEffectiveDevicesFromDatabase } from "./recipient-policy-reconciliation.js";
import { claimRecipientPolicyPublicationMutation } from "./recipient-policy-team-metadata.js";

const NOW = "2026-07-26T00:00:00.000Z";
const LATER = "2026-07-26T01:00:00.000Z";
const DEVICE_NAMES_AND_BINDING_TIMES =
	"SELECT device_id, display_name, updated_at FROM identity_devices ORDER BY device_id";

/**
 * Each check here read the group's removals successfully, and the group has
 * none. The coordinator bound every Team its invitations name to that group,
 * which isn't adopted.
 */
const reconcileCoordinatorEnrollmentSnapshot = (
	db: DatabaseType,
	input: CoordinatorEnrollmentSnapshotInput,
) =>
	reconcileSnapshot(db, {
		teamMemberRemovals: [],
		groupAccess: "open",
		teamGroupBindings: [
			...new Set(
				input.consumedTeamInvites
					.filter((invite) => invite.group_id === input.groupId)
					.map((invite) => String(invite.policy_team_id)),
			),
		].map((teamId) => ({ team_id: teamId, state: "bound" as const, group_id: input.groupId })),
		...input,
	});

async function expectEnrollmentChangesWakePolicies(): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "coordinator-enrollment-wake-"));
	const db = connect(join(dir, "test.sqlite"));
	try {
		db.prepare(`INSERT INTO policy_teams(
			team_id, display_name, status, provenance, revision, migration_state,
			idempotency_key, created_at, updated_at
		) VALUES ('team-a', 'Team A', 'active', 'test', 'r1', 'user_managed', 'i1', ?, ?)`).run(
			NOW,
			NOW,
		);
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('identity-direct', 'Direct recipient', 0, 'active', NULL, ?, ?)`).run(NOW, NOW);
		db.prepare(`INSERT INTO policy_team_memberships(
			team_id, identity_id, role, status, provenance, revision, migration_state,
			idempotency_key, created_at, updated_at
		 ) VALUES ('team-a', 'identity-team-wake', 'member', 'active', 'coordinator_invite',
		 'r1', 'user_managed', 'team-wake', ?, ?)`).run(NOW, NOW);
		db.prepare(`INSERT INTO project_recipients(
			canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			policy_revision, migration_state, idempotency_key, created_at, updated_at
		) VALUES ('direct-project', 'identity', 'identity-direct', 'active', 'test', '1',
		'native', 'direct-recipient', ?, ?),
		('team-project', 'team', 'team-a', 'active', 'test', '1', 'native',
		'team-recipient', ?, ?)`).run(NOW, NOW, NOW, NOW);
		const insertAuthority = db.prepare(`INSERT INTO recipient_policy_authority_states(
			canonical_project_identity, authority_state, generation, state_changed_at,
			last_attempt_at, created_at, updated_at
		) VALUES (?, 'active', 1, ?, ?, ?, ?)`);
		for (const project of ["direct-project", "team-project"]) {
			insertAuthority.run(project, NOW, NOW, NOW, NOW);
		}
		await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [
				{
					invite_id: "invite-team-wake",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-team-wake",
					recipient_actor_id: "identity-team-wake",
					recipient_display_name: "Team recipient",
					bound_device_id: "device-team-wake",
					consumed_at: NOW,
				},
			],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-direct-wake",
					public_key: "pk-direct-wake",
					fingerprint: "fp-direct-wake",
					identity_id: "identity-direct",
					display_name: "Direct device",
					enabled: 1,
					created_at: NOW,
				},
			],
		});
		expect(
			db
				.prepare("SELECT last_attempt_at FROM recipient_policy_authority_states ORDER BY 1")
				.pluck()
				.all(),
		).toEqual([null, null]);
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

it(
	"wakes policies when enrollment adds devices and Team members",
	expectEnrollmentChangesWakePolicies,
);

function expectAdoptedTeamWake(db: DatabaseType): void {
	expect(
		db
			.prepare(
				"SELECT last_attempt_at FROM recipient_policy_authority_states WHERE canonical_project_identity = 'team-adopt-project'",
			)
			.pluck()
			.get(),
	).toBeNull();
	expect(
		db
			.prepare(
				"SELECT status, provenance FROM policy_team_memberships WHERE team_id = 'team-a' AND identity_id = 'identity-team'",
			)
			.get(),
	).toEqual({ status: "reviewed_active", provenance: "coordinator_invite" });
	expect(
		db
			.prepare(
				"SELECT decision, provenance FROM policy_team_device_decisions WHERE team_id = 'team-a' AND device_id = 'device-team'",
			)
			.get(),
	).toEqual({ decision: "included", provenance: "coordinator_invite" });
	expect(
		db
			.prepare("SELECT source_fingerprint FROM policy_teams WHERE team_id = 'team-a'")
			.pluck()
			.get(),
	).toBe("s1");
}

describe("reconcileCoordinatorEnrollmentSnapshot", () => {
	let dir: string;
	let db: DatabaseType;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "coordinator-enrollment-reconciler-"));
		db = connect(join(dir, "test.sqlite"));
		db.prepare(`INSERT INTO policy_teams(
			team_id, display_name, status, provenance, revision, migration_state,
			source_fingerprint, idempotency_key, created_at, updated_at
		) VALUES ('team-a', 'Team A', 'active', 'test', 'r1', 'user_managed', 's1', 'i1', ?, ?)`).run(
			NOW,
			NOW,
		);
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('identity-direct', 'Direct recipient', 0, 'active', NULL, ?, ?)`).run(NOW, NOW);
	});

	afterEach(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("pins a canonical reconciliation digest vector with domain separation", () => {
		const first = coordinatorEnrollmentDigest("recipient-policy-test-v1", {
			b: [true, null, "x"],
			a: 1,
		});
		const reordered = coordinatorEnrollmentDigest("recipient-policy-test-v1", {
			a: 1,
			b: [true, null, "x"],
		});
		const changed = coordinatorEnrollmentDigest("recipient-policy-test-v1", {
			a: 2,
			b: [true, null, "x"],
		});

		expect(first).toMatch(/^[a-f0-9]{64}$/u);
		// These bytes are persisted evidence; changing this vector requires an explicit DB rekey.
		expect(first).toBe("3ccd3e1ed08f09bd3923eadc07eb9dc45f49284ab51fe49c674a0f46c574c06e");
		expect(reordered).toBe(first);
		expect(changed).not.toBe(first);
		expect(
			coordinatorEnrollmentDigest("coordinator-identity-device-idempotency-v1", {
				groupId: "group-a",
				identityId: "identity-a",
				deviceId: "device-a",
				fingerprint: "fp-a",
			}),
		).toBe("ead3486605d3bfa1e0ad0b991f0294ee08f1fcf24b3b42e0cd7db984766930b5");
		expect(
			coordinatorEnrollmentDigest("recipient-policy-test-b-v1", {
				a: 1,
				b: [true, null, "x"],
			}),
		).not.toBe(first);
	});

	it("waits for recipient-policy publication before applying enrollment writes", async () => {
		const releasePublication = await claimRecipientPolicyPublicationMutation(db);
		let reconciliationSettled = false;
		const reconciliation = reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-after-publication",
					public_key: "pk-after-publication",
					fingerprint: "fp-after-publication",
					identity_id: "identity-direct",
					display_name: "After publication",
					enabled: 1,
					created_at: NOW,
				},
			],
		});
		void reconciliation.then(
			() => {
				reconciliationSettled = true;
			},
			() => {
				reconciliationSettled = true;
			},
		);

		try {
			await Promise.resolve();
			expect(reconciliationSettled).toBe(false);
			expect(
				db
					.prepare(
						"SELECT COUNT(*) FROM identity_devices WHERE device_id = 'device-after-publication'",
					)
					.pluck()
					.get(),
			).toBe(0);
		} finally {
			releasePublication();
			await reconciliation;
		}

		await expect(reconciliation).resolves.toMatchObject({ devicesAdded: 1, issues: [] });
		expect(
			db
				.prepare(
					"SELECT identity_id FROM identity_devices WHERE device_id = 'device-after-publication'",
				)
				.pluck()
				.get(),
		).toBe("identity-direct");
	});

	it("isolates a runtime-invalid enrollment fingerprint and continues valid work", async () => {
		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-invalid-fingerprint",
					public_key: "pk-invalid-fingerprint",
					fingerprint: undefined as unknown as string,
					identity_id: "identity-direct",
					display_name: "Invalid fingerprint",
					enabled: 1,
					created_at: NOW,
				},
				{
					group_id: "group-a",
					device_id: "device-valid",
					public_key: "pk-valid",
					fingerprint: "fp-valid",
					identity_id: "identity-direct",
					display_name: "Valid device",
					enabled: 1,
					created_at: NOW,
				},
			],
		});

		expect(result).toMatchObject({
			devicesAdded: 1,
			issues: [
				{
					kind: "device",
					referenceId: "device-invalid-fingerprint",
					code: "enrollment_invalid",
				},
			],
		});
		expect(db.prepare("SELECT device_id FROM identity_devices").pluck().all()).toEqual([
			"device-valid",
		]);
	});

	it("materializes accepted Team membership and new devices idempotently", async () => {
		const input = {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [
				{
					invite_id: "invite-team",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-team",
					recipient_actor_id: "identity-team",
					recipient_display_name: "Brian Example",
					recipient_device_display_name: "Brian's MacBook",
					bound_device_id: "device-team",
					consumed_at: NOW,
				},
			],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "owner-device",
					public_key: "pk-owner",
					fingerprint: "fp-owner",
					identity_id: null,
					display_name: "Owner laptop",
					enabled: 1,
					created_at: NOW,
				},
				{
					group_id: "group-a",
					device_id: "device-team",
					public_key: "pk-team",
					fingerprint: "fp-team",
					identity_id: "identity-team",
					display_name: "Brian's MacBook",
					enabled: 1,
					created_at: NOW,
				},
				{
					group_id: "group-a",
					device_id: "device-direct-2",
					public_key: "pk-direct",
					fingerprint: "fp-direct",
					identity_id: "identity-direct",
					display_name: "Second laptop",
					enabled: 1,
					created_at: NOW,
				},
			],
		};

		expect(await reconcileCoordinatorEnrollmentSnapshot(db, input)).toEqual({
			devicesAdded: 2,
			membershipsAdded: 1,
			identitiesAdded: 1,
			unchanged: 0,
			issues: [],
		});
		expect(await reconcileCoordinatorEnrollmentSnapshot(db, input)).toEqual({
			devicesAdded: 0,
			membershipsAdded: 0,
			identitiesAdded: 0,
			unchanged: 3,
			issues: [],
		});
		expect(db.prepare("SELECT identity_id FROM identity_devices ORDER BY device_id").all()).toEqual(
			[{ identity_id: "identity-direct" }, { identity_id: "identity-team" }],
		);
		expect(db.prepare("SELECT actor_id FROM sync_peers ORDER BY peer_device_id").all()).toEqual([]);
		expect(
			db.prepare("SELECT display_name FROM actors WHERE actor_id = 'identity-team'").pluck().get(),
		).toBe("Brian Example");
		expect(
			db
				.prepare("SELECT display_name FROM identity_devices WHERE device_id = 'device-team'")
				.pluck()
				.get(),
		).toBe("Brian's MacBook");
		db.prepare(`INSERT INTO project_recipients(
			canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			policy_revision, migration_state, source_fingerprint, idempotency_key, created_at, updated_at
		) VALUES
			('project-a', 'identity', 'identity-direct', 'active', 'test', 'r1', 'user_managed',
			 'project-direct', 'project-direct', ?, ?),
			('project-a', 'team', 'team-a', 'active', 'test', 'r1', 'user_managed',
			 'project-team', 'project-team', ?, ?)`).run(NOW, NOW, NOW, NOW);
		expect(
			deriveRecipientPolicyEffectiveDevicesFromDatabase(db, "project-a").devices.map(
				(device) => device.deviceId,
			),
		).toEqual(["device-direct-2", "device-team"]);
		expect(
			db
				.prepare(
					`SELECT status, provenance FROM policy_team_memberships
					 WHERE team_id = 'team-a' AND identity_id = 'identity-team'`,
				)
				.get(),
		).toEqual({ status: "active", provenance: "coordinator_invite" });
		expect(db.prepare("SELECT COUNT(*) FROM policy_team_device_decisions").pluck().get()).toBe(0);
		expect(
			db
				.prepare("SELECT source_fingerprint FROM policy_teams WHERE team_id = 'team-a'")
				.pluck()
				.get(),
		).toBe("s1");
	});

	it("normalizes a legacy active invite membership on a reviewed Team", async () => {
		db.prepare(
			"UPDATE policy_teams SET device_eligibility_mode = 'reviewed_allowlist' WHERE team_id = 'team-a'",
		).run();
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('identity-team', 'Brian Example', 0, 'active', NULL, ?, ?)`).run(NOW, NOW);
		db.prepare(`INSERT INTO policy_team_memberships(
			team_id, identity_id, role, status, provenance, revision, migration_state,
			idempotency_key, created_at, updated_at
		) VALUES ('team-a', 'identity-team', 'member', 'active', 'coordinator_invite',
			'legacy-r1', 'user_managed', 'legacy-active-membership', ?, ?)`).run(NOW, NOW);

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [
				{
					invite_id: "invite-legacy-active",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-team",
					recipient_actor_id: "identity-team",
					recipient_display_name: "Brian Example",
					recipient_device_display_name: "Brian's MacBook",
					bound_device_id: "device-team",
					consumed_at: NOW,
				},
			],
			enrollments: [],
		});

		expect(result.issues).toEqual([]);
		expect(
			db
				.prepare(
					`SELECT status, provenance FROM policy_team_memberships
					 WHERE team_id = 'team-a' AND identity_id = 'identity-team'`,
				)
				.get(),
		).toEqual({ status: "reviewed_active", provenance: "coordinator_invite" });
	});

	it("reactivates a setup-revoked membership when a new invite is consumed", async () => {
		db.prepare(
			"UPDATE policy_teams SET device_eligibility_mode = 'reviewed_allowlist' WHERE team_id = 'team-a'",
		).run();
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('identity-team', 'Brian Example', 0, 'active', NULL, ?, ?)`).run(NOW, NOW);
		db.prepare(`INSERT INTO policy_team_memberships(
			team_id, identity_id, role, status, provenance, revision, migration_state,
			idempotency_key, created_at, updated_at
		) VALUES ('team-a', 'identity-team', 'member', 'revoked', 'reviewed_team_setup',
			'setup-r1', 'completed', 'setup-revoked-membership', ?, ?)`).run(NOW, NOW);

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [
				{
					invite_id: "invite-revoked",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-team",
					recipient_actor_id: "identity-team",
					recipient_display_name: "Brian Example",
					recipient_device_display_name: "Brian's MacBook",
					bound_device_id: "device-team",
					consumed_at: NOW,
				},
			],
			enrollments: [],
		});

		expect(result.issues).toEqual([]);
		expect(result.membershipsAdded).toBe(1);
		expect(
			db
				.prepare(
					`SELECT status, provenance FROM policy_team_memberships
					 WHERE team_id = 'team-a' AND identity_id = 'identity-team'`,
				)
				.get(),
		).toEqual({ status: "reviewed_active", provenance: "coordinator_invite" });
		expect(
			db
				.prepare("SELECT source_fingerprint FROM policy_teams WHERE team_id = 'team-a'")
				.pluck()
				.get(),
		).toBeNull();
	});

	it("promotes existing setup-owned access without invalidating reviewed readiness", async () => {
		db.prepare(
			"UPDATE policy_teams SET device_eligibility_mode = 'reviewed_allowlist' WHERE team_id = 'team-a'",
		).run();
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('identity-team', 'Brian Example', 0, 'active', NULL, ?, ?)`).run(NOW, NOW);
		db.prepare(`INSERT INTO policy_team_memberships(
			team_id, identity_id, role, status, provenance, revision, migration_state,
			idempotency_key, created_at, updated_at
		) VALUES ('team-a', 'identity-team', 'member', 'active', 'reviewed_active',
			'setup-r1', 'completed', 'setup-membership', ?, ?)`).run(NOW, NOW);
		const enrollment = {
			group_id: "group-a",
			device_id: "device-team",
			public_key: "pk-team",
			fingerprint: "fp-team",
			identity_id: "identity-team",
			display_name: "Brian's MacBook",
			enabled: 1,
			created_at: NOW,
		};
		await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [enrollment],
		});
		db.prepare(`INSERT INTO policy_team_device_decisions(
			team_id, device_id, decision, assignment_version, provenance, revision, created_at, updated_at
		) VALUES ('team-a', 'device-team', 'included', 0, 'coordinator_invite', 'setup-r1', ?, ?)`).run(
			NOW,
			NOW,
		);
		db.prepare(`INSERT INTO project_recipients(
			canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			policy_revision, migration_state, idempotency_key, created_at, updated_at
		 ) VALUES ('team-adopt-project', 'team', 'team-a', 'active', 'test', 'r1', 'native', 'team-adopt', ?, ?)`).run(
			NOW,
			NOW,
		);
		db.prepare(`INSERT INTO recipient_policy_authority_states(
			canonical_project_identity, authority_state, generation, state_changed_at,
			last_attempt_at, created_at, updated_at
		 ) VALUES ('team-adopt-project', 'active', 1, ?, ?, ?, ?)`).run(NOW, NOW, NOW, NOW);

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [
				{
					invite_id: "invite-existing",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-team",
					recipient_actor_id: "identity-team",
					recipient_display_name: "Brian Example",
					recipient_device_display_name: "Brian's MacBook",
					bound_device_id: "device-team",
					consumed_at: NOW,
				},
			],
			enrollments: [enrollment],
		});

		expect(result.issues).toEqual([]);
		expectAdoptedTeamWake(db);
	});

	it("adds reviewed Team invitees without granting their active roster devices", async () => {
		db.prepare(
			"UPDATE policy_teams SET device_eligibility_mode = 'reviewed_allowlist' WHERE team_id = 'team-a'",
		).run();
		const input = {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [
				{
					invite_id: "invite-reviewed",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-reviewed",
					recipient_actor_id: "identity-reviewed",
					recipient_display_name: "Reviewed member",
					bound_device_id: "device-reviewed-a",
					consumed_at: NOW,
				},
				{
					invite_id: "invite-reviewed-no-device",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-reviewed-no-device",
					recipient_actor_id: "identity-reviewed-no-device",
					bound_device_id: "device-not-in-roster",
					consumed_at: NOW,
				},
			],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-reviewed-a",
					public_key: "pk-reviewed-a",
					fingerprint: "fp-reviewed-a",
					identity_id: "identity-reviewed",
					display_name: "Reviewed laptop",
					enabled: 1,
					created_at: NOW,
				},
				{
					group_id: "group-a",
					device_id: "device-reviewed-b",
					public_key: "pk-reviewed-b",
					fingerprint: "fp-reviewed-b",
					identity_id: "identity-reviewed",
					display_name: "Reviewed phone",
					enabled: 1,
					created_at: NOW,
				},
			],
		};

		expect(await reconcileCoordinatorEnrollmentSnapshot(db, input)).toEqual({
			devicesAdded: 2,
			membershipsAdded: 2,
			identitiesAdded: 2,
			unchanged: 0,
			issues: [],
		});
		expect(
			db
				.prepare(
					`SELECT identity_id, status, provenance FROM policy_team_memberships
					 WHERE team_id = 'team-a' ORDER BY identity_id`,
				)
				.all(),
		).toEqual([
			{
				identity_id: "identity-reviewed",
				status: "reviewed_active",
				provenance: "coordinator_invite",
			},
			{
				identity_id: "identity-reviewed-no-device",
				status: "reviewed_active",
				provenance: "coordinator_invite",
			},
		]);
		expect(
			db
				.prepare(
					`SELECT device_id, decision, assignment_version, provenance
					 FROM policy_team_device_decisions ORDER BY device_id`,
				)
				.all(),
		).toEqual([
			{
				device_id: "device-reviewed-a",
				decision: "unresolved",
				assignment_version: 0,
				provenance: "coordinator_invite",
			},
			{
				device_id: "device-reviewed-b",
				decision: "unresolved",
				assignment_version: 0,
				provenance: "coordinator_invite",
			},
		]);
		expect(
			db
				.prepare("SELECT source_fingerprint FROM policy_teams WHERE team_id = 'team-a'")
				.pluck()
				.get(),
		).toBeNull();

		db.prepare(`INSERT INTO project_recipients(
			canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			policy_revision, migration_state, source_fingerprint, idempotency_key, created_at, updated_at
		) VALUES ('project-reviewed', 'team', 'team-a', 'active', 'test', 'r1', 'user_managed',
			'project-reviewed', 'project-reviewed', ?, ?)`).run(NOW, NOW);
		expect(
			deriveRecipientPolicyEffectiveDevicesFromDatabase(db, "project-reviewed").devices,
		).toEqual([]);

		db.prepare(
			`UPDATE policy_team_device_decisions SET decision = 'included'
			 WHERE team_id = 'team-a' AND device_id = 'device-reviewed-a'`,
		).run();
		expect(await reconcileCoordinatorEnrollmentSnapshot(db, input)).toMatchObject({
			devicesAdded: 0,
			membershipsAdded: 0,
			identitiesAdded: 0,
			unchanged: 4,
			issues: [],
		});
		expect(
			db
				.prepare("SELECT decision FROM policy_team_device_decisions ORDER BY device_id")
				.pluck()
				.all(),
		).toEqual(["included", "unresolved"]);
	});

	it("uses legacy Team member and enrolled device fallbacks when names are absent", async () => {
		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [
				{
					invite_id: "invite-legacy-names",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-legacy",
					recipient_actor_id: "identity-legacy",
					bound_device_id: "device-legacy",
					consumed_at: NOW,
				},
			],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-legacy",
					public_key: "pk-legacy",
					fingerprint: "fp-legacy",
					identity_id: "identity-legacy",
					display_name: null,
					enabled: 1,
					created_at: NOW,
				},
			],
		});

		expect(result.issues).toEqual([]);
		expect(
			db
				.prepare("SELECT display_name FROM actors WHERE actor_id = 'identity-legacy'")
				.pluck()
				.get(),
		).toBe("Team member");
		expect(
			db
				.prepare("SELECT display_name FROM identity_devices WHERE device_id = 'device-legacy'")
				.pluck()
				.get(),
		).toBe("Unnamed device");
	});

	it("uses neutral fallbacks when optional presentation names are malformed", async () => {
		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [
				{
					invite_id: "invite-malformed-names",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-malformed-names",
					recipient_actor_id: "identity-malformed-names",
					recipient_display_name: "Brian\u0000",
					recipient_device_display_name: "x".repeat(121),
					bound_device_id: "device-malformed-names",
					consumed_at: NOW,
				},
			],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-malformed-names",
					public_key: "pk-malformed-names",
					fingerprint: "fp-malformed-names",
					identity_id: "identity-malformed-names",
					display_name: "x".repeat(121),
					enabled: 1,
					created_at: NOW,
				},
			],
		});

		expect(result).toMatchObject({ identitiesAdded: 1, membershipsAdded: 1, devicesAdded: 1 });
		expect(result.issues).toEqual([]);
		expect(
			db
				.prepare("SELECT display_name FROM actors WHERE actor_id = 'identity-malformed-names'")
				.pluck()
				.get(),
		).toBe("Team member");
		expect(
			db
				.prepare(
					"SELECT display_name FROM identity_devices WHERE device_id = 'device-malformed-names'",
				)
				.pluck()
				.get(),
		).toBe("Unnamed device");
	});

	it("refreshes coordinator-managed device names without overwriting local names", async () => {
		db.prepare(`INSERT INTO identity_devices(
			device_id, identity_id, display_name, status, provenance, revision, migration_state,
			source_fingerprint, idempotency_key, created_at, updated_at
		) VALUES ('device-local', 'identity-direct', 'My custom name', 'active', 'manual', 'r1',
			'user_managed', 's1', 'local-device', ?, ?)`).run(NOW, NOW);
		const input = {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-coordinator",
					public_key: "pk-coordinator",
					fingerprint: "fp-coordinator",
					identity_id: "identity-direct",
					display_name: "Original name",
					enabled: 1,
					created_at: NOW,
				},
				{
					group_id: "group-a",
					device_id: "device-local",
					public_key: "pk-local",
					fingerprint: "fp-local",
					identity_id: "identity-direct",
					display_name: "Coordinator name",
					enabled: 1,
					created_at: NOW,
				},
			],
		};

		await reconcileCoordinatorEnrollmentSnapshot(db, input);
		input.enrollments[0].display_name = "Renamed device";
		await reconcileCoordinatorEnrollmentSnapshot(db, { ...input, now: LATER });

		expect(db.prepare(DEVICE_NAMES_AND_BINDING_TIMES).all()).toEqual([
			{ device_id: "device-coordinator", display_name: "Renamed device", updated_at: NOW },
			{ device_id: "device-local", display_name: "My custom name", updated_at: NOW },
		]);

		await reconcileCoordinatorEnrollmentSnapshot(db, {
			...input,
			enrollments: input.enrollments.map((enrollment) => ({
				...enrollment,
				display_name: null,
			})),
		});
		expect(
			db.prepare("SELECT device_id, display_name FROM identity_devices ORDER BY device_id").all(),
		).toEqual([
			{ device_id: "device-coordinator", display_name: "Renamed device" },
			{ device_id: "device-local", display_name: "My custom name" },
		]);
	});

	it("preserves an owner-revoked Team membership when the consumed invite is replayed", async () => {
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('identity-team', 'Former member', 0, 'active', NULL, ?, ?)`).run(NOW, NOW);
		db.prepare(`INSERT INTO policy_team_memberships(
			team_id, identity_id, role, status, provenance, revision, migration_state,
			source_fingerprint, idempotency_key, created_at, updated_at
		) VALUES ('team-a', 'identity-team', 'member', 'revoked', 'manual', 'r1',
			'user_managed', 'revoked-source', 'revoked-membership', ?, ?)`).run(NOW, NOW);

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			enrollments: [],
			consumedTeamInvites: [
				{
					invite_id: "invite-replayed",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-team",
					recipient_actor_id: "identity-team",
					bound_device_id: "device-team",
					consumed_at: NOW,
				},
			],
		});

		expect(result.issues).toEqual([
			{
				kind: "team_membership",
				referenceId: "invite-replayed",
				code: "membership_not_active",
			},
		]);
		expect(
			db
				.prepare(
					"SELECT status FROM policy_team_memberships WHERE team_id = 'team-a' AND identity_id = 'identity-team'",
				)
				.pluck()
				.get(),
		).toBe("revoked");
	});

	it("preserves an owner-revoked device when its enrollment is replayed", async () => {
		db.prepare(`INSERT INTO identity_devices(
			device_id, identity_id, display_name, status, provenance, revision, migration_state,
			source_fingerprint, idempotency_key, created_at, updated_at
		) VALUES ('device-revoked', 'identity-direct', 'Revoked device', 'revoked', 'manual', 'r1',
			'user_managed', 'revoked-source', 'revoked-device', ?, ?)`).run(NOW, NOW);

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-revoked",
					public_key: "pk-revoked",
					fingerprint: "fp-revoked",
					identity_id: "identity-direct",
					display_name: "Coordinator name",
					enabled: 1,
					created_at: NOW,
				},
			],
		});

		expect(result.issues).toEqual([
			{ kind: "device", referenceId: "device-revoked", code: "device_identity_conflict" },
		]);
		expect(
			db
				.prepare("SELECT status FROM identity_devices WHERE device_id = 'device-revoked'")
				.pluck()
				.get(),
		).toBe("revoked");
	});

	it("rejects a consumed Team invite bound to a local actor", async () => {
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('identity-local-team', 'Local actor', 1, 'active', NULL, ?, ?)`).run(NOW, NOW);

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			enrollments: [],
			consumedTeamInvites: [
				{
					invite_id: "invite-local-actor",
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-local-team",
					recipient_actor_id: "identity-local-team",
					bound_device_id: "device-local-team",
					consumed_at: NOW,
				},
			],
		});

		expect(result).toEqual({
			devicesAdded: 0,
			membershipsAdded: 0,
			identitiesAdded: 0,
			unchanged: 0,
			issues: [
				{
					kind: "team_membership",
					referenceId: "invite-local-actor",
					code: "identity_not_active",
				},
			],
		});
		expect(
			db
				.prepare(
					"SELECT COUNT(*) FROM policy_team_memberships WHERE team_id = 'team-a' AND identity_id = 'identity-local-team'",
				)
				.pluck()
				.get(),
		).toBe(0);
	});

	it("rejects a coordinator device enrollment bound to a local actor", async () => {
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('identity-local-device', 'Local actor', 1, 'active', NULL, ?, ?)`).run(NOW, NOW);

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			localDeviceId: "device-this-machine",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-local-actor",
					public_key: "pk-local-actor",
					fingerprint: "fp-local-actor",
					identity_id: "identity-local-device",
					display_name: "Foreign device",
					enabled: 1,
					created_at: NOW,
				},
			],
		});

		expect(result).toEqual({
			devicesAdded: 0,
			membershipsAdded: 0,
			identitiesAdded: 0,
			unchanged: 0,
			issues: [
				{
					kind: "device",
					referenceId: "device-local-actor",
					code: "identity_not_active",
				},
			],
		});
		expect(
			db
				.prepare("SELECT COUNT(*) FROM identity_devices WHERE device_id = 'device-local-actor'")
				.pluck()
				.get(),
		).toBe(0);
	});

	it("accepts local and sibling device enrollments after proving the local Identity binding", async () => {
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('identity-local-device', 'Local actor', 1, 'active', NULL, ?, ?)`).run(NOW, NOW);

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			localDeviceId: "device-local-actor",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-local-actor",
					public_key: "pk-local-actor",
					fingerprint: "fp-local-actor",
					identity_id: "identity-local-device",
					display_name: "This device",
					enabled: 1,
					created_at: NOW,
				},
				{
					group_id: "group-a",
					device_id: "device-sibling",
					public_key: "pk-sibling",
					fingerprint: "fp-sibling",
					identity_id: "identity-local-device",
					display_name: "Sibling device",
					enabled: 1,
					created_at: NOW,
				},
			],
		});

		expect(result).toMatchObject({ devicesAdded: 2, issues: [] });
		expect(
			db.prepare("SELECT device_id FROM identity_devices ORDER BY device_id").pluck().all(),
		).toEqual(["device-local-actor", "device-sibling"]);
	});

	it("fails closed on conflicting or inactive owner policy state", async () => {
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('identity-other', 'Other', 0, 'active', NULL, ?, ?)`).run(NOW, NOW);
		db.prepare(`INSERT INTO identity_devices(
			device_id, identity_id, display_name, status, provenance, revision, migration_state,
			source_fingerprint, idempotency_key, created_at, updated_at
		) VALUES ('device-conflict', 'identity-other', 'Other device', 'active', 'test', 'r2',
			'user_managed', 's2', 'i2', ?, ?)`).run(NOW, NOW);
		db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'identity-direct'").run();

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [
				{
					group_id: "group-a",
					device_id: "device-conflict",
					public_key: "pk",
					fingerprint: "fp",
					identity_id: "identity-direct",
					display_name: null,
					enabled: 1,
					created_at: NOW,
				},
			],
		});
		expect(result.issues).toEqual([
			{ kind: "device", referenceId: "device-conflict", code: "identity_not_active" },
		]);
		expect(
			db
				.prepare("SELECT identity_id FROM identity_devices WHERE device_id = 'device-conflict'")
				.pluck()
				.get(),
		).toBe("identity-other");
	});

	it("persists, deduplicates, resolves, and reopens issue lifecycle", async () => {
		const issueEnrollment = {
			group_id: "group-a",
			device_id: "device-conflict",
			public_key: "pk",
			fingerprint: "fp",
			identity_id: "missing-identity",
			display_name: null,
			enabled: 1,
			created_at: NOW,
		};
		const input = {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [issueEnrollment, issueEnrollment],
		};

		expect((await reconcileCoordinatorEnrollmentSnapshot(db, input)).issues).toHaveLength(1);
		expect(
			db
				.prepare("SELECT occurrence_count FROM coordinator_enrollment_reconciliation_issues")
				.pluck()
				.get(),
		).toBe(1);
		await reconcileCoordinatorEnrollmentSnapshot(db, {
			...input,
			now: "2026-07-26T00:01:00.000Z",
		});
		expect(
			db
				.prepare(`SELECT status, first_seen_at, last_seen_at, resolved_at, occurrence_count
				FROM coordinator_enrollment_reconciliation_issues`)
				.get(),
		).toEqual({
			status: "open",
			first_seen_at: NOW,
			last_seen_at: "2026-07-26T00:01:00.000Z",
			resolved_at: null,
			occurrence_count: 2,
		});

		await reconcileCoordinatorEnrollmentSnapshot(db, {
			...input,
			now: "2026-07-26T00:02:00.000Z",
			enrollments: [],
		});
		expect(
			db
				.prepare(`SELECT status, resolved_at FROM coordinator_enrollment_reconciliation_issues`)
				.get(),
		).toEqual({ status: "resolved", resolved_at: "2026-07-26T00:02:00.000Z" });

		await reconcileCoordinatorEnrollmentSnapshot(db, {
			...input,
			now: "2026-07-26T00:03:00.000Z",
		});
		expect(
			db
				.prepare(`SELECT status, first_seen_at, resolved_at, occurrence_count
				FROM coordinator_enrollment_reconciliation_issues`)
				.get(),
		).toEqual({ status: "open", first_seen_at: NOW, resolved_at: null, occurrence_count: 3 });
	});

	it("treats changed codes distinctly and isolates coordinator/group boundaries", async () => {
		const reconcile = (coordinatorId: string, groupId: string, now: string) =>
			reconcileCoordinatorEnrollmentSnapshot(db, {
				coordinatorId,
				groupId,
				now,
				consumedTeamInvites: [],
				enrollments: [
					{
						group_id: groupId,
						device_id: "device-shared",
						public_key: "pk",
						fingerprint: "fp",
						identity_id: "missing-identity",
						display_name: null,
						enabled: 1,
						created_at: now,
					},
				],
			});
		await reconcile("https://coord-a.example.test", "group-a", NOW);
		await reconcile("https://coord-a.example.test", "group-b", "2026-07-26T00:01:00.000Z");
		await reconcile("https://coord-b.example.test", "group-a", "2026-07-26T00:02:00.000Z");
		db.prepare(`INSERT INTO actors(
			actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
		) VALUES ('missing-identity', 'Now active', 0, 'active', NULL, ?, ?)`).run(NOW, NOW);
		db.prepare(`INSERT INTO identity_devices(
			device_id, identity_id, display_name, status, provenance, revision, migration_state,
			source_fingerprint, idempotency_key, created_at, updated_at
		) VALUES ('device-shared', 'identity-direct', 'Existing', 'active', 'manual', 'r1',
			'user_managed', 'source', 'device-shared', ?, ?)`).run(NOW, NOW);
		await reconcile("https://coord-a.example.test", "group-a", "2026-07-26T00:03:00.000Z");

		expect(
			db
				.prepare(`SELECT coordinator_id, group_id, code, status
				FROM coordinator_enrollment_reconciliation_issues
				ORDER BY coordinator_id, group_id, code`)
				.all(),
		).toEqual([
			{
				coordinator_id: "https://coord-a.example.test",
				group_id: "group-a",
				code: "device_identity_conflict",
				status: "open",
			},
			{
				coordinator_id: "https://coord-a.example.test",
				group_id: "group-a",
				code: "identity_not_active",
				status: "resolved",
			},
			{
				coordinator_id: "https://coord-a.example.test",
				group_id: "group-b",
				code: "identity_not_active",
				status: "open",
			},
			{
				coordinator_id: "https://coord-b.example.test",
				group_id: "group-a",
				code: "identity_not_active",
				status: "open",
			},
		]);
	});

	it("rolls policy and lifecycle changes back together", async () => {
		db.prepare(`INSERT INTO coordinator_enrollment_reconciliation_issues(
			coordinator_id, group_id, kind, reference_id, code, status,
			first_seen_at, last_seen_at, occurrence_count, updated_at
		) VALUES ('https://coord.example.test', 'group-a', 'device', 'prior-device',
			'prior_code', 'open', ?, ?, 1, ?)`).run(NOW, NOW, NOW);
		db.exec(`CREATE TRIGGER fail_issue_insert
			BEFORE INSERT ON coordinator_enrollment_reconciliation_issues
			BEGIN SELECT RAISE(ABORT, 'injected issue failure'); END`);

		await expect(
			reconcileCoordinatorEnrollmentSnapshot(db, {
				coordinatorId: "https://coord.example.test",
				groupId: "group-a",
				now: NOW,
				enrollments: [
					{
						group_id: "group-a",
						device_id: "device-issue",
						public_key: "pk-issue",
						fingerprint: "fp-issue",
						identity_id: "missing-identity",
						display_name: null,
						enabled: 1,
						created_at: NOW,
					},
				],
				consumedTeamInvites: [
					{
						invite_id: "invite-rollback",
						group_id: "group-a",
						policy_team_id: "team-a",
						assigned_identity_id: "identity-rollback",
						recipient_actor_id: "identity-rollback",
						bound_device_id: "device-rollback",
						consumed_at: NOW,
					},
				],
			}),
		).rejects.toThrow("injected issue failure");
		expect(
			db.prepare("SELECT COUNT(*) FROM actors WHERE actor_id = 'identity-rollback'").pluck().get(),
		).toBe(0);
		expect(
			db
				.prepare(
					"SELECT COUNT(*) FROM policy_team_memberships WHERE identity_id = 'identity-rollback'",
				)
				.pluck()
				.get(),
		).toBe(0);
		expect(
			db
				.prepare(`SELECT reference_id, status, resolved_at
				FROM coordinator_enrollment_reconciliation_issues`)
				.get(),
		).toEqual({ reference_id: "prior-device", status: "open", resolved_at: null });
	});

	it("hashes invalid remote reference IDs before returning or persisting diagnostics", async () => {
		const unsafeReferenceId = `device-secret\n${"x".repeat(300)}`;

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [
				{
					group_id: "group-a",
					device_id: unsafeReferenceId,
					public_key: "pk",
					fingerprint: "fp",
					identity_id: "identity-direct",
					display_name: null,
					enabled: 1,
					created_at: NOW,
				},
			],
		});

		expect(result.issues).toEqual([
			{
				kind: "device",
				referenceId: expect.stringMatching(/^invalid-reference:[a-f0-9]{64}$/u),
				code: "enrollment_invalid",
			},
		]);
		const persistedReferenceId = db
			.prepare("SELECT reference_id FROM coordinator_enrollment_reconciliation_issues")
			.pluck()
			.get();
		expect(persistedReferenceId).toBe(result.issues[0]?.referenceId);
		expect(String(persistedReferenceId)).not.toContain("secret");
	});

	it("hashes missing runtime reference IDs without rolling back valid enrollment work", async () => {
		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [
				{
					invite_id: undefined as unknown as string,
					group_id: "group-a",
					policy_team_id: "team-a",
					assigned_identity_id: "identity-direct",
					recipient_actor_id: "identity-direct",
					bound_device_id: "device-invalid-invite",
					consumed_at: NOW,
				},
			],
			enrollments: [
				{
					group_id: "group-a",
					device_id: undefined as unknown as string,
					public_key: "pk-invalid",
					fingerprint: "fp-invalid",
					identity_id: "identity-direct",
					display_name: null,
					enabled: 1,
					created_at: NOW,
				},
				{
					group_id: "group-a",
					device_id: "device-valid",
					public_key: "pk-valid",
					fingerprint: "fp-valid",
					identity_id: "identity-direct",
					display_name: "Valid device",
					enabled: 1,
					created_at: NOW,
				},
			],
		});

		expect(result).toMatchObject({
			devicesAdded: 1,
			membershipsAdded: 0,
			issues: [
				{
					kind: "device",
					referenceId: expect.stringMatching(/^invalid-reference:[a-f0-9]{64}$/u),
					code: "enrollment_invalid",
				},
				{
					kind: "team_membership",
					referenceId: expect.stringMatching(/^invalid-reference:[a-f0-9]{64}$/u),
					code: "team_invite_invalid",
				},
			],
		});
		expect(db.prepare("SELECT device_id FROM identity_devices").pluck().all()).toEqual([
			"device-valid",
		]);
		expect(db.prepare("SELECT COUNT(*) FROM policy_team_memberships").pluck().get()).toBe(0);
	});

	it("orders persisted reconciliation issues by locale-independent code units", async () => {
		const enrollment = (deviceId: string) => ({
			group_id: "group-a",
			device_id: deviceId,
			public_key: `pk-${deviceId}`,
			fingerprint: `fp-${deviceId}`,
			identity_id: "identity-missing",
			display_name: null,
			enabled: 1,
			created_at: NOW,
		});

		const result = await reconcileCoordinatorEnrollmentSnapshot(db, {
			coordinatorId: "https://coord.example.test",
			groupId: "group-a",
			now: NOW,
			consumedTeamInvites: [],
			enrollments: [enrollment("ä-device"), enrollment("z-device")],
		});

		expect(result.issues.map((issue) => issue.referenceId)).toEqual(["z-device", "ä-device"]);
	});
});
