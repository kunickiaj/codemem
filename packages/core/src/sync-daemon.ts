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
import { connect as connectDb, ensureAdditiveSchemaCompatibility, resolveDbPath } from "./db.js";
import {
	pinLegacySourceTransport,
	readCommittedAttachmentKeys,
	stageLegacySourceHistoryRefresh,
} from "./legacy-source-history-store.js";
import { hasLocalProjectMoves, restampLocalProjectMoves } from "./project-move-device.js";
import type { RelayPeerClient } from "./relay-peer-client.js";
import { listRetiredDeviceAliases, retiredAliasApplies } from "./retired-device-aliases.js";
import * as schema from "./schema.js";
import {
	refreshConfiguredScopeMembershipCache,
	refreshProjectMovesBeforeSync,
} from "./scope-membership-cache.js";
import type { SecretScanner } from "./secret-scanner.js";
import {
	advanceSpaceMigrationDevice,
	type RelayAssignmentRoute,
} from "./space-migration-device.js";
import { restampAllCommittedNamedAttachments } from "./space-migration-restamp.js";
import { markSpaceMigrationParticipation } from "./space-migration-selection.js";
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
import { recordScopeReassignment } from "./sync-replication.js";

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
	/** The Viewer awaited the startup attempt before opening its listeners. */
	projectMovesStartupAttempted?: boolean;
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

function logSyncDaemonFailure(details: {
	message: string;
	error: unknown;
	reportingError?: unknown;
}): void {
	try {
		if (details.reportingError === undefined) {
			console.error(details.message, details.error);
			return;
		}
		console.error(details.message, details.error, details.reportingError);
	} catch {
		// Diagnostics must never replace or rethrow the daemon failure being contained.
	}
}

function reportSyncDaemonError(
	db: Database,
	error: unknown,
	options?: { prefix?: string; phase?: Exclude<SyncDaemonPhase, null> },
): void {
	const message = error instanceof Error ? error.message : String(error);
	const stack = error instanceof Error ? (error.stack ?? "") : "";
	const reportedMessage = options?.prefix ? `${options.prefix}: ${message}` : message;
	try {
		setSyncDaemonError(db, reportedMessage, stack);
		if (options?.phase) setSyncDaemonPhase(db, options.phase);
	} catch (reportingError) {
		logSyncDaemonFailure({
			message: `[codemem] sync daemon failed and could not persist its diagnostic: ${reportedMessage}`,
			error,
			reportingError,
		});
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

/**
 * A test fixture pins its Spaces to the fixture transport. Space migration only stages their
 * history for refresh, so ordinary direct and relay sync keep running for every peer.
 */
export function holdSelectedSpaces(db: Database, selection: SpaceMigrationSelection): void {
	if (selection.spaceMigration) {
		stageLegacySourceHistoryRefresh(db, selection.groupId, selection.sourceScopeIds);
		markSpaceMigrationParticipation(selection);
		return;
	}
	pinLegacySourceTransport(
		db,
		selection.coordinatorUrl,
		selection.groupId,
		selection.sourceScopeIds,
	);
}

export async function refreshCoordinatorForDaemon(
	db: Database,
	dbPath: string,
	keysDir?: string,
	spaceMigrationSelection?: SpaceMigrationSelection,
): Promise<CoordinatorDaemonRefresh> {
	const config = readCoordinatorSyncConfig();
	if (spaceMigrationSelection) {
		holdSelectedSpaces(db, spaceMigrationSelection);
		// Turning Space migration off stops taking part in moves, below. The ordinary refresh
		// keeps presence current and releases the pinned Spaces' history holds.
		if (
			!spaceMigrationSelection.spaceMigration &&
			!sameSpaceMigrationSelection(spaceMigrationSelection, config.spaceMigrationSelection, config)
		)
			return { refreshed: false, peers: null };
	}
	// Every refresh rereads the settings, so a coordinator added since startup is recorded
	// before any coordinator call, including a partial setting that enables nothing yet.
	recordConfiguredCoordinatorHistory(db, config);
	propagateCoordinatorManaged(db, { keysDir });
	if (!coordinatorEnabled(config)) return { refreshed: false, peers: null };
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
	const { peers } = await refreshAuthorizedCoordinatorPeerTrust({ db, dbPath }, config, {
		keysDir,
	});
	return { refreshed: true, peers };
}

function sameSpaceMigrationSelection(
	expected: SpaceMigrationSelection,
	actual?: SpaceMigrationSelection,
	config = readCoordinatorSyncConfig(),
): boolean {
	// Space migration picks its Spaces at startup. The current settings must still allow it.
	if (expected.spaceMigration)
		return (
			config.syncSpaceMigrationEnabled === true &&
			config.syncCoordinatorUrl === expected.coordinatorUrl &&
			config.syncCoordinatorGroups.length === 1 &&
			config.syncCoordinatorGroups[0] === expected.groupId
		);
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
	if (shouldSkipOfflinePeer(db, peer.peerDeviceId)) return "peer offline (backoff)";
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
): Promise<SyncTickResult[]> {
	const hasPinnedFingerprint = tableColumnExists(db, "sync_peers", "pinned_fingerprint");
	const rows = db
		.prepare(
			hasPinnedFingerprint
				? "SELECT peer_device_id, pinned_fingerprint FROM sync_peers"
				: "SELECT peer_device_id, NULL AS pinned_fingerprint FROM sync_peers",
		)
		.all() as Array<{ peer_device_id: string; pinned_fingerprint: string | null }>;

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
		});
		results.push({
			ok: result.ok,
			error: result.error,
			opsIn: result.opsIn,
			opsOut: result.opsOut,
		});
	}

	return results;
}

/** The relay route a tick uses for one peer under a named-attachment selection. */
export function namedAttachmentRoute(
	route: SyncReachabilityOptions | undefined,
	selection?: SpaceMigrationSelection,
) {
	// Space migration leaves routing alone. Every transport already applies the stored Space pins.
	if (!selection || !route || selection.spaceMigration) return route;
	// The durable source pin now guards the ordinary direct pass. A relay
	// placeholder must not suppress that pass when the fixture runs without relay.
	return route.relay ? { ...route, legacySourceScopeIds: selection.sourceScopeIds } : undefined;
}

// ---------------------------------------------------------------------------
// Daemon loop
// ---------------------------------------------------------------------------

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
async function syncDaemonStartupIdentity(
	db: Database,
	dbPath: string,
	keysDir: string | undefined,
	options?: SyncDaemonOptions,
): Promise<string> {
	const [deviceId] = ensureDeviceIdentity(db, { keysDir });
	if (!options?.projectMovesStartupAttempted)
		await refreshProjectMovesBeforeSync(db, undefined, { keysDir, dbPath });
	return deviceId;
}

export async function runSyncDaemon(options?: SyncDaemonOptions): Promise<void> {
	const intervalS = options?.intervalS ?? 120;
	const dbPath = resolveDbPath(options?.dbPath);
	const keysDir = resolveSyncDaemonKeysDir(options?.keysDir);
	const signal = options?.signal;
	const onPhaseChange = options?.onPhaseChange;
	const scanner = options?.scanner;
	const onAfterCoordinatorRefresh = options?.onAfterCoordinatorRefresh;
	onPhaseChange?.("starting");

	// Ensure device identity
	const db = connectDb(dbPath);
	let mdnsHandle: { close(): void } | null = null;
	try {
		try {
			const deviceId = await syncDaemonStartupIdentity(db, dbPath, keysDir, options);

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
	return new Promise<void>((resolve) => {
		const runTick = createSerializedDaemonTickRunner(
			() =>
				runTickOnce(
					dbPath,
					keysDir,
					scanner,
					onAfterCoordinatorRefresh,
					daemonReachability(options),
					options?.runCoordinatorRefresh,
					options?.spaceMigrationSelection,
				),
			() => onPhaseChange?.("running"),
		);

		const timer = setInterval(scheduledDaemonTick(runTick, dbPath, keysDir), intervalS * 1000);
		setTimeout(runTick, 0).unref?.();
		const stopMaintenance = startRelayMaintenanceTimer(daemonReachability(options));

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
				db = connectDb(dbPath);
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
			.catch((error) => {
				logSyncDaemonFailure({
					message: "[codemem] scheduled sync daemon tick failed:",
					error,
				});
			});
		return true;
	};
}

/** The selection this device still takes part in. Space migration stops once its setting is off. */
export function participatingSelection(
	selection?: SpaceMigrationSelection,
	config = readCoordinatorSyncConfig(),
): SpaceMigrationSelection | undefined {
	if (!selection?.spaceMigration) return selection;
	return sameSpaceMigrationSelection(selection, undefined, config) ? selection : undefined;
}

/**
 * What a tick does after the coordinator refresh. Space migration runs alongside the ordinary
 * Project restamping, which also finishes boundary moves and files new local memories. Only a
 * test fixture's selection replaces it.
 */
export function coordinatorPhaseSteps(selection?: SpaceMigrationSelection): {
	restamp: boolean;
	advance: boolean;
} {
	if (!selection) return { restamp: true, advance: false };
	return { restamp: selection.spaceMigration === true, advance: true };
}

/** The relay channel a Space move's device uses to fetch the Project name from the admin device. */
function relayAssignmentRoute(
	reachability: SyncDaemonReachability | undefined,
): RelayAssignmentRoute | undefined {
	if (!reachability) return undefined;
	return async (db, peerDeviceId) => {
		const route = await tickReachability(reachability)?.forPeer(db, peerDeviceId);
		if (!route?.relay) return undefined;
		// Loaded on demand, like the relay passes, so a direct-only device never loads relay code.
		const { isRelayPeerClient } = await import("./relay-peer-client.js");
		if (!isRelayPeerClient(route.relay)) return undefined;
		return { relay: route.relay, logicalOrigin: route.logicalOrigin };
	};
}

async function runCoordinatorPhase(
	context: SyncDaemonTickContext,
	onAfterCoordinatorRefresh?: SyncDaemonTickCallback,
	spaceMigrationSelection?: SpaceMigrationSelection,
	relayRoute?: RelayAssignmentRoute,
) {
	const { db, dbPath, keysDir } = context;
	let peers: Record<string, unknown>[] | null = null;
	let refreshed = false;
	try {
		({ peers, refreshed } = await refreshCoordinatorForDaemon(
			db,
			dbPath,
			keysDir,
			spaceMigrationSelection,
		));
	} catch {
		// Leave the peer snapshot empty so the stale-peer preflight can read it itself.
	}
	try {
		const selection = participatingSelection(spaceMigrationSelection);
		const steps = coordinatorPhaseSteps(selection);
		// The move's acknowledgment goes first, so a restamp failure can't hold up a paused Space.
		if (selection && steps.advance && refreshed)
			await advanceSpaceMigrationDevice({ ...context, relayRoute }, selection);
		if (steps.restamp) await restampDeviceProjects(context);
		await onAfterCoordinatorRefresh?.(context);
		return { peers, callbackFailed: false };
	} catch (error) {
		reportSyncDaemonError(db, error, { prefix: "daemon tick callback failed" });
		return { peers, callbackFailed: true };
	}
}

async function restampDeviceProjects(context: SyncDaemonTickContext) {
	if (getSyncDaemonPhase(context.db) === "needs_attention") return;
	await restampNamedProjects(context.db);
	await restampBoundaryProjects(context);
}

/** File rows from moved Spaces, including late arrivals, under their committed Projects. */
async function restampNamedProjects(db: Database) {
	if (!readCommittedAttachmentKeys(db).length) return;
	const deviceId = db
		.prepare<[], string>("SELECT device_id FROM sync_device LIMIT 1")
		.pluck()
		.get();
	if (!deviceId) return;
	const { repaired } = await restampAllCommittedNamedAttachments(
		{ db, deviceId },
		recordScopeReassignment,
	);
	if (repaired > 0)
		process.stderr.write(
			`[codemem] sync: removed ${repaired} duplicate Space ${repaired === 1 ? "copy" : "copies"} of moved Project memories\n`,
		);
}

async function restampBoundaryProjects({ db, dbPath, keysDir }: SyncDaemonTickContext) {
	if (!hasLocalProjectMoves(db)) return;
	const { MemoryStore } = await import("./store.js");
	const store = new MemoryStore(dbPath, { keysDir });
	try {
		await restampLocalProjectMoves(store);
	} finally {
		store.close();
	}
}

/**
 * Run a single tick, opening and closing a DB connection.
 *
 * Errors are caught and recorded in sync_daemon_state.
 */
export async function runTickOnce(
	dbPath: string,
	keysDir?: string,
	scanner?: SecretScanner,
	onAfterCoordinatorRefresh?: SyncDaemonTickCallback,
	reachability?: SyncDaemonReachability,
	runCoordinatorRefresh?: SyncDaemonOptions["runCoordinatorRefresh"],
	spaceMigrationSelection?: SpaceMigrationSelection,
): Promise<void> {
	const resolvedKeysDir = resolveSyncDaemonKeysDir(keysDir);
	const db = connectDb(dbPath);
	try {
		ensureAdditiveSchemaCompatibility(db);
		ensureDeviceIdentity(db, { keysDir: resolvedKeysDir });
		const phase = () =>
			runCoordinatorPhase(
				{ db, dbPath, keysDir: resolvedKeysDir },
				onAfterCoordinatorRefresh,
				spaceMigrationSelection,
				relayAssignmentRoute(reachability),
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
		);
		const needsAttention = results.some((r) => !r.ok && r.error?.includes("needs_attention"));
		if (needsAttention) {
			setSyncDaemonPhase(db, "needs_attention");
		} else if (!callbackFailed) {
			// Clear any prior needs_attention phase — all peers are healthy.
			setSyncDaemonOk(db);
		}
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
	maintenance(): SyncReachabilityMaintenance[];
}

function resolvePeerRoute(
	input: SyncPeerReachabilityResolver,
	db: Database,
	peerDeviceId: string,
): SyncReachabilityOptions | undefined {
	try {
		return input.forPeer(db, peerDeviceId);
	} catch (error) {
		logSyncDaemonFailure({ message: "[codemem] relay route resolution failed:", error });
		return input.routeOnFailure?.(db, peerDeviceId);
	}
}

function resolverClients(input: SyncPeerReachabilityResolver): readonly RelayPeerClient[] {
	try {
		return input.clients();
	} catch (error) {
		logSyncDaemonFailure({ message: "[codemem] relay client listing failed:", error });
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
		} catch (error) {
			failed = true;
			logSyncDaemonFailure({ message: "[codemem] relay scope refresh failed:", error });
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
		maintenance: () =>
			[...new Set(resolverClients(input))].map((relay) => ({ relay, signal: input.signal })),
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
	const targets = tickReachability(reachability)?.maintenance() ?? [];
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
function startRelayMaintenanceTimer(reachability: SyncDaemonReachability | undefined): () => void {
	if (!reachability) return () => {};
	let running = false;
	const maintain = async () => {
		const targets = (tickReachability(reachability)?.maintenance() ?? []).filter(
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
			.catch((error) => {
				logSyncDaemonFailure({ message: "[codemem] relay maintenance failed:", error });
			})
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
