/* Global application state — shared across tabs. */

import type { FeedItem } from "../tabs/feed/types";
import type {
	TeamSyncDaemonState,
	TeamSyncPresenceState,
	UiSyncViewModel,
} from "../tabs/sync/view-model";
import type { DeviceIdentityInventoryV1, ShareOperationReadModel } from "./api/sync";
import type { UpdateStatus } from "./api/types";

export type RefreshState = "idle" | "refreshing" | "paused" | "error";
export type CanonicalTabId =
	| "feed"
	| "learning"
	| "projects"
	| "sharing"
	| "devices"
	| "health"
	| "advanced";
export type LegacyTabId = "sync" | "coordinator-admin";
export type TabId = CanonicalTabId | LegacyTabId;
export type RoutableTabId = TabId;
export type AdvancedSection = "sync" | "teams";
export const ALL_TAB_IDS: CanonicalTabId[] = [
	"feed",
	"learning",
	"projects",
	"sharing",
	"devices",
	"health",
	"advanced",
];
export const LEGACY_TAB_IDS: LegacyTabId[] = ["sync", "coordinator-admin"];

/* ── Cached server payload shapes ─────────────────────────── */

/**
 * Minimal interfaces covering the fields UI code actually reads from the
 * viewer API responses that get cached in `state`. All fields are optional
 * and shapes are open (additional fields from the server are just ignored).
 * When the UI starts reading a new field, add it here.
 */

export interface UsageTotals {
	tokens_read: number;
	tokens_written: number;
	tokens_saved: number;
	count: number;
	token_unit: "tokens";
	measured_count: number;
	estimated_count: number;
	unavailable_count: number;
	legacy_text_length_count: number;
	legacy_unclassified_count: number;
}

export interface AutomaticRecallStats {
	availability: "available" | "no_data" | "unavailable";
	periodStart: string;
	periodEnd: string;
	windowLimit: number;
	freshEvaluations: number;
	evaluationsWithDuplicates: number;
	candidateItems: number;
	duplicatesOmitted: number;
	beforeTokens: number;
	afterTokens: number;
	estimatedTokensAvoided: number;
	missingRetainedMetadata: number;
	invalidRetainedMetadata: number;
	packMetadataGaps: number;
	unmeasuredAttempts: number;
	captureVersion: string;
}

export interface UsageEventSummary {
	event: string;
	count: number;
	total_tokens_read: number;
	total_tokens_written: number;
	total_tokens_saved: number;
	token_unit: "tokens";
	measured_count: number;
	estimated_count: number;
	unavailable_count: number;
	legacy_text_length_count: number;
	legacy_unclassified_count: number;
}

export interface RecentPack {
	created_at: string;
	tokens_read: number;
	tokens_saved: number;
	metadata_json: {
		exact_duplicates_collapsed?: number;
		exact_dedupe_enabled?: boolean;
	} | null;
}

export interface HealthMaintenanceJob {
	kind: string;
	title: string;
	status: string;
	message: string | null;
	error: string | null;
	progress: { current: number; total: number | null; unit: string };
}

export interface CachedStatsPayload {
	automatic_recall: AutomaticRecallStats | null;
	database: {
		path: string;
		size_bytes: number;
		active_memory_items: number;
		vector_coverage: number;
		tags_coverage: number;
	};
	reliability?: {
		counts: { errored_batches: number };
		rates: {
			flush_success_rate: number;
			dropped_event_rate: number;
		};
	};
	maintenance_jobs: HealthMaintenanceJob[];
}

export interface CachedUsagePayload {
	events: UsageEventSummary[];
	events_global: UsageEventSummary[];
	events_filtered: UsageEventSummary[] | null;
	totals_global: UsageTotals;
	totals: UsageTotals;
	totals_filtered: UsageTotals | null;
	recent_packs: RecentPack[];
}

export interface CachedRawEventsPayload {
	pending: number;
	sessions: number;
}

export interface CachedSessionPayload {
	total: number;
	memories: number;
	artifacts: number;
	prompts: number;
	observations: number;
}

export interface HealthSnapshot<T> {
	data: T;
	loadedAt: number;
	scopeKey: string;
}

export type HealthResourceState<T> =
	| { status: "not_loaded" }
	| {
			status: "loading";
			previous: HealthSnapshot<T> | null;
			previousStatus: "available" | "stale" | null;
	  }
	| { status: "available"; snapshot: HealthSnapshot<T> }
	| { status: "failed"; error: string }
	| { status: "stale"; snapshot: HealthSnapshot<T>; error: string };

export function healthNotLoaded<T>(): HealthResourceState<T> {
	return { status: "not_loaded" };
}

export function beginHealthLoad<T>(
	current: HealthResourceState<T>,
	scopeKey = "",
): HealthResourceState<T> {
	if (current.status === "available" || current.status === "stale") {
		const previous = current.snapshot.scopeKey === scopeKey ? current.snapshot : null;
		const previousStatus = previous ? current.status : null;
		return { status: "loading", previous, previousStatus };
	}
	if (current.status === "loading" && current.previous?.scopeKey === scopeKey) return current;
	return { status: "loading", previous: null, previousStatus: null };
}

export function completeHealthLoad<T>(
	data: T,
	loadedAt = Date.now(),
	scopeKey = "",
): HealthResourceState<T> {
	return { status: "available", snapshot: { data, loadedAt, scopeKey } };
}

export function failHealthLoad<T>(
	current: HealthResourceState<T>,
	error: string,
): HealthResourceState<T> {
	if (current.status === "loading" && current.previous) {
		return { status: "stale", snapshot: current.previous, error };
	}
	if (current.status === "available" || current.status === "stale") {
		return { status: "stale", snapshot: current.snapshot, error };
	}
	return { status: "failed", error };
}

export function healthData<T>(resource: HealthResourceState<T>, scopeKey?: string): T | null {
	if (resource.status === "available" || resource.status === "stale") {
		if (scopeKey !== undefined && resource.snapshot.scopeKey !== scopeKey) return null;
		return resource.snapshot.data;
	}
	if (resource.status === "loading") {
		if (scopeKey !== undefined && resource.previous?.scopeKey !== scopeKey) return null;
		return resource.previous?.data ?? null;
	}
	return null;
}

export function healthResourceIsStale(
	resource: HealthResourceState<unknown>,
	scopeKey?: string,
): boolean {
	if (resource.status === "stale") {
		return scopeKey === undefined || resource.snapshot.scopeKey === scopeKey;
	}
	if (resource.status !== "loading" || resource.previousStatus !== "stale") return false;
	return scopeKey === undefined || resource.previous?.scopeKey === scopeKey;
}

export interface CachedSyncStatus {
	/** Some change is missing here and not marked as seen, or waits here to be sent. */
	unapplied_incomplete?: boolean;
	/** Unapplied changes that belong to no listed device. */
	unapplied_note?: string;
	/** Why the content of some Spaces waits on this device, with the next step. */
	waiting_spaces_notes?: string[];
	sync_health?: import("./sync-health").OverallSyncHealth | null;
	device_id?: string | null;
	daemon_state?: TeamSyncDaemonState;
	daemon_issue_code?: "coordinator_timeout" | "coordinator_error" | null;
	daemon_running?: boolean;
	enabled?: boolean;
	last_sync_at?: string;
	last_sync_at_utc?: string;
	presence_status?: string;
	attentionItems?: unknown[];
	summary?: unknown;
	discovered_devices?: unknown[];
	paired_peer_count?: number;
	coordinator_enrollment_reconciliation_issues?: {
		counts?: { open?: number; resolved?: number };
	};
}

export interface SyncActor {
	actor_id?: string;
	display_name?: string;
	actor_display_name?: string;
	is_local?: boolean;
}

export interface SyncPeerStatus {
	peer_state?: string;
	sync_status?: string;
	last_sync_at?: string;
	ping_status?: string;
	fresh?: boolean;
	recent_failed_attempt?: boolean;
}

/** What a peer sent that this device did not apply. The server words it. */
export interface SyncPeerUnapplied {
	state: "incomplete" | "seen";
	/** Shown where the device would otherwise read as synced. */
	label: string;
	message: string;
	spaces: Array<{ label: string | null; open: number; seen: number; since: string }>;
}

/** Changes from a peer that this device can't apply yet. The server words them. */
export interface SyncPeerWaiting {
	/** Shown where the device would otherwise read as synced. */
	label: string;
	spaces: Array<{
		label: string | null;
		changes: Array<{ cause: string; count: number; message: string; titles: string[] }>;
		/** What else waits because of these changes. */
		note: string | null;
	}>;
}

export interface SyncPeer {
	waiting?: SyncPeerWaiting;
	unapplied?: SyncPeerUnapplied;
	unapplied_earlier?: string;
	sync_health?: import("./sync-health").PeerSyncHealth | null;
	/** Why this device refused to sync with the peer directly, as a code. */
	direct_sync_refusal?: string | null;
	update_hint?: string;
	peer_device_id?: string;
	pairing_saved_at?: string;
	pinned?: boolean;
	last_sync_at?: string | null;
	recent_ops?: { in?: number; out?: number };
	name?: string;
	peer_name?: string;
	display_name?: string;
	actor_id?: string;
	fingerprint?: string;
	addresses?: unknown[];
	claimed_local_actor?: boolean;
	private_count?: number;
	shareable_count?: number;
	scope_label?: string;
	status?: SyncPeerStatus;
	has_error?: boolean;
	last_error?: string;
	runtime_version?: string | null;
	runtime_version_observed_at?: string | null;
}

export interface SyncSharingReviewRow {
	actor_display_name?: string;
	actor_id?: string;
	peer_name?: string;
	peer_device_id?: string;
	private_count?: number;
	scope_label?: string;
	shareable_count?: number;
}

export interface CachedLegacySharedReview {
	scope_id?: string;
	memory_count?: number;
	has_data?: boolean;
	last_updated_at?: string | null;
	groups?: unknown[];
	total_group_count?: number;
	target_scopes?: unknown[];
}

export interface DiscoveredDevice {
	device_id?: string;
	display_name?: string;
	fingerprint?: string | null;
	groups?: string[];
	stale?: boolean;
	address_count?: number;
	addresses?: string[];
	needs_local_approval?: boolean;
	waiting_for_peer_approval?: boolean;
	incoming_reciprocal_request_id?: string | null;
	outgoing_reciprocal_request_id?: string | null;
}

export interface PendingCoordinatorApproval {
	coordinatorUrl: string;
	incomingRequestId: string;
}

export interface CachedSyncCoordinator {
	configured?: boolean;
	sync_enabled?: boolean;
	groups?: unknown[];
	coordinator_url?: string | null;
	discovered_devices?: DiscoveredDevice[];
	lookup_error?: string | null;
	reciprocal_approval_error?: string | null;
	presence_status?: TeamSyncPresenceState;
	paired_peer_count?: number;
}

export interface CachedCoordinatorAdminStatus {
	readiness?: "not_configured" | "partial" | "ready";
	coordinator_url?: string | null;
	groups?: string[];
	active_group?: string | null;
	has_admin_secret?: boolean;
	has_groups?: boolean;
}

export interface CachedCoordinatorAdminDevice {
	device_id?: string;
	group_id?: string;
	display_name?: string | null;
	enabled?: number | boolean;
	fingerprint?: string;
}

export interface CachedCoordinatorAdminGroup {
	group_id?: string;
	display_name?: string | null;
	archived_at?: string | null;
	created_at?: string;
}

export interface CachedTeamInvite {
	encoded?: string;
	warnings?: string[];
}

export interface CachedTeamJoin {
	status?: string;
}

export interface CachedPairingPayload {
	name?: string;
}

export interface CachedSyncJoinRequest {
	display_name?: string;
	device_id?: string;
	fingerprint?: string;
	request_id?: string;
}

const TAB_KEY = "codemem-tab";
const ADVANCED_SECTION_KEY = "codemem-advanced-section";
const FEED_FILTER_KEY = "codemem-feed-filter";
const FEED_SCOPE_KEY = "codemem-feed-scope";
const DETAILS_OPEN_KEY = "codemem-details-open";
const SYNC_DIAGNOSTICS_KEY = "codemem-sync-diagnostics";
const SYNC_PAIRING_KEY = "codemem-sync-pairing";
const SYNC_REDACT_KEY = "codemem-sync-redact";

export const FEED_FILTERS = ["all", "observations", "summaries"] as const;
export type FeedFilter = (typeof FEED_FILTERS)[number];
export const FEED_SCOPES = ["all", "mine", "theirs"] as const;
export type FeedScope = (typeof FEED_SCOPES)[number];
export type FeedProcessingStatus =
	| { kind: "unknown" | "ready" | "paused" | "unavailable" }
	| { kind: "pending"; count: number };

/* ── Mutable application state ─────────────────────────────── */

export const state = {
	/* Tab */
	activeTab: "feed" as TabId,
	advancedSection: "sync" as AdvancedSection,

	/* Project filter */
	currentProject: "",

	/* Refresh */
	refreshState: "idle" as RefreshState,
	refreshInFlight: false,
	refreshQueued: false,
	refreshTimer: null as ReturnType<typeof setInterval> | null,

	/* Feed */
	feedTypeFilter: "all" as FeedFilter,
	feedScopeFilter: "all" as FeedScope,
	feedQuery: "",
	lastFeedItems: [] as FeedItem[],
	lastFeedFilteredCount: 0,
	/** Memories from other devices without an author check, in the whole store. */
	feedUncheckedAuthors: 0,
	lastFeedSignature: "",
	pendingFeedItems: null as unknown[] | null,
	feedProcessingStatus: { kind: "unknown" } as FeedProcessingStatus,
	viewerReconnectOpen: false,

	/* Feed item view state */
	itemExpandState: new Map<string, boolean>(),
	newItemKeys: new Set<string>(),

	/* Cached payloads */
	healthStats: healthNotLoaded<CachedStatsPayload>(),
	viewerActorId: null as string | null,
	healthUsage: healthNotLoaded<CachedUsagePayload>(),
	healthSession: healthNotLoaded<CachedSessionPayload>(),
	healthRawEvents: healthNotLoaded<CachedRawEventsPayload>(),
	lastUpdateStatus: null as UpdateStatus | null,
	lastSyncStatus: null as CachedSyncStatus | null,
	lastDeviceIdentityInventory: null as DeviceIdentityInventoryV1 | null,
	deviceIdentityInventoryLoadError: false,
	pendingDeviceIdentityFocus: undefined as string | null | undefined,
	lastSyncActors: [] as SyncActor[],
	lastSyncPeers: [] as SyncPeer[],
	lastShareOperations: [] as ShareOperationReadModel[],
	shareOperationsLoadError: false,
	pendingAcceptedSyncPeers: [] as SyncPeer[],
	lastSyncSharingReview: [] as SyncSharingReviewRow[],
	lastSyncLegacySharedReview: null as CachedLegacySharedReview | null,
	lastSyncCoordinator: null as CachedSyncCoordinator | null,
	lastSyncCoordinatorAdminStatus: null as CachedCoordinatorAdminStatus | null,
	lastCoordinatorAdminStatus: null as CachedCoordinatorAdminStatus | null,
	coordinatorAdminTargetGroup: "",
	/**
	 * Project names cached from the most recent /api/projects fetch.
	 * Populated on app boot; reused by the Sync peer-scope picker to render
	 * clickable project chips without re-fetching per render.
	 */
	knownProjects: [] as string[],
	lastProjectCoordinatorAdminGroups: [] as CachedCoordinatorAdminGroup[],
	lastCoordinatorAdminGroups: [] as CachedCoordinatorAdminGroup[],
	lastCoordinatorAdminDevices: [] as CachedCoordinatorAdminDevice[],
	lastTeamInvite: null as CachedTeamInvite | null,
	lastTeamJoin: null as CachedTeamJoin | null,
	syncPeerFeedbackById: new Map<string, { message: string; tone: "success" | "warning" }>(),
	syncPeersSectionFeedback: null as {
		message: string;
		tone: "success" | "warning";
		// Optional peer_device_id this feedback is about (e.g. a peer just
		// removed). When that peer reappears in state.lastSyncPeers (e.g.
		// because the user re-paired it), the feedback is stale and should
		// be cleared on the next render — see shouldClearStalePeersFeedback.
		relatedPeerDeviceId?: string;
	} | null,
	pendingCoordinatorApprovalsByDeviceId: new Map<string, PendingCoordinatorApproval>(),
	lastSyncAttempts: [] as unknown[],
	lastSyncLegacyDevices: [] as unknown[],
	lastSyncViewModel: null as UiSyncViewModel | null,
	lastSyncDuplicatePersonDecisions: {} as Record<string, string>,
	pairingPayloadRaw: null as CachedPairingPayload | null,
	pairingCommandRaw: "",

	/* Config */
	configDefaults: {} as Record<string, unknown>,
	configPath: "",

	/* Sync UI toggles */
	syncDiagnosticsOpen: false,
	syncPairingOpen: false,
};

export function shouldShowCoordinatorAdminTab(
	status: CachedCoordinatorAdminStatus | null | undefined,
): boolean {
	if (!status) return true;
	return status.has_admin_secret === true;
}

export function getVisibleTabs(
	status: CachedCoordinatorAdminStatus | null | undefined,
): CanonicalTabId[] {
	void status;
	return [...ALL_TAB_IDS];
}

export function resolveAccessibleTab(
	tab: RoutableTabId,
	status: CachedCoordinatorAdminStatus | null | undefined,
): CanonicalTabId {
	void status;
	if (tab === "sync" || tab === "coordinator-admin") return "advanced";
	return ALL_TAB_IDS.includes(tab) ? tab : "feed";
}

/* ── Persistence helpers ───────────────────────────────────── */

/**
 * Parse `window.location.hash` into its canonical top-level tab. Legacy Sync
 * and coordinator-admin hashes remain valid, but resolve under Advanced.
 */
export function parseTabFromHash(hash = window.location.hash): CanonicalTabId | null {
	const first = hash.replace(/^#/, "").split("/")[0] as RoutableTabId;
	if (LEGACY_TAB_IDS.includes(first as LegacyTabId)) return "advanced";
	return ALL_TAB_IDS.includes(first as CanonicalTabId) ? (first as CanonicalTabId) : null;
}

export function parseAdvancedSectionFromHash(hash = window.location.hash): AdvancedSection | null {
	const [first, second] = hash.replace(/^#/, "").split("/");
	if (first === "sync") return "sync";
	if (first === "coordinator-admin") return "teams";
	if (first !== "advanced") return null;
	return second === "teams" ? "teams" : "sync";
}

export function isCoordinatorAdministrationRoute(
	hash = window.location.hash,
	savedTab = localStorage.getItem(TAB_KEY),
): boolean {
	const route = hash.replace(/^#/, "");
	if (route === "coordinator-admin" || route === "advanced/teams/administration") return true;
	return !route && savedTab === "coordinator-admin";
}

export function getActiveTab(): CanonicalTabId {
	const fromHash = parseTabFromHash();
	if (fromHash) return resolveAccessibleTab(fromHash, state.lastCoordinatorAdminStatus);
	const saved = localStorage.getItem(TAB_KEY);
	if (
		saved &&
		(ALL_TAB_IDS.includes(saved as CanonicalTabId) || LEGACY_TAB_IDS.includes(saved as LegacyTabId))
	) {
		return resolveAccessibleTab(saved as RoutableTabId, state.lastCoordinatorAdminStatus);
	}
	return "feed";
}

export function getActiveAdvancedSection(): AdvancedSection {
	const fromHash = parseAdvancedSectionFromHash();
	if (fromHash) return fromHash;
	const savedTab = localStorage.getItem(TAB_KEY);
	if (savedTab === "coordinator-admin") return "teams";
	if (savedTab === "sync") return "sync";
	const savedSection = localStorage.getItem(ADVANCED_SECTION_KEY);
	return savedSection === "teams" ? "teams" : "sync";
}

export function setAdvancedSection(section: AdvancedSection, writeHash = false) {
	state.advancedSection = section;
	localStorage.setItem(ADVANCED_SECTION_KEY, section);
	if (writeHash) window.location.hash = `advanced/${section}`;
}

export function setActiveTab(tab: RoutableTabId, options: { canonicalHash?: boolean } = {}) {
	const nextTab = resolveAccessibleTab(tab, state.lastCoordinatorAdminStatus);
	state.activeTab = nextTab;
	localStorage.setItem(TAB_KEY, nextTab);
	// Only rewrite the hash when the top-level tab actually changed. This
	// preserves sub-view segments like `#sync/diagnostics` during boot when
	// `initTabs()` calls `setActiveTab(state.activeTab)` with the already-
	// active tab — otherwise the sub-view fragment is clobbered before the
	// sync view controller can read it.
	const currentTop = parseTabFromHash();
	if (options.canonicalHash) {
		window.location.hash = nextTab;
	} else if (currentTop !== nextTab) {
		window.location.hash = nextTab === "advanced" ? `advanced/${state.advancedSection}` : nextTab;
	}
}

export function getFeedTypeFilter(): FeedFilter {
	const saved = localStorage.getItem(FEED_FILTER_KEY) || "all";
	return FEED_FILTERS.includes(saved as FeedFilter) ? (saved as FeedFilter) : "all";
}

export function getFeedScopeFilter(): FeedScope {
	const saved = localStorage.getItem(FEED_SCOPE_KEY) || "all";
	return FEED_SCOPES.includes(saved as FeedScope) ? (saved as FeedScope) : "all";
}

export function setFeedTypeFilter(value: string) {
	state.feedTypeFilter = FEED_FILTERS.includes(value as FeedFilter) ? (value as FeedFilter) : "all";
	localStorage.setItem(FEED_FILTER_KEY, state.feedTypeFilter);
}

export function setFeedScopeFilter(value: string) {
	state.feedScopeFilter = FEED_SCOPES.includes(value as FeedScope) ? (value as FeedScope) : "all";
	localStorage.setItem(FEED_SCOPE_KEY, state.feedScopeFilter);
}

export function isSyncDiagnosticsOpen(): boolean {
	return localStorage.getItem(SYNC_DIAGNOSTICS_KEY) === "1";
}

export function setSyncDiagnosticsOpen(open: boolean) {
	state.syncDiagnosticsOpen = open;
	localStorage.setItem(SYNC_DIAGNOSTICS_KEY, open ? "1" : "0");
}

export function isSyncPairingOpen(): boolean {
	return state.syncPairingOpen;
}

export function setSyncPairingOpen(open: boolean) {
	state.syncPairingOpen = open;
	try {
		localStorage.setItem(SYNC_PAIRING_KEY, open ? "1" : "0");
	} catch {}
}

export function isSyncRedactionEnabled(): boolean {
	return localStorage.getItem(SYNC_REDACT_KEY) !== "0";
}

export function setSyncRedactionEnabled(enabled: boolean) {
	localStorage.setItem(SYNC_REDACT_KEY, enabled ? "1" : "0");
}

export function isDetailsOpen(): boolean {
	return localStorage.getItem(DETAILS_OPEN_KEY) === "1";
}

export function setDetailsOpen(open: boolean) {
	localStorage.setItem(DETAILS_OPEN_KEY, open ? "1" : "0");
}

/* ── Init from storage ─────────────────────────────────────── */

export function initState() {
	state.activeTab = getActiveTab();
	state.advancedSection = getActiveAdvancedSection();
	state.feedTypeFilter = getFeedTypeFilter();
	state.feedScopeFilter = getFeedScopeFilter();
	state.syncDiagnosticsOpen = isSyncDiagnosticsOpen();
	state.syncPairingOpen = false;
	try {
		localStorage.removeItem(SYNC_PAIRING_KEY);
	} catch {}
}
