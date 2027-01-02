/**
 * @codemem/server — HTTP server (viewer, sync, API).
 *
 * Single HTTP server handling viewer routes and sync daemon.
 * Shares one better-sqlite3 connection between viewer and sync.
 * Embedding inference runs in a worker_thread (lazy-started).
 *
 * Entry: `codemem serve`
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	DeviceIdentityCoordinatorEvidence,
	GetUpdateStatusOptions,
	MemoryStore,
	ObserverClient,
	UpdateStatus,
} from "@codemem/core";
import {
	coordinatorJoinPairedPreview,
	type RawEventSweeper,
	reviewLearning,
	VERSION,
	verifiedLocalKeyId,
} from "@codemem/core";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { type AccountLinkOptions, createAccountGuard } from "./account/guard.js";
import type { createAccountOwnerRecoveryService } from "./account/owner-recovery-service.js";
import type { AccountStatusOptions } from "./account/status.js";
import type { TeamInvitationService } from "./account/team-invitation.js";
import { type AdminReads, createAdminReads, forgetAdminReadsOnChange } from "./admin-reads.js";
import { installAdoptedGroupGate } from "./adopted-group-gate.js";
import type { ViewerRegistrations } from "./checkout-registration.js";
import { originGuard, preflightHandler } from "./middleware.js";
import { registerNetworkAdminGuard } from "./network-admin-guard.js";
import type { RawEventInbox } from "./raw-event-inbox.js";
import { accountLearningRoutes } from "./routes/account-learning.js";
import { accountOperationRoutes } from "./routes/account-operations.js";
import { accountOwnerRecoveryRoutes } from "./routes/account-owner-recovery.js";
import { accountStatusRoutes } from "./routes/account-status.js";
import { teamInvitationRoutes } from "./routes/account-team-invitation.js";
import { adminWorkRoutes } from "./routes/admin-work.js";
import { adoptedRefusedAccessRoutes } from "./routes/adopted-refused-access.js";
import type { CheckoutSnapshot } from "./routes/checkout-attempts.js";
import { type CheckoutShadowOptions, checkoutShadowRoutes } from "./routes/checkout-shadow.js";
import { type ConfigRouteOptions, configRoutes } from "./routes/config.js";
import { copyChoiceRoutes } from "./routes/copy-choice.js";
import { enrolledDeviceBlockRoutes } from "./routes/device-block-enrolled.js";
import { removedDeviceBlockRoutes } from "./routes/device-block-removed.js";
import { deviceQuestionRoutes } from "./routes/device-questions.js";
import { deviceRejoinEventRoutes } from "./routes/device-rejoin-events.js";
import {
	type DeviceRemovalRefreshHooksFactory,
	deviceRemovalCommitRoutes,
} from "./routes/device-removal-commit.js";
import { deviceRemovalReviewRoutes } from "./routes/device-removal-review.js";
import { diagnosticsRoutes } from "./routes/diagnostics.js";
import { fileContextRoutes } from "./routes/file-context.js";
import { healthRoutes } from "./routes/health.js";
import { memoryRoutes } from "./routes/memory.js";
import {
	MEMORY_TOOL_CALL_CAPABILITY,
	type MemoryToolCallFn,
	memoryToolCallRoutes,
} from "./routes/memory-tool-call.js";
import { memoryToolRoutes } from "./routes/memory-tools.js";
import { newProjectRoutes } from "./routes/new-project.js";
import { observerStatusRoutes } from "./routes/observer-status.js";
import { type PackRelease, packTransportRoutes } from "./routes/pack.js";
import { projectRecordRoutes } from "./routes/project-records.js";
import { projectWithdrawalRoutes } from "./routes/project-withdrawal.js";
import { rawEventsRoutes } from "./routes/raw-events.js";
import { spaceAccessRoutes } from "./routes/space-access.js";
import { SPACE_PLACEMENT_PATH, spacePlacementGetHandler } from "./routes/space-placement.js";
import { statsRoutes } from "./routes/stats.js";
import {
	installRecipientAccessChangeGate,
	type SyncRoutesOptions,
	syncRoutes,
} from "./routes/sync.js";
import { type ViewerTargetStore, viewerTargetQueryGuard } from "./routes/target-validation.js";
import { teamAccessRoutes } from "./routes/team-access.js";
import { teamCreateRoutes } from "./routes/team-create.js";
import { teamDeviceReviewRoutes } from "./routes/team-device-review.js";
import { teamInvitationAdminRoutes } from "./routes/team-invitations.js";
import { teamMemberRemovalRoutes } from "./routes/team-member-removal.js";
import { teamRecoveryRoutes } from "./routes/team-recovery.js";
import {
	type LegacyTeamCompletionDependencies,
	type LegacyTeamConfiguredGroupSnapshotLoader,
	TEAM_SETUP_ROUTE_PREFIX,
	teamSetupRoutes,
} from "./routes/team-setup.js";
import { updateStatusRoutes } from "./routes/update-status.js";
import { getStore } from "./shared-store.js";
import { createSyncApp as createPeerSyncApp, type SyncAppOptions } from "./sync-app.js";
import { type ViewerAuthorityOptions, viewerAuthorityGuard } from "./viewer-authority.js";

export type {
	AccountContext,
	AccountContextReader,
	AccountContextReaderOptions,
	AccountContextResult,
	AccountProfile,
	AccountSetup,
} from "./account/context.js";
export { createAccountContextReader } from "./account/context.js";
export type { AccountLinkOptions } from "./account/guard.js";
export type {
	AccountLinkFailure,
	AccountLinkOperationV1,
	AccountLinkRegistry,
	AccountLinkRegistryOptions,
	AccountLinkStartResult,
} from "./account/link-registry.js";
export { createAccountLinkRegistry } from "./account/link-registry.js";
export type { AccountOwnerRecoveryServiceOptions } from "./account/owner-recovery-service.js";
export { createAccountOwnerRecoveryService } from "./account/owner-recovery-service.js";
export {
	type AccountRebindResult,
	createAccountRebindRunner,
	resumeAccountRebind,
} from "./account/rebind.js";
export type { AccountLinkViewV1, AccountStatusOptions } from "./account/status.js";
export { TeamInvitationService } from "./account/team-invitation.js";
export type {
	AdvancePendingProjectSharesResult,
	AdvanceProjectShareOperationResult,
	ReconcileRecipientPolicyProjectsResult,
} from "./application/coordinator-maintenance.js";
export {
	advancePendingProjectSharesOperation,
	reconcileRecipientPolicyProjectsOperation,
} from "./application/coordinator-maintenance.js";
export { createViewerRegistrations } from "./checkout-registration.js";
export type { RawEventInbox, RawEventInboxEntry, RawEventInboxStatus } from "./raw-event-inbox.js";
export {
	createViewerRawEventInbox,
	FileRawEventInbox,
	resolveRawEventInboxDirectory,
} from "./raw-event-inbox.js";
export {
	createViewerRelayReachability,
	type RelayLogLevel,
	type ViewerRelayReachability,
	type ViewerRelayReachabilityOptions,
} from "./relay-reachability.js";
export {
	MEMORY_TOOL_CALL_CAPABILITY,
	type MemoryToolCaller,
	type MemoryToolCallFn,
	memoryToolCallRoutes,
} from "./routes/memory-tool-call.js";
export type {
	ConvertLegacyPairingAssignmentsOperationResult,
	RecipientInvitationOutcome,
	RecipientPolicyReconciliationReadModel,
	RecipientPolicyReconciliationReadState,
	ReconcileConfiguredCoordinatorEnrollmentResult,
} from "./routes/sync.js";
export {
	advancePendingProjectShares,
	advanceProjectShareOperation,
	convertLegacyPairingAssignmentsOperation,
	createRecipientInvitation,
	createRecipientPolicyReconcilerEffects,
	listRecipientPolicyReconciliationStatus,
	previewRecipientInvitation,
	reconcileConfiguredCoordinatorEnrollment,
	reconcileRecipientPolicyProjects,
	reviewRecipientInvitation,
} from "./routes/sync.js";
export { refreshTeamRosterCopies } from "./routes/team-access.js";
export type {
	LegacyTeamSetupActionBlockedReasonV1,
	LegacyTeamSetupActionGateV1,
	LegacyTeamSetupCandidateSummaryV1,
	LegacyTeamSetupDetailResponseV1,
	LegacyTeamSetupDeviceV1,
	LegacyTeamSetupErrorResponseV1,
	LegacyTeamSetupFinishResponseV1,
	LegacyTeamSetupIdentityChoiceV1,
	LegacyTeamSetupMutationResponseV1,
	LegacyTeamSetupPendingCandidateSummaryV1,
	LegacyTeamSetupProjectV1,
	LegacyTeamSetupSummaryResponseV1,
	LegacyTeamSetupViewerAccessDeltaV1,
	LegacyTeamSetupViewV1,
} from "./routes/team-setup.js";
export { closeStore, closeStoreAsync, getStore } from "./shared-store.js";
export { createGuardedSyncServer, createSyncListenerLimiter } from "./sync-listener-guard.js";
export type { ViewerAuthorityOptions } from "./viewer-authority.js";
export { VERSION };

/**
 * Create the Hono app with all viewer routes.
 * Exported for testing — pass a custom store factory to inject test DBs.
 */
export interface AppOptions extends SyncAppOptions {
	/** Internal evaluation only. The store owner aborts before closing its connection. */
	checkoutShadow?: CheckoutShadowOptions;
	/** @internal Bind a host-owned turn without changing the ordinary response. */
	supervisedRecall?: CheckoutSnapshot;
	turnHost?: import("@codemem/core").TurnHost;
	registrations?: ViewerRegistrations;
	/** @internal Release only a fresh, matching attempt from the owning Viewer. */
	releaseRecall?: PackRelease;
	/** @internal Prepare local evidence after a Viewer preference change. */
	refreshRecall?: (owner: MemoryStore) => Promise<void>;
	/**
	 * Trusted listener context for loopback Host validation. Defaults to accountLink's
	 * callback, which the CLI always supplies with the actual bound port. Without
	 * either callback, embedding callers own authority validation. External binds
	 * retain their existing requirement for authentication outside this app.
	 */
	viewerAuthority?: ViewerAuthorityOptions;
	accountLink?: AccountLinkOptions &
		AccountStatusOptions & {
			ownerRecovery?: ReturnType<typeof createAccountOwnerRecoveryService>;
			/** Without it, this Viewer has no requests for accepting a Team invitation link. */
			teamInvitation?: TeamInvitationService;
		};
	/**
	 * Runs memory tools for thin hosts. `codemem serve` supplies it; when absent
	 * the route is not mounted and the profile does not advertise the capability.
	 */
	memoryToolCall?: MemoryToolCallFn;
	rawEventInbox?: RawEventInbox | null;
	rawEventTarget?: ViewerTargetStore;
	sweeper?: RawEventSweeper | null;
	observer?: ObserverClient | null;
	getObserver?: () => ObserverClient | null;
	scheduleObserverApply?: ConfigRouteOptions["scheduleObserverApply"];
	getObserverApplyStatus?: ConfigRouteOptions["getObserverApplyStatus"];
	getUpdateStatus?: (options: GetUpdateStatusOptions) => Promise<UpdateStatus>;
	loadDeviceIdentityCoordinatorEvidence?: () => Promise<DeviceIdentityCoordinatorEvidence>;
	loadLegacyTeamConfiguredGroupSnapshots?: LegacyTeamConfiguredGroupSnapshotLoader;
	teamSetupCompletionDependencies?: LegacyTeamCompletionDependencies | null;
	/**
	 * How often Team setup checks completions with the coordinator in the background.
	 * Unset, a check runs only when a summary read finds the last one old.
	 */
	teamSetupReconciliationIntervalMs?: number;
	/** Receives the Team setup background check; for tests. */
	onTeamSetupReconciliation?: (reconciliation: {
		refresh: () => Promise<void>;
		settle: () => Promise<void>;
	}) => void;
	readCoordinatorConfig?: SyncRoutesOptions["readCoordinatorConfig"];
	/** Supplied by the foreground host to serialize Remove cleanup with refreshes. */
	createDeviceRemovalRefreshHooks?: DeviceRemovalRefreshHooksFactory;
	/** For manual refresh entry points only. Daemon maintenance already holds the queue. */
	runManualCoordinatorRefresh?: <T>(work: () => Promise<T>) => Promise<T>;
	renameCoordinatorGroup?: SyncRoutesOptions["renameCoordinatorGroup"];
	syncReachability?: SyncRoutesOptions["syncReachability"];
	getSyncRuntimeStatus?: () => {
		phase:
			| "starting"
			| "running"
			| "stopping"
			| "error"
			| "disabled"
			| "rebootstrapping"
			| "needs_attention"
			| null;
		detail?: string | null;
	} | null;
}

/**
 * Prompt-pack transport plus, when `codemem serve` supplies a handler, the
 * thin-host memory-tool route. The profile advertises the route only when it
 * is mounted, so older clients and test apps see no capability.
 */
function registerThinHostRoutes(
	app: Hono,
	storeFactory: () => MemoryStore,
	opts?: AppOptions,
): void {
	const call = opts?.memoryToolCall;
	if (call) app.route("/", memoryToolCallRoutes(storeFactory, call));
	const capabilities = call ? [MEMORY_TOOL_CALL_CAPABILITY] : [];
	const checkout =
		opts?.checkoutShadow && opts.viewerAuthority
			? checkoutShadowRoutes(storeFactory, opts.viewerAuthority, opts.checkoutShadow)
			: undefined;
	if (checkout) app.route("/", checkout.app);
	const snapshot = checkout?.snapshot ?? (opts?.viewerAuthority && opts.supervisedRecall);
	app.route(
		"/",
		packTransportRoutes(storeFactory, {
			capabilities,
			checkout: snapshot,
			authority: opts?.viewerAuthority,
			release: opts?.releaseRecall,
			turnHost: opts?.turnHost,
			registrations: opts?.registrations,
		}),
	);
}

function registerStaticRoutes(app: Hono): void {
	const staticRoot =
		process.env.CODEMEM_VIEWER_STATIC_DIR ?? join(import.meta.dirname ?? ".", "../static");

	app.use("/assets/*", async (c, next) => {
		c.header("Cache-Control", "no-cache");
		await next();
	});
	app.use(
		"/assets/*",
		serveStatic({
			root: staticRoot,
			rewriteRequestPath: (path) => path.replace(/^\/assets/, ""),
			precompressed: true,
		}),
	);

	const indexPath = join(staticRoot, "index.html");
	if (!existsSync(indexPath)) {
		throw new Error(
			`Viewer assets missing at ${indexPath}. Run \`pnpm build\` from the repo root before starting the viewer.`,
		);
	}
	const indexHtml = readFileSync(indexPath, "utf-8");
	app.get("*", (c) => {
		if (c.req.path.startsWith("/api/")) {
			return c.json({ error: "not found" }, 404);
		}
		c.header("Cache-Control", "no-store");
		// Another site that showed this page in a frame could make the person click its buttons.
		c.header("Content-Security-Policy", "frame-ancestors 'none'");
		return c.html(indexHtml);
	});
}

function registerConfigRoutes(
	app: Hono,
	opts: AppOptions | undefined,
	sweeper: RawEventSweeper | null,
	hooks: { onCoordinatorConfigChanged: () => void; storeFactory: () => MemoryStore },
): void {
	app.route(
		"/",
		configRoutes({
			getSweeper: () => sweeper,
			scheduleObserverApply: opts?.scheduleObserverApply,
			getObserverApplyStatus: opts?.getObserverApplyStatus,
			onCoordinatorConfigChanged: hooks.onCoordinatorConfigChanged,
			pairedDeliveryPreview: (config) => {
				const store = hooks.storeFactory();
				return coordinatorJoinPairedPreview(store.db, {
					localDeviceId: store.deviceId,
					config,
					readContext: () => store.ownershipFilterContext(),
				});
			},
		}),
	);
}

/** Preflight, the origin guard, and what a network listener refuses. Before every route. */
function registerRequestGuards(app: Hono, opts?: AppOptions): void {
	const unsafeGetPathPrefixes = [TEAM_SETUP_ROUTE_PREFIX];
	app.use("*", preflightHandler());
	app.use("*", originGuard({ unsafeGetPathPrefixes }));
	const viewerAuthority = opts?.viewerAuthority ?? opts?.accountLink;
	registerNetworkAdminGuard(app, viewerAuthority && { viewerAuthority, unsafeGetPathPrefixes });
}

function registerViewerBoundary(
	app: Hono,
	storeFactory: () => MemoryStore,
	opts?: AppOptions,
): void {
	const options = opts?.accountLink;
	const account = options ? createAccountGuard(options) : null;
	if (account) app.use("*", account.middleware);
	app.use("*", viewerAuthorityGuard(opts?.viewerAuthority ?? options));
	if (!options || !account) return;
	app.route("/", account.routes);
	if (opts?.viewerAuthority)
		app.route(
			"/",
			accountLearningRoutes(opts.viewerAuthority, (request, lease) => {
				const store = storeFactory();
				if (lease !== undefined && "sessionId" in request.operation) {
					const registered = opts.registrations?.read(store, lease);
					if (!registered) return null;
					return reviewLearning(store, request, registered.turnHost);
				}
				const result = reviewLearning(store, request, opts.turnHost);
				if (
					result &&
					(request.operation.kind === "setAdaptive" ||
						request.operation.kind === "setCorrections") &&
					opts.supervisedRecall &&
					opts.refreshRecall
				) {
					// Preparation cannot delay or undo an already committed preference.
					void Promise.resolve()
						.then(() => opts.refreshRecall?.(store))
						.catch(() => undefined);
				}
				return result;
			}),
		);
	if (options.ownerRecovery) app.route("/", accountOwnerRecoveryRoutes(options.ownerRecovery));
	if (options.teamInvitation) app.route("/", teamInvitationRoutes(options.teamInvitation));
	if (options.readContext)
		app.route("/", accountStatusRoutes({ ...options, readContext: options.readContext }));
	if (options.readContext && options.registry)
		app.route(
			"/",
			accountOperationRoutes({
				...options,
				readContext: options.readContext,
				registry: options.registry,
			}),
		);
}

function registerViewerTargetGuards(options: { app: Hono; storeFactory: () => MemoryStore }): void {
	const { app, storeFactory } = options;
	// Targeted clients re-send the target on every operation. Untargeted clients
	// retain the same routes without an additional database or identity query.
	const viewerTargetGuard = viewerTargetQueryGuard(storeFactory);
	app.use("/api/memories/*", viewerTargetGuard);
	app.use("/api/memory", viewerTargetGuard);
	app.use("/api/memory/:id/context", (c, next) => {
		c.header("Cache-Control", "no-store");
		return viewerTargetGuard(c, next);
	});
	app.use("/api/pi/sessions/search", viewerTargetGuard);
}

function mountSyncRoutes(
	app: Hono,
	storeFactory: () => MemoryStore,
	opts: AppOptions | undefined,
	onRecipientPolicyTeamRenamed: () => void,
): AdminReads {
	// Only these routes change the coordinator, so only their writes drop the kept answers. This
	// comes before them, and before every route registered after this function.
	const adminReads = createAdminReads();
	app.use("/api/sync/*", forgetAdminReadsOnChange(adminReads));
	app.use("/api/coordinator/admin/*", forgetAdminReadsOnChange(adminReads));
	app.route(
		"/",
		syncRoutes(storeFactory, opts?.getSyncRuntimeStatus, {
			syncReachability: opts?.syncReachability,
			loadDeviceIdentityCoordinatorEvidence: opts?.loadDeviceIdentityCoordinatorEvidence,
			onRecipientPolicyTeamRenamed,
			adminReads,
			readCoordinatorConfig: opts?.readCoordinatorConfig,
			runManualCoordinatorRefresh: opts?.runManualCoordinatorRefresh,
			renameCoordinatorGroup: opts?.renameCoordinatorGroup,
			deviceLifecycleActions: Boolean(opts?.createDeviceRemovalRefreshHooks),
		}),
	);
	app.route("/", deviceQuestionRoutes(storeFactory, opts?.viewerAuthority));
	app.route("/", adoptedRefusedAccessRoutes(storeFactory));
	return adminReads;
}

/** Routes only an admin device may use on a Team: removing a member, and recovering a disabled Team. */
function registerTeamAdminRoutes(app: Hono, storeFactory: () => MemoryStore, opts?: AppOptions) {
	const options = { readCoordinatorConfig: opts?.readCoordinatorConfig };
	app.route("/", teamMemberRemovalRoutes(storeFactory, options));
	app.route("/", teamDeviceReviewRoutes(storeFactory, options));
	app.route("/", teamRecoveryRoutes(storeFactory, options));
	app.route("/", spaceAccessRoutes(storeFactory, options));
	app.route("/", teamAccessRoutes(storeFactory, options));
	app.route("/", teamInvitationAdminRoutes(storeFactory, options));
	app.route("/", newProjectRoutes(storeFactory, options));
	app.route("/", adminWorkRoutes());
}

function registerViewerDeviceRemoval(
	app: Hono,
	storeFactory: () => MemoryStore,
	opts?: AppOptions,
) {
	const createDeviceRemovalRefreshHooks = opts?.createDeviceRemovalRefreshHooks;
	app.route(
		"/",
		deviceRejoinEventRoutes({ getStore: storeFactory, readConfig: opts?.readCoordinatorConfig }),
	);
	const options = { readCoordinatorConfig: opts?.readCoordinatorConfig };
	const mounted = createDeviceRemovalRefreshHooks
		? { getLocalStore: storeFactory, getSignedLookupStore: storeFactory }
		: {};
	app.route(
		"/",
		deviceRemovalReviewRoutes({
			...options,
			...mounted,
			localIdentity: () => {
				const store = storeFactory();
				return { deviceId: store.deviceId, keyId: verifiedLocalKeyId(store.db, store.deviceId) };
			},
		}),
	);
	if (createDeviceRemovalRefreshHooks) {
		app.route(
			"/",
			deviceRemovalCommitRoutes({
				...options,
				...mounted,
				getStore: storeFactory,
				createDeviceRemovalRefreshHooks,
			}),
		);
		app.route("/", removedDeviceBlockRoutes({ ...options, getStore: storeFactory }));
		app.route(
			"/",
			enrolledDeviceBlockRoutes({
				...options,
				getStore: storeFactory,
				createDeviceRemovalRefreshHooks,
			}),
		);
	}
}

function registerMemoryRoutes(
	app: Hono,
	storeFactory: () => MemoryStore,
	authority: AppOptions["viewerAuthority"],
) {
	app.route("/", memoryRoutes(storeFactory, authority));
	app.route("/", copyChoiceRoutes(storeFactory, authority));
	app.route("/", memoryToolRoutes(storeFactory));
}

export function createApp(opts?: AppOptions) {
	const storeFactory = opts?.storeFactory ?? getStore;
	const sweeper = opts?.sweeper ?? null;
	const getObserver = opts?.getObserver ?? (() => opts?.observer ?? null);
	let invalidateTeamSetupSummary = () => {};
	const app = new Hono();
	registerViewerBoundary(app, storeFactory, opts);

	registerRequestGuards(app, opts);

	registerViewerTargetGuards({ app, storeFactory });

	// API routes
	app.route("/", healthRoutes(storeFactory));
	app.route("/", diagnosticsRoutes(storeFactory));
	app.route("/", statsRoutes(storeFactory));
	registerMemoryRoutes(app, storeFactory, opts?.viewerAuthority);
	registerThinHostRoutes(app, storeFactory, opts);
	app.route("/", fileContextRoutes(storeFactory));
	app.route(
		"/",
		observerStatusRoutes({
			getStore: storeFactory,
			getSweeper: () => sweeper,
			getObserver,
		}),
	);
	registerConfigRoutes(app, opts, sweeper, {
		onCoordinatorConfigChanged: () => invalidateTeamSetupSummary(),
		storeFactory,
	});
	app.route("/", rawEventsRoutes(storeFactory, sweeper, opts?.rawEventInbox, opts?.rawEventTarget));
	installRecipientAccessChangeGate(app, opts?.readCoordinatorConfig);
	installAdoptedGroupGate(app, { storeFactory, readConfig: opts?.readCoordinatorConfig });
	const adminReads = mountSyncRoutes(app, storeFactory, opts, () => invalidateTeamSetupSummary());
	app.get(SPACE_PLACEMENT_PATH, spacePlacementGetHandler(storeFactory));
	registerViewerDeviceRemoval(app, storeFactory, opts);
	app.route("/", teamCreateRoutes(storeFactory, opts?.readCoordinatorConfig));
	registerTeamAdminRoutes(app, storeFactory, opts);
	app.route("/", projectWithdrawalRoutes(storeFactory));
	app.route("/", projectRecordRoutes(storeFactory, opts?.readCoordinatorConfig, adminReads));
	app.route(
		"/",
		teamSetupRoutes({
			getStore: storeFactory,
			loadLegacyTeamConfiguredGroupSnapshots: opts?.loadLegacyTeamConfiguredGroupSnapshots,
			completionDependencies: opts?.teamSetupCompletionDependencies,
			readCoordinatorConfig: opts?.readCoordinatorConfig,
			registerSummaryInvalidator: (invalidate) => {
				invalidateTeamSetupSummary = invalidate;
			},
			registerReconciliation: (reconciliation) =>
				startTeamSetupReconciliation(reconciliation, opts),
		}),
	);
	app.route("/", updateStatusRoutes({ getUpdateStatus: opts?.getUpdateStatus }));

	registerStaticRoutes(app);

	return app;
}

function startTeamSetupReconciliation(
	reconciliation: { refresh: () => Promise<void>; settle: () => Promise<void> } & {
		startPeriodic: (intervalMs: number) => void;
	},
	opts: AppOptions | undefined,
): void {
	opts?.onTeamSetupReconciliation?.(reconciliation);
	const intervalMs = opts?.teamSetupReconciliationIntervalMs;
	if (intervalMs) reconciliation.startPeriodic(intervalMs);
}

/** Preserve the public server options while transport adapters use the narrower factory. */
export function createSyncApp(opts?: AppOptions) {
	return createPeerSyncApp(opts);
}

// No auto-start — the CLI's `serve` command owns server startup.
