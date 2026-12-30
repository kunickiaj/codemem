import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { claimLocalOrigin } from "./local-origin-claim.js";
import {
	PROJECT_RECORDED_ELSEWHERE,
	type ProjectSpaceRecordClient,
	type RecordProjectSpacesInput,
	recordProjectSpacesWith,
} from "./managed-project-record.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import { fileByProjectRecord, PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { copySendRefusal, type ProjectSpaceRules } from "./project-space-send.js";
import { claimRecipientPolicyPublicationMutation } from "./recipient-policy-team-metadata.js";
import { runScopeBackfillPass } from "./scope-backfill.js";
import { authorityId, getCachedScopeAuthorization } from "./scope-membership-cache.js";
import {
	inviteTokenDigest,
	persistShareOperation,
	planShareOperation,
	reconcileShareOperationAcceptance,
} from "./share-operation.js";
import {
	countShareableProjectMemories,
	countUnattributedImportedProjectMemories,
	executeShareProvisioning,
	planShareProvisioning,
	type ShareProvisioningDependencies,
} from "./share-provisioning.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { migrateLegacyImportKeys, syncProjectAllowed } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";

// Invitations to specific Projects are paused. The tests here that use them cover how they work
// without the pause, which has its own tests.
vi.mock("./project-share-policy.js", async (original) => ({
	...(await original<typeof import("./project-share-policy.js")>()),
	EXACT_PROJECT_SHARES_PAUSED: false,
}));

const createdAt = "2026-07-20T12:00:00.000Z";
/** Metadata import writes on a memory it adds, including to a session started here. */
const EXPORTED = '{"source":"export"}';
const remote = "https://example.invalid/acme/api.git";
/**
 * The repository identity capture records on a session. A memory from before name sources were
 * recorded files under a Project record only by this (ADR 0009 Decision 8).
 */
function sessionIdentity(identity: string, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({ ...extra, [REPOSITORY_IDENTITY_METADATA_KEY]: identity });
}

const CHOSEN_NAME = JSON.stringify({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" });

function includeHistoricalRepositoryMemory(
	db: InstanceType<typeof Database>,
	operationId: string,
): void {
	const cwd = "/workspace/api";
	const historicalSessionId = Number(
		db
			.prepare(
				"INSERT INTO sessions(started_at, cwd, project, metadata_json) VALUES (?, ?, 'api', '{}')",
			)
			.run(createdAt, cwd).lastInsertRowid,
	);
	db.prepare(
		"INSERT INTO sessions(started_at, cwd, project, metadata_json) VALUES (?, ?, 'api', ?)",
	).run(createdAt, cwd, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: remote }));
	const historicalMemoryId = Number(
		db
			.prepare(`INSERT INTO memory_items(
				session_id, kind, title, body_text, confidence, tags_text, active, created_at,
				updated_at, metadata_json, import_key, rev, visibility, scope_id
			 ) VALUES (?, 'discovery', 'historical', 'body', 0.8, '', 1, ?, ?, ?,
				'historical:api', 1, 'shared', 'source-space')`)
			// Its session recorded no repository, so only a name chosen on purpose files it.
			.run(historicalSessionId, createdAt, createdAt, CHOSEN_NAME).lastInsertRowid,
	);
	expect(
		countShareableProjectMemories(db, {
			canonicalIdentity: remote,
			initiatingDeviceId: "owner",
		}),
	).toBe(1);
	const project = planShareProvisioning(db, {
		operationId,
		initiatingDeviceId: "owner",
	}).projects[0];
	expect(project?.memoryIds).toContain(historicalMemoryId);
}

function insertAcceptedLegacyCwdOperation(
	db: InstanceType<typeof Database>,
	operationId: string,
): void {
	db.prepare(`INSERT INTO actors(
		actor_id, display_name, is_local, status, created_at, updated_at
	 ) VALUES ('actor-owner', 'Owner', 1, 'active', ?, ?)`).run(createdAt, createdAt);
	db.prepare(`INSERT INTO share_operations(
		operation_id, state, inviter_actor_id, inviter_device_ids_json, person_id,
		person_kind, teammate_name, history_policy, reviewed_project_set_digest,
		coordinator_group_id, invite_token_digest, invite_expires_at,
		recipient_actor_id, recipient_device_id, acceptance_consumed_at, created_at, updated_at
	 ) VALUES (?, 'accepted', 'actor-owner', '["owner"]', 'actor-recipient', 'existing',
		'Recipient', 'existing_and_future', 'digest', 'team', 'invite-digest',
		'2099-01-01T00:00:00.000Z', 'actor-recipient', 'recipient', ?, ?, ?)`).run(
		operationId,
		createdAt,
		createdAt,
		createdAt,
	);
	db.prepare(`INSERT INTO share_operation_projects(
		operation_id, canonical_project_identity, display_name, identity_source,
		existing_memory_count, ordinal
	 ) VALUES (?, '/workspace/api', 'api', 'cwd', 1, 0)`).run(operationId);
	db.prepare(`INSERT INTO share_operation_steps(
		operation_id, step_key, effect_id, status, updated_at
	 ) VALUES (?, 'managed_boundary:/workspace/api', 'managed-project:legacy-cwd', 'pending', ?)`).run(
		operationId,
		createdAt,
	);
}

function successfulProvisioningDependencies(boundaryId: string): ShareProvisioningDependencies {
	return {
		createOrGetBoundary: vi.fn(async () => ({
			scope_id: boundaryId,
			label: "api",
			kind: "managed_project",
			authority_type: "coordinator",
			coordinator_id: "coord",
			group_id: "team",
			manifest_issuer_device_id: null,
			membership_epoch: 1,
			manifest_hash: null,
			status: "active",
			created_at: createdAt,
			updated_at: createdAt,
		})),
		grantMembership: vi.fn(async ({ scopeId, deviceId, role }) => ({
			scope_id: scopeId,
			device_id: deviceId,
			role,
			status: "active",
			membership_epoch: 1,
			coordinator_id: "coord",
			group_id: "team",
			manifest_issuer_device_id: null,
			manifest_hash: null,
			signed_manifest_json: null,
			updated_at: createdAt,
		})),
		supportsReassignScope: vi.fn(async () => "supported"),
		recordProjectSpaces: vi.fn(async () => undefined),
		refreshAuthorization: vi.fn(async () => undefined),
		runInitialSync: vi.fn(async () => ({
			ok: true,
			perScopeResults: [{ scope_id: boundaryId, ok: true }],
		})),
	};
}

async function expectPublicationGate(
	db: InstanceType<typeof Database>,
	operationId: string,
	deps: ShareProvisioningDependencies,
): Promise<void> {
	const releasePublication = await claimRecipientPolicyPublicationMutation(db);
	let released = false;
	try {
		const execution = executeShareProvisioning(
			db,
			{ operationId, initiatingDeviceId: "owner" },
			deps,
		);
		for (const [cwd, scopeId] of [
			["/workspace/api-main", "source-space"],
			["/workspace/api-sibling", "local-default"],
		] as const) {
			db.prepare(
				"INSERT INTO sessions(started_at, cwd, project, metadata_json) VALUES (?, ?, 'api', ?)",
			).run(createdAt, cwd, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: remote }));
			db.prepare(
				"INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at) VALUES (?, ?, ?, 10, 'user', ?, ?)",
			).run(cwd, cwd, scopeId, createdAt, createdAt);
		}
		releasePublication();
		released = true;
		await expect(execution).rejects.toThrow("conflicting_repository_mappings");
		expect(deps.grantMembership).not.toHaveBeenCalled();
	} finally {
		if (!released) releasePublication();
	}
}

function testInviterFilterEvidence(
	fixture: () => { db: InstanceType<typeof Database>; operationId: string },
): void {
	it.each(["other", "   ", " api ", "", null])(
		"reports a provisioning restriction: %j",
		(restriction) => {
			const { db, operationId } = fixture();
			vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", "");
			vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", "");
			try {
				db.exec("UPDATE sync_peers SET projects_include_json='[]', projects_exclude_json='[]'");
				const plan = () => planShareProvisioning(db, { operationId, initiatingDeviceId: "owner" });
				expect(plan).not.toThrow();
				db.prepare(
					"UPDATE sync_peers SET projects_include_json=? WHERE peer_device_id='owner-proven'",
				).run(JSON.stringify([restriction]));
				expect(plan).toThrow("inviter_project_access_ambiguous");
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("reads the filters that sync uses for the second inviter, and none it can't read", () => {
		const { db, operationId } = fixture();
		vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", "other");
		vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", undefined);
		try {
			const plan = () => planShareProvisioning(db, { operationId, initiatingDeviceId: "owner" });
			const setFilters = db.prepare(
				"UPDATE sync_peers SET projects_include_json=?, projects_exclude_json=? WHERE peer_device_id='owner-proven'",
			);
			setFilters.run(null, null);
			expect(syncProjectAllowed(db, "api", "owner-proven")).toBe(false);
			expect(plan).toThrow("inviter_project_access_ambiguous");
			vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", "api");
			expect(plan).not.toThrow();

			setFilters.run("not a list", null);
			expect(syncProjectAllowed(db, "api", "owner-proven")).toBe(true);
			expect(plan).toThrow("inviter_project_access_ambiguous");
		} finally {
			vi.unstubAllEnvs();
		}
	});
}

function insertSession(
	db: InstanceType<typeof Database>,
	input: { user: string; toolVersion: string; importKey?: string; imported?: boolean },
): number {
	// `memory import` records `"source": "export"` on every session it creates.
	const metadata = sessionIdentity(remote, input.imported ? { source: "export" } : {});
	return Number(
		db
			.prepare(`INSERT INTO sessions(started_at, project, git_remote, user, tool_version, import_key, metadata_json)
				VALUES (?, 'api', ?, ?, ?, ?, ?)`)
			.run(createdAt, remote, input.user, input.toolVersion, input.importKey ?? null, metadata)
			.lastInsertRowid,
	);
}

/** A shared memory written before sync setup, so its origin is "local". */
function insertPreSyncMemory(
	db: InstanceType<typeof Database>,
	sessionId: number,
	title: string,
	importKey: string | null,
	origin: string | null = "local",
	metadataJson = "{}",
): void {
	db.prepare(`INSERT INTO memory_items(
		session_id, kind, title, body_text, confidence, tags_text, active, created_at,
		updated_at, metadata_json, import_key, rev, visibility, scope_id, origin_device_id
	) VALUES (?, 'discovery', ?, 'body', 0.8, '', 1, ?, ?, ?, ?, 1, 'shared', 'local-default', ?)`).run(
		sessionId,
		title,
		createdAt,
		createdAt,
		metadataJson,
		importKey,
		origin,
	);
}

/** Provisioning dependencies that succeed for the selected-Project share fixture. */
function selectedProjectDependencies(
	db: InstanceType<typeof Database>,
	operationId: string,
	overrides: Partial<ShareProvisioningDependencies> = {},
) {
	const plan = planShareProvisioning(db, { operationId, initiatingDeviceId: "owner" });
	const scopeId = plan.projects[0]?.boundaryId ?? "missing";
	const deps: ShareProvisioningDependencies = {
		createOrGetBoundary: vi.fn(async () => ({
			scope_id: scopeId,
			label: "api",
			kind: "managed_project",
			authority_type: "coordinator",
			coordinator_id: "coord",
			group_id: "team",
			manifest_issuer_device_id: null,
			membership_epoch: 1,
			manifest_hash: null,
			status: "active",
			created_at: createdAt,
			updated_at: createdAt,
		})),
		grantMembership: vi.fn(async ({ scopeId: grantedScope, deviceId, role }) => ({
			scope_id: grantedScope,
			device_id: deviceId,
			role,
			status: "active",
			membership_epoch: 1,
			coordinator_id: "coord",
			group_id: "team",
			manifest_issuer_device_id: null,
			manifest_hash: null,
			signed_manifest_json: null,
			updated_at: createdAt,
		})),
		supportsReassignScope: vi.fn(async () => "supported"),
		recordProjectSpaces: vi.fn(async () => undefined),
		refreshAuthorization: vi.fn(async () => {
			db.prepare(`INSERT OR REPLACE INTO replication_scopes(
				scope_id, label, kind, authority_type, coordinator_id, group_id,
				membership_epoch, status, created_at, updated_at
			) VALUES (?, 'api', 'managed_project', 'coordinator', 'coord', 'team', 1, 'active', ?, ?)`).run(
				scopeId,
				createdAt,
				createdAt,
			);
			for (const deviceId of ["owner", "owner-proven", "recipient"]) {
				db.prepare(`INSERT OR REPLACE INTO scope_memberships(
					scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id, updated_at
				) VALUES (?, ?, 'member', 'active', 1, 'coord', 'team', ?)`).run(
					scopeId,
					deviceId,
					createdAt,
				);
			}
			db.prepare(`INSERT OR REPLACE INTO scope_membership_cache_state(
				coordinator_id, group_id, last_refresh_at, last_success_at, last_error, updated_at
			) VALUES ('coord', 'team', ?, ?, NULL, ?)`).run(createdAt, createdAt, createdAt);
		}),
		runInitialSync: vi.fn(async () => {
			expect(getCachedScopeAuthorization(db, { deviceId: "recipient", scopeId }).authorized).toBe(
				true,
			);
			return { ok: true, perScopeResults: [{ scope_id: scopeId, ok: true }] };
		}),
		...overrides,
	};
	return { deps, scopeId };
}

/** The owner's devices, peers and memories for the exact share fixture. */
function seedExactShareStore(db: InstanceType<typeof Database>): void {
	initTestSchema(db);
	db.prepare(`INSERT INTO actors(
		actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
	) VALUES ('actor-owner', 'Owner', 1, 'active', NULL, ?, ?)`).run(createdAt, createdAt);
	const sourceScope = "source-space";
	db.prepare(`INSERT INTO replication_scopes(
		scope_id, label, kind, authority_type, coordinator_id, group_id,
		membership_epoch, status, created_at, updated_at
	) VALUES (?, 'Source', 'team', 'coordinator', 'coord', 'team', 1, 'active', ?, ?)`).run(
		sourceScope,
		createdAt,
		createdAt,
	);
	for (const deviceId of ["owner", "owner-proven", "owner-filtered", "unreviewed-source-member"]) {
		db.prepare(`INSERT INTO scope_memberships(
			scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id, updated_at
		) VALUES (?, ?, 'member', 'active', 1, 'coord', 'team', ?)`).run(
			sourceScope,
			deviceId,
			createdAt,
		);
	}
	db.prepare(`INSERT INTO sync_peers(
		peer_device_id, projects_include_json, projects_exclude_json, created_at
	) VALUES ('owner-proven', '["api"]', '[]', ?),
		('owner-filtered', '["other"]', '[]', ?),
		('unreviewed-source-member', '["api"]', '[]', ?)`).run(createdAt, createdAt, createdAt);
	const selectedSession = Number(
		db
			.prepare(
				"INSERT INTO sessions(started_at, project, git_remote, metadata_json) VALUES (?, 'api', ?, ?)",
			)
			.run(createdAt, remote, sessionIdentity(remote)).lastInsertRowid,
	);
	const unrelatedSession = Number(
		db
			.prepare(
				"INSERT INTO sessions(started_at, project, git_remote, metadata_json) VALUES (?, 'other', ?, ?)",
			)
			.run(
				createdAt,
				"https://example.invalid/acme/other.git",
				sessionIdentity("https://example.invalid/acme/other.git"),
			).lastInsertRowid,
	);
	const insertMemory = db.prepare(`INSERT INTO memory_items(
		session_id, kind, title, body_text, confidence, tags_text, active, created_at,
		updated_at, metadata_json, import_key, rev, visibility, scope_id
	) VALUES (?, 'discovery', ?, 'body', 0.8, '', 1, ?, ?, '{}', ?, 1, ?, ?)`);
	insertMemory.run(
		selectedSession,
		"selected-shared",
		createdAt,
		createdAt,
		"selected:shared",
		"shared",
		sourceScope,
	);
	insertMemory.run(
		selectedSession,
		"selected-private",
		createdAt,
		createdAt,
		"selected:private",
		"private",
		sourceScope,
	);
	insertMemory.run(
		selectedSession,
		"selected-local-shared",
		createdAt,
		createdAt,
		null,
		"shared",
		sourceScope,
	);
	insertMemory.run(
		unrelatedSession,
		"unrelated",
		createdAt,
		createdAt,
		"unrelated",
		"shared",
		sourceScope,
	);
}

/** An exact share of the fixture's Project that its recipient accepted. Returns its operation. */
function seedAcceptedExactShare(db: InstanceType<typeof Database>): string {
	const plan = planShareOperation({
		inviterActorId: "actor-owner",
		inviterDeviceIds: ["owner", "owner-proven"],
		person: { kind: "pending", displayName: "Brian" },
		projects: [
			{
				canonicalIdentity: remote,
				displayName: "api",
				identitySource: "git_remote",
				existingMemoryCount: 2,
			},
		],
		coordinatorGroupId: "team",
		inviteExpiresAt: "2026-07-27T12:00:00.000Z",
		createdAt,
	});
	const operationId = plan.operationId;
	persistShareOperation(db, plan, {
		inviteId: "invite",
		tokenDigest: inviteTokenDigest("token"),
	});
	const publicKey = "recipient-key";
	reconcileShareOperationAcceptance(db, {
		operationId,
		localInviterActorId: "actor-owner",
		coordinatorGroupId: "team",
		reviewedProjectSetDigest: plan.reviewedProjectSetDigest,
		recipientActorId: "actor-recipient",
		recipientDisplayName: "Brian",
		recipientDeviceId: "recipient",
		recipientDeviceDisplayName: "Brian's MacBook",
		recipientPublicKey: publicKey,
		recipientFingerprint: fingerprintPublicKey(publicKey),
		consumedAt: "2026-07-20T13:00:00.000Z",
		trustState: "bootstrap_grant_created",
		bootstrapGrantId: "grant",
		projects: [{ canonical_identity: remote, display_name: "api", existing_memory_count: 2 }],
	});
	return operationId;
}

describe("exact project share provisioning", () => {
	let db: InstanceType<typeof Database>;
	let operationId: string;
	beforeEach(() => {
		db = new Database(":memory:");
		seedExactShareStore(db);
		operationId = seedAcceptedExactShare(db);
	});
	afterEach(() => db.close());

	it("includes locally authored legacy origins without adopting replicated local sentinels", () => {
		const localSessionId = Number(
			db
				.prepare(`INSERT INTO sessions(started_at, project, git_remote, user, tool_version, metadata_json)
					VALUES (?, 'api', ?, 'adam', 'codemem', ?)`)
				.run(createdAt, remote, sessionIdentity(remote)).lastInsertRowid,
		);
		const replicatedSessionId = Number(
			db
				.prepare(`INSERT INTO sessions(started_at, project, git_remote, user, tool_version, metadata_json)
					VALUES (?, 'api', ?, 'sync', 'sync_replication', ?)`)
				.run(createdAt, remote, sessionIdentity(remote)).lastInsertRowid,
		);
		const insertLegacy = db.prepare(`INSERT INTO memory_items(
				session_id, kind, title, body_text, confidence, tags_text, active, created_at,
				updated_at, metadata_json, import_key, rev, visibility, scope_id, origin_device_id
			) VALUES (?, 'discovery', ?, 'body', 0.8, '', 1, ?, ?, '{}', ?, 1, 'shared',
				'local-default', 'local')`);
		const localMemoryId = Number(
			insertLegacy.run(
				localSessionId,
				"locally authored legacy",
				createdAt,
				createdAt,
				"legacy:local-owned",
			).lastInsertRowid,
		);
		const replicatedMemoryId = Number(
			insertLegacy.run(
				replicatedSessionId,
				"replicated legacy",
				createdAt,
				createdAt,
				"legacy:peer-owned",
			).lastInsertRowid,
		);

		expect(
			countShareableProjectMemories(db, {
				canonicalIdentity: remote,
				initiatingDeviceId: "owner",
			}),
		).toBe(3);
		db.prepare("UPDATE share_operations SET inviter_device_ids_json = '[\"owner\"]'").run();
		const project = planShareProvisioning(db, {
			operationId,
			initiatingDeviceId: "owner",
		}).projects[0];
		expect(project?.memoryIds).toContain(localMemoryId);
		expect(project?.memoryIds).not.toContain(replicatedMemoryId);
	});

	const dependencies = (overrides: Partial<ShareProvisioningDependencies> = {}) =>
		selectedProjectDependencies(db, operationId, overrides);

	it("derives bounded membership without inheriting unreviewed source members", () => {
		const plan = planShareProvisioning(db, { operationId, initiatingDeviceId: "owner" });
		expect(plan.projects[0]?.memberDeviceIds).toEqual(["owner", "owner-proven", "recipient"]);
		expect(plan.projects[0]?.memoryIds).toHaveLength(2);
		expect(plan.projects[0]?.localOnlyMemoryIds).toHaveLength(1);
		expect(plan.projects[0]?.reassignedMemoryIds).toHaveLength(1);
		expect(plan.requiredCapabilityDeviceIds).toEqual([
			"owner",
			"owner-filtered",
			"owner-proven",
			"recipient",
			"unreviewed-source-member",
		]);
	});
	testInviterFilterEvidence(() => ({ db, operationId }));
	it("waits for mapping edits", () => expectPublicationGate(db, operationId, dependencies().deps));
	it("fails capability preflight before any boundary, migration, or mapping mutation", async () => {
		const supportsReassignScope = vi.fn(async (deviceId: string) =>
			deviceId === "unreviewed-source-member" ? "unsupported" : "supported",
		);
		const { deps } = dependencies({ supportsReassignScope });
		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
		).rejects.toThrow("reassign_capability_required");
		expect(deps.createOrGetBoundary).not.toHaveBeenCalled();
		expect(
			db
				.prepare("SELECT scope_id FROM memory_items WHERE import_key = 'selected:shared'")
				.pluck()
				.get(),
		).toBe("source-space");
		expect(db.prepare("SELECT COUNT(*) FROM project_scope_mappings").pluck().get()).toBe(0);
		expect(
			db
				.prepare(
					"SELECT COUNT(*) FROM share_operation_steps WHERE step_key LIKE 'provisioning_member:%'",
				)
				.pluck()
				.get(),
		).toBe(0);
		expect(supportsReassignScope).toHaveBeenCalledWith("unreviewed-source-member");
	});

	it("revalidates a persisted membership plan before retrying grants", async () => {
		const { deps: baseline } = dependencies();
		const firstAttempt = {
			...baseline,
			createOrGetBoundary: vi.fn(async () => {
				throw new Error("boundary_unavailable");
			}),
		};
		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, firstAttempt),
		).rejects.toThrow("boundary_unavailable");
		expect(
			db
				.prepare(
					"SELECT COUNT(*) FROM share_operation_steps WHERE step_key LIKE 'provisioning_member:%'",
				)
				.pluck()
				.get(),
		).toBeGreaterThan(0);

		db.prepare(
			"UPDATE sync_peers SET projects_include_json = '[\"other\"]' WHERE peer_device_id = 'owner-proven'",
		).run();
		const grantMembership = vi.fn(baseline.grantMembership);
		const retry = { ...baseline, grantMembership };
		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, retry),
		).rejects.toThrow("inviter_project_access_ambiguous");
		expect(grantMembership).not.toHaveBeenCalled();
	});

	it("reopens capability preflight when the required device set changes", async () => {
		const supportsReassignScope = vi.fn(async () => "supported" as const);
		const { deps: baseline } = dependencies({ supportsReassignScope });
		await expect(
			executeShareProvisioning(
				db,
				{ operationId, initiatingDeviceId: "owner" },
				{
					...baseline,
					createOrGetBoundary: vi.fn(async () => {
						throw new Error("boundary_unavailable");
					}),
				},
			),
		).rejects.toThrow("boundary_unavailable");
		expect(
			db
				.prepare(`SELECT status FROM share_operation_steps
					WHERE operation_id = ? AND step_key = 'capability_preflight'`)
				.pluck()
				.get(operationId),
		).toBe("completed");

		db.prepare(`INSERT INTO scope_memberships(
			scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id, updated_at
		) VALUES ('source-space', 'late-source-peer', 'member', 'active', 1, 'coord', 'team', ?)`).run(
			createdAt,
		);
		db.prepare(`INSERT INTO sync_peers(
			peer_device_id, projects_include_json, projects_exclude_json, created_at
		) VALUES ('late-source-peer', '["api"]', '[]', ?)`).run(createdAt);
		db.prepare("UPDATE share_operations SET state = 'needs_attention' WHERE operation_id = ?").run(
			operationId,
		);
		supportsReassignScope.mockImplementation(async (deviceId) =>
			deviceId === "late-source-peer" ? "unsupported" : "supported",
		);
		const { deps: retry } = dependencies({ supportsReassignScope });

		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, retry),
		).rejects.toThrow("reassign_capability_required");
		expect(supportsReassignScope).toHaveBeenCalledWith("late-source-peer");
		expect(retry.createOrGetBoundary).not.toHaveBeenCalled();
		expect(db.prepare("SELECT state FROM share_operations").pluck().get()).toBe("accepted");
	});

	it("preflights legacy project-filtered peers for local-default reassignment", async () => {
		const selectedSessionId = db
			.prepare("SELECT id FROM sessions WHERE project = 'api' LIMIT 1")
			.pluck()
			.get() as number;
		db.prepare(`INSERT INTO memory_items(
				session_id, kind, title, body_text, confidence, tags_text, active, created_at,
				updated_at, metadata_json, import_key, rev, visibility, scope_id
			) VALUES (?, 'discovery', 'legacy default', 'body', 0.8, '', 1, ?, ?, '{}',
				'selected:legacy-default', 1, 'shared', 'local-default')`).run(
			selectedSessionId,
			createdAt,
			createdAt,
		);
		db.prepare(`INSERT INTO sync_peers(
				peer_device_id, projects_include_json, projects_exclude_json, created_at
			) VALUES ('legacy-default-peer', '["api"]', '[]', ?)`).run(createdAt);
		db.prepare("UPDATE share_operations SET inviter_device_ids_json = '[\"owner\"]'").run();

		const plan = planShareProvisioning(db, { operationId, initiatingDeviceId: "owner" });
		expect(plan.requiredCapabilityDeviceIds).toContain("legacy-default-peer");

		const supportsReassignScope = vi.fn(async (deviceId: string) =>
			deviceId === "legacy-default-peer" ? "unsupported" : "supported",
		);
		const { deps } = dependencies({ supportsReassignScope });
		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
		).rejects.toThrow("reassign_capability_required");
		expect(deps.createOrGetBoundary).not.toHaveBeenCalled();
		expect(supportsReassignScope).toHaveBeenCalledWith("legacy-default-peer");
	});

	it("moves capability preflight to needs-attention after three failed attempts", async () => {
		const { deps } = dependencies({ supportsReassignScope: vi.fn(async () => "unsupported") });
		expect(
			db
				.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
				.pluck()
				.get(operationId),
		).toBe("provisioning");

		for (let attempt = 1; attempt <= 3; attempt += 1) {
			await expect(
				executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
			).rejects.toThrow("reassign_capability_required");
			expect(
				db
					.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
					.pluck()
					.get(operationId),
			).toBe(attempt === 3 ? "needs_attention" : "provisioning");
		}

		expect(
			db
				.prepare(`SELECT status, attempt_count, safe_error_code FROM share_operation_steps
					WHERE operation_id = ? AND step_key = 'capability_preflight'`)
				.get(operationId),
		).toEqual({
			status: "failed",
			attempt_count: 3,
			safe_error_code: "reassign_capability_required",
		});
		expect(deps.createOrGetBoundary).not.toHaveBeenCalled();
	});

	it("keeps undetermined capability probes retryable while the device is offline", async () => {
		const { deps } = dependencies({ supportsReassignScope: vi.fn(async () => "undetermined") });

		for (let attempt = 1; attempt <= 4; attempt += 1) {
			await expect(
				executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
			).rejects.toThrow("waiting_for_device");
			expect(
				db
					.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
					.pluck()
					.get(operationId),
			).toBe("waiting_for_device");
		}

		expect(
			db
				.prepare(`SELECT status, attempt_count, safe_error_code FROM share_operation_steps
					WHERE operation_id = ? AND step_key = 'capability_preflight'`)
				.get(operationId),
		).toEqual({ status: "failed", attempt_count: 4, safe_error_code: "waiting_for_device" });
		expect(deps.createOrGetBoundary).not.toHaveBeenCalled();
	});

	it("rejects deterministic boundary reuse when authority or group conflicts", async () => {
		const expectedScopeId = planShareProvisioning(db, {
			operationId,
			initiatingDeviceId: "owner",
		}).projects[0]?.boundaryId;
		if (!expectedScopeId) throw new Error("missing boundary fixture");
		const { deps } = dependencies({
			createOrGetBoundary: vi.fn(async () => ({
				scope_id: expectedScopeId,
				label: "api",
				kind: "managed_project",
				authority_type: "local",
				coordinator_id: null,
				group_id: "other-team",
				manifest_issuer_device_id: null,
				membership_epoch: 0,
				manifest_hash: null,
				status: "active",
				created_at: createdAt,
				updated_at: createdAt,
			})),
		});
		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
		).rejects.toThrow("managed_boundary_conflict");
		expect(db.prepare("SELECT COUNT(*) FROM project_scope_mappings").pluck().get()).toBe(0);
	});

	it("migrates only selected memories, persists exact future mapping, refreshes, and observes scoped sync", async () => {
		const { deps, scopeId } = dependencies();
		await executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);
		expect(
			vi
				.mocked(deps.grantMembership)
				.mock.calls.map(([grant]) => grant.deviceId)
				.sort(),
		).toEqual(["owner", "owner-proven", "recipient"]);
		expect(db.prepare("SELECT title, scope_id FROM memory_items ORDER BY title").all()).toEqual([
			{ title: "selected-local-shared", scope_id: scopeId },
			{ title: "selected-private", scope_id: "source-space" },
			{ title: "selected-shared", scope_id: scopeId },
			{ title: "unrelated", scope_id: "source-space" },
		]);
		expect(
			db.prepare("SELECT op_type FROM replication_ops WHERE entity_id = 'selected:private'").all(),
		).toEqual([]);
		expect(
			db
				.prepare(
					"SELECT op_type, scope_id FROM replication_ops WHERE entity_id = 'selected:shared' ORDER BY scope_id",
				)
				.all(),
		).toEqual([
			{ op_type: "reassign_scope", scope_id: scopeId },
			{ op_type: "reassign_scope", scope_id: "source-space" },
		]);
		expect(
			db
				.prepare(
					"SELECT workspace_identity, project_pattern, scope_id, source FROM project_scope_mappings",
				)
				.get(),
		).toEqual({
			workspace_identity: remote,
			project_pattern: remote,
			scope_id: scopeId,
			source: "share_operation",
		});
		expect(
			db
				.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
				.pluck()
				.get(operationId),
		).toBe("active");
	});

	it("records the owner as origin of the locally written memories it moves, and nothing else", async () => {
		// Arrange: memories written before sync setup, on both move paths, one from
		// a sync session that provisioning doesn't treat as the owner's, and three
		// brought in by `memory import`: two without a known author, and one that
		// names this device.
		const localSession = insertSession(db, { user: "adam", toolVersion: "codemem" });
		insertPreSyncMemory(db, localSession, "pre-sync replicated", "pre-sync:replicated");
		insertPreSyncMemory(db, localSession, "pre-sync never replicated", null);
		const syncSession = insertSession(db, { user: "sync", toolVersion: "sync_replication" });
		insertPreSyncMemory(db, syncSession, "pre-sync from sync", "pre-sync:peer");
		const importedSession = insertSession(db, {
			user: "other",
			toolVersion: "codemem",
			importKey: `export-session:v1:${"c".repeat(64)}`,
			imported: true,
		});
		insertPreSyncMemory(db, importedSession, "pre-sync imported", "pre-sync:imported");
		insertPreSyncMemory(db, localSession, "imported no origin", "imported:none", null, EXPORTED);
		insertPreSyncMemory(db, importedSession, "imported from owner", "imported:owner", "owner");
		db.prepare("UPDATE share_operations SET inviter_device_ids_json = '[\"owner\"]'").run();
		const { deps, scopeId } = dependencies();

		// Act
		await executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);

		// Assert: imports without a known author stay where they were, unchanged.
		expect(
			db.prepare("SELECT title, scope_id, origin_device_id FROM memory_items ORDER BY title").all(),
		).toEqual([
			{ title: "imported from owner", scope_id: scopeId, origin_device_id: "owner" },
			{ title: "imported no origin", scope_id: "local-default", origin_device_id: null },
			{ title: "pre-sync from sync", scope_id: "local-default", origin_device_id: "local" },
			{ title: "pre-sync imported", scope_id: "local-default", origin_device_id: "local" },
			{ title: "pre-sync never replicated", scope_id: scopeId, origin_device_id: "owner" },
			{ title: "pre-sync replicated", scope_id: scopeId, origin_device_id: "owner" },
			{ title: "selected-local-shared", scope_id: scopeId, origin_device_id: "owner" },
			{ title: "selected-private", scope_id: "source-space", origin_device_id: null },
			{ title: "selected-shared", scope_id: scopeId, origin_device_id: "owner" },
			{ title: "unrelated", scope_id: "source-space", origin_device_id: null },
		]);
		const payloadOrigins = db
			.prepare(
				`SELECT entity_id, json_extract(payload_json, '$.origin_device_id') AS origin
				 FROM replication_ops WHERE scope_id = ? ORDER BY entity_id`,
			)
			.all(scopeId) as Array<{ entity_id: string; origin: string | null }>;
		expect(payloadOrigins.length).toBeGreaterThan(0);
		expect(new Set(payloadOrigins.map((row) => row.origin))).toEqual(new Set(["owner"]));
		expect(payloadOrigins.map((row) => row.entity_id)).not.toContain("pre-sync:imported");
	});

	it("cancels superseded accepted duplicates for the same person and project set once active", async () => {
		const operationState = (id: string) =>
			db.prepare("SELECT state FROM share_operations WHERE operation_id = ?").pluck().get(id);
		const acceptance = (
			id: string,
			digest: string,
			projects: Array<{
				canonical_identity: string;
				display_name: string;
				existing_memory_count: number;
			}>,
		) => {
			const publicKey = "recipient-key";
			reconcileShareOperationAcceptance(db, {
				operationId: id,
				localInviterActorId: "actor-owner",
				coordinatorGroupId: "team",
				reviewedProjectSetDigest: digest,
				recipientActorId: "actor-recipient",
				recipientDisplayName: "Brian",
				recipientDeviceId: "recipient",
				recipientDeviceDisplayName: "Brian's MacBook",
				recipientPublicKey: publicKey,
				recipientFingerprint: fingerprintPublicKey(publicKey),
				consumedAt: "2026-07-20T13:00:00.000Z",
				trustState: "bootstrap_grant_created",
				bootstrapGrantId: "grant",
				projects,
			});
		};
		// Stale duplicate: same recipient, same exact project set, stuck after
		// acceptance. Uses the existing-person intent (as a redone flow does once
		// the recipient actor exists) so it gets a distinct operation id.
		const stale = planShareOperation({
			inviterActorId: "actor-owner",
			inviterDeviceIds: ["owner", "owner-proven"],
			person: { kind: "existing", personId: "actor-recipient", displayName: "Brian" },
			projects: [
				{
					canonicalIdentity: remote,
					displayName: "api",
					identitySource: "git_remote",
					existingMemoryCount: 2,
				},
			],
			coordinatorGroupId: "team",
			inviteExpiresAt: "2026-07-27T12:00:00.000Z",
			createdAt: "2026-07-19T12:00:00.000Z",
		});
		persistShareOperation(db, stale, {
			inviteId: "invite-stale",
			tokenDigest: inviteTokenDigest("token-stale"),
		});
		acceptance(stale.operationId, stale.reviewedProjectSetDigest, [
			{ canonical_identity: remote, display_name: "api", existing_memory_count: 2 },
		]);
		db.prepare(
			"UPDATE share_operations SET state = 'waiting_for_device' WHERE operation_id = ?",
		).run(stale.operationId);
		// Control: same recipient but a different project set must stay untouched.
		const otherRemote = "https://example.invalid/acme/other.git";
		const unrelated = planShareOperation({
			inviterActorId: "actor-owner",
			inviterDeviceIds: ["owner", "owner-proven"],
			person: { kind: "existing", personId: "actor-recipient", displayName: "Brian" },
			projects: [
				{
					canonicalIdentity: otherRemote,
					displayName: "other",
					identitySource: "git_remote",
					existingMemoryCount: 1,
				},
			],
			coordinatorGroupId: "team",
			inviteExpiresAt: "2026-07-27T12:00:00.000Z",
			createdAt: "2026-07-19T12:00:00.000Z",
		});
		persistShareOperation(db, unrelated, {
			inviteId: "invite-other",
			tokenDigest: inviteTokenDigest("token-other"),
		});
		acceptance(unrelated.operationId, unrelated.reviewedProjectSetDigest, [
			{ canonical_identity: otherRemote, display_name: "other", existing_memory_count: 1 },
		]);
		db.prepare(
			"UPDATE share_operations SET state = 'waiting_for_device' WHERE operation_id = ?",
		).run(unrelated.operationId);

		// Controls that must SURVIVE supersession. The planner derives operation
		// ids from group + inviter devices + person + projects, so each control
		// starts from a distinct inviter-device set for a unique id and then has
		// the non-varied columns aligned with the active operation via SQL to
		// isolate exactly one mismatch dimension.
		const control = (
			label: string,
			inviterDeviceIds: string[],
			recipientDeviceId: string,
		): string => {
			const planned = planShareOperation({
				inviterActorId: "actor-owner",
				inviterDeviceIds,
				person: { kind: "existing", personId: "actor-recipient", displayName: "Brian" },
				projects: [
					{
						canonicalIdentity: remote,
						displayName: "api",
						identitySource: "git_remote",
						existingMemoryCount: 2,
					},
				],
				coordinatorGroupId: "team",
				inviteExpiresAt: "2026-07-27T12:00:00.000Z",
				createdAt: "2026-07-19T12:00:00.000Z",
			});
			persistShareOperation(db, planned, {
				inviteId: `invite-${label}`,
				tokenDigest: inviteTokenDigest(`token-${label}`),
			});
			// Derive the key from the device id so repeat acceptances for an
			// already-pinned device present its established key.
			const publicKey = `${recipientDeviceId}-key`;
			reconcileShareOperationAcceptance(db, {
				operationId: planned.operationId,
				localInviterActorId: "actor-owner",
				coordinatorGroupId: "team",
				reviewedProjectSetDigest: planned.reviewedProjectSetDigest,
				recipientActorId: "actor-recipient",
				recipientDisplayName: "Brian",
				recipientDeviceId,
				recipientDeviceDisplayName: `Brian's ${label}`,
				recipientPublicKey: publicKey,
				recipientFingerprint: fingerprintPublicKey(publicKey),
				consumedAt: "2026-07-20T13:00:00.000Z",
				trustState: "bootstrap_grant_created",
				bootstrapGrantId: `grant-${label}`,
				projects: [{ canonical_identity: remote, display_name: "api", existing_memory_count: 2 }],
			});
			db.prepare(
				"UPDATE share_operations SET state = 'waiting_for_device' WHERE operation_id = ?",
			).run(planned.operationId);
			return planned.operationId;
		};
		const alignInviterDevices = (id: string) => {
			db.prepare(
				`UPDATE share_operations SET inviter_device_ids_json =
					(SELECT inviter_device_ids_json FROM share_operations WHERE operation_id = ?)
				 WHERE operation_id = ?`,
			).run(operationId, id);
		};
		// Same person + projects + group + inviter devices, DIFFERENT device.
		const secondDeviceId = control("second-device", ["owner"], "recipient-second-device");
		alignInviterDevices(secondDeviceId);
		// Same everything except a different coordinator group.
		const otherGroupId = control("other-group", ["owner-proven"], "recipient");
		alignInviterDevices(otherGroupId);
		db.prepare(
			"UPDATE share_operations SET coordinator_group_id = 'other-team' WHERE operation_id = ?",
		).run(otherGroupId);
		// Same everything except a different reviewed inviter-device set.
		const otherInviterSetId = control("other-inviter-set", ["owner-filtered"], "recipient");

		const { deps } = dependencies();
		await executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);

		expect(operationState(operationId)).toBe("active");
		expect(operationState(stale.operationId)).toBe("cancelled");
		expect(operationState(unrelated.operationId)).toBe("waiting_for_device");
		expect(operationState(secondDeviceId)).toBe("waiting_for_device");
		expect(operationState(otherGroupId)).toBe("waiting_for_device");
		expect(operationState(otherInviterSetId)).toBe("waiting_for_device");
	});

	it("does not let a superseded invocation finishing late cancel newer duplicates or reactivate", async () => {
		const operationState = (id: string) =>
			db.prepare("SELECT state FROM share_operations WHERE operation_id = ?").pluck().get(id);
		// A duplicate that this invocation would normally supersede.
		const newer = planShareOperation({
			inviterActorId: "actor-owner",
			inviterDeviceIds: ["owner"],
			person: { kind: "existing", personId: "actor-recipient", displayName: "Brian" },
			projects: [
				{
					canonicalIdentity: remote,
					displayName: "api",
					identitySource: "git_remote",
					existingMemoryCount: 2,
				},
			],
			coordinatorGroupId: "team",
			inviteExpiresAt: "2026-07-27T12:00:00.000Z",
			createdAt: "2026-07-21T12:00:00.000Z",
		});
		persistShareOperation(db, newer, {
			inviteId: "invite-newer",
			tokenDigest: inviteTokenDigest("token-newer"),
		});
		const publicKey = "recipient-key";
		reconcileShareOperationAcceptance(db, {
			operationId: newer.operationId,
			localInviterActorId: "actor-owner",
			coordinatorGroupId: "team",
			reviewedProjectSetDigest: newer.reviewedProjectSetDigest,
			recipientActorId: "actor-recipient",
			recipientDisplayName: "Brian",
			recipientDeviceId: "recipient",
			recipientDeviceDisplayName: "Brian's MacBook",
			recipientPublicKey: publicKey,
			recipientFingerprint: fingerprintPublicKey(publicKey),
			consumedAt: "2026-07-20T13:00:00.000Z",
			trustState: "bootstrap_grant_created",
			bootstrapGrantId: "grant-newer",
			projects: [{ canonical_identity: remote, display_name: "api", existing_memory_count: 2 }],
		});
		db.prepare(
			`UPDATE share_operations SET inviter_device_ids_json =
				(SELECT inviter_device_ids_json FROM share_operations WHERE operation_id = ?),
				state = 'provisioning'
			 WHERE operation_id = ?`,
		).run(operationId, newer.operationId);

		const { deps, scopeId } = dependencies();
		const cancelSelf = () => {
			// The duplicate wins the race and supersedes this invocation mid-flight.
			db.prepare("UPDATE share_operations SET state = 'cancelled' WHERE operation_id = ?").run(
				operationId,
			);
		};
		// Cancellation during an early await must survive the later provisioning
		// and initial_sync transitions (all guarded against 'cancelled').
		const innerRefresh = deps.refreshAuthorization;
		deps.refreshAuthorization = vi.fn(async (groupId: string) => {
			cancelSelf();
			await innerRefresh(groupId);
		});
		deps.runInitialSync = vi.fn(async () => ({
			ok: true,
			perScopeResults: [{ scope_id: scopeId, ok: true }],
		}));
		const result = await executeShareProvisioning(
			db,
			{ operationId, initiatingDeviceId: "owner" },
			deps,
		);

		// The cancelled invocation neither reactivates nor cancels the newer op,
		// and it reports the superseded outcome instead of success.
		expect(result.superseded).toBe(true);
		expect(operationState(operationId)).toBe("cancelled");
		expect(operationState(newer.operationId)).toBe("provisioning");
	});

	it("keeps a superseded operation cancelled when its in-flight step fails afterwards", async () => {
		const operationState = (id: string) =>
			db.prepare("SELECT state FROM share_operations WHERE operation_id = ?").pluck().get(id);
		const { deps } = dependencies();
		deps.runInitialSync = vi.fn(async () => {
			// Superseded mid-sync, then the sync fails with a connectivity error —
			// the failure path must not resurrect waiting_for_device.
			db.prepare("UPDATE share_operations SET state = 'cancelled' WHERE operation_id = ?").run(
				operationId,
			);
			return { ok: false, failureCategory: "connectivity" as const };
		});

		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
		).rejects.toThrow("waiting_for_device");
		expect(operationState(operationId)).toBe("cancelled");
	});

	it("preserves completed effects and resumes from the failed grant", async () => {
		let fail = true;
		const { deps } = dependencies({
			grantMembership: vi.fn(async ({ scopeId, deviceId, role }) => {
				if (fail) {
					fail = false;
					throw new Error("grant_failed");
				}
				return {
					scope_id: scopeId,
					device_id: deviceId,
					role,
					status: "active",
					membership_epoch: 1,
					coordinator_id: "coord",
					group_id: "team",
					manifest_issuer_device_id: null,
					manifest_hash: null,
					signed_manifest_json: null,
					updated_at: createdAt,
				};
			}),
		});
		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
		).rejects.toThrow("grant_failed");
		expect(
			db
				.prepare(`SELECT state FROM share_operations WHERE operation_id = ?`)
				.pluck()
				.get(operationId),
		).toBe("provisioning");
		expect(
			db
				.prepare(`SELECT status, attempt_count FROM share_operation_steps
					WHERE operation_id = ? AND step_key LIKE 'space_grant:%' AND safe_error_code = 'grant_failed'`)
				.get(operationId),
		).toEqual({ status: "pending", attempt_count: 1 });
		await executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);
		expect(deps.createOrGetBoundary).toHaveBeenCalledTimes(1);
		expect(
			db
				.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
				.pluck()
				.get(operationId),
		).toBe("active");
	});

	it("moves a non-device provisioning step to needs-attention after three failed attempts", async () => {
		const { deps } = dependencies({
			grantMembership: vi.fn(async () => {
				throw new Error("grant_failed");
			}),
		});

		for (let attempt = 1; attempt <= 3; attempt += 1) {
			await expect(
				executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
			).rejects.toThrow("grant_failed");
			expect(
				db
					.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
					.pluck()
					.get(operationId),
			).toBe(attempt === 3 ? "needs_attention" : "provisioning");
		}

		expect(
			db
				.prepare(`SELECT status, attempt_count, safe_error_code FROM share_operation_steps
					WHERE operation_id = ? AND step_key LIKE 'space_grant:%' AND safe_error_code = 'grant_failed'`)
				.get(operationId),
		).toEqual({ status: "failed", attempt_count: 3, safe_error_code: "grant_failed" });
	});

	it("waits for an offline device and resumes initial sync without repeating completed work", async () => {
		// Arrange
		let offline = true;
		const { deps } = dependencies({
			runInitialSync: vi.fn(async () => {
				if (offline) {
					offline = false;
					return { ok: false, failureCategory: "connectivity" };
				}
				const scopeId = planShareProvisioning(db, {
					operationId,
					initiatingDeviceId: "owner",
				}).projects[0]?.boundaryId;
				return { ok: true, perScopeResults: [{ scope_id: scopeId ?? "missing", ok: true }] };
			}),
		});

		// Act
		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
		).rejects.toThrow("waiting_for_device");

		// Assert
		expect(
			db
				.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
				.pluck()
				.get(operationId),
		).toBe("waiting_for_device");
		expect(
			db
				.prepare(
					"SELECT status, safe_error_code FROM share_operation_steps WHERE operation_id = ? AND step_key = 'initial_sync'",
				)
				.get(operationId),
		).toEqual({ status: "failed", safe_error_code: "waiting_for_device" });
		const completedCounts = {
			boundaries: vi.mocked(deps.createOrGetBoundary).mock.calls.length,
			grants: vi.mocked(deps.grantMembership).mock.calls.length,
			refreshes: vi.mocked(deps.refreshAuthorization).mock.calls.length,
			reassignments: Number(
				db
					.prepare("SELECT COUNT(*) FROM replication_ops WHERE op_type = 'reassign_scope'")
					.pluck()
					.get(),
			),
		};

		// Act
		await executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);

		// Assert
		expect(
			db
				.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
				.pluck()
				.get(operationId),
		).toBe("active");
		expect(vi.mocked(deps.runInitialSync)).toHaveBeenCalledTimes(2);
		expect(vi.mocked(deps.createOrGetBoundary)).toHaveBeenCalledTimes(completedCounts.boundaries);
		expect(vi.mocked(deps.grantMembership)).toHaveBeenCalledTimes(completedCounts.grants);
		expect(vi.mocked(deps.refreshAuthorization)).toHaveBeenCalledTimes(completedCounts.refreshes);
		expect(
			Number(
				db
					.prepare("SELECT COUNT(*) FROM replication_ops WHERE op_type = 'reassign_scope'")
					.pluck()
					.get(),
			),
		).toBe(completedCounts.reassignments);
		expect(db.prepare("SELECT COUNT(*) FROM project_scope_mappings").pluck().get()).toBe(1);
	});

	it("preserves a pre-existing step effect_id while executing it", async () => {
		// Arrange
		const preservedEffectId = "persisted-effect-before-resume";
		const preservedGrantEffectId = "persisted-grant-effect-before-resume";
		db.prepare(
			"UPDATE share_operation_steps SET effect_id = ? WHERE operation_id = ? AND step_key = 'authorization_refresh'",
		).run(preservedEffectId, operationId);
		db.prepare(`UPDATE share_operation_steps SET effect_id = ?
			WHERE operation_id = ? AND step_key = (
				SELECT step_key FROM share_operation_steps
				WHERE operation_id = ? AND step_key LIKE 'space_grant:%' ORDER BY step_key LIMIT 1
			)`).run(preservedGrantEffectId, operationId, operationId);
		const { deps } = dependencies();

		// Act
		await executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);

		// Assert
		expect(
			db
				.prepare(
					"SELECT effect_id, status FROM share_operation_steps WHERE operation_id = ? AND step_key = 'authorization_refresh'",
				)
				.get(operationId),
		).toEqual({ effect_id: preservedEffectId, status: "completed" });
		expect(vi.mocked(deps.grantMembership).mock.calls.map(([input]) => input.effectId)).toContain(
			preservedGrantEffectId,
		);
	});

	it("resumes idempotently across migration, mapping, refresh, and initial-sync failures", async () => {
		const failures = [
			"memory_reassignment:",
			"project_assignment:",
			"authorization_refresh",
			"initial_sync",
		];
		const { deps } = dependencies({
			beforeStep: vi.fn((stepKey) => {
				const next = failures[0];
				if (next && stepKey.startsWith(next)) {
					failures.shift();
					throw new Error(`${next}failed`);
				}
			}),
		});
		for (const expected of [
			"memory_reassignment:failed",
			"project_assignment:failed",
			"authorization_refreshfailed",
			"initial_syncfailed",
		]) {
			await expect(
				executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
			).rejects.toThrow(expected);
		}
		await executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);
		expect(failures).toEqual([]);
		expect(
			db
				.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
				.pluck()
				.get(operationId),
		).toBe("active");
	});

	it("blocks stale legacy grant retries before any mutation when active policy changed", async () => {
		const now = createdAt;
		db.prepare(
			`INSERT INTO recipient_policy_authority_states(
			 canonical_project_identity, authority_state, generation, desired_devices_digest,
			 state_changed_at, created_at, updated_at
			 ) VALUES (?, 'active', 1, 'desired', ?, ?, ?)`,
		).run(remote, now, now, now);
		db.prepare(
			`UPDATE project_recipients SET status = 'revoked', updated_at = ?
			 WHERE canonical_project_identity = ? AND recipient_kind = 'identity'
			 AND recipient_id = 'actor-recipient'`,
		).run(now, remote);
		const { deps } = dependencies();

		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
		).rejects.toThrow("recipient_policy_legacy_grant_blocked");

		expect(deps.grantMembership).not.toHaveBeenCalled();
		expect(
			db
				.prepare(
					"SELECT step_key, safe_error_code FROM share_operation_steps WHERE operation_id = ? AND safe_error_code IS NOT NULL",
				)
				.get(operationId),
		).toEqual({
			step_key: `space_grant:${remote}:owner`,
			safe_error_code: "recipient_policy_legacy_grant_blocked",
		});
	});
});

describe("exact project share review of what a record can send", () => {
	let db: InstanceType<typeof Database>;
	let operationId: string;
	beforeEach(() => {
		db = new Database(":memory:");
		seedExactShareStore(db);
		operationId = seedAcceptedExactShare(db);
	});
	afterEach(() => db.close());

	it("leaves out memories the Project's record would never send", () => {
		const count = () =>
			countShareableProjectMemories(db, { canonicalIdentity: remote, initiatingDeviceId: "owner" });
		const before = count();
		const insertMemory = db.prepare(`INSERT INTO memory_items(
			session_id, kind, title, body_text, confidence, tags_text, active, created_at,
			updated_at, metadata_json, import_key, rev, visibility, scope_id
		) VALUES (?, 'discovery', ?, 'body', 0.8, '', 1, ?, ?, ?, ?, 1, 'shared', 'local-default')`);
		const selectedSession = db
			.prepare("SELECT session_id FROM memory_items WHERE title = 'selected-shared'")
			.pluck()
			.get() as number;
		// Its name came from a folder, which the record never files.
		const folderNamed = Number(
			insertMemory.run(
				selectedSession,
				"folder named",
				createdAt,
				createdAt,
				JSON.stringify({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "folder" }),
				"selected:folder-named",
			).lastInsertRowid,
		);
		// An older memory whose session left only the git_remote column, which is no evidence.
		const unrecordedSession = Number(
			db
				.prepare("INSERT INTO sessions(started_at, project, git_remote) VALUES (?, 'api', ?)")
				.run(createdAt, remote).lastInsertRowid,
		);
		const unrecorded = Number(
			insertMemory.run(
				unrecordedSession,
				"no recorded remote",
				createdAt,
				createdAt,
				"{}",
				"selected:unrecorded",
			).lastInsertRowid,
		);

		expect(count()).toBe(before);
		const project = planShareProvisioning(db, { operationId, initiatingDeviceId: "owner" })
			.projects[0];
		expect(project?.memoryIds).not.toContain(folderNamed);
		expect(project?.memoryIds).not.toContain(unrecorded);
	});
});

describe("a Project without a Git remote", () => {
	it("refuses to provision its share before any effect", async () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			const operationId = "share-folder-project";
			insertAcceptedLegacyCwdOperation(db, operationId);
			const sessionId = Number(
				db
					.prepare(
						"INSERT INTO sessions(started_at, cwd, project, metadata_json) VALUES (?, '/workspace/api', 'api', '{}')",
					)
					.run(createdAt).lastInsertRowid,
			);
			db.prepare(`INSERT INTO memory_items(
				session_id, kind, title, body_text, confidence, tags_text, active, created_at,
				updated_at, metadata_json, rev, visibility, scope_id
			 ) VALUES (?, 'discovery', 'folder memory', 'body', 0.8, '', 1, ?, ?, '{}', 1, 'shared',
				'local-default')`).run(sessionId, createdAt, createdAt);
			const plan = () => planShareProvisioning(db, { operationId, initiatingDeviceId: "owner" });
			expect(plan).toThrow("recipient_policy_project_identity_local");
			const deps = successfulProvisioningDependencies("managed-project:legacy-cwd");
			await expect(
				executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
			).rejects.toThrow("recipient_policy_project_identity_local");
			expect(deps.createOrGetBoundary).not.toHaveBeenCalled();
			expect(deps.recordProjectSpaces).not.toHaveBeenCalled();
		} finally {
			db.close();
		}
	});
});

describe("historical repository share safeguards", () => {
	it("rejects a stale cwd operation when recorded repository history is ambiguous", () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			insertAcceptedLegacyCwdOperation(db, "share-ambiguous-cwd");
			includeHistoricalRepositoryMemory(db, "share-ambiguous-cwd");
			db.prepare(
				"INSERT INTO sessions(started_at, cwd, project, metadata_json) VALUES (?, '/workspace/api', 'api', ?)",
			).run(
				createdAt,
				JSON.stringify({
					[REPOSITORY_IDENTITY_METADATA_KEY]: "https://example.invalid/acme/reused.git",
				}),
			);
			expect(() =>
				planShareProvisioning(db, {
					operationId: "share-ambiguous-cwd",
					initiatingDeviceId: "owner",
				}),
			).toThrow("operation_intent_invalid");
		} finally {
			db.close();
		}
	});

	it("checks active policy under a pre-upgrade cwd before granting", async () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			insertAcceptedLegacyCwdOperation(db, "share-legacy-policy");
			includeHistoricalRepositoryMemory(db, "share-legacy-policy");
			db.prepare(`INSERT INTO recipient_policy_authority_states(
				canonical_project_identity, authority_state, generation, desired_devices_digest,
				state_changed_at, created_at, updated_at
			 ) VALUES ('/workspace/api', 'active', 1, 'revoked', ?, ?, ?)`).run(
				createdAt,
				createdAt,
				createdAt,
			);
			const plan = planShareProvisioning(db, {
				operationId: "share-legacy-policy",
				initiatingDeviceId: "owner",
			});
			const dependencies = successfulProvisioningDependencies(
				plan.projects[0]?.boundaryId ?? "missing",
			);
			await expect(
				executeShareProvisioning(
					db,
					{ operationId: "share-legacy-policy", initiatingDeviceId: "owner" },
					dependencies,
				),
			).rejects.toThrow("recipient_policy_legacy_grant_blocked");
			expect(dependencies.grantMembership).not.toHaveBeenCalled();
		} finally {
			db.close();
		}
	});

	it("rejects an existing canonical mapping before provisioning effects", async () => {
		for (const [workspaceIdentity, pattern] of [
			[remote, remote],
			[null, remote],
			[`${remote}/`, `${remote}/`],
			["/workspace/api", "/workspace/api"],
			[null, "/workspace/api"],
			[null, "/workspace/api*"],
		] as const) {
			const db = new Database(":memory:");
			try {
				initTestSchema(db);
				const operationId = "share-canonical-mapping-conflict";
				insertAcceptedLegacyCwdOperation(db, operationId);
				includeHistoricalRepositoryMemory(db, operationId);
				const boundaryId =
					planShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }).projects[0]
						?.boundaryId ?? "missing";
				const deps = successfulProvisioningDependencies(boundaryId);
				db.prepare(`INSERT INTO project_scope_mappings(
					workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
				 ) VALUES (?, ?, 'other-scope', 1000, 'user', ?, ?)`).run(
					workspaceIdentity,
					pattern,
					createdAt,
					createdAt,
				);
				await expect(
					executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
				).rejects.toThrow("project_mapping_conflict");
				expect(deps.createOrGetBoundary).not.toHaveBeenCalled();
				expect(deps.grantMembership).not.toHaveBeenCalled();
				expect(
					db
						.prepare("SELECT scope_id FROM memory_items WHERE import_key = 'historical:api'")
						.pluck()
						.get(),
				).toBe("source-space");
			} finally {
				db.close();
			}
		}
	});
});

describe("historical repository share provisioning", () => {
	it("includes inferred cwd-only memories", () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			db.prepare(`INSERT INTO actors(
				actor_id, display_name, is_local, status, created_at, updated_at
			 ) VALUES ('actor-owner', 'Owner', 1, 'active', ?, ?)`).run(createdAt, createdAt);
			db.prepare(`INSERT INTO share_operations(
				operation_id, state, inviter_actor_id, inviter_device_ids_json, person_id,
				person_kind, teammate_name, history_policy, reviewed_project_set_digest,
				coordinator_group_id, invite_token_digest, invite_expires_at,
				recipient_actor_id, recipient_device_id, acceptance_consumed_at, created_at, updated_at
			 ) VALUES ('share-historical', 'accepted', 'actor-owner', '["owner"]',
				'actor-recipient', 'existing', 'Recipient', 'existing_and_future', 'digest',
				'team', 'invite-digest', '2099-01-01T00:00:00.000Z', 'actor-recipient',
				'recipient', ?, ?, ?)`).run(createdAt, createdAt, createdAt);
			db.prepare(`INSERT INTO share_operation_projects(
				operation_id, canonical_project_identity, display_name, identity_source,
				existing_memory_count, ordinal
			 ) VALUES ('share-historical', ?, 'api', 'git_remote', 1, 0)`).run(remote);
			db.prepare(`INSERT INTO share_operation_steps(
				operation_id, step_key, effect_id, status, updated_at
			 ) VALUES ('share-historical', ?, 'managed-project:historical', 'pending', ?)`).run(
				`managed_boundary:${remote}`,
				createdAt,
			);
			includeHistoricalRepositoryMemory(db, "share-historical");
		} finally {
			db.close();
		}
	});

	it("matches a pre-upgrade cwd share to its repository memories", () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			db.prepare(`INSERT INTO actors(
				actor_id, display_name, is_local, status, created_at, updated_at
			 ) VALUES ('actor-owner', 'Owner', 1, 'active', ?, ?)`).run(createdAt, createdAt);
			db.prepare(`INSERT INTO share_operations(
				operation_id, state, inviter_actor_id, inviter_device_ids_json, person_id,
				person_kind, teammate_name, history_policy, reviewed_project_set_digest,
				coordinator_group_id, invite_token_digest, invite_expires_at,
				recipient_actor_id, recipient_device_id, acceptance_consumed_at, created_at, updated_at
			 ) VALUES ('share-pre-upgrade', 'accepted', 'actor-owner', '["owner"]',
				'actor-recipient', 'existing', 'Recipient', 'existing_and_future', 'digest',
				'team', 'invite-digest', '2099-01-01T00:00:00.000Z', 'actor-recipient',
				'recipient', ?, ?, ?)`).run(createdAt, createdAt, createdAt);
			db.prepare(`INSERT INTO share_operation_projects(
				operation_id, canonical_project_identity, display_name, identity_source,
				existing_memory_count, ordinal
			 ) VALUES ('share-pre-upgrade', '/workspace/api', 'api', 'cwd', 1, 0)`).run();
			db.prepare(`INSERT INTO share_operation_steps(
				operation_id, step_key, effect_id, status, updated_at
			 ) VALUES ('share-pre-upgrade', 'managed_boundary:/workspace/api',
				'managed-project:pre-upgrade', 'pending', ?)`).run(createdAt);

			includeHistoricalRepositoryMemory(db, "share-pre-upgrade");
			db.prepare(
				"INSERT INTO sessions(started_at, cwd, project, metadata_json) VALUES (?, '/workspace/api-worktree', 'api', ?)",
			).run(createdAt, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: remote }));
			db.prepare(`INSERT INTO share_operation_projects(
				operation_id, canonical_project_identity, display_name, identity_source,
				existing_memory_count, ordinal
			 ) VALUES ('share-pre-upgrade', '/workspace/api-worktree', 'api worktree', 'cwd', 1, 1)`).run();
			db.prepare(`INSERT INTO share_operation_steps(
				operation_id, step_key, effect_id, status, updated_at
			 ) VALUES ('share-pre-upgrade', 'managed_boundary:/workspace/api-worktree',
				'managed-project:pre-upgrade-worktree', 'pending', ?)`).run(createdAt);
			expect(() =>
				planShareProvisioning(db, {
					operationId: "share-pre-upgrade",
					initiatingDeviceId: "owner",
				}),
			).toThrow("operation_intent_invalid");
		} finally {
			db.close();
		}
	});

	it("assigns a pre-upgrade cwd share through its canonical repository mapping", async () => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			db.prepare(`INSERT INTO actors(
				actor_id, display_name, is_local, status, created_at, updated_at
			 ) VALUES ('actor-owner', 'Owner', 1, 'active', ?, ?)`).run(createdAt, createdAt);
			db.prepare(`INSERT INTO share_operations(
				operation_id, state, inviter_actor_id, inviter_device_ids_json, person_id,
				person_kind, teammate_name, history_policy, reviewed_project_set_digest,
				coordinator_group_id, invite_token_digest, invite_expires_at,
				recipient_actor_id, recipient_device_id, acceptance_consumed_at, created_at, updated_at
			 ) VALUES ('share-canonical-upgrade', 'accepted', 'actor-owner', '["owner"]',
				'actor-recipient', 'existing', 'Recipient', 'existing_and_future', 'digest',
				'team', 'invite-digest', '2099-01-01T00:00:00.000Z', 'actor-recipient',
				'recipient', ?, ?, ?)`).run(createdAt, createdAt, createdAt);
			db.prepare(`INSERT INTO share_operation_projects(
				operation_id, canonical_project_identity, display_name, identity_source,
				existing_memory_count, ordinal
			 ) VALUES ('share-canonical-upgrade', '/workspace/api', 'api', 'cwd', 1, 0)`).run();
			db.prepare(`INSERT INTO share_operation_steps(
				operation_id, step_key, effect_id, status, updated_at
			 ) VALUES ('share-canonical-upgrade', 'managed_boundary:/workspace/api',
				'managed-project:canonical-upgrade', 'pending', ?)`).run(createdAt);
			includeHistoricalRepositoryMemory(db, "share-canonical-upgrade");
			const plan = planShareProvisioning(db, {
				operationId: "share-canonical-upgrade",
				initiatingDeviceId: "owner",
			});
			expect(plan.projects[0]).toMatchObject({
				canonicalIdentity: remote,
				operationIdentity: "/workspace/api",
			});
			const boundaryId = plan.projects[0]?.boundaryId ?? "missing";
			await executeShareProvisioning(
				db,
				{ operationId: "share-canonical-upgrade", initiatingDeviceId: "owner" },
				{
					createOrGetBoundary: vi.fn(async () => ({
						scope_id: boundaryId,
						label: "api",
						kind: "managed_project",
						authority_type: "coordinator",
						coordinator_id: "coord",
						group_id: "team",
						manifest_issuer_device_id: null,
						membership_epoch: 1,
						manifest_hash: null,
						status: "active",
						created_at: createdAt,
						updated_at: createdAt,
					})),
					grantMembership: vi.fn(async ({ scopeId, deviceId, role }) => ({
						scope_id: scopeId,
						device_id: deviceId,
						role,
						status: "active",
						membership_epoch: 1,
						coordinator_id: "coord",
						group_id: "team",
						manifest_issuer_device_id: null,
						manifest_hash: null,
						signed_manifest_json: null,
						updated_at: createdAt,
					})),
					supportsReassignScope: vi.fn(async () => "supported"),
					recordProjectSpaces: vi.fn(async () => undefined),
					refreshAuthorization: vi.fn(async () => undefined),
					runInitialSync: vi.fn(async () => ({
						ok: true,
						perScopeResults: [{ scope_id: boundaryId, ok: true }],
					})),
				},
			);
			expect(
				db.prepare("SELECT workspace_identity, project_pattern FROM project_scope_mappings").get(),
			).toEqual({ workspace_identity: remote, project_pattern: remote });
		} finally {
			db.close();
		}
	});
});

describe("imported memories without a known author", () => {
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});
	afterEach(() => db.close());

	it("still shares and claims memories from a session that only export bookkeeping keyed", () => {
		// Arrange: a session started here before sessions had keys, holding a
		// pre-sync memory with an old-style key.
		db.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES ('owner', 'key', 'fp', ?)",
		).run(createdAt);
		const sessionId = insertSession(db, { user: "adam", toolVersion: "codemem" });
		insertPreSyncMemory(db, sessionId, "written here long ago", "legacy:memory_item:5");
		const memoryId = Number(db.prepare("SELECT id FROM memory_items").pluck().get());

		// Act: key migration gives the session an export-style key.
		migrateLegacyImportKeys(db);

		// Assert
		const sessionKey = String(db.prepare("SELECT import_key FROM sessions").pluck().get());
		expect(sessionKey.startsWith("export-session:")).toBe(true);
		const input = { canonicalIdentity: remote, initiatingDeviceId: "owner" };
		expect(countShareableProjectMemories(db, input)).toBe(1);
		expect(countUnattributedImportedProjectMemories(db, input)).toBe(0);
		expect(claimLocalOrigin(db, memoryId, "owner")).toBe(true);
	});

	it("leaves imports without a known author out of the reviewed count and counts them separately", () => {
		// Arrange
		const importedSession = insertSession(db, {
			user: "other",
			toolVersion: "codemem",
			importKey: "export|session|7|api|2026-03-01T00:00:00Z",
		});
		insertPreSyncMemory(db, importedSession, "imported local", "imported:local");
		insertPreSyncMemory(db, importedSession, "imported empty", "imported:empty", " ");
		insertPreSyncMemory(db, importedSession, "imported from owner", "imported:owner", "owner");
		const localSession = insertSession(db, { user: "adam", toolVersion: "codemem" });
		insertPreSyncMemory(db, localSession, "written here", "local:written");
		const input = { canonicalIdentity: remote, initiatingDeviceId: "owner" };
		const before = countShareableProjectMemories(db, input);

		// Act
		db.prepare("UPDATE sessions SET import_key = NULL WHERE id = ?").run(importedSession);
		const withoutImportKey = countShareableProjectMemories(db, input);
		db.prepare("UPDATE sessions SET import_key = ? WHERE id = ?").run(
			"export|session|7|api|2026-03-01T00:00:00Z",
			importedSession,
		);

		// Assert: the two unattributed imports are the only difference.
		expect(withoutImportKey - before).toBe(2);
		expect(countUnattributedImportedProjectMemories(db, { canonicalIdentity: remote })).toBe(2);
	});
});

describe("exact project share provisioning of this device's memories", () => {
	let db: InstanceType<typeof Database>;
	let operationId: string;
	beforeEach(() => {
		db = new Database(":memory:");
		seedExactShareStore(db);
		operationId = seedAcceptedExactShare(db);
	});
	afterEach(() => db.close());

	it("leaves a copy received from a peer with a blank origin where it is", async () => {
		const received = insertSession(db, { user: "sync", toolVersion: "sync_replication" });
		insertPreSyncMemory(db, received, "received-blank-origin", "peer:received", "");
		const { deps } = selectedProjectDependencies(db, operationId);

		await executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);

		expect(
			db
				.prepare("SELECT scope_id FROM memory_items WHERE title = 'received-blank-origin'")
				.pluck()
				.get(),
		).toBe("local-default");
	});

	it("checks a device that a memory captured during provisioning brings before moving it", async () => {
		const supportsReassignScope = vi.fn(async (deviceId: string) =>
			deviceId === "legacy-peer" ? "unsupported" : "supported",
		);
		const { deps } = selectedProjectDependencies(db, operationId, {
			supportsReassignScope,
			beforeStep: vi.fn((stepKey) => {
				if (!stepKey.startsWith("project_assignment:")) return;
				const session = insertSession(db, { user: "adam", toolVersion: "codemem" });
				insertPreSyncMemory(db, session, "captured-during", "captured:during", null);
				db.prepare(
					`INSERT OR IGNORE INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, created_at)
					 VALUES ('legacy-peer', '["api"]', '[]', ?)`,
				).run(createdAt);
			}),
		});

		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
		).rejects.toThrow("reassign_capability_required");

		expect(supportsReassignScope).toHaveBeenCalledWith("legacy-peer");
		expect(
			db.prepare("SELECT scope_id FROM memory_items WHERE title = 'captured-during'").pluck().get(),
		).toBe("local-default");
	});

	it("stops when another device joins the selection while the new device is checked", async () => {
		const addPeerMemory = (title: string, peer: string) => {
			const session = insertSession(db, { user: "adam", toolVersion: "codemem" });
			insertPreSyncMemory(db, session, title, `captured:${title}`, null);
			db.prepare(
				`INSERT OR IGNORE INTO sync_peers(peer_device_id, projects_include_json, projects_exclude_json, created_at)
				 VALUES (?, '["api"]', '[]', ?)`,
			).run(peer, createdAt);
		};
		const supportsReassignScope = vi.fn(async (deviceId: string) => {
			if (deviceId === "first-peer") addPeerMemory("second-capture", "second-peer");
			return "supported" as const;
		});
		const { deps } = selectedProjectDependencies(db, operationId, {
			supportsReassignScope,
			beforeStep: vi.fn((stepKey) => {
				if (stepKey.startsWith("project_assignment:")) addPeerMemory("first-capture", "first-peer");
			}),
		});

		await expect(
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps),
		).rejects.toThrow("reassign_capability_changed");

		expect(supportsReassignScope).not.toHaveBeenCalledWith("second-peer");
		expect(
			db
				.prepare(
					"SELECT scope_id FROM memory_items WHERE title IN ('first-capture', 'second-capture')",
				)
				.pluck()
				.all(),
		).toEqual(["local-default", "local-default"]);
	});

	it("moves a memory captured between a failed mapping step and the retry", async () => {
		let failMapping = true;
		const { deps, scopeId } = selectedProjectDependencies(db, operationId, {
			beforeStep: vi.fn((stepKey) => {
				if (failMapping && stepKey.startsWith("project_assignment:")) {
					failMapping = false;
					throw new Error("project_assignment:failed");
				}
			}),
		});
		const run = () =>
			executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);
		await expect(run()).rejects.toThrow("project_assignment:failed");
		insertPreSyncMemory(
			db,
			insertSession(db, { user: "adam", toolVersion: "codemem" }),
			"captured",
			null,
			null,
		);

		await run();

		expect(
			db.prepare("SELECT scope_id FROM memory_items WHERE title = 'captured'").pluck().get(),
		).toBe(scopeId);
	});
});

const LEGACY_REVIEW = "legacy-shared-review";

/** An accepted share by this device, and memories of its Project from before Spaces to add. */
function seedShareBesideReview() {
	const db = new Database(":memory:");
	seedExactShareStore(db);
	const operationId = seedAcceptedExactShare(db);
	const inviteFrom = (...deviceIds: string[]) =>
		db
			.prepare("UPDATE share_operations SET inviter_device_ids_json = ?")
			.run(JSON.stringify(deviceIds));
	inviteFrom("owner");

	/** A memory this device wrote for the shared Project. Only one with an import key was ever sent. */
	function ownMemory(
		title: string,
		scopeId: string | null,
		importKey: string | null = null,
		columns: Record<string, string | null> = {},
	) {
		const session = insertSession(db, { user: "adam", toolVersion: "codemem" });
		insertPreSyncMemory(db, session, title, importKey, "owner");
		for (const [column, value] of Object.entries({ scope_id: scopeId, ...columns }))
			db.prepare(`UPDATE memory_items SET ${column} = ? WHERE title = ?`).run(value, title);
	}
	function reviewMemories() {
		ownMemory("review-sent", LEGACY_REVIEW, "review:sent");
		ownMemory("review-unsent", LEGACY_REVIEW);
		ownMemory("review-padded", ` ${LEGACY_REVIEW} `, "review:padded");
		ownMemory("review-other-name", LEGACY_REVIEW, "review:other-name");
		db.prepare(
			"UPDATE memory_items SET project = 'old-api' WHERE title = 'review-other-name'",
		).run();
		// The upgrade files memories in batches, and hasn't reached these.
		ownMemory("review-unfiled-sent", null, "review:unfiled-sent");
		ownMemory("review-unfiled-unsent", "");
		ownMemory("review-unfiled-old", null, null, { visibility: null, project: "old-api" });
	}
	const stored = (titles: string) => ({
		memories: db.prepare("SELECT * FROM memory_items WHERE title LIKE ? ORDER BY id").all(titles),
		ops: db
			.prepare(`SELECT * FROM replication_ops WHERE entity_id IN (
				SELECT COALESCE(import_key, CAST(id AS TEXT)) FROM memory_items WHERE title LIKE ?
			) ORDER BY op_id`)
			.all(titles),
	});
	const scopesOf = (...titles: string[]) =>
		titles.map((title) =>
			db.prepare("SELECT scope_id FROM memory_items WHERE title = ?").pluck().get(title),
		);
	const provision = (deps: ShareProvisioningDependencies) =>
		executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);
	return { db, operationId, inviteFrom, ownMemory, reviewMemories, stored, scopesOf, provision };
}

describe("planning an exact share beside memories shared before Spaces", () => {
	let share: ReturnType<typeof seedShareBesideReview>;
	beforeEach(() => {
		share = seedShareBesideReview();
	});
	afterEach(() => share.db.close());

	it.each([[["owner"]], [["owner", "owner-proven"]]])(
		"plans and counts the same share with and without them when %j invite",
		(inviters) => {
			share.inviteFrom(...inviters);
			const review = () => ({
				count: countShareableProjectMemories(share.db, {
					canonicalIdentity: remote,
					initiatingDeviceId: "owner",
				}),
				plan: planShareProvisioning(share.db, {
					operationId: share.operationId,
					initiatingDeviceId: "owner",
				}),
			});
			const without = review();
			share.reviewMemories();

			expect(review()).toEqual(without);
			expect(without.count).toBe(2);
		},
	);

	it("plans the same memories before and after the upgrade files the ones without a scope", async () => {
		share.reviewMemories();
		share.ownMemory("own-personal-kind", null, "own:kind", { workspace_kind: " Personal " });
		share.ownMemory("own-personal-id", "", null, { workspace_id: "personal:adam" });
		share.ownMemory("own-spaces-only", "  ");
		const planned = () => {
			const [project] = planShareProvisioning(share.db, {
				operationId: share.operationId,
				initiatingDeviceId: "owner",
			}).projects;
			const title = share.db.prepare("SELECT title FROM memory_items WHERE id = ?").pluck();
			return {
				titles: project?.memoryIds.map((id) => title.get(id)),
				names: project?.projectNames,
				members: project?.memberDeviceIds,
				count: countShareableProjectMemories(share.db, {
					canonicalIdentity: remote,
					initiatingDeviceId: "owner",
				}),
			};
		};
		const stored = share.db.serialize();
		const before = planned();
		expect(share.db.serialize().equals(stored)).toBe(true);

		await runScopeBackfillPass(share.db);

		expect(planned()).toEqual(before);
		expect(before).toMatchObject({
			titles: [
				"selected-shared",
				"selected-local-shared",
				"own-personal-kind",
				"own-personal-id",
				"own-spaces-only",
			],
			names: ["api"],
			count: 5,
		});
		expect(new Set(share.scopesOf("review-unfiled-sent", "review-unfiled-unsent"))).toEqual(
			new Set([LEGACY_REVIEW]),
		);
		expect(share.scopesOf("own-personal-kind", "own-personal-id", "own-spaces-only")).toEqual([
			"local-default",
			"local-default",
			"  ",
		]);
	});

	it("still refuses a second inviter who can't read a Local only memory, filed or not", async () => {
		share.inviteFrom("owner", "owner-proven");
		share.ownMemory("own-personal", null, null, { workspace_kind: "personal" });
		const plan = () =>
			planShareProvisioning(share.db, {
				operationId: share.operationId,
				initiatingDeviceId: "owner",
			});

		expect(plan).toThrow("inviter_project_access_ambiguous");
		await runScopeBackfillPass(share.db);
		expect(share.scopesOf("own-personal")).toEqual(["local-default"]);
		expect(plan).toThrow("inviter_project_access_ambiguous");
	});

	it("still counts an import without a known author that stays behind in the review", () => {
		const imported = insertSession(share.db, {
			user: "other",
			toolVersion: "codemem",
			imported: true,
		});
		insertPreSyncMemory(share.db, imported, "review-import", "review:import", "local", EXPORTED);
		share.db
			.prepare("UPDATE memory_items SET scope_id = ? WHERE title = 'review-import'")
			.run(LEGACY_REVIEW);

		expect(countUnattributedImportedProjectMemories(share.db, { canonicalIdentity: remote })).toBe(
			1,
		);
	});
});

describe("provisioning an exact share beside memories shared before Spaces", () => {
	let share: ReturnType<typeof seedShareBesideReview>;
	beforeEach(() => {
		share = seedShareBesideReview();
	});
	afterEach(() => share.db.close());

	it("moves the Project's other memories, leaves these unchanged, and repeats nothing", async () => {
		share.reviewMemories();
		const review = share.stored("review-%");
		const { deps, scopeId } = selectedProjectDependencies(share.db, share.operationId);

		expect(await share.provision(deps)).toMatchObject({ superseded: false });

		expect(share.stored("review-%")).toEqual(review);
		expect(share.scopesOf("selected-shared", "selected-local-shared")).toEqual([scopeId, scopeId]);
		expect(share.scopesOf("selected-private", "unrelated")).toEqual([
			"source-space",
			"source-space",
		]);
		// A name only a review memory carries gets no record, because nothing with it was shared.
		expect(deps.recordProjectSpaces).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ projectNames: ["api"] }),
		);
		const everything = share.stored("%");
		await share.provision(deps);
		expect(share.stored("%")).toEqual(everything);
	});

	it("doesn't count, move or ask an old peer about one without a scope before it is sorted", async () => {
		const count = () =>
			countShareableProjectMemories(share.db, {
				canonicalIdentity: remote,
				initiatingDeviceId: "owner",
			});
		const counted = count();
		share.ownMemory("review-legacy-default", null, "selected:legacy-default", {
			origin_device_id: null,
		});
		share.db
			.prepare(`INSERT INTO sync_peers(
				peer_device_id, projects_include_json, projects_exclude_json, created_at
			) VALUES ('legacy-default-peer', '["api"]', '[]', ?)`)
			.run(createdAt);
		const legacy = share.stored("review-%");
		const supportsReassignScope = vi.fn(async (deviceId: string) =>
			deviceId === "legacy-default-peer" ? ("unsupported" as const) : ("supported" as const),
		);
		const { deps, scopeId } = selectedProjectDependencies(share.db, share.operationId, {
			supportsReassignScope,
		});

		expect(count()).toBe(counted);
		const plan = await share.provision(deps);

		expect(plan.projects[0]?.memoryIds).toHaveLength(counted);
		expect(plan.requiredCapabilityDeviceIds).not.toContain("legacy-default-peer");
		expect(supportsReassignScope).not.toHaveBeenCalledWith("legacy-default-peer");
		expect(share.scopesOf("selected-shared", "selected-local-shared")).toEqual([scopeId, scopeId]);
		expect(share.stored("review-%")).toEqual(legacy);
		expect(legacy).toMatchObject({ memories: [{ scope_id: null }], ops: [] });
		await runScopeBackfillPass(share.db);
		expect(share.scopesOf("review-legacy-default")).toEqual([LEGACY_REVIEW]);
	});

	it.each([
		["is filed there", "scope_id = 'legacy-shared-review'"],
		["changes so the upgrade will file it there", "scope_id = NULL, workspace_kind = 'shared'"],
	])("leaves a planned memory in the review when it %s before the move", async (_, change) => {
		const personal = { workspace_kind: "personal" };
		share.ownMemory("review-late-sent", null, "review:late-sent", personal);
		share.ownMemory("review-late-unsent", null, null, personal);
		let review: ReturnType<typeof share.stored> | undefined;
		const { deps, scopeId } = selectedProjectDependencies(share.db, share.operationId, {
			beforeStep: (stepKey) => {
				if (!stepKey.startsWith("memory_reassignment:")) return;
				share.db.prepare(`UPDATE memory_items SET ${change} WHERE title LIKE 'review-%'`).run();
				review = share.stored("review-%");
			},
		});

		const plan = await share.provision(deps);

		expect(plan.projects[0]?.memoryIds).toHaveLength(4);
		expect(share.stored("review-%")).toEqual(review);
		expect(share.scopesOf("selected-shared", "selected-local-shared")).toEqual([scopeId, scopeId]);
		await runScopeBackfillPass(share.db);
		expect(share.scopesOf("review-late-sent", "review-late-unsent")).toEqual([
			LEGACY_REVIEW,
			LEGACY_REVIEW,
		]);
	});

	it("leaves them alone when a share an earlier attempt started is retried", async () => {
		let failMapping = true;
		const { deps, scopeId } = selectedProjectDependencies(share.db, share.operationId, {
			beforeStep: (stepKey) => {
				if (!failMapping || !stepKey.startsWith("project_assignment:")) return;
				failMapping = false;
				throw new Error("project_assignment:failed");
			},
		});
		await expect(share.provision(deps)).rejects.toThrow("project_assignment:failed");
		share.reviewMemories();
		share.ownMemory("captured", "local-default");
		const review = share.stored("review-%");

		await share.provision(deps);

		expect(share.stored("review-%")).toEqual(review);
		expect(share.scopesOf("captured")).toEqual([scopeId]);
		expect(share.db.prepare("SELECT scope_id FROM project_scope_mappings").pluck().all()).toEqual([
			scopeId,
		]);
	});
});

/** A group's coordinator records, with the coordinator's answer to an unchanged write. */
function coordinatorRecords(initial: Record<string, { scopeId: string; remotes: string[] }> = {}) {
	const records = new Map(
		Object.entries(initial).map(([name, record]) => [
			name,
			{
				group_id: "team",
				project_name: name,
				scope_id: record.scopeId,
				approved_remotes: record.remotes,
				revision: 1,
				updated_at: createdAt,
			},
		]),
	);
	const set = vi.fn(async (change: Parameters<ProjectSpaceRecordClient["set"]>[0]) => {
		const current = records.get(change.projectName);
		const same =
			current?.scope_id === change.scopeId &&
			JSON.stringify(current.approved_remotes) === JSON.stringify(change.approvedRemotes);
		if (same) return "unchanged" as const;
		records.set(change.projectName, {
			group_id: change.groupId,
			project_name: change.projectName,
			scope_id: change.scopeId,
			approved_remotes: change.approvedRemotes,
			revision: 2,
			updated_at: createdAt,
		});
		return "recorded" as const;
	});
	const client: ProjectSpaceRecordClient = { list: async () => [...records.values()], set };
	return { records, set, client };
}

const RECORDS_APPROVED = "example.invalid/acme/api";

function storedRecords(records: ReturnType<typeof coordinatorRecords>["records"]) {
	return Object.fromEntries(
		[...records.values()].map((record) => [
			record.project_name,
			[record.scope_id, record.approved_remotes],
		]),
	);
}

function provisionWithRecords(
	db: InstanceType<typeof Database>,
	operationId: string,
	client: ProjectSpaceRecordClient,
	overrides: Partial<ShareProvisioningDependencies> = {},
) {
	const { deps } = selectedProjectDependencies(db, operationId, {
		recordProjectSpaces: (input) => recordProjectSpacesWith(client, input),
		...overrides,
	});
	return executeShareProvisioning(db, { operationId, initiatingDeviceId: "owner" }, deps);
}

/** The exact share, with the same repository's memories also under a second label. */
function seedRecordsShare() {
	const db = new Database(":memory:");
	seedExactShareStore(db);
	const operationId = seedAcceptedExactShare(db);
	// The owner's devices sync both labels.
	db.prepare(
		`UPDATE sync_peers SET projects_include_json = '["api","acme-api"]' WHERE projects_include_json = '["api"]'`,
	).run();
	db.prepare(
		"UPDATE memory_items SET project = 'acme-api' WHERE title = 'selected-local-shared'",
	).run();
	const boundaryId = planShareProvisioning(db, { operationId, initiatingDeviceId: "owner" })
		.projects[0]?.boundaryId as string;
	return { db, operationId, boundaryId };
}

describe("Project records for a shared Project's boundary", () => {
	let db: InstanceType<typeof Database>;
	let operationId: string;
	let boundaryId: string;
	const approved = RECORDS_APPROVED;
	const stored = storedRecords;
	const provision = (client: ProjectSpaceRecordClient, overrides = {}) =>
		provisionWithRecords(db, operationId, client, overrides);
	const boundaryMemories = () =>
		db.prepare("SELECT COUNT(*) FROM memory_items WHERE scope_id = ?").pluck().get(boundaryId);
	beforeEach(() => {
		({ db, operationId, boundaryId } = seedRecordsShare());
	});
	afterEach(() => db.close());

	it("records every name its memories carry in the boundary, with the repository's remote", async () => {
		const coordinator = coordinatorRecords();
		await provision(coordinator.client);
		expect(stored(coordinator.records)).toEqual({
			api: [boundaryId, [approved]],
			"acme-api": [boundaryId, [approved]],
		});
		expect(boundaryMemories()).toBeGreaterThan(0);
	});

	it("keeps the remotes a record in the same Space already approves", async () => {
		const coordinator = coordinatorRecords({
			api: { scopeId: boundaryId, remotes: ["example.invalid/fork/api"] },
		});
		await provision(coordinator.client);
		expect(stored(coordinator.records).api).toEqual([
			boundaryId,
			[approved, "example.invalid/fork/api"],
		]);
	});

	it("counts a record the coordinator already holds as done", async () => {
		const coordinator = coordinatorRecords({
			api: { scopeId: boundaryId, remotes: [approved] },
			"acme-api": { scopeId: boundaryId, remotes: [approved] },
		});
		// The list this device read missed them, so the coordinator answers that nothing changed.
		await provision({ ...coordinator.client, list: async () => [] });
		expect(coordinator.set).toHaveBeenCalledTimes(2);
		await expect(coordinator.set.mock.results[0]?.value).resolves.toBe("unchanged");
		expect(boundaryMemories()).toBeGreaterThan(0);
	});

	it("stops before any memory moves when a name is recorded in another Space", async () => {
		const coordinator = coordinatorRecords({ api: { scopeId: "other-space", remotes: [] } });
		await expect(provision(coordinator.client)).rejects.toThrow(PROJECT_RECORDED_ELSEWHERE);
		expect(coordinator.set).not.toHaveBeenCalled();
		expect(stored(coordinator.records).api).toEqual(["other-space", []]);
		expect(boundaryMemories()).toBe(0);
	});

	it("writes nothing twice when it retries after a crash", async () => {
		const coordinator = coordinatorRecords();
		await expect(
			provision(coordinator.client, {
				recordProjectSpaces: async (input: RecordProjectSpacesInput) => {
					await recordProjectSpacesWith(coordinator.client, input);
					throw new Error("crashed_after_recording");
				},
			}),
		).rejects.toThrow("crashed_after_recording");
		expect(coordinator.set).toHaveBeenCalledTimes(2);
		db.prepare("UPDATE share_operations SET state = 'needs_attention' WHERE operation_id = ?").run(
			operationId,
		);
		await provision(coordinator.client);
		expect(coordinator.set).toHaveBeenCalledTimes(2);
		expect(boundaryMemories()).toBeGreaterThan(0);
	});
});

describe("Project records for a shared Project with nothing to send yet", () => {
	it.each([
		["one device", ["owner"]],
		["a second device that syncs the Project", ["owner", "owner-proven"]],
	])(
		"records the Project from its remote when the inviter has %s, so later memories file into the boundary",
		async (_case, inviterDevices) => {
			const { db, operationId, boundaryId } = seedRecordsShare();
			try {
				db.prepare(
					"UPDATE share_operations SET inviter_device_ids_json = ? WHERE operation_id = ?",
				).run(JSON.stringify(inviterDevices), operationId);
				// Every memory of the Project is older than recorded repositories, so none can be sent.
				db.prepare("UPDATE sessions SET metadata_json = '{}' WHERE project = 'api'").run();
				expect(
					countShareableProjectMemories(db, {
						canonicalIdentity: remote,
						initiatingDeviceId: "owner",
					}),
				).toBe(0);
				const coordinator = coordinatorRecords();

				await provisionWithRecords(db, operationId, coordinator.client);

				expect(storedRecords(coordinator.records)).toEqual({
					api: [boundaryId, [RECORDS_APPROVED]],
				});
				expect(
					db
						.prepare("SELECT COUNT(*) FROM memory_items WHERE scope_id = ?")
						.pluck()
						.get(boundaryId),
				).toBe(0);
				const coordinatorUrl = "https://coordinator.example.test";
				await refreshProjectSpaceCache(
					db,
					{ coordinatorId: authorityId(coordinatorUrl), groupId: "team" },
					async ({ nonce }) => ({
						version: 1,
						scope_ids: [boundaryId],
						records: [...coordinator.records.values()],
						changes: [],
						complete: true,
						request_nonce: nonce,
					}),
				);
				const filing = fileByProjectRecord(db, {
					session: { project: "api", gitRemote: remote, metadataJson: sessionIdentity(remote) },
					canWrite: (scopeId) => scopeId === boundaryId,
					isRefused: () => false,
					config: {
						syncCoordinatorUrl: coordinatorUrl,
						syncCoordinatorGroups: ["team"],
					} as CoordinatorSyncConfig,
				});
				expect(filing).toEqual({ scopeId: boundaryId, nameSource: "remote" });
			} finally {
				db.close();
			}
		},
	);
});

describe("Project records for names a share has not recorded yet", () => {
	let db: InstanceType<typeof Database>;
	let operationId: string;
	let boundaryId: string;
	const approved = RECORDS_APPROVED;
	const stored = storedRecords;
	const provision = (client: ProjectSpaceRecordClient, overrides = {}) =>
		provisionWithRecords(db, operationId, client, overrides);
	beforeEach(() => {
		({ db, operationId, boundaryId } = seedRecordsShare());
	});
	afterEach(() => db.close());
	/** A memory of the Project, captured here under a name nothing has recorded yet. */
	const captureNewName = () => {
		const sessionId = db
			.prepare("SELECT session_id FROM memory_items WHERE title = 'selected-shared'")
			.pluck()
			.get();
		db.prepare(`INSERT INTO memory_items(
			session_id, kind, title, body_text, confidence, tags_text, active, created_at,
			updated_at, metadata_json, import_key, rev, visibility, scope_id, project
		) VALUES (?, 'discovery', 'new-name', 'body', 0.8, '', 1, ?, ?, '{}', 'new:name', 1, 'shared',
			'source-space', 'api-docs')`).run(sessionId, createdAt, createdAt);
	};
	const newNameScope = () =>
		db.prepare("SELECT scope_id FROM memory_items WHERE title = 'new-name'").pluck().get();
	/** The coordinator, noting where the new memory was when its name was recorded. */
	const watchNewName = () => {
		const coordinator = coordinatorRecords();
		const scopeWhenRecorded: unknown[] = [];
		const set = coordinator.client.set;
		coordinator.client.set = async (change) => {
			if (change.projectName === "api-docs") scopeWhenRecorded.push(newNameScope());
			return set(change);
		};
		return { coordinator, scopeWhenRecorded };
	};

	it("records a name captured after a crash that followed the record step", async () => {
		const { coordinator, scopeWhenRecorded } = watchNewName();
		await expect(
			provision(coordinator.client, {
				beforeStep: vi.fn((stepKey: string) => {
					if (stepKey.startsWith("memory_reassignment:"))
						throw new Error("crashed_after_recording");
				}),
			}),
		).rejects.toThrow("crashed_after_recording");
		captureNewName();
		db.prepare("UPDATE share_operations SET state = 'needs_attention' WHERE operation_id = ?").run(
			operationId,
		);
		await provision(coordinator.client);
		expect(stored(coordinator.records)["api-docs"]).toEqual([boundaryId, [approved]]);
		expect(scopeWhenRecorded).toEqual(["source-space"]);
		expect(newNameScope()).toBe(boundaryId);
	});

	it("records a name captured during provisioning before the sweep moves its memory", async () => {
		const { coordinator, scopeWhenRecorded } = watchNewName();
		await provision(coordinator.client, {
			beforeStep: vi.fn((stepKey: string) => {
				if (stepKey.startsWith("project_assignment:")) captureNewName();
			}),
		});
		expect(stored(coordinator.records)["api-docs"]).toEqual([boundaryId, [approved]]);
		expect(scopeWhenRecorded).toEqual(["source-space"]);
		expect(newNameScope()).toBe(boundaryId);
	});

	it("records a session's name too, so a memory that names another Project can be sent", async () => {
		db.prepare(
			"UPDATE memory_items SET project = 'acme-api' WHERE COALESCE(project, 'api') = 'api'",
		).run();
		const coordinator = coordinatorRecords();
		await provision(coordinator.client);
		expect(stored(coordinator.records)).toEqual({
			api: [boundaryId, [approved]],
			"acme-api": [boundaryId, [approved]],
		});
		const rules: ProjectSpaceRules = {
			confirmed: true,
			confirmedAt: createdAt,
			localDeviceId: "owner",
			recordFor: (name) => {
				const record = coordinator.records.get(name);
				return record
					? {
							projectName: name,
							scopeId: record.scope_id,
							approvedRemotes: record.approved_remotes,
							revision: record.revision,
						}
					: null;
			},
		};
		const moved = db
			.prepare(
				`SELECT m.id FROM memory_items m JOIN sessions s ON s.id = m.session_id
				 WHERE m.scope_id = ? AND m.origin_device_id = 'owner' AND m.project != s.project`,
			)
			.pluck()
			.all(boundaryId) as number[];
		expect(moved.length).toBeGreaterThan(0);
		// These memories predate recorded name sources, so they file by the repository identity
		// capture records on the session (ADR 0009 Decision 8), not by its git_remote column.
		db.prepare(
			"UPDATE sessions SET metadata_json = json_set(COALESCE(metadata_json, '{}'), ?, git_remote) WHERE git_remote = ?",
		).run(`$.${REPOSITORY_IDENTITY_METADATA_KEY}`, remote);
		for (const memoryId of moved)
			expect(copySendRefusal(db, rules, { memoryId, scopeId: boundaryId })).toBeNull();
	});
});
