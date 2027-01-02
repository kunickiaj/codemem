import type {
	CoordinatorAuthHeadlessBrowserStartInput,
	CoordinatorAuthLinkHeadlessApprovalInput,
	CoordinatorAuthLinkHeadlessCreateInput,
	CoordinatorAuthLinkHeadlessFinalizeInput,
} from "./coordinator-auth-link-headless.js";
import type { CoordinatorRemoveDeviceEnrollmentsInput } from "./coordinator-device-removal-commit.js";
import type { CoordinatorListDeviceRemovalsInput } from "./coordinator-device-removal-list.js";
import type { CoordinatorDeviceRemovalPreviewInput } from "./coordinator-device-removal-target.js";
import { DEVICE_DISABLED, disabledEnrollment } from "./coordinator-disabled-enrollment.js";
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
	assertLegacyMembershipFence,
	legacyMembershipFenceStorage,
	legacyMembershipFenceUnavailable,
	legacyMembershipFenceVerdict,
} from "./coordinator-legacy-membership-fence.js";
import { membershipGrantStatement } from "./coordinator-membership-enrollment.js";
import type { CoordinatorPeerRemovalLookupInput } from "./coordinator-peer-removal-query.js";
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
import { startCoordinatorSchema } from "./coordinator-schema-startup.js";
import {
	emptyAudienceInsert,
	emptyAudienceWrittenSql,
	noMembershipsSql,
	scopePolicyUpdate,
	spaceForAdoptedGroup,
} from "./coordinator-scope-policy-update.js";
import {
	type SpaceAudienceOperations,
	spaceAudienceOperations,
} from "./coordinator-space-audience-operations.js";
import {
	type SpaceCoordinatorIdOperations,
	spaceCoordinatorIdOperations,
} from "./coordinator-space-coordinator-id.js";
import {
	type TeamRosterEditOperations,
	teamRosterEditOperations,
} from "./coordinator-team-roster-commit.js";
/**
 * BetterSqliteCoordinatorStore — SQLite-backed state for the coordinator relay server.
 *
 * The coordinator is a cloud relay that manages group membership, device
 * enrollment, presence, invites, and join requests for sync between devices.
 *
 * This store uses its OWN database (separate from the main codemem DB) and
 * owns its own schema — the TS side creates tables directly.
 *
 * Ported from codemem/coordinator_store.py.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Database as DatabaseType } from "better-sqlite3";
import Database from "better-sqlite3";
import { AccountChangeOperations } from "./coordinator-account-change.js";
import {
	CONNECTION_SCHEMA_PRESENCE_SQL,
	type ConnectionSchemaState,
	installAccountConnectionSchemaSync,
	readConnectionSchemaState,
	readConnectionSchemaStateSync,
} from "./coordinator-account-connection-schema.js";
import { AccountLinkStatusOperations } from "./coordinator-account-link-status.js";
import { AccountOwnerTargetOperations } from "./coordinator-account-owner-target.js";
import {
	AUTH_ACCOUNT_PROFILE_SCHEMA_SQL,
	AuthAccountProfileOperations,
	type CoordinatorAuthAccountProfileInput,
} from "./coordinator-auth-account-profile.js";
import { upgradeAuthBrowserOwnerPurposeSchema } from "./coordinator-auth-browser-schema-upgrade.js";
import {
	AUTH_BROWSER_TXN_SCHEMA_SQL,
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
	AUTH_CONTROLLER_SCHEMA_SQL,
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
	controllerReviewReads,
	decideControllerReviewSync,
} from "./coordinator-auth-controller-read-set.js";
import { COORDINATOR_AUTH_DEVICE_CLAIM_SCHEMA_SQL } from "./coordinator-auth-device-claim-schema.js";
import {
	HEADLESS_LINK_SCHEMA_SQL,
	readHeadlessLinkBackend,
} from "./coordinator-auth-headless-schema.js";
import {
	type AuthLinkBackend,
	AuthLinkOperations,
	type AuthLinkStatement,
} from "./coordinator-auth-link.js";
import {
	AUTH_LINK_BROWSER_START_COLUMN_SQL,
	AUTH_LINK_SCHEMA_SQL,
	type CoordinatorAuthLinkClaimInput,
	type CoordinatorAuthLinkConfig,
	type CoordinatorAuthLinkConfirmInput,
	type CoordinatorAuthLinkCreateInput,
	type CoordinatorAuthLinkFailInput,
	type CoordinatorAuthLinkFinalizeInput,
	type CoordinatorAuthLinkMaintenanceOptions,
	type CoordinatorAuthLinkOidcInput,
	type CoordinatorAuthLinkOptions,
	type CoordinatorAuthLinkRequester,
} from "./coordinator-auth-link-contract.js";
import { AUTH_LINK_PROFILE_SCHEMA_SQL } from "./coordinator-auth-link-profile.js";
import { isSnapshotChanged, requireReadBatch } from "./coordinator-auth-read-set.js";
import {
	AUTH_SCHEMA_READINESS_SQL,
	AUTH_SCHEMA_READY_COUNT,
	assertCoordinatorAuthSchema,
	CoordinatorAuthSchemaUpgradeRequiredError,
	withCoordinatorAuthSchema,
} from "./coordinator-auth-schema.js";
import { AuthSessionOperations } from "./coordinator-auth-session.js";
import {
	AUTH_SESSION_RETENTION_COLUMN_SQL,
	AUTH_SESSION_SCHEMA_SQL,
	type CoordinatorAuthAccountSignInInput,
	type CoordinatorAuthBoundLinkSessionRedeemInput,
	type CoordinatorAuthLinkSessionRedeemInput,
	type CoordinatorAuthSessionPurgeOptions,
	type CoordinatorAuthSessionScope,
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
import {
	COORDINATOR_DEVICE_OWNERSHIP_SCHEMA_SQL,
	upgradeDeviceOwnershipTriggersSql,
} from "./coordinator-device-ownership-schema.js";
import {
	COORDINATOR_DEVICE_REBIND_SCHEMA_SQL,
	readDeviceRebindBackend,
	rebindAttemptsNeedSelfBindRebuild,
	rebuildRebindAttemptsForSelfBindSql,
	upgradePreReleaseRebindAttemptsSql,
} from "./coordinator-device-rebind-schema.js";
import {
	DEVICE_REJOIN_SCHEMA_SQL,
	DEVICE_REJOIN_STORAGE_PRESENT_SQL,
	readDeviceRejoinBackend,
} from "./coordinator-device-rejoin-schema.js";
import {
	type CoordinatorFillEnrollmentKeyIdsOptions,
	type CoordinatorRemoveEnrollmentInput,
	DEVICE_REMOVAL_COLUMNS,
	DEVICE_REMOVAL_FILL_MAX_LIMIT,
	DEVICE_REMOVAL_SCHEMA_READINESS_SQL,
	DEVICE_REMOVAL_SCHEMA_SQL,
	type DeviceRemovalBackend,
	DeviceRemovalOperations,
	ENROLLMENT_KEY_ID_FILL_SQL,
	ENROLLMENT_KEY_ID_UNFILLED_SQL,
	ENROLLMENT_REMOVAL_TRIGGERS,
	enrollmentKeyIdColumn,
	enrollmentKeyIdSql,
	inviteInsertSql,
	joinRequestRemovalSeqSql,
	type RemovalColumnSql,
	rethrowDeviceRemovedAbort,
	storedTriggerSql,
	type UnfilledEnrollmentKey,
} from "./coordinator-device-removal.js";
import {
	type CoordinatorCreateDeviceRevocationInput,
	type CoordinatorListDeviceRevocationsInput,
	type CoordinatorRecordAuthorizedNonceInput,
	DEVICE_REVOCATION_SCHEMA_SQL,
	DEVICE_REVOCATION_SUBJECT_EXISTS_SQL,
	DeviceRevocationOperations,
} from "./coordinator-device-revocation.js";
import { parseSshEd25519PublicKeyForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import {
	ENROLLMENT_OWNERSHIP_COLUMNS,
	withEnrollmentOwnership,
} from "./coordinator-enrollment-ownership.js";
import { grantAccessAfterEvent } from "./coordinator-event-grants.js";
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
	IDENTITY_GROUP_GRANT_SCHEMA_SQL,
	IDENTITY_GROUP_GRANT_SOURCE_SQL,
} from "./coordinator-identity-group-grant.js";
import {
	INVITATION_LINK_REVIEW_SCHEMA_SQL,
	INVITATION_LINK_REVIEW_TAKEN_SQL,
	SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL,
	SQLITE_INVITATION_LINK_REVIEW_SPACES_PRESENT_SQL,
} from "./coordinator-invitation-link-review-schema.js";
import { INVITATION_SPACE_MIGRATION_SQL } from "./coordinator-invitation-space-migration.js";
import {
	INVITATION_TEAM_NAME_SCHEMA_SQL,
	INVITATION_TEAM_NAME_TAKEN_SQL,
	invitationTeamNamesPresent,
	SQLITE_INVITATION_TEAM_NAME_SPACES_PRESENT_SQL,
} from "./coordinator-invitation-team-name.js";
import {
	type CoordinatorRevokeInviteInput,
	InviteRevocationOperations,
} from "./coordinator-invite-revocation.js";
import {
	COORDINATOR_METADATA_SCHEMA_SQL,
	COORDINATOR_METADATA_STORAGE_PRESENT_SQL,
	type InviteTokenLookupFence,
	LOOKUP_VERSION_SEEN,
	RAISE_METADATA_SQL,
} from "./coordinator-invite-token-fence.js";
import { readOrCreateInviteTokenKeyFile } from "./coordinator-invite-token-key-file.js";
import {
	CONSUMED_INVITE_TOKEN_CLEAR_SQL,
	INVITE_TOKEN_LOOKUP_VERSION,
	INVITE_TOKEN_SEAL_COLUMNS,
	INVITE_TOKEN_SEAL_STORAGE_PRESENT_SQL,
	type InviteTokenKeyInput,
	inviteTokenKeysFromEnv,
	joinRequestStoredDigest,
	joinRequestStoredToken,
	PLAINTEXT_TOKEN_SQL,
} from "./coordinator-invite-token-seal.js";
import {
	FILL_INVITE_DIGESTS_SQL,
	HASH_JOIN_REQUESTS_SQL,
	INVITES_WITHOUT_DIGEST_SQL,
	type InviteTokenDigestProgress,
	type InviteTokenSealProgress,
	InviteTokenStorage,
	inviteRenewal,
} from "./coordinator-invite-token-storage.js";
import { joinReviewGuardEvidence } from "./coordinator-join-review-guards.js";
import { type KeptAccessOperations, keptAccessOperations } from "./coordinator-kept-access.js";
import { KEPT_ACCESS, KEPT_ACCESS_SCHEMA_SQL } from "./coordinator-kept-access-schema.js";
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
	MANAGED_MEMBER_APPROVAL_PRESENT,
	MANAGED_MEMBER_APPROVAL_SCHEMA,
} from "./coordinator-managed-member-approval-schema.js";
import {
	MANAGED_SCOPE_SCHEMA_SQL,
	MANAGED_SCOPE_STORAGE_PRESENT_SQL,
} from "./coordinator-managed-scope-schema.js";
import {
	MANAGED_TRANSFER_DRAIN_PRESENT_SQL,
	MANAGED_TRANSFER_DRAIN_SCHEMA_SQL,
} from "./coordinator-managed-transfer-drain-schema.js";
import {
	MANAGED_TRANSFER_WINDOW_PRESENT_SQL,
	MANAGED_TRANSFER_WINDOW_SCHEMA_SQL,
} from "./coordinator-managed-transfer-window-schema.js";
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
import { COORDINATOR_OWNER_ENROLLMENT_SCHEMA_SQL } from "./coordinator-owner-enrollment-schema.js";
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
import { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import {
	type PersonInvitationReviewOperations,
	personInvitationReviewOperations,
} from "./coordinator-person-invitation-review.js";
import {
	PERSON_INVITATION_SCHEMA_SQL,
	SQLITE_PERSON_INVITATION_PRESENT_SQL,
} from "./coordinator-person-invitation-schema.js";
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
	PROJECT_INVENTORY_PRESENT,
	PROJECT_INVENTORY_SCHEMA,
} from "./coordinator-project-inventory.js";
import {
	PROJECT_INVITE_IDENTITY_IN_USE,
	projectInviteGuardEvidence,
} from "./coordinator-project-invite-guards.js";
import {
	PROJECT_MOVES_SCHEMA_SQL,
	PROJECT_MOVES_STORAGE_PRESENT_SQL,
} from "./coordinator-project-moves.js";
import {
	PROJECT_SPACE_PRESENT_SQL,
	PROJECT_SPACE_SCHEMA_SQL,
} from "./coordinator-project-space-schema.js";
import {
	readRecipientOwnerConsistency,
	validateRecipientOwnerInput,
} from "./coordinator-recipient-owner-consistency.js";
import { ResolvedAccountOwnerStatusOperations } from "./coordinator-resolved-account-owner-status.js";
import {
	groupsRestoringDevice,
	groupsRestoringGroup,
	groupsRestoringSpace,
	type RestoringChange,
	restoredAccessVerdict,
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
import { SourceAttachmentOperations } from "./coordinator-source-attachment-operations.js";
import {
	SOURCE_ATTACHMENT_SCHEMA_STATEMENTS,
	SOURCE_ATTACHMENT_STORAGE_PRESENT_SQL,
} from "./coordinator-source-attachment-storage.js";
import {
	SPACE_AUDIENCE_SCHEMA_SQL,
	SQLITE_SPACE_AUDIENCE_PRESENT_SQL,
} from "./coordinator-space-audience-schema.js";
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
import {
	TEAM_GROUP_BINDING_MIGRATION_SQL,
	TEAM_GROUP_BINDING_STORAGE_PRESENT_SQL,
	TeamGroupBindingOperations,
} from "./coordinator-team-group-bindings.js";
import { removalInvitationOperations } from "./coordinator-team-member-removal-invitations.js";
import {
	type CoordinatorListTeamMemberRemovalsInput,
	type CoordinatorRecordTeamMemberRemovalInput,
	TEAM_MEMBER_REMOVAL_SCHEMA_SQL,
	TEAM_MEMBER_REMOVAL_STORAGE_ABSENT_SQL,
	TeamMemberRemovalOperations,
} from "./coordinator-team-member-removals.js";
import {
	TEAM_MEMBERSHIP_HISTORY_BACKFILL_SQL,
	TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL,
	TEAM_MEMBERSHIP_HISTORY_SCHEMA_SQL,
} from "./coordinator-team-membership-history-schema.js";
import {
	TEAM_ROSTER_SCHEMA_SQL,
	TEAM_ROSTER_STORAGE_PRESENT_SQL,
} from "./coordinator-team-roster-schema.js";
import { adoptedTurnOnGuards } from "./coordinator-turn-on.js";
import { readCodememConfigFile } from "./observer-config.js";
import { storedDeviceNameOrNull } from "./project-invite-identity.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

export const DEFAULT_COORDINATOR_DB_PATH = join(homedir(), ".codemem", "coordinator.sqlite");

function nowISO(): string {
	return new Date().toISOString();
}

function tokenUrlSafe(bytes: number): string {
	return randomBytes(bytes).toString("base64url").replace(/=+$/, "");
}

function tokenDigest(token: string): string {
	return createHash("sha256").update(token).digest("hex");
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

function insertMembershipAuditSync(
	db: DatabaseType,
	input: {
		effectId: string;
		action: "grant" | "revoke";
		current: CoordinatorScopeMembership;
		previous: CoordinatorScopeMembership | null;
		actorType: string | null;
		actorId: string | null;
		createdAt: string;
	},
): void {
	db.prepare(`INSERT INTO coordinator_scope_membership_audit_log(
			effect_id, action, scope_id, device_id, role, status, membership_epoch,
			previous_role, previous_status, previous_membership_epoch,
			coordinator_id, group_id, actor_type, actor_id, manifest_hash, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
		input.effectId,
		input.action,
		input.current.scope_id,
		input.current.device_id,
		input.current.role,
		input.current.status,
		input.current.membership_epoch,
		input.previous?.role ?? null,
		input.previous?.status ?? null,
		input.previous?.membership_epoch ?? null,
		input.current.coordinator_id,
		input.current.group_id,
		input.actorType,
		input.actorId,
		input.current.manifest_hash,
		input.createdAt,
	);
}

function inLegacyMembershipTransaction<T>(
	db: DatabaseType,
	scopeId: string | null,
	apply: () => T,
): T {
	const read = ({ sql, values }: AuthLinkStatement): unknown => {
		try {
			return db
				.prepare(sql)
				.pluck()
				.get(...values);
		} catch {
			throw legacyMembershipFenceUnavailable();
		}
	};
	return db
		.transaction(() => {
			const options = { checkTemp: true } as const;
			const storage = read(legacyMembershipFenceStorage(options));
			const verdict = legacyMembershipFenceVerdict(storage, scopeId, options);
			assertLegacyMembershipFence(read(verdict));
			const result = apply();
			// No receipt can escape if a write in this transaction changed the marker.
			assertLegacyMembershipFence(read(verdict));
			return result;
		})
		.immediate();
}

/** Call these inside the transaction that makes the change. */
function groupAccessSync(
	db: DatabaseType,
	groupIds: (string | null)[] | AuthLinkStatement,
): GroupAccessState {
	const selected = Array.isArray(groupIds) ? listedGroups(groupIds) : groupIds;
	return readAccessStateSync(db, (layout, options) =>
		groupAccessVerdict(layout, selected, options),
	);
}

/**
 * Only the job waits for the group's state. Every other request ends access whatever it says.
 * Call inside the transaction that ends the access.
 */
function assertEndingAllowed(
	db: DatabaseType,
	{ effectId, scopeId, deviceId }: { effectId: string; scopeId: string; deviceId: string },
): void {
	if (!isReconciliationRequest(effectId)) return;
	assertJobMayEndAccess(groupAccessSync(db, jobEndingGroups(scopeId, deviceId)));
}

function assertRestoresNoAccess(db: DatabaseType, restored: RestoringChange): void {
	assertGroupAccessOpen(
		readAccessStateSync(db, (layout, options) => restoredAccessVerdict(layout, restored, options)),
	);
}

/** An adopted group's check of every Space, run again in the write, or the usual rule. */
function assertMayTurnOn(
	db: DatabaseType,
	checked: readonly AuthLinkStatement[] | null,
	restored: AuthLinkStatement,
): void {
	if (!checked) {
		assertRestoresNoAccess(db, restored);
		return;
	}
	try {
		for (const { sql, values } of checked) db.prepare(sql).all(...values);
	} catch (error) {
		if (isSnapshotChanged(error)) throw new CoordinatorMembershipError("scope_membership_changed");
		throw error;
	}
}

function readAccessStateSync(
	db: DatabaseType,
	verdict: (layout: unknown, options: { checkTemp: true }) => AuthLinkStatement,
): GroupAccessState {
	const options = { checkTemp: true } as const;
	const read = ({ sql, values }: AuthLinkStatement): unknown => {
		try {
			return db
				.prepare(sql)
				.pluck()
				.get(...values);
		} catch {
			throw groupAccessUnavailable();
		}
	};
	return groupAccessState(read(verdict(read(groupAccessStorage(options)), options)));
}

/** Revoke the membership only if it is still the row that was read. */
function revokeMembershipRowSync(
	db: DatabaseType,
	input: ReturnType<typeof normalizeCoordinatorRevokeScopeMembershipInput>,
	write: { existing: CoordinatorScopeMembership; membershipEpoch: number; now: string },
): boolean {
	const { existing, membershipEpoch, now } = write;
	const result = db
		.prepare(`UPDATE coordinator_scope_memberships
			 SET status = 'revoked',
				 membership_epoch = ?,
				 manifest_hash = COALESCE(?, manifest_hash),
				 signed_manifest_json = COALESCE(?, signed_manifest_json),
				 updated_at = ?
			 WHERE scope_id = ? AND device_id = ? AND membership_epoch = ? AND status = ?`)
		.run(
			membershipEpoch,
			input.manifestHash,
			input.signedManifestJson,
			now,
			existing.scope_id,
			existing.device_id,
			existing.membership_epoch,
			existing.status,
		);
	return result.changes > 0;
}

function getMembershipEffectReceiptSync(
	db: DatabaseType,
	effectId: string,
): CoordinatorMembershipEffectReceipt | null {
	const row = db
		.prepare(`SELECT effect_id, action, request_json, outcome_applied, scope_id, device_id,
			role, status, membership_epoch, coordinator_id, group_id, manifest_issuer_device_id,
			manifest_hash, signed_manifest_json, updated_at, created_at
		 FROM coordinator_scope_membership_effect_receipts WHERE effect_id = ?`)
		.get(effectId);
	return row ? rowToRecord<CoordinatorMembershipEffectReceipt>(row) : null;
}

function insertMembershipEffectReceiptSync(
	db: DatabaseType,
	input: {
		effectId: string;
		action: "grant" | "revoke";
		requestJson: string;
		applied: boolean;
		scopeId: string;
		deviceId: string;
		membership: CoordinatorScopeMembership | null;
		createdAt: string;
	},
): void {
	db.prepare(`INSERT INTO coordinator_scope_membership_effect_receipts(
		effect_id, action, request_json, outcome_applied, scope_id, device_id,
		role, status, membership_epoch, coordinator_id, group_id, manifest_issuer_device_id,
		manifest_hash, signed_manifest_json, updated_at, created_at
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
		input.effectId,
		input.action,
		input.requestJson,
		input.applied ? 1 : 0,
		input.scopeId,
		input.deviceId,
		input.membership?.role ?? null,
		input.membership?.status ?? null,
		input.membership?.membership_epoch ?? null,
		input.membership?.coordinator_id ?? null,
		input.membership?.group_id ?? null,
		input.membership?.manifest_issuer_device_id ?? null,
		input.membership?.manifest_hash ?? null,
		input.membership?.signed_manifest_json ?? null,
		input.membership?.updated_at ?? null,
		input.createdAt,
	);
}

interface RevokeRecord {
	readonly effectId: string;
	readonly requestJson: string;
	readonly actorType: string | null;
	readonly actorId: string | null;
	readonly createdAt: string;
}

function insertRevokeRecordsSync(
	db: DatabaseType,
	{ requestJson, actorType, actorId, ...effect }: RevokeRecord,
	membership: { current: CoordinatorScopeMembership; previous: CoordinatorScopeMembership },
): void {
	const { current } = membership;
	const action = "revoke";
	insertMembershipAuditSync(db, { ...effect, ...membership, action, actorType, actorId });
	insertMembershipEffectReceiptSync(db, {
		...{ ...effect, action, requestJson, applied: true },
		scopeId: current.scope_id,
		deviceId: current.device_id,
		membership: current,
	});
}

function assertScopeMembershipDeviceEnrolled(
	db: DatabaseType,
	groupId: string | null,
	deviceId: string,
): void {
	if (!groupId) return;
	const row = db
		.prepare("SELECT 1 FROM enrolled_devices WHERE group_id = ? AND device_id = ? AND enabled = 1")
		.get(groupId, deviceId);
	if (!row) {
		throw new CoordinatorMembershipError("device_not_enrolled");
	}
}

function insertBootstrapGrantSync(
	db: DatabaseType,
	opts: CoordinatorCreateBootstrapGrantInput,
	requestedGrantId?: string,
	requestedCreatedAt?: string,
	authorization?: { sql: string; values: (string | null)[]; assertAuthorized: () => void },
): CoordinatorBootstrapGrant {
	const normalized = normalizeCoordinatorBootstrapGrantInput(opts);
	const grantId = requestedGrantId ?? tokenUrlSafe(12);
	const createdAt = requestedCreatedAt ?? nowISO();
	const result = db
		.prepare(`INSERT INTO coordinator_bootstrap_grants(
			grant_id, group_id, seed_device_id, worker_device_id, expires_at, created_at, created_by, revoked_at
		) SELECT ?, ?, ?, ?, ?, ?, ?, NULL WHERE ${authorization?.sql ?? "1"}`)
		.run(
			grantId,
			normalized.groupId,
			normalized.seedDeviceId,
			normalized.workerDeviceId,
			normalized.expiresAt,
			createdAt,
			normalized.createdBy,
			...(authorization?.values ?? []),
		);
	if (authorization && result.changes === 0) {
		authorization.assertAuthorized();
		throw new Error("invite_acceptance_incomplete");
	}
	const row = db
		.prepare(`SELECT grant_id, group_id, seed_device_id, worker_device_id, expires_at, created_at, created_by, revoked_at
			 FROM coordinator_bootstrap_grants WHERE grant_id = ?`)
		.get(grantId);
	return rowToRecord<CoordinatorBootstrapGrant>(row);
}

function upgradeAuthSessionRetentionSchema(db: DatabaseType): void {
	const present = db
		.prepare(
			"SELECT 1 FROM pragma_table_info('coordinator_auth_session_receipts') WHERE name = 'purge_eligible'",
		)
		.get();
	if (present) return;
	db.transaction(() => {
		const columns = db.prepare("PRAGMA table_info(coordinator_auth_session_receipts)").all() as {
			name: string;
		}[];
		if (columns.length === 0 || columns.some((column) => column.name === "purge_eligible")) return;
		db.exec(
			`ALTER TABLE coordinator_auth_session_receipts ADD COLUMN ${AUTH_SESSION_RETENTION_COLUMN_SQL}`,
		);
	}).immediate();
}

function upgradeAuthLinkBrowserStartSchema(db: DatabaseType): void {
	const present = db
		.prepare(
			"SELECT 1 FROM pragma_table_info('coordinator_auth_link_attempts') WHERE name = 'browser_start_hash'",
		)
		.get();
	if (present) return;
	db.transaction(() => {
		const columns = db.prepare("PRAGMA table_info(coordinator_auth_link_attempts)").all() as {
			name: string;
		}[];
		if (columns.length === 0 || columns.some((column) => column.name === "browser_start_hash"))
			return;
		db.exec(
			`ALTER TABLE coordinator_auth_link_attempts ADD COLUMN ${AUTH_LINK_BROWSER_START_COLUMN_SQL}`,
		);
	}).immediate();
}

function initializeDeviceLedgerSchemas(db: DatabaseType): void {
	upgradeDeviceOwnershipTriggers(db);
	db.exec(COORDINATOR_DEVICE_OWNERSHIP_SCHEMA_SQL);
	db.exec(DEVICE_REVOCATION_SCHEMA_SQL);
	// Optional owner storage never forces an upgrade of a legacy/direct coordinator.
	// Do not install new-column triggers on an existing pre-0034 table either.
	const ownerTable = db
		.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'coordinator_owner_enrollment_attempts'",
		)
		.get();
	if (!ownerTable) db.exec(COORDINATOR_OWNER_ENROLLMENT_SCHEMA_SQL);
	// Additive rebind storage (ADR 0005 Section 8). Only an empty pre-release
	// attempts table is recreated; see upgradePreReleaseRebindAttemptsSql.
	upgradePreReleaseRebindAttempts(db);
	upgradeRebindAttemptsForSelfBind(db);
	upgradeRebindStartAuthority(db);
	db.exec(COORDINATOR_DEVICE_REBIND_SCHEMA_SQL);
}

function upgradeRebindStartAuthority(db: DatabaseType): void {
	const needed = () => {
		const columns = db.prepare("PRAGMA table_info(coordinator_device_rebind_attempts)").all() as {
			name: string;
		}[];
		return columns.length > 0 && !columns.some((column) => column.name === "start_authority_json");
	};
	if (!needed()) return;
	db.transaction(() => {
		if (!needed()) return;
		db.exec(
			"ALTER TABLE coordinator_device_rebind_attempts ADD COLUMN start_authority_json TEXT CHECK (start_authority_json IS NULL OR json_valid(start_authority_json))",
		);
		db.exec("DROP TRIGGER IF EXISTS coordinator_device_rebind_attempt_pins");
		db.exec(COORDINATOR_DEVICE_REBIND_SCHEMA_SQL);
	}).immediate();
}

const REBIND_ATTEMPTS_SQL =
	"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'coordinator_device_rebind_attempts'";

const OWNERSHIP_COLLISION_TRIGGER_SQL =
	"SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'coordinator_device_ownership_insert_collision'";

/** Reads first; replaces an outdated trigger and recreates it in one transaction. */
function upgradeDeviceOwnershipTriggers(db: DatabaseType): void {
	const plan = () =>
		upgradeDeviceOwnershipTriggersSql(
			(db.prepare(OWNERSHIP_COLLISION_TRIGGER_SQL).pluck().get() as string | undefined) ?? null,
		);
	if (!plan()) return;
	db.transaction(() => {
		const upgrade = plan();
		if (!upgrade) return;
		db.exec(upgrade);
		db.exec(COORDINATOR_DEVICE_OWNERSHIP_SCHEMA_SQL);
	}).immediate();
}

/** Reads first; rebuilds an attempts table that forbids self-binds, keeping its rows. */
function upgradeRebindAttemptsForSelfBind(db: DatabaseType): void {
	const needed = () =>
		rebindAttemptsNeedSelfBindRebuild(
			(db.prepare(REBIND_ATTEMPTS_SQL).pluck().get() as string | undefined) ?? null,
		);
	if (!needed()) return;
	db.transaction(() => {
		if (needed()) db.exec(rebuildRebindAttemptsForSelfBindSql());
	}).immediate();
}

/** Reads first, so opening an up-to-date database takes no write lock. */
function upgradePreReleaseRebindAttempts(db: DatabaseType): void {
	const plan = () => {
		const existing = db.prepare(REBIND_ATTEMPTS_SQL).pluck().get() as string | undefined;
		if (!existing) return null;
		const rows = db
			.prepare("SELECT count(*) FROM coordinator_device_rebind_attempts")
			.pluck()
			.get() as number;
		return upgradePreReleaseRebindAttemptsSql(existing, rows);
	};
	if (!plan()) return;
	db.transaction(() => {
		const upgrade = plan();
		if (upgrade) db.exec(upgrade);
	}).immediate();
}

function initializeAuthBrowserSchema(db: DatabaseType): void {
	upgradeAuthBrowserOwnerPurposeSchema(db);
	db.exec(AUTH_BROWSER_TXN_SCHEMA_SQL);
}

function initializeAuthLinkSchema(db: DatabaseType): void {
	const ready = db.prepare(AUTH_SCHEMA_READINESS_SQL).get() as { ready: number };
	if (ready.ready === AUTH_SCHEMA_READY_COUNT) return;
	const existing = db
		.prepare(
			"SELECT sql FROM sqlite_master WHERE type='table' AND name='coordinator_auth_link_attempts'",
		)
		.get() as { sql: string } | undefined;
	if (existing && !existing.sql.includes("authority_kind")) {
		upgradeAuthLinkBrowserStartSchema(db);
		db.exec(AUTH_LINK_SCHEMA_SQL);
		return;
	}
	db.transaction(() => {
		upgradeAuthLinkBrowserStartSchema(db);
		db.exec(AUTH_LINK_SCHEMA_SQL);
		const explicit = db
			.prepare(
				"SELECT 1 FROM pragma_table_info('coordinator_auth_link_attempts') WHERE name = 'authority_kind'",
			)
			.get();
		if (explicit) db.exec(COORDINATOR_AUTH_DEVICE_CLAIM_SCHEMA_SQL);
	}).immediate();
}

function initializeOptionalAuthSchema(db: DatabaseType): void {
	if ((db.prepare(CONNECTION_SCHEMA_PRESENCE_SQL).get() as { present: number }).present) return;
	db.exec(AUTH_CONTROLLER_SCHEMA_SQL);
	initializeAuthLinkSchema(db);
	upgradeAuthSessionRetentionSchema(db);
	db.exec(AUTH_SESSION_SCHEMA_SQL);
	db.exec(AUTH_ACCOUNT_PROFILE_SCHEMA_SQL);
	db.exec(AUTH_LINK_PROFILE_SCHEMA_SQL);
	initializeAuthBrowserSchema(db);
}
/**
 * Every startup: the V2 base schema earlier releases created, then, in one IMMEDIATE
 * transaction, the account extension when the auth schema is intact V2 or the exact
 * prior extension. A current schema is only read. A partial or unrecognized auth
 * schema is not changed, and authentication keeps reporting that it needs an upgrade.
 */
function initializeSchema(db: DatabaseType): void {
	initializeBaseSchema(db);
	const reader = {
		first: <T>(sql: string) => db.prepare(sql).get() as T | undefined,
		run: (sql: string) => {
			db.prepare(sql).run();
		},
	};
	// Warm startup of a current coordinator only reads, so it never waits on another
	// connection's write lock. The install rereads the state under the IMMEDIATE lock, so
	// a concurrent startup that already installed leaves this one with nothing to write.
	if (readConnectionSchemaStateSync(reader) === "ready") return;
	db.transaction(() => installAccountConnectionSchemaSync(reader)).immediate();
}

/**
 * Runs the enrollment write of an invitation acceptance. An abort of the
 * tombstone-match trigger leaves it as the store's fixed error `device_removed`
 * in place of the database driver's error.
 */
function namingRemovalRefusal<T>(write: () => T): T {
	try {
		return write();
	} catch (error) {
		rethrowDeviceRemovedAbort(error);
		throw error;
	}
}

function hasDeviceRemovalSchemaSync(db: DatabaseType): boolean {
	return db.prepare(DEVICE_REMOVAL_SCHEMA_READINESS_SQL).pluck().get() === 1;
}

/**
 * Device removal storage: tombstones and the invitation and enrollment columns.
 * A current database is only read. Existing rows then get their key ID, which
 * SQL cannot compute, and the enrollment triggers are installed last, so that
 * the fill of a file from an earlier release runs before they apply.
 */
function initializeDeviceRemovalSchema(db: DatabaseType): void {
	const ready = () => hasDeviceRemovalSchemaSync(db);
	if (!ready()) {
		db.transaction(() => {
			if (ready()) return;
			for (const { table, column, sql } of DEVICE_REMOVAL_COLUMNS) {
				const present = db
					.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?")
					.get(table, column);
				if (!present) db.exec(sql);
			}
			db.exec(DEVICE_REMOVAL_SCHEMA_SQL);
		}).immediate();
	}
	fillEnrollmentKeyIdsSync(db);
	installEnrollmentRemovalTriggers(db);
}

/**
 * Rows written before the column existed, or by an older release since. A row
 * that cannot be filled stays unfilled, and removal stays unavailable, so that
 * opening the database never fails here.
 */
function fillEnrollmentKeyIdsSync(db: DatabaseType): void {
	const unfilled = db.prepare(ENROLLMENT_KEY_ID_UNFILLED_SQL);
	if (unfilled.all(0, 1).length === 0) return;
	try {
		db.transaction(() => {
			const fill = db.prepare(ENROLLMENT_KEY_ID_FILL_SQL);
			let after = 0;
			for (;;) {
				const rows = unfilled.all(after, DEVICE_REMOVAL_FILL_MAX_LIMIT) as UnfilledEnrollmentKey[];
				const last = rows.at(-1);
				if (!last) return;
				const json = JSON.stringify(
					rows.map((row) => ({
						...row,
						key_id: enrollmentKeyIdColumn(enrollmentRevocationKeyId(row.public_key)),
					})),
				);
				fill.run(json, json);
				after = last.row_id;
			}
		}).immediate();
	} catch {
		// Left unfilled; see above.
	}
}

/** True when every enrollment trigger exists with exactly the current definition. */
function enrollmentRemovalTriggersCurrent(db: DatabaseType): boolean {
	const stored = db
		.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
		.pluck();
	return ENROLLMENT_REMOVAL_TRIGGERS.every(({ name, sql }) => {
		const current = stored.get(name);
		return typeof current === "string" && storedTriggerSql(current) === storedTriggerSql(sql);
	});
}

/**
 * A current database is only read. A missing trigger, or one whose stored
 * definition differs from this release's, is replaced together with the others.
 */
function installEnrollmentRemovalTriggers(db: DatabaseType): void {
	if (enrollmentRemovalTriggersCurrent(db)) return;
	db.transaction(() => {
		if (enrollmentRemovalTriggersCurrent(db)) return;
		for (const { name, sql } of ENROLLMENT_REMOVAL_TRIGGERS) {
			db.exec(`DROP TRIGGER IF EXISTS ${name}`);
			db.exec(sql);
		}
	}).immediate();
}

/**
 * Everything startup installs apart from account management: the V2 authentication
 * schema earlier releases created on open, and device removal storage. Exported for
 * tests that build databases without account management.
 */
export function initializeBaseSchema(db: DatabaseType): void {
	db.exec(IDENTITY_GROUP_GRANT_SCHEMA_SQL);
	initializeDeviceLedgerSchemas(db);
	initializeOptionalAuthSchema(db);
	// Additive headless-link tables; independent of the optional auth schema state.
	db.exec(HEADLESS_LINK_SCHEMA_SQL);
	db.exec(`
		CREATE TABLE IF NOT EXISTS groups (
			group_id TEXT PRIMARY KEY,
			display_name TEXT,
			archived_at TEXT,
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS enrolled_devices (
			group_id TEXT NOT NULL,
			device_id TEXT NOT NULL,
			public_key TEXT NOT NULL,
			fingerprint TEXT NOT NULL,
			identity_id TEXT,
			display_name TEXT,
			enabled INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL,
			PRIMARY KEY (group_id, device_id)
		);

		CREATE TABLE IF NOT EXISTS presence_records (
			group_id TEXT NOT NULL,
			device_id TEXT NOT NULL,
			addresses_json TEXT NOT NULL,
			last_seen_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			capabilities_json TEXT NOT NULL DEFAULT '{}',
			PRIMARY KEY (group_id, device_id)
		);

		CREATE TABLE IF NOT EXISTS request_nonces (
			device_id TEXT NOT NULL,
			nonce TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (device_id, nonce)
		);

		CREATE INDEX IF NOT EXISTS idx_request_nonces_created_at
			ON request_nonces(created_at);

		CREATE TABLE IF NOT EXISTS coordinator_invites (
			invite_id TEXT PRIMARY KEY,
			group_id TEXT NOT NULL,
			token TEXT NOT NULL UNIQUE,
			policy TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			created_at TEXT NOT NULL,
			created_by TEXT,
			team_name_snapshot TEXT,
			revoked_at TEXT,
			operation_id TEXT,
			reviewed_project_set_digest TEXT,
			token_digest TEXT,
			inviter_actor_id TEXT,
			inviter_display_name TEXT,
			inviter_device_id TEXT,
			pending_person_id TEXT,
			project_summaries_json TEXT,
			project_intent_json TEXT,
			consumed_at TEXT,
			bound_device_id TEXT,
			bound_public_key TEXT,
			bound_fingerprint TEXT,
			recipient_actor_id TEXT,
			recipient_display_name TEXT,
			recipient_device_display_name TEXT,
			trust_state TEXT,
			bootstrap_grant_id TEXT,
			invite_kind TEXT,
			policy_team_id TEXT,
			target_identity_id TEXT,
			assigned_identity_id TEXT,
			reviewed_preview_digest TEXT,
			reviewed_intent_json TEXT
		);

		CREATE TABLE IF NOT EXISTS coordinator_join_requests (
			request_id TEXT PRIMARY KEY,
			group_id TEXT NOT NULL,
			device_id TEXT NOT NULL,
			public_key TEXT NOT NULL,
			fingerprint TEXT NOT NULL,
			display_name TEXT,
			token TEXT NOT NULL,
			status TEXT NOT NULL,
			created_at TEXT NOT NULL,
			reviewed_at TEXT,
			reviewed_by TEXT
		);

		CREATE TABLE IF NOT EXISTS coordinator_reciprocal_approvals (
			request_id TEXT PRIMARY KEY,
			group_id TEXT NOT NULL,
			requesting_device_id TEXT NOT NULL,
			requested_device_id TEXT NOT NULL,
			status TEXT NOT NULL,
			created_at TEXT NOT NULL,
			resolved_at TEXT
		);

		CREATE TABLE IF NOT EXISTS coordinator_bootstrap_grants (
			grant_id TEXT PRIMARY KEY,
			group_id TEXT NOT NULL,
			seed_device_id TEXT NOT NULL,
			worker_device_id TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			created_at TEXT NOT NULL,
			created_by TEXT,
			revoked_at TEXT
		);

		CREATE TABLE IF NOT EXISTS coordinator_scopes (
			scope_id TEXT PRIMARY KEY,
			label TEXT NOT NULL,
			kind TEXT NOT NULL DEFAULT 'user',
			authority_type TEXT NOT NULL DEFAULT 'coordinator',
			coordinator_id TEXT,
			group_id TEXT,
			manifest_issuer_device_id TEXT,
			membership_epoch INTEGER NOT NULL DEFAULT 0,
			manifest_hash TEXT,
			status TEXT NOT NULL DEFAULT 'active',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);

		CREATE INDEX IF NOT EXISTS idx_coordinator_scopes_status
			ON coordinator_scopes(status);
		CREATE INDEX IF NOT EXISTS idx_coordinator_scopes_authority_group
			ON coordinator_scopes(coordinator_id, group_id);

		CREATE TABLE IF NOT EXISTS coordinator_scope_memberships (
			scope_id TEXT NOT NULL,
			device_id TEXT NOT NULL,
			role TEXT NOT NULL DEFAULT 'member',
			status TEXT NOT NULL DEFAULT 'active',
			membership_epoch INTEGER NOT NULL DEFAULT 0,
			coordinator_id TEXT,
			group_id TEXT,
			manifest_issuer_device_id TEXT,
			manifest_hash TEXT,
			signed_manifest_json TEXT,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (scope_id, device_id)
		);

		CREATE INDEX IF NOT EXISTS idx_coordinator_scope_memberships_device_status
			ON coordinator_scope_memberships(device_id, status);
		CREATE INDEX IF NOT EXISTS idx_coordinator_scope_memberships_scope_status
			ON coordinator_scope_memberships(scope_id, status);
		CREATE INDEX IF NOT EXISTS idx_coordinator_scope_memberships_authority_group
			ON coordinator_scope_memberships(coordinator_id, group_id);

		CREATE TABLE IF NOT EXISTS coordinator_scope_membership_audit_log (
			event_id INTEGER PRIMARY KEY AUTOINCREMENT,
			effect_id TEXT,
			action TEXT NOT NULL,
			scope_id TEXT NOT NULL,
			device_id TEXT NOT NULL,
			role TEXT,
			status TEXT NOT NULL,
			membership_epoch INTEGER NOT NULL,
			previous_role TEXT,
			previous_status TEXT,
			previous_membership_epoch INTEGER,
			coordinator_id TEXT,
			group_id TEXT,
			actor_type TEXT,
			actor_id TEXT,
			manifest_hash TEXT,
			created_at TEXT NOT NULL
		);

		CREATE INDEX IF NOT EXISTS idx_coordinator_scope_membership_audit_scope_created
			ON coordinator_scope_membership_audit_log(scope_id, created_at, event_id);
		CREATE INDEX IF NOT EXISTS idx_coordinator_scope_membership_audit_device_created
			ON coordinator_scope_membership_audit_log(device_id, created_at, event_id);

		CREATE TABLE IF NOT EXISTS coordinator_scope_membership_effect_receipts (
			effect_id TEXT PRIMARY KEY,
			action TEXT NOT NULL CHECK (action IN ('grant', 'revoke')),
			request_json TEXT NOT NULL,
			outcome_applied INTEGER NOT NULL CHECK (outcome_applied IN (0, 1)),
			scope_id TEXT NOT NULL,
			device_id TEXT NOT NULL,
			role TEXT,
			status TEXT,
			membership_epoch INTEGER,
			coordinator_id TEXT,
			group_id TEXT,
			manifest_issuer_device_id TEXT,
			manifest_hash TEXT,
			signed_manifest_json TEXT,
			updated_at TEXT,
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS coordinator_legacy_team_completions (
			group_id TEXT NOT NULL,
			candidate_ref TEXT NOT NULL,
			manifest_version INTEGER NOT NULL CHECK (manifest_version = 1),
			manifest_json TEXT NOT NULL,
			completed_at TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (group_id, candidate_ref)
		);

		CREATE INDEX IF NOT EXISTS idx_coordinator_legacy_team_completions_group
			ON coordinator_legacy_team_completions(group_id, completed_at, candidate_ref);
	`);
	try {
		db.prepare(
			"ALTER TABLE coordinator_scope_membership_audit_log ADD COLUMN effect_id TEXT",
		).run();
	} catch {
		// already exists
	}
	db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_coordinator_scope_membership_audit_effect
		ON coordinator_scope_membership_audit_log(effect_id) WHERE effect_id IS NOT NULL`);
	try {
		db.prepare("ALTER TABLE groups ADD COLUMN archived_at TEXT").run();
	} catch {
		// already exists
	}
	try {
		db.prepare("ALTER TABLE enrolled_devices ADD COLUMN identity_id TEXT").run();
	} catch {
		// already exists
	}
	for (const column of [
		"operation_id",
		"reviewed_project_set_digest",
		"token_digest",
		"inviter_actor_id",
		"inviter_display_name",
		"inviter_device_id",
		"pending_person_id",
		"project_summaries_json",
		"project_intent_json",
		"consumed_at",
		"bound_device_id",
		"bound_public_key",
		"bound_fingerprint",
		"recipient_actor_id",
		"recipient_display_name",
		"recipient_device_display_name",
		"trust_state",
		"bootstrap_grant_id",
		"invite_kind",
		"policy_team_id",
		"target_identity_id",
		"assigned_identity_id",
		"reviewed_preview_digest",
		"reviewed_intent_json",
		...INVITE_TOKEN_SEAL_COLUMNS,
	]) {
		try {
			db.prepare(`ALTER TABLE coordinator_invites ADD COLUMN ${column} TEXT`).run();
		} catch {
			// already exists
		}
	}
	db.exec(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_coordinator_invites_operation_id
			ON coordinator_invites(operation_id) WHERE operation_id IS NOT NULL;
		 CREATE UNIQUE INDEX IF NOT EXISTS idx_coordinator_invites_token_digest
			ON coordinator_invites(token_digest) WHERE token_digest IS NOT NULL;
		 CREATE INDEX IF NOT EXISTS idx_coordinator_invites_group_created
			ON coordinator_invites(group_id, created_at DESC);
		 UPDATE coordinator_invites
			SET invite_kind = CASE WHEN operation_id IS NOT NULL THEN 'project_share' ELSE 'legacy_enrollment' END
			WHERE invite_kind IS NULL;`,
	);
	initializePostStageStorage(db);
}

/** Storage numbered after the last auth stage. Each piece is installed only when it is incomplete. */
function initializePostStageStorage(db: DatabaseType): void {
	// Every enrollment writer needs this storage, whatever the account schema state.
	initializeDeviceRemovalSchema(db);
	if (db.prepare(DEVICE_REJOIN_STORAGE_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(DEVICE_REJOIN_SCHEMA_SQL)).immediate();
	initializeTeamMemberRemovalStorage(db);
	if (db.prepare(TEAM_GROUP_BINDING_STORAGE_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(TEAM_GROUP_BINDING_MIGRATION_SQL)).immediate();
	if (db.prepare(PROJECT_MOVES_STORAGE_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(PROJECT_MOVES_SCHEMA_SQL)).immediate();
	if (db.prepare(PROJECT_INVENTORY_PRESENT).pluck().get() !== 1) db.exec(PROJECT_INVENTORY_SCHEMA);
	if (db.prepare(SOURCE_ATTACHMENT_STORAGE_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(SOURCE_ATTACHMENT_SCHEMA_STATEMENTS.join(";\n"))).immediate();
	if (db.prepare(TEAM_ROSTER_STORAGE_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(TEAM_ROSTER_SCHEMA_SQL)).immediate();
	if (db.prepare(MANAGED_SCOPE_STORAGE_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(MANAGED_SCOPE_SCHEMA_SQL)).immediate();
	if (db.prepare(MANAGED_TRANSFER_WINDOW_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(MANAGED_TRANSFER_WINDOW_SCHEMA_SQL)).immediate();
	if (db.prepare(MANAGED_MEMBER_APPROVAL_PRESENT).pluck().get() !== 1)
		db.transaction(() => db.exec(MANAGED_MEMBER_APPROVAL_SCHEMA)).immediate();
	if (db.prepare(MANAGED_TRANSFER_DRAIN_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(MANAGED_TRANSFER_DRAIN_SCHEMA_SQL)).immediate();
	if (db.prepare(PROJECT_SPACE_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(PROJECT_SPACE_SCHEMA_SQL)).immediate();
	if (db.prepare(SQLITE_SPACE_AUDIENCE_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(SPACE_AUDIENCE_SCHEMA_SQL)).immediate();
	initializePersonInvitationStorage(db);
	initializeInvitationLinkReviewStorage(db);
	initializeInvitationTeamNameStorage(db);
	allowSpaceInvitationReviews(db);
	initializeTeamMembershipHistory(db);
	initializeKeptAccessStorage(db);
	fillInviteTokenDigestsSync(db);
	recordInviteTokenLookupVersionSync(db);
}

/** Partial or altered removal storage is left as it is, and the removal routes refuse. */
function initializeTeamMemberRemovalStorage(db: DatabaseType): void {
	const absent = db.prepare(TEAM_MEMBER_REMOVAL_STORAGE_ABSENT_SQL).pluck();
	if (absent.get() !== 1) return;
	db.transaction(() => {
		if (absent.get() === 1) db.exec(TEAM_MEMBER_REMOVAL_SCHEMA_SQL);
	}).immediate();
}

/**
 * All of the person invitation storage or none of it. Where one of its names is already taken,
 * nothing is added or repaired, and the person invitation routes refuse.
 */
function initializePersonInvitationStorage(db: DatabaseType): void {
	const present = db.prepare(SQLITE_PERSON_INVITATION_PRESENT_SQL).pluck();
	if (present.get() === 1) return;
	const incomplete = new Error("person_invitation_schema_conflict");
	try {
		db.transaction(() => {
			db.exec(PERSON_INVITATION_SCHEMA_SQL);
			if (present.get() !== 1) throw incomplete;
		}).immediate();
	} catch (error) {
		// SQLITE_ERROR is what a statement gets from a taken name. A busy or failing disk is not.
		const taken = (error as { code?: unknown }).code === "SQLITE_ERROR";
		if (error !== incomplete && !taken) throw error;
	}
}

/**
 * Installed only where none of it exists, beside the person invitation storage that its triggers
 * read. A partial or altered install is left as it is.
 */
function initializeInvitationLinkReviewStorage(db: DatabaseType): void {
	const invitations = db.prepare(SQLITE_PERSON_INVITATION_PRESENT_SQL).pluck();
	const taken = db.prepare(INVITATION_LINK_REVIEW_TAKEN_SQL).pluck();
	const installable = () => invitations.get() === 1 && taken.get() === 0;
	if (!installable()) return;
	db.transaction(() => {
		if (installable()) db.exec(INVITATION_LINK_REVIEW_SCHEMA_SQL);
	}).immediate();
}

/** What 0074 does, where both tables are exactly as 0072 and 0073 leave them. */
function allowSpaceInvitationReviews(db: DatabaseType): void {
	const held = (sql: string) => db.prepare(`SELECT (${sql}) IS 1`).pluck().get() === 1;
	const outdated = () =>
		held(`(SELECT present FROM (${SQLITE_PERSON_INVITATION_PRESENT_SQL})) IS 1`) &&
		held(`(SELECT present FROM (${SQLITE_INVITATION_LINK_REVIEW_PRESENT_SQL})) IS 1`) &&
		held(invitationTeamNamesPresent(true)) &&
		// A mix of the two is left as it is.
		!held(`(SELECT present FROM (${SQLITE_INVITATION_LINK_REVIEW_SPACES_PRESENT_SQL})) IS 1`) &&
		!held(`(SELECT present FROM (${SQLITE_INVITATION_TEAM_NAME_SPACES_PRESENT_SQL})) IS 1`);
	if (!outdated()) return;
	db.transaction(() => {
		if (outdated()) db.exec(INVITATION_SPACE_MIGRATION_SQL);
	}).immediate();
}

/** As for the reviews above: only where none of it exists, and nothing is repaired. */
function initializeInvitationTeamNameStorage(db: DatabaseType): void {
	const invitations = db.prepare(SQLITE_PERSON_INVITATION_PRESENT_SQL).pluck();
	const taken = db.prepare(INVITATION_TEAM_NAME_TAKEN_SQL).pluck();
	const installable = () => invitations.get() === 1 && taken.get() === 0;
	if (!installable()) return;
	db.transaction(() => {
		if (installable()) db.exec(INVITATION_TEAM_NAME_SCHEMA_SQL);
	}).immediate();
}

/** Where the name is taken, nothing is added, and every entry is listed as before. */
function initializeKeptAccessStorage(db: DatabaseType): void {
	const taken = db
		.prepare("SELECT count(*) FROM main.sqlite_schema WHERE lower(name) = ? OR lower(tbl_name) = ?")
		.pluck();
	if (taken.get(KEPT_ACCESS, KEPT_ACCESS) !== 0) return;
	db.transaction(() => {
		if (taken.get(KEPT_ACCESS, KEPT_ACCESS) === 0) db.exec(KEPT_ACCESS_SCHEMA_SQL);
	}).immediate();
}

/**
 * The history and the copy of every removal, or neither. Where it can't be installed as written,
 * removals are recorded as before, and whatever reads the history has to refuse.
 */
function initializeTeamMembershipHistory(db: DatabaseType): void {
	const present = db.prepare(TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL).pluck();
	if (present.get() === 1) return;
	const incomplete = new Error("team_membership_history_schema_conflict");
	try {
		db.transaction(() => {
			db.exec(TEAM_MEMBERSHIP_HISTORY_SCHEMA_SQL);
			if (present.get() !== 1) throw incomplete;
			db.exec(TEAM_MEMBERSHIP_HISTORY_BACKFILL_SQL);
		}).immediate();
	} catch (error) {
		// What a taken name or a refused copy raises. A busy or failing disk is neither.
		const { code } = error as { code?: unknown };
		const refused = code === "SQLITE_ERROR" || String(code).startsWith("SQLITE_CONSTRAINT");
		if (error !== incomplete && !refused) throw error;
	}
}

/** The metadata table, and this build's invitation token lookup version, recorded when it is the highest yet. */
function recordInviteTokenLookupVersionSync(db: DatabaseType): void {
	if (db.prepare(COORDINATOR_METADATA_STORAGE_PRESENT_SQL).pluck().get() !== 1)
		db.transaction(() => db.exec(COORDINATOR_METADATA_SCHEMA_SQL)).immediate();
	const seen = db
		.prepare("SELECT value FROM coordinator_metadata WHERE name = ?")
		.pluck()
		.get(LOOKUP_VERSION_SEEN) as number | undefined;
	// A warm start of a current file only reads.
	if (seen !== undefined && seen >= INVITE_TOKEN_LOOKUP_VERSION) return;
	db.prepare(RAISE_METADATA_SQL).run(
		LOOKUP_VERSION_SEEN,
		INVITE_TOKEN_LOOKUP_VERSION,
		new Date().toISOString(),
	);
}

/**
 * Invitations from before token digests get their digest, and join requests
 * that copied a token keep only its digest, so digest lookups and the inviter
 * check of a join approval find them. A current file is only read.
 */
function fillInviteTokenDigestsSync(db: DatabaseType): void {
	const invites = db
		.prepare(`SELECT invite_id, token FROM coordinator_invites WHERE ${INVITES_WITHOUT_DIGEST_SQL}`)
		.all() as Array<{ invite_id: string; token: string }>;
	const requests = db
		.prepare(`SELECT request_id, token FROM coordinator_join_requests WHERE ${PLAINTEXT_TOKEN_SQL}`)
		.all() as Array<{ request_id: string; token: string }>;
	if (invites.length === 0 && requests.length === 0) return;
	const rows = {
		invites: invites.map((row) => [row.invite_id, row.token, tokenDigest(row.token)]),
		requests: requests.map((row) => [
			row.request_id,
			row.token,
			joinRequestStoredToken(tokenDigest(row.token)),
		]),
	};
	db.transaction(() => {
		db.prepare(FILL_INVITE_DIGESTS_SQL).run(JSON.stringify(rows.invites));
		db.prepare(HASH_JOIN_REQUESTS_SQL).run(JSON.stringify(rows.requests));
	}).immediate();
}

/**
 * Invitation token keys from the environment, else from the codemem config file.
 * A configured key always wins. Without one, the database's own key file, which
 * is created on first use when `create` is set. An in-memory database has none.
 */
function sqliteInviteTokenKeys(
	databasePath: string,
	options: { create: boolean },
): InviteTokenKeyInput {
	const env = inviteTokenKeysFromEnv(process.env);
	if (env.current || env.previous) return env;
	const config = readCodememConfigFile();
	const read = (key: string) => (typeof config[key] === "string" ? (config[key] as string) : null);
	const configured = {
		current: read("sync_coordinator_invite_token_key"),
		previous: read("sync_coordinator_invite_token_key_previous"),
	};
	if (configured.current || configured.previous) return configured;
	if (databasePath === ":memory:" || databasePath.startsWith("file::memory:")) return {};
	return { current: readOrCreateInviteTokenKeyFile(databasePath, options) };
}

export function connectCoordinator(
	path?: string,
	options: { existingOnly?: boolean } = {},
): DatabaseType {
	const dbPath = path ?? DEFAULT_COORDINATOR_DB_PATH;
	if (options.existingOnly) {
		const db = new Database(dbPath, { fileMustExist: true });
		db.pragma("foreign_keys = ON");
		db.pragma("busy_timeout = 5000");
		return db;
	}
	mkdirSync(dirname(dbPath), { recursive: true });
	const db = new Database(dbPath);
	db.pragma("foreign_keys = ON");
	db.pragma("busy_timeout = 5000");
	db.pragma("journal_mode = WAL");
	db.pragma("synchronous = NORMAL");
	startCoordinatorSchema(db, initializeSchema);
	return db;
}

function enrollmentRevocationKeyId(publicKey: string): string | null {
	const parsed = parseSshEd25519PublicKeyForRevocation(publicKey);
	if (parsed.kind !== "ed25519") return null;
	return createHash("sha256").update(parsed.blob).digest("hex");
}

/** No auth-schema check per statement; callers gate on their own tables. */
function rawSqliteAuthBackend(db: DatabaseType): AuthLinkBackend {
	const changes = (statement: AuthLinkStatement) =>
		db.prepare(statement.sql).run(...statement.values).changes;
	return {
		checkTemp: true,
		all: async <T>(statement: AuthLinkStatement) =>
			db.prepare(statement.sql).all(...statement.values) as T[],
		first: async <T>(statement: AuthLinkStatement) =>
			(db.prepare(statement.sql).get(...statement.values) as T | undefined) ?? null,
		readBatch: async <T>(statements: AuthLinkStatement[]) =>
			db.transaction(() =>
				statements.map((statement) => db.prepare(statement.sql).all(...statement.values) as T[]),
			)(),
		run: async (statement) => db.transaction(() => changes(statement)).immediate(),
		batch: async (statements) => db.transaction(() => statements.map(changes)).immediate(),
	};
}

/** The atomic batch the ledger operations share. Every batch runs in one immediate transaction. */
function sqliteLedgerBackend(db: () => DatabaseType): DeviceRemovalBackend {
	return {
		all: async (statement) => ({
			results: db()
				.prepare(statement.sql)
				.all(...statement.values),
		}),
		batch: async (statements) =>
			db()
				.transaction(() =>
					statements.map((statement) => {
						const prepared = db().prepare(statement.sql);
						if (statement.read) return { results: prepared.all(...statement.values) };
						return { meta: { changes: prepared.run(...statement.values).changes } };
					}),
				)
				.immediate(),
	};
}

export class BetterSqliteCoordinatorStore implements CoordinatorStore {
	/** The raw backend, without the auth schema wrapper. */
	private readonly schemaBackend: AuthLinkBackend;
	readonly spaceAudiences: SpaceAudienceOperations;
	readonly keptAccess: KeptAccessOperations;
	readonly personInvitations: PersonInvitationOperations;
	readonly personTeamApprovals: PersonTeamApprovalOperations;
	readonly personInvitationReviews: PersonInvitationReviewOperations;
	readonly personSpaceApprovals: PersonSpaceApprovalOperations;
	readonly spaceCoordinatorIds: SpaceCoordinatorIdOperations;
	readonly groupAdoption: GroupAdoptionOperations;
	readonly teamRosters: TeamRosterEditOperations;
	private readonly accountChangeBackend: AuthLinkBackend;
	private readonly accountChangesCapability: AccountChangeOperations;
	readonly path: string;
	readonly db: DatabaseType;
	private readonly authLinks: AuthLinkOperations;
	readonly assertAuthSchemaReady: () => Promise<void>;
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
	private sealStorageSeen = false;

	/**
	 * `inviteTokenKeys` are the invitation token keys. Without them the store reads
	 * `CODEMEM_INVITE_TOKEN_KEY` and `CODEMEM_INVITE_TOKEN_KEY_PREVIOUS` from the
	 * environment, then `sync_coordinator_invite_token_key` and
	 * `sync_coordinator_invite_token_key_previous` from the codemem config file.
	 * With none of them, it uses the key in the file next to the database, which
	 * it creates on first use unless the store opens an existing file only.
	 */
	constructor(
		path?: string,
		options: CoordinatorAuthLinkOptions & {
			existingOnly?: boolean;
			inviteTokenKeys?: InviteTokenKeyInput;
		} = {},
	) {
		this.path = path ?? DEFAULT_COORDINATOR_DB_PATH;
		this.db = connectCoordinator(this.path, options);
		const ledgerBackend = sqliteLedgerBackend(() => this.db);
		const layout = { checkTemp: true } as const;
		const clock = options.authClock;
		this.deviceRevocations = new DeviceRevocationOperations(ledgerBackend, clock, layout);
		this.deviceRemovals = new DeviceRemovalOperations(ledgerBackend, options.authClock);
		this.sourceAttachments = new SourceAttachmentOperations(ledgerBackend, { checkTemp: true });
		this.teamMemberRemovals = new TeamMemberRemovalOperations(ledgerBackend, options.authClock, {
			checkTemp: true,
			invitations: removalInvitationOperations(ledgerBackend, { checkTemp: true }),
		});
		this.teamGroupBindings = new TeamGroupBindingOperations(ledgerBackend, options.authClock);
		this.inviteRevocations = new InviteRevocationOperations(ledgerBackend, options.authClock);
		const rawAuthBackend = rawSqliteAuthBackend(this.db);
		this.assertAuthSchemaReady = () => assertCoordinatorAuthSchema(rawAuthBackend);
		this.schemaBackend = rawAuthBackend;
		this.spaceAudiences = spaceAudienceOperations(rawAuthBackend, { checkTemp: true });
		this.keptAccess = keptAccessOperations(rawAuthBackend, { checkTemp: true });
		this.spaceCoordinatorIds = spaceCoordinatorIdOperations(rawAuthBackend, { checkTemp: true });
		this.groupAdoption = groupAdoptionOperations(rawAuthBackend, { checkTemp: true });
		this.teamRosters = teamRosterEditOperations(rawAuthBackend, { checkTemp: true });
		const inviteTokenKeys = options.inviteTokenKeys;
		const tokenKeys = () =>
			inviteTokenKeys ?? sqliteInviteTokenKeys(this.path, { create: !options.existingOnly });
		this.personInvitations = new PersonInvitationOperations(ledgerBackend, tokenKeys, layout);
		this.personTeamApprovals = personTeamApprovalOperations(
			rawAuthBackend,
			this.personInvitations,
			{ checkTemp: true },
		);
		this.personSpaceApprovals = personSpaceApprovalOperations(
			rawAuthBackend,
			this.personInvitations,
			{ checkTemp: true },
		);
		this.personInvitationReviews = personInvitationReviewOperations(rawAuthBackend, this, layout);
		this.inviteTokens = new InviteTokenStorage(rawAuthBackend, tokenKeys, tokenDigest);
		const authBackend = withCoordinatorAuthSchema(rawAuthBackend);
		this.accountChangeBackend = withCoordinatorAuthSchema(rawAuthBackend, { connections: true });
		this.accountChangesCapability = new AccountChangeOperations(
			this.accountChangeBackend,
			options.authClock,
		);
		this.authLinks = new AuthLinkOperations(authBackend, clock, undefined, layout);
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
	 * Whether writers can store key IDs and removal sequences. A file opened only as
	 * existing may predate that storage; once seen, it never goes away.
	 */
	private hasRemovalSchema(): boolean {
		if (!this.removalSchemaSeen) this.removalSchemaSeen = hasDeviceRemovalSchemaSync(this.db);
		return this.removalSchemaSeen;
	}
	/**
	 * How an enrollment writer stores the key ID of `publicKey`: the SQL fragments
	 * and their one bound value, or nothing on a file without the column.
	 */
	private storedKeyIdWrite(publicKey: string): { sql: RemovalColumnSql; values: string[] } {
		const ready = this.hasRemovalSchema();
		return {
			sql: enrollmentKeyIdSql(ready),
			values: ready ? [enrollmentKeyIdColumn(enrollmentRevocationKeyId(publicKey))] : [],
		};
	}
	/** ADR 0005 Section 8 rebind storage; null before its tables exist. */
	readDeviceRebindBackend(): Promise<AuthLinkBackend | null> {
		return readDeviceRebindBackend(this.schemaBackend);
	}
	/** For a first-time person's second sign-in and joining. */
	firstTimeInvitationStorage(): FirstTimeInvitationStorage {
		const { accountChangeBackend: backend, personInvitations: invitations } = this;
		return { backend, invitations, options: { checkTemp: true } };
	}
	readDeviceRejoinBackend(): Promise<AuthLinkBackend | null> {
		return readDeviceRejoinBackend(this.schemaBackend);
	}
	/** Headless account-linking storage; null unless both of its tables exist. */
	readHeadlessLinkBackend(): Promise<AuthLinkBackend | null> {
		return readHeadlessLinkBackend(this.schemaBackend);
	}
	/** Explicit capability: legacy V2 remains usable without enabling management. */
	async getAccountChanges(): Promise<AccountChangeOperations> {
		await this.accountChangeBackend.first({ sql: "SELECT 1", values: [] });
		return this.accountChangesCapability;
	}
	readAccountConnectionSchemaState(): Promise<ConnectionSchemaState> {
		return readConnectionSchemaState(this.schemaBackend);
	}
	/** One fresh startup lookup; returned operations still check every SQL entry. */
	async readAccountChangeCapability(): Promise<AccountChangeOperations | null> {
		const state = await this.readAccountConnectionSchemaState();
		if (state === "upgrade_required") throw new CoordinatorAuthSchemaUpgradeRequiredError();
		return state === "ready" ? this.accountChangesCapability : null;
	}
	async readAuthBrowserTransactionPurpose(
		input: CoordinatorAuthBrowserTransactionConsumeInput,
		config: CoordinatorAuthBrowserConfig,
	) {
		return this.authBrowserTransactions.readAuthBrowserTransactionPurpose(input, config);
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
				all: async <T>({ sql, values }: AuthLinkStatement) =>
					this.db.prepare(sql).all(...values) as T[],
			}),
		).readResolvedAccountOwnerStatus(...args);
	}
	private ownerResolutionReviews(): OwnerResolutionReviewOperations {
		return new OwnerResolutionReviewOperations(
			requireReadBatch({
				...this.schemaBackend,
				all: async <T>({ sql, values }: AuthLinkStatement) =>
					this.db.prepare(sql).all(...values) as T[],
				run: async ({ sql, values }: AuthLinkStatement) =>
					this.db.prepare(sql).run(...values).changes,
				batch: async (statements: AuthLinkStatement[]) =>
					this.db
						.transaction(() =>
							statements.map(({ sql, values }) => {
								const statement = this.db.prepare(sql);
								if (statement.reader) {
									statement.all(...values);
									return 0;
								}
								return statement.run(...values).changes;
							}),
						)
						.immediate(),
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

	private enrollDeviceSync(
		groupId: string,
		opts: CoordinatorEnrollDeviceInput,
		options?: { checkRemoval?: true; inviteId?: string; lifted?: boolean },
	): void {
		const { deviceId, publicKey, fingerprint, identityId, displayName } = captureLegacyEnrollment(
			groupId,
			opts,
		);
		try {
			const currentPublicKey = captureLegacyEnrollmentPublicKey(
				this.db
					.prepare("SELECT public_key FROM enrolled_devices WHERE group_id = ? AND device_id = ?")
					.get(groupId, deviceId) ?? null,
			);
			const keyId = enrollmentRevocationKeyId(publicKey);
			const currentKeyId =
				currentPublicKey === null ? null : enrollmentRevocationKeyId(currentPublicKey);
			const enrollment = {
				groupId,
				deviceId,
				publicKey,
				fingerprint,
				identityId: identityId ?? null,
				displayName: displayName ?? null,
				createdAt: nowISO(),
				keyId,
				currentPublicKey,
				currentKeyId,
				storeKeyId: this.hasRemovalSchema(),
				checkRemoval: options?.checkRemoval === true,
				inviteId: options?.inviteId,
			};
			assertRestoresNoAccess(
				this.db,
				groupsRestoringDevice({ groupIds: [groupId], deviceId, publicKey }),
			);
			const writes = legacyEnrollmentWriteStatements(enrollment);
			// The caller's immediate transaction rolls a first statement back when a later one,
			// or the completion assertion, fails.
			const changes: number[] = [];
			for (const { sql, values, assertion } of writes) {
				const statement = this.db.prepare(sql);
				if (assertion) statement.get(...values);
				else changes.push(legacyDeviceWriteChanges({ meta: statement.run(...values) }));
			}
			if (legacyEnrollmentWritten(changes)) return;
			const denial = legacyEnrollmentDenialStatement(enrollment);
			const code = legacyDeviceDenial(this.db.prepare(denial.sql).get(...denial.values));
			throw new Error(
				options?.lifted && code === "invite_identity_conflict" ? "device_removed" : code,
			);
		} catch (error) {
			legacyDeviceAuthorizationFailure(error);
		}
	}

	async close(): Promise<void> {
		this.db.close();
	}

	async issueIdentityGroupGrantFromControllerAttestation(
		input: CoordinatorIdentityGroupGrantIssueInput,
	): Promise<CoordinatorIdentityGroupGrantIssueResult> {
		const captured = captureIdentityGroupGrantInput(input, ["coordinatorId", "attestationId"]);
		if (!captured) return { kind: "rejected", error: "invalid_grant_input" };
		try {
			return this.db
				.transaction((): CoordinatorIdentityGroupGrantIssueResult => {
					const source = this.db
						.prepare(IDENTITY_GROUP_GRANT_SOURCE_SQL)
						.get(captured.coordinatorId, captured.attestationId) as
						| CoordinatorEnrollment
						| undefined;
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
						enrollmentRevocationKeyId(source.public_key),
					];
					const grant = this.db
						.prepare(IDENTITY_GROUP_GRANT_INSERT_SQL)
						.get(nowISO(), ...authority) as CoordinatorIdentityGroupGrant | undefined;
					if (grant) return { kind: "created", grant };
					const existing = this.db.prepare(IDENTITY_GROUP_GRANT_RETRY_SQL).get(...authority) as
						| CoordinatorIdentityGroupGrant
						| undefined;
					if (existing) return { kind: "existing", grant: existing };
					return { kind: "rejected", error: "grant_authority_unavailable" };
				})
				.immediate();
		} catch {
			throw new Error("identity_group_grant_write_incomplete");
		}
	}

	async listIdentityGroupGrantRevisions(
		input: CoordinatorIdentityGroupGrantScope,
	): Promise<CoordinatorIdentityGroupGrant[]> {
		const captured = captureIdentityGroupGrantInput(input, ["coordinatorId", "identityId"]);
		if (!captured) throw new Error("invalid_grant_input");
		return this.db
			.prepare(IDENTITY_GROUP_GRANT_LIST_SQL)
			.all(captured.coordinatorId, captured.identityId) as CoordinatorIdentityGroupGrant[];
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
		return (
			this.db
				.prepare(IDENTITY_GROUP_GRANT_REVOKE_SQL)
				.run(
					nowISO(),
					captured.coordinatorId,
					captured.identityId,
					captured.groupId,
					captured.expectedRevision,
				).changes > 0
		);
	}

	async createAuthControllerAttestation(
		input: CoordinatorAuthControllerReviewInput,
	): Promise<CoordinatorAuthControllerCreateResult> {
		const review = captureAuthControllerReview(input);
		if (!review) return { kind: "rejected", error: "invalid_review_input" };
		const conflict = this.db
			.prepare(AUTH_CONTROLLER_CONFLICT_SQL)
			.get(...authControllerConflictValues(review)) as
			| CoordinatorAuthControllerAttestation
			| undefined;
		const hasConflict = conflict !== undefined;
		const consistency = hasConflict ? null : await this.readAuthControllerConsistency(review);
		if (!hasConflict && !consistency) return authControllerUnavailableResult(review);
		let retryAfterPinChange = false;
		const result = this.db
			.transaction((): CoordinatorAuthControllerCreateResult => {
				const source = this.db
					.prepare(AUTH_CONTROLLER_ENROLLMENT_SQL)
					.get(review.groupId, review.deviceId) as CoordinatorEnrollment | undefined;
				if (!source) return authControllerUnavailableResult(review);
				const authority = authControllerAuthorityValues(
					source,
					enrollmentRevocationKeyId(source.public_key),
				);
				if (hasConflict) return this.resolveAuthControllerRetrySync(review, authority);
				try {
					const inserted = this.insertAuthControllerAttestationSync(review, authority, consistency);
					if (inserted === 0) {
						retryAfterPinChange = true;
						return authControllerUnavailableResult(review);
					}
				} catch (error) {
					if (!isAuthControllerUniqueError(error)) throw error;
					return this.resolveAuthControllerRetrySync(review, authority);
				}
				const attestation = this.getActiveAuthControllerAttestationSync(
					review.coordinatorId,
					review.attestationId,
					authority,
				);
				if (!attestation) throw new Error("auth_controller_persistence_incomplete");
				return { kind: "created", attestation };
			})
			.immediate();
		if (!retryAfterPinChange) return result;
		return this.retryAuthControllerAfterPinChange(review);
	}

	/**
	 * The guards replace the retained-ownership pin, and the snapshot decision the stages
	 * the old insert carried. Either failing left that insert empty. Building the reads first
	 * keeps the old order of a missing owner key's error.
	 */
	private insertAuthControllerAttestationSync(
		review: CoordinatorAuthControllerReviewInput,
		authority: (string | null)[],
		consistency: NegativeOwnerGuards | null,
	): number {
		const reads = controllerReviewReads(review, authority);
		if (!this.authGuardsHold(consistency?.guards)) return 0;
		if (!decideControllerReviewSync(this.allRows, review, reads)) return 0;
		return this.runStatement(controllerInsertStatement(review, nowISO(), authority));
	}

	private async retryAuthControllerAfterPinChange(
		review: CoordinatorAuthControllerReviewInput,
	): Promise<CoordinatorAuthControllerCreateResult> {
		// The winner changes the evidence pin. Recapture without accepting new conflicts.
		const retryConsistency = await this.readAuthControllerConsistency(review);
		if (!retryConsistency) return authControllerUnavailableResult(review);
		return this.db
			.transaction((): CoordinatorAuthControllerCreateResult => {
				if (!this.authGuardsHold(retryConsistency.guards))
					return authControllerUnavailableResult(review);
				const source = this.db
					.prepare(AUTH_CONTROLLER_ENROLLMENT_SQL)
					.get(review.groupId, review.deviceId) as CoordinatorEnrollment | undefined;
				if (!source) return authControllerUnavailableResult(review);
				return this.resolveAuthControllerRetrySync(
					review,
					authControllerAuthorityValues(source, enrollmentRevocationKeyId(source.public_key)),
				);
			})
			.immediate();
	}

	/** Rows of a read-set read, run directly inside the open transaction. */
	private readonly allRows = (read: AuthLinkStatement) =>
		this.db.prepare(read.sql).all(...read.values) as { row: string }[];

	private runStatement(statement: AuthLinkStatement): number {
		return this.db.prepare(statement.sql).run(...statement.values).changes;
	}

	/** Runs read-set guards inside the open transaction. False when one no longer holds. */
	private authGuardsHold(guards: AuthLinkStatement[] | undefined): boolean {
		if (!guards) return false;
		try {
			for (const guard of guards) this.db.prepare(guard.sql).get(...guard.values);
			return true;
		} catch (error) {
			if (isSnapshotChanged(error)) return false;
			throw error;
		}
	}

	private readAuthControllerConsistency(review: CoordinatorAuthControllerReviewInput) {
		return readNegativeOwnerConsistency(
			{
				first: async <T>({ sql, values }: AuthLinkStatement) =>
					(this.db.prepare(sql).get(...values) as T | undefined) ?? null,
				all: async <T>({ sql, values }: AuthLinkStatement) =>
					this.db.prepare(sql).all(...values) as T[],
			},
			{
				...review,
				ownerIdentityId: review.identityId,
				enrollment: { groupId: review.groupId },
				verifiedHistory: review.verifiedSnapshot?.legacyHistory,
			},
		);
	}

	private resolveAuthControllerRetrySync(
		input: CoordinatorAuthControllerReviewInput,
		authority: (string | null)[],
	): CoordinatorAuthControllerCreateResult {
		const eligible = controllerEligibleStatement(input, authority);
		if (
			!decideControllerReviewSync(this.allRows, input, controllerReviewReads(input, authority)) ||
			!this.db.prepare(eligible.sql).get(...eligible.values)
		)
			return {
				kind: "rejected",
				error: input.verifiedSnapshot ? "review_stale" : "enrollment_mismatch",
			};
		const row = this.db
			.prepare(AUTH_CONTROLLER_CONFLICT_SQL)
			.get(...authControllerConflictValues(input)) as
			| CoordinatorAuthControllerAttestation
			| undefined;
		const result = authControllerRetryResult(input, row ?? null);
		if (result.kind === "rejected") return result;
		const active = this.getActiveAuthControllerAttestationSync(
			input.coordinatorId,
			input.attestationId,
			authority,
		);
		if (!active) return { kind: "rejected", error: "enrollment_mismatch" };
		return { kind: "existing", attestation: active };
	}

	private getActiveAuthControllerAttestationSync(
		coordinatorId: string,
		attestationId: string,
		authority?: (string | null)[],
	): CoordinatorAuthControllerAttestation | null {
		if (!authority) {
			const source = this.db
				.prepare(AUTH_CONTROLLER_CURRENT_ENROLLMENT_SQL)
				.get(coordinatorId, attestationId) as CoordinatorEnrollment | undefined;
			if (!source) return null;
			authority = authControllerAuthorityValues(
				source,
				enrollmentRevocationKeyId(source.public_key),
			);
		}
		return (
			(this.db
				.prepare(AUTH_CONTROLLER_ACTIVE_SQL)
				.get(coordinatorId, attestationId, ...authority) as
				| CoordinatorAuthControllerAttestation
				| undefined) ?? null
		);
	}

	async getActiveAuthControllerAttestation(
		coordinatorId: string,
		attestationId: string,
	): Promise<CoordinatorAuthControllerAttestation | null> {
		if (!isAuthControllerId(coordinatorId) || !isAuthControllerId(attestationId)) return null;
		return this.getActiveAuthControllerAttestationSync(coordinatorId, attestationId);
	}

	async readAuthControllerAttestationForSnapshot(
		input: CoordinatorAuthControllerReviewInput,
	): Promise<CoordinatorAuthControllerAttestation | null> {
		const review = captureAuthControllerReview(input);
		if (!review?.verifiedSnapshot?.accountOwnerTarget) return null;
		const source = this.db
			.prepare(AUTH_CONTROLLER_ENROLLMENT_SQL)
			.get(review.groupId, review.deviceId) as CoordinatorEnrollment | undefined;
		if (!source) return null;
		const authority = authControllerAuthorityValues(
			source,
			enrollmentRevocationKeyId(source.public_key),
		);
		// One transaction keeps the snapshot reads and the active row consistent.
		return this.db.transaction((): CoordinatorAuthControllerAttestation | null => {
			const reads = controllerReviewReads(review, authority);
			if (!decideControllerReviewSync(this.allRows, review, reads)) return null;
			const active = controllerActiveStatement(review, authority);
			return (
				(this.db.prepare(active.sql).get(...active.values) as
					| CoordinatorAuthControllerAttestation
					| undefined) ?? null
			);
		})();
	}

	async hasAuthControllerSubjectOwnerConflict(
		input: CoordinatorAuthControllerSubjectOwnerInput,
	): Promise<boolean> {
		return !!this.db
			.prepare(AUTH_CONTROLLER_SUBJECT_OWNER_CONFLICT_SQL)
			.get(...authControllerSubjectOwnerConflictValues(input));
	}

	async revokeAuthControllerAttestation(
		coordinatorId: string,
		attestationId: string,
	): Promise<boolean> {
		if (!isAuthControllerId(coordinatorId) || !isAuthControllerId(attestationId)) return false;
		return (
			this.db.prepare(AUTH_CONTROLLER_REVOKE_SQL).run(nowISO(), coordinatorId, attestationId)
				.changes > 0
		);
	}

	async createGroup(groupId: string, displayName?: string | null): Promise<void> {
		this.db
			.prepare(
				"INSERT OR IGNORE INTO groups(group_id, display_name, archived_at, created_at) VALUES (?, ?, NULL, ?)",
			)
			.run(groupId, displayName ?? null, nowISO());
	}

	async getGroup(groupId: string): Promise<CoordinatorGroup | null> {
		const row = this.db
			.prepare(
				"SELECT group_id, display_name, archived_at, created_at FROM groups WHERE group_id = ?",
			)
			.get(groupId);
		return row ? rowToRecord<CoordinatorGroup>(row) : null;
	}

	async listGroups(includeArchived = false): Promise<CoordinatorGroup[]> {
		const where = includeArchived ? "" : "WHERE archived_at IS NULL";
		return this.db
			.prepare(
				`SELECT group_id, display_name, archived_at, created_at FROM groups ${where} ORDER BY created_at ASC`,
			)
			.all()
			.map((row) => rowToRecord<CoordinatorGroup>(row));
	}

	async renameGroup(groupId: string, displayName: string): Promise<boolean> {
		const result = this.db
			.prepare("UPDATE groups SET display_name = ? WHERE group_id = ?")
			.run(displayName, groupId);
		return result.changes > 0;
	}

	async archiveGroup(groupId: string, archivedAt = nowISO()): Promise<boolean> {
		return (
			this.db
				.prepare("UPDATE groups SET archived_at = ? WHERE group_id = ? AND archived_at IS NULL")
				.run(archivedAt, groupId).changes > 0
		);
	}

	async unarchiveGroup(groupId: string): Promise<boolean> {
		return this.db
			.transaction(() => {
				const restored = this.db
					.prepare(
						"UPDATE groups SET archived_at = NULL WHERE group_id = ? AND archived_at IS NOT NULL",
					)
					.run(groupId);
				if (restored.changes === 0) return false;
				assertRestoresNoAccess(this.db, groupsRestoringGroup(groupId));
				return true;
			})
			.immediate();
	}

	async enrollDevice(
		groupId: string,
		opts: CoordinatorEnrollDeviceInput,
		invitation?: { inviteId: string },
	): Promise<void> {
		const input = captureLegacyEnrollment(groupId, opts);
		try {
			this.db
				.transaction(() =>
					this.enrollDeviceSync(groupId, input, {
						checkRemoval: true,
						inviteId: invitation?.inviteId,
					}),
				)
				.immediate();
		} catch (error) {
			legacyDeviceAuthorizationFailure(error);
		}
	}

	async listEnrolledDevices(
		groupId: string,
		includeDisabled = false,
	): Promise<CoordinatorEnrollment[]> {
		const where = includeDisabled ? "" : "AND enrolled_devices.enabled = 1";
		return withEnrollmentOwnership(
			this.db
				.prepare(`SELECT ${ENROLLMENT_PRESENCE_COLUMNS}, ${ENROLLMENT_OWNERSHIP_COLUMNS}
				 FROM enrolled_devices
				 LEFT JOIN presence_records
				   ON presence_records.group_id = enrolled_devices.group_id
				  AND presence_records.device_id = enrolled_devices.device_id
				 WHERE enrolled_devices.group_id = ? ${where}
				   AND ${usableDeviceIdSql("enrolled_devices.device_id")}
				 ORDER BY enrolled_devices.created_at ASC, enrolled_devices.device_id ASC`)
				.all(groupId)
				.map(rowToEnrollmentWithPresence),
		);
	}

	async getEnrollment(
		groupId: string,
		deviceId: string,
		includeDisabled = false,
	): Promise<CoordinatorEnrollment | null> {
		const enabledClause = includeDisabled ? "" : "AND enabled = 1";
		const row = this.db
			.prepare(`SELECT ${ENROLLMENT_COLUMNS}
				 FROM enrolled_devices
				 WHERE group_id = ? AND device_id = ? ${enabledClause}`)
			.get(groupId, deviceId);
		return row ? rowToRecord<CoordinatorEnrollment>(row) : null;
	}

	async renameDevice(groupId: string, deviceId: string, displayName: string): Promise<boolean> {
		return (
			this.db
				.prepare(`UPDATE enrolled_devices SET display_name = ?
				 WHERE group_id = ? AND device_id = ?`)
				.run(displayName, groupId, deviceId).changes > 0
		);
	}

	async setDeviceEnabled(groupId: string, deviceId: string, enabled: boolean): Promise<boolean> {
		assertLegacyDeviceScope(groupId, deviceId);
		if (typeof enabled !== "boolean") throw new Error("invalid_input");
		if (enabled) {
			const { on, wasOff } = await this.turnDeviceOn(groupId, deviceId);
			const event = { event: "device_enabled", deviceId, groupIds: [groupId] } as const;
			if (on && wasOff) await grantAccessAfterEvent(this.schemaBackend, event);
			return on;
		}
		return (
			this.db
				.prepare(`UPDATE enrolled_devices SET enabled = ?
				 WHERE group_id = ? AND device_id = ?`)
				.run(0, groupId, deviceId).changes > 0
		);
	}

	/** Also says whether the device was off, because turning it on again changes nothing. */
	private async turnDeviceOn(
		groupId: string,
		deviceId: string,
	): Promise<{ on: boolean; wasOff: boolean }> {
		try {
			const backend = requireReadBatch(this.schemaBackend);
			const checked = await adoptedTurnOnGuards(backend, { groupId, deviceId });
			return this.db
				.transaction(() => {
					const row = this.db
						.prepare(
							"SELECT public_key, enabled FROM enrolled_devices WHERE group_id = ? AND device_id = ?",
						)
						.get(groupId, deviceId) as { enabled: number } | undefined;
					const wasOff = row?.enabled === 0;
					const publicKey = captureLegacyEnrollmentPublicKey(row ?? null);
					const input = {
						groupId,
						deviceId,
						publicKey,
						keyId: publicKey === null ? null : enrollmentRevocationKeyId(publicKey),
						storeKeyId: this.hasRemovalSchema(),
					};
					if (publicKey !== null) {
						assertMayTurnOn(
							this.db,
							checked,
							groupsRestoringDevice({ groupIds: [groupId], deviceId, publicKey }),
						);
						const raise = enableMembershipEpochStatement(input, nowISO());
						this.db.prepare(raise.sql).run(...raise.values);
						const write = legacyEnableWriteStatement(input);
						const result = this.db.prepare(write.sql).run(...write.values);
						if (legacyDeviceWriteChanges({ meta: result }) === 1) return { on: true, wasOff };
					} else if (!input.storeKeyId) return { on: false, wasOff };
					const denial = legacyEnableDenialStatement(input);
					const on = legacyEnableDenied(this.db.prepare(denial.sql).get(...denial.values));
					return { on, wasOff };
				})
				.immediate();
		} catch (error) {
			legacyDeviceAuthorizationFailure(error);
		}
	}

	/**
	 * Records the removal: the tombstone, then the enrollment and its presence and
	 * reciprocal approval rows, in one immediate transaction. It throws
	 * `device_removal_unavailable`, and deletes nothing, while removal storage or
	 * an enrollment trigger is missing or any enrollment has no key ID.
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

	async recordNonce(deviceId: string, nonce: string, createdAt: string): Promise<boolean> {
		try {
			this.db
				.prepare("INSERT INTO request_nonces(device_id, nonce, created_at) VALUES (?, ?, ?)")
				.run(deviceId, nonce, createdAt);
			return true;
		} catch {
			return false;
		}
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

	async cleanupNonces(cutoff: string): Promise<void> {
		this.db.prepare("DELETE FROM request_nonces WHERE created_at < ?").run(cutoff);
	}

	/** Inserts an invitation. The first Team invitation for a Team ID also binds the ID to this group. */
	private async insertInvite(
		values: Array<string | number | null>,
		metadata: { inviteKind: string; policyTeamId: string | null },
		groupId: string,
	): Promise<void> {
		const insertSql = inviteInsertSql(this.hasRemovalSchema());
		if (metadata.inviteKind !== "team_member" || !metadata.policyTeamId) {
			this.db.prepare(insertSql).run(...values);
			return;
		}
		await this.teamGroupBindings.insertTeamInvite({
			insertSql,
			values,
			teamId: metadata.policyTeamId,
			groupId,
		});
	}

	async createInvite(opts: CoordinatorCreateInviteInput): Promise<CoordinatorInvite> {
		const now = nowISO();
		// Normalize to canonical UTC ISO so the lexicographic `expires_at > ?`
		// comparison in getInviteByToken is sound.
		const expiresAt = normalizeInviteExpiresAt(opts.expiresAt);
		const inviteId = tokenUrlSafe(12);
		const token = tokenUrlSafe(24);
		const digest = tokenDigest(token);
		// Refuses before any write when there is no key or no sealed token storage.
		const sealed = await this.inviteTokens.seal(token, inviteId);
		const group = await this.getGroup(opts.groupId);
		const operationId = clean(opts.operationId);
		const reviewedProjectSetDigest = clean(opts.reviewedProjectSetDigest);
		const metadata = await normalizeCoordinatorInviteMetadata(opts);
		const assignedIdentityId =
			metadata.inviteKind === "team_member" ? `identity:${tokenUrlSafe(18)}` : null;
		if (Boolean(operationId) !== Boolean(reviewedProjectSetDigest)) {
			throw new Error("operationId and reviewedProjectSetDigest must be provided together.");
		}
		const readOperationInvite = (): CoordinatorInvite | null => {
			if (!operationId) return null;
			const existing = this.db
				.prepare(`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE operation_id = ?`)
				.get(operationId) as CoordinatorInvite | undefined;
			if (!existing) return null;
			// Project bearer tokens remain retrievable only until first consume so an
			// interrupted create can return the same invite. Consume replaces the
			// plaintext with a non-secret marker; later create retries must not emit it.
			if (existing.consumed_at) throw new Error("invite_already_bound");
			if (
				existing.group_id !== opts.groupId ||
				existing.policy !== opts.policy ||
				existing.invite_kind !== metadata.inviteKind ||
				existing.reviewed_project_set_digest !== reviewedProjectSetDigest ||
				existing.inviter_actor_id !== clean(opts.inviterActorId) ||
				existing.inviter_display_name !== clean(opts.inviterDisplayName) ||
				existing.inviter_device_id !== clean(opts.inviterDeviceId) ||
				existing.pending_person_id !== clean(opts.pendingPersonId) ||
				existing.project_summaries_json !==
					(opts.projectSummaries ? JSON.stringify(opts.projectSummaries) : null) ||
				existing.project_intent_json !==
					(opts.projectIntent ? JSON.stringify(opts.projectIntent) : null) ||
				existing.policy_team_id !== metadata.policyTeamId ||
				existing.target_identity_id !== metadata.targetIdentityId ||
				existing.reviewed_preview_digest !== metadata.reviewedPreviewDigest ||
				existing.reviewed_intent_json !== metadata.reviewedIntentJson
			) {
				throw new Error("invite_operation_intent_conflict");
			}
			return existing;
		};
		const renewal = inviteRenewal(
			{ token, digest, expiresAt, now },
			opts.createdBy,
			group?.display_name,
		);
		// Returns the invitation's bearer token, renewing it first when it is revoked or expired.
		const renewOperationInvite = (existing: CoordinatorInvite) =>
			this.inviteTokens.renewOperationInvite(existing, renewal, async () => readOperationInvite());
		if (operationId) {
			const existing = readOperationInvite();
			if (existing) return renewOperationInvite(existing);
		}
		try {
			const values = [
				inviteId,
				opts.groupId,
				sealed.stored,
				opts.policy,
				expiresAt,
				now,
				opts.createdBy ?? null,
				group?.display_name ?? null,
				operationId,
				reviewedProjectSetDigest,
				digest,
				clean(opts.inviterActorId),
				clean(opts.inviterDisplayName),
				clean(opts.inviterDeviceId),
				clean(opts.pendingPersonId),
				opts.projectSummaries ? JSON.stringify(opts.projectSummaries) : null,
				opts.projectIntent ? JSON.stringify(opts.projectIntent) : null,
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
			await this.insertInvite(values, metadata, opts.groupId);
		} catch (error) {
			if (operationId) {
				const existing = readOperationInvite();
				if (existing) return renewOperationInvite(existing);
			}
			throw error;
		}
		const row = this.db
			.prepare(`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE invite_id = ?`)
			.get(inviteId);
		return { ...rowToRecord<CoordinatorInvite>(row), token };
	}

	async getInviteByOperationId(
		groupId: string,
		operationId: string,
	): Promise<CoordinatorInvite | null> {
		const row = this.db
			.prepare(`SELECT ${INVITE_COLUMNS}
				 FROM coordinator_invites WHERE group_id = ? AND operation_id = ?`)
			.get(groupId, operationId);
		return row ? rowToRecord<CoordinatorInvite>(row) : null;
	}

	/**
	 * The invitation with this token digest. A presented token is matched by its
	 * digest only, and a miss writes nothing. Rows from before token digests get
	 * theirs when the store opens its file.
	 */
	private async inviteByDigest(
		token: string,
		condition = "",
		values: unknown[] = [],
	): Promise<CoordinatorInvite | null> {
		const read = () =>
			this.db
				.prepare(
					`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE token_digest = ?${condition}`,
				)
				.get(tokenDigest(token), ...values);
		const row = read() as CoordinatorInvite | undefined;
		return row ? rowToRecord<CoordinatorInvite>(row) : null;
	}

	async getInviteByToken(token: string): Promise<CoordinatorInvite | null> {
		return this.inviteByDigest(token, " AND revoked_at IS NULL AND expires_at > ?", [
			new Date().toISOString(),
		]);
	}

	async getInviteByTokenForInspection(token: string): Promise<CoordinatorInvite | null> {
		return this.inviteByDigest(token);
	}

	async fillInviteTokenDigests(limit: number): Promise<InviteTokenDigestProgress> {
		return this.inviteTokens.fillDigests(limit, new Date().toISOString());
	}

	/** Recorded when the store opens its file; this reports whether that record exists. */
	async recordInviteTokenLookupVersion(): Promise<boolean> {
		return this.inviteTokens.recordLookupVersion(new Date().toISOString());
	}

	async inviteTokenLookupFence(): Promise<InviteTokenLookupFence> {
		return this.inviteTokens.lookupFence();
	}

	async raiseInviteTokenLookupFloor(version: number): Promise<InviteTokenLookupFence> {
		return this.inviteTokens.raiseLookupFloor(version, new Date().toISOString());
	}

	/**
	 * Checks, before an operator records the lookup floor, that this coordinator
	 * can seal: its configured key is valid, or its key file exists or can be
	 * created. Throws the refusal that sealing would otherwise hit later.
	 */
	async prepareInviteTokenKey(): Promise<void> {
		await this.inviteTokens.prepareSealingKey();
	}

	async inviteLinkToken(invite: CoordinatorInvite): Promise<string | null> {
		return this.inviteTokens.linkToken(invite);
	}

	async sealStoredInviteTokens(limit: number): Promise<InviteTokenSealProgress> {
		return this.inviteTokens.sealStoredTokens(limit);
	}

	async inspectRecipientInvite(
		opts: CoordinatorInspectRecipientInviteInput,
	): Promise<CoordinatorRecipientInviteInspection | null> {
		const invite = await this.getInviteByTokenForInspection(opts.token);
		if (!invite) return null;
		const inspection = await inspectInvite(invite);
		if (!inspection) return null;
		if (invite.revoked_at) throw new Error("invite_invalid");
		if (
			!invite.consumed_at &&
			new Date(invite.expires_at) <= new Date(normalizeInviteExpiresAt(opts.now))
		) {
			throw new Error("invite_expired");
		}
		const group = await this.getGroup(invite.group_id);
		if (!group) throw new Error("group_not_found");
		if (group.archived_at) throw new Error("group_archived");
		return inspection;
	}

	private validateRecipientInviteParticipants(
		invite: CoordinatorInvite,
		opts: Pick<
			CoordinatorConsumeRecipientInviteInput,
			"deviceId" | "publicKey" | "fingerprint" | "identityId"
		>,
	): (string | null)[] {
		const existingEnrollment = this.db
			.prepare(`SELECT ${ENROLLMENT_COLUMNS}
				FROM enrolled_devices WHERE group_id = ? AND device_id = ?`)
			.get(invite.group_id, opts.deviceId) as CoordinatorEnrollment | undefined;
		if (
			existingEnrollment &&
			(existingEnrollment.public_key !== opts.publicKey ||
				existingEnrollment.fingerprint !== opts.fingerprint ||
				(existingEnrollment.identity_id !== null &&
					existingEnrollment.identity_id !== opts.identityId))
		)
			throw new Error("invite_identity_conflict");
		// The immediate transaction keeps both participants unchanged through grant recovery.
		const inviterEnrollment = invite.inviter_device_id
			? (this.db
					.prepare(`SELECT ${ENROLLMENT_COLUMNS} FROM enrolled_devices
				WHERE group_id = ? AND device_id = ?`)
					.get(invite.group_id, invite.inviter_device_id) as CoordinatorEnrollment | undefined)
			: undefined;
		const subjects = [
			opts.deviceId,
			enrollmentRevocationKeyId(opts.publicKey),
			invite.inviter_device_id ?? null,
			inviterEnrollment ? enrollmentRevocationKeyId(inviterEnrollment.public_key) : null,
		];
		const revoked = this.db
			.prepare(`SELECT 1 WHERE ${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL}
				OR ${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL}`)
			.get(...subjects);
		if (revoked) throw new Error("device_revoked");
		return subjects;
	}

	private getRecipientInviteById(inviteId: string): CoordinatorInvite {
		return this.db
			.prepare(`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE invite_id = ?`)
			.get(inviteId) as CoordinatorInvite;
	}

	private getRecipientInviteBootstrapGrant(grantId: string): CoordinatorBootstrapGrant | null {
		const row = this.db
			.prepare(`SELECT grant_id, group_id, seed_device_id, worker_device_id,
			expires_at, created_at, created_by, revoked_at FROM coordinator_bootstrap_grants WHERE grant_id = ?`)
			.get(grantId) as CoordinatorBootstrapGrant | undefined;
		return row ?? null;
	}

	private assertRecipientInviteAuthorized(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeRecipientInviteInput,
		subjects: (string | null)[],
	): void {
		this.validateRecipientInviteParticipants(invite, opts);
		const disabled = this.disabledInviteDevice(invite, opts);
		try {
			const row = this.db
				.prepare(`SELECT (${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL}
				OR ${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL}) AS revoked,
				(${DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL}) AS owned, ${disabled.sql} AS disabled`)
				.get(...subjects, ...subjects.slice(0, 2), ...disabled.values) as
				| { revoked: number; owned: number; disabled: number }
				| undefined;
			if (
				!row ||
				("success" in row && row.success === false) ||
				[row.revoked, row.owned, row.disabled].some((value) => value !== 0 && value !== 1)
			)
				throw new Error("device_ownership_authorization_unavailable");
			if (row.revoked === 1) throw new Error("device_revoked");
			if (row.owned === 1) throw new Error("device_ownership_requires_verified_identity");
			if (row.disabled === 1) throw new Error(DEVICE_DISABLED);
		} catch (error) {
			legacyDeviceAuthorizationFailure(error);
		}
	}

	private isTrue({ sql, values }: AuthLinkStatement): boolean {
		return this.db.prepare(`SELECT 1 WHERE ${sql}`).get(...values) !== undefined;
	}

	/** The joining device, or its key, is turned off in the invitation's group. */
	private disabledInviteDevice(
		invite: CoordinatorInvite,
		{ deviceId, publicKey }: Pick<CoordinatorConsumeRecipientInviteInput, "deviceId" | "publicKey">,
	) {
		return disabledEnrollment({
			groupId: invite.group_id,
			deviceId,
			publicKey,
			keyId: enrollmentRevocationKeyId(publicKey),
			storeKeyId: this.hasRemovalSchema(),
		});
	}

	private recipientInviteAuthorization(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeRecipientInviteInput,
		subjects: (string | null)[],
	) {
		const disabled = this.disabledInviteDevice(invite, opts);
		return {
			sql: `NOT (${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL}
				OR ${DEVICE_REVOCATION_SUBJECT_EXISTS_SQL}
				OR ${DEVICE_OWNERSHIP_SUBJECT_EXISTS_SQL} OR ${disabled.sql})`,
			values: [...subjects, ...subjects.slice(0, 2), ...disabled.values],
			assertAuthorized: () => this.assertRecipientInviteAuthorized(invite, opts, subjects),
		};
	}

	private prepareRecipientInvitationRemoval(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeRecipientInviteInput,
		consumedAt: string,
		authorization: ReturnType<BetterSqliteCoordinatorStore["recipientInviteAuthorization"]>,
	) {
		const subject = {
			inviteId: invite.invite_id,
			deviceId: opts.deviceId,
			keyId: enrollmentRevocationKeyId(opts.publicKey),
			publicKey: opts.publicKey,
		};
		const fence = invitationRemovalFence(this.hasRemovalSchema(), subject);
		if (!fence) return { authorization, lifted: false };
		const read = () =>
			this.db.prepare(fence.read.sql).get(...fence.read.values) as
				| InvitationRemovalState
				| undefined;
		const lifted = invitationRemovalNeedsLift(read(), {
			consumed: Boolean(invite.consumed_at),
			proofVerified: opts.joinProofVerified,
		});
		if (lifted) {
			const statement = liftInvitationRemovals(subject, consumedAt, authorization);
			if (this.db.prepare(statement.sql).run(...statement.values).changes === 0)
				throw new Error("device_removed");
		}
		const assertRemovalClear = () => invitationRemovalNeedsLift(read(), { consumed: true });
		assertRemovalClear();
		return {
			lifted,
			authorization: {
				sql: `${authorization.sql} AND (${fence.eligible.sql})`,
				values: [...authorization.values, ...fence.eligible.values],
				assertAuthorized: () => {
					authorization.assertAuthorized();
					assertRemovalClear();
				},
			},
		};
	}

	async consumeRecipientInvite(
		input: CoordinatorConsumeRecipientInviteInput,
	): Promise<CoordinatorRecipientInviteAcceptance> {
		const opts = { ...input };
		const consumedAt = normalizeInviteExpiresAt(opts.now);
		const deviceDisplayName = opts.deviceDisplayName ?? null;
		validateRecipientOwnerInput(opts);
		const preflightInvite = await this.getInviteByTokenForInspection(opts.token);
		const preflightInspection = preflightInvite ? await inspectInvite(preflightInvite) : null;
		const consistency = await readRecipientOwnerConsistency(
			{
				...this.schemaBackend,
				all: async <T>({ sql, values }: AuthLinkStatement) =>
					this.db.prepare(sql).all(...values) as T[],
			},
			opts,
		);
		return this.db
			.transaction((): CoordinatorRecipientInviteAcceptance => {
				const invite = this.db
					.prepare(`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE token_digest = ?`)
					.get(tokenDigest(opts.token)) as CoordinatorInvite | undefined;
				if (
					!invite ||
					!preflightInspection ||
					invite.invite_id !== preflightInvite?.invite_id ||
					invite.reviewed_intent_json !== preflightInvite.reviewed_intent_json ||
					invite.reviewed_preview_digest !== preflightInvite.reviewed_preview_digest ||
					invite.policy_team_id !== preflightInvite.policy_team_id ||
					invite.target_identity_id !== preflightInvite.target_identity_id ||
					invite.assigned_identity_id !== preflightInvite.assigned_identity_id ||
					preflightInspection.kind !== opts.inviteKind ||
					invite.revoked_at
				) {
					throw new Error("invite_invalid");
				}
				const group = this.db
					.prepare("SELECT archived_at FROM groups WHERE group_id = ?")
					.get(invite.group_id) as { archived_at: string | null } | undefined;
				if (!group) throw new Error("group_not_found");
				if (group.archived_at) throw new Error("group_archived");
				if (!invite.consumed_at && new Date(invite.expires_at) <= new Date(consumedAt)) {
					throw new Error("invite_expired");
				}
				if (fingerprintPublicKey(opts.publicKey) !== opts.fingerprint) {
					throw new Error("fingerprint_mismatch");
				}
				const authoritativeIdentityId = recipientInviteAuthoritativeIdentityId(preflightInspection);
				if (authoritativeIdentityId !== opts.identityId) {
					throw new Error("invite_identity_conflict");
				}
				const sameBinding =
					invite.bound_device_id === opts.deviceId &&
					invite.bound_public_key === opts.publicKey &&
					invite.bound_fingerprint === opts.fingerprint;
				if (invite.consumed_at && !sameBinding) throw new Error("invite_already_bound");
				if (invite.consumed_at && invite.recipient_actor_id !== authoritativeIdentityId) {
					throw new Error("invite_identity_conflict");
				}
				const participantSubjects = this.validateRecipientInviteParticipants(invite, opts);
				this.assertRecipientInviteAuthorized(invite, opts, participantSubjects);
				// The guards re-run the retained-ownership reads inside this transaction. They
				// replace the pin that the token update and later writes each carried.
				this.assertRecipientOwnerGuards(consistency?.guards);
				const { authorization, lifted } = this.prepareRecipientInvitationRemoval(
					invite,
					opts,
					consumedAt,
					this.recipientInviteAuthorization(invite, opts, participantSubjects),
				);
				const changed = this.consumeRecipientOwnerToken(invite, opts, {
					authorization,
					consumedAt,
				});
				if (lifted && changed !== 1) throw new Error("device_removed");
				let pendingGuards = consistency.retainedGuards;
				const saved = this.getRecipientInviteById(invite.invite_id);
				if (
					saved.bound_device_id !== opts.deviceId ||
					saved.bound_public_key !== opts.publicKey ||
					saved.bound_fingerprint !== opts.fingerprint
				) {
					throw new Error("invite_already_bound");
				}
				if (saved.recipient_actor_id !== authoritativeIdentityId)
					throw new Error("invite_identity_conflict");
				if (changed === 1) {
					this.writeRecipientEnrollment(invite.group_id, opts, {
						identityId: authoritativeIdentityId,
						displayName: deviceDisplayName,
						createdAt: consumedAt,
						authorization,
						lifted,
					});
				} else {
					pendingGuards = namingRemovalRefusal(() =>
						this.repairRecipientOwnerIdentity(invite, opts, { authorization, consistency }),
					);
				}
				this.assertRecipientInviteAuthorized(invite, opts, participantSubjects);
				this.validateAcceptedRecipientOwner(invite, opts);
				let bootstrapGrant = this.claimRecipientInviteGrant(
					invite,
					opts,
					consumedAt,
					authorization,
				);
				const savedWithGrant = this.getRecipientInviteById(invite.invite_id);
				if (!bootstrapGrant && savedWithGrant.bootstrap_grant_id) {
					bootstrapGrant = this.getRecipientInviteBootstrapGrant(savedWithGrant.bootstrap_grant_id);
				}
				// Trigger effects belong to this transaction too; denial rolls back all acceptance writes.
				this.assertRecipientInviteAuthorized(savedWithGrant, opts, participantSubjects);
				authorization.assertAuthorized();
				this.assertRecipientOwnerGuards(pendingGuards);
				return {
					status: changed === 1 ? "accepted" : "existing",
					invite: savedWithGrant,
					reviewed_intent: preflightInspection.reviewed_intent,
					bootstrap_grant: bootstrapGrant,
				};
			})
			.immediate();
	}

	private claimRecipientInviteGrant(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeRecipientInviteInput,
		consumedAt: string,
		authorization: ReturnType<BetterSqliteCoordinatorStore["recipientInviteAuthorization"]>,
	): CoordinatorBootstrapGrant | null {
		if (
			opts.inviteKind !== "add_device" ||
			!invite.inviter_device_id ||
			invite.bootstrap_grant_id ||
			new Date(invite.expires_at) <= new Date(consumedAt)
		)
			return null;
		const seed = this.db
			.prepare(`SELECT device_id FROM enrolled_devices
		 WHERE group_id = ? AND device_id = ? AND enabled = 1`)
			.get(invite.group_id, invite.inviter_device_id) as { device_id: string } | undefined;
		if (!seed) return null;
		const grantId = tokenUrlSafe(12);
		const claimed = this.db
			.prepare(`UPDATE coordinator_invites SET bootstrap_grant_id = ?,
		 trust_state = 'bootstrap_grant_created'
		 WHERE invite_id = ? AND bootstrap_grant_id IS NULL AND ${authorization.sql}`)
			.run(grantId, invite.invite_id, ...authorization.values);
		if (claimed.changes !== 1) return null;
		return insertBootstrapGrantSync(
			this.db,
			{
				groupId: invite.group_id,
				seedDeviceId: seed.device_id,
				workerDeviceId: opts.deviceId,
				expiresAt: invite.expires_at,
				createdBy: opts.identityId,
			},
			grantId,
			consumedAt,
			authorization,
		);
	}

	/** The enrollment write of an acceptance, with a refusal by tombstone reported as `device_removed`. */
	private writeRecipientEnrollment(
		groupId: string,
		opts: CoordinatorConsumeRecipientInviteInput,
		write: Parameters<BetterSqliteCoordinatorStore["writeRecipientEnrollmentSync"]>[2] & {
			lifted: boolean;
		},
	): void {
		const changes = namingRemovalRefusal(() =>
			this.writeRecipientEnrollmentSync(groupId, opts, write),
		);
		if (write.lifted && changes !== 1) throw new Error("device_removed");
	}

	/** Updates the device's enrollment in the group, or inserts it when the group has none. */
	private writeRecipientEnrollmentSync(
		groupId: string,
		opts: CoordinatorConsumeRecipientInviteInput,
		write: {
			identityId: string;
			displayName: string | null;
			createdAt: string;
			authorization: AuthLinkStatement;
		},
	): number {
		const { identityId, displayName, authorization } = write;
		const { deviceId, publicKey } = opts;
		assertRestoresNoAccess(
			this.db,
			groupsRestoringDevice({ groupIds: [groupId], deviceId, publicKey }),
		);
		const keyId = this.storedKeyIdWrite(opts.publicKey);
		const existing = this.db
			.prepare("SELECT 1 FROM enrolled_devices WHERE group_id = ? AND device_id = ?")
			.get(groupId, opts.deviceId);
		if (existing) {
			// The participant check of this transaction found the same key and fingerprint.
			return this.db
				.prepare(
					`UPDATE enrolled_devices SET identity_id = COALESCE(identity_id, ?),
						display_name = COALESCE(display_name, ?), enabled = 1${keyId.sql.assignment}
					WHERE group_id = ? AND device_id = ? AND public_key = ? AND fingerprint = ?
						AND (identity_id IS NULL OR identity_id = ?) AND ${authorization.sql}`,
				)
				.run(
					identityId,
					displayName,
					...keyId.values,
					groupId,
					opts.deviceId,
					opts.publicKey,
					opts.fingerprint,
					identityId,
					...authorization.values,
				).changes;
		}
		return this.db
			.prepare(
				`INSERT INTO enrolled_devices(
					group_id, device_id, public_key, fingerprint, identity_id, display_name, enabled,
					created_at${keyId.sql.column}
				) SELECT ?, ?, ?, ?, ?, ?, 1, ?${keyId.sql.value} WHERE ${authorization.sql}`,
			)
			.run(
				groupId,
				opts.deviceId,
				opts.publicKey,
				opts.fingerprint,
				identityId,
				displayName,
				write.createdAt,
				...keyId.values,
				...authorization.values,
			).changes;
	}

	private repairRecipientOwnerIdentity(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeRecipientInviteInput,
		options: { authorization: AuthLinkStatement; consistency: NegativeOwnerGuards },
	): AuthLinkStatement[] {
		const { authorization, consistency } = options;
		const keyId = this.storedKeyIdWrite(opts.publicKey);
		const repaired = this.db
			.prepare(
				`UPDATE enrolled_devices SET identity_id = ?${keyId.sql.assignment}
			WHERE group_id = ? AND device_id = ? AND identity_id IS NULL
			AND public_key = ? AND fingerprint = ? AND ${authorization.sql}`,
			)
			.run(
				opts.identityId,
				...keyId.values,
				invite.group_id,
				opts.deviceId,
				opts.publicKey,
				opts.fingerprint,
				...authorization.values,
			);
		// A zero-row repair does not consume the initial owner evidence.
		return repaired.changes === 1 ? consistency.retainedGuards : consistency.guards;
	}

	private validateAcceptedRecipientOwner(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeRecipientInviteInput,
	) {
		const enrollment = this.db
			.prepare(`SELECT ${ENROLLMENT_COLUMNS}
 FROM enrolled_devices WHERE group_id = ? AND device_id = ? AND enabled = 1`)
			.get(invite.group_id, opts.deviceId) as CoordinatorEnrollment | undefined;
		if (!enrollment) throw new Error("invite_acceptance_incomplete");
		if (
			enrollment.public_key !== opts.publicKey ||
			enrollment.fingerprint !== opts.fingerprint ||
			enrollment.identity_id !== opts.identityId
		)
			throw new Error("invite_identity_conflict");
	}

	/** Runs read-set guards inside the open transaction. Any refusal is the same error. */
	private assertRecipientOwnerGuards(
		guards: AuthLinkStatement[] | undefined,
	): asserts guards is AuthLinkStatement[] {
		if (!guards) throw new Error("device_ownership_authorization_unavailable");
		try {
			for (const guard of guards) this.db.prepare(guard.sql).get(...guard.values);
		} catch (error) {
			if (isSnapshotChanged(error)) throw new Error("device_ownership_authorization_unavailable");
			throw error;
		}
	}

	/**
	 * The assignments of a consume statement that drop the ciphertext of the token
	 * it spends, once sealed token storage exists, so no later cleanup is needed.
	 */
	private spentTokenSql(): string {
		this.sealStorageSeen ||=
			this.db.prepare(INVITE_TOKEN_SEAL_STORAGE_PRESENT_SQL).pluck().get() === 1;
		return this.sealStorageSeen ? CONSUMED_INVITE_TOKEN_CLEAR_SQL : "";
	}

	private consumeRecipientOwnerToken(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeRecipientInviteInput,
		options: { authorization: AuthLinkStatement; consumedAt: string },
	) {
		if (invite.consumed_at) return 0;
		const { authorization, consumedAt } = options;
		return this.db
			.prepare(
				`UPDATE coordinator_invites SET token = ?, consumed_at = ?, bound_device_id = ?,
 bound_public_key = ?, bound_fingerprint = ?, recipient_actor_id = ?, recipient_display_name = ?, recipient_device_display_name = ?${this.spentTokenSql()}
 WHERE invite_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND invite_kind = ?
 AND EXISTS (SELECT 1 FROM groups g WHERE g.group_id = coordinator_invites.group_id AND g.archived_at IS NULL)
 AND ${authorization.sql}`,
			)
			.run(
				`consumed:${invite.invite_id}`,
				consumedAt,
				opts.deviceId,
				opts.publicKey,
				opts.fingerprint,
				opts.identityId,
				opts.recipientDisplayName ?? null,
				opts.deviceDisplayName ?? null,
				invite.invite_id,
				consumedAt,
				opts.inviteKind,
				...authorization.values,
			).changes;
	}

	private prepareProjectInviteGuards(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeProjectInviteInput,
		acceptance?: { consumedAt: string },
	) {
		const current = this.db
			.prepare(`SELECT public_key FROM enrolled_devices
			WHERE group_id = ? AND device_id = ?`)
			.get(invite.group_id, opts.deviceId);
		const currentPublicKey = captureLegacyEnrollmentPublicKey(current ?? null);
		const inviter = invite.inviter_device_id
			? (this.db
					.prepare(`SELECT ${ENROLLMENT_COLUMNS} FROM enrolled_devices
				WHERE group_id = ? AND device_id = ?`)
					.get(invite.group_id, invite.inviter_device_id) as CoordinatorEnrollment | undefined)
			: undefined;
		const incomingKeyId = enrollmentRevocationKeyId(opts.publicKey);
		const evidence = projectInviteGuardEvidence(invite, opts, inviter ?? null, {
			recipient: incomingKeyId,
			inviter: inviter ? enrollmentRevocationKeyId(inviter.public_key) : null,
		});
		const guard = legacyProjectInviteOwnershipEvidence(
			evidence,
			{ ...opts, groupId: invite.group_id, storeKeyId: this.hasRemovalSchema() },
			{
				incoming: incomingKeyId,
				current: currentPublicKey === null ? null : enrollmentRevocationKeyId(currentPublicKey),
			},
		);
		this.assertProjectInviteOwnership(guard);
		this.validateRecipientInviteParticipants(invite, {
			...opts,
			identityId: opts.recipientActorId,
		});
		if (this.isTrue(guard.disabled)) throw new Error(DEVICE_DISABLED);
		this.assertProjectInviteIdentityUnclaimed(guard);
		const removal = invitationRemovalFence(this.hasRemovalSchema(), {
			...opts,
			inviteId: invite.invite_id,
			keyId: incomingKeyId,
		});
		const lifted = this.prepareProjectInvitationLift(
			invite,
			opts,
			incomingKeyId,
			guard,
			removal,
			acceptance,
		);
		return { ...withInvitationRemovalGuard(guard, removal), lifted };
	}

	private prepareProjectInvitationLift(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeProjectInviteInput,
		keyId: string | null,
		guard: ReturnType<typeof legacyProjectInviteOwnershipEvidence>,
		removal: InvitationRemovalFence,
		acceptance?: { consumedAt: string },
	): boolean {
		if (!removal) return false;
		const { sql, values } = removal.read;
		const state = this.db.prepare(sql).get(...values) as InvitationRemovalState | undefined;
		const lifted = invitationRemovalNeedsLift(state, {
			consumed: !acceptance || Boolean(invite.consumed_at),
			proofVerified: opts.joinProofVerified,
		});
		if (!lifted || !acceptance) return false;
		const statement = liftInvitationRemovals(
			{ ...opts, inviteId: invite.invite_id, keyId },
			acceptance.consumedAt,
			{
				sql: guard.eligibilitySql,
				values: guard.eligibilityValues.map((value) => value ?? null),
			},
		);
		if (this.db.prepare(statement.sql).run(...statement.values).changes === 0)
			throw new Error("device_removed");
		this.assertInvitationRemovalClear(removal);
		return true;
	}

	private assertProjectInviteOwnership(
		guard: ReturnType<typeof legacyProjectInviteOwnershipEvidence>,
	) {
		try {
			const row = this.db
				.prepare(`SELECT (${guard.revocationSql}) AS revoked,
			(${guard.ownershipSql}) AS owned`)
				.get(...guard.revocationValues, ...guard.ownershipValues) as
				| { revoked: number; owned: number }
				| undefined;
			if (!row || [row.revoked, row.owned].some((value) => value !== 0 && value !== 1))
				throw new Error("device_ownership_authorization_unavailable");
			if (row.revoked === 1) throw new Error("device_revoked");
			if (row.owned === 1) throw new Error("device_ownership_requires_verified_identity");
		} catch (error) {
			legacyDeviceAuthorizationFailure(error);
		}
	}

	/** Names the refusal that the eligibility guard on each write enforces. */
	private assertProjectInviteIdentityUnclaimed(
		guard: ReturnType<typeof legacyProjectInviteOwnershipEvidence>,
	) {
		const row = this.db
			.prepare(`SELECT ${guard.identityClaimedSql} AS claimed`)
			.get(...guard.identityClaimedValues) as { claimed: number } | undefined;
		if (row?.claimed !== 0) throw new Error(PROJECT_INVITE_IDENTITY_IN_USE);
	}

	private assertProjectInviteEligible(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeProjectInviteInput,
		guard: ReturnType<BetterSqliteCoordinatorStore["prepareProjectInviteGuards"]>,
	): void {
		const state = this.db
			.prepare(`SELECT i.revoked_at, g.group_id, g.archived_at
			FROM coordinator_invites i LEFT JOIN groups g ON g.group_id = i.group_id
			WHERE i.invite_id = ?`)
			.get(invite.invite_id) as
			| {
					revoked_at: string | null;
					group_id: string | null;
					archived_at: string | null;
			  }
			| undefined;
		if (!state || state.revoked_at) throw new Error("invite_invalid");
		if (!state.group_id) throw new Error("group_not_found");
		if (state.archived_at) throw new Error("group_archived");
		this.prepareProjectInviteGuards(invite, opts);
		const eligible = this.db
			.prepare(`SELECT 1 WHERE ${guard.boundEligibilitySql}`)
			.get(...guard.boundEligibilityValues);
		if (!eligible) throw new Error("invite_acceptance_incomplete");
	}

	async consumeProjectInvite(
		input: CoordinatorConsumeProjectInviteInput,
	): Promise<CoordinatorProjectInviteAcceptance> {
		const opts = captureLegacyProjectInviteInput(input);
		const consumedAt = normalizeInviteExpiresAt(opts.now);
		return this.db
			.transaction(() => {
				let invite = this.db
					.prepare(`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE token_digest = ?`)
					.get(tokenDigest(opts.token)) as CoordinatorInvite | undefined;
				if (!invite?.operation_id || !invite.project_intent_json || invite.revoked_at) {
					throw new Error("invite_invalid");
				}
				const group = this.db
					.prepare("SELECT archived_at FROM groups WHERE group_id = ?")
					.get(invite.group_id) as { archived_at: string | null } | undefined;
				if (!group) throw new Error("group_not_found");
				if (group.archived_at) throw new Error("group_archived");
				if (invite.operation_id !== opts.operationId) throw new Error("invite_invalid");
				if (fingerprintPublicKey(opts.publicKey) !== opts.fingerprint) {
					throw new Error("fingerprint_mismatch");
				}
				if (!invite.consumed_at && new Date(invite.expires_at) <= new Date(consumedAt)) {
					throw new Error("invite_expired");
				}
				const sameBinding =
					invite.bound_device_id === opts.deviceId &&
					invite.bound_public_key === opts.publicKey &&
					invite.bound_fingerprint === opts.fingerprint;
				if (invite.consumed_at && !sameBinding) throw new Error("invite_already_bound");
				if (
					invite.consumed_at &&
					(invite.recipient_actor_id !== opts.recipientActorId ||
						invite.recipient_display_name !== opts.recipientDisplayName ||
						invite.recipient_device_display_name !== opts.deviceDisplayName)
				) {
					throw new Error("invite_identity_conflict");
				}
				const guard = this.prepareProjectInviteGuards(invite, opts, { consumedAt });
				let accepted = false;
				if (!invite.consumed_at) {
					const changed = this.db
						.prepare(`UPDATE coordinator_invites SET token = ?, consumed_at = ?, bound_device_id = ?,
						bound_public_key = ?, bound_fingerprint = ?, recipient_actor_id = ?,
						recipient_display_name = ?, recipient_device_display_name = ?,
						trust_state = 'pending_inviter_device'${this.spentTokenSql()}
						WHERE invite_id = ? AND consumed_at IS NULL
						AND EXISTS (SELECT 1 FROM groups g WHERE g.group_id = coordinator_invites.group_id
							AND g.archived_at IS NULL)
						AND ${guard.eligibilitySql}`)
						.run(
							`consumed:${invite.invite_id}`,
							consumedAt,
							opts.deviceId,
							opts.publicKey,
							opts.fingerprint,
							opts.recipientActorId,
							opts.recipientDisplayName,
							opts.deviceDisplayName,
							invite.invite_id,
							...guard.eligibilityValues,
						);
					accepted = changed.changes === 1;
					invite = this.db
						.prepare(`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE invite_id = ?`)
						.get(invite.invite_id) as CoordinatorInvite;
					if (!accepted) {
						this.assertProjectInviteConsumeLost(invite, opts, { lifted: guard.lifted });
					}
				}
				if (
					invite.recipient_actor_id !== opts.recipientActorId ||
					invite.recipient_display_name !== opts.recipientDisplayName ||
					invite.recipient_device_display_name !== opts.deviceDisplayName
				) {
					throw new Error("invite_identity_conflict");
				}

				if (accepted) {
					this.writeProjectInviteEnrollment(invite, opts, guard);
				} else {
					namingRemovalRefusal(() => this.repairProjectInviteIdentitySync(invite, opts, guard));
				}
				const seed = invite.inviter_device_id
					? (this.db
							.prepare(`SELECT ${ENROLLMENT_COLUMNS}
							FROM enrolled_devices WHERE group_id = ? AND device_id = ? AND enabled = 1`)
							.get(invite.group_id, invite.inviter_device_id) as CoordinatorEnrollment | undefined)
					: undefined;
				let bootstrapGrant: CoordinatorBootstrapGrant | null = null;
				if (
					seed &&
					!invite.bootstrap_grant_id &&
					new Date(invite.expires_at) > new Date(consumedAt)
				) {
					const grantId = tokenUrlSafe(12);
					const claimed = this.db
						.prepare(`UPDATE coordinator_invites SET bootstrap_grant_id = ?,
						trust_state = 'bootstrap_grant_created'
						WHERE invite_id = ? AND bootstrap_grant_id IS NULL AND bound_device_id = ?
						AND ${guard.boundEligibilitySql}`)
						.run(grantId, invite.invite_id, opts.deviceId, ...guard.boundEligibilityValues);
					if (claimed.changes === 1) {
						bootstrapGrant = insertBootstrapGrantSync(
							this.db,
							{
								groupId: invite.group_id,
								seedDeviceId: seed.device_id,
								workerDeviceId: opts.deviceId,
								expiresAt: invite.expires_at,
								createdBy: invite.inviter_actor_id,
							},
							grantId,
							consumedAt,
						);
					}
				}
				const saved = this.db
					.prepare(`SELECT ${INVITE_COLUMNS} FROM coordinator_invites WHERE invite_id = ?`)
					.get(invite.invite_id) as CoordinatorInvite;
				const enrollment = this.db
					.prepare(`SELECT ${ENROLLMENT_COLUMNS}
						FROM enrolled_devices WHERE group_id = ? AND device_id = ? AND enabled = 1`)
					.get(invite.group_id, opts.deviceId) as CoordinatorEnrollment | undefined;
				// Trigger effects are inside the immediate transaction; denial rolls back every write.
				this.assertProjectInviteEligible(saved, opts, guard);
				if (!enrollment) throw new Error("invite_acceptance_incomplete");
				if (enrollment.identity_id !== opts.recipientActorId) {
					throw new Error("invite_identity_conflict");
				}
				if (!bootstrapGrant && saved.bootstrap_grant_id) {
					bootstrapGrant =
						(this.db
							.prepare(`SELECT grant_id, group_id, seed_device_id, worker_device_id, expires_at,
							created_at, created_by, revoked_at FROM coordinator_bootstrap_grants WHERE grant_id = ?`)
							.get(saved.bootstrap_grant_id) as CoordinatorBootstrapGrant | undefined) ?? null;
				}
				return {
					status: accepted ? ("accepted" as const) : ("existing" as const),
					invite: saved,
					enrollment,
					seed_enrollment: seed ?? null,
					bootstrap_grant: bootstrapGrant,
				};
			})
			.immediate();
	}

	private assertProjectInviteConsumeLost(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeProjectInviteInput,
		outcome: { lifted: boolean },
	) {
		if (outcome.lifted) throw new Error("device_removed");
		const group = this.db
			.prepare("SELECT archived_at FROM groups WHERE group_id = ?")
			.get(invite.group_id) as { archived_at: string | null } | undefined;
		if (group?.archived_at) throw new Error("group_archived");
		if (
			invite.bound_device_id !== opts.deviceId ||
			invite.bound_public_key !== opts.publicKey ||
			invite.bound_fingerprint !== opts.fingerprint
		)
			throw new Error("invite_already_bound");
	}

	private writeProjectInviteEnrollment(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeProjectInviteInput,
		guard: ReturnType<BetterSqliteCoordinatorStore["prepareProjectInviteGuards"]>,
	) {
		this.assertProjectInviteEligible(invite, opts, guard);
		this.enrollDeviceSync(
			invite.group_id,
			{
				deviceId: opts.deviceId,
				publicKey: opts.publicKey,
				fingerprint: opts.fingerprint,
				identityId: opts.recipientActorId,
				displayName: opts.deviceDisplayName,
			},
			{ lifted: guard.lifted },
		);
	}

	/** A retry of a consumed Project invitation repairs only its pinned enrollment. */
	private repairProjectInviteIdentitySync(
		invite: CoordinatorInvite,
		opts: CoordinatorConsumeProjectInviteInput,
		guard: { boundEligibilitySql: string; boundEligibilityValues: unknown[] },
	): void {
		const keyId = this.storedKeyIdWrite(opts.publicKey);
		this.db
			.prepare(`UPDATE enrolled_devices SET identity_id = ?${keyId.sql.assignment}
			WHERE group_id = ? AND device_id = ? AND identity_id IS NULL AND enabled = 1
				AND public_key = ? AND fingerprint = ? AND ${guard.boundEligibilitySql}`)
			.run(
				opts.recipientActorId,
				...keyId.values,
				invite.group_id,
				opts.deviceId,
				opts.publicKey,
				opts.fingerprint,
				...guard.boundEligibilityValues,
			);
	}

	async listInvites(groupId: string): Promise<CoordinatorInvite[]> {
		return this.db
			.prepare(`SELECT ${INVITE_COLUMNS}
				 FROM coordinator_invites WHERE group_id = ?
				 ORDER BY created_at DESC`)
			.all(groupId)
			.map((row) => rowToRecord<CoordinatorInvite>(row));
	}

	async createJoinRequest(
		opts: CoordinatorCreateJoinRequestInput,
	): Promise<CoordinatorJoinRequest> {
		const now = nowISO();
		const requestId = tokenUrlSafe(12);
		const hasRemovalSchema = this.hasRemovalSchema();
		const removalSeq = joinRequestRemovalSeqSql(hasRemovalSchema);
		// The request keeps only the invitation token's digest.
		const digest = tokenDigest(opts.token);
		const removalSeqValues = hasRemovalSchema ? [opts.groupId, digest] : [];
		const keyId = opts.inviteId === undefined ? null : enrollmentRevocationKeyId(opts.publicKey);
		const guard =
			opts.inviteId === undefined
				? null
				: joinRequestCreationGuard(hasRemovalSchema, { ...opts, inviteId: opts.inviteId, keyId });
		const changes = this.db
			.prepare(`INSERT INTO coordinator_join_requests(
					request_id, group_id, device_id, public_key, fingerprint, display_name, token, status,
					created_at, reviewed_at, reviewed_by${removalSeq.column}
				) SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL${removalSeq.value}
				WHERE ${guard?.sql ?? "1"}`)
			.run(
				requestId,
				opts.groupId,
				opts.deviceId,
				opts.publicKey,
				opts.fingerprint,
				opts.displayName ?? null,
				joinRequestStoredToken(digest),
				now,
				...removalSeqValues,
				...(guard?.values ?? []),
			).changes;
		if (changes !== 1) {
			if (!guard) throw new Error("join_review_incomplete");
			const { denial } = guard;
			throw new Error(legacyDeviceDenial(this.db.prepare(denial.sql).get(...denial.values)));
		}
		const row = this.db
			.prepare(`SELECT request_id, group_id, device_id, public_key, fingerprint, display_name, token, status, created_at, reviewed_at, reviewed_by
				 FROM coordinator_join_requests WHERE request_id = ?`)
			.get(requestId);
		return rowToRecord<CoordinatorJoinRequest>(row);
	}

	async listJoinRequests(groupId: string, status = "pending"): Promise<CoordinatorJoinRequest[]> {
		return this.db
			.prepare(`SELECT request_id, group_id, device_id, public_key, fingerprint, display_name, token, status, created_at, reviewed_at, reviewed_by
				 FROM coordinator_join_requests
				 WHERE group_id = ? AND status = ?
				 ORDER BY created_at ASC, device_id ASC`)
			.all(groupId, status)
			.map((row) => rowToRecord<CoordinatorJoinRequest>(row));
	}

	async reviewJoinRequest(
		opts: CoordinatorReviewJoinRequestInput,
	): Promise<CoordinatorJoinRequestReviewResult | null> {
		opts = {
			...opts,
			bootstrapGrant: opts.bootstrapGrant ? { ...opts.bootstrapGrant } : opts.bootstrapGrant,
		};
		return this.db
			.transaction(() => {
				const row = this.db
					.prepare(`SELECT request_id, group_id, device_id, public_key, fingerprint, display_name, token, status,
				        created_at, reviewed_at, reviewed_by
				 FROM coordinator_join_requests WHERE request_id = ?`)
					.get(opts.requestId) as (CoordinatorJoinRequest & { public_key: string }) | undefined;
				if (!row) return null;
				if (row.status !== "pending")
					return { ...rowToRecord<CoordinatorJoinRequest>(row), _no_transition: true };
				const bootstrapGrantRequest = normalizeCoordinatorBootstrapGrantRequest(
					opts.bootstrapGrant,
				);
				const reviewedAt = nowISO();
				const nextStatus = opts.approved ? "approved" : "denied";
				let bootstrapGrant: CoordinatorBootstrapGrant | null = null;
				const guard = opts.approved
					? this.prepareJoinApprovalSync(row, bootstrapGrantRequest)
					: null;
				const transition = this.db
					.prepare(`UPDATE coordinator_join_requests SET status = ?, reviewed_at = ?, reviewed_by = ?
					WHERE request_id = ? AND status = 'pending'`)
					.run(nextStatus, reviewedAt, opts.reviewedBy ?? null, opts.requestId);
				if (transition.changes !== 1) throw new Error("join_review_incomplete");
				if (guard) {
					bootstrapGrant = this.applyJoinApprovalSync(
						row,
						guard,
						bootstrapGrantRequest,
						reviewedAt,
					);
				}
				const updated = this.db
					.prepare(`SELECT request_id, group_id, device_id, public_key, fingerprint, display_name, token, status, created_at, reviewed_at, reviewed_by
					 FROM coordinator_join_requests WHERE request_id = ?`)
					.get(opts.requestId);
				if (!updated) throw new Error("join_review_incomplete");
				return {
					...rowToRecord<CoordinatorJoinRequestReviewResult>(updated),
					bootstrap_grant: bootstrapGrant,
				};
			})
			.immediate();
	}

	private prepareJoinApprovalSync(
		row: CoordinatorJoinRequest & { public_key: string },
		bootstrap: ReturnType<typeof normalizeCoordinatorBootstrapGrantRequest>,
	) {
		let seed: CoordinatorEnrollment | null = null;
		if (bootstrap) {
			seed =
				(this.db
					.prepare(
						`SELECT * FROM enrolled_devices WHERE group_id = ? AND device_id = ? AND enabled = 1`,
					)
					.get(row.group_id, bootstrap.seedDeviceId) as CoordinatorEnrollment | undefined) ?? null;
			if (!seed) throw new Error("bootstrap grant seed device is not enrolled in the group.");
			if (seed.device_id === row.device_id)
				throw new Error("bootstrap grant seed and worker device ids must differ.");
		}
		const currentPublicKey = captureLegacyEnrollmentPublicKey(
			this.db
				.prepare(`SELECT public_key FROM enrolled_devices WHERE group_id = ? AND device_id = ?`)
				.get(row.group_id, row.device_id) ?? null,
		);
		const keyId = enrollmentRevocationKeyId(row.public_key);
		const evidence = joinReviewGuardEvidence(
			row,
			seed,
			{
				recipient: keyId,
				seed: seed ? enrollmentRevocationKeyId(seed.public_key) : null,
				current: currentPublicKey === null ? null : enrollmentRevocationKeyId(currentPublicKey),
			},
			currentPublicKey,
			this.hasRemovalSchema(),
		);
		const removal = joinRequestRemovalFence(
			this.hasRemovalSchema(),
			{
				requestId: row.request_id,
				deviceId: row.device_id,
				publicKey: row.public_key,
				keyId,
			},
			joinRequestStoredDigest(row.token) ?? tokenDigest(row.token),
		);
		const guard = { ...evidence, removal };
		this.assertJoinApprovalCurrentSync(guard);
		return guard;
	}

	private assertJoinApprovalCurrentSync(
		guard: ReturnType<BetterSqliteCoordinatorStore["prepareJoinApprovalSync"]>,
	) {
		if (this.db.prepare(`SELECT 1 WHERE ${guard.revocationSql}`).get(...guard.revocationValues))
			throw new Error("device_revoked");
		let owned: unknown;
		try {
			owned = this.db.prepare(`SELECT 1 WHERE ${guard.ownershipSql}`).get(...guard.ownershipValues);
		} catch {
			throw new Error("device_ownership_authorization_unavailable");
		}
		if (owned) throw new Error("device_ownership_requires_verified_identity");
		if (this.isTrue(guard.disabled)) throw new Error(DEVICE_DISABLED);
		this.assertInvitationRemovalClear(guard.removal);
		if (!this.db.prepare(`SELECT 1 WHERE ${guard.eligibilitySql}`).get(...guard.eligibilityValues))
			throw new Error("join_review_incomplete");
	}

	private assertInvitationRemovalClear(removal: InvitationRemovalFence) {
		if (!removal) return;
		const { sql, values } = removal.read;
		invitationRemovalNeedsLift(
			this.db.prepare(sql).get(...values) as InvitationRemovalState | undefined,
			{
				consumed: true,
			},
		);
	}

	private applyJoinApprovalSync(
		row: CoordinatorJoinRequest & { public_key: string },
		guard: ReturnType<BetterSqliteCoordinatorStore["prepareJoinApprovalSync"]>,
		bootstrap: ReturnType<typeof normalizeCoordinatorBootstrapGrantRequest>,
		reviewedAt: string,
	) {
		this.assertJoinApprovalCurrentSync(guard);
		if (!this.db.prepare(`SELECT 1 WHERE ${guard.sourceSql}`).get(...guard.sourceValues))
			throw new Error("join_review_incomplete");
		this.enrollDeviceSync(row.group_id, {
			deviceId: row.device_id,
			fingerprint: row.fingerprint,
			publicKey: row.public_key,
			displayName: storedDeviceNameOrNull(row.display_name),
		});
		this.assertJoinApprovalCurrentSync(guard);
		const grant = bootstrap
			? insertBootstrapGrantSync(this.db, {
					...bootstrap,
					groupId: row.group_id,
					workerDeviceId: row.device_id,
				})
			: null;
		this.assertJoinApprovalCurrentSync(guard);
		const complete = this.db
			.prepare(`SELECT 1 FROM coordinator_join_requests jr
			JOIN enrolled_devices e ON e.group_id = jr.group_id AND e.device_id = jr.device_id
			WHERE jr.request_id = ? AND jr.status = 'approved' AND jr.reviewed_at = ?
			AND e.public_key = ? AND e.fingerprint = ? AND e.enabled = 1`)
			.get(row.request_id, reviewedAt, row.public_key, row.fingerprint);
		if (!complete) throw new Error("join_review_incomplete");
		return grant;
	}

	async createReciprocalApproval(
		opts: CoordinatorCreateReciprocalApprovalInput,
	): Promise<CoordinatorReciprocalApproval> {
		const groupId = String(opts.groupId ?? "").trim();
		const requestingDeviceId = String(opts.requestingDeviceId ?? "").trim();
		const requestedDeviceId = String(opts.requestedDeviceId ?? "").trim();
		const hasExpectedIncomingRequestId = opts.expectedIncomingRequestId !== undefined;
		const expectedIncomingRequestId = opts.expectedIncomingRequestId?.trim() ?? "";
		if (!groupId || !requestingDeviceId || !requestedDeviceId) {
			throw new Error("groupId, requestingDeviceId, and requestedDeviceId are required.");
		}
		if (requestingDeviceId === requestedDeviceId) {
			throw new Error("requesting and requested device ids must differ.");
		}
		return this.db.transaction(() => {
			const now = nowISO();
			if (hasExpectedIncomingRequestId) {
				const result = this.db
					.prepare(`UPDATE coordinator_reciprocal_approvals
						 SET status = 'completed', resolved_at = ?
						 WHERE request_id = ?
						   AND group_id = ?
						   AND requesting_device_id = ?
						   AND requested_device_id = ?
						   AND status = 'pending'`)
					.run(now, expectedIncomingRequestId, groupId, requestedDeviceId, requestingDeviceId);
				if (result.changes !== 1) {
					throw new CoordinatorReciprocalApprovalRequestChangedError();
				}
				const completed = this.db
					.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
						 FROM coordinator_reciprocal_approvals WHERE request_id = ?`)
					.get(expectedIncomingRequestId);
				return rowToRecord<CoordinatorReciprocalApproval>(completed);
			}
			const existing = this.db
				.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
					 FROM coordinator_reciprocal_approvals
					 WHERE group_id = ?
					   AND requesting_device_id = ?
					   AND requested_device_id = ?
					   AND status = 'pending'
					 ORDER BY created_at DESC
					 LIMIT 1`)
				.get(groupId, requestingDeviceId, requestedDeviceId);
			if (existing) {
				return rowToRecord<CoordinatorReciprocalApproval>(existing);
			}
			const reverse = this.db
				.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
					 FROM coordinator_reciprocal_approvals
					 WHERE group_id = ?
					   AND requesting_device_id = ?
					   AND requested_device_id = ?
					   AND status = 'pending'
					 ORDER BY created_at DESC
					 LIMIT 1`)
				.get(groupId, requestedDeviceId, requestingDeviceId);
			if (reverse) {
				this.db
					.prepare(`UPDATE coordinator_reciprocal_approvals
						 SET status = 'completed', resolved_at = ?
						 WHERE request_id = ?`)
					.run(now, (reverse as CoordinatorReciprocalApproval).request_id);
				const completed = this.db
					.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
						 FROM coordinator_reciprocal_approvals WHERE request_id = ?`)
					.get((reverse as CoordinatorReciprocalApproval).request_id);
				return rowToRecord<CoordinatorReciprocalApproval>(completed);
			}
			const requestId = tokenUrlSafe(12);
			this.db
				.prepare(`INSERT INTO coordinator_reciprocal_approvals(
						request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
					) VALUES (?, ?, ?, ?, 'pending', ?, NULL)`)
				.run(requestId, groupId, requestingDeviceId, requestedDeviceId, now);
			const created = this.db
				.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
					 FROM coordinator_reciprocal_approvals WHERE request_id = ?`)
				.get(requestId);
			return rowToRecord<CoordinatorReciprocalApproval>(created);
		})();
	}

	async createBootstrapGrant(
		opts: CoordinatorCreateBootstrapGrantInput,
	): Promise<CoordinatorBootstrapGrant> {
		const input = normalizeCoordinatorBootstrapGrantInput(opts);
		try {
			return this.db
				.transaction(() => {
					const revoked = this.db.prepare(BOOTSTRAP_PARTICIPANTS_REVOKED_SQL);
					if (revoked.get(input.seedDeviceId, null, input.workerDeviceId, null)) {
						throw new Error("device_revoked");
					}
					const source = this.db.prepare(BOOTSTRAP_PARTICIPANT_SOURCE_SQL);
					const seed = captureBootstrapParticipantSource(
						(source.get(input.groupId, input.seedDeviceId) as
							| BootstrapParticipantSource
							| undefined) ?? null,
					);
					const worker = captureBootstrapParticipantSource(
						(source.get(input.groupId, input.workerDeviceId) as
							| BootstrapParticipantSource
							| undefined) ?? null,
					);
					const subjects = [
						input.seedDeviceId,
						seed ? enrollmentRevocationKeyId(seed.public_key) : null,
						input.workerDeviceId,
						worker ? enrollmentRevocationKeyId(worker.public_key) : null,
					];
					if (revoked.get(...subjects)) throw new Error("device_revoked");
					const values = bootstrapRawInsertValues(
						input,
						{ grantId: tokenUrlSafe(12), createdAt: nowISO() },
						{ seed, worker },
						subjects,
					);
					const row = this.db.prepare(BOOTSTRAP_RAW_INSERT_SQL).get(...values);
					// A trigger may revoke a participant during insertion; abort the entire transaction.
					if (revoked.get(...subjects)) throw new Error("device_revoked");
					if (!row) throw new Error("bootstrap_grant_write_incomplete");
					return rowToRecord<CoordinatorBootstrapGrant>(row);
				})
				.immediate();
		} catch (error) {
			if (error instanceof Error && error.message === "device_revoked") throw error;
			throw new Error("bootstrap_grant_write_incomplete");
		}
	}

	private getScopeSync(scopeId: string): CoordinatorScope | null {
		const row = this.db
			.prepare(`SELECT scope_id, label, kind, authority_type, coordinator_id, group_id,
					manifest_issuer_device_id, membership_epoch, manifest_hash, status, created_at, updated_at
				 FROM coordinator_scopes WHERE scope_id = ?`)
			.get(scopeId);
		return row ? rowToRecord<CoordinatorScope>(row) : null;
	}

	private getScopeMembershipSync(
		scopeId: string,
		deviceId: string,
	): CoordinatorScopeMembership | null {
		const row = this.db
			.prepare(`SELECT scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id,
					manifest_issuer_device_id, manifest_hash, signed_manifest_json, updated_at
				 FROM coordinator_scope_memberships
				 WHERE scope_id = ? AND device_id = ?`)
			.get(scopeId, deviceId);
		return row ? rowToRecord<CoordinatorScopeMembership>(row) : null;
	}

	async createScope(opts: CoordinatorCreateScopeInput): Promise<CoordinatorScope> {
		return this.db.transaction(() => this.createScopeSync(opts)).immediate();
	}

	private createScopeSync(opts: CoordinatorCreateScopeInput): CoordinatorScope {
		let normalized = normalizeCoordinatorCreateScopeInput(opts);
		if (this.getScopeSync(normalized.scopeId)) throw new Error("scopeId already exists.");
		const { groupId } = normalized;
		const access = groupId === null ? "open" : groupAccessSync(this.db, [groupId]);
		const read = ({ sql, values }: AuthLinkStatement) =>
			this.db
				.prepare(sql)
				.pluck()
				.get(...values);
		const requireTrue = ({ sql, values }: AuthLinkStatement) => {
			if (read({ sql: `SELECT ${sql}`, values }) !== 1) throw new Error("scope_create_conflict");
		};
		if (access !== "open") requireTrue(noMembershipsSql(normalized.scopeId));
		if (groupId !== null && access === "adopted")
			normalized = spaceForAdoptedGroup(normalized, read(adoptedCoordinator(groupId)));
		const now = nowISO();
		this.db
			.prepare(`INSERT INTO coordinator_scopes(
					scope_id, label, kind, authority_type, coordinator_id, group_id,
					manifest_issuer_device_id, membership_epoch, manifest_hash, status, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			.run(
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
		if (access === "adopted") {
			const audience = emptyAudienceInsert(normalized);
			this.db.prepare(audience.sql).run(...audience.values);
			requireTrue(emptyAudienceWrittenSql(normalized));
		}
		const scope = this.getScopeSync(normalized.scopeId);
		if (!scope) throw new Error("scope insert returned no row");
		return scope;
	}

	async updateScope(opts: CoordinatorUpdateScopeInput): Promise<CoordinatorScope | null> {
		return this.db.transaction(() => this.updateScopeSync(opts)).immediate();
	}

	private updateScopeSync(opts: CoordinatorUpdateScopeInput): CoordinatorScope | null {
		const scopeId = clean(opts.scopeId);
		const existing = scopeId ? this.getScopeSync(scopeId) : null;
		if (!existing) return null;
		const write = scopePolicyUpdate(opts, existing, nowISO());
		if (write.groupsToCheck) assertGroupAccessOpen(groupAccessSync(this.db, write.groupsToCheck));
		if (write.activates) assertRestoresNoAccess(this.db, groupsRestoringSpace(existing.scope_id));
		if (this.db.prepare(write.sql).run(...write.values).changes !== 1)
			throw new Error("scope_update_conflict");
		return this.getScopeSync(existing.scope_id);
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
		return this.db
			.prepare(`SELECT scope_id, label, kind, authority_type, coordinator_id, group_id,
					manifest_issuer_device_id, membership_epoch, manifest_hash, status, created_at, updated_at
				 FROM coordinator_scopes ${whereSql}
				 ORDER BY coordinator_id ASC, group_id ASC, scope_id ASC`)
			.all(...params)
			.map((row) => rowToRecord<CoordinatorScope>(row));
	}

	async getScopeAuthorization(
		raw: CoordinatorScopeAuthorizationInput,
	): Promise<CoordinatorScopeAuthorizationResult> {
		try {
			const input = captureScopeAuthorizationInput(raw);
			return this.db
				.transaction((): CoordinatorScopeAuthorizationResult => {
					const scope = this.getScopeSync(input.scopeId);
					if (!scope) return { kind: "rejected", error: "scope_not_found" };
					requireScopeAuthorizationRecord(scope, SCOPE_FIELDS);
					const error = scopeAuthorizationError(scope, input.groupId);
					if (error) return { kind: "rejected", error };
					const group = this.db
						.prepare("SELECT archived_at FROM groups WHERE group_id = ?")
						.get(input.groupId) as { archived_at: string | null } | undefined;
					if (!group) return { kind: "rejected", error: "scope_source_mismatch" };
					if (group.archived_at !== null) return { kind: "rejected", error: "group_archived" };
					const members = this.captureScopeAuthorizationMembers(scope, input.groupId);
					const current = this.db
						.prepare(READ_SCOPE_AUTHORIZATION_SQL)
						.get(JSON.stringify([scope]), JSON.stringify(members)) as
						| (CoordinatorScope & { members_json: string })
						| undefined;
					if (!current) return { kind: "rejected", error: "scope_authorization_unavailable" };
					requireScopeAuthorizationRecord(current, SCOPE_FIELDS);
					return {
						kind: "authorized",
						authorizationVersion: 1,
						scope,
						members: parseScopeAuthorizationMembers(current.members_json, members),
					};
				})
				.immediate();
		} catch {
			return { kind: "rejected", error: "scope_authorization_unavailable" };
		}
	}

	async readGroupView(requester: GroupViewRequester): Promise<GroupViewResult> {
		return readGroupView(this.schemaBackend.readBatch, requester);
	}

	private captureScopeAuthorizationMembers(
		scope: CoordinatorScope,
		groupId: string,
	): CapturedScopeMember[] {
		const memberships = this.db
			.prepare(
				`SELECT * FROM coordinator_scope_memberships
				 WHERE scope_id = ? AND ${usableDeviceIdSql("device_id")} ORDER BY device_id ASC`,
			)
			.all(scope.scope_id) as CoordinatorScopeMembership[];
		const captured: Array<Omit<CapturedScopeMember, "keyId">> = [];
		for (const membership of memberships) {
			requireScopeAuthorizationRecord(membership, ["status"]);
			if (membership.status !== "active") continue;
			requireScopeAuthorizationRecord(membership, MEMBERSHIP_FIELDS);
			if (!isCurrentScopeMember(scope, membership)) continue;
			const enrollment = this.db
				.prepare(
					`SELECT ${enrollmentFieldsSql("e")} FROM enrolled_devices e WHERE group_id = ? AND device_id = ?`,
				)
				.get(groupId, membership.device_id) as CoordinatorEnrollment | undefined;
			if (!enrollment) continue;
			requireScopeAuthorizationRecord(enrollment, ENROLLMENT_FIELDS);
			if (enrollment.enabled !== 1) continue;
			captured.push({ membership: { ...membership }, enrollment: { ...enrollment } });
		}
		// Capture the complete source set before any hash hook can change another tuple.
		return captured.flatMap((member) => {
			const keyId = enrollmentRevocationKeyId(member.enrollment.public_key);
			return keyId === null ? [] : [{ ...member, keyId }];
		});
	}

	async grantScopeMembership(
		opts: CoordinatorGrantScopeMembershipInput,
	): Promise<CoordinatorScopeMembership> {
		const effectId = normalizeMembershipEffectId(opts.effectId);
		const requestJson = grantMembershipEffectRequestJson(opts);
		const scopeId = clean(opts.scopeId);
		return inLegacyMembershipTransaction(this.db, scopeId, () => {
			const receipt = getMembershipEffectReceiptSync(this.db, effectId);
			if (receipt) {
				assertMatchingMembershipEffectReceipt(receipt, "grant", requestJson);
				assertScopeMembershipNotRevoked(
					this.getScopeMembershipSync(receipt.scope_id, receipt.device_id),
				);
				return membershipFromEffectReceipt(receipt);
			}
			const deviceId = clean(opts.deviceId);
			const scope = scopeId ? this.getScopeSync(scopeId) : null;
			if (!scope) throw new CoordinatorMembershipError("scope_not_found");
			if (scope.status !== "active") throw new CoordinatorMembershipError("scope_inactive");
			const existing = scopeId && deviceId ? this.getScopeMembershipSync(scopeId, deviceId) : null;
			const normalized = normalizeCoordinatorGrantScopeMembershipInput(opts, scope, existing);
			assertScopeMembershipDeviceEnrolled(this.db, normalized.groupId, normalized.deviceId);
			const now = nowISO();
			const write = membershipGrantStatement(normalized, { effectId, now }, scope);
			const result = this.db.prepare(write.sql).run(...write.values);
			if (result.changes <= 0) {
				assertScopeMembershipNotRevoked(
					this.getScopeMembershipSync(normalized.scopeId, normalized.deviceId),
				);
				throw new Error("scope membership grant was not applied.");
			}
			const row = this.db
				.prepare(`SELECT scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id,
						manifest_issuer_device_id, manifest_hash, signed_manifest_json, updated_at
					 FROM coordinator_scope_memberships
					 WHERE scope_id = ? AND device_id = ?`)
				.get(normalized.scopeId, normalized.deviceId);
			const membership = rowToRecord<CoordinatorScopeMembership>(row);
			insertMembershipAuditSync(this.db, {
				effectId,
				action: "grant",
				current: membership,
				previous: existing,
				actorType: normalized.actorType,
				actorId: normalized.actorId,
				createdAt: now,
			});
			insertMembershipEffectReceiptSync(this.db, {
				effectId,
				action: "grant",
				requestJson,
				applied: true,
				scopeId: normalized.scopeId,
				deviceId: normalized.deviceId,
				membership,
				createdAt: now,
			});
			return membership;
		});
	}

	async revokeScopeMembership(opts: CoordinatorRevokeScopeMembershipInput): Promise<boolean> {
		const input = normalizeCoordinatorRevokeScopeMembershipInput(opts);
		const { scopeId, deviceId, groupId: requestedGroupId } = input;
		const effectId = normalizeMembershipEffectId(opts.effectId);
		const requestJson = revokeMembershipEffectRequestJson(opts);
		// Ending access never depends on the managed marker, so a conflicting or damaged one
		// can't block it.
		const revoke = this.db.transaction(() => {
			const receipt = getMembershipEffectReceiptSync(this.db, effectId);
			if (receipt) {
				assertMatchingMembershipEffectReceipt(receipt, "revoke", requestJson);
				return receipt.outcome_applied === 1;
			}
			const scope = requestedGroupId ? this.getScopeSync(scopeId) : null;
			if (requestedGroupId && requestedGroupId !== scope?.group_id) {
				throw new CoordinatorMembershipError("scope_group_mismatch");
			}
			const existing = this.getScopeMembershipSync(scopeId, deviceId);
			assertEndingAllowed(this.db, { effectId, scopeId, deviceId });
			const now = nowISO();
			const { actorType, actorId } = input;
			const request = { effectId, requestJson, actorType, actorId, createdAt: now };
			if (existing?.status === "revoked") {
				this.recordLaterRevoke(request, existing);
				return true;
			}
			const membershipEpoch = revokedMembershipEpoch(input, existing);
			if (!existing) {
				insertMembershipEffectReceiptSync(this.db, {
					effectId,
					action: "revoke",
					requestJson,
					applied: false,
					scopeId,
					deviceId,
					membership: null,
					createdAt: now,
				});
				return false;
			}
			if (!revokeMembershipRowSync(this.db, input, { existing, membershipEpoch, now }))
				return false;
			const membership = this.getScopeMembershipSync(scopeId, deviceId);
			if (!membership) throw new Error("scope membership revoke was not applied.");
			insertRevokeRecordsSync(this.db, request, { current: membership, previous: existing });
			return true;
		});
		return this.keptAccess.forgetAfter(Promise.resolve(revoke.immediate()));
	}

	async readGroupAccessState(groupId: string): Promise<GroupAccessState> {
		return this.db.transaction(() => groupAccessSync(this.db, [groupId]))();
	}

	/**
	 * There is nothing left to end, but an admin's request is still stored. See
	 * `ENDING_WITH_REASONS_SQL`.
	 */
	private recordLaterRevoke(request: RevokeRecord, ended: CoordinatorScopeMembership): void {
		const { scope_id: scopeId, device_id: deviceId } = ended;
		const reasoned = () => this.db.prepare(ENDING_WITH_REASONS_SQL).get(scopeId, deviceId);
		if (isReconciliationRequest(request.effectId) && !reasoned()) return;
		insertRevokeRecordsSync(this.db, request, { current: ended, previous: ended });
	}

	readManagedCurrentScope(input: ManagedCurrentScopeInput): Promise<ManagedCurrentScopeResult> {
		return readManagedCurrentScope(this.schemaBackend.readBatch, input, {
			checkTemporaryTriggers: true,
		});
	}

	readDevicePairOwner(input: DevicePairOwnerInput): Promise<DevicePairOwnerResult> {
		return readDevicePairOwner(this.schemaBackend.readBatch, input);
	}

	readCommittedManagedTransferPermission(request: ManagedTransferPermissionRequest) {
		const { readBatch } = this.schemaBackend;
		if (!readBatch) return Promise.resolve(null);
		return committedManagedTransferAuthority(readBatch, { checkTemporaryTriggers: true })(
			this,
			request,
		);
	}

	applyManagedTransferPermit(request: ManagedTransferPermissionRequest): Promise<boolean> {
		return applyManagedTransferPermit(this.schemaBackend, request, {
			checkTemporaryTriggers: true,
		});
	}

	async listScopeMemberships(
		scopeId: string,
		includeRevoked = false,
	): Promise<CoordinatorScopeMembership[]> {
		const normalizedScopeId = clean(scopeId);
		if (!normalizedScopeId) throw new Error("scopeId is required.");
		const statusWhere = includeRevoked ? "" : "AND status = 'active'";
		return this.db
			.prepare(`SELECT scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id,
					manifest_issuer_device_id, manifest_hash, signed_manifest_json, updated_at
				 FROM coordinator_scope_memberships
				 WHERE scope_id = ? ${statusWhere} AND ${usableDeviceIdSql("device_id")}
				 ORDER BY device_id ASC`)
			.all(normalizedScopeId)
			.map((row) => rowToRecord<CoordinatorScopeMembership>(row));
	}

	async listDeviceScopeMemberships(
		deviceId: string,
		includeRevoked = false,
	): Promise<CoordinatorScopeMembership[]> {
		const normalizedDeviceId = clean(deviceId);
		if (!normalizedDeviceId) throw new Error("deviceId is required.");
		// Served by idx_coordinator_scope_memberships_device_status.
		const statusWhere = includeRevoked ? "" : "AND status = 'active'";
		return this.db
			.prepare(`SELECT scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id,
					manifest_issuer_device_id, manifest_hash, signed_manifest_json, updated_at
				 FROM coordinator_scope_memberships
				 WHERE device_id = ? ${statusWhere}
				 ORDER BY scope_id ASC`)
			.all(normalizedDeviceId)
			.map((row) => rowToRecord<CoordinatorScopeMembership>(row));
	}

	private projectSpaceSql(): ProjectSpaceSql {
		const db = this.db;
		return {
			transaction: async (statements) => {
				db.transaction(() => {
					for (const statement of statements) db.prepare(statement.sql).run(...statement.values);
				}).immediate();
			},
			get: async <T>(statement: { sql: string; values: unknown[] }) =>
				(db.prepare(statement.sql).get(...statement.values) as T | undefined) ?? null,
			all: async <T>(statement: { sql: string; values: unknown[] }) =>
				db.prepare(statement.sql).all(...statement.values) as T[],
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
		return this.db
			.prepare(`SELECT event_id, effect_id, action, scope_id, device_id, role, status, membership_epoch,
					previous_role, previous_status, previous_membership_epoch,
					coordinator_id, group_id, actor_type, actor_id, manifest_hash, created_at
				 FROM coordinator_scope_membership_audit_log
				 WHERE ${where}
				 ORDER BY event_id ASC
				 LIMIT ?`)
			.all(...params)
			.map((row) => rowToRecord<CoordinatorScopeMembershipAuditEvent>(row));
	}

	async getBootstrapGrant(grantId: string): Promise<CoordinatorBootstrapGrant | null> {
		const row = this.db
			.prepare(`SELECT grant_id, group_id, seed_device_id, worker_device_id, expires_at, created_at, created_by, revoked_at
				 FROM coordinator_bootstrap_grants WHERE grant_id = ?`)
			.get(grantId);
		return row ? rowToRecord<CoordinatorBootstrapGrant>(row) : null;
	}

	async getBootstrapGrantAuthorization(
		raw: CoordinatorBootstrapGrantAuthorizationInput,
	): Promise<CoordinatorBootstrapGrantAuthorizationResult> {
		try {
			const input = captureBootstrapAuthorizationInput(raw);
			return this.db
				.transaction(() => {
					const source = this.db.prepare(BOOTSTRAP_AUTHORIZATION_SOURCE_SQL).get(input.grantId) as
						| BootstrapAuthorizationRow
						| undefined;
					const sourceError = bootstrapAuthorizationSourceError(input, source ?? null);
					if (sourceError) return rejectBootstrapAuthorization(sourceError);
					if (!source) return rejectBootstrapAuthorization("bootstrap_authorization_unavailable");
					const captured = { ...source };
					const decision = bootstrapAuthorizationDecision(input, captured, {
						seed:
							captured.seed_enrollment_public_key === null
								? null
								: enrollmentRevocationKeyId(captured.seed_enrollment_public_key),
						worker:
							captured.worker_enrollment_public_key === null
								? null
								: enrollmentRevocationKeyId(captured.worker_enrollment_public_key),
					});
					const current = this.db.prepare(decision.sql).get(...decision.values) as
						| BootstrapAuthorizationRow
						| undefined;
					return bootstrapAuthorizationResult(current ?? null);
				})
				.immediate();
		} catch {
			return rejectBootstrapAuthorization("bootstrap_authorization_unavailable");
		}
	}

	async listBootstrapGrants(groupId: string): Promise<CoordinatorBootstrapGrant[]> {
		return this.db
			.prepare(`SELECT grant_id, group_id, seed_device_id, worker_device_id, expires_at, created_at, created_by, revoked_at
				 FROM coordinator_bootstrap_grants WHERE group_id = ?
				 ORDER BY created_at DESC, grant_id DESC`)
			.all(groupId)
			.map((row) => rowToRecord<CoordinatorBootstrapGrant>(row));
	}

	async revokeBootstrapGrant(grantId: string, revokedAt = nowISO()): Promise<boolean> {
		const result = this.db
			.prepare(`UPDATE coordinator_bootstrap_grants
				 SET revoked_at = COALESCE(revoked_at, ?)
				 WHERE grant_id = ?`)
			.run(revokedAt, grantId);
		return result.changes > 0;
	}

	async listReciprocalApprovals(
		opts: CoordinatorListReciprocalApprovalsInput,
	): Promise<CoordinatorReciprocalApproval[]> {
		const directionColumn =
			opts.direction === "incoming" ? "requested_device_id" : "requesting_device_id";
		const status = String(opts.status ?? "pending").trim() || "pending";
		return this.db
			.prepare(`SELECT request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
				 FROM coordinator_reciprocal_approvals
				 WHERE group_id = ? AND ${directionColumn} = ? AND status = ?
				 ORDER BY created_at ASC, request_id ASC`)
			.all(opts.groupId, opts.deviceId, status)
			.map((row) => rowToRecord<CoordinatorReciprocalApproval>(row));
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
		const existing = this.readStoredLegacyCompletion(normalizedGroupId, normalized.candidate_ref);
		if (existing)
			return legacyCompletionWriteResult(existing.manifest_json, manifestJson, "existing");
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
		const { result, stored, denial } = this.db
			.transaction(() => {
				// The capture's guards lead the INSERT in this transaction; while one fails,
				// nothing is written and the refusal is "unavailable".
				const held = this.legacyCompletionGuardsHold(ownerProof.guards);
				const result = held ? this.db.prepare(insert.sql).run(...insert.values) : { changes: 0 };
				const stored = this.readStoredLegacyCompletion(normalizedGroupId, normalized.candidate_ref);
				let denial: { denial: string } | null = null;
				if (!stored)
					denial = held
						? (this.db.prepare(ownerProof.denialSql).get(...ownerProof.values) as {
								denial: string;
							})
						: { denial: "completion_manifest_unavailable" };
				return { result, stored, denial };
			})
			.immediate();
		if (!stored) {
			await this.requireLegacyTeamCompletionSources(normalizedGroupId, normalized, manifestJson);
			if (denial?.denial === "completion_conflict") {
				throw new CoordinatorLegacyTeamCompletionConflictError();
			}
			throw new Error("completion_manifest_unavailable");
		}
		return legacyCompletionWriteResult(
			stored.manifest_json,
			manifestJson,
			result.changes === 1 ? "created" : "existing",
		);
	}

	/** Runs each guard in the open transaction; false once one finds its read changed. */
	private legacyCompletionGuardsHold(guards: readonly AuthLinkStatement[]): boolean {
		for (const { sql, values } of guards) {
			try {
				this.db.prepare(sql).get(...values);
			} catch (error) {
				if (isSnapshotChanged(error)) return false;
				throw error;
			}
		}
		return true;
	}

	private readStoredLegacyCompletion(groupId: string, candidateRef: string) {
		return this.db
			.prepare(`SELECT manifest_json FROM coordinator_legacy_team_completions
				WHERE group_id = ? AND candidate_ref = ?`)
			.get(groupId, candidateRef) as { manifest_json: string } | undefined;
	}

	private async prepareLegacyTeamCompletionOwnerProof(groupId: string, manifestJson: string) {
		const keyMetadata = await legacyOwnerKeyMetadata(
			this.db.prepare(LEGACY_OWNER_KEYS_SQL).all(manifestJson, groupId) as { public_key: string }[],
		);
		const proof = legacyCompletionOwnerProofSql(
			await captureLegacyCompletionOwnerProof({
				backend: {
					...this.schemaBackend,
					all: async <T>({ sql, values }: AuthLinkStatement) =>
						this.db.prepare(sql).all(...values) as T[],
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
		const bindings = this.db
			.prepare(`SELECT DISTINCT requested.scope_id, scope.authority_type,
				scope.coordinator_id, scope.group_id, scope.status
			 FROM (SELECT json_extract(value, '$.scope_id') AS scope_id
				FROM json_each(?, '$.project_mappings')) AS requested
			 LEFT JOIN coordinator_scopes AS scope ON scope.scope_id = requested.scope_id`)
			.all(manifestJson) as CoordinatorLegacyTeamCompletionScopeBinding[];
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
		const row = this.db
			.prepare(`SELECT manifest_json FROM coordinator_legacy_team_completions
				WHERE group_id = ? AND candidate_ref = ?`)
			.get(normalizedGroupId, normalizedCandidateRef) as { manifest_json: string } | undefined;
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
		const stats = this.db
			.prepare(`SELECT
				COUNT(*) AS record_count,
				COALESCE(SUM(
					LENGTH(CAST(group_id AS BLOB)) + LENGTH(CAST(manifest_json AS BLOB))
				), 0) AS batch_bytes,
				COALESCE(MAX(LENGTH(CAST(manifest_json AS BLOB))), 0) AS max_manifest_bytes
			FROM coordinator_legacy_team_completions
			WHERE group_id IN (${placeholders})`)
			.get(...normalizedGroupIds) as {
			record_count: number;
			batch_bytes: number;
			max_manifest_bytes: number;
		};
		if (
			stats.record_count > COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_RECORDS ||
			stats.batch_bytes > COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BATCH_BYTES ||
			stats.max_manifest_bytes > COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES
		) {
			throw new Error("completion_results_too_large");
		}
		const rows = this.db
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
			.all(...normalizedGroupIds, ...normalizedGroupIds) as Array<{
			group_id: string;
			manifest_json: string;
		}>;
		if (rows.length === 0 && stats.record_count > 0) {
			throw new Error("completion_results_too_large");
		}
		if (rows.length > COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_RECORDS) {
			throw new Error("completion_results_too_large");
		}
		const batchBytes = rows.reduce(
			(total, row) =>
				total + Buffer.byteLength(row.group_id) + Buffer.byteLength(row.manifest_json),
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
		return captureControllerHistory(
			input,
			async <T>(sql: string, values: string[]) => this.db.prepare(sql).all(...values) as T[],
		);
	}

	async upsertPresence(opts: CoordinatorUpsertPresenceInput): Promise<CoordinatorPresenceRecord> {
		const now = new Date();
		const expiresAt = new Date(now.getTime() + opts.ttlS * 1000).toISOString();
		const normalized = mergeCoordinatorAddresses([], opts.addresses);
		this.db
			.prepare(`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at, capabilities_json)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(group_id, device_id) DO UPDATE SET
					addresses_json = excluded.addresses_json,
					last_seen_at = excluded.last_seen_at,
					expires_at = excluded.expires_at,
					capabilities_json = excluded.capabilities_json`)
			.run(
				opts.groupId,
				opts.deviceId,
				JSON.stringify(normalized),
				now.toISOString(),
				expiresAt,
				JSON.stringify(opts.capabilities ?? {}),
			);
		return {
			group_id: opts.groupId,
			device_id: opts.deviceId,
			addresses: normalized,
			expires_at: expiresAt,
		};
	}

	async listGroupPeers(
		groupId: string,
		requestingDeviceId: string,
	): Promise<CoordinatorPeerRecord[]> {
		try {
			return this.readGroupPeers(groupId, requestingDeviceId);
		} catch {
			throw new Error("peer_discovery_unavailable");
		}
	}

	private readGroupPeers(groupId: string, requestingDeviceId: string): CoordinatorPeerRecord[] {
		const now = new Date();
		const rows = this.db
			.transaction(() => {
				const captured = capturePeerEnrollments(
					this.db
						.prepare(CAPTURE_PEER_ENROLLMENTS_SQL)
						.all(groupId, requestingDeviceId) as CapturedPeerEnrollment[],
				);
				const candidates = captured.map((row) => ({
					...row,
					keyId: enrollmentRevocationKeyId(row.public_key),
				}));
				return requirePeerDiscoveryRows(
					this.db
						.prepare(READ_CURRENT_PEERS_SQL)
						.all(JSON.stringify(candidates), groupId, requestingDeviceId),
				);
			})
			.immediate();
		return rows.map((row) => {
			const expiresRaw = String(row.expires_at ?? "").trim();
			let stale = true;
			if (expiresRaw) {
				const expiresAt = new Date(expiresRaw);
				stale = Number.isNaN(expiresAt.getTime()) || expiresAt <= now;
			}
			const addresses = stale
				? []
				: mergeCoordinatorAddresses(
						[],
						JSON.parse((row.addresses_json as string) || "[]") as string[],
					);
			return {
				device_id: String(row.device_id ?? ""),
				public_key: String(row.public_key ?? ""),
				fingerprint: String(row.fingerprint ?? ""),
				display_name: (row.display_name as string | null) ?? null,
				addresses,
				last_seen_at: (row.last_seen_at as string | null) ?? null,
				expires_at: (row.expires_at as string | null) ?? null,
				stale,
				capabilities: JSON.parse((row.capabilities_json as string) || "{}") as Record<
					string,
					unknown
				>,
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
	invitationRemovalFence,
	invitationRemovalNeedsLift,
	joinRequestCreationGuard,
	joinRequestRemovalFence,
	liftInvitationRemovals,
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
