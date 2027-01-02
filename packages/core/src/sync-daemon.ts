import {
	refreshProjectSpacesForSync,
	rereadDueProjectSpaces,
} from "./project-space-sync-refresh.js";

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
import {
	coordinatorEnabled,
	fetchCoordinatorStalePeers,
	readCoordinatorSyncConfig,
	refreshAuthorizedCoordinatorPeerTrust,
	registerCoordinatorPresence,
	removeCoordinatorRevokedPeers,
} from "./coordinator-runtime.js";
import type { Database } from "./db.js";
import {
	connectForWrite,
	connectUpgraded,
	ensureAdditiveSchemaCompatibility,
	resolveDbPath,
	withBusyTimeout,
} from "./db.js";
import { FailureLog, failureCategory, logWithoutThrowing } from "./failure-log.js";
import { HeldPullWaits } from "./held-pull-waits.js";
import { releaseUncommittedLegacySourcePauses } from "./legacy-source-history-store.js";
import { isTransientSqliteBusy } from "./maintenance-jobs.js";
import type { RelayPeerClient } from "./relay-peer-client.js";
import {
	coordinatorPeersWhileRemoved,
	REMOVED_FROM_SHARING_REASON,
} from "./removed-device-peers.js";
import * as schema from "./schema.js";
import { refreshConfiguredScopeMembershipCache } from "./scope-membership-cache.js";
import type { SecretScanner } from "./secret-scanner.js";
import { MEMORIES_APPEARED_ERROR } from "./sync-bootstrap.js";
import { advertiseMdns, mdnsEnabled } from "./sync-discovery.js";
import { DeviceIdentityError, ensureDeviceIdentity } from "./sync-identity.js";
import { runSyncPass } from "./sync-orchestration.js";
import { shouldSkipOfflinePeer, syncPassPreflight } from "./sync-pass.js";
import type {
	SyncPeerReachabilityResolver,
	SyncReachabilityMaintenance,
	SyncReachabilityOptions,
} from "./sync-reachability-pass.js";
import { endRepeatedEntries } from "./unapplied-repeats.js";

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
	/** The first copy from the peer. Its errors never block shared saves. */
	firstContact?: true;
	/** An error ended the pass, so it says nothing about what an earlier one left blocked. */
	threw?: true;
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
export function setSyncDaemonOk(db: Database, now = new Date().toISOString()): void {
	const d = drizzle(db);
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
export function setSyncDaemonError(
	db: Database,
	error: string,
	traceback?: string,
	now = new Date().toISOString(),
): void {
	const d = drizzle(db);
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

/** What a write changes. A part that is left out stays as it is stored. */
interface DaemonStatus {
	phase?: SyncDaemonPhase;
	health?: (db: Database) => void;
}

/** By database, status that a locked store kept from being written. */
const unwrittenStatus = new Map<string, DaemonStatus>();

/**
 * Writes this status, along with any part of an earlier one that is still unwritten and that this
 * one doesn't replace. When the write fails, all of it is kept for the next write. `wait: false`
 * doesn't wait for a locked store.
 */
function writeDaemonStatus(db: Database, status: DaemonStatus, { wait }: { wait: boolean }): void {
	const next = { ...unwrittenStatus.get(db.name), ...status };
	const write = () => {
		if (next.phase !== undefined) setSyncDaemonPhase(db, next.phase);
		next.health?.(db);
	};
	try {
		if (wait) write();
		else withBusyTimeout(db, 0, write);
		unwrittenStatus.delete(db.name);
	} catch (error) {
		unwrittenStatus.set(db.name, next);
		throw error;
	}
}

/** For a write that must not pause the process. A locked store keeps the status for later. */
function writeDaemonStatusUnlessLocked(db: Database, status: DaemonStatus): void {
	try {
		writeDaemonStatus(db, status, { wait: false });
	} catch (error) {
		if (!isTransientSqliteBusy(error)) throw error;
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
	const subject = subjectIn(db.name, options?.prefix);
	const now = new Date().toISOString();
	const health = (target: Database) => setSyncDaemonError(target, reportedMessage, stack, now);
	try {
		// Whatever failed, another writer may hold the store, and the next tick can write this.
		const status = options?.phase ? { phase: options.phase, health } : { health };
		writeDaemonStatus(db, status, { wait: false });
		unstoredErrors.succeeded(subject);
	} catch (reportingError) {
		const failure = `${options?.prefix ? `${options.prefix}: ` : ""}${failureCategory(error)}`;
		unstoredErrors.failed(`${failure}; ${failureCategory(reportingError)}`, subject);
	}
}

/**
 * Valid sync daemon phases. `needs_attention` blocks saves of shared memories and ownership
 * recovery. `space_copy_incomplete` blocks only the recovery.
 */
export type SyncDaemonPhase = "identity_error" | "needs_attention" | "space_copy_incomplete" | null;

/**
 * Get the current sync daemon phase from sync_daemon_state.
 * Returns null when sync is operating normally.
 */
export function getSyncDaemonPhase(db: Database): SyncDaemonPhase {
	const d = drizzle(db);
	const row = d
		.select({ phase: schema.syncDaemonState.phase })
		.from(schema.syncDaemonState)
		.where(eq(schema.syncDaemonState.id, 1))
		.get();
	const phase = row?.phase;
	if (phase === "identity_error" || phase === "needs_attention") return phase;
	if (phase === "space_copy_incomplete") return phase;
	return null;
}

/**
 * Set the sync daemon phase. Pass null to clear.
 */
export function setSyncDaemonPhase(db: Database, phase: SyncDaemonPhase): void {
	const d = drizzle(db);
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
 * Releases the pauses a 0.51 Space move left on this device. Startup, each daemon tick and
 * `sync once` call this.
 */
export function releaseSpaceMovePauses(db: Database): void {
	releaseUncommittedLegacySourcePauses(db);
}

export async function refreshCoordinatorForDaemon(
	db: Database,
	dbPath: string,
	keysDir?: string,
): Promise<CoordinatorDaemonRefresh> {
	const config = readCoordinatorSyncConfig();
	releaseSpaceMovePauses(db);
	// Every refresh rereads the settings, so a coordinator added since startup is recorded
	// before any coordinator call, including a partial setting that enables nothing yet.
	recordConfiguredCoordinatorHistory(db, config);
	propagateCoordinatorManaged(db, { keysDir });
	if (!coordinatorEnabled(config)) return { refreshed: false, peers: null };
	try {
		await refreshPresenceAndMemberships(db, dbPath, config, keysDir);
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
): Promise<void> {
	// First, because presence and peer lookups throw when any one group rejects this device.
	const revocations = await removeCoordinatorRevokedPeers({ db, dbPath }, config, { keysDir });
	warnOnRevocationCheckChange(revocations.status);
	const refreshMemberships = () =>
		refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath });
	try {
		await registerCoordinatorPresence({ db, dbPath }, config, { keysDir });
	} catch (error) {
		// One group's refusal fails presence for all. Each group still says what this device may
		// read, and the presence error is the one that is reported.
		await refreshMemberships().catch(() => undefined);
		throw error;
	}
	await refreshMemberships();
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
	if (removedFromSharing.has(peer.peerDeviceId)) return REMOVED_FROM_SHARING_REASON;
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
	heldPulls?: HeldPullWaits,
	signal?: AbortSignal,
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
	const refreshScopes = staleScopeRefresh({ config, keysDir, dbPath });
	const tickRoutes = tickReachability(reachability, refreshScopes);
	const stopSignal = combinedSignal(signal, reachability?.signal);

	const results: SyncTickResult[] = [];
	for (const row of rows) {
		const peerDeviceId = row.peer_device_id;
		const pinnedFingerprint = String(row.pinned_fingerprint ?? "").trim();
		const stalePeerKey = pinnedFingerprint ? `${peerDeviceId}:${pinnedFingerprint}` : "";

		// Read for each peer, because a removal can arrive during an earlier peer's pass.
		const refused = coordinatorPeersWhileRemoved(db, config);
		const skipReason = tickSkipReason(db, { peerDeviceId, stalePeerKey }, stalePeers, refused);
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
			reachability: route,
			stopSignal,
			heldPulls,
		});
		results.push({
			ok: result.ok,
			error: result.error,
			opsIn: result.opsIn,
			opsOut: result.opsOut,
			...(result.busy && { busy: result.busy }),
			...(result.firstContact && { firstContact: result.firstContact }),
			...(result.threw && { threw: result.threw }),
		});
	}

	// After the passes, so that what they stored counts.
	endRepeatedEntries(db);
	return results;
}

/** The health a tick showed, or null when no peer was attempted and none can be told. */
function tickHealth(results: SyncTickResult[]): DaemonStatus["health"] | null {
	const now = new Date().toISOString();
	const attempted = results.filter((r) => !r.skipped && !r.busy);
	if (attempted.length > 0 && attempted.every((r) => !r.ok)) {
		// Each attempt keeps its own error. Repeating one here could copy a peer's response text.
		const error = `${ALL_PEERS_FAILED_PREFIX} (${attempted.length})`;
		return (db) => setSyncDaemonError(db, error, undefined, now);
	}
	// A busy peer has its own pass running, and backoff follows this device's own failed
	// attempts. Neither proves anything when no peer was attempted.
	const nothingShown =
		attempted.length === 0 && results.some((r) => r.busy || r.reason === BACKOFF_SKIP_REASON);
	return nothingShown ? null : (db) => setSyncDaemonOk(db, now);
}

/** What the failures of a tick hold up until a later one. */
function attentionPhase(results: SyncTickResult[]): Exclude<SyncDaemonPhase, "identity_error"> {
	// A first copy from a peer that met newly arrived memories holds up nothing.
	const errors = results.filter((r) => !r.ok && !r.firstContact).map((r) => r.error ?? "");
	const blocksSaves = (error: string) =>
		error.replaceAll(MEMORIES_APPEARED_ERROR, "").includes("needs_attention");
	if (errors.some(blocksSaves)) return "needs_attention";
	// Such a copy of one Space, made later, wrote nothing either, and the next pass merges both.
	const copyStopped = errors.some((error) => error.includes(MEMORIES_APPEARED_ERROR));
	return copyStopped ? "space_copy_incomplete" : null;
}

function currentPhase(db: Database): SyncDaemonPhase {
	const unwritten = unwrittenStatus.get(db.name)?.phase;
	return unwritten === undefined ? getSyncDaemonPhase(db) : unwritten;
}

/** A pass that an error ended can't show that what an earlier tick held up is over. */
function phaseKeptByThrow(db: Database, results: SyncTickResult[]) {
	const current = results.some((r) => r.threw) ? currentPhase(db) : null;
	return current === "identity_error" ? null : current;
}

/**
 * A block on saves may come from a peer that this tick didn't try, so a stopped copy doesn't lift
 * it.
 */
function keepingSaveBlock(db: Database, phase: Exclude<SyncDaemonPhase, null>) {
	if (phase !== "space_copy_incomplete") return phase;
	return currentPhase(db) === "needs_attention" ? "needs_attention" : phase;
}

/** Records what a finished tick showed about sync. */
function recordTickOutcome(
	db: Database,
	results: SyncTickResult[],
	options: { callbackFailed: boolean },
): void {
	// The reset state stands alone: a generic error would hide its guidance. It blocks writes or
	// ownership recovery, so this write waits.
	const attention = attentionPhase(results);
	const phase = attention && keepingSaveBlock(db, attention);
	if (phase) {
		writeDaemonStatus(db, { phase, health: undefined }, { wait: true });
		return;
	}
	// Already in place, so a locked store may hold this write up until a later tick.
	const kept = phaseKeptByThrow(db, results);
	if (kept) {
		writeDaemonStatusUnlessLocked(db, { phase: kept, health: undefined });
		return;
	}
	// A callback failure is this tick's health. Only what is still unwritten is tried again.
	if (options.callbackFailed) {
		if (unwrittenStatus.has(db.name)) writeDaemonStatusUnlessLocked(db, {});
		return;
	}
	const health = tickHealth(results);
	// An earlier phase is obsolete whatever this tick says about health, and it blocks writes.
	const status = health ? { phase: null, health } : { phase: null };
	// After a failed pass, waiting for a locked store would pause the process a second time.
	const failedPass = results.some((r) => !r.ok && !r.skipped && !r.busy);
	// Neither does a tick that only tries an unwritten status again.
	const isRetry = !health && unwrittenStatus.has(db.name);
	if (failedPass || isRetry) writeDaemonStatusUnlessLocked(db, status);
	else writeDaemonStatus(db, status, { wait: true });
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
			heldPulls,
			options?.signal,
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

		const renewPresence = createLongTickPresenceRenewal(dbPath, keysDir);
		const rereadRecords = createLongTickRecordReads({ dbPath, keysDir, signal });
		const duringLongTick = () => Promise.all([renewPresence(), rereadRecords()]);
		const scheduled = scheduledDaemonTick(runTick, dbPath, keysDir, duringLongTick);
		const timer = setInterval(scheduled, intervalS * 1000);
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
/** Each interval starts a tick, or calls `renewPresence` when the last tick is still running. */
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

/**
 * Reads the Project records again while a tick runs past the next interval, for example because a
 * device that it dials is off. Other devices ask this one for changes meanwhile, and their content
 * would wait once the last read is too old. Nothing is read after the daemon was told to stop.
 */
export function createLongTickRecordReads({
	dbPath,
	keysDir,
	signal,
}: {
	dbPath: string;
	keysDir?: string;
	signal?: AbortSignal;
}): () => Promise<void> {
	let reading = false;
	return async () => {
		if (reading || signal?.aborted) return;
		reading = true;
		let db: Database | undefined;
		try {
			db = connectForWrite(dbPath);
			await rereadDueProjectSpaces(db, { keysDir, dbPath, signal });
		} catch {
			// The next interval or tick tries again.
		} finally {
			db?.close();
			reading = false;
		}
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
) {
	const { db, dbPath, keysDir } = context;
	let peers: Record<string, unknown>[] | null = null;
	try {
		const refresh = await refreshCoordinatorForDaemon(db, dbPath, keysDir);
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
	heldPulls?: HeldPullWaits,
	signal?: AbortSignal,
): Promise<void> {
	const resolvedKeysDir = resolveSyncDaemonKeysDir(keysDir);
	const db = connectUpgraded(dbPath);
	try {
		ensureAdditiveSchemaCompatibility(db);
		ensureDeviceIdentity(db, { keysDir: resolvedKeysDir });
		const phase = () =>
			runCoordinatorPhase({ db, dbPath, keysDir: resolvedKeysDir }, onAfterCoordinatorRefresh);
		const { peers, callbackFailed } = await (runCoordinatorRefresh
			? runCoordinatorRefresh(phase)
			: phase());
		await maintainDaemonReachability(db, reachability);
		// Best-effort: skip peers the coordinator reports as offline.
		// Returns empty set when coordinator is disabled or lookup fails.
		const readStalePeers = () =>
			fetchCoordinatorStalePeers(db, dbPath, resolvedKeysDir, { peers: peers ?? undefined });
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
			heldPulls,
			signal,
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
		return undefined;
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
			clients: () => reachability.clients(),
			signal,
		};
	}
	// A daemon tick starts a new pass. Absolute deadlines apply only to one-shot calls.
	return { ...reachability, signal, deadlineMs: undefined };
}
