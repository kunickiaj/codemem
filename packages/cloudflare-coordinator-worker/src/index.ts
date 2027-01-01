import type { D1DatabaseLike } from "@codemem/core/internal/cloudflare-coordinator";
import {
	admitCoordinatorBrowserAuthSetup,
	authSchemaUpgradeResponse,
	type CoordinatorBrowserAuthOptions,
	type CoordinatorBrowserAuthResult,
	type CoordinatorBrowserAuthSnapshot,
	type CreateD1CoordinatorAppOptions,
	captureCoordinatorBrowserAuthOptions,
	coordinatorBrowserAuthDeviceRoutes,
	createCoordinatorApp,
	createCoordinatorBrowserAuth,
	createD1AuthLinkBackend,
	createD1CoordinatorApp,
	createInMemoryRequestRateLimiter,
	createOwnerQualificationHttp,
	D1CoordinatorStore,
	importBrowserCsrfKey,
	importOwnerEnrollmentAdmissionKey,
	inviteTokenKeysFromEnv,
	OWNER_BROWSER_ADMISSION_PATH,
	OWNER_QUALIFICATION_PATH,
} from "@codemem/core/internal/cloudflare-coordinator";
import {
	type CloudflareBrowserAuthEnv,
	captureCloudflareBrowserAuthEnv,
} from "./browser-auth-env.js";
import { createOwnerBrowser } from "./owner-browser.js";
import { handleOwnerEntrypoint } from "./owner-entrypoint.js";
import { publicRelayAdmission, type RelayAdmissionOptions } from "./relay-admission-options.js";
import { RELAY_ADMISSION_PATH, RELAY_INFO_PATH } from "./relay-config.js";
import { relayHealthProbesFor } from "./relay-health-config.js";
import { type RelayHealthContext, relayHealthInstrumentation } from "./relay-health-link.js";
import {
	handleRelayAdmissionSetup,
	handleRelayQuotaAdmin,
	type RelayWorkerEnv,
	routeRelayUpgrade,
} from "./relay-route.js";
import { verifyCloudflareCoordinatorRequest } from "./request-verifier.js";
import { refuseScheduledCleanup, runScheduledCleanup } from "./scheduled-cleanup.js";

export interface CloudflareCoordinatorEnv extends CloudflareBrowserAuthEnv, RelayWorkerEnv {
	COORDINATOR_DB?: D1DatabaseLike;
	CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET?: string;
	/** Seals invitation tokens at rest. See docs/cloudflare-coordinator-deployment.md. */
	CODEMEM_INVITE_TOKEN_KEY?: string;
	/** The key before the last rotation, kept until no stored token uses it. */
	CODEMEM_INVITE_TOKEN_KEY_PREVIOUS?: string;
	/** Exactly "true" serves Space-to-Project moves: device ACKs and the admin's attachment route. */
	CODEMEM_PROJECT_MOVES_ENABLED?: string;
	/** Exactly "true" serves creating, approving and joining from Team invitations by email. */
	CODEMEM_TEAM_INVITATIONS_ENABLED?: string;
	/** Exactly "true" serves Space invitations too, and only while Team invitations are on. */
	CODEMEM_SPACE_INVITATIONS_ENABLED?: string;
}

/** One setting for all of it, so that nobody gets an invitation that can't be finished. */
const servesTeamInvitations = (env: CloudflareCoordinatorEnv): boolean =>
	env.CODEMEM_TEAM_INVITATIONS_ENABLED === "true";

/**
 * Of its own, so that turning Team invitations on doesn't offer Space invitations. Core serves them
 * only while Team invitations are on too.
 */
const servesSpaceInvitations = (env: CloudflareCoordinatorEnv): boolean =>
	env.CODEMEM_SPACE_INVITATIONS_ENABLED === "true";

export interface CreateCloudflareCoordinatorWorkerOptions {
	now?: () => string;
	adminSecret?: (env: CloudflareCoordinatorEnv) => string | null;
	browserAuth?: CoordinatorBrowserAuthOptions;
	recipientInviteCoordinatorId?: string;
}

function jsonResponse(payload: Record<string, unknown>, status = 200): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});
}

function coordinatorAdminSecret(
	env: CloudflareCoordinatorEnv,
	opts: CreateCloudflareCoordinatorWorkerOptions,
): string | null {
	if (opts.adminSecret) return opts.adminSecret(env);
	return String(env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET ?? "").trim() || null;
}

const RELAY_OPTION_PATHS: ReadonlySet<string> = new Set([RELAY_ADMISSION_PATH, RELAY_INFO_PATH]);

/**
 * Relay admission options for the public admission and info routes, read only
 * for those routes. Every other request, and every relay-off deployment, gets
 * undefined.
 */
function relayAdmissionFor(
	request: Request,
	env: CloudflareCoordinatorEnv,
): Promise<RelayAdmissionOptions | undefined> {
	if (!RELAY_OPTION_PATHS.has(new URL(request.url).pathname)) return Promise.resolve(undefined);
	return publicRelayAdmission(env as unknown as Readonly<Record<string, unknown>>);
}

/**
 * Per-request options from the bindings: the public relay admission route, relay
 * health instrumentation, and the invitation token keys. Only the bindings supply
 * the keys, never the process environment.
 */
async function bindingAppOptions(
	request: Request,
	env: CloudflareCoordinatorEnv,
	ctx: RelayHealthContext | undefined,
): Promise<
	Pick<
		CreateD1CoordinatorAppOptions,
		| "relayAdmission"
		| "relayHealthInstrumentation"
		| "relayHealthProbes"
		| "inviteTokenKeys"
		| "sourceAttachmentAck"
		| "sourceAttachmentAdmin"
		| "personInvitationReviews"
		| "personInvitationsOff"
	>
> {
	const teamInvitations = servesTeamInvitations(env);
	const projectMoves = env.CODEMEM_PROJECT_MOVES_ENABLED === "true";
	return {
		sourceAttachmentAck: projectMoves,
		sourceAttachmentAdmin: projectMoves,
		personInvitationReviews: teamInvitations,
		personInvitationsOff: !teamInvitations,
		inviteTokenKeys: inviteTokenKeysFromEnv(env as unknown as Readonly<Record<string, unknown>>),
		relayAdmission: await relayAdmissionFor(request, env),
		relayHealthInstrumentation: relayHealthInstrumentation(request, env, ctx),
		relayHealthProbes: await relayHealthProbesFor(
			request,
			env as unknown as Readonly<Record<string, unknown>>,
		),
	};
}

function createLegacyCloudflareCoordinatorWorker(
	opts: CreateCloudflareCoordinatorWorkerOptions = {},
	deviceLimiter = createInMemoryRequestRateLimiter(),
) {
	const qualificationLimiter = createInMemoryRequestRateLimiter();
	return {
		async fetch(
			request: Request,
			env: CloudflareCoordinatorEnv,
			ctx?: RelayHealthContext,
		): Promise<Response> {
			if (new URL(request.url).pathname === OWNER_QUALIFICATION_PATH)
				return createOwnerQualificationHttp({
					config: null,
					backend: null,
					origin: null,
					adminSecret: coordinatorAdminSecret(env, opts),
					limiter: qualificationLimiter,
				}).fetch(request);
			const operator = configuredRevocation(request, env, deviceLimiter, null, opts);
			if (operator) return operator;
			if (!env.COORDINATOR_DB) {
				return jsonResponse({ error: "missing_d1_binding" }, 500);
			}
			const app = createD1CoordinatorApp({
				db: env.COORDINATOR_DB,
				adminSecret: coordinatorAdminSecret(env, opts),
				now: opts.now,
				requestVerifier: verifyCloudflareCoordinatorRequest,
				requestRateLimit: { limiter: deviceLimiter },
				recipientInviteCoordinatorId: opts.recipientInviteCoordinatorId,
				...(await bindingAppOptions(request, env, ctx)),
			});
			return app.fetch(request);
		},
	};
}

async function authenticationUnavailable(
	request: Request,
	env: CloudflareCoordinatorEnv,
	opts: CreateCloudflareCoordinatorWorkerOptions,
	dependencies: {
		deviceLimiter: ReturnType<typeof createInMemoryRequestRateLimiter>;
		ctx?: RelayHealthContext;
	},
): Promise<Response> {
	try {
		if (!env.COORDINATOR_DB) return jsonResponse({ error: "missing_d1_binding" }, 500);
		return await createD1CoordinatorApp({
			db: env.COORDINATOR_DB,
			adminSecret: coordinatorAdminSecret(env, opts),
			now: opts.now,
			requestVerifier: verifyCloudflareCoordinatorRequest,
			requestRateLimit: { limiter: dependencies.deviceLimiter },
			browserAuth: { kind: "unavailable" },
			...(await bindingAppOptions(request, env, dependencies.ctx)),
		}).fetch(request);
	} catch {
		return jsonResponse({ error: "coordinator_unavailable" }, 503);
	}
}

function createBrowserAuthSetup(
	snapshot: CoordinatorBrowserAuthSnapshot,
	limiter: ReturnType<typeof createInMemoryRequestRateLimiter>,
) {
	let browserStore: D1CoordinatorStore | undefined;
	let completed: CoordinatorBrowserAuthResult | undefined;
	return async (
		request: Request,
		db: D1DatabaseLike,
	): Promise<CoordinatorBrowserAuthResult | Response> => {
		if (completed) return completed;
		const admission = admitCoordinatorBrowserAuthSetup(
			snapshot,
			request,
			limiter,
			request.headers.get("CF-Connecting-IP")?.trim() ?? "",
		);
		if (admission instanceof Response) return admission;
		const deviceRoutes = coordinatorBrowserAuthDeviceRoutes(snapshot);
		if (admission !== true && deviceRoutes) return { ok: true, auth: deviceRoutes };
		browserStore ??= new D1CoordinatorStore(db);
		// Each cold request owns its I/O; refusals and transient failures remain retryable.
		const result = await createCoordinatorBrowserAuth(snapshot, browserStore, limiter);
		if (
			result.ok ||
			(result.error !== "coordinator_auth_schema_upgrade_required" &&
				result.error !== "browser_auth_store_unavailable")
		)
			completed ??= result;
		if (!result.ok && result.error === "coordinator_auth_schema_upgrade_required")
			return authSchemaUpgradeResponse();
		return result;
	};
}

function createBrowserAuthWorker(
	opts: CreateCloudflareCoordinatorWorkerOptions,
	snapshot: CoordinatorBrowserAuthSnapshot,
	limiter = createInMemoryRequestRateLimiter(),
) {
	const setup = createBrowserAuthSetup(snapshot, limiter);
	const deviceLimiter = createInMemoryRequestRateLimiter();
	let pinnedDb: D1DatabaseLike | undefined;
	function pinBinding(env: CloudflareCoordinatorEnv): D1DatabaseLike | undefined {
		const db = env.COORDINATOR_DB;
		if (!db || (pinnedDb && pinnedDb !== db)) return undefined;
		pinnedDb ??= db;
		return pinnedDb;
	}
	return {
		async fetch(
			request: Request,
			env: CloudflareCoordinatorEnv,
			ctx?: RelayHealthContext,
		): Promise<Response> {
			const operator = configuredRevocation(request, env, deviceLimiter, null, opts);
			if (operator) return operator;
			let dispatched = false;
			try {
				if (new URL(request.url).pathname === OWNER_QUALIFICATION_PATH)
					return createOwnerQualificationHttp({
						config: null,
						backend: null,
						origin: null,
						adminSecret: coordinatorAdminSecret(env, opts),
						limiter: deviceLimiter,
					}).fetch(request);
				if (!env.COORDINATOR_DB) return jsonResponse({ error: "missing_d1_binding" }, 500);
				const db = pinBinding(env);
				if (!db) return authenticationUnavailable(request, env, opts, { deviceLimiter, ctx });
				const result = await setup(request, db);
				if (result instanceof Response) return result;
				const app = createD1CoordinatorApp({
					db,
					adminSecret: coordinatorAdminSecret(env, opts),
					now: opts.now,
					requestVerifier: verifyCloudflareCoordinatorRequest,
					requestRateLimit: { limiter: deviceLimiter },
					browserAuth: browserRuntimeOptions(result),
					...(await bindingAppOptions(request, env, ctx)),
				});
				dispatched = true;
				return await app.fetch(request);
			} catch {
				if (dispatched) return jsonResponse({ error: "coordinator_unavailable" }, 503);
				return authenticationUnavailable(request, env, opts, { deviceLimiter, ctx });
			}
		},
		scheduled(
			_controller: ScheduledController,
			env: CloudflareCoordinatorEnv,
			ctx: ExecutionContext,
		): void {
			const db = pinBinding(env);
			if (!db) return;
			ctx.waitUntil(runScheduledCleanup(db, snapshot));
		},
	};
}

type ReadyBrowserAuth = Extract<
	NonNullable<CreateD1CoordinatorAppOptions["browserAuth"]>,
	{ kind: "ready" }
>;
const cloudflareClientAddress: ReadyBrowserAuth["clientKey"] = (context) =>
	context.req.raw.headers.get("CF-Connecting-IP")?.trim() || null;

function browserRuntimeOptions(
	result: CoordinatorBrowserAuthResult,
): CreateD1CoordinatorAppOptions["browserAuth"] {
	if (result.ok)
		return {
			kind: "ready",
			auth: result.auth,
			clientKey: cloudflareClientAddress,
			// Cloudflare sets CF-Connecting-IP at its edge and overwrites any client-sent value.
			clientAddress: cloudflareClientAddress,
		};
	return {
		kind: "unavailable",
		error: result.error === "coordinator_auth_schema_upgrade_required" ? result.error : undefined,
	};
}

export function createCloudflareCoordinatorWorker(
	opts: CreateCloudflareCoordinatorWorkerOptions = {},
) {
	return createCloudflareCoordinatorWorkerRuntime(opts);
}

function createCloudflareCoordinatorWorkerRuntime(
	opts: CreateCloudflareCoordinatorWorkerOptions,
	deviceLimiter?: ReturnType<typeof createInMemoryRequestRateLimiter>,
) {
	if (!opts.browserAuth) return createLegacyCloudflareCoordinatorWorker(opts, deviceLimiter);
	const snapshot = captureCoordinatorBrowserAuthOptions(opts.browserAuth);
	if (snapshot.kind === "disabled") {
		return {
			...createLegacyCloudflareCoordinatorWorker(opts, deviceLimiter),
			scheduled(
				_controller: ScheduledController,
				env: CloudflareCoordinatorEnv,
				ctx: ExecutionContext,
			): void {
				if (!env.COORDINATOR_DB) return;
				ctx.waitUntil(runScheduledCleanup(env.COORDINATOR_DB, snapshot));
			},
		};
	}
	return createBrowserAuthWorker(opts, snapshot);
}

function sameBindings(first: readonly unknown[], second: readonly unknown[]): boolean {
	return first.length === second.length && first.every((value, index) => value === second[index]);
}

function configuredBindings(env: CloudflareCoordinatorEnv) {
	return [
		env.COORDINATOR_DB,
		env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG,
		env.CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET,
		env.CODEMEM_COORDINATOR_BROWSER_CSRF_KEY,
	] as const;
}

async function createWorkerFromSettings(
	settings: Extract<ReturnType<typeof captureCloudflareBrowserAuthEnv>, { kind: "enabled" }>,
	db: D1DatabaseLike,
	ownerLimiter: ReturnType<typeof createInMemoryRequestRateLimiter>,
	served: Pick<CoordinatorBrowserAuthOptions, "personInvitationJoins" | "spaceInvitations">,
) {
	const csrfKey = await importBrowserCsrfKey(settings.csrfKeyBytes);
	const admissionKey = settings.ownerEnrollmentEnabled
		? await importOwnerEnrollmentAdmissionKey(settings.csrfKeyBytes)
		: undefined;
	const owner = admissionKey
		? createOwnerBrowser({
				config: settings.config,
				db,
				csrfKey,
				admissionKey,
				limiter: ownerLimiter,
			})
		: undefined;
	const browserAuth: CoordinatorBrowserAuthOptions = {
		config: settings.config,
		csrfKey,
		ownerEnrollment: owner?.ownerEnrollment,
		...served,
	};
	const snapshot = captureCoordinatorBrowserAuthOptions(browserAuth);
	if (snapshot.kind !== "enabled") throw new Error("browser_auth_config_invalid");
	const underlying = createBrowserAuthWorker({}, snapshot, ownerLimiter);
	const pin = {
		coordinatorId: String(settings.config.coordinatorId),
		origin: new URL(String(settings.config.redirectUri)).origin,
		issuer: String(settings.config.issuer),
		revision: String(settings.config.revision),
	};
	return {
		...underlying,
		async fetch(
			request: Request,
			env: CloudflareCoordinatorEnv,
			ctx?: RelayHealthContext,
		): Promise<Response> {
			if (owner) {
				const handled = await owner.admit(
					request,
					request.headers.get("CF-Connecting-IP")?.trim() ?? "",
				);
				if (handled) return handled;
			}
			if (admissionKey) {
				const handled = await handleOwnerEntrypoint(request, {
					key: admissionKey,
					pin,
					db,
					limiter: ownerLimiter,
					adminSecret: String(env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET ?? "").trim() || null,
				});
				if (handled) return handled;
			}
			return underlying.fetch(request, env, ctx);
		},
	};
}

type ConfiguredBindingPin = { bindings?: ReturnType<typeof configuredBindings> };

function fetchOwnerQualification(
	request: Request,
	env: CloudflareCoordinatorEnv,
	pin: ConfiguredBindingPin,
	qualificationLimiter: ReturnType<typeof createInMemoryRequestRateLimiter>,
) {
	// Capture credentials, validated settings and the shared binding pin before any await.
	const adminSecret = coordinatorAdminSecret(env, {});
	const bindings = configuredBindings(env);
	const settings = captureCloudflareBrowserAuthEnv(env);
	const db = env.COORDINATOR_DB;
	const available =
		db &&
		settings.kind === "enabled" &&
		settings.ownerEnrollmentEnabled &&
		(!pin.bindings || sameBindings(pin.bindings, bindings));
	if (!available || settings.kind !== "enabled")
		return createOwnerQualificationHttp({
			config: null,
			backend: null,
			origin: null,
			adminSecret,
			limiter: qualificationLimiter,
		}).fetch(request);
	pin.bindings ??= bindings;
	return createOwnerQualificationHttp({
		config: {
			enabled: true,
			coordinatorId: String(settings.config.coordinatorId),
			issuer: String(settings.config.issuer),
			revision: String(settings.config.revision),
		},
		backend: createD1AuthLinkBackend(db),
		origin: new URL(String(settings.config.redirectUri)).origin,
		adminSecret,
		limiter: qualificationLimiter,
	}).fetch(request);
}

function configuredRevocation(
	request: Request,
	env: CloudflareCoordinatorEnv,
	deviceLimiter: ReturnType<typeof createInMemoryRequestRateLimiter>,
	pin: ConfiguredBindingPin | null,
	options: CreateCloudflareCoordinatorWorkerOptions = {},
): Response | Promise<Response> | null {
	const path = new URL(request.url).pathname;
	if (path !== "/v1/admin/devices/revoke-preview" && path !== "/v1/admin/devices/revoke")
		return null;
	// Operator transport never runs browser setup, maintenance, or owner admission.
	// Capture the concrete DB, credential, and validated config before any await.
	const db = env.COORDINATOR_DB;
	const secret = coordinatorAdminSecret(env, options);
	const bindings = configuredBindings(env);
	const settings = captureCloudflareBrowserAuthEnv(env);
	const ready =
		pin &&
		settings.kind === "enabled" &&
		db &&
		(!pin.bindings || sameBindings(pin.bindings, bindings));
	if (ready) pin.bindings ??= bindings;
	const app = createCoordinatorApp({
		storeFactory: () => {
			if (!db) throw new Error("revocation_unavailable");
			return new D1CoordinatorStore(db);
		},
		runtime: { adminSecret: () => secret, now: () => new Date().toISOString() },
		requestVerifier: verifyCloudflareCoordinatorRequest,
		requestRateLimit: { limiter: deviceLimiter },
		deviceRevocation: ready ? { coordinatorId: String(settings.config.coordinatorId) } : undefined,
	});
	return app.fetch(request);
}

/** The relay operator routes, or null for every other path and while relay is off. */
function relayAdminRoute(
	request: Request,
	env: CloudflareCoordinatorEnv,
	limiter: ReturnType<typeof createInMemoryRequestRateLimiter>,
): Promise<Response> | null {
	const options = { adminSecret: coordinatorAdminSecret(env, {}), limiter };
	return (
		handleRelayQuotaAdmin(request, env, options) ?? handleRelayAdmissionSetup(request, env, options)
	);
}

/** Capture configured authentication once; only settled setup crosses requests. */
export function createConfiguredCloudflareCoordinatorWorker() {
	const pin: ConfiguredBindingPin = {};
	// By which invitations are on. Cloudflare can change a setting under a running Worker.
	const completed = new Map<string, ReturnType<typeof createCloudflareCoordinatorWorker>>();
	const ownerLimiter = createInMemoryRequestRateLimiter();
	const deviceLimiter = createInMemoryRequestRateLimiter();
	const qualificationLimiter = createInMemoryRequestRateLimiter();
	const relayAdminLimiter = createInMemoryRequestRateLimiter();
	async function configured(env: CloudflareCoordinatorEnv) {
		const bindings = configuredBindings(env);
		// Removing or disabling config after capture is drift, not an initial legacy rollout.
		if (pin.bindings && !sameBindings(pin.bindings, bindings)) return null;
		const settings = captureCloudflareBrowserAuthEnv(env);
		if (settings.kind === "disabled") return disabledWorker(settings, deviceLimiter);
		if (settings.kind === "invalid") return null;
		const served = {
			personInvitationJoins: servesTeamInvitations(env),
			spaceInvitations: servesSpaceInvitations(env),
		};
		const key = `${served.personInvitationJoins}:${served.spaceInvitations}`;
		const ready = completed.get(key);
		if (ready) return ready;
		const db = env.COORDINATOR_DB;
		if (!db) return null;
		const worker = await createWorkerFromSettings(settings, db, ownerLimiter, served);
		if (pin.bindings && !sameBindings(pin.bindings, bindings)) return null;
		pin.bindings ??= bindings;
		const settled = completed.get(key) ?? worker;
		completed.set(key, settled);
		return settled;
	}
	return {
		fetch: (request: Request, env: CloudflareCoordinatorEnv, ctx?: RelayHealthContext) => {
			// Relay first, so an upgrade never waits on coordinator setup. After the
			// hand-off the Worker does nothing else for that request.
			const relay =
				routeRelayUpgrade(request, env) ?? relayAdminRoute(request, env, relayAdminLimiter);
			if (relay) return relay;
			if (new URL(request.url).pathname === OWNER_QUALIFICATION_PATH)
				return fetchOwnerQualification(request, env, pin, qualificationLimiter);
			return (
				configuredRevocation(request, env, deviceLimiter, pin) ??
				fetchConfiguredWorker(request, env, configured, { deviceLimiter, ctx })
			);
		},
		scheduled(
			controller: ScheduledController,
			env: CloudflareCoordinatorEnv,
			ctx: ExecutionContext,
		): void {
			const deps = { configured, pin, deviceLimiter };
			ctx.waitUntil(runConfiguredScheduled(controller, env, ctx, deps));
		},
	};
}

async function runConfiguredScheduled(
	controller: ScheduledController,
	env: CloudflareCoordinatorEnv,
	ctx: ExecutionContext,
	deps: {
		configured: (
			env: CloudflareCoordinatorEnv,
		) => Promise<ReturnType<typeof createCloudflareCoordinatorWorker> | null>;
		pin: ConfiguredBindingPin;
		deviceLimiter: ReturnType<typeof createInMemoryRequestRateLimiter>;
	},
): Promise<void> {
	const db = env.COORDINATOR_DB;
	// Browser sign-in refuses a database other than the one it captured, and so does the cleanup.
	const replaced = () => deps.pin.bindings !== undefined && deps.pin.bindings[0] !== db;
	if (replaced()) return refuseScheduledCleanup();
	const settings = captureCloudflareBrowserAuthEnv(env);
	if (settings.kind === "disabled")
		return runWorkerScheduled(disabledWorker(settings, deps.deviceLimiter), controller, env, ctx);
	const worker = await deps.configured(env).catch(() => null);
	if (worker) return runWorkerScheduled(worker, controller, env, ctx);
	// A request can capture another database during the wait.
	if (replaced()) return refuseScheduledCleanup();
	// Expired invitations don't wait for working sign-in settings.
	if (db) await runScheduledCleanup(db, null);
}

async function fetchConfiguredWorker(
	request: Request,
	env: CloudflareCoordinatorEnv,
	configured: (
		env: CloudflareCoordinatorEnv,
	) => Promise<ReturnType<typeof createCloudflareCoordinatorWorker> | null>,
	dependencies: {
		deviceLimiter: ReturnType<typeof createInMemoryRequestRateLimiter>;
		ctx?: RelayHealthContext;
	},
): Promise<Response> {
	let dispatched = false;
	const admissionRequest = new URL(request.url).pathname === OWNER_BROWSER_ADMISSION_PATH;
	try {
		if (admissionRequest && ownerAdmissionDisabled(env)) return ownerAdmissionUnavailable(404);
		const worker = await configured(env);
		if (!worker && admissionRequest) return ownerAdmissionUnavailable(503);
		if (!worker) return await authenticationUnavailable(request, env, {}, dependencies);
		dispatched = true;
		return await worker.fetch(request, env, dependencies.ctx);
	} catch {
		if (admissionRequest) return ownerAdmissionUnavailable(503);
		if (dispatched) return jsonResponse({ error: "coordinator_unavailable" }, 503);
		return authenticationUnavailable(request, env, {}, dependencies);
	}
}

function ownerAdmissionDisabled(env: CloudflareCoordinatorEnv): boolean {
	const settings = captureCloudflareBrowserAuthEnv(env);
	return (
		settings.kind === "disabled" ||
		(settings.kind === "enabled" && !settings.ownerEnrollmentEnabled)
	);
}

function ownerAdmissionUnavailable(status: number): Response {
	return new Response("Owner admission unavailable.", {
		status,
		headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
	});
}

function runWorkerScheduled(
	worker: ReturnType<typeof createCloudflareCoordinatorWorker>,
	controller: ScheduledController,
	env: CloudflareCoordinatorEnv,
	ctx: ExecutionContext,
): void {
	if ("scheduled" in worker && typeof worker.scheduled === "function")
		worker.scheduled(controller, env, ctx);
}

function disabledWorker(
	settings: Extract<ReturnType<typeof captureCloudflareBrowserAuthEnv>, { kind: "disabled" }>,
	deviceLimiter: ReturnType<typeof createInMemoryRequestRateLimiter>,
) {
	return createCloudflareCoordinatorWorkerRuntime(
		{
			browserAuth: { config: { enabled: false, coordinatorId: settings.coordinatorId } },
			recipientInviteCoordinatorId:
				typeof settings.coordinatorId === "string" ? settings.coordinatorId : undefined,
		},
		deviceLimiter,
	);
}

export default createConfiguredCloudflareCoordinatorWorker();
