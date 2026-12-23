/**
 * Sync routes — status, peers, actors, attempts, pairing, mutations.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import type {
	CoordinatorBootstrapGrantVerification,
	CoordinatorConsumedTeamInvite,
	CoordinatorEnrollment,
	CoordinatorEnrollmentReconcileResult,
	CoordinatorScope,
	CoordinatorScopeMembership,
	CoordinatorTeamMemberRemoval,
	DeviceIdentityBindingCommitRequestV1,
	DeviceIdentityBindingPreviewRequestV1,
	DeviceIdentityCoordinatorEvidence,
	DeviceIdentityInventoryInput,
	InboundScopeRejection,
	LegacyPairingAssignmentConversionResult,
	MaintenanceJobSnapshot,
	MemoryStore,
	ProjectScopeGuardrailWarning,
	ProjectScopeInventoryProject,
	ProjectWithdrawalState,
	ReassignScopeCapability,
	RecipientPolicyBoundaryDependencies,
	RecipientPolicyCoordinatorEffectReceipt,
	RecipientPolicyOnboardingPreviewV1,
	RecipientPolicyPeerCapability,
	RecipientPolicyReconcilerEffects,
	RecipientPolicyReviewDecisionV1,
	RecipientPolicyReviewResolveRequestV1,
	RecipientReviewedIntentV1,
	ReplicationOp,
	RepositoryIdentitySnapshot,
	SemanticIndexDiagnostics,
	ShareOperationLifecycleStepInput,
	ShareOperationPlan,
	SharePersonIntent,
	ShareProjectIntent,
	SyncScopeRefusalReason,
	SyncScopeResetReason,
	UpsertProjectScopeMappingInput,
} from "@codemem/core";
import {
	ACCESS_CLEANUP_OP_TYPE,
	addSyncScopeToBoundary,
	analyzeProjectScopeMappingChangeGuardrails,
	analyzeProjectScopeMappingChangesGuardrails,
	analyzeProjectScopeMappingDeletionGuardrails,
	applyPeerReplicationOps,
	assertLocalCaptureAdoptionActors,
	buildAuthHeaders,
	buildBaseUrl,
	buildDirectPeerAuthHeaders,
	buildPairingPayload,
	COORDINATOR_FREE_BINDING_UNVERIFIED,
	COORDINATOR_FREE_LANE,
	COORDINATOR_FREE_WITNESS_UNAVAILABLE,
	COORDINATOR_JOIN_CONFIRMATION_REQUIRED,
	CoordinatorJoinConfirmationRequiredError,
	CoordinatorReciprocalApprovalRequestChangedError,
	CoordinatorUrlRefusedError,
	canonicalRepositoryProjectIdentity,
	canonicalWorkspaceIdentity,
	claimRecipientPolicyActorMutations,
	claimRecipientPolicyPublicationMutation,
	cleanupNonces,
	clearMovedDeviceTeamDecisions,
	commitDeviceIdentityBindings,
	commitRecipientPolicyEdges,
	completeCoordinatorDeviceSetup,
	convertLegacyPairingAssignments,
	coordinatorAdminReadiness,
	coordinatorArchiveGroupAction,
	coordinatorCreateAddDeviceInviteAction,
	coordinatorCreateGroupAction,
	coordinatorCreateInviteAction,
	coordinatorCreateScopeAction,
	coordinatorDisableDeviceAction,
	coordinatorEnableDeviceAction,
	coordinatorGrantScopeMembershipAction,
	coordinatorImportInviteAction,
	coordinatorListBootstrapGrantsAction,
	coordinatorListConsumedTeamInvitesAction,
	coordinatorListDevicesAction,
	coordinatorListGroupsAction,
	coordinatorListJoinRequestsAction,
	coordinatorListProjectSpacesAction,
	coordinatorListReviewedRecipientInviteEvidenceAction,
	coordinatorListScopeMembershipsAction,
	coordinatorListScopesAction,
	coordinatorListTeamMemberRemovalsAction,
	coordinatorReadTeamGroupBindingsAction,
	coordinatorRemoveDeviceAction,
	coordinatorRenameDeviceAction,
	coordinatorRenameGroupAction,
	coordinatorReviewJoinRequestAction,
	coordinatorRevokeBootstrapGrantAction,
	coordinatorRevokeScopeMembershipAction,
	coordinatorSetProjectSpaceAction,
	coordinatorUnarchiveGroupAction,
	coordinatorUpdateScopeAction,
	countShareableProjectMemories,
	countUnattributedImportedProjectMemories,
	createCoordinatorReciprocalApproval,
	createProjectReaders,
	DEFAULT_TIME_WINDOW_S,
	DeviceIdentityError,
	decodeInviteForImport,
	decodeInvitePayload,
	defaultSpaceScopeIdForGroup,
	deleteProjectScopeSettingsMapping,
	diagnoseStalePeerReceivedRows,
	directSyncRefusalCode,
	ensureDeviceIdentity,
	entriesWithinLimit,
	executeShareProvisioning,
	extractInvitePayload,
	extractReplicationOps,
	type FilterReplicationSkipped,
	filterReplicationOpsForSyncWithStatus,
	fingerprintPublicKey,
	firstPeerAddressWithPath,
	formatHostPort,
	friendlyDeviceName,
	getCoordinatorGroupPreference,
	getEffectiveCachedScopeAuthorization,
	getRecipientPolicyAuthorityState,
	getSyncResetState,
	type InboundScopeRejectionPeerSummary,
	inviteTokenDigest,
	isCoordinatorAdminDevice,
	isPeerTrustBindingCompatible,
	isProjectScopeWithdrawn,
	isProjectSyncEnablementError,
	isScopedSyncCapability,
	LEGACY_SHARED_REVIEW_SCOPE_ID,
	LOCAL_DEFAULT_SCOPE_ID,
	LOCAL_SYNC_CAPABILITY,
	LOCAL_SYNC_FEATURES,
	LocalIdentitySupersededError,
	legacyPairingAssignmentsConverted,
	legacySourceTransportScopes,
	listAuthorizedScopesForPeer,
	type listDeviceIdentityInventory,
	listInboundScopeRejections,
	listLegacyRecipientPolicyProjections,
	listPerPeerScopeSyncState,
	listProjectScopeCandidates,
	listProjectScopeInventory,
	listProjectScopeSettingsMappings,
	listRecipientPolicyIntent,
	listSharingDomainSettingsScopes,
	loadMemorySnapshotPageForPeer,
	loadPrivateKey,
	loadPrivateKeyKeychain,
	loadPublicKey,
	loadReplicationOpsForPeer,
	loadRuntimeSigningPublicKey,
	lookupCoordinatorPeers,
	markCoordinatorManaged,
	mergeAddresses,
	migrateRecipientPolicyIntent,
	mutateCodememConfigFile,
	negotiateSyncCapability,
	newPairingFiltersNeedAdmin,
	normalizeAddress,
	normalizeHumanPresentationName,
	normalizeSyncCapability,
	normalizeSyncFeatures,
	normalizeTeammateName,
	parseAcceptedProjectIntent,
	parseBootstrapExpiry,
	parseReassignScopePayload,
	parseRecipientPolicyEdgeCommitRequest,
	parseSyncScopeRequest,
	peerAddressPathMessage,
	peerFacingScopeResetReason,
	peerTransportExecutor,
	persistShareOperation,
	personalScopeGrantStatusForPeer,
	planShareOperation,
	previewDeviceIdentityBindings,
	previewRecipientPolicyEdges,
	previewRecipientPolicyOnboarding,
	previewRecipientPolicyOnboardingFromReviewedIntent,
	projectIdentityLocal,
	projectScopeMappingSavesOnlyNarrow,
	projectShareLifecycle,
	projectWithdrawalStates,
	provisionRecipientPolicyBoundary,
	RECIPIENT_POLICY_BOUNDARY_ASSIGNED_ELSEWHERE,
	RECIPIENT_POLICY_GROUP_SELECTION_REQUIRED,
	RECIPIENT_POLICY_PROJECT_IDENTITY_LOCAL,
	RECIPIENT_POLICY_PROJECT_MAPPING_CONFLICT,
	RECIPIENT_POLICY_SHARED_SCOPE_CODE,
	RecipientPolicyEdgeRequestError,
	RecipientPolicyTeamRenameError,
	RemoteCoordinatorRequestError,
	readCodememConfigFile,
	readCoordinatorSyncConfig,
	readPeerTransportPolicy,
	readViewerPidFile,
	reassignProjectScopeInventoryProject,
	recipientInviteAuthoritativeIdentityId,
	recipientPolicyBoundaryRefusal,
	recipientReviewedIntentDigest,
	reconcileCoordinatorEnrollmentSnapshot,
	type reconcileRecipientPolicyProject,
	reconcileShareOperationAcceptance,
	recordDeviceCoordinatorHistory,
	recordHighestObservedDirectSignatureVersion,
	recordNonce,
	recordPairingTransportEvidence,
	recordProjectSpacesWith,
	recordSyncTransferObservation,
	refreshAuthorizedCoordinatorPeerTrust,
	refreshConfiguredScopeMembershipCache,
	refreshRequestedProjectSpaces,
	rejectInboundScopeFailures,
	removePeerFromThisDevice,
	renameRecipientPolicyTeam,
	repositoryIdentitiesByWorkspace,
	repositoryIdentityForWorkspace,
	requestJson,
	resolveKeyPaths,
	resolveRecipientPolicyReview,
	resolveRecipientPolicyReviewBulk,
	resolveVisibleScopeIds,
	runSyncPass,
	SCOPE_MEMBERSHIP_REVOCATION_LIMITATION,
	SYNC_AUTHORIZATION_REFRESH_HEADER,
	SYNC_CAPABILITY_HEADER,
	SYNC_FEATURES_HEADER,
	SYNC_SCOPE_QUERY_PARAM,
	SyncEntryTooLargeError,
	schema,
	scopeAuthorizationFailureReason,
	scopesWrittenByInboundOp,
	serializeRecipientPolicyTeamMutation,
	setPeerProjectFilterChecked,
	summarizeInboundScopeRejections,
	supportsSyncFeature,
	TRANSFER_PAUSED_ERROR,
	TRANSFER_PAUSED_STATUS,
	TransferPausedError,
	tableExists,
	teamIdsForBindingRead,
	teamInvitationGroup,
	transitionedTransferAllowed,
	updatePeerAddresses,
	upsertCoordinatorGroupPreference,
	upsertProjectScopeSettingsMappings,
	VERSION,
	verifiedLocalKeyId,
	verifyDirectPeerSignature,
	verifyRecipientReviewedIntent,
	verifySignature,
	wakeRecipientPoliciesForIdentities,
	wakeRecipientPoliciesForProjectIdentities,
} from "@codemem/core";
import type { SyncPeerReachabilityResolver } from "@codemem/core/internal/relay-runtime";
import {
	type LegacySourceCutoffSelection,
	legacySourceGenerationFields,
	PRIVATE_PROJECT_ASSIGNMENT_PATH,
	parseAccessCleanupPayload,
	privateAssignmentFields,
	readLegacySourceBodyAdmission,
	readLegacySourceQueryAdmission,
	readPreparedLegacyAssignment,
	readPrivateAssignmentQuery,
	readPrivateProjectAssignment,
	requireLegacySourceAdmission,
} from "@codemem/core/internal/relay-runtime";
import {
	type CoordinatorEnrollmentConfig,
	captureCoordinatorEnrollmentContext,
} from "../application/coordinator-enrollment-context.js";
import {
	type AdvancePendingProjectSharesResult,
	type AdvanceProjectShareOperationResult,
	advancePendingProjectSharesOperation,
	PROJECT_INVITE_OWNER_CONFLICT_ERRORS,
	type ReconcileRecipientPolicyProjectsResult,
	reconcileRecipientPolicyProjectsOperation,
} from "../application/coordinator-maintenance.js";
import { readPeerSyncHealth } from "../application/sync-health.js";
import { buildSyncStatusResponse, type SyncRuntimeStatus } from "../application/sync-status.js";
import { snapshotErrorStatus, snapshotPageRequest } from "../snapshot-source.js";
import {
	type ChannelBinding,
	channelBinding,
	channelRouteAllowed,
	entryByteLimit,
	noiseActive,
	PLAIN_DIRECT_MODE,
	requiresScope,
	type SyncServerMode,
	servesLegacyPlaintext,
} from "../sync-server-mode.js";
import { serveCoordinatorFree } from "./coordinator-free-lane.js";
import { COORDINATOR_JOIN_CONFIRMATION } from "./coordinator-join-confirmation.js";

export type {
	AdvancePendingProjectSharesResult,
	AdvanceProjectShareOperationResult,
	ReconcileRecipientPolicyProjectsResult,
} from "../application/coordinator-maintenance.js";

import { and, desc, eq, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { type Context, Hono } from "hono";
import { queryBool, queryInt, safeJsonList } from "../helpers.js";
import { networkAdminRefused } from "../network-admin-guard.js";
import type { InMemoryRequestRateLimiter } from "../request-rate-limit.js";
import { readInventoryWithRejoinEvidence } from "./device-rejoin-evidence.js";
import { deviceRenameRoutes, listAllEnrollments } from "./device-rename.js";
import { legacyTeamCandidateGroupDescriptors, normalizedCoordinatorId } from "./team-setup.js";

export type StoreFactory = () => MemoryStore;
export type DeviceIdentityCoordinatorEvidenceLoader =
	() => Promise<DeviceIdentityCoordinatorEvidence>;
export interface SyncRoutesOptions {
	deviceLifecycleActions?: boolean;
	syncReachability?: SyncPeerReachabilityResolver;
	loadDeviceIdentityCoordinatorEvidence?: DeviceIdentityCoordinatorEvidenceLoader;
	onRecipientPolicyTeamRenamed?: () => void;
	readCoordinatorConfig?: typeof readCoordinatorSyncConfig;
	runManualCoordinatorRefresh?: ManualCoordinatorRefresh;
	renameCoordinatorGroup?: typeof coordinatorRenameGroupAction;
}

type ManualCoordinatorRefresh = <T>(work: () => Promise<T>) => Promise<T>;
const runRefreshDirectly: ManualCoordinatorRefresh = (work) => work();
type SafeSkippedSyncDetail = Pick<
	FilterReplicationSkipped,
	"reason" | "skipped_count" | "scope_id" | "project" | "visibility"
>;

interface ManualSyncOptions {
	readonly resolver: SyncPeerReachabilityResolver | undefined;
	readonly config: ReturnType<typeof readCoordinatorSyncConfig>;
	readonly runRefresh: ManualCoordinatorRefresh;
	refreshFailed: boolean;
}

async function refreshManualSyncAuthorization(store: MemoryStore, options: ManualSyncOptions) {
	if (options.refreshFailed) return;
	const refreshed = await options
		.runRefresh(() =>
			refreshConfiguredScopeMembershipCache(store.db, options.config, {
				keysDir: syncKeysDir(),
				dbPath: store.dbPath,
				onlyIfStale: true,
			}),
		)
		.catch((error) => {
			options.refreshFailed = true;
			throw error;
		});
	options.refreshFailed = refreshed.status !== "refreshed" && refreshed.status !== "skipped";
}

async function manualSyncReachability(
	store: MemoryStore,
	peerId: string,
	options: ManualSyncOptions,
) {
	const { resolver } = options;
	let route: ReturnType<SyncPeerReachabilityResolver["forPeer"]>;
	try {
		if (!resolver) return undefined;
		await refreshManualSyncAuthorization(store, options);
		route = resolver.forPeer(store.db, peerId);
	} catch {
		route = resolver?.routeOnFailure?.(store.db, peerId);
	}
	if (!route) return undefined;
	const signals = [resolver?.signal, route.signal].filter(
		(signal): signal is AbortSignal => signal !== undefined,
	);
	return {
		...route,
		signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
		// Manual retries start a fresh pass, just like daemon ticks.
		deadlineMs: undefined,
	};
}

async function runManualSyncPass(store: MemoryStore, peerId: string, options: ManualSyncOptions) {
	// Match the daemon's signing keys, including a configured CODEMEM_KEYS_DIR.
	return runSyncPass(store.db, peerId, {
		keysDir: syncKeysDir(),
		dbPath: store.dbPath,
		scanner: store.scanner,
		reachability: await manualSyncReachability(store, peerId, options),
	});
}

function manualSyncPeerIds(store: MemoryStore, body: Record<string, unknown>): string[] | null {
	const address = typeof body.address === "string" ? body.address.trim() : "";
	if (address) {
		const peerId = findPeerDeviceIdForAddress(store, address);
		return peerId ? [peerId] : null;
	}
	const requested = typeof body.peer_device_id === "string" ? body.peer_device_id.trim() : "";
	const rows = requested
		? store.db
				.prepare("SELECT peer_device_id FROM sync_peers WHERE peer_device_id = ?")
				.all(requested)
		: store.db.prepare("SELECT peer_device_id FROM sync_peers").all();
	return (rows as { peer_device_id: string | null }[])
		.map((row) => String(row.peer_device_id ?? "").trim())
		.filter(Boolean);
}

function manualSyncHandler(
	getStore: StoreFactory,
	options: Pick<SyncRoutesOptions, "syncReachability" | "runManualCoordinatorRefresh">,
) {
	const runRefresh = options.runManualCoordinatorRefresh ?? runRefreshDirectly;
	return async (c: Context) => {
		const store = getStore();
		let body: Record<string, unknown> = {};
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			body = {};
		}
		const config = readCoordinatorSyncConfig();
		if (!config.syncEnabled) return c.json({ error: "sync_disabled" }, 403);
		const peerIds = manualSyncPeerIds(store, body);
		if (!peerIds) return c.json({ error: "unknown peer address" }, 404);
		const items = [] as Array<Record<string, unknown>>;
		const manualSyncOptions = {
			resolver: options.syncReachability,
			config,
			runRefresh,
			refreshFailed: false,
		};
		for (const peerId of peerIds) {
			const result = await runManualSyncPass(store, peerId, manualSyncOptions);
			items.push({
				peer_device_id: peerId,
				...result,
				skippedOut: undefined,
				skipped_out: safeSkippedSyncDetail(result.skippedOut),
			});
		}
		return c.json({ items });
	};
}

function safeSkippedSyncDetail(
	detail: FilterReplicationSkipped | null | undefined,
): SafeSkippedSyncDetail | null {
	if (!detail) return null;
	return {
		reason: detail.reason,
		skipped_count: detail.skipped_count,
		scope_id: detail.scope_id ?? null,
		project: detail.project ?? null,
		visibility: detail.visibility ?? null,
	};
}

interface SyncProtocolRouteOptions {
	mode?: SyncServerMode;
	legacySourceOpsScopeIds?: ReadonlySet<string>;
	legacySourceChannelOpsScopeIds?: ReadonlySet<string>;
	legacySourceChannelSnapshotScopeIds?: ReadonlySet<string>;
	legacySourceChannelPostScopeIds?: ReadonlySet<string>;
	legacySourceSnapshotScopeIds?: ReadonlySet<string>;
	legacySourcePostScopeIds?: ReadonlySet<string>;
	privateProjectAssignment?: boolean;
	routeRateLimit?: {
		limiter: InMemoryRequestRateLimiter;
		readLimit: number;
		mutationLimit: number;
		unauthenticatedReadLimit: number;
		unauthenticatedMutationLimit: number;
	};
}

const SYNC_STALE_AFTER_SECONDS = 10 * 60;
const SYNC_PROTOCOL_VERSION = "2";
const LEGACY_SYNC_ACTOR_DISPLAY_NAME = "Legacy synced peer";
const LEGACY_SHARED_WORKSPACE_ID = "shared:legacy";

/** Why a decoded pairing payload can't be saved, or null when it can. */
function pairingPayloadProblem(payload: {
	deviceId: string;
	fingerprint: string;
	publicKey: string;
	addresses: string[];
}): string | null {
	const { deviceId, fingerprint, publicKey, addresses } = payload;
	if (!deviceId || !fingerprint || !publicKey || addresses.length === 0)
		return "Pairing payload missing device_id, fingerprint, public_key, or addresses";
	if (fingerprintPublicKey(publicKey) !== fingerprint)
		return "Pairing payload fingerprint mismatch";
	const withPath = firstPeerAddressWithPath(addresses);
	return withPath ? peerAddressPathMessage(withPath) : null;
}

/**
 * Attempt to decode a pasted string as a device-pairing payload.
 *
 * Returns:
 *   - `{ kind: "pair", ... }` when the payload base64-decodes to JSON with
 *     the expected pairing shape AND the fingerprint matches the public
 *     key.
 *   - `{ kind: "invalid-pair", error }` when the payload looked like a
 *     pairing payload but failed validation — the caller should 400 this
 *     rather than falling back to coordinator-invite handling.
 *   - `null` when the string is not a pairing payload at all.
 */
function tryParsePairingPayload(value: string):
	| {
			kind: "pair";
			device_id: string;
			fingerprint: string;
			public_key: string;
			addresses: string[];
			payload: Record<string, unknown>;
	  }
	| { kind: "invalid-pair"; error: string }
	| null {
	// Accept both shapes the CLI can emit:
	//   - raw JSON (`codemem sync pair --payload-only`)
	//   - base64-encoded JSON (the inner blob inside the shell pipe wrapper)
	let parsed: Record<string, unknown>;
	if (value.trimStart().startsWith("{")) {
		try {
			parsed = JSON.parse(value) as Record<string, unknown>;
		} catch {
			return null;
		}
	} else {
		let decoded: string;
		try {
			decoded = Buffer.from(value, "base64").toString("utf8");
		} catch {
			return null;
		}
		if (!decoded?.trimStart().startsWith("{")) return null;
		try {
			parsed = JSON.parse(decoded) as Record<string, unknown>;
		} catch {
			return null;
		}
	}
	const deviceId = String(parsed.device_id ?? "").trim();
	const fingerprint = String(parsed.fingerprint ?? "").trim();
	const publicKey = String(parsed.public_key ?? "").trim();
	// If the JSON doesn't carry any of the pairing discriminators, treat
	// it as a different kind of payload (e.g. a coordinator invite happened
	// to be JSON-encoded directly). Let the caller keep trying.
	if (!deviceId && !fingerprint && !publicKey) return null;
	const rawAddresses = Array.isArray(parsed.addresses) ? parsed.addresses : [];
	const addresses = rawAddresses
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim());
	const problem = pairingPayloadProblem({ deviceId, fingerprint, publicKey, addresses });
	if (problem) return { kind: "invalid-pair", error: problem };
	return {
		kind: "pair",
		device_id: deviceId,
		fingerprint,
		public_key: publicKey,
		addresses,
		payload: parsed,
	};
}

type ParsedPairingPayload = Extract<ReturnType<typeof tryParsePairingPayload>, { kind: "pair" }>;

/** Pins the payload's key and records what the payload says about Noise, together. */
function savePairingPayload(store: MemoryStore, pairing: ParsedPairingPayload): void {
	store.db.transaction(() => {
		updatePeerAddresses(store.db, pairing.device_id, pairing.addresses, {
			pinnedFingerprint: pairing.fingerprint,
			publicKey: pairing.public_key,
			replaceTrust: true,
		});
		recordPairingTransportEvidence(store.db, pairing.device_id, pairing.payload);
	})();
}

/** The shared pairing payload plus the viewer's filter hint. */
function pairingPayloadBody(input: {
	deviceId: string;
	fingerprint: string;
	publicKey: string | undefined;
	config: ReturnType<typeof readCoordinatorSyncConfig>;
}) {
	return {
		...buildPairingPayload({
			deviceId: input.deviceId,
			fingerprint: input.fingerprint,
			publicKey: input.publicKey ?? "",
			addresses: pairingAdvertiseAddresses(input.config),
		}),
		pairing_filter_hint: PAIRING_FILTER_HINT,
	};
}

async function inspectPairingInvite(c: Context, next: () => Promise<void>) {
	const body = await parseViewerJsonBody(c);
	if (typeof body?.invite !== "string") return c.json({ error: "invite_invalid" }, 400);
	try {
		const shellMatch = body.invite.match(
			/echo\s+['"]([A-Za-z0-9+/=]+)['"]\s*\|\s*base64\s+-d\s*\|\s*codemem/,
		);
		const pairing = tryParsePairingPayload(shellMatch?.[1]?.trim() || body.invite.trim());
		if (pairing?.kind === "invalid-pair") return c.json({ error: pairing.error }, 400);
		if (pairing?.kind !== "pair") {
			decodeInvitePayload(extractInvitePayload(body.invite));
			return next();
		}
		return c.json({
			kind: "pair",
			device_id: pairing.device_id,
			fingerprint: pairing.fingerprint,
			addresses: pairing.addresses,
		});
	} catch (error) {
		return c.json({ error: safeRecipientInviteError(error) }, 400);
	}
}

export function coordinatorAdminStatusPayload(
	config: ReturnType<typeof readCoordinatorSyncConfig> = readCoordinatorSyncConfig(),
) {
	const groups = config.syncCoordinatorGroups;
	const activeGroup = groups[0] ?? null;
	const hasGroups = groups.length > 0;
	const hasAdminSecret = Boolean(config.syncCoordinatorAdminSecret);
	return {
		readiness: coordinatorAdminReadiness(config),
		coordinator_url: config.syncCoordinatorUrl || null,
		groups,
		active_group: activeGroup,
		has_admin_secret: hasAdminSecret,
		has_groups: hasGroups,
	};
}

async function ensureDefaultSpaceForTeam(opts: {
	store: MemoryStore;
	config: ReturnType<typeof readCoordinatorSyncConfig>;
	groupId: string;
	displayName: string | null;
}): Promise<{
	scope: CoordinatorScope | null;
	membership: CoordinatorScopeMembership | null;
	preferences: ReturnType<typeof upsertCoordinatorGroupPreference>;
}> {
	const coordinatorId = opts.config.syncCoordinatorUrl || null;
	if (!coordinatorId) throw new Error("coordinator_not_configured");
	const scopeId = defaultSpaceScopeIdForGroup(opts.groupId);
	const label = opts.displayName || opts.groupId;
	const existingScopes = await coordinatorListScopesAction({
		groupId: opts.groupId,
		includeInactive: false,
		remoteUrl: opts.config.syncCoordinatorUrl || null,
		adminSecret: opts.config.syncCoordinatorAdminSecret || null,
	});
	const existingScope = existingScopes.find((scope) => scope.scope_id === scopeId) ?? null;
	const scope =
		existingScope ??
		(await coordinatorCreateScopeAction({
			groupId: opts.groupId,
			scopeId,
			label,
			kind: "team_default",
			authorityType: "coordinator",
			coordinatorId,
			membershipEpoch: 1,
			status: "active",
			remoteUrl: opts.config.syncCoordinatorUrl || null,
			adminSecret: opts.config.syncCoordinatorAdminSecret || null,
		}));
	const [deviceId] = ensureDeviceIdentity(opts.store.db, { keysDir: syncKeysDir() });
	const membership = await coordinatorGrantScopeMembershipAction({
		effectId: `team-default-grant:${opts.groupId}:${scopeId}:${deviceId}:1`,
		groupId: opts.groupId,
		scopeId,
		deviceId,
		role: "admin",
		membershipEpoch: 1,
		coordinatorId,
		remoteUrl: opts.config.syncCoordinatorUrl || null,
		adminSecret: opts.config.syncCoordinatorAdminSecret || null,
	});
	const preferences = upsertCoordinatorGroupPreference(opts.store.db, {
		coordinator_id: coordinatorId,
		group_id: opts.groupId,
		default_space_scope_id: scopeId,
	});
	return { scope, membership, preferences };
}

function configuredGroups(config: Record<string, unknown>): string[] {
	const rawGroups = config.sync_coordinator_groups;
	if (Array.isArray(rawGroups)) {
		return rawGroups.map((group) => String(group).trim()).filter(Boolean);
	}
	if (typeof rawGroups === "string") {
		return rawGroups
			.split(",")
			.map((group) => group.trim())
			.filter(Boolean);
	}
	if (typeof config.sync_coordinator_group === "string" && config.sync_coordinator_group.trim()) {
		return [config.sync_coordinator_group.trim()];
	}
	return [];
}

function removeConfiguredCoordinatorGroup(groupId: string): string[] {
	const targetGroup = groupId.trim();
	if (!targetGroup) return [];
	let nextGroups: string[] = [];
	mutateCodememConfigFile((config) => {
		const groups = configuredGroups(config);
		nextGroups = groups.filter((group) => group !== targetGroup);
		const configuredGroup = String(config.sync_coordinator_group ?? "").trim();
		const removesPluralGroup = nextGroups.length !== groups.length;
		const removesSingularGroup = configuredGroup === targetGroup;
		if (!removesPluralGroup && !removesSingularGroup) return undefined;
		config.sync_coordinator_groups = nextGroups;
		if (removesSingularGroup) {
			if (nextGroups.length) config.sync_coordinator_group = nextGroups[0];
			else delete config.sync_coordinator_group;
		}
		return config;
	});
	return nextGroups;
}

function normalizePreferenceList(value: unknown): string[] | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (!Array.isArray(value)) return undefined;
	const cleaned = value.map((item) => String(item ?? "").trim()).filter((item) => item.length > 0);
	return cleaned.length === 0 ? null : cleaned;
}

function optionalBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

/** Reads a coordinator group preferences save the way its route always has. */
function parseGroupPreferenceInput(body: Record<string, unknown>) {
	const defaultSpaceScopeId =
		body.default_space_scope_id === undefined
			? undefined
			: optionalViewerString(body, "default_space_scope_id");
	return {
		projects_include: normalizePreferenceList(body.projects_include),
		projects_exclude: normalizePreferenceList(body.projects_exclude),
		auto_seed_scope: optionalBoolean(body.auto_seed_scope),
		default_space_scope_id: defaultSpaceScopeId,
	};
}

/** The configured coordinator is still `coordinatorId`, and this device still holds its admin secret. */
function sameAdminCoordinator(coordinatorId: string): boolean {
	const status = coordinatorAdminStatusPayload(readCoordinatorSyncConfig());
	return status.coordinator_url === coordinatorId && !coordinatorAdminUnavailable(status);
}

/**
 * Viewer coordinator actions run only against the configured coordinator with the
 * admin secret. Without a URL, the shared actions would fall back to a coordinator
 * database on this machine, which only the CLI should administer.
 */
function coordinatorAdminUnavailable(status: ReturnType<typeof coordinatorAdminStatusPayload>): {
	body: Record<string, unknown>;
	httpStatus: 400;
} | null {
	if (status.readiness === "not_configured") {
		return { body: { error: "coordinator_not_configured", status }, httpStatus: 400 };
	}
	if (!status.has_admin_secret) {
		return { body: { error: "coordinator_admin_secret_missing", status }, httpStatus: 400 };
	}
	return null;
}

function recipientInviteCreationUnavailable(
	status: ReturnType<typeof coordinatorAdminStatusPayload>,
	kind: RecipientInviteKind,
): { body: Record<string, unknown>; httpStatus: 400 } | null {
	if (status.readiness === "not_configured") {
		return { body: { error: "coordinator_not_configured", status }, httpStatus: 400 };
	}
	if (!status.has_groups) {
		return { body: { error: "coordinator_group_missing", status }, httpStatus: 400 };
	}
	if (kind === "team_member" && !status.has_admin_secret) {
		return { body: { error: "coordinator_admin_secret_missing", status }, httpStatus: 400 };
	}
	return null;
}

export async function parseViewerJsonBody(
	c: Context,
	options: { allowEmpty?: boolean } = {},
): Promise<Record<string, unknown> | null> {
	const raw = await c.req.text();
	if (!raw.trim()) return options.allowEmpty ? {} : null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

function optionalViewerString(body: Record<string, unknown>, key: string): string | null {
	const value = body[key];
	if (value == null) return null;
	return String(value).trim() || null;
}

function optionalViewerStrictString(body: Record<string, unknown>, key: string): string | null {
	const value = body[key];
	if (value == null) return null;
	if (typeof value !== "string") throw new Error(`${key} must be string`);
	return value.trim() || null;
}

function optionalViewerStringList(body: Record<string, unknown>, key: string): string[] {
	const value = body[key];
	if (value == null) return [];
	if (!Array.isArray(value)) throw new Error(`${key} must be an array of strings`);
	return [
		...new Set(
			value
				.map((item) => {
					if (typeof item !== "string") throw new Error(`${key} must be an array of strings`);
					return item.trim();
				})
				.filter(Boolean),
		),
	];
}

function optionalViewerNumber(body: Record<string, unknown>, key: string): number | null {
	const value = body[key];
	if (value == null || value === "") return null;
	const number = typeof value === "number" ? value : Number(value);
	return Number.isFinite(number) ? Math.trunc(number) : Number.NaN;
}

function coordinatorAdminMembershipEffectId(
	action: "grant" | "revoke",
	attemptId: string,
	input: {
		groupId: string;
		scopeId: string;
		deviceId: string;
		role?: string | null;
		membershipEpoch: number | null;
		coordinatorId?: string | null;
		manifestIssuerDeviceId?: string | null;
		manifestHash: string | null;
		signedManifestJson: string | null;
	},
): string {
	const fingerprint = createHash("sha256")
		.update(
			JSON.stringify({
				action,
				attemptId,
				groupId: input.groupId,
				scopeId: input.scopeId,
				deviceId: input.deviceId,
				role: input.role ?? null,
				membershipEpoch: input.membershipEpoch,
				coordinatorId: input.coordinatorId ?? null,
				manifestIssuerDeviceId: input.manifestIssuerDeviceId ?? null,
				manifestHash: input.manifestHash,
				signedManifestJson: input.signedManifestJson,
			}),
		)
		.digest("hex");
	return `viewer-admin-membership:${action}:${fingerprint}`;
}

function optionalViewerInteger(body: Record<string, unknown>, key: string): number | null {
	const value = body[key];
	if (value == null || value === "") return null;
	const number = typeof value === "number" ? value : Number(value);
	return Number.isInteger(number) ? number : Number.NaN;
}

function missingGuardrailConfirmations(
	warnings: ProjectScopeGuardrailWarning[],
	confirmedTokens: string[],
): ProjectScopeGuardrailWarning[] {
	const confirmed = new Set(confirmedTokens);
	return warnings.filter(
		(warning) =>
			warning.requires_confirmation &&
			(!warning.confirmation_token || !confirmed.has(warning.confirmation_token)),
	);
}

function mappingGuardrailChallenge(
	warnings: ProjectScopeGuardrailWarning[],
	missing: ProjectScopeGuardrailWarning[],
) {
	return {
		error: "guardrail_confirmation_required",
		required_guardrails: [...new Set(missing.map((warning) => warning.code))],
		required_guardrail_tokens: [
			...new Set(missing.map((warning) => warning.confirmation_token)),
		].filter((token): token is string => typeof token === "string" && token.length > 0),
		guardrail_warnings: warnings,
	};
}

type BulkProjectMappingRefusal = {
	status: 400 | 409;
	body: Record<string, unknown>;
};

/**
 * Whether the bulk mapping save accepts these mappings. It cannot carry confirmations, so any
 * warning that requires one refuses it, and the person saves those entries one at a time.
 */
function bulkProjectMappingVerdict(
	store: MemoryStore,
	mappingInputs: ReturnType<typeof parseViewerProjectMappingInputs>,
	deviceId: string,
): { refusal: BulkProjectMappingRefusal | null; warnings: ProjectScopeGuardrailWarning[] } {
	const analyses = analyzeProjectScopeMappingChangesGuardrails(
		store.db,
		mappingInputs.map((input) => ({ ...input, deviceId })),
	);
	const warnings = analyses.flatMap((analysis) => analysis.warnings);
	const unmapped = analyses.find((analysis) =>
		analysis.requested_workspace_identity?.startsWith("unmapped:"),
	);
	if (unmapped) {
		return {
			warnings,
			refusal: {
				status: 400,
				body: {
					error: "unmapped_project_local_only",
					message:
						"Unmapped projects need a stable path, git remote, or workspace id before assigning a Sharing domain.",
					guardrail_warnings: unmapped.warnings,
				},
			},
		};
	}
	const missing = analyses.flatMap((analysis) =>
		missingGuardrailConfirmations(analysis.warnings, []),
	);
	if (missing.length === 0) return { refusal: null, warnings };
	return { warnings, refusal: { status: 409, body: mappingGuardrailChallenge(warnings, missing) } };
}

function parseViewerProjectMappingInput(body: Record<string, unknown>) {
	const id = optionalViewerInteger(body, "id");
	const priority = optionalViewerInteger(body, "priority");
	if (Number.isNaN(id)) throw new Error("id must be an integer");
	if (Number.isNaN(priority)) throw new Error("priority must be an integer");
	return {
		id,
		workspace_identity: optionalViewerStrictString(body, "workspace_identity"),
		project_pattern: optionalViewerStrictString(body, "project_pattern"),
		scope_id: optionalViewerStrictString(body, "scope_id") ?? "",
		priority,
		source: optionalViewerStrictString(body, "source") ?? "user",
	};
}

function parseViewerProjectMappingInputs(body: Record<string, unknown>) {
	const rawMappings = body.mappings;
	if (!Array.isArray(rawMappings) || rawMappings.length === 0) {
		throw new Error("mappings must be a non-empty array");
	}
	return rawMappings.map((raw) => {
		if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
			throw new Error("each mapping must be an object");
		}
		return parseViewerProjectMappingInput(raw as Record<string, unknown>);
	});
}

function coordinatorAdminMutationStatus(message: string): 400 | 404 | 409 | 502 {
	if (
		message.includes("scope_not_found") ||
		message.includes("membership_not_found") ||
		message.includes("group_not_found") ||
		message.includes("Group not found") ||
		message.includes("Scope not found") ||
		message.includes("device_not_enrolled_for_scope_group") ||
		message.includes("device must be enrolled")
	) {
		return 404;
	}
	if (
		message.includes("not active") ||
		message.includes("scope_not_active") ||
		message.includes("scope_membership_effect_conflict") ||
		message.includes("group_archived") ||
		message.includes("Group is archived")
	) {
		return 409;
	}
	if (
		message.includes("Remote coordinator request failed (5") ||
		message.includes("fetch failed") ||
		message.includes("network") ||
		message.includes("timed out")
	) {
		return 502;
	}
	return 400;
}

function pairingAdvertiseAddresses(config = readCoordinatorSyncConfig()): string[] {
	const advertise = String(config.syncAdvertise || "auto")
		.trim()
		.toLowerCase();
	if (advertise && advertise !== "auto" && advertise !== "default") {
		return mergeAddresses(
			[],
			String(config.syncAdvertise || "")
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean),
			{ defaultHttpPort: config.syncPort },
		);
	}
	if (config.syncHost && config.syncHost !== "0.0.0.0") {
		return [normalizeAddress(formatHostPort(config.syncHost, config.syncPort))].filter(Boolean);
	}
	const addresses = Object.values(networkInterfaces())
		.flatMap((entries) => entries ?? [])
		.filter((entry) => !entry.internal)
		.map((entry) => entry.address)
		.filter((address) => address && address !== "127.0.0.1" && address !== "::1")
		.map((address) => normalizeAddress(formatHostPort(address, config.syncPort)))
		.filter(Boolean);
	return [...new Set(addresses)];
}

function resolveCoordinatorAdminGroup(
	requestedGroup: string | null | undefined,
	status: ReturnType<typeof coordinatorAdminStatusPayload>,
): string | null {
	const explicit = String(requestedGroup ?? "").trim();
	if (explicit) return explicit;
	return status.active_group;
}

function parseInviteTtlHours(value: unknown): number | null {
	const ttlHours = Number(String(value ?? 24));
	if (!Number.isInteger(ttlHours) || ttlHours < 1) return null;
	return ttlHours;
}

function projectInviteAcceptanceFailure(error: unknown): {
	error: string;
	detail: string;
} {
	if (isProjectSyncEnablementError(error)) {
		return { error: error.code, detail: error.detail };
	}
	const code = error instanceof Error ? error.message : "project_invite_acceptance_failed";
	const detailByCode: Record<string, string> = {
		invite_already_bound:
			"This invitation was accepted by another device. Ask the owner to create a new invitation.",
		invite_coordinator_url_refused:
			"This invitation points to a coordinator address codemem does not use. Ask the owner for an invitation from an https:// coordinator.",
		invite_expired: "This invitation expired. Ask the owner to create a new invitation.",
		invite_identity_conflict:
			"This invitation does not match this Identity. Ask the owner to create a new invitation for this recipient.",
		invite_invalid: "This invitation is no longer valid. Ask the owner to create a new invitation.",
		inviter_identity_invalid:
			"The owner's device identity could not be verified. Ask the owner to review the share and create a new invitation.",
		project_invite_self_acceptance_forbidden:
			"The owner cannot accept this recipient invitation on the owner's device.",
		project_invite_bootstrap_incomplete:
			"The owner's device is not ready to establish trust yet. Retry once, then ask the owner to review the share.",
		project_invite_trust_state_invalid:
			"The owner's trust setup could not be verified. Ask the owner to review the share.",
		recipient_display_name_invalid:
			"Enter a human-readable Identity name instead of an internal identifier.",
		recipient_display_name_required: "Enter an Identity display name.",
		recipient_display_name_too_long: "Use an Identity display name with 120 characters or fewer.",
		recipient_identity_in_use:
			"Another device already uses this Identity. On that device, choose Add a device and accept that invitation here. Then accept this invitation again.",
		device_display_name_invalid:
			"Enter a human-readable device name instead of an internal identifier.",
		device_display_name_required: "Enter a device display name.",
		device_display_name_too_long: "Use a device display name with 120 characters or fewer.",
	};
	const safeCode = Object.hasOwn(detailByCode, code) ? code : "project_invite_acceptance_failed";
	return {
		error: safeCode,
		detail:
			detailByCode[code] ??
			"The invitation could not be accepted safely. Retry once, then ask the owner to review the share.",
	};
}

const PROJECT_INVITE_TTL_HOURS = 7 * 24;
const PROJECT_INVITE_OWNER_FALLBACK = "Project owner";
const PROJECT_INVITE_BODY_KEYS = new Set([
	"teammate_name",
	"project_ids",
	"reviewed_project_set_digest",
]);

function projectInviteInviterDisplayName(value: string): string {
	try {
		return normalizeHumanPresentationName(value, "inviter_display_name");
	} catch {
		return PROJECT_INVITE_OWNER_FALLBACK;
	}
}

function projectInviteStringList(body: Record<string, unknown>, key: string): string[] {
	const value = body[key];
	if (!Array.isArray(value)) throw new Error(`${key}_must_be_string_array`);
	if (value.length > 100) throw new Error(`${key}_too_large`);
	const items = value.map((item) => {
		if (typeof item !== "string") throw new Error(`${key}_must_be_string_array`);
		return item.trim();
	});
	if (items.some((item) => !item)) throw new Error(`${key}_contains_empty_value`);
	if (new Set(items).size !== items.length) throw new Error(`${key}_contains_duplicates`);
	return items;
}

function assertProjectInviteBody(body: Record<string, unknown>, creating: boolean): void {
	const allowed = creating ? PROJECT_INVITE_BODY_KEYS : new Set(["teammate_name", "project_ids"]);
	if (Object.keys(body).some((key) => !allowed.has(key))) {
		throw new Error("unexpected_project_invite_fields");
	}
	if (typeof body.teammate_name !== "string") throw new Error("teammate_name_must_be_string");
	if (creating && typeof body.reviewed_project_set_digest !== "string") {
		throw new Error("reviewed_project_set_digest_required");
	}
	if (creating && !/^[a-f0-9]{64}$/u.test(String(body.reviewed_project_set_digest).trim())) {
		throw new Error("reviewed_project_set_digest_invalid");
	}
}

function projectInviteStatus(config = readCoordinatorSyncConfig()): {
	groupId: string;
	config: ReturnType<typeof readCoordinatorSyncConfig>;
} {
	const status = coordinatorAdminStatusPayload(config);
	if (status.readiness !== "ready") throw new Error("team_sharing_not_configured");
	if (status.groups.length !== 1) throw new Error("team_selection_ambiguous");
	if (!status.active_group) throw new Error("team_sharing_not_configured");
	return { groupId: status.active_group, config };
}

type RecipientInviteKind = "team_member" | "add_device";

function recipientInviteKind(value: unknown): RecipientInviteKind {
	if (value === "team_member" || value === "add_device") return value;
	throw new Error("recipient_invite_kind_invalid");
}

function localOnboardingBinding(
	store: MemoryStore,
	deviceName: string | null,
	options: { materializeActor?: boolean } = {},
): {
	deviceId: string;
	devicePublicKey: string;
	deviceDisplayName: string;
} {
	const deviceId =
		options.materializeActor === false
			? ensureStableStoreDeviceIdentity(store)
			: ensureStableStoreIdentity(store);
	const devicePublicKey = String(
		store.db
			.prepare("SELECT public_key FROM sync_device WHERE device_id = ?")
			.pluck()
			.get(deviceId) ?? "",
	).trim();
	if (!devicePublicKey) throw new Error("device_public_key_missing");
	const config = readCodememConfigFile();
	return {
		deviceId,
		devicePublicKey,
		deviceDisplayName: friendlyDeviceName({
			explicitName: deviceName ?? String(config.sync_device_name ?? ""),
			osName: hostname(),
			fallbackSeed: deviceId,
		}),
	};
}

function recipientInviteOnboardingPreview(
	store: MemoryStore,
	body: Record<string, unknown>,
	invitationId: string,
) {
	const kind = recipientInviteKind(body.kind ?? body.invite_kind);
	const binding = localOnboardingBinding(store, optionalViewerString(body, "device_name"));
	const teamId = optionalViewerStrictString(body, "policy_team_id");
	const targetIdentityId = optionalViewerStrictString(body, "target_identity_id");
	if (kind === "team_member") {
		if (!teamId || targetIdentityId) throw new Error("recipient_invite_metadata_invalid");
		return previewRecipientPolicyOnboarding(store.db, {
			version: 1,
			journey: "team",
			invitationId,
			identityId: store.actorId,
			...binding,
			teamId,
		});
	}
	if (!targetIdentityId || teamId) throw new Error("recipient_invite_metadata_invalid");
	return previewRecipientPolicyOnboarding(
		store.db,
		{
			version: 1,
			journey: "add_device",
			invitationId,
			identityId: targetIdentityId,
			...binding,
		},
		{
			addDeviceTeamEligibility: "prospective_device",
		},
	);
}

function recipientInviteReviewedIntent(
	store: MemoryStore,
	kind: RecipientInviteKind,
	targetId: string,
	preview: RecipientPolicyOnboardingPreviewV1,
): RecipientReviewedIntentV1 {
	if (kind === "team_member") {
		if (preview.journey !== "team" || !preview.team || preview.team.teamId !== targetId) {
			throw new Error("recipient_invite_intent_mismatch");
		}
		return {
			version: 1,
			journey: "team",
			team: preview.team,
			projects: preview.projects,
			excludedProjects: [],
		};
	}
	if (preview.journey !== "add_device" || preview.binding.identityId !== targetId) {
		throw new Error("recipient_invite_intent_mismatch");
	}
	const targetIdentity = store.db
		.prepare(
			`SELECT display_name FROM actors
			 WHERE actor_id = ? AND status = 'active' AND merged_into_actor_id IS NULL`,
		)
		.get(targetId) as { display_name: string } | undefined;
	if (!targetIdentity?.display_name) throw new Error("identity_not_found");
	return {
		version: 1,
		journey: "add_device",
		targetIdentity: { identityId: targetId, displayName: targetIdentity.display_name },
		projects: preview.projects,
		excludedProjects: preview.excludedProjects,
	};
}

function recipientInviteOnboardingPreviewFromReviewedIntent(
	store: MemoryStore,
	body: Record<string, unknown>,
	invitationId: string,
	reviewedIntent: RecipientReviewedIntentV1,
) {
	const kind = recipientInviteKind(body.kind ?? body.invite_kind);
	const binding = localOnboardingBinding(store, optionalViewerString(body, "device_name"), {
		materializeActor: false,
	});
	const teamId = optionalViewerStrictString(body, "policy_team_id");
	const targetIdentityId = optionalViewerStrictString(body, "target_identity_id");
	const assignedIdentityId = optionalViewerStrictString(body, "assigned_identity_id");
	if (kind === "team_member") {
		if (!teamId || !assignedIdentityId || targetIdentityId) {
			throw new Error("recipient_invite_metadata_invalid");
		}
		return previewRecipientPolicyOnboardingFromReviewedIntent(reviewedIntent, {
			version: 1,
			journey: "team",
			invitationId,
			identityId: assignedIdentityId,
			...binding,
			teamId,
		});
	}
	if (!targetIdentityId || teamId || assignedIdentityId) {
		throw new Error("recipient_invite_metadata_invalid");
	}
	return previewRecipientPolicyOnboardingFromReviewedIntent(reviewedIntent, {
		version: 1,
		journey: "add_device",
		invitationId,
		identityId: targetIdentityId,
		...binding,
	});
}

const SAFE_RECIPIENT_INVITE_ERRORS = new Set([
	"device_display_name_invalid",
	"device_display_name_required",
	"device_display_name_too_long",
	"invite_already_bound",
	"invite_coordinator_url_refused",
	"invite_expired",
	"invite_identity_conflict",
	"invite_invalid",
	"recipient_display_name_invalid",
	"recipient_display_name_required",
	"recipient_display_name_too_long",
	"recipient_invite_intent_mismatch",
	"recipient_invite_review_unavailable",
	"reviewed_onboarding_stale",
]);

function safeRecipientInviteError(value: unknown, fallback = "invite_invalid"): string {
	const code = value instanceof Error ? value.message : String(value ?? "").trim();
	return SAFE_RECIPIENT_INVITE_ERRORS.has(code) ? code : fallback;
}

function recipientInvitePreviewId(kind: RecipientInviteKind, targetId: string): string {
	return `recipient-invite-preview:${kind}:${targetId}`;
}

export function recipientPolicyCapabilityFromStatus(payload: {
	sync_capability?: unknown;
	sync_features?: unknown;
}): RecipientPolicyPeerCapability {
	if (!isScopedSyncCapability(normalizeSyncCapability(payload.sync_capability))) {
		return "unsupported";
	}
	return supportsSyncFeature(payload.sync_features, "reassign_scope") ? "supported" : "unsupported";
}

/** The probe reaches the peer through the shared transport policy, like a sync pass. */
function peerStatusExecutor(store: MemoryStore, peerDeviceId: string, localDeviceId: string) {
	const execute = peerTransportExecutor({
		db: store.db,
		peerDeviceId,
		localDeviceId,
		dbPath: store.dbPath,
		keysDir: syncKeysDir(),
	});
	return (url: string, headers: Record<string, string>) =>
		execute("GET", url, { operation: "status", headers, timeoutS: 5 });
}

export async function peerSupportsSyncRequirements(
	store: MemoryStore,
	deviceId: string,
	requirements: { scoped: boolean; reassignScope: boolean },
): Promise<RecipientPolicyPeerCapability> {
	const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
	if (deviceId === localDeviceId) return "supported";
	const row = store.db
		.prepare(
			"SELECT addresses_json, pinned_fingerprint, public_key FROM sync_peers WHERE peer_device_id = ?",
		)
		.get(deviceId) as
		| {
				addresses_json: string | null;
				pinned_fingerprint: string | null;
				public_key: string | null;
		  }
		| undefined;
	const expectedFingerprint =
		String(row?.pinned_fingerprint ?? "").trim() ||
		(row?.public_key ? fingerprintPublicKey(row.public_key) : "");
	const execute = peerStatusExecutor(store, deviceId, localDeviceId);
	for (const address of safeJsonList(row?.addresses_json ?? null)) {
		try {
			const url = `${buildBaseUrl(address)}/v1/status`;
			const headers = {
				...buildDirectPeerAuthHeaders({
					deviceId: localDeviceId,
					recipientId: deviceId,
					dbPath: store.dbPath,
					method: "GET",
					url,
					bodyBytes: Buffer.alloc(0),
					keysDir: syncKeysDir(),
				}),
				[SYNC_CAPABILITY_HEADER]: LOCAL_SYNC_CAPABILITY,
				[SYNC_FEATURES_HEADER]: LOCAL_SYNC_FEATURES.join(","),
			};
			const [status, payload] = await execute(url, headers);
			if (status < 200 || status >= 300) continue;
			if (String(payload?.device_id ?? "").trim() !== deviceId) continue;
			if (
				expectedFingerprint &&
				String(payload?.fingerprint ?? "").trim() !== expectedFingerprint
			) {
				continue;
			}
			if (
				requirements.scoped &&
				requirements.reassignScope &&
				recipientPolicyCapabilityFromStatus(payload ?? {}) !== "supported"
			) {
				return "unsupported";
			}
			if (
				requirements.scoped &&
				!isScopedSyncCapability(normalizeSyncCapability(payload?.sync_capability))
			) {
				return "unsupported";
			}
			if (
				requirements.reassignScope &&
				!supportsSyncFeature(payload?.sync_features, "reassign_scope")
			) {
				return "unsupported";
			}
			return "supported";
		} catch {
			// Try the next reviewed address. Ambiguous/unreachable capability fails closed.
		}
	}
	return "undetermined";
}

async function peerSupportsReassignScope(
	store: MemoryStore,
	deviceId: string,
): Promise<ReassignScopeCapability> {
	return peerSupportsSyncRequirements(store, deviceId, {
		scoped: false,
		reassignScope: true,
	});
}

function resolveProjectInviteSelection(
	store: MemoryStore,
	requestedIds: string[],
	initiatingDeviceId: string,
): ShareProjectIntent[] {
	if (requestedIds.length === 0) throw new Error("project_selection_empty");
	const requested = new Set(requestedIds);
	const byIdentity = new Map<
		string,
		ReturnType<typeof listProjectScopeInventory>["projects"][number]
	>();
	let offset = 0;
	while (byIdentity.size < requested.size) {
		const page = listProjectScopeInventory(store.db, { limit: 250, offset });
		for (const project of page.projects) {
			if (requested.has(project.workspace_identity)) {
				byIdentity.set(project.workspace_identity, project);
			}
		}
		if (!page.has_more) break;
		offset += page.limit;
	}
	return requestedIds.map((projectId) => {
		const project = byIdentity.get(projectId);
		if (!project) throw new Error("project_selection_unknown");
		// Any other entry with the same name makes the selection ambiguous, whether or not the
		// inventory asks for review between the two rows.
		const ambiguous =
			project.ambiguous_name === true ||
			project.guardrail_warnings.some(
				(warning) => warning.code === "basename_collision_review" && warning.requires_confirmation,
			);
		if (ambiguous) throw new Error("project_selection_ambiguous");
		if (
			project.read_only ||
			project.identity_source === "unmapped" ||
			project.memory_count == null ||
			project.guardrail_warnings.some((warning) => warning.requires_confirmation)
		) {
			throw new Error("project_selection_unsupported");
		}
		// Team sharing refuses the same Project: its record could approve no remote, so none of
		// its memories would ever reach the teammate.
		if (projectIdentityLocal(store.db, project.workspace_identity)) {
			throw new Error(RECIPIENT_POLICY_PROJECT_IDENTITY_LOCAL);
		}
		return {
			canonicalIdentity: project.workspace_identity,
			displayName: project.display_project,
			identitySource: project.identity_source,
			existingMemoryCount: countShareableProjectMemories(store.db, {
				canonicalIdentity: project.workspace_identity,
				initiatingDeviceId,
			}),
		};
	});
}

function resolveSharePerson(store: MemoryStore, teammateName: string): SharePersonIntent {
	const matches = store.db
		.prepare(
			`SELECT actor_id, display_name, status
			 FROM actors
			 WHERE status IN ('active', 'pending') AND lower(trim(display_name)) = lower(?)
			 ORDER BY actor_id`,
		)
		.all(teammateName) as Array<{ actor_id: string; display_name: string; status: string }>;
	if (matches.length > 1) throw new Error("teammate_match_ambiguous");
	const match = matches[0];
	if (match) {
		return match.status === "pending"
			? { kind: "pending", personId: match.actor_id, displayName: match.display_name }
			: { kind: "existing", personId: match.actor_id, displayName: match.display_name };
	}
	return { kind: "pending", displayName: teammateName };
}

function projectInvitePlan(
	store: MemoryStore,
	body: Record<string, unknown>,
	createdAt: string,
	inviteExpiresAt: string,
): { plan: ShareOperationPlan; config: ReturnType<typeof readCoordinatorSyncConfig> } {
	const teammateName = normalizeTeammateName(String(body.teammate_name));
	const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
	store.adoptEnsuredDeviceIdentity(localDeviceId);
	const projects = resolveProjectInviteSelection(
		store,
		projectInviteStringList(body, "project_ids"),
		localDeviceId,
	);
	const { groupId, config } = projectInviteStatus();
	return {
		plan: planShareOperation({
			inviterActorId: store.actorId,
			inviterDeviceIds: [localDeviceId],
			person: resolveSharePerson(store, teammateName),
			projects,
			coordinatorGroupId: groupId,
			createdAt,
			inviteExpiresAt,
		}),
		config,
	};
}

/** Reported only when a share leaves imported memories without a known author behind. */
function unattributedImportCount(count: number): { unattributed_import_count?: number } {
	return count > 0 ? { unattributed_import_count: count } : {};
}

function projectInvitePreview(store: MemoryStore, plan: ShareOperationPlan) {
	const unattributedImports = plan.projects.map((project) =>
		countUnattributedImportedProjectMemories(store.db, {
			canonicalIdentity: project.canonicalIdentity,
		}),
	);
	return {
		operation_id: plan.operationId,
		teammate: {
			display_name: plan.teammateName,
			match: plan.personKind,
			...(plan.personKind === "existing" ? { person_id: plan.personId } : {}),
		},
		projects: plan.projects.map((project, index) => ({
			project_id: project.canonicalIdentity,
			display_name: project.displayName,
			existing_memory_count: project.existingMemoryCount,
			...unattributedImportCount(unattributedImports[index] ?? 0),
		})),
		existing_memory_count: plan.projects.reduce(
			(total, project) => total + project.existingMemoryCount,
			0,
		),
		...unattributedImportCount(unattributedImports.reduce((total, count) => total + count, 0)),
		future_memories_shared: true as const,
		history_policy: plan.historyPolicy,
		reviewed_project_set_digest: plan.reviewedProjectSetDigest,
	};
}

type CoordinatorProjectInvitePayload = Record<string, unknown> & {
	operation_id?: string;
	group_id?: string;
	state?: string;
};

async function coordinatorProjectInvitePayload(operationId: string): Promise<{
	groupId: string;
	config: ReturnType<typeof readCoordinatorSyncConfig>;
	payload: CoordinatorProjectInvitePayload;
}> {
	const { groupId, config } = projectInviteStatus();
	const [status, payload] = await requestJson(
		"GET",
		`${buildBaseUrl(config.syncCoordinatorUrl)}/v1/admin/project-invites/${encodeURIComponent(operationId)}?group_id=${encodeURIComponent(groupId)}`,
		{
			headers: { "X-Codemem-Coordinator-Admin": config.syncCoordinatorAdminSecret },
			timeoutS: 10,
		},
	).catch((cause: unknown) => {
		const error = new Error("coordinator_unavailable", { cause });
		Object.assign(error, { status: 503 });
		throw error;
	});
	if (status < 200 || status >= 300) {
		const error = new Error(String(payload?.error ?? "operation_read_failed"));
		Object.assign(error, { status });
		throw error;
	}
	if (!payload || payload.operation_id !== operationId || payload.group_id !== groupId) {
		const error = new Error("operation_scope_mismatch");
		Object.assign(error, { status: 409 });
		throw error;
	}
	return { groupId, config, payload: payload as CoordinatorProjectInvitePayload };
}

async function reconcileProjectInviteAcceptance(
	store: MemoryStore,
	operationId: string,
): Promise<{ accepted: boolean; payload: CoordinatorProjectInvitePayload }> {
	const owner = store.db
		.prepare("SELECT inviter_actor_id FROM share_operations WHERE operation_id = ?")
		.pluck()
		.get(operationId) as string | undefined;
	if (!owner) throw new Error("operation_not_found");
	if (owner !== store.actorId) throw new Error("operation_scope_mismatch");
	requireLocalActorRecord(store);
	const { groupId, payload } = await coordinatorProjectInvitePayload(operationId);
	if (payload.state === "waiting_for_acceptance") return { accepted: false, payload };
	if (payload.state !== "accepted") {
		const error = new Error("operation_state_invalid");
		Object.assign(error, { status: 409 });
		throw error;
	}
	const required = [
		"reviewed_project_set_digest",
		"recipient_actor_id",
		"recipient_display_name",
		"recipient_device_id",
		"recipient_device_display_name",
		"recipient_public_key",
		"recipient_fingerprint",
		"consumed_at",
		"trust_state",
	] as const;
	if (required.some((key) => typeof payload[key] !== "string" || !String(payload[key]).trim())) {
		const error = new Error("operation_acceptance_invalid");
		Object.assign(error, { status: 409 });
		throw error;
	}
	const trustState = String(payload.trust_state);
	const bootstrapGrantId =
		typeof payload.bootstrap_grant_id === "string" && payload.bootstrap_grant_id.trim()
			? payload.bootstrap_grant_id
			: null;
	if (
		(trustState !== "pending_inviter_device" && trustState !== "bootstrap_grant_created") ||
		(trustState === "bootstrap_grant_created") !== Boolean(bootstrapGrantId)
	) {
		const error = new Error("operation_trust_state_invalid");
		Object.assign(error, { status: 409 });
		throw error;
	}
	const projects = parseAcceptedProjectIntent(payload.projects);
	commitProjectInviteAcceptance(store, {
		operationId,
		localInviterActorId: store.actorId,
		coordinatorGroupId: groupId,
		reviewedProjectSetDigest: String(payload.reviewed_project_set_digest),
		recipientActorId: String(payload.recipient_actor_id),
		recipientDisplayName: String(payload.recipient_display_name),
		recipientDeviceId: String(payload.recipient_device_id),
		recipientDeviceDisplayName: String(payload.recipient_device_display_name),
		recipientPublicKey: String(payload.recipient_public_key),
		recipientFingerprint: String(payload.recipient_fingerprint),
		consumedAt: String(payload.consumed_at),
		trustState,
		bootstrapGrantId,
		projects,
	});
	return { accepted: true, payload };
}

function commitProjectInviteAcceptance(
	store: MemoryStore,
	input: Parameters<typeof reconcileShareOperationAcceptance>[1],
): void {
	store.db
		.transaction(() => {
			store.assertPendingLocalCaptureAdoptionActors();
			reconcileShareOperationAcceptance(store.db, input);
		})
		.immediate();
}

interface ShareOperationReadRow {
	operation_id: string;
	state: string;
	person_id: string;
	teammate_name: string;
	recipient_actor_id: string | null;
	recipient_display_name: string | null;
	recipient_device_id: string | null;
	recipient_device_display_name: string | null;
	invite_expires_at: string;
	acceptance_consumed_at: string | null;
	created_at: string;
	updated_at: string;
	actor_display_name: string | null;
	peer_display_name: string | null;
	device_last_seen_at: string | null;
	device_last_reached_at: string | null;
}

async function shareOperationReadModels(
	store: MemoryStore,
	operationId?: string,
	includeInviteLinks = true,
) {
	const rows = store.db
		.prepare(`SELECT o.operation_id, o.state, o.person_id, o.teammate_name,
			o.recipient_actor_id, o.recipient_display_name, o.recipient_device_id,
			o.recipient_device_display_name, o.invite_expires_at, o.acceptance_consumed_at,
			o.created_at, o.updated_at, a.display_name AS actor_display_name,
			p.name AS peer_display_name, p.last_seen_at AS device_last_seen_at,
			p.last_sync_at AS device_last_reached_at
		 FROM share_operations o
		 LEFT JOIN actors a ON a.actor_id = o.person_id
		 LEFT JOIN sync_peers p ON p.peer_device_id = o.recipient_device_id
		 WHERE o.inviter_actor_id = ? AND (? IS NULL OR o.operation_id = ?)
		 ORDER BY o.created_at DESC, o.operation_id`)
		.all(store.actorId, operationId ?? null, operationId ?? null) as ShareOperationReadRow[];
	const now = new Date().toISOString();
	return Promise.all(
		rows.map(async (row) => {
			const projects = store.db
				.prepare(`SELECT canonical_project_identity AS project_id, display_name, existing_memory_count
				 FROM share_operation_projects WHERE operation_id = ? ORDER BY ordinal`)
				.all(row.operation_id) as Array<{
				project_id: string;
				display_name: string;
				existing_memory_count: number;
			}>;
			const steps = (
				store.db
					.prepare(`SELECT step_key, status, attempt_count, started_at, last_attempt_at,
						safe_error_code, updated_at FROM share_operation_steps WHERE operation_id = ?`)
					.all(row.operation_id) as Array<{
					step_key: string;
					status: ShareOperationLifecycleStepInput["status"];
					attempt_count: number;
					started_at: string | null;
					last_attempt_at: string | null;
					safe_error_code: string | null;
					updated_at: string;
				}>
			).map(
				(step): ShareOperationLifecycleStepInput => ({
					attemptCount: step.attempt_count,
					lastAttemptAt: step.last_attempt_at,
					safeErrorCode: step.safe_error_code,
					startedAt: step.started_at,
					status: step.status,
					stepKey: step.step_key,
					updatedAt: step.updated_at,
				}),
			);
			let inviteLink: string | null = null;
			let projectedState = row.state;
			if (includeInviteLinks && row.state === "waiting_for_acceptance") {
				try {
					const remote = await coordinatorProjectInvitePayload(row.operation_id);
					if (remote.payload.state === "accepted") projectedState = "accepted";
					inviteLink =
						typeof remote.payload.invite_link === "string" && remote.payload.invite_link.trim()
							? remote.payload.invite_link
							: null;
				} catch {
					// A read-model refresh remains useful when the coordinator is temporarily unavailable.
				}
			}
			const personId = row.recipient_actor_id || row.person_id;
			const personName = row.recipient_display_name || row.actor_display_name || row.teammate_name;
			const deviceName = row.recipient_device_display_name || row.peer_display_name;
			const lifecycle = projectShareLifecycle({
				deviceLastSeenAt: row.device_last_seen_at,
				deviceLastReachedAt: row.device_last_reached_at,
				deviceName,
				inviteLink,
				now,
				personName,
				state: projectedState,
				steps,
			});
			return {
				operation_id: row.operation_id,
				person: { actor_id: personId, display_name: personName },
				devices:
					row.recipient_device_id && deviceName
						? [
								{
									device_id: row.recipient_device_id,
									display_name: deviceName,
									last_seen_at: row.device_last_seen_at,
								},
							]
						: [],
				projects,
				project_count: projects.length,
				lifecycle: {
					state: lifecycle.lifecycle,
					label: lifecycle.label,
					explanation: lifecycle.explanation,
					primary_action:
						lifecycle.primaryAction?.kind === "copy_invite"
							? {
									kind: "copy_invite",
									label: lifecycle.primaryAction.label,
									invite_link: lifecycle.primaryAction.inviteLink,
								}
							: !includeInviteLinks && lifecycle.lifecycle === "waiting_for_acceptance"
								? { kind: "copy_invite", label: "Copy invite" }
								: lifecycle.primaryAction,
				},
				timestamps: {
					created_at: row.created_at,
					updated_at: row.updated_at,
					accepted_at: row.acceptance_consumed_at,
					invite_expires_at: row.invite_expires_at,
				},
			};
		}),
	);
}

function projectShareAuthorizationRefresh(
	store: MemoryStore,
	config: ReturnType<typeof readCoordinatorSyncConfig>,
	groupId: string,
	runRefresh: ManualCoordinatorRefresh,
) {
	return async (expectedGroupId: string) => {
		if (expectedGroupId !== groupId) throw new Error("operation_scope_mismatch");
		const refreshed = await runRefresh(() =>
			refreshConfiguredScopeMembershipCache(store.db, config, {
				keysDir: syncKeysDir(),
				dbPath: store.dbPath,
			}),
		);
		const group = refreshed.groups.find((item) => item.groupId === groupId);
		if (group?.status !== "refreshed") throw new Error("authorization_refresh_failed");
	};
}

/** The coordinator calls that give a Project its managed boundary in this device's group. */
function managedBoundaryCoordinatorDependencies(
	store: MemoryStore,
	config: ReturnType<typeof readCoordinatorSyncConfig>,
	groupId: string,
	runRefresh: ManualCoordinatorRefresh,
): RecipientPolicyBoundaryDependencies {
	const coordinatorId = config.syncCoordinatorUrl || null;
	if (!coordinatorId) throw new Error("coordinator_not_configured");
	const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
	return {
		groupId,
		initiatingDeviceId: localDeviceId,
		ownerIdentityId: store.actorId,
		createOrGetBoundary: async (project, expectedGroupId) => {
			if (expectedGroupId !== groupId) throw new Error("operation_scope_mismatch");
			const readExisting = async () =>
				(
					await coordinatorListScopesAction({
						groupId,
						includeInactive: true,
						remoteUrl: config.syncCoordinatorUrl || null,
						adminSecret: config.syncCoordinatorAdminSecret || null,
					})
				).find((scope) => scope.scope_id === project.boundaryId) ?? null;
			const existing = await readExisting();
			if (existing) return existing;
			try {
				return await coordinatorCreateScopeAction({
					groupId,
					scopeId: project.boundaryId,
					label: project.displayName,
					kind: "managed_project",
					authorityType: "coordinator",
					coordinatorId,
					membershipEpoch: 1,
					status: "active",
					remoteUrl: config.syncCoordinatorUrl || null,
					adminSecret: config.syncCoordinatorAdminSecret || null,
				});
			} catch (error) {
				const reread = await readExisting();
				if (reread) return reread;
				throw error;
			}
		},
		grantMembership: ({ effectId, groupId: expectedGroupId, scopeId, deviceId, role }) => {
			if (expectedGroupId !== groupId) throw new Error("operation_scope_mismatch");
			return coordinatorGrantScopeMembershipAction({
				effectId,
				groupId,
				scopeId,
				deviceId,
				role,
				membershipEpoch: 1,
				coordinatorId,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
		},
		supportsReassignScope: (deviceId) => peerSupportsReassignScope(store, deviceId),
		refreshAuthorization: projectShareAuthorizationRefresh(store, config, groupId, runRefresh),
		recordProjectSpaces: recordManagedProjectSpaces(config, groupId),
	};
}

/** Records a managed boundary's Project names with this group's coordinator (ADR 0009). */
function recordManagedProjectSpaces(
	config: ReturnType<typeof readCoordinatorSyncConfig>,
	groupId: string,
): RecipientPolicyBoundaryDependencies["recordProjectSpaces"] {
	const admin = {
		remoteUrl: config.syncCoordinatorUrl,
		adminSecret: config.syncCoordinatorAdminSecret,
	};
	return async (input) => {
		if (input.groupId !== groupId) throw new Error("operation_scope_mismatch");
		return recordProjectSpacesWith(
			{
				list: (group) => coordinatorListProjectSpacesAction({ ...admin, groupId: group }),
				set: (change) => coordinatorSetProjectSpaceAction({ ...change, ...admin }),
			},
			input,
		);
	};
}

async function executeProjectShareProvisioning(
	store: MemoryStore,
	operationId: string,
	runRefresh: ManualCoordinatorRefresh = runRefreshDirectly,
) {
	const { groupId, config } = projectInviteStatus();
	const coordinator = managedBoundaryCoordinatorDependencies(store, config, groupId, runRefresh);
	return executeShareProvisioning(
		store.db,
		{ operationId, initiatingDeviceId: coordinator.initiatingDeviceId },
		{
			...coordinator,
			runInitialSync: (recipientDeviceId) =>
				runSyncPass(store.db, recipientDeviceId, {
					keysDir: syncKeysDir(),
					dbPath: store.dbPath,
					scanner: store.scanner,
					refreshAuthorization: true,
				}),
		},
	);
}

export async function advanceProjectShareOperation(
	store: MemoryStore,
	operationId: string,
	{ runRefresh = runRefreshDirectly }: { runRefresh?: ManualCoordinatorRefresh } = {},
): Promise<AdvanceProjectShareOperationResult> {
	const operation = store.db
		.prepare(
			"SELECT state, inviter_actor_id, recipient_device_id FROM share_operations WHERE operation_id = ?",
		)
		.get(operationId) as
		| { state: string; inviter_actor_id: string; recipient_device_id: string | null }
		| undefined;
	if (!operation) throw new Error("operation_not_found");
	if (operation.inviter_actor_id !== store.actorId) throw new Error("operation_scope_mismatch");
	if (operation.state === "cancelled") {
		// Already superseded (possibly earlier in the same maintenance batch);
		// provisioning a cancelled operation would only produce a misleading
		// operation_not_accepted failure.
		return { advanced: false, state: "cancelled" };
	}
	if (!operation.recipient_device_id) {
		const reconciliation = await reconcileProjectInviteAcceptance(store, operationId);
		if (!reconciliation.accepted) {
			return { advanced: false, state: "waiting_for_acceptance" };
		}
	}
	const plan = await executeProjectShareProvisioning(store, operationId, runRefresh);
	if (plan.superseded) {
		// A duplicate operation won the race and cancelled this one mid-flight;
		// reporting it as active would contradict the stored state.
		return { advanced: false, state: "cancelled" };
	}
	return { advanced: true, state: "active" };
}

function projectShareProvisioningFailure(
	c: Context,
	store: MemoryStore,
	operationId: string,
	error: unknown,
) {
	const code = error instanceof Error ? error.message : "provisioning_failed";
	const state = store.db
		.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
		.pluck()
		.get(operationId);
	if (state === "cancelled") return c.json({ error: "operation_superseded" }, 409);
	return c.json({ error: code }, code === "operation_not_found" ? 404 : 409);
}

function advanceProjectShareHandler(getStore: StoreFactory, runRefresh?: ManualCoordinatorRefresh) {
	return async (c: Context) => {
		const store = getStore();
		const operationId = String(c.req.param("operationId") ?? "").trim();
		if (!/^share_[a-f0-9]{40}$/u.test(operationId)) {
			return c.json({ error: "operation_id_invalid" }, 400);
		}
		try {
			const advanced = await advanceProjectShareOperation(store, operationId, { runRefresh });
			if (!advanced.advanced) {
				return c.json(
					{
						error:
							advanced.state === "cancelled" ? "operation_superseded" : "invitation_not_accepted",
					},
					409,
				);
			}
			const [operation] = await shareOperationReadModels(store, operationId);
			return c.json({ ok: true, operation });
		} catch (error) {
			return projectShareProvisioningFailure(c, store, operationId, error);
		}
	};
}

function errorStatus(error: unknown): number | null {
	const value = error && typeof error === "object" ? (error as { status?: unknown }).status : null;
	return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599
		? value
		: null;
}

function projectInviteOwnerErrorResponse(
	error: unknown,
	fallback: { code: "operation_read_failed" | "operation_reconcile_failed"; status: 400 | 409 },
): {
	code: string;
	status: 400 | 404 | 409 | 502 | 503;
} {
	const message = error instanceof Error ? error.message : "";
	const status = errorStatus(error);
	if (isPendingCaptureActorConflict(error) && (status == null || status === 409)) {
		return { code: message, status: 409 };
	}
	if (message === "operation_not_found" && (status == null || status === 404)) {
		return { code: message, status: 404 };
	}
	if (PROJECT_INVITE_OWNER_CONFLICT_ERRORS.has(message) && (status == null || status === 409)) {
		return { code: message, status: 409 };
	}
	if (status != null && status >= 500 && message !== "coordinator_unavailable") {
		return { code: "coordinator_upstream_failed", status: 502 };
	}
	if (message === "coordinator_unavailable" || status === 408 || status === 429 || status === 503) {
		return { code: "coordinator_unavailable", status: 503 };
	}
	return fallback;
}

export async function advancePendingProjectShares(
	store: MemoryStore,
	options: {
		limit?: number;
		now?: Date;
		advanceOperation?: (
			store: MemoryStore,
			operationId: string,
		) => Promise<AdvanceProjectShareOperationResult>;
	} = {},
): Promise<AdvancePendingProjectSharesResult> {
	return advancePendingProjectSharesOperation(store, {
		...options,
		advanceOperation: options.advanceOperation ?? advanceProjectShareOperation,
	});
}

export interface ReconcileConfiguredCoordinatorEnrollmentResult {
	skipped: boolean;
	groupsProcessed: number;
	failedGroups: number;
	failures: CoordinatorEnrollmentMaintenanceFailure[];
	devicesAdded: number;
	membershipsAdded: number;
	identitiesAdded: number;
	unchanged: number;
	issues: number;
}

export type CoordinatorEnrollmentMaintenanceStage =
	| "complete_device_setup"
	| "list_devices"
	| "list_consumed_team_invites"
	| "reconcile_snapshot";

export interface CoordinatorEnrollmentMaintenanceFailure {
	groupId: string;
	stage: CoordinatorEnrollmentMaintenanceStage;
	code: string;
}

function coordinatorEnrollmentFailureCode(error: unknown): string {
	if (error instanceof LocalIdentitySupersededError) return error.code;
	if (error instanceof CoordinatorUrlRefusedError) return error.refusal;
	const message = (error instanceof Error ? error.message : String(error)).trim();
	const httpStatus = message.match(/\((\d{3})(?::|\))/u)?.[1];
	if (httpStatus) return `http_${httpStatus}`;
	if (
		new Set([
			"coordinator_upgrade_required",
			"completion_outcome_unknown",
			"device_unavailable",
			"invalid_input",
			"coordinator_unreachable",
			"invalid_response",
			"coordinator_rejected",
			"rate_limited",
			"coordinator_auth_schema_upgrade_required",
			"coordinator_unavailable",
			"device_setup_requires_review",
			"device_setup_connect_required",
			"device_setup_ready",
			"device_setup_enrollment_incomplete",
			"device_setup_context_changed",
			"local_identity_superseded",
			"coordinator_consumed_team_invite_invalid",
			"coordinator_device_list_malformed",
			"coordinator_group_id_invalid",
			"coordinator_id_invalid",
			"coordinator_invite_group_mismatch",
			"coordinator_invite_list_malformed",
			"reconciliation_time_invalid",
			"team_member_removal_invalid",
		]).has(message)
	) {
		return message;
	}
	if (/timeout|timed out|abort/iu.test(message)) return "request_timeout";
	if (/fetch failed|network|econn|enotfound/iu.test(message)) return "network_error";
	return "unexpected_error";
}

function coordinatorEnrollmentFailure(
	groupId: string,
	stage: CoordinatorEnrollmentMaintenanceStage,
	error: unknown,
): CoordinatorEnrollmentMaintenanceFailure {
	const safeGroupId = /^[A-Za-z0-9._-]{1,64}$/u.test(groupId)
		? groupId
		: `group_${createHash("sha256").update(groupId).digest("hex").slice(0, 12)}`;
	return { groupId: safeGroupId, stage, code: coordinatorEnrollmentFailureCode(error) };
}

interface ConfiguredCoordinatorEnrollmentOptions {
	config?: ReturnType<typeof readCoordinatorSyncConfig>;
	completeDeviceSetup?: typeof completeCoordinatorDeviceSetup;
	listDevices?: (input: {
		groupId: string;
		remoteUrl: string;
		adminSecret: string;
	}) => Promise<CoordinatorEnrollment[]>;
	listConsumedTeamInvites?: (input: {
		groupId: string;
		remoteUrl: string;
		adminSecret: string;
	}) => Promise<CoordinatorConsumedTeamInvite[]>;
	listTeamMemberRemovals?: (input: {
		groupId: string;
		remoteUrl: string;
		adminSecret: string;
	}) => Promise<CoordinatorTeamMemberRemoval[]>;
	readTeamGroupBindings?: typeof coordinatorReadTeamGroupBindingsAction;
	reconcileSnapshot?: (
		input: Parameters<typeof reconcileCoordinatorEnrollmentSnapshot>[1],
	) => CoordinatorEnrollmentReconcileResult | Promise<CoordinatorEnrollmentReconcileResult>;
}

type CoordinatorEnrollmentContext = ReturnType<typeof captureCoordinatorEnrollmentContext>;

function matchesOwnCoordinatorKey(
	context: CoordinatorEnrollmentContext,
	row: CoordinatorEnrollment,
): boolean {
	return (
		row.enabled === 1 &&
		row.group_id === context.groupId &&
		row.device_id === context.deviceId &&
		fingerprintPublicKey(row.public_key) === context.fingerprint &&
		row.fingerprint === context.fingerprint
	);
}

function hasCanonicalOwnEnrollment(
	context: CoordinatorEnrollmentContext,
	rows: CoordinatorEnrollment[],
): boolean {
	return rows.some(
		(row) =>
			matchesOwnCoordinatorKey(context, row) &&
			row.identity_id === context.identityId &&
			row.ownership_identity_id === context.identityId,
	);
}

function compatibleOwnCoordinatorEnrollment(
	context: CoordinatorEnrollmentContext,
	own: CoordinatorEnrollment,
): boolean {
	if (!matchesOwnCoordinatorKey(context, own)) return false;
	if (own.identity_id !== null && own.identity_id !== context.identityId) return false;
	return (
		own.ownership_identity_id === undefined || own.ownership_identity_id === context.identityId
	);
}

function hasLegacyOwnIdentity(
	context: CoordinatorEnrollmentContext,
	own: CoordinatorEnrollment,
): boolean {
	return own.identity_id === context.identityId && own.ownership_identity_id === undefined;
}

/**
 * True when the coordinator state cannot have changed: the client sent no request
 * for this URL, or an older coordinator has no completion route.
 */
function completionNotAttempted(
	setup: Awaited<ReturnType<typeof completeCoordinatorDeviceSetup>>,
): boolean {
	if (setup.kind === "unavailable") return setup.cause === "invalid_input";
	return setup.kind === "unsupported";
}

async function completeCoordinatorEnrollment(
	context: CoordinatorEnrollmentContext,
	initial: CoordinatorEnrollment[],
	completeDeviceSetup: typeof completeCoordinatorDeviceSetup,
	readDevices: () => Promise<CoordinatorEnrollment[]>,
) {
	const own = initial.find(
		(row) => row.group_id === context.groupId && row.device_id === context.deviceId,
	);
	// An unregistered operator retains the baseline reconciler's own-proof checks.
	if (!own) return initial;
	if (hasCanonicalOwnEnrollment(context, initial)) return initial;
	if (!compatibleOwnCoordinatorEnrollment(context, own)) {
		throw new Error("device_setup_enrollment_incomplete");
	}
	const setup = await completeDeviceSetup({
		dbPath: context.dbPath,
		keysDir: context.keysDir,
		coordinatorUrl: context.coordinatorUrl,
		groupId: context.groupId,
		currentIdentityId: context.identityId,
		fetch: (input, init) => {
			// Signing can await key access. Recheck immediately before dispatch too.
			context.assertCurrent();
			return globalThis.fetch(input, init);
		},
	});
	context.assertCurrent();
	// Every row keeps the earlier reconciliation when completion was never attempted.
	if (completionNotAttempted(setup)) return initial;
	// A row that already names this Identity does not need the coordinator to complete it.
	if (setup.kind === "requires_review" && hasLegacyOwnIdentity(context, own)) return initial;
	if (setup.kind !== "complete" && setup.kind !== "unknown")
		throw new Error("cause" in setup ? setup.cause : `device_setup_${setup.kind}`);
	const enrollments = await readDevices();
	if (!hasCanonicalOwnEnrollment(context, enrollments)) {
		throw new Error(
			setup.kind === "unknown"
				? "completion_outcome_unknown"
				: "device_setup_enrollment_incomplete",
		);
	}
	return enrollments;
}

/**
 * The group's Team member removals and the coordinator's binding of each Team
 * this check handles, each undefined when its read fails. Read after the
 * invitations: a removal recorded between the reads is still applied, so no
 * invitation in this snapshot restores that member. A failed read still
 * reconciles devices, but grants no Team access from an invitation, and
 * reconciliation reports each invitation it held back. Each Team's group comes
 * from its coordinator, never from its invitations.
 */
async function readTeamEvidence(
	store: MemoryStore,
	options: ConfiguredCoordinatorEnrollmentOptions,
	input: {
		groupId: string;
		remoteUrl: string;
		adminSecret: string;
		invites: readonly CoordinatorConsumedTeamInvite[];
	},
) {
	const { groupId, remoteUrl, adminSecret } = input;
	const listRemovals = options.listTeamMemberRemovals ?? coordinatorListTeamMemberRemovalsAction;
	const readBindings = options.readTeamGroupBindings ?? coordinatorReadTeamGroupBindingsAction;
	const teamMemberRemovals = await listRemovals({ groupId, remoteUrl, adminSecret }).catch(
		() => undefined,
	);
	const teamIds = teamIdsForBindingRead(store.db, {
		coordinatorId: buildBaseUrl(remoteUrl),
		invitedTeamIds: input.invites
			.filter((invite) => invite.group_id === groupId)
			.map((invite) => invite.policy_team_id),
	});
	const teamGroupBindings =
		teamIds.length === 0
			? []
			: await readBindings({ remoteUrl, adminSecret, teamIds }).catch(() => undefined);
	return { teamMemberRemovals, teamGroupBindings };
}

async function reconcileConfiguredCoordinatorGroup(
	store: MemoryStore,
	groupId: string,
	config: CoordinatorEnrollmentConfig,
	options: ConfiguredCoordinatorEnrollmentOptions,
): Promise<
	| { result: CoordinatorEnrollmentReconcileResult }
	| { failures: CoordinatorEnrollmentMaintenanceFailure[] }
> {
	const remoteUrl = config.syncCoordinatorUrl.trim();
	const adminSecret = config.syncCoordinatorAdminSecret.trim();
	const listDevices = options.listDevices ?? coordinatorListDevicesAction;
	const listInvites = options.listConsumedTeamInvites ?? coordinatorListConsumedTeamInvitesAction;
	const reconcile =
		options.reconcileSnapshot ??
		((input) => reconcileCoordinatorEnrollmentSnapshot(store.db, input));
	let stage: CoordinatorEnrollmentMaintenanceStage = "complete_device_setup";
	try {
		const context = captureCoordinatorEnrollmentContext(store, {
			config,
			readConfig: () => options.config ?? readCoordinatorSyncConfig(),
			keysDir: syncKeysDir,
			groupId,
		});
		const readDevices = async () => {
			stage = "list_devices";
			const rows = await listDevices({ groupId, remoteUrl, adminSecret });
			stage = "complete_device_setup";
			context.assertCurrent();
			return rows;
		};
		const enrollments = await completeCoordinatorEnrollment(
			context,
			await readDevices(),
			options.completeDeviceSetup ?? completeCoordinatorDeviceSetup,
			readDevices,
		);
		stage = "list_consumed_team_invites";
		const invites = await listInvites({ groupId, remoteUrl, adminSecret });
		const { teamMemberRemovals, teamGroupBindings } = await readTeamEvidence(store, options, {
			groupId,
			remoteUrl,
			adminSecret,
			invites,
		});
		stage = "complete_device_setup";
		context.assertCurrent();
		stage = "reconcile_snapshot";
		return {
			result: await reconcile({
				coordinatorId: buildBaseUrl(remoteUrl),
				groupId,
				enrollments,
				consumedTeamInvites: invites,
				teamMemberRemovals,
				teamGroupBindings,
				localDeviceId: store.deviceId,
			}),
		};
	} catch (error) {
		return { failures: [coordinatorEnrollmentFailure(groupId, stage, error)] };
	}
}

export type ConvertLegacyPairingAssignmentsOperationResult = Pick<
	LegacyPairingAssignmentConversionResult,
	"status" | "waitingReason"
>;

/**
 * Enrollments from every group the coordinator has, including groups this device
 * is not configured for. A device can be enrolled under another person in a
 * group this device does not sync with, and the conversion must see that.
 */
export async function loadAllGroupsDeviceIdentityCoordinatorEvidence(
	options: {
		config?: ReturnType<typeof readCoordinatorSyncConfig>;
		listEnrollments?: typeof listAllEnrollments;
	} = {},
): Promise<DeviceIdentityCoordinatorEvidence> {
	const config = options.config ?? readCoordinatorSyncConfig();
	const unavailable = (safeErrorCode: string): DeviceIdentityCoordinatorEvidence => ({
		availability: "unavailable",
		safeErrorCode,
		enrollments: [],
	});
	const configured =
		config.syncCoordinatorUrl.length > 0 ||
		config.syncCoordinatorGroups.length > 0 ||
		config.syncCoordinatorAdminSecret.length > 0;
	if (!configured) return unavailable("coordinator_not_configured");
	// Devices binds a paired device only with a configured group. The conversion retires the
	// older assignment route, so it must not finish where Devices could not take over.
	const hasConfiguredGroup = config.syncCoordinatorGroups.some((groupId) => groupId.trim());
	if (
		!config.syncCoordinatorUrl.trim() ||
		!config.syncCoordinatorAdminSecret.trim() ||
		!hasConfiguredGroup
	) {
		return unavailable("coordinator_configuration_required");
	}
	try {
		const list = options.listEnrollments ?? listAllEnrollments;
		const enrollments = await list(config, { includeArchived: true });
		return { availability: "available", safeErrorCode: null, enrollments };
	} catch {
		return unavailable("coordinator_unavailable");
	}
}

/** Group IDs may hold any text, so lists are compared entry by entry. */
function sameGroups(current: readonly string[], fetched: readonly string[]): boolean {
	return current.length === fetched.length && current.every((group, i) => group === fetched[i]);
}

/**
 * Whether the coordinator, groups and admin secret are still the ones the evidence
 * was fetched with. The fetch can outlast a change, so the write checks this.
 */
function sameCoordinatorAuthority(
	readConfig: typeof readCoordinatorSyncConfig,
	fetchedWith: ReturnType<typeof readCoordinatorSyncConfig>,
): boolean {
	try {
		const current = readConfig();
		return (
			current.syncCoordinatorUrl === fetchedWith.syncCoordinatorUrl &&
			current.syncCoordinatorAdminSecret === fetchedWith.syncCoordinatorAdminSecret &&
			sameGroups(current.syncCoordinatorGroups, fetchedWith.syncCoordinatorGroups)
		);
	} catch {
		return false;
	}
}

/**
 * Runs the one-time conversion of the person assigned on pairings into Identity
 * bindings. It runs after enrollment reconciliation, so a binding the coordinator
 * supplies is already in place, and before recipient reconciliation, which reads
 * bindings. Until this device can read the coordinator's enrollments it changes
 * nothing, and the older assignment keeps working.
 */
export async function convertLegacyPairingAssignmentsOperation(
	store: MemoryStore,
	options: {
		readConfig?: typeof readCoordinatorSyncConfig;
		loadCoordinatorEvidence?: (
			config: ReturnType<typeof readCoordinatorSyncConfig>,
		) => Promise<DeviceIdentityCoordinatorEvidence>;
	} = {},
): Promise<ConvertLegacyPairingAssignmentsOperationResult> {
	if (legacyPairingAssignmentsConverted(store.db)) {
		return { status: "already_converted", waitingReason: null };
	}
	const readConfig = options.readConfig ?? readCoordinatorSyncConfig;
	const load =
		options.loadCoordinatorEvidence ??
		((config) => loadAllGroupsDeviceIdentityCoordinatorEvidence({ config }));
	const fetchedWith = readConfig();
	const coordinator = await load(fetchedWith);
	try {
		const { status, waitingReason } = convertLegacyPairingAssignments(store.db, {
			localActorId: store.actorId,
			localDeviceId: store.deviceId,
			coordinator,
			ensureLocalIdentity: () => ensureLocalActorRecord(store),
			authorityStillHolds: () => sameCoordinatorAuthority(readConfig, fetchedWith),
		});
		return { status, waitingReason };
	} catch (error) {
		// This process runs as a person the database has switched away from. The current one converts.
		if (error instanceof LocalIdentitySupersededError) {
			return { status: "waiting", waitingReason: "local_identity_conflict" };
		}
		throw error;
	}
}

export async function reconcileConfiguredCoordinatorEnrollment(
	store: MemoryStore,
	options: ConfiguredCoordinatorEnrollmentOptions = {},
): Promise<ReconcileConfiguredCoordinatorEnrollmentResult> {
	const source = options.config ?? readCoordinatorSyncConfig();
	const config: CoordinatorEnrollmentConfig = {
		syncEnabled: source.syncEnabled,
		syncCoordinatorUrl: source.syncCoordinatorUrl,
		syncCoordinatorGroups: [...source.syncCoordinatorGroups],
		syncCoordinatorAdminSecret: source.syncCoordinatorAdminSecret,
	};
	const remoteUrl = config.syncCoordinatorUrl.trim();
	const adminSecret = config.syncCoordinatorAdminSecret.trim();
	if (!remoteUrl || !adminSecret || config.syncCoordinatorGroups.length === 0) {
		return {
			skipped: true,
			groupsProcessed: 0,
			failedGroups: 0,
			failures: [],
			devicesAdded: 0,
			membershipsAdded: 0,
			identitiesAdded: 0,
			unchanged: 0,
			issues: 0,
		};
	}
	const total: ReconcileConfiguredCoordinatorEnrollmentResult = {
		skipped: false,
		groupsProcessed: 0,
		failedGroups: 0,
		failures: [],
		devicesAdded: 0,
		membershipsAdded: 0,
		identitiesAdded: 0,
		unchanged: 0,
		issues: 0,
	};
	for (const groupId of config.syncCoordinatorGroups) {
		const outcome = await reconcileConfiguredCoordinatorGroup(store, groupId, config, options);
		if ("failures" in outcome) {
			total.failedGroups += 1;
			total.failures.push(...outcome.failures);
			continue;
		}
		const { result } = outcome;
		total.groupsProcessed += 1;
		total.devicesAdded += result.devicesAdded;
		total.membershipsAdded += result.membershipsAdded;
		total.identitiesAdded += result.identitiesAdded;
		total.unchanged += result.unchanged;
		total.issues += result.issues.length;
	}
	return total;
}

const RECIPIENT_POLICY_WAITING_ERRORS = new Set([
	"recipient_policy_capability_undetermined",
	"recipient_policy_parity_incomplete",
	"recipient_policy_snapshot_not_fresh",
]);

interface RecipientPolicyCoordinatorBoundary {
	coordinatorId: string;
	groupId: string;
	membershipEpoch: number;
}

function recipientPolicyCoordinatorBoundary(
	store: MemoryStore,
	scopeId: string,
): RecipientPolicyCoordinatorBoundary {
	const row = store.db
		.prepare(
			`SELECT coordinator_id, group_id, membership_epoch FROM replication_scopes
			 WHERE scope_id = ? AND kind = 'managed_project' AND authority_type = 'coordinator'
			 AND status = 'active'`,
		)
		.get(scopeId) as
		| {
				coordinator_id: string | null;
				group_id: string | null;
				membership_epoch: number;
		  }
		| undefined;
	const coordinatorId = String(row?.coordinator_id ?? "").trim();
	const groupId = String(row?.group_id ?? "").trim();
	const membershipEpoch = Number(row?.membership_epoch);
	if (!coordinatorId || !groupId || !Number.isSafeInteger(membershipEpoch) || membershipEpoch < 0) {
		throw new Error("recipient_policy_active_managed_scope_required");
	}
	return { coordinatorId, groupId, membershipEpoch };
}

function recipientPolicySnapshotFingerprint(
	scopeId: string,
	scopeMembershipEpoch: number,
	memberships: Array<{
		deviceId: string;
		status: "active" | "revoked";
		membershipEpoch: number;
	}>,
): string {
	const canonical = memberships
		.toSorted(
			(left, right) =>
				left.deviceId.localeCompare(right.deviceId) ||
				left.status.localeCompare(right.status) ||
				left.membershipEpoch - right.membershipEpoch,
		)
		.map(
			(membership) =>
				`${membership.deviceId}\u0000${membership.status}\u0000${membership.membershipEpoch}`,
		)
		.join("\u0001");
	return `recipient-policy-coordinator-snapshot-v2:${createHash("sha256")
		.update(`${scopeId}\u0000${scopeMembershipEpoch}\u0000${canonical}`)
		.digest("hex")}`;
}

function recipientPolicyPresenceCapabilityExpiresAt(
	enrollment: CoordinatorEnrollment,
	observedAt: string,
): number | null {
	const expiresAt = enrollment.presence_expires_at;
	const capabilities = enrollment.presence_capabilities;
	if (typeof expiresAt !== "string" || !capabilities) return null;
	const expiresAtMs = Date.parse(expiresAt);
	const observedAtMs = Date.parse(observedAt);
	if (
		!Number.isFinite(expiresAtMs) ||
		!Number.isFinite(observedAtMs) ||
		new Date(expiresAtMs).toISOString() !== expiresAt ||
		expiresAtMs <= observedAtMs ||
		capabilities.sync_capability !== "scoped" ||
		!Array.isArray(capabilities.sync_features) ||
		!capabilities.sync_features.every((feature) => typeof feature === "string") ||
		!capabilities.sync_features.includes("reassign_scope")
	) {
		return null;
	}
	return expiresAtMs;
}

function recipientPolicyEnrollmentValueIsValid(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value === value.trim();
}

function recipientPolicyPresenceCapabilityExpiries(
	enrollments: CoordinatorEnrollment[],
	observedAt: string,
): Map<string, number | null> {
	return new Map(
		enrollments.map((enrollment) => [
			enrollment.device_id,
			recipientPolicyPresenceCapabilityExpiresAt(enrollment, observedAt),
		]),
	);
}

function recipientPolicySnapshotUnavailable(
	stage: "scope_memberships" | "device_enrollments",
	error: unknown,
): never {
	console.warn(
		`[sync] recipient policy coordinator snapshot failed: stage=${stage} code=${coordinatorEnrollmentFailureCode(error)}`,
	);
	throw new Error("recipient_policy_snapshot_not_fresh");
}

async function readRecipientPolicyCoordinatorSnapshot<T>(read: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await read();
		} catch (error) {
			if (
				!(error instanceof RemoteCoordinatorRequestError) ||
				error.status !== 429 ||
				attempt >= 2
			) {
				throw error;
			}
			await new Promise<void>((resolve) => setTimeout(resolve, (attempt + 1) * 1000));
		}
	}
}

interface RecipientPolicyCapabilityEnrollment {
	identityId: string;
	ownershipIdentityId: string | undefined;
	publicKey: string;
	fingerprint: string;
	presenceCapabilityExpiresAtMs: number | null;
}

export function createRecipientPolicyReconcilerEffects(
	store: MemoryStore,
	options: {
		config?: ReturnType<typeof readCoordinatorSyncConfig>;
		now?: () => string;
		listDevices?: typeof coordinatorListDevicesAction;
		listReviewedRecipientInviteEvidence?: typeof coordinatorListReviewedRecipientInviteEvidenceAction;
	} = {},
): RecipientPolicyReconcilerEffects {
	const config = options.config ?? readCoordinatorSyncConfig();
	const now = options.now ?? (() => new Date().toISOString());
	const listDevices = options.listDevices ?? coordinatorListDevicesAction;
	const listReviewedRecipientInviteEvidence =
		options.listReviewedRecipientInviteEvidence ??
		coordinatorListReviewedRecipientInviteEvidenceAction;
	const reviewedRecipientInviteEvidence = new Map<
		string,
		ReturnType<typeof coordinatorListReviewedRecipientInviteEvidenceAction>
	>();
	const loadReviewedRecipientInviteEvidence = (groupId: string) => {
		let evidence = reviewedRecipientInviteEvidence.get(groupId);
		if (!evidence) {
			evidence = listReviewedRecipientInviteEvidence({
				groupId,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			reviewedRecipientInviteEvidence.set(groupId, evidence);
		}
		return evidence;
	};
	const boundaryEnrollments = new Map<string, Map<string, RecipientPolicyCapabilityEnrollment>>();
	const target = (scopeId: string) => recipientPolicyCoordinatorBoundary(store, scopeId);
	const coordinatorOptions = (scopeId: string) => {
		const boundary = target(scopeId);
		const remoteUrl = config.syncCoordinatorUrl?.trim();
		const adminSecret = config.syncCoordinatorAdminSecret?.trim();
		if (!remoteUrl || !adminSecret) throw new Error("recipient_policy_effect_failed");
		if (!config.syncCoordinatorGroups.includes(boundary.groupId)) {
			throw new Error("recipient_policy_effect_failed");
		}
		try {
			if (buildBaseUrl(boundary.coordinatorId) !== buildBaseUrl(remoteUrl)) {
				throw new Error("recipient_policy_effect_failed");
			}
		} catch {
			throw new Error("recipient_policy_effect_failed");
		}
		return {
			...boundary,
			remoteUrl,
			adminSecret,
		};
	};
	return withBoundaryProvisioner(store, config, {
		now,
		snapshot: async ({ scopeId }) => {
			const targetOptions = coordinatorOptions(scopeId);
			const memberships = await readRecipientPolicyCoordinatorSnapshot(() =>
				coordinatorListScopeMembershipsAction({
					groupId: targetOptions.groupId,
					scopeId,
					includeRevoked: true,
					remoteUrl: targetOptions.remoteUrl,
					adminSecret: targetOptions.adminSecret,
				}),
			).catch((error) => recipientPolicySnapshotUnavailable("scope_memberships", error));
			const snapshotMemberships = memberships.map((membership) => {
				if (
					typeof membership.device_id !== "string" ||
					(membership.status !== "active" && membership.status !== "revoked")
				) {
					throw new Error("recipient_policy_snapshot_invalid");
				}
				const status: "active" | "revoked" = membership.status;
				return {
					deviceId: membership.device_id,
					status,
					membershipEpoch: membership.membership_epoch,
				};
			});
			return {
				authoritative: true,
				scopeId,
				scopeMembershipEpoch: targetOptions.membershipEpoch,
				fingerprint: recipientPolicySnapshotFingerprint(
					scopeId,
					targetOptions.membershipEpoch,
					snapshotMemberships,
				),
				observedAt: now(),
				memberships: snapshotMemberships,
			};
		},
		listBoundaryEnrollments: async ({ scopeId }) => {
			const targetOptions = coordinatorOptions(scopeId);
			const observedAt = now();
			const enrollments = await readRecipientPolicyCoordinatorSnapshot(() =>
				listDevices({
					groupId: targetOptions.groupId,
					includeDisabled: true,
					remoteUrl: targetOptions.remoteUrl,
					adminSecret: targetOptions.adminSecret,
				}),
			).catch((error) => recipientPolicySnapshotUnavailable("device_enrollments", error));
			const presenceExpiries = recipientPolicyPresenceCapabilityExpiries(enrollments, observedAt);
			const bindings = new Map<string, RecipientPolicyCapabilityEnrollment>();
			const mapped = enrollments.map((enrollment) => {
				if (
					enrollment.group_id !== targetOptions.groupId ||
					!recipientPolicyEnrollmentValueIsValid(enrollment.device_id) ||
					!recipientPolicyEnrollmentValueIsValid(enrollment.public_key) ||
					!recipientPolicyEnrollmentValueIsValid(enrollment.fingerprint) ||
					fingerprintPublicKey(enrollment.public_key) !== enrollment.fingerprint ||
					(enrollment.enabled !== 0 && enrollment.enabled !== 1) ||
					(enrollment.identity_id !== null &&
						!recipientPolicyEnrollmentValueIsValid(enrollment.identity_id))
				) {
					throw new Error("recipient_policy_snapshot_invalid");
				}
				if (enrollment.enabled === 1 && enrollment.identity_id !== null) {
					bindings.set(enrollment.device_id, {
						identityId: enrollment.identity_id,
						ownershipIdentityId: enrollment.ownership_identity_id,
						publicKey: enrollment.public_key,
						fingerprint: enrollment.fingerprint,
						presenceCapabilityExpiresAtMs: presenceExpiries.get(enrollment.device_id) ?? null,
					});
				}
				return {
					deviceId: enrollment.device_id,
					identityId: enrollment.identity_id,
					publicKey: enrollment.public_key,
					fingerprint: enrollment.fingerprint,
					enabled: enrollment.enabled === 1,
				};
			});
			boundaryEnrollments.set(scopeId, bindings);
			return mapped;
		},
		probeCapability: async ({ deviceId, scopeId }) => {
			if (deviceId === store.deviceId) return "supported";
			// Reconciliation always lists this scope's enrollments before capability
			// preflight. A missing binding still fails closed if that order changes.
			const targetOptions = coordinatorOptions(scopeId);
			const enrollment = boundaryEnrollments.get(scopeId)?.get(deviceId);
			if (!enrollment) return "undetermined";
			const peer = store.db
				.prepare("SELECT pinned_fingerprint, public_key FROM sync_peers WHERE peer_device_id = ?")
				.get(deviceId) as
				| { pinned_fingerprint: string | null; public_key: string | null }
				| undefined;
			const peerPublicKey = String(peer?.public_key ?? "").trim();
			const peerFingerprint =
				String(peer?.pinned_fingerprint ?? "").trim() ||
				(peerPublicKey ? fingerprintPublicKey(peerPublicKey) : "");
			if (
				(peerFingerprint || peerPublicKey) &&
				(peerFingerprint !== enrollment.fingerprint ||
					(peerPublicKey && peerPublicKey !== enrollment.publicKey))
			) {
				return "undetermined";
			}
			const observed = await peerSupportsSyncRequirements(store, deviceId, {
				scoped: true,
				reassignScope: true,
			});
			if (observed !== "undetermined") return observed;
			const observedAtMs = Date.parse(now());
			if (
				enrollment.presenceCapabilityExpiresAtMs == null ||
				!Number.isFinite(observedAtMs) ||
				enrollment.presenceCapabilityExpiresAtMs <= observedAtMs
			) {
				return "undetermined";
			}
			// The current coordinator listing binds canonical ownership to this exact
			// enrollment key. Fresh authenticated presence separately proves capability.
			if (enrollment.ownershipIdentityId === enrollment.identityId) return "supported";
			// A consumed, still-reviewed Team/add-device invite remains an alternative
			// identity proof before normal peer discovery can observe the new device.
			const evidence = await loadReviewedRecipientInviteEvidence(targetOptions.groupId).catch(
				() => [],
			);
			return evidence.some(
				(invite) =>
					invite.group_id === targetOptions.groupId &&
					invite.bound_device_id === deviceId &&
					invite.recipient_actor_id === enrollment.identityId &&
					invite.bound_public_key === enrollment.publicKey &&
					invite.bound_fingerprint === enrollment.fingerprint,
			)
				? "supported"
				: "undetermined";
		},
		revoke: async (input): Promise<RecipientPolicyCoordinatorEffectReceipt> => {
			const targetOptions = coordinatorOptions(input.scopeId);
			await coordinatorRevokeScopeMembershipAction({
				effectId: input.effectId,
				groupId: targetOptions.groupId,
				scopeId: input.scopeId,
				deviceId: input.deviceId,
				remoteUrl: targetOptions.remoteUrl,
				adminSecret: targetOptions.adminSecret,
			});
			return {
				effectId: input.effectId,
				scopeId: input.scopeId,
				deviceId: input.deviceId,
				status: "revoked",
			};
		},
		grant: async (input): Promise<RecipientPolicyCoordinatorEffectReceipt> => {
			const targetOptions = coordinatorOptions(input.scopeId);
			const membership = await coordinatorGrantScopeMembershipAction({
				effectId: input.effectId,
				groupId: targetOptions.groupId,
				scopeId: input.scopeId,
				deviceId: input.deviceId,
				role: input.role,
				coordinatorId: targetOptions.coordinatorId,
				remoteUrl: targetOptions.remoteUrl,
				adminSecret: targetOptions.adminSecret,
			});
			return {
				effectId: input.effectId,
				scopeId: membership.scope_id,
				deviceId: membership.device_id,
				status: membership.status === "active" ? "active" : "revoked",
			};
		},
		refresh: async ({ scopeId }) => {
			const boundary = target(scopeId);
			const refreshed = await refreshConfiguredScopeMembershipCache(store.db, config, {
				keysDir: syncKeysDir(),
				dbPath: store.dbPath,
			});
			const group = refreshed.groups.find((item) => item.groupId === boundary.groupId);
			if (group?.status !== "refreshed") throw new Error("recipient_policy_effect_failed");
			await refreshAuthorizedCoordinatorPeerTrust(store, config);
		},
	});
}

/** Adds boundary provisioning, which only the device holding the admin secret can run. */
function withBoundaryProvisioner(
	store: MemoryStore,
	config: ReturnType<typeof readCoordinatorSyncConfig>,
	effects: RecipientPolicyReconcilerEffects,
): RecipientPolicyReconcilerEffects {
	const provisionBoundary: RecipientPolicyReconcilerEffects["provisionBoundary"] = async (
		input,
	) => {
		if (!config.syncCoordinatorUrl?.trim() || !config.syncCoordinatorAdminSecret?.trim()) {
			throw new Error("recipient_policy_effect_failed");
		}
		const { groupId } = projectInviteStatus(config);
		await provisionRecipientPolicyBoundary(
			store.db,
			input,
			managedBoundaryCoordinatorDependencies(store, config, groupId, runRefreshDirectly),
		);
	};
	return { ...effects, provisionBoundary };
}

export async function reconcileRecipientPolicyProjects(
	store: MemoryStore,
	options: {
		limit?: number;
		now?: Date;
		backoffMs?: number;
		leaseOwner?: string;
		effects?: RecipientPolicyReconcilerEffects;
		reconcileProject?: typeof reconcileRecipientPolicyProject;
	} = {},
): Promise<ReconcileRecipientPolicyProjectsResult> {
	return reconcileRecipientPolicyProjectsOperation(store, {
		...options,
		effects: options.effects ?? createRecipientPolicyReconcilerEffects(store),
	});
}

export type RecipientPolicyReconciliationReadState =
	| "active"
	| "legacy_scope"
	| "needs_attention"
	| "pending"
	| "verifying"
	| "waiting";

export interface RecipientPolicyReconciliationReadModel {
	version: 1;
	items: Array<{
		canonicalProjectIdentity: string;
		state: RecipientPolicyReconciliationReadState;
		label: string;
		explanation: string;
		deliveredCopiesMayRemain: true;
		revocationWarning: string;
	}>;
}

function recipientPolicyReadState(
	authority: ReturnType<typeof getRecipientPolicyAuthorityState>,
): RecipientPolicyReconciliationReadState {
	if (!authority) return "pending";
	if (authority.safeErrorCode && RECIPIENT_POLICY_WAITING_ERRORS.has(authority.safeErrorCode)) {
		return "waiting";
	}
	// A Project in a shared multi-Project scope stays under that scope's enforcement; no one has
	// anything to do until it gets a managed scope of its own.
	if (
		authority.authorityState === "legacy" &&
		authority.safeErrorCode === RECIPIENT_POLICY_SHARED_SCOPE_CODE
	) {
		return "legacy_scope";
	}
	if (authority.safeErrorCode || authority.authorityState === "rolled_back") {
		return "needs_attention";
	}
	if (authority.authorityState === "active") return "active";
	if (authority.authorityState === "eligible") return "verifying";
	return "pending";
}

function recipientPolicyReadCopy(state: RecipientPolicyReconciliationReadState): {
	label: string;
	explanation: string;
} {
	if (state === "active") {
		return {
			label: "Recipient policy active",
			explanation: "Recipient policy now controls future access for this Project.",
		};
	}
	if (state === "verifying") {
		return {
			label: "Verifying recipient policy",
			explanation: "Current access matches recipient policy and needs one more stable check.",
		};
	}
	if (state === "waiting") {
		return {
			label: "Waiting to reconcile",
			explanation:
				"Waiting for devices or a fresh coordinator snapshot. No partial grant is applied.",
		};
	}
	if (state === "legacy_scope") {
		return {
			label: "Shared scope controls access",
			explanation:
				"Access for this Project is still controlled by the shared scope it belongs to. Nothing is required.",
		};
	}
	if (state === "needs_attention") {
		return {
			label: "Reconciliation needs attention",
			explanation:
				"Legacy scope enforcement remains in control until this Project is safe to retry.",
		};
	}
	return {
		label: "Recipient policy pending",
		explanation: "Legacy scope enforcement remains in control while reconciliation is pending.",
	};
}

function recipientPolicyAuthorityForAliases(
	store: MemoryStore,
	canonicalProjectIdentity: string,
	aliases: string[],
): ReturnType<typeof getRecipientPolicyAuthorityState> {
	const canonical = getRecipientPolicyAuthorityState(store.db, canonicalProjectIdentity);
	if (canonical) return canonical;
	return (
		aliases
			.filter((identity) => identity !== canonicalProjectIdentity)
			.map((identity) => getRecipientPolicyAuthorityState(store.db, identity))
			.filter((state): state is NonNullable<typeof state> => state != null)
			.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0] ?? null
	);
}

export function listRecipientPolicyReconciliationStatus(
	store: MemoryStore,
): RecipientPolicyReconciliationReadModel {
	const projectIds = (
		store.db
			.prepare(
				`SELECT DISTINCT canonical_project_identity FROM project_recipients WHERE status = 'active'
				 UNION SELECT canonical_project_identity FROM recipient_policy_authority_states
				 ORDER BY canonical_project_identity`,
			)
			.all() as Array<{ canonical_project_identity: string }>
	).map((row) => row.canonical_project_identity);
	const repositoryIdentities = repositoryIdentitiesByWorkspace(store.db);
	const aliasesByProject = new Map<string, string[]>();
	for (const projectId of projectIds) {
		const canonical = canonicalRepositoryProjectIdentity(repositoryIdentities, projectId);
		aliasesByProject.set(canonical, [...(aliasesByProject.get(canonical) ?? []), projectId]);
	}
	const canonicalProjectIds = [...aliasesByProject.keys()].toSorted();
	return {
		version: 1,
		items: canonicalProjectIds.map((canonicalProjectIdentity) => {
			const state = recipientPolicyReadState(
				recipientPolicyAuthorityForAliases(
					store,
					canonicalProjectIdentity,
					aliasesByProject.get(canonicalProjectIdentity) ?? [],
				),
			);
			return {
				canonicalProjectIdentity,
				state,
				...recipientPolicyReadCopy(state),
				deliveredCopiesMayRemain: true,
				revocationWarning: SCOPE_MEMBERSHIP_REVOCATION_LIMITATION,
			};
		}),
	};
}

function sortActiveMaintenanceJobs<
	T extends { started_at: string | null; updated_at: string; kind: string },
>(jobs: T[]): T[] {
	return [...jobs].sort((a, b) => {
		const aTime = a.started_at ?? a.updated_at;
		const bTime = b.started_at ?? b.updated_at;
		if (aTime !== bTime) return aTime.localeCompare(bTime);
		return a.kind.localeCompare(b.kind);
	});
}

function summarizeMaintenanceJobs(
	jobs: MaintenanceJobSnapshot[],
	showDiagnostics: boolean,
): Array<Record<string, unknown>> {
	return sortActiveMaintenanceJobs(
		jobs.filter((job) => ["pending", "running", "failed"].includes(String(job.status ?? ""))),
	).map((job) => ({
		kind: job.kind,
		title: job.title,
		status: job.status,
		progress: job.progress,
		...(showDiagnostics
			? {
					message: job.message,
					error: job.error,
					metadata: job.metadata,
				}
			: {}),
	}));
}

function redactSemanticIndexDiagnostics(
	diagnostics: SemanticIndexDiagnostics,
	showDiagnostics: boolean,
): SemanticIndexDiagnostics {
	if (showDiagnostics || !diagnostics.maintenance_job) {
		return diagnostics;
	}
	const job = diagnostics.maintenance_job;
	const jobActive = job.status === "pending" || job.status === "running";
	// Without a running job the pending summary is only a count of memories that
	// have no vectors, which reveals nothing the job message would.
	const redactedSummaries: Partial<Record<SemanticIndexDiagnostics["state"], string>> = {
		failed: "Semantic-index catch-up failed",
		degraded: "Semantic index is running in degraded mode",
		...(jobActive ? { pending: "Semantic-index catch-up is pending" } : {}),
	};
	const summary = redactedSummaries[diagnostics.state] ?? diagnostics.summary;
	return {
		...diagnostics,
		summary,
		maintenance_job: {
			...diagnostics.maintenance_job,
			message: null,
			error: null,
		},
	};
}

function syncKeysDir(): string | undefined {
	return process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
}

/** Strip control/format characters and cap length so attacker-controlled
 * headers cannot forge log lines when included in diagnostics. */
function loggableHeaderValue(value: string | undefined): string {
	const sanitized = (value ?? "")
		.replace(/[\p{Cc}\p{Cf}]/gu, "")
		.slice(0, 64)
		.trim();
	return sanitized || "unknown";
}

function intEnvOr(name: string, fallback: number): number {
	const value = Number.parseInt(process.env[name] ?? "", 10);
	return Number.isFinite(value) ? value : fallback;
}

const MAX_SYNC_BODY_BYTES = intEnvOr("CODEMEM_SYNC_MAX_BODY_BYTES", 1_048_576);
const MAX_SYNC_OPS = intEnvOr("CODEMEM_SYNC_MAX_OPS", 2000);

async function readBoundedRequestBytes(request: Request, maxBytes: number): Promise<Buffer | null> {
	const contentLength = Number.parseInt(request.headers.get("content-length") ?? "", 10);
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		return null;
	}
	const stream = request.body;
	if (!stream) return Buffer.alloc(0);
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

const PAIRING_FILTER_HINT =
	"Run this on another device with codemem sync pair --accept '<payload>'. " +
	"On the accepting device, --include/--exclude control both what it sends and what it accepts from that peer.";

function pathWithQuery(url: string): string {
	const parsed = new URL(url);
	return parsed.search ? `${parsed.pathname}${parsed.search}` : parsed.pathname;
}

function unauthorizedPayload(): Record<string, string> {
	return { error: "unauthorized" };
}

const SYNC_AUTH_STORE_BUSY_REASON = "sync_auth_store_busy";

type AuthenticatedSyncPeer = {
	ok: true;
	reason: "ok";
	deviceId: string;
	authenticatedPeerSigningKey: string;
	signatureVersion?: 2 | 3;
};
type SyncAuthResult = AuthenticatedSyncPeer | { ok: false; reason: string; deviceId: string };

function authenticatedSyncPeer(
	deviceId: string,
	publicKey: string,
	signatureVersion?: 2 | 3,
): AuthenticatedSyncPeer {
	return {
		ok: true,
		reason: "ok",
		deviceId,
		authenticatedPeerSigningKey: publicKey,
		signatureVersion,
	};
}
type VerifiedDirectPeerSignature = { ok: true; version: 2 | 3 } | { ok: false; reason: string };

const DIRECT_PEER_SIGNATURE_VERSION_NUMBER = 3;

function logDirectPeerAuthDiagnostic(...reasons: Array<string | null>): void {
	const reason = reasons.find(
		(candidate) => candidate === "recipient_mismatch" || candidate === "signature_downgrade",
	);
	if (reason) console.warn(`[sync] peer auth failed: reason=${reason}`);
}

function isSqliteBusy(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const code = "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
	const message = err instanceof Error ? err.message : "";
	return code === "SQLITE_BUSY" || message.includes("database is locked");
}

function recordSyncAuthNonce(
	store: MemoryStore,
	deviceId: string,
	nonce: string,
	createdAt: string,
): SyncAuthResult | null {
	try {
		if (!recordNonce(store.db, deviceId, nonce, createdAt)) {
			return { ok: false, reason: "nonce_replay", deviceId };
		}
	} catch (err) {
		if (isSqliteBusy(err)) {
			return { ok: false, reason: SYNC_AUTH_STORE_BUSY_REASON, deviceId };
		}
		throw err;
	}

	const cutoff = new Date(Date.now() - DEFAULT_TIME_WINDOW_S * 2 * 1000).toISOString();
	try {
		cleanupNonces(store.db, cutoff);
	} catch (err) {
		if (!isSqliteBusy(err)) throw err;
		// Nonce cleanup is best-effort. A lock here should not fail a request
		// after its nonce was already recorded; the next request can prune.
	}
	return null;
}

function isSyncAuthStoreBusy(auth: SyncAuthResult): boolean {
	return !auth.ok && auth.reason === SYNC_AUTH_STORE_BUSY_REASON;
}

function syncAuthStoreBusyResponse(c: Context) {
	c.header("Retry-After", "1");
	return c.json({ error: SYNC_AUTH_STORE_BUSY_REASON }, 503);
}

function verifyDirectPeerRequestSignature(
	request: { method: string; url: string; header(name: string): string | undefined },
	body: Buffer,
	options: {
		deviceId: string;
		publicKey: string;
		expectedRecipientId: string;
		highestObservedVersion: number | null;
		requireDirectSignature?: boolean;
	},
): VerifiedDirectPeerSignature {
	const timestamp = request.header("X-Opencode-Timestamp") ?? "";
	const nonce = request.header("X-Opencode-Nonce") ?? "";
	const legacySignature = request.header("X-Opencode-Signature") ?? "";
	const recipientHeader = request.header("X-Codemem-Recipient");
	const directSignatureHeader = request.header("X-Codemem-Signature");
	const hasDirectMaterial = recipientHeader !== undefined || directSignatureHeader !== undefined;
	const direct = verifyDirectPeerSignature({
		method: request.method,
		pathWithQuery: pathWithQuery(request.url),
		bodyBytes: body,
		timestamp,
		nonce,
		recipientId: recipientHeader,
		expectedRecipientId: options.expectedRecipientId,
		signature: directSignatureHeader,
		publicKey: options.publicKey,
	});
	if ((hasDirectMaterial || options.requireDirectSignature) && direct.status === "absent") {
		return { ok: false, reason: "invalid_direct_signature" };
	}
	if (direct.status === "invalid") {
		return {
			ok: false,
			reason: direct.reason === "recipient_mismatch" ? direct.reason : "invalid_direct_signature",
		};
	}

	const legacyValid = verifySignature({
		method: request.method,
		pathWithQuery: pathWithQuery(request.url),
		bodyBytes: body,
		timestamp,
		nonce,
		signature: legacySignature,
		publicKey: options.publicKey,
		deviceId: options.deviceId,
	});
	if (!legacyValid) return { ok: false, reason: "invalid_signature" };
	if (
		direct.status === "absent" &&
		(options.highestObservedVersion ?? 0) >= DIRECT_PEER_SIGNATURE_VERSION_NUMBER
	) {
		return { ok: false, reason: "signature_downgrade" };
	}
	return { ok: true, version: direct.status === "valid" ? 3 : 2 };
}

function recordDirectPeerSignatureVersion(
	store: MemoryStore,
	deviceId: string,
	version: 3,
): SyncAuthResult | null {
	try {
		const advanced = recordHighestObservedDirectSignatureVersion(store.db, deviceId, version);
		if (!advanced) {
			const observed = store.db
				.prepare(
					`SELECT sync_peer_signature_state.highest_observed_direct_signature_version
					 FROM sync_peers
					 LEFT JOIN sync_peer_signature_state USING (peer_device_id)
					 WHERE sync_peers.peer_device_id = ? LIMIT 1`,
				)
				.pluck()
				.get(deviceId);
			if (observed === undefined) return { ok: false, reason: "unknown_peer", deviceId };
		}
		return null;
	} catch (err) {
		if (isSqliteBusy(err)) {
			return { ok: false, reason: SYNC_AUTH_STORE_BUSY_REASON, deviceId };
		}
		throw err;
	}
}

function checkedCurrentPeerKey(
	store: MemoryStore,
	deviceId: string,
):
	| { ok: true; publicKey: string; highestObservedVersion: number | null }
	| { ok: false; reason: string; deviceId: string } {
	const peerRow = store.db
		.prepare(
			`SELECT sync_peers.pinned_fingerprint, sync_peers.public_key,
			 sync_peer_signature_state.highest_observed_direct_signature_version
			 FROM sync_peers
			 LEFT JOIN sync_peer_signature_state USING (peer_device_id)
			 WHERE sync_peers.peer_device_id = ? LIMIT 1`,
		)
		.get(deviceId) as
		| {
				pinned_fingerprint: string | null;
				public_key: string | null;
				highest_observed_direct_signature_version: number | null;
		  }
		| undefined;
	if (!peerRow) {
		return { ok: false, reason: "unknown_peer", deviceId };
	}

	const pinnedFingerprint = String(peerRow.pinned_fingerprint ?? "").trim();
	const publicKey = String(peerRow.public_key ?? "").trim();
	if (!pinnedFingerprint || !publicKey) {
		return { ok: false, reason: "peer_record_incomplete", deviceId };
	}
	if (fingerprintPublicKey(publicKey) !== pinnedFingerprint) {
		return { ok: false, reason: "fingerprint_mismatch", deviceId };
	}
	return {
		ok: true,
		publicKey,
		highestObservedVersion: peerRow.highest_observed_direct_signature_version,
	};
}

/**
 * Returns true when the plain listener must refuse a verified device: every
 * device unless sync_allow_legacy_plaintext is on, and otherwise a device
 * recorded as noise_required. Only exists while direct Noise is on. Auth checks it after the signature verifies and before any nonce or pin
 * is recorded, so only the device itself can learn of the refusal, and it gets
 * the same 401 as every other auth failure.
 */
type PlaintextTransportGate = (
	store: MemoryStore,
	deviceId: string,
	request: { method: string; url: string },
) => boolean;

function plaintextTransportGate(mode: SyncServerMode): PlaintextTransportGate | undefined {
	if (!noiseActive(mode)) return undefined;
	// Unless the setting allows it, no device gets sync data in plaintext once Noise is on.
	const servesLegacy = servesLegacyPlaintext(mode);
	return (store, deviceId, request) => {
		if (marksNoiseStatusTarget(request)) return false;
		if (!servesLegacy) return true;
		return readPeerTransportPolicy(store.db, deviceId) === "noise_required";
	};
}

/**
 * A status request marked transport=noise1 inside its signed target. A grant
 * worker needs this one plaintext answer, the pin only, before Noise can admit it.
 */
function marksNoiseStatusTarget(request: { method: string; url: string }): boolean {
	const url = new URL(request.url, "http://sync.invalid");
	return (
		request.method === "GET" &&
		url.pathname === "/v1/status" &&
		url.searchParams.get("transport") === "noise1"
	);
}

function authorizeSyncRequest(
	store: MemoryStore,
	request: { method: string; url: string; raw?: Request; header(name: string): string | undefined },
	body: Buffer,
	binding?: ChannelBinding,
	transportGate?: PlaintextTransportGate,
): SyncAuthResult {
	const deviceId = (request.header("X-Opencode-Device") ?? "").trim();
	const signature = request.header("X-Opencode-Signature") ?? "";
	const timestamp = request.header("X-Opencode-Timestamp") ?? "";
	const nonce = request.header("X-Opencode-Nonce") ?? "";
	if (!deviceId || !signature || !timestamp || !nonce) {
		return { ok: false, reason: "missing_headers", deviceId };
	}
	const peer = checkedCurrentPeerKey(store, deviceId);
	if (!peer.ok) return peer;
	const { publicKey } = peer;
	if (binding !== undefined && !binding(request.raw, deviceId, publicKey)) {
		return { ok: false, reason: "channel_binding_mismatch", deviceId };
	}

	let verification: VerifiedDirectPeerSignature;
	try {
		const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
		verification = verifyDirectPeerRequestSignature(request, body, {
			deviceId,
			publicKey,
			expectedRecipientId: localDeviceId,
			highestObservedVersion: peer.highestObservedVersion,
			requireDirectSignature: binding !== undefined,
		});
	} catch {
		return { ok: false, reason: "signature_verification_error", deviceId };
	}
	if (!verification.ok) {
		return { ok: false, reason: verification.reason, deviceId };
	}
	if (transportGate?.(store, deviceId, request)) {
		return { ok: false, reason: "transport_downgrade_refused", deviceId };
	}

	const createdAt = new Date().toISOString();
	const nonceResult = recordSyncAuthNonce(store, deviceId, nonce, createdAt);
	if (nonceResult) return nonceResult;
	const versionResult = recordAdoptedSignatureVersion(store, deviceId, verification, binding);
	if (versionResult) return versionResult;
	return authenticatedSyncPeer(deviceId, publicKey, verification.version);
}

/** Records that the peer now signs with v3, unless the binding defers that to later traffic. */
function recordAdoptedSignatureVersion(
	store: MemoryStore,
	deviceId: string,
	verification: { version: 2 | 3 },
	binding: ChannelBinding | undefined,
): SyncAuthResult | null {
	if (verification.version !== DIRECT_PEER_SIGNATURE_VERSION_NUMBER) return null;
	if (binding?.deferSignatureAdoption) return null;
	return recordDirectPeerSignatureVersion(store, deviceId, verification.version);
}

/**
 * No channel exists before the upgrade, so the only binding demanded is the v3
 * signature. Its adoption is recorded later, by the authenticated inner traffic.
 */
const REQUIRE_DIRECT_SIGNATURE: ChannelBinding = Object.assign(() => true, {
	deferSignatureAdoption: true,
});

/**
 * Authorizes a direct Noise upgrade before any Noise byte is sent: a pinned
 * device, its current key, a fresh nonce, and a recipient-bound v3 signature
 * over the exact target. Bootstrap grants are never accepted here.
 */
export function authorizeDirectNoiseUpgrade(
	store: MemoryStore,
	request: { method: string; url: string; header(name: string): string | undefined },
): { ok: true; deviceId: string; publicKey: string } | { ok: false; busy: boolean } {
	const auth = authorizeSyncRequest(store, request, Buffer.alloc(0), REQUIRE_DIRECT_SIGNATURE);
	if (!auth.ok) {
		logDirectPeerAuthDiagnostic(auth.reason);
		return { ok: false, busy: isSyncAuthStoreBusy(auth) };
	}
	return { ok: true, deviceId: auth.deviceId, publicKey: auth.authenticatedPeerSigningKey };
}

function bootstrapPayloadRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function bootstrapPayloadText(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

function bootstrapNullableText(value: unknown): value is string | null {
	return value === null || typeof value === "string";
}

function validBootstrapEnrollment(value: unknown): value is CoordinatorEnrollment {
	if (!bootstrapPayloadRecord(value)) return false;
	return (
		bootstrapPayloadText(value.group_id) &&
		bootstrapPayloadText(value.device_id) &&
		bootstrapPayloadText(value.public_key) &&
		bootstrapPayloadText(value.fingerprint) &&
		bootstrapNullableText(value.identity_id) &&
		bootstrapNullableText(value.display_name) &&
		value.enabled === 1 &&
		bootstrapPayloadText(value.created_at) &&
		fingerprintPublicKey(value.public_key) === value.fingerprint
	);
}

function validBootstrapVerification(
	value: unknown,
	grantId: string,
): value is CoordinatorBootstrapGrantVerification {
	if (!bootstrapPayloadRecord(value) || value.authorization_version !== 1) return false;
	const grant = value.grant;
	if (!bootstrapPayloadRecord(grant)) return false;
	if (
		grant.grant_id !== grantId ||
		!bootstrapPayloadText(grant.group_id) ||
		!bootstrapPayloadText(grant.seed_device_id) ||
		!bootstrapPayloadText(grant.worker_device_id) ||
		!bootstrapPayloadText(grant.created_at) ||
		!bootstrapNullableText(grant.created_by) ||
		grant.revoked_at !== null ||
		!Number.isFinite(parseBootstrapExpiry(grant.expires_at))
	) {
		return false;
	}
	const seed = value.seed_enrollment;
	const worker = value.worker_enrollment;
	if (!validBootstrapEnrollment(seed) || !validBootstrapEnrollment(worker)) return false;
	return (
		seed.device_id === grant.seed_device_id &&
		worker.device_id === grant.worker_device_id &&
		seed.group_id === grant.group_id &&
		worker.group_id === grant.group_id
	);
}

function bootstrapSeedMatchesLocalIdentity(
	store: MemoryStore,
	seed: CoordinatorEnrollment,
): boolean {
	try {
		const [deviceId, fingerprint] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
		const publicKey = loadPublicKey(syncKeysDir());
		return (
			deviceId === seed.device_id &&
			publicKey === seed.public_key &&
			fingerprint === seed.fingerprint &&
			publicKey !== null &&
			fingerprintPublicKey(publicKey) === seed.fingerprint
		);
	} catch {
		return false;
	}
}

/**
 * Whether the scope is one of the grant group's coordinator scopes in this
 * machine's cache. A grant proves enrollment in one group only, so it must not
 * open a scope that this machine caches for the device through another group.
 */
function isBootstrapGrantGroupScope(
	store: MemoryStore,
	scopeId: string,
	grant: { group_id: string },
	coordinatorUrl: string,
): boolean {
	const cleanScopeId = scopeId.trim();
	if (!cleanScopeId) return false;
	return !!store.db
		.prepare(
			`SELECT 1 FROM replication_scopes
			 WHERE scope_id = ? AND group_id = ? AND coordinator_id = ?
			   AND authority_type = 'coordinator' LIMIT 1`,
		)
		.get(cleanScopeId, grant.group_id, buildBaseUrl(coordinatorUrl));
}

/** Why the verified grant does not authorize this request here, or null when it does. */
function bootstrapGrantFailureReason(
	store: MemoryStore,
	verification: CoordinatorBootstrapGrantVerification,
	request: {
		config: ReturnType<typeof readCoordinatorSyncConfig>;
		deviceId: string;
		localDeviceId: string;
		requestedScopeId: string | undefined;
	},
): string | null {
	const { grant } = verification;
	const groups = request.config.syncCoordinatorGroups;
	if (groups.length > 0 && !groups.includes(grant.group_id))
		return "bootstrap_grant_group_mismatch";
	if (grant.worker_device_id !== request.deviceId) return "bootstrap_grant_worker_mismatch";
	if (grant.seed_device_id !== request.localDeviceId) return "bootstrap_grant_seed_mismatch";
	if (parseBootstrapExpiry(grant.expires_at) <= Date.now()) return "bootstrap_grant_expired";
	// Re-read after the coordinator lookup; no async gap precedes the trust writes below.
	if (!bootstrapSeedMatchesLocalIdentity(store, verification.seed_enrollment))
		return "bootstrap_grant_seed_identity_invalid";
	// Refused before the nonce, the pin, or any memory is written or read.
	const scopeId = request.requestedScopeId;
	if (
		scopeId !== undefined &&
		!isBootstrapGrantGroupScope(store, scopeId, grant, request.config.syncCoordinatorUrl)
	)
		return "bootstrap_grant_scope_outside_group";
	return null;
}

/** The coordinator's record of a bootstrap grant, or null when no lookup succeeds. */
async function lookupBootstrapGrant(
	store: MemoryStore,
	config: ReturnType<typeof readCoordinatorSyncConfig>,
	grantId: string,
	localDeviceId: string,
): Promise<Record<string, unknown> | null> {
	const base = buildBaseUrl(config.syncCoordinatorUrl);
	const timeoutS = Math.max(1, config.syncCoordinatorTimeoutS);
	if (config.syncCoordinatorAdminSecret) {
		const [status, adminPayload] = await requestJson(
			"GET",
			`${base}/v1/admin/bootstrap-grants/${encodeURIComponent(grantId)}`,
			{ headers: { "X-Codemem-Coordinator-Admin": config.syncCoordinatorAdminSecret }, timeoutS },
		);
		return status === 200 ? adminPayload : null;
	}
	for (const groupId of config.syncCoordinatorGroups) {
		const lookupUrl = `${base}/v1/bootstrap-grants/${encodeURIComponent(grantId)}?group_id=${encodeURIComponent(groupId)}`;
		const [status, signedPayload] = await requestJson("GET", lookupUrl, {
			headers: buildAuthHeaders({
				deviceId: localDeviceId,
				dbPath: store.dbPath,
				method: "GET",
				url: lookupUrl,
				bodyBytes: Buffer.alloc(0),
				keysDir: syncKeysDir(),
			}),
			timeoutS,
			redirect: "error",
		});
		if (status === 200) return signedPayload;
	}
	return null;
}

async function authorizeBootstrapGrantRequest(
	store: MemoryStore,
	request: { method: string; url: string; header(name: string): string | undefined },
	body: Buffer,
	options: { requestedScopeId?: string; transportGate?: PlaintextTransportGate } = {},
): Promise<SyncAuthResult> {
	const grantId = (request.header("X-Codemem-Bootstrap-Grant") ?? "").trim();
	const deviceId = (request.header("X-Opencode-Device") ?? "").trim();
	const signature = request.header("X-Opencode-Signature") ?? "";
	const timestamp = request.header("X-Opencode-Timestamp") ?? "";
	const nonce = request.header("X-Opencode-Nonce") ?? "";
	if (!grantId || !deviceId || !signature || !timestamp || !nonce) {
		return { ok: false, reason: "missing_bootstrap_grant_headers", deviceId };
	}

	const config = readCoordinatorSyncConfig();
	if (!config.syncCoordinatorUrl) {
		return { ok: false, reason: "bootstrap_grant_coordinator_not_configured", deviceId };
	}

	let localDeviceId: string;
	let verification: CoordinatorBootstrapGrantVerification;
	try {
		[localDeviceId] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
		const payload = await lookupBootstrapGrant(store, config, grantId, localDeviceId);
		if (!payload) return { ok: false, reason: "bootstrap_grant_lookup_failed", deviceId };
		if (!validBootstrapVerification(payload, grantId)) {
			return { ok: false, reason: "bootstrap_grant_invalid_payload", deviceId };
		}
		verification = payload;
	} catch {
		return { ok: false, reason: "bootstrap_grant_lookup_failed", deviceId };
	}

	const grantFailure = bootstrapGrantFailureReason(store, verification, {
		config,
		deviceId,
		localDeviceId,
		requestedScopeId: options.requestedScopeId,
	});
	if (grantFailure) return { ok: false, reason: grantFailure, deviceId };
	const workerEnrollment = verification.worker_enrollment;
	const workerPublicKey = workerEnrollment.public_key;
	const workerFingerprint = workerEnrollment.fingerprint;

	const existingPeer = store.db
		.prepare(
			`SELECT highest_observed_direct_signature_version
			 FROM sync_peer_signature_state WHERE peer_device_id = ? LIMIT 1`,
		)
		.get(deviceId) as { highest_observed_direct_signature_version: number | null } | undefined;
	let signatureVerification: VerifiedDirectPeerSignature;
	try {
		signatureVerification = verifyDirectPeerRequestSignature(request, body, {
			deviceId,
			publicKey: workerPublicKey,
			expectedRecipientId: localDeviceId,
			highestObservedVersion: existingPeer?.highest_observed_direct_signature_version ?? null,
		});
	} catch {
		return { ok: false, reason: "bootstrap_grant_signature_verification_error", deviceId };
	}
	if (!signatureVerification.ok) {
		return { ok: false, reason: signatureVerification.reason, deviceId };
	}
	if (!isPeerTrustBindingCompatible(store.db, deviceId, workerPublicKey, workerFingerprint)) {
		return { ok: false, reason: "bootstrap_grant_peer_trust_conflict", deviceId };
	}
	if (options.transportGate?.(store, deviceId, request)) {
		return { ok: false, reason: "transport_downgrade_refused", deviceId };
	}

	const createdAt = new Date().toISOString();
	const nonceResult = recordSyncAuthNonce(store, deviceId, nonce, createdAt);
	if (nonceResult) return nonceResult;
	pinBootstrapGrantPeer(store.db, deviceId, workerEnrollment);
	if (signatureVerification.version === DIRECT_PEER_SIGNATURE_VERSION_NUMBER) {
		const versionResult = recordDirectPeerSignatureVersion(
			store,
			deviceId,
			signatureVerification.version,
		);
		if (versionResult) return versionResult;
	}
	return authenticatedSyncPeer(deviceId, workerPublicKey);
}

/**
 * The pin names no group, so the coordinator history alone records that a coordinator
 * vouched for this device. Both are written together, or neither is.
 */
const COORDINATOR_RECORD_UNVERIFIED = {
	error: COORDINATOR_FREE_BINDING_UNVERIFIED,
	detail:
		"codemem couldn't check this device's coordinator record because a file in the codemem keys folder is missing or damaged. Restore the keys folder that belongs with this database, then try again.",
};

const COORDINATOR_RECORD_UNAVAILABLE = {
	error: COORDINATOR_FREE_WITNESS_UNAVAILABLE,
	detail:
		"codemem couldn't save this device's coordinator record. Unlock or repair the keychain, or make the codemem keys folder writable, then try again.",
};

/** The status and body for a failed invitation import. */
export function inviteImportFailureResponse(
	error: unknown,
	invite: { projectInvite: boolean; recipientInvite: boolean },
): { status: 400 | 409 | 503; body: Record<string, unknown> } {
	const code = error instanceof Error ? error.message : String(error);
	// The paired devices that would stop receiving Local only memories, for the confirmation.
	if (error instanceof CoordinatorJoinConfirmationRequiredError)
		return { status: 409, body: { ...COORDINATOR_JOIN_CONFIRMATION, ...error.preview } };
	if (code === COORDINATOR_JOIN_CONFIRMATION_REQUIRED)
		return { status: 409, body: COORDINATOR_JOIN_CONFIRMATION };
	// The invitation is fine; this device couldn't record the join before sending it.
	if (code === COORDINATOR_FREE_WITNESS_UNAVAILABLE)
		return { status: 503, body: COORDINATOR_RECORD_UNAVAILABLE };
	if (code === COORDINATOR_FREE_BINDING_UNVERIFIED)
		return { status: 503, body: COORDINATOR_RECORD_UNVERIFIED };
	if (invite.projectInvite) return { status: 400, body: projectInviteAcceptanceFailure(error) };
	if (invite.recipientInvite)
		return { status: 400, body: { error: safeRecipientInviteError(error) } };
	return { status: 400, body: { error: code } };
}

function inviteImportFailure(
	c: Context,
	error: unknown,
	invite: { projectInvite: boolean; recipientInvite: boolean },
): Response {
	const { status, body } = inviteImportFailureResponse(error, invite);
	return c.json(body, status);
}

function pinBootstrapGrantPeer(
	db: MemoryStore["db"],
	deviceId: string,
	enrollment: Pick<CoordinatorEnrollment, "display_name" | "fingerprint" | "public_key">,
): void {
	markCoordinatorManaged(db, { keysDir: syncKeysDir() });
	db.transaction(() => {
		recordDeviceCoordinatorHistory(db, {
			deviceId,
			fingerprint: enrollment.fingerprint,
			source: "bootstrap_grant",
		});
		updatePeerAddresses(db, deviceId, [], {
			name: enrollment.display_name?.trim() || undefined,
			pinnedFingerprint: enrollment.fingerprint,
			publicKey: enrollment.public_key,
			replaceTrust: true,
		});
	})();
}

function parseJsonList(value: unknown): string[] {
	if (value == null) return [];
	if (typeof value === "string") {
		try {
			const parsed = JSON.parse(value) as unknown;
			if (!Array.isArray(parsed)) return [];
			return parsed.map((entry) => String(entry ?? "").trim()).filter(Boolean);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(value)) return [];
	return value.map((entry) => String(entry ?? "").trim()).filter(Boolean);
}

function readPeerProjectFilters(
	store: MemoryStore,
	peerDeviceId: string,
): { include: string[]; exclude: string[] } {
	const globalConfig = readCoordinatorSyncConfig();
	const row = store.db
		.prepare(
			"SELECT projects_include_json, projects_exclude_json FROM sync_peers WHERE peer_device_id = ? LIMIT 1",
		)
		.get(peerDeviceId) as
		| { projects_include_json: string | null; projects_exclude_json: string | null }
		| undefined;
	if (!row) {
		return {
			include: globalConfig.syncProjectsInclude,
			exclude: globalConfig.syncProjectsExclude,
		};
	}
	const hasOverride = row.projects_include_json != null || row.projects_exclude_json != null;
	if (!hasOverride) {
		return {
			include: globalConfig.syncProjectsInclude,
			exclude: globalConfig.syncProjectsExclude,
		};
	}
	return {
		include: parseJsonList(row.projects_include_json),
		exclude: parseJsonList(row.projects_exclude_json),
	};
}

function currentProjectScope(
	row: Record<string, unknown>,
	effective?: { include: string[]; exclude: string[] },
): Record<string, unknown> {
	return {
		include: safeJsonList(row.projects_include_json as string | null),
		exclude: safeJsonList(row.projects_exclude_json as string | null),
		effective_include:
			effective?.include ?? safeJsonList(row.projects_include_json as string | null),
		effective_exclude:
			effective?.exclude ?? safeJsonList(row.projects_exclude_json as string | null),
		inherits_global: row.projects_include_json == null && row.projects_exclude_json == null,
	};
}

function cleanPeerScopeText(value: unknown): string | null {
	const text = String(value ?? "").trim();
	return text || null;
}

function peerAuthorizedScopes(store: MemoryStore, peerDeviceId: string): Record<string, unknown>[] {
	const deviceId = peerDeviceId.trim();
	if (!deviceId) return [];
	const rows = store.db
		.prepare(
			`SELECT
				rs.scope_id,
				rs.label,
				rs.kind,
				rs.authority_type,
				rs.coordinator_id,
				rs.group_id,
				sm.role,
				sm.membership_epoch,
				sm.updated_at
			 FROM scope_memberships sm
			 JOIN replication_scopes rs ON rs.scope_id = sm.scope_id
			 WHERE sm.device_id = ?
			   AND sm.status = 'active'
			   AND rs.status = 'active'
			   AND sm.membership_epoch >= rs.membership_epoch
			 ORDER BY CASE WHEN rs.authority_type = 'local' THEN 1 ELSE 0 END,
			          rs.label COLLATE NOCASE,
			          rs.scope_id`,
		)
		.all(deviceId) as Array<Record<string, unknown>>;
	return rows.map((row) => ({
		scope_id: String(row.scope_id ?? ""),
		label: String(row.label ?? row.scope_id ?? ""),
		kind: String(row.kind ?? "user"),
		authority_type: String(row.authority_type ?? "local"),
		coordinator_id: cleanPeerScopeText(row.coordinator_id),
		group_id: cleanPeerScopeText(row.group_id),
		role: String(row.role ?? "member"),
		membership_epoch: Number(row.membership_epoch ?? 0),
		updated_at: cleanPeerScopeText(row.updated_at),
	}));
}

function isPendingCaptureActorConflict(error: unknown): error is Error {
	return (
		error instanceof Error &&
		error.constructor === Error &&
		error.message === "device_adoption_actor_conflict"
	);
}

/**
 * Whether this device's identity may claim its actor row. Throws when another
 * process retired the identity; false preserves a pending capture conflict.
 */
function localIdentityMayClaimActor(store: MemoryStore): boolean {
	// A stale process must not re-flag the Identity a local switch retired.
	store.assertLocalIdentityCurrent();
	try {
		store.assertPendingLocalCaptureAdoptionActors();
	} catch (error) {
		if (isPendingCaptureActorConflict(error)) {
			// Preserve the conflict for explicit adoption instead of repairing it on restart.
			return false;
		}
		throw error;
	}
	return true;
}

/** Exactly one local actor row, and it is this device's actor: the state the repair writes. */
function localActorRecordCurrent(store: MemoryStore): boolean {
	const rows = store.db
		.prepare("SELECT actor_id, is_local FROM actors WHERE is_local = 1 OR actor_id = ?")
		.all(store.actorId) as Array<{ actor_id: string; is_local: number }>;
	return rows.length === 1 && rows[0]?.actor_id === store.actorId && rows[0]?.is_local === 1;
}

/** False leaves the conflict untouched; callers must check before claiming or merging identity. */
export function ensureLocalActorRecord(store: MemoryStore): boolean {
	// Reads call this on every request. When the row is already right and no local
	// capture awaits adoption, check it without the write transaction, which waits
	// for any other writer. Pending capture keeps the write reservation, so its
	// actor check and repair cannot be split by another connection's commit.
	if (!store.hasPendingLocalCapture() && localActorRecordCurrent(store)) {
		return localIdentityMayClaimActor(store);
	}
	return store.db
		.transaction(() => {
			if (!localIdentityMayClaimActor(store)) return false;
			persistLocalActorRecord(store);
			return true;
		})
		.immediate();
}

function persistLocalActorRecord(store: MemoryStore): void {
	const d = drizzle(store.db, { schema });
	const now = new Date().toISOString();
	// Invariant: exactly one row in `actors` has is_local=1, and it is the
	// row whose actor_id matches store.actorId. Stale is_local=1 rows can
	// appear when a device's actor_id changes (config edit, regenerated
	// device keys, DB copied from another machine). Demote any such rows
	// before ensuring the canonical local row exists.
	d.update(schema.actors)
		.set({ is_local: 0, updated_at: now })
		.where(and(eq(schema.actors.is_local, 1), ne(schema.actors.actor_id, store.actorId)))
		.run();
	const existing = d
		.select({ actor_id: schema.actors.actor_id, is_local: schema.actors.is_local })
		.from(schema.actors)
		.where(eq(schema.actors.actor_id, store.actorId))
		.get();
	if (existing) {
		// Row already exists for the canonical local actor id; the demotion
		// above guarantees it is the only is_local=1 row, but the row itself
		// may have been previously set to is_local=0 (e.g. via a stale demote
		// from an even earlier identity). Re-mark it as local idempotently.
		if (existing.is_local !== 1) {
			d.update(schema.actors)
				.set({ is_local: 1, updated_at: now })
				.where(eq(schema.actors.actor_id, store.actorId))
				.run();
		}
		return;
	}
	d.insert(schema.actors)
		.values({
			actor_id: store.actorId,
			display_name: store.actorDisplayName,
			is_local: 1,
			status: "active",
			merged_into_actor_id: null,
			created_at: now,
			updated_at: now,
		})
		.run();
}

function requireLocalActorRecord(store: MemoryStore): void {
	if (!ensureLocalActorRecord(store)) throw new Error("device_adoption_actor_conflict");
}

function ensureStableStoreIdentity(store: MemoryStore): string {
	const deviceId = ensureStableStoreDeviceIdentity(store);
	requireLocalActorRecord(store);
	return deviceId;
}

/** Preserve normal actor setup for reads, without repairing a pending conflict. */
function ensureStableStoreIdentityForRead(store: MemoryStore): string {
	const deviceId = ensureStableStoreDeviceIdentity(store);
	ensureLocalActorRecord(store);
	return deviceId;
}

const DEVICE_IDENTITY_UNAVAILABLE = {
	device_identity_missing:
		"This device's sync identity isn't set up yet. Nothing changed. Open Devices once to finish setting it up, then try again.",
	device_identity_ambiguous:
		"This database has more than one device identity, so codemem can't tell which device the change is for. Nothing changed. Report this as a codemem issue.",
} as const;

class DeviceIdentityUnavailableError extends Error {
	constructor(readonly code: keyof typeof DEVICE_IDENTITY_UNAVAILABLE) {
		super(code);
	}
}

/**
 * The one device identity this store already has and runs as. Mapping changes
 * analyze and write for the same device, so they never create or adopt an
 * identity or pick one of several: each would change which device the confirmed
 * guardrails were for. A store that still runs as the placeholder device has not
 * adopted its identity yet; loading Devices does that.
 */
function requireExistingDeviceIdentity(store: MemoryStore): string {
	const rows = store.db.prepare("SELECT device_id FROM sync_device LIMIT 2").pluck().all();
	if (rows.length === 0 || store.deviceId === "local") {
		throw new DeviceIdentityUnavailableError("device_identity_missing");
	}
	const [only] = rows;
	if (rows.length > 1 || only !== store.deviceId) {
		throw new DeviceIdentityUnavailableError("device_identity_ambiguous");
	}
	return store.deviceId;
}

/** Thrown inside a mapping write when the guardrails no longer match what was confirmed. */
class MappingGuardrailsChangedError extends Error {
	constructor(
		readonly warnings: ProjectScopeGuardrailWarning[],
		readonly missing: ProjectScopeGuardrailWarning[],
	) {
		super("guardrail_confirmation_required");
	}
}

function ensureStableStoreDeviceIdentity(store: MemoryStore): string {
	const [deviceId] = ensureStableStoreDeviceIdentityWithFingerprint(store);
	return deviceId;
}

function ensureStableStoreDeviceIdentityWithFingerprint(store: MemoryStore): [string, string] {
	const identity = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
	const [deviceId] = identity;
	store.adoptEnsuredDeviceIdentity(deviceId);
	return identity;
}

function findPeerDeviceIdForAddress(store: MemoryStore, address: string): string | null {
	const rows = store.db
		.prepare("SELECT peer_device_id, addresses_json FROM sync_peers")
		.all() as Array<{ peer_device_id: string; addresses_json: string | null }>;
	for (const row of rows) {
		const addresses = safeJsonList(row.addresses_json);
		if (addresses.includes(address)) return String(row.peer_device_id ?? "").trim() || null;
	}
	return null;
}

function claimLegacyDeviceAsSelf(store: MemoryStore, originDeviceId: string): number {
	const deviceId = String(originDeviceId || "").trim();
	if (!deviceId || deviceId === "unknown" || deviceId === store.deviceId) return 0;
	const personalWorkspaceId = `personal:${store.actorId}`;
	const result = store.db
		.prepare(
			`UPDATE memory_items
			 SET actor_id = ?,
			     actor_display_name = ?,
			     visibility = 'private',
			     workspace_id = ?,
			     workspace_kind = 'personal',
			     trust_state = 'trusted'
			 WHERE origin_device_id = ?
			   AND origin_device_id NOT IN (
			         SELECT peer_device_id FROM sync_peers WHERE peer_device_id IS NOT NULL
			   )
			   AND (
			         (
			             actor_id IS NULL
			          OR TRIM(actor_id) = ''
			          OR actor_id LIKE 'legacy-sync:%'
			          OR actor_id = ?
			         )
			     AND (
			             actor_id IS NULL
			          OR TRIM(actor_id) = ''
			          OR actor_id LIKE 'legacy-sync:%'
			          OR actor_display_name = ?
			          OR workspace_id = ?
			          OR trust_state = 'legacy_unknown'
			         )
			     )`,
		)
		.run(
			store.actorId,
			store.actorDisplayName,
			personalWorkspaceId,
			deviceId,
			store.actorId,
			LEGACY_SYNC_ACTOR_DISPLAY_NAME,
			LEGACY_SHARED_WORKSPACE_ID,
		);
	return Number(result.changes ?? 0);
}

function redactCoordinatorStatus(
	coordinator: Record<string, unknown>,
	showDiag: boolean,
): Record<string, unknown> {
	if (showDiag) return coordinator;
	const discovered = Array.isArray(coordinator.discovered_devices)
		? coordinator.discovered_devices.map((item) => {
				if (!item || typeof item !== "object") return item;
				const record = item as Record<string, unknown>;
				const addressCount = Array.isArray(record.addresses) ? record.addresses.length : 0;
				return {
					device_id: record.device_id,
					display_name: record.display_name ?? null,
					groups: Array.isArray(record.groups) ? record.groups : [],
					last_seen_at: record.last_seen_at ?? null,
					expires_at: record.expires_at ?? null,
					stale: Boolean(record.stale),
					needs_local_approval: Boolean(record.needs_local_approval),
					waiting_for_peer_approval: Boolean(record.waiting_for_peer_approval),
					incoming_reciprocal_request_id: record.incoming_reciprocal_request_id ?? null,
					outgoing_reciprocal_request_id: record.outgoing_reciprocal_request_id ?? null,
					fingerprint: null,
					addresses: [],
					address_count: addressCount,
				};
			})
		: [];
	return {
		...coordinator,
		discovered_devices: discovered,
	};
}

interface AcceptDiscoveredPeerOptions {
	peerDeviceId: string;
	fingerprint?: string;
	// Optional per-peer scope override. When undefined the group's scope
	// template is applied if auto_seed_scope is enabled; otherwise the peer
	// is enrolled with no scope filters.
	// Per-field: `undefined` = "inherit from template", `null` = "explicit empty",
	// `string[]` = "use this list". This avoids silently wiping the template's
	// exclude list when the caller only overrides include (or vice versa).
	scopeOverride?: {
		projects_include?: string[] | null;
		projects_exclude?: string[] | null;
	};
	// When provided and the caller is the admin-groups endpoint, this group
	// must be one of the match's coordinator groups. When undefined (legacy
	// /api/sync/peers/accept-discovered path) the match must belong to
	// exactly one group and that one is used.
	expectedGroupId?: string;
	// When provided, complete only the exact incoming reciprocal approval that
	// the caller reviewed instead of accepting a replacement request.
	expectedIncomingRequestId?: string;
}

type AcceptDiscoveredPeerNotConfiguredReason =
	| "coordinator_url_missing"
	| "coordinator_groups_empty"
	| "sync_disabled";

function detailForNotConfiguredReason(reason: AcceptDiscoveredPeerNotConfiguredReason): string {
	switch (reason) {
		case "coordinator_url_missing":
			return "Configure a coordinator URL before pairing with discovered peers.";
		case "coordinator_groups_empty":
			return "Join a coordinator team before pairing with discovered peers.";
		case "sync_disabled":
			return "Enable sync on this device before pairing with discovered peers.";
	}
}

async function acceptDiscoveredPeer(
	store: MemoryStore,
	input: AcceptDiscoveredPeerOptions,
): Promise<
	| {
			ok: true;
			peer_device_id: string;
			created: boolean;
			updated: boolean;
			name: string | null;
			group_id: string;
	  }
	| {
			ok: false;
			status: number;
			error: string;
			detail: string;
			reason?: AcceptDiscoveredPeerNotConfiguredReason;
	  }
> {
	const config = readCoordinatorSyncConfig();
	// Order: address the most foundational gap first so the detail string
	// guides the user through setup in the correct sequence.
	let notConfiguredReason: AcceptDiscoveredPeerNotConfiguredReason | null = null;
	if (!config.syncCoordinatorUrl) {
		notConfiguredReason = "coordinator_url_missing";
	} else if (config.syncCoordinatorGroups.length === 0) {
		notConfiguredReason = "coordinator_groups_empty";
	} else if (!config.syncEnabled) {
		notConfiguredReason = "sync_disabled";
	}
	if (notConfiguredReason) {
		return {
			ok: false,
			status: 400,
			error: "coordinator_not_configured",
			reason: notConfiguredReason,
			detail: detailForNotConfiguredReason(notConfiguredReason),
		};
	}
	const discovered = await lookupCoordinatorPeers(store, config);
	const inputFingerprint = String(input.fingerprint ?? "").trim();
	const candidates = discovered.filter(
		(peer) => String(peer.device_id ?? "").trim() === input.peerDeviceId,
	);
	const matchingCandidates = inputFingerprint
		? candidates.filter((peer) => String(peer.fingerprint ?? "").trim() === inputFingerprint)
		: candidates;
	const uniqueFingerprints = new Set(
		matchingCandidates.map((peer) => String(peer.fingerprint ?? "").trim()).filter(Boolean),
	);
	if (!inputFingerprint && uniqueFingerprints.size > 1) {
		return {
			ok: false,
			status: 409,
			error: "ambiguous_discovered_peer",
			detail:
				"That discovered device has multiple coordinator fingerprints. Enable diagnostics, refresh sync status, and choose the intended device before trusting it.",
		};
	}
	const match = matchingCandidates[0];
	if (!match) {
		return {
			ok: false,
			status: 404,
			error: "discovered_peer_not_found",
			detail: "That discovered device is no longer available. Refresh sync status and try again.",
		};
	}
	const expiresAt = String(match.expires_at ?? "").trim();
	const expired = expiresAt ? Date.parse(expiresAt) <= Date.now() : false;
	if (match.stale || expired) {
		return {
			ok: false,
			status: 409,
			error: "discovered_peer_stale",
			detail:
				"This discovered device's coordinator presence is stale. Wait for it to come online and refresh sync status before trusting it.",
		};
	}
	const nextFingerprint = String(match.fingerprint ?? "").trim();
	const nextPublicKey = String(match.public_key ?? "").trim();
	const nextName = String(match.display_name ?? "").trim() || null;
	const nextAddresses = Array.isArray(match.addresses)
		? match.addresses.filter((value): value is string => typeof value === "string")
		: [];
	if (!nextPublicKey) {
		return {
			ok: false,
			status: 409,
			error: "discovered_peer_missing_public_key",
			detail:
				"This discovered device is missing its coordinator public key. Refresh sync status and try again.",
		};
	}
	if (!nextFingerprint || fingerprintPublicKey(nextPublicKey) !== nextFingerprint) {
		return {
			ok: false,
			status: 409,
			error: "discovered_peer_fingerprint_mismatch",
			detail:
				"This discovered device's coordinator public key does not match its fingerprint. Refresh sync status or re-enroll the device before trusting it.",
		};
	}

	const groupIds = Array.isArray(match.groups)
		? match.groups.map((value) => String(value ?? "").trim()).filter(Boolean)
		: [];
	const freshGroupIds = Array.isArray(match.fresh_groups)
		? match.fresh_groups.map((value) => String(value ?? "").trim()).filter(Boolean)
		: [];
	let groupId: string;
	if (input.expectedGroupId) {
		if (!groupIds.includes(input.expectedGroupId)) {
			return {
				ok: false,
				status: 409,
				error: "peer_not_in_group",
				detail:
					"This discovered device is not visible through the specified coordinator group. Refresh sync status and try again.",
			};
		}
		if (!freshGroupIds.includes(input.expectedGroupId)) {
			return {
				ok: false,
				status: 409,
				error: "discovered_peer_stale",
				detail:
					"This discovered device's coordinator presence is stale for the specified group. Wait for it to come online and refresh sync status before trusting it.",
			};
		}
		groupId = input.expectedGroupId;
	} else {
		if (groupIds.length !== 1) {
			return {
				ok: false,
				status: 409,
				error: "ambiguous_coordinator_group",
				detail:
					groupIds.length > 1
						? "This device is visible through multiple coordinator groups. Review the team setup before approving it here."
						: "This device is missing coordinator group context. Refresh sync status and try again.",
			};
		}
		groupId = groupIds[0] as string;
	}
	const d = drizzle(store.db, { schema });
	const existing = d
		.select({
			peer_device_id: schema.syncPeers.peer_device_id,
			pinned_fingerprint: schema.syncPeers.pinned_fingerprint,
			public_key: schema.syncPeers.public_key,
			addresses_json: schema.syncPeers.addresses_json,
			discovered_via_group_id: schema.syncPeers.discovered_via_group_id,
		})
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.peer_device_id, input.peerDeviceId))
		.get();
	const existingFingerprint = String(existing?.pinned_fingerprint ?? "").trim();
	if (existing && existingFingerprint && existingFingerprint !== nextFingerprint) {
		return {
			ok: false as const,
			status: 409,
			error: "peer_conflict",
			detail:
				"An existing peer with this device id is pinned to a different fingerprint. Remove or repair the old peer before accepting this discovered device.",
		};
	}
	const existingAddresses = (() => {
		try {
			const raw = JSON.parse(String(existing?.addresses_json ?? "[]"));
			return Array.isArray(raw)
				? raw.filter((value): value is string => typeof value === "string")
				: [];
		} catch {
			return [];
		}
	})();
	const addressesJson = JSON.stringify(mergeAddresses(nextAddresses, existingAddresses));
	const coordinatorUrl = config.syncCoordinatorUrl || null;
	const seed = existing
		? null
		: newPairingScopeSeed(store, { coordinatorUrl, groupId, override: input.scopeOverride });
	if (seed && newPairingFiltersRefused(store, seed, input.peerDeviceId)) {
		return NEW_PAIRING_FILTERS_REFUSED;
	}
	await createCoordinatorReciprocalApproval(store, config, {
		groupId,
		requestedDeviceId: input.peerDeviceId,
		...(input.expectedIncomingRequestId
			? { expectedIncomingRequestId: input.expectedIncomingRequestId }
			: {}),
	});

	const now = new Date().toISOString();
	const result = store.db.transaction(() => {
		if (!existing) {
			const created = storeNewPairing(store, {
				peer_device_id: input.peerDeviceId,
				name: nextName,
				pinned_fingerprint: nextFingerprint || null,
				public_key: nextPublicKey,
				addresses_json: addressesJson,
				projects_include_json: seed?.include ?? null,
				projects_exclude_json: seed?.exclude ?? null,
				created_at: now,
				last_seen_at: now,
				discovered_via_coordinator_id: coordinatorUrl,
				discovered_via_group_id: groupId,
			});
			if (created !== "saved") return pairingCreationError(created);
			return {
				ok: true as const,
				peer_device_id: input.peerDeviceId,
				created: true,
				updated: false,
				name: nextName,
				group_id: groupId,
			};
		}
		d.update(schema.syncPeers)
			.set({
				name: nextName,
				pinned_fingerprint: nextFingerprint || existing.pinned_fingerprint || null,
				public_key: nextPublicKey || existing.public_key || null,
				addresses_json: addressesJson,
				last_seen_at: now,
				// Backfill group-discovery attribution on existing rows if we know
				// it now and it wasn't stamped before. Don't overwrite a non-null
				// group reference — that would silently move the peer between
				// teams and invalidate any template-seeded scope.
				...((existing as { discovered_via_group_id?: string | null }).discovered_via_group_id
					? {}
					: { discovered_via_group_id: groupId, discovered_via_coordinator_id: coordinatorUrl }),
			})
			.where(eq(schema.syncPeers.peer_device_id, input.peerDeviceId))
			.run();
		return {
			ok: true as const,
			peer_device_id: input.peerDeviceId,
			created: false,
			updated: true,
			name: nextName,
			group_id: groupId,
		};
	})();
	return result;
}

function filterOpsForPeer(
	store: MemoryStore,
	peerDeviceId: string,
	localDeviceId: string | null,
	ops: ReplicationOp[],
	options: {
		applyScopeFilter?: boolean;
		supportsReassignScope?: boolean;
		legacySourceCutoff?: LegacySourceCutoffSelection;
	} = {},
): {
	allowed: ReplicationOp[];
	skipped: number;
	skippedDetail: SafeSkippedSyncDetail | null;
	cursorBeforeHold?: string | null;
} {
	let cursorBeforeHold: string | null | undefined;
	const [allowed, , skipped] = filterReplicationOpsForSyncWithStatus(store.db, ops, peerDeviceId, {
		localDeviceId,
		applyScopeFilter: options.applyScopeFilter,
		supportsReassignScope: options.supportsReassignScope,
		legacySourceCutoff: options.legacySourceCutoff,
		onProjectMoveHeld: (_op, before) => {
			if (cursorBeforeHold === undefined) cursorBeforeHold = before;
		},
	});
	return {
		allowed,
		skipped: skipped?.skipped_count ?? 0,
		skippedDetail: skipped ? safeSkippedSyncDetail(skipped) : null,
		cursorBeforeHold,
	};
}

// ---------------------------------------------------------------------------
// Peer row mapping — deduplicated helper (fix #4)
// ---------------------------------------------------------------------------

// Bound synchronous lookahead. The peer can continue scanning on its next pull
// without using the scan position as its acknowledgement.
const MAX_PROJECT_MOVE_PULL_WINDOWS = 4;

function isPullScanContinuation(resume: string | undefined, firstEnd: string): resume is string {
	return resume !== undefined && resume.length <= 512 && resume.includes("|") && resume >= firstEnd;
}

function loadPeerPullWindow(
	store: MemoryStore,
	options: Parameters<typeof loadReplicationOpsForPeer>[1] & { deviceId: string },
	peer: {
		deviceId: string;
		supportsReassignScope: boolean;
		scanSince?: string;
		legacySourceCutoff?: LegacySourceCutoffSelection;
	},
) {
	const read = (since: string | null) => {
		const page = loadReplicationOpsForPeer(store.db, { ...options, since });
		if (page.reset_required) return page;
		return {
			...page,
			filtered: filterOpsForPeer(store, peer.deviceId, options.deviceId, page.ops, peer),
		};
	};
	const first = read(options.since);
	if (first.reset_required) return first;
	const before = first.filtered.cursorBeforeHold;
	const ack = before === undefined ? first.nextCursor : (before ?? options.since);
	if (before === undefined || !first.nextCursor) return { ...first, ack, scanCursor: null };

	const resume = peer.scanSince;
	let page = first;
	let scanCursor: string | null = first.nextCursor;
	const continuing = isPullScanContinuation(resume, scanCursor);
	if (continuing) scanCursor = resume;
	for (let windows = 1; scanCursor && windows < MAX_PROJECT_MOVE_PULL_WINDOWS; windows++) {
		if (!continuing && page.filtered.allowed.length > 0) break;
		const next = read(scanCursor);
		if (next.reset_required) break;
		page = next;
		scanCursor = page.nextCursor;
		if (page.filtered.allowed.length > 0) break;
	}
	return { ...page, ack, scanCursor };
}

function claimedLocalActorScopeStatus(
	store: MemoryStore,
	row: Record<string, unknown>,
): Record<string, unknown> | null {
	if (!row.claimed_local_actor) return null;
	const peerDeviceId = String(row.peer_device_id ?? "").trim();
	const actorId = String(row.actor_id ?? store.actorId).trim() || store.actorId;
	const grant = personalScopeGrantStatusForPeer(store.db, { peerDeviceId, actorId });
	return {
		scope_id: grant.scope_id,
		authorized: grant.authorized,
		state: grant.state,
		action_required: !grant.authorized,
	};
}

function archivedCoordinatorGroupResponse(
	groupId: string,
	group: NonNullable<Awaited<ReturnType<typeof coordinatorArchiveGroupAction>>>,
	status: ReturnType<typeof coordinatorAdminStatusPayload>,
	groups: ReturnType<typeof removeConfiguredCoordinatorGroup>,
) {
	return { ok: true, group, status, disconnected_group_id: groupId, groups };
}

function missingArchivedCoordinatorGroupResponse(
	groupId: string,
	status: ReturnType<typeof coordinatorAdminStatusPayload>,
	groups: ReturnType<typeof removeConfiguredCoordinatorGroup>,
) {
	return {
		error: "group_not_found_or_already_archived",
		status,
		disconnected_group_id: groupId,
		groups,
	};
}

/**
 * Map a raw sync_peers DB row to the API response shape.
 * When showDiag is false, sensitive fields (fingerprint, last_error, addresses)
 * are redacted.
 */
function mapPeerRow(
	store: MemoryStore,
	row: Record<string, unknown>,
	showDiag: boolean,
	recentOpsByPeer?: Map<string, { in: number; out: number }>,
	scopeRejectionsByPeer?: Map<string, InboundScopeRejectionPeerSummary>,
	localDeviceId?: string | null,
	loadDiagnosticKey?: ReturnType<typeof createPeerScopeDiagnosticKeyLoader>,
): Record<string, unknown> {
	const peerId = String(row.peer_device_id ?? "");
	const recentOps = recentOpsByPeer?.get(peerId) ?? { in: 0, out: 0 };
	const scopeRejections = scopeRejectionsByPeer?.get(peerId);
	const addresses = safeJsonList(row.addresses_json as string | null);
	const perScopeSync = listPerPeerScopeSyncState(store.db, {
		localDeviceId: localDeviceId ?? null,
		peerDeviceId: peerId,
		...peerScopeDiagnosticKeys(store, row, localDeviceId, loadDiagnosticKey),
	});
	return {
		peer_device_id: row.peer_device_id,
		name: row.name,
		fingerprint: showDiag ? row.pinned_fingerprint : null,
		pinned: Boolean(row.pinned_fingerprint),
		addresses: showDiag ? addresses : [],
		address_count: addresses.length,
		last_seen_at: row.last_seen_at,
		last_sync_at: row.last_sync_at,
		pairing_saved_at: row.pairing_saved_at,
		last_error: showDiag ? row.last_error : null,
		// The refusal code only, which names no address, so it is shown with diagnostics hidden.
		direct_sync_refusal: directSyncRefusalCode(row.last_error),
		runtime_version: row.runtime_version ?? null,
		runtime_version_observed_at: row.runtime_version_observed_at ?? null,
		has_error: Boolean(row.last_error),
		claimed_local_actor: Boolean(row.claimed_local_actor),
		claimed_local_actor_scope: claimedLocalActorScopeStatus(store, row),
		actor_id: row.actor_id ?? null,
		actor_display_name: row.actor_display_name ?? null,
		authorized_scopes: peerAuthorizedScopes(store, peerId),
		// Per-Space sync state intersecting local + peer membership and joining
		// per-scope replication cursor data. Use this surface to render
		// per-Space progress in CLI/UI without exposing the legacy `status=ok`
		// shorthand that hid scoped sync gaps in 0.32.x.
		per_scope_sync: perScopeSync,
		project_scope: {
			...currentProjectScope(row, readPeerProjectFilters(store, String(row.peer_device_id ?? ""))),
		},
		recent_ops: { in: recentOps.in, out: recentOps.out },
		scope_rejections: {
			total: scopeRejections?.total ?? 0,
			by_reason: scopeRejections?.by_reason ?? {},
			last_at: scopeRejections?.last_at ?? null,
		},
		discovered_via_coordinator_id:
			typeof row.discovered_via_coordinator_id === "string"
				? row.discovered_via_coordinator_id
				: null,
		discovered_via_group_id:
			typeof row.discovered_via_group_id === "string" ? row.discovered_via_group_id : null,
	};
}

function redactSyncAttemptError(error: unknown): string | null {
	const text = String(error ?? "").trim();
	if (!text) return null;
	return "sync attempt failed; enable diagnostics for details";
}

function mapSyncAttemptRow(
	row: Record<string, unknown>,
	showDiag: boolean,
	addresses?: string[],
): Record<string, unknown> {
	const redactedError = redactSyncAttemptError(row.error);
	return {
		...row,
		error: showDiag ? row.error : redactedError,
		error_redacted: !showDiag && redactedError != null,
		status: attemptStatus(row),
		address: showDiag && addresses?.length ? addresses[0] : null,
	};
}

const SYNC_SCOPE_REJECTION_WINDOW_SECONDS = 24 * 60 * 60;
const CLEANUP_DIAGNOSTICS_MAX_ROWS = 250;

function recentScopeRejectionsByPeer(
	store: MemoryStore,
): Map<string, InboundScopeRejectionPeerSummary> {
	const cutoff = new Date(Date.now() - SYNC_SCOPE_REJECTION_WINDOW_SECONDS * 1000).toISOString();
	const summaries = summarizeInboundScopeRejections(store.db, { sinceIso: cutoff });
	const map = new Map<string, InboundScopeRejectionPeerSummary>();
	for (const summary of summaries) {
		const id = String(summary.peer_device_id ?? "").trim();
		if (!id) continue;
		map.set(id, summary);
	}
	return map;
}

function staleRowsForCleanupDiagnostics(store: MemoryStore, localDeviceId: string) {
	return diagnoseStalePeerReceivedRows(store.db, {
		localDeviceId,
		keysDir: syncKeysDir(),
		maxRows: CLEANUP_DIAGNOSTICS_MAX_ROWS,
	});
}

/**
 * Applies a push. One that held an op until this device's records are confirmed after its refusal
 * refreshes them before it answers, so the sender's next push is decided by records that new.
 */
async function finishProtocolPush(
	c: Context,
	store: MemoryStore,
	input: Parameters<typeof writeProtocolPush>[2],
) {
	const response = writeProtocolPush(c, store, input);
	await refreshRequestedProjectSpaces(store.db, { keysDir: syncKeysDir(), dbPath: store.dbPath });
	return response;
}

function writeProtocolPush(
	c: Context,
	store: MemoryStore,
	input: {
		context: ReturnType<typeof syncScopeAuthorizationContext>;
		auth: AuthenticatedSyncPeer;
		body: Record<string, unknown>;
		ops: ReplicationOp[];
		filtered: ReturnType<typeof filterOpsForPeer>;
		scopeId: string | null;
		enabled: boolean;
		selection?: { selected?: ReadonlySet<string>; scopeIds: ReadonlySet<string> };
	},
) {
	const { context, auth, body, ops, scopeId, enabled, filtered } = input;
	const selection = currentPostSelection(store.db, input.selection);
	const { localDeviceId, peerDeviceId } = context;
	const write = () => {
		const admission = selection
			? directPostAdmission(auth, body, scopeId, selection.selected, ops)
			: undefined;
		// Withdrawn scopes are skipped by apply. Check the original signed batch at the fence.
		const eligible = ops.filter((op) => !isProjectScopeWithdrawn(context.db, cleanOpScopeId(op)));
		const admittedCleanupScopeId =
			admission && eligible.some((op) => op.scope_id === LOCAL_DEFAULT_SCOPE_ID)
				? admission.sourceScopeId
				: undefined;
		const rejected = rejectUnauthorizedInboundBatch(c, eligible, context, {
			enabled,
			scopeId,
			admittedCleanupScopeId,
		});
		if (rejected) return rejected;
		const result = applyPeerReplicationOps(store, filtered.allowed, localDeviceId, {
			keysDir: syncKeysDir(),
			peerDeviceId,
			...(selection
				? {
						inboundScopeValidation: {
							enabled,
							peerDeviceId: auth.signatureVersion === 3 ? peerDeviceId : undefined,
							pinnedFingerprint: fingerprintPublicKey(auth.authenticatedPeerSigningKey),
						},
						legacySourceInbound: {
							scopeIds: selection.scopeIds,
							scopeId,
							admission,
							originalOps: ops,
						},
					}
				: {}),
		});
		return c.json({
			...result,
			...(selection && result.rejected
				? { rejections: peerFacingRejections(ops, result.rejections) }
				: {}),
			skipped: result.skipped + filtered.skipped,
			skipped_detail: filtered.skippedDetail,
			sync_capability: LOCAL_SYNC_CAPABILITY,
			scope_id: scopeId,
			...legacySourceGenerationFields(scopeId, admission),
		});
	};
	try {
		return selection ? store.db.transaction(write).immediate() : write();
	} catch (error) {
		if (!(error instanceof TransferPausedError) || !selection) throw error;
		const named =
			scopeId === error.scopeId || ops.some((op) => cleanOpScopeId(op) === error.scopeId);
		return c.json(
			{ error: TRANSFER_PAUSED_ERROR, ...(named ? { scope_id: error.scopeId } : {}) },
			TRANSFER_PAUSED_STATUS,
		);
	}
}

function currentPostSelection(
	db: MemoryStore["db"],
	configured?: { selected?: ReadonlySet<string>; scopeIds: ReadonlySet<string> },
) {
	const scopeIds = legacySourceTransportScopes(db, configured?.scopeIds);
	return scopeIds?.size
		? { scopeIds, selected: legacySourceTransportScopes(db, configured?.selected) }
		: undefined;
}

function directPostAdmission(
	auth: AuthenticatedSyncPeer,
	body: Record<string, unknown>,
	scopeId: string | null,
	selected: ReadonlySet<string> | undefined,
	ops: ReplicationOp[],
) {
	let admission: ReturnType<typeof readLegacySourceBodyAdmission>;
	try {
		admission = readLegacySourceBodyAdmission(scopeId, body);
	} catch {
		throw new TransferPausedError(scopeId ?? "");
	}
	if (!scopeId || !selected?.has(scopeId)) {
		if (admission) throw new TransferPausedError(scopeId ?? "");
		return;
	}
	if (auth.signatureVersion !== 3 || !admission) throw new TransferPausedError(scopeId);
	const mismatch =
		!Array.isArray(body.ops) ||
		body.ops.length !== ops.length ||
		ops.some((op) => !postOpMatchesScope(op, scopeId));
	if (mismatch) throw new TransferPausedError(scopeId);
	return admission;
}

function postOpMatchesScope(op: ReplicationOp, scopeId: string) {
	const declared = cleanOpScopeId(op);
	if (op.op_type !== "access_cleanup") return declared === scopeId;
	// The producer puts the affected scope in the payload and uses a local-default envelope.
	if (op.scope_id === LOCAL_DEFAULT_SCOPE_ID) return canonicalCleanupMatchesScope(op, scopeId);
	return (
		(!declared || declared === scopeId) &&
		parseAccessCleanupPayload(op).cleanup_scope_id === scopeId
	);
}

function canonicalCleanupMatchesScope(op: ReplicationOp, scopeId: string): boolean {
	if (op.entity_type !== "memory_item" || typeof op.payload_json !== "string") return false;
	try {
		const payload = JSON.parse(op.payload_json) as Record<string, unknown> | null;
		return (
			payload?.cleanup_scope_id === scopeId &&
			(payload.scope_id == null || payload.scope_id === scopeId)
		);
	} catch {
		return false;
	}
}

function cleanupDiagnostics(
	store: MemoryStore,
	localDeviceId: string | null,
	showDiag: boolean,
): Record<string, unknown> {
	// latest_at is the cleanup's own clock. Its created_at is only its place in the op stream,
	// which can run ahead of the clock (replication-op-stamp.ts).
	const opRows = store.db
		.prepare(
			`SELECT
				SUM(CASE WHEN device_id = ? THEN 1 ELSE 0 END) AS source_authored,
				SUM(CASE WHEN device_id != ? THEN 1 ELSE 0 END) AS applied,
				MAX(clock_updated_at) AS latest_at
			 FROM replication_ops
			 WHERE op_type = ?`,
		)
		.get(localDeviceId ?? "", localDeviceId ?? "", ACCESS_CLEANUP_OP_TYPE) as
		| { applied: number | null; latest_at: string | null; source_authored: number | null }
		| undefined;
	const stale =
		localDeviceId && showDiag
			? staleRowsForCleanupDiagnostics(store, localDeviceId)
			: { ambiguous: [], checked: 0, retained: 0, would_delete: 0, would_delete_memory_ids: [] };
	const ambiguousByReason: Record<string, number> = {};
	for (const item of stale.ambiguous) {
		ambiguousByReason[item.reason] = (ambiguousByReason[item.reason] ?? 0) + 1;
	}
	const sourceAuthored = Number(opRows?.source_authored ?? 0);
	const applied = Number(opRows?.applied ?? 0);
	const ambiguous = stale.ambiguous.length;
	const state = stale.would_delete
		? "cleanup_pending"
		: ambiguous
			? "needs_review"
			: applied
				? "cleanup_applied"
				: sourceAuthored
					? "cleanup_announced"
					: "clear";
	return {
		state,
		access_cleanup_ops: {
			source_authored: sourceAuthored,
			applied,
			latest_at: opRows?.latest_at ?? null,
		},
		stale_peer_rows: {
			checked: stale.checked,
			diagnostic_limit: showDiag ? CLEANUP_DIAGNOSTICS_MAX_ROWS : 0,
			scan_skipped: !showDiag || !localDeviceId,
			would_remove: stale.would_delete,
			ambiguous,
			ambiguous_by_reason: ambiguousByReason,
			retained: stale.retained,
			items: showDiag ? stale.ambiguous.slice(0, 25) : undefined,
		},
		redacted: !showDiag,
	};
}

type LegacySharedReviewCandidate = ReturnType<typeof listProjectScopeCandidates>[number];

interface LegacySharedReviewGroupAccumulator {
	display_project: string;
	identity_source: string;
	last_updated_at: string | null;
	memory_count: number;
	memory_sample_rows: Array<{
		is_owned_by_self: boolean;
		row: LegacySharedReviewSummaryRow;
	}>;
	peer_owned_memory_count: number;
	reassignable_memory_count: number;
	suggested_scope_id: string | null;
	suggestion_reason: string | null;
	workspace_identity: string;
}

function legacySharedReviewSuggestedScope(candidate: LegacySharedReviewCandidate | undefined) {
	const resolvedScope = candidate?.resolved_scope_id ?? null;
	if (
		resolvedScope &&
		resolvedScope !== LOCAL_DEFAULT_SCOPE_ID &&
		resolvedScope !== LEGACY_SHARED_REVIEW_SCOPE_ID
	) {
		return resolvedScope;
	}
	return candidate?.suggested_scope_id ?? null;
}

function addLegacySharedReviewRow(
	groups: Map<string, LegacySharedReviewGroupAccumulator>,
	row: LegacySharedReviewSummaryRow,
	identity: ReturnType<typeof canonicalWorkspaceIdentity>,
	candidate: LegacySharedReviewCandidate | undefined,
	isOwnedBySelf: boolean,
): void {
	const existing = groups.get(identity.value);
	if (existing) {
		existing.memory_count += 1;
		if (isOwnedBySelf) existing.reassignable_memory_count += 1;
		else existing.peer_owned_memory_count += 1;
		if (
			row.updated_at &&
			(!existing.last_updated_at || row.updated_at > existing.last_updated_at)
		) {
			existing.last_updated_at = row.updated_at;
		}
		if (existing.memory_sample_rows.length < LEGACY_SHARED_REVIEW_SAMPLE_LIMIT) {
			existing.memory_sample_rows.push({ is_owned_by_self: isOwnedBySelf, row });
		}
		return;
	}
	const suggestedScope = legacySharedReviewSuggestedScope(candidate);
	groups.set(identity.value, {
		workspace_identity: identity.value,
		identity_source: identity.source,
		display_project: identity.displayProject ?? row.project ?? row.cwd ?? identity.value,
		memory_count: 1,
		reassignable_memory_count: isOwnedBySelf ? 1 : 0,
		peer_owned_memory_count: isOwnedBySelf ? 0 : 1,
		last_updated_at: row.updated_at ?? null,
		memory_sample_rows: [{ is_owned_by_self: isOwnedBySelf, row }],
		suggested_scope_id: suggestedScope,
		suggestion_reason: suggestedScope
			? (candidate?.suggestion_reason ??
				"Existing project mapping can be reviewed as a destination, but legacy data is not promoted automatically.")
			: null,
	});
}

function collectLegacySharedReviewGroups(store: MemoryStore) {
	const hasLegacyRows = store.db
		.prepare(
			`SELECT 1 FROM memory_items
			 WHERE scope_id = ? AND active = 1 AND deleted_at IS NULL LIMIT 1`,
		)
		.get(LEGACY_SHARED_REVIEW_SCOPE_ID);
	if (!hasLegacyRows) {
		return {
			groups: new Map<string, LegacySharedReviewGroupAccumulator>(),
			lastUpdatedAt: null,
			memoryCount: 0,
		};
	}
	const ownedBySelf = store.buildOwnershipPredicate();
	const repositoryIdentities = repositoryIdentitiesByWorkspace(store.db);
	const candidatesByIdentity = new Map(
		listProjectScopeCandidates(store.db, { limit: null }).map((candidate) => [
			candidate.workspace_identity,
			candidate,
		]),
	);
	const groups = new Map<string, LegacySharedReviewGroupAccumulator>();
	let memoryCount = 0;
	let lastUpdatedAt: string | null = null;
	for (const row of legacySharedReviewSummaryRows(store)) {
		memoryCount += 1;
		if (row.updated_at && (!lastUpdatedAt || row.updated_at > lastUpdatedAt)) {
			lastUpdatedAt = row.updated_at;
		}
		const identity = canonicalWorkspaceIdentity({
			cwd: row.cwd,
			gitBranch: row.git_branch,
			gitRemote: row.git_remote,
			repositoryIdentity: repositoryIdentityForWorkspace(repositoryIdentities, {
				cwd: row.cwd,
				gitRemote: row.git_remote,
				metadataJson: row.session_metadata_json,
			}),
			project: row.project,
			workspaceId: row.workspace_id,
		});
		addLegacySharedReviewRow(
			groups,
			row,
			identity,
			candidatesByIdentity.get(identity.value),
			ownedBySelf(row as unknown as Record<string, unknown>),
		);
	}
	return { groups, lastUpdatedAt, memoryCount };
}

function materializeLegacySharedReviewGroups(
	store: MemoryStore,
	groupsByIdentity: Map<string, LegacySharedReviewGroupAccumulator>,
) {
	const sampleBodies = legacySharedReviewSampleBodies(
		store,
		[...groupsByIdentity.values()].flatMap((group) =>
			group.memory_sample_rows.map((sample) => sample.row.id),
		),
	);
	return [...groupsByIdentity.values()]
		.map(({ memory_sample_rows: sampleRows, ...group }) => ({
			...group,
			memory_samples: sampleRows.map(({ is_owned_by_self: isOwnedBySelf, row }) =>
				legacySharedReviewMemorySample(
					{ ...row, body_text: sampleBodies.get(row.id) ?? null },
					isOwnedBySelf,
				),
			),
		}))
		.sort(
			(left, right) =>
				right.memory_count - left.memory_count ||
				(right.last_updated_at ?? "").localeCompare(left.last_updated_at ?? "") ||
				left.workspace_identity.localeCompare(right.workspace_identity),
		);
}

function sharingReviewProject(query: Record<string, string>): string | null | undefined {
	if (!queryBool(query.includeSharingReview)) return undefined;
	return query.project || null;
}

function syncStatusQuery(query: Record<string, string>, options: { adminReads: boolean }) {
	return {
		showDiagnostics: queryBool(query.includeDiagnostics),
		// Join requests are read with the coordinator admin secret.
		includeJoinRequests: options.adminReads && queryBool(query.includeJoinRequests),
		includeSemanticIndex: query.includeSemanticIndex !== "false",
		sharingReviewProject: sharingReviewProject(query),
	};
}

function legacySharedReviewSummary(store: MemoryStore): Record<string, unknown> {
	const collected = collectLegacySharedReviewGroups(store);
	const groups = materializeLegacySharedReviewGroups(store, collected.groups);
	const targetScopes = listSharingDomainSettingsScopes(store.db)
		.filter(
			(scope) =>
				scope.scope_id !== LOCAL_DEFAULT_SCOPE_ID &&
				scope.scope_id !== LEGACY_SHARED_REVIEW_SCOPE_ID,
		)
		.map((scope) => ({
			authority_type: scope.authority_type,
			label: scope.label || scope.scope_id,
			scope_id: scope.scope_id,
		}));
	return {
		scope_id: LEGACY_SHARED_REVIEW_SCOPE_ID,
		memory_count: collected.memoryCount,
		has_data: collected.memoryCount > 0,
		last_updated_at: collected.lastUpdatedAt,
		groups,
		total_group_count: collected.groups.size,
		target_scopes: targetScopes,
	};
}

interface LegacySharedReviewReassignmentMemoryRow {
	id: number;
	rev: number | null;
	active: number | null;
	deleted_at: string | null;
	created_at: string | null;
	updated_at: string | null;
	scope_id: string | null;
	kind: string | null;
	title: string | null;
	body_text: string | null;
	project: string | null;
	cwd: string | null;
	git_remote: string | null;
	git_branch: string | null;
	workspace_id: string | null;
	actor_id: string | null;
	origin_device_id: string | null;
	metadata_json: string | null;
	session_metadata_json: string | null;
}

type LegacySharedReviewSummaryRow = Pick<
	LegacySharedReviewReassignmentMemoryRow,
	| "actor_id"
	| "created_at"
	| "cwd"
	| "git_branch"
	| "git_remote"
	| "id"
	| "kind"
	| "metadata_json"
	| "origin_device_id"
	| "project"
	| "session_metadata_json"
	| "title"
	| "updated_at"
	| "workspace_id"
>;

const LEGACY_SHARED_REVIEW_SAMPLE_LIMIT = 3;
const LEGACY_SHARED_REVIEW_BODY_PREVIEW_SQL_LIMIT = 360;
const LEGACY_SHARED_REVIEW_SAMPLE_BODY_BATCH_SIZE = 500;

interface LegacySharedReviewMemorySample {
	id: number;
	kind: string | null;
	title: string;
	body_preview: string | null;
	created_at: string | null;
	updated_at: string | null;
	ownership: "local" | "peer";
	project: string | null;
	cwd: string | null;
	git_remote: string | null;
}

function previewText(value: string | null | undefined, limit = 180): string | null {
	const normalized = value?.replace(/\s+/g, " ").trim();
	if (!normalized) return null;
	return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}

function legacySharedReviewMemorySample(
	row: LegacySharedReviewSummaryRow & { body_text: string | null },
	isOwnedBySelf: boolean,
): LegacySharedReviewMemorySample {
	return {
		id: row.id,
		kind: row.kind,
		title: previewText(row.title, 120) ?? `Memory ${row.id}`,
		body_preview: previewText(row.body_text),
		created_at: row.created_at ?? null,
		updated_at: row.updated_at ?? null,
		ownership: isOwnedBySelf ? "local" : "peer",
		project: row.project ?? null,
		cwd: row.cwd ?? null,
		git_remote: row.git_remote ?? null,
	};
}

function legacySharedReviewSummaryRows(store: MemoryStore): Iterable<LegacySharedReviewSummaryRow> {
	return store.db
		.prepare(
			`SELECT m.id,
			        m.created_at,
			        m.updated_at,
			        m.kind,
			        m.title,
			        s.project,
			        s.cwd,
			        s.git_remote,
			        s.git_branch,
			        m.workspace_id,
			        m.actor_id,
			        m.origin_device_id,
			        m.metadata_json,
			        s.metadata_json AS session_metadata_json
			 FROM memory_items m
			 LEFT JOIN sessions s ON s.id = m.session_id
			 WHERE m.scope_id = ?
			   AND m.active = 1
			   AND m.deleted_at IS NULL
			 ORDER BY COALESCE(m.updated_at, m.created_at, '') DESC, m.id DESC`,
		)
		.iterate(LEGACY_SHARED_REVIEW_SCOPE_ID) as Iterable<LegacySharedReviewSummaryRow>;
}

function legacySharedReviewSampleBodies(
	store: MemoryStore,
	memoryIds: number[],
): Map<number, string> {
	const bodies = new Map<number, string>();
	for (
		let offset = 0;
		offset < memoryIds.length;
		offset += LEGACY_SHARED_REVIEW_SAMPLE_BODY_BATCH_SIZE
	) {
		const ids = memoryIds.slice(offset, offset + LEGACY_SHARED_REVIEW_SAMPLE_BODY_BATCH_SIZE);
		const rows = store.db
			.prepare(
				`SELECT id, substr(body_text, 1, ?) AS body_text
				 FROM memory_items
				 WHERE id IN (${ids.map(() => "?").join(",")})
				   AND scope_id = ?
				   AND active = 1
				   AND deleted_at IS NULL`,
			)
			.all(
				LEGACY_SHARED_REVIEW_BODY_PREVIEW_SQL_LIMIT,
				...ids,
				LEGACY_SHARED_REVIEW_SCOPE_ID,
			) as Array<{
			body_text: string | null;
			id: number;
		}>;
		for (const row of rows) {
			if (row.body_text != null) bodies.set(row.id, row.body_text);
		}
	}
	return bodies;
}

function legacySharedReviewRows(store: MemoryStore): LegacySharedReviewReassignmentMemoryRow[] {
	return store.db
		.prepare(
			`SELECT m.id,
			        m.rev,
			        m.active,
			        m.deleted_at,
			        m.created_at,
			        m.updated_at,
			        m.scope_id,
			        m.kind,
			        m.title,
				        substr(m.body_text, 1, ?) AS body_text,
			        s.project,
			        s.cwd,
			        s.git_remote,
			        s.git_branch,
			        m.workspace_id,
			        m.actor_id,
			        m.origin_device_id,
			        m.metadata_json,
			        s.metadata_json AS session_metadata_json
			 FROM memory_items m
			 LEFT JOIN sessions s ON s.id = m.session_id
			 WHERE m.scope_id = ?
			   AND m.active = 1
			   AND m.deleted_at IS NULL
			 ORDER BY COALESCE(m.updated_at, m.created_at, '') DESC, m.id DESC`,
		)
		.all(
			LEGACY_SHARED_REVIEW_BODY_PREVIEW_SQL_LIMIT,
			LEGACY_SHARED_REVIEW_SCOPE_ID,
		) as LegacySharedReviewReassignmentMemoryRow[];
}

function legacySharedReviewConfirmationToken(input: {
	rows: LegacySharedReviewReassignmentMemoryRow[];
	scopeId: string;
	store: MemoryStore;
	workspaceIdentity: string;
}): string {
	const ownedBySelf = input.store.buildOwnershipPredicate();
	const payload = input.rows
		.map((row) => {
			const ownership = ownedBySelf(row as unknown as Record<string, unknown>) ? "local" : "peer";
			return `${row.id}:${row.rev ?? 0}:${row.scope_id ?? ""}:${ownership}`;
		})
		.sort()
		.join(",");
	return Buffer.from(`${input.workspaceIdentity}|${input.scopeId}|${payload}`, "utf8").toString(
		"base64url",
	);
}

interface LegacySharedReviewReassignmentPreview {
	confirmation_token: string;
	workspace_identity: string;
	scope_id: string;
	target_scope_label: string;
	memory_count: number;
	reassignable_memory_count: number;
	skipped_memory_count: number;
	affected_peer_device_count: number;
	affected_peer_device_ids: string[];
	warning: string;
}

export interface ProjectInventoryMemoryRow {
	id: number;
	rev: number | null;
	project: string | null;
	cwd: string | null;
	git_remote: string | null;
	git_branch: string | null;
	workspace_id: string | null;
	actor_id: string | null;
	origin_device_id: string | null;
	metadata_json: string | null;
	session_metadata_json: string | null;
}

export function projectInventoryRowsForWorkspace(
	store: MemoryStore,
	workspaceIdentity: string,
): ProjectInventoryMemoryRow[] {
	const rows = store.db
		.prepare(
			`SELECT m.id,
			        m.rev,
			        s.project,
			        s.cwd,
			        s.git_remote,
			        s.git_branch,
			        m.workspace_id,
			        m.actor_id,
			        m.origin_device_id,
			        m.metadata_json,
			        s.metadata_json AS session_metadata_json
			 FROM memory_items m
			 LEFT JOIN sessions s ON s.id = m.session_id
			 WHERE m.active = 1
			   AND m.deleted_at IS NULL`,
		)
		.all() as ProjectInventoryMemoryRow[];
	const repositoryIdentities = repositoryIdentitiesByWorkspace(store.db);
	return rows.filter((row) => {
		const identity = canonicalWorkspaceIdentity({
			cwd: row.cwd,
			gitBranch: row.git_branch,
			gitRemote: row.git_remote,
			repositoryIdentity: repositoryIdentityForWorkspace(repositoryIdentities, {
				cwd: row.cwd,
				gitRemote: row.git_remote,
				metadataJson: row.session_metadata_json,
			}),
			project: row.project,
			workspaceId: row.workspace_id,
		});
		return identity.value === workspaceIdentity;
	});
}

function projectForgetConfirmationToken(
	store: MemoryStore,
	rows: ProjectInventoryMemoryRow[],
): string {
	const ownedBySelf = store.buildOwnershipPredicate();
	const payload = rows
		.map((row) => {
			const ownership = ownedBySelf(row as unknown as Record<string, unknown>) ? "local" : "peer";
			return `${row.id}:${row.rev ?? 0}:${ownership}`;
		})
		.sort()
		.join(",");
	return Buffer.from(payload, "utf8").toString("base64url");
}

function forgetProjectInventoryLocalMemories(
	store: MemoryStore,
	input: { confirmationToken?: string | null; confirmed: boolean; workspaceIdentity: string },
): Record<string, unknown> {
	if (!input.workspaceIdentity.trim()) {
		throw new Error("workspace_identity must be a non-empty string");
	}
	const rows = projectInventoryRowsForWorkspace(store, input.workspaceIdentity);
	if (rows.length === 0) throw new Error("project identity not found");
	const ownedBySelf = store.buildOwnershipPredicate();
	const localRows = rows.filter((row) => ownedBySelf(row as unknown as Record<string, unknown>));
	const confirmationToken = projectForgetConfirmationToken(store, rows);
	const preview = {
		confirmation_token: confirmationToken,
		local_owned_memory_count: localRows.length,
		peer_owned_memory_count: rows.length - localRows.length,
		workspace_identity: input.workspaceIdentity,
	};
	if (!input.confirmed) {
		return { confirmed: false, ...preview };
	}
	if (input.confirmationToken !== confirmationToken) {
		throw new Error("project memories changed before cleanup; refresh and try again");
	}
	store.db
		.transaction(() => {
			for (const row of localRows) {
				if (!store.forgetForUser(row.id)) throw new Error("unauthorized_scope");
			}
		})
		.immediate();
	return { confirmed: true, forgotten_memory_count: localRows.length, ...preview };
}

function assertLocalDeviceScopeMembership(store: MemoryStore, scopeId: string): void {
	if (scopeId === LOCAL_DEFAULT_SCOPE_ID) return;
	const row = store.db
		.prepare(
			`SELECT 1
			 FROM scope_memberships sm
			 JOIN replication_scopes rs ON rs.scope_id = sm.scope_id
			 WHERE sm.scope_id = ?
			   AND sm.device_id = ?
			   AND sm.status = 'active'
			   AND rs.status = 'active'
			   AND sm.membership_epoch >= rs.membership_epoch
			 LIMIT 1`,
		)
		.get(scopeId, store.deviceId);
	if (!row || !store.isScopeWritable(scopeId)) {
		throw new Error(`local device is not a member of Sharing domain ${scopeId}`);
	}
}

function legacySharedReviewRowsForWorkspace(
	store: MemoryStore,
	workspaceIdentity: string,
): LegacySharedReviewReassignmentMemoryRow[] {
	const repositoryIdentities = repositoryIdentitiesByWorkspace(store.db);
	return legacySharedReviewRows(store).filter((row) => {
		const identity = canonicalWorkspaceIdentity({
			cwd: row.cwd,
			gitBranch: row.git_branch,
			gitRemote: row.git_remote,
			repositoryIdentity: repositoryIdentityForWorkspace(repositoryIdentities, {
				cwd: row.cwd,
				gitRemote: row.git_remote,
				metadataJson: row.session_metadata_json,
			}),
			project: row.project,
			workspaceId: row.workspace_id,
		});
		return identity.value === workspaceIdentity;
	});
}

function reassignableLegacySharedReviewRows(
	store: MemoryStore,
	rows: LegacySharedReviewReassignmentMemoryRow[],
): LegacySharedReviewReassignmentMemoryRow[] {
	const reassignableRows = rows.filter((row) =>
		store.memoryOwnedBySelf(row as unknown as Record<string, unknown>),
	);
	if (reassignableRows.length === 0) {
		throw new Error(
			"This legacy review group contains only peer-owned memories; this device cannot reassign them to a Sharing domain.",
		);
	}
	const currentRows = store.db
		.prepare(
			`SELECT id, scope_id, active, deleted_at
			 FROM memory_items
			 WHERE id IN (${reassignableRows.map(() => "?").join(",")})`,
		)
		.all(...reassignableRows.map((row) => row.id)) as Array<{
		active: number | null;
		deleted_at: string | null;
		id: number;
		scope_id: string | null;
	}>;
	const currentById = new Map(currentRows.map((row) => [Number(row.id), row]));
	for (const row of reassignableRows) {
		const current = currentById.get(row.id);
		if (
			current?.scope_id !== LEGACY_SHARED_REVIEW_SCOPE_ID ||
			current.active !== 1 ||
			current.deleted_at
		) {
			throw new Error(
				"legacy shared review group changed before reassignment; refresh and try again",
			);
		}
	}
	return reassignableRows;
}

function legacySharedReviewReassignmentPreview(
	store: MemoryStore,
	input: { scopeId: string; workspaceIdentity: string },
): LegacySharedReviewReassignmentPreview {
	if (!input.workspaceIdentity.trim())
		throw new Error("workspace_identity must be a non-empty string");
	if (!input.scopeId.trim()) throw new Error("scope_id must be a non-empty string");
	if (input.scopeId === LOCAL_DEFAULT_SCOPE_ID) {
		throw new Error("local-default is not a valid target for legacy shared review reassignment");
	}
	if (input.scopeId === LEGACY_SHARED_REVIEW_SCOPE_ID) {
		throw new Error("legacy-shared-review is a review bucket, not an assignable Sharing domain");
	}
	const targetScope = listSharingDomainSettingsScopes(store.db).find(
		(scope) => scope.scope_id === input.scopeId,
	);
	if (!targetScope) throw new Error(`scope_id ${input.scopeId} is not an active Sharing domain`);
	assertLocalDeviceScopeMembership(store, input.scopeId);
	const rows = legacySharedReviewRowsForWorkspace(store, input.workspaceIdentity);
	if (rows.length === 0) throw new Error("legacy shared review group not found");
	const reassignableRows = reassignableLegacySharedReviewRows(store, rows);
	const peerDeviceIds = [
		...new Set(
			rows
				.map((row) => String(row.origin_device_id ?? "").trim())
				.filter((deviceId) => deviceId && deviceId !== store.deviceId),
		),
	].sort();
	return {
		affected_peer_device_count: peerDeviceIds.length,
		affected_peer_device_ids: peerDeviceIds.slice(0, 5),
		confirmation_token: legacySharedReviewConfirmationToken({
			rows,
			scopeId: input.scopeId,
			store,
			workspaceIdentity: input.workspaceIdentity,
		}),
		memory_count: rows.length,
		reassignable_memory_count: reassignableRows.length,
		scope_id: input.scopeId,
		skipped_memory_count: rows.length - reassignableRows.length,
		target_scope_label: targetScope.label || targetScope.scope_id,
		warning:
			"This device can reassign only locally owned memories. Peer-owned copies must be fixed on their source device. Online compatible peers should converge after syncing, but offline devices, backups, copied databases, malicious peers, or old versions may retain old copies.",
		workspace_identity: input.workspaceIdentity,
	};
}

function reassignLegacySharedReviewGroup(
	store: MemoryStore,
	input: { confirmationToken?: string | null; scopeId: string; workspaceIdentity: string },
	stillAllowed: () => boolean,
): Record<string, unknown> {
	return store.db
		.transaction(() => {
			// The gate checked on entry, but reading the body can outlast that.
			if (!stillAllowed()) throw new Error("access_change_needs_admin_device");
			const preview = legacySharedReviewReassignmentPreview(store, input);
			if (input.confirmationToken !== preview.confirmation_token) {
				throw new Error(
					"legacy shared review group changed before reassignment; refresh and try again",
				);
			}
			const rows = reassignableLegacySharedReviewRows(
				store,
				legacySharedReviewRowsForWorkspace(store, input.workspaceIdentity),
			);
			assertLocalDeviceScopeMembership(store, input.scopeId);
			for (const row of rows) store.reassignMemoryScope(row.id, input.scopeId);
			return {
				ok: true,
				...preview,
				reassigned_memory_count: rows.length,
				legacy_shared_review: legacySharedReviewSummary(store),
			};
		})
		.immediate();
}

// Aggregate ops_in / ops_out across recent successful sync_attempts per peer.
// Window: last 24 hours. Feeds the per-peer direction glyph on the Sync tab
// (↕ bidirectional, ↑ publishing, ↓ subscribed) off real traffic instead of
// an invented peer-role field.
const SYNC_DIRECTION_WINDOW_SECONDS = 24 * 60 * 60;

function recentPeerOps(store: MemoryStore): Map<string, { in: number; out: number }> {
	const cutoff = new Date(Date.now() - SYNC_DIRECTION_WINDOW_SECONDS * 1000).toISOString();
	// Read the time range before grouping: otherwise SQLite scans the peer index
	// instead of the existing partial success/effective-time index. ok <> 0
	// matches that index's predicate; ok = 1 preserves the existing count.
	const rows = store.db
		.prepare(
			`SELECT peer_device_id,
			        COALESCE(SUM(ops_in), 0) AS ops_in,
			        COALESCE(SUM(ops_out), 0) AS ops_out
			   FROM (
			     SELECT peer_device_id, ops_in, ops_out
			       FROM sync_attempts
			      WHERE ok = 1 AND ok <> 0 AND finished_at IS NOT NULL
			        AND CASE WHEN finished_at IS NULL THEN started_at ELSE finished_at END >= ?
			      ORDER BY CASE WHEN finished_at IS NULL THEN started_at ELSE finished_at END DESC
			   )
			  GROUP BY peer_device_id`,
		)
		.all(cutoff) as Array<{
		peer_device_id: string | null;
		ops_in: number | null;
		ops_out: number | null;
	}>;
	const map = new Map<string, { in: number; out: number }>();
	for (const row of rows) {
		const id = String(row.peer_device_id ?? "").trim();
		if (!id) continue;
		map.set(id, { in: Number(row.ops_in ?? 0), out: Number(row.ops_out ?? 0) });
	}
	return map;
}

// ---------------------------------------------------------------------------
// Peer status helpers
// ---------------------------------------------------------------------------

function isRecentIso(value: unknown, windowS = SYNC_STALE_AFTER_SECONDS): boolean {
	const raw = String(value ?? "").trim();
	if (!raw) return false;
	const normalized = raw.replace("Z", "+00:00");
	const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
	const ts = new Date(hasOffset ? normalized : `${normalized}+00:00`);
	if (Number.isNaN(ts.getTime())) return false;
	const ageS = (Date.now() - ts.getTime()) / 1000;
	return ageS >= 0 && ageS <= windowS;
}

function peerConnectionTimes(peer: Record<string, unknown>) {
	if (!peer.pairing_saved_at)
		return { lastSyncAt: peer.last_sync_at, lastPingAt: peer.last_seen_at };
	// A saved address is not a ping. Explicit pairings need observed sync evidence.
	const sincePair =
		Date.parse(String(peer.last_sync_at ?? "")) >= Date.parse(String(peer.pairing_saved_at));
	return { lastSyncAt: sincePair ? peer.last_sync_at : null, lastPingAt: null };
}

function peerStatus(peer: Record<string, unknown>): Record<string, unknown> {
	const { lastSyncAt, lastPingAt } = peerConnectionTimes(peer);
	const hasError = Boolean(peer.has_error);

	const syncFresh = isRecentIso(lastSyncAt);
	const pingFresh = isRecentIso(lastPingAt);

	let peerState: string;
	if (hasError && !(syncFresh || pingFresh)) peerState = "offline";
	else if (hasError) peerState = "degraded";
	else if (syncFresh || pingFresh) peerState = "online";
	else if (lastSyncAt || lastPingAt) peerState = "stale";
	else peerState = "unknown";

	const syncStatus = hasError ? "error" : syncFresh ? "ok" : lastSyncAt ? "stale" : "unknown";
	const pingStatus = pingFresh ? "ok" : lastPingAt ? "stale" : "unknown";

	return {
		sync_status: syncStatus,
		ping_status: pingStatus,
		peer_state: peerState,
		fresh: syncFresh || pingFresh,
		last_sync_at: lastSyncAt,
		last_ping_at: lastPingAt,
	};
}

function attemptStatus(attempt: Record<string, unknown>): string {
	if (attempt.ok) return "ok";
	if (attempt.error) return "error";
	return "unknown";
}

function readViewerBinding(dbPath: string): { host: string; port: number } | null {
	try {
		// The current location, then where a Viewer from an earlier release wrote it.
		const raw = readViewerPidFile(dbPath);
		if (raw === null) return null;
		const parsed = JSON.parse(raw) as Partial<{ host: string; port: number }>;
		if (typeof parsed.host === "string" && typeof parsed.port === "number") {
			return { host: parsed.host, port: parsed.port };
		}
	} catch {
		// ignore missing/malformed pidfile
	}
	return null;
}

const PEERS_QUERY = `
	SELECT p.peer_device_id, p.name, p.pinned_fingerprint, p.public_key, p.addresses_json,
	       p.last_seen_at, p.last_sync_at, p.last_error,
	       CASE WHEN p.explicit_pairing_fingerprint = p.pinned_fingerprint
	            THEN p.explicit_pairing_saved_at END AS pairing_saved_at,
	       p.runtime_version, p.runtime_version_observed_at,
	       p.projects_include_json, p.projects_exclude_json, p.claimed_local_actor,
	       p.actor_id, p.discovered_via_coordinator_id, p.discovered_via_group_id,
	       a.display_name AS actor_display_name
	FROM sync_peers AS p
	LEFT JOIN actors AS a ON a.actor_id = p.actor_id
	ORDER BY name, peer_device_id
`;

// ---------------------------------------------------------------------------
// Route factory
// ---------------------------------------------------------------------------

/**
 * Compute the negotiated sync capability for a request by combining the
 * server's local capability with the value the caller advertised in the
 * `X-Codemem-Sync-Capability` header. Routes use this to decide whether to
 * honor scoped-sync wire features such as explicit `scope_id` parameters
 * and `/v1/status` `authorized_scopes` enumeration.
 *
 * Threat model: this header is intentionally only a best-effort capability
 * advertisement. It is not signed, so an authenticated paired peer — or a
 * bootstrap worker presenting a valid grant on `/v1/status` — can claim
 * `scoped` support and cause status to enumerate the scopes that caller is
 * already authorized to see. That is metadata disclosure inside the paired-peer
 * or bootstrap-grant trust boundary, not data authorization. Every scoped data
 * path still requires signed requests and checks membership before returning
 * scope contents.
 */
function negotiatedSyncCapability(c: Context) {
	const header = c.req.header(SYNC_CAPABILITY_HEADER) ?? null;
	return negotiateSyncCapability(LOCAL_SYNC_CAPABILITY, normalizeSyncCapability(header));
}

/**
 * Peer-to-peer sync protocol routes (/v1/*).
 *
 * These are mounted on the sync listener (0.0.0.0:7337) and are
 * network-accessible. All requests are auth-gated via signature
 * verification so unauthenticated callers are rejected.
 */
function syncScopeAuthorizationContext(
	store: MemoryStore,
	auth: AuthenticatedSyncPeer,
	localDeviceId: string,
) {
	return {
		db: store.db,
		localDeviceId,
		peerDeviceId: auth.deviceId,
		localSigningPublicKey: loadPublicKey(syncKeysDir()),
		authenticatedPeerSigningKey: auth.authenticatedPeerSigningKey,
	};
}

function peerScopeDiagnosticKeys(
	store: MemoryStore,
	row: Record<string, unknown>,
	localDeviceId?: string | null,
	loadDiagnosticKey?: ReturnType<typeof createPeerScopeDiagnosticKeyLoader>,
) {
	return {
		localSigningPublicKey: loadDiagnosticKey?.(store, localDeviceId) ?? null,
		authenticatedPeerSigningKey: typeof row.public_key === "string" ? row.public_key : null,
	};
}

// Each status response reads the signer at most once, including failed selection.
function createPeerScopeDiagnosticKeyLoader() {
	let publicKey: string | null | undefined;
	return (store: MemoryStore, localDeviceId?: string | null): string | null => {
		if (publicKey !== undefined) return publicKey;
		publicKey = null;
		if (!localDeviceId) return null;
		const hasManagedCandidates = store.db
			.prepare(
				`SELECT 1 FROM scope_memberships m
			 JOIN replication_scopes s ON s.scope_id = m.scope_id
			 WHERE m.device_id = ? AND m.status = 'active'
			 AND s.authority_type = 'coordinator' LIMIT 1`,
			)
			.get(localDeviceId);
		if (!hasManagedCandidates) return null;
		publicKey = loadRuntimeSigningPublicKey(store.db, {
			deviceId: localDeviceId,
			keysDir: syncKeysDir(),
		});
		return publicKey;
	};
}

function readPeerScopeDiagnostics(store: MemoryStore, showDiag: boolean) {
	const rows = store.db.prepare(PEERS_QUERY).all() as Record<string, unknown>[];
	const health = readPeerSyncHealth(
		store,
		rows.map((row) => String(row.peer_device_id)),
	);
	const recentOpsByPeer = recentPeerOps(store);
	const scopeRejectionsByPeer = recentScopeRejectionsByPeer(store);
	const d = drizzle(store.db, { schema });
	const deviceRow = d
		.select({ device_id: schema.syncDevice.device_id })
		.from(schema.syncDevice)
		.limit(1)
		.get();
	const localDeviceId = deviceRow?.device_id ?? null;
	const loadDiagnosticKey = createPeerScopeDiagnosticKeyLoader();
	return rows.map((row) => ({
		...mapPeerRow(
			store,
			row,
			showDiag,
			recentOpsByPeer,
			scopeRejectionsByPeer,
			localDeviceId,
			loadDiagnosticKey,
		),
		sync_health: health.get(String(row.peer_device_id)),
	}));
}

/**
 * The pause answer when a scope of an authorized batch has a closed transfer
 * window, or null. It names the scope only when the peer named it, so the peer
 * can hold back that scope's ops and send the rest.
 */
function pausedInboundBatch(
	c: Context,
	scopeIds: ReadonlySet<string>,
	named: ReadonlySet<string | null>,
	context: ReturnType<typeof syncScopeAuthorizationContext>,
): Response | null {
	const peer = {
		deviceId: context.peerDeviceId,
		expectedPublicKey: context.authenticatedPeerSigningKey.trim(),
	};
	for (const scopeId of scopeIds) {
		if (transitionedTransferAllowed(context.db, scopeId, peer)) continue;
		const answer = named.has(scopeId) ? { scope_id: scopeId } : {};
		return c.json({ error: TRANSFER_PAUSED_ERROR, ...answer }, TRANSFER_PAUSED_STATUS);
	}
	return null;
}

// Default-lane batches omit body.scope_id; validate all signed operation scopes,
// including filtered-out rows, before applying any batch, regardless of capability.
function validateManagedScopes(
	scopeIds: ReadonlySet<string>,
	context: ReturnType<typeof syncScopeAuthorizationContext>,
): { scopeId: string; reason: SyncScopeResetReason } | null {
	for (const scopeId of scopeIds) {
		if (!scopeId || scopeId === LOCAL_DEFAULT_SCOPE_ID) continue;
		const localAuthorization = getEffectiveCachedScopeAuthorization(context.db, {
			deviceId: context.localDeviceId,
			scopeId,
			expectedPublicKey: context.localSigningPublicKey?.trim() ?? "",
		});
		// Local scopes never sync and unknown authorities fail closed. The helper never
		// authorizes manual or invite scopes, so they get an unauthorized scope's answer.
		const authority = localAuthorization.scope?.authority_type;
		if (authority === "local") continue;
		if (!authority || !["coordinator", "manual", "invite"].includes(authority))
			return { scopeId, reason: "missing_scope" };
		const localReason = scopeAuthorizationFailureReason(localAuthorization);
		if (localReason) return { scopeId, reason: localReason };
		const peerAuthorization = getEffectiveCachedScopeAuthorization(context.db, {
			deviceId: context.peerDeviceId,
			scopeId,
			expectedPublicKey: context.authenticatedPeerSigningKey.trim(),
		});
		const peerReason = scopeAuthorizationFailureReason(peerAuthorization);
		if (peerReason) return { scopeId, reason: peerReason };
	}
	return null;
}

function cleanOpScopeId(op: ReplicationOp): string {
	return typeof op.scope_id === "string" ? op.scope_id.trim() : "";
}

/**
 * Every scope a pushed batch touches: each op's own scope, and each scope of a stored copy
 * the op would change, by the rule the pull path uses. A move's new side needs only its new
 * scope unless this device stores a copy elsewhere, and its old side needs its old scope.
 */
function inboundWriteScopeIds(
	db: MemoryStore["db"],
	ops: readonly ReplicationOp[],
	senderId: string,
): Set<string> {
	const scopeIds = new Set(ops.map(cleanOpScopeId));
	for (const op of ops) {
		for (const scopeId of scopesWrittenByInboundOp(db, op, senderId)) scopeIds.add(scopeId);
	}
	return scopeIds;
}

function rejectUnauthorizedInboundBatch(
	c: Context,
	ops: ReplicationOp[],
	context: ReturnType<typeof syncScopeAuthorizationContext>,
	options: { enabled: boolean; scopeId: string | null; admittedCleanupScopeId?: string },
): Response | null {
	const rejected = rejectInboundScopeFailures(context.db, ops, context.localDeviceId, {
		enabled: options.enabled,
		peerDeviceId: context.peerDeviceId,
	});
	if (rejected) {
		// The core recorded each precise rejection locally; the peer gets the generic form.
		recordInboundScopeFailure(context);
		const rejections = peerFacingRejections(ops, rejected.rejections);
		return c.json(
			{
				error: "scope_rejected",
				reason: rejections[0]?.reason ?? "scope_mismatch",
				rejections,
				sync_capability: LOCAL_SYNC_CAPABILITY,
				scope_id: options.scopeId,
			},
			403,
		);
	}
	// Raw membership can reject a batch, but cannot authorize managed content by itself.
	const scopeIds = inboundWriteScopeIds(context.db, ops, context.peerDeviceId);
	// A selected cleanup touches the admitted scope even when its envelope names local-default.
	if (options.admittedCleanupScopeId) scopeIds.add(options.admittedCleanupScopeId);
	const failure = validateManagedScopes(scopeIds, context);
	// The failing scope may be where a stored copy lives. Name it only if the peer did.
	const named = new Set([options.scopeId, ...ops.map(cleanOpScopeId)]);
	// An authorized batch can still wait for a closed transfer window. That is a pause,
	// so nothing is recorded as a refusal.
	if (!failure) return pausedInboundBatch(c, scopeIds, named, context);
	recordInboundScopeFailure(context);
	const reason = peerFacingScopeResetReason(failure.reason);
	const scopeId = named.has(failure.scopeId) ? failure.scopeId : options.scopeId;
	if (reason !== failure.reason || scopeId !== failure.scopeId)
		logWithheldScopeDenial(failure.reason, failure.scopeId);
	// A push has no use for a reset boundary, and the default stream's is not the peer's to see.
	return c.json(peerFacingScopeReset(reason, scopeId), 409);
}

/** A scope refusal that tells the peer nothing about this device's default stream. */
function peerFacingScopeReset(reason: SyncScopeResetReason, scopeId: string | null) {
	return {
		error: "reset_required",
		reset_required: true,
		sync_capability: LOCAL_SYNC_CAPABILITY,
		reason,
		scope_id: scopeId,
	} as const;
}

/** Records locally what a scope denial withheld from the peer's answer. */
function logWithheldScopeDenial(reason: SyncScopeResetReason, scopeId: string | null): void {
	console.warn(`[sync] scope denied to peer: reason=${reason} scope=${scopeId ?? "none"}`);
}

/**
 * Rejections as a peer may see them: each names its op's own scope, never the scope of a
 * stored copy, and membership and scope state collapse into one reason.
 */
function peerFacingRejections(
	ops: readonly ReplicationOp[],
	rejections: readonly InboundScopeRejection[],
): InboundScopeRejection[] {
	const declared = new Map(ops.map((op) => [op.op_id, cleanOpScopeId(op) || null]));
	return rejections.map((rejection) => ({
		...rejection,
		scope_id: declared.get(rejection.op_id) ?? null,
		reason: rejection.reason === "scope_mismatch" ? rejection.reason : "missing_scope",
	}));
}

function recordInboundScopeFailure(
	context: ReturnType<typeof syncScopeAuthorizationContext>,
): void {
	recordSyncTransferObservation(context.db, context.peerDeviceId, "receive", {
		errorCode: "scope_rejected",
		source: "inbound",
	});
}

function parseInboundScopeRequest(
	body: Record<string, unknown>,
	context: ReturnType<typeof syncScopeAuthorizationContext>,
	options: {
		negotiated: ReturnType<typeof negotiateSyncCapability>;
		requireScope?: boolean;
	},
) {
	return parseSyncScopeRequest(
		body.scope_id,
		syncScopeProvided(Object.hasOwn(body, "scope_id"), options.requireScope),
		{ ...context, negotiatedCapability: options.negotiated },
	);
}

/** The scope a snapshot request names, for checks made before it is authorized. */
function scopeOf(c: Context): { requestedScopeId?: string } {
	return { requestedScopeId: c.req.query(SYNC_SCOPE_QUERY_PARAM) };
}

interface DirectReadSelection {
	selected?: ReadonlySet<string>;
	other?: ReadonlySet<string>;
}

function serveAuthorizedSnapshot(
	c: Context,
	store: MemoryStore,
	auth: AuthenticatedSyncPeer,
	options: DirectReadSelection & {
		requireScope?: boolean;
		maxEntryBytes?: number;
		sourceOnly?: boolean;
	} = {},
) {
	const peerDeviceId = auth.deviceId;
	const read = () => {
		const rawScopeId = c.req.query(SYNC_SCOPE_QUERY_PARAM);
		const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
		const scopeRequest = parseSyncScopeRequest(
			rawScopeId,
			syncScopeProvided(rawScopeId !== undefined, options.requireScope),
			{
				...syncScopeAuthorizationContext(store, auth, localDeviceId),
				negotiatedCapability: negotiatedSyncCapability(c),
			},
		);
		if (!scopeRequest.ok) return syncScopeResetResponse(c, scopeRequest.reason);
		const cutoff = directReadCutoff(c, store.db, scopeRequest.scope_id, auth, options);
		const pageRequest = checkedSnapshotPageRequest(
			c,
			localDeviceId,
			options.sourceOnly ? cutoff?.admission : undefined,
		);
		const result = loadMemorySnapshotPageForPeer(store.db, {
			...pageRequest,
			maxEntryBytes: options.maxEntryBytes,
			peerDeviceId,
			localDeviceId,
			legacySourceCutoff: cutoff,
			projectMoveEvidence: supportsSyncFeature(
				c.req.header(SYNC_FEATURES_HEADER),
				"project_boundary_migration_v1",
			),
			scopeId: scopeRequest.mode === "scoped" ? scopeRequest.scope_id : undefined,
		});
		return c.json({
			source_device_id: pageRequest.sourceDeviceId,
			scope_id: scopeRequest.scope_id,
			...legacySourceGenerationFields(scopeRequest.scope_id, cutoff?.admission),
			generation: result.boundary.generation,
			snapshot_id: result.boundary.snapshot_id,
			baseline_cursor: result.boundary.baseline_cursor,
			retained_floor_cursor: result.boundary.retained_floor_cursor,
			sync_capability: LOCAL_SYNC_CAPABILITY,
			items: result.items,
			next_page_token: result.nextPageToken,
			has_more: result.hasMore,
		});
	};
	try {
		return options.selected?.size || options.other?.size ? store.db.transaction(read)() : read();
	} catch (err) {
		const message = err instanceof Error ? err.message : "";
		const status = snapshotErrorStatus(message);
		if (status) return c.json({ error: message }, status);
		return syncReadFailureResponse(c, err);
	}
}

function checkedSnapshotPageRequest(
	c: Context,
	localDeviceId: string,
	admission?: LegacySourceCutoffSelection["admission"],
) {
	if (admission) {
		const sources = new URL(c.req.url).searchParams.getAll("source_device_id");
		if (sources.length !== 1 || sources[0] !== localDeviceId)
			throw new TransferPausedError(admission.sourceScopeId);
	}
	return snapshotPageRequest((name) => c.req.query(name), localDeviceId);
}

async function serveDirectSnapshotRequest(
	c: Context,
	store: MemoryStore,
	{
		mode,
		selected,
		other,
		transportGate,
		rateLimitedResponse,
	}: DirectReadSelection & {
		mode: SyncServerMode;
		transportGate: PlaintextTransportGate | undefined;
		rateLimitedResponse: SyncChannelReadOptions["rateLimitedResponse"];
	},
): Promise<Response> {
	const scopeId = c.req.query(SYNC_SCOPE_QUERY_PARAM)?.trim();
	const fenced = scopeId && (selected?.has(scopeId) || other?.has(scopeId));
	const allowGrant = !noiseActive(mode) && !fenced;
	const read = await authorizePeerRead(c, store, rateLimitedResponse, {
		allowGrant,
		scope: true,
		transportGate,
	});
	if (read instanceof Response) return read;
	return serveAuthorizedSnapshot(c, store, read.auth, { selected, other });
}

/** Ops a channel can carry, or a typed refusal naming the one it cannot. */
function opsWithinLimit(ops: ReplicationOp[], limit: number | undefined): ReplicationOp[] {
	return entriesWithinLimit("op", ops, (op) => op.op_id, limit);
}

function servePeerPullWindow(
	c: Context,
	store: MemoryStore,
	scope: Extract<ReturnType<typeof parseSyncScopeRequest>, { ok: true }>,
	ids: { local: string; peer: string },
	maxEntryBytes: number | undefined,
	cutoff?: LegacySourceCutoffSelection,
) {
	const rawLimit = Number.parseInt(c.req.query("limit") ?? "200", 10);
	const generation = Number.parseInt(c.req.query("generation") ?? "", 10);
	const result = loadPeerPullWindow(
		store,
		{
			since: c.req.query("since") ?? null,
			limit: Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 1000)) : 200,
			deviceId: ids.local,
			generation: Number.isFinite(generation) ? generation : null,
			snapshotId: c.req.query("snapshot_id") ?? null,
			baselineCursor: c.req.query("baseline_cursor") ?? null,
			scopeId: scope.mode === "scoped" ? scope.scope_id : undefined,
		},
		{
			deviceId: ids.peer,
			scanSince: c.req.query("scan_since"),
			legacySourceCutoff: cutoff,
			supportsReassignScope: supportsSyncFeature(
				c.req.header(SYNC_FEATURES_HEADER),
				"reassign_scope",
			),
		},
	);
	if (result.reset_required)
		return c.json(
			{
				error: "reset_required",
				sync_capability: LOCAL_SYNC_CAPABILITY,
				...legacySourceGenerationFields(scope.scope_id, cutoff?.admission),
				...addSyncScopeToBoundary(result.reset, scope.scope_id),
			},
			409,
		);
	const { ack, scanCursor, boundary, filtered } = result;
	let ops: ReplicationOp[];
	try {
		ops = opsWithinLimit(filtered.allowed, maxEntryBytes);
	} catch (err) {
		if (!(err instanceof SyncEntryTooLargeError)) throw err;
		return syncReadFailureResponse(c, err, cutoff?.admission);
	}
	return c.json({
		reset_required: false,
		sync_capability: LOCAL_SYNC_CAPABILITY,
		scope_id: scope.scope_id,
		...legacySourceGenerationFields(scope.scope_id, cutoff?.admission),
		generation: boundary.generation,
		snapshot_id: boundary.snapshot_id,
		baseline_cursor: boundary.baseline_cursor,
		retained_floor_cursor: boundary.retained_floor_cursor,
		ops,
		next_cursor: ack,
		...(scanCursor ? { scan_cursor: scanCursor } : {}),
		skipped: filtered.skipped,
		skipped_detail: filtered.skippedDetail,
	});
}

function directReadCutoff(
	c: Context,
	db: MemoryStore["db"],
	scopeId: string | null,
	auth: AuthenticatedSyncPeer,
	{ selected, other }: DirectReadSelection,
): LegacySourceCutoffSelection | undefined {
	selected = legacySourceTransportScopes(db, selected);
	if (!selected?.size && !other?.size) return;
	const scopeIds = new Set([...(selected ?? []), ...(other ?? [])]);
	if (!scopeId || !scopeIds.has(scopeId)) return { scopeIds };
	// A source selected on either read path cannot fall back to the other path's v1 form.
	if (!selected?.has(scopeId)) throw new TransferPausedError(scopeId);
	if (auth.signatureVersion !== 3) throw new TransferPausedError(scopeId);
	let admission: LegacySourceCutoffSelection["admission"];
	try {
		admission = readLegacySourceQueryAdmission(scopeId, new URL(c.req.url).searchParams);
	} catch {
		throw new TransferPausedError(scopeId);
	}
	requireLegacySourceAdmission(db, scopeId, admission);
	return { scopeIds, admission };
}

function serveAuthenticatedPeerOps(
	c: Context,
	store: MemoryStore,
	auth: AuthenticatedSyncPeer,
	{ mode, selected, other }: DirectReadSelection & { mode: SyncServerMode },
) {
	const read = () => {
		const rawScopeId = c.req.query(SYNC_SCOPE_QUERY_PARAM);
		const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
		const scope = parseSyncScopeRequest(
			rawScopeId,
			syncScopeProvided(rawScopeId !== undefined, requiresScope(mode)),
			{
				...syncScopeAuthorizationContext(store, auth, localDeviceId),
				negotiatedCapability: negotiatedSyncCapability(c),
			},
		);
		if (!scope.ok) return syncScopeResetResponse(c, scope.reason);
		const cutoff = directReadCutoff(c, store.db, scope.scope_id, auth, { selected, other });
		return servePeerPullWindow(
			c,
			store,
			scope,
			{ local: localDeviceId, peer: auth.deviceId },
			entryByteLimit(mode),
			cutoff,
		);
	};
	return selected?.size || other?.size ? store.db.transaction(read)() : read();
}

/** Report transfer limits and windows without exposing other read failures. */
function syncReadFailureResponse(
	c: Context,
	err: unknown,
	admission?: LegacySourceCutoffSelection["admission"],
): Response {
	if (err instanceof SyncEntryTooLargeError) {
		const body = err.toResponseBody();
		if (!admission) return c.json(body, 409);
		return c.json(
			{
				...body,
				scope_id: admission.sourceScopeId,
				...legacySourceGenerationFields(admission.sourceScopeId, admission),
			},
			409,
		);
	}
	if (err instanceof TransferPausedError)
		return c.json({ error: "transfer_paused", scope_id: err.scopeId }, 503);
	return c.json({ error: "internal_error" }, 500);
}

interface SyncChannelReadOptions {
	mode: SyncServerMode;
	binding: ChannelBinding | undefined;
	getStore: StoreFactory;
	rateLimitedResponse: (c: Context, key: string, authenticated: boolean) => Response | null;
}

type ChannelReadSelection = DirectReadSelection & { privateProjectAssignment?: boolean };

/**
 * Channel requests never reach the bootstrap-grant fallback in the plain read
 * handlers: their reads are answered here, after the channel binding check.
 */
function registerSyncChannelRestriction(
	app: Hono,
	options: SyncChannelReadOptions,
	readSources: ChannelReadSelection,
): void {
	if (options.mode.kind === "plain-direct") return;
	app.use("*", async (c, next) => {
		const lane = c.req.query("lane") === COORDINATOR_FREE_LANE;
		if (
			!channelRouteAllowed(options.mode, c.req.method, c.req.path, {
				lane,
				privateProjectAssignment: readSources.privateProjectAssignment,
			})
		) {
			return c.json({ error: "not found" }, 404);
		}
		if (c.req.raw.signal.aborted) return c.json(unauthorizedPayload(), 401);
		if (lane) return serveChannelLane(c, options);
		if (c.req.method === "GET" && c.req.path !== "/v1/ops")
			return serveChannelRead(c, options, readSources);
		await next();
	});
}

/** Sync without a coordinator, which is served only on this authenticated channel. */
async function serveChannelLane(c: Context, options: SyncChannelReadOptions): Promise<Response> {
	const store = options.getStore();
	const body =
		c.req.method === "POST"
			? await readBoundedRequestBytes(c.req.raw, MAX_SYNC_BODY_BYTES)
			: Buffer.alloc(0);
	if (body === null) return c.json({ error: "payload_too_large" }, 413);
	const auth = authorizeSyncRequest(store, c.req, body, options.binding);
	if (isSyncAuthStoreBusy(auth)) return syncAuthStoreBusyResponse(c);
	if (!auth.ok) {
		logDirectPeerAuthDiagnostic(auth.reason);
		return options.rateLimitedResponse(c, c.req.path, false) ?? c.json(unauthorizedPayload(), 401);
	}
	const limited = options.rateLimitedResponse(c, auth.deviceId, true);
	if (limited) return limited;
	const [localDeviceId, localFingerprint] = ensureDeviceIdentity(store.db, {
		keysDir: syncKeysDir(),
	});
	return serveCoordinatorFree(c, {
		store,
		peerDeviceId: auth.deviceId,
		peerSigningKey: auth.authenticatedPeerSigningKey,
		localDeviceId,
		localFingerprint,
		keysDir: syncKeysDir(),
		bodyBytes: body,
		maxEntryBytes: entryByteLimit(options.mode),
	});
}

async function serveChannelRead(
	c: Context,
	options: SyncChannelReadOptions,
	readSources: DirectReadSelection,
): Promise<Response> {
	const { mode, binding, rateLimitedResponse } = options;
	const store = options.getStore();
	const auth = authorizeSyncRequest(store, c.req, Buffer.alloc(0), binding);
	if (isSyncAuthStoreBusy(auth)) return syncAuthStoreBusyResponse(c);
	if (!auth.ok) {
		logDirectPeerAuthDiagnostic(auth.reason);
		return rateLimitedResponse(c, c.req.path, false) ?? c.json(unauthorizedPayload(), 401);
	}
	const limited = rateLimitedResponse(c, auth.deviceId, true);
	if (limited) return limited;
	if (c.req.path === PRIVATE_PROJECT_ASSIGNMENT_PATH)
		return servePrivateProjectAssignment(c, store, auth, readSources.selected);
	const requireScope = requiresScope(mode);
	const maxEntryBytes = entryByteLimit(mode);
	if (c.req.path !== "/v1/status")
		return serveAuthorizedSnapshot(c, store, auth, {
			requireScope,
			maxEntryBytes,
			sourceOnly: true,
			selected: readSources.other,
			other: readSources.selected,
		});
	if (requireScope) return serveScopedStatus(c, store, auth);
	return serveAuthenticatedStatus(c, store, auth);
}

function servePrivateProjectAssignment(
	c: Context,
	store: MemoryStore,
	auth: AuthenticatedSyncPeer,
	selected?: ReadonlySet<string>,
) {
	c.header("Cache-Control", "no-store");
	const request = readPrivateAssignmentQuery(new URL(c.req.url).searchParams);
	if (!request) return c.json({ error: "invalid_assignment" }, 400);
	const { key, sourceGeneration } = request;
	if (selected && !selected.has(key.sourceScopeId))
		return c.json({ error: "assignment_unavailable" }, 403);
	const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
	return store.db.transaction(() => {
		const prepared = readPreparedLegacyAssignment(store.db, key);
		const scope = parseSyncScopeRequest(key.sourceScopeId, true, {
			...syncScopeAuthorizationContext(store, auth, localDeviceId),
			negotiatedCapability: negotiatedSyncCapability(c),
		});
		const peer = checkedCurrentPeerKey(store, auth.deviceId);
		if (
			!scope.ok ||
			auth.signatureVersion !== 3 ||
			!peer.ok ||
			peer.publicKey !== auth.authenticatedPeerSigningKey ||
			!prepared ||
			prepared.sourceGeneration !== sourceGeneration ||
			prepared.initiatorDeviceId !== localDeviceId ||
			prepared.initiatorKeyId !== verifiedLocalKeyId(store.db, localDeviceId) ||
			!prepared.participantDeviceIds.includes(auth.deviceId)
		)
			return c.json({ error: "assignment_unavailable" }, 403);
		const binding = readPrivateProjectAssignment(store.db, key);
		if (!binding) return c.json({ error: "assignment_unavailable" }, 403);
		return c.json({
			...privateAssignmentFields(key, sourceGeneration),
			project_name: binding.projectName,
		});
	})();
}

function syncScopeProvided(provided: boolean, requireScope: boolean | undefined): boolean {
	return requireScope === true || provided;
}

/**
 * Refuses a request whose scope this peer may not use. The answer names no
 * boundary: the default stream's is not the peer's to see, and a refused scope has
 * none it may use. Resets after authorization carry their own scope's boundary.
 */
function syncScopeResetResponse(c: Context, preciseReason: SyncScopeRefusalReason): Response {
	// A closed transfer window is a pause, not a reset: the peer keeps its cursors.
	if (preciseReason === "transfer_paused")
		return c.json({ error: TRANSFER_PAUSED_ERROR }, TRANSFER_PAUSED_STATUS);
	const reason = peerFacingScopeResetReason(preciseReason);
	if (reason !== preciseReason)
		logWithheldScopeDenial(preciseReason, c.req.query(SYNC_SCOPE_QUERY_PARAM) ?? null);
	return c.json(peerFacingScopeReset(reason, null), 409);
}

/** Refuses a push's named scope. A pause is answered without recording a refusal. */
function refuseInboundScope(
	c: Context,
	context: ReturnType<typeof syncScopeAuthorizationContext>,
	reason: SyncScopeRefusalReason,
): Response {
	if (reason !== "transfer_paused") recordInboundScopeFailure(context);
	return syncScopeResetResponse(c, reason);
}

/**
 * Status for one named scope, from the channel or from a direct request that
 * names a scope. A scope the peer may not use gets the minimal refusal.
 */
function serveScopedStatus(c: Context, store: MemoryStore, auth: AuthenticatedSyncPeer) {
	try {
		const [deviceId, fingerprint] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
		const authorization = syncScopeAuthorizationContext(store, auth, deviceId);
		const scopeRequest = parseSyncScopeRequest(c.req.query(SYNC_SCOPE_QUERY_PARAM), true, {
			...authorization,
			negotiatedCapability: negotiatedSyncCapability(c),
		});
		if (!scopeRequest.ok) return syncScopeResetResponse(c, scopeRequest.reason);
		if (scopeRequest.mode !== "scoped" || !scopeRequest.scope_id)
			return syncScopeResetResponse(c, "missing_scope");
		const scopes = listAuthorizedScopesForPeer(store.db, {
			...authorization,
			scopeId: scopeRequest.scope_id,
		});
		const selectedScope = scopes[0];
		if (!selectedScope || scopes.length !== 1) return syncScopeResetResponse(c, "missing_scope");
		return c.json({
			device_id: deviceId,
			protocol_version: SYNC_PROTOCOL_VERSION,
			fingerprint,
			runtime_version: VERSION,
			sync_reset: selectedScope.sync_reset,
			sync_capability: LOCAL_SYNC_CAPABILITY,
			sync_features: LOCAL_SYNC_FEATURES,
			authorized_scopes: scopes,
		});
	} catch {
		return c.json({ error: "internal_error" }, 500);
	}
}

/** Status for an authenticated direct request, with or without a named scope. */
async function serveAuthenticatedStatus(
	c: Context,
	store: MemoryStore,
	auth: AuthenticatedSyncPeer,
): Promise<Response> {
	try {
		if (
			c.req.header(SYNC_AUTHORIZATION_REFRESH_HEADER) === "1" &&
			supportsSyncFeature(c.req.header(SYNC_FEATURES_HEADER), "reassign_scope")
		) {
			// Project-first provisioning grants at the coordinator immediately before
			// this status probe. Refresh now so the managed scope can participate in
			// the same initial sync pass instead of waiting for the daemon interval.
			await refreshConfiguredScopeMembershipCache(store.db, undefined, {
				keysDir: syncKeysDir(),
				dbPath: store.dbPath,
			});
		}
		// Naming a scope asks for that scope's status, never the default stream's.
		if (c.req.query(SYNC_SCOPE_QUERY_PARAM) !== undefined) {
			return serveScopedStatus(c, store, auth);
		}
		return serveDefaultStatus(c, store, auth);
	} catch {
		return c.json({ error: "internal_error" }, 500);
	}
}

/** Status for a direct request that names no scope: the default stream and every authorized scope. */
function serveDefaultStatus(c: Context, store: MemoryStore, auth: AuthenticatedSyncPeer) {
	const [deviceId, fingerprint] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
	const syncReset = getSyncResetState(store.db);
	const negotiated = negotiatedSyncCapability(c);
	const authorizedScopes = isScopedSyncCapability(negotiated)
		? listAuthorizedScopesForPeer(store.db, {
				...syncScopeAuthorizationContext(store, auth, deviceId),
			})
		: null;
	const response: Record<string, unknown> = {
		device_id: deviceId,
		protocol_version: SYNC_PROTOCOL_VERSION,
		fingerprint,
		runtime_version: VERSION,
		sync_reset: addSyncScopeToBoundary(syncReset, null),
		sync_capability: LOCAL_SYNC_CAPABILITY,
		sync_features: LOCAL_SYNC_FEATURES,
	};
	if (authorizedScopes !== null) {
		response.authorized_scopes = authorizedScopes;
	}
	return c.json(response);
}

type RateLimitedResponse = (c: Context, key: string, authenticated: boolean) => Response | null;

/**
 * Device authentication for the plain status and snapshot reads, with the
 * bootstrap-grant fallback when allowed. Returns the response to send when
 * the request is refused or rate limited.
 */
async function authorizePeerRead(
	c: Context,
	store: MemoryStore,
	rateLimitedResponse: RateLimitedResponse,
	options: { allowGrant: boolean; scope?: boolean; transportGate?: PlaintextTransportGate },
): Promise<PeerRead | Response> {
	const { transportGate } = options;
	const device = authorizeSyncRequest(store, c.req, Buffer.alloc(0), undefined, transportGate);
	if (isSyncAuthStoreBusy(device)) return syncAuthStoreBusyResponse(c);
	if (device.ok) return admittedPeerRead(c, rateLimitedResponse, device, false);
	// Unauthenticated bucket with a stable key: caller headers must not pick the rate-limit identity.
	const limited = rateLimitedResponse(c, c.req.path, false);
	if (limited) return limited;
	if (!options.allowGrant) return refusedPeerRead(c, device.reason, device, false);
	const scope = options.scope ? scopeOf(c) : {};
	const grant = await authorizeBootstrapGrantRequest(store, c.req, Buffer.alloc(0), {
		...scope,
		transportGate,
	});
	if (isSyncAuthStoreBusy(grant)) return syncAuthStoreBusyResponse(c);
	if (!grant.ok) return refusedPeerRead(c, device.reason, grant, true);
	return admittedPeerRead(c, rateLimitedResponse, grant, true);
}

type PeerRead = { auth: AuthenticatedSyncPeer; viaGrant: boolean };

function admittedPeerRead(
	c: Context,
	rateLimitedResponse: RateLimitedResponse,
	auth: AuthenticatedSyncPeer,
	viaGrant: boolean,
): PeerRead | Response {
	return rateLimitedResponse(c, auth.deviceId, true) ?? { auth, viaGrant };
}

/** Specific reasons stay server-side; wire responses remain generic. */
function refusedPeerRead(
	c: Context,
	deviceAuthReason: string,
	auth: { reason: string },
	bootstrapAttempted: boolean,
): Response {
	const grantPresent = Boolean((c.req.header("X-Codemem-Bootstrap-Grant") ?? "").trim());
	// Warn only when the caller actually attempted authentication (a grant or
	// signed device headers); bare probes must not fill logs with attacker noise.
	const authAttempted = grantPresent || deviceAuthReason !== "missing_headers";
	if (bootstrapAttempted && authAttempted) {
		console.warn(
			`[sync] peer auth failed: reason=${auth.reason} device_auth_reason=${deviceAuthReason} grant_present=${grantPresent} path=${c.req.path} device=${loggableHeaderValue(c.req.header("X-Opencode-Device"))}`,
		);
	} else {
		logDirectPeerAuthDiagnostic(deviceAuthReason, auth.reason);
	}
	return c.json(unauthorizedPayload(), 401);
}

/**
 * The pin-only answer to a marked status, or null to serve the full status.
 * Only while direct Noise is on, and for either auth path: a worker that the
 * grant already pinned still gets only the pin when it retries. The rest of
 * the status, with its reset metadata, comes over Noise.
 */
function grantStatusAnswer(c: Context, store: MemoryStore, mode: SyncServerMode): Response | null {
	if (!noiseActive(mode) || !marksNoiseStatusTarget(c.req)) return null;
	const [deviceId, fingerprint] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
	return c.json({ device_id: deviceId, fingerprint, transport: "noise1" });
}

function protocolReadSources(
	mode: SyncServerMode,
	opts: SyncProtocolRouteOptions,
): ChannelReadSelection {
	if (mode.kind === "plain-direct")
		return { selected: opts.legacySourceOpsScopeIds, other: opts.legacySourceSnapshotScopeIds };
	return {
		selected: opts.legacySourceChannelOpsScopeIds,
		other: opts.legacySourceChannelSnapshotScopeIds,
		privateProjectAssignment: opts.privateProjectAssignment,
	};
}

function protocolPostSelection(
	mode: SyncServerMode,
	opts: SyncProtocolRouteOptions,
	read: DirectReadSelection,
) {
	if (mode.kind === "plain-direct") {
		const selected = opts.legacySourcePostScopeIds;
		return selected?.size ? { selected, scopeIds: selected } : undefined;
	}
	const selected = opts.legacySourceChannelPostScopeIds;
	const scopeIds = new Set([...(selected ?? []), ...(read.selected ?? []), ...(read.other ?? [])]);
	return scopeIds.size ? { selected, scopeIds } : undefined;
}

export function syncProtocolRoutes(getStore: StoreFactory, opts: SyncProtocolRouteOptions = {}) {
	const app = new Hono();
	const routeRateLimit = opts.routeRateLimit ?? null;
	const mode = opts.mode ?? PLAIN_DIRECT_MODE;
	const binding = channelBinding(mode);
	const transportGate = plaintextTransportGate(mode);
	const sources = protocolReadSources(mode, opts);
	const { selected, other: snapshotSources } = sources;
	registerSyncChannelRestriction(app, { mode, binding, getStore, rateLimitedResponse }, sources);

	function rateLimitedResponse(c: Context, key: string, authenticated: boolean) {
		if (!routeRateLimit) return null;
		const isRead = c.req.method === "GET" || c.req.method === "HEAD" || c.req.method === "OPTIONS";
		const result = routeRateLimit.limiter.check(
			`${c.req.method}:${authenticated ? "auth" : "anon"}:${key}`,
			authenticated
				? isRead
					? routeRateLimit.readLimit
					: routeRateLimit.mutationLimit
				: isRead
					? routeRateLimit.unauthenticatedReadLimit
					: routeRateLimit.unauthenticatedMutationLimit,
		);
		if (result.allowed) return null;
		c.header("Retry-After", String(result.retryAfterS));
		return c.json({ error: "rate_limited", retry_after_s: result.retryAfterS }, 429);
	}

	// GET /v1/status (peer sync protocol)
	app.get("/v1/status", (c) => {
		const store = getStore();
		return (async () => {
			const read = await authorizePeerRead(c, store, rateLimitedResponse, {
				allowGrant: true,
				transportGate,
			});
			if (read instanceof Response) return read;
			return grantStatusAnswer(c, store, mode) ?? serveAuthenticatedStatus(c, store, read.auth);
		})();
	});

	// GET /v1/ops (peer sync protocol)
	app.get("/v1/ops", (c) => {
		const store = getStore();
		const auth = authorizeSyncRequest(store, c.req, Buffer.alloc(0), binding, transportGate);
		if (isSyncAuthStoreBusy(auth)) return syncAuthStoreBusyResponse(c);
		if (!auth.ok) {
			logDirectPeerAuthDiagnostic(auth.reason);
			return rateLimitedResponse(c, c.req.path, false) ?? c.json(unauthorizedPayload(), 401);
		}
		const limited = rateLimitedResponse(c, auth.deviceId, true);
		if (limited) return limited;
		try {
			return serveAuthenticatedPeerOps(c, store, auth, { mode, selected, other: snapshotSources });
		} catch (err) {
			return syncReadFailureResponse(c, err);
		}
	});

	// GET /v1/snapshot (peer sync protocol — bootstrap snapshot pages)
	app.get("/v1/snapshot", (c) =>
		serveDirectSnapshotRequest(c, getStore(), {
			mode,
			selected: snapshotSources,
			other: selected,
			transportGate,
			rateLimitedResponse,
		}),
	);

	// POST /v1/ops (peer sync protocol)
	app.post("/v1/ops", async (c) => {
		const store = getStore();
		const raw = await readBoundedRequestBytes(c.req.raw, MAX_SYNC_BODY_BYTES);
		if (raw == null) {
			return c.json({ error: "payload_too_large" }, 413);
		}

		const auth = authorizeSyncRequest(store, c.req, raw, binding, transportGate);
		if (isSyncAuthStoreBusy(auth)) return syncAuthStoreBusyResponse(c);
		if (!auth.ok) {
			logDirectPeerAuthDiagnostic(auth.reason);
			return rateLimitedResponse(c, c.req.path, false) ?? c.json(unauthorizedPayload(), 401);
		}
		const limited = rateLimitedResponse(c, auth.deviceId, true);
		if (limited) return limited;
		const peerDeviceId = auth.deviceId;

		let body: Record<string, unknown>;
		try {
			const parsed = JSON.parse(raw.toString("utf-8")) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return c.json({ error: "invalid_json" }, 400);
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return c.json({ error: "invalid_json" }, 400);
		}

		const negotiated = negotiateSyncCapability(
			LOCAL_SYNC_CAPABILITY,
			normalizeSyncCapability(body.sync_capability),
		);
		const [localDeviceId] = ensureDeviceIdentity(store.db, { keysDir: syncKeysDir() });
		const scopeContext = syncScopeAuthorizationContext(store, auth, localDeviceId);
		const scopeRequest = parseInboundScopeRequest(body, scopeContext, {
			negotiated,
			requireScope: requiresScope(mode),
		});
		if (!scopeRequest.ok) {
			return refuseInboundScope(c, scopeContext, scopeRequest.reason);
		}
		if (!Array.isArray(body.ops)) {
			return c.json({ error: "invalid_ops" }, 400);
		}
		if (body.ops.length > MAX_SYNC_OPS) {
			return c.json({ error: "too_many_ops" }, 413);
		}

		const normalizedOps = extractReplicationOps(body);
		const peerFeatures = normalizeSyncFeatures(body.sync_features);
		const reassignOps = normalizedOps.filter((op) => op.op_type === "reassign_scope");
		if (reassignOps.length > 0 && !peerFeatures.includes("reassign_scope")) {
			return c.json({ error: "reassign_capability_required" }, 409);
		}
		try {
			for (const op of reassignOps) parseReassignScopePayload(op);
		} catch {
			return c.json({ error: "reassign_payload_invalid" }, 400);
		}
		for (const op of normalizedOps) {
			if (op.device_id !== peerDeviceId || op.clock_device_id !== peerDeviceId) {
				return c.json(
					{
						error: "invalid_op_device",
						reason: "device_id_mismatch",
						op_id: op.op_id,
					},
					400,
				);
			}
		}
		// Preserve legacy visibility/project filtering without the outbound scope gate.
		const filtered = filterOpsForPeer(store, peerDeviceId, localDeviceId, normalizedOps, {
			applyScopeFilter: false,
			supportsReassignScope: peerFeatures.includes("reassign_scope"),
		});
		return finishProtocolPush(c, store, {
			context: scopeContext,
			auth,
			body,
			ops: normalizedOps,
			filtered,
			enabled: negotiated !== "unsupported",
			scopeId: scopeRequest.scope_id,
			selection: protocolPostSelection(mode, opts, sources),
		});
	});

	return app;
}

async function loadConfiguredDeviceIdentityCoordinatorEvidence(): Promise<DeviceIdentityCoordinatorEvidence> {
	const config = readCoordinatorSyncConfig();
	const hasCoordinatorConfiguration =
		config.syncCoordinatorUrl.length > 0 ||
		config.syncCoordinatorGroups.length > 0 ||
		config.syncCoordinatorAdminSecret.length > 0;
	const remoteUrl = config.syncCoordinatorUrl.trim();
	const adminSecret = config.syncCoordinatorAdminSecret.trim();
	const groupIds = [
		...new Set(config.syncCoordinatorGroups.map((groupId) => groupId.trim())),
	].filter(Boolean);
	if (!hasCoordinatorConfiguration) {
		return {
			availability: "unavailable",
			safeErrorCode: "coordinator_not_configured",
			enrollments: [],
		};
	}
	if (!remoteUrl || !adminSecret || groupIds.length === 0) {
		return {
			availability: "unavailable",
			safeErrorCode: "coordinator_configuration_required",
			enrollments: [],
		};
	}
	if (groupIds.length > 25) {
		return {
			availability: "unavailable",
			safeErrorCode: "coordinator_evidence_too_large",
			enrollments: [],
		};
	}
	try {
		const enrollments = (
			await Promise.all(
				groupIds.map((groupId) =>
					coordinatorListDevicesAction({
						groupId,
						includeDisabled: true,
						remoteUrl,
						adminSecret,
					}),
				),
			)
		).flat();
		if (enrollments.length > 500) {
			return {
				availability: "unavailable",
				safeErrorCode: "coordinator_evidence_too_large",
				enrollments: [],
			};
		}
		return { availability: "available", safeErrorCode: null, enrollments };
	} catch {
		return {
			availability: "unavailable",
			safeErrorCode: "coordinator_unavailable",
			enrollments: [],
		};
	}
}

const ORIGIN_DEVICE_NAME_LOOKUP_BATCH_SIZE = 400;

function originDeviceNameKey(value: string): string {
	// Lower first so capital sharp S joins sharp s before the uppercase SS expansion.
	// The final lowercase also unifies the sigma forms using Unicode case mappings.
	return value.normalize("NFKC").toLowerCase().toUpperCase().toLowerCase();
}

function originDeviceDisplayName(value: unknown, deviceId: string): string | null {
	if (typeof value !== "string") return null;
	try {
		const displayName = normalizeHumanPresentationName(value, "display_name");
		let normalizedDeviceId = deviceId;
		try {
			normalizedDeviceId = normalizeHumanPresentationName(deviceId, "device_id");
		} catch {
			// Opaque device IDs are intentionally not valid human presentation names.
		}
		return originDeviceNameKey(displayName) === originDeviceNameKey(normalizedDeviceId)
			? null
			: displayName;
	} catch {
		return null;
	}
}

function resolveOriginDeviceDisplayNames(
	store: MemoryStore,
	projects: ProjectScopeInventoryProject[],
): Map<string, string> {
	const deviceIds = [
		...new Set(
			projects.flatMap((project) => project.origin_devices.map((device) => device.device_id)),
		),
	];
	const names = new Map<string, string>();
	for (let offset = 0; offset < deviceIds.length; offset += ORIGIN_DEVICE_NAME_LOOKUP_BATCH_SIZE) {
		const batch = deviceIds.slice(offset, offset + ORIGIN_DEVICE_NAME_LOOKUP_BATCH_SIZE);
		const placeholders = batch.map(() => "?").join(", ");
		const peers = store.db
			.prepare(
				`SELECT peer_device_id AS device_id, name AS display_name
				 FROM sync_peers
				 WHERE peer_device_id IN (${placeholders})
				   AND TRIM(COALESCE(pinned_fingerprint, '')) <> ''`,
			)
			.all(...batch) as Array<{ device_id: string; display_name: string | null }>;
		for (const peer of peers) {
			const displayName = originDeviceDisplayName(peer.display_name, peer.device_id);
			if (displayName) names.set(peer.device_id, displayName);
		}
		const devices = store.db
			.prepare(
				`SELECT device_id, display_name
				 FROM identity_devices
				 WHERE device_id IN (${placeholders}) AND status = 'active'`,
			)
			.all(...batch) as Array<{ device_id: string; display_name: string | null }>;
		for (const device of devices) {
			const displayName = originDeviceDisplayName(device.display_name, device.device_id);
			if (displayName) names.set(device.device_id, displayName);
		}
	}
	return names;
}

function ownBoundaryPayload(state: ProjectWithdrawalState | undefined) {
	return state ? { stopped_at: state.withdrawnAt } : null;
}

function serializeProjectScopeInventory(
	store: MemoryStore,
	inventory: ReturnType<typeof listProjectScopeInventory>,
	sharingByProject: Map<string, Array<Record<string, unknown>>>,
) {
	const originDeviceNames = resolveOriginDeviceDisplayNames(store, inventory.projects);
	const withdrawalStates = projectWithdrawalStates(
		store.db,
		store.deviceId,
		inventory.projects.map((project) => project.workspace_identity),
	);
	return {
		...inventory,
		projects: inventory.projects.map((project) => ({
			...project,
			// Null when the Project doesn't reach this device on its own boundary.
			own_boundary: ownBoundaryPayload(withdrawalStates.get(project.workspace_identity)),
			origin_devices: project.origin_devices.map(({ device_id }) => ({
				device_id,
				display_name: originDeviceNames.get(device_id) ?? null,
			})),
			sharing: sharingByProject.get(project.workspace_identity) ?? [],
		})),
	};
}

async function deleteProjectScopeMappingRoute(c: Context, store: MemoryStore) {
	const id = Number(c.req.param("id"));
	let releasePublicationMutation: (() => void) | undefined;
	try {
		const body = c.req.header("content-type")?.includes("application/json")
			? await parseViewerJsonBody(c)
			: {};
		if (!body) return c.json({ error: "invalid json" }, 400);
		const confirmedGuardrailTokens = optionalViewerStringList(body, "confirmed_guardrail_tokens");
		releasePublicationMutation = await claimRecipientPolicyPublicationMutation(store.db);
		const deviceId = requireExistingDeviceIdentity(store);
		const warnings = analyzeProjectScopeMappingDeletionGuardrails(store.db, id, deviceId);
		const missing = missingGuardrailConfirmations(warnings, confirmedGuardrailTokens);
		if (missing.length > 0) {
			return c.json(
				{
					error: "guardrail_confirmation_required",
					required_guardrails: [...new Set(missing.map((warning) => warning.code))],
					required_guardrail_tokens: missing.map((warning) => warning.confirmation_token),
					guardrail_warnings: warnings,
				},
				409,
			);
		}
		const deleted = deleteProjectMappingAndWakePolicies(
			store,
			deviceId,
			id,
			confirmedGuardrailTokens,
		);
		return c.json({ ok: true, deleted });
	} catch (error) {
		return mappingChangeError(c, error);
	} finally {
		releasePublicationMutation?.();
	}
}

function projectSharingByRepository(
	store: MemoryStore,
	operations: Awaited<ReturnType<typeof shareOperationReadModels>>,
	repositoryIdentitySnapshot?: RepositoryIdentitySnapshot,
): Map<string, Array<Record<string, unknown>>> {
	const operationById = new Map(operations.map((operation) => [operation.operation_id, operation]));
	const sharingByProject = new Map<string, Array<Record<string, unknown>>>();
	if (!operationById.size) return sharingByProject;
	const mappings = store.db
		.prepare("SELECT workspace_identity, project_pattern FROM project_scope_mappings")
		.all() as Array<{ workspace_identity: string | null; project_pattern: string }>;
	const repositoryIdentities = repositoryIdentitiesByWorkspace(store.db, {
		repositoryIdentitySnapshot,
		knownRepositoryIdentities: mappings.flatMap((mapping) => [
			mapping.workspace_identity,
			mapping.project_pattern,
		]),
	});
	const seenOperationProjects = new Set<string>();
	const reviewed = store.db
		.prepare(`SELECT p.operation_id, p.canonical_project_identity
			 FROM share_operation_projects p
			 JOIN share_operations o ON o.operation_id = p.operation_id
			 WHERE o.inviter_actor_id = ? ORDER BY o.created_at, p.ordinal`)
		.all(store.actorId) as Array<{ operation_id: string; canonical_project_identity: string }>;
	for (const item of reviewed) {
		const operation = operationById.get(item.operation_id);
		if (!operation) continue;
		const projectId = canonicalRepositoryProjectIdentity(
			repositoryIdentities,
			item.canonical_project_identity,
		);
		const operationProjectKey = `${item.operation_id}\u0000${projectId}`;
		if (seenOperationProjects.has(operationProjectKey)) continue;
		seenOperationProjects.add(operationProjectKey);
		const current = sharingByProject.get(projectId) ?? [];
		current.push({
			person: operation.person,
			lifecycle: {
				state: operation.lifecycle.state,
				label: operation.lifecycle.label,
				explanation: operation.lifecycle.explanation,
			},
		});
		sharingByProject.set(projectId, current);
	}
	return sharingByProject;
}

/**
 * Removes a person. The gate checked on entry, but the actor lock wait can outlast
 * that, so the write transaction checks again.
 */
function deactivationResponse(
	c: Context,
	store: MemoryStore,
	actorId: string,
	readConfig: typeof readCoordinatorSyncConfig,
) {
	const now = new Date().toISOString();
	const applied = deactivateActorAndWakePolicies(store, actorId, now, () =>
		canChangeRecipientAccess(readConfig),
	);
	return applied ? c.json({ ok: true }) : c.json(ACCESS_CHANGE_REFUSAL, 403);
}

/** Inside the merge transaction: still allowed after the lock wait, and no capture conflict. */
function actorMergeBlocked(store: MemoryStore, readConfig: typeof readCoordinatorSyncConfig) {
	if (!canChangeRecipientAccess(readConfig))
		return { ...ACCESS_CHANGE_REFUSAL, status: 403 as const };
	return pendingCaptureActorMutationFailure(store);
}

function deactivateActorAndWakePolicies(
	store: MemoryStore,
	actorId: string,
	now: string,
	stillAllowed: () => boolean,
): boolean {
	return store.db
		.transaction(() => {
			if (!stillAllowed()) return false;
			store.db
				.prepare("UPDATE actors SET status = 'deactivated', updated_at = ? WHERE actor_id = ?")
				.run(now, actorId);
			store.db.prepare("UPDATE sync_peers SET actor_id = NULL WHERE actor_id = ?").run(actorId);
			wakeRecipientPoliciesForIdentities(store.db, [actorId], now);
			return true;
		})
		.immediate();
}

function finishActorMerge(
	store: MemoryStore,
	primaryActorId: string,
	secondaryActorId: string,
	now: string,
): void {
	store.db
		.prepare(
			"UPDATE actors SET status = 'merged', merged_into_actor_id = ?, updated_at = ? WHERE actor_id = ?",
		)
		.run(primaryActorId, now, secondaryActorId);
	wakeRecipientPoliciesForIdentities(store.db, [primaryActorId, secondaryActorId], now);
}

interface PolicyWakeMapping {
	id: number;
	scope_id: string;
	workspace_identity: string | null;
}

function policyWakeMappings(store: MemoryStore): PolicyWakeMapping[] {
	return store.db
		.prepare("SELECT id, scope_id, workspace_identity FROM project_scope_mappings ORDER BY id")
		.all() as PolicyWakeMapping[];
}

function existingRequestedMappings(
	mappings: PolicyWakeMapping[],
	inputs: Array<ReturnType<typeof parseViewerProjectMappingInput>>,
): PolicyWakeMapping[] {
	const requestedIds = new Set(inputs.map((input) => input.id).filter((id) => id != null));
	const requestedIdentities = new Set(
		inputs
			.map((input) => input.workspace_identity)
			.filter((identity): identity is string => identity != null)
			.map((identity) => canonicalWorkspaceIdentity({ cwd: identity }).value),
	);
	return mappings.filter((mapping) => {
		if (requestedIds.has(mapping.id)) return true;
		if (!mapping.workspace_identity) return false;
		return requestedIdentities.has(
			canonicalWorkspaceIdentity({ cwd: mapping.workspace_identity }).value,
		);
	});
}

function mappedProjectsInScopes(
	mappings: PolicyWakeMapping[],
	scopeIds: ReadonlySet<string>,
): string[] {
	return mappings
		.filter((mapping) => scopeIds.has(mapping.scope_id))
		.map((mapping) => mapping.workspace_identity)
		.filter((identity): identity is string => identity != null);
}

function wakeRecipientPolicyProjects(
	store: MemoryStore,
	projectIdentities: Iterable<string>,
	now: string,
): void {
	wakeRecipientPoliciesForProjectIdentities(store.db, [...new Set(projectIdentities)], now);
}

/**
 * The guardrails, computed again inside the write for the device it writes for,
 * must need no confirmation beyond the ones the request carries.
 */
function requireConfirmedGuardrails(
	store: MemoryStore,
	deviceId: string,
	mappingInputs: Array<ReturnType<typeof parseViewerProjectMappingInput>>,
	confirmedGuardrailTokens: string[],
): void {
	const warnings = analyzeProjectScopeMappingChangesGuardrails(
		store.db,
		mappingInputs.map((input) => ({ ...input, deviceId })),
	).flatMap((analysis) => analysis.warnings);
	const missing = missingGuardrailConfirmations(warnings, confirmedGuardrailTokens);
	if (missing.length > 0) throw new MappingGuardrailsChangedError(warnings, missing);
}

function saveProjectMappingsAndWakePolicies(
	store: MemoryStore,
	deviceId: string,
	mappingInputs: Array<ReturnType<typeof parseViewerProjectMappingInput>>,
	confirmedGuardrailTokens: string[],
) {
	return store.db
		.transaction(() => {
			requireNarrowingWhenGated(store, mappingInputs);
			requireConfirmedGuardrails(store, deviceId, mappingInputs, confirmedGuardrailTokens);
			const before = policyWakeMappings(store);
			const previousMappings = existingRequestedMappings(before, mappingInputs);
			const writableScopeIds = new Set(
				resolveVisibleScopeIds(store.db, store.deviceId, store.scopeResolutionDeviceContext()),
			);
			const mappings = upsertProjectScopeSettingsMappings(store.db, mappingInputs, {
				deviceId,
				canWriteScope: (scopeId) => writableScopeIds.has(scopeId ?? ""),
			});
			const after = policyWakeMappings(store);
			const changedScopeIds = new Set([
				...previousMappings.map((mapping) => mapping.scope_id),
				...mappings.map((mapping) => mapping.scope_id),
			]);
			wakeRecipientPolicyProjects(
				store,
				[
					...mappedProjectsInScopes(before, changedScopeIds),
					...mappedProjectsInScopes(after, changedScopeIds),
				],
				new Date().toISOString(),
			);
			return mappings;
		})
		.immediate();
}

function deleteProjectMappingAndWakePolicies(
	store: MemoryStore,
	deviceId: string,
	mappingId: number,
	confirmedGuardrailTokens: string[],
): boolean {
	return store.db
		.transaction(() => {
			requireAdminWhenGated();
			const before = policyWakeMappings(store);
			const removed = before.find((mapping) => mapping.id === mappingId);
			const deleted = deleteProjectScopeSettingsMapping(store.db, mappingId, {
				deviceId,
				confirmedGuardrailTokens,
				canWriteScope: (scopeId) => store.isScopeWritable(scopeId),
			});
			if (deleted && removed) {
				const changedScopeIds = new Set([removed.scope_id]);
				wakeRecipientPolicyProjects(
					store,
					[
						...mappedProjectsInScopes(before, changedScopeIds),
						...mappedProjectsInScopes(policyWakeMappings(store), changedScopeIds),
					],
					new Date().toISOString(),
				);
			}
			return deleted;
		})
		.immediate();
}

/**
 * Viewer-facing sync management routes (/api/sync/*).
 *
 * These are mounted on the viewer listener (127.0.0.1:38888) and
 * provide sync status, peer management, and coordinator UI for the
 * local viewer.
 */
function reassignProjectInventoryForUser(
	store: MemoryStore,
	input: { project: string; workspaceIdentity: string },
) {
	// First, so that a switched Identity's denial doesn't depend on which Project it names.
	store.assertLocalIdentityCurrent();
	const device = inventoryReassignmentDevice(store);
	try {
		const result = reassignProjectScopeInventoryProject(store.db, { ...input, ...device });
		assertOneCurrentIdentity(store);
		return result;
	} catch (error) {
		// Earlier denials keep their answers. A refusal is an answer about names, like a result.
		if (isProjectChangeUnavailable(error)) assertOneCurrentIdentity(store);
		throw error;
	}
}

function isProjectChangeUnavailable(error: unknown): error is Error {
	return error instanceof Error && "code" in error && error.code === "project_change_unavailable";
}

/** Denies an answer when the device it was checked for may not be the one this process runs as. */
function assertOneCurrentIdentity(store: MemoryStore): void {
	store.assertLocalIdentityCurrent();
	if (store.deviceId !== "local") {
		requireExistingDeviceIdentity(store);
	} else if (storedDeviceIds(store).length > 1) {
		throw new DeviceIdentityUnavailableError("device_identity_ambiguous");
	}
}

function storedDeviceIds(store: MemoryStore): string[] {
	return store.db.prepare("SELECT device_id FROM sync_device LIMIT 2").pluck().all() as string[];
}

/**
 * The device a reassignment is checked for, and the Spaces it may write. This reads the stored
 * identity and never creates, repairs or adopts one, but denies what enrolling and adopting it
 * would deny. A store opened before enrollment still runs as the placeholder device, so its Spaces
 * are checked for the enrolled device and the key this store holds for it.
 */
function inventoryReassignmentDevice(store: MemoryStore) {
	const [enrolled, another] = storedDeviceIds(store);
	const deviceId = enrolled ?? store.deviceId;
	if (enrolled && !another) assertEnrolledKeyMatches(store, enrolled);
	if (store.deviceId === "local") assertIdentityAdoptable(store, deviceId);
	if (!enrolled || store.deviceId !== "local") {
		return { deviceId, canWriteScope: (scopeId: string | null) => store.isScopeWritable(scopeId) };
	}
	const keyContext = store.scopeResolutionDeviceContext(deviceId);
	return {
		deviceId,
		canWriteScope: (scopeId: string | null) =>
			resolveVisibleScopeIds(store.db, deviceId, keyContext).includes(scopeId ?? ""),
	};
}

/** The denials ensureDeviceIdentity gives for a stored identity, without its repairs. */
function assertEnrolledKeyMatches(store: MemoryStore, deviceId: string): void {
	const keysDir = syncKeysDir();
	if (loadRuntimeSigningPublicKey(store.db, { deviceId, keysDir })) return;
	// Without a database path, this returns a usable key whether or not it is the stored device's.
	if (loadPrivateKey(keysDir, undefined, deviceId)) {
		throw new DeviceIdentityError(
			"device_identity_key_mismatch",
			"the restored private key does not match the peer identity stored in the database",
		);
	}
	const usesKeychain = process.env.CODEMEM_SYNC_KEY_STORE?.toLowerCase() === "keychain";
	const inKeychain = usesKeychain && loadPrivateKeyKeychain(deviceId) !== null;
	if (inKeychain || existsSync(resolveKeyPaths(keysDir)[0])) {
		throw new DeviceIdentityError(
			"device_identity_private_key_invalid",
			"the restored private key is unreadable or unsupported; restore the original Ed25519 key material",
		);
	}
	throw new DeviceIdentityError(
		"device_identity_private_key_missing",
		"the database contains an existing peer identity but its private key is unavailable; restore the original key material with the database",
	);
}

/** The conflicts adoptEnsuredDeviceIdentity denies when a store runs as the placeholder device. */
function assertIdentityAdoptable(store: MemoryStore, deviceId: string): void {
	assertLocalCaptureAdoptionActors(store.db, deviceId, store.actorId);
	// The first capture creates the table.
	if (!tableExists(store.db, "memory_local_capture_adoption")) return;
	const adoptedByAnother = store.db
		.prepare(
			`SELECT 1 FROM memory_local_capture_adoption AS adoption WHERE NOT EXISTS (
				SELECT 1 FROM sync_device AS device
				WHERE device.device_id = adoption.device_id
				  AND device.public_key = adoption.public_key
				  AND device.fingerprint = adoption.fingerprint
			 )`,
		)
		.get();
	if (adoptedByAnother) throw new Error("memory_local_capture_adoption_conflict");
}

/** Earlier Projects pages display only the error field, so it holds the reason. */
function inventoryReassignmentFailure(c: Context, error: unknown) {
	if (error instanceof DeviceIdentityUnavailableError) {
		return c.json({ error: DEVICE_IDENTITY_UNAVAILABLE[error.code], code: error.code }, 409);
	}
	const message = error instanceof Error ? error.message : String(error);
	if (isProjectChangeUnavailable(error)) {
		return c.json({ error: message, code: "project_change_unavailable" }, 409);
	}
	return c.json({ error: message }, message.includes("not found") ? 404 : 400);
}

function pendingCaptureActorMutationFailure(store: MemoryStore) {
	try {
		store.assertPendingLocalCaptureAdoptionActors();
		return null;
	} catch (error) {
		if (isPendingCaptureActorConflict(error)) {
			return { error: error.message, status: 409 as const };
		}
		throw error;
	}
}

function runViewerActorMutation<T>(store: MemoryStore, mutate: () => T) {
	return store.db
		.transaction(() => pendingCaptureActorMutationFailure(store) ?? mutate())
		.immediate();
}

function actorMergeDigest(primaryActorId: string, secondaryActorId: string): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				kind: "identity-merge-v1",
				primaryActorId,
				secondaryActorId,
				nonce: randomUUID(),
			}),
		)
		.digest("hex");
}

function actorMergePrincipalFailure(
	store: MemoryStore,
	primary: typeof schema.actors.$inferSelect,
	secondary: typeof schema.actors.$inferSelect,
) {
	if (primary.status !== "active") {
		return { error: "primary actor not active", status: 409 as const };
	}
	if (secondary.status !== "active") {
		return { error: "secondary actor not active", status: 409 as const };
	}
	if (secondary.is_local && secondary.actor_id === store.actorId) {
		return { error: "cannot merge this device's own local actor", status: 409 as const };
	}
	return null;
}

function resolvePeerIdentityAssignment(
	store: MemoryStore,
	opts: { body: Record<string, unknown>; actorId: string | null; claimedLocalActor: boolean },
) {
	const requestedActorId =
		opts.body.actor_id == null ? undefined : String(opts.body.actor_id ?? "").trim() || null;
	const claimedLocalActor =
		typeof opts.body.claimed_local_actor === "boolean" ? opts.body.claimed_local_actor : undefined;
	let nextActorId = opts.actorId;
	let nextClaimedLocalActor = opts.claimedLocalActor;
	if (requestedActorId !== undefined) {
		nextActorId = requestedActorId;
		if (requestedActorId) {
			const d = drizzle(store.db, { schema });
			const actor = d
				.select({
					actor_id: schema.actors.actor_id,
					is_local: schema.actors.is_local,
					status: schema.actors.status,
				})
				.from(schema.actors)
				.where(eq(schema.actors.actor_id, requestedActorId))
				.get();
			if (!actor) return { error: "actor not found", status: 404 as const };
			if (actor.status !== "active") return { error: "actor not active", status: 409 as const };
			nextClaimedLocalActor = claimedLocalActor ?? Boolean(actor.is_local);
		} else {
			nextClaimedLocalActor = claimedLocalActor ?? false;
		}
	} else if (claimedLocalActor !== undefined) {
		nextClaimedLocalActor = claimedLocalActor;
		if (claimedLocalActor) {
			nextActorId = store.actorId;
		} else if (nextActorId === store.actorId) {
			nextActorId = null;
		}
	}
	return { actor_id: nextActorId, claimed_local_actor: nextClaimedLocalActor };
}

function persistPeerIdentityMutation(store: MemoryStore, body: Record<string, unknown>) {
	const peerDeviceId = String(body.peer_device_id ?? "").trim();
	if (!peerDeviceId) return { error: "peer_device_id required", status: 400 as const };
	const d = drizzle(store.db, { schema });
	const peer = d
		.select({
			peer_device_id: schema.syncPeers.peer_device_id,
			actor_id: schema.syncPeers.actor_id,
			claimed_local_actor: schema.syncPeers.claimed_local_actor,
		})
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.peer_device_id, peerDeviceId))
		.get();
	if (!peer) return { error: "peer not found", status: 404 as const };
	const assignment = resolvePeerIdentityAssignment(store, {
		body,
		actorId: peer.actor_id ?? null,
		claimedLocalActor: Boolean(peer.claimed_local_actor),
	});
	if ("error" in assignment) return assignment;
	// After the conversion, a binding decides whose device this is. Changing these columns
	// would report success and change nothing, so the change is made in Devices instead.
	if (legacyPairingAssignmentsConverted(store.db)) {
		return { error: "device_identity_managed_in_devices", status: 409 as const };
	}
	d.update(schema.syncPeers)
		.set({
			actor_id: assignment.actor_id,
			claimed_local_actor: assignment.claimed_local_actor ? 1 : 0,
		})
		.where(eq(schema.syncPeers.peer_device_id, peerDeviceId))
		.run();
	return assignment;
}

/**
 * Assigns a paired device to a person through the older route. The gate checked on
 * entry, but reading the body can outlast that, so the write checks again.
 */
function persistPeerIdentityIfAllowed(
	store: MemoryStore,
	body: Record<string, unknown>,
	readConfig: typeof readCoordinatorSyncConfig,
) {
	return runViewerActorMutation(store, () =>
		canChangeRecipientAccess(readConfig)
			? persistPeerIdentityMutation(store, body)
			: { ...ACCESS_CHANGE_REFUSAL, status: 403 as const },
	);
}

const BINDING_COMMIT_HTTP_STATUS: Partial<Record<string, 400 | 404 | 409>> = {
	invalid: 400,
	not_found: 404,
	stale: 409,
	conflict: 409,
};

/**
 * Commits reviewed device bindings, or returns null when this device may no longer
 * change access. The gate checked on entry, but the publication lock and the
 * inventory read can outlast that, so the write transaction checks again.
 */
function commitBindingsIfAllowed(
	store: MemoryStore,
	inventory: DeviceIdentityInventoryInput,
	request: DeviceIdentityBindingCommitRequestV1,
	readConfig: typeof readCoordinatorSyncConfig,
) {
	return store.db
		.transaction(() =>
			canChangeRecipientAccess(readConfig)
				? commitDeviceIdentityBindings(
						store.db,
						{ localActorId: store.actorId, localDeviceId: store.deviceId },
						inventory,
						request,
					)
				: null,
		)
		.immediate();
}

/** Adds a person. People belong to coordinator setups, so this needs the admin device. */
async function createActorRoute(
	c: Context,
	store: MemoryStore,
	readConfig: typeof readCoordinatorSyncConfig,
) {
	ensureLocalActorRecord(store);
	let body: Record<string, unknown>;
	try {
		body = await c.req.json<Record<string, unknown>>();
	} catch {
		return c.json({ error: "invalid json" }, 400);
	}
	const rawDisplayName = String(body.display_name ?? "");
	if (!rawDisplayName.trim()) return c.json({ error: "display_name required" }, 400);
	let displayName: string;
	try {
		displayName = normalizeHumanPresentationName(rawDisplayName, "display_name");
	} catch (error) {
		return c.json({ error: error instanceof Error ? error.message : "display_name_invalid" }, 400);
	}
	const now = new Date().toISOString();
	const actor = {
		actor_id: randomUUID(),
		display_name: displayName,
		is_local: 0,
		status: "active",
		merged_into_actor_id: null,
		created_at: now,
		updated_at: now,
	};
	// The gate checked on entry, but reading the body can outlast that.
	const written = store.db
		.transaction(() => {
			if (!canChangeRecipientAccess(readConfig)) return false;
			drizzle(store.db, { schema }).insert(schema.actors).values(actor).run();
			return true;
		})
		.immediate();
	return written ? c.json(actor) : c.json(ACCESS_CHANGE_REFUSAL, 403);
}

/** Renames a person, which needs the admin device like other changes to people. */
async function renameActorRoute(
	c: Context,
	store: MemoryStore,
	readConfig: typeof readCoordinatorSyncConfig,
) {
	ensureLocalActorRecord(store);
	let body: Record<string, unknown>;
	try {
		body = await c.req.json<Record<string, unknown>>();
	} catch {
		return c.json({ error: "invalid json" }, 400);
	}
	const actorId = String(body.actor_id ?? "").trim();
	if (!actorId) return c.json({ error: "actor_id required" }, 400);
	let displayName: string;
	try {
		displayName = normalizeHumanPresentationName(String(body.display_name ?? ""), "display_name");
	} catch (error) {
		return c.json({ error: error instanceof Error ? error.message : "display_name_invalid" }, 400);
	}
	const d = drizzle(store.db, { schema });
	const updatedAt = new Date().toISOString();
	// The gate checked on entry, but reading the body can outlast that.
	const result = store.db
		.transaction(() => {
			if (!canChangeRecipientAccess(readConfig)) return "refused" as const;
			const actor = d.select().from(schema.actors).where(eq(schema.actors.actor_id, actorId)).get();
			if (!actor) return null;
			d.update(schema.actors)
				.set({ display_name: displayName, updated_at: updatedAt })
				.where(eq(schema.actors.actor_id, actorId))
				.run();
			return actor;
		})
		.immediate();
	if (result === "refused") return c.json(ACCESS_CHANGE_REFUSAL, 403);
	if (!result) return c.json({ error: "actor not found" }, 404);
	return c.json({ ...result, display_name: displayName, updated_at: updatedAt });
}

/**
 * Runs the recipient-policy migration, or returns null when this device may no
 * longer change access. A dry run writes nothing, so any device may run one. The
 * gate checked on entry, but reading the body can outlast that, so a migration
 * that writes checks again inside its transaction.
 */
function migrateIfAllowed(
	store: MemoryStore,
	dryRun: boolean,
	readConfig: typeof readCoordinatorSyncConfig,
) {
	const migrate = () =>
		migrateRecipientPolicyIntent(
			store.db,
			{ localActorId: store.actorId, localDeviceId: store.deviceId },
			{ dryRun },
		);
	if (dryRun) return migrate();
	return store.db
		.transaction(() => (canChangeRecipientAccess(readConfig) ? migrate() : null))
		.immediate();
}

function createActorMutationPreflightRoutes(getStore: StoreFactory) {
	const app = new Hono();
	const preflight = async (c: Context, next: () => Promise<void>) => {
		if (!ensureLocalActorRecord(getStore())) {
			return c.json({ error: "device_adoption_actor_conflict" }, 409);
		}
		await next();
	};
	app.post("/api/sync/peers/identity", preflight);
	app.post("/api/sync/actors/merge", preflight);
	return app;
}

/** Creates an older connection-only invitation through the configured coordinator. */
async function createCoordinatorInviteRoute(c: Context) {
	let body: Record<string, unknown>;
	try {
		body = await c.req.json<Record<string, unknown>>();
	} catch {
		return c.json({ error: "invalid json" }, 400);
	}
	const groupId = String(body.group_id ?? "").trim();
	const coordinatorUrl = body.coordinator_url == null ? null : String(body.coordinator_url ?? "");
	const policy = String(body.policy ?? "auto_admit").trim();
	const ttlHours = parseInviteTtlHours(body.ttl_hours);
	if (!groupId) return c.json({ error: "group_id required" }, 400);
	if (body.coordinator_url != null && typeof body.coordinator_url !== "string") {
		return c.json({ error: "coordinator_url must be string" }, 400);
	}
	if (!["auto_admit", "approval_required"].includes(policy)) {
		return c.json({ error: "policy must be auto_admit or approval_required" }, 400);
	}
	if (ttlHours == null) return c.json({ error: "ttl_hours must be an integer >= 1" }, 400);
	const config = readCoordinatorSyncConfig();
	const unavailable = coordinatorAdminUnavailable(coordinatorAdminStatusPayload(config));
	if (unavailable) return c.json(unavailable.body, unavailable.httpStatus);
	try {
		const result = await coordinatorCreateInviteAction({
			groupId,
			coordinatorUrl,
			policy,
			ttlHours,
			createdBy: null,
			remoteUrl: config.syncCoordinatorUrl || null,
			adminSecret: config.syncCoordinatorAdminSecret || null,
		});
		return c.json(result);
	} catch (error) {
		return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
	}
}

async function revokeBootstrapGrantRoute(c: Context) {
	let body: Record<string, unknown>;
	try {
		body = await c.req.json<Record<string, unknown>>();
	} catch {
		return c.json({ error: "invalid json" }, 400);
	}
	const grantId = String(body.grant_id ?? "").trim();
	if (!grantId) return c.json({ error: "grant_id_required" }, 400);
	const config = readCoordinatorSyncConfig();
	const unavailable = coordinatorAdminUnavailable(coordinatorAdminStatusPayload(config));
	if (unavailable) return c.json(unavailable.body, unavailable.httpStatus);
	try {
		const ok = await coordinatorRevokeBootstrapGrantAction({
			grantId,
			remoteUrl: config.syncCoordinatorUrl || null,
			adminSecret: config.syncCoordinatorAdminSecret || null,
		});
		if (!ok) return c.json({ error: "grant_not_found" }, 404);
		return c.json({ ok: true, grant_id: grantId });
	} catch (error) {
		const message = error instanceof Error ? error.message : "unknown";
		return c.json({ error: message }, 500);
	}
}

/** Only `false` or `0` prunes, so clients that omit the parameter keep the full list. */
function sharingDomainSettingsRoute(c: Context, store: MemoryStore) {
	const includeProjects = c.req.query("include_projects") !== "false";
	const limit = Math.max(1, queryInt(c.req.query("limit"), 250));
	return c.json({
		scopes: listSharingDomainSettingsScopes(store.db),
		mappings: listProjectScopeSettingsMappings(store.db),
		projects: includeProjects ? listProjectScopeCandidates(store.db, { limit }) : [],
		local_default_scope_id: LOCAL_DEFAULT_SCOPE_ID,
	});
}

function includeEmptyProjectsParam(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized !== "false" && normalized !== "0";
}

type ProjectReaders = ReturnType<typeof createProjectReaders>;
type ProjectInventoryReader = ProjectReaders["readInventory"];
const PROJECT_INVENTORY_UNAVAILABLE = { error: "project_inventory_unavailable" };

async function projectScopeInventoryRoute(
	c: Context,
	store: MemoryStore,
	readInventory: ProjectInventoryReader,
) {
	const signal = c.req.raw.signal;
	const result = await readInventory(
		store,
		{
			filters: {
				identitySource: c.req.query("identity_source"),
				includeEmpty: includeEmptyProjectsParam(c.req.query("include_empty")),
				limit: Math.max(1, queryInt(c.req.query("limit"), 50)),
				offset: Math.max(0, queryInt(c.req.query("offset"), 0)),
				query: c.req.query("q"),
				scopeId: c.req.query("scope_id"),
				status: c.req.query("status"),
			},
		},
		signal,
	);
	if (!result?.listing) return c.json(PROJECT_INVENTORY_UNAVAILABLE, 503);
	const { inventory, repositoryIdentitySnapshot } = result.listing;
	const operations = await shareOperationReadModels(store, undefined, false);
	const sharingByProject = projectSharingByRepository(
		store,
		operations,
		repositoryIdentitySnapshot,
	);
	const payload = serializeProjectScopeInventory(store, inventory, sharingByProject);
	if (signal.aborted || !result.isCurrent()) return c.json(PROJECT_INVENTORY_UNAVAILABLE, 503);
	return c.json(payload);
}

async function recipientPolicyReviewRoute(
	c: Context,
	store: MemoryStore,
	readReview: ProjectReaders["readRecipientPolicyReview"],
) {
	ensureLocalActorRecord(store);
	const signal = c.req.raw.signal;
	const review = await readReview(store, signal);
	if (!review || signal.aborted || !review.isCurrent()) {
		return c.json({ error: "recipient_policy_review_unavailable" }, 503);
	}
	return c.json(review.value);
}

function registerProjectReadRoutes(app: Hono, getStore: StoreFactory) {
	const { readInventory, readRecipientPolicyReview } = createProjectReaders();
	app.get("/api/sync/projects", (c) => projectScopeInventoryRoute(c, getStore(), readInventory));
	app.get("/api/sync/recipient-policy/v1/review", (c) =>
		recipientPolicyReviewRoute(c, getStore(), readRecipientPolicyReview),
	);
}

/**
 * Changing who receives a Project takes effect only through the reconciler on a
 * ready device that holds the coordinator admin secret (ADR 0007 Decision 4), so
 * other devices must not save those changes.
 */
const ACCESS_CHANGE_REFUSAL = { error: "access_change_needs_admin_device" } as const;

/**
 * Records review decisions, or returns null when this device may no longer change
 * access. The gate checked on entry, but reading the body can outlast that, so the
 * write transaction checks again.
 */
function resolveReviewIfAllowed(
	store: MemoryStore,
	readConfig: typeof readCoordinatorSyncConfig,
	request: RecipientPolicyReviewResolveRequestV1,
): ReturnType<typeof resolveRecipientPolicyReview> | null;
function resolveReviewIfAllowed(
	store: MemoryStore,
	readConfig: typeof readCoordinatorSyncConfig,
	request: RecipientPolicyReviewResolveRequestV1[],
): ReturnType<typeof resolveRecipientPolicyReviewBulk> | null;
function resolveReviewIfAllowed(
	store: MemoryStore,
	readConfig: typeof readCoordinatorSyncConfig,
	request: RecipientPolicyReviewResolveRequestV1 | RecipientPolicyReviewResolveRequestV1[],
) {
	// Inside the resolver's own write, so its answer to a busy lock is kept: the
	// authority check first, then the local person repair, only once allowed.
	const context = {
		localActorId: store.actorId,
		localDeviceId: store.deviceId,
		beforeResolve: () => {
			if (!canChangeRecipientAccess(readConfig)) throw new Error(ACCESS_CHANGE_REFUSAL.error);
			requireLocalActorRecord(store);
		},
	};
	try {
		return Array.isArray(request)
			? resolveRecipientPolicyReviewBulk(store.db, context, request)
			: resolveRecipientPolicyReview(store.db, context, request);
	} catch (error) {
		if (error instanceof Error && error.message === ACCESS_CHANGE_REFUSAL.error) return null;
		throw error;
	}
}

/**
 * Commits recipient edges, refusing inside the write transaction when this device
 * may no longer change access. The gate checked on entry; the body and the Team
 * queues can outlast that.
 */
/** Refuses a recipient for a Project that could never get a boundary in this device's group. */
function recipientAdditionRefusal(
	store: MemoryStore,
	readConfig: typeof readCoordinatorSyncConfig,
): (canonicalProjectIdentity: string) => string | null {
	// Every configured group is checked, so a device that manages several still validates.
	return (canonicalProjectIdentity) =>
		recipientPolicyBoundaryRefusal(store.db, {
			canonicalProjectIdentity,
			groupIds: readConfig().syncCoordinatorGroups,
		});
}

function previewEdgesForAddition(
	store: MemoryStore,
	body: unknown,
	readConfig: typeof readCoordinatorSyncConfig,
) {
	return previewRecipientPolicyEdges(store.db, body, {
		refuseAddition: recipientAdditionRefusal(store, readConfig),
	});
}

function commitEdgesIfAllowed(
	store: MemoryStore,
	request: unknown,
	readConfig: typeof readCoordinatorSyncConfig,
) {
	return commitRecipientPolicyEdges(store.db, request, {
		stillAllowed: () => canChangeRecipientAccess(readConfig),
		refuseAddition: recipientAdditionRefusal(store, readConfig),
	});
}

const ADDITION_REFUSAL_CODES = new Set([
	RECIPIENT_POLICY_BOUNDARY_ASSIGNED_ELSEWHERE,
	RECIPIENT_POLICY_GROUP_SELECTION_REQUIRED,
	RECIPIENT_POLICY_PROJECT_IDENTITY_LOCAL,
	RECIPIENT_POLICY_PROJECT_MAPPING_CONFLICT,
]);

const EDGE_COMMIT_HTTP_STATUS: Partial<Record<string, 400 | 404 | 409>> = {
	invalid: 400,
	not_found: 404,
	stale: 409,
	conflict: 409,
};

function edgeCommitResponse(c: Context, result: ReturnType<typeof commitRecipientPolicyEdges>) {
	if (result.errorCode === ACCESS_CHANGE_REFUSAL.error) return c.json(ACCESS_CHANGE_REFUSAL, 403);
	// A refused addition reads like a refused review, so the Viewer explains it the same way.
	if (result.errorCode && ADDITION_REFUSAL_CODES.has(result.errorCode)) {
		return c.json({ error: result.errorCode }, 409);
	}
	return c.json(result, EDGE_COMMIT_HTTP_STATUS[result.status] ?? 200);
}

/** A write that found this device no longer the admin device answers like the gate. */
function accessRefusalOr(c: Context, message: string, status: 400 | 404) {
	if (message === ACCESS_CHANGE_REFUSAL.error) return c.json(ACCESS_CHANGE_REFUSAL, 403);
	return c.json({ error: message }, status);
}

/** A mapping change refused for this device's identity, its guardrails, or its authority. */
function mappingChangeError(c: Context, error: unknown) {
	if (error instanceof DeviceIdentityUnavailableError) {
		return c.json({ error: error.code, message: DEVICE_IDENTITY_UNAVAILABLE[error.code] }, 409);
	}
	if (error instanceof MappingGuardrailsChangedError) {
		return c.json(mappingGuardrailChallenge(error.warnings, error.missing), 409);
	}
	return accessRefusalOr(c, error instanceof Error ? error.message : String(error), 400);
}

function canChangeRecipientAccess(readConfig: typeof readCoordinatorSyncConfig): boolean {
	try {
		return isCoordinatorAdminDevice(readConfig());
	} catch {
		return false;
	}
}

/** Project names from a request body, or null when the body has no list there. */
function projectNameList(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	return value
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim())
		.filter(Boolean);
}

/** The filters a scope save asks for. Inheriting means the pairing has none of its own. */
function requestedPeerProjectFilters(body: Record<string, unknown>) {
	if (body.inherit_global) return { include: null, exclude: null };
	return {
		include: projectNameList(body.include) ?? [],
		exclude: projectNameList(body.exclude) ?? [],
	};
}

function peerProjectFilterRow(store: MemoryStore, peerDeviceId: string) {
	return store.db
		.prepare(
			"SELECT projects_include_json, projects_exclude_json FROM sync_peers WHERE peer_device_id = ? LIMIT 1",
		)
		.get(peerDeviceId) as Record<string, unknown> | undefined;
}

/**
 * Saves a pairing's Project filters. Sending a pairing more than it gets now
 * changes another device's access, so a device that may not widen is refused,
 * inside the write, when the new filters would do that.
 */
function savePeerProjectScope(
	getStore: StoreFactory,
	readConfig: typeof readCoordinatorSyncConfig,
) {
	return async (c: Context) => {
		const store = getStore();
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json" }, 400);
		}
		const peerDeviceId = String(body.peer_device_id ?? "").trim();
		if (!peerDeviceId) return c.json({ error: "peer_device_id required" }, 400);
		if (!peerProjectFilterRow(store, peerDeviceId)) return c.json({ error: "peer not found" }, 404);
		const saved = setPeerProjectFilterChecked(store.db, peerDeviceId, {
			...requestedPeerProjectFilters(body),
			readConfig,
		});
		if (saved === "needs_admin_device") {
			return c.json({ error: "access_change_needs_admin_device" }, 403);
		}
		const row = peerProjectFilterRow(store, peerDeviceId);
		if (!row) return c.json({ error: "peer not found" }, 404);
		return c.json({
			ok: true,
			project_scope: currentProjectScope(row, readPeerProjectFilters(store, peerDeviceId)),
		});
	};
}

/** Whether a new pairing's own filters, stored as JSON lists, are refused on this device. */
function newPairingFiltersRefused(
	store: MemoryStore,
	own: { include: string | null; exclude: string | null },
	peerDeviceId: string,
): boolean {
	return newPairingFiltersNeedAdmin(store.db, {
		peerDeviceId,
		include: own.include === null ? null : parseJsonList(own.include),
		exclude: own.exclude === null ? null : parseJsonList(own.exclude),
	});
}

const NEW_PAIRING_FILTERS_REFUSED = {
	ok: false as const,
	status: 403,
	error: "access_change_needs_admin_device",
	detail:
		"These filters would make this pairing receive more Projects. Only an administrator's device can do that.",
};

function pairingCreationError(reason: "exists" | "needs_admin_device") {
	if (reason === "needs_admin_device") return NEW_PAIRING_FILTERS_REFUSED;
	return {
		ok: false as const,
		status: 409,
		error: "peer_conflict",
		detail: "The pairing changed while it was being accepted. Review it again.",
	};
}

/**
 * The filters a newly discovered pairing starts with. The group's template
 * applies when auto_seed_scope is on. A per-field override falls back to the
 * template when it is undefined, so passing only `projects_include` does not
 * wipe the template's exclude list. An existing pairing is never seeded again.
 */
function newPairingScopeSeed(
	store: MemoryStore,
	input: {
		coordinatorUrl: string | null;
		groupId: string;
		override?: { projects_include?: string[] | null; projects_exclude?: string[] | null };
	},
): { include: string | null; exclude: string | null } {
	const prefs = input.coordinatorUrl
		? getCoordinatorGroupPreference(store.db, input.coordinatorUrl, input.groupId)
		: null;
	const template = prefs?.auto_seed_scope ? prefs : null;
	const include =
		input.override?.projects_include === undefined
			? (template?.projects_include ?? null)
			: input.override.projects_include;
	const exclude =
		input.override?.projects_exclude === undefined
			? (template?.projects_exclude ?? null)
			: input.override.projects_exclude;
	return {
		include: include ? JSON.stringify(include) : null,
		exclude: exclude ? JSON.stringify(exclude) : null,
	};
}

/** A manual pairing's own filter list as the enroll route stores it: null when absent or empty. */
function manualPairingFilterList(value: unknown): string | null {
	if (!Array.isArray(value)) return null;
	const cleaned = value.map((item) => String(item ?? "").trim()).filter((item) => item.length > 0);
	return cleaned.length === 0 ? null : JSON.stringify(cleaned);
}

/** The duplicate check, retained-filter check, and insert share one write lock. */
function storeNewPairing(
	store: MemoryStore,
	row: typeof schema.syncPeers.$inferInsert,
): "saved" | "exists" | "needs_admin_device" {
	return store.db
		.transaction(() => {
			if (peerProjectFilterRow(store, row.peer_device_id)) return "exists" as const;
			const own = {
				include: row.projects_include_json ?? null,
				exclude: row.projects_exclude_json ?? null,
			};
			if (newPairingFiltersRefused(store, own, row.peer_device_id)) {
				return "needs_admin_device" as const;
			}
			drizzle(store.db, { schema }).insert(schema.syncPeers).values(row).run();
			return "saved" as const;
		})
		.immediate();
}

function manualPairingAddresses(body: Record<string, unknown>): string[] {
	const addresses = Array.isArray(body.peer_addresses) ? body.peer_addresses : [];
	return addresses.map((item) => String(item ?? "").trim()).filter(Boolean);
}

function manualPairingRow(body: Record<string, unknown>) {
	const publicKey = String(body.peer_public_key ?? "").trim();
	const fingerprint = String(body.fingerprint ?? "").trim() || fingerprintPublicKey(publicKey);
	const now = new Date().toISOString();
	return {
		peer_device_id: String(body.peer_device_id ?? "").trim(),
		name: String(body.name ?? "").trim() || null,
		public_key: publicKey,
		pinned_fingerprint: fingerprint,
		addresses_json: JSON.stringify(mergeAddresses([], manualPairingAddresses(body))),
		projects_include_json: manualPairingFilterList(body.projects_include),
		projects_exclude_json: manualPairingFilterList(body.projects_exclude),
		created_at: now,
		last_seen_at: now,
		discovered_via_coordinator_id: null,
		discovered_via_group_id: null,
	};
}

function acceptManualPairing(
	c: Context,
	store: MemoryStore,
	body: Record<string, unknown>,
): Response {
	const row = manualPairingRow(body);
	if (!row.peer_device_id || !row.public_key) {
		return c.json({ error: "peer_device_id_and_public_key_required" }, 400);
	}
	if (fingerprintPublicKey(row.public_key) !== row.pinned_fingerprint) {
		return c.json({ error: "fingerprint_mismatch" }, 400);
	}
	const withPath = firstPeerAddressWithPath(manualPairingAddresses(body));
	if (withPath)
		return c.json({ error: "address_has_path", message: peerAddressPathMessage(withPath) }, 400);
	let created: ReturnType<typeof storeNewPairing>;
	try {
		created = storeNewPairing(store, row);
	} catch (error) {
		const message = error instanceof Error ? error.message.toLowerCase() : "";
		if (!message.includes("unique") && !message.includes("primary key")) throw error;
		created = "exists";
	}
	if (created === "needs_admin_device") {
		return c.json({ error: "access_change_needs_admin_device" }, 403);
	}
	if (created === "exists") {
		return c.json({ error: "peer_exists", detail: "Peer is already enrolled." }, 409);
	}
	return c.json({
		ok: true,
		peer_device_id: row.peer_device_id,
		created: true,
		updated: false,
		name: row.name,
		group_id: null,
	});
}

interface PeerEnrollmentRequest {
	body: Record<string, unknown>;
	groupId: string;
	mode: "manual" | "discovered";
	scopeOverride: AcceptDiscoveredPeerOptions["scopeOverride"];
}

/** Undefined inherits the template. Null or an empty list explicitly clears it. */
function enrollmentFilterOverride(value: unknown): string[] | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (!Array.isArray(value)) return undefined;
	const values = value.map((item) => String(item ?? "").trim()).filter(Boolean);
	return values.length === 0 ? null : values;
}

async function parsePeerEnrollment(c: Context): Promise<PeerEnrollmentRequest | Response> {
	const groupId = String(c.req.param("group_id") ?? "").trim();
	if (!groupId) return c.json({ error: "group_id required" }, 400);
	let body: Record<string, unknown>;
	try {
		body = await c.req.json<Record<string, unknown>>();
	} catch {
		return c.json({ error: "invalid_json" }, 400);
	}
	const mode = String(body.mode ?? "")
		.trim()
		.toLowerCase();
	if (mode && mode !== "manual" && mode !== "discovered") {
		return c.json(
			{ error: "invalid_mode", detail: `mode must be 'discovered' or 'manual', got ${mode}` },
			400,
		);
	}
	const include = enrollmentFilterOverride(body.projects_include);
	const exclude = enrollmentFilterOverride(body.projects_exclude);
	const scopeOverride =
		include === undefined && exclude === undefined
			? undefined
			: { projects_include: include, projects_exclude: exclude };
	return { body, groupId, mode: mode === "manual" ? "manual" : "discovered", scopeOverride };
}

async function acceptDiscoveredEnrollment(
	c: Context,
	store: MemoryStore,
	request: PeerEnrollmentRequest,
): Promise<Response> {
	const { body } = request;
	const peerDeviceId = String(body.peer_device_id ?? body.discovered_device_id ?? "").trim();
	const fingerprint = String(body.fingerprint ?? "").trim();
	if (!peerDeviceId || !fingerprint) {
		return c.json({ error: "peer_device_id_and_fingerprint_required" }, 400);
	}
	try {
		const result = await acceptDiscoveredPeer(store, {
			peerDeviceId,
			fingerprint,
			expectedGroupId: request.groupId,
			scopeOverride: request.scopeOverride,
		});
		if (result.ok) return c.json(result);
		return c.json(
			{
				error: result.error,
				detail: result.detail,
				...(result.reason ? { reason: result.reason } : {}),
			},
			result.status as 400 | 403 | 404 | 409,
		);
	} catch (error) {
		return c.json(
			{
				error: "coordinator_lookup_failed",
				detail: error instanceof Error ? error.message : String(error),
			},
			502,
		);
	}
}

function peerEnrollmentHandler(getStore: StoreFactory) {
	return async (c: Context): Promise<Response> => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		const request = await parsePeerEnrollment(c);
		if (request instanceof Response) return request;
		const store = getStore();
		if (request.mode === "manual") return acceptManualPairing(c, store, request.body);
		// Discovery contacts the coordinator. Manual pairing remains local.
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		return acceptDiscoveredEnrollment(c, store, request);
	};
}

/**
 * The gate's config reader, set while a mapping save or delete that passed the
 * gate is handled. The body, the publication lock and another save can all land
 * between the gate and the write, so the write checks again inside its
 * transaction: a device that is no longer the admin device may still only narrow.
 */
const mappingWriteAuthority = new AsyncLocalStorage<typeof readCoordinatorSyncConfig>();

function requireNarrowingWhenGated(
	store: MemoryStore,
	inputs: UpsertProjectScopeMappingInput[],
): void {
	const readConfig = mappingWriteAuthority.getStore();
	if (!readConfig || canChangeRecipientAccess(readConfig)) return;
	if (!projectScopeMappingSavesOnlyNarrow(store.db, inputs)) {
		throw new Error("access_change_needs_admin_device");
	}
}

/** Removing a mapping can expose a broader one, so only the admin device may. */
function requireAdminWhenGated(): void {
	const readConfig = mappingWriteAuthority.getStore();
	if (readConfig && !canChangeRecipientAccess(readConfig)) {
		throw new Error("access_change_needs_admin_device");
	}
}

async function isDryRunMigration(c: Context): Promise<boolean> {
	const body = await parseViewerJsonBody(c, { allowEmpty: true });
	return body?.dryRun === true;
}

/**
 * Reads a mapping save the way its own route does, so a request can't show the
 * gate one shape and the route another. Malformed input passes through to the
 * route, which rejects it.
 */
async function mappingSaveOnlyNarrows(
	c: Context,
	store: MemoryStore,
	parse: (body: Record<string, unknown>) => UpsertProjectScopeMappingInput[],
): Promise<boolean> {
	const body = await parseViewerJsonBody(c);
	if (!body) return true;
	let inputs: UpsertProjectScopeMappingInput[];
	try {
		inputs = parse(body);
	} catch {
		return true;
	}
	return projectScopeMappingSavesOnlyNarrow(store.db, inputs);
}

/**
 * Refuses saves that change who receives a Project before they reach their route
 * handlers: recipient changes, moving a Project into a shared setup, and removing
 * a Project's mapping (which can expose a broader shared mapping). Register it on
 * the app before the sync routes are mounted.
 */
export function installRecipientAccessChangeGate(
	app: Hono,
	getStore: () => MemoryStore,
	readConfig: typeof readCoordinatorSyncConfig = readCoordinatorSyncConfig,
): void {
	const refuse = (c: Context) => c.json(ACCESS_CHANGE_REFUSAL, 403);
	const allowed = () => canChangeRecipientAccess(readConfig);
	// Each of these saves a choice of who receives a Project: recipient edges, review
	// decisions and the migration that materializes them, moving held-back memories
	// into a shared scope, merging or removing a person, which moves or ends their
	// devices' access, and assigning a device to a person, which changes the Projects
	// it receives. Adding and renaming people need the same device, because people
	// belong to coordinator setups. Every change to a person or a device's person
	// checks again inside its write.
	for (const path of [
		"/api/sync/recipient-policy/v1/edges/commit",
		"/api/sync/recipient-policy/v1/device-bindings/commit",
		"/api/sync/peers/identity",
		"/api/sync/actors",
		"/api/sync/actors/rename",
		"/api/sync/actors/merge",
		"/api/sync/actors/deactivate",
		"/api/sync/recipient-policy/v1/review/resolve",
		"/api/sync/recipient-policy/v1/review/resolve-bulk",
		"/api/sync/legacy-shared-review/reassign",
	]) {
		app.post(path, async (c, next) => (allowed() ? next() : refuse(c)));
	}
	// A dry run writes nothing, so any device may preview the migration.
	app.post("/api/sync/recipient-policy/v1/migrate", async (c, next) =>
		allowed() || (await isDryRunMigration(c)) ? next() : refuse(c),
	);
	const mappingRoutes = [
		[
			"/api/sync/sharing-domains/project-mappings",
			(body: Record<string, unknown>) => [parseViewerProjectMappingInput(body)],
		],
		["/api/sync/sharing-domains/project-mappings/bulk", parseViewerProjectMappingInputs],
	] as const;
	for (const [path, parse] of mappingRoutes) {
		app.put(path, async (c, next) => {
			if (!allowed() && !(await mappingSaveOnlyNarrows(c, getStore(), parse))) return refuse(c);
			return mappingWriteAuthority.run(readConfig, () => next());
		});
	}
	app.delete("/api/sync/sharing-domains/project-mappings/:id", async (c, next) =>
		allowed() ? mappingWriteAuthority.run(readConfig, () => next()) : refuse(c),
	);
}

/** With a coordinator, codemem can pair the devices again. Without one, nothing does. */
function unpairNotice(coordinatorConfigured: boolean): string {
	if (!coordinatorConfigured) return "Only this device's pairing was removed.";
	return "Only this device's pairing was removed. If both devices share a Team Project, codemem can pair them again automatically. To stop syncing on all your devices, use Remove device.";
}

function removeLocalPeerRoute(
	c: Context,
	getStore: StoreFactory,
	options: SyncRoutesOptions,
): Response {
	const store = getStore();
	const d = drizzle(store.db, { schema });
	const peerDeviceId = c.req.param("peer_device_id")?.trim();
	if (!peerDeviceId) return c.json({ error: "peer_device_id required" }, 400);
	const exists = d
		.select({ peer_device_id: schema.syncPeers.peer_device_id })
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.peer_device_id, peerDeviceId))
		.get();
	if (!exists) return c.json({ error: "peer not found" }, 404);
	// Unpairing never changes the device's Identity binding or Project recipients, on an
	// admin device or any other. Remove device is the route that does.
	const { binding } = removePeerFromThisDevice(store.db, {
		localDeviceId: store.deviceId,
		peerDeviceId,
	});
	return c.json({
		ok: true,
		binding,
		remove_from_projects: "needs_admin_device",
		notice: unpairNotice(
			Boolean(
				(options.readCoordinatorConfig ?? readCoordinatorSyncConfig)().syncCoordinatorUrl.trim(),
			),
		),
	});
}

export interface RecipientInvitationOutcome {
	httpStatus: 200 | 400 | 409;
	body: Record<string, unknown>;
}

function recipientInvitationTarget(
	store: MemoryStore,
	body: Record<string, unknown>,
	kind: RecipientInviteKind,
): string {
	const targetId =
		kind === "team_member"
			? optionalViewerStrictString(body, "policy_team_id")
			: optionalViewerStrictString(body, "target_identity_id");
	if (!targetId) throw new Error("recipient_invite_metadata_invalid");
	if (kind === "add_device" && targetId !== store.actorId) {
		throw new Error("invite_identity_conflict");
	}
	return targetId;
}

/**
 * Previews a Team or add-device invitation from this device: the Projects it
 * shares and the digest that `createRecipientInvitation` must be given. The
 * Viewer route and `codemem coordinator invitation create --review` share it.
 */
export function previewRecipientInvitation(
	store: MemoryStore,
	body: Record<string, unknown>,
): RecipientInvitationOutcome {
	try {
		const kind = recipientInviteKind(body.kind ?? body.invite_kind);
		const status = coordinatorAdminStatusPayload(readCoordinatorSyncConfig());
		const unavailable = recipientInviteCreationUnavailable(status, kind);
		if (unavailable) return unavailable;
		const targetId = recipientInvitationTarget(store, body, kind);
		const preview = recipientInviteOnboardingPreview(
			store,
			body,
			recipientInvitePreviewId(kind, targetId),
		);
		return { httpStatus: 200, body: { kind, preview } };
	} catch (error) {
		return {
			httpStatus: 400,
			body: { error: error instanceof Error ? error.message : "recipient_invite_invalid" },
		};
	}
}

/**
 * The group a recipient invitation goes through. A Team's first invitation
 * binds it on the coordinator, so a Team whose group is known goes only through
 * that group; anything else uses the requested or configured group.
 */
function recipientInvitationGroup(
	store: MemoryStore,
	input: {
		body: Record<string, unknown>;
		kind: RecipientInviteKind;
		targetId: string;
		config: ReturnType<typeof readCoordinatorSyncConfig>;
		status: ReturnType<typeof coordinatorAdminStatusPayload>;
	},
): string | null {
	const requestedGroupId = optionalViewerString(input.body, "group_id");
	const teamGroupId =
		input.kind === "team_member"
			? teamInvitationGroup(store.db, {
					teamId: input.targetId,
					coordinatorId: input.config.syncCoordinatorUrl,
					configuredGroupIds: input.config.syncCoordinatorGroups,
					requestedGroupId,
				})
			: null;
	return teamGroupId ?? resolveCoordinatorAdminGroup(requestedGroupId, input.status);
}

async function issueRecipientInvitation(
	store: MemoryStore,
	body: Record<string, unknown>,
	kind: RecipientInviteKind,
	targetId: string,
	preview: ReturnType<typeof recipientInviteOnboardingPreview>,
) {
	const config = readCoordinatorSyncConfig();
	const status = coordinatorAdminStatusPayload(config);
	const reviewedIntent = recipientInviteReviewedIntent(store, kind, targetId, preview);
	const reviewedPreviewDigest = await recipientReviewedIntentDigest(reviewedIntent);
	const groupId = recipientInvitationGroup(store, { body, kind, targetId, config, status });
	const ttlHours = parseInviteTtlHours(body.ttl_hours);
	if (!groupId) throw new Error("group_id_required");
	if (ttlHours == null) throw new Error("ttl_hours_invalid");
	// Initial owner enrollments intentionally remain Identity-unbound, so an explicitly
	// admin-configured owner selects admin issuance up front. Non-admin devices use the
	// signed Identity-bound endpoint; failures never fall back across this boundary.
	const useAdminIssuance = kind === "team_member" || status.has_admin_secret;
	if (useAdminIssuance) {
		return coordinatorCreateInviteAction({
			groupId,
			coordinatorUrl: config.syncCoordinatorUrl || null,
			policy: "auto_admit",
			ttlHours,
			createdBy: store.actorId,
			remoteUrl: config.syncCoordinatorUrl || null,
			adminSecret: config.syncCoordinatorAdminSecret || null,
			inviteKind: kind,
			policyTeamId: kind === "team_member" ? targetId : null,
			targetIdentityId: kind === "add_device" ? targetId : null,
			inviterDeviceId: kind === "add_device" ? preview.binding.deviceId : null,
			reviewedPreviewDigest,
			reviewedIntent,
		});
	}
	return coordinatorCreateAddDeviceInviteAction({
		groupId,
		coordinatorUrl: config.syncCoordinatorUrl || null,
		ttlHours,
		deviceId: preview.binding.deviceId,
		keysDir: syncKeysDir(),
		remoteUrl: config.syncCoordinatorUrl || null,
		reviewedPreviewDigest,
		reviewedIntent,
	});
}

/**
 * Creates a Team or add-device invitation once the caller passes the digest from
 * a current preview. These are the only invitations this device creates.
 */
export async function createRecipientInvitation(
	store: MemoryStore,
	body: Record<string, unknown>,
): Promise<RecipientInvitationOutcome> {
	try {
		const kind = recipientInviteKind(body.kind ?? body.invite_kind);
		const status = coordinatorAdminStatusPayload(readCoordinatorSyncConfig());
		const unavailable = recipientInviteCreationUnavailable(status, kind);
		if (unavailable) return unavailable;
		const targetId = recipientInvitationTarget(store, body, kind);
		const preview = recipientInviteOnboardingPreview(
			store,
			body,
			recipientInvitePreviewId(kind, targetId),
		);
		const reviewedDigest = optionalViewerStrictString(body, "reviewed_onboarding_digest");
		if (!reviewedDigest) throw new Error("reviewed_onboarding_digest_required");
		if (reviewedDigest !== preview.reviewedOnboardingDigest) {
			return { httpStatus: 409, body: { error: "reviewed_onboarding_stale", preview } };
		}
		const invite = await issueRecipientInvitation(store, body, kind, targetId, preview);
		return { httpStatus: 200, body: { ok: true, kind, preview, invite } };
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		if (code === "team_group_mismatch" || code === "team_link_conflict")
			return { httpStatus: 409, body: { error: code } };
		return {
			httpStatus: 400,
			body: { error: error instanceof Error ? error.message : "recipient_invite_failed" },
		};
	}
}

function registerViewerDeviceInventory(
	app: Hono,
	getStore: StoreFactory,
	readInput: (store: MemoryStore) => Promise<Parameters<typeof listDeviceIdentityInventory>[1]>,
	options: Pick<SyncRoutesOptions, "deviceLifecycleActions" | "readCoordinatorConfig">,
) {
	app.get("/api/sync/recipient-policy/v1/device-inventory", async (c) => {
		const store = getStore();
		ensureStableStoreIdentityForRead(store);
		const inventory = await readInventoryWithRejoinEvidence(
			store,
			await readInput(store),
			options.readCoordinatorConfig,
			c.req.raw.signal,
		);
		return c.json(
			options.deviceLifecycleActions ? { ...inventory, deviceLifecycleActions: true } : inventory,
		);
	});
}

export function syncRoutes(
	getStore: StoreFactory,
	getSyncRuntimeStatus?: () => SyncRuntimeStatus | null,
	options: SyncRoutesOptions = {},
) {
	const app = createActorMutationPreflightRoutes(getStore);
	app.post("/api/sync/invites/inspect", inspectPairingInvite);
	const readCoordinatorConfig = options.readCoordinatorConfig ?? readCoordinatorSyncConfig;
	const renameCoordinatorGroup = options.renameCoordinatorGroup ?? coordinatorRenameGroupAction;
	const loadCoordinatorEvidence =
		options.loadDeviceIdentityCoordinatorEvidence ??
		loadConfiguredDeviceIdentityCoordinatorEvidence;
	const currentCoordinatorEvidence = async (): Promise<DeviceIdentityCoordinatorEvidence> => {
		try {
			return await loadCoordinatorEvidence();
		} catch {
			return {
				availability: "unavailable",
				safeErrorCode: "coordinator_unavailable",
				enrollments: [],
			};
		}
	};
	const localInventoryInput = async (store: MemoryStore) => {
		let explicitDeviceName = "";
		try {
			explicitDeviceName = String(readCodememConfigFile().sync_device_name ?? "");
		} catch {
			explicitDeviceName = "";
		}
		return {
			localDeviceId: store.deviceId,
			localDisplayName: friendlyDeviceName({
				explicitName: explicitDeviceName,
				osName: hostname(),
				fallbackSeed: store.deviceId,
			}),
			coordinator: await currentCoordinatorEvidence(),
		};
	};

	registerViewerDeviceInventory(app, getStore, localInventoryInput, options);

	app.patch("/api/sync/recipient-policy/v1/teams/:teamId", async (c) => {
		const raw = await readBoundedRequestBytes(c.req.raw, 8_192);
		if (!raw) return c.json({ error: "team_name_invalid" as const }, 400);
		let body: Record<string, unknown>;
		try {
			const parsed = JSON.parse(raw.toString("utf8")) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return c.json({ error: "team_name_invalid" as const }, 400);
			}
			body = parsed as Record<string, unknown>;
		} catch {
			return c.json({ error: "team_name_invalid" as const }, 400);
		}
		if (
			Object.keys(body).length !== 2 ||
			!Object.hasOwn(body, "displayName") ||
			!Object.hasOwn(body, "expectedDisplayName") ||
			typeof body.displayName !== "string" ||
			typeof body.expectedDisplayName !== "string"
		) {
			return c.json({ error: "team_name_invalid" as const }, 400);
		}
		try {
			const store = getStore();
			const config = readCoordinatorConfig();
			const coordinatorId = config.syncCoordinatorUrl
				? buildBaseUrl(config.syncCoordinatorUrl)
				: null;
			const normalizedConfiguredCoordinatorId = coordinatorId
				? normalizedCoordinatorId(coordinatorId)
				: null;
			let configuredCoordinatorGroups: ReturnType<typeof legacyTeamCandidateGroupDescriptors> = [];
			if (coordinatorId) {
				try {
					// Scope-backed descriptors widen rename eligibility only when
					// linkedGroup() also proves exact completed-setup history.
					configuredCoordinatorGroups = legacyTeamCandidateGroupDescriptors(
						store,
						config.syncCoordinatorUrl,
						config.syncCoordinatorGroups,
					);
				} catch {
					// Bad coordinator evidence must not block a local-only rename.
					// Proven linked Teams still fail closed as team_link_stale.
					configuredCoordinatorGroups = [];
				}
			}
			const result = await renameRecipientPolicyTeam(store.db, {
				teamId: c.req.param("teamId"),
				displayName: body.displayName,
				expectedDisplayName: body.expectedDisplayName,
				configuredCoordinatorGroups,
				coordinatorIdsEquivalent: (left, right) => {
					const normalizedLeft = normalizedCoordinatorId(left);
					const normalizedRight = normalizedCoordinatorId(right);
					return normalizedLeft !== null && normalizedLeft === normalizedRight;
				},
				renameCoordinatorGroup: async (group, normalizedDisplayName) => {
					const normalizedLinkedCoordinatorId = normalizedCoordinatorId(group.coordinatorId);
					if (
						!config.syncCoordinatorUrl ||
						!config.syncCoordinatorAdminSecret ||
						!normalizedConfiguredCoordinatorId ||
						!normalizedLinkedCoordinatorId ||
						normalizedLinkedCoordinatorId !== normalizedConfiguredCoordinatorId
					) {
						return false;
					}
					const renamed = await renameCoordinatorGroup({
						groupId: group.groupId,
						displayName: normalizedDisplayName,
						remoteUrl: config.syncCoordinatorUrl,
						adminSecret: config.syncCoordinatorAdminSecret,
					});
					return (
						renamed?.group_id === group.groupId && renamed.display_name === normalizedDisplayName
					);
				},
			});
			try {
				options.onRecipientPolicyTeamRenamed?.();
			} catch {
				// Cache invalidation is best-effort after the authoritative rename commits.
			}
			return c.json(result);
		} catch (error) {
			if (!(error instanceof RecipientPolicyTeamRenameError)) {
				return c.json({ error: "team_rename_failed" as const }, 503);
			}
			const status =
				error.code === "team_name_invalid"
					? 400
					: error.code === "team_not_found"
						? 404
						: error.code === "team_coordinator_rename_failed" ||
								error.code === "team_local_rename_pending" ||
								error.code === "team_rename_failed"
							? 503
							: 409;
			return c.json({ error: error.code }, status);
		}
	});

	const parseDeviceBindingRequest = (
		value: unknown,
		commit: boolean,
	): DeviceIdentityBindingPreviewRequestV1 | DeviceIdentityBindingCommitRequestV1 | null => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return null;
		const body = value as Record<string, unknown>;
		const allowed = new Set(commit ? ["bindings", "reviewedInventoryDigest"] : ["bindings"]);
		if (Object.keys(body).some((key) => !allowed.has(key)) || !Array.isArray(body.bindings)) {
			return null;
		}
		const bindings = body.bindings.map((value) => {
			if (!value || typeof value !== "object" || Array.isArray(value)) return null;
			const binding = value as Record<string, unknown>;
			const bindingKeys = new Set(["deviceId", "targetIdentityId", "confirmed", "allowRebind"]);
			if (
				Object.keys(binding).some((key) => !bindingKeys.has(key)) ||
				typeof binding.deviceId !== "string" ||
				typeof binding.targetIdentityId !== "string" ||
				typeof binding.confirmed !== "boolean" ||
				(Object.hasOwn(binding, "allowRebind") && typeof binding.allowRebind !== "boolean")
			) {
				return null;
			}
			return {
				deviceId: binding.deviceId,
				targetIdentityId: binding.targetIdentityId,
				confirmed: binding.confirmed,
				...(typeof binding.allowRebind === "boolean" ? { allowRebind: binding.allowRebind } : {}),
			};
		});
		if (bindings.some((binding) => binding == null)) return null;
		if (commit && typeof body.reviewedInventoryDigest !== "string") return null;
		return {
			bindings: bindings as DeviceIdentityBindingPreviewRequestV1["bindings"],
			...(commit ? { reviewedInventoryDigest: body.reviewedInventoryDigest as string } : {}),
		};
	};

	app.post("/api/sync/recipient-policy/v1/device-bindings/preview", async (c) => {
		const body = parseDeviceBindingRequest(await parseViewerJsonBody(c), false);
		if (!body) return c.json({ error: "binding_request_invalid" }, 400);
		const store = getStore();
		try {
			ensureStableStoreIdentityForRead(store);
			const result = previewDeviceIdentityBindings(
				store.db,
				await localInventoryInput(store),
				body,
			);
			if (result.status === "invalid") return c.json(result, 400);
			if (result.status === "not_found") return c.json(result, 404);
			if (result.status === "conflict") return c.json(result, 409);
			return c.json(result);
		} catch (error) {
			if (isSqliteBusy(error)) {
				c.header("Retry-After", "1");
				return c.json({ error: "binding_preview_busy" }, 503);
			}
			return c.json({ error: "binding_preview_failed" }, 500);
		}
	});

	app.post("/api/sync/recipient-policy/v1/device-bindings/commit", async (c) => {
		const body = parseDeviceBindingRequest(await parseViewerJsonBody(c), true);
		if (!body || !("reviewedInventoryDigest" in body)) {
			return c.json({ error: "binding_request_invalid" }, 400);
		}
		const store = getStore();
		let releasePublicationMutation: (() => void) | undefined;
		try {
			releasePublicationMutation = await claimRecipientPolicyPublicationMutation(store.db);
			ensureStableStoreIdentity(store);
			const inventory = await localInventoryInput(store);
			const result = commitBindingsIfAllowed(store, inventory, body, readCoordinatorConfig);
			if (!result) return c.json(ACCESS_CHANGE_REFUSAL, 403);
			return c.json(result, BINDING_COMMIT_HTTP_STATUS[result.status] ?? 200);
		} catch (error) {
			if (isSqliteBusy(error)) {
				c.header("Retry-After", "1");
				return c.json({ error: "binding_commit_busy" }, 503);
			}
			return c.json({ error: "binding_commit_failed" }, 500);
		} finally {
			releasePublicationMutation?.();
		}
	});

	// GET /api/sync/status
	app.get("/api/sync/status", async (c) => {
		const loadDiagnosticKey = createPeerScopeDiagnosticKeyLoader();
		const response = await buildSyncStatusResponse({
			store: getStore(),
			...syncStatusQuery(c.req.query(), { adminReads: !networkAdminRefused(c) }),
			getSyncRuntimeStatus,
			operations: {
				cleanupDiagnostics,
				isRecentIso,
				legacySharedReviewSummary,
				listRecipientPolicyReconciliationStatus,
				mapPeerRow: (...args) => mapPeerRow(...args, loadDiagnosticKey),
				mapSyncAttemptRow,
				peerStatus,
				readViewerBinding,
				recentPeerOps,
				recentScopeRejectionsByPeer,
				redactCoordinatorStatus,
				redactSemanticIndexDiagnostics,
				summarizeMaintenanceJobs,
			},
		});
		return c.json(response);
	});

	// GET /api/sync/peers
	app.get("/api/sync/peers", (c) => {
		const store = getStore();
		{
			const showDiag = queryBool(c.req.query("includeDiagnostics"));
			const peers = readPeerScopeDiagnostics(store, showDiag);
			return c.json({ items: peers, redacted: !showDiag });
		}
	});

	// GET /api/sync/peers/:peer_device_id/scope-rejections
	//
	// Recent scope-rejection records produced by the inbound fail-closed gate.
	// Each row is metadata only — op id, entity ref, scope id, reason code,
	// timestamp. The rejection log never stores op payloads, so this endpoint
	// can never leak inbound payload contents regardless of diagnostics state.
	app.get("/api/sync/peers/:peer_device_id/scope-rejections", (c) => {
		const store = getStore();
		const peerDeviceId = String(c.req.param("peer_device_id") || "").trim();
		if (!peerDeviceId) return c.json({ error: "missing_peer_device_id" }, 400);
		const limit = queryInt(c.req.query("limit"), 100);
		if (limit <= 0) return c.json({ error: "invalid_limit" }, 400);
		const sinceMinutesRaw = queryInt(c.req.query("sinceMinutes"), 24 * 60);
		// Cap at ~10 years so a hostile or fat-fingered query cannot push the
		// computed timestamp past the Date range and turn toISOString() into
		// a 500. Anything older than 10 years is effectively "all rejections".
		const SINCE_MINUTES_MAX = 10 * 365 * 24 * 60;
		const sinceMinutes = Math.min(Math.max(sinceMinutesRaw, 0), SINCE_MINUTES_MAX);
		const sinceIso =
			sinceMinutes > 0 ? new Date(Date.now() - sinceMinutes * 60_000).toISOString() : undefined;
		const records = listInboundScopeRejections(store.db, {
			peerDeviceId,
			sinceIso,
			limit,
		});
		const summaries = summarizeInboundScopeRejections(store.db, {
			peerDeviceId,
			sinceIso,
		});
		const summary = summaries[0] ?? {
			peer_device_id: peerDeviceId,
			total: 0,
			by_reason: {},
			last_at: null,
		};
		return c.json({
			peer_device_id: peerDeviceId,
			summary,
			items: records,
		});
	});

	// GET /api/sync/actors
	app.get("/api/sync/actors", (c) => {
		const store = getStore();
		{
			ensureLocalActorRecord(store);
			const d = drizzle(store.db, { schema });
			const includeMerged = queryBool(c.req.query("includeMerged"));
			const query = d.select().from(schema.actors);
			const rows = includeMerged
				? query.orderBy(schema.actors.display_name).all()
				: query
						.where(and(ne(schema.actors.status, "merged"), ne(schema.actors.status, "deactivated")))
						.orderBy(schema.actors.display_name)
						.all();
			return c.json({ items: rows });
		}
	});

	// GET /api/sync/attempts
	app.get("/api/sync/attempts", (c) => {
		const store = getStore();
		{
			const d = drizzle(store.db, { schema });
			let limit = queryInt(c.req.query("limit"), 25);
			if (limit <= 0) return c.json({ error: "invalid_limit" }, 400);
			limit = Math.min(limit, 500);
			const rows = d
				.select({
					peer_device_id: schema.syncAttempts.peer_device_id,
					ok: schema.syncAttempts.ok,
					error: schema.syncAttempts.error,
					started_at: schema.syncAttempts.started_at,
					finished_at: schema.syncAttempts.finished_at,
					ops_in: schema.syncAttempts.ops_in,
					ops_out: schema.syncAttempts.ops_out,
					local_sync_capability: schema.syncAttempts.local_sync_capability,
					peer_sync_capability: schema.syncAttempts.peer_sync_capability,
					negotiated_sync_capability: schema.syncAttempts.negotiated_sync_capability,
				})
				.from(schema.syncAttempts)
				.orderBy(desc(schema.syncAttempts.finished_at))
				.limit(limit)
				.all();
			const showDiag = queryBool(c.req.query("includeDiagnostics"));
			const items = rows.map((row) => mapSyncAttemptRow(row, showDiag));
			return c.json({ items, redacted: !showDiag });
		}
	});

	// GET /api/sync/pairing — uses ensureDeviceIdentity from core (fix #5 context)
	//
	// The pairing payload is not redacted by the generic diagnostics toggle:
	// it is the actual command the user shares with their own other devices,
	// and the UI already hides it inside a "Show pairing command" disclosure
	// that they explicitly open. Redacting the payload here broke the
	// happy-path pairing flow because the UI had nothing to render as the
	// command when diagnostics were off.
	app.get("/api/sync/pairing", (c) => {
		const store = getStore();
		{
			const config = readCoordinatorSyncConfig();
			const d = drizzle(store.db, { schema });
			let deviceId: string | undefined;
			let publicKey: string | undefined;
			let fingerprint: string | undefined;

			try {
				const [id, fp] = ensureStableStoreDeviceIdentityWithFingerprint(store);
				deviceId = id;
				fingerprint = fp;
				const row = d
					.select({ public_key: schema.syncDevice.public_key })
					.from(schema.syncDevice)
					.where(eq(schema.syncDevice.device_id, id))
					.get();
				publicKey = row?.public_key ?? "";
			} catch {
				return c.json({ error: "device identity unavailable" }, 500);
			}

			if (!deviceId || !fingerprint) {
				return c.json({ error: "public key missing" }, 500);
			}

			return c.json(pairingPayloadBody({ deviceId, fingerprint, publicKey, config }));
		}
	});

	// ------------------------------------------------------------------
	// POST mutations
	// ------------------------------------------------------------------

	// POST /api/sync/peers/rename
	app.post("/api/sync/peers/rename", async (c) => {
		const store = getStore();
		{
			const d = drizzle(store.db, { schema });
			let body: Record<string, unknown>;
			try {
				body = await c.req.json<Record<string, unknown>>();
			} catch {
				return c.json({ error: "invalid json" }, 400);
			}
			const peerDeviceId = String(body.peer_device_id ?? "").trim();
			const rawName = String(body.name ?? "");
			if (!peerDeviceId) return c.json({ error: "peer_device_id required" }, 400);
			if (!rawName.trim()) return c.json({ error: "name required" }, 400);
			let name: string;
			try {
				name = normalizeHumanPresentationName(rawName, "name");
			} catch (error) {
				return c.json({ error: error instanceof Error ? error.message : "name_invalid" }, 400);
			}
			const exists = d
				.select({ peer_device_id: schema.syncPeers.peer_device_id })
				.from(schema.syncPeers)
				.where(eq(schema.syncPeers.peer_device_id, peerDeviceId))
				.get();
			if (!exists) return c.json({ error: "peer not found" }, 404);
			d.update(schema.syncPeers)
				.set({ name })
				.where(eq(schema.syncPeers.peer_device_id, peerDeviceId))
				.run();
			return c.json({ ok: true });
		}
	});

	app.post("/api/sync/run", manualSyncHandler(getStore, options));

	app.post("/api/sync/peers/scope", savePeerProjectScope(getStore, readCoordinatorConfig));

	app.get("/api/sync/sharing-domains/settings", (c) => sharingDomainSettingsRoute(c, getStore()));

	app.get("/api/sync/recipient-policy/v1/projection", (c) => {
		const store = getStore();
		return c.json(
			listLegacyRecipientPolicyProjections(store.db, {
				localActorId: store.actorId,
				localDeviceId: store.deviceId,
			}),
		);
	});

	app.route("/", deviceRenameRoutes(getStore)).get("/api/sync/recipient-policy/v1/intent", (c) => {
		const store = getStore();
		return c.json(listRecipientPolicyIntent(store.db));
	});

	app.get("/api/sync/recipient-policy/v1/reconciliation-status", (c) => {
		return c.json(listRecipientPolicyReconciliationStatus(getStore()));
	});

	app.post("/api/sync/recipient-policy/v1/edges/preview", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		try {
			return c.json(previewEdgesForAddition(store, body, readCoordinatorConfig));
		} catch (error) {
			if (error instanceof RecipientPolicyEdgeRequestError) {
				if (error.status === "not_found") {
					return c.json({ error: error.errorCode }, 404);
				}
				return c.json({ error: error.errorCode }, 400);
			}
			if (isSqliteBusy(error)) {
				c.header("Retry-After", "1");
				return c.json({ error: "edge_preview_busy" }, 503);
			}
			return c.json({ error: "edge_preview_failed" }, 500);
		}
	});

	app.post("/api/sync/recipient-policy/v1/edges/commit", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		try {
			const request = parseRecipientPolicyEdgeCommitRequest(body);
			// Acquire every affected Team queue in one stable order. Finish publication
			// uses the same Team boundary, so its reviewed snapshot cannot race a
			// successful user recipient commit.
			const teamIds = request
				? [
						...new Set(
							request.changes.flatMap((change) =>
								change.recipient.recipientKind === "team" ? [change.recipient.teamId] : [],
							),
						),
					].toSorted()
				: [];
			const commit = async (
				index: number,
			): Promise<ReturnType<typeof commitRecipientPolicyEdges>> => {
				const teamId = teamIds[index];
				if (!teamId) return commitEdgesIfAllowed(store, request ?? body, readCoordinatorConfig);
				return serializeRecipientPolicyTeamMutation(store.db, teamId, () => commit(index + 1));
			};
			return edgeCommitResponse(c, await commit(0));
		} catch (error) {
			if (isSqliteBusy(error)) {
				c.header("Retry-After", "1");
				return c.json({ error: "edge_commit_busy" }, 503);
			}
			return c.json(
				{
					version: 1,
					status: "conflict",
					reviewedPolicyDigest: "",
					errorCode: "edge_commit_conflict",
					outcomes: [],
					writeCount: 0,
					idempotent: false,
				},
				409,
			);
		}
	});

	app.post("/api/sync/recipient-policy/v1/invites/preview", async (c) => {
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "request_invalid" }, 400);
		const outcome = previewRecipientInvitation(getStore(), body);
		return c.json(outcome.body, outcome.httpStatus);
	});

	app.post("/api/sync/recipient-policy/v1/invites", async (c) => {
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "request_invalid" }, 400);
		const outcome = await createRecipientInvitation(getStore(), body);
		return c.json(outcome.body, outcome.httpStatus);
	});

	app.post("/api/sync/recipient-policy/v1/migrate", async (c) => {
		const store = getStore();
		const value = await parseViewerJsonBody(c);
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			return c.json({ error: "request_invalid" }, 400);
		}
		const body = value as Record<string, unknown>;
		if (
			Object.keys(body).some((key) => key !== "dryRun") ||
			(Object.hasOwn(body, "dryRun") && typeof body.dryRun !== "boolean")
		) {
			return c.json({ error: "request_invalid" }, 400);
		}
		try {
			const result = migrateIfAllowed(store, body.dryRun === true, readCoordinatorConfig);
			return result ? c.json(result) : c.json(ACCESS_CHANGE_REFUSAL, 403);
		} catch (error) {
			if (isSqliteBusy(error)) {
				c.header("Retry-After", "1");
				return c.json({ error: "migration_busy" }, 503);
			}
			return c.json({ error: "migration_failed" }, 500);
		}
	});

	const parseReviewRequest = (value: unknown): RecipientPolicyReviewResolveRequestV1 | null => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return null;
		const body = value as Record<string, unknown>;
		const allowedKeys = new Set(["reviewItemId", "sourceFingerprint", "decision", "decisionInput"]);
		if (
			Object.keys(body).some((key) => !allowedKeys.has(key)) ||
			typeof body.reviewItemId !== "string" ||
			typeof body.sourceFingerprint !== "string" ||
			typeof body.decision !== "string"
		) {
			return null;
		}
		return {
			reviewItemId: body.reviewItemId,
			sourceFingerprint: body.sourceFingerprint,
			decision: body.decision as RecipientPolicyReviewDecisionV1,
			...(Object.hasOwn(body, "decisionInput") ? { decisionInput: body.decisionInput } : {}),
		};
	};

	app.post("/api/sync/recipient-policy/v1/review/resolve", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		const request = parseReviewRequest(body);
		if (!request) return c.json({ error: "request_invalid" }, 400);
		const result = resolveReviewIfAllowed(store, readCoordinatorConfig, request);
		if (!result) return c.json(ACCESS_CHANGE_REFUSAL, 403);
		if (result.status === "stale" || result.status === "conflict") return c.json(result, 409);
		if (result.status === "not_found") return c.json(result, 404);
		if (result.status === "invalid") return c.json(result, 400);
		return c.json(result);
	});

	app.post("/api/sync/recipient-policy/v1/review/resolve-bulk", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		if (
			!body ||
			!Array.isArray(body.requests) ||
			body.requests.length === 0 ||
			body.requests.length > 100
		)
			return c.json({ error: "request_invalid" }, 400);
		const requests = body.requests.map(parseReviewRequest);
		if (requests.some((request) => request == null))
			return c.json({ error: "request_invalid" }, 400);
		const result = resolveReviewIfAllowed(
			store,
			readCoordinatorConfig,
			requests as RecipientPolicyReviewResolveRequestV1[],
		);
		if (!result) return c.json(ACCESS_CHANGE_REFUSAL, 403);
		return c.json(result, result.results.some((item) => item.status !== "applied") ? 207 : 200);
	});

	registerProjectReadRoutes(app, getStore);

	app.post("/api/sync/projects/reassign-project", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid json" }, 400);
		try {
			const workspaceIdentity = optionalViewerStrictString(body, "workspace_identity") ?? "";
			const project = optionalViewerStrictString(body, "project") ?? "";
			const result = reassignProjectInventoryForUser(store, { project, workspaceIdentity });
			return c.json({ ok: true, ...result });
		} catch (error) {
			return inventoryReassignmentFailure(c, error);
		}
	});

	app.post("/api/sync/projects/forget", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid json" }, 400);
		try {
			const workspaceIdentity = optionalViewerStrictString(body, "workspace_identity") ?? "";
			const confirmationToken = optionalViewerStrictString(body, "confirmation_token");
			const confirmed = body.confirmed === true;
			const result = forgetProjectInventoryLocalMemories(store, {
				confirmationToken,
				confirmed,
				workspaceIdentity,
			});
			if (!confirmed) {
				return c.json(
					{
						error: "project_forget_confirmation_required",
						preview: result,
					},
					409,
				);
			}
			return c.json({ ok: true, ...result });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return c.json({ error: message }, message.includes("not found") ? 404 : 400);
		}
	});

	app.post("/api/sync/project-invites/preview", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid_json" }, 400);
		try {
			assertProjectInviteBody(body, false);
			const createdAt = new Date().toISOString();
			const inviteExpiresAt = new Date(
				new Date(createdAt).getTime() + PROJECT_INVITE_TTL_HOURS * 3600 * 1000,
			).toISOString();
			const { plan } = projectInvitePlan(store, body, createdAt, inviteExpiresAt);
			return c.json(projectInvitePreview(store, plan));
		} catch (error) {
			return c.json(
				{ error: error instanceof Error ? error.message : "project_invite_invalid" },
				400,
			);
		}
	});

	app.post("/api/sync/project-invites", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid_json" }, 400);
		try {
			assertProjectInviteBody(body, true);
			const createdAt = new Date().toISOString();
			const inviteExpiresAt = new Date(
				new Date(createdAt).getTime() + PROJECT_INVITE_TTL_HOURS * 3600 * 1000,
			).toISOString();
			const { plan, config } = projectInvitePlan(store, body, createdAt, inviteExpiresAt);
			if (String(body.reviewed_project_set_digest).trim() !== plan.reviewedProjectSetDigest) {
				return c.json({ error: "reviewed_project_set_changed" }, 409);
			}
			const existingState = (() => {
				try {
					return store.db
						.prepare("SELECT state FROM share_operations WHERE operation_id = ?")
						.pluck()
						.get(plan.operationId) as string | undefined;
				} catch {
					// Local persistence below remains authoritative. Keeping this precheck
					// best-effort preserves coordinator idempotency if local storage is unavailable.
					return undefined;
				}
			})();
			if (existingState && existingState !== "waiting_for_acceptance") {
				return c.json({ error: "operation_state_invalid" }, 409);
			}
			// The coordinator invite is minted before local persistence. If the local
			// transaction fails, operationId makes coordinator creation return the
			// current invite. Expired or revoked waiting invites are renewed in place.
			const result = await coordinatorCreateInviteAction({
				groupId: plan.coordinatorGroupId,
				coordinatorUrl: config.syncCoordinatorUrl || null,
				policy: "auto_admit",
				ttlHours: PROJECT_INVITE_TTL_HOURS,
				createdBy: store.actorId,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
				operationId: plan.operationId,
				reviewedProjectSetDigest: plan.reviewedProjectSetDigest,
				inviterActorId: plan.inviterActorId,
				inviterDisplayName: projectInviteInviterDisplayName(store.actorDisplayName),
				inviterDeviceId: plan.inviterDeviceIds[0],
				pendingPersonId: plan.personId,
				projectSummaries: plan.projects.map((project) => ({
					display_name: project.displayName,
					existing_memory_count: project.existingMemoryCount,
				})),
				projectIntent: plan.projects.map((project) => ({
					canonical_identity: project.canonicalIdentity,
					display_name: project.displayName,
					existing_memory_count: project.existingMemoryCount,
				})),
			});
			if (
				String(result.operation_id ?? "").trim() !== plan.operationId ||
				String(result.reviewed_project_set_digest ?? "").trim() !== plan.reviewedProjectSetDigest
			) {
				throw new Error("coordinator_invite_intent_mismatch");
			}
			const payload = result.payload;
			if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
				throw new Error("coordinator_invite_payload_missing");
			}
			const token = String((payload as Record<string, unknown>).token ?? "").trim();
			const expiresAt = String((payload as Record<string, unknown>).expires_at ?? "").trim();
			const link = String(result.link ?? "").trim();
			const encoded = String(result.encoded ?? "").trim();
			if (!token || !expiresAt || !link || !encoded) {
				throw new Error("coordinator_invite_payload_invalid");
			}
			const persistedPlan = { ...plan, inviteExpiresAt: new Date(expiresAt).toISOString() };
			persistShareOperation(store.db, persistedPlan, {
				inviteId: String(result.invite_id ?? "").trim() || null,
				tokenDigest: inviteTokenDigest(token),
			});
			return c.json({
				ok: true,
				...projectInvitePreview(store, persistedPlan),
				invite: {
					link,
					encoded,
					expires_at: persistedPlan.inviteExpiresAt,
				},
			});
		} catch (error) {
			return c.json(
				{ error: error instanceof Error ? error.message : "project_invite_failed" },
				400,
			);
		}
	});

	app.get("/api/sync/project-invites/:operationId", async (c) => {
		const operationId = String(c.req.param("operationId") ?? "").trim();
		if (!/^share_[a-f0-9]{40}$/u.test(operationId)) {
			return c.json({ error: "operation_id_invalid" }, 400);
		}
		try {
			const { payload } = await coordinatorProjectInvitePayload(operationId);
			return c.json(
				payload.state === "accepted" ? { ...payload, state: "pending_setup" } : payload,
			);
		} catch (error) {
			const mapped = projectInviteOwnerErrorResponse(error, {
				code: "operation_read_failed",
				status: 400,
			});
			return c.json({ error: mapped.code }, mapped.status);
		}
	});

	app.post("/api/sync/project-invites/:operationId/reconcile", async (c) => {
		const store = getStore();
		const operationId = String(c.req.param("operationId") ?? "").trim();
		if (!/^share_[a-f0-9]{40}$/u.test(operationId)) {
			return c.json({ error: "operation_id_invalid" }, 400);
		}
		try {
			const result = await reconcileProjectInviteAcceptance(store, operationId);
			return c.json({
				ok: true,
				operation_id: operationId,
				reconciled: result.accepted,
				state: result.accepted ? "pending_setup" : "waiting_for_acceptance",
			});
		} catch (error) {
			const mapped = projectInviteOwnerErrorResponse(error, {
				code: "operation_reconcile_failed",
				status: 409,
			});
			return c.json({ error: mapped.code }, mapped.status);
		}
	});

	app.get("/api/sync/share-operations", async (c) => {
		const store = getStore();
		const items = await shareOperationReadModels(store, undefined, false);
		return c.json({ items });
	});

	app.get("/api/sync/share-operations/:operationId", async (c) => {
		const store = getStore();
		const operationId = String(c.req.param("operationId") ?? "").trim();
		if (!/^share_[a-f0-9]{40}$/u.test(operationId)) {
			return c.json({ error: "operation_id_invalid" }, 400);
		}
		const [item] = await shareOperationReadModels(store, operationId);
		return item ? c.json(item) : c.json({ error: "operation_not_found" }, 404);
	});

	app.post(
		"/api/sync/share-operations/:operationId/advance",
		advanceProjectShareHandler(getStore, options.runManualCoordinatorRefresh),
	);

	app.post("/api/sync/project-invites/:operationId/provision", async (c) => {
		const store = getStore();
		const operationId = String(c.req.param("operationId") ?? "").trim();
		if (!/^share_[a-f0-9]{40}$/u.test(operationId)) {
			return c.json({ error: "operation_id_invalid" }, 400);
		}
		try {
			const plan = await executeProjectShareProvisioning(
				store,
				operationId,
				options.runManualCoordinatorRefresh,
			);
			if (plan.superseded) {
				// Consistent with /advance: a supersession race is a conflict, not a
				// success with a flag.
				return c.json({ error: "operation_superseded" }, 409);
			}
			return c.json({ ok: true, operation_id: operationId, state: "active", plan });
		} catch (error) {
			return projectShareProvisioningFailure(c, store, operationId, error);
		}
	});

	app.post("/api/sync/legacy-shared-review/reassign", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid json" }, 400);
		try {
			const workspaceIdentity = optionalViewerStrictString(body, "workspace_identity") ?? "";
			const scopeId = optionalViewerStrictString(body, "scope_id") ?? "";
			const confirmationToken = optionalViewerStrictString(body, "confirmation_token");
			const confirmedOldCopies = body.confirmed_old_copies === true;
			const preview = legacySharedReviewReassignmentPreview(store, {
				scopeId,
				workspaceIdentity,
			});
			if (!confirmedOldCopies) {
				return c.json(
					{
						error: "legacy_review_confirmation_required",
						message: preview.warning,
						preview,
					},
					409,
				);
			}
			return c.json(
				reassignLegacySharedReviewGroup(
					store,
					{ confirmationToken, scopeId, workspaceIdentity },
					() => canChangeRecipientAccess(readCoordinatorConfig),
				),
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return accessRefusalOr(c, message, message.includes("not found") ? 404 : 400);
		}
	});

	app.put("/api/sync/sharing-domains/project-mappings", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid json" }, 400);
		let releasePublicationMutation: (() => void) | undefined;
		try {
			const confirmedGuardrailTokens = optionalViewerStringList(body, "confirmed_guardrail_tokens");
			const mappingInput = parseViewerProjectMappingInput(body);
			releasePublicationMutation = await claimRecipientPolicyPublicationMutation(store.db);
			const deviceId = requireExistingDeviceIdentity(store);
			const analysis = analyzeProjectScopeMappingChangeGuardrails(store.db, {
				...mappingInput,
				deviceId,
			});
			if (analysis.requested_workspace_identity?.startsWith("unmapped:")) {
				return c.json(
					{
						error: "unmapped_project_local_only",
						message:
							"Unmapped projects need a stable path, git remote, or workspace id before assigning a Sharing domain.",
						guardrail_warnings: analysis.warnings,
					},
					400,
				);
			}
			const missingConfirmations = missingGuardrailConfirmations(
				analysis.warnings,
				confirmedGuardrailTokens,
			);
			if (missingConfirmations.length > 0) {
				return c.json(mappingGuardrailChallenge(analysis.warnings, missingConfirmations), 409);
			}
			const [mapping] = saveProjectMappingsAndWakePolicies(
				store,
				deviceId,
				[mappingInput],
				confirmedGuardrailTokens,
			);
			return c.json({ ok: true, mapping, guardrail_warnings: analysis.warnings });
		} catch (error) {
			return mappingChangeError(c, error);
		} finally {
			releasePublicationMutation?.();
		}
	});

	app.put("/api/sync/sharing-domains/project-mappings/bulk", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid json" }, 400);
		let releasePublicationMutation: (() => void) | undefined;
		try {
			const mappingInputs = parseViewerProjectMappingInputs(body);
			releasePublicationMutation = await claimRecipientPolicyPublicationMutation(store.db);
			const deviceId = requireExistingDeviceIdentity(store);
			const verdict = bulkProjectMappingVerdict(store, mappingInputs, deviceId);
			if (verdict.refusal) return c.json(verdict.refusal.body, verdict.refusal.status);
			return c.json({
				ok: true,
				// The bulk save accepts no confirmations, so any guardrail needing one refuses it.
				mappings: saveProjectMappingsAndWakePolicies(store, deviceId, mappingInputs, []),
				guardrail_warnings: verdict.warnings,
			});
		} catch (error) {
			return mappingChangeError(c, error);
		} finally {
			releasePublicationMutation?.();
		}
	});

	// Answers whether the bulk save above would accept these mappings, using the same analysis,
	// without writing anything. The Projects list asks before it offers a group assignment.
	app.post("/api/sync/sharing-domains/project-mappings/bulk/check", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid json" }, 400);
		try {
			const mappingInputs = parseViewerProjectMappingInputs(body);
			const deviceId = requireExistingDeviceIdentity(store);
			const verdict = bulkProjectMappingVerdict(store, mappingInputs, deviceId);
			return c.json({
				ok: true,
				accepted: verdict.refusal === null,
				refusal: verdict.refusal?.body ?? null,
				guardrail_warnings: verdict.warnings,
			});
		} catch (error) {
			return mappingChangeError(c, error);
		}
	});

	app.delete("/api/sync/sharing-domains/project-mappings/:id", (c) =>
		deleteProjectScopeMappingRoute(c, getStore()),
	);

	app.post("/api/sync/peers/identity", async (c) => {
		const store = getStore();
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json" }, 400);
		}
		const result = persistPeerIdentityIfAllowed(store, body, readCoordinatorConfig);
		if ("error" in result) return c.json({ error: result.error }, result.status);
		return c.json({ ok: true, ...result });
	});

	app.post("/api/sync/actors", (c) => createActorRoute(c, getStore(), readCoordinatorConfig));

	app.post("/api/sync/actors/rename", (c) =>
		renameActorRoute(c, getStore(), readCoordinatorConfig),
	);

	app.post("/api/sync/actors/merge", async (c) => {
		const store = getStore();
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json" }, 400);
		}
		const primaryActorId = String(body.primary_actor_id ?? "").trim();
		const secondaryActorId = String(body.secondary_actor_id ?? "").trim();
		if (!primaryActorId) return c.json({ error: "primary_actor_id required" }, 400);
		if (!secondaryActorId) return c.json({ error: "secondary_actor_id required" }, 400);
		if (primaryActorId === secondaryActorId) return c.json({ error: "actor ids must differ" }, 400);
		const d = drizzle(store.db, { schema });
		const releaseActorMutations = await claimRecipientPolicyActorMutations(store.db, [
			primaryActorId,
			secondaryActorId,
		]);
		// This transaction is synchronous. Deferring release prevents a thrown transaction
		// from leaking the lock while keeping it held through every mutation below.
		queueMicrotask(releaseActorMutations);
		const now = new Date().toISOString();
		const result = store.db
			.transaction(() => {
				const blocked = actorMergeBlocked(store, readCoordinatorConfig);
				if (blocked) return blocked;
				const primary = d
					.select()
					.from(schema.actors)
					.where(eq(schema.actors.actor_id, primaryActorId))
					.get();
				const secondary = d
					.select()
					.from(schema.actors)
					.where(eq(schema.actors.actor_id, secondaryActorId))
					.get();
				if (!primary || !secondary) return { error: "actor not found", status: 404 as const };
				const principalFailure = actorMergePrincipalFailure(store, primary, secondary);
				if (principalFailure) return principalFailure;
				const memberships = d
					.select()
					.from(schema.policyTeamMemberships)
					.where(eq(schema.policyTeamMemberships.identity_id, secondaryActorId))
					.all();
				const primaryMemberships = new Map<string, (typeof memberships)[number] | undefined>();
				for (const membership of memberships) {
					const primaryMembership = d
						.select()
						.from(schema.policyTeamMemberships)
						.where(
							and(
								eq(schema.policyTeamMemberships.team_id, membership.team_id),
								eq(schema.policyTeamMemberships.identity_id, primaryActorId),
							),
						)
						.get();
					if (
						primaryMembership &&
						(primaryMembership.role !== membership.role ||
							primaryMembership.status !== membership.status)
					) {
						return { error: "actor team memberships conflict", status: 409 as const };
					}
					primaryMemberships.set(membership.team_id, primaryMembership);
				}
				const directRecipients = d
					.select()
					.from(schema.projectRecipients)
					.where(
						and(
							eq(schema.projectRecipients.recipient_kind, "identity"),
							eq(schema.projectRecipients.recipient_id, secondaryActorId),
						),
					)
					.all();
				const primaryRecipients = new Map<string, (typeof directRecipients)[number] | undefined>();
				for (const recipient of directRecipients) {
					const primaryRecipient = d
						.select()
						.from(schema.projectRecipients)
						.where(
							and(
								eq(
									schema.projectRecipients.canonical_project_identity,
									recipient.canonical_project_identity,
								),
								eq(schema.projectRecipients.recipient_kind, "identity"),
								eq(schema.projectRecipients.recipient_id, primaryActorId),
							),
						)
						.get();
					if (primaryRecipient && primaryRecipient.status !== recipient.status) {
						return { error: "actor project recipients conflict", status: 409 as const };
					}
					primaryRecipients.set(recipient.canonical_project_identity, primaryRecipient);
				}

				const mergeDigest = actorMergeDigest(primaryActorId, secondaryActorId);
				const bindings = d
					.select({
						deviceId: schema.identityDevices.device_id,
						assignmentVersion: schema.identityDevices.assignment_version,
					})
					.from(schema.identityDevices)
					.where(eq(schema.identityDevices.identity_id, secondaryActorId))
					.all();
				if (bindings.length > 0) {
					const commitDigest = mergeDigest;
					const outcomes = bindings.map((binding) => ({
						deviceId: binding.deviceId,
						previousIdentityId: secondaryActorId,
						targetIdentityId: primaryActorId,
						action: "rebind",
					}));
					store.db
						.prepare(`INSERT INTO device_identity_binding_commits(
						commit_digest, reviewed_inventory_digest, request_json, outcomes_json, write_count,
						decided_by_identity_id, decided_by_device_id, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
						.run(
							commitDigest,
							`identity-merge:${secondaryActorId}:${primaryActorId}`,
							JSON.stringify({ primaryActorId, secondaryActorId }),
							JSON.stringify(outcomes),
							bindings.length,
							store.actorId,
							store.deviceId,
							now,
						);

					for (const binding of bindings) {
						const revision = createHash("sha256")
							.update(`identity-merge-revision-v1\0${commitDigest}\0${binding.deviceId}`)
							.digest("hex");
						const idempotencyKey = createHash("sha256")
							.update(`identity-merge-row-v1\0${commitDigest}\0${binding.deviceId}`)
							.digest("hex");
						const bindingUpdate = store.db
							.prepare(`UPDATE identity_devices SET
							identity_id = ?, provenance = 'review_resolution', revision = ?,
							migration_state = 'user_managed', source_fingerprint = ?,
							idempotency_key = ?, updated_at = ?
						 WHERE device_id = ? AND identity_id = ?`)
							.run(
								primaryActorId,
								revision,
								commitDigest,
								idempotencyKey,
								now,
								binding.deviceId,
								secondaryActorId,
							);
						if (bindingUpdate.changes !== 1)
							throw new Error("identity_merge_binding_update_failed");
						const rebound = store.db
							.prepare("SELECT assignment_version FROM identity_devices WHERE device_id = ?")
							.get(binding.deviceId) as { assignment_version: number } | undefined;
						if (!rebound || rebound.assignment_version !== binding.assignmentVersion + 1) {
							throw new Error("identity_merge_assignment_version_unexpected");
						}
						clearMovedDeviceTeamDecisions(store.db, binding.deviceId);
						store.db
							.prepare(`INSERT INTO device_identity_binding_audit(
							event_id, commit_digest, device_id, previous_identity_id, target_identity_id,
							action, previous_assignment_version, resulting_assignment_version,
							decided_by_identity_id, decided_by_device_id, created_at
						) VALUES (?, ?, ?, ?, ?, 'rebind', ?, ?, ?, ?, ?)`)
							.run(
								createHash("sha256")
									.update(`identity-merge-event-v1\0${commitDigest}\0${binding.deviceId}`)
									.digest("hex"),
								commitDigest,
								binding.deviceId,
								secondaryActorId,
								primaryActorId,
								binding.assignmentVersion,
								rebound.assignment_version,
								store.actorId,
								store.deviceId,
								now,
							);
					}
				}

				for (const membership of memberships) {
					const primaryMembership = primaryMemberships.get(membership.team_id);
					if (primaryMembership) {
						d.delete(schema.policyTeamMemberships)
							.where(
								and(
									eq(schema.policyTeamMemberships.team_id, membership.team_id),
									eq(schema.policyTeamMemberships.identity_id, secondaryActorId),
								),
							)
							.run();
						continue;
					}
					const revision = createHash("sha256")
						.update(`identity-merge-membership-revision-v1\0${mergeDigest}\0${membership.team_id}`)
						.digest("hex");
					const idempotencyKey = createHash("sha256")
						.update(`identity-merge-membership-row-v1\0${mergeDigest}\0${membership.team_id}`)
						.digest("hex");
					d.update(schema.policyTeamMemberships)
						.set({
							identity_id: primaryActorId,
							provenance: "review_resolution",
							revision,
							migration_state: "user_managed",
							source_fingerprint: mergeDigest,
							idempotency_key: idempotencyKey,
							updated_at: now,
						})
						.where(
							and(
								eq(schema.policyTeamMemberships.team_id, membership.team_id),
								eq(schema.policyTeamMemberships.identity_id, secondaryActorId),
							),
						)
						.run();
				}
				for (const recipient of directRecipients) {
					const primaryRecipient = primaryRecipients.get(recipient.canonical_project_identity);
					if (primaryRecipient) {
						d.delete(schema.projectRecipients)
							.where(
								and(
									eq(
										schema.projectRecipients.canonical_project_identity,
										recipient.canonical_project_identity,
									),
									eq(schema.projectRecipients.recipient_kind, "identity"),
									eq(schema.projectRecipients.recipient_id, secondaryActorId),
								),
							)
							.run();
						continue;
					}
					const policyRevision = createHash("sha256")
						.update(
							`identity-merge-recipient-revision-v1\0${mergeDigest}\0${recipient.canonical_project_identity}`,
						)
						.digest("hex");
					const idempotencyKey = createHash("sha256")
						.update(
							`identity-merge-recipient-row-v1\0${mergeDigest}\0${recipient.canonical_project_identity}`,
						)
						.digest("hex");
					d.update(schema.projectRecipients)
						.set({
							recipient_id: primaryActorId,
							provenance: "review_resolution",
							policy_revision: policyRevision,
							migration_state: "user_managed",
							source_fingerprint: mergeDigest,
							idempotency_key: idempotencyKey,
							updated_at: now,
						})
						.where(
							and(
								eq(
									schema.projectRecipients.canonical_project_identity,
									recipient.canonical_project_identity,
								),
								eq(schema.projectRecipients.recipient_kind, "identity"),
								eq(schema.projectRecipients.recipient_id, secondaryActorId),
							),
						)
						.run();
				}
				d.update(schema.recipientManagedProjectProjections)
					.set({ recipient_identity_id: primaryActorId, updated_at: now })
					.where(
						eq(schema.recipientManagedProjectProjections.recipient_identity_id, secondaryActorId),
					)
					.run();
				store.db
					.prepare(`UPDATE share_operations SET
						inviter_actor_id = CASE WHEN inviter_actor_id = ? THEN ? ELSE inviter_actor_id END,
						recipient_actor_id = CASE WHEN recipient_actor_id = ? THEN ? ELSE recipient_actor_id END,
						person_id = CASE WHEN person_id = ? THEN ? ELSE person_id END,
						updated_at = ?
					 WHERE inviter_actor_id = ? OR recipient_actor_id = ? OR person_id = ?`)
					.run(
						secondaryActorId,
						primaryActorId,
						secondaryActorId,
						primaryActorId,
						secondaryActorId,
						primaryActorId,
						now,
						secondaryActorId,
						secondaryActorId,
						secondaryActorId,
					);

				const peerUpdate = d
					.update(schema.syncPeers)
					.set({ actor_id: primaryActorId })
					.where(eq(schema.syncPeers.actor_id, secondaryActorId))
					.run();
				if (primary.is_local) {
					d.update(schema.syncPeers)
						.set({ claimed_local_actor: 1 })
						.where(eq(schema.syncPeers.actor_id, primaryActorId))
						.run();
				}
				finishActorMerge(store, primaryActorId, secondaryActorId, now);
				return { mergedCount: Number(peerUpdate.changes ?? 0) };
			})
			.immediate();
		if ("error" in result) return c.json({ error: result.error }, result.status);
		return c.json({ merged_count: result.mergedCount });
	});

	app.post("/api/sync/actors/deactivate", async (c) => {
		const store = getStore();
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json" }, 400);
		}
		const actorId = String(body.actor_id ?? "").trim();
		if (!actorId) return c.json({ error: "actor_id required" }, 400);
		if (actorId === store.actorId) {
			return c.json({ error: "cannot deactivate this device's own local actor" }, 409);
		}
		const releaseActorMutations = await claimRecipientPolicyActorMutations(store.db, [actorId]);
		// All following reads and writes are synchronous, so release after this turn.
		queueMicrotask(releaseActorMutations);
		const d = drizzle(store.db, { schema });
		const actor = d.select().from(schema.actors).where(eq(schema.actors.actor_id, actorId)).get();
		if (!actor) return c.json({ error: "actor not found" }, 404);
		if (actor.status !== "active") return c.json({ error: "actor not active" }, 409);
		return deactivationResponse(c, store, actorId, readCoordinatorConfig);
	});

	app.post("/api/sync/legacy-devices/claim", async (c) => {
		const store = getStore();
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json" }, 400);
		}
		const originDeviceId = String(body.origin_device_id ?? "").trim();
		if (!originDeviceId) return c.json({ error: "origin_device_id required" }, 400);
		const updated = claimLegacyDeviceAsSelf(store, originDeviceId);
		if (updated <= 0) return c.json({ error: "legacy device not found" }, 404);
		return c.json({ ok: true, origin_device_id: originDeviceId, updated });
	});

	app.post("/api/sync/peers/accept-discovered", async (c) => {
		const store = getStore();
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json" }, 400);
		}
		const peerDeviceId = String(body.peer_device_id ?? "").trim();
		const fingerprint = String(body.fingerprint ?? "").trim();
		const expectedGroupId = String(body.expected_group_id ?? "").trim();
		const hasExpectedIncomingRequestId = Object.hasOwn(body, "expected_incoming_request_id");
		const expectedIncomingRequestId = String(body.expected_incoming_request_id ?? "").trim();
		if (!peerDeviceId) return c.json({ error: "peer_device_id required" }, 400);
		if (hasExpectedIncomingRequestId && !expectedIncomingRequestId) {
			return c.json({ error: "expected_incoming_request_id must not be empty" }, 400);
		}
		if (expectedIncomingRequestId && !expectedGroupId) {
			return c.json({ error: "expected_group_id required" }, 400);
		}
		try {
			const result = await acceptDiscoveredPeer(store, {
				peerDeviceId,
				fingerprint: fingerprint || undefined,
				expectedGroupId: expectedGroupId || undefined,
				expectedIncomingRequestId: expectedIncomingRequestId || undefined,
			});
			if (!result.ok) {
				return c.json(
					{
						error: result.error,
						detail: result.detail,
						...(result.reason ? { reason: result.reason } : {}),
					},
					{ status: result.status as 400 | 404 | 409 },
				);
			}
			return c.json({
				ok: true,
				peer_device_id: result.peer_device_id,
				created: result.created,
				updated: result.updated,
				name: result.name,
				needs_scope_review: true,
			});
		} catch (error) {
			if (error instanceof CoordinatorReciprocalApprovalRequestChangedError) {
				return c.json(
					{
						error: error.code,
						detail:
							"This approval request changed before it was submitted. Refresh sync status and review the current request.",
					},
					{ status: 409 },
				);
			}
			return c.json(
				{
					error: "coordinator_lookup_failed",
					detail: error instanceof Error ? error.message : String(error),
				},
				{ status: 502 },
			);
		}
	});

	app.post("/api/sync/invites/create", createCoordinatorInviteRoute);

	app.post("/api/sync/invites/inspect", async (c) => {
		const store = getStore();
		const body = await parseViewerJsonBody(c);
		if (!body || typeof body.invite !== "string") return c.json({ error: "invite_invalid" }, 400);
		try {
			// Refuses an invitation whose coordinator address this device will not use.
			const payload = decodeInviteForImport(body.invite);
			const recipientInvite = payload.kind === "team_member" || payload.kind === "add_device";
			if (recipientInvite) ensureStableStoreDeviceIdentity(store);
			else ensureStableStoreIdentity(store);
			if (!payload.operation_id && !recipientInvite) return c.json({ kind: "legacy_team_invite" });
			const [status, inspected] = await requestJson(
				"POST",
				`${buildBaseUrl(payload.coordinator_url)}/v1/invites/inspect`,
				{ body: { token: payload.token }, timeoutS: 10, redirect: "error" },
			);
			if (status < 200 || status >= 300) {
				return c.json(
					{
						error: recipientInvite
							? safeRecipientInviteError(inspected?.error)
							: String(inspected?.error ?? "invite_invalid"),
					},
					status === 410 ? 410 : 400,
				);
			}
			const config = readCodememConfigFile();
			const identityId = recipientInvite
				? recipientInviteAuthoritativeIdentityId({
						kind: payload.kind as "team_member" | "add_device",
						assigned_identity_id: inspected?.assigned_identity_id,
						target_identity_id: inspected?.target_identity_id,
					})
				: store.actorId;
			const expectedTarget =
				payload.kind === "team_member"
					? String(inspected?.policy_team_id ?? "").trim()
					: String(inspected?.target_identity_id ?? "").trim();
			if (recipientInvite) {
				if (
					String(inspected?.kind ?? "").trim() !== payload.kind ||
					!expectedTarget ||
					String(inspected?.reviewed_preview_digest ?? "").trim() !==
						String(payload.reviewed_preview_digest ?? "").trim() ||
					(payload.kind === "team_member" && expectedTarget !== payload.policy_team_id) ||
					(payload.kind === "team_member" &&
						(identityId !== String(payload.assigned_identity_id ?? "").trim() || !identityId)) ||
					(payload.kind === "add_device" && expectedTarget !== payload.target_identity_id)
				) {
					return c.json({ error: "recipient_invite_intent_mismatch" }, 409);
				}
				if (inspected?.reviewed_intent == null) {
					return c.json({ error: "recipient_invite_review_unavailable" }, 409);
				}
				let reviewedIntent: RecipientReviewedIntentV1;
				try {
					reviewedIntent = await verifyRecipientReviewedIntent(inspected.reviewed_intent, {
						target:
							payload.kind === "team_member"
								? { kind: "team_member", policyTeamId: expectedTarget }
								: { kind: "add_device", targetIdentityId: expectedTarget },
						digest: String(payload.reviewed_preview_digest ?? "").trim(),
					});
				} catch {
					return c.json({ error: "recipient_invite_intent_mismatch" }, 409);
				}
				const preview = recipientInviteOnboardingPreviewFromReviewedIntent(
					store,
					{
						kind: payload.kind,
						policy_team_id: payload.kind === "team_member" ? expectedTarget : null,
						assigned_identity_id: payload.kind === "team_member" ? identityId : null,
						target_identity_id: payload.kind === "add_device" ? identityId : null,
						device_name: optionalViewerString(body, "device_name"),
					},
					String(payload.token),
					reviewedIntent,
				);
				return c.json({
					...inspected,
					recipient_name:
						reviewedIntent.journey === "add_device"
							? reviewedIntent.targetIdentity.displayName
							: store.actorDisplayName,
					device_name: preview.binding.deviceDisplayName,
					onboarding: preview,
				});
			}
			return c.json({
				...inspected,
				recipient_name: store.actorDisplayName,
				device_name: friendlyDeviceName({
					explicitName: String(config.sync_device_name ?? ""),
					osName: hostname(),
					fallbackSeed: store.deviceId,
				}),
			});
		} catch (error) {
			return c.json({ error: safeRecipientInviteError(error) }, 400);
		}
	});

	// POST /api/sync/invites/import accepts both team invites (coordinator
	// invite envelope or codemem:// link) and device-pairing payloads
	// (base64 JSON with { device_id, fingerprint, public_key, addresses }).
	// The server discriminates by decoding the pasted text — UI callers get
	// one textarea for all flows. Response type distinguishes legacy Team joins,
	// exact-Project pending setup, recipient onboarding, and direct pairing.
	app.post("/api/sync/invites/import", async (c) => {
		const store = getStore();
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json" }, 400);
		}
		const rawValue = String(body.invite ?? "").trim();
		if (!rawValue) return c.json({ error: "invite required" }, 400);

		// Users often paste the whole shell command emitted by the Pairing
		// diagnostics disclosure (`echo '<b64>' | base64 -d | codemem sync
		// pair --accept-file -`). Peel the base64 out if we see that shape.
		const shellMatch = rawValue.match(
			/echo\s+['"]([A-Za-z0-9+/=]+)['"]\s*\|\s*base64\s+-d\s*\|\s*codemem/,
		);
		const normalized = shellMatch?.[1]?.trim() || rawValue;

		const pairingResult = tryParsePairingPayload(normalized);
		if (pairingResult?.kind === "invalid-pair") {
			return c.json({ error: pairingResult.error }, 400);
		}
		if (pairingResult?.kind === "pair") {
			try {
				const d = drizzle(store.db, { schema });
				const existing = d
					.select({ pinned_fingerprint: schema.syncPeers.pinned_fingerprint })
					.from(schema.syncPeers)
					.where(eq(schema.syncPeers.peer_device_id, pairingResult.device_id))
					.get();
				const existingFingerprint = String(existing?.pinned_fingerprint ?? "").trim();
				if (existingFingerprint && existingFingerprint !== pairingResult.fingerprint) {
					return c.json(
						{
							error: "peer_conflict",
							detail:
								"Pairing payload conflicts with the existing trusted fingerprint for this device. Remove or repair the old peer before accepting this pairing payload.",
						},
						409,
					);
				}
				savePairingPayload(store, pairingResult);
				return c.json({
					ok: true,
					type: "pair",
					peer_device_id: pairingResult.device_id,
				});
			} catch (error) {
				return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
			}
		}

		let projectInvite = false;
		let recipientInvite = false;
		try {
			const decoded = decodeInvitePayload(extractInvitePayload(rawValue));
			projectInvite = Boolean(decoded.operation_id);
			recipientInvite = decoded.kind === "team_member" || decoded.kind === "add_device";
			if (recipientInvite) ensureStableStoreDeviceIdentity(store);
			else ensureStableStoreIdentity(store);
			const reviewedOnboardingDigest =
				typeof body.reviewed_onboarding_digest === "string"
					? body.reviewed_onboarding_digest.trim()
					: "";
			if (recipientInvite && !reviewedOnboardingDigest) {
				return c.json({ error: "reviewed_onboarding_digest_required" }, 400);
			}
			const result = await coordinatorImportInviteAction({
				inviteValue: rawValue,
				dbPath: store.dbPath,
				recipientActorId: recipientInvite ? null : store.actorId,
				recipientDisplayName:
					decoded.kind === "add_device"
						? null
						: typeof body.recipient_name === "string"
							? body.recipient_name
							: store.actorDisplayName,
				deviceDisplayName: typeof body.device_name === "string" ? body.device_name : null,
				reviewedOnboardingDigest: reviewedOnboardingDigest || null,
				confirmCoordinatorJoin: body.confirm_coordinator_join === true,
			});
			const type = recipientInvite
				? "recipient_onboarding"
				: projectInvite
					? "project_share"
					: "team_join";
			if (recipientInvite) {
				const persistedIdentityId = String(result.identity_id ?? "").trim();
				if (!store.refreshPersistedLocalIdentity(persistedIdentityId)) {
					return c.json(
						{
							...result,
							type,
							setup_state: "restart_required",
							restart_required: true,
							detail:
								"The invitation was accepted and the reviewed Identity was persisted, but this process could not safely adopt it. Restart codemem before continuing.",
						},
						200,
					);
				}
			}
			if ((projectInvite || recipientInvite) && getSyncRuntimeStatus?.()?.phase === "disabled") {
				return c.json(
					{
						...result,
						type,
						setup_state: "restart_required",
						restart_required: true,
						detail: projectInvite
							? "The invitation was accepted and sync was enabled. Restart codemem to start the sync service; Project setup remains pending until the first sync finishes."
							: "The invitation was accepted and sync was enabled. Restart codemem to start the sync service and receive the reviewed Projects.",
					},
					200,
				);
			}
			return c.json({
				...result,
				type,
			});
		} catch (error) {
			return inviteImportFailure(c, error, { projectInvite, recipientInvite });
		}
	});

	app.get("/api/coordinator/admin/status", async (c) => {
		const status = coordinatorAdminStatusPayload();
		return c.json(status);
	});

	app.get("/api/coordinator/admin/groups", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const includeArchived = queryBool(c.req.query("include_archived"));
		try {
			const items = await coordinatorListGroupsAction({
				includeArchived,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			return c.json({ items, status });
		} catch (error) {
			const message = error instanceof Error ? error.message : "unknown";
			return c.json({ error: message, status }, coordinatorAdminMutationStatus(message));
		}
	});

	app.post("/api/coordinator/admin/groups", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json", status }, 400);
		}
		const groupId = String(body.group_id ?? "").trim();
		const displayName = String(body.display_name ?? "").trim() || null;
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		try {
			const group = await coordinatorCreateGroupAction({
				groupId,
				displayName,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			try {
				const defaultSpace = await ensureDefaultSpaceForTeam({
					store: getStore(),
					config,
					groupId,
					displayName: displayName || group.display_name || null,
				});
				return c.json({ ok: true, group, default_space: defaultSpace, status });
			} catch (setupError) {
				return c.json({
					ok: true,
					group,
					default_space: null,
					setup_warning: {
						step: "default_space",
						error: setupError instanceof Error ? setupError.message : String(setupError),
					},
					status,
				});
			}
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error), status }, 400);
		}
	});

	app.post("/api/coordinator/admin/groups/:group_id/rename", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const groupId = String(c.req.param("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json", status }, 400);
		}
		const displayName = String(body.display_name ?? "").trim();
		if (!displayName) return c.json({ error: "display_name required", status }, 400);
		try {
			const group = await coordinatorRenameGroupAction({
				groupId,
				displayName,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			if (!group) return c.json({ error: "group_not_found", status }, 404);
			return c.json({ ok: true, group, status });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error), status }, 400);
		}
	});

	app.post("/api/coordinator/admin/groups/:group_id/archive", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const groupId = String(c.req.param("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		try {
			const group = await coordinatorArchiveGroupAction({
				groupId,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			const groups = removeConfiguredCoordinatorGroup(groupId);
			const currentStatus = coordinatorAdminStatusPayload();
			if (!group) {
				return c.json(missingArchivedCoordinatorGroupResponse(groupId, currentStatus, groups), 404);
			}
			return c.json(archivedCoordinatorGroupResponse(groupId, group, currentStatus, groups));
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error), status }, 400);
		}
	});

	app.post("/api/coordinator/admin/groups/:group_id/unarchive", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const groupId = String(c.req.param("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		try {
			const group = await coordinatorUnarchiveGroupAction({
				groupId,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			if (!group) return c.json({ error: "group_not_found_or_not_archived", status }, 404);
			return c.json({ ok: true, group, status });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error), status }, 400);
		}
	});

	app.get("/api/coordinator/admin/groups/:group_id/scopes", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		const unavailable = coordinatorAdminUnavailable(status);
		if (unavailable) return c.json(unavailable.body, unavailable.httpStatus);
		const groupId = String(c.req.param("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		try {
			const items = await coordinatorListScopesAction({
				groupId,
				includeInactive: queryBool(c.req.query("include_inactive")),
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			return c.json({ items, group_id: groupId, status });
		} catch (error) {
			const message = error instanceof Error ? error.message : "unknown";
			return c.json({ error: message, status }, coordinatorAdminMutationStatus(message));
		}
	});

	app.post("/api/coordinator/admin/groups/:group_id/scopes", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		const unavailable = coordinatorAdminUnavailable(status);
		if (unavailable) return c.json(unavailable.body, unavailable.httpStatus);
		const groupId = String(c.req.param("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid json", status }, 400);
		const scopeId = optionalViewerString(body, "scope_id");
		const label = optionalViewerString(body, "label");
		const membershipEpoch = optionalViewerNumber(body, "membership_epoch");
		if (!scopeId || !label) return c.json({ error: "scope_id and label required", status }, 400);
		if (Number.isNaN(membershipEpoch)) {
			return c.json({ error: "membership_epoch must be number", status }, 400);
		}
		try {
			const scope = await coordinatorCreateScopeAction({
				groupId,
				scopeId,
				label,
				kind: optionalViewerString(body, "kind"),
				authorityType: optionalViewerString(body, "authority_type"),
				coordinatorId: optionalViewerString(body, "coordinator_id"),
				manifestIssuerDeviceId: optionalViewerString(body, "manifest_issuer_device_id"),
				membershipEpoch,
				manifestHash: optionalViewerString(body, "manifest_hash"),
				status: optionalViewerString(body, "status"),
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			return c.json({ ok: true, scope, group_id: groupId, status });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return c.json({ error: message, status }, coordinatorAdminMutationStatus(message));
		}
	});

	app.patch("/api/coordinator/admin/groups/:group_id/scopes/:scope_id", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		const unavailable = coordinatorAdminUnavailable(status);
		if (unavailable) return c.json(unavailable.body, unavailable.httpStatus);
		const groupId = String(c.req.param("group_id") ?? "").trim();
		const scopeId = String(c.req.param("scope_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		if (!scopeId) return c.json({ error: "scope_id required", status }, 400);
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid json", status }, 400);
		const membershipEpoch = optionalViewerNumber(body, "membership_epoch");
		if (Number.isNaN(membershipEpoch)) {
			return c.json({ error: "membership_epoch must be number", status }, 400);
		}
		try {
			const scope = await coordinatorUpdateScopeAction({
				groupId,
				scopeId,
				label: body.label === undefined ? undefined : optionalViewerString(body, "label"),
				kind: body.kind === undefined ? undefined : optionalViewerString(body, "kind"),
				authorityType:
					body.authority_type === undefined
						? undefined
						: optionalViewerString(body, "authority_type"),
				coordinatorId:
					body.coordinator_id === undefined
						? undefined
						: optionalViewerString(body, "coordinator_id"),
				manifestIssuerDeviceId:
					body.manifest_issuer_device_id === undefined
						? undefined
						: optionalViewerString(body, "manifest_issuer_device_id"),
				membershipEpoch,
				manifestHash:
					body.manifest_hash === undefined
						? undefined
						: optionalViewerString(body, "manifest_hash"),
				status: body.status === undefined ? undefined : optionalViewerString(body, "status"),
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			if (!scope) return c.json({ error: "scope_not_found", status }, 404);
			return c.json({ ok: true, scope, group_id: groupId, status });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return c.json({ error: message, status }, coordinatorAdminMutationStatus(message));
		}
	});

	app.get("/api/coordinator/admin/groups/:group_id/scopes/:scope_id/members", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		const unavailable = coordinatorAdminUnavailable(status);
		if (unavailable) return c.json(unavailable.body, unavailable.httpStatus);
		const groupId = String(c.req.param("group_id") ?? "").trim();
		const scopeId = String(c.req.param("scope_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		if (!scopeId) return c.json({ error: "scope_id required", status }, 400);
		try {
			const items = await coordinatorListScopeMembershipsAction({
				groupId,
				scopeId,
				includeRevoked: queryBool(c.req.query("include_revoked")),
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			return c.json({ items, group_id: groupId, scope_id: scopeId, status });
		} catch (error) {
			const message = error instanceof Error ? error.message : "unknown";
			return c.json({ error: message, status }, coordinatorAdminMutationStatus(message));
		}
	});

	app.post("/api/coordinator/admin/groups/:group_id/scopes/:scope_id/members", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		const unavailable = coordinatorAdminUnavailable(status);
		if (unavailable) return c.json(unavailable.body, unavailable.httpStatus);
		const groupId = String(c.req.param("group_id") ?? "").trim();
		const scopeId = String(c.req.param("scope_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		if (!scopeId) return c.json({ error: "scope_id required", status }, 400);
		const body = await parseViewerJsonBody(c);
		if (!body) return c.json({ error: "invalid json", status }, 400);
		const deviceId = optionalViewerString(body, "device_id");
		const membershipEpoch = optionalViewerNumber(body, "membership_epoch");
		if (!deviceId) return c.json({ error: "device_id required", status }, 400);
		if (Number.isNaN(membershipEpoch)) {
			return c.json({ error: "membership_epoch must be number", status }, 400);
		}
		const role = optionalViewerString(body, "role");
		const coordinatorId = optionalViewerString(body, "coordinator_id");
		const manifestIssuerDeviceId = optionalViewerString(body, "manifest_issuer_device_id");
		const manifestHash = optionalViewerString(body, "manifest_hash");
		const signedManifestJson = optionalViewerString(body, "signed_manifest_json");
		const effectId =
			optionalViewerString(body, "effect_id") ??
			coordinatorAdminMembershipEffectId("grant", randomUUID(), {
				groupId,
				scopeId,
				deviceId,
				role,
				membershipEpoch,
				coordinatorId,
				manifestIssuerDeviceId,
				manifestHash,
				signedManifestJson,
			});
		try {
			const membership = await coordinatorGrantScopeMembershipAction({
				effectId,
				groupId,
				scopeId,
				deviceId,
				role,
				membershipEpoch,
				coordinatorId,
				manifestIssuerDeviceId,
				manifestHash,
				signedManifestJson,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			return c.json({ ok: true, membership, group_id: groupId, scope_id: scopeId, status });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return c.json({ error: message, status }, coordinatorAdminMutationStatus(message));
		}
	});

	app.post(
		"/api/coordinator/admin/groups/:group_id/scopes/:scope_id/members/:device_id/revoke",
		async (c) => {
			const config = readCoordinatorSyncConfig();
			const status = coordinatorAdminStatusPayload(config);
			const unavailable = coordinatorAdminUnavailable(status);
			if (unavailable) return c.json(unavailable.body, unavailable.httpStatus);
			const groupId = String(c.req.param("group_id") ?? "").trim();
			const scopeId = String(c.req.param("scope_id") ?? "").trim();
			const deviceId = String(c.req.param("device_id") ?? "").trim();
			if (!groupId) return c.json({ error: "group_id required", status }, 400);
			if (!scopeId) return c.json({ error: "scope_id required", status }, 400);
			if (!deviceId) return c.json({ error: "device_id required", status }, 400);
			const body = await parseViewerJsonBody(c, { allowEmpty: true });
			if (!body) return c.json({ error: "invalid json", status }, 400);
			const membershipEpoch = optionalViewerNumber(body, "membership_epoch");
			if (Number.isNaN(membershipEpoch)) {
				return c.json({ error: "membership_epoch must be number", status }, 400);
			}
			const manifestHash = optionalViewerString(body, "manifest_hash");
			const signedManifestJson = optionalViewerString(body, "signed_manifest_json");
			const effectId =
				optionalViewerString(body, "effect_id") ??
				coordinatorAdminMembershipEffectId("revoke", randomUUID(), {
					groupId,
					scopeId,
					deviceId,
					membershipEpoch,
					manifestHash,
					signedManifestJson,
				});
			try {
				const ok = await coordinatorRevokeScopeMembershipAction({
					effectId,
					groupId,
					scopeId,
					deviceId,
					membershipEpoch,
					manifestHash,
					signedManifestJson,
					remoteUrl: config.syncCoordinatorUrl || null,
					adminSecret: config.syncCoordinatorAdminSecret || null,
				});
				if (!ok) return c.json({ error: "membership_not_found", status }, 404);
				return c.json({
					ok: true,
					group_id: groupId,
					scope_id: scopeId,
					device_id: deviceId,
					status,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return c.json({ error: message, status }, coordinatorAdminMutationStatus(message));
			}
		},
	);

	app.post("/api/coordinator/admin/invites", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json", status }, 400);
		}
		const groupId = resolveCoordinatorAdminGroup(String(body.group_id ?? "").trim(), status);
		const coordinatorUrl = body.coordinator_url == null ? null : String(body.coordinator_url ?? "");
		const policy = String(body.policy ?? "auto_admit").trim();
		const ttlHours = parseInviteTtlHours(body.ttl_hours);
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		if (body.coordinator_url != null && typeof body.coordinator_url !== "string") {
			return c.json({ error: "coordinator_url must be string", status }, 400);
		}
		if (!["auto_admit", "approval_required"].includes(policy)) {
			return c.json({ error: "policy must be auto_admit or approval_required", status }, 400);
		}
		if (ttlHours == null) {
			return c.json({ error: "ttl_hours must be an integer >= 1", status }, 400);
		}
		try {
			const result = await coordinatorCreateInviteAction({
				groupId,
				coordinatorUrl,
				policy,
				ttlHours,
				createdBy: null,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			return c.json({ ...result, status });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error), status }, 400);
		}
	});

	app.get("/api/coordinator/admin/join-requests", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const groupId = resolveCoordinatorAdminGroup(c.req.query("group_id"), status);
		if (!groupId) return c.json({ error: "group_id_required", status }, 400);
		try {
			const items = await coordinatorListJoinRequestsAction({
				groupId,
				remoteUrl: status.coordinator_url,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			return c.json({ items, group_id: groupId, status });
		} catch (error) {
			const message = error instanceof Error ? error.message : "unknown";
			return c.json({ error: message, status }, coordinatorAdminMutationStatus(message));
		}
	});

	app.post("/api/coordinator/admin/join-requests/:request_id/approve", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const requestId = String(c.req.param("request_id") ?? "").trim();
		if (!requestId) return c.json({ error: "request_id required", status }, 400);
		try {
			const result = await coordinatorReviewJoinRequestAction({
				requestId,
				approve: true,
				reviewedBy: null,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			if (!result) return c.json({ error: "join request not found", status }, 404);
			return c.json({ ok: true, request: result, status });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return c.json(
				{ error: message, status },
				message.includes("request_not_found") || message.includes("not found") ? 404 : 400,
			);
		}
	});

	app.post("/api/coordinator/admin/join-requests/:request_id/deny", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const requestId = String(c.req.param("request_id") ?? "").trim();
		if (!requestId) return c.json({ error: "request_id required", status }, 400);
		try {
			const result = await coordinatorReviewJoinRequestAction({
				requestId,
				approve: false,
				reviewedBy: null,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			if (!result) return c.json({ error: "join request not found", status }, 404);
			return c.json({ ok: true, request: result, status });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return c.json(
				{ error: message, status },
				message.includes("request_not_found") || message.includes("not found") ? 404 : 400,
			);
		}
	});

	app.get("/api/coordinator/admin/devices", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const groupId = resolveCoordinatorAdminGroup(c.req.query("group_id"), status);
		if (!groupId) return c.json({ error: "group_id_required", status }, 400);
		try {
			const items = await coordinatorListDevicesAction({
				groupId,
				includeDisabled: queryBool(c.req.query("include_disabled")),
				remoteUrl: status.coordinator_url,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			return c.json({ items, group_id: groupId, status });
		} catch (error) {
			const message = error instanceof Error ? error.message : "unknown";
			return c.json({ error: message, status }, coordinatorAdminMutationStatus(message));
		}
	});

	app.post("/api/coordinator/admin/devices/:device_id/rename", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const deviceId = String(c.req.param("device_id") ?? "").trim();
		if (!deviceId) return c.json({ error: "device_id required", status }, 400);
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid json", status }, 400);
		}
		const groupId = resolveCoordinatorAdminGroup(String(body.group_id ?? "").trim(), status);
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		let displayName: string;
		try {
			displayName = normalizeHumanPresentationName(String(body.display_name ?? ""), "display_name");
		} catch (error) {
			return c.json(
				{ error: error instanceof Error ? error.message : "display_name_invalid", status },
				400,
			);
		}
		try {
			const device = await coordinatorRenameDeviceAction({
				groupId,
				deviceId,
				displayName,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			if (!device) return c.json({ error: "device_not_found", status }, 404);
			return c.json({ ok: true, device, status });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error), status }, 400);
		}
	});

	app.post("/api/coordinator/admin/devices/:device_id/disable", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const deviceId = String(c.req.param("device_id") ?? "").trim();
		if (!deviceId) return c.json({ error: "device_id required", status }, 400);
		const groupId = resolveCoordinatorAdminGroup(c.req.query("group_id"), status);
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		try {
			const ok = await coordinatorDisableDeviceAction({
				groupId,
				deviceId,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			if (!ok) return c.json({ error: "device_not_found", status }, 404);
			return c.json({ ok: true, device_id: deviceId, status });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error), status }, 400);
		}
	});

	app.post("/api/coordinator/admin/devices/:device_id/enable", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const deviceId = String(c.req.param("device_id") ?? "").trim();
		if (!deviceId) return c.json({ error: "device_id required", status }, 400);
		const groupId = resolveCoordinatorAdminGroup(c.req.query("group_id"), status);
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		try {
			const ok = await coordinatorEnableDeviceAction({
				groupId,
				deviceId,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			if (!ok) return c.json({ error: "device_not_found", status }, 404);
			return c.json({ ok: true, device_id: deviceId, status });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error), status }, 400);
		}
	});

	// Unified peer-enrollment entry point. Mode is chosen by an explicit
	// body field so a legitimate coordinator group named (for example)
	// `none` cannot collide with the manual-pairing path:
	//   - `mode: "discovered"` (default) → promote a coordinator-discovered
	//     device, seed scope from the :group_id group's template when
	//     auto_seed_scope is true and the caller didn't pass an override.
	//   - `mode: "manual"` → manual pairing. Accepts peer_public_key +
	//     optional name/fingerprint/addresses; :group_id path param is
	//     ignored and both discovery columns are left null.
	// See docs/plans/2026-04-22-multi-team-coordinator-groups-design.md.
	app.post("/api/coordinator/admin/groups/:group_id/enroll-peer", peerEnrollmentHandler(getStore));

	// Local-only preferences for a coordinator group — project-scope template
	// + auto-seed toggle applied when peers are enrolled through the group.
	// See docs/plans/2026-04-22-multi-team-coordinator-groups-design.md.
	// Local-only preferences — these rows live in the viewer's own DB and never
	// cross the wire to the coordinator. No admin-secret gate: the admin secret
	// authorizes remote coordinator mutations, not local settings.
	app.get("/api/coordinator/admin/groups/:group_id/preferences", (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		const groupId = String(c.req.param("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		const coordinatorId = status.coordinator_url;
		if (!coordinatorId) return c.json({ error: "coordinator_not_configured", status }, 400);
		const store = getStore();
		const existing = getCoordinatorGroupPreference(store.db, coordinatorId, groupId);
		if (existing) return c.json({ preferences: existing, status });
		return c.json({
			preferences: {
				coordinator_id: coordinatorId,
				group_id: groupId,
				projects_include: null,
				projects_exclude: null,
				auto_seed_scope: true,
				default_space_scope_id: null,
				updated_at: null,
			},
			status,
		});
	});

	app.put("/api/coordinator/admin/groups/:group_id/preferences", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		// These defaults seed new pairings' Project filters, so
		// only the device with the admin secret saves them. Reading stays open.
		const unavailable = coordinatorAdminUnavailable(status);
		if (unavailable) return c.json(unavailable.body, unavailable.httpStatus);
		const groupId = String(c.req.param("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		const coordinatorId = status.coordinator_url;
		if (!coordinatorId) return c.json({ error: "coordinator_not_configured", status }, 400);
		let body: Record<string, unknown>;
		try {
			body = await c.req.json<Record<string, unknown>>();
		} catch {
			return c.json({ error: "invalid_json", status }, 400);
		}
		const input = parseGroupPreferenceInput(body);
		// Reading the body waited; check again right before the synchronous write.
		if (!sameAdminCoordinator(coordinatorId))
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		const store = getStore();
		try {
			const preferences = upsertCoordinatorGroupPreference(store.db, {
				coordinator_id: coordinatorId,
				group_id: groupId,
				...input,
			});
			return c.json({ preferences, status });
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			return c.json({ error: msg, status }, 400);
		}
	});

	app.post("/api/coordinator/admin/devices/:device_id/remove", async (c) => {
		const config = readCoordinatorSyncConfig();
		const status = coordinatorAdminStatusPayload(config);
		if (status.readiness === "not_configured") {
			return c.json({ error: "coordinator_not_configured", status }, 400);
		}
		if (!status.has_admin_secret) {
			return c.json({ error: "coordinator_admin_secret_missing", status }, 400);
		}
		const deviceId = String(c.req.param("device_id") ?? "").trim();
		if (!deviceId) return c.json({ error: "device_id required", status }, 400);
		const groupId = resolveCoordinatorAdminGroup(c.req.query("group_id"), status);
		if (!groupId) return c.json({ error: "group_id required", status }, 400);
		try {
			const ok = await coordinatorRemoveDeviceAction({
				groupId,
				deviceId,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			if (!ok) return c.json({ error: "device_not_found", status }, 404);
			return c.json({ ok: true, device_id: deviceId, status });
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error), status }, 400);
		}
	});

	app.get("/api/sync/bootstrap-grants", async (c) => {
		const groupId = String(c.req.query("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id_required" }, 400);
		const config = readCoordinatorSyncConfig();
		const unavailable = coordinatorAdminUnavailable(coordinatorAdminStatusPayload(config));
		if (unavailable) return c.json(unavailable.body, unavailable.httpStatus);
		try {
			const items = await coordinatorListBootstrapGrantsAction({
				groupId,
				remoteUrl: config.syncCoordinatorUrl || null,
				adminSecret: config.syncCoordinatorAdminSecret || null,
			});
			return c.json({ items });
		} catch (error) {
			const message = error instanceof Error ? error.message : "unknown";
			return c.json({ error: message }, 500);
		}
	});

	app.post("/api/sync/bootstrap-grants/revoke", revokeBootstrapGrantRoute);

	// DELETE /api/sync/peers/:peer_device_id
	app.delete("/api/sync/peers/:peer_device_id", (c) => removeLocalPeerRoute(c, getStore, options));

	return app;
}
