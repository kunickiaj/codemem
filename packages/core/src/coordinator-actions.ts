import type { AdminWork } from "./admin-work.js";
import {
	BetterSqliteCoordinatorStore,
	DEFAULT_COORDINATOR_DB_PATH,
} from "./better-sqlite-coordinator-store.js";
import { normalizeCoordinatorAccountLinkOrigin } from "./coordinator-account-link-receiver.js";
import {
	assertInviteKeepsSecretVariable,
	isSecretVariableRefusal,
	withCoordinatorAddress,
} from "./coordinator-address-config.js";
import { noteLoadedAdminSecret } from "./coordinator-admin-secret-binding.js";
import {
	type CoordinatorGroupAddress,
	isAdoptedCoordinatorGroup,
	rememberAdoptedCoordinatorGroup,
} from "./coordinator-adopted-groups.js";
import { isAuthControllerId } from "./coordinator-auth-controller.js";
import { CONTROLLER_REVIEW_MAX_RESPONSE_BYTES } from "./coordinator-auth-controller-history.js";
import { capture, isHash } from "./coordinator-auth-link-input.js";
import {
	type CoordinatorDeviceRemovalListItem,
	type CoordinatorDeviceRemovalListResult,
	parseDeviceRemovalListPage,
} from "./coordinator-device-removal-list.js";
import { keyHasManagedMark, markCoordinatorManaged } from "./coordinator-free-attestation.js";
import type { GroupAccessState } from "./coordinator-group-access-gate.js";
import { recordStoreCoordinatorHistory } from "./coordinator-history.js";
import {
	type CoordinatorIdentityGroupGrantActionResult,
	isCoordinatorControllerAttestationReference,
	parseCoordinatorIdentityGroupGrantResponse,
} from "./coordinator-identity-group-grant-client.js";
import {
	decodeInviteForImport,
	inspectRecipientInvite,
	inviteImportTransportError,
	isRecipientInvite,
	previewValidatedRecipientInvite,
	recipientInviteOnboardingRequest,
	resolveInviteProfile,
} from "./coordinator-invite-review.js";
import { encodeInvitePayload, type InvitePayload, inviteLink } from "./coordinator-invites.js";
import {
	type CoordinatorJoinPairedPreview,
	coordinatorJoinPairedPreview,
} from "./coordinator-join-paired-preview.js";
import type {
	CoordinatorLegacyTeamCompletionManifestV1,
	CoordinatorLegacyTeamCompletionRecord,
	CoordinatorLegacyTeamCompletionWriteResult,
} from "./coordinator-legacy-team-completion.js";
import {
	COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BATCH_RESPONSE_BYTES,
	COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_RECORDS,
	canonicalCoordinatorLegacyTeamCompletionManifestJson,
	normalizeCoordinatorLegacyTeamCompletionCandidateRef,
	normalizeCoordinatorLegacyTeamCompletionGroupIds,
	normalizeCoordinatorLegacyTeamCompletionManifest,
	requireCoordinatorLegacyTeamCompletionCandidateBinding,
	requireCoordinatorLegacyTeamCompletionTeamBinding,
} from "./coordinator-legacy-team-completion.js";
import {
	CoordinatorMembershipError,
	normalizeMembershipEffectId,
} from "./coordinator-membership-effects.js";
import {
	scopedResolutionReview,
	validateResolutionOptions,
} from "./coordinator-owner-resolution-review-client.js";
import { selectDeviceListingCapabilities } from "./coordinator-presence-capabilities.js";
import type { ReviewedSpaceMember } from "./coordinator-project-space-audience.js";
import type {
	CoordinatorProjectSpaceRecord,
	ReviewedSpaceRevision,
} from "./coordinator-project-space-store.js";
import { isRejoinTimestamp } from "./coordinator-rejoin-timestamp.js";
import type {
	CoordinatorBootstrapGrant,
	CoordinatorEnrollment,
	CoordinatorGrantScopeMembershipInput,
	CoordinatorGroup,
	CoordinatorInvite,
	CoordinatorJoinRequest,
	CoordinatorJoinRequestReviewResult,
	CoordinatorRevokeScopeMembershipInput,
	CoordinatorScope,
	CoordinatorScopeMembership,
} from "./coordinator-store-contract.js";
import { isCoordinatorAssignedIdentityId } from "./coordinator-store-contract.js";
import { CoordinatorTurnOnRefusedError } from "./coordinator-turn-on.js";
import { assertCoordinatorUrlAccepted } from "./coordinator-url-policy.js";
import { connect, type Database, resolveDbPath } from "./db.js";
import { localReadContext } from "./local-read-context.js";
import { initDatabase } from "./maintenance.js";
import {
	assertLocalCaptureAdoptionActors,
	hasPendingLocalCapture,
} from "./memory-local-capture.js";
import {
	deleteCodememConfigFile,
	mutateCodememConfigFile,
	readCodememConfigFile,
	readCodememConfigFileAtPath,
} from "./observer-config.js";
import {
	PROJECT_INVITE_PENDING_STATUS,
	ProjectSyncEnablementError,
} from "./project-invite-acceptance.js";
import {
	normalizeHumanPresentationName,
	normalizeIdentityDisplayName,
} from "./project-invite-identity.js";
import { EXACT_PROJECT_SHARES_PAUSED, ProjectSharesPausedError } from "./project-share-policy.js";
import {
	assertAddDeviceIdentityAdoptionAllowed,
	commitRecipientPolicyOnboardingFromReviewedIntent,
} from "./recipient-policy-onboarding.js";
import {
	parseStoredRecipientReviewedIntent,
	RecipientReviewedIntentError,
	type RecipientReviewedIntentV1,
	verifyRecipientReviewedIntent,
} from "./recipient-reviewed-intent.js";
import {
	hasSharingRecords,
	type RestoredAccess,
	type RestoredAccessReaders,
	requireGrantAdmitted,
	requireRestoredAccessAdmitted,
	shellWord,
} from "./restored-access-local-check.js";
import {
	type AcceptedProjectIntent,
	acceptedProjectIntentDigest,
	managedProjectScopeId,
	parseAcceptedProjectIntent,
} from "./share-operation.js";
import { buildAuthHeaders } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { buildBaseUrl, requestJson } from "./sync-http-client.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";
import { normalizedCoordinatorId } from "./sync-url.js";

const VALID_INVITE_POLICIES = new Set(["auto_admit", "approval_required"]);
const INVITE_IMPORT_TIMEOUT_S = 10;
const PROJECT_INVITE_SYNC_DEFAULTS = {
	host: "0.0.0.0",
	intervalS: 120,
	port: 7337,
} as const;

export function stripTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
	return end === value.length ? value : value.slice(0, end);
}

function enableInviteSync(config: Record<string, unknown>): Record<string, unknown> {
	const port = Number(config.sync_port);
	const intervalS = Number(config.sync_interval_s);
	return {
		...config,
		sync_enabled: true,
		sync_host: String(config.sync_host ?? "").trim() || PROJECT_INVITE_SYNC_DEFAULTS.host,
		sync_port:
			Number.isSafeInteger(port) && port > 0 && port <= 65_535
				? port
				: PROJECT_INVITE_SYNC_DEFAULTS.port,
		sync_interval_s:
			Number.isSafeInteger(intervalS) && intervalS > 0
				? intervalS
				: PROJECT_INVITE_SYNC_DEFAULTS.intervalS,
	};
}

function configuredCoordinatorGroups(config: Record<string, unknown>): string[] {
	const plural = config.sync_coordinator_groups;
	if (Array.isArray(plural)) return plural.map((group) => String(group).trim()).filter(Boolean);
	if (typeof plural === "string") {
		return plural
			.split(",")
			.map((group) => group.trim())
			.filter(Boolean);
	}
	const singular = config.sync_coordinator_group;
	return typeof singular === "string" && singular.trim() ? [singular.trim()] : [];
}

function normalizeCoordinatorUrl(value: string): string {
	return stripTrailingSlashes(value.trim());
}

export function assertInviteConfigCompatibility(
	config: Record<string, unknown>,
	constraint: {
		coordinatorUrl: string;
		identity?: { actorId: string; compatibleExistingActorIds: readonly string[] };
	},
): void {
	assertInviteKeepsSecretVariable(config);
	const existingCoordinator = normalizeCoordinatorUrl(String(config.sync_coordinator_url ?? ""));
	const incomingCoordinator = normalizeCoordinatorUrl(constraint.coordinatorUrl);
	if (existingCoordinator && existingCoordinator !== incomingCoordinator) {
		throw new Error(
			`This device is already enrolled with coordinator ${existingCoordinator}. Multi-team joining is only supported across groups on the same coordinator.`,
		);
	}
	if (!constraint.identity) return;
	const existingActorId = String(config.actor_id ?? "").trim();
	if (
		!existingActorId ||
		existingActorId === constraint.identity.actorId ||
		constraint.identity.compatibleExistingActorIds.includes(existingActorId)
	) {
		return;
	}
	throw new Error("invite_identity_conflict");
}

function inviteIdentityConstraint(
	identity: { actorId: string } | undefined,
	config: Record<string, unknown>,
	payload: InvitePayload,
	deviceId: string,
) {
	if (!identity) return undefined;
	const compatibleExistingActorIds = [
		String(config.actor_id ?? "").trim(),
		payload.kind === "team_member" || payload.kind === "add_device" ? `local:${deviceId}` : "",
	].filter(Boolean);
	return { actorId: identity.actorId, compatibleExistingActorIds };
}

export function updateInviteConfig(opts: {
	configPath?: string | null;
	coordinatorUrl: string;
	groupId: string;
	enableSync: boolean;
	identity?: { actorId: string; actorName: string; deviceName: string };
	identityConstraint?: { actorId: string; compatibleExistingActorIds: readonly string[] };
}): {
	path: string;
	mutationPath: string;
	previous: Record<string, unknown>;
	revision: string;
	groups: string[];
	created: boolean;
	/** What the acceptance result says about the saved coordinator. */
	saved: { coordinator_url: string; admin_secret_removed?: true };
} {
	let previous: Record<string, unknown> = {};
	let created = false;
	let adminSecretRemoved = false;
	let groups: string[] = [];
	const result = mutateCodememConfigFile((current, outcome) => {
		assertInviteConfigCompatibility(current, {
			coordinatorUrl: opts.coordinatorUrl,
			identity: opts.identityConstraint,
		});
		previous = { ...current };
		created = outcome.status === "missing";
		const addressed = withCoordinatorAddress(current, opts.coordinatorUrl, {
			fromInvitation: true,
		});
		adminSecretRemoved = addressed.adminSecretRemoved;
		const next = opts.enableSync ? enableInviteSync(addressed.config) : addressed.config;
		if (opts.identity) {
			next.actor_id = opts.identity.actorId;
			next.actor_display_name = opts.identity.actorName;
			next.sync_device_name = opts.identity.deviceName;
		}
		groups = Array.from(new Set([...configuredCoordinatorGroups(next), opts.groupId]));
		next.sync_coordinator_groups = groups;
		next.sync_coordinator_group = groups[0] ?? opts.groupId;
		return next;
	}, opts.configPath ?? undefined);
	return {
		path: result.path,
		mutationPath: result.mutationPath,
		previous,
		revision: result.revision,
		groups,
		created,
		saved: {
			coordinator_url: opts.coordinatorUrl,
			...(adminSecretRemoved ? { admin_secret_removed: true } : {}),
		},
	};
}

/** The admin secret in the environment comes before the one in the config. */
export function coordinatorRemoteTarget(config = readCodememConfigFile()): {
	remoteUrl: string | null;
	adminSecret: string | null;
} {
	const remoteUrl = String(config.sync_coordinator_url ?? "").trim() || null;
	const adminSecret =
		String(
			process.env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET ??
				config.sync_coordinator_admin_secret ??
				"",
		).trim() || null;
	noteLoadedAdminSecret(adminSecret);
	return { remoteUrl, adminSecret };
}

/** A code, with or without detail after a colon. */
const REPLY_CODE = /^[a-z][a-z0-9_]{0,63}(?=$|:)/;

export class RemoteCoordinatorRequestError extends Error {
	/** The reply's error code. Any other text in the reply's place is left out. */
	readonly code: string;

	constructor(
		readonly status: number,
		reply: string,
		/** What a refused turn-on answers about each Space. Absent for every other refusal. */
		readonly refusedSpaces?: unknown,
		/** How long the coordinator says to wait after a `rate_limited` answer. */
		readonly retryAfterS?: unknown,
	) {
		const code = REPLY_CODE.exec(reply)?.[0] ?? "unrecognized_reply";
		super(`Remote coordinator request failed (${status}): ${code}`);
		this.name = "RemoteCoordinatorRequestError";
		this.code = code;
	}
}

/** The coordinator takes no more requests from this device for a while. */
export const isRequestLimit = (error: unknown): boolean =>
	error instanceof RemoteCoordinatorRequestError &&
	error.status === 429 &&
	error.code === "rate_limited";

function isAlreadyArchivedRemoteError(error: unknown): boolean {
	return (
		error instanceof RemoteCoordinatorRequestError &&
		error.status === 404 &&
		error.code === "group_not_found_or_already_archived"
	);
}

function archivedGroupFromPayload(
	payload: Record<string, unknown> | null,
	groupId: string,
): CoordinatorGroup {
	const group = payload?.group;
	const archivedAt =
		group && typeof group === "object" && "archived_at" in group ? group.archived_at : null;
	const archivedGroupId =
		group && typeof group === "object" && "group_id" in group ? group.group_id : null;
	if (
		archivedGroupId !== groupId ||
		typeof archivedAt !== "string" ||
		!archivedAt.trim() ||
		!Number.isFinite(Date.parse(archivedAt))
	) {
		throw new Error("Coordinator archive response missing group.");
	}
	return group as CoordinatorGroup;
}

async function remoteRequest(
	method: string,
	url: string,
	adminSecret: string,
	body?: Record<string, unknown>,
	actorId?: string | null,
	timeoutS = 3,
	maxResponseBytes = 2_000_000,
): Promise<Record<string, unknown> | null> {
	const headers: Record<string, string> = { "X-Codemem-Coordinator-Admin": adminSecret };
	const normalizedActorId = String(actorId ?? "").trim();
	if (normalizedActorId) headers["X-Codemem-Coordinator-Admin-Actor"] = normalizedActorId;
	const [status, payload] = await requestJson(method, url, {
		headers,
		body,
		timeoutS,
		maxResponseBytes,
	});
	// A read is complete only with 200, so that a partial list isn't taken as the whole one.
	if (status < 200 || status >= 300 || (method === "GET" && status !== 200)) {
		const detail = typeof payload?.error === "string" ? payload.error : "unknown";
		const { refused_spaces: refused, retry_after_s: retryAfterS } = payload ?? {};
		throw new RemoteCoordinatorRequestError(status, detail, refused, retryAfterS);
	}
	if (payload?.error === "response_too_large") throw new Error("coordinator_response_too_large");
	return payload;
}

export interface CoordinatorGrantIdentityGroupActionOptions {
	remoteUrl: string;
	adminSecret: string;
	attestationId: string;
	timeoutS?: number;
}

/** Explicit admin transport grant; the server derives Identity/group from the stored review. */
export async function coordinatorGrantIdentityGroupAction(
	opts: CoordinatorGrantIdentityGroupActionOptions,
): Promise<CoordinatorIdentityGroupGrantActionResult> {
	const origin = normalizeCoordinatorAccountLinkOrigin(opts.remoteUrl);
	if (!origin || !isCoordinatorControllerAttestationReference(opts.attestationId))
		throw new Error("invalid_grant_input");
	if (!opts.adminSecret) throw new Error("identity_group_grant_admin_required");
	try {
		const payload = await remoteRequest(
			"POST",
			`${origin}/v1/admin/identity-group-grants`,
			opts.adminSecret,
			{ attestation_id: opts.attestationId },
			null,
			opts.timeoutS ?? 3,
			16384,
		);
		return parseCoordinatorIdentityGroupGrantResponse(payload);
	} catch (error) {
		// Never carry arbitrary remote messages or fetch causes into CLI diagnostics.
		if (error instanceof RemoteCoordinatorRequestError) {
			const code = [
				"invalid_grant_input",
				"grant_authority_unavailable",
				"enrollment_unavailable",
				"unauthorized",
				"rate_limited",
			].includes(error.code)
				? error.code
				: "identity_group_grant_unavailable";
			throw new RemoteCoordinatorRequestError(error.status, code);
		}
		throw new Error("identity_group_grant_unavailable");
	}
}

export interface CoordinatorAuthControllerReviewActionOptions {
	purpose?: "existing_account_owner";
	resolutionScope?: "historical_included_owner_labels_only";
	confirmOwnerResolutionDigest?: string;
	/** Trusted synchronous lifecycle check; never sent to the coordinator. */
	assertBeforeOwnerResolutionConfirm?: () => void;
	remoteUrl: string;
	adminSecret: string;
	groupId: string;
	deviceId: string;
	identityId: string;
	fingerprint: string;
	confirmEvidenceDigest?: string;
	timeoutS?: number;
}

/** Preview or explicitly confirm a review using the existing configured admin credential. */
export async function coordinatorAuthControllerReviewAction(
	opts: CoordinatorAuthControllerReviewActionOptions,
): Promise<Record<string, unknown>> {
	validateResolutionOptions(opts);
	const body: Record<string, unknown> = {
		group_id: opts.groupId,
		device_id: opts.deviceId,
		identity_id: opts.identityId,
		fingerprint: opts.fingerprint,
	};
	if (opts.resolutionScope !== undefined)
		return scopedResolutionReview(opts, body, (request) =>
			remoteRequest(
				"POST",
				`${buildBaseUrl(opts.remoteUrl)}/v1/admin/auth-controller-reviews`,
				opts.adminSecret,
				request,
				null,
				opts.timeoutS ?? 3,
				2_000_000,
			),
		);
	if (opts.confirmEvidenceDigest !== undefined)
		body.confirm_evidence_digest = opts.confirmEvidenceDigest;
	if (opts.purpose !== undefined) {
		if (opts.purpose !== "existing_account_owner")
			throw new Error("controller_review_purpose_invalid");
		body.purpose = opts.purpose;
	}
	const payload = await remoteRequest(
		"POST",
		`${buildBaseUrl(opts.remoteUrl)}/v1/admin/auth-controller-reviews`,
		opts.adminSecret,
		body,
		null,
		opts.timeoutS ?? 3,
		CONTROLLER_REVIEW_MAX_RESPONSE_BYTES,
	);
	if (!payload) throw new Error("controller_review_response_invalid");
	if (opts.purpose !== undefined && payload.purpose !== opts.purpose)
		throw new Error("controller_review_purpose_unsupported");
	return payload;
}

function parseQualificationActionResponse(
	payload: Record<string, unknown> | null,
	request: { attestationId: string; confirmEvidenceDigest?: string },
): Record<string, unknown> {
	const common = ["state", "attestation_id", "coordinator_id", "evidence_digest"];
	const fields =
		request.confirmEvidenceDigest === undefined
			? [
					...common,
					"fingerprint",
					"review_receipt_id",
					"link_id",
					"claim_id",
					"identity_id",
					"group_id",
					"device_id",
				]
			: [...common, "qualification_id"];
	const response = capture(payload, fields);
	if (!response || !payload || Object.hasOwn(payload, "error"))
		throw new Error("qualification_response_invalid");
	if (
		response.attestation_id !== request.attestationId ||
		!isAuthControllerId(response.coordinator_id) ||
		!isHash(response.evidence_digest)
	)
		throw new Error("qualification_response_invalid");
	if (request.confirmEvidenceDigest === undefined) {
		if (
			response.state !== "ready" ||
			!isHash(response.fingerprint) ||
			!["review_receipt_id", "link_id", "claim_id", "identity_id", "group_id", "device_id"].every(
				(field) => isAuthControllerId(response[field]),
			)
		)
			throw new Error("qualification_response_invalid");
		return response;
	}
	if (
		(response.state !== "created" && response.state !== "existing") ||
		!isAuthControllerId(response.qualification_id) ||
		response.evidence_digest !== request.confirmEvidenceDigest
	)
		throw new Error("qualification_response_invalid");
	return response;
}

/** Network preview unless an explicitly reviewed digest is supplied. Never retries. */
export async function coordinatorQualifyOwnerAction(opts: {
	remoteUrl: string;
	adminSecret: string;
	attestationId: string;
	confirmEvidenceDigest?: string;
	timeoutS?: number;
}): Promise<Record<string, unknown>> {
	const origin = normalizeCoordinatorAccountLinkOrigin(opts.remoteUrl);
	if (!origin || !isCoordinatorControllerAttestationReference(opts.attestationId))
		throw new Error("qualification_invalid_input");
	if (
		opts.confirmEvidenceDigest !== undefined &&
		!/^[a-f0-9]{64}$/u.test(opts.confirmEvidenceDigest)
	)
		throw new Error("qualification_invalid_input");
	if (!opts.adminSecret) throw new Error("qualification_admin_required");
	const body: Record<string, unknown> = { attestation_id: opts.attestationId };
	if (opts.confirmEvidenceDigest !== undefined)
		body.confirm_evidence_digest = opts.confirmEvidenceDigest;
	try {
		const result = await remoteRequest(
			"POST",
			`${origin}/v1/admin/owner-qualifications`,
			opts.adminSecret,
			body,
			null,
			opts.timeoutS ?? 3,
			16384,
		);
		return parseQualificationActionResponse(result, {
			attestationId: body.attestation_id as string,
			confirmEvidenceDigest: body.confirm_evidence_digest as string | undefined,
		});
	} catch (error) {
		const fallback =
			body.confirm_evidence_digest === undefined
				? "qualification_unavailable"
				: "qualification_outcome_unknown";
		if (!(error instanceof RemoteCoordinatorRequestError)) throw new Error(fallback);
		const code = [
			"invalid_input",
			"unavailable",
			"preview_changed",
			"qualification_conflict",
			"qualification_invalid_input",
			"qualification_unavailable",
			"qualification_outcome_unknown",
			"unauthorized",
			"rate_limited",
			"body_too_large",
		].includes(error.code)
			? error.code
			: fallback;
		// Fixed diagnostics only: no remote body, credential, transport message or cause.
		throw new RemoteCoordinatorRequestError(error.status, code);
	}
}

/**
 * The coordinator address an invitation carries. The people who receive the
 * invitation refuse an address their devices will not use, so it is refused here.
 */
function inviteCoordinatorUrl(value: string): string {
	if (!value) throw new Error("Coordinator URL required.");
	assertCoordinatorUrlAccepted(value);
	return value;
}

function inviteUrlWarnings(rawUrl: string | null | undefined): string[] {
	const value = String(rawUrl ?? "").trim();
	if (!value) return [];
	let hostname = "";
	try {
		hostname = new URL(buildBaseUrl(value)).hostname.trim().toLowerCase();
	} catch {
		return [
			"Coordinator URL could not be parsed. Double-check that teammates can reach it before sharing this invite.",
		];
	}
	hostname = hostname.replace(/^\[/, "").replace(/\]$/, "");
	if (!hostname) return [];
	if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") {
		return [
			"Invite uses a localhost coordinator URL. It will only work on the same machine unless you replace it with a reachable hostname or IP.",
		];
	}
	if (hostname.endsWith(".local")) {
		return [
			"Invite uses a local-network coordinator hostname. Teammates outside that network may not be able to join.",
		];
	}
	if (hostname.includes(":")) {
		const normalized = hostname.toLowerCase();
		if (normalized === "::1") {
			return [
				"Invite uses a localhost coordinator URL. It will only work on the same machine unless you replace it with a reachable hostname or IP.",
			];
		}
		if (normalized.startsWith("fd7a:115c:a1e0:")) {
			return [
				"Invite uses a ULA/Tailnet-style coordinator IPv6 address. This can be correct for private-network teams, but other teammates may not be able to join unless they share that network.",
			];
		}
		if (normalized.startsWith("fc") || normalized.startsWith("fd")) {
			return [
				"Invite uses a private-network coordinator IPv6 address. This is fine for LAN-only or VPN-only teams, but teammates outside that network may not be able to join.",
			];
		}
		if (
			normalized.startsWith("fe8") ||
			normalized.startsWith("fe9") ||
			normalized.startsWith("fea") ||
			normalized.startsWith("feb")
		) {
			return [
				"Invite uses a link-local coordinator IPv6 address. It usually only works on the same local network segment.",
			];
		}
	}
	const ipv4Match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (!ipv4Match) return [];
	const octets = ipv4Match.slice(1).map((part) => Number.parseInt(part, 10));
	if (octets.some((part) => !Number.isFinite(part) || part < 0 || part > 255)) {
		return [
			"Invite uses an unusual coordinator IP address. Double-check that teammates can reach it before sharing this invite.",
		];
	}
	const a = octets[0] ?? -1;
	const b = octets[1] ?? -1;
	const isPrivate =
		a === 10 ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		a === 127 ||
		(a === 169 && b === 254);
	if (isPrivate) {
		return [
			"Invite uses a private-network coordinator IP address. This is fine for LAN-only teams, but teammates outside that network may not be able to join.",
		];
	}
	if (a === 100 && b >= 64 && b <= 127) {
		return [
			"Invite uses a CGNAT/Tailscale-style coordinator IP address. This can be correct for Tailnet-only teams, but other teammates may not be able to join unless they share that network.",
		];
	}
	return [];
}

async function requireLocalActiveGroup(
	store: BetterSqliteCoordinatorStore,
	groupId: string,
): Promise<void> {
	const group = await store.getGroup(groupId);
	if (!group) throw new Error(`Group not found: ${groupId}`);
	if (group.archived_at) throw new Error(`Group is archived: ${groupId}`);
}

async function localScopeForGroup(
	store: BetterSqliteCoordinatorStore,
	groupId: string,
	scopeId: string,
): Promise<CoordinatorScope | null> {
	await requireLocalActiveGroup(store, groupId);
	return (
		(await store.listScopes({ groupId, includeInactive: true })).find(
			(scope) => scope.scope_id === scopeId,
		) ?? null
	);
}

export async function coordinatorCreateGroupAction(opts: {
	groupId: string;
	displayName?: string | null;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorGroup> {
	const groupId = String(opts.groupId ?? "").trim();
	if (!groupId) throw new Error("Group id required.");
	const remote = opts.remoteUrl ?? null;
	const adminSecret = opts.adminSecret ?? null;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"POST",
			`${stripTrailingSlashes(remote)}/v1/admin/groups`,
			adminSecret,
			{ group_id: groupId, display_name: opts.displayName ?? null },
		);
		const group = payload?.group;
		if (!group || typeof group !== "object")
			throw new Error("Remote coordinator did not return group payload.");
		return group as CoordinatorGroup;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		await store.createGroup(groupId, opts.displayName ?? null);
		const group = await store.getGroup(groupId);
		if (!group) throw new Error(`Failed to create group: ${groupId}`);
		return group;
	} finally {
		await store.close();
	}
}

export async function coordinatorRenameGroupAction(opts: {
	groupId: string;
	displayName: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorGroup | null> {
	const groupId = String(opts.groupId ?? "").trim();
	const displayName = String(opts.displayName ?? "").trim();
	if (!groupId || !displayName) throw new Error("group_id and display_name are required.");
	const remote = opts.remoteUrl ?? null;
	const adminSecret = opts.adminSecret ?? null;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		let payload: Record<string, unknown> | null;
		try {
			payload = await remoteRequest(
				"POST",
				`${stripTrailingSlashes(remote)}/v1/admin/groups/rename`,
				adminSecret,
				{ group_id: groupId, display_name: displayName },
			);
		} catch (error) {
			if (error instanceof Error && error.message.includes("group_not_found")) return null;
			throw error;
		}
		const group = payload?.group;
		return group && typeof group === "object" ? (group as CoordinatorGroup) : null;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		const ok = await store.renameGroup(groupId, displayName);
		if (!ok) return null;
		return await store.getGroup(groupId);
	} finally {
		await store.close();
	}
}

export async function coordinatorArchiveGroupAction(opts: {
	groupId: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorGroup | null> {
	const groupId = String(opts.groupId ?? "").trim();
	if (!groupId) throw new Error("Group id required.");
	const remote = opts.remoteUrl ?? null;
	const adminSecret = opts.adminSecret ?? null;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		let payload: Record<string, unknown> | null;
		try {
			payload = await remoteRequest(
				"POST",
				`${stripTrailingSlashes(remote)}/v1/admin/groups/archive`,
				adminSecret,
				{ group_id: groupId },
			);
		} catch (error) {
			if (isAlreadyArchivedRemoteError(error)) return null;
			throw error;
		}
		return archivedGroupFromPayload(payload, groupId);
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		const ok = await store.archiveGroup(groupId);
		if (!ok) return null;
		return await store.getGroup(groupId);
	} finally {
		await store.close();
	}
}

/** The coordinator that an admin action writes to. `remoteUrl` is "" for a local one. */
interface ActionTarget {
	readonly remoteUrl: string;
	readonly adminSecret: string;
	readonly dbPath?: string | null;
}

const actionTarget = (
	remoteUrl: string | null | undefined,
	adminSecret: string | null | undefined,
	dbPath: string | null | undefined,
): ActionTarget => ({ remoteUrl: remoteUrl ?? "", adminSecret: adminSecret ?? "", dbPath });

async function isAdoptedForCheck(
	db: Database,
	target: ActionTarget,
	groupId: string,
): Promise<boolean> {
	// What a hosted coordinator says is recorded from the Space list that the check accepted.
	const { remoteUrl: coordinatorUrl } = target;
	if (coordinatorUrl) return isAdoptedCoordinatorGroup(db, { coordinatorUrl, groupId });
	const store = new BetterSqliteCoordinatorStore(target.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return (await store.readGroupAccessState(groupId)) === "adopted";
	} finally {
		await store.close();
	}
}

function restoredAccessReaders(
	db: Database,
	target: ActionTarget,
	groupId: string,
	{ archivedGroup = false } = {},
): RestoredAccessReaders {
	// A local coordinator's records can be read whether or not the group is archived.
	const listing = {
		...target,
		groupId,
		requireList: true,
		archivedGroup: archivedGroup || !target.remoteUrl,
	};
	const group = { coordinatorUrl: target.remoteUrl, groupId };
	let listed: SpaceListAnswer = null;
	const spaceList = {
		...listing,
		includeInactive: true,
		onAnswer: (answer: SpaceListAnswer) => {
			listed = answer;
		},
	};
	return {
		cliOption: coordinatorCliOption(target),
		isAdopted: () => {
			// The check asks once it has accepted the list, so a rejected one records nothing.
			rememberAdoption(db, group, listed);
			return isAdoptedForCheck(db, target, groupId);
		},
		listSpaces: () => waitingForReadLimit(() => coordinatorListScopesAction(spaceList)),
		listMembers: (scopeId) =>
			waitingForReadLimit(() => coordinatorListScopeMembershipsAction({ ...listing, scopeId })),
	};
}

/** The CLI option that sends a command to the coordinator of this action. */
function coordinatorCliOption({ remoteUrl, dbPath }: ActionTarget): string {
	if (!remoteUrl) return `--db-path ${shellWord(dbPath ?? DEFAULT_COORDINATOR_DB_PATH)}`;
	return `--remote-url ${shellWord(shownCoordinatorUrl(remoteUrl))}`;
}

/** The coordinator's address without any user name, password or query that it carries. */
export function shownCoordinatorUrl(remoteUrl: string): string {
	const { origin, pathname } = new URL(buildBaseUrl(remoteUrl));
	return `${origin}${pathname.replace(/\/+$/u, "")}`;
}

const MAX_READ_WAITS = 10;
const MAX_READ_WAIT_S = 60;

/** A check of many Spaces can use up the coordinator's read limit, so it waits when told to. */
async function waitingForReadLimit<T>(read: () => Promise<T>, waits = MAX_READ_WAITS): Promise<T> {
	try {
		return await read();
	} catch (error) {
		const isLimit = error instanceof RemoteCoordinatorRequestError && error.status === 429;
		const seconds = isLimit ? Number(error.retryAfterS) : Number.NaN;
		if (waits === 0 || !(seconds >= 0 && seconds <= MAX_READ_WAIT_S)) throw error;
		await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
		return waitingForReadLimit(read, waits - 1);
	}
}

const isActiveSpace = (space: CoordinatorScope) => space.status === "active";

/** The check of one action. Null skips it: the action gives no access back. */
async function checkRestoredAccess(
	deviceDb: Database | null,
	target: ActionTarget,
	access: (RestoredAccess & { archivedGroup?: boolean }) | null,
): Promise<void> {
	if (!access || !hasSharingRecords(deviceDb)) return;
	const readers = restoredAccessReaders(deviceDb, target, access.groupId, access);
	await requireRestoredAccessAdmitted(deviceDb, readers, access).catch(rethrowArchivedGroup);
}

/** A hosted coordinator lists nothing of an archived group, so other actions wait for unarchive. */
function rethrowArchivedGroup(error: unknown): never {
	if (error instanceof RemoteCoordinatorRequestError && error.code === "group_archived")
		throw new Error("Nothing was saved. This group is archived. Unarchive it, then try again.");
	throw error;
}

/** What making the Space active gives back, or null for an update that doesn't. */
function spaceActivation(groupId: string, scopeId: string, status: string | null | undefined) {
	if (String(status ?? "").trim() !== "active") return null;
	const restores = (space: CoordinatorScope) => space.scope_id === scopeId && !isActiveSpace(space);
	return { groupId, restores };
}

async function checkJoinApproval(
	deviceDb: Database | null,
	target: ActionTarget,
	{ approve, requestId }: { approve: boolean; requestId: string },
): Promise<void> {
	if (!approve || !hasSharingRecords(deviceDb)) return;
	const request = await findPendingJoinRequest(target, requestId);
	// Every group's pending requests were read. An ID that none of them has is reviewed or unknown,
	// and neither can become pending, so the coordinator answers without saving anything.
	if (!request) return;
	await checkRestoredAccess(deviceDb, target, { ...request, restores: isActiveSpace });
}

/** The pending request with this ID, looked for in every group. */
async function findPendingJoinRequest(target: ActionTarget, requestId: string) {
	// Archived groups too: their requests are still pending, and the check says to unarchive.
	const listing = { ...target, includeArchived: true, requireWellFormed: true };
	const groups = await waitingForReadLimit(() => coordinatorListGroupsAction(listing));
	for (const { group_id: groupId } of groups) {
		const pending = await waitingForReadLimit(() =>
			coordinatorListJoinRequestsAction({ ...target, groupId, requireList: true }),
		);
		if (!pending.every(isReadableJoinRequest)) throw new Error("coordinator_response_invalid");
		const found = pending.find((request) => request.request_id === requestId);
		if (found) return { groupId, deviceId: found.device_id };
	}
	return null;
}

const isReadableJoinRequest = (request: CoordinatorJoinRequest) =>
	[request.request_id, request.device_id].every((id) => typeof id === "string" && id.trim() !== "");

/** A coordinator from before archived reads answers `group_archived`. */
const rethrowArchivedRead = (archivedGroup: boolean | undefined) => (error: unknown) => {
	const isOld =
		archivedGroup &&
		error instanceof RemoteCoordinatorRequestError &&
		error.code === "group_archived";
	if (!isOld) throw error;
	throw new Error(
		"Nothing was saved. This coordinator can't list the Spaces of an archived group, so this device can't check them. Update the coordinator, then try again.",
	);
};

async function requireLocalGroupToRead(
	store: BetterSqliteCoordinatorStore,
	groupId: string,
	archivedGroup: boolean | undefined,
): Promise<void> {
	if (!archivedGroup) await requireLocalActiveGroup(store, groupId);
}

async function localScopeToRead(
	store: BetterSqliteCoordinatorStore,
	{ groupId, scopeId }: { groupId: string; scopeId: string },
	archivedGroup: boolean | undefined,
) {
	if (!archivedGroup) return localScopeForGroup(store, groupId, scopeId);
	const spaces = await store.listScopes({ groupId, includeInactive: true });
	return spaces.find((space) => space.scope_id === scopeId) ?? null;
}

const listQuery = (flags: Readonly<Record<string, boolean | undefined>>) => {
	const set = Object.keys(flags).filter((flag) => flags[flag]);
	return set.length > 0 ? `?${set.map((flag) => `${flag}=1`).join("&")}` : "";
};

export async function coordinatorUnarchiveGroupAction(opts: {
	/** This device's database, which holds what it refuses. Null when it has none. */
	deviceDb: Database | null;
	groupId: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorGroup | null> {
	const groupId = String(opts.groupId ?? "").trim();
	if (!groupId) throw new Error("Group id required.");
	const remote = opts.remoteUrl ?? null;
	const adminSecret = opts.adminSecret ?? null;
	await checkRestoredAccess(opts.deviceDb, actionTarget(remote, adminSecret, opts.dbPath), {
		groupId,
		archivedGroup: true,
		restores: isActiveSpace,
	});
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		let payload: Record<string, unknown> | null;
		try {
			payload = await remoteRequest(
				"POST",
				`${stripTrailingSlashes(remote)}/v1/admin/groups/unarchive`,
				adminSecret,
				{ group_id: groupId },
			);
		} catch (error) {
			if (error instanceof Error && error.message.includes("group_not_found_or_not_archived"))
				return null;
			throw error;
		}
		const group = payload?.group;
		return group && typeof group === "object" ? (group as CoordinatorGroup) : null;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		const ok = await store.unarchiveGroup(groupId);
		if (!ok) return null;
		return await store.getGroup(groupId);
	} finally {
		await store.close();
	}
}

/** A reply that lists groups, or an error. A missing list or a malformed entry is never read as "no groups". */
function wellFormedGroupList(payload: Record<string, unknown> | null): CoordinatorGroup[] {
	const items = payload?.items;
	if (!Array.isArray(items)) throw new Error("coordinator_group_list_malformed");
	return items.map((row) => {
		const groupId = (row as { group_id?: unknown } | null)?.group_id;
		if (!isCanonicalCoordinatorIdentifier(groupId)) {
			throw new Error("coordinator_group_list_malformed");
		}
		return row as CoordinatorGroup;
	});
}

export async function coordinatorListGroupsAction(opts?: {
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
	includeArchived?: boolean;
	/** Throw on a reply that is not a well-formed group list, for callers that need every group. */
	requireWellFormed?: boolean;
	timeoutS?: number;
}): Promise<CoordinatorGroup[]> {
	const remote = opts?.remoteUrl ?? null;
	const adminSecret = opts?.adminSecret ?? null;
	const includeArchived = opts?.includeArchived === true;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"GET",
			`${stripTrailingSlashes(remote)}/v1/admin/groups${includeArchived ? "?include_archived=1" : ""}`,
			adminSecret,
			undefined,
			undefined,
			opts?.timeoutS,
		);
		if (opts?.requireWellFormed) return wellFormedGroupList(payload);
		return Array.isArray(payload?.items)
			? payload.items.filter(
					(row): row is CoordinatorGroup => Boolean(row) && typeof row === "object",
				)
			: [];
	}
	const store = new BetterSqliteCoordinatorStore(opts?.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.listGroups(includeArchived);
	} finally {
		await store.close();
	}
}

export async function coordinatorCreateLegacyTeamCompletionAction(opts: {
	groupId: string;
	manifest: CoordinatorLegacyTeamCompletionManifestV1;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
	timeoutS?: number;
}): Promise<CoordinatorLegacyTeamCompletionWriteResult> {
	const [groupId] = normalizeCoordinatorLegacyTeamCompletionGroupIds([opts.groupId]);
	if (!groupId) throw new Error("completion_manifest_invalid");
	const manifest = normalizeCoordinatorLegacyTeamCompletionManifest(opts.manifest);
	const target = coordinatorRemoteTarget();
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : target.remoteUrl);
	const adminSecret = opts.adminSecret === undefined ? target.adminSecret : opts.adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"POST",
			`${stripTrailingSlashes(remote)}/v1/admin/legacy-team-completions`,
			adminSecret,
			{ group_id: groupId, manifest },
			undefined,
			opts.timeoutS,
		);
		if ((payload?.status !== "created" && payload?.status !== "existing") || !payload.manifest) {
			throw new Error("coordinator_completion_response_malformed");
		}
		let responseManifest: CoordinatorLegacyTeamCompletionManifestV1;
		try {
			responseManifest = normalizeCoordinatorLegacyTeamCompletionManifest(payload.manifest);
		} catch {
			throw new Error("coordinator_completion_response_malformed");
		}
		if (
			canonicalCoordinatorLegacyTeamCompletionManifestJson(responseManifest) !==
			canonicalCoordinatorLegacyTeamCompletionManifestJson(manifest)
		) {
			throw new Error("coordinator_completion_response_malformed");
		}
		return {
			status: payload.status,
			manifest: responseManifest,
		};
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.createLegacyTeamCompletion(groupId, manifest);
	} finally {
		await store.close();
	}
}

export async function coordinatorGetLegacyTeamCompletionAction(opts: {
	groupId: string;
	candidateRef: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
	timeoutS?: number;
}): Promise<CoordinatorLegacyTeamCompletionManifestV1 | null> {
	const [groupId] = normalizeCoordinatorLegacyTeamCompletionGroupIds([opts.groupId]);
	const candidateRef = normalizeCoordinatorLegacyTeamCompletionCandidateRef(opts.candidateRef);
	if (!groupId) throw new Error("completion_manifest_invalid");
	const target = coordinatorRemoteTarget();
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : target.remoteUrl);
	const adminSecret = opts.adminSecret === undefined ? target.adminSecret : opts.adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		try {
			const payload = await remoteRequest(
				"GET",
				`${stripTrailingSlashes(remote)}/v1/admin/legacy-team-completions?group_id=${encodeURIComponent(groupId)}&candidate_ref=${encodeURIComponent(candidateRef)}`,
				adminSecret,
				undefined,
				undefined,
				opts.timeoutS,
			);
			let manifest: CoordinatorLegacyTeamCompletionManifestV1;
			try {
				manifest = normalizeCoordinatorLegacyTeamCompletionManifest(payload?.manifest);
				requireCoordinatorLegacyTeamCompletionTeamBinding(manifest);
				requireCoordinatorLegacyTeamCompletionCandidateBinding(manifest, groupId);
			} catch {
				throw new Error("coordinator_completion_response_malformed");
			}
			if (manifest.candidate_ref !== candidateRef) {
				throw new Error("coordinator_completion_response_malformed");
			}
			return manifest;
		} catch (error) {
			if (
				error instanceof RemoteCoordinatorRequestError &&
				error.status === 404 &&
				error.code === "completion_not_found"
			) {
				return null;
			}
			throw error;
		}
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.getLegacyTeamCompletion(groupId, candidateRef);
	} finally {
		await store.close();
	}
}

export async function coordinatorListLegacyTeamCompletionsAction(opts: {
	groupIds: string[];
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
	timeoutS?: number;
}): Promise<CoordinatorLegacyTeamCompletionRecord[]> {
	const groupIds = normalizeCoordinatorLegacyTeamCompletionGroupIds(opts.groupIds);
	if (groupIds.length === 0) return [];
	const target = coordinatorRemoteTarget();
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : target.remoteUrl);
	const adminSecret = opts.adminSecret === undefined ? target.adminSecret : opts.adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"POST",
			`${stripTrailingSlashes(remote)}/v1/admin/legacy-team-completions/query`,
			adminSecret,
			{ group_ids: groupIds },
			undefined,
			opts.timeoutS,
			COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BATCH_RESPONSE_BYTES,
		);
		if (
			!Array.isArray(payload?.items) ||
			payload.items.length > COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_RECORDS
		) {
			throw new Error("coordinator_completion_response_malformed");
		}
		const allowedGroups = new Set(groupIds);
		const seenWinners = new Set<string>();
		return payload.items.map((value) => {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				throw new Error("coordinator_completion_response_malformed");
			}
			const item = value as Record<string, unknown>;
			const groupId = String(item.group_id ?? "");
			if (!allowedGroups.has(groupId)) throw new Error("coordinator_completion_group_mismatch");
			let manifest: CoordinatorLegacyTeamCompletionManifestV1;
			try {
				manifest = normalizeCoordinatorLegacyTeamCompletionManifest(item.manifest);
				requireCoordinatorLegacyTeamCompletionTeamBinding(manifest);
				requireCoordinatorLegacyTeamCompletionCandidateBinding(manifest, groupId);
			} catch {
				throw new Error("coordinator_completion_response_malformed");
			}
			const winnerKey = `${groupId}\0${manifest.candidate_ref}`;
			if (seenWinners.has(winnerKey)) {
				throw new Error("coordinator_completion_response_malformed");
			}
			seenWinners.add(winnerKey);
			return {
				group_id: groupId,
				manifest,
			};
		});
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.listLegacyTeamCompletions(groupIds);
	} finally {
		await store.close();
	}
}

/**
 * The rows of a list answer, without the ones that aren't objects. A caller that requires a list
 * gets an error for a missing list or such a row, instead of a shorter one.
 */
function listedRows<Row>(
	payload: Record<string, unknown> | null,
	{ requireList = false }: { requireList?: boolean },
): Row[] {
	const items = payload?.items;
	const rows = Array.isArray(items)
		? items.filter((row) => Boolean(row) && typeof row === "object")
		: [];
	if (requireList && (!Array.isArray(items) || rows.length !== items.length))
		throw new Error("coordinator_response_invalid");
	return rows as Row[];
}

export async function coordinatorListScopesAction(opts: {
	groupId: string;
	/** Read an archived group too, which a coordinator only does when asked. */
	archivedGroup?: boolean;
	includeInactive?: boolean;
	/** Throw when the answer has no list, instead of reading it as an empty one. */
	requireList?: boolean;
	/** What a hosted coordinator says beside the list. */
	onAnswer?: (answer: SpaceListAnswer) => void;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorScope[]> {
	const groupId = String(opts.groupId ?? "").trim();
	if (!groupId) throw new Error("Group id required.");
	const target = coordinatorRemoteTarget();
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : target.remoteUrl);
	const adminSecret = opts.adminSecret ?? target.adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const query = listQuery({
			include_inactive: opts.includeInactive,
			archived_group: opts.archivedGroup,
		});
		const payload = await remoteRequest(
			"GET",
			`${stripTrailingSlashes(remote)}/v1/admin/groups/${encodeURIComponent(groupId)}/scopes${query}`,
			adminSecret,
		).catch(rethrowArchivedRead(opts.archivedGroup));
		opts.onAnswer?.(payload);
		return listedRows<CoordinatorScope>(payload, opts);
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		await requireLocalGroupToRead(store, groupId, opts.archivedGroup);
		return await store.listScopes({ groupId, includeInactive: opts.includeInactive === true });
	} finally {
		await store.close();
	}
}

interface GroupQuestion {
	readonly coordinatorUrl: string;
	readonly adminSecret: string;
	readonly groupId: string;
	readonly work?: AdminWork;
}

/** The coordinator's Space list for a group, or null when there is no usable answer. */
async function askForSpaceList(opts: GroupQuestion) {
	// A query or fragment would take in the route, and the secret would go to another path.
	const base = normalizedCoordinatorId(opts.coordinatorUrl);
	if (!base || /[?#]/.test(opts.coordinatorUrl)) return null;
	const url = `${base}/v1/admin/groups/${encodeURIComponent(opts.groupId.trim())}/scopes`;
	const { work } = opts;
	const read = () => remoteRequest("GET", url, opts.adminSecret);
	if (!work) return read().catch(() => null);
	return work
		.send(() => {
			work.countRequest();
			return read();
		})
		.catch((error: unknown) => {
			if (isRequestLimit(error)) throw error;
			return null;
		});
}

/** What an admin reads where a confirmation that every admin device is updated isn't needed. */
export const OLD_ADMIN_DEVICE_NOTICE =
	"An admin device that isn't updated may report a failed sharing change and stop syncing with a device it didn't expect. The coordinator doesn't let it remove that device's access. Updating it doesn't restart syncing that it already stopped.";

/**
 * Whether the coordinator says that it refuses the background sharing job's endings in adopted
 * groups. When it does, show the notice above and send `admin_devices_upgraded` without asking
 * the admin. No answer, or anything but `true`, means that the admin has to confirm. Ask again
 * right before the write, and don't keep an earlier answer.
 */
export async function readCoordinatorRefusesJobEndings(opts: {
	coordinatorUrl: string;
	adminSecret: string;
	groupId: string;
}): Promise<boolean> {
	return (await askForSpaceList(opts))?.refuses_job_endings === true;
}

/**
 * The group's state for this device: `adopted` when the coordinator says so now or ever did. Null
 * when there is nothing to go by, because no answer came or it has no state. With `work`, it waits
 * for the coordinator's request limit, and throws when that wait didn't help.
 */
export async function readCoordinatorGroupAccess(
	db: Database,
	opts: GroupQuestion,
): Promise<GroupAccessState | null> {
	const state = await askForGroupAccess(db, opts);
	return state === "not_reported" ? null : state;
}

/**
 * The group's state for what an accepted Team invitation may do. A coordinator that answers
 * without a state is older than adoption, so its group is `open`, unless this device has recorded
 * the group as adopted. Null when no usable answer came, or the coordinator couldn't read the state.
 */
export async function readGroupAccessForInvitations(
	db: Database,
	opts: { coordinatorUrl: string; adminSecret: string; groupId: string },
): Promise<GroupAccessState | null> {
	const state = await askForGroupAccess(db, opts);
	return state === "not_reported" ? "open" : state;
}

const isSpaceList = (items: unknown) =>
	Array.isArray(items) && items.every((space) => typeof space?.scope_id === "string");

type SpaceListAnswer = Record<string, unknown> | null;

/** The record of an adoption is permanent, so it takes a complete answer. */
function rememberAdoption(db: Database, group: CoordinatorGroupAddress, answer: SpaceListAnswer) {
	if (answer?.group_access === "adopted" && isSpaceList(answer.items))
		rememberAdoptedCoordinatorGroup(db, group);
}

async function askForGroupAccess(
	db: Database,
	opts: GroupQuestion,
): Promise<GroupAccessState | "not_reported" | null> {
	const group = { coordinatorUrl: opts.coordinatorUrl, groupId: opts.groupId.trim() };
	if (isAdoptedCoordinatorGroup(db, group)) return "adopted";
	const list = await askForSpaceList(opts);
	const answer = list?.group_access;
	const isComplete = isSpaceList(list?.items);
	rememberAdoption(db, group, list);
	// Another read can have recorded the adoption while this one waited.
	if (isAdoptedCoordinatorGroup(db, group)) return "adopted";
	if (answer === "open" || answer === "frozen") return answer;
	if (answer !== undefined || !list || !isComplete) return null;
	// A coordinator that reports states also says this, and leaves out a state it couldn't read.
	return list.refuses_job_endings === undefined ? "not_reported" : null;
}

export async function coordinatorCreateScopeAction(opts: {
	groupId: string;
	scopeId: string;
	label: string;
	kind?: string | null;
	authorityType?: string | null;
	coordinatorId?: string | null;
	manifestIssuerDeviceId?: string | null;
	membershipEpoch?: number | null;
	manifestHash?: string | null;
	status?: string | null;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorScope> {
	const groupId = String(opts.groupId ?? "").trim();
	const scopeId = String(opts.scopeId ?? "").trim();
	const label = String(opts.label ?? "").trim();
	if (!groupId || !scopeId || !label)
		throw new Error("group_id, scope_id, and label are required.");
	const target = coordinatorRemoteTarget();
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : target.remoteUrl);
	const adminSecret = opts.adminSecret ?? target.adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"POST",
			`${stripTrailingSlashes(remote)}/v1/admin/groups/${encodeURIComponent(groupId)}/scopes`,
			adminSecret,
			{
				scope_id: scopeId,
				label,
				kind: opts.kind ?? null,
				authority_type: opts.authorityType ?? null,
				coordinator_id: opts.coordinatorId ?? null,
				manifest_issuer_device_id: opts.manifestIssuerDeviceId ?? null,
				membership_epoch: opts.membershipEpoch ?? null,
				manifest_hash: opts.manifestHash ?? null,
				status: opts.status ?? null,
			},
		);
		const scope = payload?.scope;
		if (!scope || typeof scope !== "object") {
			throw new Error("Remote coordinator did not return scope payload.");
		}
		return scope as CoordinatorScope;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		await requireLocalActiveGroup(store, groupId);
		return await store.createScope({
			scopeId,
			label,
			kind: opts.kind ?? null,
			authorityType: opts.authorityType ?? null,
			coordinatorId: opts.coordinatorId ?? null,
			groupId,
			manifestIssuerDeviceId: opts.manifestIssuerDeviceId ?? null,
			membershipEpoch: opts.membershipEpoch ?? null,
			manifestHash: opts.manifestHash ?? null,
			status: opts.status ?? null,
		});
	} finally {
		await store.close();
	}
}

interface CoordinatorRemoteAdmin {
	remoteUrl: string;
	adminSecret: string;
}

function projectSpacesUrl(remote: CoordinatorRemoteAdmin, groupId: string): string {
	const group = String(groupId ?? "").trim();
	if (!group || !remote.remoteUrl || !remote.adminSecret)
		throw new Error("group_id, coordinator URL, and admin secret are required.");
	return `${stripTrailingSlashes(remote.remoteUrl)}/v1/admin/groups/${encodeURIComponent(group)}/project-spaces`;
}

/** A group's Project-to-Space records, as the coordinator admin sees them (ADR 0009). */
export async function coordinatorListProjectSpacesAction(
	opts: CoordinatorRemoteAdmin & { groupId: string },
): Promise<CoordinatorProjectSpaceRecord[]> {
	const payload = await remoteRequest(
		"GET",
		projectSpacesUrl(opts, opts.groupId),
		opts.adminSecret,
	);
	if (!Array.isArray(payload?.items)) throw new Error("Remote coordinator did not return records.");
	return payload.items as CoordinatorProjectSpaceRecord[];
}

/**
 * The group's records with one Project's last change, a deletion included. An older coordinator
 * leaves the change out. It reads as null, and that coordinator can't write a reviewed change.
 */
export async function coordinatorReadProjectSpaceAction(
	opts: CoordinatorRemoteAdmin & { groupId: string; projectName: string },
): Promise<{
	records: CoordinatorProjectSpaceRecord[];
	lastChange: number | null;
	/** Null from a coordinator that can't check access revisions when it writes. */
	accessRevisions: ReadonlyMap<string, number> | null;
}> {
	const query = new URLSearchParams({ project_name: opts.projectName });
	const url = `${projectSpacesUrl(opts, opts.groupId)}?${query}`;
	const payload = await remoteRequest("GET", url, opts.adminSecret);
	if (!Array.isArray(payload?.items)) throw new Error("Remote coordinator did not return records.");
	return {
		records: payload.items as CoordinatorProjectSpaceRecord[],
		lastChange: typeof payload.last_change === "number" ? payload.last_change : null,
		accessRevisions: accessRevisionsFrom(payload.space_access_revisions),
	};
}

function accessRevisionsFrom(value: unknown): ReadonlyMap<string, number> | null {
	if (value === undefined) return null;
	const items = Array.isArray(value) ? (value as Array<Record<string, unknown> | null>) : null;
	const valid = items?.every(
		(item) => typeof item?.scope_id === "string" && Number.isSafeInteger(item.revision),
	);
	if (!items || !valid) throw new Error("Remote coordinator did not return access revisions.");
	return new Map(items.map((item) => [String(item?.scope_id), Number(item?.revision)]));
}

/** Each check has its own path, so a coordinator without it answers 404 instead of writing. */
function projectSpaceWriteUrl(
	url: string,
	opts: { reviewedAudience?: unknown; reviewedAccessRevisions?: unknown },
): string {
	if (!opts.reviewedAudience) return url;
	return opts.reviewedAccessRevisions ? `${url}/reviewed-access` : `${url}/reviewed`;
}

/** Whether the answer to a write names this very change, which a proxy's answer doesn't. */
function acknowledges(
	change: unknown,
	sent: {
		effectId: string;
		projectName: string;
		scopeId: string | null;
		approvedRemotes: string[];
	},
): boolean {
	const stored = change as Partial<Record<string, unknown>> | null | undefined;
	const remotes = (value: unknown) =>
		Array.isArray(value) ? JSON.stringify([...new Set(value)].sort()) : null;
	return (
		stored?.effect_id === sent.effectId &&
		stored.project_name === sent.projectName &&
		stored.to_scope_id === sent.scopeId &&
		remotes(stored.approved_remotes) === remotes(sent.approvedRemotes)
	);
}

/**
 * Records a Project's Space. Returns "unchanged" when deleting a record that doesn't exist, or
 * when an older coordinator refuses to write the record it already has; a replayed effect id with the same request returns its original change as "recorded". With an
 * `expectedRevision` (null: no record), returns "conflict" when the record is no longer at it. With
 * a `reviewedAudience`, the coordinator refuses unless the affected Spaces still have exactly those
 * members and the Project's last change is still `reviewedLastChange`. A coordinator that can't
 * check them answers 404 and writes nothing. A write that checks access revisions also throws
 * unless the answer holds the change that it sent: the write may or may not have happened.
 */
export async function coordinatorSetProjectSpaceAction(
	opts: CoordinatorRemoteAdmin & {
		groupId: string;
		projectName: string;
		/** The Project's Space, or null to delete its record. */
		scopeId: string | null;
		approvedRemotes: string[];
		effectId: string;
		expectedRevision?: number | null;
		/** Other Spaces the Project's memories sit in, which the change also notifies. */
		sourceScopeIds?: readonly string[];
		/** Every current member of the old, new and source Spaces, as the admin reviewed them. */
		reviewedAudience?: readonly ReviewedSpaceMember[];
		/** Given only with `reviewedAudience`, for a coordinator that can check them. */
		reviewedAccessRevisions?: readonly ReviewedSpaceRevision[];
		/** The Project's last change when it was reviewed, or null for none. */
		reviewedLastChange?: number | null;
	},
): Promise<"recorded" | "unchanged" | "conflict"> {
	const url = projectSpacesUrl(opts, opts.groupId);
	try {
		const writeUrl = projectSpaceWriteUrl(url, opts);
		const answer = await remoteRequest("POST", writeUrl, opts.adminSecret, {
			project_name: opts.projectName,
			scope_id: opts.scopeId,
			approved_remotes: opts.approvedRemotes,
			effect_id: opts.effectId,
			...(opts.expectedRevision === undefined ? {} : { expected_revision: opts.expectedRevision }),
			...(opts.sourceScopeIds?.length ? { source_scope_ids: opts.sourceScopeIds } : {}),
			...(opts.reviewedAudience
				? {
						reviewed_audience: opts.reviewedAudience,
						reviewed_last_change: opts.reviewedLastChange,
					}
				: {}),
			...(opts.reviewedAccessRevisions
				? { reviewed_access_revisions: opts.reviewedAccessRevisions }
				: {}),
		});
		if (opts.reviewedAccessRevisions && !acknowledges(answer?.change, opts))
			throw new Error("project_space_write_unacknowledged");
		return "recorded";
	} catch (error) {
		if (error instanceof RemoteCoordinatorRequestError && error.code === "project_space_unchanged")
			return "unchanged";
		if (
			error instanceof RemoteCoordinatorRequestError &&
			error.code === "project_space_revision_conflict"
		)
			return "conflict";
		throw error;
	}
}

export async function coordinatorUpdateScopeAction(opts: {
	/** This device's database, which holds what it refuses. Null when it has none. */
	deviceDb: Database | null;
	groupId: string;
	scopeId: string;
	label?: string | null;
	kind?: string | null;
	authorityType?: string | null;
	coordinatorId?: string | null;
	manifestIssuerDeviceId?: string | null;
	membershipEpoch?: number | null;
	manifestHash?: string | null;
	status?: string | null;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorScope | null> {
	const groupId = String(opts.groupId ?? "").trim();
	const scopeId = String(opts.scopeId ?? "").trim();
	if (!groupId || !scopeId) throw new Error("group_id and scope_id are required.");
	const target = coordinatorRemoteTarget();
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : target.remoteUrl);
	const adminSecret = opts.adminSecret ?? target.adminSecret;
	await checkRestoredAccess(
		opts.deviceDb,
		actionTarget(remote, adminSecret, opts.dbPath),
		spaceActivation(groupId, scopeId, opts.status),
	);
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		let payload: Record<string, unknown> | null;
		try {
			payload = await remoteRequest(
				"PATCH",
				`${stripTrailingSlashes(remote)}/v1/admin/groups/${encodeURIComponent(groupId)}/scopes/${encodeURIComponent(scopeId)}`,
				adminSecret,
				{
					label: opts.label ?? undefined,
					kind: opts.kind ?? undefined,
					authority_type: opts.authorityType ?? undefined,
					coordinator_id: opts.coordinatorId ?? undefined,
					manifest_issuer_device_id: opts.manifestIssuerDeviceId ?? undefined,
					membership_epoch: opts.membershipEpoch ?? undefined,
					manifest_hash: opts.manifestHash ?? undefined,
					status: opts.status ?? undefined,
				},
			);
		} catch (error) {
			if (error instanceof Error && error.message.includes("scope_not_found")) return null;
			throw error;
		}
		const scope = payload?.scope;
		return scope && typeof scope === "object" ? (scope as CoordinatorScope) : null;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		const existing = await localScopeForGroup(store, groupId, scopeId);
		if (!existing) return null;
		return await store.updateScope({
			scopeId,
			label: opts.label,
			kind: opts.kind,
			authorityType: opts.authorityType,
			coordinatorId: opts.coordinatorId,
			groupId,
			manifestIssuerDeviceId: opts.manifestIssuerDeviceId,
			membershipEpoch: opts.membershipEpoch,
			manifestHash: opts.manifestHash,
			status: opts.status,
		});
	} finally {
		await store.close();
	}
}

export async function coordinatorListScopeMembershipsAction(opts: {
	groupId: string;
	/** Read an archived group too, which a coordinator only does when asked. */
	archivedGroup?: boolean;
	scopeId: string;
	includeRevoked?: boolean;
	/** Throw when the answer has no list, instead of reading it as an empty one. */
	requireList?: boolean;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorScopeMembership[]> {
	const groupId = String(opts.groupId ?? "").trim();
	const scopeId = String(opts.scopeId ?? "").trim();
	if (!groupId || !scopeId) throw new Error("group_id and scope_id are required.");
	const target = coordinatorRemoteTarget();
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : target.remoteUrl);
	const adminSecret = opts.adminSecret ?? target.adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const query = listQuery({
			include_revoked: opts.includeRevoked,
			archived_group: opts.archivedGroup,
		});
		const payload = await remoteRequest(
			"GET",
			`${stripTrailingSlashes(remote)}/v1/admin/groups/${encodeURIComponent(groupId)}/scopes/${encodeURIComponent(scopeId)}/members${query}`,
			adminSecret,
		).catch(rethrowArchivedRead(opts.archivedGroup));
		return listedRows<CoordinatorScopeMembership>(payload, opts);
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		if (!(await localScopeToRead(store, { groupId, scopeId }, opts.archivedGroup))) {
			throw new Error(`Scope not found: ${scopeId}`);
		}
		return await store.listScopeMemberships(scopeId, opts.includeRevoked === true);
	} finally {
		await store.close();
	}
}

export async function coordinatorGrantScopeMembershipAction(
	opts: CoordinatorGrantScopeMembershipInput & {
		groupId: string;
		dbPath?: string | null;
		remoteUrl?: string | null;
		adminSecret?: string | null;
	},
): Promise<CoordinatorScopeMembership> {
	const groupId = String(opts.groupId ?? "").trim();
	const scopeId = String(opts.scopeId ?? "").trim();
	const deviceId = String(opts.deviceId ?? "").trim();
	const effectId = normalizeMembershipEffectId(opts.effectId);
	if (!groupId || !scopeId || !deviceId) {
		throw new Error("group_id, scope_id, and device_id are required.");
	}
	const target = coordinatorRemoteTarget();
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : target.remoteUrl);
	const adminSecret = opts.adminSecret ?? target.adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"POST",
			`${stripTrailingSlashes(remote)}/v1/admin/groups/${encodeURIComponent(groupId)}/scopes/${encodeURIComponent(scopeId)}/members`,
			adminSecret,
			{
				effect_id: effectId,
				device_id: deviceId,
				role: opts.role ?? null,
				membership_epoch: opts.membershipEpoch ?? null,
				coordinator_id: opts.coordinatorId ?? null,
				manifest_issuer_device_id: opts.manifestIssuerDeviceId ?? null,
				manifest_hash: opts.manifestHash ?? null,
				signed_manifest_json: opts.signedManifestJson ?? null,
			},
			opts.actorId ?? null,
		);
		const membership = payload?.membership;
		if (!membership || typeof membership !== "object") {
			throw new Error("Remote coordinator did not return membership payload.");
		}
		return membership as CoordinatorScopeMembership;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		try {
			return await store.grantScopeMembership({
				effectId,
				scopeId,
				deviceId,
				role: opts.role ?? null,
				membershipEpoch: opts.membershipEpoch ?? null,
				coordinatorId: opts.coordinatorId ?? null,
				groupId,
				manifestIssuerDeviceId: opts.manifestIssuerDeviceId ?? null,
				manifestHash: opts.manifestHash ?? null,
				signedManifestJson: opts.signedManifestJson ?? null,
				actorType: opts.actorType ?? "admin",
				actorId: opts.actorId ?? null,
			});
		} catch (error) {
			if (error instanceof CoordinatorMembershipError && error.code === "scope_not_found") {
				throw new Error(`Scope not found: ${scopeId}`);
			}
			if (error instanceof CoordinatorMembershipError && error.code === "scope_inactive") {
				throw new Error(`Scope is not active: ${scopeId}`);
			}
			throw error;
		}
	} finally {
		await store.close();
	}
}

/**
 * A grant that an admin makes by hand, which this device's sharing records are asked about first.
 * Sharing's own grants already follow those records, so they call the grant action itself.
 */
export async function coordinatorDirectGrantAction(
	opts: Parameters<typeof coordinatorGrantScopeMembershipAction>[0] & {
		/** This device's database, which holds what it refuses. Null when it has none. */
		deviceDb: Database | null;
	},
): Promise<CoordinatorScopeMembership> {
	const { deviceDb, ...request } = opts;
	// Resolved once, so that the check and the grant go to the same coordinator. "" means this
	// device's own, which a null would resolve again.
	const configured = coordinatorRemoteTarget();
	const fallback = request.dbPath ? null : configured.remoteUrl;
	const grant = {
		...request,
		remoteUrl: request.remoteUrl ?? fallback ?? "",
		adminSecret: request.adminSecret ?? configured.adminSecret ?? "",
	};
	await checkDirectGrant(deviceDb, grant);
	return coordinatorGrantScopeMembershipAction(grant);
}

async function checkDirectGrant(
	deviceDb: Database | null,
	grant: Parameters<typeof coordinatorGrantScopeMembershipAction>[0],
): Promise<void> {
	if (!hasSharingRecords(deviceDb)) return;
	const ids = [grant.groupId, grant.scopeId, grant.deviceId].map((id) => String(id ?? "").trim());
	const [groupId = "", scopeId = "", deviceId = ""] = ids;
	// The grant itself says that one of these is missing.
	if (ids.includes("")) return;
	const target = actionTarget(grant.remoteUrl ?? "", grant.adminSecret ?? "", grant.dbPath);
	const readers = restoredAccessReaders(deviceDb, target, groupId);
	const access = { scopeId, deviceId };
	await requireGrantAdmitted(deviceDb, readers, access).catch(rethrowArchivedGroup);
}

/** False when there was no access to remove. Only an older coordinator refuses an archived group. */
function revokeFailure(error: unknown): false {
	if (error instanceof RemoteCoordinatorRequestError && error.code === "group_archived")
		throw new Error(
			"Nothing was removed. This coordinator can't remove access in an archived group. Update the coordinator, then try again.",
		);
	if (error instanceof Error && error.message.includes("membership_not_found")) return false;
	throw error;
}

export async function coordinatorRevokeScopeMembershipAction(
	opts: CoordinatorRevokeScopeMembershipInput & {
		groupId: string;
		dbPath?: string | null;
		remoteUrl?: string | null;
		adminSecret?: string | null;
	},
): Promise<boolean> {
	const groupId = String(opts.groupId ?? "").trim();
	const scopeId = String(opts.scopeId ?? "").trim();
	const deviceId = String(opts.deviceId ?? "").trim();
	const effectId = normalizeMembershipEffectId(opts.effectId);
	if (!groupId || !scopeId || !deviceId) {
		throw new Error("group_id, scope_id, and device_id are required.");
	}
	const target = coordinatorRemoteTarget();
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : target.remoteUrl);
	const adminSecret = opts.adminSecret ?? target.adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		try {
			await remoteRequest(
				"POST",
				`${stripTrailingSlashes(remote)}/v1/admin/groups/${encodeURIComponent(groupId)}/scopes/${encodeURIComponent(scopeId)}/members/${encodeURIComponent(deviceId)}/revoke`,
				adminSecret,
				{
					effect_id: effectId,
					membership_epoch: opts.membershipEpoch ?? null,
					manifest_hash: opts.manifestHash ?? null,
					signed_manifest_json: opts.signedManifestJson ?? null,
				},
				opts.actorId ?? null,
			);
		} catch (error) {
			return revokeFailure(error);
		}
		return true;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.revokeScopeMembership({
			effectId,
			scopeId,
			deviceId,
			groupId,
			membershipEpoch: opts.membershipEpoch ?? null,
			manifestHash: opts.manifestHash ?? null,
			signedManifestJson: opts.signedManifestJson ?? null,
			actorType: opts.actorType ?? "admin",
			actorId: opts.actorId ?? null,
		});
	} finally {
		await store.close();
	}
}

export async function coordinatorEnrollDeviceAction(opts: {
	/** This device's database, which holds what it refuses. Null when it has none. */
	deviceDb: Database | null;
	groupId: string;
	deviceId: string;
	fingerprint: string;
	publicKey: string;
	displayName?: string | null;
	dbPath?: string | null;
}): Promise<CoordinatorEnrollment> {
	const groupId = String(opts.groupId ?? "").trim();
	const deviceId = String(opts.deviceId ?? "").trim();
	const fingerprint = String(opts.fingerprint ?? "").trim();
	const publicKey = String(opts.publicKey ?? "").trim();
	if (!groupId || !deviceId || !fingerprint || !publicKey) {
		throw new Error("group_id, device_id, fingerprint, and public_key are required.");
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		if (!(await store.getGroup(groupId))) throw new Error(`Group not found: ${groupId}`);
		await checkRestoredAccess(opts.deviceDb, actionTarget("", "", opts.dbPath), {
			groupId,
			deviceId,
			restores: isActiveSpace,
		});
		await store.enrollDevice(groupId, {
			deviceId,
			fingerprint,
			publicKey,
			displayName: opts.displayName ?? null,
		});
		const enrollment = await store.getEnrollment(groupId, deviceId);
		if (!enrollment) throw new Error(`Failed to enroll device: ${deviceId}`);
		return enrollment;
	} finally {
		await store.close();
	}
}

/** What is known of an enrollment right after it was saved. */
type HostedEnrollment = Pick<
	CoordinatorEnrollment,
	"group_id" | "device_id" | "fingerprint" | "public_key" | "display_name" | "enabled"
>;

/**
 * Enrolls a device on a hosted coordinator. The route there creates a group that doesn't exist and
 * writes over an enrollment, so both are read first: nothing is sent for an unknown or archived
 * group, or for a device that the group already has.
 */
export async function coordinatorEnrollHostedDeviceAction(opts: {
	/** This device's database, which holds what it refuses. Null when it has none. */
	deviceDb: Database | null;
	groupId: string;
	deviceId: string;
	fingerprint: string;
	publicKey: string;
	displayName?: string | null;
	remoteUrl: string;
	adminSecret: string;
}): Promise<{ enrollment: HostedEnrollment; alreadyEnrolled: boolean }> {
	const { remoteUrl, adminSecret, deviceDb } = opts;
	const remote = { remoteUrl, adminSecret };
	const groupId = String(opts.groupId ?? "").trim();
	const deviceId = String(opts.deviceId ?? "").trim();
	const fingerprint = String(opts.fingerprint ?? "").trim();
	const publicKey = String(opts.publicKey ?? "").trim();
	if (!groupId || !deviceId || !fingerprint || !publicKey) {
		throw new Error("group_id, device_id, fingerprint, and public_key are required.");
	}
	await requireHostedGroup(remote, groupId);
	const find = async () =>
		(await coordinatorListDevicesAction({ ...remote, groupId, includeDisabled: true })).find(
			(device) => device.device_id === deviceId,
		);
	const existing = await find();
	if (existing) {
		if (!existing.enabled) throw new Error("device_disabled");
		if (existing.fingerprint !== fingerprint) throw new Error("device_enrolled_with_another_key");
		return { enrollment: existing, alreadyEnrolled: true };
	}
	await checkRestoredAccess(deviceDb, actionTarget(remoteUrl, adminSecret, null), {
		groupId,
		deviceId,
		restores: isActiveSpace,
	});
	const saved = {
		group_id: groupId,
		device_id: deviceId,
		fingerprint,
		public_key: publicKey,
		display_name: opts.displayName ?? null,
	};
	const answer = await remoteRequest(
		"POST",
		`${stripTrailingSlashes(remoteUrl)}/v1/admin/devices`,
		adminSecret,
		saved,
	);
	// A proxy can answer 200 or 204 without passing the request on.
	if (answer?.ok !== true) throw new Error("The coordinator didn't confirm the enrollment.");
	// Not read back: a failed read would report a failure for an enrollment that was saved.
	return { enrollment: { ...saved, enabled: 1 }, alreadyEnrolled: false };
}

async function requireHostedGroup(
	remote: { remoteUrl: string; adminSecret: string },
	groupId: string,
): Promise<void> {
	const groups = await coordinatorListGroupsAction({
		...remote,
		includeArchived: true,
		requireWellFormed: true,
	});
	const group = groups.find((each) => each.group_id === groupId);
	if (!group) throw new Error(`Group not found: ${groupId}`);
	if (group.archived_at) throw new Error("This group is archived. Unarchive it, then try again.");
}

async function collectDeviceRemovals(
	readPage: (beforeSeq?: number) => Promise<CoordinatorDeviceRemovalListResult>,
	groupId?: string,
): Promise<CoordinatorDeviceRemovalListItem[]> {
	const rows: CoordinatorDeviceRemovalListItem[] = [];
	let beforeSeq: number | undefined;
	for (;;) {
		const page = await readPage(beforeSeq);
		for (const row of page.items) {
			if (groupId === undefined || row.group_id === groupId) rows.push(row);
		}
		if (page.next_before_seq === null) return rows;
		beforeSeq = page.next_before_seq;
	}
}

export async function coordinatorListRemovedDevicesAction(opts: {
	groupId?: string;
	dbPath?: string;
	includeBlocked?: boolean;
	remote?: { url: string; adminSecret: string; timeoutS?: number; deadlineMs?: number };
}): Promise<CoordinatorDeviceRemovalListItem[]> {
	const { groupId, includeBlocked, remote } = opts;
	if (remote) {
		return collectDeviceRemovals(async (beforeSeq) => {
			const endpoint = new URL(`${stripTrailingSlashes(remote.url)}/v1/admin/devices/removals`);
			if (beforeSeq !== undefined) endpoint.searchParams.set("before_seq", String(beforeSeq));
			if (includeBlocked) endpoint.searchParams.set("include_blocked", "1");
			let timeoutS = remote.timeoutS;
			if (remote.deadlineMs !== undefined) {
				const remainingS = (remote.deadlineMs - Date.now()) / 1000;
				if (remainingS <= 0) throw new Error("device_removal_unavailable");
				timeoutS = Math.min(timeoutS ?? remainingS, remainingS);
			}
			const payload = await remoteRequest(
				"GET",
				endpoint.toString(),
				remote.adminSecret,
				undefined,
				undefined,
				timeoutS,
			);
			return parseDeviceRemovalListPage(payload, beforeSeq, { includeBlocked });
		}, groupId);
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH, {
		existingOnly: true,
	});
	try {
		return await collectDeviceRemovals(
			(beforeSeq) => store.listDeviceRemovals({ beforeSeq, includeBlocked }),
			groupId,
		);
	} finally {
		await store.close();
	}
}

export async function coordinatorListDevicesAction(opts: {
	groupId: string;
	includeDisabled?: boolean;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
	timeoutS?: number;
}): Promise<CoordinatorEnrollment[]> {
	const groupId = String(opts.groupId ?? "").trim();
	if (!groupId) throw new Error("Group id required.");
	const remote = opts.remoteUrl ?? null;
	const adminSecret = opts.adminSecret ?? null;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"GET",
			`${stripTrailingSlashes(remote)}/v1/admin/devices?group_id=${encodeURIComponent(groupId)}&include_disabled=${opts.includeDisabled ? "1" : "0"}`,
			adminSecret,
			undefined,
			undefined,
			opts.timeoutS,
		);
		if (!Array.isArray(payload?.items)) {
			throw new Error("coordinator_device_list_malformed");
		}
		if (payload.items.length > 500) throw new Error("coordinator_response_too_large");
		return payload.items.map((row) => {
			if (!row || typeof row !== "object" || Array.isArray(row)) {
				throw new Error("coordinator_device_list_malformed");
			}
			const record = row as Record<string, unknown>;
			const identityId = record.identity_id ?? null;
			const displayName = record.display_name ?? null;
			if (
				record.group_id !== groupId ||
				!isCanonicalCoordinatorIdentifier(record.device_id) ||
				typeof record.public_key !== "string" ||
				typeof record.fingerprint !== "string" ||
				(identityId !== null && !isCanonicalCoordinatorIdentifier(identityId)) ||
				(displayName !== null && typeof displayName !== "string") ||
				typeof record.enabled !== "number" ||
				typeof record.created_at !== "string"
			) {
				throw new Error("coordinator_device_list_malformed");
			}
			const enrollment: CoordinatorEnrollment = {
				group_id: groupId,
				device_id: record.device_id,
				public_key: record.public_key,
				fingerprint: record.fingerprint,
				identity_id: identityId,
				display_name: displayName,
				enabled: record.enabled,
				created_at: record.created_at,
			};
			return { ...enrollment, ...remoteEnrollmentExtras(record) };
		});
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.listEnrolledDevices(groupId, opts.includeDisabled === true);
	} finally {
		await store.close();
	}
}

/** Optional fields; older coordinators omit them, and malformed values are dropped, never trusted. */
function remoteEnrollmentExtras(record: Record<string, unknown>): Partial<CoordinatorEnrollment> {
	const extras: Partial<CoordinatorEnrollment> = {};
	if (isCanonicalCoordinatorIdentifier(record.ownership_identity_id))
		extras.ownership_identity_id = record.ownership_identity_id;
	if (record.service_role === "relay_health_probe") extras.service_role = record.service_role;
	if (record.revoked === true) extras.revoked = true;
	if (isRejoinTimestamp(record.rejoined_at_ms)) extras.rejoined_at_ms = record.rejoined_at_ms;
	const capabilities = record.presence_capabilities;
	if (
		typeof record.presence_expires_at !== "string" ||
		!capabilities ||
		typeof capabilities !== "object" ||
		Array.isArray(capabilities)
	)
		return extras;
	extras.presence_expires_at = record.presence_expires_at;
	extras.presence_capabilities = selectDeviceListingCapabilities(
		capabilities as Record<string, unknown>,
	);
	return extras;
}

function isCanonicalCoordinatorIdentifier(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 256 &&
		value === value.trim() &&
		!/[\p{Cc}\p{Cf}]/u.test(value)
	);
}

export interface CoordinatorConsumedTeamInvite {
	invite_id: string;
	group_id: string;
	policy_team_id: string;
	assigned_identity_id: string;
	recipient_actor_id: string;
	recipient_display_name?: string | null;
	recipient_device_display_name?: string | null;
	bound_device_id: string;
	consumed_at: string;
}

function requiredConsumedTeamInviteText(value: unknown, maxLength = 2048): string {
	if (
		typeof value !== "string" ||
		!value ||
		value !== value.trim() ||
		value.length > maxLength ||
		/[\p{Cc}\p{Cf}]/u.test(value)
	) {
		throw new Error("coordinator_consumed_team_invite_invalid");
	}
	return value;
}

function isCanonicalConsumedTeamInviteTimestamp(value: string): boolean {
	const parsed = new Date(value);
	if (Number.isNaN(parsed.getTime())) return false;
	const canonical = parsed.toISOString();
	return value === canonical || value === canonical.replace(/\.000Z$/u, "Z");
}

function optionalConsumedTeamInviteDisplayName(value: unknown, field: string): string | null {
	if (value == null || typeof value !== "string") return null;
	try {
		return normalizeIdentityDisplayName(value, field);
	} catch {
		return null;
	}
}

function consumedTeamInvites(
	invites: Array<Partial<CoordinatorInvite>>,
): CoordinatorConsumedTeamInvite[] {
	return invites
		.filter((invite) => invite.invite_kind === "team_member" && invite.consumed_at != null)
		.map((invite) => {
			const assignedIdentityId = invite.assigned_identity_id;
			const recipientActorId = invite.recipient_actor_id;
			if (
				!isCoordinatorAssignedIdentityId(assignedIdentityId) ||
				!isCoordinatorAssignedIdentityId(recipientActorId) ||
				assignedIdentityId !== recipientActorId
			) {
				throw new Error("coordinator_consumed_team_invite_invalid");
			}
			const consumedAt = requiredConsumedTeamInviteText(invite.consumed_at);
			if (!isCanonicalConsumedTeamInviteTimestamp(consumedAt)) {
				throw new Error("coordinator_consumed_team_invite_invalid");
			}
			const recipientDisplayName = optionalConsumedTeamInviteDisplayName(
				invite.recipient_display_name,
				"recipient_display_name",
			);
			const recipientDeviceDisplayName = optionalConsumedTeamInviteDisplayName(
				invite.recipient_device_display_name,
				"device_display_name",
			);
			const row: CoordinatorConsumedTeamInvite = {
				invite_id: requiredConsumedTeamInviteText(invite.invite_id, 256),
				group_id: requiredConsumedTeamInviteText(invite.group_id),
				policy_team_id: requiredConsumedTeamInviteText(invite.policy_team_id, 256),
				assigned_identity_id: assignedIdentityId,
				recipient_actor_id: recipientActorId,
				bound_device_id: requiredConsumedTeamInviteText(invite.bound_device_id, 256),
				consumed_at: consumedAt,
				...(recipientDisplayName == null ? {} : { recipient_display_name: recipientDisplayName }),
				...(recipientDeviceDisplayName == null
					? {}
					: { recipient_device_display_name: recipientDeviceDisplayName }),
			};
			if (Object.values(row).some((value) => !value)) {
				throw new Error("coordinator_consumed_team_invite_invalid");
			}
			return row;
		})
		.toSorted(
			(left, right) =>
				left.consumed_at.localeCompare(right.consumed_at) ||
				left.invite_id.localeCompare(right.invite_id),
		);
}

export async function coordinatorListConsumedTeamInvitesAction(opts: {
	groupId: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorConsumedTeamInvite[]> {
	const groupId = String(opts.groupId ?? "").trim();
	if (!groupId) throw new Error("Group id required.");
	const remote = opts.remoteUrl ?? null;
	const adminSecret = opts.adminSecret ?? null;
	let invites: Array<Partial<CoordinatorInvite>>;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"GET",
			`${stripTrailingSlashes(remote)}/v1/admin/invites?group_id=${encodeURIComponent(groupId)}`,
			adminSecret,
		);
		if (
			!Array.isArray(payload?.items) ||
			payload.items.some((row) => !row || typeof row !== "object" || Array.isArray(row))
		) {
			throw new Error("coordinator_invite_list_malformed");
		}
		invites = payload.items as Array<Partial<CoordinatorInvite>>;
	} else {
		const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
		try {
			invites = await store.listInvites(groupId);
		} finally {
			await store.close();
		}
	}
	if (invites.some((invite) => invite.group_id !== groupId)) {
		throw new Error("coordinator_invite_group_mismatch");
	}
	return consumedTeamInvites(invites);
}

interface CoordinatorReviewedRecipientInviteEvidenceBase {
	invite_id: string;
	group_id: string;
	bound_device_id: string;
	bound_public_key: string;
	bound_fingerprint: string;
	recipient_actor_id: string;
	consumed_at: string;
	reviewed_preview_digest: string;
}

/** Token-free proof that a recipient invite remains reviewed and bound after consumption. */
export type CoordinatorReviewedRecipientInviteEvidence =
	| (CoordinatorReviewedRecipientInviteEvidenceBase & {
			invite_kind: "team_member";
			policy_team_id: string;
			assigned_identity_id: string;
	  })
	| (CoordinatorReviewedRecipientInviteEvidenceBase & {
			invite_kind: "add_device";
			target_identity_id: string;
	  });

function requiredInviteText(value: unknown, maxLength = 2048): string {
	if (
		typeof value !== "string" ||
		!value ||
		value !== value.trim() ||
		value.length > maxLength ||
		/[\p{Cc}\p{Cf}]/u.test(value)
	) {
		throw new Error("coordinator_reviewed_recipient_invite_invalid");
	}
	return value;
}

function isCanonicalInviteTimestamp(value: string): boolean {
	const parsed = new Date(value);
	if (Number.isNaN(parsed.getTime())) return false;
	const canonical = parsed.toISOString();
	return value === canonical || value === canonical.replace(/\.000Z$/u, "Z");
}

async function reviewedRecipientInviteEvidence(
	invite: Partial<CoordinatorInvite>,
): Promise<CoordinatorReviewedRecipientInviteEvidence | null> {
	if (invite.invite_kind !== "team_member" && invite.invite_kind !== "add_device") return null;
	if (invite.consumed_at == null) return null;
	if (invite.revoked_at != null) return null;
	const common = {
		invite_id: requiredInviteText(invite.invite_id),
		group_id: requiredInviteText(invite.group_id),
		bound_device_id: requiredInviteText(invite.bound_device_id, 256),
		bound_public_key: requiredInviteText(invite.bound_public_key),
		bound_fingerprint: requiredInviteText(invite.bound_fingerprint),
		recipient_actor_id: requiredInviteText(invite.recipient_actor_id, 256),
		consumed_at: requiredInviteText(invite.consumed_at),
		reviewed_preview_digest: requiredInviteText(invite.reviewed_preview_digest),
	};
	if (
		!isCanonicalInviteTimestamp(common.consumed_at) ||
		!/^[a-f0-9]{64}$/u.test(common.reviewed_preview_digest) ||
		fingerprintPublicKey(common.bound_public_key) !== common.bound_fingerprint
	) {
		throw new Error("coordinator_reviewed_recipient_invite_invalid");
	}
	if (invite.invite_kind === "team_member") {
		const policyTeamId = requiredInviteText(invite.policy_team_id, 256);
		const assignedIdentityId = requiredInviteText(invite.assigned_identity_id, 256);
		if (
			invite.target_identity_id !== null ||
			!isCoordinatorAssignedIdentityId(assignedIdentityId) ||
			common.recipient_actor_id !== assignedIdentityId
		) {
			throw new Error("coordinator_reviewed_recipient_invite_invalid");
		}
		await parseStoredRecipientReviewedIntent(invite.reviewed_intent_json, {
			target: { kind: "team_member", policyTeamId },
			digest: common.reviewed_preview_digest,
		}).catch(() => {
			throw new Error("coordinator_reviewed_recipient_invite_invalid");
		});
		return {
			...common,
			invite_kind: "team_member",
			policy_team_id: policyTeamId,
			assigned_identity_id: assignedIdentityId,
		};
	}
	const targetIdentityId = requiredInviteText(invite.target_identity_id, 256);
	if (
		invite.policy_team_id !== null ||
		invite.assigned_identity_id !== null ||
		common.recipient_actor_id !== targetIdentityId
	) {
		throw new Error("coordinator_reviewed_recipient_invite_invalid");
	}
	await parseStoredRecipientReviewedIntent(invite.reviewed_intent_json, {
		target: { kind: "add_device", targetIdentityId },
		digest: common.reviewed_preview_digest,
	}).catch(() => {
		throw new Error("coordinator_reviewed_recipient_invite_invalid");
	});
	return {
		...common,
		invite_kind: "add_device",
		target_identity_id: targetIdentityId,
	};
}

/** List fail-closed recipient bootstrap evidence from a local or remote coordinator store. */
export async function coordinatorListReviewedRecipientInviteEvidenceAction(opts: {
	groupId: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorReviewedRecipientInviteEvidence[]> {
	const groupId = String(opts.groupId ?? "").trim();
	if (!groupId) throw new Error("Group id required.");
	const remote = opts.remoteUrl ?? null;
	const adminSecret = opts.adminSecret ?? null;
	let invites: Array<Partial<CoordinatorInvite>>;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"GET",
			`${stripTrailingSlashes(remote)}/v1/admin/invites?group_id=${encodeURIComponent(groupId)}`,
			adminSecret,
		);
		if (
			!Array.isArray(payload?.items) ||
			payload.items.some((row) => !row || typeof row !== "object" || Array.isArray(row))
		) {
			throw new Error("coordinator_invite_list_malformed");
		}
		invites = payload.items as Array<Partial<CoordinatorInvite>>;
	} else {
		const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
		try {
			invites = await store.listInvites(groupId);
		} finally {
			await store.close();
		}
	}
	if (invites.some((invite) => invite.group_id !== groupId)) {
		throw new Error("coordinator_invite_group_mismatch");
	}
	const evidence = await Promise.all(invites.map(reviewedRecipientInviteEvidence));
	return evidence
		.filter((item): item is CoordinatorReviewedRecipientInviteEvidence => item != null)
		.toSorted(
			(left, right) =>
				left.consumed_at.localeCompare(right.consumed_at) ||
				left.invite_id.localeCompare(right.invite_id),
		);
}

export async function coordinatorRenameDeviceAction(opts: {
	groupId: string;
	deviceId: string;
	displayName: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorEnrollment | null> {
	const groupId = String(opts.groupId ?? "").trim();
	const deviceId = String(opts.deviceId ?? "").trim();
	const requestedDisplayName = String(opts.displayName ?? "").trim();
	if (!groupId || !deviceId || !requestedDisplayName) {
		throw new Error("group_id, device_id, and display_name are required.");
	}
	const displayName = normalizeHumanPresentationName(requestedDisplayName, "display_name");
	const remote = opts.remoteUrl ?? coordinatorRemoteTarget().remoteUrl;
	const adminSecret = opts.adminSecret ?? coordinatorRemoteTarget().adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		let payload: Record<string, unknown> | null;
		try {
			payload = await remoteRequest(
				"POST",
				`${stripTrailingSlashes(remote)}/v1/admin/devices/rename`,
				adminSecret,
				{ group_id: groupId, device_id: deviceId, display_name: displayName },
			);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.includes("(404)") &&
				error.message.includes("device_not_found")
			) {
				return null;
			}
			throw error;
		}
		const device = payload?.device;
		return device && typeof device === "object" ? (device as CoordinatorEnrollment) : null;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		const ok = await store.renameDevice(groupId, deviceId, displayName);
		if (!ok) return null;
		const active = await store.getEnrollment(groupId, deviceId);
		if (active) return active;
		const all = await store.listEnrolledDevices(groupId, true);
		return all.find((device) => device.device_id === deviceId) ?? null;
	} finally {
		await store.close();
	}
}

export async function coordinatorDisableDeviceAction(opts: {
	groupId: string;
	deviceId: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<boolean> {
	const groupId = String(opts.groupId ?? "").trim();
	const deviceId = String(opts.deviceId ?? "").trim();
	if (!groupId || !deviceId) throw new Error("group_id and device_id are required.");
	const remote = opts.remoteUrl ?? coordinatorRemoteTarget().remoteUrl;
	const adminSecret = opts.adminSecret ?? coordinatorRemoteTarget().adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		try {
			await remoteRequest(
				"POST",
				`${stripTrailingSlashes(remote)}/v1/admin/devices/disable`,
				adminSecret,
				{ group_id: groupId, device_id: deviceId },
			);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.includes("(404)") &&
				error.message.includes("device_not_found")
			) {
				return false;
			}
			throw error;
		}
		return true;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.setDeviceEnabled(groupId, deviceId, false);
	} finally {
		await store.close();
	}
}

/**
 * False for a device that the coordinator doesn't have. Otherwise throws, and a refusal that
 * names Spaces is thrown as the error that says why in words.
 */
function remoteEnableFailure(error: unknown): false {
	if (!(error instanceof Error)) throw error;
	if (error.message.includes("(404)") && error.message.includes("device_not_found")) return false;
	const answer = error instanceof RemoteCoordinatorRequestError ? error.refusedSpaces : null;
	throw CoordinatorTurnOnRefusedError.fromAnswer(answer) ?? error;
}

export async function coordinatorEnableDeviceAction(opts: {
	/** This device's database, which holds what it refuses. Null when it has none. */
	deviceDb: Database | null;
	groupId: string;
	deviceId: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<boolean> {
	const groupId = String(opts.groupId ?? "").trim();
	const deviceId = String(opts.deviceId ?? "").trim();
	if (!groupId || !deviceId) throw new Error("group_id and device_id are required.");
	const remote = opts.remoteUrl ?? coordinatorRemoteTarget().remoteUrl;
	const adminSecret = opts.adminSecret ?? coordinatorRemoteTarget().adminSecret;
	await checkRestoredAccess(opts.deviceDb, actionTarget(remote, adminSecret, opts.dbPath), {
		groupId,
		deviceId,
		restores: isActiveSpace,
	});
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		try {
			await remoteRequest(
				"POST",
				`${stripTrailingSlashes(remote)}/v1/admin/devices/enable`,
				adminSecret,
				{ group_id: groupId, device_id: deviceId },
			);
		} catch (error) {
			return remoteEnableFailure(error);
		}
		return true;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.setDeviceEnabled(groupId, deviceId, true);
	} finally {
		await store.close();
	}
}

export async function coordinatorRemoveDeviceAction(opts: {
	groupId: string;
	deviceId: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<boolean> {
	const groupId = String(opts.groupId ?? "").trim();
	const deviceId = String(opts.deviceId ?? "").trim();
	if (!groupId || !deviceId) throw new Error("group_id and device_id are required.");
	const remote = opts.remoteUrl ?? coordinatorRemoteTarget().remoteUrl;
	const adminSecret = opts.adminSecret ?? coordinatorRemoteTarget().adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		try {
			await remoteRequest(
				"POST",
				`${stripTrailingSlashes(remote)}/v1/admin/devices/remove`,
				adminSecret,
				{ group_id: groupId, device_id: deviceId },
			);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.includes("(404)") &&
				error.message.includes("device_not_found")
			) {
				return false;
			}
			throw error;
		}
		return true;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.removeDevice(groupId, deviceId);
	} finally {
		await store.close();
	}
}

/** Refuses an invitation to specific Projects while they're paused, or without its reviewed context. */
function assertProjectInviteAllowed(
	opts: Parameters<typeof coordinatorCreateInviteAction>[0],
): void {
	if (EXACT_PROJECT_SHARES_PAUSED && (opts.operationId || opts.inviteKind === "project_share"))
		throw new ProjectSharesPausedError();
	if (
		opts.operationId &&
		(!opts.reviewedProjectSetDigest ||
			!opts.inviterActorId ||
			!opts.inviterDisplayName ||
			!opts.inviterDeviceId ||
			!opts.pendingPersonId ||
			!opts.projectSummaries?.length ||
			!opts.projectIntent?.length)
	) {
		throw new Error("project_invite_context_required");
	}
}

export async function coordinatorCreateInviteAction(opts: {
	groupId: string;
	coordinatorUrl?: string | null;
	policy: string;
	ttlHours: number;
	createdBy?: string | null;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
	operationId?: string | null;
	reviewedProjectSetDigest?: string | null;
	inviterActorId?: string | null;
	inviterDisplayName?: string | null;
	inviterDeviceId?: string | null;
	pendingPersonId?: string | null;
	projectSummaries?: Array<{ display_name: string; existing_memory_count: number }> | null;
	projectIntent?: Array<{
		canonical_identity: string;
		display_name: string;
		existing_memory_count: number;
	}> | null;
	inviteKind?: "legacy_enrollment" | "project_share" | "team_member" | "add_device" | null;
	policyTeamId?: string | null;
	targetIdentityId?: string | null;
	reviewedPreviewDigest?: string | null;
	reviewedIntent?: unknown;
}): Promise<Record<string, unknown>> {
	if (!VALID_INVITE_POLICIES.has(opts.policy)) throw new Error(`Invalid policy: ${opts.policy}`);
	assertProjectInviteAllowed(opts);
	const inviteKind = opts.inviteKind ?? (opts.operationId ? "project_share" : "legacy_enrollment");
	if (
		(inviteKind === "team_member" &&
			(!opts.policyTeamId || !opts.reviewedPreviewDigest || opts.targetIdentityId)) ||
		(inviteKind === "add_device" &&
			(!opts.targetIdentityId || !opts.reviewedPreviewDigest || opts.policyTeamId)) ||
		(!["team_member", "add_device"].includes(inviteKind) &&
			Boolean(opts.policyTeamId || opts.targetIdentityId || opts.reviewedPreviewDigest))
	) {
		throw new Error("recipient_invite_context_required");
	}
	let reviewedIntent: RecipientReviewedIntentV1 | undefined;
	if (inviteKind === "team_member" || inviteKind === "add_device") {
		if (opts.reviewedIntent == null) throw new Error("recipient_invite_review_unavailable");
		try {
			reviewedIntent = await verifyRecipientReviewedIntent(opts.reviewedIntent, {
				target:
					inviteKind === "team_member"
						? { kind: "team_member", policyTeamId: String(opts.policyTeamId) }
						: { kind: "add_device", targetIdentityId: String(opts.targetIdentityId) },
				digest: String(opts.reviewedPreviewDigest),
			});
		} catch (error) {
			if (
				error instanceof RecipientReviewedIntentError &&
				error.code === "recipient_invite_intent_mismatch"
			) {
				throw error;
			}
			throw new Error("recipient_invite_review_unavailable");
		}
	} else if (opts.reviewedIntent != null) {
		throw new Error("recipient_invite_context_required");
	}
	const expiresAt = new Date(Date.now() + opts.ttlHours * 3600 * 1000).toISOString();
	const remote = opts.remoteUrl ?? coordinatorRemoteTarget().remoteUrl;
	const adminSecret = opts.adminSecret ?? coordinatorRemoteTarget().adminSecret;
	if (remote) {
		if (!adminSecret)
			throw new Error("Admin secret required to create invites via the coordinator API.");
		const payload = await remoteRequest(
			"POST",
			`${stripTrailingSlashes(remote)}/v1/admin/invites`,
			adminSecret,
			{
				group_id: opts.groupId,
				policy: opts.policy,
				expires_at: expiresAt,
				created_by: opts.createdBy ?? null,
				coordinator_url: inviteCoordinatorUrl(opts.coordinatorUrl || remote),
				operation_id: opts.operationId ?? null,
				reviewed_project_set_digest: opts.reviewedProjectSetDigest ?? null,
				inviter_actor_id: opts.inviterActorId ?? null,
				inviter_display_name: opts.inviterDisplayName ?? null,
				inviter_device_id: opts.inviterDeviceId ?? null,
				pending_person_id: opts.pendingPersonId ?? null,
				project_summaries: opts.projectSummaries ?? null,
				project_intent: opts.projectIntent ?? null,
				invite_kind: inviteKind,
				policy_team_id: opts.policyTeamId ?? null,
				target_identity_id: opts.targetIdentityId ?? null,
				reviewed_preview_digest: opts.reviewedPreviewDigest ?? null,
				reviewed_intent: reviewedIntent ?? null,
			},
		);
		const invite = payload?.invite;
		const inviteRecord =
			invite && typeof invite === "object" && !Array.isArray(invite)
				? (invite as Record<string, unknown>)
				: null;
		return {
			group_id: opts.groupId,
			invite_id: inviteRecord?.invite_id,
			operation_id: inviteRecord?.operation_id ?? null,
			reviewed_project_set_digest: inviteRecord?.reviewed_project_set_digest ?? null,
			invite_kind: inviteRecord?.invite_kind ?? inviteKind,
			policy_team_id: inviteRecord?.policy_team_id ?? opts.policyTeamId ?? null,
			target_identity_id: inviteRecord?.target_identity_id ?? opts.targetIdentityId ?? null,
			assigned_identity_id: inviteRecord?.assigned_identity_id ?? null,
			reviewed_preview_digest:
				inviteRecord?.reviewed_preview_digest ?? opts.reviewedPreviewDigest ?? null,
			encoded: payload?.encoded,
			link: payload?.link,
			payload: payload?.payload,
			warnings: inviteUrlWarnings(String(opts.coordinatorUrl || remote)),
			mode: "remote",
		};
	}
	const resolvedCoordinatorUrl = String(
		opts.coordinatorUrl ?? readCodememConfigFile().sync_coordinator_url ?? "",
	).trim();
	inviteCoordinatorUrl(resolvedCoordinatorUrl);
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		const group = await store.getGroup(opts.groupId);
		if (!group) throw new Error(`Group not found: ${opts.groupId}`);
		const invite = await store.createInvite({
			groupId: opts.groupId,
			policy: opts.policy,
			expiresAt,
			createdBy: opts.createdBy ?? null,
			operationId: opts.operationId ?? null,
			reviewedProjectSetDigest: opts.reviewedProjectSetDigest ?? null,
			inviterActorId: opts.inviterActorId ?? null,
			inviterDisplayName: opts.inviterDisplayName ?? null,
			inviterDeviceId: opts.inviterDeviceId ?? null,
			pendingPersonId: opts.pendingPersonId ?? null,
			projectSummaries: opts.projectSummaries ?? null,
			projectIntent: opts.projectIntent ?? null,
			inviteKind,
			policyTeamId: opts.policyTeamId ?? null,
			targetIdentityId: opts.targetIdentityId ?? null,
			reviewedPreviewDigest: opts.reviewedPreviewDigest ?? null,
			reviewedIntent,
		});
		const payload: InvitePayload = {
			v: 1,
			kind:
				invite.invite_kind === "team_member" || invite.invite_kind === "add_device"
					? invite.invite_kind
					: "coordinator_team_invite",
			coordinator_url: resolvedCoordinatorUrl,
			group_id: opts.groupId,
			policy: invite.policy,
			token: String(invite.token ?? ""),
			expires_at: invite.expires_at,
			team_name: (invite.team_name_snapshot as string) ?? null,
			...(invite.operation_id
				? {
						operation_id: invite.operation_id,
						inviter_name: invite.inviter_display_name ?? null,
						project_summaries: opts.projectSummaries ?? [],
					}
				: {}),
			...(invite.invite_kind === "team_member"
				? {
						policy_team_id: invite.policy_team_id ?? undefined,
						assigned_identity_id: invite.assigned_identity_id ?? undefined,
						reviewed_preview_digest: invite.reviewed_preview_digest ?? undefined,
					}
				: {}),
			...(invite.invite_kind === "add_device"
				? {
						target_identity_id: invite.target_identity_id ?? undefined,
						inviter_device_id: invite.inviter_device_id ?? undefined,
						reviewed_preview_digest: invite.reviewed_preview_digest ?? undefined,
					}
				: {}),
		};
		const encoded = encodeInvitePayload(payload);
		return {
			group_id: opts.groupId,
			invite_id: invite.invite_id,
			operation_id: invite.operation_id ?? null,
			reviewed_project_set_digest: invite.reviewed_project_set_digest ?? null,
			invite_kind: invite.invite_kind ?? inviteKind,
			policy_team_id: invite.policy_team_id ?? null,
			target_identity_id: invite.target_identity_id ?? null,
			assigned_identity_id: invite.assigned_identity_id ?? null,
			reviewed_preview_digest: invite.reviewed_preview_digest ?? null,
			encoded,
			link: inviteLink(encoded),
			payload,
			warnings: inviteUrlWarnings(resolvedCoordinatorUrl),
			mode: "local",
		};
	} finally {
		await store.close();
	}
}

export async function coordinatorCreateAddDeviceInviteAction(opts: {
	groupId: string;
	coordinatorUrl?: string | null;
	ttlHours: number;
	deviceId: string;
	keysDir?: string | null;
	remoteUrl?: string | null;
	reviewedPreviewDigest: string;
	reviewedIntent: RecipientReviewedIntentV1;
}): Promise<Record<string, unknown>> {
	const groupId = String(opts.groupId ?? "").trim();
	const deviceId = String(opts.deviceId ?? "").trim();
	const remote = String(
		opts.remoteUrl ?? opts.coordinatorUrl ?? coordinatorRemoteTarget().remoteUrl ?? "",
	).trim();
	if (!groupId) throw new Error("group_id_required");
	if (!deviceId) throw new Error("device_id_required");
	if (!remote) throw new Error("coordinator_not_configured");
	if (!Number.isInteger(opts.ttlHours) || opts.ttlHours < 1) throw new Error("ttl_hours_invalid");
	const reviewedPreviewDigest = String(opts.reviewedPreviewDigest ?? "").trim();
	if (!/^[a-f0-9]{64}$/u.test(reviewedPreviewDigest)) {
		throw new Error("reviewed_preview_digest_invalid");
	}
	const expiresAt = new Date(Date.now() + opts.ttlHours * 3600 * 1000).toISOString();
	const body = {
		group_id: groupId,
		expires_at: expiresAt,
		reviewed_preview_digest: reviewedPreviewDigest,
		reviewed_intent: opts.reviewedIntent,
	};
	const url = `${stripTrailingSlashes(remote)}/v1/invites/add-device`;
	const bodyBytes = Buffer.from(JSON.stringify(body), "utf8");
	const [status, response] = await requestJson("POST", url, {
		headers: buildAuthHeaders({
			deviceId,
			method: "POST",
			url,
			bodyBytes,
			keysDir: opts.keysDir ?? undefined,
		}),
		bodyBytes,
		timeoutS: 3,
		redirect: "error",
	});
	if (status < 200 || status >= 300) {
		const detail = typeof response?.error === "string" ? response.error : "unknown";
		throw new Error(`Remote coordinator request failed (${status}): ${detail}`);
	}
	const invite =
		response?.invite && typeof response.invite === "object" && !Array.isArray(response.invite)
			? (response.invite as Record<string, unknown>)
			: null;
	return {
		group_id: groupId,
		invite_id: invite?.invite_id,
		invite_kind: invite?.invite_kind ?? "add_device",
		target_identity_id: invite?.target_identity_id ?? null,
		reviewed_preview_digest: invite?.reviewed_preview_digest ?? reviewedPreviewDigest,
		encoded: response?.encoded,
		link: response?.link,
		payload: response?.payload,
		warnings: inviteUrlWarnings(opts.coordinatorUrl || remote),
		mode: "remote",
	};
}

interface ProjectInviteTrustResult {
	bootstrapGrantId: string | null;
	inviterPeer?: {
		deviceId: string;
		publicKey: string;
		fingerprint: string;
		displayName?: string;
	};
}

interface ValidatedAcceptedProjectIntent {
	operationId: string;
	reviewedProjectSetDigest: string;
	coordinatorId: string;
	groupId: string;
	projects: Array<AcceptedProjectIntent & { managedScopeId: string }>;
}

export function isPeerTrustBindingCompatible(
	db: ReturnType<typeof connect>,
	deviceId: string,
	publicKey: string,
	fingerprint: string,
): boolean {
	const existing = db
		.prepare(
			`SELECT peer.claimed_local_actor, peer.pinned_fingerprint, peer.public_key,
			 actor.is_local AS actor_is_local
			 FROM sync_peers peer
			 LEFT JOIN actors actor ON actor.actor_id = peer.actor_id
			 WHERE peer.peer_device_id = ?`,
		)
		.get(deviceId) as
		| {
				claimed_local_actor: number;
				pinned_fingerprint: string | null;
				public_key: string | null;
				actor_is_local: number | null;
		  }
		| undefined;
	if (!existing) return true;
	if (existing.claimed_local_actor === 1 || existing.actor_is_local === 1) return false;
	const existingFingerprint = String(existing.pinned_fingerprint ?? "").trim();
	const existingPublicKey = String(existing.public_key ?? "").trim();
	return (
		(!existingFingerprint || existingFingerprint === fingerprint) &&
		(!existingPublicKey || existingPublicKey === publicKey)
	);
}

function parseProjectInviteTrust(
	response: Record<string, unknown> | null,
): ProjectInviteTrustResult {
	const trustState = String(response?.trust_state ?? "").trim();
	if (!["pending_inviter_device", "bootstrap_grant_created"].includes(trustState)) {
		throw new Error("project_invite_trust_state_invalid");
	}
	const bootstrapGrantId = String(response?.bootstrap_grant_id ?? "").trim() || null;
	const inviter = response?.inviter_device;
	const inviterObject =
		inviter && typeof inviter === "object" && !Array.isArray(inviter)
			? (inviter as Record<string, unknown>)
			: null;
	if (trustState === "pending_inviter_device") {
		if (inviter != null || bootstrapGrantId) throw new Error("project_invite_bootstrap_incomplete");
		return { bootstrapGrantId: null };
	}
	if (!inviterObject || !bootstrapGrantId) throw new Error("project_invite_bootstrap_incomplete");
	const deviceId = String(inviterObject.device_id ?? "").trim();
	const publicKey = String(inviterObject.public_key ?? "").trim();
	const fingerprint = String(inviterObject.fingerprint ?? "").trim();
	if (!deviceId || !publicKey || fingerprintPublicKey(publicKey) !== fingerprint) {
		throw new Error("inviter_identity_invalid");
	}
	return {
		bootstrapGrantId,
		inviterPeer: {
			deviceId,
			publicKey,
			fingerprint,
			displayName: String(inviterObject.display_name ?? "").trim() || undefined,
		},
	};
}

function validateAcceptedProjectIntent(opts: {
	payload: InvitePayload;
	response: Record<string, unknown> | null;
	coordinatorUrl: string;
}): ValidatedAcceptedProjectIntent | null {
	if (!Object.hasOwn(opts.response ?? {}, "accepted_project_intent")) return null;
	const value = opts.response?.accepted_project_intent;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("accepted_project_intent_invalid");
	}
	const record = value as Record<string, unknown>;
	const operationId = String(record.operation_id ?? "").trim();
	const reviewedProjectSetDigest = String(record.reviewed_project_set_digest ?? "").trim();
	const payloadOperationId = String(opts.payload.operation_id ?? "").trim();
	const responseOperationId = String(opts.response?.operation_id ?? "").trim();
	const groupId = String(opts.payload.group_id ?? "").trim();
	const responseGroupId = String(opts.response?.group_id ?? "").trim();
	if (
		!/^share_[a-f0-9]{40}$/u.test(operationId) ||
		operationId !== payloadOperationId ||
		operationId !== responseOperationId ||
		!groupId ||
		groupId !== responseGroupId ||
		!/^[a-f0-9]{64}$/u.test(reviewedProjectSetDigest)
	) {
		throw new Error("accepted_project_intent_mismatch");
	}
	let projects: AcceptedProjectIntent[];
	try {
		projects = parseAcceptedProjectIntent(record.projects);
	} catch {
		throw new Error("accepted_project_intent_invalid");
	}
	const computedDigest = acceptedProjectIntentDigest(projects);
	if (computedDigest !== reviewedProjectSetDigest) {
		throw new Error("accepted_project_intent_mismatch");
	}
	return {
		operationId,
		reviewedProjectSetDigest,
		coordinatorId: buildBaseUrl(opts.coordinatorUrl),
		groupId,
		projects: projects.map((project) => ({
			...project,
			managedScopeId: managedProjectScopeId(groupId, project.canonical_identity),
		})),
	};
}

interface InviteCaptureActorContext {
	recipientInvite: boolean;
	recipientActorId: string;
	acceptingDeviceId: string;
}

function assertPendingInviteCaptureActors(db: Database, opts: InviteCaptureActorContext): void {
	if (opts.recipientInvite || !hasPendingLocalCapture(db)) return;
	assertLocalCaptureAdoptionActors(db, opts.acceptingDeviceId, opts.recipientActorId);
}

function preflightInviteCaptureActors(opts: InviteCaptureActorContext & { dbPath: string }): void {
	if (opts.recipientInvite) return;
	const conn = connect(opts.dbPath);
	try {
		assertPendingInviteCaptureActors(conn, opts);
	} finally {
		conn.close();
	}
}

function persistCheckedProjectInviteTrust(
	conn: Database,
	opts: InviteCaptureActorContext,
	persist: () => void,
): void {
	conn
		.transaction(() => {
			assertPendingInviteCaptureActors(conn, opts);
			persist();
		})
		.immediate();
}

function persistProjectInviteTrust(
	opts: InviteCaptureActorContext & {
		dbPath: string;
		recipientActorId: string;
		recipientDisplayName: string;
		acceptingDeviceId: string;
		groupId: string;
		response: Record<string, unknown> | null;
		acceptedIntent: ValidatedAcceptedProjectIntent | null;
	},
): void {
	const trust = parseProjectInviteTrust(opts.response);
	const conn = connect(opts.dbPath);
	try {
		persistCheckedProjectInviteTrust(conn, opts, () => {
			const now = new Date().toISOString();
			conn
				.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at)
				VALUES (?, ?, 1, 'active', NULL, ?, ?)
				ON CONFLICT(actor_id) DO UPDATE SET display_name = excluded.display_name,
				is_local = 1, status = 'active', merged_into_actor_id = NULL, updated_at = excluded.updated_at`)
				.run(opts.recipientActorId, opts.recipientDisplayName, now, now);
			if (
				trust.inviterPeer &&
				!isPeerTrustBindingCompatible(
					conn,
					trust.inviterPeer.deviceId,
					trust.inviterPeer.publicKey,
					trust.inviterPeer.fingerprint,
				)
			) {
				throw new Error("inviter_peer_trust_conflict");
			}
			if (trust.inviterPeer) {
				updatePeerAddresses(conn, trust.inviterPeer.deviceId, [], {
					pinnedFingerprint: trust.inviterPeer.fingerprint,
					publicKey: trust.inviterPeer.publicKey,
					name: trust.inviterPeer.displayName,
					replaceTrust: true,
				});
				conn
					.prepare(`UPDATE sync_peers SET pending_bootstrap_grant_id = ?,
					discovered_via_group_id = ? WHERE peer_device_id = ?`)
					.run(trust.bootstrapGrantId, opts.groupId, trust.inviterPeer.deviceId);
			}
			const intent = opts.acceptedIntent;
			if (!intent) return;
			for (const project of intent.projects) {
				const existing = conn
					.prepare(`SELECT display_name, managed_scope_id, coordinator_id, group_id,
						recipient_identity_id, accepting_device_id, reviewed_project_set_digest
					 FROM recipient_managed_project_projections
					 WHERE source_operation_id = ? AND canonical_project_identity = ?`)
					.get(intent.operationId, project.canonical_identity) as
					| {
							display_name: string;
							managed_scope_id: string;
							coordinator_id: string;
							group_id: string;
							recipient_identity_id: string;
							accepting_device_id: string;
							reviewed_project_set_digest: string;
					  }
					| undefined;
				if (
					existing &&
					(existing.display_name !== project.display_name ||
						existing.managed_scope_id !== project.managedScopeId ||
						existing.coordinator_id !== intent.coordinatorId ||
						existing.group_id !== intent.groupId ||
						existing.recipient_identity_id !== opts.recipientActorId ||
						existing.accepting_device_id !== opts.acceptingDeviceId ||
						existing.reviewed_project_set_digest !== intent.reviewedProjectSetDigest)
				) {
					throw new Error("accepted_project_projection_conflict");
				}
				if (existing) continue;
				conn
					.prepare(`INSERT INTO recipient_managed_project_projections(
					canonical_project_identity, display_name, managed_scope_id, coordinator_id,
					group_id, recipient_identity_id, accepting_device_id, source_operation_id,
					reviewed_project_set_digest, status, accepted_at, revoked_at, created_at, updated_at
				 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?)`)
					.run(
						project.canonical_identity,
						project.display_name,
						project.managedScopeId,
						intent.coordinatorId,
						intent.groupId,
						opts.recipientActorId,
						opts.acceptingDeviceId,
						intent.operationId,
						intent.reviewedProjectSetDigest,
						now,
						now,
						now,
					);
			}
		});
	} finally {
		conn.close();
	}
}

async function validateRecipientInviteReview(opts: {
	payload: InvitePayload;
	response: Record<string, unknown> | null;
	identityId: string;
	deviceId: string;
	publicKey: string;
	deviceDisplayName: string;
	recipientDisplayName: string;
	reviewedOnboardingDigest: string;
	requireResponseIdentity?: boolean;
}): Promise<{
	reviewedIntent: RecipientReviewedIntentV1;
	persistedRecipientDisplayName: string;
}> {
	const { reviewedIntent, preview, persistedRecipientDisplayName } =
		await previewValidatedRecipientInvite(opts);
	if (opts.reviewedOnboardingDigest !== preview.reviewedOnboardingDigest) {
		throw new Error("reviewed_onboarding_stale");
	}
	return {
		reviewedIntent,
		persistedRecipientDisplayName,
	};
}

function persistRecipientInviteOnboarding(opts: {
	dbPath: string;
	payload: InvitePayload;
	identityId: string;
	identityDisplayName: string;
	deviceId: string;
	publicKey: string;
	deviceDisplayName: string;
	reviewedIntent: RecipientReviewedIntentV1;
	reviewedOnboardingDigest: string;
}): void {
	const conn = connect(opts.dbPath);
	try {
		const request = recipientInviteOnboardingRequest(opts);
		const result = commitRecipientPolicyOnboardingFromReviewedIntent(conn, {
			...request,
			identityDisplayName: opts.identityDisplayName,
			reviewedIntent: opts.reviewedIntent,
			reviewedOnboardingDigest: opts.reviewedOnboardingDigest,
		});
		if (result.status !== "applied")
			throw new Error(result.errorCode ?? "onboarding_commit_failed");
	} finally {
		conn.close();
	}
}

async function persistAddDeviceInviterTrust(opts: {
	dbPath: string;
	payload: InvitePayload;
	response: Record<string, unknown> | null;
}): Promise<boolean> {
	if (opts.payload.kind !== "add_device") return false;
	const inviter = opts.response?.inviter_device;
	const inviterObject =
		inviter && typeof inviter === "object" && !Array.isArray(inviter)
			? (inviter as Record<string, unknown>)
			: null;
	const bootstrapGrantId = String(opts.response?.bootstrap_grant_id ?? "").trim();
	const responseGroupId = String(opts.response?.group_id ?? "").trim();
	if (!inviterObject || !bootstrapGrantId || responseGroupId !== String(opts.payload.group_id)) {
		return false;
	}
	const inviterDeviceId = String(inviterObject.device_id ?? "").trim();
	const publicKey = String(inviterObject.public_key ?? "").trim();
	const fingerprint = String(inviterObject.fingerprint ?? "").trim();
	if (!inviterDeviceId || !publicKey || fingerprintPublicKey(publicKey) !== fingerprint)
		return false;
	const conn = connect(opts.dbPath);
	try {
		if (!isPeerTrustBindingCompatible(conn, inviterDeviceId, publicKey, fingerprint)) return false;
		updatePeerAddresses(conn, inviterDeviceId, [], {
			name: String(inviterObject.display_name ?? "").trim() || "Existing device",
			pinnedFingerprint: fingerprint,
			publicKey,
			replaceTrust: true,
		});
		conn
			.prepare(`UPDATE sync_peers SET pending_bootstrap_grant_id = ?,
				discovered_via_group_id = ? WHERE peer_device_id = ?`)
			.run(bootstrapGrantId, responseGroupId, inviterDeviceId);
		return true;
	} finally {
		conn.close();
	}
}

function ensureInviteDeviceIdentity(dbPath: string, keysDir: string | undefined): [string, string] {
	initDatabase(dbPath);
	const conn = connect(dbPath);
	try {
		return ensureDeviceIdentity(conn, { keysDir });
	} finally {
		conn.close();
	}
}

interface InviteJoinTransport {
	url: string;
	/** The device the join enrolls, and the store that records it. */
	device: { deviceId: string; dbPath: string; keysDir?: string };
	signed: boolean;
	/** The user confirmed that joining turns off sync without a coordinator for this key. */
	confirmed: boolean;
	/** The config before the join, which decides what paired devices would stop receiving. */
	config: Record<string, unknown>;
}

function postInviteJoin(
	{ url, device, signed }: InviteJoinTransport,
	body: Record<string, unknown>,
) {
	const options = { timeoutS: INVITE_IMPORT_TIMEOUT_S, redirect: "error" as const };
	if (!signed) return requestJson("POST", url, { ...options, body });
	const bodyBytes = Buffer.from(JSON.stringify(body));
	const headers = buildAuthHeaders({ ...device, url, method: "POST", bodyBytes });
	return requestJson("POST", url, { ...options, bodyBytes, headers });
}

export const COORDINATOR_JOIN_CONFIRMATION_REQUIRED = "coordinator_join_confirmation_required";

/** Joining needs the user's confirmation. The preview lists what paired devices stop receiving. */
export class CoordinatorJoinConfirmationRequiredError extends Error {
	constructor(readonly preview: CoordinatorJoinPairedPreview) {
		super(COORDINATOR_JOIN_CONFIRMATION_REQUIRED);
		this.name = "CoordinatorJoinConfirmationRequiredError";
	}
}

type JoiningDevice = Pick<InviteJoinTransport, "device" | "confirmed" | "config">;

/** Throws the question that the user still has to answer. Changes nothing. */
export function assertJoinConfirmed(
	conn: Database,
	{ device, confirmed, config }: JoiningDevice,
): void {
	// Only a durable mark on the key means joining takes nothing more away.
	if (confirmed || keyHasManagedMark(conn, { keysDir: device.keysDir })) return;
	throw new CoordinatorJoinConfirmationRequiredError(
		coordinatorJoinPairedPreview(conn, {
			localDeviceId: device.deviceId,
			config,
			attestation: { keysDir: device.keysDir },
			readContext: () => localReadContext(conn, device.keysDir),
		}),
	);
}

/**
 * A coordinator can enroll this device's key as soon as it receives the join, signed or not,
 * and before any setting is saved here. So before the request, the store records that history
 * and marks the store and its key managed in every witness, even if the coordinator then
 * refuses the join. That permanently turns off sync without a coordinator for this key, so a
 * store that isn't managed yet needs the user's confirmation first.
 */
export function prepareStoreForJoin(join: JoiningDevice): void {
	const { device } = join;
	const conn = connect(device.dbPath);
	try {
		assertJoinConfirmed(conn, join);
		recordStoreCoordinatorHistory(conn, "enrollment");
		markCoordinatorManaged(conn, { keysDir: device.keysDir });
	} finally {
		conn.close();
	}
}

async function requestInvitationJoin(
	transport: InviteJoinTransport,
	body: Record<string, unknown>,
	{ recipientLegacyRetry }: { recipientLegacyRetry: boolean },
) {
	prepareStoreForJoin(transport);
	try {
		const [status, response] = await postInviteJoin(transport, body);
		if (
			!recipientLegacyRetry ||
			status !== 400 ||
			response?.error !== "unexpected_recipient_invite_fields" ||
			(!Object.hasOwn(body, "recipient_display_name") &&
				!Object.hasOwn(body, "device_display_name"))
		)
			return [status, response] as const;
		const legacyBody = Object.fromEntries(
			Object.entries(body).filter(
				([key]) => key !== "recipient_display_name" && key !== "device_display_name",
			),
		);
		return await postInviteJoin(transport, legacyBody);
	} catch (error) {
		throw inviteImportTransportError(error);
	}
}

/** Join refusals the coordinator names, which reach the caller as they are. */
const INVITE_JOIN_REFUSALS = new Set([
	"add_device_invite_self_acceptance_forbidden",
	"device_disabled",
	"invite_already_bound",
	"invite_expired",
	"invite_identity_conflict",
	"invite_invalid",
	"recipient_display_name_invalid",
	"recipient_display_name_required",
	"recipient_display_name_too_long",
	"recipient_identity_in_use",
	"device_display_name_invalid",
	"device_display_name_required",
	"device_display_name_too_long",
	"recipient_invite_intent_mismatch",
	"recipient_invite_review_unavailable",
]);

export function readInviteConfig(configPath?: string | null): Record<string, unknown> {
	return configPath ? readCodememConfigFileAtPath(configPath) : readCodememConfigFile();
}

/** Refuses an invitation to specific Projects while they're paused, before this device acts on it. */
function decodeInviteToAccept(inviteValue: string): InvitePayload {
	const payload = decodeInviteForImport(inviteValue);
	if (EXACT_PROJECT_SHARES_PAUSED && payload.operation_id) throw new ProjectSharesPausedError();
	return payload;
}

export async function coordinatorImportInviteAction(opts: {
	inviteValue: string;
	dbPath?: string | null;
	keysDir?: string | null;
	configPath?: string | null;
	recipientActorId?: string | null;
	recipientDisplayName?: string | null;
	deviceDisplayName?: string | null;
	reviewedOnboardingDigest?: string | null;
	/** Joining permanently turns off sync without a coordinator for this device's key. */
	confirmCoordinatorJoin?: boolean;
}): Promise<Record<string, unknown>> {
	const payload = decodeInviteToAccept(opts.inviteValue);
	const recipientInvite = isRecipientInvite(payload);
	const reviewedOnboardingDigest = String(opts.reviewedOnboardingDigest ?? "").trim();
	if (recipientInvite && !reviewedOnboardingDigest)
		throw new Error("reviewed_onboarding_digest_required");
	const resolvedDbPath = resolveDbPath(opts.dbPath ?? undefined);
	const keysDir = opts.keysDir ?? (process.env.CODEMEM_KEYS_DIR?.trim() || undefined);
	const [deviceId, fingerprint] = ensureInviteDeviceIdentity(resolvedDbPath, keysDir);
	const publicKey = loadPublicKey(keysDir);
	if (!publicKey) throw new Error("public key missing");
	const coordinatorUrl = String(payload.coordinator_url ?? "").trim();
	if (!coordinatorUrl) throw new Error("Invite is missing a coordinator URL.");
	const config = readInviteConfig(opts.configPath);
	const projectInvite = Boolean(payload.operation_id);
	const { recipientActorId, recipientDisplayName, displayName } = resolveInviteProfile(
		payload,
		config,
		deviceId,
		opts,
	);
	if (recipientInvite) {
		const identityConn = connect(resolvedDbPath);
		try {
			assertAddDeviceIdentityAdoptionAllowed(identityConn, recipientActorId, deviceId);
		} finally {
			identityConn.close();
		}
	}
	preflightInviteCaptureActors({
		dbPath: resolvedDbPath,
		recipientInvite,
		recipientActorId,
		acceptingDeviceId: deviceId,
	});
	assertInviteConfigCompatibility(config, { coordinatorUrl });
	if (recipientInvite) {
		const inspection = await inspectRecipientInvite(coordinatorUrl, String(payload.token));
		await validateRecipientInviteReview({
			payload,
			response: inspection,
			identityId: recipientActorId,
			deviceId,
			publicKey,
			deviceDisplayName: displayName,
			recipientDisplayName,
			reviewedOnboardingDigest,
		});
	}
	const joinBody: Record<string, unknown> = {
		token: String(payload.token),
		device_id: deviceId,
		public_key: publicKey,
		fingerprint,
		...(recipientInvite ? {} : { display_name: displayName }),
		...(recipientInvite
			? {
					invite_kind: payload.kind,
					identity_id: recipientActorId,
					...(payload.kind === "team_member"
						? { recipient_display_name: recipientDisplayName }
						: {}),
					device_display_name: displayName,
				}
			: {}),
		...(projectInvite
			? {
					operation_id: payload.operation_id,
					recipient_actor_id: recipientActorId,
					recipient_display_name: recipientDisplayName,
					device_display_name: displayName,
				}
			: {}),
	};
	const [status, response] = await requestInvitationJoin(
		{
			url: `${stripTrailingSlashes(coordinatorUrl)}/v1/join`,
			device: { deviceId, dbPath: resolvedDbPath, keysDir },
			signed: recipientInvite || projectInvite,
			confirmed: opts.confirmCoordinatorJoin === true,
			config,
		},
		joinBody,
		{ recipientLegacyRetry: recipientInvite && !projectInvite },
	);
	if (status < 200 || status >= 300) {
		const detail = typeof response?.error === "string" ? response.error : "unknown";
		if (INVITE_JOIN_REFUSALS.has(detail)) throw new Error(detail);
		throw new Error(`Invite import failed (${status}).`);
	}
	// A successful consume is trusted coordinator state; malformed authority must fail closed,
	// not be silently downgraded into an invite without its managed-Project projection.
	const acceptedProjectIntent = projectInvite
		? validateAcceptedProjectIntent({ payload, response, coordinatorUrl })
		: null;
	if (projectInvite) {
		persistProjectInviteTrust({
			dbPath: resolvedDbPath,
			recipientInvite,
			recipientActorId,
			recipientDisplayName,
			acceptingDeviceId: deviceId,
			groupId: String(payload.group_id),
			response,
			acceptedIntent: acceptedProjectIntent,
		});
	}
	let persistedRecipientDisplayName = recipientDisplayName;
	let recipientOnboarding: Parameters<typeof persistRecipientInviteOnboarding>[0] | null = null;
	if (recipientInvite) {
		const validatedReview = await validateRecipientInviteReview({
			payload,
			identityId: recipientActorId,
			deviceId,
			publicKey,
			deviceDisplayName: displayName,
			response,
			recipientDisplayName,
			reviewedOnboardingDigest,
			requireResponseIdentity: true,
		});
		persistedRecipientDisplayName = validatedReview.persistedRecipientDisplayName;
		recipientOnboarding = {
			dbPath: resolvedDbPath,
			payload,
			identityId: recipientActorId,
			identityDisplayName: persistedRecipientDisplayName,
			deviceId,
			publicKey,
			deviceDisplayName: displayName,
			reviewedIntent: validatedReview.reviewedIntent,
			reviewedOnboardingDigest,
		};
	}
	const newGroupId = String(payload.group_id);
	const configIdentity =
		projectInvite || recipientInvite
			? {
					actorId: recipientActorId,
					actorName: persistedRecipientDisplayName,
					deviceName: displayName,
				}
			: undefined;
	let configMutation: ReturnType<typeof updateInviteConfig>;
	try {
		configMutation = updateInviteConfig({
			configPath: opts.configPath,
			coordinatorUrl,
			groupId: newGroupId,
			enableSync: projectInvite || recipientInvite,
			identity: configIdentity,
			identityConstraint: inviteIdentityConstraint(configIdentity, config, payload, deviceId),
		});
	} catch (error) {
		if (projectInvite && !isSecretVariableRefusal(error)) {
			throw new ProjectSyncEnablementError({ cause: error });
		}
		throw error;
	}
	if (recipientOnboarding) {
		try {
			persistRecipientInviteOnboarding(recipientOnboarding);
		} catch (error) {
			try {
				if (configMutation.created) {
					deleteCodememConfigFile(
						configMutation.path,
						configMutation.revision,
						configMutation.mutationPath,
					);
				} else {
					mutateCodememConfigFile(() => configMutation.previous, configMutation.mutationPath, {
						expectedMutationPath: configMutation.mutationPath,
						expectedRevision: configMutation.revision,
					});
				}
			} catch (restoreError) {
				throw new AggregateError([error, restoreError], "recipient_invite_config_restore_failed");
			}
			throw error;
		}
	}
	const inviterPeerLinked = await persistAddDeviceInviterTrust({
		dbPath: resolvedDbPath,
		payload,
		response,
	}).catch(() => false);
	if (recipientInvite) {
		return {
			...configMutation.saved,
			group_id: response?.group_id ?? payload.group_id,
			status: response?.status ?? null,
			invite_kind: response?.kind ?? payload.kind,
			identity_id: recipientActorId,
			inviter_peer_linked: inviterPeerLinked,
			policy_team_id: response?.policy_team_id ?? payload.policy_team_id ?? null,
			target_identity_id: response?.target_identity_id ?? payload.target_identity_id ?? null,
			...(payload.kind === "team_member"
				? {
						assigned_identity_id:
							response?.assigned_identity_id ?? payload.assigned_identity_id ?? null,
					}
				: {}),
			reviewed_preview_digest: response?.reviewed_preview_digest ?? null,
			sync_enabled: true,
		};
	}
	return {
		...configMutation.saved,
		group_id: payload.group_id,
		status: projectInvite ? PROJECT_INVITE_PENDING_STATUS : (response?.status ?? null),
		...(projectInvite
			? {
					setup_state: "pending_inviter",
					sync_enabled: true,
					message:
						"Invitation accepted. Project access is still being set up and the first sync has not completed yet.",
				}
			: {}),
		operation_id: response?.operation_id ?? payload.operation_id ?? null,
		trust_state: response?.trust_state ?? null,
		bootstrap_grant_id: response?.bootstrap_grant_id ?? null,
		inviter_device: response?.inviter_device ?? null,
		config_path: configMutation.path,
		groups: configMutation.groups,
	};
}

export async function coordinatorListJoinRequestsAction(opts: {
	groupId: string;
	/** Throw when the answer has no list, instead of reading it as an empty one. */
	requireList?: boolean;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorJoinRequest[]> {
	const remote = opts.remoteUrl ?? coordinatorRemoteTarget().remoteUrl;
	const adminSecret = opts.adminSecret ?? coordinatorRemoteTarget().adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"GET",
			`${stripTrailingSlashes(remote)}/v1/admin/join-requests?group_id=${encodeURIComponent(opts.groupId)}`,
			adminSecret,
		);
		return listedRows<CoordinatorJoinRequest>(payload, opts);
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.listJoinRequests(opts.groupId);
	} finally {
		await store.close();
	}
}

export async function coordinatorReviewJoinRequestAction(opts: {
	/** This device's database, which holds what it refuses. Null when it has none. */
	deviceDb: Database | null;
	requestId: string;
	approve: boolean;
	reviewedBy?: string | null;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorJoinRequestReviewResult | null> {
	const remote = opts.remoteUrl ?? coordinatorRemoteTarget().remoteUrl;
	const adminSecret = opts.adminSecret ?? coordinatorRemoteTarget().adminSecret;
	await checkJoinApproval(opts.deviceDb, actionTarget(remote, adminSecret, opts.dbPath), opts);
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const endpoint = opts.approve
			? "/v1/admin/join-requests/approve"
			: "/v1/admin/join-requests/deny";
		const payload = await remoteRequest(
			"POST",
			`${stripTrailingSlashes(remote)}${endpoint}`,
			adminSecret,
			{
				request_id: opts.requestId,
				reviewed_by: opts.reviewedBy ?? null,
			},
		);
		const request = payload?.request;
		return request && typeof request === "object"
			? (request as CoordinatorJoinRequestReviewResult)
			: null;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.reviewJoinRequest({
			requestId: opts.requestId,
			approved: opts.approve,
			reviewedBy: opts.reviewedBy ?? null,
		});
	} finally {
		await store.close();
	}
}

export async function coordinatorListBootstrapGrantsAction(opts: {
	groupId: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<CoordinatorBootstrapGrant[]> {
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : coordinatorRemoteTarget().remoteUrl);
	const adminSecret = opts.adminSecret ?? coordinatorRemoteTarget().adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		const payload = await remoteRequest(
			"GET",
			`${stripTrailingSlashes(remote)}/v1/admin/bootstrap-grants?group_id=${encodeURIComponent(opts.groupId)}`,
			adminSecret,
		);
		return Array.isArray(payload?.items)
			? payload.items.filter(
					(row): row is CoordinatorBootstrapGrant => Boolean(row) && typeof row === "object",
				)
			: [];
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.listBootstrapGrants(opts.groupId);
	} finally {
		await store.close();
	}
}

export async function coordinatorRevokeBootstrapGrantAction(opts: {
	grantId: string;
	dbPath?: string | null;
	remoteUrl?: string | null;
	adminSecret?: string | null;
}): Promise<boolean> {
	const remote = opts.remoteUrl ?? (opts.dbPath ? null : coordinatorRemoteTarget().remoteUrl);
	const adminSecret = opts.adminSecret ?? coordinatorRemoteTarget().adminSecret;
	if (remote) {
		if (!adminSecret) throw new Error("Admin secret required.");
		try {
			await remoteRequest(
				"POST",
				`${stripTrailingSlashes(remote)}/v1/admin/bootstrap-grants/revoke`,
				adminSecret,
				{ grant_id: opts.grantId },
			);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.includes("(404)") &&
				error.message.includes("grant_not_found")
			) {
				return false;
			}
			throw error;
		}
		return true;
	}
	const store = new BetterSqliteCoordinatorStore(opts.dbPath ?? DEFAULT_COORDINATOR_DB_PATH);
	try {
		return await store.revokeBootstrapGrant(opts.grantId);
	} finally {
		await store.close();
	}
}
