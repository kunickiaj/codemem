import type { CoordinatorAuthSchemaStore } from "./coordinator-auth-schema.js";
import type { CoordinatorDeviceRemovalStore } from "./coordinator-device-removal.js";
import type { CoordinatorDeviceRevocationStore } from "./coordinator-device-revocation.js";
import type { FirstTimeInvitationStorage } from "./coordinator-first-time-invitation-start.js";
import type { GroupAccessState } from "./coordinator-group-access-gate.js";
import type { GroupAdoptionOperations } from "./coordinator-group-adoption-commit.js";
import type { GroupViewRequester, GroupViewResult } from "./coordinator-group-view.js";
import type { CoordinatorInviteRevocationStore } from "./coordinator-invite-revocation.js";
import type { InviteTokenLookupFence } from "./coordinator-invite-token-fence.js";
import type {
	InviteTokenDigestProgress,
	InviteTokenSealProgress,
} from "./coordinator-invite-token-storage.js";
import type { KeptAccessOperations } from "./coordinator-kept-access.js";
import type {
	CoordinatorLegacyTeamCompletionManifestV1,
	CoordinatorLegacyTeamCompletionRecord,
	CoordinatorLegacyTeamCompletionWriteResult,
} from "./coordinator-legacy-team-completion.js";
import type { ManagedTransferAuthoritySnapshot } from "./coordinator-managed-transfer-permission.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import type { PersonInvitationReviewOperations } from "./coordinator-person-invitation-review.js";
import type { PersonSpaceApprovalOperations } from "./coordinator-person-invitation-space-approval.js";
import type { PersonTeamApprovalOperations } from "./coordinator-person-invitation-team-approval.js";
import type {
	CoordinatorListProjectSpaceChangesInput,
	CoordinatorProjectSpaceChange,
	CoordinatorProjectSpaceRecord,
	CoordinatorSetProjectSpaceInput,
} from "./coordinator-project-space-store.js";
import type {
	AttachmentKey,
	SourceAttachmentAckProof,
	SourceAttachmentAckResult,
	SourceAttachmentApprovalRequest,
	SourceAttachmentApprovalResult,
	SourceAttachmentCommitRequest,
	SourceAttachmentCommitResult,
	SourceAttachmentRecoveryAction,
	SourceAttachmentRecoveryResult,
} from "./coordinator-source-attachment-types.js";
import type { SpaceAudienceOperations } from "./coordinator-space-audience-operations.js";
import type { SpaceCoordinatorIdOperations } from "./coordinator-space-coordinator-id.js";
import type { CoordinatorTeamGroupBindingStore } from "./coordinator-team-group-bindings.js";
import type { CoordinatorTeamMemberRemovalStore } from "./coordinator-team-member-removals.js";
import type { TeamRosterEditOperations } from "./coordinator-team-roster-commit.js";
import type { LegacySourceHistory } from "./legacy-source-history.js";
import type { ManagedTransferPermissionRequest } from "./managed-transfer-permission-contract.js";
import type { RecipientReviewedIntentV1 } from "./recipient-reviewed-intent.js";

/**
 * Normalize a caller-supplied invite expiry to a canonical UTC ISO-8601
 * (`...Z`) string. Invite lookups filter with a SQL `expires_at > ?` string
 * comparison against `new Date().toISOString()`, which is only correct when
 * stored values share that exact format — a `+00:00` offset or date-only value
 * would compare wrong. Shared by both coordinator store implementations.
 */
export function normalizeInviteExpiresAt(value: string): string {
	const trimmed = value.trim();
	const parsed = new Date(trimmed);
	if (!trimmed || Number.isNaN(parsed.getTime())) {
		throw new Error("expiresAt must be a valid date.");
	}
	return parsed.toISOString();
}

export interface CoordinatorGroup {
	group_id: string;
	display_name: string | null;
	archived_at: string | null;
	created_at: string;
}

export interface CoordinatorEnrollment {
	group_id: string;
	device_id: string;
	public_key: string;
	fingerprint: string;
	identity_id: string | null;
	display_name: string | null;
	enabled: number;
	created_at: string;
	/** Authenticated presence expiry for this exact group/device enrollment. */
	presence_expires_at?: string;
	/** Token-free capabilities from the same authenticated presence record. */
	presence_capabilities?: Record<string, unknown>;
	/** The Identity this exact device key is bound to, when the coordinator holds one binding. */
	ownership_identity_id?: string;
	/** Set by the coordinator for its own configured infrastructure devices, never by callers. */
	service_role?: CoordinatorServiceRole;
	/** Display-only timestamp for an enrollment written by Google sign-in rejoin. */
	rejoined_at_ms?: number;
	/** Set in admin listings when this device ID or key is revoked coordinator-wide. */
	revoked?: true;
}

export type CoordinatorServiceRole = "relay_health_probe";

export interface CoordinatorInvite {
	invite_id: string;
	group_id: string;
	token: string;
	policy: string;
	expires_at: string;
	created_at: string;
	created_by: string | null;
	team_name_snapshot: string | null;
	revoked_at: string | null;
	/** Null/absent identifies a legacy enrollment invite, which grants no project intent by itself. */
	operation_id?: string | null;
	/** Digest reference only; the reviewed project set remains server-owned operation state. */
	reviewed_project_set_digest?: string | null;
	token_digest?: string | null;
	inviter_actor_id?: string | null;
	inviter_display_name?: string | null;
	inviter_device_id?: string | null;
	pending_person_id?: string | null;
	project_summaries_json?: string | null;
	project_intent_json?: string | null;
	consumed_at?: string | null;
	bound_device_id?: string | null;
	bound_public_key?: string | null;
	bound_fingerprint?: string | null;
	recipient_actor_id?: string | null;
	recipient_display_name?: string | null;
	recipient_device_display_name?: string | null;
	trust_state?: string | null;
	bootstrap_grant_id?: string | null;
	/** Explicit lifecycle kind. Null is retained only for pre-migration rows. */
	invite_kind?: CoordinatorInviteKind | null;
	/** Policy Team identifier for team-member invitations; never a coordinator group grant. */
	policy_team_id?: string | null;
	/** Identity fixed by an add-device invitation. */
	target_identity_id?: string | null;
	/** Opaque Identity minted by the coordinator for a Team-member invitation. */
	assigned_identity_id?: string | null;
	/** Digest of the server-owned preview reviewed before invitation creation. */
	reviewed_preview_digest?: string | null;
	/** Canonical JSON for the inviter-reviewed access intent. */
	reviewed_intent_json?: string | null;
}

export type CoordinatorInviteKind =
	| "legacy_enrollment"
	| "project_share"
	| "team_member"
	| "add_device";

export type CoordinatorRecipientInviteKind = Extract<
	CoordinatorInviteKind,
	"team_member" | "add_device"
>;

const COORDINATOR_ASSIGNED_IDENTITY_PATTERN = /^identity:[A-Za-z0-9_-]{18,24}$/u;

export function isCoordinatorAssignedIdentityId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value === value.trim() &&
		COORDINATOR_ASSIGNED_IDENTITY_PATTERN.test(value)
	);
}

export function recipientInviteAuthoritativeIdentityId(value: {
	kind: CoordinatorRecipientInviteKind;
	assigned_identity_id?: unknown;
	target_identity_id?: unknown;
}): string {
	return String(
		value.kind === "team_member"
			? (value.assigned_identity_id ?? "")
			: (value.target_identity_id ?? ""),
	).trim();
}

export interface CoordinatorProjectInviteSummary {
	display_name: string;
	existing_memory_count: number;
}

export interface CoordinatorProjectInviteAcceptance {
	status: "accepted" | "existing";
	invite: CoordinatorInvite;
	enrollment: CoordinatorEnrollment;
	seed_enrollment: CoordinatorEnrollment | null;
	bootstrap_grant: CoordinatorBootstrapGrant | null;
}

export type CoordinatorRecipientInviteInspection =
	| {
			kind: "team_member";
			invite: CoordinatorInvite;
			policy_team_id: string;
			assigned_identity_id: string;
			reviewed_preview_digest: string;
			reviewed_intent?: RecipientReviewedIntentV1;
			bound: boolean;
	  }
	| {
			kind: "add_device";
			invite: CoordinatorInvite;
			target_identity_id: string;
			reviewed_preview_digest: string;
			reviewed_intent?: RecipientReviewedIntentV1;
			bound: boolean;
	  };

export interface CoordinatorRecipientInviteAcceptance {
	status: "accepted" | "existing";
	invite: CoordinatorInvite;
	reviewed_intent?: RecipientReviewedIntentV1;
	bootstrap_grant?: CoordinatorBootstrapGrant | null;
}

export interface CoordinatorJoinRequest {
	request_id: string;
	group_id: string;
	device_id: string;
	public_key: string;
	fingerprint: string;
	display_name: string | null;
	token: string;
	status: string;
	created_at: string;
	reviewed_at: string | null;
	reviewed_by: string | null;
}

export interface CoordinatorJoinRequestReviewResult extends CoordinatorJoinRequest {
	_no_transition?: boolean;
	bootstrap_grant?: CoordinatorBootstrapGrant | null;
}

export interface CoordinatorReviewJoinRequestBootstrapGrantInput {
	seedDeviceId: string;
	expiresAt: string;
	createdBy?: string | null;
}

export interface CoordinatorPresenceRecord {
	group_id: string;
	device_id: string;
	addresses: string[];
	expires_at: string;
}

export interface CoordinatorPeerRecord {
	device_id: string;
	public_key: string;
	fingerprint: string;
	/** Set by the coordinator for its own configured infrastructure devices, never by callers. */
	service_role?: CoordinatorServiceRole;
	rejoined_at_ms?: number;
	display_name: string | null;
	addresses: string[];
	last_seen_at: string | null;
	expires_at: string | null;
	stale: boolean;
	capabilities: Record<string, unknown>;
}

export interface CoordinatorReciprocalApproval {
	request_id: string;
	group_id: string;
	requesting_device_id: string;
	requested_device_id: string;
	status: string;
	created_at: string;
	resolved_at: string | null;
}

export interface CoordinatorBootstrapGrant {
	grant_id: string;
	group_id: string;
	seed_device_id: string;
	worker_device_id: string;
	expires_at: string;
	created_at: string;
	created_by: string | null;
	revoked_at: string | null;
}

export interface CoordinatorBootstrapGrantAuthorizationInput {
	grantId: string;
	/** Server-trusted time, not a caller-supplied expiry or clock. */
	nowMs: number;
	expectedSeed?: { groupId: string; deviceId: string; publicKey: string; fingerprint: string };
}

export type CoordinatorBootstrapGrantAuthorizationError =
	| "grant_not_found"
	| "seed_enrollment_not_found"
	| "worker_enrollment_not_found"
	| "grant_revoked"
	| "grant_expired"
	| "group_archived"
	| "device_revoked"
	| "bootstrap_authorization_unavailable";

/** A current read snapshot, not a permanent authorization capability. */
export type CoordinatorBootstrapGrantAuthorizationResult =
	| {
			kind: "authorized";
			authorizationVersion: 1;
			grant: CoordinatorBootstrapGrant;
			seedEnrollment: CoordinatorEnrollment;
			workerEnrollment: CoordinatorEnrollment;
	  }
	| { kind: "rejected"; error: CoordinatorBootstrapGrantAuthorizationError };

export interface CoordinatorScope {
	scope_id: string;
	label: string;
	kind: string;
	authority_type: string;
	coordinator_id: string | null;
	group_id: string | null;
	manifest_issuer_device_id: string | null;
	membership_epoch: number;
	manifest_hash: string | null;
	status: string;
	created_at: string;
	updated_at: string;
}

export interface CoordinatorScopeMembership {
	scope_id: string;
	device_id: string;
	role: string;
	status: string;
	membership_epoch: number;
	coordinator_id: string | null;
	group_id: string | null;
	manifest_issuer_device_id: string | null;
	manifest_hash: string | null;
	signed_manifest_json: string | null;
	updated_at: string;
}

export type CoordinatorScopeMembershipAuditAction = "grant" | "revoke";

export interface CoordinatorScopeAuthorizationInput {
	groupId: string;
	scopeId: string;
}

/** Current storage snapshot only; neither account-session proof nor a permanent permission. */
export type CoordinatorScopeAuthorizationResult =
	| {
			kind: "authorized";
			authorizationVersion: 1;
			scope: CoordinatorScope;
			members: Array<{
				membership: CoordinatorScopeMembership;
				enrollment: CoordinatorEnrollment;
				keyId: string;
			}>;
	  }
	| {
			kind: "rejected";
			error:
				| "scope_not_found"
				| "scope_inactive"
				| "scope_source_mismatch"
				| "group_archived"
				| "scope_authorization_unavailable";
	  };

export interface CoordinatorScopeMembershipAuditEvent {
	event_id: number;
	effect_id: string | null;
	action: CoordinatorScopeMembershipAuditAction;
	scope_id: string;
	device_id: string;
	role: string | null;
	status: string;
	membership_epoch: number;
	previous_role: string | null;
	previous_status: string | null;
	previous_membership_epoch: number | null;
	coordinator_id: string | null;
	group_id: string | null;
	actor_type: string | null;
	actor_id: string | null;
	manifest_hash: string | null;
	created_at: string;
}

export interface CoordinatorEnrollDeviceInput {
	deviceId: string;
	fingerprint: string;
	publicKey: string;
	displayName?: string | null;
	/** Null or omitted means the enrollment has no authoritative issuance binding. */
	identityId?: string | null;
}

export interface CoordinatorCreateInviteInput {
	groupId: string;
	policy: string;
	expiresAt: string;
	createdBy?: string | null;
	operationId?: string | null;
	reviewedProjectSetDigest?: string | null;
	inviterActorId?: string | null;
	inviterDisplayName?: string | null;
	inviterDeviceId?: string | null;
	pendingPersonId?: string | null;
	projectSummaries?: CoordinatorProjectInviteSummary[] | null;
	projectIntent?: Array<CoordinatorProjectInviteSummary & { canonical_identity: string }> | null;
	inviteKind?: CoordinatorInviteKind | null;
	policyTeamId?: string | null;
	targetIdentityId?: string | null;
	reviewedPreviewDigest?: string | null;
	reviewedIntent?: unknown;
}

export interface CoordinatorConsumeProjectInviteInput {
	/** Internal result of verifying the exact join request, never read from JSON. */
	joinProofVerified?: boolean;
	token: string;
	operationId: string;
	deviceId: string;
	publicKey: string;
	fingerprint: string;
	recipientActorId: string;
	recipientDisplayName: string;
	deviceDisplayName: string;
	/** Runtime-authoritative timestamp used for expiry, binding, and grant creation. */
	now: string;
}

export interface CoordinatorInspectRecipientInviteInput {
	token: string;
	now: string;
}

export interface CoordinatorConsumeRecipientInviteInput {
	/** Internal result of verifying the exact join request, never read from JSON. */
	joinProofVerified?: boolean;
	/** Internal server-config namespace only; never accepted from invite HTTP JSON. */
	coordinatorId?: string;
	token: string;
	inviteKind: CoordinatorRecipientInviteKind;
	identityId: string;
	deviceId: string;
	publicKey: string;
	fingerprint: string;
	recipientDisplayName?: string | null;
	deviceDisplayName?: string | null;
	/** Runtime-authoritative timestamp used for expiry and binding. */
	now: string;
}

export interface CoordinatorCreateJoinRequestInput {
	/** Internal invitation row ID resolved from the request token. */
	inviteId?: string;
	groupId: string;
	deviceId: string;
	publicKey: string;
	fingerprint: string;
	displayName?: string | null;
	token: string;
}

export interface CoordinatorReviewJoinRequestInput {
	requestId: string;
	approved: boolean;
	reviewedBy?: string | null;
	bootstrapGrant?: CoordinatorReviewJoinRequestBootstrapGrantInput | null;
}

export interface CoordinatorUpsertPresenceInput {
	groupId: string;
	deviceId: string;
	addresses: string[];
	ttlS: number;
	capabilities?: Record<string, unknown> | null;
}

export interface CoordinatorCreateReciprocalApprovalInput {
	groupId: string;
	requestingDeviceId: string;
	requestedDeviceId: string;
	/** Complete only this exact pending request in the reverse direction. */
	expectedIncomingRequestId?: string;
}

export const RECIPROCAL_APPROVAL_REQUEST_CHANGED = "reciprocal_approval_request_changed" as const;

export class CoordinatorReciprocalApprovalRequestChangedError extends Error {
	readonly code = RECIPROCAL_APPROVAL_REQUEST_CHANGED;

	constructor() {
		super(RECIPROCAL_APPROVAL_REQUEST_CHANGED);
		this.name = "CoordinatorReciprocalApprovalRequestChangedError";
	}
}

export interface CoordinatorCreateBootstrapGrantInput {
	groupId: string;
	seedDeviceId: string;
	workerDeviceId: string;
	expiresAt: string;
	createdBy?: string | null;
}

export interface CoordinatorCreateScopeInput {
	scopeId: string;
	label: string;
	kind?: string | null;
	authorityType?: string | null;
	coordinatorId?: string | null;
	groupId?: string | null;
	manifestIssuerDeviceId?: string | null;
	membershipEpoch?: number | null;
	manifestHash?: string | null;
	status?: string | null;
}

export interface CoordinatorUpdateScopeInput {
	/** Internal sharing-domain identifier (`scope_id`). */
	scopeId: string;
	/** User-facing Sharing domain label. Omitted fields keep existing metadata. */
	label?: string | null;
	kind?: string | null;
	authorityType?: string | null;
	coordinatorId?: string | null;
	groupId?: string | null;
	manifestIssuerDeviceId?: string | null;
	membershipEpoch?: number | null;
	manifestHash?: string | null;
	status?: string | null;
}

export interface CoordinatorListScopesInput {
	coordinatorId?: string | null;
	groupId?: string | null;
	status?: string | null;
	includeInactive?: boolean;
}

export interface CoordinatorGrantScopeMembershipInput {
	effectId: string;
	scopeId: string;
	deviceId: string;
	role?: string | null;
	membershipEpoch?: number | null;
	/** Optional assertion; persisted authority is derived from the referenced scope. */
	coordinatorId?: string | null;
	/** Optional assertion; persisted authority is derived from the referenced scope. */
	groupId?: string | null;
	manifestIssuerDeviceId?: string | null;
	manifestHash?: string | null;
	signedManifestJson?: string | null;
	actorType?: string | null;
	actorId?: string | null;
}

export interface CoordinatorRevokeScopeMembershipInput {
	effectId: string;
	scopeId: string;
	deviceId: string;
	/** Optional assertion; persisted authority is derived from the referenced scope. */
	groupId?: string | null;
	membershipEpoch?: number | null;
	manifestHash?: string | null;
	signedManifestJson?: string | null;
	actorType?: string | null;
	actorId?: string | null;
}

export interface CoordinatorListScopeMembershipAuditInput {
	scopeId: string;
	deviceId?: string | null;
	limit?: number | null;
}

export interface CoordinatorListReciprocalApprovalsInput {
	groupId: string;
	deviceId: string;
	direction: "incoming" | "outgoing";
	status?: string;
}

export interface CoordinatorStore
	extends CoordinatorDeviceRevocationStore,
		CoordinatorDeviceRemovalStore,
		CoordinatorTeamMemberRemovalStore,
		CoordinatorTeamGroupBindingStore,
		CoordinatorInviteRevocationStore,
		Partial<CoordinatorAuthSchemaStore> {
	close(): Promise<void>;
	/** Invitations that name a person by email. No other invitation path reads them. */
	readonly personInvitations?: PersonInvitationOperations;
	readSourceAttachmentHistory?(
		groupId: string,
		sourceScopeId: string,
	): Promise<LegacySourceHistory | null>;
	acknowledgeSourceAttachment?(
		key: AttachmentKey,
		proof: SourceAttachmentAckProof,
	): Promise<SourceAttachmentAckResult>;
	recoverSourceAttachment?(
		key: AttachmentKey,
		action: SourceAttachmentRecoveryAction,
		proof: SourceAttachmentAckProof,
	): Promise<SourceAttachmentRecoveryResult>;
	/** Reads and edits who a Space admits, in a group that manages its Spaces here. */
	readonly spaceAudiences?: SpaceAudienceOperations;
	/** Previews what the coordinator would change when it starts to manage a group's Spaces. */
	readonly groupAdoption?: GroupAdoptionOperations;
	/** Fills in the coordinator's own ID on a Space that was created without one. */
	readonly spaceCoordinatorIds?: SpaceCoordinatorIdOperations;
	/** Remembers which own entries of removed people's devices an admin kept. Changes no access. */
	readonly keptAccess?: KeptAccessOperations;
	/** Reads and edits a Team's roster, in a group that manages its Spaces here. */
	readonly teamRosters?: TeamRosterEditOperations;
	/** An admin's review and approval of anyone who accepted a Team invitation. */
	readonly personInvitationReviews?: PersonInvitationReviewOperations;
	/** Approves a linked person's Team invitation, for the reviews above. */
	readonly personTeamApprovals?: PersonTeamApprovalOperations;
	readonly personSpaceApprovals?: PersonSpaceApprovalOperations;
	/** What a first-time person's own sign-in and joining work on. */
	firstTimeInvitationStorage?(): FirstTimeInvitationStorage;
	previewOrPrepareSourceAttachment?(
		request: SourceAttachmentApprovalRequest,
		proof: { deviceId: string; keyId: string },
	): Promise<SourceAttachmentApprovalResult>;
	commitSourceAttachment?(
		request: SourceAttachmentCommitRequest,
		proof: {
			deviceId: string;
			keyId: string;
		},
	): Promise<SourceAttachmentCommitResult>;
	createGroup(groupId: string, displayName?: string | null): Promise<void>;
	getGroup(groupId: string): Promise<CoordinatorGroup | null>;
	listGroups(includeArchived?: boolean): Promise<CoordinatorGroup[]>;
	renameGroup(groupId: string, displayName: string): Promise<boolean>;
	archiveGroup(groupId: string, archivedAt?: string): Promise<boolean>;
	unarchiveGroup(groupId: string): Promise<boolean>;
	enrollDevice(
		groupId: string,
		opts: CoordinatorEnrollDeviceInput,
		invitation?: { inviteId: string },
	): Promise<void>;
	listEnrolledDevices(groupId: string, includeDisabled?: boolean): Promise<CoordinatorEnrollment[]>;
	getEnrollment(
		groupId: string,
		deviceId: string,
		includeDisabled?: boolean,
	): Promise<CoordinatorEnrollment | null>;
	renameDevice(groupId: string, deviceId: string, displayName: string): Promise<boolean>;
	setDeviceEnabled(groupId: string, deviceId: string, enabled: boolean): Promise<boolean>;
	removeDevice(groupId: string, deviceId: string): Promise<boolean>;
	recordNonce(deviceId: string, nonce: string, createdAt: string): Promise<boolean>;
	cleanupNonces(cutoff: string): Promise<void>;
	/** The returned record carries the bearer token in `token`; stored rows keep a placeholder. */
	createInvite(opts: CoordinatorCreateInviteInput): Promise<CoordinatorInvite>;
	getInviteByOperationId(groupId: string, operationId: string): Promise<CoordinatorInvite | null>;
	/** Looks an invitation up by the digest of a presented token only. A lookup writes nothing. */
	getInviteByToken(token: string): Promise<CoordinatorInvite | null>;
	getInviteByTokenForInspection(token: string): Promise<CoordinatorInvite | null>;
	/** One batch of the admin backfill of invitation token digests. */
	fillInviteTokenDigests(limit: number): Promise<InviteTokenDigestProgress>;
	/**
	 * Records this build's invitation token lookup version in the database's metadata.
	 * Only admin steps call it: the digest backfill and the lookup floor routes.
	 */
	recordInviteTokenLookupVersion(): Promise<boolean>;
	/** The invitation token lookup versions the database records. */
	inviteTokenLookupFence(): Promise<InviteTokenLookupFence>;
	/** Records an operator's confirmation of the minimum lookup version of every serving build. */
	raiseInviteTokenLookupFloor(version: number): Promise<InviteTokenLookupFence>;
	/**
	 * The bearer token of a stored invitation, decrypted for its link, or null once
	 * consumed. Throws `InviteTokenSealError` without a key or sealed token storage,
	 * and `invite_link_unavailable` for a row it cannot rebuild a link from.
	 */
	inviteLinkToken(invite: CoordinatorInvite): Promise<string | null>;
	/** One backfill batch that seals stored plaintext tokens. */
	sealStoredInviteTokens(limit: number): Promise<InviteTokenSealProgress>;
	inspectRecipientInvite(
		opts: CoordinatorInspectRecipientInviteInput,
	): Promise<CoordinatorRecipientInviteInspection | null>;
	consumeProjectInvite(
		opts: CoordinatorConsumeProjectInviteInput,
	): Promise<CoordinatorProjectInviteAcceptance>;
	consumeRecipientInvite(
		opts: CoordinatorConsumeRecipientInviteInput,
	): Promise<CoordinatorRecipientInviteAcceptance>;
	listInvites(groupId: string): Promise<CoordinatorInvite[]>;
	createJoinRequest(opts: CoordinatorCreateJoinRequestInput): Promise<CoordinatorJoinRequest>;
	listJoinRequests(groupId: string, status?: string): Promise<CoordinatorJoinRequest[]>;
	reviewJoinRequest(
		opts: CoordinatorReviewJoinRequestInput,
	): Promise<CoordinatorJoinRequestReviewResult | null>;
	createReciprocalApproval(
		opts: CoordinatorCreateReciprocalApprovalInput,
	): Promise<CoordinatorReciprocalApproval>;
	createBootstrapGrant(
		opts: CoordinatorCreateBootstrapGrantInput,
	): Promise<CoordinatorBootstrapGrant>;
	createScope(opts: CoordinatorCreateScopeInput): Promise<CoordinatorScope>;
	updateScope(opts: CoordinatorUpdateScopeInput): Promise<CoordinatorScope | null>;
	listScopes(opts?: CoordinatorListScopesInput): Promise<CoordinatorScope[]>;
	getScopeAuthorization(
		input: CoordinatorScopeAuthorizationInput,
	): Promise<CoordinatorScopeAuthorizationResult>;
	/** The requester's Spaces in the group and their members, from one transaction. */
	readGroupView(requester: GroupViewRequester): Promise<GroupViewResult>;
	readCommittedManagedTransferPermission?(
		request: ManagedTransferPermissionRequest,
	): Promise<ManagedTransferAuthoritySnapshot | null>;
	/** Accept commands only from the handler after it authenticates the endpoint's role. */
	applyManagedTransferPermit?(request: ManagedTransferPermissionRequest): Promise<boolean>;
	grantScopeMembership(
		opts: CoordinatorGrantScopeMembershipInput,
	): Promise<CoordinatorScopeMembership>;
	revokeScopeMembership(opts: CoordinatorRevokeScopeMembershipInput): Promise<boolean>;
	/** Throws when the group's state can't be read. */
	readGroupAccessState(groupId: string): Promise<GroupAccessState>;
	listScopeMemberships(
		scopeId: string,
		includeRevoked?: boolean,
	): Promise<CoordinatorScopeMembership[]>;
	/**
	 * List one device's memberships across every scope, ordered by scope_id.
	 *
	 * Answers "which scopes is this device in" with a single indexed lookup,
	 * rather than reading every member of every scope one scope at a time.
	 */
	listDeviceScopeMemberships(
		deviceId: string,
		includeRevoked?: boolean,
	): Promise<CoordinatorScopeMembership[]>;
	listScopeMembershipAuditEvents(
		opts: CoordinatorListScopeMembershipAuditInput,
	): Promise<CoordinatorScopeMembershipAuditEvent[]>;
	/** Record a Project's Space (ADR 0009). The caller must have checked the admin secret. */
	setProjectSpace(input: CoordinatorSetProjectSpaceInput): Promise<CoordinatorProjectSpaceChange>;
	/** Records in the group, or only those whose Space is listed. */
	listProjectSpaces(
		groupId: string,
		scopeIds?: readonly string[],
	): Promise<CoordinatorProjectSpaceRecord[]>;
	/** The revision of a Project's last change, a deletion included, or null when it has none. */
	lastProjectSpaceChange(groupId: string, projectName: string): Promise<number | null>;
	/** The access revision of each Space of the group that has managed access. */
	listSpaceAccessRevisions(groupId: string): Promise<Array<{ scope_id: string; revision: number }>>;
	/** Changes that moved a Project into or out of the listed Spaces, oldest first. */
	listProjectSpaceChanges(
		input: CoordinatorListProjectSpaceChangesInput,
	): Promise<CoordinatorProjectSpaceChange[]>;
	getBootstrapGrant(grantId: string): Promise<CoordinatorBootstrapGrant | null>;
	getBootstrapGrantAuthorization(
		input: CoordinatorBootstrapGrantAuthorizationInput,
	): Promise<CoordinatorBootstrapGrantAuthorizationResult>;
	listBootstrapGrants(groupId: string): Promise<CoordinatorBootstrapGrant[]>;
	revokeBootstrapGrant(grantId: string, revokedAt?: string): Promise<boolean>;
	listReciprocalApprovals(
		opts: CoordinatorListReciprocalApprovalsInput,
	): Promise<CoordinatorReciprocalApproval[]>;
	createLegacyTeamCompletion(
		groupId: string,
		manifest: CoordinatorLegacyTeamCompletionManifestV1,
	): Promise<CoordinatorLegacyTeamCompletionWriteResult>;
	getLegacyTeamCompletion(
		groupId: string,
		candidateRef: string,
	): Promise<CoordinatorLegacyTeamCompletionManifestV1 | null>;
	listLegacyTeamCompletions(groupIds: string[]): Promise<CoordinatorLegacyTeamCompletionRecord[]>;
	upsertPresence(opts: CoordinatorUpsertPresenceInput): Promise<CoordinatorPresenceRecord>;
	listGroupPeers(groupId: string, requestingDeviceId: string): Promise<CoordinatorPeerRecord[]>;
}

export interface CoordinatorBootstrapGrantVerification {
	authorization_version: 1;
	grant: CoordinatorBootstrapGrant;
	seed_enrollment: CoordinatorEnrollment;
	worker_enrollment: CoordinatorEnrollment;
}
