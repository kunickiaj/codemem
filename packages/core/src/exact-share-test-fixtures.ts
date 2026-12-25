/* Shares as an earlier version stored them. The code that writes these rows is paused, so tests
 * that need a share from before the pause seed it here. */
import { vi } from "vitest";
import { CANONICAL_PUBLIC_KEY as MATE_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { Database } from "./db.js";
import { commitDirectProjectSharePolicyInTransaction } from "./recipient-policy-onboarding.js";
import {
	type RecipientPolicyReconcilerEffects,
	reconcileRecipientPolicyProject,
} from "./recipient-policy-reconciler.js";
import { planShareOperation, type ShareOperationPlan } from "./share-operation.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const SHARE_CREATED_AT = "2026-12-20T00:00:00.000Z";
export const SHARE_ACCEPTED_AT = "2026-12-20T01:00:00.000Z";
export const SHARED_PROJECT = "https://git.example.invalid/acme/api.git";
export const OTHER_PROJECT = "https://git.example.invalid/acme/other.git";

/** Every state a share can be in before it finishes. */
export const UNFINISHED_SHARE_STATES = [
	"waiting_for_acceptance",
	"accepted",
	"provisioning",
	"initial_sync",
	"waiting_for_device",
	"needs_attention",
] as const;

/** The owner's reviewed share of one Project with an existing teammate. */
export function exactSharePlan(
	overrides: Partial<Parameters<typeof planShareOperation>[0]> = {},
): ShareOperationPlan {
	return planShareOperation({
		inviterActorId: "identity-owner",
		inviterDeviceIds: ["owner-device"],
		person: { kind: "existing", personId: "identity-mate", displayName: "Mate" },
		projects: [
			{
				canonicalIdentity: SHARED_PROJECT,
				displayName: "api",
				identitySource: "git_remote",
				existingMemoryCount: 1,
			},
		],
		coordinatorGroupId: "group",
		inviteExpiresAt: "2099-01-01T00:00:00.000Z",
		createdAt: SHARE_CREATED_AT,
		...overrides,
	});
}

export function seedShareIdentity(
	db: Database,
	identityId: string,
	{ isLocal = false, deviceIds = [] }: { isLocal?: boolean; deviceIds?: string[] } = {},
): void {
	db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		VALUES (?, ?, ?, 'active', ?, ?)`).run(
		identityId,
		identityId.replace("identity-", ""),
		isLocal ? 1 : 0,
		SHARE_CREATED_AT,
		SHARE_CREATED_AT,
	);
	for (const deviceId of deviceIds)
		db.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status,
			provenance, revision, migration_state, idempotency_key, created_at, updated_at)
			VALUES (?, ?, ?, 'active', 'test', '1', 'native', ?, ?, ?)`).run(
			deviceId,
			identityId,
			deviceId,
			`device:${deviceId}`,
			SHARE_CREATED_AT,
			SHARE_CREATED_AT,
		);
}

/** The stored share. Every state except the first was reached by accepting the invitation. */
export function seedExactShare(
	db: Database,
	state: string,
	plan: ShareOperationPlan = exactSharePlan(),
	{ deviceId = "mate-device" }: { deviceId?: string } = {},
): string {
	const accepted = state !== "waiting_for_acceptance" && state !== "cancelled";
	db.prepare(`INSERT INTO share_operations(
		operation_id, state, inviter_actor_id, inviter_device_ids_json, person_id, person_kind,
		teammate_name, history_policy, reviewed_project_set_digest, coordinator_group_id,
		coordinator_invite_id, invite_token_digest, invite_expires_at, recipient_actor_id,
		recipient_display_name, recipient_device_id, recipient_device_display_name,
		recipient_public_key, recipient_fingerprint, acceptance_consumed_at, trust_state,
		created_at, updated_at
	) VALUES (?, ?, ?, ?, ?, 'existing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
		plan.operationId,
		state,
		plan.inviterActorId,
		JSON.stringify(plan.inviterDeviceIds),
		plan.personId,
		plan.teammateName,
		plan.historyPolicy,
		plan.reviewedProjectSetDigest,
		plan.coordinatorGroupId,
		`invite-${plan.operationId}`,
		`token-digest-${plan.operationId}`,
		plan.inviteExpiresAt,
		...(accepted
			? [
					plan.personId,
					plan.teammateName,
					deviceId,
					"Mate laptop",
					MATE_KEY,
					fingerprintPublicKey(MATE_KEY),
					SHARE_ACCEPTED_AT,
				]
			: [null, null, null, null, null, null, null]),
		accepted ? "pending_inviter_device" : "pending",
		plan.createdAt,
		plan.createdAt,
	);
	plan.projects.forEach((project, ordinal) => {
		db.prepare(`INSERT INTO share_operation_projects(operation_id, canonical_project_identity,
			display_name, identity_source, existing_memory_count, ordinal)
			VALUES (?, ?, ?, ?, ?, ?)`).run(
			plan.operationId,
			project.canonicalIdentity,
			project.displayName,
			project.identitySource,
			project.existingMemoryCount,
			ordinal,
		);
	});
	return plan.operationId;
}

/** Who a Project is shared with. Accepting an exact share recorded the first provenance. */
export function seedProjectRecipient(
	db: Database,
	recipientId: string,
	{
		provenance = "exact_project_invite",
		kind = "identity",
		projectId = SHARED_PROJECT,
		acceptedAt = SHARE_ACCEPTED_AT,
	}: {
		provenance?: string;
		kind?: "identity" | "team";
		projectId?: string;
		acceptedAt?: string;
	} = {},
): void {
	db.prepare(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind,
		recipient_id, status, provenance, policy_revision, migration_state, idempotency_key,
		created_at, updated_at) VALUES (?, ?, ?, 'active', ?, '1', 'native', ?, ?, ?)`).run(
		projectId,
		kind,
		recipientId,
		provenance,
		`recipient:${projectId}:${kind}:${recipientId}`,
		acceptedAt,
		acceptedAt,
	);
}

/** The recipient rows that accepting this share wrote, from the code that wrote them. */
export function seedAcceptedRecipients(
	db: Database,
	plan: ShareOperationPlan = exactSharePlan(),
): void {
	db.transaction(() =>
		commitDirectProjectSharePolicyInTransaction(db, {
			operationId: plan.operationId,
			inviterIdentityId: plan.inviterActorId,
			inviterDevices: plan.inviterDeviceIds.map((deviceId) => ({
				deviceId,
				displayName: deviceId,
			})),
			recipientIdentityId: plan.personId,
			recipientDeviceId: "mate-device",
			recipientDevicePublicKey: MATE_KEY,
			recipientDeviceDisplayName: "Mate laptop",
			canonicalProjectIdentities: plan.projects.map((project) => project.canonicalIdentity),
			now: SHARE_ACCEPTED_AT,
		}),
	)();
}

/** Work recorded in a folder. A folder recorded with two repositories stops naming either one. */
export function seedFolderSession(db: Database, folder: string, repository: string): void {
	db.prepare(
		"INSERT INTO sessions(started_at, cwd, project, git_remote, metadata_json) VALUES (?, ?, 'api', ?, '{}')",
	).run(SHARE_CREATED_AT, folder, repository);
}

/** A share that recorded its Project by the folder it was in. */
export function folderSharePlan(
	folder: string,
	overrides: Partial<Parameters<typeof planShareOperation>[0]> = {},
): ShareOperationPlan {
	return exactSharePlan({
		projects: [
			{
				canonicalIdentity: folder,
				displayName: "api",
				identitySource: "cwd",
				existingMemoryCount: 1,
			},
		],
		...overrides,
	});
}

/** What the coordinator reports after the teammate accepts this share. */
export function exactShareAcceptance(plan: ShareOperationPlan = exactSharePlan()) {
	return {
		operationId: plan.operationId,
		localInviterActorId: plan.inviterActorId,
		coordinatorGroupId: plan.coordinatorGroupId,
		reviewedProjectSetDigest: plan.reviewedProjectSetDigest,
		recipientActorId: plan.personId,
		recipientDisplayName: "Mate",
		recipientDeviceId: "mate-device",
		recipientDeviceDisplayName: "Mate laptop",
		recipientPublicKey: MATE_KEY,
		recipientFingerprint: fingerprintPublicKey(MATE_KEY),
		consumedAt: SHARE_ACCEPTED_AT,
		trustState: "pending_inviter_device",
		bootstrapGrantId: null,
		projects: plan.projects.map((project) => ({
			canonical_identity: project.canonicalIdentity,
			display_name: project.displayName,
			existing_memory_count: project.existingMemoryCount,
		})),
	};
}

/** What merging two people leaves of the rows that made one of them a recipient. */
export function mergeRecipientRows(db: Database): void {
	db.prepare(`UPDATE project_recipients SET provenance = 'review_resolution',
		policy_revision = 'merge', migration_state = 'user_managed', source_fingerprint = 'merge',
		idempotency_key = 'merge:' || canonical_project_identity, updated_at = ?
		WHERE recipient_id = 'identity-mate'`).run(RECONCILED_AT);
}

export function seedSecondDevice(db: Database, person: "mate" | "owner"): void {
	db.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status,
		provenance, revision, migration_state, idempotency_key, created_at, updated_at)
		VALUES (?, ?, 'Second', 'active', 'test', '1', 'native', ?, ?, ?)`).run(
		`${person}-second-device`,
		`identity-${person}`,
		`device:${person}-second`,
		RECONCILED_AT,
		RECONCILED_AT,
	);
}

const RECONCILED_AT = "2026-12-24T10:00:00.000Z";
const ENROLLED_DEVICES = {
	"owner-device": "identity-owner",
	"owner-second-device": "identity-owner",
	"mate-device": "identity-mate",
	"mate-second-device": "identity-mate",
	"friend-device": "identity-friend",
};

/** Runs two passes, as the daemon does, against a coordinator whose Space has these members. */
export async function reconcileTwice(
	db: Database,
	input: { projectId: string; scopeId: string; active: string[] },
) {
	const members = new Set(input.active);
	let tick = 0;
	const now = () => new Date(Date.parse(RECONCILED_AT) + 1_000 * tick++).toISOString();
	const change = (status: "active" | "revoked") =>
		vi.fn(async (effect: { effectId: string; scopeId: string; deviceId: string }) => {
			if (status === "active") members.add(effect.deviceId);
			else members.delete(effect.deviceId);
			return { ...effect, status };
		});
	const effects = {
		now,
		snapshot: async () => ({
			authoritative: true,
			scopeId: input.scopeId,
			fingerprint: `snapshot:${[...members].toSorted().join(",")}`,
			observedAt: now(),
			memberships: [...members].toSorted().map((deviceId) => ({ deviceId, status: "active" })),
		}),
		listBoundaryEnrollments: async () =>
			Object.entries(ENROLLED_DEVICES).map(([deviceId, identityId]) => ({
				deviceId,
				identityId,
				publicKey: `key-${deviceId}`,
				fingerprint: `fingerprint-${deviceId}`,
				enabled: true,
			})),
		probeCapability: vi.fn(async () => "supported"),
		grant: change("active"),
		revoke: change("revoked"),
		refresh: async () => undefined,
	} as unknown as RecipientPolicyReconcilerEffects;
	const pass = () =>
		reconcileRecipientPolicyProject(
			db,
			{ canonicalProjectIdentity: input.projectId, leaseOwner: "worker" },
			effects,
		);
	const first = await pass();
	const second = await pass();
	return { first, second, members: [...members].toSorted(), effects };
}
