import { refreshProjectSpacesForSync } from "./project-space-sync-refresh.js";
/**
 * Sync daemon: periodic background sync with all configured peers.
 *
 * Uses AbortSignal for cancellation and setInterval for periodic ticks.
 * Ported from codemem/sync/daemon.py — HTTP server portion is deferred
 * to the viewer-server Hono routes.
 */

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { propagateCoordinatorManaged } from "./coordinator-free-attestation.js";
import { recordConfiguredCoordinatorHistory } from "./coordinator-history.js";
import type { createCoordinatorRefreshLifecycle } from "./coordinator-refresh-lifecycle.js";
import { readCoordinatorRemovalState } from "./coordinator-removal-notice.js";
import {
	coordinatorEnabled,
	fetchCoordinatorStalePeers,
	readCoordinatorSyncConfig,
	refreshAuthorizedCoordinatorPeerTrust,
	registerCoordinatorPresence,
	removeCoordinatorRevokedPeers,
} from "./coordinator-runtime.js";
import type { SpaceMigrationSelection } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import {
	connectForWrite,
	connectUpgraded,
	ensureAdditiveSchemaCompatibility,
	resolveDbPath,
} from "./db.js";
import { FailureLog, failureCategory, logWithoutThrowing } from "./failure-log.js";
import { HeldPullWaits } from "./held-pull-waits.js";
import {
	pinLegacySourceTransport,
	releaseUncommittedLegacySourcePauses,
} from "./legacy-source-history-store.js";
import type { RelayPeerClient } from "./relay-peer-client.js";
import { listRetiredDeviceAliases, retiredAliasApplies } from "./retired-device-aliases.js";
import * as schema from "./schema.js";
import { refreshConfiguredScopeMembershipCache } from "./scope-membership-cache.js";
import type { SecretScanner } from "./secret-scanner.js";
import { advertiseMdns, mdnsEnabled } from "./sync-discovery.js";
import { buildBaseUrl } from "./sync-http-client.js";
import { DeviceIdentityError, ensureDeviceIdentity } from "./sync-identity.js";
import { runSyncPass } from "./sync-orchestration.js";
import { shouldSkipOfflinePeer, syncPassPreflight } from "./sync-pass.js";
import type {
	SyncPeerReachabilityResolver,
	SyncReachabilityMaintenance,
	SyncReachabilityOptions,
} from "./sync-reachability-pass.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Relay integration for the daemon. A per-peer resolver selects each peer's
 * route and lists the clients to maintain. A single options object is the
 * legacy form and applies the same route to every peer.
 */
export type SyncDaemonReachability = SyncReachabilityOptions | SyncPeerReachabilityResolver;

export interface SyncDaemonOptions {
	/** Share the coordinator refresh and maintenance phase with local Viewer work. */
	runCoordinatorRefresh?: ReturnType<typeof createCoordinatorRefreshLifecycle>["runRefresh"];
	/** Explicit programmatic relay integration. The caller owns every client's lifecycle. */
	reachability?: SyncDaemonReachability;
	host?: string;
	port?: number;
	intervalS?: number;
	/** Pinned to the same explicit test selection as the service listeners. */
	spaceMigrationSelection?: SpaceMigrationSelection;
	dbPath?: string;
	keysDir?: string;
	signal?: AbortSignal;
	onPhaseChange?: (phase: "starting" | "running" | "stopping") => void;
	/**
	 * Workspace-aware secret scanner. When provided, the daemon's inbound
	 * peer apply path uses this scanner so any rules from the workspace
	 * `secret_scanner` config block are applied to received payloads.
	 * Without it, the apply path falls back to the built-in default
	 * ruleset and emits a single "sync apply running without explicit
	 * scanner" warning per process. Pass `store.scanner` from the viewer
	 * (`packages/cli/src/commands/serve.ts`) so foreground deployments
	 * stay in lockstep with local writes.
	 */
	scanner?: SecretScanner;
	/**
	 * Optional maintenance work serialized with each daemon tick. It runs after
	 * coordinator presence and membership refresh have been attempted and before
	 * peer synchronization starts. Failures are recorded but do not stop peer sync.
	 */
	onAfterCoordinatorRefresh?: SyncDaemonTickCallback;
}

export interface SyncDaemonTickContext {
	db: Database;
	dbPath: string;
	keysDir?: string;
}

export type SyncDaemonTickCallback = (context: SyncDaemonTickContext) => Promise<void> | void;

export interface SyncTickResult {
	ok: boolean;
	skipped?: boolean;
	/** Another pass held the peer, so this tick did not attempt it. */
	busy?: true;
	reason?: string;
	error?: string;
	opsIn?: number;
	opsOut?: number;
}

export function resolveSyncDaemonKeysDir(keysDir?: string): string | undefined {
	const explicit = keysDir?.trim();
	if (explicit) return explicit;
	return process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
}

function tableColumnExists(db: Database, table: string, column: string): boolean {
	const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
	return rows.some((row) => row.name === column);
}

// ---------------------------------------------------------------------------
// Daemon state helpers
// ---------------------------------------------------------------------------

/**
 * Record a successful daemon tick in sync_daemon_state.
 */
export function setSyncDaemonOk(db: Database): void {
	const d = drizzle(db, { schema });
	const now = new Date().toISOString();
	d.insert(schema.syncDaemonState)
		.values({ id: 1, last_ok_at: now, phase: null })
		.onConflictDoUpdate({
			target: schema.syncDaemonState.id,
			set: { last_ok_at: sql`excluded.last_ok_at`, phase: null },
		})
		.run();
}

/**
 * Record a daemon tick error in sync_daemon_state.
 */
export function setSyncDaemonError(db: Database, error: string, traceback?: string): void {
	const d = drizzle(db, { schema });
	const now = new Date().toISOString();
	d.insert(schema.syncDaemonState)
		.values({
			id: 1,
			last_error: error,
			last_traceback: traceback ?? null,
			last_error_at: now,
		})
		.onConflictDoUpdate({
			target: schema.syncDaemonState.id,
			set: {
				last_error: sql`excluded.last_error`,
				last_traceback: sql`excluded.last_traceback`,
				last_error_at: sql`excluded.last_error_at`,
			},
		})
		.run();
}

/** Per database and source, a daemon error that sync status can't show because it wasn't stored. */
const unstoredErrors = new FailureLog(
	"sync daemon failed and could not persist its diagnostic",
	"error",
);

/**
 * Names one peer or error source of a store, because one process can run daemons of several. The
 * quotes end the path, so no store's names start with another store's path.
 */
const subjectIn = (dbPath: string, name = "") => `${JSON.stringify(dbPath)}${name}`;

const CALLBACK_FAILED = "daemon tick callback failed";

function reportSyncDaemonError(
	db: Database,
	error: unknown,
	options?: { prefix?: string; phase?: Exclude<SyncDaemonPhase, null> },
): void {
	const message = error instanceof Error ? error.message : String(error);
	const stack = error instanceof Error ? (error.stack ?? "") : "";
	const reportedMessage = options?.prefix ? `${options.prefix}: ${message}` : message;
	const subject = subjectIn(db.name, options?.prefix);
	try {
		setSyncDaemonError(db, reportedMessage, stack);
		if (options?.phase) setSyncDaemonPhase(db, options.phase);
		unstoredErrors.succeeded(subject);
	} catch (reportingError) {
		const failure = `${options?.prefix ? `${options.prefix}: ` : ""}${failureCategory(error)}`;
		unstoredErrors.failed(`${failure}; ${failureCategory(reportingError)}`, subject);
	}
}

/** Valid sync daemon phases for the rebootstrap safety gate. */
export type SyncDaemonPhase = "identity_error" | "needs_attention" | null;

/**
 * Get the current sync daemon phase from sync_daemon_state.
 * Returns null when sync is operating normally.
 */
export function getSyncDaemonPhase(db: Database): SyncDaemonPhase {
	const d = drizzle(db, { schema });
	const row = d
		.select({ phase: schema.syncDaemonState.phase })
		.from(schema.syncDaemonState)
		.where(eq(schema.syncDaemonState.id, 1))
		.get();
	const phase = row?.phase;
	if (phase === "identity_error" || phase === "needs_attention") return phase;
	return null;
}

/**
 * Set the sync daemon phase. Pass null to clear.
 */
export function setSyncDaemonPhase(db: Database, phase: SyncDaemonPhase): void {
	const d = drizzle(db, { schema });
	d.insert(schema.syncDaemonState)
		.values({ id: 1, phase })
		.onConflictDoUpdate({
			target: schema.syncDaemonState.id,
			set: { phase },
		})
		.run();
}

export interface CoordinatorDaemonRefresh {
	/** True when the coordinator is configured and the refresh ran. */
	refreshed: boolean;
	/**
	 * The peer snapshot this refresh already fetched, or null when the
	 * coordinator is not configured. Pass it to fetchCoordinatorStalePeers so
	 * one tick performs one /v1/peers lookup instead of two.
	 */
	peers: Record<string, unknown>[] | null;
}

/** A test fixture pins its Spaces to the fixture transport. */
export function holdSelectedSpaces(db: Database, selection: SpaceMigrationSelection): void {
	pinLegacySourceTransport(
		db,
		selection.coordinatorUrl,
		selection.groupId,
		selection.sourceScopeIds,
	);
}

/**
 * Releases the pauses a 0.51 Space move left on this device, unless a test fixture pins its
 * Spaces on purpose. Startup, each daemon tick and `sync once` call this.
 */
export function releaseSpaceMovePauses(db: Database, selection?: SpaceMigrationSelection): void {
	if (!selection) releaseUncommittedLegacySourcePauses(db);
}

export async function refreshCoordinatorForDaemon(
	db: Database,
	dbPath: string,
	keysDir?: string,
	spaceMigrationSelection?: SpaceMigrationSelection,
): Promise<CoordinatorDaemonRefresh> {
	const config = readCoordinatorSyncConfig();
	releaseSpaceMovePauses(db, spaceMigrationSelection);
	if (spaceMigrationSelection) {
		holdSelectedSpaces(db, spaceMigrationSelection);
		if (!sameSpaceMigrationSelection(spaceMigrationSelection, config.spaceMigrationSelection))
			return { refreshed: false, peers: null };
	}
	// Every refresh rereads the settings, so a coordinator added since startup is recorded
	// before any coordinator call, including a partial setting that enables nothing yet.
	recordConfiguredCoordinatorHistory(db, config);
	propagateCoordinatorManaged(db, { keysDir });
	if (!coordinatorEnabled(config)) return { refreshed: false, peers: null };
	try {
		await refreshPresenceAndMemberships(db, dbPath, config, keysDir, spaceMigrationSelection);
	} catch (error) {
		// The records don't depend on presence. Refreshing them anyway keeps sends going while
		// presence fails, and the presence error still ends this refresh.
		await refreshProjectSpacesForSync(db, { keysDir, dbPath, config }).catch(() => undefined);
		throw error;
	}
	// Records for this device's Spaces, and their removal notices. A failed refresh is recorded
	// and leaves them stale, never current.
	await refreshProjectSpacesForSync(db, { keysDir, dbPath, config });
	const { peers } = await refreshAuthorizedCoordinatorPeerTrust({ db, dbPath }, config, {
		keysDir,
	});
	return { refreshed: true, peers };
}

async function refreshPresenceAndMemberships(
	db: Database,
	dbPath: string,
	config: ReturnType<typeof readCoordinatorSyncConfig>,
	keysDir?: string,
	spaceMigrationSelection?: SpaceMigrationSelection,
): Promise<void> {
	// First, because presence and peer lookups throw when any one group rejects this device.
	const revocations = await removeCoordinatorRevokedPeers({ db, dbPath }, config, { keysDir });
	warnOnRevocationCheckChange(revocations.status);
	await registerCoordinatorPresence({ db, dbPath }, config, { keysDir });
	await refreshConfiguredScopeMembershipCache(db, config, {
		keysDir,
		dbPath,
		...(spaceMigrationSelection && {
			legacySourcesByGroup: new Map([
				[spaceMigrationSelection.groupId, spaceMigrationSelection.sourceScopeIds],
			]),
		}),
	});
}

function sameSpaceMigrationSelection(
	expected: SpaceMigrationSelection,
	actual?: SpaceMigrationSelection,
): boolean {
	return (
		!!actual &&
		actual.coordinatorUrl === expected.coordinatorUrl &&
		actual.groupId === expected.groupId &&
		actual.sourceScopeIds.size === expected.sourceScopeIds.size &&
		[...expected.sourceScopeIds].every((id) => actual.sourceScopeIds.has(id))
	);
}

let lastRevocationCheck: string | null = null;

/** One warning per change, so a lasting failure doesn't log on every tick. */
function warnOnRevocationCheckChange(status: string): void {
	if (status === lastRevocationCheck) return;
	lastRevocationCheck = status;
	if (status !== "failed") return;
	console.warn(
		"[codemem] coordinator peer removal check failed; pairings with removed or blocked devices stay until a later refresh succeeds",
	);
}

/**
 * Boolean-only form of refreshCoordinatorForDaemon, kept for callers that do
 * not need the peer snapshot.
 */
export async function refreshCoordinatorPresenceForDaemon(
	db: Database,
	dbPath: string,
	keysDir?: string,
): Promise<boolean> {
	return (await refreshCoordinatorForDaemon(db, dbPath, keysDir)).refreshed;
}

// ---------------------------------------------------------------------------
// Sync tick
// ---------------------------------------------------------------------------

/**
 * The peers this device found through its coordinator, while the coordinator
 * says this device was removed from sharing. Those peers have dropped it, so
 * dialing them only fails. Direct and manual pairings are not in the set.
 */
function coordinatorPeersWhileRemoved(
	db: Database,
	config: ReturnType<typeof readCoordinatorSyncConfig>,
): Set<string> {
	if (
		!coordinatorEnabled(config) ||
		!tableColumnExists(db, "sync_peers", "discovered_via_coordinator_id")
	)
		return new Set();
	const coordinatorId = buildBaseUrl(config.syncCoordinatorUrl);
	const state = readCoordinatorRemovalState(db, {
		coordinatorId,
		groupIds: config.syncCoordinatorGroups,
	});
	if (!state.removed) return new Set();
	const retired = listRetiredDeviceAliases(db);
	// The two-subject Block operation records its enrollment ID and canonical key in one row.
	const blockedKeys = [...retired.values()]
		.filter((alias) => alias.kind === "key" || alias.keyId !== null)
		.map((alias) => ({ ...alias, kind: "key" as const }));
	const explicitPin = tableColumnExists(db, "sync_peers", "explicit_pairing_fingerprint")
		? "explicit_pairing_fingerprint"
		: "NULL AS explicit_pairing_fingerprint";
	// Writers store the configured URL as typed or in its normalized form, so compare normalized.
	const discovered = db
		.prepare(
			`SELECT peer_device_id, discovered_via_coordinator_id, pinned_fingerprint, public_key,
			 ${explicitPin} FROM sync_peers
			 WHERE discovered_via_coordinator_id IS NOT NULL`,
		)
		.all() as Array<{
		peer_device_id: string;
		discovered_via_coordinator_id: string;
		pinned_fingerprint: string | null;
		public_key: string | null;
		explicit_pairing_fingerprint: string | null;
	}>;
	return new Set(
		discovered
			.filter((peer) => {
				if (buildBaseUrl(peer.discovered_via_coordinator_id) !== coordinatorId) return false;
				if (
					!peer.pinned_fingerprint ||
					peer.explicit_pairing_fingerprint !== peer.pinned_fingerprint
				)
					return true;
				const pin = {
					publicKey: peer.public_key,
					fingerprint: peer.pinned_fingerprint,
				};
				return (
					retiredAliasApplies(retired.get(peer.peer_device_id), pin) ||
					blockedKeys.some((alias) => retiredAliasApplies(alias, pin))
				);
			})
			.map((peer) => peer.peer_device_id),
	);
}

const BACKOFF_SKIP_REASON = "peer offline (backoff)";
const ALL_PEERS_FAILED_PREFIX = "sync failed for every attempted peer";

/**
 * Whether a recorded daemon error only says that no peer answered. A later peer
 * result that asks for attention says more, so status shows that instead.
 */
export function isAllPeersFailedDaemonError(error: string | null | undefined): boolean {
	return error?.startsWith(ALL_PEERS_FAILED_PREFIX) === true;
}

/** Why this tick does not dial the peer, or null when it should. */
function tickSkipReason(
	db: Database,
	peer: { peerDeviceId: string; stalePeerKey: string },
	stalePeers: Set<string> | undefined,
	removedFromSharing: Set<string>,
): string | null {
	if (removedFromSharing.has(peer.peerDeviceId)) return "this device was removed from sharing";
	if (
		stalePeers?.has(peer.peerDeviceId) ||
		(peer.stalePeerKey && stalePeers?.has(peer.stalePeerKey))
	)
		return "peer offline (coordinator presence expired)";
	if (shouldSkipOfflinePeer(db, peer.peerDeviceId)) return BACKOFF_SKIP_REASON;
	return null;
}

/**
 * Run one sync tick: iterate over all enabled peers and sync each.
 *
 * Returns per-peer results. Peers in backoff or with expired coordinator
 * presence are skipped.
 */
export async function syncDaemonTick(
	db: Database,
	keysDir?: string,
	stalePeers?: Set<string>,
	scanner?: SecretScanner,
	dbPath?: string,
	reachability?: SyncDaemonReachability,
	spaceMigrationSelection?: SpaceMigrationSelection,
	heldPulls?: HeldPullWaits,
): Promise<SyncTickResult[]> {
	const hasPinnedFingerprint = tableColumnExists(db, "sync_peers", "pinned_fingerprint");
	const rows = db
		.prepare(
			hasPinnedFingerprint
				? "SELECT peer_device_id, pinned_fingerprint FROM sync_peers"
				: "SELECT peer_device_id, NULL AS pinned_fingerprint FROM sync_peers",
		)
		.all() as Array<{ peer_device_id: string; pinned_fingerprint: string | null }>;

	forgetRemovedPeers(db, rows);

	// Skip heavy preflight work when there are no peers configured.
	// This keeps startup and idle daemon ticks responsive on large local stores.
	if (rows.length === 0) {
		return [];
	}

	const config = readCoordinatorSyncConfig();
	const opsLimit = config.syncOpsLimit;

	syncPassPreflight(db);
	const unreachable = coordinatorPeersWhileRemoved(db, config);
	const refreshScopes = spaceMigrationSelection
		? undefined
		: staleScopeRefresh({ config, keysDir, dbPath });
	const tickRoutes = tickReachability(reachability, refreshScopes);

	const results: SyncTickResult[] = [];
	for (const row of rows) {
		const peerDeviceId = row.peer_device_id;
		const pinnedFingerprint = String(row.pinned_fingerprint ?? "").trim();
		const stalePeerKey = pinnedFingerprint ? `${peerDeviceId}:${pinnedFingerprint}` : "";

		const skipReason = tickSkipReason(db, { peerDeviceId, stalePeerKey }, stalePeers, unreachable);
		if (skipReason) {
			results.push({ ok: false, skipped: true, reason: skipReason });
			continue;
		}

		const route = await tickRoutes?.forPeer(db, peerDeviceId);
		const result = await runSyncPass(db, peerDeviceId, {
			keysDir,
			dbPath,
			limit: opsLimit,
			scanner,
			reachability: namedAttachmentRoute(route, spaceMigrationSelection),
			heldPulls,
		});
		results.push({
			ok: result.ok,
			error: result.error,
			opsIn: result.opsIn,
			opsOut: result.opsOut,
			...(result.busy && { busy: result.busy }),
		});
	}

	return results;
}

/** The relay route a tick uses for one peer under a named-attachment selection. */
export function namedAttachmentRoute(
	route: SyncReachabilityOptions | undefined,
	selection?: SpaceMigrationSelection,
) {
	if (!selection || !route) return route;
	// The durable source pin now guards the ordinary direct pass. A relay
	// placeholder must not suppress that pass when the fixture runs without relay.
	return route.relay ? { ...route, legacySourceScopeIds: selection.sourceScopeIds } : undefined;
}

/** Records what a finished tick showed about sync. */
function recordTickOutcome(
	db: Database,
	results: SyncTickResult[],
	options: { callbackFailed: boolean },
): void {
	// The reset state stands alone: a generic error would hide its guidance.
	if (results.some((r) => !r.ok && r.error?.includes("needs_attention"))) {
		setSyncDaemonPhase(db, "needs_attention");
		return;
	}
	// A callback failure is already recorded, so it is neither overwritten nor cleared here.
	if (options.callbackFailed) return;
	// An earlier phase is obsolete whatever this tick says about health, and it blocks writes.
	setSyncDaemonPhase(db, null);
	const attempted = results.filter((r) => !r.skipped && !r.busy);
	if (attempted.length > 0 && attempted.every((r) => !r.ok)) {
		// Each attempt keeps its own error. Repeating one here could copy a peer's response text.
		setSyncDaemonError(db, `${ALL_PEERS_FAILED_PREFIX} (${attempted.length})`);
		return;
	}
	// A busy peer has its own pass running, and backoff follows this device's own failed
	// attempts. Neither proves anything when no peer was attempted.
	const nothingShown =
		attempted.length === 0 && results.some((r) => r.busy || r.reason === BACKOFF_SKIP_REASON);
	if (!nothingShown) setSyncDaemonOk(db);
}

// ---------------------------------------------------------------------------
// Daemon loop
// ---------------------------------------------------------------------------

/** The daemon's tick. Every tick shares the waits, so a pull that keeps failing is repeated less. */
function daemonTick(
	{ dbPath, keysDir }: { dbPath: string; keysDir: string | undefined },
	options: SyncDaemonOptions | undefined,
): () => Promise<void> {
	const heldPulls = new HeldPullWaits();
	return () =>
		runTickOnce(
			dbPath,
			keysDir,
			options?.scanner,
			options?.onAfterCoordinatorRefresh,
			daemonReachability(options),
			options?.runCoordinatorRefresh,
			options?.spaceMigrationSelection,
			heldPulls,
		);
}

/**
 * Run the sync daemon loop.
 *
 * 1. Ensures device identity
 * 2. Starts mDNS advertising (if enabled)
 * 3. Runs an initial sync tick
 * 4. Sets up an interval timer for periodic sync
 * 5. Waits for abort signal to stop
 * 6. Cleans up on exit
 */
export async function runSyncDaemon(options?: SyncDaemonOptions): Promise<void> {
	const intervalS = options?.intervalS ?? 120;
	const dbPath = resolveDbPath(options?.dbPath);
	const keysDir = resolveSyncDaemonKeysDir(options?.keysDir);
	const signal = options?.signal;
	const onPhaseChange = options?.onPhaseChange;
	onPhaseChange?.("starting");

	// Ensure device identity
	const db = connectForWrite(dbPath);
	let mdnsHandle: { close(): void } | null = null;
	try {
		try {
			const [deviceId] = ensureDeviceIdentity(db, { keysDir });

			// Start mDNS advertising if enabled
			if (mdnsEnabled() && options?.port) {
				mdnsHandle = advertiseMdns(deviceId, options.port);
			}
		} catch (error) {
			if (!(error instanceof DeviceIdentityError)) throw error;
			setSyncDaemonError(db, error.message, error.stack ?? "");
			setSyncDaemonPhase(db, "identity_error");
		}
	} finally {
		db.close();
	}

	// Check cancellation before startup tick
	if (signal?.aborted) {
		mdnsHandle?.close();
		return;
	}

	// Set up periodic ticks — serialized to avoid overlapping sync passes.
	// Importantly, the first tick is scheduled asynchronously so startup callers
	// are not blocked by large sync preflight work on the main request path.
	const tick = daemonTick({ dbPath, keysDir }, options);
	return new Promise<void>((resolve) => {
		const runTick = createSerializedDaemonTickRunner(tick, () => onPhaseChange?.("running"));

		const timer = setInterval(scheduledDaemonTick(runTick, dbPath, keysDir), intervalS * 1000);
		setTimeout(runTick, 0).unref?.();
		const stopMaintenance = startRelayMaintenanceTimer(daemonReachability(options), dbPath);

		const cleanup = () => {
			clearInterval(timer);
			stopMaintenance();
			mdnsHandle?.close();
			onPhaseChange?.("stopping");
			resolve();
		};

		if (signal) {
			if (signal.aborted) {
				cleanup();
				return;
			}
			signal.addEventListener("abort", cleanup, { once: true });
		}
	});
}

/**
 * Renews this device's coordinator presence while a tick runs past the next interval. A first
 * Space move backs up the whole store and files its rows in one tick, which can outlast the
 * presence lifetime. The coordinator then reports the device unavailable and stops the move.
 * Renewals don't overlap, and a failed one waits for the next interval.
 */
/** Each interval starts a tick, or renews presence when the last tick is still running. */
export function scheduledDaemonTick(
	runTick: () => boolean,
	dbPath: string,
	keysDir?: string,
	renewPresence: () => unknown = createLongTickPresenceRenewal(dbPath, keysDir),
) {
	return () => {
		if (!runTick()) void renewPresence();
	};
}

export function createLongTickPresenceRenewal(
	dbPath: string,
	keysDir?: string,
	register: typeof registerCoordinatorPresence = registerCoordinatorPresence,
): () => Promise<void> {
	let renewing: Promise<void> | null = null;
	return () => {
		renewing ??= (async () => {
			let db: Database | undefined;
			try {
				db = connectForWrite(dbPath);
				await register({ db, dbPath }, readCoordinatorSyncConfig(), { keysDir });
			} catch {
				// The next interval or tick tries again.
			} finally {
				db?.close();
			}
		})().finally(() => {
			// Runs after the assignment above, even when setup fails before any await.
			renewing = null;
		});
		return renewing;
	};
}

export function createSerializedDaemonTickRunner(
	runTick: () => Promise<void>,
	onFirstCompleted?: () => void,
): () => boolean {
	const failures = new FailureLog("scheduled sync daemon tick failed", "error");
	let tickRunning = false;
	let firstTickCompleted = false;
	return () => {
		if (tickRunning) return false;
		tickRunning = true;
		void runTick()
			.finally(() => {
				tickRunning = false;
				if (!firstTickCompleted) {
					firstTickCompleted = true;
					onFirstCompleted?.();
				}
			})
			.then(
				() => failures.succeeded(),
				(error) => failures.failed(failureCategory(error)),
			);
		return true;
	};
}

const coordinatorRefreshFailures = new FailureLog("coordinator refresh failed", "warn");

function noteCoordinatorRefreshSucceeded(dbPath: string, refresh: CoordinatorDaemonRefresh): void {
	if (!coordinatorRefreshFailures.succeeded(dbPath) || !refresh.refreshed) return;
	logWithoutThrowing("warn", "coordinator refresh recovered");
}

async function runCoordinatorPhase(
	context: SyncDaemonTickContext,
	onAfterCoordinatorRefresh?: SyncDaemonTickCallback,
	spaceMigrationSelection?: SpaceMigrationSelection,
) {
	const { db, dbPath, keysDir } = context;
	let peers: Record<string, unknown>[] | null = null;
	try {
		const refresh = await refreshCoordinatorForDaemon(db, dbPath, keysDir, spaceMigrationSelection);
		peers = refresh.peers;
		noteCoordinatorRefreshSucceeded(dbPath, refresh);
	} catch (error) {
		// Leave the peer snapshot empty so the stale-peer preflight can read it itself.
		coordinatorRefreshFailures.failed(failureCategory(error), dbPath);
	}
	try {
		await onAfterCoordinatorRefresh?.(context);
		unstoredErrors.succeeded(subjectIn(db.name, CALLBACK_FAILED));
		return { peers, callbackFailed: false };
	} catch (error) {
		reportSyncDaemonError(db, error, { prefix: CALLBACK_FAILED });
		return { peers, callbackFailed: true };
	}
}

/**
 * Run a single tick, opening and closing a DB connection.
 *
 * Errors, including a tick in which every attempted peer failed, are recorded in
 * sync_daemon_state.
 */
export async function runTickOnce(
	dbPath: string,
	keysDir?: string,
	scanner?: SecretScanner,
	onAfterCoordinatorRefresh?: SyncDaemonTickCallback,
	reachability?: SyncDaemonReachability,
	runCoordinatorRefresh?: SyncDaemonOptions["runCoordinatorRefresh"],
	spaceMigrationSelection?: SpaceMigrationSelection,
	heldPulls?: HeldPullWaits,
): Promise<void> {
	const resolvedKeysDir = resolveSyncDaemonKeysDir(keysDir);
	const db = connectUpgraded(dbPath);
	try {
		ensureAdditiveSchemaCompatibility(db);
		ensureDeviceIdentity(db, { keysDir: resolvedKeysDir });
		const phase = () =>
			runCoordinatorPhase(
				{ db, dbPath, keysDir: resolvedKeysDir },
				onAfterCoordinatorRefresh,
				spaceMigrationSelection,
			);
		const { peers, callbackFailed } = await (runCoordinatorRefresh
			? runCoordinatorRefresh(phase)
			: phase());
		await maintainDaemonReachability(db, reachability);
		// Best-effort: skip peers the coordinator reports as offline.
		// Returns empty set when coordinator is disabled or lookup fails.
		const readStalePeers = () => {
			if (!peers && spaceMigrationSelection) return Promise.resolve(new Set<string>());
			return fetchCoordinatorStalePeers(db, dbPath, resolvedKeysDir, { peers: peers ?? undefined });
		};
		// The fallback may save fresh addresses. The prefetched path only classifies the snapshot.
		const stalePeers = await (!peers && runCoordinatorRefresh
			? runCoordinatorRefresh(readStalePeers)
			: readStalePeers());
		const results = await syncDaemonTick(
			db,
			resolvedKeysDir,
			stalePeers,
			scanner,
			dbPath,
			reachability,
			spaceMigrationSelection,
			heldPulls,
		);
		recordTickOutcome(db, results, { callbackFailed });
		unstoredErrors.succeeded(subjectIn(db.name));
	} catch (error: unknown) {
		reportSyncDaemonError(db, error, {
			phase: error instanceof DeviceIdentityError ? "identity_error" : undefined,
		});
	} finally {
		db.close();
	}
}

function isPeerResolver(value: SyncDaemonReachability): value is SyncPeerReachabilityResolver {
	return typeof (value as Partial<SyncPeerReachabilityResolver>).forPeer === "function";
}

function combinedSignal(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
	const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
	if (present.length <= 1) return present[0];
	return AbortSignal.any(present);
}

interface TickReachability {
	forPeer(db: Database, peerDeviceId: string): Promise<SyncReachabilityOptions | undefined>;
	maintenance(dbPath: string): SyncReachabilityMaintenance[];
}

const routeFailures = new FailureLog("relay route resolution failed", "error");
const clientListFailures = new FailureLog("relay client listing failed", "error");
const scopeRefreshFailures = new FailureLog("relay scope refresh failed", "error");

function resolvePeerRoute(
	input: SyncPeerReachabilityResolver,
	db: Database,
	peerDeviceId: string,
): SyncReachabilityOptions | undefined {
	try {
		const route = input.forPeer(db, peerDeviceId);
		routeFailures.succeeded(subjectIn(db.name, peerDeviceId));
		return route;
	} catch (error) {
		routeFailures.failed(failureCategory(error), subjectIn(db.name, peerDeviceId));
		return input.routeOnFailure?.(db, peerDeviceId);
	}
}

/** Forgets the route failures of peers this store no longer has. */
function forgetRemovedPeers(db: Database, peers: Array<{ peer_device_id: string }>): void {
	const store = subjectIn(db.name);
	const current = new Set(peers.map((peer) => subjectIn(db.name, peer.peer_device_id)));
	routeFailures.forget((subject) => subject.startsWith(store) && !current.has(subject));
}

function resolverClients(
	input: SyncPeerReachabilityResolver,
	dbPath: string,
): readonly RelayPeerClient[] {
	try {
		const clients = input.clients();
		clientListFailures.succeeded(dbPath);
		return clients;
	} catch (error) {
		clientListFailures.failed(failureCategory(error), dbPath);
		return [];
	}
}

function staleScopeRefresh(options: {
	config: ReturnType<typeof readCoordinatorSyncConfig>;
	keysDir?: string;
	dbPath?: string;
}): (db: Database) => Promise<void> {
	let failed = false;
	return async (db) => {
		if (failed || !coordinatorEnabled(options.config)) return;
		try {
			const result = await refreshConfiguredScopeMembershipCache(db, options.config, {
				keysDir: options.keysDir,
				dbPath: options.dbPath,
				onlyIfStale: true,
			});
			failed = result.status === "stale" || result.status === "partial";
			if (!failed) scopeRefreshFailures.succeeded(db.name);
		} catch (error) {
			failed = true;
			scopeRefreshFailures.failed(failureCategory(error), db.name);
		}
	};
}

/** Adapts both option shapes to one per-peer form for a single tick. */
function tickReachability(
	input?: SyncDaemonReachability,
	beforePeer?: (db: Database) => Promise<void>,
): TickReachability | undefined {
	if (!input) return undefined;
	if (!isPeerResolver(input)) return { forPeer: async () => input, maintenance: () => [input] };
	return {
		async forPeer(db, peerDeviceId) {
			await beforePeer?.(db);
			const route = resolvePeerRoute(input, db, peerDeviceId);
			if (!route) return undefined;
			// A daemon tick starts a new pass. Absolute deadlines apply only to one-shot calls.
			return {
				...route,
				signal: combinedSignal(input.signal, route.signal),
				deadlineMs: undefined,
			};
		},
		maintenance: (dbPath) =>
			[...new Set(resolverClients(input, dbPath))].map((relay) => ({
				relay,
				signal: input.signal,
			})),
	};
}

/**
 * Maintenance at the start of each tick registers relay clients before peer
 * sync. Each client's wait is capped at three seconds, and the clients are
 * maintained concurrently. Renewal between ticks comes from the separate
 * maintenance timer below, because a long tick delays the next one.
 */
async function maintainDaemonReachability(
	db: Database,
	reachability?: SyncDaemonReachability,
): Promise<void> {
	const targets = tickReachability(reachability)?.maintenance(db.name) ?? [];
	if (targets.length === 0 || !db.prepare("SELECT 1 FROM sync_peers LIMIT 1").get()) return;
	const { maintainSyncReachability } = await import("./sync-reachability-pass.js");
	await Promise.all(targets.map((target) => maintainSyncReachability(target)));
}

export const RELAY_MAINTENANCE_INTERVAL_MS = 60_000;

/**
 * A registration lasts 900 s and the client renews it once less than 150 s
 * remain. A scheduled tick is skipped while the previous one still runs, so
 * tick maintenance alone can miss that window. This timer runs outside the
 * serialized tick runner. Overlap with tick maintenance is safe because the
 * client coalesces concurrent registration attempts.
 */
function startRelayMaintenanceTimer(
	reachability: SyncDaemonReachability | undefined,
	dbPath: string,
): () => void {
	if (!reachability) return () => {};
	const failures = new FailureLog("relay maintenance failed", "error");
	let running = false;
	const maintain = async () => {
		const targets = (tickReachability(reachability)?.maintenance(dbPath) ?? []).filter(
			(target) => target.relay !== undefined,
		);
		if (targets.length === 0) return;
		const { maintainSyncReachability } = await import("./sync-reachability-pass.js");
		await Promise.all(targets.map((target) => maintainSyncReachability(target)));
	};
	const timer = setInterval(() => {
		if (running) return;
		running = true;
		void maintain()
			.then(
				() => failures.succeeded(),
				(error) => failures.failed(failureCategory(error)),
			)
			.finally(() => {
				running = false;
			});
	}, RELAY_MAINTENANCE_INTERVAL_MS);
	timer.unref?.();
	return () => clearInterval(timer);
}

function daemonReachability(options?: SyncDaemonOptions): SyncDaemonReachability | undefined {
	const reachability = options?.reachability;
	if (!reachability) return undefined;
	const signal = combinedSignal(options?.signal, reachability.signal);
	if (isPeerResolver(reachability)) {
		return {
			forPeer: (db, peerDeviceId) => reachability.forPeer(db, peerDeviceId),
			routeOnFailure: (db, peerDeviceId) => reachability.routeOnFailure?.(db, peerDeviceId),
			clients: () => reachability.clients(),
			signal,
		};
	}
	// A daemon tick starts a new pass. Absolute deadlines apply only to one-shot calls.
	return { ...reachability, signal, deadlineMs: undefined };
}
