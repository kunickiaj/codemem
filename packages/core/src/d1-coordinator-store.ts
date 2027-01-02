import { AccountChangeOperations } from "./coordinator-account-change.js";
import {
	type ConnectionSchemaState,
	readConnectionSchemaState,
} from "./coordinator-account-connection-schema.js";
import { AccountLinkStatusOperations } from "./coordinator-account-link-status.js";
import { AccountOwnerTargetOperations } from "./coordinator-account-owner-target.js";
import {
	AuthAccountProfileOperations,
	type CoordinatorAuthAccountProfileInput,
} from "./coordinator-auth-account-profile.js";
import {
	type CoordinatorAuthBrowserConfig,
	type CoordinatorAuthBrowserTransactionConsumeInput,
	type CoordinatorAuthBrowserTransactionMaintenanceOptions,
	type CoordinatorAuthBrowserTransactionRetirementOptions,
	type CoordinatorAuthBrowserTransactionScope,
	type CoordinatorAuthBrowserTransactionStartInput,
	CoordinatorAuthBrowserTransactions,
	type CoordinatorAuthLinkBrowserTransactionResolveInput,
	type CoordinatorAuthSigninBrowserTransactionCancelInput,
} from "./coordinator-auth-browser-transaction.js";
import {
	AUTH_CONTROLLER_ACTIVE_SQL,
	AUTH_CONTROLLER_CONFLICT_SQL,
	AUTH_CONTROLLER_CURRENT_ENROLLMENT_SQL,
	AUTH_CONTROLLER_ENROLLMENT_SQL,
	AUTH_CONTROLLER_REVOKE_SQL,
	authControllerAuthorityValues,
	authControllerConflictValues,
	authControllerRetryResult,
	authControllerSubjectOwnerConflictValues,
	authControllerUnavailableResult,
	type CoordinatorAuthControllerAttestation,
	type CoordinatorAuthControllerCreateResult,
	type CoordinatorAuthControllerReviewInput,
	type CoordinatorAuthControllerSubjectOwnerInput,
	captureAuthControllerReview,
	isAuthControllerId,
	isAuthControllerUniqueError,
} from "./coordinator-auth-controller.js";
import {
	type ControllerHistoryInput,
	captureControllerHistory,
} from "./coordinator-auth-controller-history.js";
import { AUTH_CONTROLLER_SUBJECT_OWNER_CONFLICT_SQL } from "./coordinator-auth-controller-owner.js";
import {
	controllerActiveStatement,
	controllerEligibleStatement,
	controllerInsertStatement,
	readControllerReview,
} from "./coordinator-auth-controller-read-set.js";
import { readHeadlessLinkBackend } from "./coordinator-auth-headless-schema.js";
import {
	type AuthLinkBackend,
	AuthLinkOperations,
	type AuthLinkStatement,
} from "./coordinator-auth-link.js";
import type {
	CoordinatorAuthLinkClaimInput,
	CoordinatorAuthLinkConfig,
	CoordinatorAuthLinkConfirmInput,
	CoordinatorAuthLinkCreateInput,
	CoordinatorAuthLinkFailInput,
	CoordinatorAuthLinkFinalizeInput,
	CoordinatorAuthLinkMaintenanceOptions,
	CoordinatorAuthLinkOidcInput,
	CoordinatorAuthLinkOptions,
	CoordinatorAuthLinkRequester,
} from "./coordinator-auth-link-contract.js";
import type {
	CoordinatorAuthHeadlessBrowserStartInput,
	CoordinatorAuthLinkHeadlessApprovalInput,
	CoordinatorAuthLinkHeadlessCreateInput,
	CoordinatorAuthLinkHeadlessFinalizeInput,
} from "./coordinator-auth-link-headless.js";
import { isSnapshotChanged, requireReadBatch, snapshotGuard } from "./coordinator-auth-read-set.js";
import {
	assertCoordinatorAuthSchema,
	CoordinatorAuthSchemaUpgradeRequiredError,
	withCoordinatorAuthSchema,
} from "./coordinator-auth-schema.js";
import { AuthSessionOperations } from "./coordinator-auth-session.js";
import type {
	CoordinatorAuthAccountSignInInput,
	CoordinatorAuthBoundLinkSessionRedeemInput,
	CoordinatorAuthLinkSessionRedeemInput,
	CoordinatorAuthSessionPurgeOptions,
	CoordinatorAuthSessionScope,
} from "./coordinator-auth-session-contract.js";
import {
	BOOTSTRAP_AUTHORIZATION_SOURCE_SQL,
	type BootstrapAuthorizationRow,
	bootstrapAuthorizationDecision,
	bootstrapAuthorizationResult,
	bootstrapAuthorizationSourceError,
	captureBootstrapAuthorizationInput,
	rejectBootstrapAuthorization,
} from "./coordinator-bootstrap-grant-authorization.js";
import {
	BOOTSTRAP_PARTICIPANT_SOURCE_SQL,
	BOOTSTRAP_PARTICIPANTS_REVOKED_SQL,
	BOOTSTRAP_RAW_INSERT_SQL,
	type BootstrapParticipantSource,
	bootstrapRawInsertValues,
	captureBootstrapParticipantSource,
} from "./coordinator-bootstrap-grant-issuance.js";
import { readDeviceRebindBackend } from "./coordinator-device-rebind-schema.js";
import { readDeviceRejoinBackend } from "./coordinator-device-rejoin-schema.js";
import {
	type CoordinatorFillEnrollmentKeyIdsOptions,
	type CoordinatorRemoveEnrollmentInput,
	DEVICE_REMOVAL_SCHEMA_READINESS_SQL,
	type DeviceRemovalBackend,
	DeviceRemovalOperations,
	enrollmentKeyIdColumn,
	enrollmentKeyIdSql,
	inviteInsertSql,
	joinRequestRemovalSeqSql,
	type RemovalColumnSql,
	rethrowDeviceRemovedAbort,
} from "./coordinator-device-removal.js";
import type { CoordinatorRemoveDeviceEnrollmentsInput } from "./coordinator-device-removal-commit.js";
import type { CoordinatorListDeviceRemovalsInput } from "./coordinator-device-removal-list.js";
import type { CoordinatorDeviceRemovalPreviewInput } from "./coordinator-device-removal-target.js";
import {
	type CoordinatorCreateDeviceRevocationInput,
	type CoordinatorListDeviceRevocationsInput,
	type CoordinatorRecordAuthorizedNonceInput,
	DEVICE_REVOCATION_SUBJECT_EXISTS_SQL,
	DeviceRevocationOperations,
} from "./coordinator-device-revocation.js";
import { DEVICE_DISABLED, disabledEnrollment } from "./coordinator-disabled-enrollment.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import {
	ENROLLMENT_OWNERSHIP_COLUMNS,
	withEnrollmentOwnership,
} from "./coordinator-enrollment-ownership.js";
import { grantAccessAfterEvent } from "./coordinator-event-grants.js";
import type { FirstTimeInvitationStorage } from "./coordinator-first-time-invitation-start.js";
import {
	adoptedCoordinator,
	assertGroupAccessOpen,
	assertJobMayEndAccess,
	type GroupAccessState,
	groupAccessState,
	groupAccessStorage,
	groupAccessUnavailable,
	groupAccessVerdict,
	isReconciliationRequest,
	jobEndingGroups,
	listedGroups,
} from "./coordinator-group-access-gate.js";
import {
	type GroupAdoptionOperations,
	groupAdoptionOperations,
} from "./coordinator-group-adoption-commit.js";
import {
	type GroupViewRequester,
	type GroupViewResult,
	readGroupView,
} from "./coordinator-group-view.js";
import {
	type CoordinatorIdentityGroupGrant,
	type CoordinatorIdentityGroupGrantIssueInput,
	type CoordinatorIdentityGroupGrantIssueResult,
	type CoordinatorIdentityGroupGrantRevokeInput,
	type CoordinatorIdentityGroupGrantScope,
	captureIdentityGroupGrantInput,
	IDENTITY_GROUP_GRANT_INSERT_SQL,
	IDENTITY_GROUP_GRANT_LIST_SQL,
	IDENTITY_GROUP_GRANT_RETRY_SQL,
	IDENTITY_GROUP_GRANT_REVOKE_SQL,
	IDENTITY_GROUP_GRANT_SOURCE_SQL,
} from "./coordinator-identity-group-grant.js";
import {
	type CoordinatorRevokeInviteInput,
	InviteRevocationOperations,
} from "./coordinator-invite-revocation.js";
import type { InviteTokenLookupFence } from "./coordinator-invite-token-fence.js";
import {
	CONSUMED_INVITE_TOKEN_CLEAR_SQL,
	type InviteTokenKeyInput,
	inviteTokenKeysFromEnv,
	joinRequestStoredToken,
} from "./coordinator-invite-token-seal.js";
import {
	type InviteTokenDigestProgress,
	type InviteTokenSealProgress,
	InviteTokenStorage,
	inviteRenewal,
} from "./coordinator-invite-token-storage.js";
import {
	assertJoinReviewConfirmation,
	JOIN_REVIEW_COLUMNS,
	joinReviewGuardEvidence,
	joinReviewResultChanges,
} from "./coordinator-join-review-guards.js";
import { type KeptAccessOperations, keptAccessOperations } from "./coordinator-kept-access.js";
import {
	captureLegacyCompletionOwnerProof,
	legacyCompletionOwnerProofSql,
} from "./coordinator-legacy-completion-owner-proof.js";
import {
	assertLegacyDeviceScope,
	captureLegacyEnrollment,
	captureLegacyEnrollmentPublicKey,
	captureLegacyProjectInviteInput,
	DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL,
	enableMembershipEpochStatement,
	type LegacyEnrollmentStatement,
	legacyDeviceAuthorizationFailure,
	legacyDeviceDenial,
	legacyDeviceWriteChanges,
	legacyEnableDenialStatement,
	legacyEnableDenied,
	legacyEnableWriteStatement,
	legacyEnrollmentDenialStatement,
	legacyEnrollmentWriteStatements,
	legacyEnrollmentWritten,
	legacyProjectInviteOwnershipEvidence,
} from "./coordinator-legacy-device-ownership.js";
import {
	assertLegacyMembershipFence,
	legacyMembershipFenceStorage,
	legacyMembershipFenceUnavailable,
	legacyMembershipFenceVerdict,
} from "./coordinator-legacy-membership-fence.js";
import {
	LEGACY_OWNER_INPUT_SQL,
	LEGACY_OWNER_KEYS_SQL,
	LEGACY_OWNER_SOURCE_CURRENT_SQL,
	legacyCompletionInsertStatement,
	legacyCompletionWriteResult,
	legacyOwnerKeyMetadata,
} from "./coordinator-legacy-owner-compatibility.js";
import type {
	CoordinatorLegacyTeamCompletionManifestV1,
	CoordinatorLegacyTeamCompletionRecord,
	CoordinatorLegacyTeamCompletionScopeBinding,
	CoordinatorLegacyTeamCompletionWriteResult,
} from "./coordinator-legacy-team-completion.js";
import {
	COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BATCH_BYTES,
	COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES,
	COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_RECORDS,
	CoordinatorLegacyTeamCompletionConflictError,
	canonicalCoordinatorLegacyTeamCompletionManifestJson,
	normalizeCoordinatorLegacyTeamCompletionCandidateRef,
	normalizeCoordinatorLegacyTeamCompletionGroupIds,
	normalizeCoordinatorLegacyTeamCompletionManifest,
	requireCoordinatorLegacyTeamCompletionScopeBindings,
	requireCoordinatorLegacyTeamCompletionTeamBinding,
} from "./coordinator-legacy-team-completion.js";
import {
	assertMatchingMembershipEffectReceipt,
	assertScopeMembershipNotRevoked,
	type CoordinatorMembershipEffectReceipt,
	CoordinatorMembershipError,
	ENDING_WITH_REASONS_SQL,
	grantMembershipEffectRequestJson,
	membershipFromEffectReceipt,
	normalizeMembershipEffectId,
	revokeMembershipEffectRequestJson,
} from "./coordinator-membership-effects.js";
import { membershipGrantStatement } from "./coordinator-membership-enrollment.js";
import {
	type NegativeOwnerGuards,
	readNegativeOwnerConsistency,
} from "./coordinator-owner-negative-read-set.js";
import { OwnerResolutionReviewOperations } from "./coordinator-owner-resolution-review.js";
import {
	CAPTURE_PEER_ENROLLMENTS_SQL,
	type CapturedPeerEnrollment,
	capturePeerEnrollments,
	READ_CURRENT_PEERS_SQL,
	requirePeerDiscoveryRows,
} from "./coordinator-peer-discovery.js";
import type { CoordinatorPeerRemovalLookupInput } from "./coordinator-peer-removal-query.js";
import { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import {
	type PersonInvitationReviewOperations,
	personInvitationReviewOperations,
} from "./coordinator-person-invitation-review.js";
import {
	type PersonSpaceApprovalOperations,
	personSpaceApprovalOperations,
} from "./coordinator-person-invitation-space-approval.js";
import {
	type PersonTeamApprovalOperations,
	personTeamApprovalOperations,
} from "./coordinator-person-invitation-team-approval.js";
import { selectDeviceListingCapabilities } from "./coordinator-presence-capabilities.js";
import {
	PROJECT_INVITE_IDENTITY_IN_USE,
	projectInviteGuardEvidence,
} from "./coordinator-project-invite-guards.js";
import {
	type CoordinatorListProjectSpaceChangesInput,
	type CoordinatorProjectSpaceChange,
	type CoordinatorProjectSpaceRecord,
	type CoordinatorSetProjectSpaceInput,
	lastProjectSpaceChange,
	listProjectSpaceChanges,
	listProjectSpaces,
	listSpaceAccessRevisions,
	type ProjectSpaceSql,
	setProjectSpace,
} from "./coordinator-project-space-store.js";
import {
	readRecipientOwnerConsistency,
	validateRecipientOwnerInput,
} from "./coordinator-recipient-owner-consistency.js";
import { ResolvedAccountOwnerStatusOperations } from "./coordinator-resolved-account-owner-status.js";
import {
	groupsRestoringDevice,
	groupsRestoringGroup,
	groupsRestoringSpace,
	guardRestoredAccess,
	type RestoredAccessGuard,
} from "./coordinator-restored-access.js";
import {
	type CapturedScopeMember,
	captureScopeAuthorizationInput,
	ENROLLMENT_FIELDS,
	enrollmentFieldsSql,
	isCurrentScopeMember,
	MEMBERSHIP_FIELDS,
	parseScopeAuthorizationMembers,
	READ_SCOPE_AUTHORIZATION_SQL,
	requireScopeAuthorizationRecord,
	SCOPE_FIELDS,
	scopeAuthorizationError,
	usableDeviceIdSql,
} from "./coordinator-scope-authorization.js";
import {
	emptyAudienceInsert,
	emptyAudienceWrittenSql,
	noMembershipsSql,
	scopePolicyUpdate,
	spaceForAdoptedGroup,
} from "./coordinator-scope-policy-update.js";
import { SourceAttachmentOperations } from "./coordinator-source-attachment-operations.js";
import {
	type SpaceAudienceOperations,
	spaceAudienceOperations,
} from "./coordinator-space-audience-operations.js";
import {
	type SpaceCoordinatorIdOperations,
	spaceCoordinatorIdOperations,
} from "./coordinator-space-coordinator-id.js";
import type {
	CoordinatorBootstrapGrant,
	CoordinatorBootstrapGrantAuthorizationInput,
	CoordinatorBootstrapGrantAuthorizationResult,
	CoordinatorConsumeProjectInviteInput,
	CoordinatorConsumeRecipientInviteInput,
	CoordinatorCreateBootstrapGrantInput,
	CoordinatorCreateInviteInput,
	CoordinatorCreateJoinRequestInput,
	CoordinatorCreateReciprocalApprovalInput,
	CoordinatorCreateScopeInput,
	CoordinatorEnrollDeviceInput,
	CoordinatorEnrollment,
	CoordinatorGrantScopeMembershipInput,
	CoordinatorGroup,
	CoordinatorInspectRecipientInviteInput,
	CoordinatorInvite,
	CoordinatorJoinRequest,
	CoordinatorJoinRequestReviewResult,
	CoordinatorListReciprocalApprovalsInput,
	CoordinatorListScopeMembershipAuditInput,
	CoordinatorListScopesInput,
	CoordinatorPeerRecord,
	CoordinatorPresenceRecord,
	CoordinatorProjectInviteAcceptance,
	CoordinatorRecipientInviteAcceptance,
	CoordinatorRecipientInviteInspection,
	CoordinatorReciprocalApproval,
	CoordinatorReviewJoinRequestInput,
	CoordinatorRevokeScopeMembershipInput,
	CoordinatorScope,
	CoordinatorScopeAuthorizationInput,
	CoordinatorScopeAuthorizationResult,
	CoordinatorScopeMembership,
	CoordinatorScopeMembershipAuditEvent,
	CoordinatorStore,
	CoordinatorUpdateScopeInput,
	CoordinatorUpsertPresenceInput,
} from "./coordinator-store-contract.js";
import {
	CoordinatorReciprocalApprovalRequestChangedError,
	normalizeInviteExpiresAt,
	recipientInviteAuthoritativeIdentityId,
} from "./coordinator-store-contract.js";
import {
	clean,
	inspectCoordinatorRecipientInvite as inspectInvite,
	mergeCoordinatorAddresses,
	normalizeCoordinatorAuditLimit,
	normalizeCoordinatorBootstrapGrantInput,
	normalizeCoordinatorBootstrapGrantRequest,
	normalizeCoordinatorCreateScopeInput,
	normalizeCoordinatorGrantScopeMembershipInput,
	normalizeCoordinatorInviteMetadata,
	normalizeCoordinatorRevokeScopeMembershipInput,
	revokedMembershipEpoch,
} from "./coordinator-store-input-rules.js";
import { TeamGroupBindingOperations } from "./coordinator-team-group-bindings.js";
import { removalInvitationOperations } from "./coordinator-team-member-removal-invitations.js";
import {
	type CoordinatorListTeamMemberRemovalsInput,
	type CoordinatorRecordTeamMemberRemovalInput,
	TeamMemberRemovalOperations,
} from "./coordinator-team-member-removals.js";
import {
	type TeamRosterEditOperations,
	teamRosterEditOperations,
} from "./coordinator-team-roster-commit.js";
import { adoptedTurnOnGuards } from "./coordinator-turn-on.js";
import { storedDeviceNameOrNull } from "./project-invite-identity.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

interface D1RunResultLike {
	meta?: {
		changes?: number;
	};
}

/**
 * Experimental D1 adapter scaffold.
 *
 * This is intentionally internal for now while the sync-only store contract
 * is still being validated against an async backend shape.
 */

export interface D1PreparedStatementLike {
	bind(...values: unknown[]): D1PreparedStatementLike;
	first<T = unknown>(): Promise<T | null>;
	run(): Promise<unknown>;
	all<T = unknown>(): Promise<{ results?: T[] }>;
	raw<T = unknown>(): Promise<T[]>;
}

export interface D1DatabaseLike {
	prepare(query: string): D1PreparedStatementLike;
	batch?(statements: D1PreparedStatementLike[]): Promise<unknown[]>;
	exec?(query: string): Promise<unknown>;
}

function rowToRecord<T>(row: unknown): T {
	if (row == null) throw new Error("expected row");
	return row as T;
}

function rowToEnrollmentWithPresence(row: unknown): CoordinatorEnrollment {
	const record = rowToRecord<Record<string, unknown>>(row);
	const {
		presence_capabilities_json: capabilitiesJson,
		presence_expires_at: expiresAt,
		...base
	} = record;
	if (typeof expiresAt !== "string" || typeof capabilitiesJson !== "string") {
		return base as unknown as CoordinatorEnrollment;
	}
	try {
		const capabilities = JSON.parse(capabilitiesJson) as unknown;
		if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
			return base as unknown as CoordinatorEnrollment;
		}
		return {
			...(base as unknown as CoordinatorEnrollment),
			presence_expires_at: expiresAt,
			presence_capabilities: selectDeviceListingCapabilities(
				capabilities as Record<string, unknown>,
			),
		};
	} catch {
		return base as unknown as CoordinatorEnrollment;
	}
}

function nowISO(): string {
	return new Date().toISOString();
}

function reciprocalPendingPair(
	requestingDeviceId: string,
	requestedDeviceId: string,
): {
	low: string;
	high: string;
} {
	return requestingDeviceId <= requestedDeviceId
		? { low: requestingDeviceId, high: requestedDeviceId }
		: { low: requestedDeviceId, high: requestingDeviceId };
}

function isUniqueConstraintError(error: unknown): boolean {
	return error instanceof Error && /unique|constraint/i.test(error.message);
}

function tokenUrlSafe(bytes: number): string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	const random = new Uint8Array(bytes);
	globalThis.crypto.getRandomValues(random);
	const output: string[] = [];
	for (const byte of random) {
		output.push(alphabet[byte % alphabet.length] ?? "A");
	}
	return output.join("");
}

async function tokenDigest(token: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const INVITE_COLUMNS = `invite_id, group_id, token, policy, expires_at, created_at, created_by,
	team_name_snapshot, revoked_at, operation_id, reviewed_project_set_digest, token_digest,
	inviter_actor_id, inviter_display_name, inviter_device_id, pending_person_id,
	project_summaries_json, project_intent_json, consumed_at, bound_device_id, bound_public_key, bound_fingerprint,
	recipient_actor_id, recipient_display_name, recipient_device_display_name, trust_state,
	bootstrap_grant_id, invite_kind, policy_team_id, target_identity_id, assigned_identity_id,
	reviewed_preview_digest, reviewed_intent_json`;

const ENROLLMENT_COLUMNS =
	"group_id, device_id, public_key, fingerprint, identity_id, display_name, enabled, created_at";

const ENROLLMENT_PRESENCE_COLUMNS = `enrolled_devices.group_id, enrolled_devices.device_id,
	enrolled_devices.public_key, enrolled_devices.fingerprint, enrolled_devices.identity_id,
	enrolled_devices.display_name, enrolled_devices.enabled, enrolled_devices.created_at,
	presence_records.expires_at AS presence_expires_at,
	presence_records.capabilities_json AS presence_capabilities_json`;

function prepareMembershipAuditFromCurrentRow(
	db: D1DatabaseLike,
	input: {
		effectId: string;
		requestJson: string;
		action: "grant" | "revoke";
		previous: CoordinatorScopeMembership | null;
		scopeId: string;
		deviceId: string;
		status: string;
		membershipEpoch: number;
		updatedAt: string;
		actorType: string | null;
		actorId: string | null;
		createdAt: string;
	},
): D1PreparedStatementLike {
	// The immediately preceding statement inserts the immutable effect receipt.
	// changes() therefore emits an audit row only for the request that won the
	// receipt insert, while outcome_applied excludes persisted no-op revokes.
	return db
		.prepare(`INSERT INTO coordinator_scope_membership_audit_log(
			effect_id, action, scope_id, device_id, role, status, membership_epoch,
			previous_role, previous_status, previous_membership_epoch,
			coordinator_id, group_id, actor_type, actor_id, manifest_hash, created_at
		)
		SELECT receipt.effect_id, ?, membership.scope_id, membership.device_id, membership.role, membership.status,
			membership.membership_epoch, ?, ?, ?, membership.coordinator_id, membership.group_id,
			?, ?, membership.manifest_hash, ?
		FROM (SELECT 1 WHERE changes() > 0) AS required
		JOIN coordinator_scope_membership_effect_receipts AS receipt
			ON receipt.effect_id = ? AND receipt.action = ? AND receipt.request_json = ?
			AND receipt.outcome_applied = 1
		LEFT JOIN coordinator_scope_memberships AS membership
			ON membership.scope_id = ?
			AND membership.device_id = ?
			AND membership.status = ?
			AND membership.membership_epoch = ?
			AND membership.updated_at = ?`)
		.bind(
			input.action,
			input.previous?.role ?? null,
			input.previous?.status ?? null,
			input.previous?.membership_epoch ?? null,
			input.actorType,
			input.actorId,
			input.createdAt,
			input.effectId,
			input.action,
			input.requestJson,
			input.scopeId,
			input.deviceId,
			input.status,
			input.membershipEpoch,
			input.updatedAt,
		);
}

async function getMembershipEffectReceipt(
	db: D1DatabaseLike,
	effectId: string,
): Promise<CoordinatorMembershipEffectReceipt | null> {
	return await firstRow<CoordinatorMembershipEffectReceipt>(
		db
			.prepare(`SELECT effect_id, action, request_json, outcome_applied, scope_id, device_id,
				role, status, membership_epoch, coordinator_id, group_id, manifest_issuer_device_id,
				manifest_hash, signed_manifest_json, updated_at, created_at
			 FROM coordinator_scope_membership_effect_receipts WHERE effect_id = ?`)
			.bind(effectId),
	);
}

function prepareGrantEffectReceipt(
	db: D1DatabaseLike,
	input: {
		effectId: string;
		requestJson: string;
		scopeId: string;
		deviceId: string;
		createdAt: string;
	},
): D1PreparedStatementLike {
	return db
		.prepare(`INSERT INTO coordinator_scope_membership_effect_receipts(
			effect_id, action, request_json, outcome_applied, scope_id, device_id,
			role, status, membership_epoch, coordinator_id, group_id, manifest_issuer_device_id,
			manifest_hash, signed_manifest_json, updated_at, created_at
		)
		SELECT ?, 'grant', ?, 1, membership.scope_id, membership.device_id,
			membership.role, membership.status, membership.membership_epoch,
			membership.coordinator_id, membership.group_id, membership.manifest_issuer_device_id,
			membership.manifest_hash, membership.signed_manifest_json, membership.updated_at, ?
		FROM coordinator_scope_memberships AS membership
		WHERE changes() > 0 AND membership.scope_id = ? AND membership.device_id = ?`)
		.bind(input.effectId, input.requestJson, input.createdAt, input.scopeId, input.deviceId);
}

/** Saves "nothing to revoke" only when there is no membership, not when the row changed. */
function prepareRevokeEffectReceipt(
	db: D1DatabaseLike,
	input: {
		effectId: string;
		requestJson: string;
		scopeId: string;
		deviceId: string;
		createdAt: string;
	},
): D1PreparedStatementLike {
	return db
		.prepare(`INSERT INTO coordinator_scope_membership_effect_receipts(
			effect_id, action, request_json, outcome_applied, scope_id, device_id,
			role, status, membership_epoch, coordinator_id, group_id, manifest_issuer_device_id,
			manifest_hash, signed_manifest_json, updated_at, created_at
		)
		SELECT ?, 'revoke', ?, changed.applied, ?, ?, membership.role, membership.status,
			membership.membership_epoch, membership.coordinator_id, membership.group_id,
			membership.manifest_issuer_device_id, membership.manifest_hash,
			membership.signed_manifest_json, membership.updated_at, ?
		FROM (SELECT CASE WHEN changes() > 0 THEN 1 ELSE 0 END AS applied) AS changed
		LEFT JOIN coordinator_scope_memberships AS membership
			ON changed.applied = 1 AND membership.scope_id = ? AND membership.device_id = ?
		WHERE NOT EXISTS (
			SELECT 1 FROM coordinator_scope_membership_effect_receipts WHERE effect_id = ?
		)
		AND (changed.applied = 1 OR NOT EXISTS (
			SELECT 1 FROM coordinator_scope_memberships WHERE scope_id = ? AND device_id = ?
		))`)
		.bind(
			input.effectId,
			input.requestJson,
			input.scopeId,
			input.deviceId,
			input.createdAt,
			input.scopeId,
			input.deviceId,
			input.effectId,
			input.scopeId,
			input.deviceId,
		);
}

const REVOKE_ATTEMPTS = 5;

interface MembershipRevokeRequest {
	readonly input: ReturnType<typeof normalizeCoordinatorRevokeScopeMembershipInput>;
	readonly effectId: string;
	readonly requestJson: string;
}

function isSameMembership(
	before: CoordinatorScopeMembership,
	now: CoordinatorScopeMembership | null,
): boolean {
	return (
		now?.membership_epoch === before.membership_epoch &&
		now.status === before.status &&
		now.role === before.role
	);
}

/** Ends the membership only if it is still the row that was read, then records it. */
function membershipRevokeStatements(
	db: D1DatabaseLike,
	{ input, effectId, requestJson }: MembershipRevokeRequest,
	existing: CoordinatorScopeMembership | null,
): D1PreparedStatementLike[] {
	const { scopeId, deviceId } = input;
	const now = nowISO();
	const membershipEpoch = revokedMembershipEpoch(input, existing);
	const update = db
		.prepare(`UPDATE coordinator_scope_memberships
			SET status = 'revoked', membership_epoch = ?,
				manifest_hash = COALESCE(?, manifest_hash),
				signed_manifest_json = COALESCE(?, signed_manifest_json),
				updated_at = ?
			WHERE scope_id = ? AND device_id = ? AND membership_epoch = ? AND status = ? AND role = ?
			AND NOT EXISTS (
				SELECT 1 FROM coordinator_scope_membership_effect_receipts WHERE effect_id = ?
			)`)
		.bind(
			membershipEpoch,
			input.manifestHash,
			input.signedManifestJson,
			now,
			scopeId,
			deviceId,
			existing?.membership_epoch ?? -1,
			existing?.status ?? "",
			existing?.role ?? "",
			effectId,
		);
	const target = { effectId, requestJson, scopeId, deviceId, createdAt: now };
	return [
		update,
		prepareRevokeEffectReceipt(db, target),
		prepareMembershipAuditFromCurrentRow(db, {
			...target,
			action: "revoke",
			previous: existing,
			status: "revoked",
			membershipEpoch,
			updatedAt: now,
			actorType: input.actorType,
			actorId: input.actorId,
		}),
	];
}

/** Records a direct revoke of a membership that has already ended. The membership stays as it is. */
function laterRevokeStatements(
	db: D1DatabaseLike,
	{ input, effectId, requestJson }: MembershipRevokeRequest,
	ended: CoordinatorScopeMembership,
): D1PreparedStatementLike[] {
	const { scopeId, deviceId, actorType, actorId } = input;
	const createdAt = nowISO();
	const receipt = db
		.prepare(`INSERT INTO coordinator_scope_membership_effect_receipts(
			effect_id, action, request_json, outcome_applied, scope_id, device_id,
			role, status, membership_epoch, coordinator_id, group_id, manifest_issuer_device_id,
			manifest_hash, signed_manifest_json, updated_at, created_at
		)
		SELECT ?, 'revoke', ?, 1, scope_id, device_id, role, status, membership_epoch,
			coordinator_id, group_id, manifest_issuer_device_id, manifest_hash,
			signed_manifest_json, updated_at, ?
		FROM coordinator_scope_memberships
		WHERE scope_id = ? AND device_id = ? AND status = 'revoked' AND membership_epoch = ?
		AND NOT EXISTS (
			SELECT 1 FROM coordinator_scope_membership_effect_receipts WHERE effect_id = ?
		)`)
		.bind(effectId, requestJson, createdAt, scopeId, deviceId, ended.membership_epoch, effectId);
	return [
		receipt,
		prepareMembershipAuditFromCurrentRow(db, {
			...{ effectId, requestJson, scopeId, deviceId, actorType, actorId, createdAt },
			action: "revoke",
			previous: ended,
			status: ended.status,
			membershipEpoch: ended.membership_epoch,
			updatedAt: ended.updated_at,
		}),
	];
}

async function readLegacyMembershipFence(
	db: D1DatabaseLike,
	scopeId: string | null,
	effectId?: string,
): Promise<{ verdict: AuthLinkStatement; receipt: CoordinatorMembershipEffectReceipt | null }> {
	const read = async <T>({ sql, values }: AuthLinkStatement): Promise<T | null> => {
		try {
			return await db
				.prepare(sql)
				.bind(...values)
				.first<T>();
		} catch {
			throw legacyMembershipFenceUnavailable();
		}
	};
	const layout = await read<{ storage: string }>(legacyMembershipFenceStorage());
	const verdict = legacyMembershipFenceVerdict(layout?.storage, scopeId);
	if (effectId === undefined) {
		assertLegacyMembershipFence((await read<{ verdict: string }>(verdict))?.verdict);
		return { verdict, receipt: null };
	}
	// An immutable old receipt may be replayed only alongside current legacy authority.
	const row = await read<{ verdict: string } & CoordinatorMembershipEffectReceipt>({
		sql: `SELECT fence.verdict, receipt.* FROM (${verdict.sql}) fence
		 LEFT JOIN coordinator_scope_membership_effect_receipts receipt
		  ON fence.verdict = 'legacy' AND receipt.effect_id = ?`,
		values: [...verdict.values, effectId],
	});
	assertLegacyMembershipFence(row?.verdict);
	return { verdict, receipt: row?.effect_id == null ? null : row };
}

function membershipBatch(db: D1DatabaseLike) {
	if (!db.batch) {
		throw new Error("D1 batch support is required for audited scope membership changes.");
	}
	return db.batch.bind(db);
}

async function runLegacyMembershipBatch(
	db: D1DatabaseLike,
	scopeId: string,
	verdict: AuthLinkStatement,
	statements: D1PreparedStatementLike[],
): Promise<void> {
	const batch = membershipBatch(db);
	const guard = snapshotGuard({
		sql: `(${verdict.sql}) = 'legacy'`,
		values: verdict.values,
	});
	const prepareGuard = () => db.prepare(guard.sql).bind(...guard.values);
	try {
		// Recheck before any write. The final
		// guard also rolls back the batch if one of its writes changed a marker.
		await batch([prepareGuard(), ...statements, prepareGuard()]);
	} catch (error) {
		const { verdict: current } = await readLegacyMembershipFence(db, scopeId);
		if (current.sql !== verdict.sql || isSnapshotChanged(error)) {
			throw legacyMembershipFenceUnavailable();
		}
		throw error;
	}
}

/** The state of these groups, and a guard that fails the batch if it changed since. */
async function readGroupAccess(
	db: D1DatabaseLike,
	groupIds: (string | null)[] | AuthLinkStatement,
) {
	const read = async <T>({ sql, values }: AuthLinkStatement): Promise<T | null> => {
		try {
			return await db
				.prepare(sql)
				.bind(...values)
				.first<T>();
		} catch {
			throw groupAccessUnavailable();
		}
	};
	const layout = await read<{ storage: string }>(groupAccessStorage());
	const selected = Array.isArray(groupIds) ? listedGroups(groupIds) : groupIds;
	const verdict = groupAccessVerdict(layout?.storage, selected);
	const state = groupAccessState((await read<{ verdict: string }>(verdict))?.verdict);
	const guard = snapshotGuard({
		sql: `(${verdict.sql}) = ?`,
		values: [...verdict.values, state],
	});
	return { state, guard };
}

/** Prepares a new Space, with the guards and the empty audience that an adopted group needs. */
async function newSpaceWrites(
	db: D1DatabaseLike,
	scope: ReturnType<typeof normalizeCoordinatorCreateScopeInput>,
) {
	if (scope.groupId === null) return { scope, guards: [], audience: [] };
	const { state, guard } = await readGroupAccess(db, [scope.groupId]);
	if (state === "open") return { scope, guards: [guard], audience: [] };
	const guards = [guard, snapshotGuard(noMembershipsSql(scope.scopeId))];
	if (state === "frozen") return { scope, guards, audience: [] };
	const { sql, values } = adoptedCoordinator(scope.groupId);
	const group = await db
		.prepare(sql)
		.bind(...values)
		.first<{ coordinator_id: string }>();
	const adopted = spaceForAdoptedGroup(scope, group?.coordinator_id);
	return {
		scope: adopted,
		guards,
		audience: [emptyAudienceInsert(adopted), snapshotGuard(emptyAudienceWrittenSql(adopted))],
	};
}

function batchResultChanges(result: unknown): number {
	return Number((result as D1RunResultLike | undefined)?.meta?.changes ?? 0);
}

/** Narrow SQL capability; multi-statement writes require D1's atomic batch. */
export function createD1AuthLinkBackend(
	db: D1DatabaseLike,
	options: { connections?: boolean } = {},
): AuthLinkBackend {
	return withCoordinatorAuthSchema(createRawD1AuthLinkBackend(db), options);
}

/** No auth-schema check per statement; callers gate on their own tables. */
function createRawD1AuthLinkBackend(db: D1DatabaseLike): AuthLinkBackend {
	return {
		first: <T>(statement: AuthLinkStatement) =>
			db
				.prepare(statement.sql)
				.bind(...statement.values)
				.first<T>(),
		all: async <T>(statement: AuthLinkStatement) => {
			const result = await db
				.prepare(statement.sql)
				.bind(...statement.values)
				.all<T>();
			if (!Array.isArray(result.results)) throw new Error("ownership_evidence_reader_unavailable");
			return result.results;
		},
		readBatch: async <T>(statements: AuthLinkStatement[]) => {
			if (!db.batch) throw new Error("auth_link_atomic_batch_required");
			const results = await db.batch(
				statements.map((statement) => db.prepare(statement.sql).bind(...statement.values)),
			);
			return results.map((result) => {
				const rows = (result as { results?: T[] } | undefined)?.results;
				if (!Array.isArray(rows)) throw new Error("auth_read_set_unavailable");
				return rows;
			});
		},
		run: (statement) => runChanges(db.prepare(statement.sql).bind(...statement.values)),
		batch: async (statements) => {
			if (!db.batch) throw new Error("auth_link_atomic_batch_required");
			const results = await db.batch(
				statements.map((statement) => db.prepare(statement.sql).bind(...statement.values)),
			);
			return results.map(batchResultChanges);
		},
	};
}

async function allRows<T>(statement: D1PreparedStatementLike): Promise<T[]> {
	const result = await statement.all<T>();
	return Array.isArray(result?.results) ? result.results : [];
}

async function firstRow<T>(statement: D1PreparedStatementLike): Promise<T | null> {
	return await statement.first<T>();
}

function requireScopeAuthorizationRows<T>(result: { results?: T[] }): T[] {
	// A lost read receipt is not an empty authority source.
	if (
		!result ||
		Array.isArray(result) ||
		("success" in result && result.success !== true) ||
		!Array.isArray(result.results)
	)
		throw new Error("scope_authorization_unavailable");
	return result.results;
}

async function runChanges(statement: D1PreparedStatementLike): Promise<number> {
	const result = (await statement.run()) as D1RunResultLike | undefined;
	return Number(result?.meta?.changes ?? 0);
}

async function enrollmentWriteBatch(db: D1DatabaseLike, statements: D1PreparedStatementLike[]) {
	if (!db.batch) throw new Error("device_ownership_authorization_unavailable");
	const results = await db.batch(statements);
	if (results.length !== statements.length)
		throw new Error("device_ownership_authorization_unavailable");
	return results;
}

/**
 * Runs the writes unless they would restore access in a frozen or adopted group. The check
 * leads the batch, so no statement that reads changes() follows it.
 */
async function writeUnlessRestoring(
	db: D1DatabaseLike,
	restored: AuthLinkStatement,
	statements: D1PreparedStatementLike[],
) {
	const access = await guardRestoredAccess(createRawD1AuthLinkBackend(db), restored);
	const guard = db.prepare(access.guard.sql).bind(...access.guard.values);
	try {
		return (await enrollmentWriteBatch(db, [guard, ...statements])).slice(1);
	} catch (error) {
		await access.explain(error);
		throw error;
	}
}

/**
 * The write that turns a device on. An adopted group checks every Space first, and the batch
 * fails when anything it checked has changed. Otherwise the usual rule for restored access.
 */
async function writeTurnOn(
	db: D1DatabaseLike,
	{ groupId, deviceId, publicKey }: { groupId: string; deviceId: string; publicKey: string },
	statements: D1PreparedStatementLike[],
) {
	const backend = requireReadBatch(createRawD1AuthLinkBackend(db));
	const checked = await adoptedTurnOnGuards(backend, { groupId, deviceId });
	if (!checked) {
		const restored = groupsRestoringDevice({ groupIds: [groupId], deviceId, publicKey });
		return writeUnlessRestoring(db, restored, statements);
	}
	const guards = checked.map(({ sql, values }) => db.prepare(sql).bind(...values));
	try {
		const results = await enrollmentWriteBatch(db, [...guards, ...statements]);
		return results.slice(guards.length);
	} catch (error) {
		if (isSnapshotChanged(error)) throw new CoordinatorMembershipError("scope_membership_changed");
		throw error;
	}
}

async function adminWriteChanges(db: D1DatabaseLike, statement: D1PreparedStatementLike) {
	const [result] = await enrollmentWriteBatch(db, [statement]);
	return legacyDeviceWriteChanges(result);
}

const RECIPIENT_REVOCATION_SQL = `${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL}
	OR ${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL}`;
const RECIPIENT_OWNERSHIP_SQL = DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL;
// Each sensitive statement pins the evidence used to derive the inviter's canonical key.
// Zero-row changes do not abort a D1 batch; downstream statements own the same guard.
const RECIPIENT_ELIGIBILITY_SQL = `EXISTS (
	SELECT 1 FROM coordinator_invites ri
	JOIN groups rg ON rg.group_id = ri.group_id AND rg.archived_at IS NULL
	WHERE ri.invite_id = ? AND ri.group_id = ? AND ri.revoked_at IS NULL
	AND ri.invite_kind = ? AND ri.reviewed_intent_json IS ?
	AND ri.reviewed_preview_digest IS ? AND ri.policy_team_id IS ?
	AND ri.target_identity_id IS ? AND ri.assigned_identity_id IS ?
	AND ri.inviter_device_id IS ?
	AND ri.token_digest IS ? AND (ri.token = ? OR ri.token = 'consumed:' || ri.invite_id)
	AND (ri.consumed_at IS NULL OR (ri.bound_device_id = ? AND ri.bound_public_key = ?
		AND ri.bound_fingerprint = ? AND ri.recipient_actor_id = ?))
	AND ((? = 0 AND NOT EXISTS (SELECT 1 FROM enrolled_devices se
		WHERE se.group_id = ri.group_id AND se.device_id = ri.inviter_device_id))
		OR (? = 1 AND EXISTS (SELECT 1 FROM enrolled_devices se
			WHERE se.group_id = ri.group_id AND se.device_id = ri.inviter_device_id
			AND se.public_key = ? AND se.fingerprint = ? AND se.enabled = ?)))
	AND NOT EXISTS (SELECT 1 FROM enrolled_devices re
		WHERE re.group_id = ri.group_id AND re.device_id = ?
		AND (re.public_key <> ? OR re.fingerprint <> ?
			OR (re.identity_id IS NOT NULL AND re.identity_id <> ?)))
	AND NOT (${RECIPIENT_REVOCATION_SQL}) AND NOT (${RECIPIENT_OWNERSHIP_SQL}))`;
const RECIPIENT_BINDING_SQL = `EXISTS (SELECT 1 FROM coordinator_invites bi
	WHERE bi.invite_id = ? AND bi.consumed_at IS NOT NULL
	AND bi.bound_device_id = ? AND bi.bound_public_key = ?
	AND bi.bound_fingerprint = ? AND bi.recipient_actor_id = ?)`;

function validateRecipientEnrollmentTuple(
	enrollment: CoordinatorEnrollment | null,
	opts: Pick<CoordinatorConsumeRecipientInviteInput, "publicKey" | "fingerprint" | "identityId">,
): void {
	if (!enrollment) return;
	if (
		enrollment.public_key !== opts.publicKey ||
		enrollment.fingerprint !== opts.fingerprint ||
		(enrollment.identity_id !== null && enrollment.identity_id !== opts.identityId)
	) {
		throw new Error("invite_identity_conflict");
	}
}

function validateRecipientInviteBinding(
	invite: Pick<
		CoordinatorInvite,
		| "consumed_at"
		| "bound_device_id"
		| "bound_public_key"
		| "bound_fingerprint"
		| "recipient_actor_id"
	>,
	opts: Pick<
		CoordinatorConsumeRecipientInviteInput,
		"deviceId" | "publicKey" | "fingerprint" | "identityId"
	>,
	options: { requireBinding: boolean },
): void {
	if (!invite.consumed_at && !options.requireBinding) return;
	if (
		invite.bound_device_id !== opts.deviceId ||
		invite.bound_public_key !== opts.publicKey ||
		invite.bound_fingerprint !== opts.fingerprint
	)
		throw new Error("invite_already_bound");
	if (invite.recipient_actor_id !== opts.identityId) throw new Error("invite_identity_conflict");
}

function validateAcceptedRecipientEnrollment(
	enrollment: CoordinatorEnrollment | null,
	opts: CoordinatorConsumeRecipientInviteInput,
): void {
	if (!enrollment) throw new Error("invite_acceptance_incomplete");
	validateRecipientEnrollmentTuple(enrollment, opts);
	if (enrollment.identity_id !== opts.identityId) throw new Error("invite_identity_conflict");
}

/** Refuses the joining device, or its key, while an admin has it turned off in the group. */
function recipientInviteEligibility(
	initial: CoordinatorInvite,
	{ deviceId, publicKey }: CoordinatorConsumeRecipientInviteInput,
	keyIds: { recipient: string | null; stored: boolean },
) {
	const disabled = disabledEnrollment({
		groupId: initial.group_id,
		deviceId,
		publicKey,
		keyId: keyIds.recipient,
		storeKeyId: keyIds.stored,
	});
	return { disabled, eligibilitySql: `${RECIPIENT_ELIGIBILITY_SQL} AND NOT ${disabled.sql}` };
}

function recipientInviteGuardEvidence(
	initial: CoordinatorInvite,
	opts: CoordinatorConsumeRecipientInviteInput,
	inviter: CoordinatorEnrollment | null,
	keyIds: { recipient: string | null; inviter: string | null; stored: boolean },
) {
	const { disabled, eligibilitySql } = recipientInviteEligibility(initial, opts, keyIds);
	const { recipient, inviter: seedKeyId } = keyIds;
	const revocationValues = [opts.deviceId, recipient, initial.inviter_device_id, seedKeyId];
	// Only the recipient enrollment is mutated; inviter ownership is not transferred.
	const ownershipValues = [opts.deviceId, recipient];
	const eligibilityValues = [
		initial.invite_id,
		initial.group_id,
		opts.inviteKind,
		initial.reviewed_intent_json,
		initial.reviewed_preview_digest,
		initial.policy_team_id,
		initial.target_identity_id,
		initial.assigned_identity_id,
		initial.inviter_device_id,
		initial.token_digest,
		initial.token,
		opts.deviceId,
		opts.publicKey,
		opts.fingerprint,
		opts.identityId,
		inviter ? 1 : 0,
		inviter ? 1 : 0,
		inviter?.public_key ?? null,
		inviter?.fingerprint ?? null,
		inviter?.enabled ?? null,
		opts.deviceId,
		opts.publicKey,
		opts.fingerprint,
		opts.identityId,
		...revocationValues,
		...ownershipValues,
		...disabled.values,
	];
	const bindingValues = [
		initial.invite_id,
		opts.deviceId,
		opts.publicKey,
		opts.fingerprint,
		opts.identityId,
	];
	return {
		revocationValues,
		disabledSql: disabled.sql,
		decisionValues: [...revocationValues, ...ownershipValues, ...disabled.values],
		eligibilitySql,
		eligibilityValues,
		boundEligibilitySql: `${eligibilitySql} AND ${RECIPIENT_BINDING_SQL}`,
		boundEligibilityValues: [...eligibilityValues, ...bindingValues],
	};
}

async function readRecipientInviteDecision<K extends string>(
	prepare: () => D1PreparedStatementLike,
	fields: K[],
): Promise<Record<K, number>> {
	try {
		const row = await firstRow<Record<K, number>>(prepare());
		if (
			!row ||
			("success" in row && row.success === false) ||
			fields.some((field) => row[field] !== 0 && row[field] !== 1)
		)
			throw new Error("device_ownership_authorization_unavailable");
		return row;
	} catch {
		throw new Error("device_ownership_authorization_unavailable");
	}
}

async function prepareRecipientInviteGuards(
	db: D1DatabaseLike,
	initial: CoordinatorInvite,
	opts: CoordinatorConsumeRecipientInviteInput,
	storeKeyId: boolean,
) {
	const recipientKeyId = await ed25519KeyIdForRevocation(opts.publicKey);
	const inviterRow = initial.inviter_device_id
		? await firstRow<CoordinatorEnrollment>(
				db
					.prepare(`SELECT ${ENROLLMENT_COLUMNS}
			FROM enrolled_devices WHERE group_id = ? AND device_id = ?`)
					.bind(initial.group_id, initial.inviter_device_id),
			)
		: null;
	const inviter = inviterRow ? { ...inviterRow } : null;
	const inviterKeyId = inviter ? await ed25519KeyIdForRevocation(inviter.public_key) : null;
	const evidence = recipientInviteGuardEvidence(initial, opts, inviter, {
		recipient: recipientKeyId,
		inviter: inviterKeyId,
		stored: storeKeyId,
	});
	const assertEligible = async (options: { requireBinding: boolean }): Promise<void> => {
		const sql = options.requireBinding
			? `${evidence.boundEligibilitySql} AND EXISTS (SELECT 1 FROM enrolled_devices
				WHERE group_id = ? AND device_id = ? AND public_key = ? AND fingerprint = ? AND enabled = 1)`
			: evidence.eligibilitySql;
		const values = options.requireBinding
			? [
					...evidence.boundEligibilityValues,
					initial.group_id,
					opts.deviceId,
					opts.publicKey,
					opts.fingerprint,
				]
			: evidence.eligibilityValues;
		const revocation = await readRecipientInviteDecision(
			() =>
				db
					.prepare(`SELECT (${RECIPIENT_REVOCATION_SQL}) AS revoked`)
					.bind(...evidence.revocationValues),
			["revoked"],
		);
		if (revocation.revoked === 1) throw new Error("device_revoked");
		const row = await readRecipientInviteDecision(
			() =>
				db
					.prepare(`SELECT (${RECIPIENT_REVOCATION_SQL}) AS revoked,
				(${RECIPIENT_OWNERSHIP_SQL}) AS owned, ${evidence.disabledSql} AS disabled,
				(${sql}) AS eligible`)
					.bind(...evidence.decisionValues, ...values),
			["revoked", "owned", "disabled", "eligible"],
		);
		if (row.revoked === 1) throw new Error("device_revoked");
		if (row.owned === 0 && row.disabled === 1) throw new Error(DEVICE_DISABLED);
		if (row.eligible === 0) {
			await rejectStaleRecipientInviteEvidence(db, initial, opts, recipientKeyId, {
				owned: row.owned === 1,
			});
		}
	};
	return { ...evidence, assertEligible, recipientKeyId, removalSchema: storeKeyId };
}

async function prepareRecipientInvitationRemoval(
	db: D1DatabaseLike,
	initial: CoordinatorInvite,
	opts: CoordinatorConsumeRecipientInviteInput,
	authorization: Awaited<ReturnType<typeof prepareRecipientInviteGuards>>,
	consumedAt: string,
) {
	const subject = {
		inviteId: initial.invite_id,
		deviceId: opts.deviceId,
		keyId: authorization.recipientKeyId,
		publicKey: opts.publicKey,
	};
	const fence = invitationRemovalFence(authorization.removalSchema, subject);
	if (!fence) return { ...authorization, lift: [] };
	const read = () =>
		firstRow<InvitationRemovalState>(db.prepare(fence.read.sql).bind(...fence.read.values));
	const needsLift = invitationRemovalNeedsLift(await read(), {
		consumed: Boolean(initial.consumed_at),
		proofVerified: opts.joinProofVerified,
	});
	const lift = needsLift
		? invitationLiftStatements(
				subject,
				consumedAt,
				{
					sql: authorization.eligibilitySql,
					values: authorization.eligibilityValues.map((value) => value ?? null),
				},
				fence,
			)
		: [];
	return {
		eligibilitySql: `${authorization.eligibilitySql} AND (${fence.eligible.sql})`,
		eligibilityValues: [...authorization.eligibilityValues, ...fence.eligible.values],
		boundEligibilitySql: `${authorization.boundEligibilitySql} AND (${fence.eligible.sql})`,
		boundEligibilityValues: [...authorization.boundEligibilityValues, ...fence.eligible.values],
		assertEligible: async (options: { requireBinding: boolean }) => {
			// A failed lift may leave the original active tombstone in place. Read
			// authorization first so a permanent block still takes precedence.
			await authorization.assertEligible({ requireBinding: false });
			invitationRemovalNeedsLift(await read(), { consumed: true });
			if (options.requireBinding) await authorization.assertEligible(options);
		},
		lift,
	};
}

interface RecipientInviteGuard {
	sql: string;
	values: unknown[];
	assertEligible: (options: { requireBinding: boolean }) => Promise<void>;
	/** Retained-ownership guards. They lead the batch, before any write. */
	guards?: AuthLinkStatement[];
	/**
	 * Only for the first token write. Its old pin left the batch a no-op when a fact the
	 * write itself changes had moved, and the batch then still had to confirm these.
	 */
	unpinned?: AuthLinkStatement[];
	/** Only for a write that can enroll the device. */
	access?: RestoredAccessGuard;
}

/** The guards, the writes and the eligibility confirmation in one batch. Changes of each write. */
async function confirmRecipientInviteBatch(
	db: D1DatabaseLike,
	statements: D1PreparedStatementLike[],
	guard: RecipientInviteGuard,
	guards: AuthLinkStatement[],
): Promise<number[]> {
	if (!db.batch) throw new Error("device_ownership_authorization_unavailable");
	const lead = [...(guard.access ? [guard.access.guard] : []), ...guards].map(({ sql, values }) =>
		db.prepare(sql).bind(...values),
	);
	const results = await db.batch([
		...lead,
		...statements,
		db
			.prepare(
				`SELECT CASE WHEN (${guard.sql}) THEN 1 ELSE json('recipient_invite_authorization_failed') END AS confirmed`,
			)
			.bind(...guard.values),
	]);
	const writes = results.slice(lead.length, lead.length + statements.length);
	const confirmation = results[lead.length + statements.length] as
		| { results?: { confirmed?: unknown }[] }
		| undefined;
	if (legacyDeviceWriteChanges(confirmation) !== 0 || confirmation?.results?.[0]?.confirmed !== 1)
		throw new Error("device_ownership_authorization_unavailable");
	return writes.map(legacyDeviceWriteChanges);
}

async function runRecipientInviteBatch(
	db: D1DatabaseLike,
	statements: D1PreparedStatementLike[],
	guard: RecipientInviteGuard,
): Promise<number[]> {
	if (!db.batch) throw new Error("device_ownership_authorization_unavailable");
	try {
		return await confirmRecipientInviteBatch(db, statements, guard, guard.guards ?? []);
	} catch (error) {
		// A SQL assertion rolls back the batch; malformed metadata may arrive after commit.
		await guard.access?.explain(error);
		if (guard.unpinned && isSnapshotChanged(error)) {
			const unpinned = await confirmRecipientInviteBatch(db, [], guard, guard.unpinned).then(
				() => true,
				() => false,
			);
			if (unpinned) return statements.map(() => 0);
		}
		await guard.assertEligible({ requireBinding: false });
		// A trigger abort rolled the batch back, and its message names the tombstone match.
		rethrowDeviceRemovedAbort(error);
		throw new Error("device_ownership_authorization_unavailable");
	}
}

function createRecipientOwnerBackend(db: D1DatabaseLike) {
	return {
		first: <T>({ sql, values }: AuthLinkStatement) =>
			db
				.prepare(sql)
				.bind(...values)
				.first<T>(),
		all: async <T>({ sql, values }: AuthLinkStatement) => {
			const result = await db
				.prepare(sql)
				.bind(...values)
				.all<T>();
			if (!Array.isArray(result.results)) throw new Error("ownership_evidence_reader_unavailable");
			return result.results;
		},
	};
}

async function repairBoundRecipientInviteIdentity(
	db: D1DatabaseLike,
	opts: CoordinatorConsumeRecipientInviteInput,
	invite: CoordinatorInvite,
	guard: Omit<RecipientInviteGuard, "guards" | "unpinned">,
	firstWrite: { winningChanges: number; consistency: NegativeOwnerGuards; keyId: string | null },
): Promise<AuthLinkStatement[]> {
	validateRecipientInviteBinding(invite, opts, { requireBinding: true });
	// A zero-row token UPDATE (including another invocation's winner) did
	// not consume this invocation's full initial evidence pin.
	const firstWriteGuards =
		firstWrite.winningChanges === 1
			? firstWrite.consistency.retainedGuards
			: firstWrite.consistency.guards;
	const stored = storedKeyIdWrite(firstWrite.keyId);
	const [repaired] = await runRecipientInviteBatch(
		db,
		[
			db
				.prepare(
					`UPDATE enrolled_devices SET identity_id = ?${stored.sql.assignment}
		WHERE group_id = ? AND device_id = ? AND identity_id IS NULL
		AND public_key = ? AND fingerprint = ? AND ${guard.sql}`,
				)
				.bind(
					opts.identityId,
					...stored.values,
					invite.group_id,
					opts.deviceId,
					opts.publicKey,
					opts.fingerprint,
					...guard.values,
				),
		],
		{ ...guard, guards: firstWriteGuards },
	);
	return repaired === 1 ? firstWrite.consistency.retainedGuards : firstWriteGuards;
}

async function rejectStaleRecipientInviteEvidence(
	db: D1DatabaseLike,
	invite: CoordinatorInvite,
	opts: Pick<
		CoordinatorConsumeRecipientInviteInput,
		"deviceId" | "publicKey" | "fingerprint" | "identityId"
	>,
	recipientKeyId: string | null,
	options: { owned?: boolean; identityInUse?: boolean } = {},
): Promise<never> {
	const current = await firstRow<{ public_key: string }>(
		db
			.prepare(`SELECT public_key
		FROM enrolled_devices WHERE group_id = ? AND device_id = ?`)
			.bind(invite.group_id, invite.inviter_device_id),
	);
	const currentKeyId = current ? await ed25519KeyIdForRevocation(current.public_key) : null;
	const revoked = await firstRow<{ revoked: number }>(
		db
			.prepare(`SELECT 1 AS revoked
		WHERE ${RECIPIENT_REVOCATION_SQL}`)
			.bind(opts.deviceId, recipientKeyId, invite.inviter_device_id, currentKeyId),
	);
	if (revoked) throw new Error("device_revoked");
	// These fresh reads classify denial only; they never replace the pinned write evidence.
	const state = await firstRow<{
		revoked_at: string | null;
		current_group_id: string | null;
		archived_at: string | null;
		consumed_at: string | null;
		bound_device_id: string | null;
		bound_public_key: string | null;
		bound_fingerprint: string | null;
		recipient_actor_id: string | null;
	}>(
		db
			.prepare(`SELECT i.revoked_at, g.group_id AS current_group_id, g.archived_at,
			i.consumed_at, i.bound_device_id, i.bound_public_key, i.bound_fingerprint, i.recipient_actor_id
			FROM coordinator_invites i LEFT JOIN groups g ON g.group_id = i.group_id
			WHERE i.invite_id = ?`)
			.bind(invite.invite_id),
	);
	if (!state || state.revoked_at) throw new Error("invite_invalid");
	if (state.current_group_id === null) throw new Error("group_not_found");
	if (state.archived_at) throw new Error("group_archived");
	if (options.owned) throw new Error("device_ownership_requires_verified_identity");
	validateRecipientInviteBinding(state, opts, { requireBinding: false });
	if (options.identityInUse) throw new Error(PROJECT_INVITE_IDENTITY_IN_USE);
	throw new Error("invite_acceptance_incomplete");
}

function prepareProjectInviteDecision(
	db: D1DatabaseLike,
	initial: CoordinatorInvite,
	opts: CoordinatorConsumeProjectInviteInput,
	guard: ReturnType<typeof legacyProjectInviteOwnershipEvidence>,
	options: { requireBinding: boolean },
): D1PreparedStatementLike {
	const sql = options.requireBinding ? guard.boundEligibilitySql : guard.eligibilitySql;
	const values = options.requireBinding ? guard.boundEligibilityValues : guard.eligibilityValues;
	const enrollmentSql =
		initial.consumed_at || options.requireBinding ? PROJECT_INVITE_ACTIVE_ENROLLMENT_SQL : "1";
	const enrollmentValues = enrollmentSql === "1" ? [] : [initial.group_id, opts.deviceId];
	return db
		.prepare(`SELECT (${guard.revocationSql}) AS revoked, (${guard.ownershipSql}) AS owned,
		${guard.disabled.sql} AS disabled, (${sql} AND ${enrollmentSql}) AS eligible, ${guard.identityClaimedSql} AS claimed`)
		.bind(
			...guard.revocationValues,
			...guard.ownershipValues,
			...guard.disabled.values,
			...values,
			...enrollmentValues,
			...guard.identityClaimedValues,
		);
}

async function prepareProjectInviteGuards(
	db: D1DatabaseLike,
	initial: CoordinatorInvite,
	opts: CoordinatorConsumeProjectInviteInput,
	acceptance: { hasRemovalSchema: boolean; consumedAt: string },
) {
	const participantOpts = { ...opts, identityId: opts.recipientActorId };
	const enrollmentRow = await firstRow<CoordinatorEnrollment>(
		db
			.prepare(
				`SELECT ${ENROLLMENT_COLUMNS} FROM enrolled_devices WHERE group_id = ? AND device_id = ?`,
			)
			.bind(initial.group_id, opts.deviceId),
	);
	const currentPublicKey = captureLegacyEnrollmentPublicKey(enrollmentRow);
	const enrollment = enrollmentRow ? { ...enrollmentRow } : null;
	const recipientKeyId = await ed25519KeyIdForRevocation(opts.publicKey);
	const currentKeyId =
		currentPublicKey === null ? null : await ed25519KeyIdForRevocation(currentPublicKey);
	const inviterRow = initial.inviter_device_id
		? await firstRow<CoordinatorEnrollment>(
				db
					.prepare(`SELECT ${ENROLLMENT_COLUMNS}
			FROM enrolled_devices WHERE group_id = ? AND device_id = ?`)
					.bind(initial.group_id, initial.inviter_device_id),
			)
		: null;
	const inviterPublicKey = captureLegacyEnrollmentPublicKey(inviterRow);
	const inviter = inviterRow ? { ...inviterRow } : null;
	const inviterKeyId =
		inviterPublicKey === null ? null : await ed25519KeyIdForRevocation(inviterPublicKey);
	const evidence = projectInviteGuardEvidence(initial, opts, inviter, {
		recipient: recipientKeyId,
		inviter: inviterKeyId,
	});
	const guard = legacyProjectInviteOwnershipEvidence(
		evidence,
		{ ...opts, groupId: initial.group_id, storeKeyId: acceptance.hasRemovalSchema },
		{ incoming: recipientKeyId, current: currentKeyId },
	);
	const subject = { ...opts, inviteId: initial.invite_id, keyId: recipientKeyId };
	const removal = invitationRemovalFence(acceptance.hasRemovalSchema, subject);
	const assertEligible = projectInviteEligibility(db, {
		initial,
		opts,
		guard,
		enrollment,
		recipientKeyId,
		removal,
	});
	await assertEligible({ requireBinding: false, checkRemoval: Boolean(initial.consumed_at) });
	validateRecipientEnrollmentTuple(enrollment, participantOpts);
	const lift = await prepareProjectInvitationLift(db, initial, opts, {
		subject,
		removal,
		guard,
		consumedAt: acceptance.consumedAt,
	});
	return { ...withInvitationRemovalGuard(guard, removal), assertEligible, lift };
}

async function prepareProjectInvitationLift(
	db: D1DatabaseLike,
	invite: CoordinatorInvite,
	opts: CoordinatorConsumeProjectInviteInput,
	input: {
		subject: Parameters<typeof invitationRemovalFence>[1];
		removal: InvitationRemovalFence;
		guard: ReturnType<typeof legacyProjectInviteOwnershipEvidence>;
		consumedAt: string;
	},
) {
	const { subject, removal, guard, consumedAt } = input;
	if (!removal) return [];
	const { sql, values } = removal.read;
	const state = await firstRow<InvitationRemovalState>(db.prepare(sql).bind(...values));
	if (!state) throw new Error("invite_invalid");
	if (
		!invitationRemovalNeedsLift(state, {
			consumed: Boolean(invite.consumed_at),
			proofVerified: opts.joinProofVerified,
		})
	)
		return [];
	return invitationLiftStatements(
		subject,
		consumedAt,
		{
			sql: guard.eligibilitySql,
			values: guard.eligibilityValues.map((value) => value ?? null),
		},
		removal,
	);
}

function projectInviteEligibility(
	db: D1DatabaseLike,
	input: {
		initial: CoordinatorInvite;
		opts: CoordinatorConsumeProjectInviteInput;
		guard: ReturnType<typeof legacyProjectInviteOwnershipEvidence>;
		enrollment: CoordinatorEnrollment | null;
		recipientKeyId: string | null;
		removal: InvitationRemovalFence;
	},
) {
	const { initial, opts, guard, enrollment, recipientKeyId, removal } = input;
	const participantOpts = { ...opts, identityId: opts.recipientActorId };
	const assertEligible = async (options: {
		requireBinding: boolean;
		checkRemoval?: boolean;
	}): Promise<void> => {
		const state = await readRecipientInviteDecision(
			() => prepareProjectInviteDecision(db, initial, opts, guard, options),
			["revoked", "owned", "disabled", "eligible", "claimed"],
		);
		if (state.revoked === 1) throw new Error("device_revoked");
		if (state.owned === 0 && state.disabled === 1) {
			validateRecipientEnrollmentTuple(enrollment, participantOpts);
			throw new Error(DEVICE_DISABLED);
		}
		if (state.owned === 0 && options.checkRemoval !== false)
			await assertInvitationRemovalClear(db, removal, { missing: "invite_invalid" });
		if (state.eligible === 0) {
			if (state.owned === 0) validateRecipientEnrollmentTuple(enrollment, participantOpts);
			await rejectStaleRecipientInviteEvidence(db, initial, participantOpts, recipientKeyId, {
				owned: state.owned === 1,
				identityInUse: state.claimed === 1,
			});
		}
	};
	return assertEligible;
}

async function assertInvitationRemovalClear(
	db: D1DatabaseLike,
	removal: InvitationRemovalFence,
	options?: { missing: "invite_invalid" },
) {
	if (!removal) return;
	const { sql, values } = removal.read;
	const state = await firstRow<InvitationRemovalState>(db.prepare(sql).bind(...values));
	if (!state && options?.missing) throw new Error(options.missing);
	invitationRemovalNeedsLift(state, { consumed: true });
}

function prepareBoundProjectInviteIdentityRepair(
	db: D1DatabaseLike,
	write: ProjectInviteConsume,
): D1PreparedStatementLike {
	const { opts, invite, guard } = write;
	const stored = storedKeyIdWrite(write.keyId);
	return db
		.prepare(`UPDATE enrolled_devices SET identity_id = ?${stored.sql.assignment}
		WHERE group_id = ? AND device_id = ? AND identity_id IS NULL AND enabled = 1
		AND public_key = ? AND fingerprint = ? AND ${guard.boundEligibilitySql}`)
		.bind(
			opts.recipientActorId,
			...stored.values,
			invite.group_id,
			opts.deviceId,
			opts.publicKey,
			opts.fingerprint,
			...guard.boundEligibilityValues,
		);
}

function assertProjectInviteBinding(
	invite: CoordinatorInvite,
	opts: CoordinatorConsumeProjectInviteInput,
): void {
	if (
		invite.bound_device_id !== opts.deviceId ||
		invite.bound_public_key !== opts.publicKey ||
		invite.bound_fingerprint !== opts.fingerprint
	)
		throw new Error("invite_already_bound");
	if (
		invite.recipient_actor_id !== opts.recipientActorId ||
		invite.recipient_display_name !== opts.recipientDisplayName ||
		invite.recipient_device_display_name !== opts.deviceDisplayName
	)
		throw new Error("invite_identity_conflict");
}

const PROJECT_INVITE_ENROLLMENT_SQL = `EXISTS (SELECT 1 FROM enrolled_devices WHERE group_id = ?
	AND device_id = ? AND public_key = ? AND fingerprint = ? AND identity_id = ? AND enabled = 1)`;

const PROJECT_INVITE_ACTIVE_ENROLLMENT_SQL = `EXISTS (SELECT 1 FROM enrolled_devices
	WHERE group_id = ? AND device_id = ? AND enabled = 1)`;

function projectInviteEnrollmentValues(
	invite: CoordinatorInvite,
	opts: CoordinatorConsumeProjectInviteInput,
): string[] {
	return [invite.group_id, opts.deviceId, opts.publicKey, opts.fingerprint, opts.recipientActorId];
}

async function runProjectInviteBatch(
	db: D1DatabaseLike,
	statements: D1PreparedStatementLike[],
	options: {
		consume: ProjectInviteConsume;
		guard: Awaited<ReturnType<typeof prepareProjectInviteGuards>>;
		enrollmentValues: string[];
	},
): Promise<boolean> {
	const { consume, guard, enrollmentValues } = options;
	const changes = await runRecipientInviteBatch(db, statements, {
		sql: `${guard.boundEligibilitySql} AND ${PROJECT_INVITE_ENROLLMENT_SQL}`,
		values: [...guard.boundEligibilityValues, ...enrollmentValues],
		assertEligible: guard.assertEligible,
		guards: guard.lift,
		access: await guardInvitedDevice(db, consume),
	});
	return !consume.invite.consumed_at && inviteConsumeWon(changes);
}

/** The fragments and the bound value that store `keyId`, or nothing when it is null. */
function storedKeyIdWrite(keyId: string | null): { sql: RemovalColumnSql; values: string[] } {
	return { sql: enrollmentKeyIdSql(keyId !== null), values: keyId === null ? [] : [keyId] };
}

/** The joining device has an enrollment in the invitation's group. Bind the device ID. */
const INVITE_DEVICE_ENROLLED_SQL = `EXISTS (SELECT 1 FROM enrolled_devices e
	WHERE e.group_id = coordinator_invites.group_id AND e.device_id = ?)`;

/**
 * The token write and the enrollment write of a first acceptance, as four
 * statements of the atomic batch. No read made before the batch picks between
 * insert and update, and the enrollment table takes no ON CONFLICT clause:
 *
 * 1. consume the invitation while the group has no row for the device
 * 2. insert the enrollment, when statement 1 changed a row
 * 3. consume the invitation while the group has a row for the device, or write
 *    the same values again when statement 2 inserted that row and the consumed
 *    invitation still holds this acceptance's binding and bound eligibility
 * 4. update the enrollment, when statement 3 changed a row
 *
 * Statements 1 and 3 cannot both consume. Statement 4 therefore changes a row
 * exactly when this batch won the token and the enrollment is written, which is
 * what the statements after it read from changes(). An acceptance that lost the
 * token writes no enrollment in either form.
 */
function prepareInviteConsumeAndEnroll(
	db: D1DatabaseLike,
	write: {
		deviceId: string;
		/** Assignments of the token write. */
		consume: { sql: string; values: unknown[] };
		/** Selects the invitation row; the same in statements 1 and 3. */
		invite: { sql: string; values: unknown[] };
		/** Every condition of the token write on an unconsumed invitation. */
		open: { sql: string; values: unknown[] };
		/**
		 * Every condition of the rewrite in statement 3: the invitation is consumed and
		 * bound to exactly this acceptance, and the bound eligibility still holds.
		 * Statement 3 owns this guard; changes() of statement 2 alone authorizes nothing.
		 */
		bound: { sql: string; values: unknown[] };
		insert: D1PreparedStatementLike;
		update: D1PreparedStatementLike;
	},
): D1PreparedStatementLike[] {
	const { deviceId, consume, invite, open, bound } = write;
	return [
		db
			.prepare(`UPDATE coordinator_invites SET ${consume.sql}
			WHERE ${invite.sql} AND ${open.sql} AND NOT ${INVITE_DEVICE_ENROLLED_SQL}`)
			.bind(...consume.values, ...invite.values, ...open.values, deviceId),
		write.insert,
		db
			.prepare(`UPDATE coordinator_invites SET ${consume.sql}
			WHERE ${invite.sql} AND (
				(changes() = 1 AND ${bound.sql})
				OR (${open.sql} AND ${INVITE_DEVICE_ENROLLED_SQL}))`)
			.bind(...consume.values, ...invite.values, ...bound.values, ...open.values, deviceId),
		write.update,
	];
}

/** True when either token write of prepareInviteConsumeAndEnroll consumed the invitation. */
function inviteConsumeWon(changes: readonly number[]): boolean {
	return changes[0] === 1 || changes[2] === 1;
}

interface RecipientInviteConsume {
	invite: CoordinatorInvite;
	opts: CoordinatorConsumeRecipientInviteInput;
	digest: string;
	/** Set once sealed token storage exists: the consume also drops the ciphertext. */
	clearsCiphertext: boolean;
	consumedAt: string;
	identityId: string;
	/** Null on a schema without the key ID column. */
	keyId: string | null;
	eligibilitySql: string;
	eligibilityValues: unknown[];
	boundEligibilitySql: string;
	boundEligibilityValues: unknown[];
}

/** Keep bootstrap work on the winning enrollment's changes() chain. */
function prepareRecipientInviteBootstrap(db: D1DatabaseLike, write: RecipientInviteConsume) {
	const { invite, opts, digest, consumedAt, boundEligibilitySql, boundEligibilityValues } = write;
	return [
		db
			.prepare(`UPDATE coordinator_invites SET bootstrap_grant_id = ?, trust_state = 'bootstrap_grant_created'
			WHERE token_digest = ? AND invite_kind = 'add_device'
			AND invite_id = ? AND group_id = ?
			AND bootstrap_grant_id IS NULL AND inviter_device_id IS NOT NULL AND expires_at > ?
			AND EXISTS (SELECT 1 FROM enrolled_devices e WHERE e.group_id = coordinator_invites.group_id
				AND e.device_id = coordinator_invites.inviter_device_id AND e.enabled = 1)
			AND changes() = 1 AND ${boundEligibilitySql}`)
			.bind(
				tokenUrlSafe(12),
				digest,
				invite.invite_id,
				invite.group_id,
				consumedAt,
				...boundEligibilityValues,
			),
		db
			.prepare(`INSERT OR IGNORE INTO coordinator_bootstrap_grants(
			grant_id, group_id, seed_device_id, worker_device_id, expires_at, created_at, created_by, revoked_at
			) SELECT i.bootstrap_grant_id, i.group_id, i.inviter_device_id, i.bound_device_id,
			i.expires_at, ?, i.recipient_actor_id, NULL FROM coordinator_invites i
			JOIN enrolled_devices e ON e.group_id = i.group_id
				AND e.device_id = i.inviter_device_id AND e.enabled = 1
			WHERE i.token_digest = ? AND i.invite_kind = 'add_device'
			AND i.invite_id = ? AND i.group_id = ?
			AND i.bootstrap_grant_id IS NOT NULL AND i.bound_device_id = ?
			AND changes() = 1 AND ${boundEligibilitySql}`)
			.bind(
				consumedAt,
				digest,
				invite.invite_id,
				invite.group_id,
				opts.deviceId,
				...boundEligibilityValues,
			),
	];
}

function prepareFreshRecipientInvite(
	db: D1DatabaseLike,
	write: RecipientInviteConsume,
	options: { lifting: boolean },
) {
	const statements = prepareRecipientInviteConsume(db, write);
	if (options.lifting)
		statements.push(
			db.prepare("SELECT CASE WHEN changes() = 1 THEN 1 ELSE json('device_removed') END"),
		);
	return [...statements, ...prepareRecipientInviteBootstrap(db, write)];
}

/**
 * Accepting the invitation enrolls the device in the invitation's group. A retry of a consumed
 * invitation needs no check: it repairs the enrollment and never turns it on.
 */
async function guardInvitedDevice(
	db: D1DatabaseLike,
	{
		invite,
		opts: { deviceId, publicKey },
	}: { invite: CoordinatorInvite; opts: { deviceId: string; publicKey: string } },
): Promise<RestoredAccessGuard | undefined> {
	if (invite.consumed_at) return undefined;
	const restored = groupsRestoringDevice({ groupIds: [invite.group_id], deviceId, publicKey });
	return guardRestoredAccess(createRawD1AuthLinkBackend(db), restored);
}

async function consumeFreshRecipientInvite(
	db: D1DatabaseLike,
	write: RecipientInviteConsume,
	options: Pick<RecipientInviteGuard, "assertEligible"> & {
		lift: AuthLinkStatement[];
		consistency: NegativeOwnerGuards;
	},
): Promise<number> {
	if (write.invite.consumed_at) return 0;
	if (!db.batch) throw new Error("D1 batch support is required for atomic invite consume.");
	const { lift, consistency } = options;
	const access = await guardInvitedDevice(db, write);
	const changes = await runRecipientInviteBatch(
		db,
		prepareFreshRecipientInvite(db, write, {
			lifting: lift.length > 0,
		}),
		{
			sql: write.eligibilitySql,
			values: write.eligibilityValues,
			assertEligible: options.assertEligible,
			access,
			guards: [...consistency.guards, ...lift],
			unpinned: lift.length ? undefined : consistency.retainedGuards,
		},
	);
	return inviteConsumeWon(changes) ? 1 : 0;
}

function prepareRecipientInviteConsume(
	db: D1DatabaseLike,
	write: RecipientInviteConsume,
): D1PreparedStatementLike[] {
	const { invite, opts, digest, consumedAt, identityId } = write;
	const tuple = [opts.deviceId, opts.publicKey, opts.fingerprint, identityId];
	return prepareInviteConsumeAndEnroll(db, {
		deviceId: opts.deviceId,
		consume: {
			sql: `token = ?, consumed_at = ?, bound_device_id = ?,
			bound_public_key = ?, bound_fingerprint = ?, recipient_actor_id = ?,
			recipient_display_name = ?, recipient_device_display_name = ?${spentTokenSql(write)}`,
			values: [
				`consumed:${invite.invite_id}`,
				consumedAt,
				...tuple,
				opts.recipientDisplayName ?? null,
				opts.deviceDisplayName ?? null,
			],
		},
		invite: {
			sql: "token_digest = ? AND invite_id = ? AND group_id = ?",
			values: [digest, invite.invite_id, invite.group_id],
		},
		open: {
			sql: `consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND invite_kind = ?
			AND reviewed_intent_json = ? AND reviewed_preview_digest = ?
			AND ((invite_kind = 'team_member' AND assigned_identity_id = ?)
				OR (invite_kind = 'add_device' AND target_identity_id = ?))
			AND NOT EXISTS (
				SELECT 1 FROM enrolled_devices e
				WHERE e.group_id = coordinator_invites.group_id AND e.device_id = ?
					AND (e.public_key <> ? OR e.fingerprint <> ?
						OR (e.identity_id IS NOT NULL AND e.identity_id <> ?))
			)
			AND EXISTS (SELECT 1 FROM groups g WHERE g.group_id = coordinator_invites.group_id
				AND g.archived_at IS NULL)
			AND ${write.eligibilitySql}`,
			values: [
				consumedAt,
				opts.inviteKind,
				invite.reviewed_intent_json,
				invite.reviewed_preview_digest,
				identityId,
				identityId,
				...tuple,
				...write.eligibilityValues,
			],
		},
		bound: {
			sql: `consumed_at IS NOT NULL AND revoked_at IS NULL AND invite_kind = ?
			AND bound_device_id = ? AND bound_public_key = ? AND bound_fingerprint = ?
			AND recipient_actor_id = ?
			AND EXISTS (SELECT 1 FROM groups g WHERE g.group_id = coordinator_invites.group_id
				AND g.archived_at IS NULL)
			AND ${write.boundEligibilitySql}`,
			values: [opts.inviteKind, ...tuple, ...write.boundEligibilityValues],
		},
		...prepareRecipientInviteEnrollment(db, write),
	});
}

/** The insert and the update of prepareInviteConsumeAndEnroll for a recipient invitation. */
function prepareRecipientInviteEnrollment(db: D1DatabaseLike, write: RecipientInviteConsume) {
	const { invite, opts, digest } = write;
	const boundInviteSql = `i.token_digest = ? AND i.bound_device_id = ?
		AND i.invite_id = ? AND i.group_id = ?
		AND i.bound_public_key = ? AND i.bound_fingerprint = ?
		AND i.recipient_actor_id = ?`;
	const boundInviteValues = [
		digest,
		opts.deviceId,
		invite.invite_id,
		invite.group_id,
		opts.publicKey,
		opts.fingerprint,
		write.identityId,
	];
	const { sql: keyIdSql, values: keyIdValues } = storedKeyIdWrite(write.keyId);
	const insert = db
		.prepare(`INSERT INTO enrolled_devices(
			group_id, device_id, public_key, fingerprint, identity_id, display_name, enabled,
			created_at${keyIdSql.column}
		) SELECT i.group_id, i.bound_device_id, i.bound_public_key, i.bound_fingerprint,
			i.recipient_actor_id, i.recipient_device_display_name, 1, ?${keyIdSql.value}
		FROM coordinator_invites i
		JOIN groups g ON g.group_id = i.group_id AND g.archived_at IS NULL
		WHERE ${boundInviteSql} AND changes() = 1
			AND NOT EXISTS (SELECT 1 FROM enrolled_devices e
				WHERE e.group_id = i.group_id AND e.device_id = i.bound_device_id)
			AND ${write.boundEligibilitySql}`)
		.bind(write.consumedAt, ...keyIdValues, ...boundInviteValues, ...write.boundEligibilityValues);
	// The key text is pinned, so the key ID written here is the ID of the stored key.
	const update = db
		.prepare(`UPDATE enrolled_devices SET
			identity_id = COALESCE(identity_id, ?),
			display_name = COALESCE(display_name, ?), enabled = 1${keyIdSql.assignment}
		WHERE group_id = ? AND device_id = ? AND public_key = ? AND fingerprint = ?
			AND (identity_id IS NULL OR identity_id = ?) AND changes() = 1
			AND EXISTS (SELECT 1 FROM coordinator_invites i
				JOIN groups g ON g.group_id = i.group_id AND g.archived_at IS NULL
				WHERE ${boundInviteSql})
			AND ${write.boundEligibilitySql}`)
		.bind(
			write.identityId,
			opts.deviceDisplayName ?? null,
			...keyIdValues,
			invite.group_id,
			opts.deviceId,
			opts.publicKey,
			opts.fingerprint,
			write.identityId,
			...boundInviteValues,
			...write.boundEligibilityValues,
		);
	return { insert, update };
}

interface ProjectInviteConsume {
	invite: CoordinatorInvite;
	opts: CoordinatorConsumeProjectInviteInput;
	digest: string;
	/** Set once sealed token storage exists: the consume also drops the ciphertext. */
	clearsCiphertext: boolean;
	consumedAt: string;
	/** Null on a schema without the key ID column. */
	keyId: string | null;
	guard: {
		eligibilitySql: string;
		eligibilityValues: unknown[];
		boundEligibilitySql: string;
		boundEligibilityValues: unknown[];
	};
}

const PROJECT_INVITE_CONSUME_SQL = `token = ?, consumed_at = ?, bound_device_id = ?,
	bound_public_key = ?, bound_fingerprint = ?, recipient_actor_id = ?,
	recipient_display_name = ?, recipient_device_display_name = ?,
	trust_state = 'pending_inviter_device'`;
const PROJECT_INVITE_OPEN_SQL = `consumed_at IS NULL
	AND EXISTS (SELECT 1 FROM groups g WHERE g.group_id = coordinator_invites.group_id
		AND g.archived_at IS NULL)
	AND revoked_at IS NULL AND expires_at > ?`;

/** The assignments of a consume statement that drop the ciphertext of the token it spends. */
function spentTokenSql(write: { clearsCiphertext: boolean }): string {
	return write.clearsCiphertext ? CONSUMED_INVITE_TOKEN_CLEAR_SQL : "";
}

function projectInviteConsumeValues(write: ProjectInviteConsume): unknown[] {
	const { invite, opts, consumedAt } = write;
	return [
		`consumed:${invite.invite_id}`,
		consumedAt,
		opts.deviceId,
		opts.publicKey,
		opts.fingerprint,
		opts.recipientActorId,
		opts.recipientDisplayName,
		opts.deviceDisplayName,
	];
}

/** The Project counterpart of prepareRecipientInviteConsume. */
function prepareProjectInviteConsume(
	db: D1DatabaseLike,
	write: ProjectInviteConsume,
): D1PreparedStatementLike[] {
	const { opts, digest, consumedAt, guard } = write;
	return prepareInviteConsumeAndEnroll(db, {
		deviceId: opts.deviceId,
		consume: {
			sql: `${PROJECT_INVITE_CONSUME_SQL}${spentTokenSql(write)}`,
			values: projectInviteConsumeValues(write),
		},
		invite: { sql: "token_digest = ?", values: [digest] },
		open: {
			sql: `${PROJECT_INVITE_OPEN_SQL} AND ${guard.eligibilitySql}`,
			values: [consumedAt, ...guard.eligibilityValues],
		},
		bound: {
			sql: `consumed_at IS NOT NULL AND revoked_at IS NULL
			AND bound_device_id = ? AND bound_public_key = ? AND bound_fingerprint = ?
			AND recipient_actor_id = ?
			AND EXISTS (SELECT 1 FROM groups g WHERE g.group_id = coordinator_invites.group_id
				AND g.archived_at IS NULL)
			AND ${guard.boundEligibilitySql}`,
			values: [
				opts.deviceId,
				opts.publicKey,
				opts.fingerprint,
				opts.recipientActorId,
				...guard.boundEligibilityValues,
			],
		},
		...prepareProjectInviteEnrollment(db, write),
	});
}

/**
 * A retry repairs only its pinned enrollment. Fresh enrollment requires the
 * consume winner of this batch.
 */
function prepareProjectInviteTokenAndEnrollment(
	db: D1DatabaseLike,
	write: ProjectInviteConsume,
	lift: AuthLinkStatement[],
): D1PreparedStatementLike[] {
	if (!write.invite.consumed_at) {
		const statements = prepareProjectInviteConsume(db, write);
		if (lift.length)
			statements.push(
				db.prepare("SELECT CASE WHEN changes() = 1 THEN 1 ELSE json('device_removed') END"),
			);
		return statements;
	}
	return [
		prepareProjectInviteRetryConsume(db, write),
		prepareBoundProjectInviteIdentityRepair(db, write),
	];
}

/**
 * The token write of a retry. The invitation is already consumed, so it changes no
 * row; the retry then repairs only its pinned enrollment.
 */
function prepareProjectInviteRetryConsume(
	db: D1DatabaseLike,
	write: ProjectInviteConsume,
): D1PreparedStatementLike {
	return db
		.prepare(`UPDATE coordinator_invites SET ${PROJECT_INVITE_CONSUME_SQL}${spentTokenSql(write)}
			WHERE token_digest = ? AND ${PROJECT_INVITE_OPEN_SQL}
			AND ${write.guard.eligibilitySql}`)
		.bind(
			...projectInviteConsumeValues(write),
			write.digest,
			write.consumedAt,
			...write.guard.eligibilityValues,
		);
}

/** The insert and the update of prepareInviteConsumeAndEnroll for a Project invitation. */
function prepareProjectInviteEnrollment(db: D1DatabaseLike, write: ProjectInviteConsume) {
	const { invite, opts, digest, guard } = write;
	const { sql: keyIdSql, values: keyIdValues } = storedKeyIdWrite(write.keyId);
	const insert = db
		.prepare(`INSERT INTO enrolled_devices(
			group_id, device_id, public_key, fingerprint, identity_id, display_name, enabled,
			created_at${keyIdSql.column}
		) SELECT i.group_id, i.bound_device_id, i.bound_public_key, i.bound_fingerprint,
			i.recipient_actor_id, i.recipient_device_display_name, 1, ?${keyIdSql.value}
			FROM coordinator_invites i
			JOIN groups g ON g.group_id = i.group_id AND g.archived_at IS NULL
			WHERE i.token_digest = ? AND i.bound_device_id = ? AND changes() = 1
			AND NOT EXISTS (SELECT 1 FROM enrolled_devices e
				WHERE e.group_id = i.group_id AND e.device_id = i.bound_device_id)
			AND ${guard.boundEligibilitySql}`)
		.bind(write.consumedAt, ...keyIdValues, digest, opts.deviceId, ...guard.boundEligibilityValues);
	// The key text is pinned, so the key ID written here is the ID of the stored key.
	const update = db
		.prepare(`UPDATE enrolled_devices SET
			identity_id = COALESCE(identity_id, ?), display_name = ?, enabled = 1${keyIdSql.assignment}
		WHERE group_id = ? AND device_id = ? AND public_key = ?
			AND (identity_id IS NULL OR identity_id = ?) AND changes() = 1
			AND EXISTS (SELECT 1 FROM coordinator_invites i
				JOIN groups g ON g.group_id = i.group_id AND g.archived_at IS NULL
				WHERE i.token_digest = ? AND i.bound_device_id = ?
					AND i.group_id = ?)
			AND ${guard.boundEligibilitySql}`)
		.bind(
			opts.recipientActorId,
			opts.deviceDisplayName,
			...keyIdValues,
			invite.group_id,
			opts.deviceId,
			opts.publicKey,
			opts.recipientActorId,
			digest,
			opts.deviceId,
			invite.group_id,
			...guard.boundEligibilityValues,
		);
	return { insert, update };
}

export class D1CoordinatorStore implements CoordinatorStore {
	private readonly accountChangeBackend: AuthLinkBackend;
	private readonly controllerBackend: AuthLinkBackend;
	readonly spaceAudiences: SpaceAudienceOperations;
	readonly keptAccess: KeptAccessOperations;
	readonly spaceCoordinatorIds: SpaceCoordinatorIdOperations;
	readonly groupAdoption: GroupAdoptionOperations;
	readonly teamRosters: TeamRosterEditOperations;
	private readonly accountChangesCapability: AccountChangeOperations;
	readonly db: D1DatabaseLike;
	private readonly authLinks: AuthLinkOperations;
	async assertAuthSchemaReady(): Promise<void> {
		await assertCoordinatorAuthSchema({
			first: <T>({ sql, values }: AuthLinkStatement) =>
				this.db
					.prepare(sql)
					.bind(...values)
					.first<T>(),
		});
	}
	private readonly accountLinkStatus: AccountLinkStatusOperations;
	private readonly accountOwnerTarget: AccountOwnerTargetOperations;
	private readonly deviceRevocations: DeviceRevocationOperations;
	private readonly deviceRemovals: DeviceRemovalOperations;
	private removalSchemaSeen = false;
	private readonly sourceAttachments: SourceAttachmentOperations;
	private readonly teamMemberRemovals: TeamMemberRemovalOperations;
	private readonly teamGroupBindings: TeamGroupBindingOperations;
	private readonly inviteRevocations: InviteRevocationOperations;
	private readonly authSessions: AuthSessionOperations;
	private readonly authAccountProfiles: AuthAccountProfileOperations;
	private readonly authBrowserTransactions: CoordinatorAuthBrowserTransactions;
	private readonly inviteTokens: InviteTokenStorage;
	readonly personInvitations: PersonInvitationOperations;
	readonly personTeamApprovals: PersonTeamApprovalOperations;
	readonly personInvitationReviews: PersonInvitationReviewOperations;
	readonly personSpaceApprovals: PersonSpaceApprovalOperations;

	/**
	 * `inviteTokenKeys` are the invitation token keys. Without them the store reads
	 * `CODEMEM_INVITE_TOKEN_KEY` and `CODEMEM_INVITE_TOKEN_KEY_PREVIOUS` from
	 * `process.env` where one exists; the Worker always passes its bindings.
	 */
	constructor(
		db: D1DatabaseLike,
		options: CoordinatorAuthLinkOptions & { inviteTokenKeys?: InviteTokenKeyInput } = {},
	) {
		this.db = db;
		this.spaceAudiences = spaceAudienceOperations(createRawD1AuthLinkBackend(db));
		const rawBackend = createRawD1AuthLinkBackend(db);
		this.keptAccess = keptAccessOperations(rawBackend);
		this.spaceCoordinatorIds = spaceCoordinatorIdOperations(createRawD1AuthLinkBackend(db));
		this.groupAdoption = groupAdoptionOperations(createRawD1AuthLinkBackend(db));
		this.teamRosters = teamRosterEditOperations(createRawD1AuthLinkBackend(db));
		const inviteTokenKeys = options.inviteTokenKeys;
		const tokenKeys = () => inviteTokenKeys ?? inviteTokenKeysFromEnv(globalThis.process?.env);
		this.inviteTokens = new InviteTokenStorage(rawBackend, tokenKeys, tokenDigest);
		const ledgerBackend: DeviceRemovalBackend = {
			all: (statement) =>
				db
					.prepare(statement.sql)
					.bind(...statement.values)
					.all(),
			batch: async (statements) => {
				if (!db.batch) throw new Error("device_revocation_atomic_batch_required");
				return db.batch(
					statements.map((statement) => db.prepare(statement.sql).bind(...statement.values)),
				);
			},
		};
		this.personInvitations = new PersonInvitationOperations(ledgerBackend, tokenKeys);
		const approvals = createRawD1AuthLinkBackend(db);
		this.personTeamApprovals = personTeamApprovalOperations(approvals, this.personInvitations);
		this.personSpaceApprovals = personSpaceApprovalOperations(approvals, this.personInvitations);
		this.personInvitationReviews = personInvitationReviewOperations(approvals, this);
		this.deviceRevocations = new DeviceRevocationOperations(ledgerBackend, options.authClock);
		this.deviceRemovals = new DeviceRemovalOperations(ledgerBackend, options.authClock);
		this.sourceAttachments = new SourceAttachmentOperations(ledgerBackend);
		this.teamMemberRemovals = new TeamMemberRemovalOperations(ledgerBackend, options.authClock, {
			invitations: removalInvitationOperations(ledgerBackend),
		});
		this.teamGroupBindings = new TeamGroupBindingOperations(ledgerBackend, options.authClock);
		this.inviteRevocations = new InviteRevocationOperations(ledgerBackend, options.authClock);
		const authBackend = createD1AuthLinkBackend(db);
		this.controllerBackend = authBackend;
		this.accountChangeBackend = createD1AuthLinkBackend(db, { connections: true });
		this.accountChangesCapability = new AccountChangeOperations(
			this.accountChangeBackend,
			options.authClock,
		);
		this.authLinks = new AuthLinkOperations(authBackend, options.authClock);
		this.accountLinkStatus = new AccountLinkStatusOperations(authBackend, options.authClock);
		this.accountOwnerTarget = new AccountOwnerTargetOperations(authBackend, this);
		this.authSessions = new AuthSessionOperations(authBackend, options.authClock);
		this.authAccountProfiles = new AuthAccountProfileOperations(authBackend, options.authClock);
		this.authBrowserTransactions = new CoordinatorAuthBrowserTransactions(
			authBackend,
			options.authClock,
		);
	}
	/**
	 * Whether migration 0048 is applied, so that writers can store key IDs and
	 * removal sequences. Until then they write what they wrote before it. Read at
	 * most once per store after it is first seen.
	 */
	private async hasRemovalSchema(): Promise<boolean> {
		if (this.removalSchemaSeen) return true;
		const row = await firstRow<{ ready: number }>(
			this.db.prepare(DEVICE_REMOVAL_SCHEMA_READINESS_SQL),
		);
		this.removalSchemaSeen = row?.ready === 1;
		return this.removalSchemaSeen;
	}
	/** The `key_id` value an enrollment writer stores, or null before migration 0048. */
	/** The key ID a consume stores, and whether it also drops the token's ciphertext. */
	private async consumeColumns(publicKey: string) {
		return {
			keyId: await this.storedKeyId(publicKey),
			clearsCiphertext: await this.inviteTokens.schemaReady(),
		};
	}

	private async storedKeyId(publicKey: string): Promise<string | null> {
		if (!(await this.hasRemovalSchema())) return null;
		return enrollmentKeyIdColumn(await ed25519KeyIdForRevocation(publicKey));
	}
	/**
	 * ADR 0005 Section 8 rebind storage; null until migration 0038 is applied.
	 * Raw like SQLite's: the rebind tables are gated here, not per statement.
	 */
	readDeviceRebindBackend(): Promise<AuthLinkBackend | null> {
		return readDeviceRebindBackend(createRawD1AuthLinkBackend(this.db));
	}
	/** For a first-time person's second sign-in and joining. */
	firstTimeInvitationStorage(): FirstTimeInvitationStorage {
		const { accountChangeBackend: backend, personInvitations: invitations } = this;
		return { backend, invitations, options: {} };
	}
	readDeviceRejoinBackend(): Promise<AuthLinkBackend | null> {
		return readDeviceRejoinBackend(createRawD1AuthLinkBackend(this.db));
	}
	/** Headless account-linking storage; null before migration 0043. */
	readHeadlessLinkBackend(): Promise<AuthLinkBackend | null> {
		return readHeadlessLinkBackend(createRawD1AuthLinkBackend(this.db));
	}
	async getAccountChanges(): Promise<AccountChangeOperations> {
		await this.accountChangeBackend.first({ sql: "SELECT 1", values: [] });
		return this.accountChangesCapability;
	}
	readAccountConnectionSchemaState(): Promise<ConnectionSchemaState> {
		return readConnectionSchemaState({
			first: <T>({ sql, values }: AuthLinkStatement) =>
				this.db
					.prepare(sql)
					.bind(...values)
					.first<T>(),
		});
	}

	/** One fresh startup lookup; returned operations still check every SQL entry. */
	async readAccountChangeCapability(): Promise<AccountChangeOperations | null> {
		const state = await this.readAccountConnectionSchemaState();
		if (state === "upgrade_required") throw new CoordinatorAuthSchemaUpgradeRequiredError();
		return state === "ready" ? this.accountChangesCapability : null;
	}
	async readAuthBrowserTransactionActivity(
		input: { binderHash: string },
		config: CoordinatorAuthBrowserConfig,
	) {
		return this.authBrowserTransactions.readAuthBrowserTransactionActivity(input, config);
	}
	async startAuthBrowserTransaction(
		input: CoordinatorAuthBrowserTransactionStartInput,
		config: CoordinatorAuthBrowserConfig,
	) {
		return this.authBrowserTransactions.startAuthBrowserTransaction(input, config);
	}
	async startHeadlessAuthLinkBrowserTransaction(
		input: CoordinatorAuthHeadlessBrowserStartInput,
		config: CoordinatorAuthBrowserConfig,
	) {
		return this.authBrowserTransactions.startHeadlessAuthLinkBrowserTransaction(input, config);
	}
	async consumeAuthBrowserTransaction(
		input: CoordinatorAuthBrowserTransactionConsumeInput,
		config: CoordinatorAuthBrowserConfig,
	) {
		return this.authBrowserTransactions.consumeAuthBrowserTransaction(input, config);
	}
	async readAuthBrowserTransactionPurpose(
		input: CoordinatorAuthBrowserTransactionConsumeInput,
		config: CoordinatorAuthBrowserConfig,
	) {
		return this.authBrowserTransactions.readAuthBrowserTransactionPurpose(input, config);
	}
	async resolveAuthLinkBrowserTransaction(
		input: CoordinatorAuthLinkBrowserTransactionResolveInput,
		config: CoordinatorAuthBrowserConfig,
	) {
		return this.authBrowserTransactions.resolveAuthLinkBrowserTransaction(input, config);
	}
	async cancelAuthSigninBrowserTransaction(
		input: CoordinatorAuthSigninBrowserTransactionCancelInput,
		scope: CoordinatorAuthBrowserTransactionScope,
	) {
		return this.authBrowserTransactions.cancelAuthSigninBrowserTransaction(input, scope);
	}
	async retireAuthBrowserTransactions(
		config: CoordinatorAuthBrowserConfig,
		options?: CoordinatorAuthBrowserTransactionRetirementOptions,
	) {
		return this.authBrowserTransactions.retireAuthBrowserTransactions(config, options);
	}
	async purgeAuthSigninBrowserTransactions(
		scope: CoordinatorAuthBrowserTransactionScope,
		options?: CoordinatorAuthBrowserTransactionMaintenanceOptions,
	) {
		return this.authBrowserTransactions.purgeAuthSigninBrowserTransactions(scope, options);
	}
	async maintainAuthBrowserTransactions(
		scope: CoordinatorAuthBrowserTransactionScope,
		options?: CoordinatorAuthBrowserTransactionMaintenanceOptions,
	) {
		return this.authBrowserTransactions.maintainAuthBrowserTransactions(scope, options);
	}

	async redeemAuthLinkSession(
		input: CoordinatorAuthLinkSessionRedeemInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authSessions.redeemAuthLinkSession(input, config);
	}
	async redeemAuthLinkSessionWithBrowserTransaction(
		input: CoordinatorAuthBoundLinkSessionRedeemInput,
		config: CoordinatorAuthBrowserConfig,
	) {
		return this.authSessions.redeemAuthLinkSessionWithBrowserTransaction(input, config);
	}
	async preserveAuthLinkSessionCompletion(
		input: CoordinatorAuthBoundLinkSessionRedeemInput,
		config: CoordinatorAuthBrowserConfig,
	) {
		return this.authSessions.preserveAuthLinkSessionCompletion(input, config);
	}
	async purgeAuthGuardedSigninSessions(
		scope: CoordinatorAuthSessionScope,
		options?: CoordinatorAuthSessionPurgeOptions,
	) {
		return this.authSessions.purgeAuthGuardedSigninSessions(scope, options);
	}
	async purgeAuthGuardedSigninReceipts(
		scope: CoordinatorAuthSessionScope,
		options?: CoordinatorAuthSessionPurgeOptions,
	) {
		return this.authSessions.purgeAuthGuardedSigninReceipts(scope, options);
	}
	async signInWithAuthAccount(
		input: CoordinatorAuthAccountSignInInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authSessions.signInWithAuthAccount(input, config);
	}
	async signInWithConsumedBrowserTransaction(
		input: CoordinatorAuthAccountSignInInput,
		config: CoordinatorAuthBrowserConfig,
	) {
		return this.authSessions.signInWithConsumedBrowserTransaction(input, config);
	}
	async readAuthSession(credentialHash: string, config: CoordinatorAuthLinkConfig) {
		return this.authSessions.readAuthSession(credentialHash, config);
	}
	async recordAuthAccountProfile(
		input: CoordinatorAuthAccountProfileInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authAccountProfiles.recordAuthAccountProfile(input, config);
	}
	async readAuthSessionAccount(credentialHash: string, config: CoordinatorAuthLinkConfig) {
		return this.authAccountProfiles.readAuthSessionAccount(credentialHash, config);
	}
	async clearRevokedAuthAccountProfile(
		input: { linkId: string },
		scope: { coordinatorId: string },
	) {
		return this.authAccountProfiles.clearRevokedAuthAccountProfile(input, scope);
	}
	async signOutAuthSession(credentialHash: string, scope: CoordinatorAuthSessionScope) {
		return this.authSessions.signOutAuthSession(credentialHash, scope);
	}
	async revokeAuthAccountLink(input: { linkId: string }, scope: CoordinatorAuthSessionScope) {
		return this.authSessions.revokeAuthAccountLink(input, scope);
	}

	async maintainAuthLinkAttempts(
		config: CoordinatorAuthLinkConfig,
		options?: CoordinatorAuthLinkMaintenanceOptions,
	) {
		return this.authLinks.maintainAuthLinkAttempts(config, options);
	}
	readAccountLinkStatus(...args: Parameters<AccountLinkStatusOperations["readAccountLinkStatus"]>) {
		return this.accountLinkStatus.readAccountLinkStatus(...args);
	}
	readAccountOwnerTarget(
		...args: Parameters<AccountOwnerTargetOperations["readAccountOwnerTarget"]>
	) {
		return this.accountOwnerTarget.readAccountOwnerTarget(...args);
	}
	readResolvedAccountOwnerStatus(
		...args: Parameters<ResolvedAccountOwnerStatusOperations["readResolvedAccountOwnerStatus"]>
	) {
		return new ResolvedAccountOwnerStatusOperations(
			requireReadBatch({
				...this.accountChangeBackend,
				all: async <T>({ sql, values }: AuthLinkStatement) => {
					const result = await this.db
						.prepare(sql)
						.bind(...values)
						.all<T>();
					if (!result.results) throw new Error("resolved_account_owner_status_unavailable");
					return result.results;
				},
			}),
		).readResolvedAccountOwnerStatus(...args);
	}
	private ownerResolutionReviews(): OwnerResolutionReviewOperations {
		return new OwnerResolutionReviewOperations(
			requireReadBatch({
				...createD1AuthLinkBackend(this.db),
				all: async <T>({ sql, values }: AuthLinkStatement) => {
					const result = await this.db
						.prepare(sql)
						.bind(...values)
						.all<T>();
					if (!result.results) throw new Error("owner_resolution_rows_unavailable");
					return result.results;
				},
			}),
		);
	}
	previewOwnerResolutionReview(
		...args: Parameters<OwnerResolutionReviewOperations["previewOwnerResolutionReview"]>
	) {
		return this.ownerResolutionReviews().previewOwnerResolutionReview(...args);
	}
	confirmOwnerResolutionReview(
		...args: Parameters<OwnerResolutionReviewOperations["confirmOwnerResolutionReview"]>
	) {
		return this.ownerResolutionReviews().confirmOwnerResolutionReview(...args);
	}
	readAuthDeviceClaimReadiness(
		...args: Parameters<AccountLinkStatusOperations["readAuthDeviceClaimReadiness"]>
	) {
		return this.accountLinkStatus.readAuthDeviceClaimReadiness(...args);
	}
	async createAuthLinkAttempt(
		input: CoordinatorAuthLinkCreateInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.createAuthLinkAttempt(input, config);
	}
	async claimAuthLinkAttempt(
		input: CoordinatorAuthLinkClaimInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.claimAuthLinkAttempt(input, config);
	}
	async recordAuthLinkOidcVerified(
		input: CoordinatorAuthLinkOidcInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.recordAuthLinkOidcVerified(input, config);
	}
	async confirmAuthLinkAttempt(
		input: CoordinatorAuthLinkConfirmInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.confirmAuthLinkAttempt(input, config);
	}
	async readAuthLinkCompletionDestination(
		input: CoordinatorAuthLinkClaimInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.readAuthLinkCompletionDestination(input, config);
	}
	async finalizeAuthLinkAttempt(
		input: CoordinatorAuthLinkFinalizeInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.finalizeAuthLinkAttempt(input, config);
	}
	async failAuthLinkAttempt(
		input: CoordinatorAuthLinkFailInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.failAuthLinkAttempt(input, config);
	}
	async getAuthLinkAttemptStatus(
		attemptId: string,
		requester: CoordinatorAuthLinkRequester,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.getAuthLinkAttemptStatus(attemptId, requester, config);
	}
	async createHeadlessAuthLinkAttempt(
		input: CoordinatorAuthLinkHeadlessCreateInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.createHeadlessAuthLinkAttempt(input, config);
	}
	async confirmHeadlessAuthLinkAttempt(
		input: CoordinatorAuthLinkClaimInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.confirmHeadlessAuthLinkAttempt(input, config);
	}
	async getAuthLinkBrowserAttemptStatus(
		input: CoordinatorAuthLinkClaimInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.getAuthLinkBrowserAttemptStatus(input, config);
	}
	async readHeadlessAuthLinkDeviceName(
		input: CoordinatorAuthLinkClaimInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.readHeadlessAuthLinkDeviceName(input, config);
	}
	async readHeadlessAuthLinkApproval(
		input: CoordinatorAuthLinkHeadlessApprovalInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.readHeadlessAuthLinkApproval(input, config);
	}
	async finalizeHeadlessAuthLinkAttempt(
		input: CoordinatorAuthLinkHeadlessFinalizeInput,
		config: CoordinatorAuthLinkConfig,
	) {
		return this.authLinks.finalizeHeadlessAuthLinkAttempt(input, config);
	}

	async close(): Promise<void> {
		// No-op for D1 bindings.
	}

	async issueIdentityGroupGrantFromControllerAttestation(
		input: CoordinatorIdentityGroupGrantIssueInput,
	): Promise<CoordinatorIdentityGroupGrantIssueResult> {
		const captured = captureIdentityGroupGrantInput(input, ["coordinatorId", "attestationId"]);
		if (!captured) return { kind: "rejected", error: "invalid_grant_input" };
		try {
			const source = await firstRow<CoordinatorEnrollment>(
				this.db
					.prepare(IDENTITY_GROUP_GRANT_SOURCE_SQL)
					.bind(captured.coordinatorId, captured.attestationId),
			);
			if (!source) return { kind: "rejected", error: "grant_authority_unavailable" };
			const authority = [
				captured.coordinatorId,
				captured.attestationId,
				source.group_id,
				source.device_id,
				source.public_key,
				source.fingerprint,
				source.identity_id,
				source.device_id,
				await ed25519KeyIdForRevocation(source.public_key),
			];
			const grant = await firstRow<CoordinatorIdentityGroupGrant>(
				this.db.prepare(IDENTITY_GROUP_GRANT_INSERT_SQL).bind(nowISO(), ...authority),
			);
			if (grant) return { kind: "created", grant };
			// Never return a separately fetched grant after an authority check.
			const existing = await firstRow<CoordinatorIdentityGroupGrant>(
				this.db.prepare(IDENTITY_GROUP_GRANT_RETRY_SQL).bind(...authority),
			);
			if (existing) return { kind: "existing", grant: existing };
			return { kind: "rejected", error: "grant_authority_unavailable" };
		} catch {
			throw new Error("identity_group_grant_write_incomplete");
		}
	}

	async listIdentityGroupGrantRevisions(
		input: CoordinatorIdentityGroupGrantScope,
	): Promise<CoordinatorIdentityGroupGrant[]> {
		const captured = captureIdentityGroupGrantInput(input, ["coordinatorId", "identityId"]);
		if (!captured) throw new Error("invalid_grant_input");
		const result = await this.db
			.prepare(IDENTITY_GROUP_GRANT_LIST_SQL)
			.bind(captured.coordinatorId, captured.identityId)
			.all<CoordinatorIdentityGroupGrant>();
		if (!Array.isArray(result?.results)) throw new Error("identity_group_grant_read_incomplete");
		return result.results;
	}

	async revokeIdentityGroupGrant(
		input: CoordinatorIdentityGroupGrantRevokeInput,
	): Promise<boolean> {
		const captured = captureIdentityGroupGrantInput(input, [
			"coordinatorId",
			"identityId",
			"groupId",
			"expectedRevision",
		]);
		if (!captured) return false;
		const result = (await this.db
			.prepare(IDENTITY_GROUP_GRANT_REVOKE_SQL)
			.bind(
				nowISO(),
				captured.coordinatorId,
				captured.identityId,
				captured.groupId,
				captured.expectedRevision,
			)
			.run()) as D1RunResultLike | undefined;
		const changes = result?.meta?.changes;
		if (typeof changes !== "number" || !Number.isSafeInteger(changes) || changes < 0 || changes > 1)
			throw new Error("identity_group_grant_write_incomplete");
		return changes === 1;
	}

	async createAuthControllerAttestation(
		input: CoordinatorAuthControllerReviewInput,
	): Promise<CoordinatorAuthControllerCreateResult> {
		const review = captureAuthControllerReview(input);
		if (!review) return { kind: "rejected", error: "invalid_review_input" };
		const source = await firstRow<CoordinatorEnrollment>(
			this.db.prepare(AUTH_CONTROLLER_ENROLLMENT_SQL).bind(review.groupId, review.deviceId),
		);
		if (!source) return authControllerUnavailableResult(review);
		const authority = authControllerAuthorityValues(
			source,
			await ed25519KeyIdForRevocation(source.public_key),
		);
		const conflict = await firstRow<CoordinatorAuthControllerAttestation>(
			this.db.prepare(AUTH_CONTROLLER_CONFLICT_SQL).bind(...authControllerConflictValues(review)),
		);
		if (conflict) return this.resolveAuthControllerRetry(review, authority);
		const consistency = await this.readAuthControllerConsistency(review);
		if (!consistency) return authControllerUnavailableResult(review);
		try {
			const inserted = await this.insertAuthControllerAttestation(review, authority, consistency);
			if (inserted === 0) {
				// The winner changes the evidence pin. Recapture without accepting new conflicts.
				const retryConsistency = await this.readAuthControllerConsistency(review);
				if (!retryConsistency) return authControllerUnavailableResult(review);
				return this.resolveAuthControllerRetry(review, authority, retryConsistency);
			}
		} catch (error) {
			if (!isAuthControllerUniqueError(error)) throw error;
			return this.resolveAuthControllerRetry(review, authority);
		}
		const attestation = await firstRow<CoordinatorAuthControllerAttestation>(
			this.db
				.prepare(AUTH_CONTROLLER_ACTIVE_SQL)
				.bind(review.coordinatorId, review.attestationId, ...authority),
		);
		if (!attestation) throw new Error("auth_controller_persistence_incomplete");
		return { kind: "created", attestation };
	}

	/**
	 * The insert, led by the guards for the retained-ownership reads and the reviewed
	 * snapshot. Zero when either no longer holds, as the old insert then selected nothing.
	 */
	private async insertAuthControllerAttestation(
		review: CoordinatorAuthControllerReviewInput,
		authority: (string | null)[],
		consistency: NegativeOwnerGuards,
	): Promise<number> {
		const controller = await readControllerReview(this.controllerBackend, review, authority);
		if (!controller.allowed) return 0;
		const guards = [...consistency.guards, ...controller.guards];
		try {
			const changes = await this.controllerBackend.batch([
				...guards,
				controllerInsertStatement(review, nowISO(), authority),
			]);
			if (!Array.isArray(changes)) throw new Error("auth_controller_persistence_incomplete");
			return Number(changes[guards.length] ?? 0);
		} catch (error) {
			if (isSnapshotChanged(error)) return 0;
			throw error;
		}
	}

	private readAuthControllerConsistency(review: CoordinatorAuthControllerReviewInput) {
		return readNegativeOwnerConsistency(this.controllerBackend, {
			...review,
			ownerIdentityId: review.identityId,
			enrollment: { groupId: review.groupId },
			verifiedHistory: review.verifiedSnapshot?.legacyHistory,
		});
	}

	/** The statement's first row, read in one batch after the guards; null when one fails. */
	private async readAuthControllerGuarded<T>(
		guards: AuthLinkStatement[],
		statement: AuthLinkStatement,
	): Promise<T | null> {
		if (guards.length === 0) return this.controllerBackend.first<T>(statement);
		const read = this.controllerBackend.readBatch;
		if (!read) throw new Error("auth_link_atomic_batch_required");
		try {
			const rows = await read<T>([...guards, statement]);
			return rows[guards.length]?.[0] ?? null;
		} catch (error) {
			if (isSnapshotChanged(error)) return null;
			throw error;
		}
	}

	private async resolveAuthControllerRetry(
		input: CoordinatorAuthControllerReviewInput,
		authority: (string | null)[],
		consistency?: NegativeOwnerGuards,
	): Promise<CoordinatorAuthControllerCreateResult> {
		const controller = await readControllerReview(this.controllerBackend, input, authority);
		const eligible =
			controller.allowed &&
			(await this.readAuthControllerGuarded<{ eligible: number }>(
				controller.guards,
				controllerEligibleStatement(input, authority),
			));
		if (!eligible) return authControllerUnavailableResult(input);
		const row = await firstRow<CoordinatorAuthControllerAttestation>(
			this.db.prepare(AUTH_CONTROLLER_CONFLICT_SQL).bind(...authControllerConflictValues(input)),
		);
		const result = authControllerRetryResult(input, row);
		if (result.kind === "rejected") return result;
		const active = await this.readAuthControllerGuarded<CoordinatorAuthControllerAttestation>(
			[...(consistency?.guards ?? []), ...controller.guards],
			controllerActiveStatement(input, authority),
		);
		// A change after the conflict read makes this review stale, including revocation.
		if (!active)
			return {
				kind: "rejected",
				error: input.verifiedSnapshot ? "review_stale" : "enrollment_mismatch",
			};
		return authControllerRetryResult(input, active);
	}

	async getActiveAuthControllerAttestation(
		coordinatorId: string,
		attestationId: string,
	): Promise<CoordinatorAuthControllerAttestation | null> {
		if (!isAuthControllerId(coordinatorId) || !isAuthControllerId(attestationId)) return null;
		const source = await firstRow<CoordinatorEnrollment>(
			this.db.prepare(AUTH_CONTROLLER_CURRENT_ENROLLMENT_SQL).bind(coordinatorId, attestationId),
		);
		if (!source) return null;
		const authority = authControllerAuthorityValues(
			source,
			await ed25519KeyIdForRevocation(source.public_key),
		);
		return firstRow<CoordinatorAuthControllerAttestation>(
			this.db.prepare(AUTH_CONTROLLER_ACTIVE_SQL).bind(coordinatorId, attestationId, ...authority),
		);
	}

	async readAuthControllerAttestationForSnapshot(
		input: CoordinatorAuthControllerReviewInput,
	): Promise<CoordinatorAuthControllerAttestation | null> {
		const review = captureAuthControllerReview(input);
		if (!review?.verifiedSnapshot?.accountOwnerTarget) return null;
		const source = await firstRow<CoordinatorEnrollment>(
			this.db.prepare(AUTH_CONTROLLER_ENROLLMENT_SQL).bind(review.groupId, review.deviceId),
		);
		if (!source) return null;
		const authority = authControllerAuthorityValues(
			source,
			await ed25519KeyIdForRevocation(source.public_key),
		);
		const controller = await readControllerReview(this.controllerBackend, review, authority);
		if (!controller.allowed) return null;
		return this.readAuthControllerGuarded<CoordinatorAuthControllerAttestation>(
			controller.guards,
			controllerActiveStatement(review, authority),
		);
	}

	async hasAuthControllerSubjectOwnerConflict(
		input: CoordinatorAuthControllerSubjectOwnerInput,
	): Promise<boolean> {
		return !!(await firstRow<{ conflict: number }>(
			this.db
				.prepare(AUTH_CONTROLLER_SUBJECT_OWNER_CONFLICT_SQL)
				.bind(...authControllerSubjectOwnerConflictValues(input)),
		));
	}

	async revokeAuthControllerAttestation(
		coordinatorId: string,
		attestationId: string,
	): Promise<boolean> {
		if (!isAuthControllerId(coordinatorId) || !isAuthControllerId(attestationId)) return false;
		return (
			(await runChanges(
				this.db.prepare(AUTH_CONTROLLER_REVOKE_SQL).bind(nowISO(), coordinatorId, attestationId),
			)) > 0
		);
	}

	async createGroup(_groupId: string, _displayName?: string | null): Promise<void> {
		await this.db
			.prepare(
				"INSERT OR IGNORE INTO groups(group_id, display_name, archived_at, created_at) VALUES (?, ?, NULL, ?)",
			)
			.bind(_groupId, _displayName ?? null, nowISO())
			.run();
	}

	async getGroup(_groupId: string): Promise<CoordinatorGroup | null> {
		const row = await firstRow<CoordinatorGroup>(
			this.db
				.prepare(
					"SELECT group_id, display_name, archived_at, created_at FROM groups WHERE group_id = ?",
				)
				.bind(_groupId),
		);
		return row ? rowToRecord<CoordinatorGroup>(row) : null;
	}

	async listGroups(_includeArchived = false): Promise<CoordinatorGroup[]> {
		const where = _includeArchived ? "" : "WHERE archived_at IS NULL";
		return (
			await allRows<CoordinatorGroup>(
				this.db.prepare(
					`SELECT group_id, display_name, archived_at, created_at FROM groups ${where} ORDER BY created_at ASC`,
				),
			)
		).map((row) => rowToRecord<CoordinatorGroup>(row));
	}

	async renameGroup(_groupId: string, _displayName: string): Promise<boolean> {
		return (
			(await runChanges(
				this.db
					.prepare("UPDATE groups SET display_name = ? WHERE group_id = ?")
					.bind(_displayName, _groupId),
			)) > 0
		);
	}

	async archiveGroup(_groupId: string, _archivedAt = nowISO()): Promise<boolean> {
		return (
			(await adminWriteChanges(
				this.db,
				this.db
					.prepare("UPDATE groups SET archived_at = ? WHERE group_id = ? AND archived_at IS NULL")
					.bind(_archivedAt, _groupId),
			)) > 0
		);
	}

	async unarchiveGroup(_groupId: string): Promise<boolean> {
		if (((await this.getGroup(_groupId))?.archived_at ?? null) === null) return false;
		const [result] = await writeUnlessRestoring(this.db, groupsRestoringGroup(_groupId), [
			this.db
				.prepare(
					"UPDATE groups SET archived_at = NULL WHERE group_id = ? AND archived_at IS NOT NULL",
				)
				.bind(_groupId),
		]);
		return legacyDeviceWriteChanges(result) > 0;
	}

	async enrollDevice(
		_groupId: string,
		_opts: CoordinatorEnrollDeviceInput,
		invitation?: { inviteId: string },
	): Promise<void> {
		const inviteId = invitation?.inviteId;
		const { deviceId, publicKey, fingerprint, identityId, displayName } = captureLegacyEnrollment(
			_groupId,
			_opts,
		);
		try {
			const currentPublicKey = captureLegacyEnrollmentPublicKey(
				await firstRow<unknown>(
					this.db
						.prepare("SELECT public_key FROM enrolled_devices WHERE group_id = ? AND device_id = ?")
						.bind(_groupId, deviceId),
				),
			);
			const keyId = await ed25519KeyIdForRevocation(publicKey);
			const currentKeyId =
				currentPublicKey === null ? null : await ed25519KeyIdForRevocation(currentPublicKey);
			const enrollment = {
				groupId: _groupId,
				deviceId,
				publicKey,
				fingerprint,
				identityId: identityId ?? null,
				displayName: displayName ?? null,
				createdAt: nowISO(),
				keyId,
				currentPublicKey,
				currentKeyId,
				storeKeyId: await this.hasRemovalSchema(),
				checkRemoval: true,
				inviteId,
			};
			const writes = legacyEnrollmentWriteStatements(enrollment);
			const restored = groupsRestoringDevice({ groupIds: [_groupId], deviceId, publicKey });
			if (legacyEnrollmentWritten(await this.runLegacyEnrollmentWrites(writes, restored))) return;
			const denial = legacyEnrollmentDenialStatement(enrollment);
			throw new Error(
				legacyDeviceDenial(
					await firstRow<unknown>(this.db.prepare(denial.sql).bind(...denial.values)),
				),
			);
		} catch (error) {
			legacyDeviceAuthorizationFailure(error);
		}
	}

	/**
	 * A key text change, with its key ID reset, its
	 * rewrite, and its completion assertion, runs as one atomic batch. The assertion
	 * raises inside the batch, so a reset that the rewrite did not follow never commits.
	 */
	private async runLegacyEnrollmentWrites(
		writes: LegacyEnrollmentStatement[],
		restored: AuthLinkStatement,
	): Promise<number[]> {
		const statements = writes.map(({ sql, values }) => this.db.prepare(sql).bind(...values));
		const results = await writeUnlessRestoring(this.db, restored, statements);
		return results.filter((_, index) => !writes[index]?.assertion).map(legacyDeviceWriteChanges);
	}

	async listEnrolledDevices(
		_groupId: string,
		_includeDisabled?: boolean,
	): Promise<CoordinatorEnrollment[]> {
		const where = _includeDisabled ? "" : "AND enrolled_devices.enabled = 1";
		const rows = (
			await allRows<CoordinatorEnrollment>(
				this.db
					.prepare(`SELECT ${ENROLLMENT_PRESENCE_COLUMNS}, ${ENROLLMENT_OWNERSHIP_COLUMNS}
						 FROM enrolled_devices
						 LEFT JOIN presence_records
						   ON presence_records.group_id = enrolled_devices.group_id
						  AND presence_records.device_id = enrolled_devices.device_id
						 WHERE enrolled_devices.group_id = ? ${where}
						   AND ${usableDeviceIdSql("enrolled_devices.device_id")}
						 ORDER BY enrolled_devices.created_at ASC, enrolled_devices.device_id ASC`)
					.bind(_groupId),
			)
		).map(rowToEnrollmentWithPresence);
		return withEnrollmentOwnership(rows);
	}

	async getEnrollment(
		_groupId: string,
		_deviceId: string,
		_includeDisabled = false,
	): Promise<CoordinatorEnrollment | null> {
		const enabledClause = _includeDisabled ? "" : "AND enabled = 1";
		const row = await firstRow<CoordinatorEnrollment>(
			this.db
				.prepare(`SELECT ${ENROLLMENT_COLUMNS}
					 FROM enrolled_devices
					 WHERE group_id = ? AND device_id = ? ${enabledClause}`)
				.bind(_groupId, _deviceId),
		);
		return row ? rowToRecord<CoordinatorEnrollment>(row) : null;
	}

	async renameDevice(_groupId: string, _deviceId: string, _displayName: string): Promise<boolean> {
		return (
			(await adminWriteChanges(
				this.db,
				this.db
					.prepare(`UPDATE enrolled_devices SET display_name = ?
					 WHERE group_id = ? AND device_id = ?`)
					.bind(_displayName, _groupId, _deviceId),
			)) > 0
		);
	}

	async setDeviceEnabled(_groupId: string, _deviceId: string, _enabled: boolean): Promise<boolean> {
		assertLegacyDeviceScope(_groupId, _deviceId);
		if (typeof _enabled !== "boolean") throw new Error("invalid_input");
		if (_enabled) {
			const { on, wasOff } = await this.turnDeviceOn(_groupId, _deviceId);
			const event = { event: "device_enabled", deviceId: _deviceId, groupIds: [_groupId] } as const;
			if (on && wasOff) await grantAccessAfterEvent(createRawD1AuthLinkBackend(this.db), event);
			return on;
		}
		return (
			(await adminWriteChanges(
				this.db,
				this.db
					.prepare(`UPDATE enrolled_devices SET enabled = ?
					 WHERE group_id = ? AND device_id = ?`)
					.bind(0, _groupId, _deviceId),
			)) > 0
		);
	}

	/** Also says whether the device was off, because turning it on again changes nothing. */
	private async turnDeviceOn(
		groupId: string,
		deviceId: string,
	): Promise<{ on: boolean; wasOff: boolean }> {
		let wasOff = false;
		try {
			const publicKey = captureLegacyEnrollmentPublicKey(
				await firstRow<unknown>(
					this.db
						.prepare("SELECT public_key FROM enrolled_devices WHERE group_id = ? AND device_id = ?")
						.bind(groupId, deviceId),
				),
			);
			const input = {
				groupId,
				deviceId,
				publicKey,
				keyId: publicKey === null ? null : await ed25519KeyIdForRevocation(publicKey),
				storeKeyId: await this.hasRemovalSchema(),
			};
			if (publicKey !== null) {
				const raise = enableMembershipEpochStatement(input, nowISO());
				const write = legacyEnableWriteStatement(input);
				const before = this.db
					.prepare("SELECT enabled FROM enrolled_devices WHERE group_id = ? AND device_id = ?")
					.bind(groupId, deviceId);
				const writes = [raise, write].map(({ sql, values }) =>
					this.db.prepare(sql).bind(...values),
				);
				const [read, , result] = await writeTurnOn(this.db, { groupId, deviceId, publicKey }, [
					before,
					...writes,
				]);
				wasOff = (read as { results?: { enabled: number }[] }).results?.[0]?.enabled === 0;
				if (legacyDeviceWriteChanges(result) === 1) return { on: true, wasOff };
			} else if (!input.storeKeyId) return { on: false, wasOff };
			const denial = legacyEnableDenialStatement(input);
			const on = legacyEnableDenied(
				await firstRow<unknown>(this.db.prepare(denial.sql).bind(...denial.values)),
			);
			return { on, wasOff };
		} catch (error) {
			legacyDeviceAuthorizationFailure(error);
		}
	}

	/**
	 * Records the removal in one atomic batch: the tombstone first, then the
	 * presence row, reciprocal approvals, and the enrollment, each only when this
	 * batch wrote the tombstone. It throws `device_removal_unavailable`, and
	 * deletes nothing, while migration 0048 or 0049 is not applied or any
	 * enrollment has no key ID.
	 */
	async removeDevice(groupId: string, deviceId: string): Promise<boolean> {
		const result = await this.removeEnrollment({ groupId, deviceId });
		return result.kind === "removed";
	}

	async removeEnrollment(input: CoordinatorRemoveEnrollmentInput) {
		return this.keptAccess.forgetAfter(this.deviceRemovals.removeEnrollment(input));
	}

	async previewDeviceRemoval(input: CoordinatorDeviceRemovalPreviewInput) {
		return this.deviceRemovals.previewDeviceRemoval(input);
	}

	async listDeviceRemovals(options?: CoordinatorListDeviceRemovalsInput) {
		return this.deviceRemovals.listDeviceRemovals(options);
	}

	async lookupPeerRemovals(input: CoordinatorPeerRemovalLookupInput) {
		return this.deviceRemovals.lookupPeerRemovals(input);
	}

	async removeDeviceEnrollments(input: CoordinatorRemoveDeviceEnrollmentsInput) {
		return this.keptAccess.forgetAfter(this.deviceRemovals.removeDeviceEnrollments(input));
	}

	/** Bounded, so an operator route can call it until nothing remains. */
	async fillEnrollmentKeyIds(options?: CoordinatorFillEnrollmentKeyIdsOptions) {
		return this.deviceRemovals.fillEnrollmentKeyIds(options);
	}

	readSourceAttachmentHistory(groupId: string, sourceScopeId: string) {
		return this.sourceAttachments.readSourceHistory(groupId, sourceScopeId);
	}

	previewOrPrepareSourceAttachment(
		...args: Parameters<NonNullable<CoordinatorStore["previewOrPrepareSourceAttachment"]>>
	) {
		return this.sourceAttachments.previewOrPrepareCandidate(...args);
	}

	commitSourceAttachment(
		request: Parameters<NonNullable<CoordinatorStore["commitSourceAttachment"]>>[0],
		{ deviceId, keyId }: Parameters<NonNullable<CoordinatorStore["commitSourceAttachment"]>>[1],
	) {
		return this.sourceAttachments.commit(request.key, deviceId, request, {
			sourceGeneration: request.sourceGeneration,
			keyId,
		});
	}

	recoverSourceAttachment(
		...args: Parameters<NonNullable<CoordinatorStore["recoverSourceAttachment"]>>
	) {
		return this.sourceAttachments.recoverAttempt(...args);
	}

	acknowledgeSourceAttachment(
		...args: Parameters<NonNullable<CoordinatorStore["acknowledgeSourceAttachment"]>>
	) {
		return this.sourceAttachments.acknowledgeDrained(...args);
	}

	async recordTeamMemberRemoval(input: CoordinatorRecordTeamMemberRemovalInput) {
		return this.keptAccess.forgetAfter(this.teamMemberRemovals.recordTeamMemberRemoval(input));
	}

	async previewTeamMemberRemoval(input: CoordinatorRecordTeamMemberRemovalInput) {
		return this.teamMemberRemovals.previewTeamMemberRemoval(input);
	}

	async listTeamMemberRemovals(input: CoordinatorListTeamMemberRemovalsInput) {
		return this.teamMemberRemovals.listTeamMemberRemovals(input);
	}

	async readTeamGroupBindings(teamIds: readonly string[]) {
		return this.teamGroupBindings.readTeamGroupBindings(teamIds);
	}

	async bindTeamGroup(input: { teamId: string; groupId: string }) {
		return this.teamGroupBindings.bindTeamGroup(input);
	}

	async revokeInvite(input: CoordinatorRevokeInviteInput) {
		return this.inviteRevocations.revokeInvite(input);
	}

	async recordNonce(_deviceId: string, _nonce: string, _createdAt: string): Promise<boolean> {
		return (
			(await runChanges(
				this.db
					.prepare(
						"INSERT OR IGNORE INTO request_nonces(device_id, nonce, created_at) VALUES (?, ?, ?)",
					)
					.bind(_deviceId, _nonce, _createdAt),
			)) > 0
		);
	}

	async cleanupNonces(_cutoff: string): Promise<void> {
		await this.db.prepare("DELETE FROM request_nonces WHERE created_at < ?").bind(_cutoff).run();
	}

	async getDeviceRevocationTombstone(
		groupId: string,
		deviceId: string,
		requiredRemovalId?: string,
	) {
		return this.deviceRevocations.getDeviceRevocationTombstone(
			groupId,
			deviceId,
			requiredRemovalId,
		);
	}

	async createDeviceRevocation(input: CoordinatorCreateDeviceRevocationInput) {
		return this.keptAccess.forgetAfter(this.deviceRevocations.createDeviceRevocation(input));
	}

	async listDeviceRevocations(input: CoordinatorListDeviceRevocationsInput) {
		return this.deviceRevocations.listDeviceRevocations(input);
	}

	async listRevokedSubjects() {
		return this.deviceRevocations.listRevokedSubjects();
	}

	async recordAuthorizedNonce(input: CoordinatorRecordAuthorizedNonceInput) {
		return this.deviceRevocations.recordAuthorizedNonce(input);
	}

	/** Inserts an invitation. The first Team invitation for a Team ID also binds the ID to this group. */
	private async insertInvite(
		values: Array<string | number | null>,
		metadata: { inviteKind: string; policyTeamId: string | null },
		groupId: string,
	): Promise<void> {
		const insertSql = inviteInsertSql(await this.hasRemovalSchema());
		if (metadata.inviteKind !== "team_member" || !metadata.policyTeamId) {
			await this.db
				.prepare(insertSql)
				.bind(...values)
				.run();
			return;
		}
		await this.teamGroupBindings.insertTeamInvite({
			insertSql,
			values,
			teamId: metadata.policyTeamId,
			groupId,
		});
	}

	/**
	 * Creates an invitation, or returns or renews the one an operation already has.
	 * The stored row keeps only the token's digest and ciphertext; the returned
	 * record carries the bearer token itself in `token`.
	 */
	async createInvite(_opts: CoordinatorCreateInviteInput): Promise<CoordinatorInvite> {
		const now = nowISO();
		const inviteId = tokenUrlSafe(12);
		const token = tokenUrlSafe(24);
		const digest = await tokenDigest(token);
		// Refuses before any write when there is no key or no sealed token storage.
		const sealed = await this.inviteTokens.seal(token, inviteId);
		const expiresAt = normalizeInviteExpiresAt(_opts.expiresAt);
		const group = await this.getGroup(_opts.groupId);
		const operationId = String(_opts.operationId ?? "").trim() || null;
		const reviewedProjectSetDigest = String(_opts.reviewedProjectSetDigest ?? "").trim() || null;
		const metadata = await normalizeCoordinatorInviteMetadata(_opts);
		const assignedIdentityId =
			metadata.inviteKind === "team_member" ? `identity:${tokenUrlSafe(18)}` : null;
		if (Boolean(operationId) !== Boolean(reviewedProjectSetDigest)) {
			throw new Error("operationId and reviewedProjectSetDigest must be provided together.");
		}
		const readOperationInvite = async (): Promise<CoordinatorInvite | null> => {
			if (!operationId) return null;
			const existing = await firstRow<CoordinatorInvite>(
				this.db
					.prepare(`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE operation_id = ?`)
					.bind(operationId),
			);
			if (!existing) return null;
			// Pre-consume create retries can recover the bearer token. Successful
			// consume clears it, so post-consume create retries fail closed.
			if (existing.consumed_at) throw new Error("invite_already_bound");
			if (
				existing.group_id !== _opts.groupId ||
				existing.policy !== _opts.policy ||
				existing.invite_kind !== metadata.inviteKind ||
				existing.reviewed_project_set_digest !== reviewedProjectSetDigest ||
				existing.inviter_actor_id !== (String(_opts.inviterActorId ?? "").trim() || null) ||
				existing.inviter_display_name !== (String(_opts.inviterDisplayName ?? "").trim() || null) ||
				existing.inviter_device_id !== (String(_opts.inviterDeviceId ?? "").trim() || null) ||
				existing.pending_person_id !== (String(_opts.pendingPersonId ?? "").trim() || null) ||
				existing.project_summaries_json !==
					(_opts.projectSummaries ? JSON.stringify(_opts.projectSummaries) : null) ||
				existing.project_intent_json !==
					(_opts.projectIntent ? JSON.stringify(_opts.projectIntent) : null) ||
				existing.policy_team_id !== metadata.policyTeamId ||
				existing.target_identity_id !== metadata.targetIdentityId ||
				existing.reviewed_preview_digest !== metadata.reviewedPreviewDigest ||
				existing.reviewed_intent_json !== metadata.reviewedIntentJson
			) {
				throw new Error("invite_operation_intent_conflict");
			}
			return rowToRecord<CoordinatorInvite>(existing);
		};
		const renewal = inviteRenewal(
			{ token, digest, expiresAt, now },
			_opts.createdBy,
			group?.display_name,
		);
		// Returns the invitation's bearer token, renewing it first when it is revoked or expired.
		const renewOperationInvite = (existing: CoordinatorInvite) =>
			this.inviteTokens.renewOperationInvite(existing, renewal, readOperationInvite);
		if (operationId) {
			const existing = await readOperationInvite();
			if (existing) return await renewOperationInvite(existing);
		}
		try {
			const values = [
				inviteId,
				_opts.groupId,
				sealed.stored,
				_opts.policy,
				expiresAt,
				now,
				_opts.createdBy ?? null,
				group?.display_name ?? null,
				operationId,
				reviewedProjectSetDigest,
				digest,
				String(_opts.inviterActorId ?? "").trim() || null,
				String(_opts.inviterDisplayName ?? "").trim() || null,
				String(_opts.inviterDeviceId ?? "").trim() || null,
				String(_opts.pendingPersonId ?? "").trim() || null,
				_opts.projectSummaries ? JSON.stringify(_opts.projectSummaries) : null,
				_opts.projectIntent ? JSON.stringify(_opts.projectIntent) : null,
				operationId ? "pending" : null,
				metadata.inviteKind,
				metadata.policyTeamId,
				metadata.targetIdentityId,
				assignedIdentityId,
				metadata.reviewedPreviewDigest,
				metadata.reviewedIntentJson,
				sealed.ciphertext,
				sealed.keyId,
			];
			await this.insertInvite(values, metadata, _opts.groupId);
		} catch (error) {
			if (operationId) {
				const existing = await readOperationInvite();
				if (existing) return await renewOperationInvite(existing);
			}
			throw error;
		}
		const row = await firstRow<CoordinatorInvite>(
			this.db
				.prepare(`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE invite_id = ?`)
				.bind(inviteId),
		);
		return { ...rowToRecord<CoordinatorInvite>(row), token };
	}

	async getInviteByOperationId(
		groupId: string,
		operationId: string,
	): Promise<CoordinatorInvite | null> {
		const row = await firstRow<CoordinatorInvite>(
			this.db
				.prepare(`SELECT ${INVITE_COLUMNS}
					 FROM coordinator_invites WHERE group_id = ? AND operation_id = ?`)
				.bind(groupId, operationId),
		);
		return row ? rowToRecord<CoordinatorInvite>(row) : null;
	}

	/**
	 * The invitation with this token digest. A presented token is matched by its
	 * digest only, and a miss writes nothing. Rows from before token digests get
	 * theirs from the admin backfill, which runs before this Worker takes traffic.
	 */
	private async inviteByDigest(
		token: string,
		condition = "",
		values: unknown[] = [],
	): Promise<CoordinatorInvite | null> {
		const digest = await tokenDigest(token);
		const read = () =>
			firstRow<CoordinatorInvite>(
				this.db
					.prepare(
						`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE token_digest = ?${condition}`,
					)
					.bind(digest, ...values),
			);
		const row = await read();
		return row ? rowToRecord<CoordinatorInvite>(row) : null;
	}

	async getInviteByToken(_token: string): Promise<CoordinatorInvite | null> {
		return this.inviteByDigest(_token, " AND revoked_at IS NULL AND expires_at > ?", [nowISO()]);
	}

	async getInviteByTokenForInspection(_token: string): Promise<CoordinatorInvite | null> {
		return this.inviteByDigest(_token);
	}

	async fillInviteTokenDigests(limit: number): Promise<InviteTokenDigestProgress> {
		return this.inviteTokens.fillDigests(limit, nowISO());
	}

	async recordInviteTokenLookupVersion(): Promise<boolean> {
		return this.inviteTokens.recordLookupVersion(nowISO());
	}

	async inviteTokenLookupFence(): Promise<InviteTokenLookupFence> {
		return this.inviteTokens.lookupFence();
	}

	async raiseInviteTokenLookupFloor(version: number): Promise<InviteTokenLookupFence> {
		return this.inviteTokens.raiseLookupFloor(version, nowISO());
	}

	async inviteLinkToken(invite: CoordinatorInvite): Promise<string | null> {
		return this.inviteTokens.linkToken(invite);
	}

	async sealStoredInviteTokens(limit: number): Promise<InviteTokenSealProgress> {
		return this.inviteTokens.sealStoredTokens(limit);
	}

	async inspectRecipientInvite(
		_opts: CoordinatorInspectRecipientInviteInput,
	): Promise<CoordinatorRecipientInviteInspection | null> {
		const invite = await this.getInviteByTokenForInspection(_opts.token);
		if (!invite) return null;
		const inspection = await inspectInvite(invite);
		if (!inspection) return null;
		if (invite.revoked_at) throw new Error("invite_invalid");
		if (
			!invite.consumed_at &&
			new Date(invite.expires_at) <= new Date(normalizeInviteExpiresAt(_opts.now))
		) {
			throw new Error("invite_expired");
		}
		const group = await this.getGroup(invite.group_id);
		if (!group) throw new Error("group_not_found");
		if (group.archived_at) throw new Error("group_archived");
		return inspection;
	}

	private async recoverRecipientInviteGrant(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeRecipientInviteInput,
		guard: {
			sql: string;
			values: unknown[];
			consumedAt: string;
			guards: AuthLinkStatement[];
			assertEligible: (options: { requireBinding: boolean }) => Promise<void>;
		},
	): Promise<void> {
		if (!this.db.batch)
			throw new Error("D1 batch support is required for atomic bootstrap grant recovery.");
		await runRecipientInviteBatch(
			this.db,
			[
				this.db
					.prepare(`UPDATE coordinator_invites SET bootstrap_grant_id = ?,
				trust_state = 'bootstrap_grant_created'
				WHERE invite_id = ? AND invite_kind = 'add_device'
				AND bootstrap_grant_id IS NULL AND inviter_device_id IS NOT NULL
				AND bound_device_id = ? AND recipient_actor_id = ? AND expires_at > ?
				AND EXISTS (SELECT 1 FROM enrolled_devices e
					WHERE e.group_id = coordinator_invites.group_id
					AND e.device_id = coordinator_invites.inviter_device_id AND e.enabled = 1)
				AND ${guard.sql}`)
					.bind(
						tokenUrlSafe(12),
						invite.invite_id,
						opts.deviceId,
						opts.identityId,
						guard.consumedAt,
						...guard.values,
					),
				this.db
					.prepare(`INSERT OR IGNORE INTO coordinator_bootstrap_grants(
				grant_id, group_id, seed_device_id, worker_device_id, expires_at,
				created_at, created_by, revoked_at
			) SELECT i.bootstrap_grant_id, i.group_id, i.inviter_device_id, i.bound_device_id,
				i.expires_at, ?, i.recipient_actor_id, NULL FROM coordinator_invites i
			JOIN enrolled_devices e ON e.group_id = i.group_id
				AND e.device_id = i.inviter_device_id AND e.enabled = 1
			WHERE i.invite_id = ? AND i.invite_kind = 'add_device'
				AND i.bootstrap_grant_id IS NOT NULL AND i.bound_device_id = ?
				AND ${guard.sql}`)
					.bind(guard.consumedAt, invite.invite_id, opts.deviceId, ...guard.values),
			],
			guard,
		);
	}

	private async prepareEligibleRecipientOwner(opts: CoordinatorConsumeRecipientInviteInput) {
		const backend = createRecipientOwnerBackend(this.db);
		const consistency = await readRecipientOwnerConsistency(backend, opts);
		// The decision comes from these reads. The old pin was read once more here; the
		// guards that lead each write batch now re-run every read instead.
		if (!consistency) throw new Error("device_ownership_authorization_unavailable");
		return consistency;
	}

	async consumeRecipientInvite(
		input: CoordinatorConsumeRecipientInviteInput,
	): Promise<CoordinatorRecipientInviteAcceptance> {
		const _opts = { ...input };
		const consumedAt = normalizeInviteExpiresAt(_opts.now);
		validateRecipientOwnerInput(_opts);
		const digest = await tokenDigest(_opts.token);
		const initial = structuredClone(await this.getInviteByTokenForInspection(_opts.token));
		const inspection = initial ? await inspectInvite(initial) : null;
		if (!initial || !inspection || inspection.kind !== _opts.inviteKind || initial.revoked_at) {
			throw new Error("invite_invalid");
		}
		const group = await this.getGroup(initial.group_id);
		if (!group) throw new Error("group_not_found");
		if (group.archived_at) throw new Error("group_archived");
		if (!initial.consumed_at && new Date(initial.expires_at) <= new Date(consumedAt)) {
			throw new Error("invite_expired");
		}
		if (fingerprintPublicKey(_opts.publicKey) !== _opts.fingerprint) {
			throw new Error("fingerprint_mismatch");
		}
		const authoritativeIdentityId = recipientInviteAuthoritativeIdentityId(inspection);
		if (authoritativeIdentityId !== _opts.identityId) {
			throw new Error("invite_identity_conflict");
		}
		validateRecipientInviteBinding(initial, _opts, { requireBinding: false });
		const existingEnrollment = await firstRow<CoordinatorEnrollment>(
			this.db
				.prepare(`SELECT ${ENROLLMENT_COLUMNS}
					FROM enrolled_devices WHERE group_id = ? AND device_id = ?`)
				.bind(initial.group_id, _opts.deviceId),
		);
		validateRecipientEnrollmentTuple(existingEnrollment, _opts);
		const stored = await this.hasRemovalSchema();
		const authorization = await prepareRecipientInviteGuards(this.db, initial, _opts, stored);
		await authorization.assertEligible({ requireBinding: Boolean(initial.consumed_at) });
		const {
			eligibilitySql,
			eligibilityValues,
			boundEligibilitySql,
			boundEligibilityValues,
			assertEligible,
			lift,
		} = await prepareRecipientInvitationRemoval(this.db, initial, _opts, authorization, consumedAt);
		const consistency = await this.prepareEligibleRecipientOwner(_opts);
		const changed = await consumeFreshRecipientInvite(
			this.db,
			{
				invite: initial,
				opts: _opts,
				digest,
				consumedAt,
				identityId: authoritativeIdentityId,
				...(await this.consumeColumns(_opts.publicKey)),
				eligibilitySql,
				eligibilityValues,
				boundEligibilitySql,
				boundEligibilityValues,
			},
			{ assertEligible, lift, consistency },
		);
		await assertEligible({ requireBinding: false });
		const currentGroup = await this.getGroup(initial.group_id);
		if (!currentGroup) throw new Error("group_not_found");
		if (currentGroup.archived_at) throw new Error("group_archived");
		const currentEnrollment = await firstRow<CoordinatorEnrollment>(
			this.db
				.prepare(`SELECT ${ENROLLMENT_COLUMNS}
					FROM enrolled_devices WHERE group_id = ? AND device_id = ?`)
				.bind(initial.group_id, _opts.deviceId),
		);
		validateRecipientEnrollmentTuple(currentEnrollment, _opts);
		const saved = await this.getInviteByTokenForInspection(_opts.token);
		if (
			!saved ||
			saved.revoked_at ||
			(!saved.consumed_at && new Date(saved.expires_at) <= new Date(consumedAt))
		) {
			throw new Error("invite_invalid");
		}
		const savedInspection = await inspectInvite(saved);
		if (!savedInspection || savedInspection.kind !== _opts.inviteKind) {
			throw new Error("invite_invalid");
		}
		const savedIdentityId = recipientInviteAuthoritativeIdentityId(savedInspection);
		if (savedIdentityId !== authoritativeIdentityId) {
			throw new Error("invite_identity_conflict");
		}
		const recoveryNegative = await repairBoundRecipientInviteIdentity(
			this.db,
			_opts,
			saved,
			{ sql: boundEligibilitySql, values: boundEligibilityValues, assertEligible },
			{ winningChanges: changed, consistency, keyId: await this.storedKeyId(_opts.publicKey) },
		);
		await assertEligible({ requireBinding: true });
		const enrollment = await this.getEnrollment(saved.group_id, _opts.deviceId);
		validateAcceptedRecipientEnrollment(enrollment, _opts);
		let savedWithGrant = saved;
		if (
			savedInspection.kind === "add_device" &&
			saved.inviter_device_id &&
			!saved.bootstrap_grant_id &&
			new Date(saved.expires_at) > new Date(consumedAt)
		) {
			await this.recoverRecipientInviteGrant(saved, _opts, {
				sql: boundEligibilitySql,
				values: boundEligibilityValues,
				consumedAt,
				assertEligible,
				guards: recoveryNegative,
			});
			const refreshed = await this.getInviteByTokenForInspection(_opts.token);
			if (!refreshed) throw new Error("invite_invalid");
			savedWithGrant = refreshed;
		}
		const bootstrapGrant = savedWithGrant.bootstrap_grant_id
			? await this.getBootstrapGrant(savedWithGrant.bootstrap_grant_id)
			: null;
		await assertEligible({ requireBinding: true });
		return {
			status: changed === 1 ? "accepted" : "existing",
			invite: savedWithGrant,
			reviewed_intent: savedInspection.reviewed_intent,
			bootstrap_grant: bootstrapGrant,
		};
	}

	async consumeProjectInvite(
		input: CoordinatorConsumeProjectInviteInput,
	): Promise<CoordinatorProjectInviteAcceptance> {
		const _opts = captureLegacyProjectInviteInput(input);
		if (!this.db.batch) throw new Error("D1 batch support is required for atomic invite consume.");
		const consumedAt = normalizeInviteExpiresAt(_opts.now);
		const digest = await tokenDigest(_opts.token);
		const initialRow = await this.getInviteByTokenForInspection(_opts.token);
		const initial = initialRow ? { ...initialRow } : null;
		if (!initial?.operation_id || !initial.project_intent_json || initial.revoked_at) {
			throw new Error("invite_invalid");
		}
		const group = await this.getGroup(initial.group_id);
		if (!group) throw new Error("group_not_found");
		if (group.archived_at) throw new Error("group_archived");
		if (initial.operation_id !== _opts.operationId) throw new Error("invite_invalid");
		if (fingerprintPublicKey(_opts.publicKey) !== _opts.fingerprint) {
			throw new Error("fingerprint_mismatch");
		}
		if (!initial.consumed_at && new Date(initial.expires_at) <= new Date(consumedAt)) {
			throw new Error("invite_expired");
		}
		if (initial.consumed_at) assertProjectInviteBinding(initial, _opts);
		const guard = await this.projectInvitationGuards(initial, _opts, consumedAt);
		const grantId = tokenUrlSafe(12);
		const enrollmentValues = projectInviteEnrollmentValues(initial, _opts);
		const consume: ProjectInviteConsume = {
			invite: initial,
			opts: _opts,
			digest,
			consumedAt,
			...(await this.consumeColumns(_opts.publicKey)),
			guard,
		};
		const statements = [
			...prepareProjectInviteTokenAndEnrollment(this.db, consume, guard.lift),
			this.db
				.prepare(`UPDATE coordinator_invites SET bootstrap_grant_id = ?,
					trust_state = 'bootstrap_grant_created'
					WHERE token_digest = ? AND bootstrap_grant_id IS NULL
					AND bound_device_id = ?
					AND (changes() = 1 OR ? = 1) AND ${PROJECT_INVITE_ENROLLMENT_SQL}
					AND EXISTS (SELECT 1 FROM groups g WHERE g.group_id = coordinator_invites.group_id
						AND g.archived_at IS NULL)
					AND expires_at > ?
					AND EXISTS (SELECT 1 FROM enrolled_devices e WHERE e.group_id = coordinator_invites.group_id
						AND e.device_id = coordinator_invites.inviter_device_id AND e.enabled = 1)
					AND ${guard.boundEligibilitySql}`)
				.bind(
					grantId,
					digest,
					_opts.deviceId,
					initial.consumed_at ? 1 : 0,
					...enrollmentValues,
					consumedAt,
					...guard.boundEligibilityValues,
				),
			this.db
				.prepare(`INSERT OR IGNORE INTO coordinator_bootstrap_grants(
					grant_id, group_id, seed_device_id, worker_device_id, expires_at, created_at,
					created_by, revoked_at
				) SELECT i.bootstrap_grant_id, i.group_id, i.inviter_device_id, i.bound_device_id,
					i.expires_at, ?, i.inviter_actor_id, NULL FROM coordinator_invites i
					JOIN groups g ON g.group_id = i.group_id AND g.archived_at IS NULL
					JOIN enrolled_devices e ON e.group_id = i.group_id AND e.device_id = i.inviter_device_id
					WHERE i.token_digest = ?
					AND ((i.bootstrap_grant_id = ? AND changes() = 1)
						OR (i.bootstrap_grant_id = ? AND ? = 1))
					AND i.bound_device_id = ? AND e.enabled = 1
					AND ${guard.boundEligibilitySql} AND ${PROJECT_INVITE_ENROLLMENT_SQL}`)
				.bind(
					consumedAt,
					digest,
					grantId,
					initial.bootstrap_grant_id ?? null,
					initial.consumed_at ? 1 : 0,
					_opts.deviceId,
					...guard.boundEligibilityValues,
					...enrollmentValues,
				),
		];
		const accepted = await runProjectInviteBatch(this.db, statements, {
			consume,
			guard,
			enrollmentValues,
		});
		// This is a post-commit denial, not a claim that the committed batch was rolled back.
		await guard.assertEligible({ requireBinding: false });
		const currentGroup = await this.getGroup(initial.group_id);
		if (!currentGroup) throw new Error("group_not_found");
		if (currentGroup.archived_at) throw new Error("group_archived");
		const saved = await this.getInviteByTokenForInspection(_opts.token);
		if (!saved) throw new Error("invite_invalid");
		assertProjectInviteBinding(saved, _opts);
		const enrollment = await this.getEnrollment(saved.group_id, _opts.deviceId);
		const seed = saved.inviter_device_id
			? await this.getEnrollment(saved.group_id, saved.inviter_device_id)
			: null;
		const grant = saved.bootstrap_grant_id
			? await this.getBootstrapGrant(saved.bootstrap_grant_id)
			: null;
		await guard.assertEligible({ requireBinding: true });
		if (!enrollment) throw new Error("invite_acceptance_incomplete");
		if (enrollment.identity_id !== _opts.recipientActorId) {
			throw new Error("invite_identity_conflict");
		}
		return {
			status: accepted ? "accepted" : "existing",
			invite: saved,
			enrollment,
			seed_enrollment: seed,
			bootstrap_grant: grant,
		};
	}

	async listInvites(_groupId: string): Promise<CoordinatorInvite[]> {
		return (
			await allRows<CoordinatorInvite>(
				this.db
					.prepare(`SELECT ${INVITE_COLUMNS}
					 FROM coordinator_invites WHERE group_id = ?
					 ORDER BY created_at DESC`)
					.bind(_groupId),
			)
		).map((row) => rowToRecord<CoordinatorInvite>(row));
	}

	private async projectInvitationGuards(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeProjectInviteInput,
		consumedAt: string,
	) {
		return prepareProjectInviteGuards(this.db, invite, opts, {
			hasRemovalSchema: await this.hasRemovalSchema(),
			consumedAt,
		});
	}

	async createJoinRequest(
		_opts: CoordinatorCreateJoinRequestInput,
	): Promise<CoordinatorJoinRequest> {
		_opts = { ..._opts };
		const now = nowISO();
		const requestId = tokenUrlSafe(12);
		const hasRemovalSchema = await this.hasRemovalSchema();
		const removalSeq = joinRequestRemovalSeqSql(hasRemovalSchema);
		// The request keeps only the invitation token's digest.
		const digest = await tokenDigest(_opts.token);
		const removalSeqValues = hasRemovalSchema ? [_opts.groupId, digest] : [];
		const keyId =
			_opts.inviteId === undefined ? null : await ed25519KeyIdForRevocation(_opts.publicKey);
		const guard =
			_opts.inviteId === undefined
				? null
				: joinRequestCreationGuard(hasRemovalSchema, { ..._opts, inviteId: _opts.inviteId, keyId });
		const statement = this.db
			.prepare(`INSERT INTO coordinator_join_requests(
				request_id, group_id, device_id, public_key, fingerprint, display_name, token, status,
				created_at, reviewed_at, reviewed_by${removalSeq.column}
			) SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL${removalSeq.value}
			WHERE ${guard?.sql ?? "1"}`)
			.bind(
				requestId,
				_opts.groupId,
				_opts.deviceId,
				_opts.publicKey,
				_opts.fingerprint,
				_opts.displayName ?? null,
				joinRequestStoredToken(digest),
				now,
				...removalSeqValues,
				...(guard?.values ?? []),
			);
		if ((await runChanges(statement)) !== 1) {
			if (!guard) throw new Error("join_review_incomplete");
			const { denial } = guard;
			throw new Error(
				legacyDeviceDenial(await firstRow(this.db.prepare(denial.sql).bind(...denial.values))),
			);
		}
		const row = await firstRow<CoordinatorJoinRequest>(
			this.db
				.prepare(`SELECT request_id, group_id, device_id, public_key, fingerprint, display_name, token, status, created_at, reviewed_at, reviewed_by
					 FROM coordinator_join_requests WHERE request_id = ?`)
				.bind(requestId),
		);
		return rowToRecord<CoordinatorJoinRequest>(row);
	}

	async listJoinRequests(_groupId: string, _status?: string): Promise<CoordinatorJoinRequest[]> {
		const status = _status ?? "pending";
		return (
			await allRows<CoordinatorJoinRequest>(
				this.db
					.prepare(`SELECT request_id, group_id, device_id, public_key, fingerprint, display_name, token, status, created_at, reviewed_at, reviewed_by
						 FROM coordinator_join_requests
						 WHERE group_id = ? AND status = ?
						 ORDER BY created_at ASC, device_id ASC`)
					.bind(_groupId, status),
			)
		).map((row) => rowToRecord<CoordinatorJoinRequest>(row));
	}

	async reviewJoinRequest(
		_opts: CoordinatorReviewJoinRequestInput,
	): Promise<CoordinatorJoinRequestReviewResult | null> {
		_opts = {
			..._opts,
			bootstrapGrant: _opts.bootstrapGrant ? { ..._opts.bootstrapGrant } : _opts.bootstrapGrant,
		};
		const sourceRow = await firstRow<CoordinatorJoinRequest & { public_key: string }>(
			this.db
				.prepare(`SELECT request_id, group_id, device_id, public_key, fingerprint, display_name, token, status,
					        created_at, reviewed_at, reviewed_by
					 FROM coordinator_join_requests WHERE request_id = ?`)
				.bind(_opts.requestId),
		);
		if (!sourceRow) return null;
		const row = { ...sourceRow };
		if (row.status !== "pending") {
			return { ...rowToRecord<CoordinatorJoinRequest>(row), _no_transition: true };
		}
		const bootstrapGrantRequest = normalizeCoordinatorBootstrapGrantRequest(_opts.bootstrapGrant);
		if (!_opts.approved) return this.denyJoinRequest(_opts);
		if (!this.db.batch) throw new Error("join_review_unavailable");
		const reviewedAt = nowISO();
		const { guard, bootstrapGrantInput } = await this.prepareJoinApproval(
			row,
			bootstrapGrantRequest,
		);
		const statements: D1PreparedStatementLike[] = [
			this.db
				.prepare(`UPDATE coordinator_join_requests
						 SET status = ?, reviewed_at = ?, reviewed_by = ?
						 WHERE request_id = ? AND status = 'pending'
						 AND ${guard.eligibilitySql} AND ${guard.sourceSql}`)
				.bind(
					"approved",
					reviewedAt,
					_opts.reviewedBy ?? null,
					_opts.requestId,
					...guard.eligibilityValues,
					...guard.sourceValues,
				),
		];
		const bootstrapGrantId = bootstrapGrantInput ? tokenUrlSafe(12) : null;
		statements.push(
			...this.prepareJoinApprovalStatements(
				row,
				guard,
				reviewedAt,
				_opts.reviewedBy ?? null,
				bootstrapGrantInput,
				bootstrapGrantId,
				await this.storedKeyId(row.public_key),
			),
		);
		const { device_id: deviceId, public_key: publicKey } = row;
		const restored = groupsRestoringDevice({ groupIds: [row.group_id], deviceId, publicKey });
		const approval = { groupId: row.group_id, requestId: _opts.requestId, guard, restored };
		if (!(await this.executeJoinApprovalBatch(statements, approval)))
			return this.classifyJoinReviewFailure(_opts.requestId, guard);
		return this.readCompletedJoinReview(_opts.requestId, bootstrapGrantId);
	}

	private async prepareJoinApproval(
		row: CoordinatorJoinRequest & { public_key: string },
		bootstrapGrantRequest: ReturnType<typeof normalizeCoordinatorBootstrapGrantRequest>,
	) {
		let bootstrapGrantInput: CoordinatorCreateBootstrapGrantInput | null = null;
		let seedEnrollment: CoordinatorEnrollment | null = null;
		if (bootstrapGrantRequest) {
			seedEnrollment = await firstRow<CoordinatorEnrollment>(
				this.db
					.prepare(
						`SELECT * FROM enrolled_devices WHERE group_id = ? AND device_id = ? AND enabled = 1`,
					)
					.bind(row.group_id, bootstrapGrantRequest.seedDeviceId),
			);
			if (!seedEnrollment) {
				throw new Error("bootstrap grant seed device is not enrolled in the group.");
			}
			seedEnrollment = { ...seedEnrollment };
			if (bootstrapGrantRequest.seedDeviceId === row.device_id) {
				throw new Error("bootstrap grant seed and worker device ids must differ.");
			}
			bootstrapGrantInput = {
				...bootstrapGrantRequest,
				groupId: row.group_id,
				workerDeviceId: row.device_id,
			};
		}
		const currentPublicKey = captureLegacyEnrollmentPublicKey(
			await firstRow<{ public_key: string }>(
				this.db
					.prepare(`SELECT public_key FROM enrolled_devices WHERE group_id = ? AND device_id = ?`)
					.bind(row.group_id, row.device_id),
			),
		);
		const keyId = await ed25519KeyIdForRevocation(row.public_key);
		const evidence = joinReviewGuardEvidence(
			row,
			seedEnrollment,
			{
				recipient: keyId,
				seed: seedEnrollment ? await ed25519KeyIdForRevocation(seedEnrollment.public_key) : null,
				current:
					currentPublicKey === null ? null : await ed25519KeyIdForRevocation(currentPublicKey),
			},
			currentPublicKey,
			await this.hasRemovalSchema(),
		);
		const guard = await this.joinApprovalRemovalGuard(row, keyId, evidence);
		await this.assertJoinApprovalEligible(guard);
		return { guard, bootstrapGrantInput };
	}

	private async joinApprovalRemovalGuard(
		row: CoordinatorJoinRequest & { public_key: string },
		keyId: string | null,
		evidence: ReturnType<typeof joinReviewGuardEvidence>,
	) {
		const removal = joinRequestRemovalFence(
			await this.hasRemovalSchema(),
			{
				requestId: row.request_id,
				deviceId: row.device_id,
				publicKey: row.public_key,
				keyId,
			},
			await this.inviteTokens.joinRequestDigest(row.token),
		);
		return removal
			? {
					...evidence,
					removal,
					eligibilitySql: `${evidence.eligibilitySql} AND (${removal.eligible.sql})`,
					eligibilityValues: [...evidence.eligibilityValues, ...removal.eligible.values],
				}
			: { ...evidence, removal };
	}

	private async assertJoinApprovalEligible(
		guard: Awaited<ReturnType<D1CoordinatorStore["prepareJoinApproval"]>>["guard"],
	) {
		const revocation = await readRecipientInviteDecision(
			() =>
				this.db
					.prepare(`SELECT (${guard.revocationSql}) AS revoked`)
					.bind(...guard.revocationValues),
			["revoked"],
		);
		if (revocation.revoked === 1) throw new Error("device_revoked");
		const state = await readRecipientInviteDecision(
			() =>
				this.db
					.prepare(`SELECT (${guard.revocationSql}) AS revoked, (${guard.ownershipSql}) AS owned,
					${guard.disabled.sql} AS disabled`)
					.bind(...guard.revocationValues, ...guard.ownershipValues, ...guard.disabled.values),
			["revoked", "owned", "disabled"],
		);
		if (state.revoked === 1) throw new Error("device_revoked");
		if (state.owned === 1) throw new Error("device_ownership_requires_verified_identity");
		if (state.disabled === 1) throw new Error(DEVICE_DISABLED);
		await assertInvitationRemovalClear(this.db, guard.removal);
	}

	private async executeJoinApprovalBatch(
		statements: D1PreparedStatementLike[],
		options: {
			groupId: string;
			requestId: string;
			guard: Awaited<ReturnType<D1CoordinatorStore["prepareJoinApproval"]>>["guard"];
			restored: AuthLinkStatement;
		},
	): Promise<boolean> {
		if (!this.db.batch) throw new Error("join_review_unavailable");
		let results: unknown[];
		try {
			results = await writeUnlessRestoring(this.db, options.restored, statements);
		} catch (error) {
			// The group's state refused the approval, before or inside the batch. Nothing was written.
			if (error instanceof CoordinatorMembershipError) throw error;
			// A transport error may follow commit. Only a still-pending request permits denial diagnosis.
			let latest: { status: unknown } | null;
			try {
				latest = await firstRow<{ status: unknown }>(
					this.db
						.prepare(`SELECT status FROM coordinator_join_requests WHERE request_id = ?`)
						.bind(options.requestId),
				);
			} catch {
				throw new Error("join_review_incomplete");
			}
			if (latest?.status === "pending") await this.assertJoinApprovalEligible(options.guard);
			// A trigger abort rolled this batch back. A concurrent review may still have decided the request.
			rethrowDeviceRemovedAbort(error);
			throw new Error("join_review_incomplete");
		}
		if (results.length !== statements.length) throw new Error("join_review_incomplete");
		assertJoinReviewConfirmation(results.at(-1));
		const changes = results.slice(0, -1).map(joinReviewResultChanges);
		const winner = changes[0];
		if ((winner !== 0 && winner !== 1) || changes.some((count) => count !== winner))
			throw new Error("join_review_incomplete");
		return winner === 1;
	}

	private async denyJoinRequest(
		opts: CoordinatorReviewJoinRequestInput,
	): Promise<CoordinatorJoinRequestReviewResult | null> {
		const statement = this.db
			.prepare(`UPDATE coordinator_join_requests SET status = 'denied', reviewed_at = ?, reviewed_by = ?
			WHERE request_id = ? AND status = 'pending'`)
			.bind(nowISO(), opts.reviewedBy ?? null, opts.requestId);
		const changes = this.db.batch
			? joinReviewResultChanges((await this.db.batch([statement]))[0])
			: await runChanges(statement);
		if (changes === 0) return this.classifyJoinReviewFailure(opts.requestId, null);
		if (changes !== 1) throw new Error("join_review_incomplete");
		return this.readCompletedJoinReview(opts.requestId, null);
	}

	private async readCompletedJoinReview(
		requestId: string,
		grantId: string | null,
	): Promise<CoordinatorJoinRequestReviewResult> {
		const updated = await firstRow<CoordinatorJoinRequestReviewResult>(
			this.db
				.prepare(
					`SELECT ${JOIN_REVIEW_COLUMNS} FROM coordinator_join_requests WHERE request_id = ?`,
				)
				.bind(requestId),
		);
		if (!updated) throw new Error("join_review_incomplete");
		const grant = grantId ? await this.getBootstrapGrant(grantId) : null;
		if (grantId && !grant) throw new Error("join_review_incomplete");
		return { ...updated, bootstrap_grant: grant };
	}

	private prepareJoinApprovalStatements(
		row: CoordinatorJoinRequest & { public_key: string },
		guard: ReturnType<typeof joinReviewGuardEvidence>,
		reviewedAt: string,
		reviewedBy: string | null,
		grant: CoordinatorCreateBootstrapGrantInput | null,
		grantId: string | null,
		keyId: string | null,
	): D1PreparedStatementLike[] {
		const approvedSql = `${guard.eligibilitySql} AND EXISTS (SELECT 1 FROM coordinator_join_requests
			WHERE request_id = ? AND status = 'approved' AND reviewed_at = ? AND reviewed_by IS ?)`;
		const approvedValues = [...guard.eligibilityValues, row.request_id, reviewedAt, reviewedBy];
		const enrolledSql = `${approvedSql} AND EXISTS (SELECT 1 FROM enrolled_devices
			WHERE group_id = ? AND device_id = ? AND public_key = ? AND fingerprint = ? AND enabled = 1)`;
		const enrolledValues = [
			...approvedValues,
			row.group_id,
			row.device_id,
			row.public_key,
			row.fingerprint,
		];
		// changes() carries this batch's CAS, not a timestamp that another reviewer can share.
		// CASE raises a SQL error on trigger-side drift rather than committing a zero-row sibling.
		const statements = this.prepareJoinApprovalEnrollment(
			row,
			guard,
			approvedSql,
			approvedValues,
			keyId,
		);
		if (grant && grantId) {
			statements.push(
				this.db
					.prepare(`INSERT INTO coordinator_bootstrap_grants(
				grant_id, group_id, seed_device_id, worker_device_id, expires_at, created_at, created_by, revoked_at)
				SELECT ?, ?, ?, ?, ?, ?, ?, NULL FROM (SELECT 1 WHERE changes() = 1) AS winner
				WHERE CASE WHEN ${enrolledSql} THEN 1 ELSE json('join_review_incomplete') END`)
					.bind(
						grantId,
						grant.groupId,
						grant.seedDeviceId,
						grant.workerDeviceId,
						grant.expiresAt,
						nowISO(),
						grant.createdBy ?? null,
						...enrolledValues,
					),
			);
		}
		// After a key ID reset, the confirmation requires the rewritten row with its key ID.
		const resetKeyId = keyId !== null && guard.changesKeyTextOnly ? keyId : null;
		statements.push(
			this.prepareJoinApprovalConfirmation(
				row,
				reviewedAt,
				reviewedBy,
				guard,
				enrolledSql,
				enrolledValues,
				grant,
				grantId,
				resetKeyId,
			),
		);
		return statements;
	}

	/**
	 * The enrollment write of the winning approval: an INSERT when no row was
	 * captured, an UPDATE of the captured row, and two UPDATEs for a key text change
	 * that keeps the key ID value (see changesKeyTextOnly). The source guard pins
	 * the captured enrollment in the review transition and again in every statement
	 * here, as it did for the former upsert. When the enrollment appeared,
	 * disappeared, or changed key since the read, the transition changes no row and
	 * the request stays pending. Each statement reads changes() of the one before
	 * it and raises when its own guard fails, which rolls the whole batch back. A
	 * rewrite that changes no row without raising leaves the reset to the
	 * confirmation, which raises unless the rewritten row exists.
	 */
	private prepareJoinApprovalEnrollment(
		row: CoordinatorJoinRequest & { public_key: string },
		guard: ReturnType<typeof joinReviewGuardEvidence>,
		approvedSql: string,
		approvedValues: unknown[],
		keyId: string | null,
	): D1PreparedStatementLike[] {
		const currentSql = `${approvedSql} AND ${guard.sourceSql}`;
		const currentValues = [...approvedValues, ...guard.sourceValues];
		const hasEnrollment = guard.sourceValues[0] !== null;
		const displayName = storedDeviceNameOrNull(row.display_name);
		const { sql: keyIdSql, values: keyIdValues } = storedKeyIdWrite(keyId);
		if (!hasEnrollment) {
			return [
				this.db
					.prepare(`INSERT INTO enrolled_devices(
			group_id, device_id, public_key, fingerprint, display_name, enabled, created_at${keyIdSql.column})
			SELECT ?, ?, ?, ?, ?, 1, ?${keyIdSql.value} FROM (SELECT 1 WHERE changes() = 1) AS winner
			WHERE CASE WHEN ${currentSql} THEN 1 ELSE json('join_review_incomplete') END`)
					.bind(
						row.group_id,
						row.device_id,
						row.public_key,
						row.fingerprint,
						displayName,
						nowISO(),
						...keyIdValues,
						...currentValues,
					),
			];
		}
		// The CASE tests changes() first, so only the batch that won the review can raise.
		const winnerSql = `group_id = ? AND device_id = ?
				AND CASE WHEN changes() <> 1 THEN 0 WHEN ${currentSql} THEN 1
					ELSE json('join_review_incomplete') END`;
		const winnerValues = [row.group_id, row.device_id, ...currentValues];
		const update = this.db
			.prepare(`UPDATE enrolled_devices SET public_key = ?, fingerprint = ?,
				display_name = ?, enabled = 1${keyIdSql.assignment}
				WHERE ${winnerSql}`)
			.bind(row.public_key, row.fingerprint, displayName, ...keyIdValues, ...winnerValues);
		if (keyId === null || !guard.changesKeyTextOnly) return [update];
		const reset = this.db
			.prepare(`UPDATE enrolled_devices SET key_id = '' WHERE ${winnerSql}`)
			.bind(...winnerValues);
		return [reset, update];
	}

	private prepareJoinApprovalConfirmation(
		row: CoordinatorJoinRequest,
		reviewedAt: string,
		reviewedBy: string | null,
		guard: ReturnType<typeof joinReviewGuardEvidence>,
		enrolledSql: string,
		enrolledValues: unknown[],
		grant: CoordinatorCreateBootstrapGrantInput | null,
		grantId: string | null,
		resetKeyId: string | null,
	): D1PreparedStatementLike {
		// The enrollment this approval leaves behind when it reset the key ID first:
		// the incoming key text and fingerprint with the recomputed key ID, enabled.
		const rewritten = resetKeyId !== null;
		const rewrittenSql = rewritten
			? ` AND EXISTS (SELECT 1 FROM enrolled_devices WHERE group_id = ? AND device_id = ?
			AND public_key = ? AND fingerprint = ? AND key_id = ? AND enabled = 1)`
			: "";
		const rewrittenValues = rewritten
			? [row.group_id, row.device_id, row.public_key, row.fingerprint, resetKeyId]
			: [];
		const completeSql = `${enrolledSql}${rewrittenSql} AND (? IS NULL OR EXISTS (
			SELECT 1 FROM coordinator_bootstrap_grants WHERE grant_id = ? AND group_id = ?
			AND seed_device_id = ? AND worker_device_id = ? AND expires_at = ? AND revoked_at IS NULL))`;
		// A zero changes() chain must not commit a newly owned/revoked target after CAS.
		// Missing effects/receipts still report incomplete, not a fictional atomic rollback.
		// A reset key ID is the exception: its approval commits only with the rewritten
		// row, so a rewrite that a trigger suppressed raises here and rolls the reset back.
		const zeroChainSql = `NOT EXISTS (SELECT 1 FROM coordinator_join_requests
			WHERE request_id = ? AND status = 'approved' AND reviewed_at = ? AND reviewed_by IS ?)
			OR ((${guard.eligibilitySql})${rewrittenSql})`;
		return this.db
			.prepare(`SELECT CASE WHEN changes() = 0 THEN
			CASE WHEN ${zeroChainSql} THEN 1 ELSE json('join_review_incomplete') END
			WHEN ${completeSql} THEN 1 ELSE json('join_review_incomplete') END AS confirmed`)
			.bind(
				row.request_id,
				reviewedAt,
				reviewedBy,
				...guard.eligibilityValues,
				...rewrittenValues,
				...enrolledValues,
				...rewrittenValues,
				grantId,
				grantId,
				row.group_id,
				grant?.seedDeviceId ?? null,
				row.device_id,
				grant?.expiresAt ?? null,
			);
	}

	private async classifyJoinReviewFailure(
		requestId: string,
		guard: Awaited<ReturnType<D1CoordinatorStore["prepareJoinApproval"]>>["guard"] | null,
	): Promise<CoordinatorJoinRequestReviewResult | null> {
		const latest = await firstRow<CoordinatorJoinRequestReviewResult>(
			this.db
				.prepare(
					`SELECT ${JOIN_REVIEW_COLUMNS} FROM coordinator_join_requests WHERE request_id = ?`,
				)
				.bind(requestId),
		);
		if (!latest) return null;
		if (latest.status !== "pending") return { ...latest, _no_transition: true };
		if (guard) await this.assertJoinApprovalEligible(guard);
		throw new Error("join_review_incomplete");
	}

	async createReciprocalApproval(
		opts: CoordinatorCreateReciprocalApprovalInput,
	): Promise<CoordinatorReciprocalApproval> {
		const groupId = opts.groupId.trim();
		const requestingDeviceId = opts.requestingDeviceId.trim();
		const requestedDeviceId = opts.requestedDeviceId.trim();
		const hasExpectedIncomingRequestId = opts.expectedIncomingRequestId !== undefined;
		const expectedIncomingRequestId = opts.expectedIncomingRequestId?.trim() ?? "";
		if (!groupId || !requestingDeviceId || !requestedDeviceId) {
			throw new Error("groupId, requestingDeviceId, and requestedDeviceId are required.");
		}
		if (requestingDeviceId === requestedDeviceId) {
			throw new Error("requesting and requested device ids must differ.");
		}
		if (hasExpectedIncomingRequestId) {
			const resolvedAt = nowISO();
			const changes = await runChanges(
				this.db
					.prepare(`UPDATE coordinator_reciprocal_approvals
						 SET status = 'completed', resolved_at = ?
						 WHERE request_id = ?
						   AND group_id = ?
						   AND requesting_device_id = ?
						   AND requested_device_id = ?
						   AND status = 'pending'`)
					.bind(
						resolvedAt,
						expectedIncomingRequestId,
						groupId,
						requestedDeviceId,
						requestingDeviceId,
					),
			);
			if (changes !== 1) {
				throw new CoordinatorReciprocalApprovalRequestChangedError();
			}
			const completed = await firstRow<CoordinatorReciprocalApproval>(
				this.db
					.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
						 FROM coordinator_reciprocal_approvals WHERE request_id = ?`)
					.bind(expectedIncomingRequestId),
			);
			return rowToRecord<CoordinatorReciprocalApproval>(completed);
		}
		const pendingPair = reciprocalPendingPair(requestingDeviceId, requestedDeviceId);
		const existing = await firstRow<CoordinatorReciprocalApproval>(
			this.db
				.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
					 FROM coordinator_reciprocal_approvals
					 WHERE group_id = ? AND requesting_device_id = ? AND requested_device_id = ? AND status = 'pending'
					 ORDER BY created_at DESC LIMIT 1`)
				.bind(groupId, requestingDeviceId, requestedDeviceId),
		);
		if (existing) return rowToRecord<CoordinatorReciprocalApproval>(existing);
		const reverse = await firstRow<CoordinatorReciprocalApproval>(
			this.db
				.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
					 FROM coordinator_reciprocal_approvals
					 WHERE group_id = ? AND requesting_device_id = ? AND requested_device_id = ? AND status = 'pending'
					 ORDER BY created_at DESC LIMIT 1`)
				.bind(groupId, requestedDeviceId, requestingDeviceId),
		);
		if (reverse) {
			const resolvedAt = nowISO();
			await this.db
				.prepare(
					`UPDATE coordinator_reciprocal_approvals SET status = 'completed', resolved_at = ? WHERE request_id = ?`,
				)
				.bind(resolvedAt, reverse.request_id)
				.run();
			const completed = await firstRow<CoordinatorReciprocalApproval>(
				this.db
					.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
						 FROM coordinator_reciprocal_approvals WHERE request_id = ?`)
					.bind(reverse.request_id),
			);
			return rowToRecord<CoordinatorReciprocalApproval>(completed);
		}
		const requestId = tokenUrlSafe(12);
		const createdAt = nowISO();
		try {
			await this.db
				.prepare(`INSERT INTO coordinator_reciprocal_approvals(
						request_id,
						group_id,
						requesting_device_id,
						requested_device_id,
						pending_pair_low_device_id,
						pending_pair_high_device_id,
						status,
						created_at,
						resolved_at
					) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`)
				.bind(
					requestId,
					groupId,
					requestingDeviceId,
					requestedDeviceId,
					pendingPair.low,
					pendingPair.high,
					createdAt,
				)
				.run();
		} catch (error) {
			if (!isUniqueConstraintError(error)) throw error;
			const sameDirection = await firstRow<CoordinatorReciprocalApproval>(
				this.db
					.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
						 FROM coordinator_reciprocal_approvals
						 WHERE group_id = ? AND requesting_device_id = ? AND requested_device_id = ? AND status = 'pending'
						 ORDER BY created_at DESC LIMIT 1`)
					.bind(groupId, requestingDeviceId, requestedDeviceId),
			);
			if (sameDirection) return rowToRecord<CoordinatorReciprocalApproval>(sameDirection);
			const reverseAfterConflict = await firstRow<CoordinatorReciprocalApproval>(
				this.db
					.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
						 FROM coordinator_reciprocal_approvals
						 WHERE group_id = ? AND requesting_device_id = ? AND requested_device_id = ? AND status = 'pending'
						 ORDER BY created_at DESC LIMIT 1`)
					.bind(groupId, requestedDeviceId, requestingDeviceId),
			);
			if (reverseAfterConflict) {
				const resolvedAt = nowISO();
				await this.db
					.prepare(
						`UPDATE coordinator_reciprocal_approvals SET status = 'completed', resolved_at = ? WHERE request_id = ?`,
					)
					.bind(resolvedAt, reverseAfterConflict.request_id)
					.run();
				const completed = await firstRow<CoordinatorReciprocalApproval>(
					this.db
						.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
							 FROM coordinator_reciprocal_approvals WHERE request_id = ?`)
						.bind(reverseAfterConflict.request_id),
				);
				return rowToRecord<CoordinatorReciprocalApproval>(completed);
			}
			throw error;
		}
		const created = await firstRow<CoordinatorReciprocalApproval>(
			this.db
				.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
					 FROM coordinator_reciprocal_approvals WHERE request_id = ?`)
				.bind(requestId),
		);
		return rowToRecord<CoordinatorReciprocalApproval>(created);
	}

	private async getBootstrapParticipantSource(groupId: string, deviceId: string) {
		const row = await firstRow<BootstrapParticipantSource>(
			this.db.prepare(BOOTSTRAP_PARTICIPANT_SOURCE_SQL).bind(groupId, deviceId),
		);
		return captureBootstrapParticipantSource(row);
	}

	async createBootstrapGrant(
		opts: CoordinatorCreateBootstrapGrantInput,
	): Promise<CoordinatorBootstrapGrant> {
		const input = normalizeCoordinatorBootstrapGrantInput(opts);
		try {
			const revoked = () => this.db.prepare(BOOTSTRAP_PARTICIPANTS_REVOKED_SQL);
			if (await firstRow(revoked().bind(input.seedDeviceId, null, input.workerDeviceId, null))) {
				throw new Error("device_revoked");
			}
			const seed = await this.getBootstrapParticipantSource(input.groupId, input.seedDeviceId);
			const worker = await this.getBootstrapParticipantSource(input.groupId, input.workerDeviceId);
			// Copy both source tuples before hashing yields; never infer keys from legacy fingerprints.
			const subjects = [
				input.seedDeviceId,
				seed ? await ed25519KeyIdForRevocation(seed.public_key) : null,
				input.workerDeviceId,
				worker ? await ed25519KeyIdForRevocation(worker.public_key) : null,
			];
			if (await firstRow(revoked().bind(...subjects))) throw new Error("device_revoked");
			const values = bootstrapRawInsertValues(
				input,
				{ grantId: tokenUrlSafe(12), createdAt: nowISO() },
				{ seed, worker },
				subjects,
			);
			const row = await firstRow<CoordinatorBootstrapGrant>(
				this.db.prepare(BOOTSTRAP_RAW_INSERT_SQL).bind(...values),
			);
			if (row) return rowToRecord<CoordinatorBootstrapGrant>(row);
			if (await firstRow(revoked().bind(...subjects))) throw new Error("device_revoked");
			throw new Error("bootstrap_grant_write_incomplete");
		} catch (error) {
			if (error instanceof Error && error.message === "device_revoked") throw error;
			throw new Error("bootstrap_grant_write_incomplete");
		}
	}

	private async getScope(scopeId: string): Promise<CoordinatorScope | null> {
		const row = await firstRow<CoordinatorScope>(
			this.db
				.prepare(`SELECT scope_id, label, kind, authority_type, coordinator_id, group_id,
						manifest_issuer_device_id, membership_epoch, manifest_hash, status, created_at, updated_at
					 FROM coordinator_scopes WHERE scope_id = ?`)
				.bind(scopeId),
		);
		return row ? rowToRecord<CoordinatorScope>(row) : null;
	}

	private async getScopeMembership(
		scopeId: string,
		deviceId: string,
	): Promise<CoordinatorScopeMembership | null> {
		const row = await firstRow<CoordinatorScopeMembership>(
			this.db
				.prepare(`SELECT scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id,
						manifest_issuer_device_id, manifest_hash, signed_manifest_json, updated_at
					 FROM coordinator_scope_memberships
					 WHERE scope_id = ? AND device_id = ?`)
				.bind(scopeId, deviceId),
		);
		return row ? rowToRecord<CoordinatorScopeMembership>(row) : null;
	}

	async createScope(opts: CoordinatorCreateScopeInput): Promise<CoordinatorScope> {
		const requested = normalizeCoordinatorCreateScopeInput(opts);
		if (await this.getScope(requested.scopeId)) throw new Error("scopeId already exists.");
		const now = nowISO();
		if (!this.db.batch) throw new Error("scope_create_atomic_batch_required");
		const { scope: normalized, guards, audience } = await newSpaceWrites(this.db, requested);
		const insert = this.db
			.prepare(`INSERT INTO coordinator_scopes(
					scope_id, label, kind, authority_type, coordinator_id, group_id,
					manifest_issuer_device_id, membership_epoch, manifest_hash, status, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			.bind(
				normalized.scopeId,
				normalized.label,
				normalized.kind,
				normalized.authorityType,
				normalized.coordinatorId,
				normalized.groupId,
				normalized.manifestIssuerDeviceId,
				normalized.membershipEpoch,
				normalized.manifestHash,
				normalized.status,
				now,
				now,
			);
		const prepare = ({ sql, values }: AuthLinkStatement) => this.db.prepare(sql).bind(...values);
		const results = await this.db
			.batch([...guards.map(prepare), insert, ...audience.map(prepare)])
			.catch((error: unknown) => {
				throw isSnapshotChanged(error) ? new Error("scope_create_conflict") : error;
			});
		if (batchResultChanges(results[guards.length]) !== 1)
			throw new Error("scope insert returned no row");
		const scope = await this.getScope(normalized.scopeId);
		if (!scope) throw new Error("scope insert returned no row");
		return scope;
	}

	async updateScope(opts: CoordinatorUpdateScopeInput): Promise<CoordinatorScope | null> {
		const scopeId = clean(opts.scopeId);
		const existing = scopeId ? await this.getScope(scopeId) : null;
		if (!existing) return null;
		const write = scopePolicyUpdate(opts, existing, nowISO());
		if (!this.db.batch) throw new Error("scope_update_atomic_batch_required");
		const { groupsToCheck } = write;
		const update = this.db.prepare(write.sql).bind(...write.values);
		const statements = [update];
		if (groupsToCheck) {
			const { state, guard } = await readGroupAccess(this.db, groupsToCheck);
			assertGroupAccessOpen(state);
			statements.unshift(this.db.prepare(guard.sql).bind(...guard.values));
		}
		const access = write.activates
			? await guardRestoredAccess(
					createRawD1AuthLinkBackend(this.db),
					groupsRestoringSpace(existing.scope_id),
				)
			: null;
		if (access) statements.unshift(this.db.prepare(access.guard.sql).bind(...access.guard.values));
		const results = await this.db.batch(statements).catch(async (error: unknown) => {
			if (!isSnapshotChanged(error)) throw error;
			await access?.explain(error);
			if (groupsToCheck)
				assertGroupAccessOpen((await readGroupAccess(this.db, groupsToCheck)).state);
			throw new Error("scope_update_conflict");
		});
		if (batchResultChanges(results.at(-1)) !== 1) throw new Error("scope_update_conflict");
		return await this.getScope(existing.scope_id);
	}

	async listScopes(opts: CoordinatorListScopesInput = {}): Promise<CoordinatorScope[]> {
		const where: string[] = [];
		const params: unknown[] = [];
		const coordinatorId = clean(opts.coordinatorId);
		const groupId = clean(opts.groupId);
		const status = clean(opts.status);
		if (coordinatorId) {
			where.push("coordinator_id = ?");
			params.push(coordinatorId);
		}
		if (groupId) {
			where.push("group_id = ?");
			params.push(groupId);
		}
		if (status) {
			where.push("status = ?");
			params.push(status);
		} else if (!opts.includeInactive) {
			where.push("status = 'active'");
		}
		const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
		const statement =
			this.db.prepare(`SELECT scope_id, label, kind, authority_type, coordinator_id, group_id,
				manifest_issuer_device_id, membership_epoch, manifest_hash, status, created_at, updated_at
			 FROM coordinator_scopes ${whereSql}
			 ORDER BY coordinator_id ASC, group_id ASC, scope_id ASC`);
		return (
			await allRows<CoordinatorScope>(params.length ? statement.bind(...params) : statement)
		).map((row) => rowToRecord<CoordinatorScope>(row));
	}

	async getScopeAuthorization(
		raw: CoordinatorScopeAuthorizationInput,
	): Promise<CoordinatorScopeAuthorizationResult> {
		try {
			const input = captureScopeAuthorizationInput(raw);
			const source = await this.db
				.prepare(`SELECT ${SCOPE_FIELDS.join(", ")} FROM coordinator_scopes WHERE scope_id = ?`)
				.bind(input.scopeId)
				.first<CoordinatorScope>();
			if (source === null) return { kind: "rejected", error: "scope_not_found" };
			requireScopeAuthorizationRecord(source, SCOPE_FIELDS);
			const scope = { ...source };
			if (scope.scope_id !== input.scopeId) throw new Error("scope_authorization_unavailable");
			const error = scopeAuthorizationError(scope, input.groupId);
			if (error) return { kind: "rejected", error };
			const group = await this.db
				.prepare("SELECT group_id, archived_at FROM groups WHERE group_id = ?")
				.bind(input.groupId)
				.first<{ group_id: string; archived_at: string | null }>();
			if (group === null) return { kind: "rejected", error: "scope_source_mismatch" };
			requireScopeAuthorizationRecord(group, ["group_id"]);
			if (group.group_id !== input.groupId) throw new Error("scope_authorization_unavailable");
			if (group.archived_at !== null) {
				requireScopeAuthorizationRecord(group, ["archived_at"]);
				return { kind: "rejected", error: "group_archived" };
			}
			const members = await this.captureScopeAuthorizationMembers(scope, input.groupId);
			const current = await this.db
				.prepare(READ_SCOPE_AUTHORIZATION_SQL)
				.bind(JSON.stringify([scope]), JSON.stringify(members))
				.first<CoordinatorScope & { members_json: string }>();
			requireScopeAuthorizationRecord(current, SCOPE_FIELDS);
			if (!current || SCOPE_FIELDS.some((field) => current[field] !== scope[field]))
				throw new Error("scope_authorization_unavailable");
			return {
				kind: "authorized",
				authorizationVersion: 1,
				scope,
				members: parseScopeAuthorizationMembers(current.members_json, members),
			};
		} catch {
			return { kind: "rejected", error: "scope_authorization_unavailable" };
		}
	}

	async readGroupView(requester: GroupViewRequester): Promise<GroupViewResult> {
		return readGroupView(createRawD1AuthLinkBackend(this.db).readBatch, requester);
	}

	private async captureScopeAuthorizationMembers(
		scope: CoordinatorScope,
		groupId: string,
	): Promise<CapturedScopeMember[]> {
		const result = await this.db
			.prepare(
				`SELECT ${MEMBERSHIP_FIELDS.join(", ")} FROM coordinator_scope_memberships
				 WHERE scope_id = ? AND ${usableDeviceIdSql("device_id")} ORDER BY device_id ASC`,
			)
			.bind(scope.scope_id)
			.all<CoordinatorScopeMembership>();
		const memberships = requireScopeAuthorizationRows(result).flatMap((membership) => {
			requireScopeAuthorizationRecord(membership, ["status"]);
			if (membership.status !== "active") return [];
			requireScopeAuthorizationRecord(membership, MEMBERSHIP_FIELDS);
			return isCurrentScopeMember(scope, membership) ? [{ ...membership }] : [];
		});
		const enrollments = await this.captureScopeAuthorizationEnrollments(memberships, groupId);
		const captured: Array<Omit<CapturedScopeMember, "keyId">> = [];
		for (const membership of memberships) {
			const enrollment = enrollments.get(membership.device_id);
			if (enrollment?.enabled !== 1) continue;
			captured.push({ membership, enrollment });
		}
		// Complete every DTO copy before async hashing can change another source tuple.
		const members: CapturedScopeMember[] = [];
		for (const member of captured) {
			const keyId = await ed25519KeyIdForRevocation(member.enrollment.public_key);
			if (keyId !== null) members.push({ ...member, keyId });
		}
		return members;
	}

	private async captureScopeAuthorizationEnrollments(
		memberships: CoordinatorScopeMembership[],
		groupId: string,
	): Promise<Map<string, CoordinatorEnrollment>> {
		const deviceIds = new Set(memberships.map((membership) => membership.device_id));
		const result = await this.db
			.prepare(
				`SELECT ${enrollmentFieldsSql("e")} FROM enrolled_devices e WHERE group_id = ?
				AND device_id IN (SELECT value FROM json_each(?))`,
			)
			.bind(groupId, JSON.stringify([...deviceIds]))
			.all<CoordinatorEnrollment>();
		const enrollments = new Map<string, CoordinatorEnrollment>();
		for (const enrollment of requireScopeAuthorizationRows(result)) {
			requireScopeAuthorizationRecord(enrollment, ENROLLMENT_FIELDS);
			if (enrollment.group_id !== groupId || !deviceIds.delete(enrollment.device_id))
				throw new Error("scope_authorization_unavailable");
			enrollments.set(enrollment.device_id, { ...enrollment });
		}
		return enrollments;
	}

	async grantScopeMembership(
		opts: CoordinatorGrantScopeMembershipInput,
	): Promise<CoordinatorScopeMembership> {
		const effectId = normalizeMembershipEffectId(opts.effectId);
		const requestJson = grantMembershipEffectRequestJson(opts);
		const scopeId = clean(opts.scopeId);
		const { verdict, receipt: priorReceipt } = await readLegacyMembershipFence(
			this.db,
			scopeId,
			effectId,
		);
		if (priorReceipt) return this.membershipFromGrantReceipt(priorReceipt, requestJson);
		const deviceId = clean(opts.deviceId);
		const scope = scopeId ? await this.getScope(scopeId) : null;
		if (!scope) throw new CoordinatorMembershipError("scope_not_found");
		if (scope.status !== "active") throw new CoordinatorMembershipError("scope_inactive");
		const existing = scopeId && deviceId ? await this.getScopeMembership(scopeId, deviceId) : null;
		const normalized = normalizeCoordinatorGrantScopeMembershipInput(opts, scope, existing);
		if (normalized.groupId) {
			const enrollment = await this.getEnrollment(normalized.groupId, normalized.deviceId);
			if (!enrollment) {
				throw new CoordinatorMembershipError("device_not_enrolled");
			}
		}
		const now = nowISO();
		const write = membershipGrantStatement(normalized, { effectId, now }, scope);
		await runLegacyMembershipBatch(this.db, normalized.scopeId, verdict, [
			this.db.prepare(write.sql).bind(...write.values),
			prepareGrantEffectReceipt(this.db, {
				effectId,
				requestJson,
				scopeId: normalized.scopeId,
				deviceId: normalized.deviceId,
				createdAt: now,
			}),
			prepareMembershipAuditFromCurrentRow(this.db, {
				effectId,
				requestJson,
				action: "grant",
				previous: existing,
				scopeId: normalized.scopeId,
				deviceId: normalized.deviceId,
				status: "active",
				membershipEpoch: normalized.membershipEpoch,
				updatedAt: now,
				actorType: normalized.actorType,
				actorId: normalized.actorId,
				createdAt: now,
			}),
		]);
		// The receipt can belong to a duplicate request whose grant was revoked in the meantime.
		const receipt = await getMembershipEffectReceipt(this.db, effectId);
		if (receipt) return this.membershipFromGrantReceipt(receipt, requestJson);
		assertScopeMembershipNotRevoked(
			await this.getScopeMembership(normalized.scopeId, normalized.deviceId),
		);
		throw new Error("scope membership grant was not applied.");
	}

	/** Reads the current row after the receipt, so a revocation since that grant is seen. */
	private async membershipFromGrantReceipt(
		receipt: CoordinatorMembershipEffectReceipt,
		requestJson: string,
	): Promise<CoordinatorScopeMembership> {
		assertMatchingMembershipEffectReceipt(receipt, "grant", requestJson);
		assertScopeMembershipNotRevoked(
			await this.getScopeMembership(receipt.scope_id, receipt.device_id),
		);
		return membershipFromEffectReceipt(receipt);
	}

	async revokeScopeMembership(opts: CoordinatorRevokeScopeMembershipInput): Promise<boolean> {
		const request = {
			input: normalizeCoordinatorRevokeScopeMembershipInput(opts),
			effectId: normalizeMembershipEffectId(opts.effectId),
			requestJson: revokeMembershipEffectRequestJson(opts),
		};
		// Another request can change the membership between the read and the batch. Read it
		// again, so that access never stays active because of that.
		for (let attempt = 0; attempt < REVOKE_ATTEMPTS; attempt++) {
			const outcome = await this.tryRevokeScopeMembership(request).catch(async (error: unknown) => {
				// The group's state changed before the job's write. The next attempt reads it again.
				if (isSnapshotChanged(error)) return "changed" as const;
				// Says so when the state can no longer be read, which fails the write another way.
				if (isReconciliationRequest(request.effectId)) await this.guardJobEnding(request);
				throw error;
			});
			if (outcome !== "changed") return this.keptAccess.forgetAfter(Promise.resolve(outcome));
		}
		throw new CoordinatorMembershipError("scope_membership_changed");
	}

	private async tryRevokeScopeMembership(request: MembershipRevokeRequest) {
		const { scopeId, deviceId, groupId } = request.input;
		// Ending access never depends on the managed marker, so a conflicting or damaged one
		// can't block it. Only the job's requests also wait for the group's state. Read the receipt
		// last, so an identical request that already committed answers this one.
		const existing = await this.getScopeMembership(scopeId, deviceId);
		const priorOutcome = await this.readRevokeOutcome(request);
		if (priorOutcome !== null) return priorOutcome;
		const scope = groupId ? await this.getScope(scopeId) : null;
		if (groupId && groupId !== scope?.group_id) {
			throw new CoordinatorMembershipError("scope_group_mismatch");
		}
		const guards = isReconciliationRequest(request.effectId)
			? [await this.guardJobEnding(request)]
			: [];
		if (existing?.status === "revoked") {
			// There is nothing left to end, but an admin's request is still stored. See
			// `ENDING_WITH_REASONS_SQL`.
			const reasoned = this.db.prepare(ENDING_WITH_REASONS_SQL).bind(scopeId, deviceId);
			if (isReconciliationRequest(request.effectId) && !(await reasoned.first())) return true;
			const later = laterRevokeStatements(this.db, request, existing);
			await membershipBatch(this.db)([...guards, ...later]);
			return (await this.readRevokeOutcome(request)) ?? "changed";
		}
		const statements = membershipRevokeStatements(this.db, request, existing);
		try {
			await membershipBatch(this.db)([...guards, ...statements]);
		} catch (error) {
			const current = await this.getScopeMembership(scopeId, deviceId);
			if (existing && !isSameMembership(existing, current)) return "changed";
			throw error;
		}
		return (await this.readRevokeOutcome(request)) ?? "changed";
	}

	/** Refuses the job's request in an adopted group. The statement rechecks that in the write. */
	private async guardJobEnding({ input }: MembershipRevokeRequest) {
		const { scopeId, deviceId } = input;
		const { state, guard } = await readGroupAccess(this.db, jobEndingGroups(scopeId, deviceId));
		assertJobMayEndAccess(state);
		return this.db.prepare(guard.sql).bind(...guard.values);
	}

	async readGroupAccessState(groupId: string): Promise<GroupAccessState> {
		return (await readGroupAccess(this.db, [groupId])).state;
	}

	/** The saved outcome of this revoke, or null when none is saved. */
	private async readRevokeOutcome(request: MembershipRevokeRequest): Promise<boolean | null> {
		const receipt = await getMembershipEffectReceipt(this.db, request.effectId);
		if (!receipt) return null;
		assertMatchingMembershipEffectReceipt(receipt, "revoke", request.requestJson);
		return receipt.outcome_applied === 1;
	}

	readManagedCurrentScope(input: ManagedCurrentScopeInput): Promise<ManagedCurrentScopeResult> {
		// Use the primary database binding without a D1 read-replica session.
		return readManagedCurrentScope(createRawD1AuthLinkBackend(this.db).readBatch, input);
	}

	readDevicePairOwner(input: DevicePairOwnerInput): Promise<DevicePairOwnerResult> {
		// Use the primary database binding without a D1 read-replica session.
		return readDevicePairOwner(createRawD1AuthLinkBackend(this.db).readBatch, input);
	}

	readCommittedManagedTransferPermission(request: ManagedTransferPermissionRequest) {
		const { readBatch } = createRawD1AuthLinkBackend(this.db);
		if (!readBatch) return Promise.resolve(null);
		return committedManagedTransferAuthority(readBatch)(this, request);
	}

	applyManagedTransferPermit(request: ManagedTransferPermissionRequest): Promise<boolean> {
		return applyManagedTransferPermit(createRawD1AuthLinkBackend(this.db), request);
	}

	async listScopeMemberships(
		scopeId: string,
		includeRevoked = false,
	): Promise<CoordinatorScopeMembership[]> {
		const normalizedScopeId = clean(scopeId);
		if (!normalizedScopeId) throw new Error("scopeId is required.");
		const statusWhere = includeRevoked ? "" : "AND status = 'active'";
		return (
			await allRows<CoordinatorScopeMembership>(
				this.db
					.prepare(`SELECT scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id,
							manifest_issuer_device_id, manifest_hash, signed_manifest_json, updated_at
						 FROM coordinator_scope_memberships
						 WHERE scope_id = ? ${statusWhere} AND ${usableDeviceIdSql("device_id")}
						 ORDER BY device_id ASC`)
					.bind(normalizedScopeId),
			)
		).map((row) => rowToRecord<CoordinatorScopeMembership>(row));
	}

	async listDeviceScopeMemberships(
		deviceId: string,
		includeRevoked = false,
	): Promise<CoordinatorScopeMembership[]> {
		const normalizedDeviceId = clean(deviceId);
		if (!normalizedDeviceId) throw new Error("deviceId is required.");
		// Served by idx_coordinator_scope_memberships_device_status.
		const statusWhere = includeRevoked ? "" : "AND status = 'active'";
		return (
			await allRows<CoordinatorScopeMembership>(
				this.db
					.prepare(`SELECT scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id,
							manifest_issuer_device_id, manifest_hash, signed_manifest_json, updated_at
						 FROM coordinator_scope_memberships
						 WHERE device_id = ? ${statusWhere}
						 ORDER BY scope_id ASC`)
					.bind(normalizedDeviceId),
			)
		).map((row) => rowToRecord<CoordinatorScopeMembership>(row));
	}

	private projectSpaceSql(): ProjectSpaceSql {
		const db = this.db;
		return {
			transaction: async (statements) => {
				if (!db.batch)
					throw new Error("D1 batch support is required for Project-to-Space changes.");
				await db.batch(
					statements.map((statement) => db.prepare(statement.sql).bind(...statement.values)),
				);
			},
			get: async <T>(statement: { sql: string; values: unknown[] }) =>
				db
					.prepare(statement.sql)
					.bind(...statement.values)
					.first<T>(),
			all: async <T>(statement: { sql: string; values: unknown[] }) =>
				(
					await db
						.prepare(statement.sql)
						.bind(...statement.values)
						.all<T>()
				).results ?? [],
		};
	}

	setProjectSpace(input: CoordinatorSetProjectSpaceInput): Promise<CoordinatorProjectSpaceChange> {
		return setProjectSpace(this.projectSpaceSql(), input);
	}

	listProjectSpaces(
		groupId: string,
		scopeIds?: readonly string[],
	): Promise<CoordinatorProjectSpaceRecord[]> {
		return listProjectSpaces(this.projectSpaceSql(), groupId, scopeIds);
	}

	listSpaceAccessRevisions(
		groupId: string,
	): Promise<Array<{ scope_id: string; revision: number }>> {
		return listSpaceAccessRevisions(this.projectSpaceSql(), groupId);
	}

	lastProjectSpaceChange(groupId: string, projectName: string): Promise<number | null> {
		return lastProjectSpaceChange(this.projectSpaceSql(), groupId, projectName);
	}

	listProjectSpaceChanges(
		input: CoordinatorListProjectSpaceChangesInput,
	): Promise<CoordinatorProjectSpaceChange[]> {
		return listProjectSpaceChanges(this.projectSpaceSql(), input);
	}

	async listScopeMembershipAuditEvents(
		opts: CoordinatorListScopeMembershipAuditInput,
	): Promise<CoordinatorScopeMembershipAuditEvent[]> {
		const scopeId = clean(opts.scopeId);
		if (!scopeId) throw new Error("scopeId is required.");
		const deviceId = clean(opts.deviceId);
		const limit = normalizeCoordinatorAuditLimit(opts.limit);
		const where = deviceId ? "scope_id = ? AND device_id = ?" : "scope_id = ?";
		const params = deviceId ? [scopeId, deviceId, limit] : [scopeId, limit];
		return (
			await allRows<CoordinatorScopeMembershipAuditEvent>(
				this.db
					.prepare(`SELECT event_id, effect_id, action, scope_id, device_id, role, status, membership_epoch,
							previous_role, previous_status, previous_membership_epoch,
							coordinator_id, group_id, actor_type, actor_id, manifest_hash, created_at
						 FROM coordinator_scope_membership_audit_log
						 WHERE ${where}
						 ORDER BY event_id ASC
						 LIMIT ?`)
					.bind(...params),
			)
		).map((row) => rowToRecord<CoordinatorScopeMembershipAuditEvent>(row));
	}

	async getBootstrapGrant(grantId: string): Promise<CoordinatorBootstrapGrant | null> {
		const row = await firstRow<CoordinatorBootstrapGrant>(
			this.db
				.prepare(`SELECT grant_id, group_id, seed_device_id, worker_device_id, expires_at, created_at, created_by, revoked_at
					 FROM coordinator_bootstrap_grants WHERE grant_id = ?`)
				.bind(grantId),
		);
		return row ? rowToRecord<CoordinatorBootstrapGrant>(row) : null;
	}

	async getBootstrapGrantAuthorization(
		raw: CoordinatorBootstrapGrantAuthorizationInput,
	): Promise<CoordinatorBootstrapGrantAuthorizationResult> {
		try {
			const input = captureBootstrapAuthorizationInput(raw);
			const source = await firstRow<BootstrapAuthorizationRow>(
				this.db.prepare(BOOTSTRAP_AUTHORIZATION_SOURCE_SQL).bind(input.grantId),
			);
			const sourceError = bootstrapAuthorizationSourceError(input, source);
			if (sourceError) return rejectBootstrapAuthorization(sourceError);
			if (!source) return rejectBootstrapAuthorization("bootstrap_authorization_unavailable");
			const captured = { ...source };
			const keys = {
				seed:
					captured.seed_enrollment_public_key === null
						? null
						: await ed25519KeyIdForRevocation(captured.seed_enrollment_public_key),
				worker:
					captured.worker_enrollment_public_key === null
						? null
						: await ed25519KeyIdForRevocation(captured.worker_enrollment_public_key),
			};
			const decision = bootstrapAuthorizationDecision(input, captured, keys);
			const current = await firstRow<BootstrapAuthorizationRow>(
				this.db.prepare(decision.sql).bind(...decision.values),
			);
			return bootstrapAuthorizationResult(current);
		} catch {
			return rejectBootstrapAuthorization("bootstrap_authorization_unavailable");
		}
	}

	async listBootstrapGrants(groupId: string): Promise<CoordinatorBootstrapGrant[]> {
		return (
			await allRows<CoordinatorBootstrapGrant>(
				this.db
					.prepare(`SELECT grant_id, group_id, seed_device_id, worker_device_id, expires_at, created_at, created_by, revoked_at
						 FROM coordinator_bootstrap_grants WHERE group_id = ?
						 ORDER BY created_at DESC, grant_id DESC`)
					.bind(groupId),
			)
		).map((row) => rowToRecord<CoordinatorBootstrapGrant>(row));
	}

	async revokeBootstrapGrant(grantId: string, revokedAt = nowISO()): Promise<boolean> {
		return (
			(await runChanges(
				this.db
					.prepare(`UPDATE coordinator_bootstrap_grants
						 SET revoked_at = COALESCE(revoked_at, ?)
						 WHERE grant_id = ?`)
					.bind(revokedAt, grantId),
			)) > 0
		);
	}

	async listReciprocalApprovals(
		opts: CoordinatorListReciprocalApprovalsInput,
	): Promise<CoordinatorReciprocalApproval[]> {
		const directionColumn =
			opts.direction === "incoming" ? "requested_device_id" : "requesting_device_id";
		const status = opts.status?.trim() || "pending";
		return (
			await allRows<CoordinatorReciprocalApproval>(
				this.db
					.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
						 FROM coordinator_reciprocal_approvals
						 WHERE group_id = ? AND ${directionColumn} = ? AND status = ?
						 ORDER BY created_at ASC, request_id ASC`)
					.bind(opts.groupId, opts.deviceId, status),
			)
		).map((row) => rowToRecord<CoordinatorReciprocalApproval>(row));
	}

	async createLegacyTeamCompletion(
		groupId: string,
		manifest: CoordinatorLegacyTeamCompletionManifestV1,
	): Promise<CoordinatorLegacyTeamCompletionWriteResult> {
		const [normalizedGroupId] = normalizeCoordinatorLegacyTeamCompletionGroupIds([groupId]);
		if (!normalizedGroupId) throw new Error("completion_manifest_invalid");
		const group = await this.getGroup(normalizedGroupId);
		if (!group) throw new Error("group_not_found");
		if (group.archived_at) throw new Error("group_archived");
		const manifestJson = canonicalCoordinatorLegacyTeamCompletionManifestJson(manifest);
		const normalized = JSON.parse(manifestJson) as CoordinatorLegacyTeamCompletionManifestV1;
		requireCoordinatorLegacyTeamCompletionTeamBinding(normalized);
		const existing = await firstRow<{ manifest_json: string }>(
			this.db
				.prepare(`SELECT manifest_json FROM coordinator_legacy_team_completions
					WHERE group_id = ? AND candidate_ref = ?`)
				.bind(normalizedGroupId, normalized.candidate_ref),
		);
		if (existing) {
			return legacyCompletionWriteResult(existing.manifest_json, manifestJson, "existing");
		}
		const coordinatorId = await this.requireLegacyTeamCompletionSources(
			normalizedGroupId,
			normalized,
			manifestJson,
		);
		const ownerProof = await this.prepareLegacyTeamCompletionOwnerProof(
			normalizedGroupId,
			manifestJson,
		);
		const insert = legacyCompletionInsertStatement({
			proof: ownerProof,
			groupId: normalizedGroupId,
			manifest: normalized,
			manifestJson,
			coordinatorId,
			createdAt: nowISO(),
		});
		const changes = await this.runLegacyCompletionBatch(
			ownerProof.guards,
			this.db.prepare(insert.sql).bind(...insert.values),
		);
		const stored = await firstRow<{ manifest_json: string }>(
			this.db
				.prepare(`SELECT manifest_json FROM coordinator_legacy_team_completions
					WHERE group_id = ? AND candidate_ref = ?`)
				.bind(normalizedGroupId, normalized.candidate_ref),
		);
		if (!stored) {
			await this.requireLegacyTeamCompletionSources(normalizedGroupId, normalized, manifestJson);
			const denial = await this.readLegacyCompletionDenial(ownerProof.guards, {
				sql: ownerProof.denialSql,
				values: ownerProof.values,
			});
			if (denial?.denial === "completion_conflict") {
				throw new CoordinatorLegacyTeamCompletionConflictError();
			}
			throw new Error("completion_manifest_unavailable");
		}
		return legacyCompletionWriteResult(
			stored.manifest_json,
			manifestJson,
			changes === 1 ? "created" : "existing",
		);
	}

	/**
	 * The capture's guards, then the INSERT, as one atomic batch. Returns the INSERT's
	 * changes: 0 when a guard found its read changed and nothing was written.
	 */
	private async runLegacyCompletionBatch(
		guards: readonly AuthLinkStatement[],
		insert: D1PreparedStatementLike,
	): Promise<number> {
		if (!this.db.batch) throw new Error("auth_link_atomic_batch_required");
		try {
			const results = await this.db.batch([
				...guards.map(({ sql, values }) => this.db.prepare(sql).bind(...values)),
				insert,
			]);
			return batchResultChanges(results[guards.length]);
		} catch (error) {
			if (isSnapshotChanged(error)) return 0;
			throw error;
		}
	}

	/** Why the INSERT wrote nothing, read behind the same guards: "unavailable" once one fails. */
	private async readLegacyCompletionDenial(
		guards: readonly AuthLinkStatement[],
		denial: AuthLinkStatement,
	): Promise<{ denial: string } | null> {
		const unavailable = { denial: "completion_manifest_unavailable" };
		if (guards.length === 0)
			return firstRow<{ denial: string }>(this.db.prepare(denial.sql).bind(...denial.values));
		if (!this.db.batch) throw new Error("auth_link_atomic_batch_required");
		try {
			const results = await this.db.batch(
				[...guards, denial].map(({ sql, values }) => this.db.prepare(sql).bind(...values)),
			);
			const rows = (results[guards.length] as { results?: { denial: string }[] } | undefined)
				?.results;
			return rows?.[0] ?? null;
		} catch (error) {
			if (isSnapshotChanged(error)) return unavailable;
			throw error;
		}
	}

	private async prepareLegacyTeamCompletionOwnerProof(groupId: string, manifestJson: string) {
		const keyMetadata = await legacyOwnerKeyMetadata(
			await allRows<{ public_key: string }>(
				this.db.prepare(LEGACY_OWNER_KEYS_SQL).bind(manifestJson, groupId),
			),
		);
		const proof = legacyCompletionOwnerProofSql(
			await captureLegacyCompletionOwnerProof({
				backend: {
					first: <T>({ sql, values }: AuthLinkStatement) =>
						firstRow<T>(this.db.prepare(sql).bind(...values)),
					all: <T>({ sql, values }: AuthLinkStatement) =>
						allRows<T>(this.db.prepare(sql).bind(...values)),
				},
				groupId,
				manifestJson,
				keyMetadata,
			}),
		);
		return {
			...proof,
			values: [manifestJson, groupId, keyMetadata, ...proof.values],
			denialSql: `${LEGACY_OWNER_INPUT_SQL}${proof.ctes}
		 SELECT CASE WHEN NOT (${LEGACY_OWNER_SOURCE_CURRENT_SQL}) OR NOT (${proof.currentSql})
		 THEN 'completion_manifest_unavailable'
		 WHEN NOT (${proof.compatibleSql}) THEN 'completion_conflict'
		 ELSE 'completion_manifest_unavailable' END AS denial`,
		};
	}

	private async requireLegacyTeamCompletionSources(
		groupId: string,
		manifest: CoordinatorLegacyTeamCompletionManifestV1,
		manifestJson: string,
	): Promise<string | null> {
		const group = await this.getGroup(groupId);
		if (!group) throw new Error("group_not_found");
		if (group.archived_at) throw new Error("group_archived");
		const bindings = await allRows<CoordinatorLegacyTeamCompletionScopeBinding>(
			this.db
				.prepare(`SELECT DISTINCT requested.scope_id, scope.authority_type,
					scope.coordinator_id, scope.group_id, scope.status
				 FROM (SELECT json_extract(value, '$.scope_id') AS scope_id
					FROM json_each(?, '$.project_mappings')) AS requested
				 LEFT JOIN coordinator_scopes AS scope ON scope.scope_id = requested.scope_id`)
				.bind(manifestJson),
		);
		return requireCoordinatorLegacyTeamCompletionScopeBindings(manifest, groupId, bindings);
	}

	async getLegacyTeamCompletion(
		groupId: string,
		candidateRef: string,
	): Promise<CoordinatorLegacyTeamCompletionManifestV1 | null> {
		const [normalizedGroupId] = normalizeCoordinatorLegacyTeamCompletionGroupIds([groupId]);
		const normalizedCandidateRef =
			normalizeCoordinatorLegacyTeamCompletionCandidateRef(candidateRef);
		if (!normalizedGroupId) throw new Error("completion_manifest_invalid");
		const row = await firstRow<{ manifest_json: string }>(
			this.db
				.prepare(`SELECT manifest_json FROM coordinator_legacy_team_completions
					WHERE group_id = ? AND candidate_ref = ?`)
				.bind(normalizedGroupId, normalizedCandidateRef),
		);
		return row
			? normalizeCoordinatorLegacyTeamCompletionManifest(JSON.parse(row.manifest_json))
			: null;
	}

	async listLegacyTeamCompletions(
		groupIds: string[],
	): Promise<CoordinatorLegacyTeamCompletionRecord[]> {
		const normalizedGroupIds = normalizeCoordinatorLegacyTeamCompletionGroupIds(groupIds);
		if (normalizedGroupIds.length === 0) return [];
		const placeholders = normalizedGroupIds.map(() => "?").join(", ");
		const stats = await firstRow<{
			record_count: number;
			batch_bytes: number;
			max_manifest_bytes: number;
		}>(
			this.db
				.prepare(`SELECT
					COUNT(*) AS record_count,
					COALESCE(SUM(
						LENGTH(CAST(group_id AS BLOB)) + LENGTH(CAST(manifest_json AS BLOB))
					), 0) AS batch_bytes,
					COALESCE(MAX(LENGTH(CAST(manifest_json AS BLOB))), 0) AS max_manifest_bytes
				FROM coordinator_legacy_team_completions
				WHERE group_id IN (${placeholders})`)
				.bind(...normalizedGroupIds),
		);
		if (
			!stats ||
			stats.record_count > COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_RECORDS ||
			stats.batch_bytes > COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BATCH_BYTES ||
			stats.max_manifest_bytes > COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES
		) {
			throw new Error("completion_results_too_large");
		}
		const rows = await allRows<{ group_id: string; manifest_json: string }>(
			this.db
				.prepare(`WITH completion_stats AS (
					SELECT
						COUNT(*) AS record_count,
						COALESCE(SUM(
							LENGTH(CAST(group_id AS BLOB)) + LENGTH(CAST(manifest_json AS BLOB))
						), 0) AS batch_bytes,
						COALESCE(MAX(LENGTH(CAST(manifest_json AS BLOB))), 0) AS max_manifest_bytes
					FROM coordinator_legacy_team_completions
					WHERE group_id IN (${placeholders})
				)
				SELECT completions.group_id, completions.manifest_json
				FROM coordinator_legacy_team_completions AS completions
				CROSS JOIN completion_stats
				WHERE completions.group_id IN (${placeholders})
					  AND completion_stats.record_count <= ${COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_RECORDS}
					  AND completion_stats.batch_bytes <= ${COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BATCH_BYTES}
					  AND completion_stats.max_manifest_bytes <= ${COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES}
					  AND LENGTH(completions.manifest_json) <= ${COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES}
					  AND LENGTH(CAST(completions.manifest_json AS BLOB)) <= ${COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES}
					ORDER BY completions.group_id, completions.completed_at, completions.candidate_ref
					LIMIT ${COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_RECORDS + 1}`)
				.bind(...normalizedGroupIds, ...normalizedGroupIds),
		);
		if (rows.length === 0 && stats.record_count > 0) {
			throw new Error("completion_results_too_large");
		}
		if (rows.length > COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_RECORDS) {
			throw new Error("completion_results_too_large");
		}
		const batchBytes = rows.reduce(
			(total, row) =>
				total +
				new TextEncoder().encode(row.group_id).byteLength +
				new TextEncoder().encode(row.manifest_json).byteLength,
			0,
		);
		if (batchBytes > COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BATCH_BYTES) {
			throw new Error("completion_results_too_large");
		}
		return rows.map((row) => ({
			group_id: row.group_id,
			manifest: normalizeCoordinatorLegacyTeamCompletionManifest(JSON.parse(row.manifest_json)),
		}));
	}

	async captureAuthControllerLegacyHistory(input: ControllerHistoryInput) {
		return captureControllerHistory(input, <T>(sql: string, values: string[]) =>
			allRows<T>(this.db.prepare(sql).bind(...values)),
		);
	}

	async upsertPresence(_opts: CoordinatorUpsertPresenceInput): Promise<CoordinatorPresenceRecord> {
		const now = new Date();
		const expiresAt = new Date(now.getTime() + _opts.ttlS * 1000).toISOString();
		const normalized = mergeCoordinatorAddresses([], _opts.addresses);
		await this.db
			.prepare(`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at, capabilities_json)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(group_id, device_id) DO UPDATE SET
					addresses_json = excluded.addresses_json,
					last_seen_at = excluded.last_seen_at,
					expires_at = excluded.expires_at,
					capabilities_json = excluded.capabilities_json`)
			.bind(
				_opts.groupId,
				_opts.deviceId,
				JSON.stringify(normalized),
				now.toISOString(),
				expiresAt,
				JSON.stringify(_opts.capabilities ?? {}),
			)
			.run();
		return {
			group_id: _opts.groupId,
			device_id: _opts.deviceId,
			addresses: normalized,
			expires_at: expiresAt,
		};
	}

	async listGroupPeers(
		groupId: string,
		requestingDeviceId: string,
	): Promise<CoordinatorPeerRecord[]> {
		try {
			return await this.readGroupPeers(groupId, requestingDeviceId);
		} catch {
			throw new Error("peer_discovery_unavailable");
		}
	}

	private async readGroupPeers(
		_groupId: string,
		_requestingDeviceId: string,
	): Promise<CoordinatorPeerRecord[]> {
		const now = nowISO();
		const capturedResult = await this.db
			.prepare(CAPTURE_PEER_ENROLLMENTS_SQL)
			.bind(_groupId, _requestingDeviceId)
			.all<CapturedPeerEnrollment>();
		if (
			!Array.isArray(capturedResult?.results) ||
			(capturedResult as { success?: boolean }).success === false
		) {
			throw new Error("peer_discovery_unavailable");
		}
		const captured = capturePeerEnrollments(capturedResult.results);
		const candidates = await Promise.all(
			captured.map(async (row) => ({
				...row,
				keyId: await ed25519KeyIdForRevocation(row.public_key),
			})),
		);
		const currentResult = await this.db
			.prepare(READ_CURRENT_PEERS_SQL)
			.bind(JSON.stringify(candidates), _groupId, _requestingDeviceId)
			.all<Record<string, unknown>>();
		if ((currentResult as { success?: boolean } | null)?.success === false) {
			throw new Error("peer_discovery_unavailable");
		}
		const rows = requirePeerDiscoveryRows(currentResult?.results);
		return rows.map((row) => {
			const expiresRaw = String(row.expires_at ?? "").trim();
			let stale = true;
			if (expiresRaw) {
				const expiresAt = new Date(expiresRaw);
				stale = Number.isNaN(expiresAt.getTime()) || expiresAt.toISOString() <= now;
			}
			const addresses = stale
				? []
				: mergeCoordinatorAddresses([], JSON.parse(String(row.addresses_json ?? "[]")) as string[]);
			return {
				device_id: String(row.device_id ?? ""),
				public_key: String(row.public_key ?? ""),
				fingerprint: String(row.fingerprint ?? ""),
				display_name: (row.display_name as string | null) ?? null,
				addresses,
				last_seen_at: (row.last_seen_at as string | null) ?? null,
				expires_at: (row.expires_at as string | null) ?? null,
				stale,
				capabilities: JSON.parse(String(row.capabilities_json ?? "{}")) as Record<string, unknown>,
			} satisfies CoordinatorPeerRecord;
		});
	}
}

import {
	type DevicePairOwnerInput,
	type DevicePairOwnerResult,
	readDevicePairOwner,
} from "./coordinator-device-pair-owner.js";
import {
	type InvitationRemovalFence,
	type InvitationRemovalState,
	invitationLiftStatements,
	invitationRemovalFence,
	invitationRemovalNeedsLift,
	joinRequestCreationGuard,
	joinRequestRemovalFence,
	withInvitationRemovalGuard,
} from "./coordinator-invitation-removal.js";
import {
	type ManagedCurrentScopeInput,
	type ManagedCurrentScopeResult,
	readManagedCurrentScope,
} from "./coordinator-managed-current-scope.js";
import { applyManagedTransferPermit } from "./coordinator-managed-transfer-drain.js";
import { committedManagedTransferAuthority } from "./coordinator-managed-transfer-window.js";
import type { ManagedTransferPermissionRequest } from "./managed-transfer-permission-contract.js";
