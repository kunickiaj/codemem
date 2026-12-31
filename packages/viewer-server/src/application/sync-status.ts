import {
	coordinatorEnabled,
	coordinatorStatusCacheIdentity,
	coordinatorStatusSnapshot,
	getCoordinatorEnrollmentReconciliationIssueSummary,
	getSemanticIndexDiagnostics,
	getSyncResetState,
	type InboundScopeRejectionPeerSummary,
	isAllPeersFailedDaemonError,
	LATEST_PEER_ATTEMPT_ERROR_SQL,
	listCoordinatorJoinRequests,
	listMaintenanceJobs,
	type MemoryStore,
	readCoordinatorSyncConfig,
	readWaitingSpaces,
	schema,
	waitingSpacesLines,
} from "@codemem/core";
import { count, eq, max } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { safeJsonList } from "../helpers.js";
import { type BackgroundValue, readInBackground } from "./background-refresh.js";
import { overallSyncHealth, readPeerSyncHealth } from "./sync-health.js";
import { addUnappliedChanges } from "./sync-unapplied.js";

export type SyncRuntimeStatus = {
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
};

const SAFE_RUNTIME_DETAILS: Partial<Record<NonNullable<SyncRuntimeStatus["phase"]>, string>> = {
	starting: "Running initial sync in background",
	stopping: "Stopping sync daemon",
	error: "Background sync failed. Open diagnostics for details.",
	rebootstrapping: "Restoring sync baseline",
	needs_attention: "Sync needs attention",
	disabled: "Sync is off",
};

type PeerOperations = Map<string, { in: number; out: number }>;
type ScopeRejections = Map<string, InboundScopeRejectionPeerSummary>;
type SyncConfig = ReturnType<typeof readCoordinatorSyncConfig>;
type RetentionState = {
	last_run_at?: string | null;
	last_duration_ms?: number | null;
	last_deleted_ops?: number | null;
	last_estimated_bytes_before?: number | null;
	last_estimated_bytes_after?: number | null;
	retained_floor_cursor?: string | null;
	last_error?: string | null;
	last_error_at?: string | null;
};

export interface SyncStatusOperations {
	cleanupDiagnostics: (
		store: MemoryStore,
		localDeviceId: string | null,
		showDiagnostics: boolean,
	) => Record<string, unknown>;
	isRecentIso: (value: unknown) => boolean;
	legacySharedReviewSummary: (store: MemoryStore) => Record<string, unknown>;
	listRecipientPolicyReconciliationStatus: (store: MemoryStore) => unknown;
	mapPeerRow: (
		store: MemoryStore,
		row: Record<string, unknown>,
		showDiagnostics: boolean,
		recentOperations: PeerOperations,
		scopeRejections: ScopeRejections,
		localDeviceId: string | null,
	) => Record<string, unknown>;
	mapSyncAttemptRow: (
		row: Record<string, unknown>,
		showDiagnostics: boolean,
		addresses?: string[],
	) => Record<string, unknown>;
	peerStatus: (peer: Record<string, unknown>) => Record<string, unknown>;
	readViewerBinding: (dbPath: string) => { host: string; port: number } | null;
	recentPeerOps: (store: MemoryStore) => PeerOperations;
	recentScopeRejectionsByPeer: (store: MemoryStore) => ScopeRejections;
	redactCoordinatorStatus: (
		status: Awaited<ReturnType<typeof coordinatorStatusSnapshot>>,
		showDiagnostics: boolean,
	) => Record<string, unknown>;
	redactSemanticIndexDiagnostics: (
		diagnostics: ReturnType<typeof getSemanticIndexDiagnostics>,
		showDiagnostics: boolean,
	) => unknown;
	summarizeMaintenanceJobs: (
		jobs: ReturnType<typeof listMaintenanceJobs>,
		showDiagnostics: boolean,
	) => unknown;
}

export interface SyncStatusInput {
	store: MemoryStore;
	showDiagnostics: boolean;
	includeJoinRequests: boolean;
	includeSemanticIndex: boolean;
	sharingReviewProject: string | null | undefined;
	getSyncRuntimeStatus?: () => SyncRuntimeStatus | null;
	operations: SyncStatusOperations;
}

interface StatusRows {
	device: { device_id: string | null; fingerprint: string | null } | undefined;
	daemon:
		| { last_error: string | null; last_error_at: string | null; last_ok_at: string | null }
		| undefined;
	peerCount: number;
	retention: RetentionState | undefined;
	lastSyncAt: string | null;
}

interface BaseStatus {
	config: SyncConfig;
	localDeviceId: string | null;
	statusPayload: Record<string, unknown>;
	daemonState: string;
	daemonRunning: boolean;
	daemonDetail: string | null;
}

interface PeerStatusReadModel {
	items: Record<string, unknown>[];
	byId: Record<string, unknown>;
}

interface AttemptStatusReadModel {
	items: Record<string, unknown>[];
	latestError: string;
}

function traceSync<T>(label: string, operation: () => T): T {
	if (process.env.CODEMEM_TRACE_SYNC_STATUS !== "1") return operation();
	const startedAt = Date.now();
	console.warn(`[codemem sync-status] ${label} start`);
	try {
		return operation();
	} finally {
		console.warn(`[codemem sync-status] ${label} ${Date.now() - startedAt}ms`);
	}
}

function readRetentionState(store: MemoryStore): RetentionState | undefined {
	try {
		return traceSync("retentionState", () =>
			drizzle(store.db, { schema })
				.select()
				.from(schema.syncRetentionState)
				.where(eq(schema.syncRetentionState.id, 1))
				.get(),
		);
	} catch {
		return undefined;
	}
}

function readStatusRows(store: MemoryStore): StatusRows {
	const d = drizzle(store.db, { schema });
	const device = traceSync("deviceRow", () =>
		d
			.select({
				device_id: schema.syncDevice.device_id,
				fingerprint: schema.syncDevice.fingerprint,
			})
			.from(schema.syncDevice)
			.limit(1)
			.get(),
	);
	const daemon = traceSync("daemonState", () =>
		d.select().from(schema.syncDaemonState).where(eq(schema.syncDaemonState.id, 1)).get(),
	);
	const peerCount = traceSync("peerCountRow", () =>
		d.select({ total: count() }).from(schema.syncPeers).get(),
	);
	const retention = readRetentionState(store);
	const lastSync = traceSync("lastSyncRow", () =>
		d
			.select({ last_sync_at: max(schema.syncPeers.last_sync_at) })
			.from(schema.syncPeers)
			.get(),
	);
	return {
		device,
		daemon,
		peerCount: Number(peerCount?.total ?? 0),
		retention,
		lastSyncAt: lastSync?.last_sync_at ?? null,
	};
}

function enrollmentIssueStatus(store: MemoryStore, showDiagnostics: boolean): unknown {
	const summary = traceSync("coordinatorEnrollmentIssues", () =>
		getCoordinatorEnrollmentReconciliationIssueSummary(store.db),
	);
	if (!showDiagnostics) return { counts: summary.counts };
	return {
		counts: summary.counts,
		issues: summary.issues.map((issue) => ({
			coordinator_id: issue.coordinatorId,
			group_id: issue.groupId,
			kind: issue.kind,
			reference_id: issue.referenceId,
			code: issue.code,
			status: issue.status,
			first_seen_at: issue.firstSeenAt,
			last_seen_at: issue.lastSeenAt,
			resolved_at: issue.resolvedAt,
			occurrence_count: issue.occurrenceCount,
			updated_at: issue.updatedAt,
		})),
	};
}

function initialDaemonState(config: SyncConfig, rows: StatusRows, daemonRunning: boolean): string {
	if (!config.syncEnabled) return "disabled";
	const lastError = rows.daemon?.last_error;
	const lastErrorAt = rows.daemon?.last_error_at;
	const lastOkAt = rows.daemon?.last_ok_at;
	if (lastError && (!lastOkAt || String(lastOkAt) < String(lastErrorAt ?? ""))) return "error";
	if (!daemonRunning) return "stopped";
	return "ok";
}

export function safeDaemonIssueCode(
	state: string,
	lastError: string | null | undefined,
): "coordinator_timeout" | "coordinator_error" | null {
	if (state !== "error" || !lastError?.includes("coordinator enrollment maintenance failed"))
		return null;
	return lastError.includes(":request_timeout") || lastError.endsWith(" (coordinator_timeout)")
		? "coordinator_timeout"
		: "coordinator_error";
}

function retentionPayload(config: SyncConfig, rows: StatusRows, retainedFloor: string | null) {
	const state = rows.retention;
	return {
		enabled: config.syncRetentionEnabled,
		max_age_days: config.syncRetentionMaxAgeDays,
		max_size_mb: config.syncRetentionMaxSizeMb,
		retained_floor_cursor: retainedFloor ?? state?.retained_floor_cursor ?? null,
		last_run_at: state?.last_run_at ?? null,
		last_duration_ms: typeof state?.last_duration_ms === "number" ? state.last_duration_ms : null,
		last_deleted_ops: typeof state?.last_deleted_ops === "number" ? state.last_deleted_ops : null,
		last_estimated_bytes_before:
			typeof state?.last_estimated_bytes_before === "number"
				? state.last_estimated_bytes_before
				: null,
		last_estimated_bytes_after:
			typeof state?.last_estimated_bytes_after === "number"
				? state.last_estimated_bytes_after
				: null,
		last_error: state?.last_error ?? null,
		last_error_at: state?.last_error_at ?? null,
	};
}

function addDiagnosticStatusFields(
	payload: Record<string, unknown>,
	config: SyncConfig,
	rows: StatusRows,
): void {
	payload.device_id = rows.device?.device_id ?? null;
	payload.fingerprint = rows.device?.fingerprint ?? null;
	payload.bind = `${config.syncHost}:${config.syncPort}`;
	payload.daemon_last_error = rows.daemon?.last_error ?? null;
	payload.daemon_last_error_at = rows.daemon?.last_error_at ?? null;
	payload.daemon_last_ok_at = rows.daemon?.last_ok_at ?? null;
}

function buildBasePayload(
	input: SyncStatusInput,
	config: SyncConfig,
	rows: StatusRows,
	daemon: { state: string; running: boolean; detail: string | null },
	retainedFloor: string | null,
	semanticIndex: unknown,
	enrollmentIssues: unknown,
): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		enabled: config.syncEnabled,
		interval_s: config.syncIntervalS,
		retention: retentionPayload(config, rows, retainedFloor),
		...(input.includeSemanticIndex ? { semantic_index: semanticIndex } : {}),
		coordinator_enrollment_reconciliation_issues: enrollmentIssues,
		peer_count: rows.peerCount,
		last_sync_at: rows.lastSyncAt,
		daemon_state: daemon.state,
		daemon_running: daemon.running,
		daemon_detail: daemon.detail,
		project_filter_active:
			config.syncProjectsInclude.length > 0 || config.syncProjectsExclude.length > 0,
		project_filter: {
			include: config.syncProjectsInclude,
			exclude: config.syncProjectsExclude,
		},
		cleanup_diagnostics: input.operations.cleanupDiagnostics(
			input.store,
			rows.device?.device_id ?? null,
			input.showDiagnostics,
		),
		redacted: !input.showDiagnostics,
	};
	if (input.showDiagnostics) addDiagnosticStatusFields(payload, config, rows);
	return payload;
}

function readSemanticIndex(input: SyncStatusInput) {
	if (!input.includeSemanticIndex) return undefined;
	return traceSync("semanticIndex", () =>
		input.operations.redactSemanticIndexDiagnostics(
			getSemanticIndexDiagnostics(input.store.db),
			input.showDiagnostics,
		),
	);
}

function readBaseStatus(input: SyncStatusInput): BaseStatus {
	const config = traceSync("readCoordinatorSyncConfig", () => readCoordinatorSyncConfig());
	const reset = traceSync("getSyncResetState", () => getSyncResetState(input.store.db));
	const rows = readStatusRows(input.store);
	const semanticIndex = readSemanticIndex(input);
	const enrollmentIssues = enrollmentIssueStatus(input.store, input.showDiagnostics);
	const binding = traceSync("readViewerBinding", () =>
		input.operations.readViewerBinding(input.store.dbPath),
	);
	const running = Boolean(binding);
	const detail = binding ? `viewer pidfile at ${binding.host}:${binding.port}` : null;
	let state = initialDaemonState(config, rows, running);
	const statusPayload = buildBasePayload(
		input,
		config,
		rows,
		{ state, running, detail },
		reset.retained_floor_cursor ?? null,
		semanticIndex,
		enrollmentIssues,
	);
	const runtime = input.getSyncRuntimeStatus?.() ?? null;
	if (runtime?.phase && runtime.phase !== "running") {
		state = runtime.phase;
		statusPayload.daemon_state = state;
		statusPayload.daemon_running = runtime.phase === "starting" || running;
		statusPayload.daemon_detail = input.showDiagnostics
			? (runtime.detail ?? detail)
			: (SAFE_RUNTIME_DETAILS[runtime.phase] ?? null);
	}
	statusPayload.daemon_issue_code = safeDaemonIssueCode(
		state,
		runtime?.phase === "error" ? null : rows.daemon?.last_error,
	);
	return {
		config,
		localDeviceId: rows.device?.device_id ?? null,
		statusPayload,
		daemonState: state,
		daemonRunning: running,
		daemonDetail: detail,
	};
}

function readPeerStatus(input: SyncStatusInput, localDeviceId: string | null): PeerStatusReadModel {
	const rows = traceSync(
		"peerRows",
		() => input.store.db.prepare(PEERS_QUERY).all() as Record<string, unknown>[],
	);
	const recentOperations = traceSync("recentPeerOps", () =>
		input.operations.recentPeerOps(input.store),
	);
	const scopeRejections = traceSync("recentScopeRejectionsByPeer", () =>
		input.operations.recentScopeRejectionsByPeer(input.store),
	);
	const health = readPeerSyncHealth(
		input.store,
		rows.map((row) => String(row.peer_device_id)),
	);
	const items = rows.map((row) => {
		const peer = input.operations.mapPeerRow(
			input.store,
			row,
			input.showDiagnostics,
			recentOperations,
			scopeRejections,
			localDeviceId,
		);
		peer.status = input.operations.peerStatus(peer);
		peer.sync_health = health.get(String(peer.peer_device_id));
		return peer;
	});
	const byId: Record<string, unknown> = {};
	for (const peer of items) byId[String(peer.peer_device_id)] = peer.status;
	return { items, byId };
}

function readAttemptRows(store: MemoryStore): Record<string, unknown>[] {
	return traceSync("attemptRows", () => {
		const columns = `peer_device_id, ok, error, started_at, finished_at, ops_in, ops_out`;
		// finished_at equals the indexed effective timestamp for finished rows.
		const completed = store.db
			.prepare(
				`SELECT ${columns} FROM sync_attempts WHERE finished_at IS NOT NULL
				 ORDER BY CASE WHEN finished_at IS NULL THEN started_at ELSE finished_at END DESC, id DESC
				 LIMIT 25`,
			)
			.all() as Record<string, unknown>[];
		if (completed.length === 25) return completed;
		// Old attempts without a completion time sort after finished ones.
		const unfinished = store.db
			.prepare(
				`SELECT ${columns} FROM sync_attempts WHERE finished_at IS NULL ORDER BY id ASC LIMIT ?`,
			)
			.all(25 - completed.length) as Record<string, unknown>[];
		return [...completed, ...unfinished];
	});
}

function readPeerAddressMap(store: MemoryStore): Map<string, string[]> {
	const rows = traceSync(
		"peerAddressRows",
		() =>
			store.db.prepare("SELECT peer_device_id, addresses_json FROM sync_peers").all() as Array<{
				peer_device_id: string | null;
				addresses_json: string | null;
			}>,
	);
	const addressesByPeer = new Map<string, string[]>();
	for (const row of rows) {
		const addresses = safeJsonList(row.addresses_json);
		if (addresses.length) addressesByPeer.set(String(row.peer_device_id ?? ""), addresses);
	}
	return addressesByPeer;
}

function readAttemptStatus(input: SyncStatusInput): AttemptStatusReadModel {
	const rows = readAttemptRows(input.store);
	const addressesByPeer = readPeerAddressMap(input.store);
	const items = rows.map((row) =>
		input.operations.mapSyncAttemptRow(
			row,
			input.showDiagnostics,
			input.showDiagnostics ? addressesByPeer.get(String(row.peer_device_id ?? "")) : undefined,
		),
	);
	return { items, latestError: String(rows[0]?.error || "").trim() };
}

export function latestFailedPeerIds(
	store: MemoryStore,
	activePeerIds: Set<string>,
	isRecentIso: (value: unknown) => boolean,
): Set<string> {
	const cutoff = new Date(Date.now() - 10 * 60_000).toISOString();
	const now = new Date().toISOString();
	return traceSync("recentPeerFailures", () => {
		const rows = store.db
			.prepare(
				`SELECT peer_device_id, ok, error, finished_at
				 FROM sync_attempts
				 WHERE (CASE WHEN finished_at IS NULL THEN started_at ELSE finished_at END) BETWEEN ? AND ?
				 ORDER BY (CASE WHEN finished_at IS NULL THEN started_at ELSE finished_at END) DESC, id DESC`,
			)
			.iterate(cutoff, now) as Iterable<{
			peer_device_id: string;
			ok: number;
			error: string | null;
			finished_at: string | null;
		}>;
		const seen = new Set<string>();
		const failed = new Set<string>();
		for (const row of rows) {
			if (!activePeerIds.has(row.peer_device_id) || seen.has(row.peer_device_id)) continue;
			if (!isRecentIso(row.finished_at)) continue;
			seen.add(row.peer_device_id);
			if (!row.ok && row.error) failed.add(row.peer_device_id);
		}
		return failed;
	});
}

function peerStates(peers: PeerStatusReadModel): Set<string> {
	return new Set(
		peers.items.map((peer) =>
			String((peer.status as Record<string, unknown> | undefined)?.peer_state ?? ""),
		),
	);
}

function peerNeedsSyncAttention(
	peer: Record<string, unknown>,
	failedPeerIds: Set<string>,
): boolean {
	const health = peer.sync_health as { state?: string } | null | undefined;
	if (health?.state) return health.state === "needs_attention";
	const status = peer.status as Record<string, unknown> | undefined;
	if (status?.peer_state !== "online" && status?.peer_state !== "degraded") return false;
	return status?.peer_state === "degraded" || failedPeerIds.has(String(peer.peer_device_id ?? ""));
}

export function degradedDaemonState(
	peers: PeerStatusReadModel,
	failedPeerIds: Set<string>,
): string {
	const states = peerStates(peers);
	if (peers.items.some((peer) => peerNeedsSyncAttention(peer, failedPeerIds))) return "degraded";
	if (peers.items.length > 0 && !states.has("online") && !states.has("degraded"))
		return "offline-peers";
	return "ok";
}

function applyDerivedDaemonState(
	base: BaseStatus,
	peers: PeerStatusReadModel,
	attempts: AttemptStatusReadModel,
	failedPeerIds: Set<string>,
	statusBlock: Record<string, unknown>,
): void {
	let state = base.daemonState;
	// "No peer answered" is older news than a peer that answered and asked for attention.
	const onlyPeersFailed =
		state === "error" &&
		isAllPeersFailedDaemonError(base.statusPayload.daemon_last_error as string | null);
	const showsAttention = state === "ok" || onlyPeersFailed;
	if (showsAttention && attempts.latestError.startsWith("needs_attention:")) {
		state = "needs_attention";
		const detail = attempts.latestError.replace(/^needs_attention:/, "");
		base.statusPayload.daemon_detail = detail;
		statusBlock.daemon_detail = detail;
	} else if (state === "ok") {
		state = degradedDaemonState(peers, failedPeerIds);
	}
	base.statusPayload.daemon_state = state;
	statusBlock.daemon_state = state;
}

/** How long a coordinator answer is served before a background refresh starts. */
const COORDINATOR_STATUS_MAX_AGE_MS = 30_000;

function discoveredDevices(snapshot: Record<string, unknown>): Record<string, unknown>[] {
	return Array.isArray(snapshot.discovered_devices)
		? (snapshot.discovered_devices as Record<string, unknown>[])
		: [];
}

function expiresAtMs(device: Record<string, unknown>): number | null {
	const parsed = Date.parse(String(device.expires_at ?? ""));
	return Number.isFinite(parsed) ? parsed : null;
}

/**
 * How long one coordinator answer is served, matching the coordinator runtime's own
 * cache. Answers that need another try are refreshed on the next read: an unenrolled
 * device, or a failed peer or approval lookup. Others are refreshed after 30 seconds,
 * or sooner when a fresh peer's presence expires.
 */
function coordinatorStatusMaxAgeMs(
	snapshot: Record<string, unknown>,
	refreshedAtMs: number,
): number {
	const incomplete =
		snapshot.presence_status === "not_enrolled" ||
		Boolean(snapshot.lookup_error) ||
		Boolean(snapshot.reciprocal_approval_error);
	if (incomplete) return 0;
	let deadline = refreshedAtMs + COORDINATOR_STATUS_MAX_AGE_MS;
	for (const device of discoveredDevices(snapshot)) {
		const expiry = device.stale ? null : expiresAtMs(device);
		if (expiry !== null) deadline = Math.min(deadline, expiry);
	}
	return Math.max(0, deadline - refreshedAtMs);
}

/**
 * Marks peers whose presence expired since the answer was fetched as stale, so a read
 * served while the refresh runs never shows an expired peer as fresh.
 */
function withExpiredPeersStale(
	snapshot: Record<string, unknown>,
	nowMs: number,
): Record<string, unknown> {
	const devices = discoveredDevices(snapshot);
	const expired = (device: Record<string, unknown>) => {
		const expiry = expiresAtMs(device);
		return !device.stale && expiry !== null && expiry <= nowMs;
	};
	if (!devices.some(expired)) return snapshot;
	const served = devices.map((device) => (expired(device) ? { ...device, stale: true } : device));
	const stale = served.filter((device) => device.stale).length;
	return {
		...snapshot,
		discovered_devices: served,
		fresh_peer_count: served.length - stale,
		stale_peer_count: stale,
	};
}

/** The coordinator fields known without asking it, shown until the first answer arrives. */
function localCoordinatorSnapshot(config: SyncConfig): Record<string, unknown> {
	return {
		enabled: true,
		configured: true,
		sync_enabled: config.syncEnabled,
		coordinator_url: config.syncCoordinatorUrl,
		groups: config.syncCoordinatorGroups,
		presence_status: "unknown",
		presence_error: null,
		advertised_addresses: [],
		fresh_peer_count: 0,
		stale_peer_count: 0,
		discovered_peer_count: 0,
		discovered_devices: [],
	};
}

/** When the served answer was fetched, so readers can tell how current it is. */
function refreshFields(value: BackgroundValue<unknown>): Record<string, unknown> {
	return {
		status_refreshed_at: value.refreshedAt,
		status_age_ms: value.ageMs,
		status_refreshing: value.refreshing,
		status_refresh_error: value.error,
	};
}

/**
 * The coordinator status, from memory. Asking the coordinator takes several network
 * round trips and a write transaction, so a background task refreshes the answer and
 * this read never waits for it.
 */
async function readCoordinatorStatus(
	input: SyncStatusInput,
	base: BaseStatus,
): Promise<Record<string, unknown>> {
	const { config } = base;
	if (!coordinatorEnabled(config)) return coordinatorStatusSnapshot(input.store, config);
	const identity = coordinatorStatusCacheIdentity(input.store, config);
	const cached = readInBackground({
		key: `coordinator-status|${identity.key}`,
		version: String(identity.generation),
		// Status reads renew this device's presence, so never wait longer than that.
		maxAgeMs: (snapshot, refreshedAtMs) =>
			Math.min(coordinatorStatusMaxAgeMs(snapshot, refreshedAtMs), identity.presenceRenewalMs),
		load: () => coordinatorStatusSnapshot(input.store, config),
	});
	return {
		...(cached.value
			? withExpiredPeersStale(cached.value, Date.now())
			: localCoordinatorSnapshot(config)),
		paired_peer_count: Number(base.statusPayload.peer_count ?? 0),
		...refreshFields(cached),
	};
}

function readJoinRequests(input: SyncStatusInput, config: SyncConfig): Record<string, unknown>[] {
	if (!input.includeJoinRequests || !input.showDiagnostics || !config.syncCoordinatorAdminSecret) {
		return [];
	}
	const cached = readInBackground({
		key: `coordinator-join-requests|${input.store.dbPath}|${config.syncCoordinatorUrl}|${config.syncCoordinatorGroups.join(",")}`,
		maxAgeMs: COORDINATOR_STATUS_MAX_AGE_MS,
		load: () => listCoordinatorJoinRequests(config),
	});
	return cached.value ?? [];
}

function addSyncHealth(
	base: BaseStatus,
	peers: PeerStatusReadModel,
	status: Record<string, unknown>,
) {
	const health = overallSyncHealth(peers.items, {
		enabled: base.config.syncEnabled,
		daemonState: status.daemon_state,
	});
	status.sync_health = health;
	return health;
}

function markPeerFailures(peers: PeerStatusReadModel, failedPeerIds: Set<string>): void {
	for (const peer of peers.items) {
		const status = peer.status as Record<string, unknown>;
		status.recent_failed_attempt = failedPeerIds.has(String(peer.peer_device_id ?? ""));
	}
}

function readSharingReview(input: SyncStatusInput) {
	const project = input.sharingReviewProject;
	if (project === undefined) return [];
	return traceSync("sharingReview", () => input.store.sharingReviewSummary(project));
}

/** Says what is missing here, or waits here to be sent. Either one makes sync incomplete. */
function addIncompleteNotes(
	response: Record<string, unknown>,
	unapplied: ReturnType<typeof addUnappliedChanges>,
	waitingSpaces: ReturnType<typeof readWaitingSpaces>,
) {
	if (unapplied.note) response.unapplied_note = unapplied.note;
	const waiting = waitingSpacesLines(waitingSpaces, "viewer");
	if (waiting.length > 0) response.waiting_spaces_notes = waiting;
	if (unapplied.incomplete || waiting.length > 0) response.unapplied_incomplete = true;
}

export async function buildSyncStatusResponse(
	input: SyncStatusInput,
): Promise<Record<string, unknown>> {
	const base = readBaseStatus(input);
	const coordinatorSnapshot = await readCoordinatorStatus(input, base);
	const coordinator = traceSync("coordinator", () =>
		input.operations.redactCoordinatorStatus(coordinatorSnapshot, input.showDiagnostics),
	);
	const peers = readPeerStatus(input, base.localDeviceId);
	const attempts = readAttemptStatus(input);
	const activePeerIds = new Set(peers.items.map((peer) => String(peer.peer_device_id ?? "")));
	const failedPeerIds = latestFailedPeerIds(
		input.store,
		activePeerIds,
		input.operations.isRecentIso,
	);
	markPeerFailures(peers, failedPeerIds);
	const unapplied = addUnappliedChanges(input.store, peers.items);
	const statusBlock: Record<string, unknown> = {
		...base.statusPayload,
		background_maintenance: input.operations.summarizeMaintenanceJobs(
			listMaintenanceJobs(input.store.db),
			input.showDiagnostics,
		),
		peers: peers.byId,
		pending: 0,
		sync: {},
		ping: {},
	};
	const legacyDevices = traceSync("legacyDevices", () => input.store.claimableLegacyDeviceIds());
	const legacyReview = traceSync("legacySharedReview", () =>
		input.operations.legacySharedReviewSummary(input.store),
	);
	const recipientPolicyReconciliation = traceSync("recipientPolicyReconciliation", () =>
		input.operations.listRecipientPolicyReconciliationStatus(input.store),
	);
	const joinRequests = readJoinRequests(input, base.config);
	applyDerivedDaemonState(base, peers, attempts, failedPeerIds, statusBlock);
	const syncHealth = addSyncHealth(base, peers, statusBlock);
	const response: Record<string, unknown> = {
		...base.statusPayload,
		sync_health: syncHealth,
		status: statusBlock,
		peers: peers.items,
		attempts: attempts.items.slice(0, 5),
		legacy_devices: legacyDevices,
		legacy_shared_review: legacyReview,
		sharing_review: readSharingReview(input),
		recipient_policy_reconciliation: recipientPolicyReconciliation,
		coordinator,
	};
	addIncompleteNotes(response, unapplied, readWaitingSpaces(input.store.db, base));
	if (input.includeJoinRequests && input.showDiagnostics) response.join_requests = joinRequests;
	return response;
}

const PEERS_QUERY = `
	SELECT p.peer_device_id, p.name, p.pinned_fingerprint, p.public_key, p.addresses_json,
	       p.last_seen_at, p.last_sync_at, p.last_error, p.older_version_seen_at,
	       ${LATEST_PEER_ATTEMPT_ERROR_SQL} AS latest_attempt_error,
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
