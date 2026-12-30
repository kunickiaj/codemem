import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	CANONICAL_PUBLIC_KEY,
	EXPECTED_KEY_ID,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import { CoordinatorMembershipError } from "./coordinator-membership-effects.js";
import {
	BetterSqliteCoordinatorStore,
	type CoordinatorConsumeRecipientInviteInput,
	type CoordinatorCreateInviteInput,
	type CoordinatorCreateJoinRequestInput,
	type CoordinatorCreateReciprocalApprovalInput,
	type CoordinatorCreateScopeInput,
	type CoordinatorEnrollDeviceInput,
	type CoordinatorEnrollment,
	type CoordinatorGrantScopeMembershipInput,
	type CoordinatorGroup,
	type CoordinatorInvite,
	type CoordinatorJoinRequest,
	type CoordinatorJoinRequestReviewResult,
	CoordinatorLegacyTeamCompletionConflictError,
	type CoordinatorLegacyTeamCompletionManifestV1,
	type CoordinatorListReciprocalApprovalsInput,
	type CoordinatorListScopeMembershipAuditInput,
	type CoordinatorListScopesInput,
	type CoordinatorPeerRecord,
	type CoordinatorPresenceRecord,
	type CoordinatorReciprocalApproval,
	CoordinatorReciprocalApprovalRequestChangedError,
	type CoordinatorRequestVerifier,
	type CoordinatorReviewJoinRequestInput,
	type CoordinatorRevokeScopeMembershipInput,
	type CoordinatorScope,
	type CoordinatorScopeMembership,
	type CoordinatorScopeMembershipAuditEvent,
	type CoordinatorStoreInterface,
	type CoordinatorUpdateScopeInput,
	type CoordinatorUpsertPresenceInput,
	createCoordinatorApp,
	deterministicPolicyTeamId,
	fingerprintPublicKey,
	legacyTeamCandidateId,
	type RecipientReviewedIntentV1,
	recipientReviewedIntentDigest,
	shareProjectSetDigest,
} from "./index.js";
import { createInMemoryRequestRateLimiter } from "./request-rate-limit.js";

// Invitations to specific Projects are paused. The tests here that use them cover how they work
// without the pause, which has its own tests.
vi.mock("./project-share-policy.js", async (original) => ({
	...(await original<typeof import("./project-share-policy.js")>()),
	EXACT_PROJECT_SHARES_PAUSED: false,
}));

const ACCEPTED_PROJECT = {
	canonical_identity: "https://git.example.invalid/acme/alpha.git",
	display_name: "alpha",
	existing_memory_count: 3,
};

function acceptedProjectDigest(): string {
	return shareProjectSetDigest([
		{
			canonicalIdentity: ACCEPTED_PROJECT.canonical_identity,
			displayName: ACCEPTED_PROJECT.display_name,
			identitySource: "git_remote",
			existingMemoryCount: ACCEPTED_PROJECT.existing_memory_count,
		},
	]);
}

function legacyCompletionManifest(): CoordinatorLegacyTeamCompletionManifestV1 {
	const candidateRef = legacyTeamCandidateId("coord-a", "g1");
	return {
		version: 1,
		coordinator_id: "coord-a",
		candidate_ref: candidateRef,
		candidate_digest: "a".repeat(64),
		team_id: deterministicPolicyTeamId(candidateRef),
		team_digest: "b".repeat(64),
		source_digest: "c".repeat(64),
		finish_digest: "d".repeat(64),
		access_delta_digest: "e".repeat(64),
		team: {
			display_name: "Core Team",
			policy_revision: "f".repeat(64),
			device_eligibility_mode: "reviewed_allowlist",
		},
		memberships: [{ identity_id: "identity-a", role: "member" }],
		device_decisions: [
			{
				device_id: "device-a",
				key_fingerprint: "1".repeat(64),
				enabled: true,
				identity_id: "identity-a",
				decision: "included",
			},
		],
		project_mappings: [],
		project_recipients: [],
		completed_at: "2026-09-01T00:00:00.000Z",
	};
}

async function unavailableBootstrapAuthorization() {
	return { kind: "rejected", error: "bootstrap_authorization_unavailable" } as const;
}

function authorizedBootstrapFixture(
	seedEnrollment: CoordinatorEnrollment,
	workerEnrollment: CoordinatorEnrollment,
) {
	return {
		kind: "authorized",
		authorizationVersion: 1,
		grant: {
			grant_id: "grant-1",
			group_id: "g1",
			seed_device_id: "seed-1",
			worker_device_id: "worker-1",
			expires_at: "2099-01-01T00:00:00Z",
			created_at: "2026-01-01T00:00:00Z",
			created_by: "seed-1",
			revoked_at: null,
		},
		seedEnrollment,
		workerEnrollment,
	} as const;
}

function createInviteLookupMocks() {
	return {
		getInviteByOperationId: vi.fn(
			async (_: string, __: string): Promise<CoordinatorInvite | null> => null,
		),
		getInviteByToken: vi.fn(async (_: string): Promise<CoordinatorInvite | null> => null),
		getInviteByTokenForInspection: vi.fn(
			async (_: string): Promise<CoordinatorInvite | null> => null,
		),
		recordInviteTokenLookupVersion: vi.fn(async () => true),
		inviteTokenLookupFence: vi.fn(async () => ({
			build_lookup_version: 1,
			lookup_version_seen: 1,
			min_serving_lookup_version: null,
		})),
		raiseInviteTokenLookupFloor: vi.fn(async () => ({
			build_lookup_version: 1,
			lookup_version_seen: 1,
			min_serving_lookup_version: 1,
		})),
		fillInviteTokenDigests: vi.fn(async () => ({
			filled_invites: 0,
			hashed_join_requests: 0,
			remaining_invites_without_digest: 0,
			remaining_plaintext_join_requests: 0,
		})),
		inviteLinkToken: vi.fn(async (invite: CoordinatorInvite) =>
			invite.consumed_at || invite.token.startsWith("consumed:") ? null : invite.token,
		),
		sealStoredInviteTokens: vi.fn(async () => ({
			sealed_invites: 0,
			cleared_spent_invites: 0,
			hashed_join_requests: 0,
			remaining_plaintext_invites: 0,
			remaining_plaintext_join_requests: 0,
		})),
	};
}

function createMockStore(
	overrides?: Partial<CoordinatorStoreInterface>,
): CoordinatorStoreInterface {
	const defaultStore: CoordinatorStoreInterface = {
		close: vi.fn(async () => undefined),
		readGroupAccessState: vi.fn(async () => "open" as const),
		createGroup: vi.fn(async () => undefined),
		getGroup: vi.fn(async (): Promise<CoordinatorGroup | null> => null),
		listGroups: vi.fn(async (): Promise<CoordinatorGroup[]> => []),
		renameGroup: vi.fn(async () => false),
		archiveGroup: vi.fn(async () => false),
		unarchiveGroup: vi.fn(async () => false),
		enrollDevice: vi.fn(async (_: string, __: CoordinatorEnrollDeviceInput) => undefined),
		listEnrolledDevices: vi.fn(
			async (_: string, __?: boolean): Promise<CoordinatorEnrollment[]> => [],
		),
		getEnrollment: vi.fn(
			async (_: string, __: string): Promise<CoordinatorEnrollment | null> => null,
		),
		renameDevice: vi.fn(async () => false),
		setDeviceEnabled: vi.fn(async () => false),
		removeDevice: vi.fn(async () => false),
		createDeviceRevocation: vi.fn(
			async () => ({ kind: "rejected", error: "invalid_input" }) as const,
		),
		listDeviceRevocations: vi.fn(async () => []),
		recordAuthorizedNonce: vi.fn(async () => "recorded" as const),
		recordNonce: vi.fn(async () => true),
		cleanupNonces: vi.fn(async () => undefined),
		createInvite: vi.fn(async (_: CoordinatorCreateInviteInput): Promise<CoordinatorInvite> => {
			throw new Error("not implemented");
		}),
		...createInviteLookupMocks(),
		inspectRecipientInvite: vi.fn(async () => null),
		consumeRecipientInvite: vi.fn(async () => {
			throw new Error("not implemented");
		}),
		consumeProjectInvite: vi.fn(async () => {
			throw new Error("not implemented");
		}),
		listInvites: vi.fn(async (_: string): Promise<CoordinatorInvite[]> => []),
		createJoinRequest: vi.fn(
			async (_: CoordinatorCreateJoinRequestInput): Promise<CoordinatorJoinRequest> => {
				throw new Error("not implemented");
			},
		),
		listJoinRequests: vi.fn(
			async (_: string, __?: string): Promise<CoordinatorJoinRequest[]> => [],
		),
		reviewJoinRequest: vi.fn(
			async (
				_: CoordinatorReviewJoinRequestInput,
			): Promise<CoordinatorJoinRequestReviewResult | null> => null,
		),
		createReciprocalApproval: vi.fn(
			async (
				_: CoordinatorCreateReciprocalApprovalInput,
			): Promise<CoordinatorReciprocalApproval> => {
				throw new Error("not implemented");
			},
		),
		listReciprocalApprovals: vi.fn(
			async (
				_: CoordinatorListReciprocalApprovalsInput,
			): Promise<CoordinatorReciprocalApproval[]> => [],
		),
		createLegacyTeamCompletion: vi.fn(async () => {
			throw new Error("not implemented");
		}),
		getLegacyTeamCompletion: vi.fn(async () => null),
		listLegacyTeamCompletions: vi.fn(async () => []),
		upsertPresence: vi.fn(
			async (_: CoordinatorUpsertPresenceInput): Promise<CoordinatorPresenceRecord> => {
				throw new Error("not implemented");
			},
		),
		listGroupPeers: vi.fn(async (_: string, __: string): Promise<CoordinatorPeerRecord[]> => []),
		createBootstrapGrant: vi.fn(async () => {
			throw new Error("not implemented");
		}),
		getBootstrapGrant: vi.fn(async () => null),
		getBootstrapGrantAuthorization: vi.fn(unavailableBootstrapAuthorization),
		listBootstrapGrants: vi.fn(async () => []),
		revokeBootstrapGrant: vi.fn(async () => false),
		createScope: vi.fn(async (_: CoordinatorCreateScopeInput): Promise<CoordinatorScope> => {
			throw new Error("not implemented");
		}),
		updateScope: vi.fn(
			async (_: CoordinatorUpdateScopeInput): Promise<CoordinatorScope | null> => null,
		),
		listScopes: vi.fn(async (_?: CoordinatorListScopesInput): Promise<CoordinatorScope[]> => []),
		grantScopeMembership: vi.fn(
			async (_: CoordinatorGrantScopeMembershipInput): Promise<CoordinatorScopeMembership> => {
				throw new Error("not implemented");
			},
		),
		revokeScopeMembership: vi.fn(
			async (_: CoordinatorRevokeScopeMembershipInput): Promise<boolean> => false,
		),
		listScopeMemberships: vi.fn(
			async (_: string, __?: boolean): Promise<CoordinatorScopeMembership[]> => [],
		),
		listDeviceScopeMemberships: vi.fn(
			async (_: string, __?: boolean): Promise<CoordinatorScopeMembership[]> => [],
		),
		listScopeMembershipAuditEvents: vi.fn(
			async (
				_: CoordinatorListScopeMembershipAuditInput,
			): Promise<CoordinatorScopeMembershipAuditEvent[]> => [],
		),
	};
	return { ...defaultStore, ...overrides };
}

const allowRequest: CoordinatorRequestVerifier = async () => true;

function sharingDomainFixture(
	fields: Pick<CoordinatorScope, "scope_id" | "group_id" | "membership_epoch" | "status"> &
		Partial<CoordinatorScope>,
): CoordinatorScope {
	return {
		label: "Acme Work",
		kind: "team",
		authority_type: "coordinator",
		coordinator_id: "coord-a",
		manifest_issuer_device_id: null,
		manifest_hash: null,
		created_at: "2026-03-28T00:00:00Z",
		updated_at: "2026-03-28T00:00:00Z",
		...fields,
	};
}

function sharingGroupFixture(overrides: Partial<CoordinatorGroup> = {}): CoordinatorGroup {
	return {
		group_id: "g1",
		display_name: "Acme",
		archived_at: null,
		created_at: "2026-03-28T00:00:00Z",
		...overrides,
	};
}

function createSharingAdminApp(storeFactory: () => CoordinatorStoreInterface) {
	return createCoordinatorApp({
		storeFactory,
		runtime: {
			adminSecret: () => "test-secret",
			now: () => "2026-03-28T00:00:00Z",
		},
		requestVerifier: allowRequest,
	});
}

function expectNoNonceWrite(store: CoordinatorStoreInterface) {
	expect(store.recordNonce).not.toHaveBeenCalled();
	expect(store.recordAuthorizedNonce).not.toHaveBeenCalled();
}

function createNonceReplayMockStore(overrides: Partial<CoordinatorStoreInterface>) {
	return createMockStore({
		...overrides,
		recordAuthorizedNonce: vi.fn(async () => "nonce_replay" as const),
	});
}

function expectNoInviteOrNonceWrite(store: CoordinatorStoreInterface) {
	expect(store.createInvite).not.toHaveBeenCalled();
	expectNoNonceWrite(store);
}

function authHeaders(deviceId = "device-a", nonce = "nonce-a") {
	return {
		"X-Opencode-Device": deviceId,
		"X-Opencode-Signature": "sig",
		"X-Opencode-Timestamp": "2026-03-28T00:00:00Z",
		"X-Opencode-Nonce": nonce,
	};
}

function teamReviewedIntent(teamId = "policy-team-1"): RecipientReviewedIntentV1 {
	return {
		version: 1,
		journey: "team",
		team: { teamId, displayName: "Product", futureProjectsInherit: true },
		projects: [
			{
				canonicalProjectIdentity: "git:https://example.test/codemem",
				displayName: "codemem",
				existingMemoryCount: 3,
				futureMemoriesShared: true,
				sources: [{ kind: "team", teamId, displayName: "Product" }],
			},
		],
		excludedProjects: [],
	};
}

function addDeviceReviewedIntent(identityId = "identity-owner"): RecipientReviewedIntentV1 {
	return {
		version: 1,
		journey: "add_device",
		targetIdentity: { identityId, displayName: "Adam" },
		projects: [
			{
				canonicalProjectIdentity: "git:https://example.test/codemem",
				displayName: "codemem",
				existingMemoryCount: 3,
				futureMemoriesShared: true,
				sources: [{ kind: "direct" }],
			},
		],
		excludedProjects: [],
	};
}

function enrolledDevice(
	identityId: string | null = "identity-owner",
	enabled = 1,
): CoordinatorEnrollment {
	return {
		group_id: "g1",
		device_id: "device-a",
		public_key: "pk-a",
		fingerprint: "fp-a",
		identity_id: identityId,
		display_name: "Device A",
		enabled,
		created_at: "2026-03-28T00:00:00Z",
	};
}

function scopeSnapshotFixture(
	scopes: CoordinatorScope[],
	memberships: Record<string, CoordinatorScopeMembership[]>,
) {
	const enrollment: CoordinatorEnrollment = {
		group_id: "g1",
		device_id: "device-a",
		public_key: CANONICAL_PUBLIC_KEY,
		fingerprint: "fp-a",
		identity_id: null,
		display_name: "Device A",
		enabled: 1,
		created_at: "2026-03-28T00:00:00Z",
	};
	const members = (scopeId: string) =>
		(memberships[scopeId] ?? []).map((membership) => ({
			membership,
			enrollment: { ...enrollment, device_id: membership.device_id },
			keyId: EXPECTED_KEY_ID,
		}));
	return {
		enrollment,
		getScopeAuthorization: vi.fn(async ({ scopeId }: { scopeId: string }) => {
			const scope = scopes.find((scope) => scope.scope_id === scopeId);
			if (!scope) return { kind: "rejected" as const, error: "scope_not_found" as const };
			return {
				kind: "authorized" as const,
				authorizationVersion: 1 as const,
				scope,
				members: members(scopeId),
			};
		}),
		wireMembers: (scopeId: string) =>
			members(scopeId).map(({ membership, enrollment, keyId }) => ({
				membership,
				enrollment,
				key_id: keyId,
			})),
	};
}

async function assertProjectInviteLinkVisibility() {
	// Arrange
	const operationId = `share_${"c".repeat(40)}`;
	const invite = {
		invite_id: "invite-project-copy",
		group_id: "g1",
		token: "token-project-copy",
		policy: "auto_admit",
		expires_at: "2099-01-01T00:00:00Z",
		created_at: "2026-03-28T00:00:00Z",
		created_by: null,
		team_name_snapshot: "Team One",
		revoked_at: null,
		operation_id: operationId,
		reviewed_project_set_digest: "d".repeat(64),
		inviter_display_name: "Adam",
		project_intent_json: JSON.stringify([
			{
				canonical_identity: "git:https://example.test/codemem",
				display_name: "codemem",
				existing_memory_count: 3,
			},
		]),
		consumed_at: null as string | null,
	};
	const store = createMockStore({ getInviteByOperationId: vi.fn(async () => invite) });
	const app = createCoordinatorApp({
		storeFactory: () => store,
		runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
		requestVerifier: allowRequest,
	});
	const request = () =>
		app.request(`/v1/admin/project-invites/${operationId}?group_id=g1`, {
			headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
		});

	// Act
	const pending = (await (await request()).json()) as Record<string, unknown>;
	// Assert
	expect(pending.invite_link).toMatch(/^codemem:\/\/join\?invite=/u);
	expect(JSON.stringify(pending)).not.toContain("token-project-copy");

	// Arrange
	invite.consumed_at = "2026-03-28T01:00:00Z";
	invite.token = "consumed:invite-project-copy";
	// Act
	const consumed = (await (await request()).json()) as Record<string, unknown>;
	// Assert
	expect(consumed.invite_link).toBeNull();
	expect(JSON.stringify(consumed)).not.toContain("token-project-copy");
	expect(store.getInviteByOperationId).toHaveBeenCalledTimes(2);
	expect(store.getInviteByOperationId).toHaveBeenNthCalledWith(1, "g1", operationId);
	expect(store.getInviteByOperationId).toHaveBeenNthCalledWith(2, "g1", operationId);
	expect(store.listInvites).not.toHaveBeenCalled();
}

async function expectOpenSpaceList(res: Response, items: unknown[]) {
	expect(res.headers.get("Cache-Control")).toBe("no-store");
	expect(await res.json()).toEqual({ items, group_access: "open", refuses_job_endings: true });
}

describe("createCoordinatorApp dependency injection", () => {
	it("uses injected admin secret and store factory for admin routes", async () => {
		const store = createMockStore({
			listEnrolledDevices: vi.fn(async () => [
				{
					group_id: "g1",
					device_id: "d1",
					public_key: "pk1",
					fingerprint: "fp1",
					identity_id: null,
					display_name: "Laptop",
					enabled: 1,
					created_at: "2026-03-28T00:00:00Z",
				},
			]),
		});
		const storeFactory = vi.fn(() => store);
		const app = createCoordinatorApp({
			storeFactory,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
		});

		const res = await app.request("/v1/admin/devices?group_id=g1", {
			headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			items: [
				{
					group_id: "g1",
					device_id: "d1",
					public_key: "pk1",
					fingerprint: "fp1",
					identity_id: null,
					display_name: "Laptop",
					enabled: 1,
					created_at: "2026-03-28T00:00:00Z",
				},
			],
		});
		expect(storeFactory).toHaveBeenCalledTimes(1);
		expect(store.listEnrolledDevices).toHaveBeenCalledWith("g1", false);
		expect(store.close).toHaveBeenCalledTimes(1);
	});

	it("authenticates and persists a bounded legacy Team completion manifest", async () => {
		const manifest = legacyCompletionManifest();
		const createLegacyTeamCompletion = vi.fn(async () => ({
			status: "created" as const,
			manifest,
		}));
		const store = createMockStore({ createLegacyTeamCompletion });
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-09-01T00:00:00Z" },
			requestVerifier: allowRequest,
		});
		const request = {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ group_id: "group-a", manifest }),
		};

		const unauthorized = await app.request("/v1/admin/legacy-team-completions", {
			...request,
			headers: { "Content-Type": "application/json" },
		});
		expect(unauthorized.status).toBe(401);
		const response = await app.request("/v1/admin/legacy-team-completions", request);
		expect(response.status).toBe(201);
		expect(await response.json()).toEqual({ ok: true, status: "created", manifest });
		expect(createLegacyTeamCompletion).toHaveBeenCalledWith("group-a", manifest);
	});

	it("rejects a completion whose Team ID is not derived from its candidate", async () => {
		const createLegacyTeamCompletion = vi.fn();
		const app = createCoordinatorApp({
			storeFactory: () => createMockStore({ createLegacyTeamCompletion }),
			runtime: { adminSecret: () => "test-secret", now: () => "2026-09-01T00:00:00Z" },
			requestVerifier: allowRequest,
		});
		const response = await app.request("/v1/admin/legacy-team-completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({
				group_id: "group-a",
				manifest: { ...legacyCompletionManifest(), team_id: "team-other" },
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "completion_manifest_invalid" });
		expect(createLegacyTeamCompletion).not.toHaveBeenCalled();
	});

	it("returns a stable conflict when an immutable completion differs", async () => {
		const store = createMockStore({
			createLegacyTeamCompletion: vi.fn(async () => {
				throw new CoordinatorLegacyTeamCompletionConflictError();
			}),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-09-01T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/admin/legacy-team-completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ group_id: "group-a", manifest: legacyCompletionManifest() }),
		});

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "completion_conflict" });
	});

	it("returns a conflict when the completion manifest becomes unavailable", async () => {
		const store = createMockStore({
			createLegacyTeamCompletion: vi.fn(async () => {
				throw new Error("completion_manifest_unavailable");
			}),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-09-01T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/admin/legacy-team-completions", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ group_id: "group-a", manifest: legacyCompletionManifest() }),
		});

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "completion_manifest_unavailable" });
	});

	it("returns only requested-group completion records", async () => {
		const manifest = legacyCompletionManifest();
		const listLegacyTeamCompletions = vi.fn(async () => [{ group_id: "group-a", manifest }]);
		const store = createMockStore({ listLegacyTeamCompletions });
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-09-01T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/admin/legacy-team-completions/query", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ group_ids: ["group-a"] }),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ items: [{ group_id: "group-a", manifest }] });
		expect(listLegacyTeamCompletions).toHaveBeenCalledWith(["group-a"]);
	});

	it("validates human device names at the coordinator rename boundary", async () => {
		const renameDevice = vi.fn(async () => true);
		const store = createMockStore({
			renameDevice,
			getEnrollment: vi.fn(async () => ({
				...enrolledDevice(),
				display_name: "Desk laptop",
			})),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
		});
		const headers = {
			"X-Codemem-Coordinator-Admin": "test-secret",
			"Content-Type": "application/json",
		};

		const invalid = await app.request("/v1/admin/devices/rename", {
			method: "POST",
			headers,
			body: JSON.stringify({
				group_id: "g1",
				device_id: "device-a",
				display_name: "local:a57f7c7c-d531-4148-9917-78acb586caad",
			}),
		});
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({ error: "display_name_invalid" });
		expect(renameDevice).not.toHaveBeenCalled();

		const valid = await app.request("/v1/admin/devices/rename", {
			method: "POST",
			headers,
			body: JSON.stringify({
				group_id: "g1",
				device_id: "device-a",
				display_name: "  Desk   laptop  ",
			}),
		});
		expect(valid.status).toBe(200);
		expect(renameDevice).toHaveBeenCalledWith("g1", "device-a", "Desk laptop");
	});

	it("rejects an invalid invite expires_at with 400 instead of a 500", async () => {
		const store = createMockStore({});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
		});

		const res = await app.request("/v1/admin/invites", {
			method: "POST",
			headers: {
				"X-Codemem-Coordinator-Admin": "test-secret",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ group_id: "g1", policy: "auto_admit", expires_at: "not-a-date" }),
		});

		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "invalid_expires_at" });
		expect(store.createInvite).not.toHaveBeenCalled();
	});

	it("validates and retains an additive project-intent reference while legacy invites remain valid", async () => {
		const createInvite = vi.fn(async (input: CoordinatorCreateInviteInput) => ({
			invite_id: "invite-1",
			group_id: input.groupId,
			token: "token-1",
			policy: input.policy,
			expires_at: input.expiresAt,
			created_at: "2026-03-28T00:00:00Z",
			created_by: null,
			team_name_snapshot: "Team One",
			revoked_at: null,
			operation_id: input.operationId ?? null,
			reviewed_project_set_digest: input.reviewedProjectSetDigest ?? null,
			inviter_actor_id: input.inviterActorId ?? null,
			inviter_display_name: input.inviterDisplayName ?? null,
			inviter_device_id: input.inviterDeviceId ?? null,
			pending_person_id: input.pendingPersonId ?? null,
		}));
		const store = createMockStore({
			createInvite,
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Team One",
				archived_at: null,
				created_at: "2026-03-28T00:00:00Z",
			})),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});
		const headers = {
			"X-Codemem-Coordinator-Admin": "test-secret",
			"Content-Type": "application/json",
		};
		const base = {
			group_id: "g1",
			policy: "auto_admit",
			expires_at: "2026-04-04T00:00:00Z",
			coordinator_url: "https://coord.example.test",
		};

		const incomplete = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify({ ...base, operation_id: `share_${"a".repeat(40)}` }),
		});
		expect(incomplete.status).toBe(400);
		expect(await incomplete.json()).toEqual({ error: "operation_intent_reference_incomplete" });

		const legacy = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify(base),
		});
		expect(legacy.status).toBe(200);

		const operationId = `share_${"a".repeat(40)}`;
		const reviewedProjectSetDigest = "b".repeat(64);
		const projectFirst = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify({
				...base,
				operation_id: operationId,
				reviewed_project_set_digest: reviewedProjectSetDigest,
				inviter_actor_id: "actor-adam",
				inviter_display_name: "Adam",
				inviter_device_id: "device-adam",
				pending_person_id: "pending-brian",
				project_summaries: [{ display_name: "codemem", existing_memory_count: 3 }],
				project_intent: [
					{
						canonical_identity: "git:https://example.test/codemem",
						display_name: "codemem",
						existing_memory_count: 3,
						future_project_metadata: "ignored",
					},
				],
			}),
		});
		expect(projectFirst.status).toBe(200);
		const projectPayload = (await projectFirst.json()) as {
			payload: Record<string, unknown>;
		};
		expect(projectPayload.payload).toMatchObject({
			operation_id: operationId,
			inviter_name: "Adam",
			project_summaries: [{ display_name: "codemem", existing_memory_count: 3 }],
		});
		expect(projectPayload.payload).not.toHaveProperty("project_intent");
		expect(projectPayload.payload).not.toHaveProperty("scope_ids");
		expect(createInvite).toHaveBeenLastCalledWith(
			expect.objectContaining({ operationId, reviewedProjectSetDigest }),
		);

		const callsBeforeInvalidIntent = createInvite.mock.calls.length;
		const machineInviterName = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify({
				...base,
				operation_id: `share_${"e".repeat(40)}`,
				reviewed_project_set_digest: "f".repeat(64),
				inviter_actor_id: "actor-adam",
				inviter_display_name: "local:a57f7c7c-d531-4148-9917-78acb586caad",
				inviter_device_id: "device-adam",
				pending_person_id: "pending-brian",
				project_summaries: [{ display_name: "codemem", existing_memory_count: 3 }],
				project_intent: [
					{
						canonical_identity: "git:https://example.test/codemem",
						display_name: "codemem",
						existing_memory_count: 3,
					},
				],
			}),
		});
		expect(machineInviterName.status).toBe(400);
		expect(await machineInviterName.json()).toEqual({ error: "inviter_display_name_invalid" });
		expect(createInvite).toHaveBeenCalledTimes(callsBeforeInvalidIntent);

		const invalidCanonicalIntent = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify({
				...base,
				operation_id: `share_${"c".repeat(40)}`,
				reviewed_project_set_digest: "d".repeat(64),
				inviter_actor_id: "actor-adam",
				inviter_display_name: "Adam",
				inviter_device_id: "device-adam",
				pending_person_id: "pending-casey",
				project_summaries: [{ display_name: "invalid", existing_memory_count: 0 }],
				project_intent: [
					{
						canonical_identity: "git:https://example.test/invalid/",
						display_name: "invalid",
						existing_memory_count: 0,
					},
				],
			}),
		});
		expect(invalidCanonicalIntent.status).toBe(400);
		expect(await invalidCanonicalIntent.json()).toEqual({ error: "project_intent_invalid" });
		expect(createInvite).toHaveBeenCalledTimes(callsBeforeInvalidIntent);
	});

	it("validates recipient reviewed intent at creation and keeps invitation payloads digest-only", async () => {
		// Arrange
		const reviewedIntent = teamReviewedIntent();
		const digest = await recipientReviewedIntentDigest(reviewedIntent);
		const assignedIdentityId = "opaque-assigned-team-identity";
		const createInvite = vi.fn(async (input: CoordinatorCreateInviteInput) => ({
			invite_id: "invite-team-1",
			group_id: input.groupId,
			token: "team-token",
			policy: input.policy,
			expires_at: input.expiresAt,
			created_at: "2026-03-28T00:00:00Z",
			created_by: null,
			team_name_snapshot: "Coordinator One",
			revoked_at: null,
			invite_kind: "team_member" as const,
			policy_team_id: "policy-team-1",
			assigned_identity_id: assignedIdentityId,
			reviewed_preview_digest: digest,
		}));
		const store = createMockStore({
			createInvite,
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Coordinator One",
				archived_at: null,
				created_at: "2026-03-28T00:00:00Z",
			})),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});
		const headers = {
			"X-Codemem-Coordinator-Admin": "test-secret",
			"Content-Type": "application/json",
		};
		const base = {
			group_id: "g1",
			policy: "auto_admit",
			expires_at: "2026-04-04T00:00:00Z",
			coordinator_url: "https://coord.example.test",
			invite_kind: "team_member",
			policy_team_id: "policy-team-1",
			reviewed_preview_digest: digest,
		};

		const missing = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify(base),
		});
		expect(missing.status).toBe(400);
		expect(await missing.json()).toEqual({ error: "recipient_invite_review_unavailable" });

		const mismatched = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify({ ...base, reviewed_intent: teamReviewedIntent("other-team") }),
		});
		expect(mismatched.status).toBe(409);
		expect(await mismatched.json()).toEqual({ error: "recipient_invite_intent_mismatch" });

		const malformed = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify({ ...base, reviewed_intent: { version: 1, journey: "team" } }),
		});
		expect(malformed.status).toBe(400);
		expect(await malformed.json()).toEqual({ error: "recipient_invite_review_unavailable" });

		const digestMismatch = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify({
				...base,
				reviewed_preview_digest: "f".repeat(64),
				reviewed_intent: reviewedIntent,
			}),
		});
		expect(digestMismatch.status).toBe(409);
		expect(await digestMismatch.json()).toEqual({ error: "recipient_invite_intent_mismatch" });

		const callerAssigned = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify({
				...base,
				assigned_identity_id: "identity-owner",
				reviewed_intent: reviewedIntent,
			}),
		});
		expect(callerAssigned.status).toBe(400);
		expect(await callerAssigned.json()).toEqual({ error: "assigned_identity_id_forbidden" });

		const valid = await app.request("/v1/admin/invites", {
			method: "POST",
			headers,
			body: JSON.stringify({ ...base, reviewed_intent: reviewedIntent }),
		});

		// Assert
		expect(valid.status).toBe(200);
		const response = (await valid.json()) as {
			payload: Record<string, unknown>;
			encoded: string;
			link: string;
		};
		expect(createInvite).toHaveBeenCalledWith(
			expect.objectContaining({ reviewedIntent, reviewedPreviewDigest: digest }),
		);
		expect(createInvite).toHaveBeenCalledTimes(1);
		expect(response.payload).not.toHaveProperty("reviewed_intent");
		expect(response.encoded).not.toContain("reviewed_intent");
		expect(response.link).not.toContain("reviewed_intent");
	});

	describe("signed add-device invitation creation", () => {
		function activeGroup(): CoordinatorGroup {
			return {
				group_id: "g1",
				display_name: "Coordinator One",
				archived_at: null,
				created_at: "2026-03-28T00:00:00Z",
			};
		}

		it("derives invitation authority from the signed enrollment and signs exact body bytes", async () => {
			const reviewedIntent = addDeviceReviewedIntent();
			const digest = await recipientReviewedIntentDigest(reviewedIntent);
			const body = JSON.stringify({
				group_id: "g1",
				expires_at: "2026-04-04T00:00:00Z",
				reviewed_preview_digest: digest,
				reviewed_intent: reviewedIntent,
			});
			const requestVerifier: CoordinatorRequestVerifier = vi.fn(async (input) => {
				expect(new TextDecoder().decode(input.bodyBytes)).toBe(body);
				expect(input.pathWithQuery).toBe("/v1/invites/add-device");
				return true;
			});
			const createInvite = vi.fn(async (input: CoordinatorCreateInviteInput) => ({
				invite_id: "invite-add-device-1",
				group_id: input.groupId,
				token: "add-device-token",
				policy: input.policy,
				expires_at: input.expiresAt,
				created_at: "2026-03-28T00:00:00Z",
				created_by: input.createdBy ?? null,
				team_name_snapshot: "Coordinator One",
				revoked_at: null,
				invite_kind: "add_device" as const,
				inviter_device_id: input.inviterDeviceId ?? null,
				target_identity_id: input.targetIdentityId ?? null,
				reviewed_preview_digest: input.reviewedPreviewDigest ?? null,
			}));
			const store = createMockStore({
				getEnrollment: vi.fn(async () => enrolledDevice()),
				getGroup: vi.fn(async () => activeGroup()),
				createInvite,
			});
			const app = createCoordinatorApp({
				storeFactory: () => store,
				runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
				requestVerifier,
			});

			const response = await app.request("https://coordinator.example.test/v1/invites/add-device", {
				method: "POST",
				headers: { ...authHeaders(), "Content-Type": "application/json" },
				body,
			});

			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				ok: true,
				payload: {
					kind: "add_device",
					coordinator_url: "https://coordinator.example.test",
					group_id: "g1",
					policy: "auto_admit",
					target_identity_id: "identity-owner",
					inviter_device_id: "device-a",
					reviewed_preview_digest: digest,
				},
			});
			expect(createInvite).toHaveBeenCalledWith({
				groupId: "g1",
				policy: "auto_admit",
				expiresAt: "2026-04-04T00:00:00Z",
				createdBy: "identity-owner",
				inviterDeviceId: "device-a",
				inviteKind: "add_device",
				targetIdentityId: "identity-owner",
				reviewedPreviewDigest: digest,
				reviewedIntent,
			});
			expect(requestVerifier).toHaveBeenCalledOnce();
		});

		it("rejects disabled enrollments centrally before signature or nonce handling", async () => {
			const reviewedIntent = addDeviceReviewedIntent();
			const digest = await recipientReviewedIntentDigest(reviewedIntent);
			const requestVerifier = vi.fn(async () => true);
			const store = createMockStore({
				getEnrollment: vi.fn(async () => enrolledDevice("identity-owner", 0)),
				getGroup: vi.fn(async () => activeGroup()),
			});
			const app = createCoordinatorApp({
				storeFactory: () => store,
				runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
				requestVerifier,
			});

			const response = await app.request("/v1/presence", {
				method: "POST",
				headers: { ...authHeaders(), "Content-Type": "application/json" },
				body: JSON.stringify({ group_id: "g1", addresses: [] }),
			});
			const inviteResponse = await app.request("/v1/invites/add-device", {
				method: "POST",
				headers: { ...authHeaders(), "Content-Type": "application/json" },
				body: JSON.stringify({
					group_id: "g1",
					expires_at: "2026-04-04T00:00:00Z",
					reviewed_preview_digest: digest,
					reviewed_intent: reviewedIntent,
				}),
			});

			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ error: "device_disabled" });
			expect(inviteResponse.status).toBe(403);
			expect(await inviteResponse.json()).toEqual({ error: "device_disabled" });
			expect(requestVerifier).not.toHaveBeenCalled();
			expectNoNonceWrite(store);
			expect(store.upsertPresence).not.toHaveBeenCalled();
		});

		it("rejects signed issuance from an enrollment without an Identity binding", async () => {
			const reviewedIntent = addDeviceReviewedIntent();
			const digest = await recipientReviewedIntentDigest(reviewedIntent);
			const store = createMockStore({
				getEnrollment: vi.fn(async () => enrolledDevice(null)),
				getGroup: vi.fn(async () => activeGroup()),
			});
			const app = createCoordinatorApp({
				storeFactory: () => store,
				runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
				requestVerifier: allowRequest,
			});

			const response = await app.request("/v1/invites/add-device", {
				method: "POST",
				headers: { ...authHeaders(), "Content-Type": "application/json" },
				body: JSON.stringify({
					group_id: "g1",
					expires_at: "2026-04-04T00:00:00Z",
					reviewed_preview_digest: digest,
					reviewed_intent: reviewedIntent,
				}),
			});

			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({ error: "identity_binding_required" });
			expect(store.createInvite).not.toHaveBeenCalled();
		});

		it("rejects signed issuance from an unknown device", async () => {
			const reviewedIntent = addDeviceReviewedIntent();
			const digest = await recipientReviewedIntentDigest(reviewedIntent);
			const requestVerifier = vi.fn(async () => true);
			const store = createMockStore({ getEnrollment: vi.fn(async () => null) });
			const app = createCoordinatorApp({
				storeFactory: () => store,
				runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
				requestVerifier,
			});

			const response = await app.request("/v1/invites/add-device", {
				method: "POST",
				headers: { ...authHeaders("unknown-device"), "Content-Type": "application/json" },
				body: JSON.stringify({
					group_id: "g1",
					expires_at: "2026-04-04T00:00:00Z",
					reviewed_preview_digest: digest,
					reviewed_intent: reviewedIntent,
				}),
			});

			expect(response.status).toBe(401);
			expect(await response.json()).toEqual({ error: "unknown_device" });
			expect(requestVerifier).not.toHaveBeenCalled();
			expectNoNonceWrite(store);
			expect(store.createInvite).not.toHaveBeenCalled();
		});

		it("preserves bad-signature and nonce-replay authorization errors", async () => {
			const reviewedIntent = addDeviceReviewedIntent();
			const digest = await recipientReviewedIntentDigest(reviewedIntent);
			const body = JSON.stringify({
				group_id: "g1",
				expires_at: "2026-04-04T00:00:00Z",
				reviewed_preview_digest: digest,
				reviewed_intent: reviewedIntent,
			});
			const baseStore = {
				getEnrollment: vi.fn(async () => enrolledDevice()),
				getGroup: vi.fn(async () => activeGroup()),
			};
			const invalidSignatureStore = createMockStore(baseStore);
			const invalidSignatureApp = createCoordinatorApp({
				storeFactory: () => invalidSignatureStore,
				runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
				requestVerifier: async () => false,
			});
			const replayStore = createNonceReplayMockStore(baseStore);
			const replayApp = createCoordinatorApp({
				storeFactory: () => replayStore,
				runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
				requestVerifier: allowRequest,
			});

			const invalidSignature = await invalidSignatureApp.request("/v1/invites/add-device", {
				method: "POST",
				headers: { ...authHeaders(), "Content-Type": "application/json" },
				body,
			});
			const replay = await replayApp.request("/v1/invites/add-device", {
				method: "POST",
				headers: { ...authHeaders(), "Content-Type": "application/json" },
				body,
			});

			expect(invalidSignature.status).toBe(401);
			expect(await invalidSignature.json()).toEqual({ error: "invalid_signature" });
			expect(replay.status).toBe(401);
			expect(await replay.json()).toEqual({ error: "nonce_replay" });
			expectNoInviteOrNonceWrite(invalidSignatureStore);
			expect(replayStore.createInvite).not.toHaveBeenCalled();
		});

		it("rejects every field outside the fixed add-device request contract", async () => {
			const reviewedIntent = addDeviceReviewedIntent();
			const digest = await recipientReviewedIntentDigest(reviewedIntent);
			const storeFactory = vi.fn(() => createMockStore());
			const app = createCoordinatorApp({
				storeFactory,
				runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
				requestVerifier: allowRequest,
			});
			const forbiddenFields = [
				["invite_kind", "team_member"],
				["target_identity_id", "identity-other"],
				["policy", "approval_required"],
				["created_by", "identity-other"],
				["coordinator_url", "https://attacker.example.test"],
				["assigned_identity_id", "identity-other"],
			] as const;

			for (const [field, value] of forbiddenFields) {
				const response = await app.request("/v1/invites/add-device", {
					method: "POST",
					headers: { ...authHeaders(), "Content-Type": "application/json" },
					body: JSON.stringify({
						group_id: "g1",
						expires_at: "2026-04-04T00:00:00Z",
						reviewed_preview_digest: digest,
						reviewed_intent: reviewedIntent,
						[field]: value,
					}),
				});
				expect(response.status).toBe(400);
				expect(await response.json()).toEqual({
					error: "unexpected_add_device_invite_fields",
				});
			}
			expect(storeFactory).not.toHaveBeenCalled();
		});

		it("rejects cross-Identity, malformed, and digest-mismatched reviewed intents", async () => {
			const crossIdentityIntent = addDeviceReviewedIntent("identity-other");
			const crossIdentityDigest = await recipientReviewedIntentDigest(crossIdentityIntent);
			const validIntent = addDeviceReviewedIntent();
			const store = createMockStore({
				getEnrollment: vi.fn(async () => enrolledDevice()),
				getGroup: vi.fn(async () => activeGroup()),
			});
			const app = createCoordinatorApp({
				storeFactory: () => store,
				runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
				requestVerifier: allowRequest,
			});
			const request = (reviewedIntent: unknown, digest: string, nonce: string) =>
				app.request("/v1/invites/add-device", {
					method: "POST",
					headers: { ...authHeaders("device-a", nonce), "Content-Type": "application/json" },
					body: JSON.stringify({
						group_id: "g1",
						expires_at: "2026-04-04T00:00:00Z",
						reviewed_preview_digest: digest,
						reviewed_intent: reviewedIntent,
					}),
				});

			const crossIdentity = await request(crossIdentityIntent, crossIdentityDigest, "nonce-cross");
			const malformed = await request(
				{ version: 1, journey: "add_device" },
				"f".repeat(64),
				"nonce-malformed",
			);
			const malformedDigest = await request(validIntent, "not-a-digest", "nonce-bad-digest");
			const mismatchedDigest = await request(validIntent, "f".repeat(64), "nonce-wrong-digest");

			expect(crossIdentity.status).toBe(409);
			expect(await crossIdentity.json()).toEqual({ error: "recipient_invite_intent_mismatch" });
			expect(malformed.status).toBe(400);
			expect(await malformed.json()).toEqual({ error: "recipient_invite_review_unavailable" });
			expect(malformedDigest.status).toBe(400);
			expect(await malformedDigest.json()).toEqual({ error: "reviewed_preview_digest_invalid" });
			expect(mismatchedDigest.status).toBe(409);
			expect(await mismatchedDigest.json()).toEqual({ error: "recipient_invite_intent_mismatch" });
			expect(store.createInvite).not.toHaveBeenCalled();
		});
	});

	it("returns safe errors for unavailable or mismatched stored recipient reviews", async () => {
		const invite: CoordinatorInvite = {
			invite_id: "invite-team-1",
			group_id: "g1",
			token: "team-token",
			policy: "auto_admit",
			expires_at: "2099-01-01T00:00:00Z",
			created_at: "2026-03-28T00:00:00Z",
			created_by: null,
			team_name_snapshot: "Coordinator One",
			revoked_at: null,
			invite_kind: "team_member",
			policy_team_id: "policy-team-1",
			reviewed_preview_digest: "e".repeat(64),
		};
		const inspectRecipientInvite = vi
			.fn()
			.mockRejectedValueOnce(new Error("recipient_invite_review_unavailable"))
			.mockRejectedValueOnce(new Error("recipient_invite_intent_mismatch"));
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => invite),
			inspectRecipientInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});
		const inspect = () =>
			app.request("/v1/invites/inspect", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token: invite.token }),
			});

		const unavailable = await inspect();
		expect(unavailable.status).toBe(409);
		expect(await unavailable.json()).toEqual({ error: "recipient_invite_review_unavailable" });
		const mismatched = await inspect();
		expect(mismatched.status).toBe(409);
		expect(await mismatched.json()).toEqual({ error: "recipient_invite_intent_mismatch" });
	});

	it("inspects and consumes explicit Team invitations without enrollment or scope grants", async () => {
		// Arrange
		const publicKey = "recipient-public-key";
		const reviewedIntent = teamReviewedIntent();
		const digest = await recipientReviewedIntentDigest(reviewedIntent);
		const assignedIdentityId = "opaque-assigned-team-identity";
		const invite: CoordinatorInvite = {
			invite_id: "invite-team-1",
			group_id: "g1",
			token: "team-token",
			policy: "auto_admit",
			expires_at: "2099-01-01T00:00:00Z",
			created_at: "2026-03-28T00:00:00Z",
			created_by: null,
			team_name_snapshot: "Coordinator One",
			revoked_at: null,
			invite_kind: "team_member",
			policy_team_id: "policy-team-1",
			assigned_identity_id: assignedIdentityId,
			reviewed_preview_digest: digest,
		};
		const consumeRecipientInvite = vi.fn(async (input: CoordinatorConsumeRecipientInviteInput) => {
			if (input.identityId !== assignedIdentityId) {
				throw new Error("invite_identity_conflict");
			}
			return {
				status: "accepted" as const,
				invite: {
					...invite,
					consumed_at: "2026-03-28T00:00:00Z",
					recipient_actor_id: assignedIdentityId,
				},
				reviewed_intent: reviewedIntent,
			};
		});
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => invite),
			inspectRecipientInvite: vi.fn(async () => ({
				kind: "team_member" as const,
				invite,
				policy_team_id: "policy-team-1",
				assigned_identity_id: assignedIdentityId,
				reviewed_preview_digest: digest,
				reviewed_intent: reviewedIntent,
				bound: false,
			})),
			consumeRecipientInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		// Act
		const inspection = await app.request("/v1/invites/inspect", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: invite.token }),
		});

		// Assert
		expect(await inspection.json()).toEqual({
			kind: "team_member",
			policy_team_id: "policy-team-1",
			assigned_identity_id: assignedIdentityId,
			reviewed_preview_digest: digest,
			reviewed_intent: reviewedIntent,
			bound: false,
		});

		// Act
		const conflicting = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: invite.token,
				invite_kind: "team_member",
				identity_id: "identity-owner",
				device_id: "device-brian",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
			}),
		});

		// Assert
		expect(conflicting.status).toBe(409);
		expect(await conflicting.json()).toEqual({ error: "invite_identity_conflict" });

		// Act
		const accepted = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: invite.token,
				invite_kind: "team_member",
				identity_id: assignedIdentityId,
				recipient_display_name: "  Brian   Example  ",
				device_display_name: "  Brian's   MacBook  ",
				device_id: "device-brian",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
			}),
		});

		// Assert
		expect(await accepted.json()).toMatchObject({
			ok: true,
			status: "accepted",
			kind: "team_member",
			identity_id: assignedIdentityId,
			policy_team_id: "policy-team-1",
			assigned_identity_id: assignedIdentityId,
			reviewed_preview_digest: digest,
			reviewed_intent: reviewedIntent,
		});
		expect(consumeRecipientInvite).toHaveBeenCalledTimes(2);
		expect(consumeRecipientInvite).toHaveBeenLastCalledWith(
			expect.objectContaining({
				recipientDisplayName: "Brian Example",
				deviceDisplayName: "Brian's MacBook",
			}),
		);
		expect(store.enrollDevice).not.toHaveBeenCalled();
		expect(store.grantScopeMembership).not.toHaveBeenCalled();
	});

	it.each([
		["recipient_display_name", "Brian\u0000", "recipient_display_name_invalid"],
		["device_display_name", "x".repeat(121), "device_display_name_too_long"],
		[
			"recipient_display_name",
			"local:a57f7c7c-d531-4148-9917-78acb586caad",
			"recipient_display_name_invalid",
		],
		["device_display_name", "e67fda8c4b44", "device_display_name_invalid"],
	])("rejects malformed Team invite %s values", async (field, value, expectedError) => {
		const publicKey = "recipient-public-key";
		const consumeRecipientInvite = vi.fn();
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => ({
				invite_id: "invite-team-invalid-name",
				group_id: "g1",
				token: "team-token",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
				created_by: null,
				team_name_snapshot: "Coordinator One",
				revoked_at: null,
				invite_kind: "team_member",
				policy_team_id: "policy-team-1",
				assigned_identity_id: "opaque-assigned-team-identity",
			})),
			consumeRecipientInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: "team-token",
				invite_kind: "team_member",
				identity_id: "opaque-assigned-team-identity",
				device_id: "device-brian",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
				[field]: value,
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: expectedError });
		expect(consumeRecipientInvite).not.toHaveBeenCalled();
	});

	it.each([
		[
			"recipient_display_name",
			"identity:S5gx0LqXsmllifW-1XvXiLfZ",
			"recipient_display_name_invalid",
		],
		["device_display_name", "a57f7c7c-d531-4148-9917-78acb586caad", "device_display_name_invalid"],
	])("rejects machine-shaped Project invite %s values", async (field, value, expectedError) => {
		const publicKey = "recipient-public-key";
		const operationId = `share_${"c".repeat(40)}`;
		const consumeProjectInvite = vi.fn();
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => ({
				invite_id: "invite-project-invalid-name",
				group_id: "g1",
				token: "project-token",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
				created_by: null,
				team_name_snapshot: "Coordinator One",
				revoked_at: null,
				operation_id: operationId,
				reviewed_project_set_digest: acceptedProjectDigest(),
				project_intent_json: JSON.stringify([ACCEPTED_PROJECT]),
				inviter_device_id: "device-adam",
			})),
			consumeProjectInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: "project-token",
				operation_id: operationId,
				device_id: "device-brian",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
				recipient_actor_id: "actor-brian",
				recipient_display_name: "Brian Example",
				device_display_name: "Brian's MacBook",
				[field]: value,
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: expectedError });
		expect(consumeProjectInvite).not.toHaveBeenCalled();
	});

	it("fails closed when project-first acceptance omits identity confirmation", async () => {
		const publicKey = "recipient-public-key";
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => ({
				invite_id: "invite-project-1",
				group_id: "g1",
				token: "token-project-1",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
				created_by: null,
				team_name_snapshot: "Team One",
				revoked_at: null,
				operation_id: `share_${"a".repeat(40)}`,
				reviewed_project_set_digest: "b".repeat(64),
			})),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: "token-project-1",
				device_id: "device-recipient",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			error: "project_invite_identity_required",
		});
		expect(store.enrollDevice).not.toHaveBeenCalled();
		expect(store.createJoinRequest).not.toHaveBeenCalled();
	});

	it("preserves add-device idempotent existing status", async () => {
		const publicKey = "add-device-public-key";
		const invite = {
			invite_id: "invite-add-device-1",
			group_id: "g1",
			token: "token-add-device-1",
			policy: "auto_admit",
			expires_at: "2099-01-01T00:00:00Z",
			created_at: "2026-03-28T00:00:00Z",
			created_by: null,
			team_name_snapshot: "Coordinator One",
			revoked_at: null,
			invite_kind: "add_device" as const,
			target_identity_id: "identity-brian",
			reviewed_preview_digest: "d".repeat(64),
		};
		const consumeRecipientInvite = vi.fn(async () => ({
			status: "existing" as const,
			invite: { ...invite, recipient_actor_id: "identity-brian" },
		}));
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => invite),
			consumeRecipientInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: invite.token,
				invite_kind: "add_device",
				identity_id: "identity-brian",
				device_id: "device-brian-2",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
				recipient_display_name: "Brian Example",
				device_display_name: "emm-five.home.example.com",
			}),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			status: "existing",
			kind: "add_device",
			target_identity_id: "identity-brian",
		});
		expect(consumeRecipientInvite).toHaveBeenCalledWith(
			expect.objectContaining({
				recipientDisplayName: "Brian Example",
				deviceDisplayName: "emm-five.home.example.com",
			}),
		);
	});

	it("rejects add-device invites accepted by the inviter device", async () => {
		const publicKey = "inviter-public-key";
		const consumeRecipientInvite = vi.fn(async () => {
			throw new Error("should not consume an add-device invite on the inviter device");
		});
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => ({
				invite_id: "invite-add-device-self",
				group_id: "g1",
				token: "token-add-device-self",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
				created_by: null,
				team_name_snapshot: "Team One",
				revoked_at: null,
				invite_kind: "add_device",
				target_identity_id: "identity-adam",
				inviter_device_id: "device-adam",
			})),
			consumeRecipientInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: "token-add-device-self",
				invite_kind: "add_device",
				identity_id: "identity-adam",
				device_id: "device-adam",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
			}),
		});

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({
			error: "add_device_invite_self_acceptance_forbidden",
		});
		expect(consumeRecipientInvite).not.toHaveBeenCalled();
	});

	it("rejects project invites accepted by the inviter device", async () => {
		const publicKey = "inviter-public-key";
		const operationId = `share_${"a".repeat(40)}`;
		const consumeProjectInvite = vi.fn(async () => {
			throw new Error("should not consume an invite on the inviter device");
		});
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => ({
				invite_id: "invite-project-1",
				group_id: "g1",
				token: "token-project-1",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
				created_by: null,
				team_name_snapshot: "Team One",
				revoked_at: null,
				operation_id: operationId,
				reviewed_project_set_digest: "b".repeat(64),
				inviter_device_id: "device-adam",
			})),
			consumeProjectInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: "token-project-1",
				operation_id: operationId,
				device_id: "device-adam",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
				recipient_actor_id: "actor-adam",
				recipient_display_name: "Adam",
				device_display_name: "Adam's Mac",
			}),
		});

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({
			error: "project_invite_self_acceptance_forbidden",
		});
		expect(consumeProjectInvite).not.toHaveBeenCalled();
	});

	it("rejects project identity fields on a legacy invite before enrollment", async () => {
		const publicKey = "recipient-public-key";
		const enrollDevice = vi.fn(async () => undefined);
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => ({
				invite_id: "invite-legacy-1",
				group_id: "g1",
				token: "token-legacy-1",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
				created_by: null,
				team_name_snapshot: "Team One",
				revoked_at: null,
				operation_id: null,
				reviewed_project_set_digest: null,
			})),
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Team One",
				archived_at: null,
				created_at: "2026-03-28T00:00:00Z",
			})),
			enrollDevice,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: "token-legacy-1",
				operation_id: `share_${"a".repeat(40)}`,
				device_id: "device-recipient",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
				recipient_actor_id: "actor-brian",
				recipient_display_name: "Brian",
				device_display_name: "Brian's Mac",
			}),
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "unexpected_project_invite_fields" });
		expect(enrollDevice).not.toHaveBeenCalled();
	});

	it("allows an identically bound project invite retry after expiry", async () => {
		const publicKey = "recipient-public-key";
		const operationId = `share_${"a".repeat(40)}`;
		const consumeProjectInvite = vi.fn(async () => ({
			status: "existing" as const,
			invite: {
				group_id: "g1",
				operation_id: operationId,
				trust_state: "bootstrap_grant_created",
			},
			bootstrap_grant: null,
		}));
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => ({
				invite_id: "invite-project-1",
				group_id: "g1",
				token: "consumed:invite-project-1",
				policy: "auto_admit",
				expires_at: "2026-03-27T00:00:00Z",
				created_at: "2026-03-20T00:00:00Z",
				created_by: null,
				team_name_snapshot: "Team One",
				revoked_at: null,
				consumed_at: "2026-03-26T00:00:00Z",
				operation_id: operationId,
				reviewed_project_set_digest: acceptedProjectDigest(),
				project_intent_json: JSON.stringify([ACCEPTED_PROJECT]),
				inviter_device_id: "device-adam",
			})),
			consumeProjectInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: "token-project-1",
				operation_id: operationId,
				device_id: "device-recipient",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
				recipient_actor_id: "actor-brian",
				recipient_display_name: "Brian",
				device_display_name: "emm-five.home.example.com",
			}),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ ok: true, status: "pending_setup" });
		expect(consumeProjectInvite).toHaveBeenCalledOnce();
		expect(consumeProjectInvite).toHaveBeenCalledWith(
			expect.objectContaining({ deviceDisplayName: "emm-five.home.example.com" }),
		);
	});

	it("reports a newly consumed project invite as pending setup", async () => {
		const publicKey = "recipient-public-key";
		const operationId = `share_${"b".repeat(40)}`;
		const consumeProjectInvite = vi.fn(async () => ({
			status: "accepted" as const,
			invite: {
				group_id: "g1",
				operation_id: operationId,
				trust_state: "pending_inviter_device",
			},
			bootstrap_grant: null,
			seed_enrollment: null,
		}));
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => ({
				invite_id: "invite-project-new",
				group_id: "g1",
				token: "token-project-new",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
				created_by: null,
				team_name_snapshot: "Team One",
				revoked_at: null,
				operation_id: operationId,
				reviewed_project_set_digest: acceptedProjectDigest(),
				project_intent_json: JSON.stringify([ACCEPTED_PROJECT]),
				inviter_device_id: "device-adam",
			})),
			consumeProjectInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: "token-project-new",
				operation_id: operationId,
				device_id: "device-recipient",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
				recipient_actor_id: "actor-brian",
				recipient_display_name: "Brian",
				device_display_name: "Brian's Mac",
			}),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			ok: true,
			status: "pending_setup",
			operation_id: operationId,
			trust_state: "pending_inviter_device",
			accepted_project_intent: {
				operation_id: operationId,
				reviewed_project_set_digest: acceptedProjectDigest(),
				projects: [ACCEPTED_PROJECT],
			},
		});
		expect(consumeProjectInvite).toHaveBeenCalledOnce();
	});

	it("fails closed before consuming a project invite with malformed stored intent", async () => {
		const publicKey = "recipient-public-key";
		const operationId = `share_${"e".repeat(40)}`;
		const consumeProjectInvite = vi.fn(async () => {
			throw new Error("malformed intent must not be consumed");
		});
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => ({
				invite_id: "invite-project-malformed",
				group_id: "g1",
				token: "token-project-malformed",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
				created_by: null,
				team_name_snapshot: "Team One",
				revoked_at: null,
				operation_id: operationId,
				reviewed_project_set_digest: acceptedProjectDigest(),
				project_intent_json: JSON.stringify([{ ...ACCEPTED_PROJECT, existing_memory_count: -1 }]),
				inviter_device_id: "device-adam",
			})),
			consumeProjectInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const response = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				token: "token-project-malformed",
				operation_id: operationId,
				device_id: "device-recipient",
				public_key: publicKey,
				fingerprint: fingerprintPublicKey(publicKey),
				recipient_actor_id: "actor-brian",
				recipient_display_name: "Brian",
				device_display_name: "Brian's Mac",
			}),
		});

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: "operation_intent_invalid" });
		expect(consumeProjectInvite).not.toHaveBeenCalled();
	});

	it(
		"reconstructs a safe project invite link only while the coordinator token is unconsumed",
		assertProjectInviteLinkVisibility,
	);

	it("rejects invalid project-invite identity fields before consuming the invite", async () => {
		const publicKey = "recipient-public-key";
		const consumeProjectInvite = vi.fn(async () => {
			throw new Error("should not consume invalid identity");
		});
		const store = createMockStore({
			getInviteByTokenForInspection: vi.fn(async () => ({
				invite_id: "invite-project-1",
				group_id: "g1",
				token: "token-project-1",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
				created_by: null,
				team_name_snapshot: "Team One",
				revoked_at: null,
				operation_id: `share_${"a".repeat(40)}`,
				reviewed_project_set_digest: "b".repeat(64),
			})),
			consumeProjectInvite,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});
		const base = {
			token: "token-project-1",
			operation_id: `share_${"a".repeat(40)}`,
			device_id: "device-recipient",
			public_key: publicKey,
			fingerprint: fingerprintPublicKey(publicKey),
			recipient_actor_id: "actor-brian",
			recipient_display_name: "Brian",
			device_display_name: "Brian's Mac",
		};

		const invalidActor = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...base, recipient_actor_id: "actor\u0000brian" }),
		});
		expect(invalidActor.status).toBe(400);
		expect(await invalidActor.json()).toEqual({ error: "recipient_actor_id_invalid" });

		const invalidName = await app.request("/v1/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...base, recipient_display_name: "x".repeat(121) }),
		});
		expect(invalidName.status).toBe(400);
		expect(await invalidName.json()).toEqual({ error: "recipient_display_name_too_long" });
		expect(consumeProjectInvite).not.toHaveBeenCalled();
	});

	it("rate limits repeated coordinator reads before route handling continues", async () => {
		const store = createMockStore({
			listEnrolledDevices: vi.fn(async () => []),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
			requestRateLimit: {
				limiter: createInMemoryRequestRateLimiter(),
				readLimit: 1,
			},
		});

		expect(
			await app.request("/v1/admin/devices?group_id=g1", {
				headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
			}),
		).toHaveProperty("status", 200);

		const limited = await app.request("/v1/admin/devices?group_id=g1", {
			headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
		});
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBeTruthy();
		expect(await limited.json()).toEqual({
			error: "rate_limited",
			retry_after_s: expect.any(Number),
		});
	});

	it("does not let invalid admin requests consume the authenticated admin bucket", async () => {
		const store = createMockStore({
			listEnrolledDevices: vi.fn(async () => []),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
			requestRateLimit: {
				limiter: createInMemoryRequestRateLimiter(),
				readLimit: 1,
				unauthenticatedReadLimit: 1,
			},
		});

		expect(
			await app.request("/v1/admin/devices?group_id=g1", {
				headers: { "X-Codemem-Coordinator-Admin": "wrong-secret" },
			}),
		).toHaveProperty("status", 401);

		expect(
			await app.request("/v1/admin/devices?group_id=g1", {
				headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
			}),
		).toHaveProperty("status", 200);
	});

	it("rejects signed presence and peer reads for archived groups", async () => {
		const enrollment: CoordinatorEnrollment = {
			group_id: "g1",
			device_id: "d1",
			public_key: "pk1",
			fingerprint: "fp1",
			identity_id: null,
			display_name: "Laptop",
			enabled: 1,
			created_at: "2026-03-28T00:00:00Z",
		};
		const store = createMockStore({
			getEnrollment: vi.fn(async () => enrollment),
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Group 1",
				archived_at: "2026-05-22T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
			})),
			upsertPresence: vi.fn(async (): Promise<CoordinatorPresenceRecord> => {
				throw new Error("presence should not update archived groups");
			}),
			listGroupPeers: vi.fn(async (): Promise<CoordinatorPeerRecord[]> => {
				throw new Error("peers should not list archived groups");
			}),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
		});

		const headers = {
			"Content-Type": "application/json",
			"X-Opencode-Device": "d1",
			"X-Opencode-Signature": "sig",
			"X-Opencode-Timestamp": "2026-03-28T00:00:00Z",
			"X-Opencode-Nonce": "nonce-1",
		};
		const presence = await app.request("/v1/presence", {
			method: "POST",
			headers,
			body: JSON.stringify({ group_id: "g1", fingerprint: "fp1", addresses: [] }),
		});
		const peers = await app.request("/v1/peers?group_id=g1", {
			headers: { ...headers, "X-Opencode-Nonce": "nonce-2" },
		});

		expect(presence.status).toBe(409);
		expect(await presence.json()).toEqual({ error: "group_archived" });
		expect(peers.status).toBe(409);
		expect(await peers.json()).toEqual({ error: "group_archived" });
		expect(store.upsertPresence).not.toHaveBeenCalled();
		expect(store.listGroupPeers).not.toHaveBeenCalled();
	});

	it("rate limits archived-group authentication failures", async () => {
		const enrollment: CoordinatorEnrollment = {
			group_id: "g1",
			device_id: "d1",
			public_key: "pk1",
			fingerprint: "fp1",
			identity_id: null,
			display_name: "Laptop",
			enabled: 1,
			created_at: "2026-03-28T00:00:00Z",
		};
		const store = createMockStore({
			getEnrollment: vi.fn(async () => enrollment),
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Group 1",
				archived_at: "2026-05-22T00:00:00Z",
				created_at: "2026-03-28T00:00:00Z",
			})),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
			requestRateLimit: {
				limiter: createInMemoryRequestRateLimiter(),
				readLimit: 10,
				unauthenticatedReadLimit: 1,
				unauthenticatedMutationLimit: 1,
			},
		});

		const headers = {
			"Content-Type": "application/json",
			"X-Opencode-Device": "d1",
			"X-Opencode-Signature": "sig",
			"X-Opencode-Timestamp": "2026-03-28T00:00:00Z",
			"X-Opencode-Nonce": "nonce-1",
		};
		expect(
			await app.request("/v1/presence", {
				method: "POST",
				headers,
				body: JSON.stringify({ group_id: "g1", fingerprint: "fp1", addresses: [] }),
			}),
		).toHaveProperty("status", 409);

		const limited = await app.request("/v1/presence", {
			method: "POST",
			headers: { ...headers, "X-Opencode-Nonce": "nonce-2" },
			body: JSON.stringify({ group_id: "g1", fingerprint: "fp1", addresses: [] }),
		});

		expect(limited.status).toBe(429);
		expect(await limited.json()).toEqual({
			error: "rate_limited",
			retry_after_s: expect.any(Number),
		});
	});

	it("does not rely on process env when runtime admin secret is unset", async () => {
		const app = createCoordinatorApp({
			storeFactory: () => createMockStore(),
			runtime: {
				adminSecret: () => null,
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
		});

		const res = await app.request("/v1/admin/devices?group_id=g1", {
			headers: { "X-Codemem-Coordinator-Admin": "ignored" },
		});

		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "admin_not_configured" });
	});

	it("lists bootstrap grants for admins", async () => {
		const store = createMockStore({
			listBootstrapGrants: vi.fn(async () => [
				{
					grant_id: "grant-1",
					group_id: "g1",
					seed_device_id: "seed-1",
					worker_device_id: "worker-1",
					expires_at: "2099-01-01T00:00:00Z",
					created_at: "2026-01-01T00:00:00Z",
					created_by: "admin",
					revoked_at: null,
				},
			]),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
		});
		const res = await app.request("/v1/admin/bootstrap-grants?group_id=g1", {
			headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			items: [
				expect.objectContaining({
					grant_id: "grant-1",
					group_id: "g1",
					seed_device_id: "seed-1",
				}),
			],
		});
	});

	it("lets an authenticated seed device inspect its bootstrap grant", async () => {
		const seedEnrollment: CoordinatorEnrollment = {
			group_id: "g1",
			device_id: "seed-1",
			public_key: "seed-public-key",
			fingerprint: "seed-fingerprint",
			identity_id: null,
			display_name: "Seed",
			enabled: 1,
			created_at: "2026-01-01T00:00:00Z",
		};
		const workerEnrollment: CoordinatorEnrollment = {
			...seedEnrollment,
			device_id: "worker-1",
			public_key: "worker-public-key",
			fingerprint: "worker-fingerprint",
			display_name: "Worker",
		};
		const store = createMockStore({
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Group 1",
				archived_at: null,
				created_at: "2026-01-01T00:00:00Z",
			})),
			getEnrollment: vi.fn(async (_groupId, deviceId) =>
				deviceId === "seed-1" ? seedEnrollment : workerEnrollment,
			),
			getBootstrapGrantAuthorization: vi.fn(async () =>
				authorizedBootstrapFixture(seedEnrollment, workerEnrollment),
			),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const res = await app.request("/v1/bootstrap-grants/grant-1?group_id=g1", {
			headers: authHeaders("seed-1"),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			authorization_version: 1,
			grant: expect.objectContaining({ grant_id: "grant-1", seed_device_id: "seed-1" }),
			seed_enrollment: expect.objectContaining({ device_id: "seed-1" }),
			worker_enrollment: expect.objectContaining({ device_id: "worker-1" }),
		});
	});

	it("revokes bootstrap grants for admins", async () => {
		const store = createMockStore({
			revokeBootstrapGrant: vi.fn(async () => true),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
		});
		const res = await app.request("/v1/admin/bootstrap-grants/revoke", {
			method: "POST",
			headers: {
				"X-Codemem-Coordinator-Admin": "test-secret",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ grant_id: "grant-1" }),
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, grant_id: "grant-1" });
	});

	it("lists reciprocal approvals for the authenticated device", async () => {
		const store = createMockStore({
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Group 1",
				archived_at: null,
				created_at: "2026-03-28T00:00:00Z",
			})),
			getEnrollment: vi.fn(async () => ({
				group_id: "g1",
				device_id: "local-device",
				public_key: "pk1",
				fingerprint: "fp1",
				identity_id: null,
				display_name: "Laptop",
				enabled: 1,
				created_at: "2026-03-28T00:00:00Z",
			})),
			listReciprocalApprovals: vi.fn(async () => [
				{
					request_id: "req-1",
					group_id: "g1",
					requesting_device_id: "peer-a",
					requested_device_id: "local-device",
					status: "pending",
					created_at: "2026-03-28T00:00:00Z",
					resolved_at: null,
				},
			]),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
		});

		const res = await app.request(
			"/v1/reciprocal-approvals?group_id=g1&direction=incoming&status=pending",
			{
				headers: {
					"X-Opencode-Device": "local-device",
					"X-Opencode-Signature": "v1:test",
					"X-Opencode-Timestamp": "123",
					"X-Opencode-Nonce": "nonce-1",
				},
			},
		);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			items: [
				{
					request_id: "req-1",
					group_id: "g1",
					requesting_device_id: "peer-a",
					requested_device_id: "local-device",
					status: "pending",
					created_at: "2026-03-28T00:00:00Z",
					resolved_at: null,
				},
			],
		});
		expect(store.listReciprocalApprovals).toHaveBeenCalledWith({
			groupId: "g1",
			deviceId: "local-device",
			direction: "incoming",
			status: "pending",
		});
	});

	it("creates a reciprocal approval for the authenticated device", async () => {
		const store = createMockStore({
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Group 1",
				archived_at: null,
				created_at: "2026-03-28T00:00:00Z",
			})),
			getEnrollment: vi.fn(async (groupId: string, deviceId: string) => {
				if (groupId !== "g1") return null;
				if (deviceId === "local-device" || deviceId === "peer-a") {
					return {
						group_id: "g1",
						device_id: deviceId,
						public_key: deviceId === "local-device" ? "pk1" : "pk2",
						fingerprint: deviceId === "local-device" ? "fp1" : "fp2",
						identity_id: null,
						display_name: deviceId,
						enabled: 1,
						created_at: "2026-03-28T00:00:00Z",
					};
				}
				return null;
			}),
			createReciprocalApproval: vi.fn(async () => ({
				request_id: "req-2",
				group_id: "g1",
				requesting_device_id: "local-device",
				requested_device_id: "peer-a",
				status: "pending",
				created_at: "2026-03-28T00:00:00Z",
				resolved_at: null,
			})),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: {
				adminSecret: () => "test-secret",
				now: () => "2026-03-28T00:00:00Z",
			},
			requestVerifier: allowRequest,
		});

		const res = await app.request("/v1/reciprocal-approvals", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Opencode-Device": "local-device",
				"X-Opencode-Signature": "v1:test",
				"X-Opencode-Timestamp": "123",
				"X-Opencode-Nonce": "nonce-2",
			},
			body: JSON.stringify({ group_id: "g1", requested_device_id: "peer-a" }),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			ok: true,
			request: {
				request_id: "req-2",
				group_id: "g1",
				requesting_device_id: "local-device",
				requested_device_id: "peer-a",
				status: "pending",
				created_at: "2026-03-28T00:00:00Z",
				resolved_at: null,
			},
		});
		expect(store.createReciprocalApproval).toHaveBeenCalledWith({
			groupId: "g1",
			requestingDeviceId: "local-device",
			requestedDeviceId: "peer-a",
		});
	});

	it("passes the expected incoming request id when completing a reciprocal approval", async () => {
		const createReciprocalApproval = vi.fn(async () => ({
			request_id: "req-1",
			group_id: "g1",
			requesting_device_id: "peer-a",
			requested_device_id: "local-device",
			status: "completed",
			created_at: "2026-03-28T00:00:00Z",
			resolved_at: "2026-03-28T00:01:00Z",
		}));
		const store = createMockStore({
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Group 1",
				archived_at: null,
				created_at: "2026-03-28T00:00:00Z",
			})),
			getEnrollment: vi.fn(async (groupId: string, deviceId: string) =>
				groupId === "g1" && (deviceId === "local-device" || deviceId === "peer-a")
					? {
							group_id: "g1",
							device_id: deviceId,
							public_key: `pk-${deviceId}`,
							fingerprint: `fp-${deviceId}`,
							identity_id: null,
							display_name: deviceId,
							enabled: 1,
							created_at: "2026-03-28T00:00:00Z",
						}
					: null,
			),
			createReciprocalApproval,
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const res = await app.request("/v1/reciprocal-approvals", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Opencode-Device": "local-device",
				"X-Opencode-Signature": "v1:test",
				"X-Opencode-Timestamp": "123",
				"X-Opencode-Nonce": "nonce-expected",
			},
			body: JSON.stringify({
				group_id: "g1",
				requested_device_id: "peer-a",
				expected_incoming_request_id: "req-1",
			}),
		});

		expect(res.status).toBe(200);
		expect(createReciprocalApproval).toHaveBeenCalledWith({
			groupId: "g1",
			requestingDeviceId: "local-device",
			requestedDeviceId: "peer-a",
			expectedIncomingRequestId: "req-1",
		});
	});

	it("returns a stable conflict when the expected incoming request changed", async () => {
		const store = createMockStore({
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Group 1",
				archived_at: null,
				created_at: "2026-03-28T00:00:00Z",
			})),
			getEnrollment: vi.fn(async (groupId: string, deviceId: string) =>
				groupId === "g1" && (deviceId === "local-device" || deviceId === "peer-a")
					? {
							group_id: "g1",
							device_id: deviceId,
							public_key: `pk-${deviceId}`,
							fingerprint: `fp-${deviceId}`,
							identity_id: null,
							display_name: deviceId,
							enabled: 1,
							created_at: "2026-03-28T00:00:00Z",
						}
					: null,
			),
			createReciprocalApproval: vi.fn(async () => {
				throw new CoordinatorReciprocalApprovalRequestChangedError();
			}),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
		});

		const res = await app.request("/v1/reciprocal-approvals", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Opencode-Device": "local-device",
				"X-Opencode-Signature": "v1:test",
				"X-Opencode-Timestamp": "123",
				"X-Opencode-Nonce": "nonce-conflict",
			},
			body: JSON.stringify({
				group_id: "g1",
				requested_device_id: "peer-a",
				expected_incoming_request_id: "stale-req",
			}),
		});

		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "reciprocal_approval_request_changed" });
	});

	it("lists Sharing domains for an admin-authenticated group", async () => {
		const scope = sharingDomainFixture({
			scope_id: "scope-acme",
			group_id: "g1",
			membership_epoch: 3,
			status: "active",
		});
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			listScopes: vi.fn(async () => [scope]),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes", {
			headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
		});

		expect(res.status).toBe(200);
		await expectOpenSpaceList(res, [scope]);
		expect(store.listScopes).toHaveBeenCalledWith({ groupId: "g1", includeInactive: false });
	});

	it("rejects missing or invalid admin auth on Sharing domain routes", async () => {
		const store = createMockStore();
		const app = createSharingAdminApp(() => store);

		const missing = await app.request("/v1/admin/groups/g1/scopes");
		const invalid = await app.request("/v1/admin/groups/g1/scopes", {
			headers: { "X-Codemem-Coordinator-Admin": "wrong" },
		});

		expect(missing.status).toBe(401);
		expect(await missing.json()).toEqual({ error: "missing_admin_header" });
		expect(invalid.status).toBe(401);
		expect(await invalid.json()).toEqual({ error: "invalid_admin_secret" });
		expect(store.listScopes).not.toHaveBeenCalled();
	});

	it("creates Sharing domain metadata without accepting memory payloads", async () => {
		const created = sharingDomainFixture({
			scope_id: "scope-acme",
			group_id: "g1",
			membership_epoch: 5,
			manifest_hash: "hash-1",
			status: "active",
		});
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			createScope: vi.fn(async () => created),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({
				scope_id: "scope-acme",
				label: "Acme Work",
				kind: "team",
				coordinator_id: "coord-a",
				membership_epoch: 5,
				manifest_hash: "hash-1",
				memory_payload: { body: "must not be routed" },
			}),
		});

		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({ ok: true, scope: created });
		expect(store.createScope).toHaveBeenCalledWith({
			scopeId: "scope-acme",
			label: "Acme Work",
			kind: "team",
			authorityType: null,
			coordinatorId: "coord-a",
			groupId: "g1",
			manifestIssuerDeviceId: null,
			membershipEpoch: 5,
			manifestHash: "hash-1",
			status: null,
		});
	});

	it("rejects Sharing domain creation without a label before opening the store", async () => {
		// Arrange: required fields take precedence over epoch validation.
		const storeFactory = vi.fn(() => createMockStore());
		const app = createSharingAdminApp(storeFactory);

		// Act
		const res = await app.request("/v1/admin/groups/g1/scopes", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ scope_id: "scope-acme", membership_epoch: "nope" }),
		});

		// Assert
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "scope_id_and_label_required" });
		expect(storeFactory).not.toHaveBeenCalled();
	});

	it("rejects non-numeric Sharing domain epochs before coercion", async () => {
		const storeFactory = vi.fn(() => createMockStore());
		const app = createSharingAdminApp(storeFactory);
		const requests = [
			{
				path: "/v1/admin/groups/g1/scopes",
				method: "POST",
				body: { scope_id: "scope-acme", label: "Acme Work", membership_epoch: true },
			},
			{
				path: "/v1/admin/groups/g1/scopes/scope-acme",
				method: "PATCH",
				body: { membership_epoch: [] },
			},
			{
				path: "/v1/admin/groups/g1/scopes/scope-acme/members",
				method: "POST",
				body: {
					effect_id: "test:invalid-epoch:grant",
					device_id: "device-a",
					membership_epoch: "   ",
				},
			},
			{
				path: "/v1/admin/groups/g1/scopes/scope-acme/members/device-a/revoke",
				method: "POST",
				body: { effect_id: "test:invalid-epoch:revoke", membership_epoch: true },
			},
		];

		for (const request of requests) {
			const res = await app.request(request.path, {
				method: request.method,
				headers: {
					"Content-Type": "application/json",
					"X-Codemem-Coordinator-Admin": "test-secret",
				},
				body: JSON.stringify(request.body),
			});

			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: "membership_epoch_must_be_number" });
		}
		expect(storeFactory).not.toHaveBeenCalled();
	});

	it("updates Sharing domain metadata only within the requested group", async () => {
		const existing = sharingDomainFixture({
			scope_id: "scope-acme",
			group_id: "g1",
			membership_epoch: 5,
			status: "active",
		});
		const updated = { ...existing, label: "Acme Engineering", membership_epoch: 6 };
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			listScopes: vi.fn(async () => [existing]),
			updateScope: vi.fn(async () => updated),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ label: "Acme Engineering", membership_epoch: 6 }),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, scope: updated });
		expect(store.updateScope).toHaveBeenCalledWith({
			scopeId: "scope-acme",
			label: "Acme Engineering",
			kind: undefined,
			authorityType: undefined,
			coordinatorId: undefined,
			groupId: "g1",
			manifestIssuerDeviceId: undefined,
			membershipEpoch: 6,
			manifestHash: undefined,
			status: undefined,
		});
	});

	it("returns not found when updating a scope outside the requested group", async () => {
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			listScopes: vi.fn(async () => []),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme", {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ label: "Acme Engineering" }),
		});

		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "scope_not_found" });
		expect(store.updateScope).not.toHaveBeenCalled();
	});

	it("lists explicit Sharing domain memberships separately from group enrollment", async () => {
		const scope = sharingDomainFixture({
			scope_id: "scope-acme",
			group_id: "g1",
			membership_epoch: 1,
			status: "active",
		});
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			listEnrolledDevices: vi.fn(async () => [
				{
					group_id: "g1",
					device_id: "device-a",
					public_key: "pk1",
					fingerprint: "fp1",
					identity_id: null,
					display_name: "Laptop",
					enabled: 1,
					created_at: "2026-03-28T00:00:00Z",
				},
			]),
			listScopes: vi.fn(async () => [scope]),
			listScopeMemberships: vi.fn(async () => []),
		});
		const app = createSharingAdminApp(() => store);

		const devices = await app.request("/v1/admin/devices?group_id=g1", {
			headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
		});
		const members = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members", {
			headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
		});

		expect(devices.status).toBe(200);
		expect(await devices.json()).toMatchObject({ items: [{ device_id: "device-a" }] });
		expect(members.status).toBe(200);
		expect(await members.json()).toEqual({ items: [] });
		expect(store.listScopeMemberships).toHaveBeenCalledWith("scope-acme", false);
	});

	it("rejects missing or invalid admin auth on Sharing domain membership routes", async () => {
		const store = createMockStore();
		const app = createSharingAdminApp(() => store);

		const missing = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members");
		const invalid = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members", {
			headers: { "X-Codemem-Coordinator-Admin": "wrong" },
		});

		expect(missing.status).toBe(401);
		expect(await missing.json()).toEqual({ error: "missing_admin_header" });
		expect(invalid.status).toBe(401);
		expect(await invalid.json()).toEqual({ error: "invalid_admin_secret" });
		expect(store.listScopeMemberships).not.toHaveBeenCalled();
	});

	it("grants devices explicitly to a Sharing domain", async () => {
		const scope = sharingDomainFixture({
			scope_id: "scope-acme",
			group_id: "g1",
			membership_epoch: 3,
			status: "active",
		});
		const membership: CoordinatorScopeMembership = {
			scope_id: "scope-acme",
			device_id: "device-a",
			role: "admin",
			status: "active",
			membership_epoch: 4,
			coordinator_id: "coord-a",
			group_id: "g1",
			manifest_issuer_device_id: null,
			manifest_hash: "hash-2",
			signed_manifest_json: null,
			updated_at: "2026-03-28T00:00:00Z",
		};
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			getEnrollment: vi.fn(async () => ({
				group_id: "g1",
				device_id: "device-a",
				public_key: "pk-a",
				fingerprint: "fp-a",
				identity_id: null,
				display_name: "Device A",
				enabled: 1,
				created_at: "2026-03-28T00:00:00Z",
			})),
			listScopes: vi.fn(async () => [scope]),
			grantScopeMembership: vi.fn(async () => membership),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({
				effect_id: "api:grant:scope-acme:device-a:4",
				device_id: "device-a",
				role: "admin",
				membership_epoch: 4,
				coordinator_id: "coord-a",
				manifest_hash: "hash-2",
				memory_payload: { body: "must not be routed" },
			}),
		});

		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({ ok: true, membership });
		expect(store.grantScopeMembership).toHaveBeenCalledWith({
			effectId: "api:grant:scope-acme:device-a:4",
			scopeId: "scope-acme",
			deviceId: "device-a",
			role: "admin",
			membershipEpoch: 4,
			coordinatorId: "coord-a",
			groupId: "g1",
			manifestIssuerDeviceId: null,
			manifestHash: "hash-2",
			signedManifestJson: null,
			actorType: "admin",
			actorId: null,
		});
	});

	it("rejects grants for archived groups before mutating membership", async () => {
		const store = createMockStore({
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Archived",
				archived_at: "2026-03-28T00:00:00Z",
				created_at: "2026-03-27T00:00:00Z",
			})),
			grantScopeMembership: vi.fn(async () => {
				throw new Error("grant must not run");
			}),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ effect_id: "api:archived:grant", device_id: "device-a" }),
		});

		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "group_archived" });
		expect(store.grantScopeMembership).not.toHaveBeenCalled();
	});

	it("writes audit rows through admin Sharing domain grant and revoke APIs", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "coord-api-audit-test-"));
		const dbPath = join(tmpDir, "coordinator.sqlite");
		const setupStore = new BetterSqliteCoordinatorStore(dbPath);
		try {
			await setupStore.createGroup("g1", "Acme");
			await setupStore.enrollDevice("g1", {
				deviceId: "device-a",
				fingerprint: "fp-a",
				publicKey: "pk-a",
			});
			await setupStore.createScope({
				scopeId: "scope-acme",
				label: "Acme Work",
				coordinatorId: "coord-a",
				groupId: "g1",
				membershipEpoch: 1,
			});

			const app = createSharingAdminApp(() => new BetterSqliteCoordinatorStore(dbPath));

			const grantRes = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Codemem-Coordinator-Admin": "test-secret",
					"X-Codemem-Coordinator-Admin-Actor": "admin-alice",
				},
				body: JSON.stringify({
					effect_id: "api:audit:grant",
					device_id: "device-a",
					membership_epoch: 2,
					manifest_hash: "hash-grant",
					actor_id: "spoofed-body-actor",
				}),
			});
			expect(grantRes.status).toBe(201);
			const grantReplay = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Codemem-Coordinator-Admin": "test-secret",
					"X-Codemem-Coordinator-Admin-Actor": "admin-alice",
				},
				body: JSON.stringify({
					effect_id: "api:audit:grant",
					device_id: "device-a",
					membership_epoch: 2,
					manifest_hash: "hash-grant",
					actor_id: "another-spoofed-body-actor",
				}),
			});
			expect(grantReplay.status).toBe(201);
			const grantConflict = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Codemem-Coordinator-Admin": "test-secret",
					"X-Codemem-Coordinator-Admin-Actor": "admin-alice",
				},
				body: JSON.stringify({
					effect_id: "api:audit:grant",
					device_id: "device-a",
					role: "admin",
					membership_epoch: 2,
					manifest_hash: "hash-grant",
				}),
			});
			expect(grantConflict.status).toBe(409);
			expect(await grantConflict.json()).toEqual({ error: "scope_membership_effect_conflict" });

			const revokeRes = await app.request(
				"/v1/admin/groups/g1/scopes/scope-acme/members/device-a/revoke",
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Codemem-Coordinator-Admin": "test-secret",
						"X-Codemem-Coordinator-Admin-Actor": "admin-bob",
					},
					body: JSON.stringify({
						effect_id: "api:audit:revoke",
						membership_epoch: 3,
						manifest_hash: "hash-revoke",
					}),
				},
			);
			expect(revokeRes.status).toBe(200);
			const revokeReplay = await app.request(
				"/v1/admin/groups/g1/scopes/scope-acme/members/device-a/revoke",
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Codemem-Coordinator-Admin": "test-secret",
						"X-Codemem-Coordinator-Admin-Actor": "admin-bob",
					},
					body: JSON.stringify({
						effect_id: "api:audit:revoke",
						membership_epoch: 3,
						manifest_hash: "hash-revoke",
					}),
				},
			);
			expect(revokeReplay.status).toBe(200);

			const verifyStore = new BetterSqliteCoordinatorStore(dbPath);
			try {
				expect(await verifyStore.listScopeMembershipAuditEvents({ scopeId: "scope-acme" })).toEqual(
					[
						expect.objectContaining({
							action: "grant",
							device_id: "device-a",
							membership_epoch: 2,
							previous_status: null,
							previous_membership_epoch: null,
							actor_type: "admin",
							actor_id: "admin-alice",
							manifest_hash: "hash-grant",
						}),
						expect.objectContaining({
							action: "revoke",
							device_id: "device-a",
							status: "revoked",
							membership_epoch: 3,
							previous_status: "active",
							previous_membership_epoch: 2,
							actor_type: "admin",
							actor_id: "admin-bob",
							manifest_hash: "hash-revoke",
						}),
					],
				);
			} finally {
				await verifyStore.close();
			}
		} finally {
			await setupStore.close();
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("rejects Sharing domain grants without an effect ID before opening the store", async () => {
		// Arrange: required fields take precedence over epoch validation.
		const storeFactory = vi.fn(() => createMockStore());
		const app = createSharingAdminApp(storeFactory);

		// Act
		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ membership_epoch: "not-a-number" }),
		});

		// Assert
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "effect_id_required" });
		expect(storeFactory).not.toHaveBeenCalled();
	});

	it("rejects Sharing domain grants without a device ID before opening the store", async () => {
		// Arrange: a valid effect ID reaches the distinct device validation branch.
		const storeFactory = vi.fn(() => createMockStore());
		const app = createSharingAdminApp(storeFactory);

		// Act
		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ effect_id: "api:missing-device:grant" }),
		});

		// Assert
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "device_id_required" });
		expect(storeFactory).not.toHaveBeenCalled();
	});

	it("rejects Sharing domain grants for devices outside the scope group", async () => {
		const scope = sharingDomainFixture({
			scope_id: "scope-acme",
			group_id: "g1",
			membership_epoch: 3,
			status: "active",
		});
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			listScopes: vi.fn(async () => [scope]),
			grantScopeMembership: vi.fn(async () => {
				throw new CoordinatorMembershipError("device_not_enrolled");
			}),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ effect_id: "api:outside-group:grant", device_id: "device-a" }),
		});

		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "device_not_enrolled_for_scope_group" });
		expect(store.grantScopeMembership).toHaveBeenCalledOnce();
	});

	it("revokes explicit Sharing domain memberships", async () => {
		const scope = sharingDomainFixture({
			scope_id: "scope-acme",
			group_id: "g1",
			membership_epoch: 3,
			status: "active",
		});
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			listScopes: vi.fn(async () => [scope]),
			revokeScopeMembership: vi.fn(async () => true),
			listScopeMemberships: vi.fn(async () => [
				{
					scope_id: "scope-acme",
					device_id: "device-a",
					role: "member",
					status: "revoked",
					membership_epoch: 5,
					coordinator_id: "coord-a",
					group_id: "g1",
					manifest_issuer_device_id: null,
					manifest_hash: "hash-revoke",
					signed_manifest_json: null,
					updated_at: "2026-03-28T00:00:00Z",
				},
			]),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members/device-a/revoke", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({
				effect_id: "api:revoke:scope-acme:device-a:5",
				membership_epoch: 5,
				manifest_hash: "hash-revoke",
			}),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			ok: true,
			scope_id: "scope-acme",
			device_id: "device-a",
			revocation: {
				scope_id: "scope-acme",
				device_id: "device-a",
				membership_epoch: 5,
				prevents_future_sync: true,
				deletes_already_copied_data: false,
				message:
					"Revocation blocks future sync for this Space. It does not remove data already copied to the revoked device; offline devices, backups, copied databases, malicious peers, or old versions may retain data.",
			},
		});
		expect(store.revokeScopeMembership).toHaveBeenCalledWith({
			effectId: "api:revoke:scope-acme:device-a:5",
			scopeId: "scope-acme",
			deviceId: "device-a",
			groupId: "g1",
			membershipEpoch: 5,
			manifestHash: "hash-revoke",
			signedManifestJson: null,
			actorType: "admin",
			actorId: null,
		});
		expect(store.listScopeMemberships).toHaveBeenCalledWith("scope-acme", true);
	});

	it("rejects revokes for archived groups before mutating membership", async () => {
		const store = createMockStore({
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Archived",
				archived_at: "2026-03-28T00:00:00Z",
				created_at: "2026-03-27T00:00:00Z",
			})),
			revokeScopeMembership: vi.fn(async () => {
				throw new Error("revoke must not run");
			}),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members/device-a/revoke", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ effect_id: "api:archived:revoke" }),
		});

		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "group_archived" });
		expect(store.revokeScopeMembership).not.toHaveBeenCalled();
	});

	it("does not fail a persisted revoke when response enrichment cannot reload it", async () => {
		const scope = sharingDomainFixture({
			scope_id: "scope-acme",
			group_id: "g1",
			membership_epoch: 3,
			status: "active",
		});
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			listScopes: vi.fn(async () => [scope]),
			revokeScopeMembership: vi.fn(async () => true),
			listScopeMemberships: vi.fn(async () => {
				throw new Error("temporarily locked");
			}),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members/device-a/revoke", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({
				effect_id: "api:revoke:enrichment-failure",
				membership_epoch: 5,
			}),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			revocation: {
				membership_epoch: 5,
				prevents_future_sync: true,
				deletes_already_copied_data: false,
			},
		});
		expect(store.revokeScopeMembership).toHaveBeenCalledWith({
			effectId: "api:revoke:enrichment-failure",
			scopeId: "scope-acme",
			deviceId: "device-a",
			groupId: "g1",
			membershipEpoch: 5,
			manifestHash: null,
			signedManifestJson: null,
			actorType: "admin",
			actorId: null,
		});
		expect(store.listScopeMemberships).toHaveBeenCalledWith("scope-acme", true);
	});

	it("reports persisted revoke epoch when request omits membership_epoch", async () => {
		const scope = sharingDomainFixture({
			scope_id: "scope-acme",
			group_id: "g1",
			membership_epoch: 3,
			status: "active",
		});
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			listScopes: vi.fn(async () => [scope]),
			revokeScopeMembership: vi.fn(async () => true),
			listScopeMemberships: vi.fn(async () => [
				{
					scope_id: "scope-acme",
					device_id: "device-a",
					role: "member",
					status: "revoked",
					membership_epoch: 4,
					coordinator_id: "coord-a",
					group_id: "g1",
					manifest_issuer_device_id: null,
					manifest_hash: null,
					signed_manifest_json: null,
					updated_at: "2026-03-28T00:00:00Z",
				},
			]),
		});
		const app = createSharingAdminApp(() => store);

		const res = await app.request("/v1/admin/groups/g1/scopes/scope-acme/members/device-a/revoke", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ effect_id: "api:revoke:implicit-epoch" }),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			revocation: {
				membership_epoch: 4,
				prevents_future_sync: true,
				deletes_already_copied_data: false,
			},
		});
	});
});

it("answers 409 when an admin grants a device whose access was revoked, after the database is reopened", async () => {
	const tmpDir = mkdtempSync(join(tmpdir(), "coord-api-revoked-grant-test-"));
	// Every request opens the database file and closes it again.
	const openStore = () => new BetterSqliteCoordinatorStore(join(tmpDir, "coordinator.sqlite"));
	const members = "/v1/admin/groups/g1/scopes/scope-acme/members";
	const request = async (path: string, body?: Record<string, unknown>) => {
		const res = await createSharingAdminApp(openStore).request(path, {
			method: body ? "POST" : "GET",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: body && JSON.stringify(body),
		});
		return { status: res.status, body: await res.json() };
	};
	try {
		// Arrange
		const store = openStore();
		await store.createGroup("g1", "Acme");
		for (const deviceId of ["device-a", "device-b"]) {
			await store.enrollDevice("g1", { deviceId, fingerprint: deviceId, publicKey: deviceId });
		}
		await store.createScope({ scopeId: "scope-acme", label: "Acme Work", groupId: "g1" });
		await store.close();
		const original = { effect_id: "original", device_id: "device-a" };
		expect((await request(members, original)).status).toBe(201);
		expect((await request(`${members}/device-a/revoke`, { effect_id: "revoke" })).status).toBe(200);
		// Act / Assert
		for (const grant of [
			original,
			{ ...original, effect_id: "again" },
			{ ...original, effect_id: "later", membership_epoch: 50 },
		]) {
			expect(await request(members, grant)).toEqual({
				status: 409,
				body: { error: "scope_membership_revoked" },
			});
		}
		expect(await request(members)).toEqual({ status: 200, body: { items: [] } });
		expect((await request(members, { effect_id: "b", device_id: "device-b" })).status).toBe(201);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

it.each([
	["scope_membership_managed", 409],
	["scope_membership_authority_unavailable", 503],
] as const)("surfaces %s for both ordinary membership routes", async (code, status) => {
	const deny = async () => {
		throw new CoordinatorMembershipError(code);
	};
	const store = createMockStore({
		getGroup: vi.fn(async () => sharingGroupFixture()),
		listScopes: vi.fn(async () => [
			sharingDomainFixture({ scope_id: "scope-acme", group_id: "g1" }),
		]),
		grantScopeMembership: vi.fn(deny),
		revokeScopeMembership: vi.fn(deny),
	});
	const app = createSharingAdminApp(() => store);
	for (const suffix of ["", "/device-a/revoke"]) {
		const res = await app.request(`/v1/admin/groups/g1/scopes/scope-acme/members${suffix}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ effect_id: "fenced-effect", device_id: "device-a" }),
		});
		expect(res.status).toBe(status);
		expect(await res.json()).toEqual({ error: code });
	}
});

describe("guarded nonce API result mapping", () => {
	it("rejects a nonstring stored public key without coercing it or invoking signature and nonce guards", async () => {
		// Arrange: this intentionally corrupt mock represents an invalid legacy database field.
		const publicKey = { toString: vi.fn(() => "private-corrupt-key-marker") };
		const enrollment = {
			...enrolledDevice(),
			public_key: publicKey,
		} as unknown as CoordinatorEnrollment;
		const requestVerifier = vi.fn(async () => true);
		const store = createMockStore({
			getEnrollment: vi.fn(async () => enrollment),
			getGroup: vi.fn(async () => ({
				group_id: "g1",
				display_name: "Group",
				archived_at: null,
				created_at: "2026-03-28T00:00:00Z",
			})),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
			requestVerifier,
		});
		// Act
		const response = await app.request("/v1/peers?group_id=g1", { headers: authHeaders() });
		// Assert: no 500, implicit coercion, nonce write, or raw field disclosure.
		expect(response.status).toBe(401);
		expect(await response.json()).toEqual({ error: "unknown_device" });
		expect(publicKey.toString).not.toHaveBeenCalled();
		expect(requestVerifier).not.toHaveBeenCalled();
		expectNoNonceWrite(store);
		expect(store.listGroupPeers).not.toHaveBeenCalled();
	});
	for (const admission of [
		"recorded",
		"nonce_replay",
		"device_revoked",
		"unknown_device",
		"device_disabled",
		"group_not_found",
		"group_archived",
	] as const) {
		it(`maps ${admission} only after signature verification`, async () => {
			// Arrange: opaque keys intentionally use an isolated fake verifier.
			const requestVerifier = vi.fn(async () => true);
			const store = createMockStore({
				getEnrollment: vi.fn(async () => enrolledDevice()),
				getGroup: vi.fn(async () => ({
					group_id: "g1",
					display_name: "Group",
					archived_at: null,
					created_at: "2026-03-28T00:00:00Z",
				})),
				recordAuthorizedNonce: vi.fn(async () => {
					expect(requestVerifier).toHaveBeenCalledOnce();
					return admission;
				}),
			});
			const app = createCoordinatorApp({
				storeFactory: () => store,
				runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
				requestVerifier,
			});
			// Act
			const response = await app.request("/v1/peers?group_id=g1", { headers: authHeaders() });
			// Assert: the old primitive is never a fallback for any admission outcome.
			const statuses = {
				recorded: 200,
				nonce_replay: 401,
				device_revoked: 403,
				unknown_device: 401,
				device_disabled: 403,
				group_not_found: 401,
				group_archived: 409,
			};
			expect(response.status).toBe(statuses[admission]);
			expect(store.recordAuthorizedNonce).toHaveBeenCalledWith({
				groupId: "g1",
				deviceId: "device-a",
				publicKey: "pk-a",
				nonce: "nonce-a",
				createdAt: "2026-03-28T00:00:00Z",
			});
			expect(store.recordNonce).not.toHaveBeenCalled();
			if (admission !== "recorded") {
				expect(await response.json()).toEqual({ error: admission });
				expect(store.listGroupPeers).not.toHaveBeenCalled();
			}
		});
	}
});

describe("coordinator admin device revocation marks", () => {
	const enrollment = (deviceId: string): CoordinatorEnrollment => ({
		group_id: "g1",
		device_id: deviceId,
		public_key: `pk-${deviceId}`,
		fingerprint: `fp-${deviceId}`,
		identity_id: null,
		display_name: deviceId,
		enabled: 1,
		created_at: "2026-03-28T00:00:00Z",
	});

	async function listing(overrides: Partial<CoordinatorStoreInterface>) {
		const store = createMockStore({
			listEnrolledDevices: vi.fn(async () => [enrollment("retired"), enrollment("active")]),
			...overrides,
		});
		const res = await createSharingAdminApp(() => store).request("/v1/admin/devices?group_id=g1", {
			headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
		});
		const body = (await res.json()) as { items: Array<Record<string, unknown>> };
		return Object.fromEntries(body.items.map((item) => [item.device_id, item.revoked ?? false]));
	}

	it("marks enrollments whose device ID is revoked", async () => {
		const marks = await listing({
			listRevokedSubjects: vi.fn(async () => [
				{ subject_kind: "device_id" as const, subject_value: "retired" },
			]),
		});

		expect(marks).toEqual({ retired: true, active: false });
	});

	it.each([
		["a store without the read", {}],
		[
			"a failed revocation read",
			{
				listRevokedSubjects: vi.fn(async () => {
					throw new Error("device_revocation_incomplete");
				}),
			},
		],
	])("leaves enrollments unmarked for %s", async (_label, overrides) => {
		expect(await listing(overrides)).toEqual({ retired: false, active: false });
	});
});

describe("coordinator service roles", () => {
	const PROBE_KEY = sshTestKey(1);
	const OTHER_KEY = sshTestKey(2);
	const relayHealthProbes = [
		{ groupId: "g1", deviceId: "probe-1", publicKey: PROBE_KEY },
		{ groupId: "g2", deviceId: "probe-2", publicKey: PROBE_KEY },
	];
	const roles = async (res: Response) => {
		const body = (await res.json()) as { items: Array<Record<string, unknown>> };
		return body.items.map((item) => [item.device_id, item.service_role]);
	};

	it("labels only the configured relay health probe in the admin listing", async () => {
		const enrollment = (deviceId: string, publicKey: string, groupId = "g1") => ({
			group_id: groupId,
			device_id: deviceId,
			public_key: publicKey,
			fingerprint: `fp-${deviceId}`,
			identity_id: null,
			display_name: "Relay health probe",
			enabled: 1,
			created_at: "2026-03-28T00:00:00Z",
		});
		const store = createMockStore({
			listEnrolledDevices: vi.fn(async () => [
				enrollment("probe-1", PROBE_KEY),
				// Device IDs and names are caller-chosen, so another key under the probe's ID is not the probe.
				enrollment("probe-1", OTHER_KEY),
				enrollment("laptop", OTHER_KEY),
				// The probe's ID in an unmonitored group is not the probe either.
				enrollment("probe-1", PROBE_KEY, "g3"),
			]),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => "test-secret", now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
			relayHealthProbes,
		});

		const res = await app.request("/v1/admin/devices?group_id=g1", {
			headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
		});

		expect(await roles(res)).toEqual([
			["probe-1", "relay_health_probe"],
			["probe-1", undefined],
			["laptop", undefined],
			["probe-1", undefined],
		]);
	});

	it.each([
		["the probe's key", PROBE_KEY, "relay_health_probe"],
		["the probe's key with a comment", `${PROBE_KEY} probe`, "relay_health_probe"],
		["another key", OTHER_KEY, undefined],
		["an unreadable key", "pk-probe-1", undefined],
	])("labels the probe's ID in the peer listing by key: %s", async (_label, publicKey, role) => {
		const peer = (deviceId: string, key: string, capabilities: Record<string, unknown> = {}) => ({
			device_id: deviceId,
			public_key: key,
			fingerprint: `fp-${deviceId}`,
			display_name: "Relay health probe",
			addresses: [],
			last_seen_at: null,
			expires_at: null,
			stale: true,
			capabilities,
		});
		const store = createMockStore({
			getEnrollment: vi.fn(async () => enrolledDevice()),
			getGroup: vi.fn(async () => sharingGroupFixture()),
			listGroupPeers: vi.fn(async () => [
				peer("probe-1", publicKey),
				// Presence comes from the device, so what it claims there labels nothing.
				peer("laptop", OTHER_KEY, { service_role: "relay_health_probe" }),
				// The coordinator runs this probe in another group.
				peer("probe-2", PROBE_KEY),
			]),
		});
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => null, now: () => "2026-03-28T00:00:00Z" },
			requestVerifier: allowRequest,
			relayHealthProbes,
		});

		const res = await app.request("/v1/peers?group_id=g1", { headers: authHeaders() });

		expect(await roles(res)).toEqual([
			["probe-1", role],
			["laptop", undefined],
			["probe-2", undefined],
		]);
	});
});

function sshTestKey(fill: number): string {
	const wire = Buffer.concat([
		Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
		Buffer.alloc(32, fill),
	]);
	return `ssh-ed25519 ${wire.toString("base64")}`;
}

describe("POST /v1/peers/revocations", () => {
	const caller: CoordinatorEnrollment = {
		group_id: "g1",
		device_id: "device-a",
		public_key: "pk-a",
		fingerprint: "fp-a",
		identity_id: null,
		display_name: "Laptop",
		enabled: 1,
		created_at: "2026-03-28T00:00:00Z",
	};
	function checkApp(overrides: Partial<CoordinatorStoreInterface> = {}) {
		const store = createMockStore({
			getEnrollment: vi.fn(async () => caller),
			getGroup: vi.fn(async () => sharingGroupFixture()),
			fillEnrollmentKeyIds: vi.fn(async () => ({
				filled: 0,
				blocked: 0,
				skipped: 0,
				remaining: false,
				next: null,
			})),
			lookupPeerRemovals: vi.fn(async (input: { peers: { deviceId: string }[] }) => ({
				revoked: input.peers
					.filter((peer) => peer.deviceId === "retired")
					.map((peer) => peer.deviceId),
				removed: [],
				enrolled: input.peers
					.filter((peer) => peer.deviceId === "active")
					.map((peer) => peer.deviceId),
				removal_seq: 7,
				key_evidence: {
					removed: [],
					enrolled: input.peers
						.filter((peer) => peer.deviceId === "active")
						.map((peer) => peer.deviceId),
				},
			})),
			...overrides,
		});
		return { store, app: createSharingAdminApp(() => store) };
	}

	function check(app: ReturnType<typeof createSharingAdminApp>, body: unknown) {
		return app.request("/v1/peers/revocations?group_id=g1", {
			method: "POST",
			headers: { ...authHeaders(), "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	it("returns only the asked-about peers the coordinator has revoked", async () => {
		const { app, store } = checkApp();

		const response = await check(app, {
			peers: [
				{ device_id: "retired", public_key: "pk-retired" },
				{ device_id: "active", public_key: "pk-active" },
			],
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			version: 1,
			revoked: ["retired"],
			removed: [],
			enrolled: ["active"],
			removal_seq: 7,
			key_evidence: { removed: [], enrolled: ["active"] },
		});
		expect(store.lookupPeerRemovals).toHaveBeenCalledWith({
			peers: [
				{ deviceId: "retired", publicKey: "pk-retired" },
				{ deviceId: "active", publicKey: "pk-active" },
			],
			// Key evidence is limited to devices related to this signed caller.
			caller: { groupId: "g1", deviceId: caller.device_id, publicKey: caller.public_key },
		});
		expect(store.fillEnrollmentKeyIds).toHaveBeenCalledWith({ limit: 200 });
	});

	it("rejects a request without a valid device signature", async () => {
		const { app, store } = checkApp({ getEnrollment: vi.fn(async () => null) });

		const response = await check(app, { peers: [{ device_id: "retired", public_key: "pk" }] });

		expect(response.status).toBe(401);
		expect(store.fillEnrollmentKeyIds).not.toHaveBeenCalled();
		expect(store.lookupPeerRemovals).not.toHaveBeenCalled();
	});

	it.each([
		["a missing peer list", {}],
		["a peer with a null key", { peers: [{ device_id: "retired", public_key: null }] }],
		[
			"too many peers",
			{ peers: Array.from({ length: 26 }, (_, i) => ({ device_id: `d${i}`, public_key: "pk" })) },
		],
	])("rejects %s", async (_label, body) => {
		const { app } = checkApp();

		const response = await check(app, body);

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "peers_invalid" });
	});

	it("reports the check as unavailable when the snapshot read fails", async () => {
		const { app } = checkApp({
			lookupPeerRemovals: vi.fn(async () => {
				throw new Error("device_removal_incomplete");
			}),
		});

		const response = await check(app, { peers: [{ device_id: "retired", public_key: "pk" }] });

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: "peer_revocation_unavailable" });
	});
});

describe("signed membership reads", () => {
	it("lets enrolled devices read non-admin Sharing domain membership snapshots", async () => {
		// Arrange
		const scopes: CoordinatorScope[] = [
			{
				scope_id: "scope-acme",
				label: "Acme Work",
				kind: "team",
				authority_type: "coordinator",
				coordinator_id: "coord-a",
				group_id: "g1",
				manifest_issuer_device_id: null,
				membership_epoch: 3,
				manifest_hash: null,
				status: "active",
				created_at: "2026-03-28T00:00:00Z",
				updated_at: "2026-03-28T00:00:00Z",
			},
			{
				scope_id: "scope-other",
				label: "Other Work",
				kind: "team",
				authority_type: "coordinator",
				coordinator_id: "coord-a",
				group_id: "g1",
				manifest_issuer_device_id: null,
				membership_epoch: 1,
				manifest_hash: null,
				status: "active",
				created_at: "2026-03-28T00:00:00Z",
				updated_at: "2026-03-28T00:00:00Z",
			},
		];
		const memberships: Record<string, CoordinatorScopeMembership[]> = {
			"scope-acme": [
				{
					scope_id: "scope-acme",
					device_id: "device-a",
					role: "member",
					status: "active",
					membership_epoch: 3,
					coordinator_id: "coord-a",
					group_id: "g1",
					manifest_issuer_device_id: null,
					manifest_hash: null,
					signed_manifest_json: null,
					updated_at: "2026-03-28T00:00:00Z",
				},
				{
					scope_id: "scope-acme",
					device_id: "device-b",
					role: "member",
					status: "active",
					membership_epoch: 3,
					coordinator_id: "coord-a",
					group_id: "g1",
					manifest_issuer_device_id: null,
					manifest_hash: null,
					signed_manifest_json: null,
					updated_at: "2026-03-28T00:00:00Z",
				},
			],
			"scope-other": [
				{
					scope_id: "scope-other",
					device_id: "device-b",
					role: "member",
					status: "active",
					membership_epoch: 1,
					coordinator_id: "coord-a",
					group_id: "g1",
					manifest_issuer_device_id: null,
					manifest_hash: null,
					signed_manifest_json: null,
					updated_at: "2026-03-28T00:00:00Z",
				},
			],
		};
		const snapshot = scopeSnapshotFixture(scopes, memberships);
		const store = createMockStore({
			getGroup: vi.fn(async () => sharingGroupFixture()),
			getEnrollment: vi.fn(async () => snapshot.enrollment),
			listScopes: vi.fn(async () => scopes),
			getScopeAuthorization: snapshot.getScopeAuthorization,
			listScopeMemberships: vi.fn(async (scopeId: string) => memberships[scopeId] ?? []),
			listDeviceScopeMemberships: vi.fn(async (deviceId: string) =>
				Object.values(memberships)
					.flat()
					.filter((membership) => membership.device_id === deviceId),
			),
		});
		const app = createSharingAdminApp(() => store);

		// Act
		const scopeRes = await app.request("/v1/scopes?group_id=g1", {
			headers: authHeaders("device-a", "nonce-scopes"),
		});
		const memberRes = await app.request("/v1/scopes/scope-acme/members?group_id=g1", {
			headers: authHeaders("device-a", "nonce-members"),
		});
		const otherRes = await app.request("/v1/scopes/scope-other/members?group_id=g1", {
			headers: authHeaders("device-a", "nonce-other"),
		});

		// Assert
		expect(scopeRes.status).toBe(200);
		// Each answer echoes the nonce its request signed, and no cache may keep it.
		expect(scopeRes.headers.get("Cache-Control")).toBe("no-store");
		expect(await scopeRes.json()).toEqual({
			version: 1,
			items: [scopes[0]],
			request_nonce: "nonce-scopes",
		});
		expect(memberRes.status).toBe(200);
		expect(memberRes.headers.get("Cache-Control")).toBe("no-store");
		expect(await memberRes.json()).toEqual({
			authorization_version: 1,
			request_nonce: "nonce-members",
			scope: scopes[0],
			items: snapshot.wireMembers("scope-acme"),
		});
		expect(otherRes.status).toBe(403);
		expect(await otherRes.json()).toEqual({ error: "scope_membership_required" });
	});
});
