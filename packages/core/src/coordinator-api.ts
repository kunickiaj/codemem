/**
 * Coordinator API — Hono-based HTTP server for the coordinator relay.
 *
 * Manages device enrollment, presence, invites, and join requests.
 * Ported from codemem/coordinator_api.py.
 */

import type { Context } from "hono";
import { Hono } from "hono";
import { adminSecretMatches } from "./coordinator-admin-secret.js";
import { isAuthControllerId } from "./coordinator-auth-controller.js";
import { registerCoordinatorAuthControllerReviewRoutes } from "./coordinator-auth-controller-review-route.js";
import {
	AUTH_SCHEMA_UPGRADE_REQUIRED,
	assertConfiguredAuthSchema,
	authSchemaUpgradeResponse,
} from "./coordinator-auth-schema.js";
import {
	bindRefusal,
	type RefusalBudget,
	type RefusedRequest,
	refusalBudget,
} from "./coordinator-bound-refusal.js";
import type {
	CoordinatorBrowserAuth,
	CoordinatorBrowserAuthClientKey,
} from "./coordinator-browser-auth-app.js";
import {
	type CoordinatorDeviceAccountChangeOptions,
	registerCoordinatorDeviceAccountChangeRoutes,
} from "./coordinator-device-account-change.js";
import {
	type CoordinatorDeviceAuthLinkOptions,
	type CoordinatorDeviceAuthLinkStore,
	registerCoordinatorAccountLinkStatusRoute,
	registerCoordinatorDeviceAuthLinkRoutes,
} from "./coordinator-device-auth-link.js";
import {
	HEADLESS_LINK_ATTEMPTS_PATH,
	registerCoordinatorDeviceHeadlessLinkRoutes,
} from "./coordinator-device-headless-link.js";
import {
	DEVICE_REBIND_ATTEMPTS_PATH,
	registerCoordinatorDeviceRebindRoutes,
} from "./coordinator-device-rebind-http.js";
import { withDeviceRejoinDisplay } from "./coordinator-device-rejoin-display.js";
import {
	DEVICE_REJOIN_EVENTS_PATH,
	registerDeviceRejoinEvents,
} from "./coordinator-device-rejoin-events.js";
import {
	DEVICE_REJOIN_FINALIZE_PATH,
	registerCoordinatorDeviceRejoinFinalizeRoute,
} from "./coordinator-device-rejoin-http.js";
import {
	createDeviceRejoinStartHandler,
	DEVICE_REJOIN_START_PATH,
} from "./coordinator-device-rejoin-start-http.js";
import {
	createDeviceRejoinStatusHandler,
	DEVICE_REJOIN_STATUS_PATH,
} from "./coordinator-device-rejoin-status-http.js";
import { registerCoordinatorDeviceRemovalCommands } from "./coordinator-device-removal-commands.js";
import { registerCoordinatorDeviceRemovalRoutes } from "./coordinator-device-removal-routes.js";
import {
	type CoordinatorDeviceRevocationContext,
	registerCoordinatorDeviceRevocationRoutes,
} from "./coordinator-device-revocation-route.js";
import {
	DEVICE_BINDING_PATH,
	registerCoordinatorDeviceSetupRoutes,
} from "./coordinator-device-setup-http.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { registerCoordinatorGroupAdoptionRoutes } from "./coordinator-group-adoption-route.js";
import { groupViewResponse } from "./coordinator-group-view-response.js";
import { isCanonicalCoordinatorIdentifier } from "./coordinator-identifier.js";
import { registerCoordinatorInviteRevocationRoute } from "./coordinator-invite-revocation.js";
import {
	inviteTokenRefusals,
	registerCoordinatorInviteTokenRoutes,
} from "./coordinator-invite-token-route.js";
import type { InvitePayload } from "./coordinator-invites.js";
import { encodeInvitePayload, inviteLink } from "./coordinator-invites.js";
import { registerCoordinatorKeptAccessRoutes } from "./coordinator-kept-access-route.js";
import { registerCoordinatorKeyIdFillRoute } from "./coordinator-key-id-fill-api.js";
import type { CoordinatorLegacyTeamCompletionManifestV1 } from "./coordinator-legacy-team-completion.js";
import {
	COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES,
	CoordinatorLegacyTeamCompletionConflictError,
	normalizeCoordinatorLegacyTeamCompletionCandidateRef,
	normalizeCoordinatorLegacyTeamCompletionGroupIds,
	normalizeCoordinatorLegacyTeamCompletionManifest,
	requireCoordinatorLegacyTeamCompletionTeamBinding,
} from "./coordinator-legacy-team-completion.js";
import {
	type ManagedTransferRouteOptions,
	registerManagedTransferPermissionRoute,
} from "./coordinator-managed-transfer-permission.js";
import {
	CoordinatorMembershipError,
	SCOPE_MEMBERSHIP_EFFECT_CONFLICT,
} from "./coordinator-membership-effects.js";
import { registerCoordinatorPeerRevocationCheckRoute } from "./coordinator-peer-revocation-route.js";
import { registerCoordinatorPersonInvitationRoutes } from "./coordinator-person-invitation.js";
import {
	PERSON_INVITATION_DEVICE_PATHS,
	registerPersonInvitationJoinRoutes,
} from "./coordinator-person-invitation-join-route.js";
import { registerCoordinatorPersonInvitationReviewRoutes } from "./coordinator-person-invitation-review-route.js";
import {
	createPersonInvitationSignInHandler,
	PERSON_INVITATION_SIGN_IN_PATH,
} from "./coordinator-person-invitation-sign-in.js";
import { registerCoordinatorProjectMoveRoutes } from "./coordinator-project-move-route.js";
import { registerCoordinatorProjectSpaceRoutes } from "./coordinator-project-space-route.js";
import {
	type CoordinatorRelayAdmissionOptions,
	registerCoordinatorRelayAdmissionRoute,
} from "./coordinator-relay-admission-route.js";
import { type CoordinatorRelayInfo, relayInfoByGroup } from "./coordinator-relay-info.js";
import { isCurrentScopeMember } from "./coordinator-scope-authorization.js";
import { scopeAuthorizationResponse } from "./coordinator-scope-authorization-response.js";
import { registerCoordinatorSpaceAudienceRoutes } from "./coordinator-space-audience-route.js";
import { registerCoordinatorSpaceCoordinatorIdRoutes } from "./coordinator-space-coordinator-id-route.js";
import type {
	CoordinatorBootstrapGrantAuthorizationError,
	CoordinatorBootstrapGrantAuthorizationInput,
	CoordinatorBootstrapGrantVerification,
	CoordinatorCreateJoinRequestInput,
	CoordinatorEnrollment,
	CoordinatorInvite,
	CoordinatorInviteKind,
	CoordinatorScope,
	CoordinatorScopeMembership,
	CoordinatorServiceRole,
	CoordinatorStore,
} from "./coordinator-store-contract.js";
import { CoordinatorReciprocalApprovalRequestChangedError } from "./coordinator-store-contract.js";
import { registerCoordinatorTeamGroupBindingRoutes } from "./coordinator-team-group-binding-routes.js";
import { registerCoordinatorTeamMemberRemovalRoutes } from "./coordinator-team-member-removal-routes.js";
import { registerCoordinatorTeamRosterRoutes } from "./coordinator-team-roster-route.js";
import { CoordinatorTurnOnRefusedError } from "./coordinator-turn-on.js";
import { PROJECT_INVITE_PENDING_STATUS } from "./project-invite-acceptance.js";
import {
	normalizeDeviceDisplayName,
	normalizeHumanPresentationName,
	normalizeProjectInviteSummaries,
	normalizeStoredDeviceName,
} from "./project-invite-identity.js";
import { acceptedProjectIntentDigest, parseAcceptedProjectIntent } from "./project-share-intent.js";
import {
	EXACT_PROJECT_SHARES_PAUSED,
	PROJECT_SHARES_PAUSED_REFUSAL,
} from "./project-share-policy.js";
import {
	RecipientReviewedIntentError,
	type RecipientReviewedIntentV1,
	verifyRecipientReviewedIntent,
} from "./recipient-reviewed-intent.js";
import type { RelayHealthServerHook } from "./relay-health.js";
import {
	createInMemoryRequestRateLimiter,
	type InMemoryRequestRateLimiter,
} from "./request-rate-limit.js";
import { explainScopeMembershipRevocation } from "./scope-membership-semantics.js";
import { DEFAULT_TIME_WINDOW_S } from "./sync-auth-constants.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_BODY_BYTES = 64 * 1024;
const MAX_LEGACY_TEAM_COMPLETION_BODY_BYTES = COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES + 1024;
const ADMIN_HEADER = "X-Codemem-Coordinator-Admin";
const ADMIN_ACTOR_HEADER = "X-Codemem-Coordinator-Admin-Actor";
const DEFAULT_COORDINATOR_READ_LIMIT = 120;
const DEFAULT_COORDINATOR_MUTATION_LIMIT = 30;

export interface CoordinatorRequestRateLimitOptions {
	limiter?: InMemoryRequestRateLimiter;
	readLimit?: number;
	mutationLimit?: number;
	unauthenticatedReadLimit?: number;
	unauthenticatedMutationLimit?: number;
}

export interface CoordinatorRuntimeDeps {
	adminSecret(): string | null;
	now(): string;
}

export interface CreateCoordinatorAppOptions {
	storeFactory: (options?: { existingOnly: true }) => CoordinatorStore;
	runtime: CoordinatorRuntimeDeps;
	requestVerifier: CoordinatorRequestVerifier;
	requestRateLimit?: CoordinatorRequestRateLimitOptions;
	authLink?: CoordinatorDeviceAuthLinkOptions;
	browserAuth?: CoordinatorAppBrowserAuthOptions;
	/** Server-owned recipient namespace only; does not enable authentication or grant authority. */
	recipientInviteCoordinatorId?: string;
	/**
	 * The coordinator's own ID, when no account settings name it. New Spaces get it, and it can be
	 * filled in on older ones. It has no other use.
	 */
	spaceCoordinatorId?: string;
	accountChanges?: CoordinatorDeviceAccountChangeOptions;
	deviceRevocation?: CoordinatorDeviceRevocationContext;
	relayAdmission?: CoordinatorRelayAdmissionOptions;
	relayHealth?: RelayHealthServerHook;
	/** Relay health probe enrollments this coordinator runs, from its own trusted config. */
	relayHealthProbes?: readonly RelayHealthProbeEnrollment[];
	/** Explicit opt-in for the signed source attachment ACK. No default enables it. */
	sourceAttachmentAck?: boolean;
	/** Explicit opt-in for the admin's Space-to-Project attachment route. No default enables it. */
	sourceAttachmentAdmin?: boolean;
	/** Explicit opt-in for an admin's review and approval of invited people. No default enables it. */
	personInvitationReviews?: boolean;
	/**
	 * For a coordinator where invited people can't be approved or join: creates no invitation, and
	 * lets nobody sign in from an open one.
	 */
	personInvitationsOff?: boolean;
	/** Explicit test construction for attachment admin routes. No deployed constructor sets this. */
	testSourceAttachmentRecovery?: boolean;
	/** Explicit opt-in for disposable coordinators. No deployed constructor supplies it. */
	managedTransfers?: ManagedTransferRouteOptions;
}
export type CoordinatorAppBrowserAuthOptions =
	| {
			kind: "ready";
			auth: CoordinatorBrowserAuth;
			storeFactory: () => CoordinatorDeviceAuthLinkStore;
			clientKey: CoordinatorBrowserAuthClientKey;
			/** Platform-verified client address; see CoordinatorBrowserAuthRegisterOptions. */
			clientAddress?: CoordinatorBrowserAuthClientKey;
	  }
	| { kind: "unavailable"; error?: typeof AUTH_SCHEMA_UPGRADE_REQUIRED };

function recipientInviteErrorStatus(code: string): 403 | 404 | 409 | 410 {
	if (DEVICE_REFUSALS.has(code)) return 403;
	if (code === "invite_expired") return 410;
	if (code === "invite_invalid") return 404;
	return 409;
}

function authenticationUnavailableResponse(): Response {
	return new Response("Authentication unavailable. Try again.", {
		status: 503,
		headers: {
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"X-Content-Type-Options": "nosniff",
			"Content-Type": "text/plain;charset=utf-8",
		},
	});
}

/** Throws when the configuration names no valid ID, or two different ones. */
function configuredCoordinatorId(opts: CreateCoordinatorAppOptions): string | undefined {
	const ready = opts.browserAuth?.kind === "ready" ? opts.browserAuth : undefined;
	const config = ready?.auth.storeConfig ?? opts.authLink?.config;
	const coordinatorId = opts.recipientInviteCoordinatorId;
	if (coordinatorId !== undefined) {
		if (
			!isAuthControllerId(coordinatorId) ||
			[ready?.auth.storeConfig, opts.authLink?.config].some(
				(metadata) => metadata && metadata.coordinatorId !== coordinatorId,
			)
		)
			throw new Error("device_ownership_authorization_unavailable");
		return coordinatorId;
	}
	return config?.coordinatorId;
}

function recipientInviteContext(
	opts: CreateCoordinatorAppOptions,
	token: string,
): { token: string; coordinatorId?: string } {
	const coordinatorId = configuredCoordinatorId(opts);
	return coordinatorId === undefined ? { token } : { token, coordinatorId };
}

/** The coordinator's own ID, from its configuration, or the one that is named. Null without either. */
export function spaceCoordinatorId(
	opts: CreateCoordinatorAppOptions,
	named: string | null = null,
): string | null {
	if (named !== null) return named;
	try {
		const id = configuredCoordinatorId(opts) ?? opts.spaceCoordinatorId;
		return isAuthControllerId(id) ? id : null;
	} catch {
		return null;
	}
}

function accountChangeOptions(
	opts: CreateCoordinatorAppOptions,
): CoordinatorDeviceAccountChangeOptions | undefined {
	const ready = opts.browserAuth?.kind === "ready" ? opts.browserAuth : undefined;
	const configured = ready?.auth.storeConfig ?? opts.authLink?.config;
	if (
		opts.accountChanges &&
		configured &&
		["coordinatorId", "issuer", "revision", "redirectUri", "enabled"].some(
			(key) => Reflect.get(configured, key) !== Reflect.get(opts.accountChanges?.config ?? {}, key),
		)
	)
		throw new Error("coordinator_auth_configuration_conflict");
	if (opts.accountChanges) return opts.accountChanges;
	if (!ready?.auth.resolveAccountChanges) return undefined;
	return {
		config: ready.auth.storeConfig,
		storeFactory: ready.storeFactory,
		assertReady: assertConfiguredAuthSchema,
		operationsFactory: ready.auth.resolveAccountChanges,
	};
}
function registerOptionalCoordinatorAuth(
	app: Hono,
	opts: CreateCoordinatorAppOptions,
	deps: Omit<
		Parameters<typeof registerCoordinatorDeviceAuthLinkRoutes>[1],
		"config" | "storeFactory"
	> & { limiter: InMemoryRequestRateLimiter },
): void {
	if (opts.authLink && opts.browserAuth) throw new Error("coordinator_auth_configuration_conflict");
	const accountChanges = accountChangeOptions(opts);
	const unavailable =
		opts.browserAuth?.kind === "unavailable" &&
		opts.browserAuth.error === AUTH_SCHEMA_UPGRADE_REQUIRED
			? authSchemaUpgradeResponse
			: authenticationUnavailableResponse;
	if (opts.browserAuth?.kind !== "ready") {
		app.all("/v1/auth/account-link-status", unavailable);
		app.all("/v1/auth/resolved-account-owner-status", unavailable);
		app.all("/v1/auth/resolved-account-owner-receipt-status", unavailable);
	}
	if (opts.browserAuth?.kind === "unavailable") {
		for (const path of [
			"/auth/*",
			"/v1/auth/link-attempts",
			"/v1/auth/link-attempts/*",
			HEADLESS_LINK_ATTEMPTS_PATH,
			`${HEADLESS_LINK_ATTEMPTS_PATH}/*`,
			"/v1/auth/account-changes",
			"/v1/auth/account-changes/*",
			"/v1/auth/owner-config",
			"/v1/auth/owner-attempts",
			"/v1/auth/owner-attempts/*",
			DEVICE_REBIND_ATTEMPTS_PATH,
			DEVICE_BINDING_PATH,
			`${DEVICE_REBIND_ATTEMPTS_PATH}/*`,
			DEVICE_REJOIN_FINALIZE_PATH,
			DEVICE_REJOIN_START_PATH,
			DEVICE_REJOIN_STATUS_PATH,
			DEVICE_REJOIN_EVENTS_PATH,
			...PERSON_INVITATION_DEVICE_PATHS,
			"/v1/admin/auth-controller-reviews",
		]) {
			app.all(path, unavailable);
		}
		return;
	}
	if (accountChanges)
		registerCoordinatorDeviceAccountChangeRoutes(app, { ...deps, ...accountChanges });
	const ready = opts.browserAuth;
	const authLink =
		ready?.kind === "ready"
			? { config: ready.auth.storeConfig, storeFactory: ready.storeFactory }
			: opts.authLink;
	if (authLink?.config.enabled) {
		registerCoordinatorDeviceSetupRoutes(app, { ...deps, ...authLink });
		registerCoordinatorDeviceAuthLinkRoutes(app, { ...deps, ...authLink });
		registerCoordinatorAuthControllerReviewRoutes(app, {
			...deps,
			...authLink,
			adminSecret: () => opts.runtime.adminSecret(),
		});
	}
	if (ready?.kind === "ready") registerBrowserHalfRoutes(app, ready, deps, opts);
}

/** Device routes that only work with the browser pages, then the pages themselves. */
function registerBrowserHalfRoutes(
	app: Hono,
	ready: Extract<CoordinatorAppBrowserAuthOptions, { kind: "ready" }>,
	deps: Parameters<typeof registerOptionalCoordinatorAuth>[2],
	opts: Pick<CreateCoordinatorAppOptions, "personInvitationsOff">,
): void {
	const browserDeps = { ...deps, config: ready.auth.storeConfig, storeFactory: ready.storeFactory };
	const invitationDeps = { ...browserDeps, spaceInvitations: ready.auth.spaceInvitations };
	registerDeviceRejoinEvents(app, browserDeps);
	registerCoordinatorAccountLinkStatusRoute(app, browserDeps);
	// A legacy link option has no rebind or headless code-entry pages.
	registerCoordinatorDeviceRebindRoutes(app, browserDeps);
	registerCoordinatorDeviceRejoinFinalizeRoute(app, { ...browserDeps, clientKey: ready.clientKey });
	app.post(
		DEVICE_REJOIN_STATUS_PATH,
		createDeviceRejoinStatusHandler({ ...browserDeps, clientKey: ready.clientKey }),
	);
	if (ready.clientAddress)
		app.post(
			DEVICE_REJOIN_START_PATH,
			createDeviceRejoinStartHandler({ ...browserDeps, clientAddress: ready.clientAddress }),
		);
	if (ready.clientAddress && opts.personInvitationsOff !== true)
		app.post(
			PERSON_INVITATION_SIGN_IN_PATH,
			createPersonInvitationSignInHandler({
				...invitationDeps,
				clientAddress: ready.clientAddress,
			}),
		);
	if (ready.clientAddress && ready.auth.personInvitationJoins === true)
		registerPersonInvitationJoinRoutes(app, {
			...invitationDeps,
			clientAddress: ready.clientAddress,
		});
	// Code entry is mounted only with a verified client address; without that page,
	// a device could create attempts that no browser can ever claim.
	if (ready.clientAddress) registerCoordinatorDeviceHeadlessLinkRoutes(app, browserDeps);
	ready.auth.register(app, ready.clientKey, { clientAddress: ready.clientAddress });
}

export interface CoordinatorVerifyRequestInput {
	method: string;
	pathWithQuery: string;
	bodyBytes: Uint8Array;
	timestamp: string;
	nonce: string;
	signature: string;
	publicKey: string;
	deviceId: string;
}

/** The capabilities object of a presence body, or undefined when it is not an object. */
function presenceCapabilities(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

/** The admin's changes to Spaces, and Space members' signed reads of Project records (ADR 0009). */
function registerSpaceRoutes(
	app: Hono,
	opts: CreateCoordinatorAppOptions,
	admin: Omit<Parameters<typeof registerCoordinatorProjectSpaceRoutes>[1], "authorizeRequest">,
): void {
	const signed: Parameters<typeof registerCoordinatorProjectSpaceRoutes>[1] = {
		...admin,
		authorizeRequest: (store, request) =>
			authorizeRequest(store, opts.runtime, opts.requestVerifier, request),
	};
	registerCoordinatorProjectSpaceRoutes(app, signed);
	registerCoordinatorSpaceAudienceRoutes(app, signed);
	registerCoordinatorKeptAccessRoutes(app, signed);
	const coordinatorId = spaceCoordinatorId(opts);
	registerCoordinatorSpaceCoordinatorIdRoutes(app, { ...admin, coordinatorId });
	registerCoordinatorGroupAdoptionRoutes(app, { ...signed, coordinatorId });
	registerCoordinatorTeamRosterRoutes(app, signed);
}

/** Matches where the sign-in routes are mounted: ready browser settings and a client address. */
function personInvitationSignIn(opts: CreateCoordinatorAppOptions) {
	const ready = opts.browserAuth?.kind === "ready" ? opts.browserAuth : undefined;
	if (!ready?.clientAddress || !ready.auth.storeConfig.enabled) return null;
	const { redirectUri, ...config } = ready.auth.storeConfig;
	return { origin: new URL(redirectUri).origin, ...config };
}

function registerCoordinatorAdminAccessRoutes(
	app: Hono,
	opts: CreateCoordinatorAppOptions,
	deps: Parameters<typeof registerOptionalCoordinatorAuth>[2],
): void {
	const createStore = opts.storeFactory;
	const existingStoreAdmin = {
		...deps,
		storeFactory: () => createStore({ existingOnly: true }),
		authorizeAdmin: (secret: string | undefined) => authorizeAdmin(secret, opts.runtime),
	};
	registerCoordinatorInviteRevocationRoute(app, existingStoreAdmin);
	registerCoordinatorTeamMemberRemovalRoutes(app, existingStoreAdmin);
	registerCoordinatorTeamGroupBindingRoutes(app, existingStoreAdmin);
	registerCoordinatorInviteTokenRoutes(app, existingStoreAdmin);
	const spaceInvitations =
		opts.browserAuth?.kind === "ready" && opts.browserAuth.auth.spaceInvitations === true;
	// Not existing-only: creating an invitation may create the SQLite token key file.
	registerCoordinatorPersonInvitationRoutes(app, {
		...existingStoreAdmin,
		storeFactory: () => createStore(),
		signIn: personInvitationSignIn(opts),
		refusesNew: opts.personInvitationsOff === true,
		refusesSpaces: !spaceInvitations,
	});
	if (opts.personInvitationReviews === true)
		registerCoordinatorPersonInvitationReviewRoutes(app, {
			...existingStoreAdmin,
			authorizeRequest: (store, request) =>
				authorizeRequest(store, opts.runtime, opts.requestVerifier, request),
			signIn: personInvitationSignIn(opts),
			spaces: spaceInvitations,
		});
	registerCoordinatorProjectMoveRoutes(app, {
		...existingStoreAdmin,
		sourceAttachmentAck: opts.sourceAttachmentAck,
		sourceAttachmentAdmin: opts.sourceAttachmentAdmin,
		testSourceAttachmentRecovery: opts.testSourceAttachmentRecovery,
		authorizeRequest: (store, request) =>
			authorizeRequest(store, opts.runtime, opts.requestVerifier, request),
	});
	registerSpaceRoutes(app, opts, existingStoreAdmin);
	registerCoordinatorDeviceRemovalCommands(app, existingStoreAdmin);
	registerManagedTransferPermissionRoute(app, existingStoreAdmin, opts.managedTransfers);
}

function registerCoordinatorRuntimeRoutes(
	app: Hono,
	opts: CreateCoordinatorAppOptions,
	deps: Parameters<typeof registerOptionalCoordinatorAuth>[2],
): void {
	const createStore = opts.storeFactory;
	registerCoordinatorDeviceRevocationRoutes(app, {
		context: opts.deviceRevocation,
		configuredCoordinatorIds: [
			opts.authLink?.config,
			opts.browserAuth?.kind === "ready" ? opts.browserAuth.auth.storeConfig : undefined,
			opts.accountChanges?.config,
		]
			.filter((config) => config !== undefined)
			.map((config) => config?.coordinatorId),
		storeFactory: () => createStore({ existingOnly: true }),
		adminSecret: opts.runtime.adminSecret.bind(opts.runtime),
		rateLimitedResponse: (c, key, authenticated) =>
			deps.rateLimitedResponse(c, key, { authenticated }),
	});
	registerCoordinatorPeerRevocationCheckRoute(app, {
		...deps,
		storeFactory: () => createStore(),
		authorizeRequest: (store, request) =>
			authorizeRequest(store, opts.runtime, opts.requestVerifier, request),
	});
	registerCoordinatorKeyIdFillRoute(app, {
		...deps,
		storeFactory: () => createStore(),
		authorizeAdmin: (secret) => authorizeAdmin(secret, opts.runtime),
	});
	registerCoordinatorDeviceRemovalRoutes(app, {
		rateLimitedResponse: deps.rateLimitedResponse,
		storeFactory: () => createStore({ existingOnly: true }),
		authorizeAdmin: (secret) => authorizeAdmin(secret, opts.runtime),
	});
	registerCoordinatorAdminAccessRoutes(app, opts, deps);
	registerOptionalCoordinatorAuth(app, opts, {
		...deps,
		authorizeRequest: (store, request) =>
			authorizeRequest(store, opts.runtime, opts.requestVerifier, request, {
				maskRemovedDevice: true,
			}),
	});
}

export type CoordinatorRequestVerifier = (
	input: CoordinatorVerifyRequestInput,
) => Promise<boolean> | boolean;

async function verifyInvitationJoinProof(
	c: Context,
	verify: CoordinatorRequestVerifier,
	raw: Uint8Array,
	input: { deviceId: string; publicKey: string },
	data: Record<string, unknown>,
): Promise<boolean> {
	if (data.device_id !== input.deviceId || data.public_key !== input.publicKey) return false;
	const timestamp = c.req.header("X-Opencode-Timestamp");
	const nonce = c.req.header("X-Opencode-Nonce");
	const signature = c.req.header("X-Opencode-Signature");
	if (c.req.header("X-Opencode-Device") !== input.deviceId || !timestamp || !nonce || !signature)
		return false;
	try {
		return (
			(await verify({
				...input,
				method: "POST",
				pathWithQuery: pathWithQuery(c.req.url),
				bodyBytes: raw,
				timestamp,
				nonce,
				signature,
			})) === true
		);
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function authorizeAdmin(
	headerValue: string | null | undefined,
	runtime: CoordinatorRuntimeDeps,
): { ok: boolean; error: string } {
	const expected = runtime.adminSecret();
	if (!expected) return { ok: false, error: "admin_not_configured" };
	const provided = (headerValue ?? "").trim();
	if (!provided) return { ok: false, error: "missing_admin_header" };
	if (!adminSecretMatches(provided, expected)) return { ok: false, error: "invalid_admin_secret" };
	return { ok: true, error: "ok" };
}

/** Extract path + query string from a full URL for signature verification. */
function pathWithQuery(url: string): string {
	const parsed = new URL(url);
	return parsed.search ? `${parsed.pathname}${parsed.search}` : parsed.pathname;
}

async function cleanupNonces(store: CoordinatorStore, cutoff: string): Promise<void> {
	await store.cleanupNonces(cutoff);
}

interface AuthResult {
	ok: boolean;
	error: string;
	enrollment: CoordinatorEnrollment | null;
	/** Set when a stored record of this device refuses it. `bindRefusal` uses it. */
	refused?: RefusedRequest;
}

function refusal(error: string, refused: RefusedRequest): AuthResult {
	return { ok: false, error, enrollment: null, refused };
}

async function removedDeviceDenial(
	store: CoordinatorStore,
	requestVerifier: CoordinatorRequestVerifier,
	groupId: string,
	proof: Omit<CoordinatorVerifyRequestInput, "publicKey">,
): Promise<AuthResult> {
	const unknown: AuthResult = { ok: false, error: "unknown_device", enrollment: null };
	if (!isAuthControllerId(groupId) || !isAuthControllerId(proof.deviceId)) return unknown;
	try {
		const { deviceId } = proof;
		const evidence = await store.getDeviceRevocationTombstone(groupId, deviceId);
		if (evidence?.groupId !== groupId || evidence.deviceId !== deviceId) return unknown;
		const { publicKey, fingerprint } = evidence;
		if (!(await requestVerifier({ ...proof, publicKey }))) return unknown;
		const blocked = await store.listDeviceRevocations({ deviceId, publicKey });
		// A lift or replacement may have committed while signature verification was in flight.
		const current = await store.getDeviceRevocationTombstone(groupId, deviceId);
		if (current?.publicKey !== publicKey || current.fingerprint !== fingerprint) return unknown;
		const error = blocked.length ? "device_revoked" : "device_removed";
		return refusal(error, { groupId, publicKey, proof, state: "confirmed" });
	} catch {
		return unknown;
	}
}

export async function authorizeRequest(
	store: CoordinatorStore,
	runtime: CoordinatorRuntimeDeps,
	requestVerifier: CoordinatorRequestVerifier,
	opts: {
		method: string;
		url: string;
		groupId: string;
		body: Uint8Array;
		deviceId: string | null;
		signature: string | null;
		timestamp: string | null;
		nonce: string | null;
	},
	options?: { maskRemovedDevice: true },
): Promise<AuthResult> {
	const { deviceId, signature, timestamp, nonce } = opts;
	if (!deviceId || !signature || !timestamp || !nonce) {
		return { ok: false, error: "missing_headers", enrollment: null };
	}

	const proof = {
		method: opts.method,
		pathWithQuery: pathWithQuery(opts.url),
		bodyBytes: opts.body,
		deviceId,
		signature,
		timestamp,
		nonce,
	};
	const sourceEnrollment = await store.getEnrollment(opts.groupId, deviceId, true);
	if (!sourceEnrollment) {
		if (options?.maskRemovedDevice) return { ok: false, error: "unknown_device", enrollment: null };
		return removedDeviceDenial(store, requestVerifier, opts.groupId, proof);
	}
	const enrollment = { ...sourceEnrollment };
	if (enrollment.enabled !== 1) {
		const refused = { groupId: opts.groupId, publicKey: enrollment.public_key, proof };
		return refusal("device_disabled", { ...refused, state: "unchecked" });
	}
	const group = await store.getGroup(opts.groupId);
	if (!group) {
		return { ok: false, error: "group_not_found", enrollment: null };
	}
	if (group.archived_at) {
		return { ok: false, error: "group_archived", enrollment: null };
	}

	const publicKey = enrollment.public_key;
	if (typeof publicKey !== "string")
		return { ok: false, error: "unknown_device", enrollment: null };
	let valid: boolean;
	try {
		valid = await requestVerifier({ ...proof, publicKey });
	} catch {
		return { ok: false, error: "signature_verification_error", enrollment: null };
	}

	if (!valid) {
		return { ok: false, error: "invalid_signature", enrollment: null };
	}

	const createdAt = runtime.now();
	const admission = await store.recordAuthorizedNonce({
		groupId: opts.groupId,
		deviceId,
		publicKey,
		nonce,
		createdAt,
	});
	if (admission !== "recorded") {
		return refusal(admission, { groupId: opts.groupId, publicKey, proof, state: "signed" });
	}

	// Clock-source note: the nonce timestamp/cutoff below is driven by the
	// injected runtime.now(), while the request freshness window is enforced
	// inside requestVerifier using real Date.now() (see the worker's
	// request-verifier). In production both are wall-clock so they agree. Under
	// an injected/frozen clock they can diverge; the freshness check is not
	// reachable from runtime.now(), so tests that freeze runtime.now() must keep
	// timestamps within DEFAULT_TIME_WINDOW_S of real time for the verifier to
	// accept them. Unifying the two would require threading the clock into the
	// verifier signature across the core/worker boundary.
	const cutoff = new Date(
		new Date(createdAt).getTime() - DEFAULT_TIME_WINDOW_S * 2 * 1000,
	).toISOString();
	await cleanupNonces(store, cutoff);

	return { ok: true, error: "ok", enrollment };
}

export function authErrorStatus(error: string): 401 | 403 | 409 {
	if (error === "device_disabled" || error === "device_revoked" || error === "device_removed")
		return 403;
	if (error === "group_archived") return 409;
	return 401;
}

function bootstrapAuthorizationErrorStatus(
	error: CoordinatorBootstrapGrantAuthorizationError,
): 403 | 404 | 409 | 503 {
	switch (error) {
		case "grant_not_found":
		case "seed_enrollment_not_found":
		case "worker_enrollment_not_found":
			return 404;
		case "grant_revoked":
		case "grant_expired":
		case "device_revoked":
			return 403;
		case "group_archived":
			return 409;
		default:
			return 503;
	}
}

async function bootstrapAuthorizationResponse(
	c: Context,
	store: CoordinatorStore,
	input: CoordinatorBootstrapGrantAuthorizationInput,
) {
	try {
		const result = await store.getBootstrapGrantAuthorization(input);
		if (result.kind === "rejected") {
			return c.json({ error: result.error }, bootstrapAuthorizationErrorStatus(result.error));
		}
		const payload: CoordinatorBootstrapGrantVerification = {
			authorization_version: result.authorizationVersion,
			grant: result.grant,
			seed_enrollment: result.seedEnrollment,
			worker_enrollment: result.workerEnrollment,
		};
		return c.json(payload);
	} catch {
		return c.json({ error: "bootstrap_authorization_unavailable" }, 503);
	}
}

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------

export async function readRequestBytes(
	c: Context,
	maxBytes = MAX_BODY_BYTES,
): Promise<Uint8Array | null> {
	const contentLength = Number.parseInt(c.req.header("content-length") ?? "", 10);
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		return null;
	}
	const stream = c.req.raw.body;
	if (!stream) return new Uint8Array();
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
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return combined;
}

/** Refusals that name the state of the device itself. Each answers 403. */
const DEVICE_REFUSALS = new Set([
	"device_revoked",
	"device_removed",
	"device_disabled",
	"device_id_invalid",
]);

function deviceRevokedResponse(c: Context, error: unknown): Response {
	const ownership = deviceOwnershipErrorResponse(c, error);
	if (ownership) return ownership;
	if (error instanceof Error && DEVICE_REFUSALS.has(error.message)) {
		return c.json({ error: error.message }, 403);
	}
	throw error;
}

/** Refusals that every enrollment route answers alike: the group's state, then ownership. */
function deviceOwnershipErrorResponse(c: Context, error: unknown): Response | null {
	const refused = groupAccessErrorResponse(c, error);
	if (refused) return refused;
	if (!(error instanceof Error)) return null;
	if (error.message === "device_ownership_requires_verified_identity") {
		return c.json({ error: "device_ownership_requires_verified_identity" }, 403);
	}
	if (error.message === "device_ownership_authorization_unavailable") {
		return c.json({ error: "device_ownership_authorization_unavailable" }, 503);
	}
	return null;
}

function recipientInviteAcceptanceErrorResponse(c: Context, error: unknown): Response {
	const ownership = deviceOwnershipErrorResponse(c, error);
	if (ownership) return ownership;
	const code = error instanceof Error ? error.message : "invite_invalid";
	return c.json({ error: code }, recipientInviteErrorStatus(code));
}

async function acceptRecipientInvitation(
	c: Context,
	store: CoordinatorStore,
	input: Parameters<CoordinatorStore["consumeRecipientInvite"]>[0],
) {
	try {
		const {
			status,
			invite,
			bootstrap_grant: grant,
			reviewed_intent,
		} = await store.consumeRecipientInvite(input);
		return c.json({
			ok: true,
			status,
			kind: invite.invite_kind,
			group_id: invite.group_id,
			identity_id: invite.recipient_actor_id,
			policy_team_id: invite.policy_team_id ?? null,
			target_identity_id: invite.target_identity_id ?? null,
			assigned_identity_id: invite.assigned_identity_id ?? null,
			bootstrap_grant_id: grant?.grant_id ?? null,
			inviter_device: grant
				? await store.getEnrollment(invite.group_id, grant.seed_device_id)
				: null,
			reviewed_preview_digest: invite.reviewed_preview_digest,
			reviewed_intent,
		});
	} catch (error) {
		return recipientInviteAcceptanceErrorResponse(c, error);
	}
}

function projectInviteAcceptanceErrorResponse(c: Context, error: unknown): Response {
	const ownership = deviceOwnershipErrorResponse(c, error);
	if (ownership) return ownership;
	const code = error instanceof Error ? error.message : "invite_invalid";
	if (DEVICE_REFUSALS.has(code)) return c.json({ error: code }, 403);
	if (code === "invite_expired") return c.json({ error: code }, 410);
	if (code === "invite_invalid") return c.json({ error: code }, 404);
	return c.json({ error: code }, 409);
}

async function acceptProjectInvitation(
	c: Context,
	store: CoordinatorStore,
	input: Parameters<CoordinatorStore["consumeProjectInvite"]>[0],
	acceptedIntent: {
		operation_id: string;
		reviewed_project_set_digest: string;
		projects: ReturnType<typeof parseAcceptedProjectIntent>;
	},
) {
	try {
		const {
			invite,
			seed_enrollment: seed,
			bootstrap_grant: grant,
		} = await store.consumeProjectInvite(input);
		return c.json({
			ok: true,
			status: PROJECT_INVITE_PENDING_STATUS,
			group_id: invite.group_id,
			operation_id: invite.operation_id,
			trust_state: invite.trust_state,
			bootstrap_grant_id: grant?.grant_id ?? null,
			inviter_device: seed
				? {
						device_id: seed.device_id,
						public_key: seed.public_key,
						fingerprint: seed.fingerprint,
						display_name: seed.display_name,
					}
				: null,
			accepted_project_intent: acceptedIntent,
		});
	} catch (error) {
		return projectInviteAcceptanceErrorResponse(c, error);
	}
}

const DEVICE_NAME_REFUSED =
	"The device's name has hidden or control characters, or more than 120 characters. Use another name, then try again. The invitation stays valid.";

/** The name to store for a device, or the reason to refuse it. */
function deviceNameToStore(
	c: Context,
	value: string | null | undefined,
	{ field, detail }: { field: string; detail?: string },
): { refusal: Response } | { displayName: string | null } {
	try {
		return { displayName: normalizeStoredDeviceName(value, field) };
	} catch (error) {
		const code = error instanceof Error ? error.message : `${field}_invalid`;
		return { refusal: c.json({ error: code, detail }, 400) };
	}
}

/** Refuses an ID that can't be stored, and a fingerprint of another key. */
function deviceKeyRefusal(
	c: Context,
	{
		deviceId,
		publicKey,
		fingerprint,
	}: { deviceId: string; publicKey: string; fingerprint: string },
): Response | null {
	if (!isCanonicalCoordinatorIdentifier(deviceId))
		return c.json({ error: "device_id_invalid" }, 400);
	if (fingerprintPublicKey(publicKey) !== fingerprint)
		return c.json({ error: "fingerprint_mismatch" }, 400);
	return null;
}

async function acceptEnrollmentInvitation(
	c: Context,
	store: CoordinatorStore,
	invite: CoordinatorInvite,
	input: Omit<CoordinatorCreateJoinRequestInput, "groupId" | "inviteId">,
) {
	const { group_id: groupId, invite_id: inviteId, policy } = invite;
	const group = await store.getGroup(groupId);
	if (!group) return c.json({ error: "group_not_found" }, 404);
	if (group.archived_at) return c.json({ error: "group_archived" }, 409);

	const reply = { ok: true, group_id: groupId, policy };
	const enrollment = await store.getEnrollment(groupId, input.deviceId, true);
	// An admin turned this device off, and a legacy invitation does not turn it back on.
	if (enrollment && !enrollment.enabled) return c.json({ error: "device_disabled" }, 403);
	if (enrollment) return c.json({ ...reply, status: "already_enrolled" });
	// An ordinary code sends the person's name here. The refusal names the option that changes it.
	const field = "recipient_display_name";
	const name = deviceNameToStore(c, input.displayName, { field, detail: DEVICE_NAME_REFUSED });
	if ("refusal" in name) return name.refusal;
	const { displayName } = name;
	if (policy === "approval_required") {
		const request = await store.createJoinRequest({ ...input, displayName, groupId, inviteId });
		return c.json({ ...reply, status: "pending", request_id: request.request_id });
	}
	if (policy !== "auto_admit") return c.json({ error: `unknown invite policy: ${policy}` }, 400);
	const { deviceId, fingerprint, publicKey } = input;
	await store.enrollDevice(
		groupId,
		{ deviceId, fingerprint, publicKey, displayName },
		{ inviteId },
	);
	return c.json({ ...reply, status: "enrolled" });
}

async function enrollAdminDevice(
	c: Context,
	createStore: () => CoordinatorStore,
	groupId: string,
	input: Parameters<CoordinatorStore["enrollDevice"]>[1],
): Promise<Response> {
	const name = deviceNameToStore(c, input.displayName, { field: "display_name" });
	if ("refusal" in name) return name.refusal;
	const store = createStore();
	try {
		await store.createGroup(groupId);
		await store.enrollDevice(groupId, { ...input, displayName: name.displayName });
		return c.json({ ok: true });
	} catch (error) {
		return deviceRevokedResponse(c, error);
	} finally {
		await store.close();
	}
}

async function reviewJoinRequestWithRevocationDenial(
	...args: Parameters<typeof handleJoinRequestReview>
): Promise<Response> {
	try {
		return await handleJoinRequestReview(...args);
	} catch (error) {
		if (
			error instanceof Error &&
			(error.message === "join_review_unavailable" || error.message === "join_review_incomplete")
		) {
			return args[0].json({ error: error.message }, 503);
		}
		if (error instanceof Error && error.message === "invite_invalid")
			return args[0].json({ error: "invite_invalid" }, 404);
		return deviceRevokedResponse(args[0], error);
	}
}

/**
 * A coordinator that cannot record a removal yet answers 503 with the store's
 * fixed error, and no enrollment is deleted. Any other failure stays a server error.
 */
async function removeAdminDevice(
	c: Context,
	store: CoordinatorStore,
	groupId: string,
	deviceId: string,
): Promise<Response> {
	try {
		const ok = await store.removeDevice(groupId, deviceId);
		if (!ok) return c.json({ error: "device_not_found" }, 404);
		return c.json({ ok: true });
	} catch (error) {
		if (error instanceof Error && error.message === "device_removal_unavailable")
			return c.json({ error: "device_removal_unavailable" }, 503);
		throw error;
	} finally {
		await store.close();
	}
}

async function enableAdminDevice(
	c: Context,
	store: CoordinatorStore,
	groupId: string,
	deviceId: string,
): Promise<Response> {
	try {
		const ok = await store.setDeviceEnabled(groupId, deviceId, true);
		if (!ok) return c.json({ error: "device_not_found" }, 404);
		return c.json({ ok: true });
	} catch (error) {
		return deviceRevokedResponse(c, error);
	} finally {
		await store.close();
	}
}

async function peerDiscoveryResponse(
	c: Context,
	store: CoordinatorStore,
	requester: CoordinatorEnrollment,
	relayHealthProbes?: readonly RelayHealthProbeEnrollment[],
): Promise<Response> {
	const groupId = requester.group_id;
	try {
		const peers = await store.listGroupPeers(groupId, requester.device_id);
		const items = await withServiceRoles(peers, () => groupId, relayHealthProbes);
		return c.json({ items: await withDeviceRejoinDisplay(store, groupId, items) });
	} catch {
		return c.json({ error: "peer_discovery_unavailable" }, 503);
	}
}

/** Refuses an unknown invitation kind, a paused one, or one that doesn't match its operation. */
function inviteKindRefusal(
	c: Context,
	inviteKind: CoordinatorInviteKind,
	operationId: string | null,
): Response | null {
	if (
		!(["legacy_enrollment", "project_share", "team_member", "add_device"] as const).includes(
			inviteKind,
		)
	) {
		return c.json({ error: "invite_kind_invalid" }, 400);
	}
	if (EXACT_PROJECT_SHARES_PAUSED && inviteKind === "project_share") {
		return c.json(PROJECT_SHARES_PAUSED_REFUSAL, 409);
	}
	if (inviteKind === "project_share" ? !operationId : Boolean(operationId)) {
		return c.json({ error: "invite_kind_intent_mismatch" }, 400);
	}
	return null;
}

/**
 * Refuses to describe a paused invitation or an expired one. An accepted invitation to specific
 * Projects doesn't expire, so its recipient can repeat the acceptance.
 */
function inviteInspectionRefusal(
	c: Context,
	invite: CoordinatorInvite,
	now: string,
): Response | null {
	const projectInvite = Boolean(invite.operation_id || invite.reviewed_project_set_digest);
	if (EXACT_PROJECT_SHARES_PAUSED && projectInvite) {
		return c.json(PROJECT_SHARES_PAUSED_REFUSAL, 409);
	}
	if (new Date(invite.expires_at) <= new Date(now) && (!projectInvite || !invite.consumed_at)) {
		return c.json({ error: "invite_expired" }, 410);
	}
	return null;
}

const ALLOWED_PROJECT_ACCEPTANCE_FIELDS: ReadonlySet<string> = new Set([
	"token",
	"operation_id",
	"device_id",
	"public_key",
	"fingerprint",
	"display_name",
	"recipient_actor_id",
	"recipient_display_name",
	"device_display_name",
]);

/** Refuses to accept an invitation to specific Projects while they're paused, or with other fields. */
function projectAcceptanceRefusal(c: Context, data: Record<string, unknown>): Response | null {
	// Repeating an acceptance is refused too: it finishes setting up the same share.
	if (EXACT_PROJECT_SHARES_PAUSED) return c.json(PROJECT_SHARES_PAUSED_REFUSAL, 409);
	if (Object.keys(data).some((key) => !ALLOWED_PROJECT_ACCEPTANCE_FIELDS.has(key))) {
		return c.json({ error: "unexpected_project_invite_fields" }, 400);
	}
	return null;
}

function projectInviteState(invite: CoordinatorInvite): "accepted" | "waiting_for_acceptance" {
	return invite.consumed_at ? "accepted" : "waiting_for_acceptance";
}

/**
 * The link of a project invitation that is still open, rebuilt from its bearer
 * token, or null. Without a key, inviteTokenRefusals answers the request with 503.
 */
async function projectInviteLinkValue(
	c: Context,
	store: CoordinatorStore,
	invite: CoordinatorInvite,
	options: {
		projects: ReadonlyArray<{ display_name?: unknown; existing_memory_count?: unknown }>;
		now: string;
	},
): Promise<string | null> {
	if (invite.revoked_at || new Date(invite.expires_at) <= new Date(options.now)) return null;
	const token = await store.inviteLinkToken(invite);
	if (!token) return null;
	const payload: InvitePayload = {
		v: 1,
		kind: "coordinator_team_invite",
		coordinator_url: new URL(c.req.url).origin,
		group_id: invite.group_id,
		policy: invite.policy,
		token,
		expires_at: invite.expires_at,
		team_name: invite.team_name_snapshot,
		operation_id: String(invite.operation_id),
		inviter_name: invite.inviter_display_name ?? null,
		project_summaries: options.projects.map((project) => ({
			display_name: String(project.display_name ?? ""),
			existing_memory_count: Number(project.existing_memory_count ?? 0),
		})),
	};
	return inviteLink(encodeInvitePayload(payload));
}

function coordinatorAppWithRelay(options?: CoordinatorRelayAdmissionOptions): Hono {
	const app = new Hono();
	app.use(inviteTokenRefusals);
	registerCoordinatorRelayAdmissionRoute(app, options);
	return app;
}

type ScopeReadRateLimit = (c: Context, key: string, authenticated: boolean) => Response | null;

/**
 * With `mayBind`, a signed refusal names its request, so the device can act on it. That comes
 * before the limit of the path, which all devices share and which unsigned requests can use up.
 */
async function groupMemberRefusal(
	c: Context,
	store: CoordinatorStore,
	opts: CreateCoordinatorAppOptions,
	auth: AuthResult,
	{ rateLimit, mayBind }: { rateLimit: ScopeReadRateLimit; mayBind?: RefusalBudget },
): Promise<Response> {
	const status = authErrorStatus(auth.error);
	const binding = mayBind && (await bindRefusal(store, opts.requestVerifier, auth, mayBind));
	if (binding) return c.json({ error: auth.error, ...binding }, status);
	return rateLimit(c, c.req.path, false) ?? c.json({ error: auth.error }, status);
}

async function authorizeScopeGroupMember(
	store: CoordinatorStore,
	groupId: string,
	c: Context,
	opts: CreateCoordinatorAppOptions,
	rateLimitedResponse: ScopeReadRateLimit,
	mayBind?: RefusalBudget,
) {
	const auth = await authorizeRequest(store, opts.runtime, opts.requestVerifier, {
		method: c.req.method,
		url: c.req.url,
		groupId,
		body: new Uint8Array(0),
		deviceId: c.req.header("X-Opencode-Device") ?? null,
		signature: c.req.header("X-Opencode-Signature") ?? null,
		timestamp: c.req.header("X-Opencode-Timestamp") ?? null,
		nonce: c.req.header("X-Opencode-Nonce") ?? null,
	});
	if (!auth.ok || !auth.enrollment)
		return {
			auth,
			response: await groupMemberRefusal(c, store, opts, auth, {
				rateLimit: rateLimitedResponse,
				mayBind,
			}),
		};
	opts.relayHealth?.verifiedGroupMember(c.req.raw, String(auth.enrollment.device_id), groupId);
	return { auth, response: rateLimitedResponse(c, String(auth.enrollment.device_id), true) };
}

/**
 * A device matches a membership read to its request by the echoed nonce, so no
 * cache may keep one, and each answer echoes the nonce its verified request signed.
 */
function membershipReadNonce(c: Context): string {
	c.header("Cache-Control", "no-store");
	return c.req.header("X-Opencode-Nonce") ?? "";
}

async function scopeCatalogueResponse(
	c: Context,
	opts: CreateCoordinatorAppOptions,
	rateLimit: ScopeReadRateLimit,
	mayBind: RefusalBudget,
): Promise<Response> {
	const nonce = membershipReadNonce(c);
	const groupId = (c.req.query("group_id") ?? "").trim();
	if (!groupId) return c.json({ error: "group_id_required" }, 400);
	const store = opts.storeFactory();
	try {
		const { auth, response } = await authorizeScopeGroupMember(
			store,
			groupId,
			c,
			opts,
			rateLimit,
			mayBind,
		);
		if (response) return response;
		if (!auth.enrollment) return c.json({ error: "unknown_device" }, 401);
		const scopes = await store.listScopes({ groupId, includeInactive: false });
		// One indexed lookup of this device's memberships avoids reading all scope members.
		const memberships = await store.listDeviceScopeMemberships(
			String(auth.enrollment.device_id),
			false,
		);
		const membershipByScope = new Map(
			memberships.map((membership) => [membership.scope_id, membership]),
		);
		const items = scopes.filter((scope) => {
			if (scope.status !== "active") return false;
			const membership = membershipByScope.get(scope.scope_id);
			// A membership granted under another group, coordinator or manifest stays
			// behind when the Space moves. List the Space only under the binding that
			// the member authorization route would also accept.
			return Boolean(membership && isCurrentScopeMember(scope, membership));
		});
		// Catalogue version describes discovery format only, never member/key authority.
		return c.json({ version: 1, items, request_nonce: nonce });
	} finally {
		await store.close();
	}
}

async function scopeMemberResponse(
	c: Context,
	opts: CreateCoordinatorAppOptions,
	rateLimit: ScopeReadRateLimit,
	mayBind: RefusalBudget,
): Promise<Response> {
	const nonce = membershipReadNonce(c);
	const groupId = (c.req.query("group_id") ?? "").trim();
	const scopeId = String(c.req.param("scope_id") ?? "").trim();
	if (!groupId) return c.json({ error: "group_id_required" }, 400);
	if (!scopeId) return c.json({ error: "scope_id_required" }, 400);
	const store = opts.storeFactory();
	try {
		const { auth, response } = await authorizeScopeGroupMember(
			store,
			groupId,
			c,
			opts,
			rateLimit,
			mayBind,
		);
		if (response) return response;
		if (!auth.enrollment) return c.json({ error: "unknown_device" }, 401);
		return await scopeAuthorizationResponse(c, store, {
			groupId,
			scopeId,
			requester: auth.enrollment,
			requestNonce: nonce,
		});
	} finally {
		await store.close();
	}
}

async function groupViewRoute(
	c: Context,
	opts: CreateCoordinatorAppOptions,
	rateLimit: ScopeReadRateLimit,
	{ mayBind, limiter }: { mayBind: RefusalBudget; limiter: InMemoryRequestRateLimiter },
): Promise<Response> {
	const requestNonce = membershipReadNonce(c);
	const groupId = (c.req.query("group_id") ?? "").trim();
	if (!groupId) return c.json({ error: "group_id_required" }, 400);
	const store = opts.storeFactory();
	try {
		const { auth, response } = await authorizeScopeGroupMember(
			store,
			groupId,
			c,
			opts,
			rateLimit,
			mayBind,
		);
		if (response) return response;
		if (!auth.enrollment) return c.json({ error: "unknown_device" }, 401);
		return await groupViewResponse(c, store, {
			requester: auth.enrollment,
			requestNonce,
			limiter,
		});
	} finally {
		await store.close();
	}
}

/**
 * Relay info for a device-signed member of a served group. Every refusal after
 * the group ID check matches `/v1/peers`: auth failures return the same status
 * and error, and a group this coordinator's relay does not serve, including
 * relay off, returns the 401 `unknown_device` a non-member gets.
 */
async function relayInfoResponse(
	c: Context,
	opts: CreateCoordinatorAppOptions,
	relayInfo: ReadonlyMap<string, CoordinatorRelayInfo>,
	rateLimit: ScopeReadRateLimit,
): Promise<Response> {
	c.header("Cache-Control", "no-store");
	const groupId = (c.req.query("group_id") ?? "").trim();
	if (!groupId) return c.json({ error: "group_id_required" }, 400);
	const store = opts.storeFactory();
	try {
		const { response } = await authorizeScopeGroupMember(store, groupId, c, opts, rateLimit);
		if (response) return response;
		const info = relayInfo.get(groupId);
		if (!info) return c.json({ error: "unknown_device" }, 401);
		return c.json(info);
	} finally {
		await store.close();
	}
}

/**
 * The membership reads: GET /v1/scopes is a discovery catalogue, never member or
 * key authority, and GET /v1/scopes/:scope_id/members lists the members of an
 * authorized scope. GET /v1/group-view answers both at once, from one read. Then
 * GET /v1/relay/info, which returns the relay service key and paths for a served group. All share one rate limiter.
 */
function registerSignedReadRoutes(
	app: InstanceType<typeof Hono>,
	opts: CreateCoordinatorAppOptions,
	rateLimit: ScopeReadRateLimit,
	{ limiter, refusals }: { limiter: InMemoryRequestRateLimiter; refusals: number },
): void {
	const mayBind = refusalBudget(limiter, refusals);
	// Requests for any Space must not use up the checks of the catalogue, which a device reads first.
	const forCatalogue: RefusalBudget = (device) => mayBind(`catalogue:${device}`);
	const forMembers: RefusalBudget = (device) => mayBind(`members:${device}`);
	app.get("/v1/scopes", (c) => scopeCatalogueResponse(c, opts, rateLimit, forCatalogue));
	app.get("/v1/scopes/:scope_id/members", (c) =>
		scopeMemberResponse(c, opts, rateLimit, forMembers),
	);
	const forGroupView: RefusalBudget = (device) => mayBind(`group-view:${device}`);
	app.get("/v1/group-view", (c) =>
		groupViewRoute(c, opts, rateLimit, { mayBind: forGroupView, limiter }),
	);
	const relayInfo = relayInfoByGroup(opts.relayAdmission);
	app.get("/v1/relay/info", (c) => relayInfoResponse(c, opts, relayInfo, rateLimit));
}

function isEnabledQueryFlag(value: string | undefined): boolean {
	return ["1", "true", "yes"].includes((value ?? "0").trim().toLowerCase());
}

/**
 * A probe device in one group it monitors. Device IDs are caller-chosen, so an enrollment is
 * the probe only when its group, ID and key all match.
 */
export interface RelayHealthProbeEnrollment {
	readonly groupId: string;
	readonly deviceId: string;
	/** SSH text of the probe's public key. */
	readonly publicKey: string;
}

async function isConfiguredProbe(
	device: { device_id: string; public_key: string },
	groupId: string,
	probes: readonly RelayHealthProbeEnrollment[],
): Promise<boolean> {
	const probe = probes.find(
		(item) => item.groupId === groupId && item.deviceId === device.device_id,
	);
	if (!probe) return false;
	const keyId = await ed25519KeyIdForRevocation(device.public_key);
	return keyId !== null && keyId === (await ed25519KeyIdForRevocation(probe.publicKey));
}

/**
 * Labels this coordinator's own configured infrastructure devices in a listing. The label
 * comes only from the coordinator's settings, never from what a device sent about itself.
 */
async function withServiceRoles<T extends { device_id: string; public_key: string }>(
	devices: T[],
	groupIdOf: (device: T) => string,
	probes: readonly RelayHealthProbeEnrollment[] = [],
): Promise<(T & { service_role?: CoordinatorServiceRole })[]> {
	return await Promise.all(
		devices.map(async (device) =>
			(await isConfiguredProbe(device, groupIdOf(device), probes))
				? { ...device, service_role: "relay_health_probe" as const }
				: device,
		),
	);
}

/**
 * Marks enrollments whose device ID or key is revoked coordinator-wide. A failed
 * read leaves them unmarked, which matches older coordinators.
 */
async function withRevocationMarks(
	store: CoordinatorStore,
	enrollments: CoordinatorEnrollment[],
): Promise<CoordinatorEnrollment[]> {
	if (enrollments.length === 0 || !store.listRevokedSubjects) return enrollments;
	try {
		const subjects = await store.listRevokedSubjects();
		if (subjects.length === 0) return enrollments;
		const revoked = new Set(subjects.map((row) => `${row.subject_kind}\n${row.subject_value}`));
		return await Promise.all(
			enrollments.map(async (enrollment) => {
				const keyId = await ed25519KeyIdForRevocation(enrollment.public_key);
				const isRevoked =
					revoked.has(`device_id\n${enrollment.device_id}`) ||
					(keyId !== null && revoked.has(`ed25519_key\n${keyId}`));
				return isRevoked ? { ...enrollment, revoked: true } : enrollment;
			}),
		);
	} catch {
		return enrollments;
	}
}

async function adminDeviceListing(
	c: Context,
	store: CoordinatorStore,
	groupId: string,
	includeDisabled: boolean,
	relayHealthProbes: readonly RelayHealthProbeEnrollment[] = [],
): Promise<Response> {
	const enrollments = await store.listEnrolledDevices(groupId, includeDisabled);
	const labeled = await withServiceRoles(enrollments, (row) => row.group_id, relayHealthProbes);
	const listed = await withRevocationMarks(store, labeled);
	return c.json({ items: await withDeviceRejoinDisplay(store, groupId, listed) });
}

/**
 * Store refusals of an invitation create that the route answers. Team
 * invitations are also refused because of the Team's coordinator group: the
 * Team ID is bound to another group, it is unbound but Team invitations for it
 * came from more than one group, or the binding storage is missing.
 */
const INVITE_CREATE_REFUSALS: Readonly<Record<string, 409 | 503>> = {
	invite_operation_intent_conflict: 409,
	invite_already_bound: 409,
	team_bound_to_other_group: 409,
	team_binding_conflict: 409,
	team_group_binding_unavailable: 503,
};

function inviteCreateRefusal(error: unknown): { error: string; status: 409 | 503 } | null {
	const code = error instanceof Error ? error.message : "";
	const status = Object.hasOwn(INVITE_CREATE_REFUSALS, code) ? INVITE_CREATE_REFUSALS[code] : null;
	return status ? { error: code, status } : null;
}

const queryFlag = (value: string | undefined | null) =>
	["1", "true", "yes"].includes(
		String(value ?? "")
			.trim()
			.toLowerCase(),
	);

/** `allowArchived` is for removing access, and for the reads made before unarchiving a group. */
async function requireActiveAdminGroup(
	store: CoordinatorStore,
	groupId: string,
	c: Context,
	{ allowArchived = false } = {},
) {
	if (!groupId) return c.json({ error: "group_id_required" }, 400);
	const group = await store.getGroup(groupId);
	if (!group) return c.json({ error: "group_not_found" }, 404);
	if (group.archived_at && !allowArchived) return c.json({ error: "group_archived" }, 409);
	return null;
}

async function findAdminScope(
	store: CoordinatorStore,
	groupId: string,
	scopeId: string,
	c: Context,
	options: { allowArchived?: boolean } = {},
): Promise<{ scope: CoordinatorScope | null; response: Response | null }> {
	const groupError = await requireActiveAdminGroup(store, groupId, c, options);
	if (groupError) return { scope: null, response: groupError };
	if (!scopeId) return { scope: null, response: c.json({ error: "scope_id_required" }, 400) };
	const matching = await store.listScopes({ groupId, includeInactive: true });
	const scope = matching.find((item) => item.scope_id === scopeId) ?? null;
	if (!scope) return { scope: null, response: c.json({ error: "scope_not_found" }, 404) };
	return { scope, response: null };
}

/** An archived group is listed only when asked, and the answer says whether it is archived. */
const archivedRead = (c: Context) => ({
	allowArchived: queryFlag(c.req.query("archived_group")),
});

const groupArchivedField = async (c: Context, store: CoordinatorStore, groupId: string) =>
	archivedRead(c).allowArchived
		? { group_archived: Boolean((await store.getGroup(groupId))?.archived_at) }
		: {};

/**
 * A group's Spaces and its state. An unreadable state is left out, so that the list still answers.
 * `refuses_job_endings` tells a client that this coordinator refuses the background sharing job's
 * revokes in an adopted group, so an admin device that isn't updated can't end access there. It
 * speaks for this instance now, so the route doesn't let the answer be cached.
 */
async function spaceList(c: Context, store: CoordinatorStore, groupId: string) {
	const groupError = await requireActiveAdminGroup(store, groupId, c, archivedRead(c));
	if (groupError) return groupError;
	const includeInactive = queryFlag(c.req.query("include_inactive"));
	const extra = await groupArchivedField(c, store, groupId);
	const items = await store.listScopes({ groupId, includeInactive });
	const groupAccess = await store.readGroupAccessState(groupId).catch(() => undefined);
	c.header("Cache-Control", "no-store");
	return c.json({ items, group_access: groupAccess, refuses_job_endings: true, ...extra });
}

function adminMembershipErrorResponse(c: Context, action: "grant" | "revoke", error: unknown) {
	if (error instanceof CoordinatorMembershipError) {
		const response = adminMembershipErrorDetails(action, error.code);
		if (response) return c.json({ error: response.reason }, response.status);
	}
	const message = error instanceof Error ? error.message : String(error);
	return c.json({ error: message }, message === SCOPE_MEMBERSHIP_EFFECT_CONFLICT ? 409 : 400);
}

/** The refusal of a frozen or adopted group, or null for any other error. */
function groupAccessErrorResponse(c: Context, error: unknown): Response | null {
	if (!(error instanceof CoordinatorMembershipError)) return null;
	if (error instanceof CoordinatorTurnOnRefusedError)
		return c.json({ error: error.code, refused_spaces: error.refusedSpaces() }, 409);
	const conflicts = ["group_access_frozen", "scope_membership_managed", "scope_membership_changed"];
	if (conflicts.includes(error.code)) return c.json({ error: error.code }, 409);
	if (error.code === "scope_membership_authority_unavailable")
		return c.json({ error: error.code }, 503);
	return null;
}

async function unarchiveGroupResponse(c: Context, store: CoordinatorStore, groupId: string) {
	try {
		const ok = await store.unarchiveGroup(groupId);
		if (!ok) return c.json({ error: "group_not_found_or_not_archived" }, 404);
		return c.json({ ok: true, group: await store.getGroup(groupId) });
	} catch (error) {
		const refused = groupAccessErrorResponse(c, error);
		if (refused) return refused;
		throw error;
	}
}

/** Anything but a refusal by the group's state is an input error. */
function adminScopeErrorResponse(c: Context, error: unknown) {
	const refused = groupAccessErrorResponse(c, error);
	if (refused) return refused;
	return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
}

function adminMembershipErrorDetails(
	action: "grant" | "revoke",
	code: CoordinatorMembershipError["code"],
) {
	switch (code) {
		case "scope_membership_changed":
		case "scope_membership_managed":
		case "group_access_frozen":
			return { reason: code, status: 409 } as const;
		case "scope_membership_authority_unavailable":
			return { reason: code, status: 503 } as const;
		case "scope_group_mismatch":
			return { reason: "scope_not_found", status: 404 } as const;
	}
	if (action === "revoke") return null;
	switch (code) {
		case "scope_not_found":
			return { reason: code, status: 404 } as const;
		case "device_not_enrolled":
			return { reason: "device_not_enrolled_for_scope_group", status: 404 } as const;
		case "scope_inactive":
			return { reason: "scope_not_active", status: 409 } as const;
		case "scope_membership_revoked":
			return { reason: code, status: 409 } as const;
	}
}

export function createCoordinatorApp(
	opts?: CreateCoordinatorAppOptions,
): InstanceType<typeof Hono> {
	if (!opts?.storeFactory || !opts.runtime || !opts.requestVerifier) {
		throw new Error("createCoordinatorApp requires storeFactory, runtime, and requestVerifier.");
	}
	const { runtime, storeFactory: createStore, requestVerifier } = opts;
	const requestRateLimit = opts.requestRateLimit ?? {};
	const rateLimiter = requestRateLimit.limiter ?? createInMemoryRequestRateLimiter();
	const readLimit = Math.max(
		1,
		Math.trunc(requestRateLimit.readLimit ?? DEFAULT_COORDINATOR_READ_LIMIT),
	);
	const mutationLimit = Math.max(
		1,
		Math.trunc(requestRateLimit.mutationLimit ?? DEFAULT_COORDINATOR_MUTATION_LIMIT),
	);
	const unauthenticatedReadLimit = Math.max(
		1,
		Math.trunc(requestRateLimit.unauthenticatedReadLimit ?? Math.min(20, readLimit)),
	);
	const unauthenticatedMutationLimit = Math.max(
		1,
		Math.trunc(requestRateLimit.unauthenticatedMutationLimit ?? Math.min(10, mutationLimit)),
	);
	const app = coordinatorAppWithRelay(opts.relayAdmission);
	opts.relayHealth?.install(app);
	const textDecoder = new TextDecoder();

	function rateLimitedResponse(c: Context, key: string, authenticated: boolean) {
		const isRead = c.req.method === "GET" || c.req.method === "HEAD" || c.req.method === "OPTIONS";
		const result = rateLimiter.check(
			`${c.req.method}:${authenticated ? "auth" : "anon"}:${key}`,
			authenticated
				? isRead
					? readLimit
					: mutationLimit
				: isRead
					? unauthenticatedReadLimit
					: unauthenticatedMutationLimit,
		);
		if (result.allowed) return null;
		c.header("Retry-After", String(result.retryAfterS));
		return c.json({ error: "rate_limited", retry_after_s: result.retryAfterS }, 429);
	}

	function parseJsonObject(raw: Uint8Array): Record<string, unknown> | null {
		try {
			const data: unknown = JSON.parse(textDecoder.decode(raw));
			if (typeof data !== "object" || data === null || Array.isArray(data)) {
				return null;
			}
			return data as Record<string, unknown>;
		} catch {
			return null;
		}
	}

	registerCoordinatorRuntimeRoutes(app, opts, {
		authorizeRequest: (store, request) =>
			authorizeRequest(store, runtime, requestVerifier, request),
		authErrorStatus,
		readRequestBytes,
		parseJsonObject,
		rateLimitedResponse: (c, key, options) => rateLimitedResponse(c, key, options.authenticated),
		limiter: rateLimiter,
	});

	function optionalString(data: Record<string, unknown>, key: string): string | null {
		const value = data[key];
		if (value == null) return null;
		return String(value).trim() || null;
	}

	function optionalHeaderString(value: string | null | undefined): string | null {
		return value?.trim() || null;
	}

	function optionalNumber(data: Record<string, unknown>, key: string): number | null {
		const value = data[key];
		if (value == null || value === "") return null;
		if (typeof value !== "number" && typeof value !== "string") return Number.NaN;
		if (typeof value === "string") {
			const trimmed = value.trim();
			if (!trimmed) return Number.NaN;
			const number = Number(trimmed);
			return Number.isFinite(number) ? Math.trunc(number) : Number.NaN;
		}
		const number = value;
		return Number.isFinite(number) ? Math.trunc(number) : Number.NaN;
	}

	function storedProjectIntent(value: string | null | undefined) {
		try {
			return parseAcceptedProjectIntent(JSON.parse(value ?? ""));
		} catch {
			throw new Error("operation_intent_invalid");
		}
	}

	function buildAcceptedProjectIntent(invite: {
		operation_id?: string | null;
		reviewed_project_set_digest?: string | null;
		project_intent_json?: string | null;
	}) {
		const operationId = String(invite.operation_id ?? "").trim();
		const reviewedProjectSetDigest = String(invite.reviewed_project_set_digest ?? "").trim();
		if (
			!/^share_[a-f0-9]{40}$/u.test(operationId) ||
			!/^[a-f0-9]{64}$/u.test(reviewedProjectSetDigest)
		) {
			throw new Error("operation_intent_invalid");
		}
		const projects = storedProjectIntent(invite.project_intent_json);
		const computedDigest = acceptedProjectIntentDigest(projects);
		if (computedDigest !== reviewedProjectSetDigest) {
			throw new Error("operation_intent_invalid");
		}
		return {
			operation_id: operationId,
			reviewed_project_set_digest: reviewedProjectSetDigest,
			projects,
		};
	}

	function storedProjectSummaries(
		value: string | null | undefined,
	): ReturnType<typeof normalizeProjectInviteSummaries> {
		try {
			return normalizeProjectInviteSummaries(JSON.parse(value ?? ""));
		} catch {
			throw new Error("operation_intent_invalid");
		}
	}

	// -----------------------------------------------------------------------
	// POST /v1/presence — upsert device presence (authenticated)
	// -----------------------------------------------------------------------

	app.post("/v1/presence", async (c) => {
		const raw = await readRequestBytes(c);
		if (raw == null) {
			return c.json({ error: "body_too_large" }, 413);
		}

		const data = parseJsonObject(raw);
		if (!data) {
			return c.json({ error: "invalid_json" }, 400);
		}

		const groupId = String(data.group_id ?? "").trim();
		if (!groupId) {
			return c.json({ error: "group_id_required" }, 400);
		}

		const store = createStore();
		try {
			const auth = await authorizeRequest(store, runtime, requestVerifier, {
				method: c.req.method,
				url: c.req.url,
				groupId,
				body: raw,
				deviceId: c.req.header("X-Opencode-Device") ?? null,
				signature: c.req.header("X-Opencode-Signature") ?? null,
				timestamp: c.req.header("X-Opencode-Timestamp") ?? null,
				nonce: c.req.header("X-Opencode-Nonce") ?? null,
			});
			if (!auth.ok || !auth.enrollment) {
				const limited = rateLimitedResponse(c, c.req.path, false);
				if (limited) return limited;
				return c.json({ error: auth.error }, authErrorStatus(auth.error));
			}
			const limited = rateLimitedResponse(c, String(auth.enrollment.device_id), true);
			if (limited) return limited;

			if (data.fingerprint && String(data.fingerprint) !== String(auth.enrollment.fingerprint)) {
				return c.json({ error: "fingerprint_mismatch" }, 401);
			}

			const rawAddresses = data.addresses ?? [];
			if (!Array.isArray(rawAddresses) || !rawAddresses.every((item) => typeof item === "string")) {
				return c.json({ error: "addresses_must_be_list_of_strings" }, 400);
			}

			let ttlS: number;
			try {
				ttlS = Math.max(1, Number.parseInt(String(data.ttl_s ?? 180), 10));
				if (Number.isNaN(ttlS)) {
					return c.json({ error: "ttl_s_must_be_int" }, 400);
				}
			} catch {
				return c.json({ error: "ttl_s_must_be_int" }, 400);
			}

			const presence = {
				groupId,
				deviceId: String(auth.enrollment.device_id),
				capabilities: presenceCapabilities(data.capabilities),
			};
			const response = await store.upsertPresence({
				...presence,
				addresses: rawAddresses as string[],
				ttlS,
			});

			return c.json({ ok: true, ...response });
		} finally {
			await store.close();
		}
	});

	// -----------------------------------------------------------------------
	// GET /v1/peers — list group peers (authenticated)
	// -----------------------------------------------------------------------

	app.get("/v1/peers", async (c) => {
		const groupId = (c.req.query("group_id") ?? "").trim();
		if (!groupId) {
			return c.json({ error: "group_id_required" }, 400);
		}

		const store = createStore();
		try {
			const auth = await authorizeRequest(store, runtime, requestVerifier, {
				method: c.req.method,
				url: c.req.url,
				groupId,
				body: new Uint8Array(0),
				deviceId: c.req.header("X-Opencode-Device") ?? null,
				signature: c.req.header("X-Opencode-Signature") ?? null,
				timestamp: c.req.header("X-Opencode-Timestamp") ?? null,
				nonce: c.req.header("X-Opencode-Nonce") ?? null,
			});
			if (!auth.ok || !auth.enrollment) {
				const limited = rateLimitedResponse(c, c.req.path, false);
				if (limited) return limited;
				return c.json({ error: auth.error }, authErrorStatus(auth.error));
			}
			const limited = rateLimitedResponse(c, String(auth.enrollment.device_id), true);
			if (limited) return limited;

			return await peerDiscoveryResponse(c, store, auth.enrollment, opts.relayHealthProbes);
		} finally {
			await store.close();
		}
	});

	// -----------------------------------------------------------------------
	// GET /v1/scopes and /v1/scopes/:scope_id/members, then GET /v1/relay/info
	// -----------------------------------------------------------------------

	const added = { limiter: rateLimiter, refusals: unauthenticatedReadLimit };
	registerSignedReadRoutes(app, opts, rateLimitedResponse, added);

	// -----------------------------------------------------------------------
	// GET /v1/reciprocal-approvals — list pending local approval state
	// -----------------------------------------------------------------------

	app.get("/v1/reciprocal-approvals", async (c) => {
		const groupId = (c.req.query("group_id") ?? "").trim();
		const direction = (c.req.query("direction") ?? "incoming").trim();
		const status = (c.req.query("status") ?? "pending").trim() || "pending";
		if (!groupId) {
			return c.json({ error: "group_id_required" }, 400);
		}
		if (!["incoming", "outgoing"].includes(direction)) {
			return c.json({ error: "direction_must_be_incoming_or_outgoing" }, 400);
		}

		const store = createStore();
		try {
			const auth = await authorizeRequest(store, runtime, requestVerifier, {
				method: c.req.method,
				url: c.req.url,
				groupId,
				body: new Uint8Array(0),
				deviceId: c.req.header("X-Opencode-Device") ?? null,
				signature: c.req.header("X-Opencode-Signature") ?? null,
				timestamp: c.req.header("X-Opencode-Timestamp") ?? null,
				nonce: c.req.header("X-Opencode-Nonce") ?? null,
			});
			if (!auth.ok || !auth.enrollment) {
				return (
					rateLimitedResponse(c, c.req.path, false) ??
					c.json({ error: auth.error }, authErrorStatus(auth.error))
				);
			}
			const limited = rateLimitedResponse(c, String(auth.enrollment.device_id), true);
			if (limited) return limited;
			const items = await store.listReciprocalApprovals({
				groupId,
				deviceId: String(auth.enrollment.device_id),
				direction: direction as "incoming" | "outgoing",
				status,
			});
			return c.json({ items });
		} finally {
			await store.close();
		}
	});

	// -----------------------------------------------------------------------
	// POST /v1/reciprocal-approvals — register a local trust action
	// -----------------------------------------------------------------------

	app.post("/v1/reciprocal-approvals", async (c) => {
		const raw = await readRequestBytes(c);
		if (raw == null) {
			return c.json({ error: "body_too_large" }, 413);
		}

		const data = parseJsonObject(raw);
		if (!data) {
			return c.json({ error: "invalid_json" }, 400);
		}

		const groupId = String(data.group_id ?? "").trim();
		const requestedDeviceId = String(data.requested_device_id ?? "").trim();
		const expectedIncomingRequestId = Object.hasOwn(data, "expected_incoming_request_id")
			? String(data.expected_incoming_request_id ?? "").trim()
			: undefined;
		if (!groupId || !requestedDeviceId) {
			return c.json({ error: "group_id_and_requested_device_id_required" }, 400);
		}

		const store = createStore();
		try {
			const auth = await authorizeRequest(store, runtime, requestVerifier, {
				method: c.req.method,
				url: c.req.url,
				groupId,
				body: raw,
				deviceId: c.req.header("X-Opencode-Device") ?? null,
				signature: c.req.header("X-Opencode-Signature") ?? null,
				timestamp: c.req.header("X-Opencode-Timestamp") ?? null,
				nonce: c.req.header("X-Opencode-Nonce") ?? null,
			});
			if (!auth.ok || !auth.enrollment) {
				return (
					rateLimitedResponse(c, c.req.path, false) ??
					c.json({ error: auth.error }, authErrorStatus(auth.error))
				);
			}
			const limited = rateLimitedResponse(c, String(auth.enrollment.device_id), true);
			if (limited) return limited;
			if (requestedDeviceId === String(auth.enrollment.device_id)) {
				return c.json({ error: "requested_device_must_differ" }, 400);
			}
			const targetEnrollment = await store.getEnrollment(groupId, requestedDeviceId);
			if (!targetEnrollment) {
				return c.json({ error: "requested_device_not_found" }, 404);
			}
			try {
				const request = await store.createReciprocalApproval({
					groupId,
					requestingDeviceId: String(auth.enrollment.device_id),
					requestedDeviceId,
					...(expectedIncomingRequestId !== undefined ? { expectedIncomingRequestId } : {}),
				});
				return c.json({ ok: true, request });
			} catch (error) {
				if (error instanceof CoordinatorReciprocalApprovalRequestChangedError) {
					return c.json({ error: error.code }, 409);
				}
				throw error;
			}
		} finally {
			await store.close();
		}
	});

	// -----------------------------------------------------------------------
	// POST /v1/invites/add-device — create an Identity-owned device invite
	// -----------------------------------------------------------------------

	app.post("/v1/invites/add-device", async (c) => {
		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);

		const allowedFields = new Set([
			"group_id",
			"expires_at",
			"reviewed_preview_digest",
			"reviewed_intent",
		]);
		if (Object.keys(data).some((key) => !allowedFields.has(key))) {
			return c.json({ error: "unexpected_add_device_invite_fields" }, 400);
		}

		const groupId = String(data.group_id ?? "").trim();
		const expiresAt = String(data.expires_at ?? "").trim();
		const reviewedPreviewDigest = String(data.reviewed_preview_digest ?? "").trim();
		if (!groupId || !expiresAt) {
			return c.json({ error: "group_id_and_expires_at_required" }, 400);
		}
		if (Number.isNaN(new Date(expiresAt).getTime())) {
			return c.json({ error: "invalid_expires_at" }, 400);
		}
		if (!/^[a-f0-9]{64}$/u.test(reviewedPreviewDigest)) {
			return c.json({ error: "reviewed_preview_digest_invalid" }, 400);
		}
		if (data.reviewed_intent == null) {
			return c.json({ error: "recipient_invite_review_unavailable" }, 400);
		}

		const store = createStore();
		try {
			const auth = await authorizeRequest(store, runtime, requestVerifier, {
				method: c.req.method,
				url: c.req.url,
				groupId,
				body: raw,
				deviceId: c.req.header("X-Opencode-Device") ?? null,
				signature: c.req.header("X-Opencode-Signature") ?? null,
				timestamp: c.req.header("X-Opencode-Timestamp") ?? null,
				nonce: c.req.header("X-Opencode-Nonce") ?? null,
			});
			if (!auth.ok || !auth.enrollment) {
				return (
					rateLimitedResponse(c, c.req.path, false) ??
					c.json({ error: auth.error }, authErrorStatus(auth.error))
				);
			}
			const limited = rateLimitedResponse(c, String(auth.enrollment.device_id), true);
			if (limited) return limited;

			const targetIdentityId = auth.enrollment.identity_id;
			if (
				!targetIdentityId ||
				targetIdentityId !== targetIdentityId.trim() ||
				targetIdentityId.length > 256 ||
				/[\p{Cc}\p{Cf}]/u.test(targetIdentityId)
			) {
				return c.json({ error: "identity_binding_required" }, 403);
			}

			let reviewedIntent: RecipientReviewedIntentV1;
			try {
				reviewedIntent = await verifyRecipientReviewedIntent(data.reviewed_intent, {
					target: { kind: "add_device", targetIdentityId },
					digest: reviewedPreviewDigest,
				});
			} catch (error) {
				if (
					error instanceof RecipientReviewedIntentError &&
					error.code === "recipient_invite_intent_mismatch"
				) {
					return c.json({ error: error.code }, 409);
				}
				return c.json({ error: "recipient_invite_review_unavailable" }, 400);
			}

			const invite = await store.createInvite({
				groupId,
				policy: "auto_admit",
				expiresAt,
				createdBy: targetIdentityId,
				inviterDeviceId: String(auth.enrollment.device_id),
				inviteKind: "add_device",
				targetIdentityId,
				reviewedPreviewDigest,
				reviewedIntent,
			});
			const payload: InvitePayload = {
				v: 1,
				kind: "add_device",
				coordinator_url: new URL(c.req.url).origin,
				group_id: groupId,
				policy: invite.policy,
				token: String(invite.token ?? ""),
				expires_at: invite.expires_at,
				team_name: (invite.team_name_snapshot as string) ?? null,
				target_identity_id: invite.target_identity_id ?? undefined,
				inviter_device_id: invite.inviter_device_id ?? undefined,
				reviewed_preview_digest: invite.reviewed_preview_digest ?? undefined,
			};
			const encoded = encodeInvitePayload(payload);
			const { token: _token, ...inviteWithoutToken } = invite;
			return c.json({
				ok: true,
				invite: inviteWithoutToken,
				payload,
				encoded,
				link: inviteLink(encoded),
			});
		} finally {
			await store.close();
		}
	});

	// -----------------------------------------------------------------------
	// Admin routes
	// -----------------------------------------------------------------------

	// POST /v1/admin/devices — enroll a device
	app.post("/v1/admin/devices", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);

		const data = parseJsonObject(raw);
		if (!data) {
			return c.json({ error: "invalid_json" }, 400);
		}

		const groupId = String(data.group_id ?? "").trim();
		const deviceId = String(data.device_id ?? "").trim();
		const fingerprint = String(data.fingerprint ?? "").trim();
		const publicKey = String(data.public_key ?? "").trim();
		const displayName = String(data.display_name ?? "").trim() || null;

		if (!groupId || !deviceId || !fingerprint || !publicKey) {
			return c.json({ error: "group_id_device_id_fingerprint_public_key_required" }, 400);
		}
		const refused = deviceKeyRefusal(c, { deviceId, publicKey, fingerprint });
		if (refused) return refused;

		return enrollAdminDevice(c, createStore, groupId, {
			deviceId,
			fingerprint,
			publicKey,
			displayName,
		});
	});

	// GET /v1/admin/groups — list coordinator groups
	app.get("/v1/admin/groups", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const includeArchived = ["1", "true", "yes"].includes(
			(c.req.query("include_archived") ?? "0").trim().toLowerCase(),
		);

		const store = createStore();
		try {
			return c.json({ items: await store.listGroups(includeArchived) });
		} finally {
			await store.close();
		}
	});

	app.post("/v1/admin/groups", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);

		const groupId = String(data.group_id ?? "").trim();
		const displayName = String(data.display_name ?? "").trim() || null;
		if (!groupId) return c.json({ error: "group_id_required" }, 400);

		const store = createStore();
		try {
			await store.createGroup(groupId, displayName);
			return c.json({ ok: true, group: await store.getGroup(groupId) });
		} finally {
			await store.close();
		}
	});

	app.post("/v1/admin/groups/rename", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);

		const groupId = String(data.group_id ?? "").trim();
		const displayName = String(data.display_name ?? "").trim();
		if (!groupId || !displayName) {
			return c.json({ error: "group_id_and_display_name_required" }, 400);
		}

		const store = createStore();
		try {
			const ok = await store.renameGroup(groupId, displayName);
			if (!ok) return c.json({ error: "group_not_found" }, 404);
			return c.json({ ok: true, group: await store.getGroup(groupId) });
		} finally {
			await store.close();
		}
	});

	app.post("/v1/admin/groups/archive", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);

		const groupId = String(data.group_id ?? "").trim();
		if (!groupId) return c.json({ error: "group_id_required" }, 400);

		const store = createStore();
		try {
			const ok = await store.archiveGroup(groupId, runtime.now());
			if (!ok) return c.json({ error: "group_not_found_or_already_archived" }, 404);
			return c.json({ ok: true, group: await store.getGroup(groupId) });
		} finally {
			await store.close();
		}
	});

	app.post("/v1/admin/groups/unarchive", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);

		const groupId = String(data.group_id ?? "").trim();
		if (!groupId) return c.json({ error: "group_id_required" }, 400);

		const store = createStore();
		try {
			return await unarchiveGroupResponse(c, store, groupId);
		} finally {
			await store.close();
		}
	});

	// GET /v1/admin/groups/:group_id/scopes — list Sharing domains for a group
	app.get("/v1/admin/groups/:group_id/scopes", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const groupId = String(c.req.param("group_id") ?? "").trim();
		const store = createStore();
		try {
			return await spaceList(c, store, groupId);
		} finally {
			await store.close();
		}
	});

	// POST /v1/admin/groups/:group_id/scopes — create a Sharing domain
	app.post("/v1/admin/groups/:group_id/scopes", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);

		const groupId = String(c.req.param("group_id") ?? "").trim();
		const scopeId = optionalString(data, "scope_id");
		const label = optionalString(data, "label");
		const membershipEpoch = optionalNumber(data, "membership_epoch");
		if (!scopeId || !label) return c.json({ error: "scope_id_and_label_required" }, 400);
		if (Number.isNaN(membershipEpoch)) {
			return c.json({ error: "membership_epoch_must_be_number" }, 400);
		}

		const store = createStore();
		try {
			const groupError = await requireActiveAdminGroup(store, groupId, c);
			if (groupError) return groupError;
			const scope = await store.createScope({
				scopeId,
				label,
				kind: optionalString(data, "kind"),
				authorityType: optionalString(data, "authority_type"),
				coordinatorId: spaceCoordinatorId(opts, optionalString(data, "coordinator_id")),
				groupId,
				manifestIssuerDeviceId: optionalString(data, "manifest_issuer_device_id"),
				membershipEpoch,
				manifestHash: optionalString(data, "manifest_hash"),
				status: optionalString(data, "status"),
			});
			return c.json({ ok: true, scope }, 201);
		} catch (error) {
			return adminScopeErrorResponse(c, error);
		} finally {
			await store.close();
		}
	});

	// PATCH /v1/admin/groups/:group_id/scopes/:scope_id — update Sharing domain metadata
	app.patch("/v1/admin/groups/:group_id/scopes/:scope_id", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);

		const groupId = String(c.req.param("group_id") ?? "").trim();
		const scopeId = String(c.req.param("scope_id") ?? "").trim();
		const membershipEpoch = optionalNumber(data, "membership_epoch");
		if (!scopeId) return c.json({ error: "scope_id_required" }, 400);
		if (Number.isNaN(membershipEpoch)) {
			return c.json({ error: "membership_epoch_must_be_number" }, 400);
		}

		const store = createStore();
		try {
			const lookup = await findAdminScope(store, groupId, scopeId, c);
			if (lookup.response) return lookup.response;
			const scope = await store.updateScope({
				scopeId,
				label: data.label === undefined ? undefined : optionalString(data, "label"),
				kind: data.kind === undefined ? undefined : optionalString(data, "kind"),
				authorityType:
					data.authority_type === undefined ? undefined : optionalString(data, "authority_type"),
				coordinatorId:
					data.coordinator_id === undefined ? undefined : optionalString(data, "coordinator_id"),
				groupId,
				manifestIssuerDeviceId:
					data.manifest_issuer_device_id === undefined
						? undefined
						: optionalString(data, "manifest_issuer_device_id"),
				membershipEpoch,
				manifestHash:
					data.manifest_hash === undefined ? undefined : optionalString(data, "manifest_hash"),
				status: data.status === undefined ? undefined : optionalString(data, "status"),
			});
			if (!scope) return c.json({ error: "scope_not_found" }, 404);
			return c.json({ ok: true, scope });
		} catch (error) {
			return adminScopeErrorResponse(c, error);
		} finally {
			await store.close();
		}
	});

	// GET /v1/admin/groups/:group_id/scopes/:scope_id/members — list explicit grants
	app.get("/v1/admin/groups/:group_id/scopes/:scope_id/members", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const groupId = String(c.req.param("group_id") ?? "").trim();
		const scopeId = String(c.req.param("scope_id") ?? "").trim();
		const store = createStore();
		try {
			const lookup = await findAdminScope(store, groupId, scopeId, c, archivedRead(c));
			if (lookup.response) return lookup.response;
			return c.json({
				items: await store.listScopeMemberships(scopeId, queryFlag(c.req.query("include_revoked"))),
				...(await groupArchivedField(c, store, groupId)),
			});
		} finally {
			await store.close();
		}
	});

	// POST /v1/admin/groups/:group_id/scopes/:scope_id/members — grant device access
	app.post("/v1/admin/groups/:group_id/scopes/:scope_id/members", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);

		const groupId = String(c.req.param("group_id") ?? "").trim();
		const scopeId = String(c.req.param("scope_id") ?? "").trim();
		const effectId = optionalString(data, "effect_id");
		const deviceId = optionalString(data, "device_id");
		const membershipEpoch = optionalNumber(data, "membership_epoch");
		if (!effectId) return c.json({ error: "effect_id_required" }, 400);
		if (!deviceId) return c.json({ error: "device_id_required" }, 400);
		if (Number.isNaN(membershipEpoch)) {
			return c.json({ error: "membership_epoch_must_be_number" }, 400);
		}

		const store = createStore();
		try {
			const lookup = await findAdminScope(store, groupId, scopeId, c);
			if (lookup.response) return lookup.response;
			const membership = await store.grantScopeMembership({
				effectId,
				scopeId,
				deviceId,
				role: optionalString(data, "role"),
				membershipEpoch,
				coordinatorId: optionalString(data, "coordinator_id"),
				groupId,
				manifestIssuerDeviceId: optionalString(data, "manifest_issuer_device_id"),
				manifestHash: optionalString(data, "manifest_hash"),
				signedManifestJson: optionalString(data, "signed_manifest_json"),
				actorType: "admin",
				actorId: optionalHeaderString(c.req.header(ADMIN_ACTOR_HEADER)),
			});
			return c.json({ ok: true, membership }, 201);
		} catch (error) {
			return adminMembershipErrorResponse(c, "grant", error);
		} finally {
			await store.close();
		}
	});

	// POST /v1/admin/groups/:group_id/scopes/:scope_id/members/:device_id/revoke
	app.post("/v1/admin/groups/:group_id/scopes/:scope_id/members/:device_id/revoke", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = raw.byteLength > 0 ? parseJsonObject(raw) : {};
		if (!data) return c.json({ error: "invalid_json" }, 400);

		const groupId = String(c.req.param("group_id") ?? "").trim();
		const scopeId = String(c.req.param("scope_id") ?? "").trim();
		const deviceId = String(c.req.param("device_id") ?? "").trim();
		const effectId = optionalString(data, "effect_id");
		const membershipEpoch = optionalNumber(data, "membership_epoch");
		if (!effectId) return c.json({ error: "effect_id_required" }, 400);
		if (!deviceId) return c.json({ error: "device_id_required" }, 400);
		if (Number.isNaN(membershipEpoch)) {
			return c.json({ error: "membership_epoch_must_be_number" }, 400);
		}

		const store = createStore();
		try {
			// An archived group takes this one write: it only ends access, and a group can need it
			// before it can be unarchived. Adopted and frozen groups keep their rules, in the store.
			const lookup = await findAdminScope(store, groupId, scopeId, c, { allowArchived: true });
			if (lookup.response) return lookup.response;
			const ok = await store.revokeScopeMembership({
				effectId,
				scopeId,
				deviceId,
				groupId,
				membershipEpoch,
				manifestHash: optionalString(data, "manifest_hash"),
				signedManifestJson: optionalString(data, "signed_manifest_json"),
				actorType: "admin",
				actorId: optionalHeaderString(c.req.header(ADMIN_ACTOR_HEADER)),
			});
			if (!ok) return c.json({ error: "membership_not_found" }, 404);
			let revokedMembership: CoordinatorScopeMembership | undefined;
			try {
				revokedMembership = (await store.listScopeMemberships(scopeId, true)).find(
					(membership) => membership.device_id === deviceId,
				);
			} catch {
				revokedMembership = undefined;
			}
			return c.json({
				ok: true,
				scope_id: scopeId,
				device_id: deviceId,
				revocation: explainScopeMembershipRevocation({
					scopeId,
					deviceId,
					membershipEpoch: revokedMembership?.membership_epoch ?? membershipEpoch,
				}),
			});
		} catch (error) {
			return adminMembershipErrorResponse(c, "revoke", error);
		} finally {
			await store.close();
		}
	});

	// GET /v1/admin/devices — list enrolled devices
	app.get("/v1/admin/devices", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const groupId = (c.req.query("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id_required" }, 400);

		const includeDisabled = isEnabledQueryFlag(c.req.query("include_disabled"));

		const store = createStore();
		try {
			return await adminDeviceListing(c, store, groupId, includeDisabled, opts.relayHealthProbes);
		} finally {
			await store.close();
		}
	});

	// POST /v1/admin/devices/rename
	app.post("/v1/admin/devices/rename", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);

		const data = parseJsonObject(raw);
		if (!data) {
			return c.json({ error: "invalid_json" }, 400);
		}

		const groupId = String(data.group_id ?? "").trim();
		const deviceId = String(data.device_id ?? "").trim();
		const displayName = String(data.display_name ?? "").trim();

		if (!groupId || !deviceId) {
			return c.json({ error: "group_id_and_device_id_required" }, 400);
		}
		if (!displayName) {
			return c.json({ error: "display_name_required" }, 400);
		}
		let normalizedDisplayName: string;
		try {
			normalizedDisplayName = normalizeHumanPresentationName(displayName, "display_name");
		} catch (error) {
			return c.json(
				{ error: error instanceof Error ? error.message : "display_name_invalid" },
				400,
			);
		}

		const store = createStore();
		try {
			const ok = await store.renameDevice(groupId, deviceId, normalizedDisplayName);
			if (!ok) return c.json({ error: "device_not_found" }, 404);
			const device = await store.getEnrollment(groupId, deviceId);
			return c.json({ ok: true, device });
		} finally {
			await store.close();
		}
	});

	// POST /v1/admin/devices/disable
	app.post("/v1/admin/devices/disable", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);

		const data = parseJsonObject(raw);
		if (!data) {
			return c.json({ error: "invalid_json" }, 400);
		}

		const groupId = String(data.group_id ?? "").trim();
		const deviceId = String(data.device_id ?? "").trim();

		if (!groupId || !deviceId) {
			return c.json({ error: "group_id_and_device_id_required" }, 400);
		}

		const store = createStore();
		try {
			const ok = await store.setDeviceEnabled(groupId, deviceId, false);
			if (!ok) return c.json({ error: "device_not_found" }, 404);
			return c.json({ ok: true });
		} finally {
			await store.close();
		}
	});

	// POST /v1/admin/devices/enable
	app.post("/v1/admin/devices/enable", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);

		const data = parseJsonObject(raw);
		if (!data) {
			return c.json({ error: "invalid_json" }, 400);
		}

		const groupId = String(data.group_id ?? "").trim();
		const deviceId = String(data.device_id ?? "").trim();

		if (!groupId || !deviceId) {
			return c.json({ error: "group_id_and_device_id_required" }, 400);
		}

		return enableAdminDevice(c, createStore(), groupId, deviceId);
	});

	// POST /v1/admin/devices/remove
	app.post("/v1/admin/devices/remove", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);

		const data = parseJsonObject(raw);
		if (!data) {
			return c.json({ error: "invalid_json" }, 400);
		}

		const groupId = String(data.group_id ?? "").trim();
		const deviceId = String(data.device_id ?? "").trim();

		if (!groupId || !deviceId) {
			return c.json({ error: "group_id_and_device_id_required" }, 400);
		}

		return removeAdminDevice(c, createStore(), groupId, deviceId);
	});

	app.post("/v1/admin/legacy-team-completions", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;
		const raw = await readRequestBytes(c, MAX_LEGACY_TEAM_COMPLETION_BODY_BYTES);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);
		if (Object.keys(data).some((key) => key !== "group_id" && key !== "manifest")) {
			return c.json({ error: "completion_manifest_invalid" }, 400);
		}
		let groupId: string;
		let manifest: CoordinatorLegacyTeamCompletionManifestV1;
		try {
			const groupIds = normalizeCoordinatorLegacyTeamCompletionGroupIds([data.group_id]);
			const normalizedGroupId = groupIds[0];
			if (!normalizedGroupId) throw new Error("completion_manifest_invalid");
			groupId = normalizedGroupId;
			manifest = normalizeCoordinatorLegacyTeamCompletionManifest(data.manifest);
			requireCoordinatorLegacyTeamCompletionTeamBinding(manifest);
		} catch {
			return c.json({ error: "completion_manifest_invalid" }, 400);
		}
		const store = createStore();
		try {
			const result = await store.createLegacyTeamCompletion(groupId, manifest);
			return c.json({ ok: true, ...result }, result.status === "created" ? 201 : 200);
		} catch (error) {
			if (error instanceof CoordinatorLegacyTeamCompletionConflictError) {
				return c.json({ error: error.code }, 409);
			}
			const code = error instanceof Error ? error.message : "completion_manifest_invalid";
			if (code === "group_not_found") return c.json({ error: code }, 404);
			if (code === "group_archived") return c.json({ error: code }, 409);
			if (code === "completion_manifest_unavailable") {
				return c.json({ error: code }, 409);
			}
			if (code === "completion_manifest_invalid") return c.json({ error: code }, 400);
			throw error;
		} finally {
			await store.close();
		}
	});

	app.get("/v1/admin/legacy-team-completions", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;
		const groupId = String(c.req.query("group_id") ?? "").trim();
		let candidateRef: string;
		try {
			if (normalizeCoordinatorLegacyTeamCompletionGroupIds([groupId]).length !== 1) {
				throw new Error("completion_manifest_invalid");
			}
			candidateRef = normalizeCoordinatorLegacyTeamCompletionCandidateRef(
				c.req.query("candidate_ref"),
			);
		} catch {
			return c.json({ error: "group_id_and_candidate_ref_required" }, 400);
		}
		const store = createStore();
		try {
			const manifest = await store.getLegacyTeamCompletion(groupId, candidateRef);
			return manifest ? c.json({ manifest }) : c.json({ error: "completion_not_found" }, 404);
		} finally {
			await store.close();
		}
	});

	app.post("/v1/admin/legacy-team-completions/query", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;
		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data || Object.keys(data).some((key) => key !== "group_ids")) {
			return c.json({ error: "completion_query_invalid" }, 400);
		}
		let groupIds: string[];
		try {
			groupIds = normalizeCoordinatorLegacyTeamCompletionGroupIds(data.group_ids);
			if (groupIds.length === 0) throw new Error("completion_query_invalid");
		} catch {
			return c.json({ error: "completion_query_invalid" }, 400);
		}
		const store = createStore();
		try {
			return c.json({ items: await store.listLegacyTeamCompletions(groupIds) });
		} catch (error) {
			if (error instanceof Error && error.message === "completion_results_too_large") {
				return c.json({ error: error.message }, 413);
			}
			throw error;
		} finally {
			await store.close();
		}
	});

	// POST /v1/admin/invites — create an invite
	app.post("/v1/admin/invites", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);

		const data = parseJsonObject(raw);
		if (!data) {
			return c.json({ error: "invalid_json" }, 400);
		}

		const groupId = String(data.group_id ?? "").trim();
		const policy = String(data.policy ?? "auto_admit").trim();
		const expiresAt = String(data.expires_at ?? "").trim();
		const createdBy = String(data.created_by ?? "").trim() || null;
		const operationId = String(data.operation_id ?? "").trim() || null;
		const reviewedProjectSetDigest = String(data.reviewed_project_set_digest ?? "").trim() || null;
		const inviterActorId = String(data.inviter_actor_id ?? "").trim() || null;
		const inviterDisplayName = String(data.inviter_display_name ?? "").trim() || null;
		const inviterDeviceId = String(data.inviter_device_id ?? "").trim() || null;
		const pendingPersonId = String(data.pending_person_id ?? "").trim() || null;
		const requestedInviteKind = String(data.invite_kind ?? data.kind ?? "").trim();
		const policyTeamId = String(data.policy_team_id ?? "").trim() || null;
		const targetIdentityId = String(data.target_identity_id ?? "").trim() || null;
		const reviewedPreviewDigest = String(data.reviewed_preview_digest ?? "").trim() || null;
		let reviewedIntent: RecipientReviewedIntentV1 | undefined;
		let projectSummaries: ReturnType<typeof normalizeProjectInviteSummaries> | null = null;
		let projectIntent: Array<{
			canonical_identity: string;
			display_name: string;
			existing_memory_count: number;
		}> | null = null;

		if (!groupId || !["auto_admit", "approval_required"].includes(policy) || !expiresAt) {
			return c.json({ error: "group_id_policy_and_expires_at_required" }, 400);
		}
		if (Object.hasOwn(data, "assigned_identity_id")) {
			return c.json({ error: "assigned_identity_id_forbidden" }, 400);
		}
		// Validate the date at the boundary so store.createInvite's
		// normalizeInviteExpiresAt throw can't escape as an unhandled 500.
		if (Number.isNaN(new Date(expiresAt).getTime())) {
			return c.json({ error: "invalid_expires_at" }, 400);
		}
		if (Boolean(operationId) !== Boolean(reviewedProjectSetDigest)) {
			return c.json({ error: "operation_intent_reference_incomplete" }, 400);
		}
		const inviteKind = (requestedInviteKind ||
			(operationId ? "project_share" : "legacy_enrollment")) as CoordinatorInviteKind;
		const kindRefusal = inviteKindRefusal(c, inviteKind, operationId);
		if (kindRefusal) return kindRefusal;
		if (reviewedPreviewDigest && !/^[a-f0-9]{64}$/u.test(reviewedPreviewDigest)) {
			return c.json({ error: "reviewed_preview_digest_invalid" }, 400);
		}
		if (
			(inviteKind === "team_member" &&
				(!policyTeamId || !reviewedPreviewDigest || Boolean(targetIdentityId))) ||
			(inviteKind === "add_device" &&
				(!targetIdentityId || !reviewedPreviewDigest || Boolean(policyTeamId))) ||
			(!["team_member", "add_device"].includes(inviteKind) &&
				Boolean(policyTeamId || targetIdentityId || reviewedPreviewDigest))
		) {
			return c.json({ error: "recipient_invite_metadata_invalid" }, 400);
		}
		if (
			[policyTeamId, targetIdentityId]
				.filter((value): value is string => Boolean(value))
				.some((value) => value.length > 256 || /[\p{Cc}\p{Cf}]/u.test(value))
		) {
			return c.json({ error: "recipient_invite_identifier_invalid" }, 400);
		}
		if (inviteKind === "team_member" || inviteKind === "add_device") {
			if (data.reviewed_intent == null) {
				return c.json({ error: "recipient_invite_review_unavailable" }, 400);
			}
			try {
				reviewedIntent = await verifyRecipientReviewedIntent(data.reviewed_intent, {
					target:
						inviteKind === "team_member"
							? { kind: "team_member", policyTeamId: String(policyTeamId) }
							: { kind: "add_device", targetIdentityId: String(targetIdentityId) },
					digest: String(reviewedPreviewDigest),
				});
			} catch (error) {
				if (
					error instanceof RecipientReviewedIntentError &&
					error.code === "recipient_invite_intent_mismatch"
				) {
					return c.json({ error: error.code }, 409);
				}
				return c.json({ error: "recipient_invite_review_unavailable" }, 400);
			}
		} else if (data.reviewed_intent != null) {
			return c.json({ error: "recipient_invite_metadata_invalid" }, 400);
		}
		if (
			(operationId && !/^share_[a-f0-9]{40}$/u.test(operationId)) ||
			(reviewedProjectSetDigest && !/^[a-f0-9]{64}$/u.test(reviewedProjectSetDigest))
		) {
			return c.json({ error: "operation_intent_reference_invalid" }, 400);
		}
		if (operationId) {
			if (!inviterActorId || !inviterDisplayName || !inviterDeviceId || !pendingPersonId) {
				return c.json({ error: "project_invite_identity_context_required" }, 400);
			}
			if (
				[inviterActorId, inviterDeviceId, pendingPersonId].some(
					(value) => value.length > 256 || /[\p{Cc}\p{Cf}]/u.test(value),
				)
			) {
				return c.json({ error: "project_invite_identity_context_invalid" }, 400);
			}
			try {
				normalizeHumanPresentationName(inviterDisplayName, "inviter_display_name");
				projectSummaries = normalizeProjectInviteSummaries(data.project_summaries);
				if (
					!Array.isArray(data.project_intent) ||
					data.project_intent.length !== projectSummaries.length
				) {
					throw new Error("project_intent_invalid");
				}
				projectIntent = data.project_intent.map((item, index) => {
					let parsed: ReturnType<typeof parseAcceptedProjectIntent>[number] | undefined;
					try {
						parsed = parseAcceptedProjectIntent([item])[0];
					} catch {
						throw new Error("project_intent_invalid");
					}
					const summary = projectSummaries?.[index];
					if (
						!parsed ||
						!summary ||
						parsed.display_name !== summary.display_name ||
						parsed.existing_memory_count !== summary.existing_memory_count
					) {
						throw new Error("project_intent_invalid");
					}
					return parsed;
				});
				if (
					new Set(projectIntent.map((item) => item.canonical_identity)).size !==
					projectIntent.length
				) {
					throw new Error("project_intent_invalid");
				}
			} catch (error) {
				return c.json(
					{ error: error instanceof Error ? error.message : "project_invite_invalid" },
					400,
				);
			}
		}

		const store = createStore();
		try {
			const group = await store.getGroup(groupId);
			if (!group) return c.json({ error: "group_not_found" }, 404);
			if (group.archived_at) return c.json({ error: "group_archived" }, 409);

			const invite = await store.createInvite({
				groupId,
				policy,
				expiresAt,
				createdBy,
				operationId,
				reviewedProjectSetDigest,
				inviterActorId,
				inviterDisplayName,
				inviterDeviceId,
				pendingPersonId,
				projectSummaries,
				projectIntent,
				inviteKind,
				policyTeamId,
				targetIdentityId,
				reviewedPreviewDigest,
				reviewedIntent,
			});

			const payload: InvitePayload = {
				v: 1,
				kind:
					invite.invite_kind === "team_member" || invite.invite_kind === "add_device"
						? invite.invite_kind
						: "coordinator_team_invite",
				coordinator_url: String(data.coordinator_url ?? "").trim(),
				group_id: groupId,
				policy: invite.policy,
				token: String(invite.token ?? ""),
				expires_at: invite.expires_at,
				team_name: (invite.team_name_snapshot as string) ?? null,
				...(invite.operation_id
					? {
							operation_id: invite.operation_id,
							inviter_name: invite.inviter_display_name ?? null,
							project_summaries: projectSummaries ?? [],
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

			// Omit token from the returned invite object (matches Python)
			const { token: _token, ...inviteWithoutToken } = invite;

			return c.json({
				ok: true,
				invite: inviteWithoutToken,
				payload,
				encoded,
				link: inviteLink(encoded),
			});
		} catch (error) {
			const refusal = inviteCreateRefusal(error);
			if (refusal) return c.json({ error: refusal.error }, refusal.status);
			throw error;
		} finally {
			await store.close();
		}
	});

	app.post("/v1/invites/inspect", async (c) => {
		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);
		const token = String(data.token ?? "").trim();
		if (!token) return c.json({ error: "invite_invalid" }, 404);
		const store = createStore();
		try {
			const invite = await store.getInviteByTokenForInspection(token);
			if (!invite || invite.revoked_at) return c.json({ error: "invite_invalid" }, 404);
			if (invite.invite_kind === "team_member" || invite.invite_kind === "add_device") {
				try {
					const inspection = await store.inspectRecipientInvite({ token, now: runtime.now() });
					if (!inspection) return c.json({ error: "invite_invalid" }, 404);
					return c.json(
						inspection.kind === "team_member"
							? {
									kind: inspection.kind,
									policy_team_id: inspection.policy_team_id,
									assigned_identity_id: inspection.assigned_identity_id,
									reviewed_preview_digest: inspection.reviewed_preview_digest,
									reviewed_intent: inspection.reviewed_intent,
									bound: inspection.bound,
								}
							: {
									kind: inspection.kind,
									target_identity_id: inspection.target_identity_id,
									reviewed_preview_digest: inspection.reviewed_preview_digest,
									reviewed_intent: inspection.reviewed_intent,
									bound: inspection.bound,
								},
					);
				} catch (error) {
					const code = error instanceof Error ? error.message : "invite_invalid";
					const status = code === "invite_expired" ? 410 : code === "invite_invalid" ? 404 : 409;
					return c.json({ error: code }, status);
				}
			}
			const refusal = inviteInspectionRefusal(c, invite, runtime.now());
			if (refusal) return refusal;
			if (!invite.operation_id) {
				return c.json({ kind: "legacy_team_invite", team_name: invite.team_name_snapshot });
			}
			if (!invite.project_intent_json || !invite.project_summaries_json) {
				return c.json({ error: "invite_invalid" }, 404);
			}
			let projects: ReturnType<typeof normalizeProjectInviteSummaries>;
			try {
				projects = storedProjectSummaries(invite.project_summaries_json);
			} catch {
				return c.json({ error: "invite_invalid" }, 409);
			}
			return c.json({
				kind: "project_share_invite",
				operation_id: invite.operation_id,
				inviter_name: invite.inviter_display_name,
				team_name: invite.team_name_snapshot,
				projects,
				bound: Boolean(invite.consumed_at),
			});
		} finally {
			await store.close();
		}
	});

	// GET /v1/admin/invites — list invites
	app.get("/v1/admin/invites", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const groupId = (c.req.query("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id_required" }, 400);

		const store = createStore();
		try {
			const rows = (await store.listInvites(groupId)).map(
				({ token: _token, ...inviteWithoutToken }) => inviteWithoutToken,
			);
			return c.json({ items: rows });
		} finally {
			await store.close();
		}
	});

	app.get("/v1/admin/project-invites/:operationId", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok) return c.json({ error: adminAuth.error }, 401);
		const operationId = String(c.req.param("operationId") ?? "").trim();
		const groupId = String(c.req.query("group_id") ?? "").trim();
		if (!operationId || !groupId)
			return c.json({ error: "operation_id_and_group_id_required" }, 400);
		const store = createStore();
		try {
			const invite = await store.getInviteByOperationId(groupId, operationId);
			if (!invite) return c.json({ error: "operation_not_found" }, 404);
			// An owner device on an earlier version finishes a share after reading its acceptance here.
			if (EXACT_PROJECT_SHARES_PAUSED) return c.json(PROJECT_SHARES_PAUSED_REFUSAL, 409);
			let projects: ReturnType<typeof storedProjectIntent>;
			try {
				projects = storedProjectIntent(invite.project_intent_json);
			} catch {
				return c.json({ error: "operation_intent_invalid" }, 409);
			}
			const inviteLinkValue = await projectInviteLinkValue(c, store, invite, {
				projects,
				now: runtime.now(),
			});
			return c.json({
				operation_id: invite.operation_id,
				group_id: invite.group_id,
				reviewed_project_set_digest: invite.reviewed_project_set_digest,
				state: projectInviteState(invite),
				pending_person_id: invite.pending_person_id,
				recipient_actor_id: invite.recipient_actor_id,
				recipient_display_name: invite.recipient_display_name,
				recipient_device_id: invite.bound_device_id,
				recipient_device_display_name: invite.recipient_device_display_name,
				recipient_public_key: invite.bound_public_key,
				recipient_fingerprint: invite.bound_fingerprint,
				consumed_at: invite.consumed_at,
				bootstrap_grant_id: invite.bootstrap_grant_id,
				trust_state: invite.trust_state,
				projects,
				invite_link: inviteLinkValue,
			});
		} finally {
			await store.close();
		}
	});

	app.get("/v1/admin/bootstrap-grants/:grantId", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const grantId = String(c.req.param("grantId") ?? "").trim();
		if (!grantId) return c.json({ error: "grant_id_required" }, 400);

		const store = createStore();
		try {
			return await bootstrapAuthorizationResponse(c, store, {
				grantId,
				nowMs: Date.parse(runtime.now()),
			});
		} finally {
			await store.close();
		}
	});

	app.get("/v1/bootstrap-grants/:grantId", async (c) => {
		const grantId = String(c.req.param("grantId") ?? "").trim();
		const groupId = String(c.req.query("group_id") ?? "").trim();
		if (!grantId || !groupId) return c.json({ error: "grant_id_and_group_id_required" }, 400);
		const store = createStore();
		try {
			const auth = await authorizeRequest(store, runtime, requestVerifier, {
				method: c.req.method,
				url: c.req.url,
				groupId,
				body: new Uint8Array(0),
				deviceId: c.req.header("X-Opencode-Device") ?? null,
				signature: c.req.header("X-Opencode-Signature") ?? null,
				timestamp: c.req.header("X-Opencode-Timestamp") ?? null,
				nonce: c.req.header("X-Opencode-Nonce") ?? null,
			});
			if (!auth.ok || !auth.enrollment) {
				return (
					rateLimitedResponse(c, c.req.path, false) ??
					c.json({ error: auth.error }, authErrorStatus(auth.error))
				);
			}
			const limited = rateLimitedResponse(c, String(auth.enrollment.device_id), true);
			if (limited) return limited;
			return await bootstrapAuthorizationResponse(c, store, {
				grantId,
				nowMs: Date.parse(runtime.now()),
				expectedSeed: {
					groupId: auth.enrollment.group_id,
					deviceId: auth.enrollment.device_id,
					publicKey: auth.enrollment.public_key,
					fingerprint: auth.enrollment.fingerprint,
				},
			});
		} finally {
			await store.close();
		}
	});

	app.get("/v1/admin/bootstrap-grants", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const groupId = (c.req.query("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id_required" }, 400);

		const store = createStore();
		try {
			return c.json({ items: await store.listBootstrapGrants(groupId) });
		} finally {
			await store.close();
		}
	});

	app.post("/v1/admin/bootstrap-grants/revoke", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);
		const data = parseJsonObject(raw);
		if (!data) return c.json({ error: "invalid_json" }, 400);

		const grantId = String(data.grant_id ?? "").trim();
		if (!grantId) return c.json({ error: "grant_id_required" }, 400);

		const store = createStore();
		try {
			const ok = await store.revokeBootstrapGrant(grantId, runtime.now());
			if (!ok) return c.json({ error: "grant_not_found" }, 404);
			return c.json({ ok: true, grant_id: grantId });
		} finally {
			await store.close();
		}
	});

	// POST /v1/admin/join-requests/approve
	app.post("/v1/admin/join-requests/approve", async (c) => {
		return reviewJoinRequestWithRevocationDenial(c, true, {
			createStore,
			runtime,
			rateLimitedResponse,
		});
	});

	// POST /v1/admin/join-requests/deny
	app.post("/v1/admin/join-requests/deny", async (c) => {
		return reviewJoinRequestWithRevocationDenial(c, false, {
			createStore,
			runtime,
			rateLimitedResponse,
		});
	});

	// GET /v1/admin/join-requests — list join requests
	app.get("/v1/admin/join-requests", async (c) => {
		const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), runtime);
		if (!adminAuth.ok)
			return rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401);
		const limited = rateLimitedResponse(c, "admin", true);
		if (limited) return limited;

		const groupId = (c.req.query("group_id") ?? "").trim();
		if (!groupId) return c.json({ error: "group_id_required" }, 400);

		const store = createStore();
		try {
			return c.json({ items: await store.listJoinRequests(groupId) });
		} finally {
			await store.close();
		}
	});

	// -----------------------------------------------------------------------
	// POST /v1/join — join via invite token (unauthenticated)
	// -----------------------------------------------------------------------

	app.post("/v1/join", async (c) => {
		const raw = await readRequestBytes(c);
		if (raw == null) return c.json({ error: "body_too_large" }, 413);

		const data = parseJsonObject(raw);
		if (!data) {
			return c.json({ error: "invalid_json" }, 400);
		}

		const token = String(data.token ?? "").trim();
		const deviceId = String(data.device_id ?? "").trim();
		const fingerprint = String(data.fingerprint ?? "").trim();
		const publicKey = String(data.public_key ?? "").trim();
		const displayName = String(data.display_name ?? "").trim() || null;
		const operationId = String(data.operation_id ?? "").trim();
		const recipientActorId = String(data.recipient_actor_id ?? "").trim();
		const recipientDisplayName = String(data.recipient_display_name ?? "").trim();
		const deviceDisplayName = String(data.device_display_name ?? "").trim();

		if (!token || !deviceId || !fingerprint || !publicKey) {
			return c.json({ error: "token_device_id_fingerprint_public_key_required" }, 400);
		}
		const refused = deviceKeyRefusal(c, { deviceId, publicKey, fingerprint });
		if (refused) return refused;

		const store = createStore();
		try {
			const invite = await store.getInviteByTokenForInspection(token);
			if (!invite) return c.json({ error: "invite_invalid" }, 404);
			const projectInvite = Boolean(invite.operation_id || invite.reviewed_project_set_digest);
			const recipientInvite =
				invite.invite_kind === "team_member" || invite.invite_kind === "add_device";
			if (invite.revoked_at) {
				return c.json(
					{ error: projectInvite || recipientInvite ? "invite_invalid" : "revoked_token" },
					400,
				);
			}
			if (!invite.consumed_at && new Date(invite.expires_at) <= new Date(runtime.now())) {
				return c.json(
					{ error: projectInvite || recipientInvite ? "invite_expired" : "expired_token" },
					410,
				);
			}
			if (recipientInvite) {
				const allowedRecipientAcceptanceFields = new Set([
					"token",
					"invite_kind",
					"kind",
					"identity_id",
					"device_id",
					"public_key",
					"fingerprint",
					"recipient_display_name",
					"device_display_name",
				]);
				if (Object.keys(data).some((key) => !allowedRecipientAcceptanceFields.has(key))) {
					return c.json({ error: "unexpected_recipient_invite_fields" }, 400);
				}
				const requestedKind = String(data.invite_kind ?? data.kind ?? "").trim();
				const identityId = String(data.identity_id ?? "").trim();
				if (!identityId || requestedKind !== invite.invite_kind) {
					return c.json({ error: "recipient_invite_binding_required" }, 400);
				}
				if (identityId.length > 256 || /[\p{Cc}\p{Cf}]/u.test(identityId)) {
					return c.json({ error: "identity_id_invalid" }, 400);
				}
				let normalizedRecipientDisplayName: string | null = null;
				let normalizedDeviceDisplayName: string | null = null;
				try {
					if (data.recipient_display_name != null) {
						if (typeof data.recipient_display_name !== "string") {
							throw new Error("recipient_display_name_invalid");
						}
						normalizedRecipientDisplayName = normalizeHumanPresentationName(
							data.recipient_display_name,
							"recipient_display_name",
						);
					}
					if (data.device_display_name != null) {
						if (typeof data.device_display_name !== "string") {
							throw new Error("device_display_name_invalid");
						}
						normalizedDeviceDisplayName = normalizeDeviceDisplayName(
							data.device_display_name,
							"device_display_name",
						);
					}
				} catch (error) {
					return c.json(
						{
							error: error instanceof Error ? error.message : "recipient_invite_identity_invalid",
						},
						400,
					);
				}
				if (
					invite.invite_kind === "add_device" &&
					String(invite.inviter_device_id ?? "").trim() === deviceId
				) {
					return c.json({ error: "add_device_invite_self_acceptance_forbidden" }, 409);
				}
				const joinProofVerified = await verifyInvitationJoinProof(
					c,
					requestVerifier,
					raw,
					{ deviceId, publicKey },
					data,
				);
				return await acceptRecipientInvitation(c, store, {
					...recipientInviteContext(opts, token),
					inviteKind: invite.invite_kind as "team_member" | "add_device",
					identityId,
					deviceId,
					publicKey,
					fingerprint,
					joinProofVerified,
					recipientDisplayName: normalizedRecipientDisplayName,
					deviceDisplayName: normalizedDeviceDisplayName,
					now: runtime.now(),
				});
			}
			if (invite.operation_id || invite.reviewed_project_set_digest) {
				const refusal = projectAcceptanceRefusal(c, data);
				if (refusal) return refusal;
				if (!operationId || !recipientActorId || !recipientDisplayName || !deviceDisplayName) {
					return c.json({ error: "project_invite_identity_required" }, 400);
				}
				if (String(invite.inviter_device_id ?? "").trim() === deviceId) {
					return c.json({ error: "project_invite_self_acceptance_forbidden" }, 409);
				}
				if (recipientActorId.length > 256 || /[\p{Cc}\p{Cf}]/u.test(recipientActorId)) {
					return c.json({ error: "recipient_actor_id_invalid" }, 400);
				}
				let normalizedRecipientName: string;
				let normalizedDeviceName: string;
				try {
					normalizedRecipientName = normalizeHumanPresentationName(
						recipientDisplayName,
						"recipient_display_name",
					);
					normalizedDeviceName = normalizeDeviceDisplayName(
						deviceDisplayName,
						"device_display_name",
					);
				} catch (error) {
					return c.json(
						{ error: error instanceof Error ? error.message : "project_invite_identity_invalid" },
						400,
					);
				}
				let acceptedIntent: ReturnType<typeof buildAcceptedProjectIntent>;
				try {
					acceptedIntent = buildAcceptedProjectIntent(invite);
				} catch {
					return c.json({ error: "operation_intent_invalid" }, 409);
				}
				return await acceptProjectInvitation(
					c,
					store,
					{
						token,
						joinProofVerified: await verifyInvitationJoinProof(
							c,
							requestVerifier,
							raw,
							{ deviceId, publicKey },
							data,
						),
						operationId,
						deviceId,
						publicKey,
						fingerprint,
						recipientActorId,
						recipientDisplayName: normalizedRecipientName,
						deviceDisplayName: normalizedDeviceName,
						now: runtime.now(),
					},
					acceptedIntent,
				);
			}
			const projectAcceptanceFields = [
				"operation_id",
				"recipient_actor_id",
				"recipient_display_name",
				"device_display_name",
			];
			if (projectAcceptanceFields.some((field) => Object.hasOwn(data, field))) {
				return c.json({ error: "unexpected_project_invite_fields" }, 400);
			}
			return await acceptEnrollmentInvitation(c, store, invite, {
				token,
				deviceId,
				publicKey,
				fingerprint,
				displayName,
			});
		} catch (error) {
			if (error instanceof Error && error.message === "invite_invalid")
				return c.json({ error: "invite_invalid" }, 404);
			return deviceRevokedResponse(c, error);
		} finally {
			await store.close();
		}
	});

	return app;
}

// ---------------------------------------------------------------------------
// Shared handler for approve/deny
// ---------------------------------------------------------------------------

async function handleJoinRequestReview(
	c: Context,
	approved: boolean,
	deps: {
		createStore: () => CoordinatorStore;
		runtime: CoordinatorRuntimeDeps;
		rateLimitedResponse: (c: Context, key: string, authenticated: boolean) => Response | null;
	},
) {
	const adminAuth = authorizeAdmin(c.req.header(ADMIN_HEADER), deps.runtime);
	if (!adminAuth.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, false) ?? c.json({ error: adminAuth.error }, 401)
		);
	const limited = deps.rateLimitedResponse(c, "admin", true);
	if (limited) return limited;

	const raw = await (async () => {
		const contentLength = Number.parseInt(c.req.header("content-length") ?? "", 10);
		if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
			return null;
		}
		const stream = c.req.raw.body;
		if (!stream) return new Uint8Array();
		const reader = stream.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				total += value.byteLength;
				if (total > MAX_BODY_BYTES) {
					await reader.cancel();
					return null;
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		const combined = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			combined.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return combined;
	})();
	if (raw == null) return c.json({ error: "body_too_large" }, 413);

	let data: Record<string, unknown> | null;
	try {
		const textDecoder = new TextDecoder();
		const parsed: unknown = JSON.parse(textDecoder.decode(raw));
		data =
			typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
	} catch {
		data = null;
	}
	if (!data) {
		return c.json({ error: "invalid_json" }, 400);
	}

	const requestId = String(data.request_id ?? "").trim();
	const reviewedBy = String(data.reviewed_by ?? "").trim() || null;
	const bootstrapGrantSeedDeviceId = String(data.bootstrap_grant_seed_device_id ?? "").trim();
	const bootstrapGrantExpiresAt = String(data.bootstrap_grant_expires_at ?? "").trim();

	if (!requestId) return c.json({ error: "request_id_required" }, 400);
	const bootstrapGrantFields = [bootstrapGrantSeedDeviceId, bootstrapGrantExpiresAt].filter(
		Boolean,
	).length;
	if (bootstrapGrantFields > 0 && bootstrapGrantFields < 2) {
		return c.json(
			{ error: "bootstrap_grant_seed_device_id_and_expires_at_required_together" },
			400,
		);
	}

	const store = deps.createStore();
	try {
		const request = await store.reviewJoinRequest({
			requestId,
			approved,
			reviewedBy,
			bootstrapGrant:
				approved && bootstrapGrantSeedDeviceId && bootstrapGrantExpiresAt
					? {
							seedDeviceId: bootstrapGrantSeedDeviceId,
							expiresAt: bootstrapGrantExpiresAt,
							createdBy: reviewedBy,
						}
					: null,
		});

		if (!request) return c.json({ error: "request_not_found" }, 404);

		if (request._no_transition) {
			return c.json({ error: "request_not_pending", status: request.status }, 409);
		}

		return c.json({ ok: true, request });
	} finally {
		await store.close();
	}
}
