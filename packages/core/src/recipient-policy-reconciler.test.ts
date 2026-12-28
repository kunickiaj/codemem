import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import { reconcileCoordinatorEnrollmentSnapshot } from "./coordinator-enrollment-reconciler.js";
import {
	commitDeviceIdentityBindings,
	previewDeviceIdentityBindings,
	wakeRecipientPoliciesForProjectIdentities,
} from "./device-identity-binding.js";
import { assignIdentityDeviceInTransaction } from "./identity-device-assignment.js";
import { removePairingState } from "./pairing-removal.js";
import {
	commitRecipientPolicyEdges,
	previewRecipientPolicyEdges,
} from "./recipient-policy-edges.js";
import {
	assertLegacyShareGrantAllowed,
	RECIPIENT_POLICY_GRANT_REVOKED_CODE,
	type RecipientPolicyBoundaryEnrollment,
	type RecipientPolicyReconcilerEffects,
	reconcileRecipientPolicyProject,
} from "./recipient-policy-reconciler.js";
import {
	getRecipientPolicyAuthorityState,
	listRecipientPolicyDenyOverlays,
	putRecipientPolicyDenyOverlay,
} from "./recipient-policy-reconciliation.js";
import { getCachedScopeAuthorization } from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	refreshFixtureScopeMembershipCache,
} from "./scope-membership-cache-test-fixtures.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { initTestSchema } from "./test-utils.js";

const PROJECT = "https://git.example.invalid/acme/reconciled.git";
const SCOPE = "managed-project-scope";
const BASE_TIME = Date.parse("2026-07-22T10:00:00.000Z");

function insertPolicyGraph(db: InstanceType<typeof Database>): void {
	const now = new Date(BASE_TIME).toISOString();
	db.prepare(
		`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		 VALUES ('identity-a', 'Identity A', 1, 'active', ?, ?)`,
	).run(now, now);
	const insertDevice = db.prepare(
		`INSERT INTO identity_devices(
		 device_id, identity_id, display_name, status, provenance, revision, migration_state,
		 idempotency_key, created_at, updated_at
		 ) VALUES (?, 'identity-a', ?, 'active', 'test', '1', 'native', ?, ?, ?)`,
	);
	insertDevice.run("device-keep", "Keep", "device:keep", now, now);
	insertDevice.run("device-new", "New", "device:new", now, now);
	db.prepare(
		`INSERT INTO project_recipients(
		 canonical_project_identity, recipient_kind, recipient_id, status, provenance,
		 policy_revision, migration_state, idempotency_key, created_at, updated_at
		 ) VALUES (?, 'identity', 'identity-a', 'active', 'test', '1', 'native', 'recipient:a', ?, ?)`,
	).run(PROJECT, now, now);
	db.prepare(
		`INSERT INTO replication_scopes(
		 scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
		 status, created_at, updated_at
		 ) VALUES (?, 'Managed Project', 'managed_project', 'coordinator', 'coord', 'group', 1,
		 'active', ?, ?)`,
	).run(SCOPE, now, now);
	db.prepare(
		`INSERT INTO project_scope_mappings(
		 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
		 ) VALUES (?, ?, ?, 1000, 'test', ?, ?)`,
	).run(PROJECT, PROJECT, SCOPE, now, now);
}

function harness(active: string[]) {
	let tick = 0;
	const members = new Set(active);
	const calls: string[] = [];
	const now = () => new Date(BASE_TIME + tick++ * 1_000).toISOString();
	const effects: RecipientPolicyReconcilerEffects = {
		now,
		snapshot: vi.fn(async () => {
			calls.push("snapshot");
			const deviceIds = [...members].toSorted();
			return {
				authoritative: true,
				scopeId: SCOPE,
				fingerprint: `snapshot:${deviceIds.join(",")}`,
				observedAt: now(),
				memberships: deviceIds.map((deviceId) => ({ deviceId, status: "active" as const })),
			};
		}),
		listBoundaryEnrollments: vi.fn(async () => [
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: true,
			},
			{
				deviceId: "device-new",
				identityId: "identity-a",
				publicKey: "pk-new",
				fingerprint: "fp-new",
				enabled: true,
			},
		]),
		probeCapability: vi.fn(async ({ deviceId }) => {
			calls.push(`probe:${deviceId}`);
			return "supported";
		}),
		revoke: vi.fn(async (input) => {
			calls.push(`revoke:${input.deviceId}`);
			members.delete(input.deviceId);
			return {
				effectId: input.effectId,
				scopeId: input.scopeId,
				deviceId: input.deviceId,
				status: "revoked",
			};
		}),
		grant: vi.fn(async (input) => {
			calls.push(`grant:${input.deviceId}`);
			members.add(input.deviceId);
			return {
				effectId: input.effectId,
				scopeId: input.scopeId,
				deviceId: input.deviceId,
				status: "active",
			};
		}),
		refresh: vi.fn(async () => {
			calls.push("refresh");
		}),
	};
	return { calls, effects, members };
}

function insertActiveAuthority(db: InstanceType<typeof Database>): void {
	const now = new Date(BASE_TIME).toISOString();
	db.prepare(
		`INSERT INTO recipient_policy_authority_states(
		 canonical_project_identity, authority_state, generation, desired_devices_digest,
		 state_changed_at, created_at, updated_at
		 ) VALUES (?, 'active', 1, 'old-desired', ?, ?, ?)`,
	).run(PROJECT, now, now, now);
}

it("preserves a policy wake committed during an active reconciliation", async () => {
	const db = new Database(":memory:");
	try {
		initTestSchema(db);
		insertPolicyGraph(db);
		insertActiveAuthority(db);
		const { effects } = harness(["device-keep", "device-new"]);
		const snapshot = effects.snapshot;
		let woke = false;
		effects.snapshot = async (input) => {
			if (!woke) {
				woke = true;
				wakeRecipientPoliciesForProjectIdentities(
					db,
					[PROJECT],
					new Date(BASE_TIME + 500).toISOString(),
				);
			}
			return snapshot(input);
		};
		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-wake" },
			effects,
		);
		expect(woke).toBe(true);
		expect(
			db
				.prepare(
					"SELECT last_attempt_at FROM recipient_policy_authority_states WHERE canonical_project_identity = ?",
				)
				.pluck()
				.get(PROJECT),
		).toBeNull();
	} finally {
		db.close();
	}
});

it("H12: queues no grant for a device whose binding device removal ended", async () => {
	const db = new Database(":memory:");
	initTestSchema(db);
	insertPolicyGraph(db);
	removePairingState(db, {
		localDeviceId: "device-keep",
		reason: "removed",
		deviceIds: ["device-new"],
	});
	const { effects } = harness(["device-keep"]);
	try {
		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-removed" },
			effects,
		);

		expect(outcome).toMatchObject({ grantedDeviceIds: [], revokedDeviceIds: [] });
		expect(effects.grant).not.toHaveBeenCalled();
	} finally {
		db.close();
	}
});

it("revokes before grants, verifies parity, and activates without a no-op refresh", async () => {
	const db = new Database(":memory:");
	initTestSchema(db);
	insertPolicyGraph(db);
	const { calls, effects } = harness(["device-keep", "device-old"]);
	try {
		const first = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);
		expect(first).toMatchObject({
			status: "parity_pending",
			revokedDeviceIds: ["device-old"],
			grantedDeviceIds: ["device-new"],
			deliveredCopiesMayRemain: true,
		});
		expect(calls).toEqual([
			"snapshot",
			"revoke:device-old",
			"refresh",
			"probe:device-keep",
			"probe:device-new",
			"grant:device-new",
			"refresh",
			"snapshot",
		]);
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("eligible");
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([]);
		vi.mocked(effects.refresh).mockRejectedValue(new Error("unnecessary_refresh_failed"));
		const second = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-b" },
			effects,
		);
		expect(second.status).toBe("active");
		expect(second.revokedDeviceIds).toEqual([]);
		expect(second.grantedDeviceIds).toEqual([]);
		expect(vi.mocked(effects.revoke)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(effects.grant)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(effects.refresh)).toHaveBeenCalledTimes(2);
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("active");
	} finally {
		db.close();
	}
});

it("persists grant refresh recovery before calling the coordinator", async () => {
	const db = new Database(":memory:");
	initTestSchema(db);
	insertPolicyGraph(db);
	const { effects, members } = harness(["device-keep"]);
	vi.mocked(effects.grant).mockImplementation(async (input) => {
		const pendingRefresh = db
			.prepare(
				`SELECT 1 FROM recipient_policy_reconciliation_steps
				 WHERE canonical_project_identity = ? AND step_key GLOB 'refresh:*' AND status = 'pending'`,
			)
			.get(PROJECT);
		expect(pendingRefresh).toBeDefined();
		members.add(input.deviceId);
		return {
			effectId: input.effectId,
			scopeId: input.scopeId,
			deviceId: input.deviceId,
			status: "active",
		};
	});
	try {
		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-grant-recovery" },
			effects,
		);
		expect(outcome.status).toBe("parity_pending");
		expect(effects.refresh).toHaveBeenCalledTimes(1);
	} finally {
		db.close();
	}
});

async function expectLegacyRefreshReplay(db: InstanceType<typeof Database>): Promise<void> {
	const { effects, members } = harness(["device-keep"]);
	const fixedNow = new Date(BASE_TIME + 10_000).toISOString();
	effects.now = () => fixedNow;
	const snapshot = vi.mocked(effects.snapshot).getMockImplementation();
	if (!snapshot) throw new Error("snapshot fixture missing");
	vi.mocked(effects.snapshot).mockImplementation(async (input) => ({
		...(await snapshot(input)),
		observedAt: fixedNow,
	}));
	vi.mocked(effects.refresh).mockRejectedValue(new Error("refresh_failed"));
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: `worker-refresh-${attempt}` },
			effects,
		);
		expect(outcome.safeErrorCode).toBe("recipient_policy_effect_failed");
		expect(
			db
				.prepare(`SELECT COUNT(*) FROM recipient_policy_reconciliation_steps
			WHERE canonical_project_identity = ? AND status IN ('pending', 'running', 'failed')
			AND step_key GLOB 'refresh:*'`)
				.pluck()
				.get(PROJECT),
		).toBe(1);
		if (attempt === 1) {
			members.delete("device-new");
			db.prepare(`UPDATE recipient_policy_reconciliation_steps
				 SET effect_id = 'legacy-snapshot-refresh', payload_digest = 'legacy-snapshot-payload'
				 WHERE canonical_project_identity = ? AND step_key GLOB 'refresh:*' AND status = 'failed'`).run(
				PROJECT,
			);
		}
	}
}

it("grants a rebound device again once this publisher moves it to its entitled Identity", async () => {
	// Arrange: the coordinator rebound device-keep to identity-b, which is also a recipient.
	const db = new Database(":memory:");
	try {
		initTestSchema(db);
		insertPolicyGraph(db);
		const now = new Date(BASE_TIME).toISOString();
		db.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES ('identity-b', 'Identity B', 0, 'active', ?, ?)`,
		).run(now, now);
		db.prepare(
			`INSERT INTO project_recipients(
			 canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			 policy_revision, migration_state, idempotency_key, created_at, updated_at
			 ) VALUES (?, 'identity', 'identity-b', 'active', 'test', '1', 'native', 'recipient:b', ?, ?)`,
		).run(PROJECT, now, now);
		const { effects } = harness(["device-keep", "device-new"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-b",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: true,
			},
			{
				deviceId: "device-new",
				identityId: "identity-a",
				publicKey: "pk-new",
				fingerprint: "fp-new",
				enabled: true,
			},
		]);
		const reconcile = (leaseOwner: string) =>
			reconcileRecipientPolicyProject(
				db,
				{ canonicalProjectIdentity: PROJECT, leaseOwner },
				effects,
			);
		const stale = await reconcile("worker-before-move");
		// Act: the enrollment reconciler adopts the rebind, then the policy wakes.
		db.prepare(
			"UPDATE identity_devices SET identity_id = 'identity-b' WHERE device_id = 'device-keep'",
		).run();
		wakeRecipientPoliciesForProjectIdentities(
			db,
			[PROJECT],
			new Date(BASE_TIME + 600_000).toISOString(),
		);
		const moved = await reconcile("worker-after-move");
		// Assert
		expect(stale).toMatchObject({ revokedDeviceIds: ["device-keep"] });
		expect(moved).toMatchObject({ grantedDeviceIds: ["device-keep"] });
	} finally {
		db.close();
	}
});

describe("recipient-policy reconciler executor", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		insertPolicyGraph(db);
	});

	afterEach(() => db.close());

	it.each([
		["oversized", "x".repeat(257)],
		["format-character", "device-\u200Bbad"],
	])("rejects %s snapshot device IDs before revocation", async (_label, malformedDeviceId) => {
		insertActiveAuthority(db);
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.snapshot).mockResolvedValue({
			authoritative: true,
			scopeId: SCOPE,
			fingerprint: "snapshot:malformed-device",
			observedAt: new Date(BASE_TIME + 1_000).toISOString(),
			memberships: [
				{ deviceId: "device-keep", status: "active" },
				{ deviceId: malformedDeviceId, status: "active" },
			],
		});

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-invalid-snapshot" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_snapshot_invalid",
		});
		expect(effects.revoke).not.toHaveBeenCalled();
		expect(effects.grant).not.toHaveBeenCalled();
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([]);
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("rolled_back");
	});

	it("does not grant a policy device that is not enrolled in the boundary group", async () => {
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: true,
			},
		]);
		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-boundary" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "parity_pending",
			grantedDeviceIds: [],
		});
		expect(effects.grant).not.toHaveBeenCalled();
		expect(vi.mocked(effects.probeCapability).mock.calls.map(([input]) => input.deviceId)).toEqual([
			"device-keep",
		]);
	});

	it("does not grant when the enrollment Identity changes during preflight", async () => {
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments)
			.mockResolvedValueOnce([
				{
					deviceId: "device-keep",
					identityId: "identity-a",
					publicKey: "pk-keep",
					fingerprint: "fp-keep",
					enabled: true,
				},
				{
					deviceId: "device-new",
					identityId: "identity-a",
					publicKey: "pk-new",
					fingerprint: "fp-new",
					enabled: true,
				},
			])
			.mockResolvedValueOnce([
				{
					deviceId: "device-keep",
					identityId: "identity-a",
					publicKey: "pk-keep",
					fingerprint: "fp-keep",
					enabled: true,
				},
				{
					deviceId: "device-new",
					identityId: "identity-other",
					publicKey: "pk-new-other",
					fingerprint: "fp-new-other",
					enabled: true,
				},
			]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-identity-race" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "stale",
			safeErrorCode: "recipient_policy_generation_stale",
			grantedDeviceIds: [],
		});
		expect(effects.grant).not.toHaveBeenCalled();
	});

	it("does not grant when the enrollment becomes disabled during preflight", async () => {
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments)
			.mockResolvedValueOnce([
				{
					deviceId: "device-keep",
					identityId: "identity-a",
					publicKey: "pk-keep",
					fingerprint: "fp-keep",
					enabled: true,
				},
				{
					deviceId: "device-new",
					identityId: "identity-a",
					publicKey: "pk-new",
					fingerprint: "fp-new",
					enabled: true,
				},
			])
			.mockResolvedValueOnce([
				{
					deviceId: "device-keep",
					identityId: "identity-a",
					publicKey: "pk-keep",
					fingerprint: "fp-keep",
					enabled: true,
				},
				{
					deviceId: "device-new",
					identityId: null,
					publicKey: "pk-new",
					fingerprint: "fp-new",
					enabled: false,
				},
			]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-enrollment-race" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "stale",
			safeErrorCode: "recipient_policy_generation_stale",
			grantedDeviceIds: [],
		});
		expect(effects.grant).not.toHaveBeenCalled();
	});

	it("revokes a new grant immediately when its enrollment Identity changes", async () => {
		const { effects } = harness(["device-keep"]);
		const matching = [
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: true,
			},
			{
				deviceId: "device-new",
				identityId: "identity-a",
				publicKey: "pk-new",
				fingerprint: "fp-new",
				enabled: true,
			},
		];
		vi.mocked(effects.listBoundaryEnrollments)
			.mockResolvedValueOnce(matching)
			.mockResolvedValueOnce(matching)
			.mockResolvedValue([
				{
					deviceId: "device-keep",
					identityId: "identity-a",
					publicKey: "pk-keep",
					fingerprint: "fp-keep",
					enabled: true,
				},
				{
					deviceId: "device-new",
					identityId: "identity-other",
					publicKey: "pk-new-other",
					fingerprint: "fp-new-other",
					enabled: true,
				},
			]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-post-grant-identity-race" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "stale",
			safeErrorCode: "recipient_policy_generation_stale",
			grantedDeviceIds: ["device-new"],
			revokedDeviceIds: ["device-new"],
		});
		expect(effects.grant).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "device-new" }));
		expect(effects.revoke).toHaveBeenCalledWith(
			expect.objectContaining({ deviceId: "device-new" }),
		);
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
			expect.objectContaining({
				deviceId: "device-new",
				reasonCode: "enrollment_identity_conflict",
			}),
		]);
	});

	it("revokes a new grant immediately when its enrollment becomes disabled", async () => {
		const { effects } = harness(["device-keep"]);
		const matching = [
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: true,
			},
			{
				deviceId: "device-new",
				identityId: "identity-a",
				publicKey: "pk-new",
				fingerprint: "fp-new",
				enabled: true,
			},
		];
		vi.mocked(effects.listBoundaryEnrollments)
			.mockResolvedValueOnce(matching)
			.mockResolvedValueOnce(matching)
			.mockResolvedValue([
				{
					deviceId: "device-keep",
					identityId: "identity-a",
					publicKey: "pk-keep",
					fingerprint: "fp-keep",
					enabled: true,
				},
				{
					deviceId: "device-new",
					identityId: null,
					publicKey: "pk-new",
					fingerprint: "fp-new",
					enabled: false,
				},
			]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-post-grant-race" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "stale",
			safeErrorCode: "recipient_policy_generation_stale",
			grantedDeviceIds: ["device-new"],
			revokedDeviceIds: ["device-new"],
		});
		expect(effects.grant).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "device-new" }));
		expect(effects.revoke).toHaveBeenCalledWith(
			expect.objectContaining({ deviceId: "device-new" }),
		);
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
			expect.objectContaining({
				deviceId: "device-new",
				reasonCode: "enrollment_disabled",
			}),
		]);
	});

	it("revokes a current device whose boundary enrollment changed Identity", async () => {
		db.prepare(
			"UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'",
		).run();
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-other",
				publicKey: "key-device-keep-other",
				fingerprint: "fingerprint-device-keep-other",
				enabled: true,
			},
		]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-enrollment-conflict" },
			effects,
		);

		expect(outcome).toMatchObject({
			revokedDeviceIds: ["device-keep"],
			grantedDeviceIds: [],
		});
		expect(effects.revoke).toHaveBeenCalledWith(
			expect.objectContaining({ scopeId: SCOPE, deviceId: "device-keep" }),
		);
		expect(effects.grant).not.toHaveBeenCalled();
	});

	it("revokes an explicitly disabled current member without mutating global owner policy", async () => {
		db.prepare(
			"UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'",
		).run();
		const { effects, members } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: null,
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: false,
			},
		]);
		vi.mocked(effects.revoke).mockImplementation(async (input) => {
			expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
				expect.objectContaining({
					scopeId: SCOPE,
					deviceId: "device-keep",
					reasonCode: "enrollment_disabled",
				}),
			]);
			members.delete(input.deviceId);
			return {
				effectId: input.effectId,
				scopeId: input.scopeId,
				deviceId: input.deviceId,
				status: "revoked",
			};
		});

		const first = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-disabled-first" },
			effects,
		);
		const second = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-disabled-second" },
			effects,
		);

		expect(first).toMatchObject({ status: "parity_pending", revokedDeviceIds: ["device-keep"] });
		expect(second).toMatchObject({ status: "active", revokedDeviceIds: [] });
		expect(effects.revoke).toHaveBeenCalledTimes(1);
		expect(
			db.prepare("SELECT status FROM identity_devices WHERE device_id = 'device-keep'").get(),
		).toEqual({ status: "active" });
	});

	it("stages every disabled-member deny overlay before the first revoke", async () => {
		const { effects } = harness(["device-keep", "device-new"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: null,
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: false,
			},
			{
				deviceId: "device-new",
				identityId: null,
				publicKey: "pk-new",
				fingerprint: "fp-new",
				enabled: false,
			},
		]);
		vi.mocked(effects.revoke).mockImplementation(async () => {
			expect(
				listRecipientPolicyDenyOverlays(db, PROJECT)
					.map(({ deviceId }) => deviceId)
					.toSorted(),
			).toEqual(["device-keep", "device-new"]);
			throw new Error("coordinator_unavailable");
		});

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-disabled-failure" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_effect_failed",
		});
		expect(effects.revoke).toHaveBeenCalledTimes(1);
		expect(
			listRecipientPolicyDenyOverlays(db, PROJECT)
				.map(({ deviceId }) => deviceId)
				.toSorted(),
		).toEqual(["device-keep", "device-new"]);
	});

	it("leaves the same device active in another managed Project group", async () => {
		db.prepare(
			"UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'",
		).run();
		const otherProject = "https://git.example.invalid/acme/other.git";
		const otherScope = "managed-project-scope-other";
		const now = new Date(BASE_TIME).toISOString();
		db.prepare(
			`INSERT INTO project_recipients(
			 canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			 policy_revision, migration_state, idempotency_key, created_at, updated_at
			 ) VALUES (?, 'identity', 'identity-a', 'active', 'test', '1', 'native', 'recipient:other', ?, ?)`,
		).run(otherProject, now, now);
		db.prepare(
			`INSERT INTO replication_scopes(
			 scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
			 status, created_at, updated_at
			 ) VALUES (?, 'Other Project', 'managed_project', 'coordinator', 'coord', 'group-other', 1,
			 'active', ?, ?)`,
		).run(otherScope, now, now);
		db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, ?, 1000, 'test', ?, ?)`,
		).run(otherProject, otherProject, otherScope, now, now);
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.snapshot).mockImplementation(async () => ({
			authoritative: true,
			scopeId: otherScope,
			fingerprint: "snapshot:other:device-keep",
			observedAt: effects.now(),
			memberships: [{ deviceId: "device-keep", status: "active" }],
		}));
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: true,
			},
		]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: otherProject, leaseOwner: "worker-other-group" },
			effects,
		);

		expect(outcome.revokedDeviceIds).toEqual([]);
		expect(effects.revoke).not.toHaveBeenCalled();
	});

	it("does not revoke a current policy device merely omitted from boundary enrollments", async () => {
		db.prepare(
			"UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'",
		).run();
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-enrollment-omission" },
			effects,
		);

		expect(outcome.revokedDeviceIds).toEqual([]);
		expect(effects.revoke).not.toHaveBeenCalled();
	});

	it("does not treat an enabled enrollment without an Identity as a revocation signal", async () => {
		db.prepare(
			"UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'",
		).run();
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: null,
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: true,
			},
		]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-null-identity" },
			effects,
		);

		expect(outcome.revokedDeviceIds).toEqual([]);
		expect(effects.revoke).not.toHaveBeenCalled();
	});

	it("blocks legacy grants when active authority excludes a policy-desired device", () => {
		insertActiveAuthority(db);

		expect(() =>
			assertLegacyShareGrantAllowed(db, {
				canonicalProjectIdentity: PROJECT,
				deviceId: "device-keep",
			}),
		).toThrow("recipient_policy_legacy_grant_blocked");
	});

	it("allows legacy retries while active authority still matches policy", async () => {
		const { effects } = harness(["device-keep", "device-new"]);
		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-activate-1" },
			effects,
		);
		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-activate-2" },
			effects,
		);

		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("active");
		expect(() =>
			assertLegacyShareGrantAllowed(db, {
				canonicalProjectIdentity: PROJECT,
				deviceId: "device-keep",
			}),
		).not.toThrow();
	});

	it("revokes owner-policy removals when the boundary enrollment read fails", async () => {
		const { effects } = harness(["device-keep", "device-old"]);
		vi.mocked(effects.listBoundaryEnrollments).mockRejectedValue(
			new Error("recipient_policy_snapshot_not_fresh"),
		);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-revoke" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "waiting",
			safeErrorCode: "recipient_policy_snapshot_not_fresh",
			revokedDeviceIds: ["device-old"],
			grantedDeviceIds: [],
		});
		expect(effects.revoke).toHaveBeenCalledWith(
			expect.objectContaining({ scopeId: SCOPE, deviceId: "device-old" }),
		);
		expect(effects.refresh).toHaveBeenCalledWith({
			canonicalProjectIdentity: PROJECT,
			scopeId: SCOPE,
		});
		expect(effects.grant).not.toHaveBeenCalled();
	});

	it("revokes removals before rejecting an unsupported grant candidate", async () => {
		const { effects } = harness(["device-keep", "device-old"]);
		insertActiveAuthority(db);
		vi.mocked(effects.probeCapability).mockImplementation(async ({ deviceId }) =>
			deviceId === "device-new" ? "unsupported" : "supported",
		);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_capability_unsupported",
			revokedDeviceIds: ["device-old"],
		});
		expect(effects.revoke).toHaveBeenCalledWith(
			expect.objectContaining({ deviceId: "device-old" }),
		);
		expect(effects.grant).not.toHaveBeenCalled();
		expect(effects.refresh).toHaveBeenCalledWith({
			canonicalProjectIdentity: PROJECT,
			scopeId: SCOPE,
		});
		expect(vi.mocked(effects.probeCapability).mock.calls.map(([input]) => input.deviceId)).toEqual([
			"device-keep",
			"device-new",
		]);
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
			expect.objectContaining({ scopeId: SCOPE, deviceId: "device-old" }),
		]);
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("rolled_back");
		expect(() =>
			assertLegacyShareGrantAllowed(db, {
				canonicalProjectIdentity: PROJECT,
				deviceId: "device-old",
			}),
		).toThrow("recipient_policy_legacy_grant_blocked");
	});

	it("refreshes disabled-member revocations before unsupported capability returns", async () => {
		const { calls, effects } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: null,
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: false,
			},
			{
				deviceId: "device-new",
				identityId: "identity-a",
				publicKey: "pk-new",
				fingerprint: "fp-new",
				enabled: true,
			},
		]);
		vi.mocked(effects.probeCapability).mockImplementation(async ({ deviceId }) => {
			calls.push(`probe:${deviceId}`);
			return "unsupported";
		});

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-disabled-unsupported" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_capability_unsupported",
			revokedDeviceIds: ["device-keep"],
		});
		expect(calls.indexOf("refresh")).toBeGreaterThan(calls.indexOf("revoke:device-keep"));
		expect(calls.indexOf("refresh")).toBeLessThan(calls.indexOf("probe:device-new"));
		expect(effects.grant).not.toHaveBeenCalled();
	});

	it("retries a failed revocation refresh without repeating the completed revoke", async () => {
		insertActiveAuthority(db);
		const { calls, effects } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: false,
			},
			{
				deviceId: "device-new",
				identityId: "identity-a",
				publicKey: "pk-new",
				fingerprint: "fp-new",
				enabled: true,
			},
		]);
		vi.mocked(effects.probeCapability).mockImplementation(async ({ deviceId }) => {
			calls.push(`probe:${deviceId}`);
			return "unsupported";
		});
		vi.mocked(effects.refresh)
			.mockImplementationOnce(async () => {
				calls.push("refresh");
				throw new Error("refresh_failed");
			})
			.mockImplementation(async () => {
				calls.push("refresh");
			});

		const failed = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-refresh-failed" },
			effects,
		);
		const refreshGenerations = db
			.prepare(
				`SELECT DISTINCT generation FROM recipient_policy_reconciliation_steps
				 WHERE step_key LIKE 'revoke-enrollment-disabled:%'
				 OR step_key LIKE 'refresh-after-revocations-v2:%'
				 ORDER BY generation`,
			)
			.all();
		const retried = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-refresh-retry" },
			effects,
		);

		expect(failed.safeErrorCode).toBe("recipient_policy_effect_failed");
		expect(failed.revokedDeviceIds).toEqual(["device-keep"]);
		expect(retried.safeErrorCode).toBe("recipient_policy_capability_unsupported");
		expect(refreshGenerations).toEqual([{ generation: 1 }]);
		expect(
			db
				.prepare(
					`SELECT DISTINCT generation FROM recipient_policy_reconciliation_steps
					 WHERE step_key LIKE 'revoke-enrollment-disabled:%'
					 OR step_key LIKE 'refresh-after-revocations-v2:%'
					 ORDER BY generation`,
				)
				.all(),
		).toEqual([{ generation: 1 }]);
		expect(effects.revoke).toHaveBeenCalledTimes(1);
		expect(effects.refresh).toHaveBeenCalledTimes(2);
		expect(calls.lastIndexOf("refresh")).toBeLessThan(calls.lastIndexOf("probe:device-new"));
	});

	it("replays a pending refresh through the current boundary after a scope remap", async () => {
		db.prepare(
			"UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'",
		).run();
		const { effects, members } = harness(["device-keep"]);
		let currentScopeId = SCOPE;
		vi.mocked(effects.snapshot).mockImplementation(async () => {
			const deviceIds = [...members].toSorted();
			return {
				authoritative: true,
				scopeId: currentScopeId,
				fingerprint: `snapshot:${deviceIds.join(",")}`,
				observedAt: effects.now(),
				memberships: deviceIds.map((deviceId) => ({ deviceId, status: "active" as const })),
			};
		});
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: false,
			},
		]);
		vi.mocked(effects.refresh)
			.mockRejectedValueOnce(new Error("refresh_failed"))
			.mockResolvedValueOnce(undefined)
			.mockRejectedValue(new Error("redundant_refresh"));

		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-old-scope" },
			effects,
		);
		currentScopeId = "managed-project-scope-remapped";
		const now = effects.now();
		db.prepare(
			`INSERT INTO replication_scopes(
			 scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
			 status, created_at, updated_at
			 ) VALUES (?, 'Remapped Project', 'managed_project', 'coordinator', 'coord', 'group-remapped', 1,
			 'active', ?, ?)`,
		).run(currentScopeId, now, now);
		db.prepare("UPDATE project_scope_mappings SET scope_id = ? WHERE workspace_identity = ?").run(
			currentScopeId,
			PROJECT,
		);

		const retried = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-remapped-scope" },
			effects,
		);

		expect(retried.safeErrorCode).toBeNull();
		expect(vi.mocked(effects.refresh).mock.calls.map(([input]) => input.scopeId)).toEqual([
			SCOPE,
			currentScopeId,
		]);
	});

	it("stages new revocations before retrying an older failed refresh", async () => {
		db.prepare(
			"UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'",
		).run();
		const { effects, members } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: false,
			},
		]);
		vi.mocked(effects.refresh).mockRejectedValue(new Error("refresh_failed"));

		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-old-refresh" },
			effects,
		);
		members.add("device-old");
		const retried = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-new-revoke" },
			effects,
		);

		expect(retried.safeErrorCode).toBe("recipient_policy_effect_failed");
		expect(vi.mocked(effects.revoke).mock.calls.map(([input]) => input.deviceId)).toEqual([
			"device-keep",
			"device-old",
		]);
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
			expect.objectContaining({ deviceId: "device-keep" }),
			expect.objectContaining({ deviceId: "device-old" }),
		]);
	});

	it("retries an incomplete ordinary refresh without creating another step", () =>
		expectLegacyRefreshReplay(db));

	it("retries an incomplete ordinary refresh through a remapped boundary", async () => {
		const { effects, members } = harness(["device-keep"]);
		let currentScopeId = SCOPE;
		vi.mocked(effects.snapshot).mockImplementation(async () => {
			const deviceIds = [...members].toSorted();
			return {
				authoritative: true,
				scopeId: currentScopeId,
				fingerprint: `snapshot:${deviceIds.join(",")}`,
				observedAt: effects.now(),
				memberships: deviceIds.map((deviceId) => ({ deviceId, status: "active" as const })),
			};
		});
		vi.mocked(effects.refresh)
			.mockRejectedValueOnce(new Error("refresh_failed"))
			.mockResolvedValueOnce(undefined)
			.mockRejectedValue(new Error("redundant_refresh"));

		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-old-ordinary-scope" },
			effects,
		);
		db.prepare(
			`UPDATE recipient_policy_reconciliation_steps
			 SET effect_id = 'legacy-refresh-effect', payload_digest = 'legacy-refresh-payload'
			 WHERE canonical_project_identity = ? AND step_key GLOB 'refresh:*'
			 AND status = 'failed'`,
		).run(PROJECT);
		currentScopeId = "managed-project-scope-ordinary-remapped";
		const now = effects.now();
		db.prepare(
			`INSERT INTO replication_scopes(
			 scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
			 status, created_at, updated_at
			 ) VALUES (?, 'Remapped Project', 'managed_project', 'coordinator', 'coord',
			 'group-ordinary-remapped', 1, 'active', ?, ?)`,
		).run(currentScopeId, now, now);
		db.prepare("UPDATE project_scope_mappings SET scope_id = ? WHERE workspace_identity = ?").run(
			currentScopeId,
			PROJECT,
		);

		const retried = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-remapped-ordinary-scope" },
			effects,
		);

		expect(retried.safeErrorCode).toBeNull();
		expect(vi.mocked(effects.refresh).mock.calls.map(([input]) => input.scopeId)).toEqual([
			SCOPE,
			currentScopeId,
		]);
	});

	it("continues policy revokes and stages enrollment denials after a refresh failure", async () => {
		const { effects } = harness(["device-keep", "device-old-a", "device-old-b"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: false,
			},
			{
				deviceId: "device-new",
				identityId: "identity-a",
				publicKey: "pk-new",
				fingerprint: "fp-new",
				enabled: true,
			},
		]);
		vi.mocked(effects.refresh)
			.mockRejectedValueOnce(new Error("refresh_failed"))
			.mockResolvedValue(undefined);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-refresh-denials" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_effect_failed",
			revokedDeviceIds: ["device-old-a", "device-old-b"],
		});
		expect(vi.mocked(effects.revoke).mock.calls.map(([input]) => input.deviceId)).toEqual([
			"device-old-a",
			"device-old-b",
		]);
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ deviceId: "device-old-a", reasonCode: "pending_revoke" }),
				expect.objectContaining({ deviceId: "device-old-b", reasonCode: "pending_revoke" }),
				expect.objectContaining({ deviceId: "device-keep", reasonCode: "enrollment_disabled" }),
			]),
		);
		expect(effects.grant).not.toHaveBeenCalled();
	});

	it("refreshes each distinct enrollment revocation reason for the same snapshot", async () => {
		db.prepare(
			"UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'",
		).run();
		const { effects, members } = harness(["device-keep"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-b",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: true,
			},
		]);

		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-conflict" },
			effects,
		);
		members.add("device-keep");
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: false,
			},
		]);

		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-disabled" },
			effects,
		);

		expect(effects.revoke).toHaveBeenCalledTimes(2);
		expect(effects.refresh).toHaveBeenCalledTimes(2);
	});

	it("retries a failed coordinator mutation with the same deterministic effect identity", async () => {
		const { effects, members } = harness(["device-keep"]);
		const effectIds: string[] = [];
		let fail = true;
		vi.mocked(effects.grant).mockImplementation(async (input) => {
			effectIds.push(input.effectId);
			if (fail) {
				fail = false;
				throw new Error("response_lost");
			}
			members.add(input.deviceId);
			return {
				effectId: input.effectId,
				scopeId: input.scopeId,
				deviceId: input.deviceId,
				status: "active",
			};
		});

		const failed = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);
		const retried = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-b" },
			effects,
		);

		expect(failed.safeErrorCode).toBe("recipient_policy_effect_failed");
		expect(retried.safeErrorCode).toBeNull();
		expect(retried.status).toBe("parity_pending");
		expect(effectIds).toHaveLength(2);
		expect(effectIds[0]).toBe(effectIds[1]);
	});

	it("waits without mutations when a capability is undetermined", async () => {
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.probeCapability).mockResolvedValue("undetermined");

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "waiting",
			safeErrorCode: "recipient_policy_capability_undetermined",
		});
		expect(effects.revoke).not.toHaveBeenCalled();
		expect(effects.grant).not.toHaveBeenCalled();
	});

	it.each(["unsupported", "undetermined"] as const)(
		"bounds failed capability steps across repeated %s preflights",
		async (capability) => {
			const { effects } = harness(["device-keep"]);
			vi.mocked(effects.probeCapability).mockResolvedValue(capability);
			const at = new Date(BASE_TIME).toISOString();
			const insert = db.prepare(
				`INSERT INTO recipient_policy_reconciliation_steps(
			 canonical_project_identity, generation, step_key, effect_id, payload_digest,
			 status, created_at, updated_at
			 ) VALUES (?, 1, ?, ?, 'payload', ?, ?, ?)`,
			);
			insert.run(PROJECT, "capability:stale:device-a", "stale-pending", "pending", at, at);
			insert.run(PROJECT, "capability:stale:device-b", "stale-running", "running", at, at);

			for (let pass = 1; pass <= 3; pass += 1) {
				const outcome = await reconcileRecipientPolicyProject(
					db,
					{ canonicalProjectIdentity: PROJECT, leaseOwner: `worker-${pass}` },
					effects,
				);

				expect(outcome.safeErrorCode).toBe(`recipient_policy_capability_${capability}`);
				expect(
					db
						.prepare(
							`SELECT COUNT(*) FROM recipient_policy_reconciliation_steps
							 WHERE canonical_project_identity = ?
							 AND status IN ('pending', 'running', 'failed')
							 AND step_key GLOB 'capability:*'`,
						)
						.pluck()
						.get(PROJECT),
				).toBe(2);
			}
		},
	);

	it("preserves active authority while capability evidence is undetermined", async () => {
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.probeCapability).mockResolvedValue("undetermined");
		insertActiveAuthority(db);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome.safeErrorCode).toBe("recipient_policy_capability_undetermined");
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("active");
	});

	it("does not rewrite lease loss during capability preflight as undetermined", async () => {
		const { effects } = harness(["device-keep", "device-new"]);
		insertActiveAuthority(db);
		const at = new Date(BASE_TIME).toISOString();
		db.prepare(
			`INSERT INTO recipient_policy_reconciliation_steps(
			 canonical_project_identity, generation, step_key, effect_id, payload_digest,
			 status, created_at, updated_at
			 ) VALUES (?, 1, 'capability:replacement-pass:device-new', 'replacement-running',
			 'payload', 'running', ?, ?)`,
		).run(PROJECT, at, at);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{
				canonicalProjectIdentity: PROJECT,
				leaseOwner: "worker-expired",
				leaseDurationMs: 1,
			},
			effects,
		);

		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_lease_lost",
		});
		expect(effects.probeCapability).not.toHaveBeenCalled();
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("rolled_back");
		expect(
			db
				.prepare(
					`SELECT COUNT(*) FROM recipient_policy_reconciliation_steps
					 WHERE canonical_project_identity = ?
					 AND step_key = 'capability:replacement-pass:device-new'`,
				)
				.pluck()
				.get(PROJECT),
		).toBe(1);
	});

	it("does not rewrite capability effect failures as undetermined", async () => {
		const { effects } = harness(["device-keep", "device-new"]);
		vi.mocked(effects.probeCapability).mockRejectedValue(new Error("network_failed"));

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-failed-probe" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_effect_failed",
		});
	});

	it("preserves active authority while the coordinator snapshot is not fresh", async () => {
		const { effects } = harness(["device-keep", "device-new"]);
		vi.mocked(effects.snapshot).mockResolvedValue({
			authoritative: true,
			scopeId: SCOPE,
			fingerprint: "snapshot:stale",
			observedAt: new Date(BASE_TIME - 1_000).toISOString(),
			memberships: [],
		});
		insertActiveAuthority(db);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome.safeErrorCode).toBe("recipient_policy_snapshot_not_fresh");
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("active");
	});

	it("keeps a deny overlay until a fresh snapshot actually proves revocation", async () => {
		const { effects } = harness(["device-keep", "device-old"]);
		vi.mocked(effects.revoke).mockImplementation(async (input) => ({
			effectId: input.effectId,
			scopeId: input.scopeId,
			deviceId: input.deviceId,
			status: "revoked",
		}));

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "waiting",
			safeErrorCode: "recipient_policy_parity_incomplete",
		});
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
			expect.objectContaining({ deviceId: "device-old" }),
		]);
	});

	it("preserves active authority while fresh parity remains incomplete", async () => {
		const { effects } = harness(["device-keep", "device-old"]);
		vi.mocked(effects.revoke).mockImplementation(async (input) => ({
			effectId: input.effectId,
			scopeId: input.scopeId,
			deviceId: input.deviceId,
			status: "revoked",
		}));
		insertActiveAuthority(db);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome.safeErrorCode).toBe("recipient_policy_parity_incomplete");
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("active");
	});

	it("re-grants stale active membership and withholds authority until its epoch is current", async () => {
		const { effects } = harness(["device-keep", "device-new"]);
		vi.mocked(effects.snapshot).mockImplementation(async () => ({
			authoritative: true,
			scopeId: SCOPE,
			scopeMembershipEpoch: 2,
			fingerprint: "snapshot:stale-active-device-new",
			observedAt: effects.now(),
			memberships: [
				{ deviceId: "device-keep", status: "active", membershipEpoch: 2 },
				{ deviceId: "device-new", status: "active", membershipEpoch: 1 },
			],
		}));

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(effects.grant).toHaveBeenCalledWith(
			expect.objectContaining({ scopeId: SCOPE, deviceId: "device-new" }),
		);
		expect(outcome).toMatchObject({
			status: "waiting",
			safeErrorCode: "recipient_policy_parity_incomplete",
			grantedDeviceIds: ["device-new"],
		});
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).not.toBe("active");
	});

	it("clears an abandoned deny overlay after a re-desired device is freshly verified active", async () => {
		putRecipientPolicyDenyOverlay(db, {
			canonicalProjectIdentity: PROJECT,
			scopeId: SCOPE,
			deviceId: "device-new",
			generation: 1,
			reasonCode: "pending_revoke",
			now: new Date(BASE_TIME).toISOString(),
		});
		const { effects } = harness(["device-keep", "device-new"]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome.status).toBe("parity_pending");
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([]);
	});

	it("clears a freshly active re-enabled device overlay before capability preflight", async () => {
		insertActiveAuthority(db);
		putRecipientPolicyDenyOverlay(db, {
			canonicalProjectIdentity: PROJECT,
			scopeId: SCOPE,
			deviceId: "device-new",
			generation: 2,
			reasonCode: "enrollment_disabled",
			now: new Date(BASE_TIME).toISOString(),
		});
		const { effects } = harness(["device-keep", "device-new"]);
		vi.mocked(effects.snapshot).mockResolvedValue({
			authoritative: true,
			scopeId: SCOPE,
			scopeMembershipEpoch: 3,
			fingerprint: "snapshot:reenabled-epoch-3",
			observedAt: new Date(BASE_TIME + 10_000).toISOString(),
			memberships: ["device-keep", "device-new"].map((deviceId) => ({
				deviceId,
				status: "active" as const,
				membershipEpoch: 3,
			})),
		});
		vi.mocked(effects.probeCapability).mockResolvedValue("undetermined");

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "waiting",
			safeErrorCode: "recipient_policy_capability_undetermined",
		});
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([]);
		expect(effects.grant).not.toHaveBeenCalled();
		expect(effects.revoke).not.toHaveBeenCalled();
	});

	it("keeps a deny overlay when active membership lacks matching enabled enrollment proof", async () => {
		insertActiveAuthority(db);
		putRecipientPolicyDenyOverlay(db, {
			canonicalProjectIdentity: PROJECT,
			scopeId: SCOPE,
			deviceId: "device-new",
			generation: 2,
			reasonCode: "enrollment_disabled",
			now: new Date(BASE_TIME).toISOString(),
		});
		const { effects } = harness(["device-keep", "device-new"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: true,
			},
		]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "waiting",
			safeErrorCode: "recipient_policy_parity_incomplete",
		});
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
			expect.objectContaining({ deviceId: "device-new", scopeId: SCOPE }),
		]);
	});

	it("keeps a deny overlay when matching enrollment remains disabled", async () => {
		insertActiveAuthority(db);
		putRecipientPolicyDenyOverlay(db, {
			canonicalProjectIdentity: PROJECT,
			scopeId: SCOPE,
			deviceId: "device-new",
			generation: 2,
			reasonCode: "enrollment_disabled",
			now: new Date(BASE_TIME).toISOString(),
		});
		const { effects } = harness(["device-keep", "device-new"]);
		vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue([
			{
				deviceId: "device-keep",
				identityId: "identity-a",
				publicKey: "pk-keep",
				fingerprint: "fp-keep",
				enabled: true,
			},
			{
				deviceId: "device-new",
				identityId: "identity-a",
				publicKey: "pk-new",
				fingerprint: "fp-new",
				enabled: false,
			},
		]);
		vi.mocked(effects.probeCapability).mockResolvedValue("undetermined");

		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
			expect.objectContaining({ deviceId: "device-new", scopeId: SCOPE }),
		]);
	});

	it("keeps a deny overlay without fresh active membership proof", async () => {
		insertActiveAuthority(db);
		putRecipientPolicyDenyOverlay(db, {
			canonicalProjectIdentity: PROJECT,
			scopeId: SCOPE,
			deviceId: "device-new",
			generation: 2,
			reasonCode: "enrollment_disabled",
			now: new Date(BASE_TIME).toISOString(),
		});
		const { effects } = harness(["device-keep"]);
		vi.mocked(effects.probeCapability).mockResolvedValue("undetermined");

		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
			expect.objectContaining({ deviceId: "device-new", scopeId: SCOPE }),
		]);
	});

	it("keeps a deny overlay outside the active managed boundary", async () => {
		insertActiveAuthority(db);
		putRecipientPolicyDenyOverlay(db, {
			canonicalProjectIdentity: PROJECT,
			scopeId: "other-managed-scope",
			deviceId: "device-new",
			generation: 2,
			reasonCode: "enrollment_disabled",
			now: new Date(BASE_TIME).toISOString(),
		});
		const { effects } = harness(["device-keep", "device-new"]);
		vi.mocked(effects.probeCapability).mockResolvedValue("undetermined");

		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
			expect.objectContaining({ deviceId: "device-new", scopeId: "other-managed-scope" }),
		]);
	});

	it("cancels a stale generation after revokes and before any grant", async () => {
		const { effects, members } = harness(["device-old"]);
		vi.mocked(effects.revoke).mockImplementation(async (input) => {
			db.prepare(
				"UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'",
			).run();
			members.delete(input.deviceId);
			return {
				effectId: input.effectId,
				scopeId: input.scopeId,
				deviceId: input.deviceId,
				status: "revoked",
			};
		});

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "stale",
			safeErrorCode: "recipient_policy_generation_stale",
			revokedDeviceIds: ["device-old"],
			grantedDeviceIds: [],
		});
		expect(effects.grant).not.toHaveBeenCalled();
	});

	it("rejects ambiguous exact-Project mappings before reading a coordinator snapshot", async () => {
		db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, ?, 999, 'test', ?, ?)`,
		).run(
			PROJECT,
			PROJECT,
			"managed-project-scope-other",
			new Date(BASE_TIME).toISOString(),
			new Date(BASE_TIME).toISOString(),
		);
		const { effects } = harness(["device-keep"]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome.safeErrorCode).toBe("recipient_policy_exact_mapping_required");
		expect(effects.snapshot).not.toHaveBeenCalled();
	});

	it("recovers an expired lease but leaves an unexpired foreign lease untouched", async () => {
		const { effects } = harness(["device-keep", "device-new"]);
		db.prepare(
			`INSERT INTO recipient_policy_authority_states(
			 canonical_project_identity, authority_state, generation, state_changed_at, lease_owner,
			 lease_acquired_at, lease_expires_at, created_at, updated_at
			 ) VALUES (?, 'legacy', 0, ?, 'other-worker', ?, ?, ?, ?)`,
		).run(
			PROJECT,
			new Date(BASE_TIME).toISOString(),
			new Date(BASE_TIME).toISOString(),
			new Date(BASE_TIME + 30_000).toISOString(),
			new Date(BASE_TIME).toISOString(),
			new Date(BASE_TIME).toISOString(),
		);

		const busy = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);
		expect(busy.status).toBe("busy");
		expect(effects.snapshot).not.toHaveBeenCalled();

		db.prepare(
			"UPDATE recipient_policy_authority_states SET lease_expires_at = ? WHERE canonical_project_identity = ?",
		).run(new Date(BASE_TIME - 1_000).toISOString(), PROJECT);
		const recovered = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);
		expect(recovered.status).toBe("parity_pending");
	});

	it("rolls active authority back without granting or clearing a pending deny", async () => {
		const { effects } = harness(["device-keep", "device-old"]);
		vi.mocked(effects.probeCapability).mockResolvedValue("unsupported");
		insertActiveAuthority(db);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-a" },
			effects,
		);

		expect(outcome.status).toBe("needs_attention");
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("rolled_back");
		expect(effects.grant).not.toHaveBeenCalled();
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
			expect.objectContaining({ deviceId: "device-old" }),
		]);
	});
});

describe("recipient-policy reconciler with withdrawn people", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		insertPolicyGraph(db);
	});

	afterEach(() => db.close());

	it("revokes a deactivated person's devices and keeps everyone else's access", async () => {
		// Arrange: identity-b was a direct recipient whose device holds membership.
		insertDirectRecipient(db, "identity-b", "device-b");
		db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'identity-b'").run();
		const { effects, members } = harness(["device-keep", "device-new", "device-b"]);

		// Act
		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-deactivated" },
			effects,
		);

		// Assert
		expect(outcome).toMatchObject({ revokedDeviceIds: ["device-b"], grantedDeviceIds: [] });
		expect(outcome.safeErrorCode).toBeNull();
		expect(vi.mocked(effects.revoke).mock.calls.map(([input]) => input.deviceId)).toEqual([
			"device-b",
		]);
		expect([...members].toSorted()).toEqual(["device-keep", "device-new"]);
	});

	it("keeps reconciling the surviving Identity when a merged one still has an edge", async () => {
		// Arrange: identity-c merged into identity-b, but an edge still names identity-c.
		insertDirectRecipient(db, "identity-b", "device-b");
		insertDirectRecipient(db, "identity-c", "device-c", "merged");
		db.prepare(
			"UPDATE actors SET merged_into_actor_id = 'identity-b' WHERE actor_id = 'identity-c'",
		).run();
		const { effects, members } = harness(["device-keep", "device-new", "device-b", "device-c"]);

		// Act
		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-merged" },
			effects,
		);

		// Assert
		expect(outcome).toMatchObject({ revokedDeviceIds: ["device-c"], grantedDeviceIds: [] });
		expect(outcome.safeErrorCode).toBeNull();
		expect([...members].toSorted()).toEqual(["device-b", "device-keep", "device-new"]);
	});

	it("still revokes nothing while a pending recipient blocks the Project", async () => {
		insertDirectRecipient(db, "identity-b", "device-b", "pending");
		const { effects } = harness(["device-keep", "device-new", "device-old"]);

		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-pending" },
			effects,
		);

		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_desired_state_invalid",
		});
		expect(effects.revoke).not.toHaveBeenCalled();
	});
});

describe("recipient-policy reconciler revokes withdrawn people while blocked", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		insertPolicyGraph(db);
		// An unrelated pending recipient blocks full derivation for the Project.
		insertDirectRecipient(db, "identity-pending", "device-pending", "pending");
	});

	afterEach(() => db.close());

	async function reconcileBlocked(active: string[]) {
		const { effects, members } = harness(active);
		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-blocked" },
			effects,
		);
		return { effects, members, outcome };
	}

	it("revokes a deactivated direct recipient's device and still reports the blocker", async () => {
		// Arrange
		insertDirectRecipient(db, "identity-b", "device-b");
		db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'identity-b'").run();

		// Act
		const { effects, members, outcome } = await reconcileBlocked([
			"device-keep",
			"device-b",
			"device-unbound",
		]);

		// Assert
		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_desired_state_invalid",
			revokedDeviceIds: ["device-b"],
			grantedDeviceIds: [],
		});
		expect(vi.mocked(effects.revoke).mock.calls.map(([input]) => input.deviceId)).toEqual([
			"device-b",
		]);
		expect(effects.grant).not.toHaveBeenCalled();
		expect([...members].toSorted()).toEqual(["device-keep", "device-unbound"]);
	});

	it("revokes a merged Team member's device and leaves the rest of the Team alone", async () => {
		// Arrange: identity-c was merged away but its Team membership is still active.
		insertTeamRecipient(db, "team-1", ["identity-a", "identity-c"]);
		insertDirectRecipient(db, "identity-c", "device-c", "merged");
		db.prepare("DELETE FROM project_recipients WHERE recipient_id = 'identity-c'").run();
		db.prepare(
			"UPDATE actors SET merged_into_actor_id = 'identity-a' WHERE actor_id = 'identity-c'",
		).run();

		// Act
		const { effects, members, outcome } = await reconcileBlocked(["device-keep", "device-c"]);

		// Assert
		expect(outcome).toMatchObject({
			status: "needs_attention",
			revokedDeviceIds: ["device-c"],
			grantedDeviceIds: [],
		});
		expect(effects.grant).not.toHaveBeenCalled();
		expect([...members]).toEqual(["device-keep"]);
	});

	it("does not revoke a device whose binding is not withdrawn", async () => {
		const { effects, outcome } = await reconcileBlocked(["device-keep", "device-pending"]);

		expect(outcome).toMatchObject({ status: "needs_attention", revokedDeviceIds: [] });
		expect(effects.revoke).not.toHaveBeenCalled();
	});
});

describe("recipient-policy reconciler withdrawal while bindings change or revokes fail", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		insertPolicyGraph(db);
		insertDirectRecipient(db, "identity-pending", "device-pending", "pending");
	});

	afterEach(() => db.close());

	it("rechecks a binding that moves to an active person during the snapshot", async () => {
		// Arrange: device-b's person was removed, then device-b is rebound to identity-a mid-pass.
		insertDirectRecipient(db, "identity-b", "device-b");
		db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'identity-b'").run();
		const { effects, members } = harness(["device-keep", "device-b"]);
		const snapshot = effects.snapshot;
		effects.snapshot = async (input) => {
			db.prepare(
				"UPDATE identity_devices SET identity_id = 'identity-a' WHERE device_id = 'device-b'",
			).run();
			return snapshot(input);
		};

		// Act
		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-rebound" },
			effects,
		);

		// Assert
		expect(outcome).toMatchObject({ status: "needs_attention", revokedDeviceIds: [] });
		expect(effects.revoke).not.toHaveBeenCalled();
		expect(members.has("device-b")).toBe(true);
		expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([]);
	});

	it("rechecks each device after an earlier device's revocation", async () => {
		// Arrange: both people were removed; device-c is rebound while device-b is revoked.
		withdrawTwoPeople(db);
		const { effects, members } = harness(["device-keep", "device-b", "device-c"]);
		const revoke = effects.revoke;
		effects.revoke = vi.fn(async (input) => {
			db.prepare(
				"UPDATE identity_devices SET identity_id = 'identity-a' WHERE device_id = 'device-c'",
			).run();
			return revoke(input);
		});

		// Act
		const outcome = await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-rebound-later" },
			effects,
		);

		// Assert
		expect(outcome).toMatchObject({ revokedDeviceIds: ["device-b"] });
		expect(members.has("device-c")).toBe(true);
		expect(listRecipientPolicyDenyOverlays(db, PROJECT).map((overlay) => overlay.deviceId)).toEqual(
			["device-b"],
		);
	});

	it("still denies later withdrawn devices locally when an earlier revoke fails", async () => {
		// Arrange
		withdrawTwoPeople(db);
		const { effects } = harness(["device-keep", "device-b", "device-c"]);
		effects.revoke = vi.fn(async () => {
			throw new Error("coordinator_unavailable");
		});

		// Act
		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-revoke-fails" },
			effects,
		).catch(() => undefined);

		// Assert
		expect(effects.revoke).toHaveBeenCalledOnce();
		expect(effects.grant).not.toHaveBeenCalled();
		expect(
			listRecipientPolicyDenyOverlays(db, PROJECT)
				.map((overlay) => overlay.deviceId)
				.toSorted(),
		).toEqual(["device-b", "device-c"]);
	});

	it("keeps revoking later withdrawn devices after a refresh fails", async () => {
		// Arrange
		withdrawTwoPeople(db);
		const { effects, members } = harness(["device-keep", "device-b", "device-c"]);
		effects.refresh = vi.fn().mockRejectedValueOnce(new Error("refresh_failed"));

		// Act
		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-refresh-fails" },
			effects,
		).catch(() => undefined);

		// Assert
		expect(vi.mocked(effects.revoke).mock.calls.map(([input]) => input.deviceId)).toEqual([
			"device-b",
			"device-c",
		]);
		expect([...members]).toEqual(["device-keep"]);
	});

	it("stops writing once another worker takes the lease", async () => {
		// Arrange
		withdrawTwoPeople(db);
		const { effects } = harness(["device-keep", "device-b", "device-c"]);
		const revoke = effects.revoke;
		effects.revoke = vi.fn(async (input) => {
			db.prepare(
				"UPDATE recipient_policy_authority_states SET lease_owner = 'worker-other' WHERE canonical_project_identity = ?",
			).run(PROJECT);
			return revoke(input);
		});

		// Act
		await reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-stale" },
			effects,
		).catch(() => undefined);

		// Assert
		expect(effects.revoke).toHaveBeenCalledOnce();
		expect(listRecipientPolicyDenyOverlays(db, PROJECT).map((overlay) => overlay.deviceId)).toEqual(
			["device-b"],
		);
	});
});

describe("recipient-policy reconciler when the coordinator refuses a revoked device", () => {
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		insertPolicyGraph(db);
	});
	afterEach(() => db.close());

	it.each([
		["first", "device-a"],
		["last", "device-z"],
	])("grants the other devices when the revoked device sorts %s", async (_order, revokedId) => {
		// Arrange
		insertActiveAuthority(db);
		const { calls, effects, members } = refusingHarness(db, ["device-keep"], revokedId);

		// Act
		const first = await reconcileRefused(db, effects);

		// Assert
		expect(first).toMatchObject({
			status: "needs_attention",
			safeErrorCode: RECIPIENT_POLICY_GRANT_REVOKED_CODE,
			grantedDeviceIds: ["device-new"],
			revokedDeviceIds: [],
		});
		expect(getRecipientPolicyAuthorityState(db, PROJECT)).toMatchObject({
			authorityState: "rolled_back",
			safeErrorCode: RECIPIENT_POLICY_GRANT_REVOKED_CODE,
			stableParityPassedAt: null,
		});
		expect(calls.at(-1)).toBe("refresh");

		// Act: later passes try only the revoked device again.
		const retries = [await reconcileRefused(db, effects), await reconcileRefused(db, effects)];

		// Assert
		for (const retry of retries) {
			expect(retry).toMatchObject({
				status: "needs_attention",
				safeErrorCode: RECIPIENT_POLICY_GRANT_REVOKED_CODE,
				grantedDeviceIds: [],
			});
		}
		expect(getRecipientPolicyAuthorityState(db, PROJECT)?.authorityState).toBe("rolled_back");
		expect([...members].toSorted()).toEqual(["device-keep", "device-new"]);
		expect(calls.filter((call) => call.startsWith("grant:"))).toEqual(["grant:device-new"]);
		expect(calls.filter((call) => call.startsWith("refuse:"))).toHaveLength(3);
		expect(effects.revoke).not.toHaveBeenCalled();
	});

	it.each([
		["request failure", async () => Promise.reject(new Error("response_lost"))],
		[
			"receipt that is not active",
			async (input: { effectId: string; scopeId: string; deviceId: string }) => ({
				effectId: input.effectId,
				scopeId: input.scopeId,
				deviceId: input.deviceId,
				status: "revoked" as const,
			}),
		],
	])("still stops the batch at a %s after a refusal", async (_name, failGrant) => {
		// Arrange
		const { calls, effects, members } = refusingHarness(db, ["device-keep"], "device-a");
		insertDirectRecipient(db, "identity-b", "device-b");
		const enrolled = effects.listBoundaryEnrollments;
		effects.listBoundaryEnrollments = async (input) => [
			...(await enrolled(input)),
			enrollment("device-b", "identity-b"),
		];
		const grant = effects.grant;
		effects.grant = (input) => (input.deviceId === "device-b" ? failGrant(input) : grant(input));

		// Act
		const outcome = await reconcileRefused(db, effects);

		// Assert
		expect(outcome.status).toBe("needs_attention");
		expect(outcome.safeErrorCode).toMatch(
			/^recipient_policy_(effect_failed|effect_receipt_invalid)$/u,
		);
		expect(calls).toContain("refuse:device-a");
		expect([...members]).toEqual(["device-keep"]);
	});

	it("stops when another worker takes the lease during the refused request", async () => {
		// Arrange
		const { effects, members, whileRefusing } = refusingHarness(db, ["device-keep"], "device-a");
		whileRefusing(() =>
			db
				.prepare(
					"UPDATE recipient_policy_authority_states SET lease_owner = 'worker-other' WHERE canonical_project_identity = ?",
				)
				.run(PROJECT),
		);

		// Act
		const outcome = await reconcileRefused(db, effects);

		// Assert
		expect(outcome.safeErrorCode).toBe("recipient_policy_lease_lost");
		expect([...members]).toEqual(["device-keep"]);
		expect(effects.refresh).not.toHaveBeenCalled();
	});
});

describe("recipient-policy reconciler when access changes around a refused device", () => {
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		insertPolicyGraph(db);
	});
	afterEach(() => db.close());

	it("does not grant a device withdrawn during the refused request", async () => {
		// Arrange
		const { calls, effects, members, whileRefusing } = refusingHarness(
			db,
			["device-keep"],
			"device-a",
		);
		whileRefusing(() =>
			db
				.prepare("UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'")
				.run(),
		);

		// Act
		const outcomes = [await reconcileRefused(db, effects), await reconcileRefused(db, effects)];

		// Assert
		for (const outcome of outcomes) {
			expect(outcome).toMatchObject({
				status: "needs_attention",
				safeErrorCode: RECIPIENT_POLICY_GRANT_REVOKED_CODE,
				grantedDeviceIds: [],
			});
		}
		expect(calls).not.toContain("grant:device-new");
		expect([...members]).toEqual(["device-keep"]);
	});

	it("withdraws a new grant whose enrollment changed and leaves the refused device alone", async () => {
		// Arrange: both enrollments are disabled while the new device is being granted.
		const { effects, members } = refusingHarness(db, ["device-keep"], "device-a");
		const enrolled = effects.listBoundaryEnrollments;
		effects.listBoundaryEnrollments = async (input) =>
			(await enrolled(input)).map((item) =>
				item.deviceId !== "device-keep" && members.has("device-new")
					? { ...item, enabled: false }
					: item,
			);

		// Act
		const outcome = await reconcileRefused(db, effects);

		// Assert
		expect(outcome).toMatchObject({
			status: "stale",
			revokedDeviceIds: ["device-new"],
			grantedDeviceIds: ["device-new"],
		});
		expect([...members]).toEqual(["device-keep"]);
		expect(effects.revoke).toHaveBeenCalledOnce();
	});

	it("replays a failed refresh and then reports the refusal", async () => {
		// Arrange
		const { effects, members } = refusingHarness(db, ["device-keep"], "device-a");
		vi.mocked(effects.refresh).mockRejectedValueOnce(new Error("refresh_failed"));

		// Act
		const failed = await reconcileRefused(db, effects);
		const retried = await reconcileRefused(db, effects);

		// Assert
		expect(failed).toMatchObject({
			status: "needs_attention",
			safeErrorCode: "recipient_policy_effect_failed",
			grantedDeviceIds: ["device-new"],
		});
		expect(retried).toMatchObject({
			status: "needs_attention",
			safeErrorCode: RECIPIENT_POLICY_GRANT_REVOKED_CODE,
		});
		expect(members.has("device-new")).toBe(true);
		expect(pendingRefreshCount(db)).toBe(0);
	});

	it("still revokes a device withdrawn after an earlier refusal", async () => {
		// Arrange
		const { calls, effects, members } = refusingHarness(db, ["device-keep"], "device-a");
		await reconcileRefused(db, effects);
		expect(members.has("device-new")).toBe(true);
		db.prepare(
			"UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-new'",
		).run();

		// Act
		const outcome = await reconcileRefused(db, effects);

		// Assert
		expect(outcome).toMatchObject({
			status: "needs_attention",
			safeErrorCode: RECIPIENT_POLICY_GRANT_REVOKED_CODE,
			revokedDeviceIds: ["device-new"],
		});
		expect(calls.lastIndexOf("revoke:device-new")).toBeLessThan(
			calls.lastIndexOf("refuse:device-a"),
		);
		expect([...members]).toEqual(["device-keep"]);
	});
});

type Db = InstanceType<typeof Database>;

const REFUSED = {
	status: "needs_attention",
	safeErrorCode: RECIPIENT_POLICY_GRANT_REVOKED_CODE,
};
const opened: Db[] = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.close();
});

describe("recipient-policy reconciler when approval is withdrawn before the refresh", () => {
	it.each<[string, string[], (db: Db) => void]>([
		["granted in this pass", ["device-keep"], (db) => revokeBinding(db, "device-new")],
		[
			"granted in an earlier pass",
			["device-keep", "device-new"],
			(db) => revokeBinding(db, "device-new"),
		],
		[
			"now bound to another person",
			["device-keep"],
			(db) => rebind(db, "device-new", "identity-b"),
		],
	])("denies only a device %s and revokes it before the refresh", async (_name, active, change) => {
		// Arrange: the refused device is last, so no later grant would notice the change.
		const f = refusedLast(active);
		insertActiveAuthority(f.db);
		insertDirectRecipient(f.db, "identity-b", "device-unenrolled");
		f.whileRefusing(() => change(f.db));

		// Act
		const outcome = await reconcileRefused(f.db, f.effects);

		// Assert
		expect(outcome).toMatchObject(REFUSED);
		expect(getRecipientPolicyAuthorityState(f.db, PROJECT)?.authorityState).toBe("rolled_back");
		expect(deniedDevices(f.db)).toEqual(["device-new"]);
		expect(f.effects.refresh).not.toHaveBeenCalled();
		expect(pendingRefreshCount(f.db)).toBe(1);

		// Act: the next pass revokes the device before it replays the refresh.
		f.whileRefusing(() => undefined);
		f.calls.length = 0;
		await reconcileRefused(f.db, f.effects);

		// Assert
		expect([...f.members]).toEqual(["device-keep"]);
		expect(f.calls).toContain("refresh");
		expect(f.calls.indexOf("revoke:device-new")).toBeGreaterThan(-1);
		expect(f.calls.indexOf("revoke:device-new")).toBeLessThan(f.calls.indexOf("refresh"));
		expect(pendingRefreshCount(f.db)).toBe(0);
	});

	it("denies the device before another grant's enrollment revocation refreshes", async () => {
		// Arrange: during the refusal one grant loses approval and another loses its enrollment.
		const f = refusedLast(["device-keep"]);
		insertDirectRecipient(f.db, "identity-b", "device-b");
		enroll(f.effects, "device-b", "identity-b");
		f.whileRefusing(() => {
			revokeBinding(f.db, "device-new");
			const enrolled = f.effects.listBoundaryEnrollments;
			f.effects.listBoundaryEnrollments = async (input) =>
				(await enrolled(input)).filter((item) => item.deviceId !== "device-b");
		});
		const deniedAtRefresh: string[][] = [];
		vi.mocked(f.effects.refresh).mockImplementation(async () => {
			deniedAtRefresh.push(deniedDevices(f.db));
		});

		// Act
		const outcome = await reconcileRefused(f.db, f.effects);

		// Assert
		expect(outcome).toMatchObject({ status: "stale", revokedDeviceIds: ["device-b"] });
		expect(deniedAtRefresh).toEqual([["device-b", "device-new"]]);
	});

	it("still refreshes when the policy only gained a device", async () => {
		const f = refusedLast(["device-keep"]);
		f.whileRefusing(() => insertDirectRecipient(f.db, "identity-b", "device-b"));

		const outcome = await reconcileRefused(f.db, f.effects);

		expect(outcome).toMatchObject({ ...REFUSED, grantedDeviceIds: ["device-new"] });
		expect(deniedDevices(f.db)).toEqual([]);
		expect(f.effects.refresh).toHaveBeenCalledOnce();
	});
});

describe("recipient-policy reconciler when approval can't be derived before the refresh", () => {
	it("denies only the devices of removed people", async () => {
		// Arrange: a person is removed during the refusal, and another recipient blocks derivation.
		const f = refusedLast(["device-keep"]);
		insertDirectRecipient(f.db, "identity-b", "device-b");
		enroll(f.effects, "device-b", "identity-b");
		f.whileRefusing(() => {
			f.db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'identity-b'").run();
			insertDirectRecipient(f.db, "identity-pending", "device-pending", "pending");
		});

		// Act
		const outcome = await reconcileRefused(f.db, f.effects);

		// Assert
		expect(outcome).toMatchObject({ ...REFUSED, grantedDeviceIds: ["device-b", "device-new"] });
		expect(deniedDevices(f.db)).toEqual(["device-b"]);
		expect(f.effects.refresh).not.toHaveBeenCalled();
	});

	it("waits to refresh when nobody was removed", async () => {
		const f = refusedLast(["device-keep"]);
		f.whileRefusing(() =>
			insertDirectRecipient(f.db, "identity-pending", "device-pending", "pending"),
		);

		await reconcileRefused(f.db, f.effects);

		expect(deniedDevices(f.db)).toEqual([]);
		expect(f.effects.refresh).not.toHaveBeenCalled();
		expect(pendingRefreshCount(f.db)).toBe(1);
	});
});

it.each([
	["this pass", ["device-keep"]],
	["an earlier pass", ["device-keep", "device-b"]],
])("never admits a device granted in %s after its direct approval ends", async (_name, active) => {
	// Arrange: during the refusal the approval ends, a pending person blocks derivation, and
	// device-c loses its enrollment, so revoking it refreshes the real membership cache.
	const f = refusedLast(active);
	for (const name of ["b", "c"]) {
		insertDirectRecipient(f.db, `identity-${name}`, `device-${name}`);
		enroll(f.effects, `device-${name}`, `identity-${name}`);
	}
	f.whileRefusing(() => {
		setRecipientStatus(f.db, "identity-b", "revoked");
		insertDirectRecipient(f.db, "identity-pending", "device-pending", "pending");
		unenroll(f.effects, "device-c");
	});
	const admittedAtRefresh: string[][] = [];
	vi.mocked(f.effects.refresh).mockImplementation(async () => {
		await refreshMembershipCache(f);
		admittedAtRefresh.push(admittedDevices(f.db));
	});

	// Act
	const outcome = await reconcileRefused(f.db, f.effects);

	// Assert
	expect(outcome).toMatchObject({ status: "stale", revokedDeviceIds: ["device-c"] });
	expect(admittedAtRefresh).toEqual([["device-keep", "device-new"]]);
	expect(pendingRefreshCount(f.db)).toBe(1);

	// Act and assert: the daemon refreshes on its own before the next pass, which is still blocked.
	await refreshMembershipCache(f);
	expect(admittedDevices(f.db)).toEqual(["device-keep", "device-new"]);
	expect(await reconcileRefused(f.db, f.effects)).toMatchObject({
		safeErrorCode: "recipient_policy_desired_state_invalid",
	});
	expect(admittedDevices(f.db)).toEqual(["device-keep", "device-new"]);
	expect(pendingRefreshCount(f.db)).toBe(1);
	expect(f.members.has("device-b")).toBe(true);
	expect(f.effects.revoke).toHaveBeenCalledOnce();

	// Act and assert: the coordinator revokes the device once the whole policy can be derived.
	f.whileRefusing(() => undefined);
	setRecipientStatus(f.db, "identity-pending", "revoked");
	await reconcileRefused(f.db, f.effects);
	expect(f.members.has("device-b")).toBe(false);
	expect(admittedDevices(f.db)).toEqual(["device-keep", "device-new"]);
	expect(pendingRefreshCount(f.db)).toBe(0);
});

describe("recipient-policy reconciler when one person's approval changes in a blocked policy", () => {
	it.each<[string, (db: Db) => unknown]>([
		["its Team stops receiving the Project", (db) => setRecipientStatus(db, "team-b", "revoked")],
		[
			"its person leaves the blocked Team",
			(db) => {
				addPendingMember(db, "team-b");
				db.prepare(
					"UPDATE policy_team_memberships SET status = 'revoked' WHERE identity_id = 'identity-b'",
				).run();
			},
		],
		[
			"the blocked Team excludes it",
			(db) => {
				addPendingMember(db, "team-b");
				decideForTeam(db, "team-b", "device-b", "excluded");
			},
		],
		[
			"its binding no longer exists",
			(db) => db.prepare("DELETE FROM identity_devices WHERE device_id = 'device-b'").run(),
		],
		[
			"its Team no longer exists and its person has left",
			(db) => {
				db.prepare("UPDATE policy_team_memberships SET status = 'revoked'").run();
				db.prepare("DELETE FROM policy_teams").run();
			},
		],
		[
			"the Team is on hold and its person has left",
			(db) => {
				db.prepare("UPDATE policy_teams SET status = 'inactive'").run();
				db.prepare(
					"UPDATE policy_team_memberships SET status = 'revoked' WHERE identity_id = 'identity-b'",
				).run();
			},
		],
		["it moves to another approved person", (db) => rebind(db, "device-b", "identity-a")],
		[
			"its Team stops receiving the Project and another recipient's status is unknown",
			(db) => {
				setRecipientStatus(db, "team-b", "revoked");
				setRecipientStatus(db, "identity-pending", "unknown");
			},
		],
	])("denies only the device when %s", async (_name, change) => {
		expect(await denialsAfter({ direct: false }, change)).toEqual(["device-b"]);
	});

	it.each(["revoked", "removed"])(
		"denies only the device when its %s binding has a direct approval",
		async (status) => {
			const denied = await denialsAfter({ direct: true }, (db) =>
				db
					.prepare("UPDATE identity_devices SET status = ? WHERE device_id = 'device-b'")
					.run(status),
			);

			expect(denied).toEqual(["device-b"]);
		},
	);

	it("denies only the device when a blocked Team reopens its review", async () => {
		const denied = await denialsAfter({ direct: false, reviewed: true }, (db) => {
			addPendingMember(db, "team-b", "reviewed_active");
			decideForTeam(db, "team-b", "device-b", "unresolved");
		});

		expect(denied).toEqual(["device-b"]);
	});

	it("denies nothing when a blocked Team's review still includes the device", async () => {
		const denied = await denialsAfter({ direct: false, reviewed: true }, (db) =>
			addPendingMember(db, "team-b", "reviewed_active"),
		);

		expect(denied).toEqual([]);
	});

	it.each<[string, (db: Db) => void]>([
		["a Team still approves it", (db) => setRecipientStatus(db, "identity-b", "revoked")],
		[
			"its Team is on hold",
			(db) => {
				setRecipientStatus(db, "identity-b", "revoked");
				db.prepare("UPDATE policy_teams SET status = 'inactive'").run();
			},
		],
		[
			"its Team's recipient status is unknown",
			(db) => {
				setRecipientStatus(db, "identity-b", "revoked");
				setRecipientStatus(db, "team-b", "unknown");
			},
		],
		[
			"its Team no longer exists",
			(db) => {
				setRecipientStatus(db, "identity-b", "revoked");
				db.prepare("DELETE FROM policy_teams").run();
			},
		],
		[
			"its membership in the Team is unclear",
			(db) => {
				setRecipientStatus(db, "identity-b", "revoked");
				db.prepare("UPDATE policy_team_memberships SET status = 'unknown'").run();
			},
		],
		[
			"its own recipient status is unknown",
			(db) => {
				setRecipientStatus(db, "identity-b", "unknown");
				setRecipientStatus(db, "team-b", "revoked");
			},
		],
	])("denies nothing when %s", async (_name, change) => {
		expect(await denialsAfter({ direct: true }, change)).toEqual([]);
	});
});

describe("recipient-policy reconciler when a person and a Team have the same id", () => {
	it.each<[string, SharedIdApproval, (db: Db) => void]>([
		["a Team", "direct", (db) => setSharedIdStatus(db, "identity", "revoked")],
		[
			"a Team of unknown status",
			"direct",
			(db) => {
				setSharedIdStatus(db, "identity", "revoked");
				setSharedIdStatus(db, "team", "unknown");
			},
		],
		[
			"a recipient of an unknown kind",
			"direct",
			(db) => {
				setSharedIdStatus(db, "identity", "revoked");
				db.prepare(
					"UPDATE project_recipients SET recipient_kind = 'group' WHERE recipient_kind = 'team'",
				).run();
			},
		],
		["a person", "team", (db) => setSharedIdStatus(db, "team", "revoked")],
		[
			"a person of unknown status",
			"team",
			(db) => {
				setSharedIdStatus(db, "team", "revoked");
				setSharedIdStatus(db, "identity", "unknown");
			},
		],
	])("doesn't let %s keep an ended %s approval", async (_name, approval, change) => {
		const admitted = await admissionsWithSharedId(approval, change);

		expect(admitted.atRefresh).toEqual([["device-keep", "device-new"]]);
		expect(admitted.afterDaemonRefresh).toEqual(["device-keep", "device-new"]);
	});

	it.each<[string, SharedIdApproval, (db: Db) => void]>([
		["continues", "direct", (db) => setSharedIdStatus(db, "team", "revoked")],
		["continues", "team", (db) => setSharedIdStatus(db, "identity", "revoked")],
		[
			"is unclear",
			"direct",
			(db) => {
				setSharedIdStatus(db, "identity", "unknown");
				setSharedIdStatus(db, "team", "revoked");
			},
		],
		[
			"is unclear",
			"team",
			(db) => {
				setSharedIdStatus(db, "team", "unknown");
				setSharedIdStatus(db, "identity", "revoked");
			},
		],
	])("still admits a device whose own approval %s (%s)", async (_name, approval, change) => {
		const admitted = await admissionsWithSharedId(approval, change);

		expect(admitted.atRefresh).toEqual([["device-b", "device-keep", "device-new"]]);
		expect(admitted.afterDaemonRefresh).toEqual(["device-b", "device-keep", "device-new"]);
	});
});

it("checks approval again before it replays an earlier refresh", async () => {
	// Arrange: a refresh failed, and the refused device is no longer a recipient.
	const f = refusedLast(["device-keep"]);
	vi.mocked(f.effects.refresh).mockRejectedValueOnce(new Error("refresh_failed"));
	await reconcileRefused(f.db, f.effects);
	revokeBinding(f.db, "device-z");
	vi.mocked(f.effects.probeCapability).mockImplementationOnce(async () => {
		revokeBinding(f.db, "device-new");
		return "supported";
	});

	// Act
	const outcome = await reconcileRefused(f.db, f.effects);

	// Assert
	expect(outcome).toMatchObject({
		status: "stale",
		safeErrorCode: "recipient_policy_generation_stale",
	});
	expect(deniedDevices(f.db)).toEqual(["device-new"]);
	expect(f.effects.refresh).toHaveBeenCalledOnce();
	expect(pendingRefreshCount(f.db)).toBe(1);

	// Act and assert: the next pass revokes the device first.
	f.calls.length = 0;
	await reconcileRefused(f.db, f.effects);
	expect(f.calls.indexOf("revoke:device-new")).toBeGreaterThan(-1);
	expect(f.calls.indexOf("revoke:device-new")).toBeLessThan(f.calls.indexOf("refresh"));
	expect(pendingRefreshCount(f.db)).toBe(0);
});

it("lets a check with nothing to refresh finish and revokes the device on the next pass", async () => {
	// Arrange: every approved device already has access, so the Project is active.
	const f = refusedLast(["device-keep", "device-new"]);
	revokeBinding(f.db, "device-z");
	for (let pass = 0; pass < 2; pass += 1) await reconcileRefused(f.db, f.effects);
	expect(getRecipientPolicyAuthorityState(f.db, PROJECT)?.authorityState).toBe("active");
	vi.mocked(f.effects.probeCapability).mockImplementationOnce(async () => {
		revokeBinding(f.db, "device-new");
		return "supported";
	});

	// Act and assert
	expect(await reconcileRefused(f.db, f.effects)).toMatchObject({ status: "active" });
	expect(deniedDevices(f.db)).toEqual([]);
	await reconcileRefused(f.db, f.effects);
	expect([...f.members]).toEqual(["device-keep"]);
});

it("denies nothing after another worker takes the lease during the enrollment check", async () => {
	const f = refusedLast(["device-keep"]);
	afterGrants(f, () => {
		revokeBinding(f.db, "device-new");
		takeLease(f.db);
	});

	const outcome = await reconcileRefused(f.db, f.effects);

	expect(outcome.safeErrorCode).toBe("recipient_policy_lease_lost");
	expect(deniedDevices(f.db)).toEqual([]);
	expect(f.effects.refresh).not.toHaveBeenCalled();
});

describe("recipient-policy reconciler when enrollments can't be read after a refusal", () => {
	const notFresh = () => {
		throw new Error("recipient_policy_snapshot_not_fresh");
	};

	it.each([
		["first", "device-a"],
		["last", "device-z"],
	])("reports a refused device that sorts %s and keeps the refresh", async (_order, revokedId) => {
		// Arrange
		const f = refusedWith(revokedId, ["device-keep"]);
		insertActiveAuthority(f.db);
		afterGrants(f, notFresh);

		// Act
		const outcome = await reconcileRefused(f.db, f.effects);

		// Assert
		expect(outcome).toMatchObject({ ...REFUSED, grantedDeviceIds: ["device-new"] });
		expect(getRecipientPolicyAuthorityState(f.db, PROJECT)).toMatchObject({
			authorityState: "rolled_back",
			safeErrorCode: RECIPIENT_POLICY_GRANT_REVOKED_CODE,
		});
		expect(f.effects.refresh).not.toHaveBeenCalled();
		expect(pendingRefreshCount(f.db)).toBe(1);

		// Act and assert: the next readable pass finishes the refresh and grants nothing again.
		expect(await reconcileRefused(f.db, f.effects)).toMatchObject(REFUSED);
		expect(f.effects.refresh).toHaveBeenCalled();
		expect(pendingRefreshCount(f.db)).toBe(0);
		expect(f.calls.filter((call) => call.startsWith("grant:"))).toEqual(["grant:device-new"]);
	});

	it.each<[string, (db: Db) => void, string]>([
		[
			"an invalid enrollment list",
			() => {
				throw new Error("recipient_policy_snapshot_invalid");
			},
			"recipient_policy_snapshot_invalid",
		],
		[
			"a lost lease",
			(db) => {
				takeLease(db);
				notFresh();
			},
			"recipient_policy_lease_lost",
		],
	])("still reports %s", async (_name, fail, safeErrorCode) => {
		const f = refusedLast(["device-keep"]);
		afterGrants(f, () => fail(f.db));

		expect(await reconcileRefused(f.db, f.effects)).toMatchObject({ safeErrorCode });
		expect(f.effects.refresh).not.toHaveBeenCalled();
	});

	it("still waits when no device was refused", async () => {
		const f = refusedLast(["device-keep"]);
		revokeBinding(f.db, "device-z");
		insertActiveAuthority(f.db);
		afterGrants(f, notFresh);

		expect(await reconcileRefused(f.db, f.effects)).toMatchObject({
			status: "waiting",
			safeErrorCode: "recipient_policy_snapshot_not_fresh",
		});
		expect(getRecipientPolicyAuthorityState(f.db, PROJECT)?.authorityState).toBe("active");
	});
});

describe("recipient-policy reconciler when its caller shuts down", () => {
	it("sends no grant after a refusal and grants the device on the next run", async () => {
		// Arrange
		const f = refusedWith("device-a", ["device-keep"]);
		insertActiveAuthority(f.db);
		const shutdown = new AbortController();
		f.whileRefusing(() => shutdown.abort());

		// Act
		const outcome = await reconcileRefused(f.db, f.effects, shutdown.signal);

		// Assert
		expect(outcome).toMatchObject({ ...REFUSED, grantedDeviceIds: [] });
		expect(getRecipientPolicyAuthorityState(f.db, PROJECT)?.authorityState).toBe("rolled_back");
		expect([...f.members]).toEqual(["device-keep"]);

		// Act and assert
		await reconcileRefused(f.db, f.effects, new AbortController().signal);
		expect([...f.members].toSorted()).toEqual(["device-keep", "device-new"]);
	});

	it("leaves an active Project active when it stops before an ordinary grant", async () => {
		const f = refusedLast(["device-keep"]);
		revokeBinding(f.db, "device-z");
		insertActiveAuthority(f.db);

		const outcome = await reconcileRefused(f.db, f.effects, AbortSignal.abort());

		expect(outcome).toMatchObject({ status: "waiting", grantedDeviceIds: [] });
		expect([...f.members]).toEqual(["device-keep"]);
		expect(getRecipientPolicyAuthorityState(f.db, PROJECT)?.authorityState).toBe("active");
	});
});

const BLOCKED = {
	status: "needs_attention",
	safeErrorCode: "recipient_policy_desired_state_invalid",
	grantedDeviceIds: [],
};

describe("recipient-policy reconciler when the owner removes a person while blocked", () => {
	it.each<[string, (db: Db) => void]>([
		[
			"before the removal",
			(db) => {
				ownerChange(db, 1, ["add", "identity-pending"]);
				ownerChange(db, 2, ["remove", "identity-b"]);
			},
		],
		[
			"in the same change as the removal",
			(db) => ownerChange(db, 1, ["remove", "identity-b"], ["add", "identity-pending"]),
		],
		[
			"after the removal",
			(db) => {
				ownerChange(db, 1, ["remove", "identity-b"]);
				ownerChange(db, 2, ["add", "identity-pending"]);
			},
		],
	])(
		"revokes only that person's devices when a pending person is added %s",
		async (_name, change) => {
			// Arrange: device-c's person and device-unbound were never approved, but nobody removed them.
			const f = sharedWithPersonB();
			insertBinding(f.db, "device-b2", "identity-b");
			enroll(f.effects, "device-b2", "identity-b");
			const others = ["device-c", "device-keep", "device-unbound"];
			for (const deviceId of ["device-b2", ...others]) f.members.add(deviceId);
			change(f.db);

			// Act
			const first = await reconcileRefused(f.db, f.effects);
			const second = await reconcileRefused(f.db, f.effects);

			// Assert
			expect(first).toMatchObject({ ...BLOCKED, revokedDeviceIds: ["device-b", "device-b2"] });
			expect(second).toMatchObject({ ...BLOCKED, revokedDeviceIds: [] });
			expect([...f.members].toSorted()).toEqual(others);
			expect(deniedDevices(f.db)).toEqual(["device-b", "device-b2"]);
			expect(f.effects.grant).not.toHaveBeenCalled();
			expect(getRecipientPolicyAuthorityState(f.db, PROJECT)?.safeErrorCode).toBe(
				BLOCKED.safeErrorCode,
			);
		},
	);

	it("revokes the person's device when a pending person is added during the pass", async () => {
		const f = sharedWithPersonB();
		ownerChange(f.db, 1, ["remove", "identity-b"]);
		duringSnapshot(f.effects, () => ownerChange(f.db, 2, ["add", "identity-pending"]));

		const outcome = await reconcileRefused(f.db, f.effects);

		expect(outcome).toMatchObject({ revokedDeviceIds: ["device-b"], grantedDeviceIds: [] });
		expect([...f.members]).toEqual(["device-keep"]);
	});

	it("revokes the person's device and grants the rest when nobody is pending", async () => {
		const f = sharedWithPersonB();
		ownerChange(f.db, 1, ["remove", "identity-b"]);

		const outcome = await reconcileRefused(f.db, f.effects);

		expect(outcome).toMatchObject({
			safeErrorCode: null,
			revokedDeviceIds: ["device-b"],
			grantedDeviceIds: ["device-new"],
		});
		expect([...f.members].toSorted()).toEqual(["device-keep", "device-new"]);
	});

	it.each([
		["in Devices", bindInDevices],
		["at the coordinator", adoptMove],
	])("revokes a device that moved to the person %s before the removal", async (_name, move) => {
		const f = sharedWithPersonB();
		f.members.add("device-c");
		enroll(f.effects, "device-c", "identity-b");
		move(f.db, 1, "device-c", "identity-b");
		ownerChange(f.db, 2, ["remove", "identity-b"], ["add", "identity-pending"]);

		const outcome = await reconcileRefused(f.db, f.effects);

		expect(outcome).toMatchObject({ ...BLOCKED, revokedDeviceIds: ["device-b", "device-c"] });
		expect([...f.members]).toEqual(["device-keep"]);
	});
});

describe("recipient-policy reconciler when a blocked device may still be approved", () => {
	it.each<[string, (db: Db) => void]>([
		["the person was not removed", () => undefined],
		[
			"the person was added back",
			(db) => {
				ownerChange(db, 1, ["remove", "identity-b"]);
				ownerChange(db, 2, ["add", "identity-b"]);
			},
		],
		[
			"the person's recipient status is unknown",
			(db) => {
				ownerChange(db, 1, ["remove", "identity-b"]);
				setRecipientStatus(db, "identity-b", "unknown");
			},
		],
		[
			"the person's row was revoked by something else",
			(db) =>
				db
					.prepare(
						`UPDATE project_recipients SET status = 'revoked', provenance = 'review_resolution',
						 updated_at = ? WHERE recipient_id = 'identity-b'`,
					)
					.run(minutesIn(1)),
		],
		[
			"the owner removed a Team with the person's id",
			(db) => {
				db.prepare("DELETE FROM project_recipients WHERE recipient_id = 'identity-b'").run();
				insertTeamRecipient(db, "identity-b", ["identity-a"]);
				ownerChange(db, 1, ["remove", "identity-b", "team"]);
			},
		],
		[
			"a Team still approves it",
			(db) => {
				insertTeamRecipient(db, "team-b", ["identity-b"]);
				ownerChange(db, 1, ["remove", "identity-b"]);
			},
		],
		[
			"its Team's recipient status is unknown",
			(db) => {
				insertTeamRecipient(db, "team-b", ["identity-b"]);
				ownerChange(db, 1, ["remove", "identity-b"]);
				setRecipientStatus(db, "team-b", "unknown");
			},
		],
		[
			"its membership in the Team is unclear",
			(db) => {
				insertTeamRecipient(db, "team-b", ["identity-b"]);
				ownerChange(db, 1, ["remove", "identity-b"]);
				db.prepare("UPDATE policy_team_memberships SET status = 'unknown'").run();
			},
		],
		[
			"it moved to an approved person",
			(db) => {
				ownerChange(db, 1, ["remove", "identity-b"]);
				bindInDevices(db, 2, "device-b", "identity-a");
			},
		],
		[
			"it moved to someone who was never a recipient",
			(db) => {
				ownerChange(db, 1, ["remove", "identity-b"]);
				bindInDevices(db, 2, "device-b", "identity-c");
			},
		],
		[
			"its binding no longer exists",
			(db) => {
				ownerChange(db, 1, ["remove", "identity-b"]);
				db.prepare("DELETE FROM identity_devices WHERE device_id = 'device-b'").run();
			},
		],
		[
			"its binding had already ended",
			(db) => {
				db.prepare(
					"UPDATE identity_devices SET status = 'removed' WHERE device_id = 'device-b'",
				).run();
				ownerChange(db, 1, ["remove", "identity-b"]);
			},
		],
	])("keeps the device's access when %s", async (_name, change) => {
		// Arrange
		const f = sharedWithPersonB();
		ownerChange(f.db, 0, ["add", "identity-pending"]);
		change(f.db);

		// Act and assert
		await expectNothingRevoked(f, ["device-b", "device-keep"]);
	});

	it("keeps the device's access when the owner adds the person back during the pass", async () => {
		const f = sharedWithPersonB();
		ownerChange(f.db, 1, ["remove", "identity-b"], ["add", "identity-pending"]);
		duringSnapshot(f.effects, () => ownerChange(f.db, 2, ["add", "identity-b"]));

		await expectNothingRevoked(f, ["device-b", "device-keep"]);
	});
});

describe("recipient-policy reconciler when a device joined the removed person later", () => {
	it.each<[string, (db: Db) => void]>([
		["was first bound to them after it", (db) => insertBinding(db, "device-late", "identity-b", 3)],
		[
			"moved to them after it",
			(db) => {
				insertBinding(db, "device-late", "identity-c");
				bindInDevices(db, 3, "device-late", "identity-b");
			},
		],
		[
			"moved to them at the coordinator after it",
			(db) => {
				insertBinding(db, "device-late", "identity-c");
				adoptMove(db, 3, "device-late", "identity-b");
			},
		],
		[
			"left them before it and came back after it",
			(db) => {
				insertBinding(db, "device-late", "identity-b", -1);
				bindInDevices(db, 0, "device-late", "identity-c");
				bindInDevices(db, 3, "device-late", "identity-b");
			},
		],
		[
			"was removed and bound to them again after it",
			(db) => {
				insertBinding(db, "device-late", "identity-b");
				removeDevice(db, 2, "device-late");
				bindInDevices(db, 3, "device-late", "identity-b");
				expect(storedBinding(db, "device-late")).toMatchObject({
					created_at: minutesIn(0),
					assignment_version: 0,
				});
			},
		],
		[
			"had moved to them before it, then was removed and bound to them again",
			(db) => {
				insertBinding(db, "device-late", "identity-c");
				bindInDevices(db, 0, "device-late", "identity-b");
				removeDevice(db, 2, "device-late");
				bindInDevices(db, 3, "device-late", "identity-b");
				expect(storedBinding(db, "device-late")).toMatchObject({
					created_at: minutesIn(0),
					assignment_version: 1,
				});
			},
		],
		[
			"was bound to them again at the moment of it",
			(db) => {
				insertBinding(db, "device-late", "identity-b");
				removeDevice(db, 0, "device-late");
				bindInDevices(db, 1, "device-late", "identity-b");
			},
		],
		[
			"has a binding with no readable time",
			(db) => {
				insertBinding(db, "device-late", "identity-b");
				db.prepare(
					"UPDATE identity_devices SET updated_at = '' WHERE device_id = 'device-late'",
				).run();
			},
		],
	])("doesn't treat the removal as covering a device that %s", async (_name, bind) => {
		// Arrange: the coordinator still lists a device that belongs to the removed person only now.
		const f = sharedWithPersonB();
		f.members.delete("device-b");
		f.members.add("device-late");
		enroll(f.effects, "device-late", "identity-b");
		ownerChange(f.db, 1, ["remove", "identity-b"], ["add", "identity-pending"]);
		bind(f.db);

		// Act and assert
		await expectNothingRevoked(f, ["device-keep", "device-late"]);
	});

	it("revokes a device that was removed and bound to them again before the removal", async () => {
		const f = sharedWithPersonB();
		removeDevice(f.db, 1, "device-b");
		bindInDevices(f.db, 2, "device-b", "identity-b");
		ownerChange(f.db, 3, ["remove", "identity-b"], ["add", "identity-pending"]);

		const outcome = await reconcileRefused(f.db, f.effects);

		expect(outcome).toMatchObject({ ...BLOCKED, revokedDeviceIds: ["device-b"] });
		expect([...f.members]).toEqual(["device-keep"]);
	});

	it("keeps waiting for a device bound to them again after the removal and then renamed", async () => {
		// Arrange
		const f = sharedWithPersonB();
		ownerChange(f.db, 1, ["remove", "identity-b"], ["add", "identity-pending"]);
		removeDevice(f.db, 2, "device-b");
		await checkEnrollment(f.db, 3, "device-b", "identity-b", "Bound again");
		await checkEnrollment(f.db, 4, "device-b", "identity-b", "Renamed");
		expect(storedBinding(f.db, "device-b")).toMatchObject({
			display_name: "Renamed",
			status: "active",
			assignment_version: 0,
			created_at: minutesIn(0),
		});

		// Act and assert
		await expectNothingRevoked(f, ["device-b", "device-keep"]);
	});
});

describe("recipient-policy reconciler when the coordinator must confirm a removed person's device", () => {
	it.each<[string, (listed: Enrollments) => Enrollments]>([
		["moved it to an approved person", (listed) => relist(listed, { identityId: "identity-a" })],
		["moved it to someone else", (listed) => relist(listed, { identityId: "identity-c" })],
		["lists it without a person", (listed) => relist(listed, { identityId: null })],
		["disabled it", (listed) => relist(listed, { enabled: false })],
		["no longer lists it", (listed) => listed.filter((item) => item.deviceId !== "device-b")],
		["lists it twice", (listed) => [...listed, enrollment("device-b", "identity-b")]],
		[
			"can't be read",
			() => {
				throw new Error("recipient_policy_snapshot_not_fresh");
			},
		],
	])("keeps the device's access when the coordinator %s", async (_name, change) => {
		const f = sharedWithPersonB();
		ownerChange(f.db, 1, ["remove", "identity-b"], ["add", "identity-pending"]);
		onListing(f.effects, change);

		await expectNothingRevoked(f, ["device-b", "device-keep"]);
	});

	it("revokes only the device that is still theirs at the coordinator", async () => {
		const f = sharedWithPersonB();
		insertBinding(f.db, "device-b2", "identity-b");
		f.members.add("device-b2");
		enroll(f.effects, "device-b2", "identity-a");
		ownerChange(f.db, 1, ["remove", "identity-b"], ["add", "identity-pending"]);

		const outcome = await reconcileRefused(f.db, f.effects);

		expect(outcome).toMatchObject({ ...BLOCKED, revokedDeviceIds: ["device-b"] });
		expect([...f.members].toSorted()).toEqual(["device-b2", "device-keep"]);
		expect(deniedDevices(f.db)).toEqual(["device-b"]);
	});

	it("still revokes a deactivated person's device when enrollments can't be read", async () => {
		// Arrange
		const f = sharedWithPersonB();
		f.members.add("device-c");
		f.db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'identity-c'").run();
		ownerChange(f.db, 1, ["remove", "identity-b"], ["add", "identity-pending"]);
		let readable = false;
		onListing(f.effects, (listed) => {
			if (!readable) throw new Error("recipient_policy_snapshot_not_fresh");
			return listed;
		});

		// Act
		const unread = await reconcileRefused(f.db, f.effects);
		readable = true;
		const read = await reconcileRefused(f.db, f.effects);

		// Assert
		expect(unread).toMatchObject({ ...BLOCKED, revokedDeviceIds: ["device-c"] });
		expect(read).toMatchObject({ ...BLOCKED, revokedDeviceIds: ["device-b"] });
		expect([...f.members]).toEqual(["device-keep"]);
	});

	it("reads enrollments once for this Space however many devices are removed", async () => {
		const f = sharedWithPersonB();
		for (const deviceId of ["device-b2", "device-b3"]) {
			insertBinding(f.db, deviceId, "identity-b");
			f.members.add(deviceId);
			enroll(f.effects, deviceId, "identity-b");
		}
		ownerChange(f.db, 1, ["remove", "identity-b"], ["add", "identity-pending"]);

		const outcome = await reconcileRefused(f.db, f.effects);

		expect(outcome.revokedDeviceIds).toEqual(["device-b", "device-b2", "device-b3"]);
		expect(f.listings.mock.calls).toEqual([
			[{ canonicalProjectIdentity: PROJECT, scopeId: SCOPE }],
		]);

		// Act and assert: with no removed device left on the Project, there is nothing to confirm.
		await reconcileRefused(f.db, f.effects);
		expect(f.listings).toHaveBeenCalledOnce();
	});

	it("reads no enrollments for a deactivated person's device", async () => {
		const f = sharedWithPersonB();
		ownerChange(f.db, 0, ["add", "identity-pending"]);
		f.db.prepare("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'identity-b'").run();

		const outcome = await reconcileRefused(f.db, f.effects);

		expect(outcome).toMatchObject({ ...BLOCKED, revokedDeviceIds: ["device-b"] });
		expect(f.listings).not.toHaveBeenCalled();
	});

	it.each<[string, (db: Db) => void]>([
		["the owner adds the person back", (db) => ownerChange(db, 2, ["add", "identity-b"])],
		["the device moves", (db) => bindInDevices(db, 2, "device-b", "identity-c")],
		[
			"the device moves to another person whom the owner removes",
			(db) => {
				ownerChange(db, 2, ["add", "identity-c"]);
				bindInDevices(db, 3, "device-b", "identity-c");
				ownerChange(db, 4, ["remove", "identity-c"]);
			},
		],
		[
			"the device is removed and bound to the person again",
			(db) => {
				removeDevice(db, 2, "device-b");
				bindInDevices(db, 3, "device-b", "identity-b");
			},
		],
		[
			"an approved Team gains the person",
			(db) => insertTeamRecipient(db, "team-b", ["identity-b"]),
		],
	])("keeps the device's access when %s during the enrollment read", async (_name, change) => {
		const f = sharedWithPersonB();
		ownerChange(f.db, 1, ["remove", "identity-b"], ["add", "identity-pending"]);
		onListing(f.effects, (listed) => {
			change(f.db);
			return listed;
		});

		await expectNothingRevoked(f, ["device-b", "device-keep"]);
	});
});

type Enrollments = RecipientPolicyBoundaryEnrollment[];

/** The listing with what the coordinator now holds for device-b. */
function relist(
	listed: Enrollments,
	changes: Partial<RecipientPolicyBoundaryEnrollment>,
): Enrollments {
	return listed.map((item) => (item.deviceId === "device-b" ? { ...item, ...changes } : item));
}

function onListing(
	effects: RecipientPolicyReconcilerEffects,
	change: (listed: Enrollments) => Enrollments,
): void {
	const enrolled = effects.listBoundaryEnrollments;
	effects.listBoundaryEnrollments = async (input) => change(await enrolled(input));
}

/** One blocked pass that leaves the coordinator and the local denials alone. */
async function expectNothingRevoked(
	f: ReturnType<typeof sharedWithPersonB>,
	members: string[],
): Promise<void> {
	const outcome = await reconcileRefused(f.db, f.effects);

	expect(outcome).toMatchObject({ ...BLOCKED, revokedDeviceIds: [] });
	expect(f.effects.revoke).not.toHaveBeenCalled();
	expect([...f.members].toSorted()).toEqual(members);
	expect(deniedDevices(f.db)).toEqual([]);
}

/**
 * A Project shared with identity-a and identity-b, whose devices have access and are enrolled
 * as theirs. identity-c and identity-pending are known people who don't receive it.
 */
function sharedWithPersonB() {
	const db = new Database(":memory:");
	opened.push(db);
	initTestSchema(db);
	insertPolicyGraph(db);
	insertDirectRecipient(db, "identity-b", "device-b");
	const now = minutesIn(0);
	const insertPerson = db.prepare(
		`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		 VALUES (?, ?, 0, ?, ?, ?)`,
	);
	insertPerson.run("identity-c", "identity-c", "active", now, now);
	insertPerson.run("identity-pending", "identity-pending", "pending", now, now);
	insertBinding(db, "device-c", "identity-c");
	const f = harness(["device-b", "device-keep"]);
	const listings = vi.mocked(f.effects.listBoundaryEnrollments);
	enroll(f.effects, "device-b", "identity-b");
	return { db, ...f, listings };
}

function minutesIn(minutes: number): string {
	return new Date(BASE_TIME + minutes * 60_000).toISOString();
}

function insertBinding(db: Db, deviceId: string, identityId: string, minute = 0): void {
	db.prepare(
		`INSERT INTO identity_devices(
		 device_id, identity_id, display_name, status, provenance, revision, migration_state,
		 idempotency_key, created_at, updated_at
		 ) VALUES (?, ?, ?, 'active', 'test', '1', 'native', ?, ?, ?)`,
	).run(deviceId, identityId, deviceId, `device:${deviceId}`, minutesIn(minute), minutesIn(minute));
}

/** Changes recipients through the review and commit the owner uses. */
function ownerChange(
	db: Db,
	minute: number,
	...changes: Array<[action: "add" | "remove", recipientId: string, kind?: "identity" | "team"]>
): void {
	const request = {
		version: 1,
		changes: changes.map(([action, id, kind]) => ({
			canonicalProjectIdentity: PROJECT,
			recipient:
				kind === "team"
					? { recipientKind: "team", teamId: id }
					: { recipientKind: "identity", identityId: id },
			action,
		})),
	};
	const { reviewedPolicyDigest } = previewRecipientPolicyEdges(db, request);
	const committed = commitRecipientPolicyEdges(
		db,
		{ ...request, reviewedPolicyDigest },
		{ now: () => minutesIn(minute) },
	);
	expect(committed.status).toBe("applied");
}

function atMinute<T>(minute: number, work: () => T): T {
	vi.useFakeTimers({ toFake: ["Date"], now: BASE_TIME + minute * 60_000 });
	try {
		return work();
	} finally {
		vi.useRealTimers();
	}
}

/** Pairs the device if needed and binds it through the review and confirmation in Devices. */
function bindInDevices(db: Db, minute: number, deviceId: string, identityId: string): void {
	const inventory = {
		localDeviceId: "device-keep",
		coordinator: { availability: "available" as const, safeErrorCode: null, enrollments: [] },
	};
	const request = {
		bindings: [{ deviceId, targetIdentityId: identityId, confirmed: true, allowRebind: true }],
	};
	const committed = atMinute(minute, () => {
		db.prepare(
			`INSERT OR IGNORE INTO sync_peers(peer_device_id, name, public_key, pinned_fingerprint, created_at)
			 VALUES (?, ?, ?, ?, ?)`,
		).run(
			deviceId,
			deviceId,
			`pk-${deviceId}`,
			fingerprintPublicKey(`pk-${deviceId}`),
			minutesIn(minute),
		);
		const { reviewedInventoryDigest } = previewDeviceIdentityBindings(db, inventory, request);
		return commitDeviceIdentityBindings(
			db,
			{ localActorId: "identity-a", localDeviceId: "device-keep" },
			inventory,
			{ ...request, reviewedInventoryDigest },
		);
	});
	expect(committed).toMatchObject({ status: "applied", writeCount: 1 });
	expect(storedBinding(db, deviceId)).toMatchObject({
		identity_id: identityId,
		status: "active",
		updated_at: minutesIn(minute),
	});
}

/** Moves a device as the enrollment check does for a coordinator rebind, which records no review. */
function adoptMove(db: Db, minute: number, deviceId: string, identityId: string): void {
	const before = db
		.prepare(
			`SELECT identity_id AS identityId, assignment_version AS assignmentVersion
			 FROM identity_devices WHERE device_id = ?`,
		)
		.get(deviceId) as { identityId: string; assignmentVersion: number };
	const moved = db.transaction(() =>
		assignIdentityDeviceInTransaction(db, {
			deviceId,
			targetIdentityId: identityId,
			expectation: { kind: "existing", ...before },
			now: minutesIn(minute),
		}),
	)();
	expect(moved.changed).toBe(true);
}

/** One enrollment check that finds the device listed for this person under this name. */
async function checkEnrollment(
	db: Db,
	minute: number,
	deviceId: string,
	identityId: string,
	displayName: string,
): Promise<void> {
	const checked = await reconcileCoordinatorEnrollmentSnapshot(db, {
		coordinatorId: "coord",
		groupId: "group",
		now: minutesIn(minute),
		consumedTeamInvites: [],
		enrollments: [
			{
				group_id: "group",
				device_id: deviceId,
				public_key: `pk-${deviceId}`,
				fingerprint: `fp-${deviceId}`,
				identity_id: identityId,
				display_name: displayName,
				enabled: 1,
				created_at: minutesIn(minute),
			},
		],
	});
	expect(checked.issues).toEqual([]);
}

/** Removes a device as its owner does, which ends its binding but keeps the row. */
function removeDevice(db: Db, minute: number, deviceId: string): void {
	const input = { localDeviceId: "device-keep", reason: "local", deviceIds: [deviceId] } as const;
	atMinute(minute, () => removePairingState(db, input));
	expect(storedBinding(db, deviceId)).toMatchObject({ status: "removed" });
}

function storedBinding(db: Db, deviceId: string): unknown {
	return db.prepare("SELECT * FROM identity_devices WHERE device_id = ?").get(deviceId);
}

function duringSnapshot(effects: RecipientPolicyReconcilerEffects, work: () => void): void {
	const snapshot = effects.snapshot;
	effects.snapshot = async (input) => {
		work();
		return snapshot(input);
	};
}

function revokeBinding(db: Db, deviceId: string): void {
	db.prepare("UPDATE identity_devices SET status = 'revoked' WHERE device_id = ?").run(deviceId);
}

function setRecipientStatus(db: Db, recipientId: string, status: string): void {
	db.prepare("UPDATE project_recipients SET status = ? WHERE recipient_id = ?").run(
		status,
		recipientId,
	);
}

/** Someone who hasn't finished joining, which blocks everything their Team approves. */
function addPendingMember(db: Db, teamId: string, membershipStatus = "active"): void {
	const now = new Date(BASE_TIME).toISOString();
	db.prepare(
		`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		 VALUES ('identity-joining', 'Joining', 0, 'pending', ?, ?)`,
	).run(now, now);
	db.prepare(
		`INSERT INTO policy_team_memberships(
		 team_id, identity_id, role, status, provenance, revision, migration_state,
		 idempotency_key, created_at, updated_at
		 ) VALUES (?, 'identity-joining', 'member', ?, 'test', '1', 'native', 'joining', ?, ?)`,
	).run(teamId, membershipStatus, now, now);
}

function decideForTeam(db: Db, teamId: string, deviceId: string, decision: string): void {
	const now = new Date(BASE_TIME).toISOString();
	db.prepare(
		`INSERT OR REPLACE INTO policy_team_device_decisions(
		 team_id, device_id, decision, assignment_version, provenance, revision, created_at, updated_at
		 ) VALUES (?, ?, ?, 0, 'test', '1', ?, ?)`,
	).run(teamId, deviceId, decision, now, now);
}

/** Who is denied when `change` and an unrelated pending recipient arrive during the last refusal. */
async function denialsAfter(
	{ direct, reviewed = false }: { direct: boolean; reviewed?: boolean },
	change: (db: Db) => unknown,
): Promise<string[]> {
	const f = refusedLast(["device-keep"]);
	insertDirectRecipient(f.db, "identity-b", "device-b");
	insertTeamRecipient(f.db, "team-b", ["identity-b"]);
	if (!direct) setRecipientStatus(f.db, "identity-b", "revoked");
	if (reviewed) {
		f.db.prepare("UPDATE policy_teams SET device_eligibility_mode = 'reviewed_allowlist'").run();
		f.db.prepare("UPDATE policy_team_memberships SET status = 'reviewed_active'").run();
		decideForTeam(f.db, "team-b", "device-b", "included");
	}
	enroll(f.effects, "device-b", "identity-b");
	f.whileRefusing(() => {
		insertDirectRecipient(f.db, "identity-pending", "device-pending", "pending");
		change(f.db);
	});
	const outcome = await reconcileRefused(f.db, f.effects);
	expect(outcome).toMatchObject({ ...REFUSED, grantedDeviceIds: ["device-b", "device-new"] });
	expect(f.effects.refresh).not.toHaveBeenCalled();
	expect(f.effects.revoke).not.toHaveBeenCalled();
	expect(pendingRefreshCount(f.db)).toBe(1);
	return deniedDevices(f.db);
}

const SHARED_ID = "shared-id";

/** How device-b is approved: directly, or through a Team its person is in. */
type SharedIdApproval = "direct" | "team";

function setSharedIdStatus(db: Db, kind: "identity" | "team", status: string): void {
	db.prepare(
		"UPDATE project_recipients SET status = ? WHERE recipient_kind = ? AND recipient_id = ?",
	).run(status, kind, SHARED_ID);
}

/**
 * Real admission after `change` arrives during the last refusal, while a person and a Team that
 * doesn't include them are both recipients under one id. A pending person blocks derivation, and
 * device-c loses its enrollment, so revoking it refreshes the membership cache.
 */
async function admissionsWithSharedId(
	approval: SharedIdApproval,
	change: (db: Db) => void,
): Promise<{ atRefresh: string[][]; afterDaemonRefresh: string[] }> {
	const f = refusedLast(["device-keep"]);
	const direct = approval === "direct";
	const owners = direct
		? { "device-b": SHARED_ID, "device-c": "identity-c" }
		: { "device-b": "identity-b", "device-c": SHARED_ID };
	for (const [deviceId, identityId] of Object.entries(owners)) {
		insertDirectRecipient(f.db, identityId, deviceId);
		enroll(f.effects, deviceId, identityId);
	}
	insertTeamRecipient(f.db, SHARED_ID, [direct ? "identity-a" : "identity-b"]);
	if (!direct) setRecipientStatus(f.db, "identity-b", "revoked");
	f.whileRefusing(() => {
		insertDirectRecipient(f.db, "identity-pending", "device-pending", "pending");
		unenroll(f.effects, "device-c");
		change(f.db);
	});
	const atRefresh: string[][] = [];
	vi.mocked(f.effects.refresh).mockImplementation(async () => {
		await refreshMembershipCache(f);
		atRefresh.push(admittedDevices(f.db));
	});

	const outcome = await reconcileRefused(f.db, f.effects);

	expect(outcome).toMatchObject({ status: "stale", revokedDeviceIds: ["device-c"] });
	expect(outcome.grantedDeviceIds).toContain("device-b");
	expect(f.members.has("device-b")).toBe(true);
	expect(pendingRefreshCount(f.db)).toBe(1);
	await refreshMembershipCache(f);
	return { atRefresh, afterDaemonRefresh: admittedDevices(f.db) };
}

/** Runs the daemon's membership refresh against the harness's coordinator members. */
async function refreshMembershipCache(f: { db: Db; members: Set<string> }): Promise<void> {
	const scope = cacheScope({
		scope_id: SCOPE,
		kind: "managed_project",
		coordinator_id: "coord",
		group_id: "group",
		membership_epoch: 1,
	});
	const refreshed = await refreshFixtureScopeMembershipCache(f.db, {
		coordinatorId: "coord",
		groupIds: ["group"],
		fetchers: {
			listScopes: async () => [scope],
			listMemberships: async () => [...f.members].map((deviceId) => cacheMember(scope, deviceId)),
		},
	});
	expect(refreshed.status).toBe("refreshed");
}

/** Devices that sync would let into this Space, from the cache and local denials together. */
function admittedDevices(db: Db): string[] {
	return ["device-b", "device-c", "device-keep", "device-new", "device-z"].filter(
		(deviceId) => getCachedScopeAuthorization(db, { deviceId, scopeId: SCOPE }).authorized,
	);
}

function rebind(db: Db, deviceId: string, identityId: string): void {
	db.prepare("UPDATE identity_devices SET identity_id = ? WHERE device_id = ?").run(
		identityId,
		deviceId,
	);
}

function takeLease(db: Db): void {
	db.prepare(
		"UPDATE recipient_policy_authority_states SET lease_owner = 'worker-other' WHERE canonical_project_identity = ?",
	).run(PROJECT);
}

function deniedDevices(db: Db): string[] {
	return listRecipientPolicyDenyOverlays(db, PROJECT).map((overlay) => overlay.deviceId);
}

function enroll(
	effects: RecipientPolicyReconcilerEffects,
	deviceId: string,
	identityId: string,
): void {
	const enrolled = effects.listBoundaryEnrollments;
	effects.listBoundaryEnrollments = async (input) => [
		...(await enrolled(input)),
		enrollment(deviceId, identityId),
	];
}

function unenroll(effects: RecipientPolicyReconcilerEffects, deviceId: string): void {
	const enrolled = effects.listBoundaryEnrollments;
	effects.listBoundaryEnrollments = async (input) =>
		(await enrolled(input)).filter((item) => item.deviceId !== deviceId);
}

/** Approves `device-keep` and `device-new` beside a device that the coordinator refuses. */
function refusedWith(revokedDeviceId: string, active: string[]) {
	const db = new Database(":memory:");
	opened.push(db);
	initTestSchema(db);
	insertPolicyGraph(db);
	return { db, ...refusingHarness(db, active, revokedDeviceId) };
}

function refusedLast(active: string[]) {
	return refusedWith("device-z", active);
}

/** Runs `work` in the enrollment read that follows this pass's grants. */
function afterGrants(
	f: { calls: string[]; effects: RecipientPolicyReconcilerEffects },
	work: () => void,
): void {
	const enrolled = f.effects.listBoundaryEnrollments;
	f.effects.listBoundaryEnrollments = async (input) => {
		const sinceSnapshot = f.calls.slice(f.calls.lastIndexOf("snapshot"));
		if (sinceSnapshot.some((call) => call.startsWith("grant:"))) work();
		return enrolled(input);
	};
}

function reconcileRefused(
	db: InstanceType<typeof Database>,
	effects: RecipientPolicyReconcilerEffects,
	signal?: AbortSignal,
) {
	return reconcileRecipientPolicyProject(
		db,
		{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-refused", signal },
		effects,
	);
}

function enrollment(deviceId: string, identityId: string) {
	return {
		deviceId,
		identityId,
		publicKey: `pk-${deviceId}`,
		fingerprint: `fp-${deviceId}`,
		enabled: true,
	};
}

function pendingRefreshCount(db: InstanceType<typeof Database>): unknown {
	return db
		.prepare(
			`SELECT COUNT(*) FROM recipient_policy_reconciliation_steps
			 WHERE step_key GLOB 'refresh:*' AND status != 'completed'`,
		)
		.pluck()
		.get();
}

/** A harness whose coordinator already revoked one approved device and refuses to grant it. */
function refusingHarness(
	db: InstanceType<typeof Database>,
	active: string[],
	revokedDeviceId: string,
) {
	insertDirectRecipient(db, "identity-revoked", revokedDeviceId);
	const base = harness(active);
	const enrolled = base.effects.listBoundaryEnrollments;
	const grant = base.effects.grant;
	let duringRefusal: () => unknown = () => undefined;
	base.effects.listBoundaryEnrollments = async (input) => [
		...(await enrolled(input)),
		enrollment(revokedDeviceId, "identity-revoked"),
	];
	base.effects.grant = async (input) => {
		if (input.deviceId !== revokedDeviceId) return grant(input);
		base.calls.push(`refuse:${input.deviceId}`);
		duringRefusal();
		throw new Error(RECIPIENT_POLICY_GRANT_REVOKED_CODE);
	};
	return {
		...base,
		whileRefusing: (work: () => unknown) => {
			duringRefusal = work;
		},
	};
}

/** Adds identity-b and identity-c as direct recipients, each with a device, then removes both. */
function withdrawTwoPeople(db: InstanceType<typeof Database>): void {
	insertDirectRecipient(db, "identity-b", "device-b");
	insertDirectRecipient(db, "identity-c", "device-c");
	db.prepare(
		"UPDATE actors SET status = 'deactivated' WHERE actor_id IN ('identity-b', 'identity-c')",
	).run();
}

function insertTeamRecipient(
	db: InstanceType<typeof Database>,
	teamId: string,
	memberIds: string[],
): void {
	const now = new Date(BASE_TIME).toISOString();
	db.prepare(
		`INSERT INTO policy_teams(
		 team_id, display_name, status, provenance, revision, migration_state,
		 idempotency_key, created_at, updated_at
		 ) VALUES (?, ?, 'active', 'test', '1', 'native', ?, ?, ?)`,
	).run(teamId, teamId, `team:${teamId}`, now, now);
	for (const identityId of memberIds) {
		db.prepare(
			`INSERT INTO policy_team_memberships(
			 team_id, identity_id, role, status, provenance, revision, migration_state,
			 idempotency_key, created_at, updated_at
			 ) VALUES (?, ?, 'member', 'active', 'test', '1', 'native', ?, ?, ?)`,
		).run(teamId, identityId, `membership:${teamId}:${identityId}`, now, now);
	}
	db.prepare(
		`INSERT INTO project_recipients(
		 canonical_project_identity, recipient_kind, recipient_id, status, provenance,
		 policy_revision, migration_state, idempotency_key, created_at, updated_at
		 ) VALUES (?, 'team', ?, 'active', 'test', '1', 'native', ?, ?, ?)`,
	).run(PROJECT, teamId, `recipient:team:${teamId}`, now, now);
}

function insertDirectRecipient(
	db: InstanceType<typeof Database>,
	identityId: string,
	deviceId: string,
	status = "active",
): void {
	const now = new Date(BASE_TIME).toISOString();
	db.prepare(
		`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		 VALUES (?, ?, 0, ?, ?, ?)`,
	).run(identityId, identityId, status, now, now);
	db.prepare(
		`INSERT INTO identity_devices(
		 device_id, identity_id, display_name, status, provenance, revision, migration_state,
		 idempotency_key, created_at, updated_at
		 ) VALUES (?, ?, ?, 'active', 'test', '1', 'native', ?, ?, ?)`,
	).run(deviceId, identityId, deviceId, `device:${deviceId}`, now, now);
	db.prepare(
		`INSERT INTO project_recipients(
		 canonical_project_identity, recipient_kind, recipient_id, status, provenance,
		 policy_revision, migration_state, idempotency_key, created_at, updated_at
		 ) VALUES (?, 'identity', ?, 'active', 'test', '1', 'native', ?, ?, ?)`,
	).run(PROJECT, identityId, `recipient:${identityId}`, now, now);
}

const reconcileAdopted = (
	db: InstanceType<typeof Database>,
	effects: RecipientPolicyReconcilerEffects,
) =>
	reconcileRecipientPolicyProject(
		db,
		{ canonicalProjectIdentity: PROJECT, leaseOwner: "worker-adopted" },
		effects,
	);

describe("a Project whose group the coordinator has adopted", () => {
	it("gets no request and no local refusal, and stays active", async () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			insertPolicyGraph(db);
			insertActiveAuthority(db);
			// One member that the records don't expect, and one device that is missing.
			const { calls, effects } = harness(["device-keep", "device-old"]);
			effects.groupAdopted = vi.fn(async () => true);

			const outcome = await reconcileAdopted(db, effects);

			expect(outcome).toMatchObject({
				status: "waiting",
				safeErrorCode: "recipient_policy_group_adopted",
				grantedDeviceIds: [],
				revokedDeviceIds: [],
			});
			expect(calls).toEqual([]);
			expect(effects.listBoundaryEnrollments).not.toHaveBeenCalled();
			expect(effects.groupAdopted).toHaveBeenCalledExactlyOnceWith({
				canonicalProjectIdentity: PROJECT,
				scopeId: SCOPE,
			});
			expect(db.prepare("SELECT COUNT(*) FROM recipient_policy_deny_overlays").pluck().get()).toBe(
				0,
			);
			expect(
				db
					.prepare(
						"SELECT authority_state, last_attempt_at IS NOT NULL AS tried FROM recipient_policy_authority_states",
					)
					.get(),
			).toEqual({ authority_state: "active", tried: 1 });
		} finally {
			db.close();
		}
	});

	it("changes members as before while the group isn't adopted", async () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			insertPolicyGraph(db);
			insertActiveAuthority(db);
			const { calls, effects } = harness(["device-keep", "device-old"]);
			effects.groupAdopted = async () => false;

			await reconcileAdopted(db, effects);

			expect(calls).toContain("revoke:device-old");
			expect(calls).toContain("grant:device-new");
		} finally {
			db.close();
		}
	});

	it("gets no new Space", async () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			insertPolicyGraph(db);
			db.prepare("DELETE FROM project_scope_mappings").run();
			db.prepare("UPDATE project_recipients SET provenance = 'user'").run();
			const { calls, effects } = harness([]);
			effects.groupAdopted = vi.fn(async () => true);
			effects.provisionBoundary = vi.fn(async () => {});

			const outcome = await reconcileAdopted(db, effects);

			expect(outcome.safeErrorCode).toBe("recipient_policy_group_adopted");
			expect(effects.provisionBoundary).not.toHaveBeenCalled();
			expect(effects.groupAdopted).toHaveBeenCalledExactlyOnceWith({
				canonicalProjectIdentity: PROJECT,
				scopeId: null,
			});
			expect(calls).toEqual([]);
		} finally {
			db.close();
		}
	});
});

const seeAdoption = (db: InstanceType<typeof Database>) =>
	rememberAdoptedCoordinatorGroup(db, { coordinatorUrl: "coord", groupId: "group" });

describe("a pass that is running when its group is adopted", () => {
	it.each([
		["the member list", "snapshot", ["device-keep", "device-old"]],
		["the device list", "listBoundaryEnrollments", ["device-keep", "device-new"]],
	] as const)(
		"refuses nothing once another pass saw it while %s loaded",
		async (_n, read, active) => {
			const db = new Database(":memory:");
			try {
				initTestSchema(db);
				insertPolicyGraph(db);
				insertActiveAuthority(db);
				const { calls, effects } = harness([...active]);
				// One enrolled device is disabled, which the job would also refuse locally.
				const enrolled = await effects.listBoundaryEnrollments({
					canonicalProjectIdentity: PROJECT,
					scopeId: SCOPE,
				});
				const disabled = enrolled.map((device) => ({
					...device,
					enabled: device.deviceId !== "device-new",
				}));
				vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue(disabled);
				const load = vi.mocked(effects[read]).getMockImplementation() as never as (
					input: unknown,
				) => Promise<never>;
				vi.mocked(effects[read]).mockImplementation((async (input: unknown) => {
					seeAdoption(db);
					return await load(input);
				}) as never);
				effects.groupAdopted = async () => false;

				const outcome = await reconcileAdopted(db, effects);

				expect(outcome.safeErrorCode).toBe("recipient_policy_group_adopted");
				expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([]);
				expect(calls.filter((call) => /^(revoke|grant):/u.test(call))).toEqual([]);
			} finally {
				db.close();
			}
		},
	);

	it.each([
		["the adoption read", "groupAdopted"],
		["the member list load", "snapshot"],
		["the device list load", "listBoundaryEnrollments"],
	] as const)("writes no refusal after losing its lease during %s", async (_name, read) => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			insertPolicyGraph(db);
			insertActiveAuthority(db);
			const { calls, effects } = harness(["device-keep", "device-old"]);
			effects.groupAdopted = vi.fn(async () => false);
			const slow = effects[read] as ReturnType<typeof vi.fn>;
			const load = slow.getMockImplementation() as (input: unknown) => Promise<unknown>;
			slow.mockImplementation(async (input: unknown) => {
				const answer = await load(input);
				effects.now = () => new Date(BASE_TIME + 86_400_000).toISOString();
				return answer;
			});

			const outcome = await reconcileAdopted(db, effects);

			expect(outcome.safeErrorCode).toBe("recipient_policy_lease_lost");
			if (read !== "listBoundaryEnrollments") {
				expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([]);
				expect(calls.filter((call) => /^(revoke|grant):/u.test(call))).toEqual([]);
			}
		} finally {
			db.close();
		}
	});
});

/** Whether another connection could write now. */
function canWrite(db: InstanceType<typeof Database>): boolean {
	try {
		db.exec("BEGIN IMMEDIATE; ROLLBACK");
		return true;
	} catch {
		return false;
	}
}

describe("a running pass after adoption is seen", () => {
	it("holds the write lock while it reads the adoption record to stage a refusal", async () => {
		const directory = mkdtempSync(join(tmpdir(), "codemem-reconciler-lock-"));
		const path = join(directory, "device.sqlite");
		const writable: boolean[] = [];
		const db: InstanceType<typeof Database> = new Database(path, {
			verbose: (sql) => {
				if (db.inTransaction && String(sql).includes("adopted_coordinator_groups"))
					writable.push(canWrite(other));
			},
		});
		const other = new Database(path, { timeout: 0 });
		try {
			initTestSchema(db);
			insertPolicyGraph(db);
			insertActiveAuthority(db);
			// One member is withdrawn by policy and one by a disabled enrollment.
			const { effects } = harness(["device-keep", "device-old", "device-new"]);
			const enrolled = await effects.listBoundaryEnrollments({
				canonicalProjectIdentity: PROJECT,
				scopeId: SCOPE,
			});
			vi.mocked(effects.listBoundaryEnrollments).mockResolvedValue(
				enrolled.map((device) => ({ ...device, enabled: device.deviceId !== "device-new" })),
			);
			effects.groupAdopted = async () => false;

			await reconcileAdopted(db, effects);

			expect(writable.length).toBeGreaterThan(1);
			expect(writable).not.toContain(true);
		} finally {
			other.close();
			db.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it.each([
		["device-keep", "a member that is expected", 1],
		["device-gone", "a device that isn't a member", 2],
	])("lifts no refusal of %s, %s, once adoption was seen", async (deviceId, _name, seenAtRead) => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			insertPolicyGraph(db);
			insertActiveAuthority(db);
			putRecipientPolicyDenyOverlay(db, {
				canonicalProjectIdentity: PROJECT,
				scopeId: SCOPE,
				deviceId,
				generation: 1,
				reasonCode: "pending_revoke",
				now: new Date(BASE_TIME).toISOString(),
			});
			const { effects } = harness(["device-keep", "device-new"]);
			const slow = effects.snapshot as ReturnType<typeof vi.fn>;
			const load = slow.getMockImplementation() as (input: unknown) => Promise<unknown>;
			let reads = 0;
			slow.mockImplementation(async (input: unknown) => {
				reads += 1;
				if (reads === seenAtRead) seeAdoption(db);
				return await load(input);
			});
			effects.groupAdopted = async () => false;

			const outcome = await reconcileAdopted(db, effects);

			expect(outcome.safeErrorCode).toBe("recipient_policy_group_adopted");
			expect(listRecipientPolicyDenyOverlays(db, PROJECT)).toEqual([
				expect.objectContaining({ deviceId }),
			]);
		} finally {
			db.close();
		}
	});

	it("moves no memory into a new Space once adoption was seen", async () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			insertPolicyGraph(db);
			db.prepare("DELETE FROM project_scope_mappings").run();
			db.prepare("UPDATE project_recipients SET provenance = 'user'").run();
			const { effects } = harness([]);
			effects.groupAdopted = async () => false;
			const moved = vi.fn();
			effects.provisionBoundary = async (input) => {
				const members = await input.reconcileMembers(SCOPE);
				seeAdoption(db);
				members.assertCurrent();
				moved();
			};

			const outcome = await reconcileAdopted(db, effects);

			expect(outcome.safeErrorCode).toBe("recipient_policy_group_adopted");
			expect(moved).not.toHaveBeenCalled();
		} finally {
			db.close();
		}
	});

	it("runs no step of a new Space when the group is adopted meanwhile", async () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			insertPolicyGraph(db);
			db.prepare("DELETE FROM project_scope_mappings").run();
			db.prepare("UPDATE project_recipients SET provenance = 'user'").run();
			const { effects } = harness([]);
			const create = vi.fn(async () => {});
			effects.groupAdopted = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
			effects.provisionBoundary = async (input) => {
				await input.runStep("managed_boundary:project", "scope-new", create);
			};

			const outcome = await reconcileAdopted(db, effects);

			expect(outcome.safeErrorCode).toBe("recipient_policy_group_adopted");
			expect(create).not.toHaveBeenCalled();
		} finally {
			db.close();
		}
	});
});
