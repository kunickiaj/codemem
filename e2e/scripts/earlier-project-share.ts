import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Database } from "../../packages/core/src/db.ts";
import {
	BetterSqliteCoordinatorStore,
	buildBaseUrl,
	connect,
	encodeInvitePayload,
	ensureDeviceIdentity,
	initDatabase,
	MemoryStore,
	managedProjectScopeId,
	planShareOperation,
	type ShareOperationPlan,
	updatePeerAddresses,
	wakeRecipientPoliciesForIdentities,
} from "../../packages/core/src/index.ts";

/*
 * Project invitations as an earlier version stored them. codemem ships with these invitations
 * paused, so nothing in it writes these rows any more, and scenarios that need one from before the
 * pause seed it here. The rows are data only. Every check that reads them is the shipped one.
 *
 * Usage: earlier-project-share.ts <action> [json input]
 */
const DB_PATH = "/data/mem.sqlite";
const COORDINATOR_DB_PATH = "/data/coordinator.sqlite";
const SHARED_AT = "2026-01-02T00:00:00.000Z";
const INVITE_EXPIRES_AT = "2099-01-01T00:00:00.000Z";

export type EarlierShareState = "waiting_for_acceptance" | "provisioning" | "active";

export interface EarlierShareInput {
	/** Unaccepted, accepted but unfinished, or finished. */
	state: EarlierShareState;
	groupId: string;
	teammateName: string;
	projects: Array<{ canonicalIdentity: string; displayName: string }>;
	/** The device that accepted. It must already belong to an Identity on the owner's device. */
	recipient?: { deviceId: string; deviceName: string; publicKey: string; fingerprint: string };
}

export interface EarlierShare {
	operationId: string;
	reviewedProjectSetDigest: string;
	inviter: { actorId: string; deviceId: string; publicKey: string; fingerprint: string };
	personId: string;
	groupId: string;
	projects: Array<{ canonicalIdentity: string; displayName: string }>;
}

type Owner = Pick<MemoryStore, "db" | "actorId" | "deviceId">;

function identityOfDevice(db: Database, deviceId: string): string {
	const identityId = db
		.prepare("SELECT identity_id FROM identity_devices WHERE device_id = ? AND status = 'active'")
		.pluck()
		.get(deviceId) as string | undefined;
	if (!identityId) throw new Error(`device ${deviceId} has no Identity on this device`);
	return identityId;
}

function storeOperation(db: Database, plan: ShareOperationPlan, input: EarlierShareInput): void {
	const { recipient } = input;
	const acceptance = recipient
		? [
				plan.personId,
				plan.teammateName,
				recipient.deviceId,
				recipient.deviceName,
				recipient.publicKey,
				recipient.fingerprint,
				SHARED_AT,
				"pending_inviter_device",
			]
		: [null, null, null, null, null, null, null, "pending"];
	db.prepare(`INSERT INTO share_operations(
		operation_id, state, inviter_actor_id, inviter_device_ids_json, person_id, person_kind,
		pending_person_operation_id, teammate_name, history_policy, reviewed_project_set_digest,
		coordinator_group_id, coordinator_invite_id, invite_token_digest, invite_expires_at,
		recipient_actor_id, recipient_display_name, recipient_device_id,
		recipient_device_display_name, recipient_public_key, recipient_fingerprint,
		acceptance_consumed_at, trust_state, created_at, updated_at
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(operation_id) DO UPDATE SET state = excluded.state`).run(
		plan.operationId,
		input.state,
		plan.inviterActorId,
		JSON.stringify(plan.inviterDeviceIds),
		plan.personId,
		plan.personKind,
		plan.personKind === "pending" ? plan.operationId : null,
		plan.teammateName,
		plan.historyPolicy,
		plan.reviewedProjectSetDigest,
		plan.coordinatorGroupId,
		`earlier-invite-${plan.operationId}`,
		`earlier-token-digest-${plan.operationId}`,
		plan.inviteExpiresAt,
		...acceptance,
		plan.createdAt,
		plan.createdAt,
	);
	plan.projects.forEach((project, ordinal) => {
		db.prepare(`INSERT OR IGNORE INTO share_operation_projects(operation_id,
			canonical_project_identity, display_name, identity_source, existing_memory_count, ordinal)
			VALUES (?, ?, ?, ?, ?, ?)`).run(
			plan.operationId,
			project.canonicalIdentity,
			project.displayName,
			project.identitySource,
			project.existingMemoryCount,
			ordinal,
		);
	});
}

/** How far setup got: accepting completes the first steps, and finishing completes them all. */
function storeSteps(db: Database, plan: ShareOperationPlan, state: EarlierShareState): void {
	const completedBy: Record<EarlierShareState, (stepKey: string) => boolean> = {
		waiting_for_acceptance: () => false,
		provisioning: (stepKey) => ["invite_consumption", "person_device_link"].includes(stepKey),
		active: () => true,
	};
	for (const step of plan.steps) {
		const done = step.status === "completed" || completedBy[state](step.stepKey);
		db.prepare(`INSERT INTO share_operation_steps(operation_id, step_key, effect_id, status,
			attempt_count, started_at, completed_at, last_attempt_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(operation_id, step_key) DO UPDATE SET status = excluded.status,
			attempt_count = excluded.attempt_count, started_at = excluded.started_at,
			completed_at = excluded.completed_at, last_attempt_at = excluded.last_attempt_at`).run(
			plan.operationId,
			step.stepKey,
			step.effectId,
			done ? "completed" : "pending",
			done ? 1 : 0,
			...(done ? [SHARED_AT, SHARED_AT, SHARED_AT] : [null, null, null]),
			SHARED_AT,
		);
	}
}

/** What accepting recorded on the owner's device: the teammate's device and their Projects. */
function storeAcceptance(
	db: Database,
	plan: ShareOperationPlan,
	recipient: NonNullable<EarlierShareInput["recipient"]>,
): void {
	db.prepare(`INSERT INTO sync_peers(peer_device_id, name, pinned_fingerprint, public_key,
		addresses_json, claimed_local_actor, actor_id, created_at, discovered_via_group_id)
		VALUES (?, ?, ?, ?, '[]', 0, ?, ?, ?)
		ON CONFLICT(peer_device_id) DO UPDATE SET name = excluded.name,
		pinned_fingerprint = excluded.pinned_fingerprint, public_key = excluded.public_key,
		actor_id = excluded.actor_id, discovered_via_group_id = excluded.discovered_via_group_id`).run(
		recipient.deviceId,
		recipient.deviceName,
		recipient.fingerprint,
		recipient.publicKey,
		plan.personId,
		SHARED_AT,
		plan.coordinatorGroupId,
	);
	for (const { canonicalIdentity } of plan.projects) {
		db.prepare(`INSERT OR IGNORE INTO project_recipients(canonical_project_identity,
			recipient_kind, recipient_id, status, provenance, policy_revision, migration_state,
			idempotency_key, created_at, updated_at)
			VALUES (?, 'identity', ?, 'active', 'exact_project_invite', '1', 'native', ?, ?, ?)`).run(
			canonicalIdentity,
			plan.personId,
			`earlier-share:${canonicalIdentity}:${plan.personId}`,
			SHARED_AT,
			SHARED_AT,
		);
	}
}

/**
 * Stores the owner's record of a share. Storing the same share again only changes its progress.
 * Earlier versions also made the owner a recipient of each Project. Scenarios do that through
 * Update sharing instead, which is what gives a Project its boundary while these are paused.
 */
export function storeEarlierShare(owner: Owner, input: EarlierShareInput): EarlierShare {
	if ((input.state === "waiting_for_acceptance") === (input.recipient !== undefined)) {
		throw new Error(`a share in state ${input.state} has the wrong recipient`);
	}
	const { db } = owner;
	const key = db
		.prepare("SELECT public_key AS publicKey, fingerprint FROM sync_device WHERE device_id = ?")
		.get(owner.deviceId) as { publicKey: string; fingerprint: string } | undefined;
	if (!key) throw new Error("the owner's device has no sync identity");
	const plan = planShareOperation({
		inviterActorId: owner.actorId,
		inviterDeviceIds: [owner.deviceId],
		person: input.recipient
			? {
					kind: "existing",
					personId: identityOfDevice(db, input.recipient.deviceId),
					displayName: input.teammateName,
				}
			: { kind: "pending", displayName: input.teammateName },
		projects: input.projects.map((project) => ({
			...project,
			identitySource: "git_remote",
			existingMemoryCount: 1,
		})),
		coordinatorGroupId: input.groupId,
		inviteExpiresAt: INVITE_EXPIRES_AT,
		createdAt: SHARED_AT,
	});
	db.transaction(() => {
		if (plan.personKind === "pending") {
			db.prepare(`INSERT OR IGNORE INTO actors(actor_id, display_name, is_local, status,
				created_at, updated_at) VALUES (?, ?, 0, 'pending', ?, ?)`).run(
				plan.personId,
				plan.teammateName,
				SHARED_AT,
				SHARED_AT,
			);
		}
		storeOperation(db, plan, input);
		storeSteps(db, plan, input.state);
		if (input.recipient) {
			storeAcceptance(db, plan, input.recipient);
			wakeRecipientPoliciesForIdentities(db, [plan.personId], SHARED_AT);
		}
	}).immediate();
	return {
		operationId: plan.operationId,
		reviewedProjectSetDigest: plan.reviewedProjectSetDigest,
		inviter: { actorId: owner.actorId, deviceId: owner.deviceId, ...key },
		personId: plan.personId,
		groupId: input.groupId,
		projects: input.projects,
	};
}

/** Stores what accepting recorded on the teammate's device: the owner's device and the Projects. */
export function storeReceivedShare(
	db: Database,
	input: { share: EarlierShare; deviceId: string; coordinatorUrl: string },
): void {
	const { share, deviceId } = input;
	updatePeerAddresses(db, share.inviter.deviceId, [], {
		pinnedFingerprint: share.inviter.fingerprint,
		publicKey: share.inviter.publicKey,
		name: "Owner Mac",
		replaceTrust: true,
	});
	db.prepare("UPDATE sync_peers SET discovered_via_group_id = ? WHERE peer_device_id = ?").run(
		share.groupId,
		share.inviter.deviceId,
	);
	for (const { canonicalIdentity, displayName } of share.projects) {
		db.prepare(`INSERT INTO recipient_managed_project_projections(canonical_project_identity,
			display_name, managed_scope_id, coordinator_id, group_id, recipient_identity_id,
			accepting_device_id, source_operation_id, reviewed_project_set_digest, status, accepted_at,
			created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`).run(
			canonicalIdentity,
			displayName,
			managedProjectScopeId(share.groupId, canonicalIdentity),
			buildBaseUrl(input.coordinatorUrl),
			share.groupId,
			share.personId,
			deviceId,
			share.operationId,
			share.reviewedProjectSetDigest,
			SHARED_AT,
			SHARED_AT,
			SHARED_AT,
		);
	}
}

/** Stores the coordinator's copy of an unaccepted invitation and returns the code it gave out. */
export async function storeEarlierInvitation(
	databasePath: string,
	input: { share: EarlierShare; coordinatorUrl: string; inviterName: string },
): Promise<{ encoded: string; token: string }> {
	const { share } = input;
	const store = new BetterSqliteCoordinatorStore(databasePath);
	const projectIntent = share.projects.map((project) => ({
		canonical_identity: project.canonicalIdentity,
		display_name: project.displayName,
		existing_memory_count: 1,
	}));
	const projectSummaries = projectIntent.map(({ canonical_identity: _, ...summary }) => summary);
	try {
		const invite = await store.createInvite({
			groupId: share.groupId,
			policy: "auto_admit",
			expiresAt: INVITE_EXPIRES_AT,
			createdBy: share.inviter.actorId,
			operationId: share.operationId,
			reviewedProjectSetDigest: share.reviewedProjectSetDigest,
			inviterActorId: share.inviter.actorId,
			inviterDisplayName: input.inviterName,
			inviterDeviceId: share.inviter.deviceId,
			pendingPersonId: share.personId,
			projectSummaries,
			projectIntent,
			inviteKind: "project_share",
		});
		const token = String(invite.token ?? "");
		if (!token) throw new Error("the coordinator stored no invitation token");
		const encoded = encodeInvitePayload({
			v: 1,
			kind: "coordinator_team_invite",
			coordinator_url: input.coordinatorUrl,
			group_id: share.groupId,
			policy: "auto_admit",
			token,
			expires_at: INVITE_EXPIRES_AT,
			team_name: null,
			operation_id: share.operationId,
			inviter_name: input.inviterName,
			project_summaries: projectSummaries,
		});
		return { encoded, token };
	} finally {
		await store.close();
	}
}

/** Everything on a device that creating, accepting or finishing one of these shares would change. */
export function shareRecords(db: Database) {
	const all = (sql: string) => db.prepare(sql).all() as Array<Record<string, unknown>>;
	return {
		shares: all("SELECT * FROM share_operations ORDER BY operation_id"),
		steps: all("SELECT * FROM share_operation_steps ORDER BY operation_id, step_key"),
		people: all("SELECT actor_id, display_name, status FROM actors ORDER BY actor_id"),
		recipients: all(
			`SELECT canonical_project_identity, recipient_kind, recipient_id, status, provenance
			 FROM project_recipients
			 ORDER BY canonical_project_identity, recipient_kind, recipient_id`,
		),
		received: all(
			`SELECT source_operation_id, canonical_project_identity, status
			 FROM recipient_managed_project_projections
			 ORDER BY source_operation_id, canonical_project_identity`,
		),
		devices: all("SELECT peer_device_id, actor_id FROM sync_peers ORDER BY peer_device_id"),
		access: all(
			"SELECT scope_id, device_id, status FROM scope_memberships ORDER BY scope_id, device_id",
		),
	};
}

export type ShareRecords = ReturnType<typeof shareRecords>;

/** The coordinator's side of the same. Invitation codes are left out. */
export function coordinatorRecords(db: Database) {
	return {
		invitations: db
			.prepare(
				"SELECT operation_id, invite_kind, consumed_at, revoked_at FROM coordinator_invites ORDER BY invite_id",
			)
			.all(),
		enrolled: db
			.prepare("SELECT device_id, identity_id, enabled FROM enrolled_devices ORDER BY device_id")
			.all(),
		grants: db
			.prepare(
				"SELECT scope_id, device_id, status FROM coordinator_scope_memberships ORDER BY scope_id, device_id",
			)
			.all(),
	};
}

export interface OwnerMaintenanceResult {
	advancedShares: number;
	policies: Array<{
		canonicalProjectIdentity: string;
		status: string;
		safeErrorCode: string | null;
	}>;
	/** Who each Project's own boundary holds. */
	members: Array<{ project: string; scope_id: string; device_id: string; status: string }>;
}

/** One pass of the work the owner's Viewer does on its sync schedule, in the same order. */
async function runOwnerMaintenance(store: MemoryStore): Promise<OwnerMaintenanceResult> {
	const server = await import("../../packages/viewer-server/src/index.ts");
	const shares = await server.advancePendingProjectShares(store);
	await server.reconcileConfiguredCoordinatorEnrollment(store);
	const policies = await server.reconcileRecipientPolicyProjects(store, {
		leaseOwner: "e2e-owner-maintenance",
	});
	return {
		advancedShares: shares.processed,
		policies: policies.items,
		members: store.db
			.prepare(
				`SELECT mapping.workspace_identity AS project, member.scope_id, member.device_id, member.status
				 FROM project_scope_mappings mapping
				 JOIN replication_scopes scope
				  ON scope.scope_id = mapping.scope_id AND scope.kind = 'managed_project'
				 JOIN scope_memberships member ON member.scope_id = scope.scope_id
				 ORDER BY project, member.device_id`,
			)
			.all() as OwnerMaintenanceResult["members"],
	};
}

async function withStore<T>(work: (store: MemoryStore) => T | Promise<T>): Promise<T> {
	process.env.CODEMEM_EMBEDDING_DISABLED = "1";
	initDatabase(DB_PATH);
	const store = new MemoryStore(DB_PATH);
	try {
		const keysDir = process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
		store.adoptEnsuredDeviceIdentity(ensureDeviceIdentity(store.db, { keysDir })[0]);
		return await work(store);
	} finally {
		store.close();
	}
}

function readFrom<T>(databasePath: string, read: (db: Database) => T): T {
	const db = connect(databasePath);
	try {
		return read(db);
	} finally {
		db.close();
	}
}

async function runAction(action: string, input: string): Promise<unknown> {
	switch (action) {
		case "store-share":
			return withStore((store) => storeEarlierShare(store, JSON.parse(input)));
		case "store-received-share":
			return withStore((store) => {
				storeReceivedShare(store.db, { ...JSON.parse(input), deviceId: store.deviceId });
				return shareRecords(store.db);
			});
		case "store-invitation":
			return storeEarlierInvitation(COORDINATOR_DB_PATH, JSON.parse(input));
		case "records":
			return readFrom(DB_PATH, shareRecords);
		case "coordinator-records":
			return readFrom(COORDINATOR_DB_PATH, coordinatorRecords);
		case "owner-maintenance":
			return withStore(runOwnerMaintenance);
		default:
			throw new Error(`unknown action: ${action}`);
	}
}

const entrypoint = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (entrypoint === import.meta.url) {
	void runAction(process.argv[2] ?? "", process.argv[3] ?? "{}")
		.then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
		.catch((error) => {
			process.stderr.write(
				`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
			);
			process.exitCode = 1;
		});
}
